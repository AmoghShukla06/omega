/**
 * steer-delivery — W2-02: deliver a mid-turn steer at the next TOOL-RESULT boundary.
 *
 * THE PROBLEM. While a turn is streaming, the user sometimes needs to REDIRECT the work without
 * throwing it away (Esc) or waiting for the whole turn to end (the turn-end queue). Two industry
 * dispositions already exist for busy input — queue-for-turn-end (Tab) and interrupt (Esc). This
 * module owns the THIRD, richer one: an Enter-while-busy STEER that is folded into the running
 * turn's conversation at the next tool boundary (and, for a society turn, addressed to one member).
 *
 * THE SEAM. The chat turn runs through `runtime.run`, whose only per-tool durable boundary the CLI
 * observes is the `onToolResult` callback (a governed tool just produced a result; the model is
 * about to reason again). This module is the pure state machine the live controller drives at that
 * boundary: register while busy, drain at the boundary, fold the steer into `history` as an explicit
 * course-correction the model reads from there. Because the core runtime assembles the turn's
 * transcript by VALUE at call time, a steer folded in at a boundary reaches the model at its next
 * reading of `history` — this module owns the delivery bookkeeping + honest copy; the residual
 * (true in-flight mid-loop injection) needs a core seam and is out of this packet's scope.
 *
 * Pure + deterministic (no I/O, no ambient clock — the caller passes `nowMs`): the live controller
 * owns the lifecycle (register on Enter-while-busy, drain at the boundary, flush on Esc) and this
 * file owns only the state + framing, so it is unit-testable in isolation.
 */

/**
 * Who a steer is aimed at: the whole active turn, one society member by role, or one running
 * background lane (`/continue-task <id> <message>` or the `continue_background_task` tool
 * on a running lane). `source` records who sent a lane steer so the frame never presents a
 * model-issued message as coming from the user.
 */
export type SteerTarget =
  | { readonly kind: "turn" }
  | { readonly kind: "society"; readonly role: string }
  | { readonly kind: "lane"; readonly taskId: string; readonly source: "operator" | "chat-agent" };

/** The immediate acknowledgment for a steer request: whether it registered against a live turn. */
export interface TuiSteerAck {
  /** True when a model turn was in flight and the steer was queued for the next boundary. */
  readonly registered: boolean;
  /** The one-line receipt to print (registration ack, or the idle "send as a normal message" note). */
  readonly receipt: string;
}

/**
 * The steering capability the live controller attaches (via Object.assign) beside the base
 * `ChatTuiController`, narrowed back out by `tuiSteerOf` — the same pattern `tuiTurnQueueOf` /
 * `tuiMcpToggleOf` use, so the shared `ChatTuiController` interface never has to change.
 */
export interface TuiSteerController {
  /** Steer the ACTIVE turn (Enter-while-busy / `/steer`); delivered at the next tool boundary. */
  readonly steer: (text: string, display?: string) => TuiSteerAck;
  /** Steer one society member (`/talk <role>: …`); delivered at that member's tool boundary. */
  readonly steerMember: (role: string, text: string, display?: string) => TuiSteerAck;
  /** Esc flush: drain every pending steer's raw text so the composer can restore it. */
  readonly takePendingSteers: () => readonly string[];
  /**
   * OMEGA-QA-003 — is a MODEL turn in flight right now, i.e. would `steer` actually register?
   *
   * `steer` already answers this, but only AFTER consuming the text, which is useless to a footer that
   * has to decide what to advertise before any key is pressed. Busy is not one state: a shell or slash
   * command holds the HUD without anything that can absorb a course-correction, and the footer used to
   * promise `⌃S steer now` there anyway. Both the key handler and the hint read this one predicate.
   *
   * OPTIONAL: a controller without it is still a steering controller (see `tuiSteerOf`), and callers
   * read its absence as "assume a steer would register" — the behaviour before this predicate existed.
   */
  readonly canSteerNow?: () => boolean;
}

/** Narrow a controller's attached steering surface back out (undefined for controllers without it). */
export function tuiSteerOf(controller: unknown): TuiSteerController | undefined {
  if (typeof controller !== "object" || controller === null) {
    return undefined;
  }
  const candidate = controller as Partial<TuiSteerController>;
  // `canSteerNow` is deliberately NOT required here. Requiring it would un-narrow every controller
  // that predates it (mock, demo, and the App's own test doubles), silently disabling steering and
  // the Esc flush that restores held work — a far worse regression than a missing hint. Callers
  // treat its absence as "assume steerable", which is the historical behaviour.
  return typeof candidate.steer === "function" &&
    typeof candidate.steerMember === "function" &&
    typeof candidate.takePendingSteers === "function"
    ? (controller as TuiSteerController)
    : undefined;
}

