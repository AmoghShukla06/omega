/**
 * Chat records each orchestration-script run as a Studio script run when a runs server is configured
 * (OMEGA_RUNS_SERVER + OMEGA_RUNS_TOKEN_FILE). These tests drive the real tool (inline host, fake lanes) and the
 * real approval gate with the recorder from `orchestration-script-studio-recorder.ts`, and assert on every request
 * the recorder sends to a fake Studio: the order (start, events, settle), the bodies, and that no script text, args,
 * lane output, log, result or token is in any of them. Recording does not change any tool result or gate decision.
 */
import { createHash } from "node:crypto";
import type { JsonObject, LocalSandbox, ToolApprovalRequest, ToolDefinition } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeChatApproveTool } from "./approval-gate.js";
import type { ChatPermissionMode } from "./operator-state.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";
import { FakeLaneLauncher, RUN_A, TEST_ROSTER } from "./orchestration-script.test-helper.js";
import {
  CHAT_CONTEXT,
  CODE,
  OSR_ID,
  buildRecordingTool,
  eventsUrl,
  expectBearer,
  expectNothingPrivate,
  expectRecordShape,
  expectStampsFromClock,
  fakeStudio,
  makeRecorder,
  quiet,
  runUrl,
  settledRequests,
  toolContext,
} from "./orchestration-script-studio-recorder.test-helper.js";

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const bytes = (text: string): number => Buffer.byteLength(text, "utf8");
const lineCount = (text: string): number => text.split("\n").length;

/** The 20-primes script with two lanes; the check mark makes the UTF-8 byte length differ from the string length. */
const PRIMES_TITLE = "Sum the first 20 primes, then ask two agents to check the sum";
const PRIMES_SCRIPT = [
  `// ${PRIMES_TITLE}`,
  "const primes = [];",
  "for (let candidate = 2; primes.length < 20; candidate += 1) {",
  "  if (primes.every((prime) => candidate % prime !== 0)) primes.push(candidate);",
  "}",
  "const total = primes.reduce((sum, prime) => sum + prime, 0);",
  'log("primes-log-marker ✓", total);',
  'const checks = await parallel(["check-alpha", "check-beta"], (p) => agent(p + " " + args.note));',
  "return { total, checks };",
].join("\n");
const PRIMES_ARGS = { note: "args-marker-q7" };
const PRIMES_MARKERS = [
  "primes-log-marker",
  "answer:check-alpha",
  "answer:check-beta",
  "args-marker-q7",
  '"total":639',
];

const FAILING_SCRIPT = [
  "// Two checks where the second lane fails",
  'const first = await agent("lane-one-prompt");',
  'const second = await agent("lane-two-prompt");',
  "return [first, second];",
].join("\n");

const NETWORK_SCRIPT = [
  "// Pull the private release notes",
  'const http = require("node:http");',
  'return http.get("http://10.0.0.5/private-notes-marker");',
].join("\n");

afterEach(() => {
  vi.restoreAllMocks();
});

/** Runs `script` once with no recorder option, for the result a recorded run must equal. */
async function baselineResult(
  script: string,
  args: JsonObject | undefined,
  launcher: FakeLaneLauncher,
  toolCallId: string,
): Promise<unknown> {
  const tool = await buildRecordingTool({ launcher, permissionMode: "full-access" });
  return await tool.execute(
    { script, ...(args !== undefined ? { args } : {}) },
    toolContext(toolCallId),
  );
}

