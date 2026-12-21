/**
 * slice 1: the chat approval gate raises the orchestration-script card for `run_orchestration_script`
 * (the tool whose provenance source is `@omega/cli/chat/orchestration-script-tool`). The card carries the whole
 * escaped script as its detail and offers once or deny only (`grants: []`); a script the card cannot show whole is
 * denied without a card, with the reason code. An approval records the sha256 of the shown bytes under the call id,
 * and the tool refuses a different script under that id. No model or provider is called.
 */
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { JsonObject, LocalSandbox, ToolApprovalRequest, ToolDefinition, ToolExecutionContext } from "@omega/core";
import { FileOmegaDurableTaskJournalStore, InMemoryOmegaDurableTaskJournalStore } from "@omega/core";
import { describe, expect, it } from "vitest";
import { makeChatApproveTool, renderConfirmGate } from "./approval-gate.js";
import type { ChatPermissionMode } from "./operator-state.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";
import { orchestrationJournalPath } from "./orchestration-script-journal.js";
import type { CreateOrchestrationScriptToolOptions } from "./orchestration-script-tool.js";
import { FakeLaneLauncher, RUN_A, RUN_B, TEST_ROSTER } from "./orchestration-script.test-helper.js";

const CHAT = { sessionId: "card-gate-fixture", userId: "operator" };
const loadCard = () => import("./orchestration-script-card.js");
const fixtureSandbox = (root: string) => ({ root, async readFile(): Promise<string> { return ""; }, inspectCommand: () => ({ unresolved: [] }) }) as unknown as LocalSandbox;
const sandbox = fixtureSandbox("/work");

const SCRIPT = [
  'phase("scan");',
  'const notes = await parallel(args.files, (f) => agent("Summarise " + f, { agent: "scout", label: f }));',
  'phase("review");',
  'const verdict = await agent("Review these notes:\\n" + notes.join("\\n"));',
  'log("reviewed", notes.length);',
  "return { notes, verdict };"
].join("\n");

async function buildTool(overrides: Partial<CreateOrchestrationScriptToolOptions> = {}): Promise<ToolDefinition> {
  const [{ createOrchestrationScriptTool }, { createInlineInterpreterHost }] = await Promise.all([
    import("./orchestration-script-tool.js"),
    import("./orchestration-script-inline-host.test-helper.js")
  ]);
  const launcher = new FakeLaneLauncher();
  const journals = new Map<string, InMemoryOmegaDurableTaskJournalStore>();
  return createOrchestrationScriptTool({
    getLauncher: () => launcher,
    getSubagents: () => TEST_ROSTER,
    openJournal: (runId) => {
      const journal = journals.get(runId) ?? new InMemoryOmegaDurableTaskJournalStore();
      journals.set(runId, journal);
      return journal;
    },
    host: createInlineInterpreterHost(),
    env: {},
    newRunId: () => RUN_A,
    ...overrides
  });
}

function approvalRequest(tool: ToolDefinition, callId: string, args: JsonObject): ToolApprovalRequest {
  return {
    id: `approval-${callId}`,
    toolName: tool.name,
    callId,
    arguments: args,
    reason: "high-risk tool",
    ...(tool.annotations?.risk !== undefined ? { risk: tool.annotations.risk } : {}),
    ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {})
  } as ToolApprovalRequest;
}

function gate(
  answer: boolean | ((request: ChatConfirmRequest) => boolean | Promise<boolean>),
  mode: ChatPermissionMode = "default",
  options: { sandbox?: LocalSandbox; chat?: typeof CHAT } = {}
) {
  const asked: ChatConfirmRequest[] = [];
  const io: ChatCommandIo = {
    env: {},
    confirm: async (request) => {
      asked.push(request);
      return typeof answer === "function" ? answer(request) : answer;
    }
  } as ChatCommandIo;
  const approve = makeChatApproveTool(io, true, options.sandbox ?? sandbox, false, () => [], undefined, undefined, () => mode, undefined, () => true, undefined, undefined, () => TEST_ROSTER);
  return { approve: (request: ToolApprovalRequest) => approve(request, options.chat ?? CHAT), asked };
}

