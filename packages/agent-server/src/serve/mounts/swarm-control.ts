// The swarm hub's control ledger: what an operator asked of a remote swarm, kept apart from the queue it acts on.
// The hub applies each verb to the members' leases (swarm.ts); this file holds the parked members, the steer inbox,
// the board events and the hash-chained receipts. Steer text lives only in the inbox until a worker takes it: the
// stream and the receipts carry its length and sha256, never the text.

import { createHash, randomBytes } from "node:crypto";
import {
  canonicalJson,
  type JsonObject,
  type SocietyControlAction,
  type SocietyControlVerb,
  type SocietyTreeStreamEvent,
} from "@omega/core";

export type SwarmControlAction = SocietyControlVerb;
export type SwarmControlScope = "member" | "squad" | "swarm";
/** `delivered`: applied to the members now. `queued`: waits for a worker to take it. `not_running`: no live member. */
export type SwarmControlStatus = "delivered" | "queued" | "not_running";

export const SWARM_MEMBER_ACTIONS: ReadonlySet<SwarmControlAction> = new Set([
  "pause",
  "resume",
  "stop",
  "steer",
  "retry",
  "reassign",
]);
export const SWARM_SWARM_ACTIONS: ReadonlySet<SwarmControlAction> = new Set(["hold", "release"]);

/** What each verb shows on the board, in the batch-1 `agent.control` vocabulary. */
const BOARD_ACTION: Readonly<Record<SwarmControlAction, SocietyControlAction>> = {
  pause: "paused",
  resume: "resumed",
  stop: "stopped",
  steer: "steered",
  retry: "resumed",
  reassign: "resumed",
  hold: "held",
  release: "released",
};

export interface SwarmControlReceipt {
  readonly id: string;
  readonly seq: number;
  readonly swarmId: string;
  readonly action: SwarmControlAction;
  readonly actor: string;
  readonly scope: SwarmControlScope;
  readonly targetId?: string;
  readonly status: SwarmControlStatus;
  readonly members: readonly string[];
  readonly reason?: string;
  readonly noteLength?: number;
  readonly noteSha256?: string;
  readonly at: string;
  readonly previousHash: string | null;
  readonly hash: string;
}

/**
 * The member a control touched. `taskId` (its idempotency key) is the hub's identity; `memberId` is its board row,
 * `node/subtask`, since subtask ids repeat across nodes.
 */
export interface SwarmControlMember {
  readonly memberId: string;
  readonly subtaskId: string;
  readonly taskId: string;
  readonly nodeId: string;
  readonly squad: string;
}

export interface SwarmControlRecord {
  readonly swarmId: string;
  readonly scope: SwarmControlScope;
  readonly action: SwarmControlAction;
  readonly actor: string;
  readonly status: SwarmControlStatus;
  readonly targetId?: string;
  readonly members: readonly SwarmControlMember[];
  readonly reason?: string;
  readonly note?: string;
  readonly at: string;
}

export function noteDigest(note: string): {
  readonly noteLength: number;
  readonly noteSha256: string;
} {
  return {
    noteLength: note.length,
    noteSha256: `sha256:${createHash("sha256").update(note, "utf8").digest("hex")}`,
  };
}

/** Recompute one receipt's hash from its own fields. */
export function swarmReceiptHash(receipt: Omit<SwarmControlReceipt, "hash">): string {
  return `sha256:${createHash("sha256").update(canonicalJson(receipt), "utf8").digest("hex")}`;
}

/** Mints one board event. The hub numbers its events through one factory, so a board store can supply its own. */
export type SwarmEventFactory = (input: {
  readonly swarmId: string;
  readonly kind: SocietyTreeStreamEvent["kind"];
  readonly nodeId: string;
  readonly metadata?: JsonObject;
  readonly timestamp?: string;
}) => SocietyTreeStreamEvent;

const memberKey = (swarm: string, id: string): string => `${swarm}\u0000${id}`;

export class SwarmControlLedger {
  private readonly held = new Set<string>();
  private readonly pausedMembers = new Set<string>();
  private readonly pausedSquads = new Set<string>();
  private readonly inbox = new Map<string, string[]>();
  private readonly receiptsBySwarm = new Map<string, SwarmControlReceipt[]>();
  private readonly eventsBySwarm = new Map<string, SocietyTreeStreamEvent[]>();

