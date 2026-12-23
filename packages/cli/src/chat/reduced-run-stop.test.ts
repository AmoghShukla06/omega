/**
 * Fail fast (lead ruling on L02-F01b open question 1): a run in a REDUCED directory that nobody can answer stops at the
 * first command, network tool or forge tool, before it runs, and its record shows the stop, never a success.
 *
 * Before this, `omega chat` with nobody to answer had the call refused and went on: the model read the refusal, said
 * "done", and the session exited 0. A one-shot prompt in a terminal printed an approval card it then answered "no" to
 * itself. A chat whose stdout is a terminal but whose stdin is a script read the next scripted line as the answer, and
 * with no next line waited for one forever. The cases below are those runs, through the real `chatCommand`, plus the
 * rule itself and what core records for it. No network: the command tool runs in a throwaway workspace, and the network
 * tool is a recorder.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createOmega,
  InMemoryMemoryStore,
  InMemoryTraceSink,
  isTransientModelError,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type RuntimeContext,
  type ToolApprovalRequest,
  type ToolCall,
  type ToolDefinition
} from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { recordDirectoryTrustDecision, type DirectoryTrustDecision } from "./directory-trust.js";
import { isTransientChatError } from "./retry-policy.js";
import {
  REDUCED_DIRECTORY_STOPPED_CODE,
  ReducedDirectoryRunStopped,
  chatNobodyCanAnswer,
  reducedRoutedCallKind,
  stopReducedCallsNobodyCanAnswer,
  type ReducedRunStopLatch
} from "./reduced-run-stop.js";
import { reducedNetworkApprovalRequirement } from "./unattended-trust-gate.js";
import type { ChatConfirmRequest } from "./types.js";

const TRUST_COMMAND = "omega permissions trust-directory trusted";
const cleanup: (() => void)[] = [];

beforeEach(() => {
  vi.stubEnv("OMEGA_OFFLINE", "1");
  vi.stubEnv("OMEGA_SEMANTIC_RECALL", "");
  const home = mkdtempSync(path.join(tmpdir(), "omega-run-stop-home-"));
  vi.stubEnv("OMEGA_HOME", home);
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const undo of cleanup.splice(0)) undo();
});

function workspaceWith(decision: DirectoryTrustDecision | undefined): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-run-stop-ws-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "notes.txt"), "notes\n");
  if (decision !== undefined) recordDirectoryTrustDecision({ workspaceRoot: dir, decision, sessionId: "ceremony", env: process.env });
  return dir;
}

const request = (toolName: string, annotations?: ToolApprovalRequest["annotations"]): ToolApprovalRequest => ({
  id: `a-${toolName}`,
  toolName: toolName as ToolApprovalRequest["toolName"],
  callId: `c-${toolName}`,
  arguments: {},
  reason: "test",
  ...(annotations !== undefined ? { annotations } : {})
});
const networkPermission = { id: "net", label: "network", surface: "gateway", grants: ["read"], scope: "network", reason: "lookup", risk: "low", duration: "per-call" } as const;
const context = {} as RuntimeContext;

describe("the rule: what stops, and when", () => {
  it("classifies commands by name, forge tools by membership, and network tools by declaration; a local read is none", () => {
    for (const name of ["terminal_exec", "shell", "bash", "run_command", "exec", "terminal.exec"]) expect(reducedRoutedCallKind(request(name)), name).toBe("command");
    expect(reducedRoutedCallKind(request("fetch_url", { readOnly: true, openWorld: true }))).toBe("network");
    expect(reducedRoutedCallKind(request("docs_lookup", { readOnly: true, risk: "low", permissions: [networkPermission] }))).toBe("network");
    expect(reducedRoutedCallKind(request("forge_tool"), (name) => name === "forge_tool")).toBe("forge");
    expect(reducedRoutedCallKind(request("forged_sender"), (name) => name === "forged_sender")).toBe("forge");
    expect(reducedRoutedCallKind(request("file_read", { readOnly: true }))).toBeUndefined();
    expect(reducedRoutedCallKind(request("file_write", { destructive: true }))).toBeUndefined();
  });

  it("stops a routed call in a reduced directory before the gate sees it; everything else reaches the gate", async () => {
    const seen: string[] = [];
    const gate = async (call: ToolApprovalRequest) => {
      seen.push(String(call.toolName));
      return { approved: false, reason: "gate" };
    };
    let reduced = true;
    let fullAccess = false;
    const latch: ReducedRunStopLatch = {};
    const handler = stopReducedCallsNobodyCanAnswer(gate, {
      trustAllowsAutoApprovals: () => !reduced,
      fullAccess: () => fullAccess,
      directory: workspaceWith(undefined),
      why: "this session has no terminal",
      latch
    });
    await expect(handler(request("terminal_exec"), context)).rejects.toBeInstanceOf(ReducedDirectoryRunStopped);
    await expect(handler(request("web_search", { openWorld: true }), context)).rejects.toThrow(/Stopped: web_search reaches the network/);
    expect(latch.stopped?.toolName).toBe("terminal_exec");
    await handler(request("file_write", { destructive: true }), context);
    expect(seen).toEqual(["file_write"]);
    fullAccess = true;
    await handler(request("terminal_exec"), context);
    fullAccess = false;
    reduced = false;
    await handler(request("terminal_exec"), context);
    expect(seen).toEqual(["file_write", "terminal_exec", "terminal_exec"]);
  });

  it("the stop names the trust command, is never retried as transient, and carries a code core can record", () => {
    const stop = new ReducedDirectoryRunStopped({ toolName: "fetch_url", kind: "network", directory: "/work/repo", why: "this session has no terminal" });
    expect(stop.message).toBe(
      "Stopped: fetch_url reaches the network, and this directory is running REDUCED (directory trust), so it asks before it runs, " +
        "but nobody can answer this run (this session has no terminal). fetch_url did not run. To allow it, run " +
        `\`${TRUST_COMMAND}\` in /work/repo, at a terminal, or run the task from \`omega chat\` at a terminal, which can ask you first.`
    );
    expect(stop).toMatchObject({ name: "ReducedDirectoryRunStopped", code: REDUCED_DIRECTORY_STOPPED_CODE, retryable: false });
    // The message says "network", which the generic classifier reads as a transient fault; the typed veto wins.
    expect(isTransientModelError(new Error(stop.message))).toBe(true);
    expect(isTransientChatError(stop)).toBe(false);
  });

  it("who can answer the line-mode gate: a confirm handler, or a terminal on both ends", () => {
    expect(chatNobodyCanAnswer({ confirm: async () => false }, false)).toBeUndefined();
    expect(chatNobodyCanAnswer({}, false)).toBe("this session has no terminal");
    expect(chatNobodyCanAnswer({ oneShot: true }, true)).toBe("a prompt given as an argument reads no answer");
    expect(chatNobodyCanAnswer({ stdinIsTty: false }, true)).toBe("its input is a script, not a terminal");
    expect(chatNobodyCanAnswer({ stdinIsTty: true }, true)).toBeUndefined();
    expect(chatNobodyCanAnswer({ stdin: (async function* () {})() }, true)).toBeUndefined();
  });

  it("core ends the run at the call: tool.approval.requested, then run.failed with the stop's class and code, no run.finished", async () => {
    let executed = 0;
    const lookup: ToolDefinition = {
      name: "docs_lookup" as ToolDefinition["name"],
      description: "Look a term up in a documentation service",
      inputSchema: { type: "object", properties: { q: { type: "string" } } },
      annotations: { readOnly: true, risk: "low", approval: { mode: "never" }, permissions: [networkPermission] },
      execute: () => {
        executed += 1;
        return "sent";
      }
    };
    const provider: ModelProvider = {
      id: "stop-fixture",
      supports: ["text"],
      async generate(modelRequest: ModelRequest): Promise<ModelResponse> {
        return modelRequest.messages.some((message) => message.role === "tool")
          ? { content: "done" }
          : { content: "", toolCalls: [{ id: "lookup-1", name: "docs_lookup" as ToolCall["name"], arguments: { q: "notes" } }] };
      }
    };
    const trace = new InMemoryTraceSink();
    const reduced = () => false;
    const app = createOmega({
      providers: [provider],
      memory: new InMemoryMemoryStore(),
      tools: [lookup],
      trace,
      approvalRequired: reducedNetworkApprovalRequirement(reduced),
      approveTool: stopReducedCallsNobodyCanAnswer(async () => ({ approved: true }), {
        trustAllowsAutoApprovals: reduced,
        directory: workspaceWith(undefined),
        why: "this session has no terminal"
      })
    });
    const agent = { id: "a", name: "A", instructions: "x", model: provider.id, tools: ["docs_lookup"] };
    await expect(app.runtime.run(agent, { input: "look it up" })).rejects.toBeInstanceOf(ReducedDirectoryRunStopped);
    expect(executed).toBe(0);
    const kinds = trace.events.map((event) => event.kind);
    expect(kinds).toContain("tool.approval.requested");
    expect(kinds).not.toContain("run.finished");
    expect(trace.events.find((event) => event.kind === "tool.approval.requested")?.data).toMatchObject({ toolName: "docs_lookup" });
    expect(trace.events.find((event) => event.kind === "run.failed")?.data).toMatchObject({
      errorClass: "ReducedDirectoryRunStopped",
      errorCode: REDUCED_DIRECTORY_STOPPED_CODE
    });
  });
});

const SIDE_AGENTS = new Set(["harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier", "chat-metacognition-monitor"]);
const SKEPTIC = 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}';

/** Calls `terminal_exec ls` once, then answers "FINAL ANSWER: done"; records each turn's input and when the call went out. */
class ListOnceProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  readonly inputs: string[] = [];
  private calledResolve: () => void = () => {};
  readonly called = new Promise<void>((resolve) => { this.calledResolve = resolve; });
  private step = 0;
  constructor(readonly id: string) {}
  private response(request: ModelRequest): ModelResponse {
    if (SIDE_AGENTS.has(request.agent.id)) return { content: SKEPTIC };
    if (request.tools.length === 0 || request.toolChoice === "none") return { content: "done" };
    const users = (request.messages as readonly Message[]).filter((message) => message.role === "user").map((message) => JSON.stringify(message.content));
    this.inputs.push(users.at(-1) ?? "");
    this.step += 1;
    if (this.step === 1) {
      this.calledResolve();
      return { content: "", toolCalls: [{ id: "ls-1", name: "terminal_exec" as ToolCall["name"], arguments: { command: "ls" } }] };
    }
    return { content: "FINAL ANSWER: done" };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

interface ChatRun {
  readonly exitCode: number;
  readonly out: string;
  readonly records: readonly Record<string, unknown>[];
  readonly provider: ListOnceProvider;
}

async function chatRun(input: {
  readonly decision: DirectoryTrustDecision | undefined;
  readonly args: readonly string[];
  readonly io: { readonly isTty: boolean; readonly stdinIsTty?: boolean; readonly stdin?: AsyncIterable<string>; readonly confirm?: (request: ChatConfirmRequest) => Promise<boolean> };
  readonly provider?: ListOnceProvider;
}): Promise<ChatRun> {
  const workspace = workspaceWith(input.decision);
  const provider = input.provider ?? new ListOnceProvider(`run-stop-${input.decision ?? "undecided"}`);
  const buffer: string[] = [];
  const exitCode = await chatCommand(["--json", "--model", provider.id, ...input.args], {
    stdout: { write: (value: string) => { buffer.push(value); return true; } },
    provider,
    workspace,
    env: process.env,
    ...input.io
  });
  const out = buffer.join("");
  const records = out.split("\n").filter((line) => line.startsWith("{") && line.includes("\"turn\"")).map((line) => JSON.parse(line) as Record<string, unknown>);
  return { exitCode, out, records, provider };
}

async function* lines(...values: string[]): AsyncIterable<string> {
  for (const value of values) yield value;
}

/** The run stopped at `ls`: exit 1, one record that says so and names the trust command, and no success record. */
function expectStoppedAtCommand(run: ChatRun): void {
  expect(run.exitCode).toBe(1);
  expect(run.records).toHaveLength(1);
  expect(run.records[0]).toMatchObject({ stopReason: "failed", sessionId: expect.stringMatching(/./u), stopped: { code: REDUCED_DIRECTORY_STOPPED_CODE, tool: "terminal_exec", kind: "command" } });
  expect(String(run.records[0]?.error)).toContain(TRUST_COMMAND);
  expect(run.records[0]?.toolResults).toBeUndefined();
  expect(run.out).not.toContain("FINAL ANSWER");
}

describe("omega chat, REDUCED directory, nobody to answer: the run stops at the first command and exits 1", () => {
  it("a piped session: stops at `ls`, and the next scripted prompt never runs", async () => {
    const run = await chatRun({ decision: "reduced", args: ["--session", "piped"], io: { isTty: false, stdin: lines("list the files", "and then summarise them", "/exit") } });
    expectStoppedAtCommand(run);
    expect(run.provider.inputs).toHaveLength(1);
  }, 120_000);

  it("a one-shot prompt in a terminal: stops at `ls` instead of printing a card it answers itself", async () => {
    const run = await chatRun({ decision: "reduced", args: ["list the files"], io: { isTty: true } });
    expectStoppedAtCommand(run);
    expect(run.out).not.toContain("Safety approval required");
  }, 120_000);

  it("a script on stdin under a terminal: stops at `ls` instead of waiting for an answer nobody types", async () => {
    let release: (value: string) => void = () => {};
    const held = new Promise<string>((resolve) => { release = resolve; });
    async function* script(): AsyncIterable<string> {
      yield "list the files";
      yield await held; // the script has nothing more to say; a gate that reads an answer here waits
    }
    const provider = new ListOnceProvider("run-stop-scripted");
    const pending = chatRun({ decision: "reduced", args: ["--session", "scripted"], io: { isTty: true, stdinIsTty: false, stdin: script() }, provider });
    const sent = await Promise.race([provider.called.then(() => "sent"), pending.then(() => "settled before the call")]);
    expect(sent).toBe("sent");
    // From the moment `ls` goes out, the run has 20 s to end; one that reads an answer from the script waits forever.
    const settled = await Promise.race([pending.then(() => "settled"), new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 20_000))]);
    release("/exit");
    const run = await pending;
    expect(settled, "the run must not wait on an approval nobody can answer").toBe("settled");
    expectStoppedAtCommand(run);
  }, 180_000);

  it("controls: with someone to answer it asks; full access and a trusted directory run `ls`; all exit 0", async () => {
    const asked: string[] = [];
    const ask = await chatRun({
      decision: "reduced",
      args: ["--session", "ask"],
      io: { isTty: false, stdin: lines("list the files", "/exit"), confirm: async (request) => { asked.push(request.command); return false; } }
    });
    expect(ask.exitCode).toBe(0);
    expect(asked).toEqual(["ls"]);
    expect(ask.records[0]).not.toHaveProperty("stopped");
    for (const [decision, args] of [["reduced", ["--dangerously-allow-all-tools"]], ["trusted", []]] as const) {
      const run = await chatRun({ decision, args: ["--session", `ctl-${decision}`, ...args], io: { isTty: false, stdin: lines("list the files", "/exit") } });
      expect(run.exitCode, decision).toBe(0);
      expect(run.records[0], decision).not.toHaveProperty("stopped");
      expect(JSON.stringify(run.records[0]?.toolResults), decision).toContain("\"ok\":true");
    }
  }, 180_000);
});
