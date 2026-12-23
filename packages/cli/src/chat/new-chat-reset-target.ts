/**
 * OMEGA-QA-044 — where `/new` (and `/clear`) start their fresh conversation.
 *
 * One concern: choosing the durable record a chat reset is allowed to empty.
 *
 * `/new` promises a FRESH conversation. It must never destroy a transcript the operator can still
 * reach as a saved session. Two earlier shapes each destroyed one:
 *
 *  - persisting the emptied history through the W1-12 alias redirect wiped whichever session
 *    `/resume` had switched to — its saved turns were gone;
 *  - rebinding to this process's STARTUP record and emptying that wiped the PARENT after `/fork`,
 *    because the parent record IS the startup record and holds the very conversation the fork was
 *    taken from. `/sessions` then showed the parent at 0 turns and marked it current (QA-0261, P0).
 *
 * One invariant replaces both special cases: **reset into a record that is safe to empty.** A record
 * is safe only while it holds no turns. So:
 *
 *  1. the LIVE record, when it is already empty — repeated `/new` reuses it instead of piling up
 *     empty sessions;
 *  2. otherwise the STARTUP record, when it is empty — the `/resume` case, where this process's own
 *     record was never conversed in and the resumed session must keep its transcript;
 *  3. otherwise a FRESH empty session record, with the live identity switched to it — the `/fork`
 *     case, and any plain session that already holds turns. The prior conversation survives as a
 *     resumable session rather than being erased.
 *
 * Nothing here writes an empty transcript over a record that holds turns, on any path.
 */

import type { AgentSpec, DurableRunRecord, DurableRunStore, JsonValue } from "@omega/core";
import {
  CHAT_SESSION_METADATA_KEY,
  CHAT_SESSION_PROTOCOL,
  CHAT_TRANSCRIPT_METADATA_KEY,
  countTurns,
  restoreTranscript
} from "./session-controls.js";
import type { ChatLiveSessionRef } from "./session-switch.js";
import { createBoundedPrefixedIdentifier } from "../identifiers.js";
import { CHAT_SESSION_USER_METADATA_KEY } from "./chat-user-id.js";

/** A conversation `/new` kept instead of erasing, so the receipt can say how to get back to it. */
export interface PreservedChatSession {
  readonly sessionId: string;
  readonly turns: number;
}

/**
 * Where the reset lands. `reused` empties a record that was already empty (no data can be lost);
 * `fresh` leaves every existing record untouched and starts a new one; `carried` starts a new
 * session with a reviewable brief; `in-memory-only` means no durable record could be resolved or
 * created, so only the in-process history was cleared.
 */
export type NewChatResetTarget =
  | { readonly kind: "reused"; readonly sessionId: string; readonly recordId: string }
  | {
      readonly kind: "fresh";
      readonly sessionId: string;
      readonly recordId: string;
      readonly preserved: PreservedChatSession;
    }
  | {
      readonly kind: "carried";
      readonly sessionId: string;
      readonly recordId: string;
      readonly preserved: PreservedChatSession;
      readonly brief: string;
    }
  | { readonly kind: "in-memory-only"; readonly reason: string };

export interface NewChatResetTargetInput {
  readonly store: DurableRunStore;
  readonly agent: AgentSpec;
  readonly projectId: string;
  /** The chat user (`--user`); the fresh record carries it. Absent names no user. */
  readonly userId?: string;
  /** This process's own session — the record it was launched against. */
  readonly startup: ChatLiveSessionRef;
  /** The session new turns currently save to (differs from `startup` after `/fork` or `/resume`). */
  readonly live: ChatLiveSessionRef;
  /** Optional reviewed brief to seed into a new session instead of starting empty. */
  readonly carryBrief?: string;
  readonly now?: () => Date;
}

/**
 * Resolve the record `/new` may empty, creating one when neither candidate is safe. Never mutates
 * an existing record; the caller switches the live identity to the returned target and persists the
 * (already emptied) history there.
 */
