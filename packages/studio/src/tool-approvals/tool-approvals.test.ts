// Tool approvals and tool call events through the real /studio/v1 routes, in process, on a file-backed dev store,
// with the Studio fixture's `support-tools` entry. Function model (deterministic): it calls the destructive
// `write_file` with the input's file and note. The fake detector: the file on disk holds exactly the EDITED
// content and writes.log has exactly one line (none after a reject).

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseStudioToolCallEvent, STUDIO_COMPONENT_SCHEMAS, STUDIO_EXPERIMENT_METADATA_KEY, STUDIO_TESTS_REVIEWER_ID, validateStudioJsonSchema, withStudioToken,
  type StudioErrorBody, type StudioInterrupt, type StudioInterruptResolved, type StudioReceiptList, type StudioToolCallEvent
} from "@omega/studio-protocol";
import {
  app as supportApp, CONTENT_MAX, OUTBOX_ENV, PROGRESS_STEPS, SYNC_FAILURE, workflow as supportTools, WRITE_CALL_ID, WRITES_LOG
} from "../../fixtures/studio-fixture/entries/support-tools.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { openStudioControls } from "../interrupts/controls.js";
import { setupInterruptSchema, StudioInterruptStore, type StudioInterruptProjection, type StudioInterruptRow } from "../interrupts/interrupt-store.js";
import type { PostgresStudioInterruptStore } from "../runs/postgres-interrupts.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioRuntimeHooks } from "./attempt-scope.js";

const TOKEN = "studio_unit_test_token_00000000000000000000";
const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));
const NOTE = { note: "Customer asked for a refund.", file: "ticket-42.txt" };

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

interface Started {
  readonly server: StudioServerHandle;
  readonly outbox: string;
  readonly store: string;
  /** Another server on the same project and dev store, as omega dev started again would be. */
  readonly again: () => Promise<StudioServerHandle>;
}

async function start(): Promise<Started> {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-w7-"));
  const outbox = path.join(dir, "outbox");
  const previous = process.env[OUTBOX_ENV];
  process.env[OUTBOX_ENV] = outbox;
  // The module's `app` is a factory: Studio's loader calls it with Studio's runtime hooks, as this does.
  const app = supportApp(studioRuntimeHooks());
  const project: StudioProject = {
    name: "w7-unit", root: process.cwd(), source: "manifest", secretValues: [],
    entries: [{
      id: "support-tools", kind: "workflow", label: "Support tools", source: { module: "./entries/support-tools.ts", export: "workflow" },
      body: { workflow: supportTools.workflow, agents: [], tools: [], fixture: { workflow: supportTools.workflow, app, definition: supportTools } }
    }]
  };
  const store = path.join(dir, "studio.sqlite");
  const devStore = await StudioDevStore.open({ location: store });
  const server = await startStudioServer({ token: TOKEN, project, devStore });
  const later: StudioServerHandle[] = [];
  cleanups.push(async () => {
    for (const handle of [server, ...later]) await handle.close();
    devStore.close(); rmSync(dir, { recursive: true, force: true });
    if (previous === undefined) delete process.env[OUTBOX_ENV]; else process.env[OUTBOX_ENV] = previous;
  });
  const again = async () => {
    const next = await startStudioServer({ token: TOKEN, project, devStore });
    later.push(next);
    return next;
  };
  return { server, outbox, store, again };
}

