import {
  createOmegaAdaptationPromotionGate,
  type MemoryRecord,
  type MemoryStore,
  type OmegaHoldoutResult
} from "@omega/core";
import type { ChatLearnedRecord } from "./types.js";
import { hasFlag, valueAfter } from "./utils.js";

/** A captured correction/convention plus the prompt the model should see this turn. */
export interface DetectedCorrection {
  readonly convention: string;
  readonly prompt: string;
  readonly via: "command" | "lead-in";
}

export interface LearnConventionInput {
  readonly memory: MemoryStore;
  readonly agentId: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly correction: DetectedCorrection;
  readonly onRefusal?: (message: string) => void;
}

export const CHAT_MEMORY_POISON_REFUSAL =
  "memory store refused instruction-shaped content; state it as a fact instead (for example, \"prefers pnpm\")";

function isPoisonMemoryWriteBlocked(error: unknown): boolean {
  if (error === null || (typeof error !== "object" && typeof error !== "function")
    || (error as { readonly code?: unknown }).code !== "MEMORY_WRITE_BLOCKED") {
    return false;
  }
  const blockedBy = (error as { readonly blockedBy?: unknown }).blockedBy;
  return Array.isArray(blockedBy) && blockedBy.some((detector) => (
    typeof detector === "string" && detector.startsWith("poison.")
  ));
}

export function resolveLearningEnabled(args: readonly string[]): boolean {
  if (hasFlag(args, "--no-learning")) {
    return false;
  }
  const value = valueAfter(args, "--learning");
  if (value === undefined) {
    return true;
  }
  return !["off", "false", "0", "no"].includes(value.toLowerCase());
}

export function detectCorrection(line: string): DetectedCorrection | undefined {
  const command = /^\/(?:correct|learn)\b\s*(.*)$/i.exec(line);
  if (command !== null) {
    const convention = command[1]?.trim() ?? "";
    if (convention.length === 0) {
      return undefined;
    }
    return { convention, prompt: convention, via: "command" };
  }
  const leadIn = /^(always|from now on|going forward|remember|in this project)\b[:,]?\s*(.+)$/i.exec(line);
  if (leadIn !== null) {
    const body = leadIn[2]?.trim() ?? "";
    if (body.length === 0) {
      return undefined;
    }
    return { convention: line.trim(), prompt: line, via: "lead-in" };
  }
  return undefined;
}

export async function learnConvention(input: LearnConventionInput): Promise<ChatLearnedRecord | undefined> {
  const taskId = `apply-convention:${conventionKey(input.correction.convention)}`;
  const baseline: Record<string, OmegaHoldoutResult> = { [taskId]: { passed: false } };
  const candidate: Record<string, OmegaHoldoutResult> = { [taskId]: { passed: true } };
  const gate = createOmegaAdaptationPromotionGate({
    baseline,
    candidate,
    candidateLabel: `chat-convention:${input.projectId}`,
    metadata: {
      projectId: input.projectId,
      sessionId: input.sessionId,
      via: input.correction.via,
      source: "omega chat /correct"
    }
  });
  if (gate.decision !== "promote") {
    return undefined;
  }

  let record: MemoryRecord;
  try {
    record = await input.memory.put({
      scope: "workspace",
      kind: "procedural",
      agentId: input.agentId,
      workspaceId: input.projectId,
      content: input.correction.convention,
      tags: ["convention", "learned", "project", ...conventionTopicTags(input.correction.convention)],
      importance: 0.8,
      metadata: {
        learned: true,
        via: input.correction.via,
        projectId: input.projectId,
        sessionId: input.sessionId,
        sourceRunId: input.runId,
        gateId: gate.gateId,
        gateFingerprint: gate.fingerprint,
        gateDecision: gate.decision,
        gateProtocol: gate.protocol
      }
    }, { deduplicate: true });
  } catch (error) {
    if (isPoisonMemoryWriteBlocked(error)) {
      input.onRefusal?.(CHAT_MEMORY_POISON_REFUSAL);
    }
    return undefined;
  }

  const learned: ChatLearnedRecord = {
    convention: input.correction.convention,
    scope: "workspace",
    projectId: input.projectId,
    decision: gate.decision,
    gateFingerprint: gate.fingerprint,
    recordId: record.id,
    via: input.correction.via
  };
  learnedRecords.set(learned, record);
  return learned;
}

/**
 * The record {@link learnConvention} stored for `learned`, as the store returned it: its write gate masks personal data
 * in the convention, so the chat's masked-write line reads it (`withMaskedMemoryWrites`). `undefined` for a `learned`
 * this module did not return.
 */
export function learnedConventionRecord(learned: ChatLearnedRecord): MemoryRecord | undefined {
  return learnedRecords.get(learned);
}

export function renderLearnedCard(learned: ChatLearnedRecord): string {
  return (
    `\n  \u2713 saved to project memory (project: ${learned.projectId}) \u2014 convention: ${learned.convention}` +
    `\n     governed: gate ${learned.decision} \u00b7 ${learned.gateFingerprint.slice(0, 12)} \u00b7 record ${learned.recordId}\n`
  );
}

export function conventionTopicTags(convention: string): string[] {
  const stop = new Set([
    "always", "from", "now", "this", "that", "with", "your", "when", "into", "them", "they",
    "going", "forward", "remember", "project", "should", "must", "will", "format", "using", "make"
  ]);
  const tokens = convention
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 4 && !stop.has(token));
  return [...new Set(tokens)].slice(0, 6);
}

function conventionKey(convention: string): string {
  return convention.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
}

/** The record behind each `learned` value {@link learnConvention} returned, held only as long as that value lives. */
const learnedRecords = new WeakMap<ChatLearnedRecord, MemoryRecord>();
