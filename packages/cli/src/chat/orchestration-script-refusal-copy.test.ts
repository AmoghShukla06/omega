/**
 * round 5: what the full-screen and line-mode tool cards say when `run_orchestration_script` is refused.
 * A refusal the approval gate gives before (or instead of) the card reaches the operator as its own code and the
 * gate's next step, not as the generic tool failure with the connection hint. A sandbox refusal in line mode keeps
 * the whole repair text. Every run here uses a scripted model and a fake lane launcher; no provider is called.
 */
import { createOmega, type JsonObject, type LocalSandbox, type ModelProvider, type ToolResult } from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import { makeChatApproveTool } from "./approval-gate.js";
import { ORCHESTRATION_SCRIPT_DISPLAY_CAP_BYTES } from "./orchestration-script-approval.js";
import { createInlineInterpreterHost } from "./orchestration-script-inline-host.test-helper.js";
import { createOrchestrationScriptTool } from "./orchestration-script-tool.js";
import { failingHostResult } from "./orchestration-script-walk-r4.test-helper.js";
import { FakeLaneLauncher, RUN_C, TEST_ROSTER } from "./orchestration-script.test-helper.js";
import { renderToolResultCard, toToolResultRecord } from "./stream-records.js";
import { previewToolResult } from "./tui/tool-output-preview.js";
import { summarizeToolResult } from "./tui/tool-result-summary.js";

const SECRET = ["sk", "exampleSyntheticKey".repeat(2)].join("-");
const WRITE_AGENT = TEST_ROSTER.find((agent) => agent.scope !== "read-only")!.id;

/** The settled tool result of one scripted model call to `run_orchestration_script` with `args`, through the chat gate. */
async function gatedResult(args: JsonObject): Promise<{ result: ToolResult; confirmed: boolean }> {
  const tool = createOrchestrationScriptTool({
    permissionMode: () => "default",
    getLauncher: () => new FakeLaneLauncher(), getSubagents: () => TEST_ROSTER,
    openJournal: () => { throw new Error("a refused call must not open a journal"); },
    host: createInlineInterpreterHost(), env: {}
  });
  const confirm = vi.fn(async () => true);
  const sandbox = { root: "/work", inspectCommand: () => ({ unresolved: [] }) } as unknown as LocalSandbox;
  const approve = makeChatApproveTool({ env: {}, stdout: { write: () => true }, confirm }, true, sandbox, false, () => [], undefined, undefined, () => "default", undefined, undefined, undefined, undefined, () => TEST_ROSTER);
  const provider: ModelProvider = {
    id: "refusal-copy-fixture", supports: ["text"],
    async generate(request) {
      if (request.messages.some((message) => message.role === "tool")) return { content: "Fixture checked" };
      return { content: "Check fixture", toolCalls: [{ id: "refusal-copy-call", name: tool.name, arguments: args }] };
    }
  };
  const app = createOmega({ providers: [provider], tools: [tool], approveTool: approve, approvalRiskThreshold: "high" });
  const run = await app.runtime.run({ id: "fixture", name: "Fixture", model: provider.id, instructions: "Check fixture", tools: [tool.name] }, { input: "Check fixture" });
  const result = run.toolResults.find((candidate) => candidate.name === tool.name);
  if (result === undefined) throw new Error("the scripted call produced no tool result");
  return { result, confirmed: confirm.mock.calls.length > 0 };
}

/** A line-mode card read back as one line of words: card chrome removed, wrapped lines joined. */
function cardWords(card: string): string {
  return card.split("\n").map((line) => line.replace(/^\s*(?:└─|[↳│])?\s*(?:↳\s*)?/u, "")).join(" ").replace(/\s+/gu, " ").trim();
}

