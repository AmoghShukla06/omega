/**
 * SUB-5 round 4: walk-lead blind grade r1 of the orchestration-script surface reachable without a sandbox host.
 * Each test pins one graded item (G1-G5, H1, H5, H7, H8). Every run here uses the inline host or a fake host that
 * fails to open, and a fake lane launcher; no model or provider is called.
 */
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileOmegaDurableTaskJournalStore, type JsonObject, type LocalSandbox, type SandboxNetworkNoneHostInput, type ToolApprovalRequest, type ToolDefinition, type ToolExecutionContext } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { makeChatApproveTool } from "./approval-gate.js";
import type { ChatPermissionMode } from "./operator-state.js";
import { orchestrationJournalPath } from "./orchestration-script-journal.js";
import { createInlineInterpreterHost } from "./orchestration-script-inline-host.test-helper.js";
import { createOrchestrationScriptTool } from "./orchestration-script-tool.js";
import { FakeLaneLauncher, RUN_A, RUN_B, TEST_ROSTER } from "./orchestration-script.test-helper.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";
import { renderToolResultCard } from "./stream-records.js";
import { chatNetworkNoneNotice, chatSandboxReceipt } from "./sandbox-policy.js";
import { previewToolResult } from "./tui/tool-output-preview.js";
import { failingHostResult, SANDBOX_UNAVAILABLE_REASON } from "./orchestration-script-walk-r4.test-helper.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-walk-r4-"));
  roots.push(root);
  return root;
}

const CHAT = { sessionId: "walk-r4-fixture", userId: "fixture-operator" };
const context = (toolCallId?: string): ToolExecutionContext => ({ ...CHAT, ...(toolCallId !== undefined ? { toolCallId } : {}) }) as ToolExecutionContext;

describe("G1: a sandbox_unavailable refusal in line mode", () => {
  it("shows the refusal outcome, the code sandbox_unavailable and the reason, not `run_orchestration_script ok`", async () => {
    const content = await failingHostResult();
    expect(content).toMatchObject({ ok: false, reason: "sandbox_unavailable" });
    // The runtime records a tool that returned (did not throw) as ok: true; the card must read the payload.
    const card = renderToolResultCard({ id: "call-g1", name: "run_orchestration_script", ok: true, content });
    expect(card).not.toMatch(/run_orchestration_script ok\b/u);
    expect(card).toMatch(/\brefused\b/u);
    expect(card).toContain("sandbox_unavailable");
    expect(card).toContain(SANDBOX_UNAVAILABLE_REASON);
  });
});

/** Runs one `/scripts` line with scripts off (no live registry) and returns what it printed. */
async function scriptsOff(root: string, env: Record<string, string>, line = "/scripts"): Promise<string> {
  const { createOrchestrationScriptSlashCommands } = await import("./orchestration-script-slash.js");
  let text = "";
  const io = { env, stdout: { write: (chunk: string) => { text += chunk; return true; } } } as never;
  const commands = createOrchestrationScriptSlashCommands<{ pendingTurnInput: string | undefined }>({
    io, json: false, workspaceRoot: root, getRuns: () => undefined, now: () => 5_000
  });
  const command = commands.find((candidate) => candidate.name === "/scripts");
  if (command === undefined) throw new Error("/scripts is not registered");
  await command.run(line, { pendingTurnInput: undefined });
  return text;
}

describe("G2: the /scripts off notice names the setting that turned scripts off", () => {
  it("with OMEGA_ORCHESTRATION_SCRIPTS=off it names that env setting and how to change it, not the start flag", async () => {
    const text = await scriptsOff(workspace(), { OMEGA_ORCHESTRATION_SCRIPTS: "off" });
    expect(text).toContain("Code scripts are off: OMEGA_ORCHESTRATION_SCRIPTS=off is set in the environment, and it outranks --orchestration-scripts.");
    // The restart guidance must change the env switch instead of offering the flag by itself.
    expect(text).not.toContain("/exit and run omega chat --orchestration-scripts");
    expect(text).toMatch(/unset OMEGA_ORCHESTRATION_SCRIPTS|OMEGA_ORCHESTRATION_SCRIPTS=1/u);
  });
});

/** The tool on file journals under `root`, as chat builds it. */
function fileTool(root: string, mode: ChatPermissionMode = "default"): ToolDefinition {
  const launcher = new FakeLaneLauncher();
  return createOrchestrationScriptTool({
    permissionMode: () => mode,
    getLauncher: () => launcher,
    getSubagents: () => TEST_ROSTER,
    openJournal: (runId) => new FileOmegaDurableTaskJournalStore(orchestrationJournalPath(root, runId)),
    journalPath: (runId) => orchestrationJournalPath(root, runId),
    host: createInlineInterpreterHost(),
    env: {},
    newRunId: () => RUN_A
  });
}

