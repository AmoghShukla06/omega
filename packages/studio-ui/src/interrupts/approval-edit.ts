// what an approval row's own fields say about edits, pure. The interrupt carries its step's `inputSchema` and
// `allowedDecisions` (own fields, absent when the server sends none). Approve all and the approval card read these.

import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { isJsonRecord, type JsonRecord } from "../calls/tool-decision.js";
import { own } from "../util/shared-guards.js";
import { approvalCalls } from "./approval-calls.js";

/** Whether a list takes `kind`; a row with no list takes it. */
const takes = (listed: unknown, kind: string): boolean => !Array.isArray(listed) || listed.includes(kind);

/** Whether a plain approve (no edits) is taken: the row's decisions list approve, and its allowedDecisions, when listed, too. */
export function takesPlainApprove(interrupt: StudioInterrupt): boolean {
  return takes(own(interrupt, "decisions"), "approve") && takes(own(interrupt, "allowedDecisions"), "approve");
}

/** The schema an approval's input is edited with: undefined unless the row takes edits and carries its step's schema. */
export function approvalInputSchemaOf(interrupt: StudioInterrupt): JsonRecord | undefined {
  const schema = own(interrupt, "inputSchema");
  return interrupt.kind === "approval" && takes(own(interrupt, "decisions"), "approve") && takes(own(interrupt, "allowedDecisions"), "edit")
    && approvalCalls(interrupt.input).length === 0 && isJsonRecord(schema) ? schema : undefined;
}

/**
 * whether the row's `allowedDecisions`, when listed, take `kind`: approve is taken with approve or edit listed (an
 * edit-only step approves its changed input), and respond only when the list names it, so a card offers no decision its
 * step's list leaves out. A row with no list takes every kind its `decisions` name.
 */
export function allowedTakes(interrupt: StudioInterrupt, kind: "approve" | "edit" | "reject" | "respond"): boolean {
  const listed = own(interrupt, "allowedDecisions");
  if (!Array.isArray(listed)) return true;
  return kind === "approve" ? listed.includes("approve") || listed.includes("edit") : listed.includes(kind);
}