describe("orchestration-script runs recorded through run_orchestration_script (full-access, auto approval)", {
  timeout: 30_000,
}, () => {
  it("records a done run: PUT running, script.approval (auto), script.receipt, PUT done", async () => {
    const baseline = await baselineResult(
      PRIMES_SCRIPT,
      PRIMES_ARGS,
      new FakeLaneLauncher(),
      "primes-baseline",
    );
    const harness = await makeRecorder();
    expect(harness.recorder).not.toBeNull();
    const tool = await buildRecordingTool({
      launcher: new FakeLaneLauncher(),
      permissionMode: "full-access",
      studioRecorder: harness.recorder,
    });
    const result = (await tool.execute(
      { script: PRIMES_SCRIPT, args: PRIMES_ARGS },
      toolContext("primes-recorded"),
    )) as JsonObject;
    expect(result).toMatchObject({
      ok: true,
      status: "done",
      runId: RUN_A,
      result: { total: 639 },
    });
    expect(result).toEqual(baseline);

    const requests = await settledRequests(harness.studio, 4);
    expect(requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      `PUT ${runUrl(RUN_A)}`,
      `POST ${eventsUrl(RUN_A)}`,
      `POST ${eventsUrl(RUN_A)}`,
      `PUT ${runUrl(RUN_A)}`,
    ]);
    for (const request of requests)
      expect(request.headers.get("content-type") ?? "").toContain("application/json");
    expectBearer(requests);

    const start = expectRecordShape(requests[0]!.json);
    expect(start).toMatchObject({
      status: "running",
      sessionId: CHAT_CONTEXT.sessionId,
      title: PRIMES_TITLE,
    });
    expect(start.endedAt ?? null).toBeNull();

    expect(requests[1]!.json).toEqual({
      kind: "script.approval",
      approver: "auto",
      decision: "approved",
      at: expect.any(String),
      scriptSha256: sha256(PRIMES_SCRIPT),
      bytes: bytes(PRIMES_SCRIPT),
      lines: lineCount(PRIMES_SCRIPT),
    });
    expect(bytes(PRIMES_SCRIPT)).toBeGreaterThan(PRIMES_SCRIPT.length);

    expect(requests[2]!.json).toEqual({
      kind: "script.receipt",
      backend: "inline",
      image: null,
      network: "none",
      probe: "inline",
      attempt: 1,
      status: "done",
      reason: null,
      lanes: { done: 2, failed: 0 },
    });

    const end = expectRecordShape(requests[3]!.json);
    expect(end).toMatchObject({
      status: "done",
      sessionId: CHAT_CONTEXT.sessionId,
      title: PRIMES_TITLE,
      startedAt: start.startedAt,
    });
    expect(end.endedAt).toEqual(expect.any(String));
    expect(Date.parse(String(end.endedAt))).toBeGreaterThanOrEqual(
      Date.parse(String(start.startedAt)),
    );
    expectStampsFromClock(requests);
    expectNothingPrivate(requests, {
      script: PRIMES_SCRIPT,
      args: PRIMES_ARGS,
      markers: PRIMES_MARKERS,
    });
    expect(harness.notices).toEqual([]);
  });

  it("records a run that ends failed, with the lane counts and a failure code", async () => {
    const respond = (request: { prompt: string }) =>
      request.prompt === "lane-two-prompt"
        ? { status: "failed" as const, error: "lane-error-marker: the lane broke" }
        : { status: "succeeded" as const, text: "lane-one-output-marker", laneTaskId: "bg-1" };
    const baseline = await baselineResult(
      FAILING_SCRIPT,
      undefined,
      new FakeLaneLauncher({ respond }),
      "failing-baseline",
    );
    const harness = await makeRecorder();
    const tool = await buildRecordingTool({
      launcher: new FakeLaneLauncher({ respond }),
      permissionMode: "full-access",
      studioRecorder: harness.recorder,
    });
    const result = (await tool.execute(
      { script: FAILING_SCRIPT },
      toolContext("failing-recorded"),
    )) as JsonObject;
    expect(result).toMatchObject({ ok: false, status: "failed", runId: RUN_A });
    expect(result).toEqual(baseline);

    const requests = await settledRequests(harness.studio, 4);
    expect(requests.map((request) => request.method)).toEqual(["PUT", "POST", "POST", "PUT"]);
    expect(requests[0]!.json).toMatchObject({
      status: "running",
      title: "Two checks where the second lane fails",
    });
    expect(requests[1]!.json).toMatchObject({
      kind: "script.approval",
      approver: "auto",
      decision: "approved",
      scriptSha256: sha256(FAILING_SCRIPT),
    });
    const receipt = requests[2]!.json!;
    expect(receipt).toMatchObject({
      kind: "script.receipt",
      backend: "inline",
      image: null,
      network: "none",
      probe: "inline",
      attempt: 1,
      status: "failed",
      lanes: { done: 1, failed: 1 },
    });
    expect(receipt.reason === null || CODE.test(String(receipt.reason))).toBe(true);
    const end = expectRecordShape(requests[3]!.json);
    expect(end).toMatchObject({ status: "failed", endedAt: expect.any(String) });
    expectStampsFromClock(requests);
    expectNothingPrivate(requests, {
      script: FAILING_SCRIPT,
      markers: ["lane-error-marker", "lane-one-output-marker", "the lane broke"],
    });
  });

  it("records a paused run as failed, and its receipt keeps status paused and the pause reason", async () => {
    const harness = await makeRecorder();
    const launcher = new FakeLaneLauncher({ mode: "manual" });
    const tool = await buildRecordingTool({
      launcher,
      permissionMode: "full-access",
      studioRecorder: harness.recorder,
    });
    const script = "// One slow lane\nreturn await agent('slow-lane-prompt');";
    const result = (await tool.execute(
      { script, waitMs: 50 },
      toolContext("paused-recorded"),
    )) as JsonObject;
    expect(result).toMatchObject({ ok: false, status: "paused", reason: "wait_elapsed" });

    const requests = await settledRequests(harness.studio, 4);
    expect(requests.map((request) => request.method)).toEqual(["PUT", "POST", "POST", "PUT"]);
    expect(requests[2]!.json).toMatchObject({
      kind: "script.receipt",
      status: "paused",
      reason: "wait_elapsed",
      attempt: 1,
    });
    expect(requests[3]!.json).toMatchObject({
      kind: "orchestration-script",
      status: "failed",
      endedAt: expect.any(String),
    });
    for (const lane of [...launcher.open]) lane.settle();
  });

  it("records a network-using script refused with network_disabled as a refused run under a fresh osr id", async () => {
    const baseline = await baselineResult(
      NETWORK_SCRIPT,
      undefined,
      new FakeLaneLauncher(),
      "network-baseline",
    );
    const harness = await makeRecorder();
    const launcher = new FakeLaneLauncher();
    const tool = await buildRecordingTool({
      launcher,
      permissionMode: "full-access",
      studioRecorder: harness.recorder,
    });
    const result = (await tool.execute(
      { script: NETWORK_SCRIPT },
      toolContext("network-recorded"),
    )) as JsonObject;
    expect(result).toMatchObject({ ok: false, status: "refused", reason: "network_disabled" });
    expect(result).toEqual(baseline);
    expect(launcher.launches).toHaveLength(0);

    const requests = await settledRequests(harness.studio, 3);
    expect(requests).toHaveLength(3);
    const runId = /\/studio\/v1\/script-runs\/([^/]+)$/u.exec(requests[0]!.url)?.[1];
    expect(runId).toMatch(OSR_ID);
    expect(requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      `PUT ${runUrl(runId!)}`,
      `POST ${eventsUrl(runId!)}`,
      `POST ${eventsUrl(runId!)}`,
    ]);
    const record = expectRecordShape(requests[0]!.json);
    expect(record).toMatchObject({
      status: "refused",
      sessionId: CHAT_CONTEXT.sessionId,
      title: "Pull the private release notes",
    });
    expect(record.startedAt).toEqual(expect.any(String));
    expect(record.endedAt).toBe(record.startedAt);
    expect(requests[1]!.json).toEqual({
      kind: "script.approval",
      approver: "auto",
      decision: "denied",
      at: expect.any(String),
      scriptSha256: sha256(NETWORK_SCRIPT),
      bytes: bytes(NETWORK_SCRIPT),
      lines: lineCount(NETWORK_SCRIPT),
    });
    expect(requests[2]!.json).toEqual({
      kind: "script.receipt",
      backend: null,
      image: null,
      network: "none",
      probe: "not_run",
      attempt: 0,
      status: "refused",
      reason: "network_disabled",
      lanes: { done: 0, failed: 0 },
    });
    expectStampsFromClock(requests);
    expectBearer(requests);
    expectNothingPrivate(requests, {
      script: NETWORK_SCRIPT,
      markers: ["private-notes-marker", "10.0.0.5", "node:http"],
    });
  });

  it("sends nothing and returns the same result when no runs server is configured", async () => {
    const globalFetch = vi.spyOn(globalThis, "fetch");
    const harness = await makeRecorder({ env: {} });
    expect(harness.recorder).toBeNull();
    for (const script of [PRIMES_SCRIPT, NETWORK_SCRIPT]) {
      const args = script === PRIMES_SCRIPT ? PRIMES_ARGS : undefined;
      const baseline = await baselineResult(script, args, new FakeLaneLauncher(), "off-baseline");
      const tool = await buildRecordingTool({
        launcher: new FakeLaneLauncher(),
        permissionMode: "full-access",
        studioRecorder: harness.recorder,
      });
      const result = await tool.execute(
        { script, ...(args !== undefined ? { args } : {}) },
        toolContext("off-recorded"),
      );
      expect(result).toEqual(baseline);
    }
    await quiet();
    expect(harness.studio.requests).toHaveLength(0);
    expect(globalFetch).not.toHaveBeenCalled();
    expect(harness.notices).toEqual([]);
    expect(harness.reads).toEqual([]);
  });
});

