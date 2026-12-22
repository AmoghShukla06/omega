// The swarm hub's control ledger: what an operator asked of a remote swarm, kept apart from the queue it acts on.
// The hub applies each verb to the members' leases (swarm.ts); this file keeps the parked members, the steer inbox,
// the board events and the hash-chained receipts in the hub's database, so a restart never releases a held swarm.
// Steer text lives only in the inbox until a worker acknowledges it: the stream and the receipts carry its length and
// sha256, never the text.

import { createHash, randomBytes } from "node:crypto";
import {
  canonicalJson,
  type JsonObject,
  type SocietyControlAction,
  type SocietyControlVerb,
  type SocietyTreeStreamEvent,
} from "@omega/core";
import type { SwarmDatabase } from "./swarm-state.js";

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
export const SWARM_SWARM_ACTIONS: ReadonlySet<SwarmControlAction> = new Set([
  "hold",
  "release",
  "stop",
]);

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

/** One steer note as a worker receives it. It stays in the inbox until the worker acknowledges its id. */
export interface SwarmSteerNote {
  readonly id: number;
  readonly note: string;
  readonly from: string;
}

/** What waits in one swarm: all of it (`held`, or `stopped`, which also refuses new work), some members or squads. */
export interface SwarmParking {
  readonly held: boolean;
  readonly stopped: boolean;
  readonly members: ReadonlySet<string>;
  readonly squads: ReadonlySet<string>;
}

export class SwarmControlLedger {
  constructor(
    private readonly db: SwarmDatabase,
    private readonly createEvent: SwarmEventFactory,
  ) {}

  parking(swarm: string): SwarmParking {
    const of = {
      held: new Set<string>(),
      stopped: new Set<string>(),
      member: new Set<string>(),
      squad: new Set<string>(),
    };
    for (const row of this.db.all(
      "SELECT kind, target FROM omega_swarm_parked WHERE swarm_id = ?",
      swarm,
    ))
      of[row.kind as keyof typeof of].add(String(row.target));
    return {
      held: of.held.size > 0,
      stopped: of.stopped.size > 0,
      members: of.member,
      squads: of.squad,
    };
  }

  /** Swarms stopped as a whole, until a release or a new `createSwarm`. */
  stopped(swarm: string): boolean {
    return (
      this.db.get(
        "SELECT 1 AS found FROM omega_swarm_parked WHERE swarm_id = ? AND kind = 'stopped'",
        swarm,
      ) !== undefined
    );
  }

  park(
    swarm: string,
    kind: "held" | "stopped" | "member" | "squad",
    target: string,
    on: boolean,
  ): void {
    this.db.run(
      on
        ? "INSERT OR IGNORE INTO omega_swarm_parked (swarm_id, kind, target) VALUES (?, ?, ?)"
        : "DELETE FROM omega_swarm_parked WHERE swarm_id = ? AND kind = ? AND target = ?",
      swarm,
      kind,
      target,
    );
  }

  queueSteer(swarm: string, taskId: string, note: string, actor: string): void {
    this.db.run(
      "INSERT INTO omega_swarm_steer (swarm_id, task_key, actor, note) VALUES (?, ?, ?, ?)",
      swarm,
      taskId,
      actor,
      note,
    );
  }

  /** The member's unacknowledged notes, oldest first. Handing them over does not remove them. */
  pendingSteer(swarm: string, taskId: string): readonly SwarmSteerNote[] {
    return this.db
      .all(
        "SELECT id, actor AS sender, note FROM omega_swarm_steer WHERE swarm_id = ? AND task_key = ? ORDER BY id",
        swarm,
        taskId,
      )
      .map((row) => ({ id: Number(row.id), note: String(row.note), from: String(row.sender) }));
  }

  /** The worker folded these notes into the member's input: they are never handed over again. */
  ackSteer(swarm: string, taskId: string, ids: readonly number[]): void {
    for (const id of ids)
      this.db.run(
        "DELETE FROM omega_swarm_steer WHERE id = ? AND swarm_id = ? AND task_key = ?",
        id,
        swarm,
        taskId,
      );
  }

  /** A settled member waits for nothing: drop its pause and its undelivered notes. */
  settle(swarm: string, taskId: string): void {
    this.park(swarm, "member", taskId, false);
    this.db.run("DELETE FROM omega_swarm_steer WHERE swarm_id = ? AND task_key = ?", swarm, taskId);
  }

  receipts(swarm: string): readonly SwarmControlReceipt[] {
    return this.db
      .all("SELECT receipt_json FROM omega_swarm_receipts WHERE swarm_id = ? ORDER BY seq", swarm)
      .map((row) => JSON.parse(String(row.receipt_json)) as SwarmControlReceipt);
  }

  events(swarm: string, after = -1): readonly SocietyTreeStreamEvent[] {
    return this.db
      .all("SELECT events_json FROM omega_swarm_receipts WHERE swarm_id = ? ORDER BY seq", swarm)
      .flatMap((row) => JSON.parse(String(row.events_json)) as SocietyTreeStreamEvent[])
      .filter((event) => event.sequence > after);
  }

  /**
   * Store one control in a single transaction: its receipt, its board events and what `apply` parks or queues. The hub
   * changes the queue only after this, so no applied control is ever missing from the receipts.
   */
  record(
    input: SwarmControlRecord,
    apply: () => void = () => undefined,
  ): {
    readonly receipt: SwarmControlReceipt;
    readonly events: readonly SocietyTreeStreamEvent[];
  } {
    return this.db.transaction(() => {
      const recorded = this.write(input);
      apply();
      return recorded;
    }, true);
  }

  private write(input: SwarmControlRecord): {
    readonly receipt: SwarmControlReceipt;
    readonly events: readonly SocietyTreeStreamEvent[];
  } {
    const last = this.db.get(
      "SELECT receipt_json FROM omega_swarm_receipts WHERE swarm_id = ? ORDER BY seq DESC LIMIT 1",
      input.swarmId,
    );
    const previous =
      last === undefined
        ? undefined
        : (JSON.parse(String(last.receipt_json)) as SwarmControlReceipt);
    const digest = input.note === undefined ? {} : noteDigest(input.note);
    const body: Omit<SwarmControlReceipt, "hash"> = {
      id: `swarm-receipt-${randomBytes(12).toString("hex")}`,
      seq: (previous?.seq ?? 0) + 1,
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
      previousHash: previous?.hash ?? null,
    };
    const receipt: SwarmControlReceipt = { ...body, hash: swarmReceiptHash(body) };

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
    // A member or squad control is shown on each member it reached; a swarm control is one swarm-wide line,
    // and a stopped swarm also ends each member it reached.
    const targets: readonly (SwarmControlMember | undefined)[] =
      input.scope === "swarm" ? [undefined, ...input.members] : input.members;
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
    this.db.run(
      "INSERT INTO omega_swarm_receipts (swarm_id, seq, receipt_json, events_json) VALUES (?, ?, ?, ?)",
      input.swarmId,
      receipt.seq,
      JSON.stringify(receipt),
      JSON.stringify(events),
    );
    return { receipt, events };
  }
}
