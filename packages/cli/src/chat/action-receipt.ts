import { createHash } from "node:crypto";

export const CHAT_ACTION_RECEIPT_PROTOCOL = "omega-chat-action-receipt/v1" as const;

export interface ChatActionReceiptSkill {
  readonly name: string;
  readonly version?: string;
  readonly signature?: string;
}

export interface ChatActionReceiptPermission {
  readonly mode: string;
  /** The exact approval rule key when the gate supplied one, otherwise the governing policy label. */
  readonly rule: string;
  /** Whether the gate allowed execution, independent of whether execution later succeeded. */
  readonly allowed: boolean;
}

/** The provenance attached to every foreground tool card and persisted with its chat session. */
export interface ChatActionReceipt {
  readonly protocol: typeof CHAT_ACTION_RECEIPT_PROTOCOL;
  readonly callId: string;
  readonly tool: string;
  readonly recordedAt: string;
  readonly effectiveInstructionsSha256: string;
  readonly skill?: ChatActionReceiptSkill;
  readonly permission: ChatActionReceiptPermission;
}

export function effectiveInstructionsSha256(instructions: string): string {
  return createHash("sha256").update(instructions, "utf8").digest("hex");
}

export function buildChatActionReceipt(input: {
  readonly callId: string;
  readonly tool: string;
  readonly instructions: string;
  readonly skill?: ChatActionReceiptSkill;
  readonly permission: ChatActionReceiptPermission;
  readonly recordedAt?: string;
}): ChatActionReceipt {
  return {
    protocol: CHAT_ACTION_RECEIPT_PROTOCOL,
    callId: input.callId,
    tool: input.tool,
    recordedAt: input.recordedAt ?? new Date().toISOString(),
    effectiveInstructionsSha256: effectiveInstructionsSha256(input.instructions),
    ...(input.skill !== undefined ? { skill: input.skill } : {}),
    permission: input.permission,
  };
}

/** Parse only receipts produced by this protocol before writing them to a durable session record. */
export function parseChatActionReceipt(value: unknown): ChatActionReceipt | undefined {
  if (!isRecord(value) || value.protocol !== CHAT_ACTION_RECEIPT_PROTOCOL) return undefined;
  if (
    typeof value.callId !== "string" ||
    value.callId.length === 0 ||
    typeof value.tool !== "string" ||
    value.tool.length === 0 ||
    typeof value.recordedAt !== "string" ||
    typeof value.effectiveInstructionsSha256 !== "string" ||
    !/^[0-9a-f]{64}$/u.test(value.effectiveInstructionsSha256) ||
    !isRecord(value.permission) ||
    typeof value.permission.mode !== "string" ||
    typeof value.permission.rule !== "string" ||
    typeof value.permission.allowed !== "boolean"
  )
    return undefined;
  const skill = value.skill;
  if (
    skill !== undefined &&
    (!isRecord(skill) ||
      typeof skill.name !== "string" ||
      (skill.version !== undefined && typeof skill.version !== "string") ||
      (skill.signature !== undefined && typeof skill.signature !== "string"))
  )
    return undefined;
  return {
    protocol: CHAT_ACTION_RECEIPT_PROTOCOL,
    callId: value.callId,
    tool: value.tool,
    recordedAt: value.recordedAt,
    effectiveInstructionsSha256: value.effectiveInstructionsSha256,
    ...(isRecord(skill)
      ? {
          skill: {
            name: skill.name as string,
            ...(typeof skill.version === "string" ? { version: skill.version } : {}),
            ...(typeof skill.signature === "string" ? { signature: skill.signature } : {}),
          },
        }
      : {}),
    permission: {
      mode: value.permission.mode,
      rule: value.permission.rule,
      allowed: value.permission.allowed,
    },
  };
}

export function formatChatActionReceipt(receipt: ChatActionReceipt, verbose = false): string {
  if (verbose) return JSON.stringify(receipt);
  const skill =
    receipt.skill === undefined
      ? "none"
      : `${receipt.skill.name}${receipt.skill.version !== undefined ? `@${receipt.skill.version}` : receipt.skill.signature !== undefined ? `#${receipt.skill.signature.slice(0, 12)}` : ""}`;
  return `receipt · instructions ${receipt.effectiveInstructionsSha256.slice(0, 12)} · skill ${skill} · permission ${receipt.permission.mode}/${receipt.permission.rule} · ${receipt.permission.allowed ? "allowed" : "blocked"}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
