// Approving a run's waiting approvals together: one request, so sibling deadlines cannot fire between answers. The
// server batches only approvals and waits of one run at one waiting checkpoint (tool calls are delivered one by one),
// so Approve all takes the approvals at the first one's checkpoint. Sends one approve for each, in the background, and
// records each interrupt from the receipt that names it.
// A refusal (including another decision that won) is said in words and nothing is recorded; the panel keeps its buttons.

import { useCallback, useState } from "react";
import {
  resolveInterrupt,
  resolveInterrupts,
  societyApprovalFingerprint,
  type StudioInterrupt,
  type StudioInterruptDecision,
} from "@omega/studio-protocol/client";
import { useWaiting } from "../changes/ProjectProvider.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { markDecidedHere, unmarkDecidedHere } from "./decided-here.js";
import { notTakenWords } from "./useDecide.js";

const APPROVE: StudioInterruptDecision = "approve";

/**
 * The fingerprint of an identical request: tool, risk, the step it asks for (its workflow, label and reason) and the
 * exact arguments. A request that is not groupable (unknown risk) has none, so it never joins approvals from another
 * run. Tool calls, waits and breakpoints stay per item.
 */
function approvalFingerprint(item: StudioInterrupt): string | undefined {
  const approval = societyApprovalFingerprint({
    toolName: item.tool?.toolName ?? item.kind,
    risk: item.tool?.risk,
    workflowId: item.workflowId,
    label: item.label,
    reason: item.reason,
    arguments: item.input,
  });
  return approval.groupable ? approval.fingerprint : undefined;
}

/**
 * The approvals Approve all decides, in the order they wait: those of the first approval's run (the server batches one
 * run's waiting checkpoint), and from other runs only a request identical to the first one.
 */
export function approvable(pending: readonly StudioInterrupt[]): readonly StudioInterrupt[] {
  const approvals = pending.filter((item) => item.status === "pending" && item.resolution === null && item.kind === "approval" && offersReviewDecision(item, "approve") && takesPlainApprove(item));
  const first = approvals[0];
  if (first === undefined) return [];
  const fingerprint = approvalFingerprint(first);
  return approvals.filter((item) => item.runId === first.runId || (fingerprint !== undefined && approvalFingerprint(item) === fingerprint));
}

export interface DecideAllState {
  readonly busy: boolean;
  /** Why the batch was not taken, in words. */
  readonly problem: string | undefined;
  approveAll(items: readonly StudioInterrupt[], onDecided: () => void): void;
}

export function useDecideAll(): DecideAllState {
  const { connection } = useConnection();
  const waiting = useWaiting();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const approveAll = useCallback((handed: readonly StudioInterrupt[], onDecided: () => void) => {
    // The caller may hand us all visible rows. Keep only the first run's rows and identical requests, so a decision
    // across runs never approves a different command or path.
    const items = approvable(handed);
    if (busy || items.length < 2) return;
    setBusy(true); setProblem(undefined);
    const ids = items.map((item) => item.id);
    markDecidedHere(ids);

    const recordResolved = (item: StudioInterrupt, at: string, actor: string, receiptId: string) => {
      waiting.record({ ...item, status: "resolved", updatedAt: at,
        resolution: { decision: APPROVE, reason: null, answer: null, actor, resolvedAt: at, receiptId } });
    };
    const runIds = new Set(items.map((item) => item.runId));
    if (runIds.size === 1) {
      const resolutions = items.map((item) => ({ interruptId: item.id, decision: APPROVE }));
      connection.call((api) => resolveInterrupts(api, { resolutions }, { background: true })).then(
        (resolved) => {
          const receipts = Object.hasOwn(resolved, "receipts") ? resolved.receipts : [];
          // Each receipt names its interrupt: match on that, never on the position in the answer.
          const byId = new Map(receipts.flatMap((receipt) => {
            const id = Object.hasOwn(receipt, "interruptId") ? (receipt as { readonly interruptId?: unknown }).interruptId : undefined;
            return typeof id === "string" ? [[id, receipt] as const] : [];
          }));
          items.forEach((item) => {
            const receipt = byId.get(item.id);
            if (receipt === undefined) { unmarkDecidedHere([item.id]); return; }
            recordResolved(item, receipt.at, receipt.actor, receipt.id);
          });
          onDecided();
        },
        (error: unknown) => { unmarkDecidedHere(ids); setProblem(notTakenWords(error)); }
      ).finally(() => setBusy(false));
      return;
    }

    // A run's old resolve-many endpoint intentionally accepts one checkpoint. An identical request may span
    // independent member runs, so decide those rows one by one while retaining one confirmation in the UI.
    Promise.allSettled(items.map((item) => connection.call((api) => resolveInterrupt(api, item.id, { decision: APPROVE }, { background: true }))))
      .then((results) => {
        const failed: string[] = [];
        results.forEach((result, index) => {
          const item = items[index]!;
          if (result.status === "fulfilled") {
            const receipt = result.value.receipt;
            recordResolved(item, receipt.at, receipt.actor, receipt.id);
          } else {
            failed.push(item.id);
            unmarkDecidedHere([item.id]);
          }
        });
        if (failed.length > 0) {
          setProblem(`${failed.length} approval${failed.length === 1 ? "" : "s"} was not taken. Nothing was sent for those requests.`);
          return;
        }
        onDecided();
      })
      .finally(() => setBusy(false));
  }, [busy, connection, waiting]);
  return { busy, problem, approveAll };
}

import { offersReviewDecision } from "./DecisionForms.js";
import { takesPlainApprove } from "./approval-edit.js";