/** A steer waiting to be delivered at the next tool boundary. */
export interface PendingSteer {
  /** Monotonic id (registration order) — stable for receipts + drain ordering. */
  readonly id: number;
  /** The turn that owned this steer. A boundary from any later turn must never consume it. */
  readonly ownerId: number;
  /** The raw steer text the user typed (what history REMEMBERS, wrapped in a course-correction frame). */
  readonly text: string;
  /** The short transcript-echo form (paste tokens kept collapsed); defaults to `text`. */
  readonly display: string;
  readonly target: SteerTarget;
  readonly registeredAtMs: number;
}

/** What a boundary drain yields per steer: the framed model message + the honest delivery receipt. */
export interface SteerDelivery {
  readonly steer: PendingSteer;
  /** The user message to append to `history` — an explicit barge-in course-correction frame. */
  readonly historyMessage: { readonly role: "user"; readonly content: string };
  /** The one-line receipt printed into the transcript at delivery. */
  readonly receipt: string;
}

export interface SteerRegisterInput {
  readonly ownerId: number;
  readonly text: string;
  readonly display?: string;
  readonly target: SteerTarget;
  readonly nowMs?: number;
}

export interface SteerRegistry {
  /** Record a steer to deliver at the next matching tool boundary. */
  readonly register: (input: SteerRegisterInput) => PendingSteer;
  /** Drain every whole-turn steer (Enter-while-busy) — called at the main turn's tool boundary. */
  readonly deliverTurnBoundary: (ownerId: number) => readonly SteerDelivery[];
  /** Drain every society-member steer — called at a society member's tool boundary. */
  readonly deliverMemberBoundary: (ownerId: number) => readonly SteerDelivery[];
  /** Drain the steers addressed to one background lane — called at that lane's tool-result boundary. */
  readonly deliverLaneBoundary: (ownerId: number, taskId: string) => readonly SteerDelivery[];
  /** Everything still pending (for `/queue`-style inspection). */
  readonly pending: (ownerId?: number) => readonly PendingSteer[];
  /** Drain only one turn's undelivered steers when that turn settles or is superseded. */
  readonly flushOwner: (ownerId: number) => readonly PendingSteer[];
  /** Drain ALL pending steers (Esc flush → restore into the composer). */
  readonly flush: () => readonly PendingSteer[];
  readonly size: () => number;
}

/**
 * Fresh steer registry. State is a single ordered list; drain filters by target so a whole-turn
 * boundary never consumes a society steer and vice-versa.
 */
export function createSteerRegistry(): SteerRegistry {
  const steers: PendingSteer[] = [];
  let nextId = 1;

  const drain = (predicate: (steer: PendingSteer) => boolean): SteerDelivery[] => {
    const matched: PendingSteer[] = [];
    for (let i = steers.length - 1; i >= 0; i -= 1) {
      const steer = steers[i] as PendingSteer;
      if (predicate(steer)) {
        matched.unshift(steer);
        steers.splice(i, 1);
      }
    }
    return matched.map((steer) => ({
      steer,
      historyMessage: { role: "user", content: frameSteer(steer.target, steer.text) },
      receipt: formatSteerDeliveredReceipt(steer),
    }));
  };

  return {
    register(input) {
      const text = input.text.trim();
      const displayRaw = input.display?.trim();
      const steer: PendingSteer = {
        id: nextId,
        ownerId: input.ownerId,
        text,
        display: displayRaw !== undefined && displayRaw.length > 0 ? displayRaw : text,
        target: input.target,
        registeredAtMs: input.nowMs ?? 0,
      };
      nextId += 1;
      steers.push(steer);
      return steer;
    },
    deliverTurnBoundary(ownerId) {
      return drain((steer) => steer.ownerId === ownerId && steer.target.kind === "turn");
    },
    deliverMemberBoundary(ownerId) {
      return drain((steer) => steer.ownerId === ownerId && steer.target.kind === "society");
    },
    deliverLaneBoundary(ownerId, taskId) {
      return drain(
        (steer) => steer.ownerId === ownerId && steer.target.kind === "lane" && steer.target.taskId === taskId,
      );
    },
    pending(ownerId) {
      return ownerId === undefined ? [...steers] : steers.filter((steer) => steer.ownerId === ownerId);
    },
    flushOwner(ownerId) {
      const matched: PendingSteer[] = [];
      for (let i = steers.length - 1; i >= 0; i -= 1) {
        const steer = steers[i] as PendingSteer;
        if (steer.ownerId === ownerId) {
          matched.unshift(steer);
          steers.splice(i, 1);
        }
      }
      return matched;
    },
    flush() {
      const all = [...steers];
      steers.length = 0;
      return all;
    },
    size() {
      return steers.length;
    },
  };
}

