/**
 * `@omega/gateway` — the platform-agnostic contract for running Omega AS a bot on a messaging platform
 * (a user DMs it; it replies), designed to be HOSTED inside the server daemon (one shared agent-run brain
 * for web + messaging) or run locally by the CLI. The interface shape is ported from Hermes
 * `gateway/platforms/base.py`; the key addition is {@link GatewayBrain} — the injected conversation engine
 * — which keeps this package free of any `@omega/server`/`@omega/core` dependency (no cycles, pure + testable).
 */

/** Where an inbound message came from — the inputs for auth + session mapping. */
export interface MessageSource {
  /** Platform id, such as `telegram`, `slack`, `whatsapp` or `echo`. */
  readonly platform: string;
  /** The chat the message arrived in, as the platform names it. */
  readonly chatId: string;
  /** The sender, as the platform names it. Pairing and identity links are keyed on it. */
  readonly userId: string;
  /** The sender's display name, when the platform gives one. */
  readonly userName?: string;
  /**
   * `dm` for a direct message, otherwise `group` or `channel`. In a group or channel each user gets
   * their own session.
   */
  readonly chatType: "dm" | "group" | "channel";
  /** Telegram topic / Discord thread / Slack thread, when present. */
  readonly threadId?: string;
}

/** One inbound message an adapter hands to the gateway. */
export interface MessageEvent {
  /** Where the message came from. */
  readonly source: MessageSource;
  /** The message text. */
  readonly text: string;
  /** Provider message id — used as the idempotency/dedupe key. */
  readonly messageId?: string;
  /** The message this one replies to, when the platform says. */
  readonly replyToMessageId?: string;
  /** Files the message carries, when the platform sent any. A message with files may have empty `text`. */
  readonly attachments?: readonly InboundAttachment[];
}

/** Result of sending a reply back through an adapter. */
export interface SendResult {
  /** Whether the platform accepted the message. */
  readonly success: boolean;
  /** The platform's id for the sent message. Needed to edit it later. */
  readonly messageId?: string;
  /** The platform's error, when it refused. */
  readonly error?: string;
  /** Whether sending again might succeed: a throttle (429), a server error (5xx) or a transport failure; a refusal is not retryable. */
  readonly retryable?: boolean;
  /** How long the platform asked the sender to wait before retrying (Retry-After, Telegram `parameters.retry_after`), in milliseconds. */
  readonly retryAfterMs?: number;
  /** Why a file was refused for good: the platform's file type or size rule, a missing permission, or an upload it could not take. */
  readonly refusal?: "type" | "size" | "permission" | "upload";
}

/**
 * A file a message carries, by reference. The host downloads it itself; the decoder never fetches anything. `auth` says whether
 * the download needs the bot's own credential (`"bot"`) or carries its own grant in the URL (`"none"`).
 */
export interface InboundAttachment {
  /** Where to fetch it. Empty when the platform gave no download URL. */
  readonly url: string;
  /** The file name the sender's client showed. */
  readonly name?: string;
  /** The media type the platform declared. */
  readonly mimeType?: string;
  /** The size in bytes the platform declared. */
  readonly size?: number;
  /** `"bot"` when the download needs the bot's credential, `"none"` when the URL carries its own grant. */
  readonly auth: "bot" | "none";
}

/** Where a reply goes beyond its chat: the inbound message's thread, so a threaded message is answered in it. */
export interface SendOptions {
  /** The thread to reply in (a Slack `thread_ts`, a Telegram topic), copied from the inbound {@link MessageSource}. */
  readonly threadId?: string;
  /**
   * Send without a notification sound or alert (Telegram `disable_notification`,
   * https://core.telegram.org/bots/api#sendmessage). A message that goes out beside a live draft the user was already alerted
   * to is sent silent, so the reply alerts once.
   */
  readonly silent?: boolean;
}

/** One file a reply carries: its bytes, a MIME type read from those bytes, and a file name that is safe to show. */
export interface OutboundFile {
  /** The name the recipient sees: no folder, control characters, quotes or `<`, `>`, `&`, `\`, at most 255 characters. */
  readonly filename: string;
  /** The MIME type, decided from the bytes (`application/octet-stream` when they match no known type). */
  readonly mimeType: string;
  /** The file's bytes. */
  readonly data: Uint8Array;
}

/**
 * A platform's OUTBOUND transport. Async platforms (Telegram, Slack, …) implement this to deliver replies;
 * a synchronous echo/webhook whose reply rides the HTTP response needs no adapter. The registry chunks
 * replies to {@link maxMessageLength} before calling {@link send}.
 */
