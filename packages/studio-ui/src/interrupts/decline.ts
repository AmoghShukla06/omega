// Whether a decision declined what it was asked: one concern, pure. A reject declines; so does a respond (the
// reviewer declines with an instruction, and the call or step does not run). Approve, answer and continue do not.

import type { StudioInterruptDecision } from "@omega/studio-protocol/client";

/** Whether `decision` declined the ask: "reject", or "respond" (declined with an instruction). */
export function isDecline(decision: StudioInterruptDecision | null | undefined): boolean {
  return decision === "reject" || decision === "respond";
}
