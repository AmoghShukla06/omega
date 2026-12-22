// `/studio/v1/approvals`: the interrupt rows as ApprovalRecordV1 (studio-protocol approvals.ts). The list pages oldest
// first with an opaque cursor; one approval reads by its interrupt id; the stream is the interrupt stream with each event
// as its approval.* alias (the same ids); a decision is resolveInterrupt's (Idempotency-Key, Prefer: respond-async, the
// receipt header, step approvers) with the approvals vocabulary: deny needs a reason, edit merges over the call's
// arguments, respond answers a tool call in words. The same decision taken again answers 200 with `duplicate: true`; a
// different one on a decided approval is 409 APPROVAL_ALREADY_DECIDED. Who may decide (the step's approvers, from the
// server's record of the run) is checked before an Idempotency-Key replay, a duplicate answer and that 409. An approval
// outside the caller's thread scope or mask reads exactly as an unknown id. A decide past times.expiresAt is 409
// APPROVAL_EXPIRED, and one that names a subjectSha256 other than the record's is 409 APPROVAL_SUBJECT_CHANGED.

import type { JsonValue } from "@omega/core";
import {
  APPROVAL_KINDS, APPROVAL_STATUSES, approvalDecideToResolve, approvalRefusalError, isScriptApprovalId, parseApprovalDecideRequest, sameApprovalDecision,
  StudioProtocolError, toApprovalRecord, type ApprovalDecided, type ApprovalList, type ApprovalRecordV1, type StudioInterrupt
} from "@omega/studio-protocol";
import { decodePathSegment } from "../http/body.js";
import { workflowOfRun } from "../interrupts/decisions.js";
import { interruptOf, interruptsInScope, resolveInterruptAs, streamInterruptsAs, type StudioDecisionRoute, type StudioStreamExtra } from "../interrupts/routes.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import type { ServeAuthUser } from "../receipts/auth-user.js";
import { runInThreadScopeOnSeam } from "../threads/run-views.js";
import { studioThreadScope } from "../threads/thread-stamp.js";
import { approvalPathOf, checkStepApprovers } from "./approvers.js";
import { studioApprovalReader } from "./records.js";
import { decideScriptApprovalAsConsole, scriptApprovalInScope, scriptApprovalsInScope, scriptApprovalRecordFor } from "./script-approval-routes.js";
import { studioScriptApprovals } from "./script-approvals.js";

const LIST_PARAMS = new Set(["status", "runId", "threadId", "kind", "limit", "cursor"]);
const LIST_STATUSES: readonly string[] = [...APPROVAL_STATUSES, "all"];
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

const approvalIdOf = (context: StudioRouteContext) => decodePathSegment(context.params.interruptId ?? "", "approval id");
const notFound = (id: string) => new StudioProtocolError("approval_not_found", `No approval has the id ${JSON.stringify(id)}`, 404);
const invalid = (message: string, field: string) => new StudioProtocolError("invalid_request", message, 400, { field });

/** A page boundary: the last record's `[requestedAt, id]`, base64url JSON. Opaque to clients. */
function encodeCursor(record: ApprovalRecordV1): string {
  return Buffer.from(JSON.stringify([record.times.requestedAt, record.id]), "utf8").toString("base64url");
}

function decodeCursor(text: string): readonly [string, string] {
  try {
    if (!/^[A-Za-z0-9_-]{1,2048}$/.test(text)) throw new Error("not base64url");
    const value: unknown = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
    if (Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && typeof value[1] === "string") return [value[0], value[1]];
  } catch { /* refused below */ }
  throw invalid("cursor is not a cursor this list gave out; start again without it", "cursor");
}

const order = (a: Pick<ApprovalRecordV1, "id" | "times">, b: readonly [string, string]): number =>
  a.times.requestedAt < b[0] ? -1 : a.times.requestedAt > b[0] ? 1 : a.id < b[1] ? -1 : a.id > b[1] ? 1 : 0;

