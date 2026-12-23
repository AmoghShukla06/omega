/**
 * GatewayRunner — the platform-agnostic inbound → authorize → session → brain spine. It is deliberately
 * transport-free: it does NOT open connections or deliver replies (the adapter/registry own that). Given a
 * decoded {@link MessageEvent} it authorizes the sender (default DENY), maps the source to a session key,
 * dedupes on the provider message id within its chat and thread (`<platform>:<chatId>[:t:<threadId>]:<messageId>`),
 * and runs ONE agent
 * turn through the injected {@link GatewayBrain}, returning the reply text. Turns for the SAME session are
 * serialized so two rapid messages from one chat never interleave (mirrors Hermes's per-session handling);
 * different sessions run independently.
 *
 * This is the rethink of the CLI's `createMessagingGateway` loop, split so the SAME runner drives the
 * server's `WorkspaceService` brain and the CLI's local brain — one code path, no duplicate agent engine.
 */
import { buildSessionKey, seg } from "./session-key.js";
import type { Authorize, Gate, GatewayBrain, GatewayLogEvent, MessageEvent, TurnResult } from "./types.js";

/** The reply a user sees when a turn throws — the failure is emitted, never leaked to the transport. */
export const ERROR_REPLY = "⚠️ Something went wrong handling that — please try again.";

/** How many recent message ids to remember for dedupe (bounded so a long-lived bot never grows unbounded). */
const DEFAULT_DEDUPE_CAP = 4096;

/** A record of the messages whose turn started, kept across restarts and shared by overlapping processes. */
export interface GatewayDedupeStore {
  /**
   * Records a message as its turn starts. True for a new key, false when the key is already recorded. It is
   * synchronous and must be atomic, so of two processes given one message only one gets true. When it throws,
   * the runner reports an `error` event and runs the turn: a broken store never drops a message.
   */
  claim(key: string): boolean;
  /** Forgets a claim, so the message runs when it is sent again. Without it, `GatewayRunner.release` changes nothing in the store. */
  release?(key: string): void;
}

/**
 * Options for `createGatewayRunner`. Only `brain` is required; without `authorize` or `gate`, every
 * sender is denied.
 */
export interface GatewayRunnerOptions {
  /** The conversation engine that runs each turn. */
  readonly brain: GatewayBrain;
  /** Default: DENY everyone. Provide an allowlist to admit senders. Ignored when {@link gate} is set. */
  readonly authorize?: Authorize;
  /**
   * The richer default-DENY + pairing gate. When provided it SUPERSEDES {@link authorize}/{@link resolveAccount}:
   * it can allow (with a resolved account), challenge an unpaired sender with a sign-up reply, or deny.
   */
  readonly gate?: Gate;
  /** Maps a source to a session id. Default: {@link buildSessionKey}. */
  readonly sessionKey?: (event: MessageEvent) => string;
  /** Resolve the Omega account a turn meters to. Default: undefined (system). Ignored when {@link gate} is set. */
  readonly resolveAccount?: (event: MessageEvent) => string | undefined | Promise<string | undefined>;
  /** Optional telemetry sink; never affects control flow. */
  readonly onEvent?: (event: GatewayLogEvent) => void;
  /** Dedupe ring capacity (default {@link DEFAULT_DEDUPE_CAP}). */
  readonly dedupeCap?: number;
  /**
   * A durable record checked as each turn starts, besides the in-memory ring, so a message redelivered after a
   * restart or to another process does not run twice. Default: none. See `createFsGatewayDedupeStore`.
   */
  readonly dedupeStore?: GatewayDedupeStore;
}

/**
 * Turns one inbound message into one agent reply, with access control, sessions and dedupe. It sends
 * nothing itself.
 */
export interface GatewayRunner {
  /**
   * Authorize + session-map + dedupe + run one turn. Brain failures (a throw from `brain.runTurn`) become
   * the {@link ERROR_REPLY} and are emitted as an `error` event. Errors thrown by `authorize`, `gate`,
   * `resolveAccount` or `sessionKey` are NOT caught: they reject this promise, so catch them in your HTTP
   * handler. `opts.onProgress` (edit-in-place streaming) is forwarded to the brain for the run's reply-so-far;
   * `opts.onAdmitted` runs once the sender is admitted, before the brain.
   */
  handle(event: MessageEvent, opts?: GatewayHandleOptions): Promise<TurnResult>;
  /**
   * Gives up a message whose reply a stop left undelivered: the claim THIS runner made for it is released, so it
   * runs when the platform sends it again. A message that never started, or that another process claimed, keeps
   * its record. Pass the same event object that `handle` got.
   */
  release?(event: MessageEvent): void;
}

