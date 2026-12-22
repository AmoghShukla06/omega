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
 *   hold every user, a turn is abandoned after a deadline and a sender may queue only a few turns.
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
  /** The session ids that have a runner, in the order they were first used. */
  sessions(): readonly string[];
  /** Stops every runner; later turns are refused. */
  stop(): void;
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
}): GatewaySessionBrain {
  const turnTimeoutMs = opts.turnTimeoutMs ?? GATEWAY_TURN_TIMEOUT_MS;
  const timeoutReply = opts.timeoutReply ?? GATEWAY_TIMEOUT_REPLY;
  const maxQueued = opts.maxQueuedPerSender ?? GATEWAY_MAX_QUEUED_PER_SENDER;
  const busyReply = opts.busyReply ?? GATEWAY_BUSY_REPLY;
  const queued = new Map<string, number>();
  const sessionIdOf = opts.sessionIdOf ?? gatewaySenderSessionId;
  const runners = new Map<string, Promise<ChatTurnRunner>>();
  let tail: Promise<unknown> = Promise.resolve();
  let stopped = false;

  const open = (sessionId: string, source: MessageSource): Promise<ChatTurnRunner> => {
    const existing = runners.get(sessionId);
    if (existing !== undefined) return existing;
    const created = opts.createRunner(sessionId, source);
    runners.set(sessionId, created);
    // A runner that fails to build is dropped, so the next message for that session tries again.
    created.catch(() => { if (runners.get(sessionId) === created) runners.delete(sessionId); });
    return created;
  };

  const brain: GatewayBrain = {
    queuesTurns: true,
    runTurn({ sessionKey, source, text, onStart }) {
      if (opts.slashCommandReply !== undefined && text.trimStart().startsWith("/")) {
        return Promise.resolve(opts.slashCommandReply);
      }
      const sender = source.userId;
      if ((queued.get(sender) ?? 0) >= maxQueued) return Promise.resolve(busyReply);
      queued.set(sender, (queued.get(sender) ?? 0) + 1);
      const turn = tail.then(async () => {
        if (stopped) throw new Error("the gateway is stopping");
        if (onStart?.() === false) return "";
        const sessionId = sessionIdOf(source);
        // The deadline covers building the session's runner as well as its turn: a build that never settles
        // must not hold every other sender either.
        const opening = open(sessionId, source);
        const running = opening.then((runner) => runner.runTurn({ sessionKey, source, text }));
        if (turnTimeoutMs <= 0) return running;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), turnTimeoutMs); });
        try {
          const outcome = await Promise.race([running, deadline]);
          if (outcome !== "timeout") return outcome;
          // Abandon the turn: drop its runner (or the build still under way), so the session's next message
          // builds a fresh one, and stop that runner as soon as it exists.
          running.catch(() => undefined);
          if (runners.get(sessionId) === opening) runners.delete(sessionId);
          void opening.then((runner) => runner.stop(), () => undefined);
          return timeoutReply;
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }).finally(() => {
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
    stop: () => {
      stopped = true;
      for (const runner of runners.values()) void runner.then((r) => r.stop(), () => undefined);
    }
  };
}