async function listApprovals(context: StudioRouteContext): Promise<void> {
  const { reply, state, url } = context;
  const params = url.searchParams;
  const unknown = [...params.keys()].find((name) => !LIST_PARAMS.has(name));
  if (unknown !== undefined) throw invalid(`approval lists take status, runId, threadId, kind, limit and cursor, not ${unknown}`, unknown);
  const status = params.get("status") ?? "pending";
  if (!LIST_STATUSES.includes(status)) throw invalid(`status must be one of ${LIST_STATUSES.join(", ")}`, "status");
  const kind = params.get("kind");
  if (kind !== null && !(APPROVAL_KINDS as readonly string[]).includes(kind)) throw invalid(`kind must be one of ${APPROVAL_KINDS.join(", ")}`, "kind");
  const limitText = params.get("limit");
  const limit = limitText === null ? DEFAULT_LIMIT : /^\d{1,3}$/.test(limitText) ? Number(limitText) : 0;
  if (limit < 1 || limit > MAX_LIMIT) throw invalid(`limit must be a whole number from 1 to ${MAX_LIMIT}`, "limit");
  const cursorText = params.get("cursor");
  const cursor = cursorText === null ? undefined : decodeCursor(cursorText);
  const runId = params.get("runId"), threadId = params.get("threadId");
  const { interrupts } = await interruptsInScope(context, true);
  // Status, kind and order come from the record alone; the server's reads (graphs, receipts) are made for the page only.
  const now = state.devStore.clock().toISOString();
  // Chat script records (script-approvals.ts) are read as the caller sees them and ordered with the interrupt rows.
  const scripts = (await scriptApprovalsInScope(context)).map((entry) => ({ interrupt: undefined, plain: scriptApprovalRecordFor(context, entry) }));
  const rows = [...interrupts.map((interrupt) => ({ interrupt: interrupt as StudioInterrupt | undefined, plain: toApprovalRecord({ studio: interrupt }, { now }) })), ...scripts]
    .sort((a, b) => order(a.plain, [b.plain.times.requestedAt, b.plain.id]));
  const matching = rows.filter(({ plain }) => (status === "all" || plain.status === status) && (kind === null || plain.kind === kind) &&
    (runId === null || plain.runId === runId) && (threadId === null || plain.threadId === threadId));
  const after = cursor === undefined ? matching : matching.filter(({ plain }) => order(plain, cursor) > 0);
  const reader = studioApprovalReader(state);
  const approvals: ApprovalRecordV1[] = [];
  for (const { interrupt, plain } of after.slice(0, limit)) approvals.push(interrupt === undefined ? plain : await reader.record(interrupt));
  const list: ApprovalList = {
    approvals,
    ...(after.length > limit ? { next: encodeCursor(approvals.at(-1)!) } : {}),
    pending: rows.filter(({ plain }) => plain.status === "pending").length
  };
  reply.json(200, list);
}

/**
 * The approval `id` when the caller may see it: its run is in the caller's thread scope and, with a run store URL, was not
 * executed under another mask scope. Any other id, known or not, is the same 404 approval_not_found.
 */
async function approvalInScope(context: StudioRouteContext, id: string): Promise<StudioInterrupt> {
  const interrupt = await interruptOf(context, id);
  if (interrupt === undefined) throw notFound(id);
  const { state } = context;
  if (!await runInThreadScopeOnSeam(state, interrupt.runId, studioThreadScope(context))) throw notFound(id);
  if (state.masks !== undefined) {
    try { await state.masks.checkRun(interrupt.runId, state.reads.registry.active.has(interrupt.runId)); } catch { throw notFound(id); }
  }
  return interrupt;
}

/** Refuses (403 APPROVAL_NOT_ALLOWED) a caller who is not one of the step's approvers, read from the server's record of the run. */
async function checkMayDecide(context: StudioRouteContext, interrupt: StudioInterrupt, actor: string, user: ServeAuthUser | undefined): Promise<void> {
  if (interrupt.kind !== "approval") return;
  const record = await context.state.devStore.runs.get(interrupt.runId);
  checkStepApprovers(context.state, interrupt, record?.workflow ?? await workflowOfRun(context.state, interrupt.runId), actor, user, approvalPathOf(record, interrupt));
}

async function getApproval(context: StudioRouteContext): Promise<void> {
  const id = approvalIdOf(context);
  if (isScriptApprovalId(id)) {
    const entry = studioScriptApprovals(context.state).get(id);
    if (entry === undefined || !await scriptApprovalInScope(context, entry)) throw notFound(id);
    context.reply.json(200, scriptApprovalRecordFor(context, entry));
    return;
  }
  const interrupt = await approvalInScope(context, id);
  context.reply.json(200, await studioApprovalReader(context.state).record(interrupt));
}