/** Per-message hooks for `GatewayRunner.handle`. */
export interface GatewayHandleOptions {
  /** Receives the reply-so-far while the brain streams (edit-in-place delivery). */
  readonly onProgress?: (partial: string) => void;
  /**
   * Called once, after dedupe and the gate admitted the sender and just before the brain runs. Never called
   * for a message this runner already saw, a denied sender or a challenge, so per-turn side effects that a
   * stranger must not see (the platform's "typing…" indicator) belong here. A throw from it is ignored.
   */
  readonly onAdmitted?: () => void;
}

/**
 * Creates the gateway runner: dedupe on the provider message id (per chat), then the gate (or
 * `authorize`), then one agent turn through the brain. Turns for the same session run one at a time;
 * different sessions run in parallel.
 *
 * @param options - The brain, and the access control, session mapping and telemetry.
 * @returns The runner.
 *
 * @remarks Security: every sender is denied until you pass `authorize` or `gate`. The dedupe ring lives
 * in memory, so it forgets after `dedupeCap` messages or a restart (pass a `dedupeStore` to remember across
 * restarts); it is not replay protection on its own. The sender identity comes from the platform decode, so
 * it is only as trustworthy as the webhook's signature check.
 *
 * @example
 * ```ts
 * import { createGatewayRunner, createGatewayWebhookRegistry } from "@omega/gateway";
 *
 * const runner = createGatewayRunner({
 *   brain: { runTurn: async ({ text }) => answer(text) },
 *   authorize: (source) => allowedUsers.has(source.userId)
 * });
 * const registry = createGatewayWebhookRegistry({ runner });
 * ```
 * Recipe 62 (`examples/cookbook/62-signed-webhook-agent`) runs this behind a signed webhook.
 */
