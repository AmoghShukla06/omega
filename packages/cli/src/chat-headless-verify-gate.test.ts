// Headless `omega chat "<prompt>"`: a one-shot run that changed files in the workspace is asked to run the workdir's
// own tests before it finishes, up to 3 reminders, and `--verify-gate off` (or the chat config's `"verifyGate": "off"`)
// turns that off. A scripted provider, a temp workspace and an in-memory session store; no network.
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  VERIFY_GATE_NUDGE_TEXT,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolCall
} from "@omega/core";
import { chatCommand } from "./chat-command.js";
import { CHAT_HEADLESS_VERIFY_GATE_MAX_NUDGES } from "./chat/headless-verify-gate.js";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";

const EMPTY_EXECUTED_SPEC_CONTRACT = JSON.stringify({
  deliverables: [], statedCheck: null, properties: [], sizeLimits: [], requiredMechanisms: [], mechanismGroundings: [], examples: []
});
// The chat assembly's organs call the same provider; their requests are not the agent's turn.
const ORGAN_AGENT_IDS: ReadonlySet<string> = new Set([
  "chat-metacognition-monitor", "chat-forage-relevance", "chat-forge-codegen", "chat-model-skeptic-verifier",
  "harness-metacognition", "harness-forage-relevance", "harness-forge-codegen"
]);

const call = (name: string, args: Record<string, unknown>, id = name): ModelResponse =>
  ({ content: "", toolCalls: [{ id, name, arguments: args as ToolCall["arguments"] }] });
const done: ModelResponse = { content: "Done." };
const write = (id = "write-1"): ModelResponse => call("file_write", { path: "answer.py", content: "ANSWER = 42\n" }, id);

/** Answers the agent's own requests from a script, and every organ or verifier request with a fixed reply. */
class ScriptedChatProvider implements ModelProvider {
  readonly id = "fixture-headless-gate";
  readonly supports = ["text"] as const;
  readonly agentRequests: ModelRequest[] = [];
  readonly verifierRequests: ModelRequest[] = [];
  constructor(
    private readonly script: readonly ModelResponse[],
    private readonly onVerifierRequest?: (request: ModelRequest, index: number) => ModelResponse
  ) {}
  private respond(request: ModelRequest): ModelResponse {
    if (request.agent.id === "chat-model-skeptic-verifier") return { content: "VERDICT: CORRECT" };
    if (request.agent.id === "omega-contract-verifier") {
      this.verifierRequests.push(JSON.parse(JSON.stringify({ ...request, signal: undefined })) as ModelRequest);
      if (this.onVerifierRequest !== undefined) {
        return this.onVerifierRequest(request, this.verifierRequests.length - 1);
      }
      throw new Error(`unexpected omega-contract-verifier request ${this.verifierRequests.length}`);
    }
    if (request.messages.some((message) => typeof message.content === "string" && message.content.toLowerCase().includes("verification-contract extractor"))) {
      return { content: EMPTY_EXECUTED_SPEC_CONTRACT };
    }
    if (ORGAN_AGENT_IDS.has(request.agent.id)) return { content: "ok" };
    this.agentRequests.push(JSON.parse(JSON.stringify({ ...request, signal: undefined })) as ModelRequest);
    const response = this.script[this.agentRequests.length - 1];
    if (response === undefined) throw new Error(`unexpected agent request ${this.agentRequests.length}`);
    return response;
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.respond(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    if (response.content) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
  /** The gate's reminders in the agent's latest request. */
  reminders(): Message[] {
    return (this.agentRequests.at(-1)?.messages ?? []).filter((message) => message.role === "user" && message.content === VERIFY_GATE_NUDGE_TEXT);
  }
}

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A trusted temp workspace (with `test_x.py` unless `tests` is false) and its own OMEGA_HOME. */
function workspaceWith(options: { readonly tests?: boolean; readonly homeConfig?: Record<string, unknown>; readonly files?: Record<string, string> } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "omega-headless-gate-home-"));
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-headless-gate-ws-"));
  dirs.push(home, workspace);
  if (options.tests !== false) writeFileSync(path.join(workspace, "test_x.py"), "from answer import ANSWER\n\ndef test_answer():\n    assert ANSWER == 42\n", "utf8");
  if (options.homeConfig !== undefined) writeFileSync(path.join(home, "config.json"), JSON.stringify(options.homeConfig), "utf8");
  for (const [name, text] of Object.entries(options.files ?? {})) writeFileSync(path.join(workspace, name), text, "utf8");
  const env = { OMEGA_HOME: home } as NodeJS.ProcessEnv;
  recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "fixture-trusted", env });
  return { workspace, env };
}