export async function resolveNewChatResetTarget(
  input: NewChatResetTargetInput
): Promise<NewChatResetTarget> {
  const live = await readChatSessionTurns(input.store, input.live.recordId);
  const carryBrief = input.carryBrief?.trim();
  if (carryBrief !== undefined && carryBrief.length > 0) {
    const preserved: PreservedChatSession = {
      sessionId: input.live.sessionId,
      turns: live?.turns ?? 0
    };
    const created = await createFreshChatSession(input, carryBrief);
    if (created !== undefined) {
      return { kind: "carried", sessionId: created.sessionId, recordId: created.recordId, preserved, brief: carryBrief };
    }
    return { kind: "in-memory-only", reason: "session_create_failed" };
  }
  if (live !== undefined && live.turns === 0) {
    return { kind: "reused", sessionId: input.live.sessionId, recordId: input.live.recordId };
  }
  if (input.startup.recordId !== input.live.recordId) {
    const startup = await readChatSessionTurns(input.store, input.startup.recordId);
    if (startup !== undefined && startup.turns === 0) {
      return { kind: "reused", sessionId: input.startup.sessionId, recordId: input.startup.recordId };
    }
  }
  // Both candidates hold turns (or could not be read) — erasing either would destroy a conversation
  // the operator can still resume, so start a genuinely new session instead.
  const preserved: PreservedChatSession = {
    sessionId: input.live.sessionId,
    turns: live?.turns ?? 0
  };
  const created = await createFreshChatSession(input);
  if (created === undefined) {
    return {
      kind: "in-memory-only",
      reason: live === undefined ? "session_record_unavailable" : "session_create_failed"
    };
  }
  return { kind: "fresh", sessionId: created.sessionId, recordId: created.recordId, preserved };
}

/** Turn count for a record id, or `undefined` when the record cannot be read (ephemeral/removed). */
async function readChatSessionTurns(
  store: DurableRunStore,
  recordId: string
): Promise<{ readonly turns: number } | undefined> {
  let record: DurableRunRecord | undefined;
  try {
    record = await store.get(recordId);
  } catch {
    return undefined;
  }
  return record === undefined ? undefined : { turns: countTurns(restoreTranscript(record)) };
}

/**
 * A brand-new empty chat session. Deliberately NOT a fork: no `forkedFrom` lineage is stamped,
 * because `/new` starts a conversation rather than branching one.
 */
async function createFreshChatSession(
  input: NewChatResetTargetInput,
  carryBrief?: string
): Promise<{ readonly sessionId: string; readonly recordId: string } | undefined> {
  const now = input.now?.() ?? new Date();
  const sessionId = freshChatSessionId(input.startup.sessionId, now);
  try {
    const record = await input.store.create({
      agent: input.agent,
      input: { input: "", sessionId, workspaceId: input.projectId },
      metadata: {
        [CHAT_SESSION_METADATA_KEY]: sessionId,
        [CHAT_TRANSCRIPT_METADATA_KEY]: (carryBrief === undefined
          ? []
          : [{ role: "user", content: carryBrief, synthetic: "new-carry" }]) as unknown as JsonValue,
        chatSessionProtocol: CHAT_SESSION_PROTOCOL,
        projectId: input.projectId,
        ...(input.userId !== undefined ? { [CHAT_SESSION_USER_METADATA_KEY]: input.userId } : {}),
        startedAt: now.toISOString(),
        startedBy: carryBrief === undefined ? "new-chat" : "new-chat-carry"
      }
    });
    return { sessionId, recordId: record.id };
  } catch {
    return undefined;
  }
}

/**
 * `chat-<base>-<uuid>` — bounded, filesystem-safe, and recognizably descended from the session the
 * operator was in, so `/sessions` reads as a lineage rather than a pile of opaque ids. The timestamp
 * remains part of the record metadata, never the session identity.
 */
export function freshChatSessionId(baseSessionId: string, _now: Date): string {
  const safe = baseSessionId
    .trim()
    .replace(/[^a-zA-Z0-9._:-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/^(?:chat-)+/i, "");
  const prefix = safe.length > 0 && safe.toLowerCase() !== "chat" ? `chat-${safe}` : "chat";
  return createBoundedPrefixedIdentifier(prefix, 80);
}
