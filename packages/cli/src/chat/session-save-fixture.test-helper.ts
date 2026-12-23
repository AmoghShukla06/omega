/**
 * Shared fixture for the tests that check what a chat session keeps on disk: a scripted model, the real line-mode loop
 * and the real full-screen controller, both on the real per-session file store. One workspace opened twice is two
 * windows: each opens its own store instance, as two processes do.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type Message,
  type MemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import { collector, type SettleCollector } from "./tui/settle-fixture.test-helper.js";
import type { ChatTuiController, TuiMessage } from "./tui/types.js";
import type { ChatCommandIo } from "./types.js";

export type Reply = string | ModelResponse | Error;

const textOf = (message: Message): string =>
  typeof message.content === "string" ? message.content : JSON.stringify(message.content);

/** Answers each main-turn request from `answer`; the verifier and contract side calls get a fixed pass. */
export class ScriptedModel implements ModelProvider {
  readonly supports = ["text"] as const;
  /** Main-turn requests only, oldest first. */
  readonly requests: ModelRequest[] = [];
  skepticRequests = 0;
  verdict = "VERDICT: CORRECT";
  constructor(
    private readonly answer: (request: ModelRequest, call: number) => Reply | Promise<Reply>,
    readonly id = "fixture",
  ) {}

  private async respond(request: ModelRequest): Promise<ModelResponse> {
    const text = JSON.stringify(request.messages);
    if (text.toLowerCase().includes("verification-contract extractor")) {
      return {
        content: JSON.stringify({
          deliverables: [],
          statedCheck: null,
          properties: [],
          sizeLimits: [],
          requiredMechanisms: [],
          mechanismGroundings: [],
          examples: [],
        }),
      };
    }
    if (request.agent.id === "chat-model-skeptic-verifier" || text.includes("VERDICT:")) {
      this.skepticRequests += 1;
      return { content: this.verdict };
    }
    this.requests.push(request);
    const reply = await this.answer(request, this.requests.length);
    if (reply instanceof Error) throw reply;
    return typeof reply === "string" ? { content: reply } : reply;
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.respond(request);
    if (typeof response.content === "string" && response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }

  /** The conversation rows (no system or developer prompt) of the last main-turn request. */
  lastConversation(): { readonly role: string; readonly text: string }[] {
    return (this.requests.at(-1)?.messages ?? [])
      .filter((message) => message.role !== "developer")
      .slice(1)
      .map((message) => ({ role: message.role, text: textOf(message) }));
  }
}

const scratch: string[] = [];

/** An empty workspace with its own Omega home; both are removed by `cleanSessionSaveFixtures`. */
export function sessionWorkspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-session-saves-"));
  const home = mkdtempSync(path.join(tmpdir(), "omega-session-saves-home-"));
  scratch.push(root, home);
  vi.stubEnv("HOME", home);
  vi.stubEnv("OMEGA_HOME", home);
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(home, "brain"));
  return root;
}

const controllers: ChatTuiController[] = [];