async function runChat(script: readonly ModelResponse[], args: readonly string[], options: { readonly tests?: boolean; readonly homeConfig?: Record<string, unknown>; readonly files?: Record<string, string>; readonly stdin?: readonly string[]; readonly confirmResult?: boolean; readonly extraEnv?: Record<string, string>; readonly onVerifierRequest?: (request: ModelRequest, index: number) => ModelResponse } = {}) {
  const { workspace, env } = workspaceWith(options);
  if (options.extraEnv !== undefined) Object.assign(env, options.extraEnv);
  const provider = new ScriptedChatProvider(script, options.onVerifierRequest);
  let text = "";
  let confirmCalls = 0;
  const code = await chatCommand(["--json", "--model", provider.id, "--session", "headless-gate", ...args], {
    stdout: { write: (value: string) => ((text += value), true) },
    isTty: false,
    env,
    provider,
    workspace,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    sleep: async () => {},
    confirm: async () => { confirmCalls += 1; return options.confirmResult ?? true; },
    ...(options.stdin !== undefined ? { stdin: (async function* () { yield* options.stdin!; })() } : {})
  });
  const records = text.split("\n").flatMap((line) => {
    try { const value = JSON.parse(line) as Record<string, unknown>; return typeof value.turn === "number" ? [value] : []; } catch { return []; }
  });
  return { code, text, workspace, confirmCalls, provider, records, record: records.at(-1) };
}