describe("G1: a refusal before the approval card shows its code and next step", () => {
  it.each<{ code: string; args: JsonObject; reason: RegExp }>([
    { code: "script_too_large", args: { script: `return 1; //${"x".repeat(ORCHESTRATION_SCRIPT_DISPLAY_CAP_BYTES)}` }, reason: /32768-byte cap of the approval card; split the work or pass data through args\.$/u },
    { code: "args_too_large", args: { script: "return args;", args: { blob: "x".repeat(ORCHESTRATION_SCRIPT_DISPLAY_CAP_BYTES) } }, reason: /pass less data\.$/u },
    { code: "agent_not_read_only", args: { script: `return await agent("edit", { agent: "${WRITE_AGENT}" });` }, reason: /name a read-only agent instead\.$/u },
    { code: "run_not_found", args: { script: "return 1;", runId: RUN_C }, reason: /use \/scripts to list the runs of this workspace\.$/u },
    { code: "network_disabled", args: { script: 'import "node:tls";' }, reason: /^Network access is off in orchestration scripts \(sandbox policy\)\. Ask a lane agent to fetch it with its tools, or pass the data through args\. Detail: import at line 1, column 1\.$/u },
    { code: "script_display_redaction", args: { script: `return ${JSON.stringify(SECRET)};` }, reason: /it cannot be approved here\.$/u }
  ])("$code: the code, what happened and the gate's whole reason, in both surfaces", async ({ code, args, reason }) => {
    const { result, confirmed } = await gatedResult(args);
    // script_display_redaction shows a deny-only card that names the refusal; the others show no card.
    expect(confirmed).toBe(code === "script_display_redaction");
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(new RegExp(`^${code}: `, "u")) });
    const gateReason = result.error!.slice(`${code}: `.length);
    expect(gateReason).toMatch(reason);

    // Full-screen card: the refusal code and the whole reason; not the generic failure or the connection hint.
    const tui = previewToolResult(result).output;
    expect(tui).toContain(`Tool run_orchestration_script was refused and did not run. [${code}]`);
    expect(tui).toContain(gateReason);
    expect(tui).not.toContain("TUI-TOOL-001");
    expect(tui).not.toContain("Check the connection and configuration");
    expect(tui).not.toContain("…");
    expect(summarizeToolResult(result.name, result.content, false)).toBe(`refused · ${code}`);

    // Line mode: the outcome and code on the first line, then the whole reason over as many lines as it needs.
    const card = renderToolResultCard(result);
    expect(card.split("\n").find((line) => line.length > 0)).toBe(`  ↳ run_orchestration_script refused · ${code}`);
    expect(card).not.toContain("…");
    expect(cardWords(card)).toContain(gateReason.replace(/\s+/gu, " "));
    for (const line of card.split("\n")) expect(line.length).toBeLessThanOrEqual(100);
    expect(toToolResultRecord(result).summary).toBe(`refused · ${code}: ${gateReason}`);
  });
});

it("does not call an execution error a refusal merely because it has a snake_case prefix", async () => {
  const failureText = "worker_start_failed: failed to allocate a lane runtime";
  const tool = createOrchestrationScriptTool({
    permissionMode: () => "full-access",
    getLauncher: () => { throw new Error(failureText); },
    getSubagents: () => TEST_ROSTER,
    openJournal: () => { throw new Error("the runtime must have a launcher first"); },
    host: createInlineInterpreterHost(), env: {}
  });
  const provider: ModelProvider = {
    id: "tool-result-fixture", supports: ["text"],
    async generate(request) {
      if (request.messages.some((message) => message.role === "tool")) return { content: "Fixture finished" };
      return { content: "Run fixture", toolCalls: [{ id: "fixture-call", name: tool.name, arguments: { script: "return 1;" } }] };
    }
  };
  const settled = vi.fn<(result: ToolResult) => void>();
  const app = createOmega({ providers: [provider], tools: [tool], approveTool: () => ({ approved: true }) });
  await app.runtime.run(
    { id: "fixture", name: "Fixture", model: provider.id, instructions: "Run fixture", tools: [tool.name] },
    { input: "Run fixture" }, { onToolExecutionSettled: settled }
  );
  expect(settled).toHaveBeenCalledOnce();
  const failure = settled.mock.calls[0]![0];
  expect(failure).toMatchObject({ name: tool.name, ok: false, content: null, error: failureText });
  expect.soft(renderToolResultCard(failure)).toContain("run_orchestration_script failed:");
  expect.soft(toToolResultRecord(failure).summary).toMatch(/^failed:/u);
  expect.soft(previewToolResult(failure).output).toContain("TUI-TOOL-001");
  expect.soft(summarizeToolResult(failure.name, { reason: failureText }, false)).toBe("failed");
});