async function call<T = any>(server: StudioServerHandle, method: string, route: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(server.url + route, {
    method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { status: response.status, headers: response.headers, body: await response.json() as T };
}

async function poll<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string, timeoutMs = 10_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}: ${JSON.stringify(value).slice(0, 400)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Starts a run in the background and waits until its write_file call waits for a decision. */
async function waitingCall(server: StudioServerHandle, input: object = NOTE): Promise<{ runId: string; interrupt: StudioInterrupt }> {
  const started = await call(server, "POST", "/studio/v1/runs", { entry: "support-tools", input }, { prefer: "respond-async" });
  expect(started.status).toBe(202);
  const runId = started.body.id as string;
  const list = await poll(() => call(server, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`),
    (answer) => answer.body.interrupts.length > 0, "the write_file approval");
  return { runId, interrupt: list.body.interrupts[0] };
}

const resolve = <T = StudioInterruptResolved>(server: StudioServerHandle, id: string, body: unknown) =>
  call<T>(server, "POST", `/studio/v1/interrupts/${encodeURIComponent(id)}/resolve`, body);

const writes = (outbox: string) => existsSync(path.join(outbox, WRITES_LOG))
  ? readFileSync(path.join(outbox, WRITES_LOG), "utf8").split("\n").filter(Boolean)
  : [];

async function toolEvents(server: StudioServerHandle, runId: string): Promise<{ frames: unknown[]; tools: StudioToolCallEvent[] }> {
  const text = await (await fetch(`${server.url}/studio/v1/runs/${encodeURIComponent(runId)}/stream`)).text();
  const frames = text.split("\n\n").filter((frame) => /^data: /m.test(frame))
    .map((frame) => JSON.parse(frame.split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6)).join("\n")) as unknown);
  const tools = frames.filter((frame) => /^studio\.tool\./.test(String((frame as { kind?: unknown }).kind))).map(parseStudioToolCallEvent);
  return { frames, tools };
}

describe("tool approvals and tool call events (function model, deterministic)", () => {
  it("a test's run asks nobody (§6.15): write_file in an experiment row is approved at once, written once, and the row is scored", async () => {
    const { server, outbox } = await start();
    const row = await call(server, "POST", "/studio/v1/datasets/tickets/rows", { input: NOTE });
    expect(row.status).toBe(201);
    const started = await call(server, "POST", "/studio/v1/experiments", {
      dataset: "tickets", entry: "support-tools", preset: null, evaluators: [{ kind: "workflow.status", params: { status: "succeeded" } }]
    });
    expect(started.status).toBe(202);
    const done = await poll(() => call(server, "GET", `/studio/v1/experiments/${encodeURIComponent(started.body.id)}`),
      (answer) => answer.body.status !== "running", "the test run", 20_000);
    expect(done.body).toMatchObject({ status: "completed", scored: 1, passed: 1 });
    expect(done.body.results[0]).toMatchObject({ status: "scored", runStatus: "succeeded", passed: true });
    // The call ran exactly as the model asked, once; no row ever waited for a person.
    expect(readFileSync(path.join(outbox, NOTE.file), "utf8")).toBe(NOTE.note);
    expect(writes(outbox)).toEqual([NOTE.file]);
    const runId = done.body.results[0].runId as string;
    expect((await call(server, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`)).body.interrupts).toEqual([]);
    // An ordinary run of the same agent still asks first.
    const { interrupt } = await waitingCall(server, { ...NOTE, file: "ticket-43.txt" });
    expect(interrupt).toMatchObject({ kind: "tool", status: "pending", label: "write_file" });
    // The call's own record says the tests approved it, and why: in the stream, the stored event log and its Calls list.
    const approval = { reviewerId: STUDIO_TESTS_REVIEWER_ID, reason: "In tests, every tool call that asks first is approved." };
    const { tools } = await toolEvents(server, runId);
    const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
    for (const event of tools) expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioToolCallEvent" }, event, document)).toEqual([]);
    expect(tools.filter((event) => event.metadata.toolCall.callId === WRITE_CALL_ID).map((event) => [event.kind, event.metadata.toolCall.approval]))
      .toEqual([["studio.tool.started", approval], ["studio.tool.finished", undefined]]);
    const calls = await call(server, "GET", `/studio/v1/runs/${encodeURIComponent(runId)}/calls?nodeId=assist`);
    expect(calls.body.calls.find((row: { kind: string }) => row.kind === "tool").call).toMatchObject({ toolName: "write_file", approval });
  }, 40_000);

  it("a replay of a test's run is a person's run (r10 blocker): it carries no test tag, asks before write_file, and records who " +
    "approved it; the experiment is unchanged", async () => {
    const { server, outbox, store } = await start();
    await call(server, "POST", "/studio/v1/datasets/tickets/rows", { input: NOTE });
    const started = await call(server, "POST", "/studio/v1/experiments", {
      dataset: "tickets", entry: "support-tools", preset: null, evaluators: [{ kind: "workflow.status", params: { status: "succeeded" } }]
    });
    const done = await poll(() => call(server, "GET", `/studio/v1/experiments/${encodeURIComponent(started.body.id)}`),
      (answer) => answer.body.status !== "running", "the test run", 20_000);
    const testRun = done.body.results[0].runId as string;
    const view = (await call(server, "GET", `/studio/v1/runs/${encodeURIComponent(testRun)}`)).body;
    const before = view.checkpoints.find((item: { nextNodeIds: string[] }) => item.nextNodeIds.includes("assist"));
    expect(before, "the checkpoint before assist").toBeDefined();
    // Replay (no patch) and Edit output and continue (a patch) share one planner: a replay stands for both here.
    const replay = await call(server, "POST", `/studio/v1/runs/${encodeURIComponent(testRun)}/fork`, { checkpointId: before.id },
      { prefer: "respond-async" });
    expect(replay.status).toBe(202);
    const replayId = replay.body.run.id as string;
    const waiting = await poll(() => call(server, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(replayId)}`),
      (answer) => answer.body.interrupts.length > 0, "the replay's write_file approval");
    expect(waiting.body.interrupts[0]).toMatchObject({ kind: "tool", status: "pending", label: "write_file", nodeId: "assist" });
    // Nothing ran meanwhile: the test's one write is the only one.
    expect(writes(outbox)).toEqual([NOTE.file]);
    const db = new DatabaseSync(store, { readOnly: true });
    try {
      const stored = db.prepare("SELECT input_json FROM studio_runs WHERE id = ?").get(replayId) as { input_json: string };
      expect(JSON.parse(stored.input_json).metadata?.[STUDIO_EXPERIMENT_METADATA_KEY]).toBeUndefined();
    } finally { db.close(); }
    const decided = await resolve(server, waiting.body.interrupts[0].id, { decision: "approve", reason: "Checked the ticket." });
    expect(decided.body.run.status).toBe("succeeded");
    expect(writes(outbox)).toEqual([NOTE.file, NOTE.file]);
    const { tools } = await toolEvents(server, replayId);
    const startedCall = tools.find((event) => event.kind === "studio.tool.started" && event.metadata.toolCall.callId === WRITE_CALL_ID);
    expect(startedCall?.metadata.toolCall.approval).toEqual({ reviewerId: decided.body.interrupt.resolution!.actor, reason: "Checked the ticket." });
    expect(startedCall?.metadata.toolCall.approval?.reviewerId).not.toBe(STUDIO_TESTS_REVIEWER_ID);
    // The experiment still has its one scored row, the test's own run.
    const after = (await call(server, "GET", `/studio/v1/experiments/${encodeURIComponent(started.body.id)}`)).body;
    expect(after.results.map((result: { runId: string; status: string }) => [result.runId, result.status])).toEqual([[testRun, "scored"]]);
    expect(after.updatedAt).toBe(done.body.updatedAt);
  }, 40_000);

  it("fake detector (function model, deterministic): write_file waits with typed arguments; edit then approve writes exactly the " +
    "edited content, once", async () => {
    const { server, outbox } = await start();
    const { runId, interrupt } = await waitingCall(server);
    expect(interrupt).toMatchObject({
      kind: "tool", status: "pending", nodeId: "assist", label: "write_file", decisions: ["approve", "edit", "reject", "respond"],
      input: { path: NOTE.file, content: NOTE.note },
      tool: { toolName: "write_file", callId: WRITE_CALL_ID, tag: "destructive", risk: null }
    });
    expect(interrupt.tool!.inputSchema).toMatchObject({ properties: { path: { type: "string" }, content: { type: "string" } } });
    expect((await call(server, "GET", "/studio/v1/interrupts")).body.pending).toBe(1);
    expect((await call(server, "GET", `/studio/v1/runs/${runId}`)).body.status).toBe("waiting");
    // Nothing is written while the call waits.
    expect(existsSync(path.join(outbox, NOTE.file))).toBe(false);
    expect(writes(outbox)).toEqual([]);

    const edited = { path: NOTE.file, content: "Refund approved by a person (edited)." };
    const decided = await resolve(server, interrupt.id, { decision: "approve", edits: edited });
    expect(decided.status).toBe(200);
    expect(decided.body.interrupt).toMatchObject({ status: "resolved", resolution: { decision: "approve", edits: edited } });
    expect(decided.body.receipt).toMatchObject({ action: "interrupt.resolve", summary: "Approved write_file with edited arguments" });
    expect(decided.body.receipt.detail).toMatchObject({ kind: "tool", edits: edited });
    expect(decided.body.run.status).toBe("succeeded");
    expect(readFileSync(path.join(outbox, NOTE.file), "utf8")).toBe(edited.content);
    expect(writes(outbox)).toEqual([NOTE.file]);
    const assist = decided.body.run.steps.find((step: { nodeId: string }) => step.nodeId === "assist") as unknown as { output: { content: string } };
    expect(assist.output.content).toContain(`"wrote":"${NOTE.file}"`);
    expect((await call(server, "GET", "/studio/v1/interrupts")).body.pending).toBe(0);

    // The model's call is in the run's stream, by its call id, and fits the schema.
    const { tools } = await toolEvents(server, runId);
    const write = tools.filter((event) => event.metadata.toolCall.callId === WRITE_CALL_ID);
    expect(write.map((event) => event.kind)).toEqual(["studio.tool.started", "studio.tool.finished"]);
    expect(write[1]!.metadata.toolCall).toMatchObject({ toolName: "write_file", source: "model", tag: "destructive", ok: true, error: null });
    expect(write[1]!.nodeId).toBe("assist");
  });

  it("reject needs a reason; with one, no file is written (write count 0) and the model is told why", async () => {
    const { server, outbox } = await start();
    const { runId, interrupt } = await waitingCall(server);
    const bare = await resolve<StudioErrorBody>(server, interrupt.id, { decision: "reject" });
    expect(bare.status).toBe(422);
    expect(bare.body.error).toMatchObject({ code: "invalid_decision", details: { field: "reason" } });
    const withEdits = await resolve<StudioErrorBody>(server, interrupt.id, { decision: "reject", reason: "No", edits: { path: "x.txt", content: "y" } });
    expect(withEdits.status).toBe(422);
    expect(withEdits.body.error.details!.field).toBe("edits");
    const rejected = await resolve(server, interrupt.id, { decision: "reject", reason: "Refunds need a manager" });
    expect(rejected.status).toBe(200);
    expect(rejected.body.run.status).toBe("succeeded");
    expect(rejected.body.receipt.summary).toBe("Rejected write_file");
    expect(existsSync(path.join(outbox, NOTE.file))).toBe(false);
    expect(writes(outbox)).toEqual([]);
    expect(JSON.stringify(rejected.body.run.steps.find((step: { nodeId: string }) => step.nodeId === "assist"))).toContain("Refunds need a manager");
    const receipts = (await call<StudioReceiptList>(server, "GET", `/studio/v1/receipts?runId=${encodeURIComponent(runId)}`)).body.receipts;
    expect(receipts.map((receipt) => receipt.action)).toEqual(["interrupt.resolve", "run.start"]);
  });

  it("edits that break the tool's schema get 422 naming the path; the call still waits and a valid decision wins once", async () => {
    const { server, outbox } = await start();
    const { interrupt } = await waitingCall(server);
    const broken = await resolve<StudioErrorBody>(server, interrupt.id, { decision: "approve", edits: { path: NOTE.file } });
    expect(broken.status).toBe(422);
    expect(broken.body.error).toMatchObject({ code: "invalid_tool_arguments", details: { field: "edits" } });
    expect(broken.body.error.message).toContain("$");
    expect(writes(outbox)).toEqual([]);
    const [one, two] = await Promise.all([
      resolve(server, interrupt.id, { decision: "approve" }),
      resolve(server, interrupt.id, { decision: "reject", reason: "Too late" })
    ]);
    expect([one.status, two.status].sort()).toEqual([200, 409]);
    const loser = one.status === 409 ? one : two;
    const winner = one.status === 200 ? one : two;
    expect((loser.body as unknown as StudioErrorBody).error).toMatchObject({ code: "interrupt_already_resolved", details: { receiptId: winner.body.receipt.id } });
    expect(writes(outbox)).toEqual(winner.body.interrupt.resolution?.decision === "approve" ? [NOTE.file] : []);
  });

  it("an edit the runtime would refuse (maxLength, a keyword Studio's own check does not read) gets 422 before anything is " +
    "recorded; the call still waits, nothing is written, and a valid edit then writes once", async () => {
    const { server, outbox } = await start();
    const { runId, interrupt } = await waitingCall(server);
    const tooLong = { path: NOTE.file, content: "x".repeat(CONTENT_MAX + 1) };
    const refused = await resolve<StudioErrorBody>(server, interrupt.id, { decision: "approve", edits: tooLong });
    expect(refused.status).toBe(422);
    expect(refused.body.error).toMatchObject({ code: "invalid_tool_arguments", details: { field: "edits" } });
    expect(refused.body.error.details!.problems).toEqual([expect.objectContaining({ path: "$.content" })]);
    // Nothing was decided: no receipt, the row still waits, the run still runs, and nothing was written.
    const pending = await call(server, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}&status=all`);
    expect(pending.body.interrupts.map((row: StudioInterrupt) => row.status)).toEqual(["pending"]);
    expect((await call<StudioReceiptList>(server, "GET", `/studio/v1/receipts?runId=${encodeURIComponent(runId)}`)).body.receipts
      .map((receipt) => receipt.action)).toEqual(["run.start"]);
    expect((await call(server, "GET", `/studio/v1/runs/${runId}`)).body.status).toBe("waiting");
    expect(writes(outbox)).toEqual([]);
    const fits = { path: NOTE.file, content: "y".repeat(CONTENT_MAX) };
    const decided = await resolve(server, interrupt.id, { decision: "approve", edits: fits });
    expect(decided.status).toBe(200);
    expect(decided.body.receipt.summary).toBe("Approved write_file with edited arguments");
    expect(decided.body.run.status).toBe("succeeded");
    expect(readFileSync(path.join(outbox, NOTE.file), "utf8")).toBe(fits.content);
    expect(writes(outbox)).toEqual([NOTE.file]);
  });

  it("tool steps stream start, progress in order and finish by call id; a failing tool fails its step and the run; " +
    "every frame is JSON and every tool frame fits StudioToolCallEvent", async () => {
    const { server } = await start();
    const { runId, interrupt } = await waitingCall(server, { ...NOTE, failSync: true });
    const decided = await resolve(server, interrupt.id, { decision: "approve" });
    expect(decided.status).toBe(200);
    expect(decided.body.run.status).toBe("failed");
    const sync = decided.body.run.steps.find((step: { nodeId: string }) => step.nodeId === "sync") as { status: string; error: string };
    expect(sync).toMatchObject({ status: "failed", error: SYNC_FAILURE });
    const { frames, tools } = await toolEvents(server, runId);
    expect(frames.every((frame) => typeof frame === "object" && frame !== null && !Array.isArray(frame))).toBe(true);
    const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
    for (const event of tools) expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioToolCallEvent" }, event, document)).toEqual([]);
    const exported = tools.filter((event) => event.nodeId === "export");
    expect(exported.map((event) => event.kind)).toEqual([
      "studio.tool.started", ...Array.from({ length: PROGRESS_STEPS }, () => "studio.tool.progress"), "studio.tool.finished"
    ]);
    expect(new Set(exported.map((event) => event.metadata.toolCall.callId)).size).toBe(1);
    expect(exported.filter((event) => event.kind === "studio.tool.progress").map((event) => event.metadata.toolCall.progress))
      .toEqual(Array.from({ length: PROGRESS_STEPS }, (_, index) => ({ page: index + 1, of: PROGRESS_STEPS })));
    expect(exported[0]!.metadata.toolCall).toMatchObject({ toolName: "export_report", source: "node", tag: "read-only" });
    const failed = tools.filter((event) => event.nodeId === "sync");
    expect(failed.map((event) => event.kind)).toEqual(["studio.tool.started", "studio.tool.finished"]);
    expect(failed[1]!.metadata.toolCall).toMatchObject({ toolName: "sync_crm", tag: "writes", ok: false });
    expect(failed[1]!.metadata.toolCall.error).toContain(SYNC_FAILURE);
  });

  it("opening the store again keeps a row a live attempt waits on, and withdraws one whose run's owner is gone", async () => {
    const { server, outbox, store } = await start();
    const { interrupt } = await waitingCall(server);
    // A peer opening the same store (as a second server would) leaves the live attempt's row alone.
    const peer = await StudioDevStore.open({ location: store });
    const peerControls = await openStudioControls(peer);
    expect(peerControls.interrupts.store.get(interrupt.id)?.status).toBe("pending");
    const at = new Date().toISOString();
    peerControls.interrupts.store.upsert({
      runId: "workflow_run_owner_gone", workflowId: "support-tools", kind: "tool", nodeId: "assist", label: "write_file", key: "call_gone",
      checkpointId: "", reason: "left by a server that is gone", input: {}, answerSchema: null, breakpoint: null, tool: null, expiresAt: null, since: at
    }, at);
    peerControls.close();
    peer.close();
    const next = await StudioDevStore.open({ location: store });
    const nextControls = await openStudioControls(next);
    expect(nextControls.interrupts.store.get(interrupt.id)?.status).toBe("pending");
    expect(nextControls.interrupts.store.list().find((row) => row.key === "call_gone")?.status).toBe("withdrawn");
    nextControls.close();
    next.close();
    const decided = await resolve(server, interrupt.id, { decision: "approve" });
    expect(decided.status).toBe(200);
    expect(writes(outbox)).toEqual([NOTE.file]);
  });

  it("a graceful stop (close, as on SIGTERM or Ctrl+C) while the call waits interrupts the run, never fails it; after a start " +
    "Continue asks again and approving writes once", async () => {
    const { server, outbox, again } = await start();
    const { runId, interrupt } = await waitingCall(server);
    await server.close(); // Resolves: an interrupted run is settled.
    expect(writes(outbox)).toEqual([]);
    const next = await again();
    const stopped = await call(next, "GET", `/studio/v1/runs/${encodeURIComponent(runId)}`);
    expect(stopped.body.status).toBe("interrupted");
    const rows = await call(next, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}&status=all`);
    expect(rows.body.interrupts.map((row: StudioInterrupt) => [row.id, row.status])).toEqual([[interrupt.id, "withdrawn"]]);
    expect((await resolve(next, interrupt.id, { decision: "approve" })).status).toBe(409);
    const continued = await call(next, "POST", `/studio/v1/runs/${encodeURIComponent(runId)}/continue`,
      { checkpointId: stopped.body.lastCheckpointId }, { prefer: "respond-async" });
    expect(continued.status).toBe(202);
    const asked = await poll(() => call(next, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`),
      (answer) => answer.body.interrupts.length > 0, "the write_file approval asked again");
    expect(asked.body.interrupts[0]).toMatchObject({ kind: "tool", status: "pending", label: "write_file" });
    expect(asked.body.interrupts[0].id).not.toBe(interrupt.id);
    expect(writes(outbox)).toEqual([]);
    const decided = await resolve(next, asked.body.interrupts[0].id, { decision: "approve" });
    expect(decided.status).toBe(200);
    expect(decided.body.run.status).toBe("succeeded");
    expect(writes(outbox)).toEqual([NOTE.file]);
  });

  it("a call whose attempt ends before a decision is withdrawn, and a decision on it is refused with 409", async () => {
    const { server, outbox } = await start();
    const { runId, interrupt } = await waitingCall(server);
    const cancelled = await call(server, "POST", `/studio/v1/runs/${encodeURIComponent(runId)}/cancel`, {});
    expect(cancelled.status).toBeLessThan(300);
    await poll(() => call(server, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}&status=all`),
      (answer) => answer.body.interrupts[0]?.status === "withdrawn", "the withdrawn row");
    const late = await resolve(server, interrupt.id, { decision: "approve" });
    expect(late.status).toBe(409);
    expect(writes(outbox)).toEqual([]);
  });

  it("reports waiting on GET /studio/v1/runs/{id} while a tool interrupt is resolving, matching totals, trace, and thread views", async () => {
    const { server, outbox, store } = await start();
    const createdThread = await call(server, "POST", "/studio/v1/threads", { entryId: "support-tools" });
    expect(createdThread.status).toBe(201);
    const threadId = createdThread.body.id as string;
    const started = await call(server, "POST", `/studio/v1/threads/${encodeURIComponent(threadId)}/runs`, { entry: "support-tools", input: NOTE }, { prefer: "respond-async" });
    expect(started.status).toBe(202);
    const runId = started.body.id as string;
    const waiting = await poll(() => call(server, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`),
      (answer) => answer.body.interrupts.length > 0, "the write_file approval");
    const interrupt = waiting.body.interrupts[0] as StudioInterrupt;
    // Simulate the decision claim race: the interrupt row transitions to `resolving` while the run is still `running`.
    const db = new DatabaseSync(store);
    try {
      const claimed = db.prepare(
        "UPDATE studio_interrupts SET status = 'resolving', claim_id = 'receipt_decision_race' WHERE id = ? AND status = 'pending'"
      ).run(interrupt.id);
      expect(claimed.changes).toBe(1);
      const raw = db.prepare("SELECT status FROM studio_interrupts WHERE id = ?").get(interrupt.id) as { status: string };
      expect(raw.status).toBe("resolving");
    } finally { db.close(); }

    const runView = await call(server, "GET", `/studio/v1/runs/${encodeURIComponent(runId)}`);
    expect(runView.status).toBe(200);
    expect(runView.body.status).toBe("waiting");
    expect(runView.body.runRecord?.status).toBe("waiting_approval");

    const totals = await call(server, "GET", `/studio/v1/runs/${encodeURIComponent(runId)}/totals`);
    expect(totals.status).toBe(200);
    expect(totals.body.status).toBe("waiting");

    const trace = await call(server, "GET", `/studio/v1/runs/${encodeURIComponent(runId)}/trace`);
    expect(trace.status).toBe(200);
    const runSpan = (trace.body.spans as Array<{ kind: string; status: string }>).find((span) => span.kind === "run");
    expect(runSpan?.status).toBe("waiting");

    expect(runView.body.threadId).toBe(threadId);
    const thread = await call(server, "GET", `/studio/v1/threads/${encodeURIComponent(threadId)}`);
    expect(thread.status).toBe(200);
    expect(thread.body.status).toBe("waiting");

    const listedInterrupts = await call(server, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`);
    expect(listedInterrupts.body.interrupts.map((row: StudioInterrupt) => row.status)).toEqual(["pending"]);

    // Release the simulated claim and finish cleanly so the live attempt settles.
    const releaseDb = new DatabaseSync(store);
    try {
      releaseDb.prepare(
        "UPDATE studio_interrupts SET status = 'pending', claim_id = NULL WHERE id = ? AND status = 'resolving'"
      ).run(interrupt.id);
    } finally { releaseDb.close(); }

    const decided = await resolve(server, interrupt.id, { decision: "approve" });
    expect(decided.status).toBe(200);
    expect(decided.body.run.status).toBe("succeeded");
    expect(writes(outbox)).toEqual([NOTE.file]);
  });

  it("aligns GET /runs/{id}, runRecord, /totals, /trace, and /threads/{id} across pending and resolving states on a shared/external interrupt store with 0 local SQLite rows", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-w7-ext-"));
    const outbox = path.join(dir, "outbox");
    const previous = process.env[OUTBOX_ENV];
    process.env[OUTBOX_ENV] = outbox;
    const app = supportApp(studioRuntimeHooks());
    const project: StudioProject = {
      name: "w7-external-unit", root: process.cwd(), source: "manifest", secretValues: [],
      entries: [{
        id: "support-tools", kind: "workflow", label: "Support tools", source: { module: "./entries/support-tools.ts", export: "workflow" },
        body: { workflow: supportTools.workflow, agents: [], tools: [], fixture: { workflow: supportTools.workflow, app, definition: supportTools } }
      }]
    };
    const backing = await StudioDevStore.open({ location: path.join(dir, "backing.sqlite") });
    const externalDb = new DatabaseSync(":memory:");
    setupInterruptSchema(externalDb);
    const externalBacking = new StudioInterruptStore(externalDb);
    const deliveries = new Map<string, { readonly receiptId: string; readonly answer: unknown }>();
    const externalInterrupts = {
      get: async (id: string) => externalBacking.get(id),
      forRun: async (runId: string) => externalBacking.forRun(runId),
      list: async (statuses?: readonly StudioInterruptRow["status"][]) => externalBacking.list(statuses),
      changeSignature: async () => externalBacking.changeSignature(),
      runsWithOpenRows: async () => externalBacking.runsWithOpenRows(),
      waitingRuns: async () => [],
      lastEventSeq: async () => externalBacking.lastEventSeq(),
      eventsAfter: async () => [],
      upsert: async (projection: StudioInterruptProjection, at: string) => externalBacking.upsert(projection, at),
      claim: async (id: string, receiptId: string, at: string, delivery?: { readonly receiptId: string; readonly answer: unknown }) => {
        const claimed = externalBacking.claim(id, receiptId, at);
        if (claimed && delivery !== undefined) deliveries.set(id, delivery);
        return claimed;
      },
      claimMany: async (claims: readonly { id: string; receiptId: string; checkpointId: string }[], at: string) => externalBacking.claimMany(claims, at),
      release: async (id: string, receiptId: string, at: string) => {
        deliveries.delete(id);
        externalBacking.release(id, receiptId, at);
      },
      resolve: async (id: string, resolution: Parameters<StudioInterruptStore["resolve"]>[1]) => externalBacking.resolve(id, resolution),
      withdraw: async (runId: string, keepIds: ReadonlySet<string>, at: string) => externalBacking.withdraw(runId, keepIds, at),
      withdrawOnly: async (runId: string, ids: readonly string[], at: string) => {
        const keep = new Set(externalBacking.forRun(runId).filter((row) => !ids.includes(row.id)).map((row) => row.id));
        return externalBacking.withdraw(runId, keep, at);
      },
      deliveries: async (ids: readonly string[]) => ids.flatMap((id) => {
        const row = externalBacking.get(id);
        return row === undefined ? [] : [{ id: row.id, status: row.status, delivery: deliveries.get(id) }];
      })
    } as unknown as PostgresStudioInterruptStore;

    const localStorePath = path.join(dir, "studio.sqlite");
    const devStore = await StudioDevStore.open({
      location: localStorePath,
      runs: backing.runs,
      runStore: { ...backing.records, runProjects: backing.runProjects, interrupts: externalInterrupts }
    });
    const server = await startStudioServer({ token: TOKEN, project, devStore });
    cleanups.push(async () => {
      await server.close();
      devStore.close();
      backing.close();
      externalDb.close();
      rmSync(dir, { recursive: true, force: true });
      if (previous === undefined) delete process.env[OUTBOX_ENV]; else process.env[OUTBOX_ENV] = previous;
    });

    const createdThread = await call(server, "POST", "/studio/v1/threads", { entryId: "support-tools" });
    expect(createdThread.status).toBe(201);
    const threadId = createdThread.body.id as string;
    const started = await call(server, "POST", `/studio/v1/threads/${encodeURIComponent(threadId)}/runs`, { entry: "support-tools", input: NOTE }, { prefer: "respond-async" });
    expect(started.status).toBe(202);
    const runId = started.body.id as string;

    const waiting = await poll(() => call(server, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`),
      (answer) => answer.body.interrupts.length > 0, "the external write_file approval");
    const interrupt = waiting.body.interrupts[0] as StudioInterrupt;

    const assertLocalSqliteHasZeroInterruptRows = () => {
      const localDb = new DatabaseSync(localStorePath);
      try {
        const count = localDb.prepare("SELECT COUNT(*) AS count FROM studio_interrupts").get() as { count: number };
        expect(count.count).toBe(0);
      } finally { localDb.close(); }
    };

    const assertAllViewsWaiting = async () => {
      assertLocalSqliteHasZeroInterruptRows();

      const runView = await call(server, "GET", `/studio/v1/runs/${encodeURIComponent(runId)}`);
      expect(runView.status).toBe(200);
      expect(runView.body.status).toBe("waiting");
      expect(runView.body.recordStatus).toBe("waiting_approval");
      expect(runView.body.runRecord?.status).toBe("waiting_approval");
      expect(runView.body.runRecord?.approvals).toMatchObject({ waiting: 1 });

      const totals = await call(server, "GET", `/studio/v1/runs/${encodeURIComponent(runId)}/totals`);
      expect(totals.status).toBe(200);
      expect(totals.body.status).toBe("waiting");

      const trace = await call(server, "GET", `/studio/v1/runs/${encodeURIComponent(runId)}/trace`);
      expect(trace.status).toBe(200);
      const spans = trace.body.spans as Array<{ kind: string; status: string }>;
      expect(spans.find((span) => span.kind === "run")?.status).toBe("waiting");
      expect(spans.some((span) => span.kind === "tool" && span.status === "waiting")).toBe(true);

      const thread = await call(server, "GET", `/studio/v1/threads/${encodeURIComponent(threadId)}`);
      expect(thread.status).toBe(200);
      expect(thread.body.status).toBe("waiting");

      const listedInterrupts = await call(server, "GET", `/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`);
      expect(listedInterrupts.body.interrupts.map((row: StudioInterrupt) => row.status)).toEqual(["pending"]);
    };

    // 1) External row is `pending` (local SQLite has 0 rows).
    expect((externalDb.prepare("SELECT status FROM studio_interrupts WHERE id = ?").get(interrupt.id) as { status: string }).status).toBe("pending");
    await assertAllViewsWaiting();

    // 2) External row transitions to `resolving` (local SQLite still has 0 rows).
    const claimed = externalDb.prepare(
      "UPDATE studio_interrupts SET status = 'resolving', claim_id = 'receipt_decision_race' WHERE id = ? AND status = 'pending'"
    ).run(interrupt.id);
    expect(claimed.changes).toBe(1);
    expect((externalDb.prepare("SELECT status FROM studio_interrupts WHERE id = ?").get(interrupt.id) as { status: string }).status).toBe("resolving");
    await assertAllViewsWaiting();

    // Release the simulated claim and approve so the live attempt settles cleanly.
    externalDb.prepare(
      "UPDATE studio_interrupts SET status = 'pending', claim_id = NULL WHERE id = ? AND status = 'resolving'"
    ).run(interrupt.id);
    const decided = await resolve(server, interrupt.id, { decision: "approve" });
    expect(decided.status).toBe(200);
    expect(decided.body.run.status).toBe("succeeded");
    expect(writes(outbox)).toEqual([NOTE.file]);
  });
});