function approvalRequest(tool: ToolDefinition, callId: string, args: JsonObject): ToolApprovalRequest {
  return {
    id: `approval-${callId}`, toolName: tool.name, callId, arguments: args, reason: "high-risk tool",
    ...(tool.annotations?.risk !== undefined ? { risk: tool.annotations.risk } : {}),
    ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {})
  } as ToolApprovalRequest;
}

/** The chat approval gate over the workspace `root`; `answer` is the operator's choice on any card shown. */
function gate(root: string, answer: boolean | ((request: ChatConfirmRequest) => boolean), mode: ChatPermissionMode = "default") {
  const asked: ChatConfirmRequest[] = [];
  const sandbox = { root, async readFile(): Promise<string> { return ""; }, inspectCommand: () => ({ unresolved: [] }) } as unknown as LocalSandbox;
  const io = {
    env: {},
    workspace: root,
    confirm: async (request: ChatConfirmRequest) => {
      asked.push(request);
      return typeof answer === "function" ? answer(request) : answer;
    }
  } as unknown as ChatCommandIo;
  const approve = makeChatApproveTool(io, true, sandbox, false, () => [], undefined, undefined, () => mode, undefined, () => true, undefined, undefined, () => TEST_ROSTER);
  return { approve: (request: ToolApprovalRequest) => approve(request, CHAT), asked };
}

const NEVER_RAN = "osr-neverexistedaaa2";

describe("G3: a runId that matches no journal is refused before any approval card", () => {
  it("refuses an unknown runId with run_not_found and shows no card, and still shows the relaunch card for a journaled run", async () => {
    const root = workspace();
    const tool = fileTool(root);
    const { approve, asked } = gate(root, true);
    const unknown = await approve(approvalRequest(tool, "call-g3-unknown", { script: 'return await agent("hello");', runId: NEVER_RAN }));
    // No card that reads "Run: relaunch of osr-neverexistedaaa2" for what would be attempt 1 of a new run.
    expect(asked.map((request) => request.detail ?? "").filter((detail) => detail.includes(`relaunch of ${NEVER_RAN}`))).toEqual([]);
    expect(asked).toHaveLength(0);
    expect(unknown.approved).toBe(false);
    expect(unknown.reason).toContain("run_not_found");
    expect(unknown.reason).toContain(NEVER_RAN);

    // Seed a journal with a separately approved new run. A relaunch of that run still shows its card.
    const input = { script: 'return await agent("hello");' };
    const seedCall = "call-g3-seed";
    const seed = gate(root, true);
    expect((await seed.approve(approvalRequest(tool, seedCall, input))).approved).toBe(true);
    const first = await tool.execute(input, context(seedCall)) as JsonObject;
    expect(first.status).toBe("done");
    const relaunch = await approve(approvalRequest(tool, "call-g3-known", { ...input, runId: RUN_A }));
    expect(relaunch.approved).toBe(true);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.detail).toContain(`Run: relaunch of ${RUN_A}`);
  });
});

describe("G4: once is not offered for a script the run will refuse", () => {
  it("a script that names a write agent (editor, scope all) gets no card with once; the gate refuses it and names the agent", async () => {
    const root = workspace();
    const tool = fileTool(root);
    const { approve, asked } = gate(root, true);
    const decision = await approve(approvalRequest(tool, "call-g4-editor", { script: 'return await agent("fix the bug", { agent: "editor" });' }));
    // The run starts lanes only for read-only roster agents, so approving once here buys a refusal.
    expect(asked.filter((request) => request.refusalReason === undefined)).toEqual([]);
    expect(decision.approved).toBe(false);
    expect(decision.reason).toContain("editor");
    expect(decision.reason).toMatch(/read-only/u);
  });
});

describe("G5: the decline text matches the choices the script card shows", () => {
  it("after deny on a script card (deny and once only) the full-screen tool card does not tell the operator to choose session", async () => {
    const root = workspace();
    const tool = fileTool(root);
    const { approve, asked } = gate(root, (request) => {
      request.reportDecline?.("denied");
      return false;
    });
    const decision = await approve(approvalRequest(tool, "call-g5", { script: 'return await agent("hello");' }));
    expect(asked).toHaveLength(1);
    expect(asked[0]!.grants).toEqual([]);
    expect(decision.approved).toBe(false);
    const { output } = previewToolResult({ id: "call-g5", name: tool.name, ok: false, content: null, error: decision.reason ?? "" });
    expect(output).toContain("you chose deny");
    // The script card offers once or deny; no session choice exists on it.
    expect(output).not.toMatch(/\bsession\b/u);
    expect(output).toMatch(/\bonce\b/u);
  });
});