it.each([
  { field: "carryHistory", code: "invalid_carry_history", repair: "carryHistory must be true or false" },
  { field: "laneToolCalls", code: "invalid_lane_tool_calls", repair: "laneToolCalls must be a whole number" }
])("G1-REFUSAL-REDACTION: conceals a secret-like $field but keeps the repair", async ({ field, code, repair }) => {
  const fixtureKey = ["sk", "abcdefghijklmnopqrstuv012345"].join("-");
  const { result, confirmed } = await gatedResult({ script: "return 1;", [field]: fixtureKey });
  expect(confirmed).toBe(false);
  expect(result).toMatchObject({ ok: false, content: { approval: "rejected", reason: expect.stringContaining(`${code}:`) } });
  const record = toToolResultRecord(result);
  for (const diagnostic of [JSON.stringify(result.content), previewToolResult(result).output, cardWords(renderToolResultCard(result)), record.summary, record.error]) {
    expect.soft(diagnostic).not.toContain(fixtureKey);
    expect.soft(diagnostic).toContain(code);
    expect.soft(diagnostic).toContain(repair);
    expect.soft(diagnostic).toContain("[redacted-key]");
  }
});

describe("G1: line mode shows the whole sandbox_unavailable repair text", () => {
  const REPAIR =
    "orchestration scripts need an OS sandbox and none passed its probe on this host. Install bubblewrap (bwrap) and " +
    "util-linux prlimit on a host that permits unprivileged user namespaces, or Docker with the pinned node image " +
    "(docker pull node@sha256:752ea8a2f758c34002a0461bd9f1cee4f9a3c36d48494586f60ffce1fc708e0e). Tried: bwrap: the bwrap " +
    "probe failed: the probe exited with 1: bwrap: setting up uid map: Permission denied; docker: no docker executable on PATH";

  it("keeps every word of a repair text longer than four card lines", async () => {
    expect(REPAIR.length).toBeGreaterThan(400);
    const content = await failingHostResult("sandbox_unavailable", REPAIR);
    expect(content).toMatchObject({ ok: false, reason: "sandbox_unavailable", error: expect.stringContaining(REPAIR) });
    const card = renderToolResultCard({ id: "call-repair", name: "run_orchestration_script", ok: true, content });
    expect(card).toContain("refused · sandbox_unavailable");
    expect(card).not.toContain("…");
    expect(cardWords(card)).toContain(REPAIR);
    for (const line of card.split("\n")) expect(line.length).toBeLessThanOrEqual(100);
  });

  it("Studio run-record recorder classifies sandbox_unavailable as refused (not generic failed)", async () => {
    const { beginOrchestrationScriptRecordingCall } = await import("./orchestration-script-studio-recorder.js");
    const refusals: Array<{ script: string; reason: string }> = [];
    const settled: Array<{ status: string; reason?: string }> = [];
    const recorder = {
      startRun: () => ({ settle: (end: { status: string; reason?: string }) => { settled.push(end); } }),
      recordRefusal: (input: { script: string; reason: string }) => { refusals.push(input); }
    };
    const binding = beginOrchestrationScriptRecordingCall(recorder as never, { script: "print('hi')" }, undefined, "auto");
    binding.end({ ok: false, status: "failed", reason: "sandbox_unavailable", error: REPAIR });
    expect(refusals).toEqual([expect.objectContaining({ script: "print('hi')", reason: "sandbox_unavailable" })]);

    const startedBinding = beginOrchestrationScriptRecordingCall(recorder as never, { script: "print('hi')" }, undefined, "auto");
    startedBinding.start("run_1");
    startedBinding.end({ ok: false, status: "failed", reason: "sandbox_unavailable", error: REPAIR });
    expect(settled).toEqual([expect.objectContaining({ status: "refused", reason: "sandbox_unavailable" })]);
  });
});
