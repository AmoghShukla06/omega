/**
 * Per-sender sessions for the local `omega gateway` bot.
 *
 * Each conversation gets its own chat session: a direct message is keyed by its chat id, and a group
 * (or channel) message by its chat id and its sender id, plus the forum topic when there is one. So two
 * members of one group read and write separate conversations, and a DM is a conversation of its own.
 *
 * - The session id is a pure function of the message source, so a restart in the same working directory
 *   (the same session store) resumes each conversation. A DM keeps the id the single-operator bot used,
 *   `gateway-<platform>-<chatId>` (Telegram gives a private chat the sender's user id), so an existing
 *   deployment resumes its one conversation.
 * - The brain builds one chat runner per session on first use and runs every turn one at a time, across
 *   all sessions, because the runners share one working directory and process. So that one stuck turn cannot
 *   hold every user either: a turn is abandoned after a deadline, a sender may queue only a few turns, and
 *   cold runners are evicted without discarding their durable transcript.
 */
import { createHash } from "node:crypto";
import { buildSessionKey, type GatewayBrain, type MessageSource } from "@omega/gateway";
import type { ChatTurnRunner } from "./chat-turn.js";
import { gatewaySessionId } from "./gateway-turn-policy.js";

const clean = (value: string): string => value.replace(/[^A-Za-z0-9_-]/gu, "_");

/** Whether a source is a plain direct message: a private chat with no topic. */
export function isDirectMessage(source: MessageSource): boolean {
  return source.chatType === "dm" && (source.threadId === undefined || source.threadId.length === 0);
}

/**
 * The stable chat session id for one conversation. A DM is `gateway-<platform>-<chatId>`. Any other
 * conversation names its chat, sender and topic, and ends with a digest of the exact source key, so two
 * sources whose ids clean to the same characters still get different sessions.
 */
export function gatewaySenderSessionId(source: MessageSource): string {
  if (isDirectMessage(source)) return gatewaySessionId(source.platform, source.chatId);
  const digest = createHash("sha256").update(buildSessionKey(source)).digest("hex").slice(0, 12);
  const topic = source.threadId !== undefined && source.threadId.length > 0 ? `-t-${clean(source.threadId)}` : "";
  return `gateway-${clean(source.platform)}-${clean(source.chatId)}-u-${clean(source.userId)}${topic}-${digest}`;
}

/** How long one turn may run before it is abandoned (10 minutes). */
export const GATEWAY_TURN_TIMEOUT_MS = 600_000;
/** The longest `--turn-timeout` in seconds: Node fires a timer longer than 2^31-1 ms at once. */
export const GATEWAY_MAX_TURN_TIMEOUT_SEC = 2_147_483;
/** How long an unused runner stays resident (30 minutes); 0 disables idle eviction. */
export const GATEWAY_SESSION_IDLE_TIMEOUT_MS = 1_800_000;
/** The default number of live runners; 0 disables the resident-runner cap. */
export const GATEWAY_MAX_RESIDENT_RUNNERS = 64;
/** What a sender gets when their turn was abandoned at the deadline. */
export const GATEWAY_TIMEOUT_REPLY = "That took too long and was stopped. Send it again, or try a smaller request.";
/** Turns one sender may have waiting or running at once. */
export const GATEWAY_MAX_QUEUED_PER_SENDER = 4;
/** What a sender gets when they already have the most turns waiting. */
export const GATEWAY_BUSY_REPLY = "You have several requests waiting already. Wait for a reply, then send the next.";

export interface GatewaySessionBrain {
  readonly brain: GatewayBrain;
  /** Builds (or returns) the runner for one session ahead of its first message. */
  open(sessionId: string, source: MessageSource): Promise<ChatTurnRunner>;
  /** The session ids that have a resident runner. */
  sessions(): readonly string[];
  /** Refuses later and waiting turns, gives the running one `graceMs` (default 0) to finish, less when `now` fires, then stops every runner. True when it cut that turn off. */
  stop(graceMs?: number, now?: AbortSignal): Promise<boolean>;
}

type IdleTimer = ReturnType<typeof setTimeout>;

interface ResidentSession {
  readonly runner: Promise<ChatTurnRunner>;
  lastUsedAt: number;
  lastUsedOrder: number;
  idleTimer: IdleTimer | undefined;
}

