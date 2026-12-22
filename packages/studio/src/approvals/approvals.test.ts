// /studio/v1/approvals through the real routes, in process, on a file-backed dev store, with the Studio fixture's
// `approval-pair` entry (two approvals that wait in one step). Scripted (deterministic): no model is called and
// settle_order moves no money. The record is a view over the interrupt rows: every assertion reads record fields
// (kind, allowed, onDeny, status, resolution), and the refusals read `error.details.refusal.code`.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { STUDIO_COMPONENT_SCHEMAS, validateStudioJsonSchema, withStudioToken, type ApprovalDecided, type ApprovalList, type ApprovalRecordV1, type StudioErrorBody } from "@omega/studio-protocol";
import { app as pairApp, workflow as pair } from "../../fixtures/studio-fixture/entries/approval-pair.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const TOKEN = "studio_unit_test_token_00000000000000000000";
const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));
const project: StudioProject = {
  name: "approvals-unit", root: process.cwd(), source: "manifest", secretValues: [],
  entries: [{
    id: "approval-pair", kind: "workflow", label: "approval-pair", source: { module: "./entries/approval-pair.ts", export: "workflow" },
    body: { workflow: pair.workflow, agents: [], tools: [], fixture: { workflow: pair.workflow, app: pairApp, definition: pair } }
  }]
};

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function start(): Promise<StudioServerHandle> {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-approvals-"));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ token: TOKEN, project, devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); rmSync(dir, { recursive: true, force: true }); });
  return server;
}

