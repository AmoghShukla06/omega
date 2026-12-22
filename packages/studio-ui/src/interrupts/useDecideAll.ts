// Approving a run's waiting approvals together: one request, so sibling deadlines cannot fire between answers. The
// server batches only approvals and waits of one run at one waiting checkpoint (tool calls are delivered one by one),
// so Approve all takes the approvals at the first one's checkpoint. Sends one approve for each, in the background, and
// records each interrupt from the receipt that names it.
// A refusal (including another decision that won) is said in words and nothing is recorded; the panel keeps its buttons.

import { useCallback, useState } from "react";
import { resolveInterrupts, type StudioInterrupt, type StudioInterruptDecision } from "@omega/studio-protocol/client";
import { useWaiting } from "../changes/ProjectProvider.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { markDecidedHere, unmarkDecidedHere } from "./decided-here.js";
import { notTakenWords } from "./useDecide.js";

const APPROVE: StudioInterruptDecision = "approve";

/**
 * The approvals Approve all decides, in the order they wait: those of the first approval's run (the server refuses a batch
 * across runs, or across waiting checkpoints, and its words are shown). Tool calls, waits and breakpoints stay per item.
 */
export function approvable(pending: readonly StudioInterrupt[]): readonly StudioInterrupt[] {
  const approvals = pending.filter((item) => item.status === "pending" && item.resolution === null && item.kind === "approval" && offersReviewDecision(item, "approve") && takesPlainApprove(item));
  const first = approvals[0];
  return first === undefined ? [] : approvals.filter((item) => item.runId === first.runId);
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
    // A row that takes no plain approve (one that does not list approve, or an edit-only step) is left to its own card.
    const items = handed.filter((item) => offersReviewDecision(item, "approve") && takesPlainApprove(item));
    if (busy || items.length < 2) return;
    setBusy(true); setProblem(undefined);
    const ids = items.map((item) => item.id);
    markDecidedHere(ids);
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
          waiting.record({ ...item, status: "resolved", updatedAt: receipt.at,
            resolution: { decision: APPROVE, reason: null, answer: null, actor: receipt.actor, resolvedAt: receipt.at, receiptId: receipt.id } });
        });
        onDecided();
      },
      (error: unknown) => { unmarkDecidedHere(ids); setProblem(notTakenWords(error)); }
    ).finally(() => setBusy(false));
  }, [busy, connection, waiting]);
  return { busy, problem, approveAll };
}

import { offersReviewDecision } from "./DecisionForms.js";
import { takesPlainApprove } from "./approval-edit.js";