export function createGatewaySessionBrain(opts: {
  /** Builds the chat runner for one session; called once per session id, on its first message. */
  readonly createRunner: (sessionId: string, source: MessageSource) => Promise<ChatTurnRunner>;
  /** Maps a message source to its session id. Default: {@link gatewaySenderSessionId}. */
  readonly sessionIdOf?: (source: MessageSource) => string;
  /**
   * When set, a message whose text starts with `/` gets this reply and never reaches a chat runner, so
   * no slash command (session lists, resume, settings) runs on behalf of one user among several.
   */
  readonly slashCommandReply?: string;
  /** A turn that has not settled after this many ms is abandoned: its runner is stopped and dropped, the sender gets `timeoutReply` and the queue moves on. Default 10 minutes; 0 turns the deadline off. */
  readonly turnTimeoutMs?: number;
  readonly timeoutReply?: string;
  /** Turns one sender may have waiting or running; a message past it gets `busyReply` and is not queued. Default 4. */
  readonly maxQueuedPerSender?: number;
  readonly busyReply?: string;
  /** A runner with no active or queued turn is evicted after this many ms. Default 30 minutes; 0 disables idle eviction. */
  readonly idleTimeoutMs?: number;
  /** Maximum resident runners. The least recently used cold runner is evicted first; 0 disables this cap. */
  readonly maxResidentRunners?: number;
}): GatewaySessionBrain {
  const turnTimeoutMs = opts.turnTimeoutMs ?? GATEWAY_TURN_TIMEOUT_MS;
  const timeoutReply = opts.timeoutReply ?? GATEWAY_TIMEOUT_REPLY;
  const maxQueued = opts.maxQueuedPerSender ?? GATEWAY_MAX_QUEUED_PER_SENDER;
  const busyReply = opts.busyReply ?? GATEWAY_BUSY_REPLY;
  const idleTimeoutMs = opts.idleTimeoutMs ?? GATEWAY_SESSION_IDLE_TIMEOUT_MS;
  const maxResidentRunners = opts.maxResidentRunners ?? GATEWAY_MAX_RESIDENT_RUNNERS;
  const queued = new Map<string, number>();
  const pendingBySession = new Map<string, number>();
  const sessionIdOf = opts.sessionIdOf ?? gatewaySenderSessionId;
  const runners = new Map<string, ResidentSession>();
  let lastUsedOrder = 0;
  let tail: Promise<unknown> = Promise.resolve();
  let stopped = false, cutTurn: (() => void) | undefined;

  const clearIdleTimer = (session: ResidentSession): void => {
    if (session.idleTimer !== undefined) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
  };

  const stopRunner = (runner: Promise<ChatTurnRunner>): void => {
    void runner.then((resolved) => {
      try { resolved.stop(); } catch { /* A runner is already being torn down. */ }
    }, () => undefined);
  };

  const evict = (sessionId: string, session: ResidentSession): void => {
    if (runners.get(sessionId) !== session) return;
    clearIdleTimer(session);
    runners.delete(sessionId);
    stopRunner(session.runner);
  };

  const scheduleIdleEviction = (sessionId: string, session: ResidentSession): void => {
    clearIdleTimer(session);
    if (stopped || idleTimeoutMs <= 0 || (pendingBySession.get(sessionId) ?? 0) > 0) return;
    const remaining = idleTimeoutMs - (Date.now() - session.lastUsedAt);
    const timer = setTimeout(() => {
      session.idleTimer = undefined;
      if (runners.get(sessionId) !== session) return;
      if ((pendingBySession.get(sessionId) ?? 0) > 0) return;
      if (Date.now() - session.lastUsedAt < idleTimeoutMs) {
        scheduleIdleEviction(sessionId, session);
        return;
      }
      evict(sessionId, session);
    }, Math.max(1, remaining));
    session.idleTimer = timer;
    // An idle runner must not keep a CLI process alive after the gateway's caller has finished.
    (timer as IdleTimer & { unref?: () => void }).unref?.();
  };

  const touch = (sessionId: string, session: ResidentSession): void => {
    if (runners.get(sessionId) !== session) return;
    session.lastUsedAt = Date.now();
    session.lastUsedOrder = ++lastUsedOrder;
    scheduleIdleEviction(sessionId, session);
  };

  const enforceResidentCap = (): void => {
    if (maxResidentRunners <= 0) return;
    while (runners.size > maxResidentRunners) {
      let coldestId: string | undefined;
      let coldest: ResidentSession | undefined;
      for (const [sessionId, session] of runners) {
        if ((pendingBySession.get(sessionId) ?? 0) > 0) continue;
        if (coldest === undefined || session.lastUsedOrder < coldest.lastUsedOrder) {
          coldestId = sessionId;
          coldest = session;
        }
      }
      // Every resident runner is busy or queued. Let the cap be temporary rather than interrupt a turn.
      if (coldestId === undefined || coldest === undefined) return;
      evict(coldestId, coldest);
    }
  };

  const open = (sessionId: string, source: MessageSource): Promise<ChatTurnRunner> => {
    const existing = runners.get(sessionId);
    if (existing !== undefined) {
      touch(sessionId, existing);
      return existing.runner;
    }
    const created = opts.createRunner(sessionId, source);
    const session: ResidentSession = { runner: created, lastUsedAt: Date.now(), lastUsedOrder: ++lastUsedOrder, idleTimer: undefined };
    runners.set(sessionId, session);
    // A runner that fails to build is dropped, so the next message for that session tries again.
    created.catch(() => {
      if (runners.get(sessionId) === session) {
        clearIdleTimer(session);
        runners.delete(sessionId);
      }
    });
    scheduleIdleEviction(sessionId, session);
    enforceResidentCap();
    return created;
  };

  const finishSessionTurn = (sessionId: string, session: ResidentSession | undefined): void => {
    const left = (pendingBySession.get(sessionId) ?? 1) - 1;
    if (left <= 0) pendingBySession.delete(sessionId); else pendingBySession.set(sessionId, left);
    if (session !== undefined && runners.get(sessionId) === session && left <= 0) touch(sessionId, session);
    // A cap can be temporarily exceeded when every runner was protected by a turn. Re-check as turns settle.
    enforceResidentCap();
  };

  const brain: GatewayBrain = {
    queuesTurns: true,
    runTurn({ sessionKey, source, text, onStart }) {
      if (opts.slashCommandReply !== undefined && text.trimStart().startsWith("/")) {
        return Promise.resolve(opts.slashCommandReply);
      }
      const sender = source.userId;
      if ((queued.get(sender) ?? 0) >= maxQueued) return Promise.resolve(busyReply);
      const sessionId = sessionIdOf(source);
      queued.set(sender, (queued.get(sender) ?? 0) + 1);
      pendingBySession.set(sessionId, (pendingBySession.get(sessionId) ?? 0) + 1);
      const resident = runners.get(sessionId);
      if (resident !== undefined) touch(sessionId, resident);
      let turnSession: ResidentSession | undefined;
      const turn = tail.then(async () => {
        if (stopped) throw new Error("the gateway is stopping");
        if (onStart?.() === false) return "";
        // The deadline covers building the session's runner as well as its turn: a build that never settles
        // must not hold every other sender either.
        const opening = open(sessionId, source);
        turnSession = runners.get(sessionId);
        const running = opening.then((runner) => runner.runTurn({ sessionKey, source, text }));
        // A stopped runner's turn may never settle. The stop ends it here, or the deadline's timer keeps the process alive.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<"timeout">((resolve, reject) => { cutTurn = () => reject(new Error("the gateway stopped before this turn finished")); if (turnTimeoutMs > 0) timer = setTimeout(() => resolve("timeout"), turnTimeoutMs); });
        try {
          const outcome = await Promise.race([running, deadline]);
          if (outcome !== "timeout") return outcome;
          // Abandon the turn: drop its runner (or the build still under way), so the session's next message
          // builds a fresh one, and stop that runner as soon as it exists.
          running.catch(() => undefined);
          if (turnSession !== undefined) evict(sessionId, turnSession);
          return timeoutReply;
        } finally {
          clearTimeout(timer); cutTurn = undefined;
        }
      }).finally(() => {
        finishSessionTurn(sessionId, turnSession);
        const left = (queued.get(sender) ?? 1) - 1;
        if (left <= 0) queued.delete(sender); else queued.set(sender, left);
      });
      tail = turn.catch(() => undefined);
      return turn;
    }
  };

  return {
    brain,
    open,
    sessions: () => [...runners.keys()],
    stop: async (graceMs = 0, now) => {
      stopped = true;
      let cut = false;
      const end = (): void => {
        cut = cutTurn !== undefined;
        cutTurn?.();
        for (const runner of runners.values()) {
          clearIdleTimer(runner);
          stopRunner(runner.runner);
        }
      };
      if (graceMs > 0 && now?.aborted !== true) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([tail, new Promise((resolve) => { timer = setTimeout(resolve, graceMs); now?.addEventListener("abort", resolve, { once: true }); })]);
        clearTimeout(timer);
      }
      end();
      await tail;
      return cut;
    }
  };
}