const toolContext = (toolCallId: string): ToolExecutionContext => ({ toolCallId, ...CHAT }) as ToolExecutionContext;

describe("orchestration-script approval card at the chat gate", () => {
  it("raises the card with the full escaped script as detail and once/deny only", async () => {
    const { buildOrchestrationScriptCard } = await loadCard();
    const tool = await buildTool();
    const { approve, asked } = gate(true);
    const decision = await approve(approvalRequest(tool, "call-card-1", { script: SCRIPT, args: { files: ["a.ts"] } }));
    expect(decision.approved).toBe(true);
    expect(asked).toHaveLength(1);
    const card = buildOrchestrationScriptCard({ script: SCRIPT, args: { files: ["a.ts"] } }, { env: {}, roster: TEST_ROSTER });
    if (!card.ok) throw new Error(card.error);
    expect(asked[0]).toMatchObject({ kind: "orchestration-script", command: "run_orchestration_script", grants: [], risk: "high" });
    expect(asked[0]!.detail).toBe(card.text);
    for (const [index, line] of SCRIPT.split("\n").entries()) expect(asked[0]!.detail).toContain(`${String(index + 1).padStart(4)} │ ${line}`);
  });

  it("denies a script over the display cap with script_too_large and shows no card", async () => {
    const tool = await buildTool();
    const { approve, asked } = gate(true);
    const decision = await approve(approvalRequest(tool, "call-card-2", { script: `return 1;//${"x".repeat(32 * 1024)}` }));
    expect(asked).toHaveLength(0);
    expect(decision.approved).toBe(false);
    expect(decision.reason).toContain("script_too_large");
  });

  it("denies a lone surrogate and a bad lane option with their reason codes and shows no card", async () => {
    const tool = await buildTool();
    const { approve, asked } = gate(true);
    expect((await approve(approvalRequest(tool, "call-card-3", { script: 'return "\ud800";' }))).reason).toContain("script_not_well_formed");
    expect((await approve(approvalRequest(tool, "call-card-4", { script: "return 1;", laneToolCalls: 0 }))).reason).toContain("invalid_lane_tool_calls");
    expect(asked).toHaveLength(0);
  });

  it("records the approved sha256 so the tool runs the approved script", async () => {
    const tool = await buildTool();
    const { approve } = gate(true);
    const script = 'phase("one");\nreturn await agent("hello");';
    expect((await approve(approvalRequest(tool, "call-card-5", { script }))).approved).toBe(true);
    const result = await tool.execute({ script }, toolContext("call-card-5")) as JsonObject;
    expect(result).toMatchObject({ ok: true, status: "done", result: "answer:hello" });
  });

  it("refuses a changed script under the same call id with script_not_approved", async () => {
    const tool = await buildTool();
    const { approve } = gate(true);
    expect((await approve(approvalRequest(tool, "call-card-6", { script: 'return await agent("shown");' }))).approved).toBe(true);
    const result = await tool.execute({ script: 'return await agent("swapped");' }, toolContext("call-card-6")) as JsonObject;
    expect(result).toMatchObject({ ok: false, reason: "script_not_approved" });
  });

  it("records nothing when the operator denies", async () => {
    const { orchestrationApprovalOwner, takeOrchestrationScriptApproval } = await import("./orchestration-script-approval.js");
    const tool = await buildTool();
    const { approve, asked } = gate(false);
    const decision = await approve(approvalRequest(tool, "call-card-7", { script: "return 1;" }));
    expect(asked).toHaveLength(1);
    expect(decision.approved).toBe(false);
    expect(takeOrchestrationScriptApproval("call-card-7", orchestrationApprovalOwner(CHAT))).toBeUndefined();
  });

  it("keeps plan mode and full-access as for any other tool", async () => {
    const tool = await buildTool();
    const plan = gate(true, "plan");
    expect((await plan.approve(approvalRequest(tool, "call-card-8", { script: "return 1;" }))).approved).toBe(false);
    expect(plan.asked).toHaveLength(0);
    const full = gate(true, "full-access");
    expect((await full.approve(approvalRequest(tool, "call-card-9", { script: "return 1;" }))).approved).toBe(true);
    expect(full.asked).toHaveLength(0);
  });

  it.each([
    { dimension: "chat session", root: "/work", chat: { ...CHAT, sessionId: "other-card-gate-fixture" } },
    { dimension: "workspace", root: "/other-workspace", chat: CHAT }
  ])("G3-RELAUNCH-SCOPE: an in-memory run from another $dimension does not count", async ({ root, chat }) => {
    const tool = await buildTool({ newRunId: () => RUN_B });
    const input = { script: "return 1;" };
    const startCall = "call-scope-start";
    const original = gate(true);
    expect(await original.approve(approvalRequest(tool, startCall, input))).toMatchObject({ approved: true });
    expect(await tool.execute(input, toolContext(startCall))).toMatchObject({ status: "done", runId: RUN_B });
    const relaunch = { ...input, runId: RUN_B };
    const same = gate(false, "default", { sandbox: fixtureSandbox("/work/.") });
    await same.approve(approvalRequest(tool, "call-scope-same", relaunch));
    expect(same.asked).toHaveLength(1);

    const other = gate(true, "default", { sandbox: fixtureSandbox(root), chat });
    const decision = await other.approve(approvalRequest(tool, "call-scope-other", relaunch));
    expect({ decision, cards: other.asked.length }).toMatchObject({
      decision: { approved: false, metadata: { refusal: "run_not_found" } }, cards: 0
    });
  });

  it("G3-RELAUNCH-SCOPE: embedded separators do not merge run scopes", async () => {
    const { noteOrchestrationRunStarted, orchestrationRunStartedInProcess } = await import("./orchestration-script-approval.js");
    noteOrchestrationRunStarted(RUN_A, "/work\u0000scope", "chat");
    expect(orchestrationRunStartedInProcess(RUN_A, "/work\u0000scope", "chat")).toBe(true);
    expect(orchestrationRunStartedInProcess(RUN_A, "/work", "scope\u0000chat")).toBe(false);
  });

  it("G3-RELAUNCH-SCOPE: a sibling workspace path with trailing whitespace does not match the journal", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "omega-relaunch-scope-"));
    try {
      const root = path.join(dir, "workspace");
      const journalPath = (runId: string) => orchestrationJournalPath(root, runId);
      const tool = await buildTool({ journalPath, openJournal: (runId) => new FileOmegaDurableTaskJournalStore(journalPath(runId)) });
      const input = { script: "return 1;" };
      const original = gate(true, "default", { sandbox: fixtureSandbox(root) });
      const startCall = "call-scope-file-start";
      expect(await original.approve(approvalRequest(tool, startCall, input))).toMatchObject({ approved: true });
      expect(await tool.execute(input, toolContext(startCall))).toMatchObject({ status: "done", runId: RUN_A });
      const same = gate(false, "default", { sandbox: fixtureSandbox(root) });
      for (const runId of [` ${RUN_A}`, `${RUN_A} `]) {
        expect(await same.approve(approvalRequest(tool, "call-scope-padded-id", { ...input, runId }))).toMatchObject({
          approved: false, metadata: { refusal: "invalid_run_id" }
        });
      }
      expect(same.asked).toHaveLength(0);
      await same.approve(approvalRequest(tool, "call-scope-exact", { ...input, runId: RUN_A }));
      expect(same.asked).toHaveLength(1);

      const other = gate(true, "default", { sandbox: fixtureSandbox(`${root} `) });
      const decision = await other.approve(approvalRequest(tool, "call-scope-space", { ...input, runId: RUN_A }));
      expect({ decision, cards: other.asked.length }).toMatchObject({
        decision: { approved: false, metadata: { refusal: "run_not_found" } }, cards: 0
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("G3-RELAUNCH-LOST-JOURNAL: deleting the journal during confirmation refuses the approved relaunch", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "omega-relaunch-lost-"));
    try {
      const journalPath = (runId: string) => orchestrationJournalPath(dir, runId);
      const { createInlineInterpreterHost } = await import("./orchestration-script-inline-host.test-helper.js");
      const inner = createInlineInterpreterHost();
      let opens = 0;
      const tool = await buildTool({
        journalPath,
        openJournal: (runId) => new FileOmegaDurableTaskJournalStore(journalPath(runId)),
        host: { ...inner, async open(...args) { opens += 1; return inner.open(...args); } }
      });
      const input = { script: "return 1;" };
      const startCall = "call-lost-journal-start";
      const start = gate(true, "default", { sandbox: fixtureSandbox(dir) });
      expect(await start.approve(approvalRequest(tool, startCall, input))).toMatchObject({ approved: true });
      expect(await tool.execute(input, toolContext(startCall))).toMatchObject({ status: "done", runId: RUN_A, attempt: 1 });
      expect(opens).toBe(1);

      const confirmRelaunch = gate(async () => {
        await rm(journalPath(RUN_A));
        return true;
      }, "default", { sandbox: fixtureSandbox(dir) });
      const relaunch = { ...input, runId: RUN_A };
      const relaunchCall = "call-lost-journal-relaunch";
      expect(await confirmRelaunch.approve(approvalRequest(tool, relaunchCall, relaunch))).toMatchObject({ approved: true });
      expect(confirmRelaunch.asked[0]?.detail).toContain(`Run: relaunch of ${RUN_A}`);
      expect(existsSync(journalPath(RUN_A))).toBe(false);

      const result = await tool.execute(relaunch, toolContext(relaunchCall));
      expect({ result, opens, journalExists: existsSync(journalPath(RUN_A)) }).toMatchObject({
        result: {
          ok: false, status: "refused", reason: "run_not_found", attempt: 0,
          error: `The journal for orchestration script run ${RUN_A} is missing. ` +
            "Call run_orchestration_script without runId to start a new run, or use /scripts to list the runs of this workspace."
        },
        opens: 1, journalExists: false
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not refuse pure computation through a local function named agent", async () => {
    const tool = await buildTool({ permissionMode: () => "full-access" });
    const input = { script: 'const agent = (value, options) => value; return agent("local calculation", { agent: `editor` });' };
    // The actual interpreter accepts this script and it never calls the API.
    expect(await tool.execute(input, toolContext("shadow-execution"))).toMatchObject({ status: "done", result: "local calculation", counts: { launched: 0 } });
    const { approve, asked } = gate(true);
    const decision = await approve(approvalRequest(tool, "shadow-card", input));
    expect({ decision, cards: asked.length }).toMatchObject({ decision: { approved: true }, cards: 1 });
  });

  it.each([
    { style: "double-quoted", option: '{"agent": "editor"}' },
    { style: "single-quoted", option: "{'agent': 'editor'}" }
  ])("G4-AGENT-STATIC-READING: refuses a literal write agent with a $style key before confirmation", async ({ option }) => {
    const tool = await buildTool();
    const { approve, asked } = gate(true);
    const input = { script: `return await agent("review", ${option});` };
    const decision = await approve(approvalRequest(tool, "call-static-quoted-key", input));
    expect({ decision, cards: asked.length }).toMatchObject({
      decision: { approved: false, metadata: { refusal: "agent_not_read_only" } }, cards: 0
    });
  });

  it.each([
    { fixture: "block comment", script: `return await agent(/'/.source, { /* ' agent: "editor" */ agent: "scout" });` },
    { fixture: "nested template text", script: 'return await agent(`Prompt ${`agent: "editor"`}`, { agent: "scout" });' }
  ])("G4-AGENT-STATIC-READING: ignores a write-agent spelling inside $fixture", async ({ script }) => {
    const launcher = new FakeLaneLauncher();
    const tool = await buildTool({ getLauncher: () => launcher });
    const { approve, asked } = gate(true);
    const callId = "call-static-unrelated";
    const input = { script };
    const decision = await approve(approvalRequest(tool, callId, input));
    expect({ decision, cards: asked.length }).toMatchObject({ decision: { approved: true }, cards: 1 });
    expect(await tool.execute(input, toolContext(callId))).toMatchObject({ status: "done" });
    expect(launcher.launches.map((lane) => lane.agentId)).toEqual(["scout"]);
  });

  it.each([
    { fixture: "computed option", call: 'agent("review", { agent: "editor".trim() })' },
    { fixture: "local binding", call: '((agent) => agent("review", { agent: "editor" }))(agent)' }
  ])("G4-AGENT-STATIC-READING: the interpreter blocks a write agent called through a $fixture", async ({ call }) => {
    const launcher = new FakeLaneLauncher();
    const tool = await buildTool({ getLauncher: () => launcher });
    const { approve, asked } = gate(true);
    const callId = "call-static-runtime-check";
    const input = { script: `try { await ${call}; } catch (error) { return error.message; } return "dispatched";` };
    const decision = await approve(approvalRequest(tool, callId, input));
    expect({ decision, cards: asked.length }).toMatchObject({ decision: { approved: true }, cards: 1 });
    expect(await tool.execute(input, toolContext(callId))).toMatchObject({ status: "done", result: "agent_not_allowed:editor" });
    expect(launcher.launches).toHaveLength(0);
  });

  it("gives a tool of the same name from another source the generic card", async () => {
    const tool = await buildTool();
    const forged: ToolDefinition = { ...tool, annotations: { ...tool.annotations, provenance: { kind: "mcp", source: "elsewhere" } } };
    const { approve, asked } = gate(true);
    await approve(approvalRequest(forged, "call-card-10", { script: "return 1;" }));
    expect(asked).toHaveLength(1);
    expect(asked[0]!.kind).toBeUndefined();
  });
});

describe("orchestration-script card in line mode", () => {
  it("prints every line of the card under its own script label", async () => {
    const { buildOrchestrationScriptCard } = await loadCard();
    const card = buildOrchestrationScriptCard({ script: SCRIPT }, { env: {} });
    if (!card.ok) throw new Error(card.error);
    const text = renderConfirmGate(
      { kind: "orchestration-script", command: "run_orchestration_script", detail: card.text, risk: "high", factor: "orchestration_script", grants: [] }
    );
    expect(text).not.toContain("change ");
    expect(text).toContain("  | script : Orchestration script · ");
    for (const line of card.text.split("\n").slice(1)) expect(text).toContain(`  |${" ".repeat(10)}${line}\n`);
  });

  it("asks at a terminal with the whole card and once/deny choices", async () => {
    const tool = await buildTool();
    let out = "";
    const io = {
      env: {},
      stdout: { write: (chunk: string) => { out += chunk; return true; } },
      readControlLine: async () => "o"
    } as unknown as ChatCommandIo;
    const approve = makeChatApproveTool(io, true, sandbox, false, () => [], undefined, undefined, () => "default", undefined, () => true, undefined, undefined, () => TEST_ROSTER);
    const decision = await approve(approvalRequest(tool, "call-card-11", { script: SCRIPT }), CHAT);
    expect(decision.approved).toBe(true);
    expect(out).toContain("[o] once / [d] deny");
    expect(out).toContain("   6 │ return { notes, verdict };");
    expect(out).toContain("script : Orchestration script");
  });
});

describe("orchestration-script card in the full-screen overlay text", () => {
  it("has its own kind, headline and body label", async () => {
    const text = await import("./tui/components/approval-card-text.js");
    const kind = text.approvalCardKind("orchestration-script");
    expect(kind).toBe("orchestration-script");
    expect(text.approvalHeadline(kind)).toBe("⚠ Omega wants to run an orchestration script");
    expect(text.approvalBodyLabel(kind)).toBe("tool");
  });
});