export async function cleanSessionSaveFixtures(): Promise<void> {
  for (const controller of controllers.splice(0)) await controller.shutdown?.();
  vi.unstubAllEnvs();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/** The saved transcript rows of every record in the workspace's default store. */
export function savedTranscripts(workspace: string): {
  readonly sessionId: string;
  readonly rows: Record<string, unknown>[];
  readonly metadata: Record<string, unknown>;
}[] {
  const dir = path.join(workspace, ".omega", "chat-sessions.v2", "records");
  let files: string[];
  try {
    files = readdirSync(dir).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
  return files.map((file) => {
    const record = JSON.parse(readFileSync(path.join(dir, file), "utf8")) as {
      metadata: Record<string, unknown>;
    };
    return {
      sessionId: String(record.metadata.chatSessionId),
      rows: record.metadata.transcript as Record<string, unknown>[],
      metadata: record.metadata,
    };
  });
}

/** Give the saved answer `content` the note of a check that did not confirm it. */
export function addSavedCaveat(workspace: string, content: string, caveat: string): void {
  const dir = path.join(workspace, ".omega", "chat-sessions.v2", "records");
  for (const name of readdirSync(dir).filter((entry) => entry.endsWith(".json"))) {
    const file = path.join(dir, name);
    const record = JSON.parse(readFileSync(file, "utf8")) as {
      metadata: { transcript: Record<string, unknown>[] };
    };
    for (const row of record.metadata.transcript) if (row.content === content) row.caveat = caveat;
    writeFileSync(file, JSON.stringify(record));
  }
}

export const savedTexts = (workspace: string, sessionId?: string): string[] =>
  savedTranscripts(workspace)
    .filter((record) => sessionId === undefined || record.sessionId === sessionId)
    .flatMap((record) => record.rows.map((row) => String(row.content)));

const fixtureModel = (model: ModelProvider | undefined): string[] =>
  model === undefined ? [] : ["--model", "fixture"];
/** Line mode with `lines` typed at the prompt; with no `model`, on the provider and model `args` name. */
export async function runLineChat(
  workspace: string,
  model: ModelProvider | undefined,
  lines: readonly string[] | AsyncIterable<string>,
  args: readonly string[] = [],
  memory: MemoryStore = new InMemoryMemoryStore(),
  io: Partial<ChatCommandIo> = {},
): Promise<{ readonly code: number; readonly out: string }> {
  let out = "";
  const code = await chatCommand(
    ["--no-learning", ...fixtureModel(model), "--max-retries", "0", ...args],
    {
      workspace,
      isTty: false,
      ...(model !== undefined ? { provider: model } : {}),
      memory,
      stdout: {
        write: (text: string) => {
          out += text;
          return true;
        },
      },
      stdin: Array.isArray(lines)
        ? (async function* () {
            for (const line of lines) yield `${line}\n`;
          })()
        : (lines as AsyncIterable<string>),
      ...io,
    },
  );
  return { code, out };
}

/** A started full-screen controller on the workspace's own file store; `model` as in `runLineChat`. */
export async function openWindow(
  workspace: string,
  model: ModelProvider | undefined,
  args: readonly string[] = [],
  memory: MemoryStore = new InMemoryMemoryStore(),
): Promise<{
  readonly controller: ChatTuiController;
  readonly seen: SettleCollector;
  /** The rows of the last whole-transcript repaint. */
  repainted(): readonly TuiMessage[];
  ask(text: string): Promise<void>;
}> {
  const controller = createLiveTuiController({
    io: { ...(model !== undefined ? { provider: model } : {}), memory, workspace },
    args: [
      ...fixtureModel(model),
      "--no-society-auto",
      "--no-learning",
      "--max-retries",
      "0",
      ...args,
    ],
    workspaceRoot: workspace,
  });
  controllers.push(controller);
  const seen = collector();
  seen.handlers.onApproval = (request) => {
    controller.resolveApproval(request.id, "once");
  };
  let repainted: readonly TuiMessage[] = [];
  seen.handlers.onTranscriptLoad = (messages) => {
    repainted = messages;
  };
  await controller.start(seen.handlers);
  return {
    controller,
    seen,
    repainted: () => repainted,
    async ask(text) {
      const settled = seen.status.filter((status) => status.settledTurn === true).length;
      controller.submit(text);
      await vi.waitFor(
        () => {
          if (seen.status.filter((status) => status.settledTurn === true).length <= settled)
            throw new Error(`"${text}" has not settled`);
        },
        { timeout: 20_000 },
      );
    },
  };
}

/** Every line the window printed itself (not the model's or the user's words). */
export const printed = (seen: SettleCollector): string =>
  seen.messages
    .filter((message) => message.role === "system")
    .map((message) => message.text)
    .join("\n");