describe("headless omega chat: the verify gate on a one-shot run", () => {
  it("a one-shot that changed a file in a workdir with tests gets the gate's reminder in its next request after it answers", async () => {
    const run = await runChat([write(), done, done, done, done], ["fix it"]);
    expect(run.code).toBe(0);
    const [first, second] = run.provider.agentRequests;
    expect(first?.messages.some((message) => message.content === VERIFY_GATE_NUDGE_TEXT)).toBe(false);
    expect(second?.messages.some((message) => message.content === VERIFY_GATE_NUDGE_TEXT)).toBe(false);
    const third = run.provider.agentRequests[2];
    // Chat may add its own system context after the user turn; the reminder is the request's last user message.
    expect(third?.messages.filter((message) => message.role === "user").at(-1)).toMatchObject({ content: VERIFY_GATE_NUDGE_TEXT, metadata: { runtimeContinuation: "verify_before_finish" } });
  });

  it("with the agent running nothing after its change, maxNudges reminders, then the next answer ends the turn and counts an override", async () => {
    const dones = Array.from({ length: CHAT_HEADLESS_VERIFY_GATE_MAX_NUDGES + 1 }, () => done);
    const run = await runChat([write(), ...dones], ["fix it"]);
    expect(run.code).toBe(0);
    expect(run.provider.agentRequests).toHaveLength(CHAT_HEADLESS_VERIFY_GATE_MAX_NUDGES + 2);
    expect(run.provider.reminders()).toHaveLength(CHAT_HEADLESS_VERIFY_GATE_MAX_NUDGES);
    expect(run.record?.content).toBe("Done.");
    expect(run.record?.verifyGate).toMatchObject({ nudges: CHAT_HEADLESS_VERIFY_GATE_MAX_NUDGES, overridden: 1, qualifyingChecks: 0 });
  });

  it("in a workdir without tests, a successful substantive command after the change clears the gate", async () => {
    const run = await runChat([write(), call("terminal_exec", { command: "node -e \"console.log(42)\"" }, "check-1"), done], ["fix it"], { tests: false });
    expect(run.code).toBe(0);
    expect(run.provider.agentRequests).toHaveLength(3);
    expect(run.provider.reminders()).toHaveLength(0);
    expect(run.record?.verifyGate).toMatchObject({ nudges: 0, overridden: 0, fallback: true });
  });

  it("a typecheck after the change, then a read-only git status, ends the turn at its answer with no reminder", async () => {
    const files = { "package.json": JSON.stringify({ name: "app", scripts: { typecheck: "node -e \"process.exit(0)\"" } }) };
    const script = [write(), call("shell", { command: "npm run typecheck" }, "check-1"), call("shell", { command: "ls -la && git status --short" }, "status-1"), { content: "Fixed it; the typecheck passes." }];
    const run = await runChat(script, ["fix it"], { files });
    expect(run.code).toBe(0);
    expect(run.provider.agentRequests).toHaveLength(4);
    expect(run.provider.reminders()).toHaveLength(0);
    expect(run.record?.content).toBe("Fixed it; the typecheck passes.");
    expect(run.record?.verifyGate).toMatchObject({ nudges: 0, overridden: 0, qualifyingChecks: 1 });
  });

  it("a change after the passing typecheck still gets the reminder", async () => {
    const files = { "package.json": JSON.stringify({ name: "app", scripts: { typecheck: "node -e \"process.exit(0)\"" } }) };
    const script = [write(), call("shell", { command: "npm run typecheck" }, "check-1"), write("write-2"), done, done];
    const run = await runChat(script, ["fix it"], { files });
    expect(run.code).toBe(0);
    expect(run.provider.reminders()).toHaveLength(1);
  });

  it("a read-only one-shot in a workdir with tests gets no reminder: the read and the answer are its only requests", async () => {
    const run = await runChat([call("file_read", { path: "test_x.py" }, "read-1"), { content: "The test checks that ANSWER is 42." }], ["what does the test check?"]);
    expect(run.code).toBe(0);
    expect(run.provider.agentRequests).toHaveLength(2);
    expect(run.provider.agentRequests.flatMap((request) => request.messages).some((message) => message.content === VERIFY_GATE_NUDGE_TEXT)).toBe(false);
    expect(run.record?.verifyGate).toMatchObject({ verifyGateEvaluations: 1, nudges: 0, overridden: 0 });
  });

  it("--verify-gate off ends the changed-file run at its first answer, with no reminder and no gate counters", async () => {
    const run = await runChat([write(), done], ["--verify-gate", "off", "fix it"]);
    expect(run.code).toBe(0);
    expect(run.provider.agentRequests).toHaveLength(2);
    expect(run.provider.reminders()).toHaveLength(0);
    expect(run.record?.content).toBe("Done.");
    expect(run.record !== undefined && "verifyGate" in run.record).toBe(false);
  });

  it("the chat config's verifyGate off turns the gate off, and --verify-gate on overrides it", async () => {
    const off = await runChat([write(), done], ["fix it"], { homeConfig: { verifyGate: "off" } });
    expect(off.code).toBe(0);
    expect(off.provider.agentRequests).toHaveLength(2);
    expect(off.record !== undefined && "verifyGate" in off.record).toBe(false);
    const dones = Array.from({ length: CHAT_HEADLESS_VERIFY_GATE_MAX_NUDGES + 1 }, () => done);
    const on = await runChat([write(), ...dones], ["--verify-gate", "on", "fix it"], { homeConfig: { verifyGate: "off" } });
    expect(on.provider.reminders()).toHaveLength(CHAT_HEADLESS_VERIFY_GATE_MAX_NUDGES);
    expect(on.record?.verifyGate).toMatchObject({ nudges: CHAT_HEADLESS_VERIFY_GATE_MAX_NUDGES, overridden: 1 });
  });

  it("a --verify-gate value other than on or off is refused before any model request", async () => {
    const run = await runChat([done], ["--verify-gate", "maybe", "fix it"]);
    expect(run.code).toBe(2);
    expect(run.provider.agentRequests).toHaveLength(0);
  });

  it("an interactive line-mode turn is not gated", async () => {
    const run = await runChat([write(), done], [], { stdin: ["fix it", "/exit"] });
    expect(run.code).toBe(0);
    expect(run.provider.agentRequests).toHaveLength(2);
    expect(run.provider.verifierRequests).toHaveLength(0);
    expect(run.provider.reminders()).toHaveLength(0);
    expect(run.record !== undefined && "verifyGate" in run.record).toBe(false);
  });

  it("--verify-gate off guarantees zero omega-contract-verifier requests even if OMEGA_CONTRACT_VERIFIER=on", async () => {
    const run = await runChat([write(), done], ["--verify-gate", "off", "fix it"], { extraEnv: { OMEGA_CONTRACT_VERIFIER: "on" } });
    expect(run.code).toBe(0);
    expect(run.provider.agentRequests).toHaveLength(2);
    expect(run.provider.verifierRequests).toHaveLength(0);
    const flagged = await runChat([write(), done], ["--verify-gate", "off", "--contract-verifier", "on", "fix it"]);
    expect(flagged.code).toBe(0);
    expect(flagged.provider.verifierRequests).toHaveLength(0);
    const bad = await runChat([done], ["--contract-verifier", "maybe", "fix it"]);
    expect(bad.code).toBe(2);
    expect(bad.provider.agentRequests).toHaveLength(0);
    expect(bad.provider.verifierRequests).toHaveLength(0);
  });

  it("default without --contract-verifier sends zero omega-contract-verifier requests even when code edits run substantive verification", async () => {
    const run = await runChat([write(), call("terminal_exec", { command: "node -e \"console.log(42)\"" }, "check-default"), done], ["fix it"], { tests: false });
    expect(run.code).toBe(0);
    expect(run.provider.agentRequests).toHaveLength(3);
    expect(run.provider.verifierRequests).toHaveLength(0);
  });

  it("when --contract-verifier on is opted in, verify_shell routes through the same approveTool gate as terminal_exec", async () => {
    const verifierToolOutputs: string[] = [];
    const { workspace, env } = workspaceWith({ tests: false });
    const keepFile = path.join(workspace, "keep.txt");
    writeFileSync(keepFile, "secret\n", "utf8");
    chmodSync(keepFile, 0o644);
    const confirmCommands: string[] = [];
    const provider = new ScriptedChatProvider(
      [
        call("terminal_exec", { command: "chmod -R 777 ." }, "solver-chmod"),
        write(),
        call("terminal_exec", { command: "node -e \"console.log(42)\"" }, "check-1"),
        done
      ],
      (request, idx) => {
        if (idx === 0) {
          return { content: "", toolCalls: [{ id: "cv-chmod", name: "verify_shell", arguments: { command: "chmod -R 777 ." } }] };
        }
        const toolMsg = [...request.messages].reverse().find((m) => m.role === "tool");
        if (typeof toolMsg?.content === "string") verifierToolOutputs.push(toolMsg.content);
        return { content: "CONTRACT_VERDICT: PASS\nVERIFIED: verified without forbidden chmod" };
      }
    );
    const code = await chatCommand(["--json", "--model", provider.id, "--session", "headless-gate", "--contract-verifier", "on", "fix it"], {
      stdout: { write: () => true },
      isTty: false,
      env,
      provider,
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      sleep: async () => {},
      confirm: async (req) => { confirmCommands.push(req.command); return !req.command.includes("chmod"); }
    });
    expect(code).toBe(0);
    expect(provider.verifierRequests).toHaveLength(2);
    expect(confirmCommands.filter((c) => c.includes("chmod"))).toHaveLength(2);
    expect(statSync(keepFile).mode & 0o777).toBe(0o644);
    expect(verifierToolOutputs[0]).toContain('"denied":true');
  });
});
