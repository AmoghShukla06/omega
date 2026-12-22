// An interrupt as an approval record: one concern. The record itself is the protocol's pure toApprovalRecord; this
// supplies what only the server knows: the time a pending record is read at (expiry), the step's approvers and what a
// deny does there (the run's graph), and the serve user's display name for a decision this server took (held in memory
// only, interrupts/decisions.ts actorDisplayOf: serve stores no part of that user, so a stored answer and a read after a
// restart show the display the actor gives). One reader per request caches the graphs it read. Every record carries the
// server's subjectSha256 (sha256 over canonicalJson(approvalSubjectForHash) of the subject before content capture
// withholds any value) and honours the server's content capture setting (the content lane: off withholds argument and
// edit values, keys stay). A tool call decided with edits shows the arguments it ran with.

import { createHash } from "node:crypto";
import { canonicalJson, type AgentWorkflow, type JsonObject, type WorkflowRunRecord } from "@omega/core";
import {
  approvalEventOf, approvalSubjectForHash, toApprovalRecord, type ApprovalEvent, type ApprovalRecordOptions, type ApprovalRecordV1, type StudioInterrupt,
  type StudioInterruptEvent
} from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";
import { workflowOfRun } from "../interrupts/decisions.js";
import { approvalPathOf, stepApproversOf, stepOnDenyOf } from "./approvers.js";

/** What building records reads, cached for one request (a list, a stream). */
export interface StudioApprovalReader {
  options(interrupt: StudioInterrupt): Promise<ApprovalRecordOptions>;
  record(interrupt: StudioInterrupt): Promise<ApprovalRecordV1>;
  event(event: StudioInterruptEvent): Promise<ApprovalEvent>;
}

/** `displays: false` leaves the serve user's display out (an answer kept for an Idempotency-Key replay is stored). */
export function studioApprovalReader(state: StudioServerState, { displays = true }: { readonly displays?: boolean } = {}): StudioApprovalReader {
  const workflows = new Map<string, Promise<AgentWorkflow | undefined>>();
  const workflowOf = (runId: string) => {
    let found = workflows.get(runId);
    if (found === undefined) { found = workflowOfRun(state, runId).catch(() => undefined); workflows.set(runId, found); }
    return found;
  };
  const records = new Map<string, Promise<WorkflowRunRecord | undefined>>();
  const recordOf = (runId: string) => {
    let found = records.get(runId);
    if (found === undefined) { found = state.devStore.runs.get(runId).catch(() => undefined); records.set(runId, found); }
    return found;
  };
  const options = async (interrupt: StudioInterrupt): Promise<ApprovalRecordOptions> => {
    const workflow = interrupt.kind === "approval" ? await workflowOf(interrupt.runId) : undefined;
    // A gate inside a subworkflow or map names the embedded step by its lifted path, read from the pending run.
    const path = interrupt.kind === "approval" && interrupt.status === "pending" ? approvalPathOf(await recordOf(interrupt.runId), interrupt) : undefined;
    const approvers = interrupt.kind === "approval" ? stepApproversOf(workflow, interrupt.nodeId, path) : undefined;
    const onDeny = interrupt.kind === "approval" ? stepOnDenyOf(workflow, interrupt.nodeId) : undefined;
    const display = !displays || interrupt.resolution === null ? undefined : state.controls.decisions.actorDisplayOf(interrupt.resolution.receiptId);
    return {
      now: state.devStore.clock().toISOString(),
      contentCapture: studioContentCapture(state),
      subjectSha256: studioSubjectSha256(interrupt),
      ...(approvers === undefined || approvers === "invalid" ? {} : { approvers }),
      ...(onDeny === undefined ? {} : { onDeny }),
      ...(display === undefined ? {} : { actorDisplay: display })
    };
  };
  return {
    options,
    record: async (interrupt) => withRunSubject(interrupt, toApprovalRecord({ studio: interrupt }, await options(interrupt)), await options(interrupt)),
    event: async (event) => {
      const opts = await options(event.interrupt);
      const approval = approvalEventOf(event, opts);
      return { ...approval, approval: withRunSubject(event.interrupt, approval.approval, opts) };
    }
  };
}

const plainObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether this server keeps content (its content lane is not off); off withholds argument and edit values on every record. */
export function studioContentCapture(state: Pick<StudioServerState, "calls">): boolean {
  return state.calls.contentLane !== "off";
}

/**
 * The interrupt as its call ran: a tool call decided with edits shows the edited keys merged over the call's arguments
 * (the arguments the tool ran with, tool-approvals/decide.ts). Any other interrupt is returned as it is.
 */
function asRun(interrupt: StudioInterrupt): StudioInterrupt {
  const edits = interrupt.resolution?.edits;
  const input = interrupt.input;
  if (interrupt.kind !== "tool" || !plainObject(edits) || !plainObject(input)) return interrupt;
  return { ...interrupt, input: { ...input, ...edits } };
}

/** `record` with the subject of the call as it ran (asRun); resolution.edits stays the record's own (the keys the edit changed). */
function withRunSubject(interrupt: StudioInterrupt, record: ApprovalRecordV1, options: ApprovalRecordOptions): ApprovalRecordV1 {
  const ran = asRun(interrupt);
  return ran === interrupt ? record : { ...record, subject: toApprovalRecord({ studio: ran }, options).subject };
}

/** The subject hash of `interrupt`'s record as it ran: lowercase hex sha256 of canonicalJson(approvalSubjectForHash), values not withheld. */
export function studioSubjectSha256(interrupt: StudioInterrupt): string {
  const subject = approvalSubjectForHash(toApprovalRecord({ studio: asRun(interrupt) }, { contentCapture: true }));
  return createHash("sha256").update(canonicalJson(subject)).digest("hex");
}