const GATE_SCRIPT = [
  "// Summarise two files with the scout",
  'const notes = await parallel(args.files, (f) => agent("Summarise " + f, { agent: "scout", label: f }));',
  "return notes;",
].join("\n");
const GATE_ARGS = { files: ["alpha-file-marker.ts", "beta-file-marker.ts"] };
const GATE_MARKERS = ["alpha-file-marker", "beta-file-marker", "answer:Summarise"];
const sandbox = {
  root: "/work",
  async readFile(): Promise<string> {
    return "";
  },
  inspectCommand: () => ({ unresolved: [] }),
} as unknown as LocalSandbox;

function approvalRequest(
  tool: ToolDefinition,
  callId: string,
  args: JsonObject,
): ToolApprovalRequest {
  return {
    id: `approval-${callId}`,
    toolName: tool.name,
    callId,
    arguments: args,
    reason: "high-risk tool",
    ...(tool.annotations?.risk !== undefined ? { risk: tool.annotations.risk } : {}),
    ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {}),
  } as ToolApprovalRequest;
}

/**
 * The chat gate, with the recorder as the new trailing parameter of makeChatApproveTool (after
 * getOrchestrationRoster). `recorder` absent builds the gate exactly as chat does today.
 */
function gate(answer: boolean, options: { recorder?: unknown; mode?: ChatPermissionMode } = {}) {
  const asked: ChatConfirmRequest[] = [];
  const io = {
    env: {},
    confirm: async (request: ChatConfirmRequest) => {
      asked.push(request);
      return answer;
    },
  } as unknown as ChatCommandIo;
  const mode = options.mode ?? "default";
  const approve = Object.hasOwn(options, "recorder")
    ? (makeChatApproveTool as (...args: unknown[]) => ReturnType<typeof makeChatApproveTool>)(
        io,
        true,
        sandbox,
        false,
        () => [],
        undefined,
        undefined,
        () => mode,
        undefined,
        () => true,
        undefined,
        undefined,
        () => TEST_ROSTER,
        options.recorder,
      )
    : makeChatApproveTool(
        io,
        true,
        sandbox,
        false,
        () => [],
        undefined,
        undefined,
        () => mode,
        undefined,
        () => true,
        undefined,
        undefined,
        () => TEST_ROSTER,
      );
  return { approve: (request: ToolApprovalRequest) => approve(request, CHAT_CONTEXT), asked };
}