export interface PlatformAdapter {
  /** The platform id the adapter sends to. */
  readonly platform: string;
  /** Hard message-size ceiling for this platform (replies are chunked to it). */
  readonly maxMessageLength: number;
  /**
   * Send one reply chunk to a chat. `options.threadId` is the inbound message's thread, when it had one;
   * an adapter whose platform has threads replies in it.
   */
  send(chatId: string, content: string, replyTo?: string, options?: SendOptions): Promise<SendResult>;
  /**
   * Send one file to a chat, in the same thread as the reply text (`options.threadId`). Optional; without it a reply's files
   * go out as one not-sent line each. A refusal that is not `retryable` (a missing scope, a type the platform does not take)
   * is answered with the not-sent line in the file's place.
   */
  sendFile?(chatId: string, file: OutboundFile, replyTo?: string, options?: SendOptions & { readonly caption?: string }): Promise<SendResult>;
  /** A static rule of this platform: the not-sent entry for a file it never takes (type or size), or undefined when it may be tried. */
  fileRefusal?(file: OutboundFile): import("./files.js").FileNotSent | undefined;
  /** The longest caption `sendFile` takes, in characters, for a platform whose files carry one. Unset when files have no caption. */
  readonly captionMaxLength?: number;
  /**
   * Converts one chunk of the agent's Markdown to the platform's formatting (Telegram HTML, Slack mrkdwn, WhatsApp).
   * Optional; without it the text is sent as it is.
   *
   * Callers chunk the Markdown first and format each chunk (`formatChunks`), then pass the result to `send`, so no tag
   * is cut. It must be a pure function of its input, so a resumed send produces the same chunks.
   */
  formatMessage?(content: string): string;
  /**
   * EDIT a previously-sent message in place (Telegram `editMessageText`, Slack `chat.update`). When present,
   * the gateway streams a reply by sending a placeholder then editing it as the agent's output grows (see
   * {@link deliverStreaming}). Platforms that can't edit (WhatsApp) omit this → a single final message.
   */
  edit?(chatId: string, messageId: string, content: string): Promise<SendResult>;
  /** Removes a message the adapter sent (a draft that can no longer be edited). Optional: a platform without it keeps the draft. */
  delete?(chatId: string, messageId: string): Promise<SendResult>;
  /**
   * Show the reply so far as a draft while it is written (Telegram `sendMessageDraft` in a private chat). `draftId` is a stable
   * positive integer for one reply: every call with it replaces the draft's text. A draft never alerts and is never edited or
   * deleted; the message sent at the end replaces it. Refusals and throttles carry `retryable` and `retryAfterMs` like `send`.
   */
  draft?(chatId: string, draftId: number, content: string, options?: Pick<SendOptions, "threadId">): Promise<SendResult>;
  /**
   * Show a transient "typing…" indicator while a turn runs (Telegram `sendChatAction`). Best-effort and never throws.
   * `options.threadId` is the inbound message's thread (a Telegram forum topic). Telegram's adapter resolves false when the
   * call fails or is not answered within 5 seconds.
   */
  typing?(chatId: string, options?: SendOptions): Promise<boolean | void>;
}

/**
 * The injected conversation engine — the SHARED BRAIN seam. The server binds this to `WorkspaceService`
 * (so web chat and messaging chat drive the identical agent loop + durable store + entitlement); tests bind
 * a fake (e.g. an echo model). Given a session key + the decoded message, it runs ONE agent turn and returns
 * the final reply text. `dedupeKey` (provider message id) lets the brain make the turn idempotent.
 */
export interface GatewayBrain {
  /**
   * Set by a brain that keeps its own queue: it calls `onStart` as each turn starts, and the runner claims the
   * message in its `dedupeStore` only then. Without it the runner claims just before it calls `runTurn`.
   */
  readonly queuesTurns?: boolean;
  /**
   * Runs one agent turn for a message and returns the reply text. A throw becomes `ERROR_REPLY` for the
   * user.
   */
  runTurn(input: {
    readonly sessionKey: string;
    readonly source: MessageSource;
    readonly text: string;
    /** The resolved Omega account this turn is metered to (set once identity/pairing lands). */
    readonly accountId?: string;
    /** Provider message id for idempotent turn creation. */
    readonly dedupeKey?: string;
    /**
     * Optional progress sink for edit-in-place streaming: the brain calls it with the reply-so-far as the
     * agent produces output (step-granular for the workspace brain). The final resolved string is the
     * complete answer. A brain that can't stream simply never calls it (delivery falls back to one message).
     */
    readonly onProgress?: (partial: string) => void;
    /**
     * Given to a brain with `queuesTurns` when the runner has a `dedupeStore`; call it once, as the turn starts.
     * False means the message already ran: resolve without running it, and the runner reports a `duplicate`.
     */
    readonly onStart?: () => boolean;
  }): Promise<string>;
}

/**
 * Access control: may this sender make the agent do work? Default is DENY — the operator opts specific
 * users/chats in. May be async. Superseded by {@link Gate} when a pairing/identity gate is wired.
 */
export type Authorize = (source: MessageSource) => boolean | Promise<boolean>;

/**
 * The richer gate a pairing/identity flow uses (default-DENY + sign-up). Unlike {@link Authorize}'s binary
 * yes/no, it can CHALLENGE an unknown sender — returning a reply (e.g. a one-time pairing code) that is
 * delivered back WITHOUT running the agent, so a stranger is onboarded rather than silently dropped.
 */
export type GateDecision =
  | { readonly kind: "allow"; readonly accountId?: string }
  | { readonly kind: "challenge"; readonly reply: string }
  | { readonly kind: "deny"; readonly reply?: string };

/**
 * Decides whether a sender may run the agent: allow (optionally with an account), challenge with a
 * reply, or deny.
 */
export type Gate = (source: MessageSource) => GateDecision | Promise<GateDecision>;

/**
 * The disposition of one inbound turn through the runner. `challenge` = an unpaired sender was handed a
 * sign-up prompt (the reply is delivered; the agent did NOT run).
 */
export type TurnStatus = "ok" | "denied" | "duplicate" | "challenge";

/** The outcome the runner returns for one inbound message. */
export interface TurnResult {
  /** What happened to the message. */
  readonly status: TurnStatus;
  /** The session the message maps to. */
  readonly sessionKey: string;
  /** The reply text to deliver (present for `ok` and `challenge`; optional for `denied`). */
  readonly reply?: string;
}

/** Gateway lifecycle/telemetry events (for logging — never throws into the loop). */
export type GatewayLogEvent =
  | { readonly kind: "received"; readonly source: MessageSource }
  | { readonly kind: "denied"; readonly source: MessageSource }
  | { readonly kind: "duplicate"; readonly source: MessageSource }
  | { readonly kind: "replied"; readonly source: MessageSource; readonly chars: number }
  | { readonly kind: "error"; readonly source: MessageSource; readonly error: string };
