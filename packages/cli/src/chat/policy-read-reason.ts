/**
 * The reason a call reaches the approval gate only so that a policy rule can read its command line. It says
 * nothing about the call itself, so any other reason comes before it, and a call that no rule covers then
 * runs as its tool's own policy says. In a file of its own, which loads nothing.
 */
import type { ToolApprovalRequest } from "@omega/core";
import { ownField } from "../own-fields.js";

export function policyReadReason(toolName: string): string {
  return `A policy rule must read the command of "${toolName}".`;
}

/** Whether nothing but a policy rule sent this call to the gate: its tool, and every other check, asks nobody. */
export function sentOnlyForPolicyRead(request: ToolApprovalRequest): boolean {
  const { reason } = request;
  if (reason !== policyReadReason(request.toolName)) return false;
  // The runtime asks about every remote MCP call, whatever the reason, and a tool may word its own policy as it likes.
  if (ownField(request, "remoteMcp") === true) return false;
  const annotations = ownField(request, "annotations");
  const approval = annotations == null ? undefined : ownField(annotations, "approval");
  return approval == null || ownField(approval, "reason") !== reason;
}
