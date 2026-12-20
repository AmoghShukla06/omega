import path from "node:path";
import {
  createId,
  FilePermissionStore,
  nowIso,
  type JsonObject,
  type PermissionRequestRecord,
  type PermissionStore,
  type ToolName,
} from "@omega/core";
import { sanitizeExternalTerminalText } from "../terminal-text-sanitizer.js";
import type { TuiApprovalDecision, TuiApprovalDenyCause } from "./types.js";

/** Records a TUI approval in the workspace permission queue so operators can find blocked sessions. */
export const TUI_APPROVAL_PERMISSION_PROTOCOL = "omega-tui-approval/v1";
const TUI_APPROVAL_TOOL = "tui_approval" as ToolName;
const TUI_APPROVAL_AGENT = "omega-tui";
const TUI_APPROVAL_REVIEWER = "tui";

export interface TuiApprovalPermissionInput {
  readonly id: string;
  readonly command: string;
  readonly risk: string;
  readonly factor?: string;
  readonly detail?: string;
  readonly kind?: string;
  readonly origin?: string;
  readonly requestedAt?: string;
}

export function buildTuiApprovalPermissionRecord(
  input: TuiApprovalPermissionInput,
  sessionId: string,
  timestamp = input.requestedAt ?? nowIso(),
): PermissionRequestRecord {
  const command = compactApprovalText(input.command);
  const reason =
    command.length > 0
      ? `TUI approval waiting: ${command}`
      : "TUI approval waiting for operator decision.";
  const metadata: JsonObject = {
    protocol: TUI_APPROVAL_PERMISSION_PROTOCOL,
    kind: "tui-approval",
    command,
    risk: compactApprovalText(input.risk),
    ...(input.factor !== undefined ? { factor: compactApprovalText(input.factor) } : {}),
    ...(input.detail !== undefined ? { detail: compactApprovalText(input.detail) } : {}),
    ...(input.kind !== undefined ? { approvalKind: compactApprovalText(input.kind) } : {}),
    ...(input.origin !== undefined ? { origin: compactApprovalText(input.origin) } : {}),
  };
  return {
    id: createId("perm_req"),
    status: "pending",
    toolName: TUI_APPROVAL_TOOL,
    callId: input.id,
    runId: `tui-${sessionId}`,
    traceId: input.id,
    agentId: TUI_APPROVAL_AGENT,
    sessionId,
    reason,
    arguments: {},
    argumentKeys: [],
    permissions: [],
    requestedAt: timestamp,
    updatedAt: timestamp,
    metadata,
  };
}

export interface TuiApprovalPermissionQueue {
  /** Start a best-effort durable record. A queue write must never block or break the approval card. */
  open(input: TuiApprovalPermissionInput): void;
  /** Mark the durable record resolved when the in-process card is answered or interrupted. */
  settle(id: string, decision: TuiApprovalDecision, cause?: TuiApprovalDenyCause): void;
}

interface PendingRecord {
  readonly record: PermissionRequestRecord;
  recordId?: string;
  settled?: { readonly status: "approved" | "rejected"; readonly reason: string };
}

export function createTuiApprovalPermissionQueue(input: {
  readonly workspaceRoot: string;
  readonly sessionId: () => string;
  readonly store?: PermissionStore;
}): TuiApprovalPermissionQueue {
  const store =
    input.store ??
    new FilePermissionStore(path.join(input.workspaceRoot, ".omega", "tool-permissions.json"));
  const pending = new Map<string, PendingRecord>();

  const updateSettled = (entry: PendingRecord): void => {
    if (entry.recordId === undefined || entry.settled === undefined) return;
    const settled = entry.settled;
    void store
      .updateRequest(entry.recordId, {
        status: settled.status,
        decidedAt: nowIso(),
        reviewerId: TUI_APPROVAL_REVIEWER,
        decisionReason: settled.reason,
        metadata: { resolvedBy: "tui" },
      })
      .catch(() => undefined);
  };

  return {
    open(approval) {
      const record = buildTuiApprovalPermissionRecord(approval, input.sessionId());
      const entry: PendingRecord = { record };
      pending.set(approval.id, entry);
      void store
        .createRequest(record)
        .then((created) => {
          entry.recordId = created.id;
          updateSettled(entry);
        })
        .catch(() => undefined);
    },
    settle(id, decision, cause) {
      const entry = pending.get(id);
      if (entry === undefined) return;
      pending.delete(id);
      const status = decision === "deny" ? "rejected" : "approved";
      const reason =
        decision === "deny"
          ? cause === "timed_out"
            ? "TUI approval timed out without an answer."
            : cause === "interrupted"
              ? "TUI approval interrupted without an answer."
              : "TUI approval rejected."
          : `TUI approval ${decision}.`;
      entry.settled = { status, reason };
      updateSettled(entry);
    },
  };
}

function compactApprovalText(value: string): string {
  const safe = sanitizeExternalTerminalText(value).replace(/\s+/gu, " ").trim();
  return safe.length > 240 ? `${safe.slice(0, 237)}...` : safe;
}