describe("orchestration-script runs recorded through the chat approval gate", {
  timeout: 30_000,
}, () => {
  it("records an operator approval on the card as approver operator, choice once", async () => {
    const harness = await makeRecorder();
    const tool = await buildRecordingTool({
      launcher: new FakeLaneLauncher(),
      studioRecorder: harness.recorder,
    });
    const { approve, asked } = gate(true, { recorder: harness.recorder });
    const input = { script: GATE_SCRIPT, args: GATE_ARGS };
    expect(await approve(approvalRequest(tool, "gate-approve", input))).toMatchObject({
      approved: true,
    });
    expect(asked).toHaveLength(1);
    await quiet();
    // The tool records the approved run once it has a runId; the gate sends nothing for an approval.
    expect(harness.studio.requests).toHaveLength(0);

    const result = (await tool.execute(input, toolContext("gate-approve"))) as JsonObject;
    expect(result).toMatchObject({ ok: true, status: "done", runId: RUN_A });
    const requests = await settledRequests(harness.studio, 4);
    expect(requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      `PUT ${runUrl(RUN_A)}`,
      `POST ${eventsUrl(RUN_A)}`,
      `POST ${eventsUrl(RUN_A)}`,
      `PUT ${runUrl(RUN_A)}`,
    ]);
    expect(requests[0]!.json).toMatchObject({
      kind: "orchestration-script",
      status: "running",
      sessionId: CHAT_CONTEXT.sessionId,
      title: "Summarise two files with the scout",
    });
    expect(requests[1]!.json).toEqual({
      kind: "script.approval",
      approver: "operator",
      decision: "approved",
      at: expect.any(String),
      scriptSha256: sha256(GATE_SCRIPT),
      bytes: bytes(GATE_SCRIPT),
      lines: lineCount(GATE_SCRIPT),
      choice: "once",
    });
    expect(requests[2]!.json).toMatchObject({
      kind: "script.receipt",
      status: "done",
      lanes: { done: 2, failed: 0 },
    });
    expect(requests[3]!.json).toMatchObject({ status: "done", endedAt: expect.any(String) });
    expectStampsFromClock(requests);
    expectNothingPrivate(requests, { script: GATE_SCRIPT, args: GATE_ARGS, markers: GATE_MARKERS });
  });

  it("records an operator decline as a refused run with decision denied, and the decision is the same as without a recorder", async () => {
    const tool = await buildRecordingTool({ launcher: new FakeLaneLauncher() });
    const input = { script: GATE_SCRIPT, args: GATE_ARGS };
    const plain = await gate(false).approve(approvalRequest(tool, "gate-decline", input));

    const harness = await makeRecorder();
    const { approve, asked } = gate(false, { recorder: harness.recorder });
    const decision = await approve(approvalRequest(tool, "gate-decline", input));
    expect(asked).toHaveLength(1);
    expect(decision).toMatchObject({ approved: false });
    expect(decision).toEqual(plain);

    const requests = await settledRequests(harness.studio, 3);
    expect(requests).toHaveLength(3);
    const runId = /\/studio\/v1\/script-runs\/([^/]+)$/u.exec(requests[0]!.url)?.[1];
    expect(runId).toMatch(OSR_ID);
    expect(requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      `PUT ${runUrl(runId!)}`,
      `POST ${eventsUrl(runId!)}`,
      `POST ${eventsUrl(runId!)}`,
    ]);
    const record = expectRecordShape(requests[0]!.json);
    expect(record).toMatchObject({
      status: "refused",
      sessionId: CHAT_CONTEXT.sessionId,
      title: "Summarise two files with the scout",
    });
    expect(record.endedAt).toBe(record.startedAt);
    expect(requests[1]!.json).toMatchObject({
      kind: "script.approval",
      approver: "operator",
      decision: "denied",
      scriptSha256: sha256(GATE_SCRIPT),
      bytes: bytes(GATE_SCRIPT),
      lines: lineCount(GATE_SCRIPT),
    });
    const receipt = requests[2]!.json!;
    expect(receipt).toMatchObject({
      kind: "script.receipt",
      backend: null,
      image: null,
      network: "none",
      probe: "not_run",
      attempt: 0,
      status: "refused",
      lanes: { done: 0, failed: 0 },
    });
    expect(String(receipt.reason)).toMatch(CODE);
    expectStampsFromClock(requests);
    expectBearer(requests);
    expectNothingPrivate(requests, { script: GATE_SCRIPT, args: GATE_ARGS, markers: GATE_MARKERS });
  });

  it("records a gate refusal without a card (network_disabled) as approver auto, decision denied", async () => {
    const tool = await buildRecordingTool({ launcher: new FakeLaneLauncher() });
    const plain = await gate(true).approve(
      approvalRequest(tool, "gate-network", { script: NETWORK_SCRIPT }),
    );
    const harness = await makeRecorder();
    const { approve, asked } = gate(true, { recorder: harness.recorder });
    const decision = await approve(
      approvalRequest(tool, "gate-network", { script: NETWORK_SCRIPT }),
    );
    expect(asked).toHaveLength(0);
    expect(decision).toMatchObject({ approved: false, metadata: { refusal: "network_disabled" } });
    expect(decision).toEqual(plain);

    const requests = await settledRequests(harness.studio, 3);
    expect(requests.map((request) => request.method)).toEqual(["PUT", "POST", "POST"]);
    expect(requests[0]!.url).toMatch(/\/studio\/v1\/script-runs\/osr-[a-z2-7]{16}$/u);
    expect(requests[0]!.json).toMatchObject({ kind: "orchestration-script", status: "refused" });
    expect(requests[1]!.json).toMatchObject({
      kind: "script.approval",
      approver: "auto",
      decision: "denied",
      scriptSha256: sha256(NETWORK_SCRIPT),
    });
    expect(requests[1]!.json).not.toHaveProperty("choice");
    expect(requests[2]!.json).toEqual({
      kind: "script.receipt",
      backend: null,
      image: null,
      network: "none",
      probe: "not_run",
      attempt: 0,
      status: "refused",
      reason: "network_disabled",
      lanes: { done: 0, failed: 0 },
    });
    expectNothingPrivate(requests, { script: NETWORK_SCRIPT, markers: ["private-notes-marker"] });
  });

  it("sends nothing from the gate when recording is off", async () => {
    const globalFetch = vi.spyOn(globalThis, "fetch");
    const harness = await makeRecorder({ env: {} });
    expect(harness.recorder).toBeNull();
    const tool = await buildRecordingTool({ launcher: new FakeLaneLauncher() });
    const input = { script: GATE_SCRIPT, args: GATE_ARGS };
    const plain = await gate(false).approve(approvalRequest(tool, "gate-off", input));
    const decision = await gate(false, { recorder: harness.recorder }).approve(
      approvalRequest(tool, "gate-off", input),
    );
    expect(decision).toEqual(plain);
    await quiet();
    expect(globalFetch).not.toHaveBeenCalled();
    expect(harness.studio.requests).toHaveLength(0);
  });
});