  constructor(private readonly createEvent: SwarmEventFactory) {}

  /** Whether a queued member must wait: its swarm is held, or it or its squad is paused. */
  parked(swarm: string, member: Pick<SwarmControlMember, "taskId" | "squad">): boolean {
    return (
      this.held.has(swarm) ||
      this.pausedMembers.has(memberKey(swarm, member.taskId)) ||
      this.pausedSquads.has(memberKey(swarm, member.squad))
    );
  }

  hold(swarm: string, on: boolean): void {
    if (on) this.held.add(swarm);
    else this.held.delete(swarm);
  }

  pause(swarm: string, scope: "member" | "squad", id: string, on: boolean): void {
    const set = scope === "member" ? this.pausedMembers : this.pausedSquads;
    if (on) set.add(memberKey(swarm, id));
    else set.delete(memberKey(swarm, id));
  }

  queueSteer(swarm: string, taskId: string, note: string): void {
    const key = memberKey(swarm, taskId);
    this.inbox.set(key, [...(this.inbox.get(key) ?? []), note]);
  }

  /** Hand the member's pending notes to the worker that asks, once. */
  takeSteer(swarm: string, taskId: string): readonly string[] {
    const key = memberKey(swarm, taskId);
    const notes = this.inbox.get(key) ?? [];
    this.inbox.delete(key);
    return notes;
  }

  receipts(swarm: string): readonly SwarmControlReceipt[] {
    return [...(this.receiptsBySwarm.get(swarm) ?? [])];
  }

  events(swarm: string, after = -1): readonly SocietyTreeStreamEvent[] {
    return (this.eventsBySwarm.get(swarm) ?? []).filter((event) => event.sequence > after);
  }

  /** Write the receipt and the board events of one applied control. */
  record(input: SwarmControlRecord): {
    readonly receipt: SwarmControlReceipt;
    readonly events: readonly SocietyTreeStreamEvent[];
  } {
    const chain = this.receiptsBySwarm.get(input.swarmId) ?? [];
    const digest = input.note === undefined ? {} : noteDigest(input.note);
    const body: Omit<SwarmControlReceipt, "hash"> = {
      id: `swarm-receipt-${randomBytes(12).toString("hex")}`,
      seq: chain.length + 1,
      swarmId: input.swarmId,
      action: input.action,
      actor: input.actor,
      scope: input.scope,
      ...(input.targetId === undefined ? {} : { targetId: input.targetId }),
      status: input.status,
      members: input.members.map((member) => member.taskId),
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      ...digest,
      at: input.at,
      previousHash: chain.at(-1)?.hash ?? null,
    };
    const receipt: SwarmControlReceipt = { ...body, hash: swarmReceiptHash(body) };
    chain.push(receipt);
    this.receiptsBySwarm.set(input.swarmId, chain);

    const reason =
      input.note === undefined
        ? (input.reason ?? `${input.action} by ${input.actor}`)
        : `steer queued (${input.note.length} chars)`;
    const base: JsonObject = {
      action: BOARD_ACTION[input.action],
      verb: input.action,
      actor: input.actor,
      scope: input.scope,
      reason,
      receiptId: receipt.id,
      ...(input.action === "steer" ? { steerId: receipt.id, ...digest } : {}),
    };
    // A member or squad control is shown on each member it reached; a swarm control is one swarm-wide line.
    const targets: readonly (SwarmControlMember | undefined)[] =
      input.scope === "swarm" ? [undefined] : input.members;
    const events = targets.map((member) =>
      this.createEvent({
        swarmId: input.swarmId,
        kind: "agent.control",
        nodeId: member?.nodeId ?? input.swarmId,
        timestamp: input.at,
        metadata: {
          ...base,
          ...(member === undefined
            ? {}
            : {
                memberId: member.memberId,
                taskId: member.taskId,
                subtaskId: member.subtaskId,
                squad: member.squad,
              }),
        },
      }),
    );
    this.eventsBySwarm.set(input.swarmId, [
      ...(this.eventsBySwarm.get(input.swarmId) ?? []),
      ...events,
    ]);
    return { receipt, events };
  }
}