// ── Framing ──────────────────────────────────────────────────────────────────
// The DURABLE model message wraps the user's steer in an explicit barge-in course-correction frame
// (the same "model sees augmented, human wrote clean" split the post-interrupt steering + @-mention
// paths use). Deterministic: identical `(target, text)` always yields the identical frame.

const TURN_STEER_NOTE =
  "The user sent this WHILE you were working (a mid-turn steer, not a new unrelated request). " +
  "It is a deliberate course-correction — re-evaluate your current approach against it, keep the " +
  "work that is still right, and change course where the user is redirecting you.";

/** Fold a whole-turn steer into the model's transcript at a tool boundary. */
export function frameTurnSteer(text: string): string {
  return [`[steering] ${TURN_STEER_NOTE}`, "", text.trim()].join("\n");
}

/** Fold a society-member steer, naming the addressed role so the society routes it. */
export function frameSocietySteer(role: string, text: string): string {
  const who = role.trim();
  return [
    `[steering → ${who}] The user is redirecting the "${who}" solver mid-run (a course-correction, ` +
      `not a new task). Fold it into that member's remaining work; the society still returns one answer.`,
    "",
    text.trim(),
  ].join("\n");
}

/**
 * Fold a follow-up message into a RUNNING background lane at its next tool-result boundary. The
 * sender is named explicitly: a message from the main chat agent is never framed as the user's.
 */
export function frameLaneSteer(taskId: string, text: string, source: "operator" | "chat-agent"): string {
  const id = taskId.trim();
  const sender = source === "chat-agent" ? "the main chat agent" : "the operator";
  return [
    `[steering → background lane ${id}] A follow-up from ${sender} arrived while this lane was working ` +
      "(a course-correction for this lane, not a new unrelated task). Fold it into the remaining work " +
      "and keep what is still right.",
    "",
    text.trim(),
  ].join("\n");
}

function frameSteer(target: SteerTarget, text: string): string {
  if (target.kind === "lane") {
    return frameLaneSteer(target.taskId, text, target.source);
  }
  return target.kind === "society" ? frameSocietySteer(target.role, text) : frameTurnSteer(text);
}

// ── Receipts (single source of truth for the copy) ───────────────────────────

/**
 * What the RUNNING turn is doing at the instant a steer is registered — the only evidence available
 * for telling the user, immediately, whether their steer can still land in this turn.
 *
 * `boundaryReachable` is true when a governed tool call is in flight right now, or when this turn
 * has already drained at least one delivery boundary (so it is an agentic turn that keeps reaching
 * them). False means the turn has not reached a single boundary yet — the ordinary text-only chat
 * turn, where the steer will almost certainly fall through to the follow-up queue.
 */
export interface SteerBoundaryOutlook {
  readonly boundaryReachable: boolean;
}

/**
 * The immediate acknowledgment when a steer is REGISTERED against a live turn.
 *
 * T6 — this used to promise "lands at the next tool boundary" full stop, which is a promise the
 * system CANNOT keep on a text-only turn (most chat): there is no next tool boundary, so the steer
 * silently waited out the whole turn and was only reconciled at settle. The mechanism was fine —
 * the queued-turn fallback really does run — but the user spent the turn believing the steer had
 * landed.
 *
 * With an `outlook` the receipt reports the turn's ACTUAL state at Enter-time rather than reciting
 * both outcomes: a turn that has reached no boundary says so on the spot, names the fallback, and
 * offers the escape hatch (Esc interrupts and hands the text back to the composer). Without one it
 * keeps the state-free dual-outcome wording, which is still true — just less useful.
 */
