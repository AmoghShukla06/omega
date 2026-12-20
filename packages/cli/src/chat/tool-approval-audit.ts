import { createHash } from "node:crypto";
import path from "node:path";
import {
  authorizeOmegaOperation,
  FileOmegaAuditLogStore,
  canonicalJson,
  type RuntimeContext,
  type ToolApprovalDecision,
  type ToolApprovalRequest,
} from "@omega/core";

/** The stable local ledger shared by `omega audit logs` and tool-approval decisions. */
export const TOOL_APPROVAL_AUDIT_STORE = ".omega/audit-log.json";

export interface ToolApprovalAuditInput {
  readonly request: ToolApprovalRequest;
  readonly decision: ToolApprovalDecision;
  readonly context?: Pick<RuntimeContext, "sessionId" | "userId"> &
    Partial<Pick<RuntimeContext, "runId" | "traceId">>;
  readonly workspace?: string;
  readonly mode?: string;
  readonly asked: boolean;
}

/** SHA-256 of canonical arguments; values never enter the durable audit record. */
export function toolApprovalArgumentDigest(arguments_: ToolApprovalRequest["arguments"]): string {
  return createHash("sha256").update(canonicalJson(arguments_)).digest("hex");
}

function localPrincipalId(userId: string | undefined): string {
  if (userId !== undefined && userId.trim().length > 0) return `user:${userId}`;
  const uid = process.getuid?.();
  return uid === undefined ? "local" : `uid:${uid}`;
}

/** Append one chat/TUI approval decision to the durable authorization ledger. */
export async function recordToolApprovalAudit(input: ToolApprovalAuditInput): Promise<void> {
  const { request, decision, context } = input;
  const metadata = {
    approval: "tool",
    argumentDigest: toolApprovalArgumentDigest(request.arguments),
    asked: input.asked,
    cause: decision.reason ?? "No reason supplied.",
    mode: input.mode ?? "default",
    sessionId: context?.sessionId ?? "unknown",
    ...(context?.runId !== undefined ? { runId: context.runId } : {}),
    ...(context?.traceId !== undefined ? { traceId: context.traceId } : {}),
    ...(request.risk !== undefined ? { riskLevel: request.risk } : {}),
    ...(decision.reviewerId !== undefined ? { reviewerId: decision.reviewerId } : {}),
  };
  const authorization = authorizeOmegaOperation(
    { id: localPrincipalId(context?.userId), roles: [] },
    { action: "tool_approval", resource: "tool", resourceId: request.toolName },
    { roles: [], defaultDecision: decision.approved ? "allow" : "deny" },
    { metadata },
  );
  const root = path.resolve(input.workspace ?? process.cwd());
  await new FileOmegaAuditLogStore(path.join(root, TOOL_APPROVAL_AUDIT_STORE)).record(
    authorization,
  );
}