export function createGatewayRunner(options: GatewayRunnerOptions): GatewayRunner {
  const authorize = options.authorize ?? (() => false);
  const keyOf = options.sessionKey ?? ((event: MessageEvent) => buildSessionKey(event.source));
  const cap = Math.max(1, options.dedupeCap ?? DEFAULT_DEDUPE_CAP);
  const emit = (e: GatewayLogEvent): void => { try { options.onEvent?.(e); } catch { /* telemetry must not break the loop */ } };

  // Insertion-ordered dedupe ring: a provider messageId seen once in a chat is a duplicate (in that chat)
  // until it ages out.
  const seen = new Set<string>();
  const remember = (id: string): void => {
    seen.add(id);
    if (seen.size > cap) {
      const oldest = seen.values().next().value as string | undefined;
      if (oldest !== undefined) { seen.delete(oldest); }
    }
  };

  // The claims this runner made, by event. Another process's claim is never in here.
  const claimed = new WeakMap<MessageEvent, string>();

  // Per-session tail: chain each turn after the prior one for that session (no interleave).
  const tails = new Map<string, Promise<TurnResult>>();

  const dedupeStore = Object.hasOwn(options, "dedupeStore") ? options.dedupeStore : undefined;
  const queuesTurns = dedupeStore !== undefined && Object.hasOwn(options.brain, "queuesTurns") && options.brain.queuesTurns === true;

  const runOne = async (event: MessageEvent, sessionKey: string, accountId: string | undefined, onProgress: ((partial: string) => void) | undefined, dedupeId: string | undefined): Promise<TurnResult> => {
    let reply = "";
    let duplicate = false;
    // Claimed as the turn starts, not on arrival: a message still waiting when the process stops is not
    // recorded, so its redelivery runs.
    const onStart = (): boolean => {
      if (dedupeStore === undefined || dedupeId === undefined) { return true; }
      try {
        duplicate = !dedupeStore.claim(dedupeId);
        if (!duplicate) claimed.set(event, dedupeId);
      } catch (error) {
        emit({ kind: "error", source: event.source, error: `dedupe store: ${error instanceof Error ? error.message : String(error)}` });
      }
      return !duplicate;
    };
    try {
      if (queuesTurns || onStart()) reply = await options.brain.runTurn({
        sessionKey,
        source: event.source,
        text: event.text,
        ...(accountId !== undefined ? { accountId } : {}),
        ...(event.messageId !== undefined ? { dedupeKey: event.messageId } : {}),
        ...(onProgress !== undefined ? { onProgress } : {}),
        ...(queuesTurns ? { onStart } : {})
      });
    } catch (error) {
      emit({ kind: "error", source: event.source, error: error instanceof Error ? error.message : String(error) });
      reply = ERROR_REPLY;
    }
    if (duplicate) {
      emit({ kind: "duplicate", source: event.source });
      return { status: "duplicate", sessionKey };
    }
    emit({ kind: "replied", source: event.source, chars: reply.length });
    return { status: "ok", sessionKey, reply };
  };

  return {
    release(event: MessageEvent): void {
      const id = claimed.get(event);
      if (id === undefined) { return; }
      claimed.delete(event);
      seen.delete(id);
      try {
        dedupeStore?.release?.(id);
      } catch (error) {
        emit({ kind: "error", source: event.source, error: `dedupe store: ${error instanceof Error ? error.message : String(error)}` });
      }
    },
    async handle(event: MessageEvent, opts?: GatewayHandleOptions): Promise<TurnResult> {
      emit({ kind: "received", source: event.source });
      const sessionKey = keyOf(event);
      const onProgress = opts?.onProgress;

      // Dedupe FIRST so a provider retry never re-runs a turn OR re-issues a pairing code. The key is scoped
      // by chat: provider message ids (Telegram, Slack) are only unique within one chat, and a denied
      // stranger's message must never suppress another chat's message that happens to share its id.
      let dedupeId: string | undefined;
      if (event.messageId !== undefined) {
        // The thread joins the key when present: some platforms number messages per thread, so the same id
        // in two threads of one chat is two messages.
        const thread = event.source.threadId !== undefined ? `:t:${seg(event.source.threadId)}` : "";
        // Every segment is percent-encoded so ids holding ':' can never make two different messages collide.
        dedupeId = `${seg(event.source.platform)}:${seg(event.source.chatId)}${thread}:${seg(event.messageId)}`;
        if (seen.has(dedupeId)) {
          emit({ kind: "duplicate", source: event.source });
          return { status: "duplicate", sessionKey };
        }
        remember(dedupeId);
      }

      // Gate: the pairing/identity gate (if wired) supersedes the binary authorize. It can allow (with a
      // resolved account), CHALLENGE an unpaired sender with a sign-up reply, or deny.
      let accountId: string | undefined;
      try {
        if (options.gate !== undefined) {
          const decision = await options.gate(event.source);
          if (decision.kind === "deny") {
            emit({ kind: "denied", source: event.source });
            return { status: "denied", sessionKey, ...(decision.reply !== undefined ? { reply: decision.reply } : {}) };
          }
          if (decision.kind === "challenge") {
            // The agent does NOT run; the sign-up prompt is delivered so the sender can get paired.
            return { status: "challenge", sessionKey, reply: decision.reply };
          }
          accountId = decision.accountId;
        } else {
          if (!(await authorize(event.source))) {
            emit({ kind: "denied", source: event.source });
            return { status: "denied", sessionKey };
          }
          accountId = await options.resolveAccount?.(event);
        }
      } catch (error) {
        // A throwing gate, authorize or resolveAccount admitted nothing: let a retry of this message run.
        if (dedupeId !== undefined) { seen.delete(dedupeId); }
        throw error;
      }

      // Admitted: let the caller start per-turn side effects (the typing indicator) only now.
      try { opts?.onAdmitted?.(); } catch { /* a caller hook must not break the turn */ }

      // Serialize turns per session; run the tail after any in-flight turn for the same key.
      const prior = tails.get(sessionKey) ?? Promise.resolve<TurnResult>({ status: "ok", sessionKey });
      const next = prior.then(() => runOne(event, sessionKey, accountId, onProgress, dedupeId), () => runOne(event, sessionKey, accountId, onProgress, dedupeId));
      tails.set(sessionKey, next);
      try {
        return await next;
      } finally {
        if (tails.get(sessionKey) === next) { tails.delete(sessionKey); }
      }
    }
  };
}