/** decideApproval as a resolveInterrupt decision route (interrupts/routes.ts). */
const decideRoute: StudioDecisionRoute = {
  async precheck(context, id, actor, user) {
    // Before an Idempotency-Key replay: an unknown or foreign id is 404, a caller who may not decide 403.
    await checkMayDecide(context, await approvalInScope(context, id), actor, user);
  },
  async request(context, id, body, actor, user) {
    const request = parseApprovalDecideRequest(body);
    const interrupt = await approvalInScope(context, id);
    // An unlisted caller on a step that names approvers learns nothing more about the decision (approvers.ts).
    await checkMayDecide(context, interrupt, actor, user);
    const approval = await studioApprovalReader(context.state).record(interrupt);
    if (interrupt.status !== "resolved") {
      if (approval.status === "expired") throw approvalRefusalError("APPROVAL_EXPIRED", { approvalId: approval.id, expiresAt: approval.times.expiresAt ?? null });
      if (request.subjectSha256 !== undefined && request.subjectSha256 !== approval.subjectSha256) {
        throw approvalRefusalError("APPROVAL_SUBJECT_CHANGED", { approvalId: approval.id, subjectSha256: approval.subjectSha256 ?? null });
      }
      return { request: approvalDecideToResolve(request, interrupt) };
    }
    const receiptId = interrupt.resolution?.receiptId ?? null;
    const decided = (record: ApprovalRecordV1): JsonValue =>
      ({ approval: record, duplicate: true, ...(receiptId === null ? {} : { receiptId }) } satisfies ApprovalDecided) as unknown as JsonValue;
    // The same decision is read against the call as the model asked it (an edit's keys are the ones it changed there).
    const reader = studioApprovalReader(context.state);
    if (!sameApprovalDecision(toApprovalRecord({ studio: interrupt }, await reader.options(interrupt)), request)) {
      throw approvalRefusalError("APPROVAL_ALREADY_DECIDED", {
        approvalId: approval.id, decision: approval.resolution?.decision ?? null, receiptId, decidedAt: approval.times.decidedAt ?? null
      });
    }
    // The stored copy leaves the serve user's display out: serve stores no part of that user (records.ts).
    return { answer: decided(approval), stored: decided(await studioApprovalReader(context.state, { displays: false }).record(interrupt)), receiptId };
  },
  async answer(context, outcome) {
    const decided = async (displays: boolean): Promise<JsonValue> => ({
      approval: await studioApprovalReader(context.state, { displays }).record(outcome.interrupt), receiptId: outcome.receipt.id
    } satisfies ApprovalDecided) as unknown as JsonValue;
    return { sent: await decided(true), stored: await decided(false) };
  }
};

function streamApprovals(context: StudioRouteContext): void | Promise<void> {
  const reader = studioApprovalReader(context.state);
  // Script records join the stream as approval.requested, approval.resolved and approval.withdrawn, read as this caller sees them.
  // The scope check is async; a chain keeps the events in order, and a record out of the caller's scope is skipped.
  const scripts: StudioStreamExtra = (writer) => {
    let chain: Promise<void> = Promise.resolve();
    return studioScriptApprovals(context.state).subscribe((change) => {
      chain = chain.then(async () => {
        if (!await scriptApprovalInScope(context, change.entry)) return;
        const approval = scriptApprovalRecordFor(context, change.entry);
        writer.event(undefined, change.kind, { kind: change.kind, at: change.at, approval } as unknown as JsonValue);
      }).catch(() => undefined);
    });
  };
  return streamInterruptsAs(context, async (event) => {
    const approval = await reader.event(event);
    return { kind: approval.kind, data: approval as unknown as JsonValue };
  }, true, scripts);
}

export const approvalRoutes: readonly StudioRoute[] = [
  { method: "GET", path: "/studio/v1/approvals", group: "api", operationId: "listApprovals", handle: listApprovals },
  { method: "GET", path: "/studio/v1/approvals/stream", group: "api", operationId: "streamApprovals", handle: streamApprovals },
  { method: "GET", path: "/studio/v1/approvals/{interruptId}", group: "api", operationId: "getApproval", handle: getApproval },
  { method: "POST", path: "/studio/v1/approvals/{interruptId}/decide", group: "api", operationId: "decideApproval", handle: (context) => {
    const id = approvalIdOf(context);
    return isScriptApprovalId(id) ? decideScriptApprovalAsConsole(context, id) : resolveInterruptAs(context, decideRoute);
  } }
];