export function formatSteerRegisteredReceipt(target: SteerTarget, outlook?: SteerBoundaryOutlook): string {
  if (target.kind === "society") {
    return `↪ steering ${target.role} in — lands at their next tool boundary, or runs as the next turn`;
  }
  if (target.kind === "lane") {
    // A lane that settles before its next tool boundary does not auto-continue (judge scope cut):
    // the undelivered message is reported, with the explicit follow-up command to send it again.
    const fallback = `if the lane settles first it is not delivered — /continue-task ${target.taskId} <message>`;
    if (outlook === undefined) {
      return `↪ steering background lane ${target.taskId} — lands at its next tool boundary; ${fallback}`;
    }
    return outlook.boundaryReachable
      ? `↪ steering background lane ${target.taskId} — folds in at its next tool boundary; ${fallback}`
      : `↪ steering background lane ${target.taskId} — it has not reached a tool boundary yet; ${fallback}`;
  }
  if (outlook === undefined) {
    return "↪ steering in — lands at the next tool boundary, or runs as the next turn";
  }
  return outlook.boundaryReachable
    ? "↪ steering in — folds into this turn at the next tool boundary"
    : "↪ steering in — but this turn has not reached a tool boundary yet; unless it reaches one, this runs as the next turn instead (Esc stops the turn and hands your text back)";
}

/** The confirmation printed when a registered steer is DELIVERED at the tool boundary. */
export function formatSteerDeliveredReceipt(steer: PendingSteer): string {
  if (steer.target.kind === "lane") {
    return `↪ steer delivered to background lane ${steer.target.taskId} at a tool boundary — folded into the lane's context`;
  }
  return steer.target.kind === "society"
    ? `↪ steer delivered to ${steer.target.role} at the tool boundary — folded into the society's context`
    : "↪ steer delivered at the tool boundary — folded into the turn; the model course-corrects from here";
}

/** Shown when `/steer` is used with nothing running: there is no turn to steer, so it is a normal send. */
export function formatSteerIdleNotice(): string {
  return "· nothing is running to steer — sending it as a new message.";
}

// ── `/steer` + `/talk <role>: …` command parsing ─────────────────────────────

export interface ParsedSteerCommand {
  readonly target: SteerTarget;
  readonly text: string;
}

/**
 * Parse an explicit steer command out of a submitted line:
 *   - `/steer <text>`               → steer the whole active turn
 *   - `/steer <role>: <text>`       → steer that society member
 *   - `/talk <role>: <text>`        → steer that society member (the colon form only)
 *
 * A plain `/talk <role>` (no colon, no message) returns undefined so it falls through to the
 * existing addressee-setting handler. Anything that is not a steer command returns undefined.
 */
export function parseSteerCommand(line: string): ParsedSteerCommand | undefined {
  const trimmed = line.trim();
  const steerMatch = /^\/steer(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (steerMatch !== null) {
    const rest = (steerMatch[1] ?? "").trim();
    if (rest.length === 0) {
      return undefined;
    }
    return parseTargetedSteer(rest);
  }
  const talkMatch = /^\/talk\s+([\s\S]+)$/i.exec(trimmed);
  if (talkMatch !== null) {
    const rest = (talkMatch[1] ?? "").trim();
    const roleColon = splitRoleColon(rest);
    // `/talk` only becomes a steer with the explicit `role: message` form; the bare address form is
    // left to the existing /talk handler.
    if (roleColon !== undefined) {
      return { target: { kind: "society", role: roleColon.role }, text: roleColon.text };
    }
    return undefined;
  }
  return undefined;
}

/** `<role>: <text>` → society steer; otherwise the whole `rest` steers the turn. */
function parseTargetedSteer(rest: string): ParsedSteerCommand {
  const roleColon = splitRoleColon(rest);
  if (roleColon !== undefined) {
    return { target: { kind: "society", role: roleColon.role }, text: roleColon.text };
  }
  return { target: { kind: "turn" }, text: rest };
}

/** Split a leading `role:` (a single bare word before the first colon) from the message after it. */
function splitRoleColon(rest: string): { readonly role: string; readonly text: string } | undefined {
  const match = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*([\s\S]+)$/.exec(rest);
  if (match === null) {
    return undefined;
  }
  const role = (match[1] ?? "").trim().toLowerCase();
  const text = (match[2] ?? "").trim();
  if (role.length === 0 || text.length === 0) {
    return undefined;
  }
  return { role, text };
}

// ── Esc flush → composer text ────────────────────────────────────────────────

/**
 * Compose the text an Esc-interrupt restores into the composer: the queued items plus any pending
 * steers, each on its own line (older first), so "your next message steers from here" is literally
 * true — the pending work is now editable, not silently held or auto-drained.
 */
export function composeSteerFlushText(input: {
  readonly queued: readonly string[];
  readonly steers: readonly string[];
}): string {
  const lines: string[] = [];
  for (const value of [...input.queued, ...input.steers]) {
    const trimmed = value.trim();
    if (trimmed.length > 0) {
      lines.push(trimmed);
    }
  }
  return lines.join("\n");
}
