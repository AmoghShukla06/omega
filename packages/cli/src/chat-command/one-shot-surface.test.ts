import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent
} from "@omega/core";
import { afterAll, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import { KEYLESS_FALLBACK_NOTICE, KEYLESS_FALLBACK_SCRIPT_NOTICE } from "../chat/backend-resolution.js";

/**
 * `omega chat "hello"` at a terminal is one turn: chat reads no more input and exits after it (ChatCommandIo.oneShot).
 * Nothing it prints may name a slash command or a key to press in the chat. Until this round a one-shot at a
 * terminal printed the interactive welcome (/getstarted, /init, /help, "resume later with /resume", "⏎ send"),
 * the 85-line setup receipt (91 slash commands), "Next: /copy | /last | ...", "[/memory]" and "type /login".
 * These cases drive the same line-mode loop the built CLI runs when a prompt argument meets a TTY.
 */

/** `/word` after a space, a bracket, a pipe, a quote or a line start: a command to type, never a path segment. */
const SLASH_COMMAND = /(^|[\s[(|`'"])\/[a-z][a-z-]*/mu;
const INTERACTIVE_ONLY = /setup required|⏎ send|⇧⏎|resume later|first time here|Next: |queue=|text queues next/u;

const scratch = mkdtempSync(path.join(tmpdir(), "omega-one-shot-surface-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function isSideRequest(request: ModelRequest): string | undefined {
  if (request.agent.id === "chat-model-skeptic-verifier") {
    return "VERDICT: CORRECT";
  }
  const extractor = request.messages.some(
    (message) => typeof message.content === "string" && message.content.toLowerCase().includes("verification-contract extractor")
  );
  return extractor
    ? JSON.stringify({ deliverables: [], statedCheck: null, properties: [], sizeLimits: [], requiredMechanisms: [], mechanismGroundings: [], examples: [] })
    : undefined;
}

/** Streams a fixed reply, or throws a fixed error on every model turn. */
class ScriptedProvider implements ModelProvider {
  readonly id = "fixture-one-shot";
  readonly supports = ["text"] as const;
  constructor(private readonly outcome: { readonly reply: string } | { readonly error: Error }) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    const side = isSideRequest(request);
    if (side !== undefined) return { content: side };
    if ("error" in this.outcome) throw this.outcome.error;
    return { content: this.outcome.reply };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const side = isSideRequest(request);
    if (side !== undefined) {
      yield { kind: "model.stream.completed", response: { content: side } };
      return;
    }
    if ("error" in this.outcome) throw this.outcome.error;
    yield { kind: "model.stream.delta", content: this.outcome.reply };
    yield { kind: "model.stream.completed", response: { content: this.outcome.reply } };
  }
}

async function oneShot(
  args: readonly string[],
  options: { readonly isTty: boolean; readonly provider?: ModelProvider; readonly memory?: InMemoryMemoryStore; readonly workspace?: string }
  ): Promise<{ readonly code: number; readonly text: string; readonly stderr: string; readonly workspace: string }> {
  const workspace = options.workspace ?? mkdtempSync(path.join(scratch, "ws-"));
  const home = mkdtempSync(path.join(scratch, "home-"));
  const chunks: string[] = [];
  const errors: string[] = [];
  const code = await chatCommand(args, {
    stdout: { write: (value: string) => (chunks.push(value), true) },
    stderr: { write: (value: string) => (errors.push(value), true) },
    isTty: options.isTty,
    color: false,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, OMEGA_HOME: path.join(home, ".omega"), OMEGA_NO_UPDATE_CHECK: "1" },
    workspace,
    memory: options.memory ?? new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    ...(options.provider !== undefined ? { provider: options.provider } : {})
  });
  return { code, text: chunks.join(""), stderr: errors.join(""), workspace };
}

/** The output with the workspace path taken out, so only commands can match {@link SLASH_COMMAND}. */
function commandsIn(result: { readonly text: string; readonly workspace: string }): string[] {
  const text = result.text.split(result.workspace).join("<workspace>");
  return text.split("\n").filter((line) => SLASH_COMMAND.test(line) || INTERACTIVE_ONLY.test(line));
}

describe("a one-shot `omega chat <prompt>` names no slash command (injected TTY io, line mode)", () => {
  for (const isTty of [true, false]) {
    const where = isTty ? "at a terminal" : "piped";

    it(`${where}: a reply is the brand line, the turn and a shell command to continue it, exit 0`, async () => {
      const result = await oneShot(["--backend", "ollama", "--model", "qwen2.5:3b", "say hi"], {
        isTty,
        provider: new ScriptedProvider({ reply: "hi there" })
      });
      expect(result.code, result.text).toBe(0);
      expect(result.text).toContain("hi there");
      expect(result.text).toContain("▌ omega");
      expect(result.text).toMatch(/session saved — continue it: omega chat --session chat-\S+ --backend ollama --model qwen2\.5:3b\n/u);
      expect(commandsIn(result), result.text).toEqual([]);
    }, 60_000);

    it(`${where}: a keyless echo launch fails before sending the prompt and prints one shell fix on stderr`, async () => {
      const result = await oneShot(["hello"], { isTty });
      expect(result.code, result.text).toBe(1);
      expect(result.text).not.toContain("Echo: hello");
      expect(result.stderr).toContain("No model is connected, so this non-interactive run was not sent.");
      expect(result.stderr).toContain("omega login <vendor> --api-key");
      expect(result.stderr).toContain("omega chat --backend <vendor>");
      expect(commandsIn(result), result.text).toEqual([]);
    }, 60_000);

    for (const selection of [["--backend", "echo"], ["--model", "echo"]] as const) {
      it(`${where}: ${selection.join(" ")} is an explicit quiet offline choice`, async () => {
        const result = await oneShot([...selection, "hello"], { isTty });
        expect(result.code, result.text).toBe(0);
        expect(result.text).toContain("Echo: hello");
        expect(`${result.text}${result.stderr}`).not.toContain(KEYLESS_FALLBACK_NOTICE);
        expect(`${result.text}${result.stderr}`).not.toContain(KEYLESS_FALLBACK_SCRIPT_NOTICE);
        expect(`${result.text}${result.stderr}`).not.toContain("Offline echo only");
      }, 60_000);
    }

    it(`${where}: recalled memory shows no [/memory] or [/why] bracket`, async () => {
      const memory = new InMemoryMemoryStore();
      const workspace = mkdtempSync(path.join(scratch, "ws-"));
      const first = await oneShot(["--backend", "ollama", "--model", "qwen2.5:3b", "the release train leaves on fridays"], {
        isTty,
        memory,
        workspace,
        provider: new ScriptedProvider({ reply: "noted" })
      });
      expect(first.code, first.text).toBe(0);
      const second = await oneShot(["--backend", "ollama", "--model", "qwen2.5:3b", "when does the release train leave"], {
        isTty,
        memory,
        workspace,
        provider: new ScriptedProvider({ reply: "fridays" })
      });
      expect(second.code, second.text).toBe(0);
      expect(second.text).toContain("recalled 1 memory item for this project");
      expect(commandsIn(second), second.text).toEqual([]);
    }, 60_000);

    it(`${where}: a failed turn prints the failure once with shell commands, exit 1`, async () => {
      const error = Object.assign(new Error("Model provider qwen2.5:3b failed: 404 {\"error\":\"model 'qwen2.5:3b' not found\"}"), { status: 404 });
      const result = await oneShot(["--backend", "ollama", "--model", "qwen2.5:3b", "hello"], {
        isTty,
        provider: new ScriptedProvider({ error })
      });
      expect(result.code, result.text).toBe(1);
      expect(result.text).toContain("✗ The message failed: 404 model 'qwen2.5:3b' not found");
      expect(result.text).toContain("`ollama pull qwen2.5:3b`");
      expect(commandsIn(result), result.text).toEqual([]);
    }, 60_000);
  }

  it("an interactive launch at a terminal still shows the welcome's next actions (the gate is the one-shot, not the TTY)", async () => {
    const workspace = mkdtempSync(path.join(scratch, "ws-"));
    const home = mkdtempSync(path.join(scratch, "home-"));
    const chunks: string[] = [];
    async function* lines(): AsyncIterable<string> {
      yield "/exit";
    }
    const code = await chatCommand(["--backend", "ollama", "--model", "qwen2.5:3b"], {
      stdout: { write: (value: string) => (chunks.push(value), true) },
      stdin: lines(),
      isTty: true,
      color: false,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, OMEGA_HOME: path.join(home, ".omega"), OMEGA_NO_UPDATE_CHECK: "1" },
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      provider: new ScriptedProvider({ reply: "unused" })
    });
    const text = chunks.join("");
    expect(code, text).toBe(0);
    expect(text).toContain("/getstarted");
    expect(text).toContain("resume later with /resume");
    expect(text).toContain("Setup is incomplete.");
    expect(text).toContain("Use /setup to review setup.");
    // A local Ollama answers with no key: automatic guidance must not say a credential is required.
    expect(text).not.toMatch(/credential required for ollama|set OLLAMA_API_KEY/u);
  }, 60_000);


  it("an explicit /setup next --json retains Ollama's no-provider-credential guidance", async () => {
    const workspace = mkdtempSync(path.join(scratch, "ws-"));
    const home = mkdtempSync(path.join(scratch, "home-"));
    const chunks: string[] = [];
    async function* lines(): AsyncIterable<string> {
      // Exclude the automatic welcome so only the explicit setup review can satisfy the assertion.
      chunks.length = 0;
      yield "/setup next --json";
      yield "/exit";
    }
    const code = await chatCommand(["--backend", "ollama", "--model", "qwen2.5:3b"], {
      stdout: { write: (value: string) => (chunks.push(value), true) },
      stdin: lines(),
      isTty: true,
      color: false,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, OMEGA_HOME: path.join(home, ".omega"), OMEGA_NO_UPDATE_CHECK: "1" },
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      provider: new ScriptedProvider({ reply: "unused" })
    });
    const text = chunks.join("");
    expect(code, text).toBe(0);
    expect(text).toContain("no provider credential required for this backend");
    expect(text).not.toMatch(/credential required for ollama|set OLLAMA_API_KEY/u);
  }, 60_000);
});