async function call<T = any>(server: StudioServerHandle, method: string, route: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(server.url + route, {
    method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { status: response.status, headers: response.headers, body: await response.json() as T };
}

const decide = <T = ApprovalDecided>(server: StudioServerHandle, id: string, body: unknown, headers: Record<string, string> = {}) =>
  call<T>(server, "POST", `/studio/v1/approvals/${encodeURIComponent(id)}/decide`, body, headers);

/** One run of approval-pair, waiting on both approvals; on a thread when `threadId` is given. */
async function waitingRun(server: StudioServerHandle, threadId?: string): Promise<{ runId: string; approvals: ApprovalRecordV1[] }> {
  const run = threadId === undefined
    ? await call(server, "POST", "/studio/v1/runs", { entry: "approval-pair", input: { order: "A-1" } })
    : await call(server, "POST", `/studio/v1/threads/${encodeURIComponent(threadId)}/runs`, { input: { order: "A-2" } });
  expect(run.status).toBe(200);
  expect(run.body.status).toBe("waiting");
  const list = await call<ApprovalList>(server, "GET", `/studio/v1/approvals?runId=${encodeURIComponent(run.body.id)}`);
  expect(list.status).toBe(200);
  return { runId: run.body.id, approvals: [...list.body.approvals] };
}

/** SSE text up to (and including) the first frame that contains `until`. */
async function streamUntil(response: Response, until: string): Promise<string> {
  const reader = response.body!.getReader();
  let text = "";
  try {
    while (!text.includes(until)) {
      const next = await reader.read();
      if (next.done) break;
      text += new TextDecoder().decode(next.value);
    }
    return text;
  } finally { await reader.cancel(); }
}

const frames = (text: string) => text.split("\n\n").filter((frame) => /^data: /m.test(frame)).map((frame) => {
  const lines = frame.split("\n");
  return {
    id: lines.find((line) => line.startsWith("id: "))?.slice(4),
    kind: lines.find((line) => line.startsWith("event: "))?.slice(7),
    data: JSON.parse(lines.filter((line) => line.startsWith("data: ")).map((line) => line.slice(6)).join("\n")) as Record<string, any>
  };
});

describe("approvals: a view over the interrupt rows (scripted, deterministic: no model)", () => {
  it("lists a workflow approval as an ApprovalRecordV1 and gets one by id; an unknown id is 404 approval_not_found", async () => {
    const server = await start();
    const { runId, approvals } = await waitingRun(server);
    expect(approvals).toHaveLength(2);
    const refund = approvals.find((item) => item.subject.nodeId === "refund")!;
    expect(refund).toMatchObject({
      schema: "omega.approval/v1", runId, kind: "interrupt", source: "studio", title: "Approve Refund", allowed: ["approve", "deny"],
      onDeny: "stop_run", status: "pending", subject: { nodeId: "refund", label: "Refund" }, whoMayDecide: { roles: ["runs:update"] },
      links: { run: `/studio/v1/runs/${runId}` }
    });
    expect(refund.detail).toContain("Refund over $100 needs a person.");
    expect(refund.times.requestedAt).toEqual(expect.any(String));
    expect(refund.resolution).toBeUndefined();
    const one = await call<ApprovalRecordV1>(server, "GET", `/studio/v1/approvals/${encodeURIComponent(refund.id)}`);
    expect(one.status).toBe(200);
    expect(one.body).toEqual(refund);
    const missing = await call<StudioErrorBody>(server, "GET", "/studio/v1/approvals/no-such-approval");
    expect(missing.status).toBe(404);
    expect(missing.body.error).toMatchObject({ code: "approval_not_found" });
    const missingDecide = await decide<StudioErrorBody>(server, "no-such-approval", { decision: "approve" });
    expect(missingDecide.status).toBe(404);
    expect(missingDecide.body.error.code).toBe("approval_not_found");
  });

  it("filters by status, runId, threadId and kind, and pages oldest first with a cursor", async () => {
    const server = await start();
    const first = await waitingRun(server);
    const thread = await call(server, "POST", "/studio/v1/threads", { entryId: "approval-pair" });
    expect(thread.status).toBe(201);
    const second = await waitingRun(server, thread.body.id);
    const all = await call<ApprovalList>(server, "GET", "/studio/v1/approvals");
    expect(all.status).toBe(200);
    expect(all.body.approvals).toHaveLength(4);
    expect(all.body.pending).toBe(4);
    expect(all.body.next).toBeUndefined();
    const order = all.body.approvals.map((item) => [item.times.requestedAt, item.id].join(" "));
    expect(order).toEqual([...order].sort());
    // runId and threadId
    expect((await call<ApprovalList>(server, "GET", `/studio/v1/approvals?runId=${first.runId}`)).body.approvals.map((item) => item.runId))
      .toEqual([first.runId, first.runId]);
    const onThread = await call<ApprovalList>(server, "GET", `/studio/v1/approvals?threadId=${encodeURIComponent(thread.body.id)}`);
    expect(onThread.body.approvals.map((item) => [item.runId, item.threadId])).toEqual([[second.runId, thread.body.id], [second.runId, thread.body.id]]);
    // kind
    expect((await call<ApprovalList>(server, "GET", "/studio/v1/approvals?kind=interrupt")).body.approvals).toHaveLength(4);
    expect((await call<ApprovalList>(server, "GET", "/studio/v1/approvals?kind=tool")).body.approvals).toEqual([]);
    // status: decide one, then pending, resolved and all differ
    const decided = first.approvals[0]!;
    expect((await decide(server, decided.id, { decision: "approve" })).status).toBe(200);
    const pending = await call<ApprovalList>(server, "GET", "/studio/v1/approvals");
    expect(pending.body.approvals.map((item) => item.id)).not.toContain(decided.id);
    expect(pending.body.pending).toBe(3);
    const resolved = await call<ApprovalList>(server, "GET", "/studio/v1/approvals?status=resolved");
    expect(resolved.body.approvals.map((item) => [item.id, item.status])).toEqual([[decided.id, "resolved"]]);
    // Deciding one bound approval advances the run's checkpoint, withdrawing the superseded sibling and issuing a new bound row.
    const allAfter = await call<ApprovalList>(server, "GET", "/studio/v1/approvals?status=all");
    expect(allAfter.body.approvals).toHaveLength(5);
    const withdrawn = await call<ApprovalList>(server, "GET", "/studio/v1/approvals?status=withdrawn");
    expect(withdrawn.body.approvals.map((item) => [item.id, item.status])).toEqual([[first.approvals[1]!.id, "withdrawn"]]);
    expect((await call<ApprovalList>(server, "GET", "/studio/v1/approvals?status=expired")).body.approvals).toEqual([]);
    // paging: limit 1 walks the same order the whole list has
    const walked: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const answer = await call<ApprovalList>(server, "GET", `/studio/v1/approvals?status=all&limit=1${cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`}`);
      expect(answer.status).toBe(200);
      expect(answer.body.approvals.length).toBeLessThanOrEqual(1);
      walked.push(...answer.body.approvals.map((item) => item.id));
      cursor = answer.body.next;
      if (cursor === undefined) break;
    }
    expect(walked).toEqual(allAfter.body.approvals.map((item) => item.id));
    const two = await call<ApprovalList>(server, "GET", "/studio/v1/approvals?status=all&limit=2");
    expect(two.body.approvals).toHaveLength(2);
    expect(two.body.next).toEqual(expect.any(String));
    const rest = await call<ApprovalList>(server, "GET", `/studio/v1/approvals?status=all&limit=3&cursor=${encodeURIComponent(two.body.next!)}`);
    expect([...two.body.approvals, ...rest.body.approvals].map((item) => item.id)).toEqual(walked);
    expect(rest.body.next).toBeUndefined();
    // bad queries are 400 invalid_request
    for (const query of ["status=open", "kind=nope", "limit=0", "limit=201", "limit=two", "cursor=not-a-cursor", "order=desc"]) {
      const bad = await call<StudioErrorBody>(server, "GET", `/studio/v1/approvals?${query}`);
      expect([query, bad.status, bad.body.error.code]).toEqual([query, 400, "invalid_request"]);
    }
  });

  it("decides a workflow approval: approve, the same decision again is a duplicate, a different one is 409 APPROVAL_ALREADY_DECIDED", async () => {
    const server = await start();
    const { runId, approvals } = await waitingRun(server);
    const refund = approvals.find((item) => item.subject.nodeId === "refund")!;
    const approved = await decide(server, refund.id, { decision: "approve", reason: "Checked the order" });
    expect(approved.status).toBe(200);
    expect(approved.headers.get("studio-receipt-id")).toEqual(expect.any(String));
    expect(approved.body.duplicate).toBeUndefined();
    expect(approved.body.receiptId).toBe(approved.headers.get("studio-receipt-id"));
    expect(approved.body.approval).toMatchObject({
      id: refund.id, runId, status: "resolved",
      resolution: { decision: "approve", reason: "Checked the order", actor: { kind: "user", display: "local user", id: "local" }, receiptId: approved.body.receiptId }
    });
    expect(approved.body.approval.times.decidedAt).toEqual(expect.any(String));
    // The interrupt view agrees: the same row, decided as approve.
    const interrupt = await call(server, "GET", `/studio/v1/interrupts/${encodeURIComponent(refund.id)}`);
    expect(interrupt.body).toMatchObject({ status: "resolved", resolution: { decision: "approve", receiptId: approved.body.receiptId } });
    // The same decision again: 200, the original record, duplicate.
    const again = await decide(server, refund.id, { decision: "approve", reason: "Checked the order" });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ duplicate: true, approval: { id: refund.id, status: "resolved", resolution: { decision: "approve", receiptId: approved.body.receiptId } } });
    // A different decision: 409 with the refusal envelope.
    const conflict = await decide<StudioErrorBody>(server, refund.id, { decision: "deny", reason: "Changed my mind" });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error).toMatchObject({
      code: "approval_already_decided", details: { refusal: { code: "APPROVAL_ALREADY_DECIDED", kind: "conflict", cause: expect.any(String), next: expect.any(String) } }
    });
    // Only one receipt was written for the approval.
    const receipts = await call(server, "GET", `/studio/v1/receipts?interruptId=${encodeURIComponent(refund.id)}`);
    expect(receipts.body.receipts).toHaveLength(1);
  });

  it("a deny needs a reason (422 APPROVAL_REASON_REQUIRED); a decision the approval does not take is 422 APPROVAL_DECISION_NOT_ALLOWED", async () => {
    const server = await start();
    const { approvals } = await waitingRun(server);
    const discount = approvals.find((item) => item.subject.nodeId === "discount")!;
    for (const body of [{ decision: "deny" }, { decision: "deny", reason: "   " }]) {
      const refused = await decide<StudioErrorBody>(server, discount.id, body);
      expect(refused.status).toBe(422);
      expect(refused.body.error).toMatchObject({ code: "invalid_decision", details: { refusal: { code: "APPROVAL_REASON_REQUIRED", kind: "input" } } });
    }
    const notAllowed = await decide<StudioErrorBody>(server, discount.id, { decision: "continue" });
    expect(notAllowed.status).toBe(422);
    expect(notAllowed.body.error).toMatchObject({ code: "invalid_decision", details: { refusal: { code: "APPROVAL_DECISION_NOT_ALLOWED" } } });
    const malformed = await decide<StudioErrorBody>(server, discount.id, { decision: "maybe" });
    expect(malformed.status).toBe(400);
    expect(malformed.body.error.code).toBe("invalid_request");
    // Nothing was decided by the refusals.
    expect((await call<ApprovalRecordV1>(server, "GET", `/studio/v1/approvals/${encodeURIComponent(discount.id)}`)).body.status).toBe("pending");
    const denied = await decide(server, discount.id, { decision: "deny", reason: "Discount is too high" });
    expect(denied.status).toBe(200);
    expect(denied.body.approval).toMatchObject({ status: "resolved", resolution: { decision: "deny", reason: "Discount is too high" } });
    const run = await call(server, "GET", `/studio/v1/runs/${encodeURIComponent(denied.body.approval.runId)}`);
    expect(run.body.status).toBe("refused");
  });

  it("a denied approval ends the run refused (WORKFLOW_APPROVAL_REJECTED), counted as refused and not as failed", async () => {
    // The refusal envelope: a refusal is a check saying no, with its own outcome `refused`, and is not counted as an error.
    const server = await start();
    const { approvals } = await waitingRun(server);
    const discount = approvals.find((item) => item.subject.nodeId === "discount")!;
    const denied = await decide(server, discount.id, { decision: "deny", reason: "Discount is too high" });
    expect(denied.status).toBe(200);
    const run = await call(server, "GET", `/studio/v1/runs/${encodeURIComponent(denied.body.approval.runId)}`);
    expect(run.body.status).toBe("refused");
    expect(run.body.metadata.refusal).toMatchObject({ kind: "policy", code: "WORKFLOW_APPROVAL_REJECTED" });
    expect(run.body.runRecord).toMatchObject({
      status: "refused", statusReason: "WORKFLOW_APPROVAL_REJECTED",
      refusal: { kind: "policy", code: "WORKFLOW_APPROVAL_REJECTED" },
      approvals: { waiting: 0, lastDecision: { decision: "denied" } }
    });
    const stats = await call(server, "GET", "/studio/v1/runs/stats");
    expect(stats.status).toBe(200);
    expect(stats.body.runs).toMatchObject({ refused: 1, failed: 0 });
  });

  it("honours Idempotency-Key (a replay answers the same receipt) and Prefer: respond-async (202)", async () => {
    const server = await start();
    const { approvals } = await waitingRun(server);
    const [one] = approvals;
    const key = { "idempotency-key": "approvals-unit-key-1" };
    const first = await decide(server, one!.id, { decision: "approve" }, key);
    expect(first.status).toBe(200);
    const replay = await decide(server, one!.id, { decision: "approve" }, key);
    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(replay.headers.get("studio-receipt-id")).toBe(first.headers.get("studio-receipt-id"));
    expect(replay.body).toEqual(first.body);
    const remaining = (await call<ApprovalList>(server, "GET", "/studio/v1/approvals")).body.approvals[0]!;
    const background = await decide(server, remaining.id, { decision: "approve" }, { prefer: "respond-async" });
    expect(background.status).toBe(202);
    expect(background.body.approval).toMatchObject({ id: remaining.id, status: "resolved", resolution: { decision: "approve" } });
  });

  it("streams approval.* events with the interrupt stream's ids, replayed after Last-Event-ID and live", async () => {
    const server = await start();
    const { approvals } = await waitingRun(server);
    const replayed = frames(await streamUntil(await fetch(`${server.url}/studio/v1/approvals/stream`), "studio.replayed"));
    const requested = replayed.filter((frame) => frame.kind === "approval.requested");
    expect(requested.map((frame) => frame.data.approval.id).sort()).toEqual(approvals.map((item) => item.id).sort());
    for (const frame of requested) {
      expect(frame.data).toMatchObject({ kind: "approval.requested", at: expect.any(String), approval: { schema: "omega.approval/v1", kind: "interrupt", status: "pending" } });
    }
    // The same ids as the interrupt stream: a client can switch streams with its Last-Event-ID.
    const interruptFrames = frames(await streamUntil(await fetch(`${server.url}/studio/v1/interrupts/stream`), "studio.replayed"));
    expect(requested.map((frame) => frame.id)).toEqual(interruptFrames.filter((frame) => frame.kind === "interrupt.created").map((frame) => frame.id));
    expect(replayed.some((frame) => frame.kind?.startsWith("interrupt."))).toBe(false);
    const last = requested.at(-1)!.id!;
    const live = await fetch(`${server.url}/studio/v1/approvals/stream`, { headers: { "last-event-id": last } });
    const liveText = streamUntil(live, "approval.resolved");
    const target = approvals[0]!;
    expect((await decide(server, target.id, { decision: "approve" })).status).toBe(200);
    const resolved = frames(await liveText).filter((frame) => frame.kind === "approval.resolved");
    expect(resolved).toHaveLength(1);
    expect(Number(resolved[0]!.id)).toBeGreaterThan(Number(last));
    expect(resolved[0]!.data).toMatchObject({
      kind: "approval.resolved", approval: { id: target.id, status: "resolved", resolution: { decision: "approve", actor: { display: "local user" } } }
    });
  });

  it("answers every list, get, decide and stream record as the published ApprovalRecordV1, with no field it does not declare", async () => {
    const server = await start();
    const { approvals } = await waitingRun(server);
    const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
    const problems = (record: unknown) => validateStudioJsonSchema({ $ref: "#/components/schemas/ApprovalRecordV1" }, record, document);
    expect(approvals.flatMap(problems)).toEqual([]);
    const target = approvals[0]!;
    expect(problems((await call(server, "GET", `/studio/v1/approvals/${encodeURIComponent(target.id)}`)).body)).toEqual([]);
    const replayed = frames(await streamUntil(await fetch(`${server.url}/studio/v1/approvals/stream`), "studio.replayed"));
    const requested = replayed.filter((frame) => frame.kind === "approval.requested");
    expect(requested).toHaveLength(approvals.length);
    expect(requested.flatMap((frame) => problems(frame.data.approval))).toEqual([]);
    const live = streamUntil(await fetch(`${server.url}/studio/v1/approvals/stream`, { headers: { "last-event-id": requested.at(-1)!.id! } }), "approval.resolved");
    const approved = await decide(server, target.id, { decision: "approve" });
    expect(approved.status).toBe(200);
    expect(problems(approved.body.approval)).toEqual([]);
    expect(problems((await decide(server, target.id, { decision: "approve" })).body.approval)).toEqual([]);
    const resolved = frames(await live).filter((frame) => frame.kind === "approval.resolved");
    expect(resolved).toHaveLength(1);
    expect(problems(resolved[0]!.data.approval)).toEqual([]);
  });
});