describe("H1: args_too_large in full-access mode", () => {
  it("returns a user-facing message that names the args limit, not a bare code", async () => {
    const root = workspace();
    const tool = fileTool(root, "full-access");
    // Over the 64 KiB serialized limit of a run; full-access approves without a card, so the card's own cap is not met.
    const args = { blob: "x".repeat(70 * 1024) };
    const input = { script: "return args.blob.length;", args };
    const { approve, asked } = gate(root, false, "full-access");
    expect((await approve(approvalRequest(tool, "call-h1", input))).approved).toBe(true);
    expect(asked).toHaveLength(0);
    const result = await tool.execute(input, context("call-h1")) as JsonObject;
    expect(result).toMatchObject({ ok: false, status: "refused", reason: "args_too_large" });
    expect(typeof result.error).toBe("string");
    expect(result.error as string).toMatch(/\bargs\b/iu);
    expect(result.error as string).toMatch(/64 KiB|65536|65,536/u);
  });
});

/** A journal of RUN_A in `root`, copied whole to RUN_B's place: the copy names another run. */
async function copiedJournal(root: string): Promise<void> {
  const first = await fileTool(root, "full-access").execute({ script: 'return await agent("hello");' }, context()) as JsonObject;
  expect(first.status).toBe("done");
  cpSync(path.dirname(orchestrationJournalPath(root, RUN_A)), path.dirname(orchestrationJournalPath(root, RUN_B)), { recursive: true });
}

describe("H5: a refused run returns no resume hint", () => {
  it("a run refused with orchestration_scripts_off carries no statusHint", async () => {
    const content = await failingHostResult("scripts_disabled", "orchestration scripts are switched off");
    expect(content).toMatchObject({ ok: false, status: "refused", reason: "orchestration_scripts_off" });
    expect(content.statusHint).toBeUndefined();
  });

  it("a run refused with journal_binding_mismatch carries no statusHint", async () => {
    const root = workspace();
    await copiedJournal(root);
    const refused = await fileTool(root, "full-access").execute({ script: 'return await agent("hello");', runId: RUN_B }, context()) as JsonObject;
    expect(refused).toMatchObject({ ok: false, status: "refused", reason: "journal_binding_mismatch" });
    expect(refused.statusHint).toBeUndefined();
  });
});

describe("H7: /scripts lists a copied journal with its mismatch state", () => {
  it("the copy of RUN_A's journal under RUN_B is listed, marked as a mismatch, next to RUN_A", async () => {
    const root = workspace();
    await copiedJournal(root);
    const text = await scriptsOff(root, {}, "/scripts list");
    expect(text).not.toContain("No orchestration script runs in this workspace.");
    const lines = text.split("\n").map((line) => line.replace(/^\d+\. /u, ""));
    expect(lines.filter((line) => line.startsWith(RUN_A))).toHaveLength(1);
    const copy = lines.filter((line) => line.startsWith(RUN_B));
    expect(copy).toHaveLength(1);
    expect(copy[0]).toMatch(/mismatch/iu);
  });
});

describe("H8: the startup note on a host that restricts unprivileged user namespaces", () => {
  // Ubuntu 24.04's default, simulated through the namespace probe's seam; Docker is absent.
  const restricted: SandboxNetworkNoneHostInput = {
    platform: "linux",
    probeNamespace: () => ({
      ok: false as const,
      reason: "an unprivileged network namespace could not be created; this host sets kernel.apparmor_restrict_unprivileged_userns=1, which restricts unprivileged user namespaces",
      restriction: { sysctl: "kernel.apparmor_restrict_unprivileged_userns", value: "1", allow: "0" }
    }),
    probeDocker: () => ({ usable: false, reason: "no docker executable on PATH" })
  };

  it("points to the docker backend and does not suggest a host-wide sysctl change", () => {
    const notice = chatNetworkNoneNotice(chatSandboxReceipt("/", [], { networkHost: restricted }).networkNone);
    expect(notice).toBeDefined();
    expect(notice).toMatch(/docker/iu);
    expect(notice).not.toMatch(/sysctl -w|sudo/u);
    expect(notice).not.toContain("host-wide");
  });
});
