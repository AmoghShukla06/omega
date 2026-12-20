/**
 * Telegram platform adapter — the first REAL platform (promoted + hardened from the CLI gateway). Two
 * inbound transports share one decode + one outbound `sendMessage`:
 *   - WEBHOOK (prod): Telegram POSTs an Update to `/gateway/telegram/webhook`. Telegram does NOT sign the
 *     body; it echoes the `setWebhook` secret_token in the `X-Telegram-Bot-Api-Secret-Token` header, so
 *     auth is a constant-time equality of that header ({@link verifyTelegramSecretToken}), not an HMAC.
 *   - LONG-POLL (dev): {@link createTelegramPoller} pulls `getUpdates` in a background loop — no public URL.
 * The HTTP layer is injected (`fetch`) so decode → dispatch and send are unit-tested offline; the only
 * unverified surface is "does the real Bot API match these shapes", confirmed by one live run.
 */
import { retryAfterMs, telegramRetryAfterMs, transientStatus } from "./send-failure.js";
import { verifySecretToken } from "../signature.js";
import { deliverStreaming, type DeliveryResult } from "../delivery.js";
import { sendWithRetry, type SendRetryOptions } from "../send-retry.js";
import { telegramPlainText, toTelegramHtml } from "../format/markdown.js";
import type { GatewayRunner } from "../runner.js";
import type { HeaderAccessor } from "../webhook-registry.js";
import type { MessageEvent, PlatformAdapter, SendOptions, SendResult } from "../types.js";

/** Platform id of the Telegram adapter. */
export const TELEGRAM_PLATFORM = "telegram";
/** The header Telegram echoes the webhook secret token in. */
export const TELEGRAM_SECRET_TOKEN_HEADER = "x-telegram-bot-api-secret-token";
const TELEGRAM_MAX_MESSAGE_LENGTH = 4096;
/** The update kinds this adapter decodes (messages only): what `getUpdates` and `setWebhook` are asked to deliver. */
export const TELEGRAM_ALLOWED_UPDATES: readonly string[] = ["message"];

/** Minimal slice of a Telegram Bot API update we consume (everything else is ignored). */
export interface TelegramUpdate {
  /** Update id. Long polling resumes from the highest one plus 1. */
  readonly update_id: number;
  /** The message, when the update is one. */
  readonly message?: {
    readonly message_id: number;
    readonly from?: { readonly id: number; readonly username?: string; readonly first_name?: string };
    readonly chat: { readonly id: number; readonly type: string };
    readonly text?: string;
    readonly message_thread_id?: number;
  };
}

/** Map a Telegram update to a {@link MessageEvent}. Returns undefined for non-text / non-message updates. Pure. */
export function parseTelegramUpdate(update: TelegramUpdate): MessageEvent | undefined {
  const m = update.message;
  if (m === undefined || typeof m.text !== "string" || m.text.length === 0) {
    return undefined;
  }
  const chatType = m.chat.type === "private" ? "dm" : m.chat.type === "channel" ? "channel" : "group";
  const source = {
    platform: TELEGRAM_PLATFORM,
    chatId: String(m.chat.id),
    userId: String(m.from?.id ?? m.chat.id),
    chatType: chatType as "dm" | "group" | "channel",
    ...(m.from?.username !== undefined ? { userName: m.from.username } : m.from?.first_name !== undefined ? { userName: m.from.first_name } : {}),
    ...(m.message_thread_id !== undefined ? { threadId: String(m.message_thread_id) } : {})
  };
  return { source, text: m.text, messageId: String(m.message_id) };
}

/** Decode a raw Telegram webhook body (one Update) into a {@link MessageEvent}, or undefined to ignore it. */
export function decodeTelegramUpdate(rawBody: string): MessageEvent | undefined {
  const update = JSON.parse(rawBody) as TelegramUpdate;
  if (typeof update.update_id !== "number") {
    throw new Error("telegram update requires a numeric update_id");
  }
  return parseTelegramUpdate(update);
}

/** Verify Telegram's webhook secret-token header (its auth model — a shared token, not an HMAC). */
export function verifyTelegramSecretToken(secret: string, _rawBody: string, header: HeaderAccessor): boolean {
  return verifySecretToken(secret, header(TELEGRAM_SECRET_TOKEN_HEADER));
}

/** Build the `sendMessage` HTTP request (url + JSON body). Pure. */
export function buildSendMessageRequest(
  token: string,
  chatId: string,
  text: string,
  replyTo?: string,
  options?: SendOptions
): { readonly url: string; readonly body: Record<string, unknown> } {
  const body: Record<string, unknown> = { chat_id: chatId, text };
  if (options?.threadId !== undefined) {
    body["message_thread_id"] = Number(options.threadId);
  }
  // https://core.telegram.org/bots/api#sendmessage: disable_notification sends the message silently.
  if (options?.silent === true) body["disable_notification"] = true;
  const replyId = replyTo !== undefined ? Number(replyTo) : Number.NaN;
  if (Number.isFinite(replyId)) {
    body["reply_parameters"] = { message_id: replyId };
  }
  return { url: `https://api.telegram.org/bot${token}/sendMessage`, body };
}

/** Retry hints of a refused call: Telegram's HTTP status is its `error_code`; `parameters.retry_after` is flood control's wait in seconds. */
function failure(res: Response, json: { error_code?: number; parameters?: { retry_after?: unknown } }): { retryable: boolean; retryAfterMs?: number } {
  const status = res.status >= 400 ? res.status : (json.error_code ?? res.status);
  const wait = telegramRetryAfterMs(json.parameters?.retry_after) ?? retryAfterMs(res.headers);
  return { retryable: transientStatus(status), ...(wait !== undefined ? { retryAfterMs: wait } : {}) };
}

/** Options for `createTelegramAdapter`. */
export interface TelegramAdapterOptions {
  /**
   * The bot token.
   *
   * @remarks Security: the token travels in the request URL, as the Bot API requires; keep request URLs
   * out of logs.
   */
  readonly botToken: string;
  /** Injected HTTP — defaults to global fetch. Tests pass a fake. */
  readonly fetch?: typeof fetch;
  /**
   * How the agent's Markdown is sent. `"markdown"` converts it to Telegram's HTML style through `formatMessage`; `send` and
   * `edit` set `parse_mode: "HTML"` on text that holds markup, and a chunk Telegram cannot parse is sent once more as plain
   * text without it. `"plain"` sends text as it is. Defaults to `"markdown"`.
   */
  readonly format?: "markdown" | "plain";
}

/** Telegram's `sendPhoto` upload limit (10 MB) and the image types it shows as photos; other files go with `sendDocument`. */
const TELEGRAM_PHOTO_MAX_BYTES = 10 * 1000 * 1000;
const TELEGRAM_PHOTO_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg"]);

type TelegramAnswer = { ok?: boolean; result?: { message_id?: number }; description?: string; error_code?: number; parameters?: { retry_after?: unknown } };

/** The outbound Telegram transport (send + edit-in-place + typing). Inbound is the webhook decode or the poller. */
export function createTelegramAdapter(options: TelegramAdapterOptions): PlatformAdapter {
  const doFetch = options.fetch ?? fetch;
  const api = (method: string): string => `https://api.telegram.org/bot${options.botToken}/${method}`;
  const markdown = options.format !== "plain";
  /**
   * Posts `body`, with `parse_mode: "HTML"` when the text holds markup (an escaped `&`, `<` or `>`, or a tag; text with
   * neither reads the same without it). A refusal because Telegram cannot parse the entities is sent once more as the
   * chunk's plain text, so the reply still arrives and the chunk count does not change.
   */
  const post = async (url: string, body: Record<string, unknown>, text: string): Promise<{ res: Response; json: TelegramAnswer }> => {
    const html = markdown && (text.includes("<") || text.includes("&"));
    const call = async (value: Record<string, unknown>) => {
      const res = await doFetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
      return { res, json: (await res.json()) as TelegramAnswer };
    };
    const first = await call(html ? { ...body, parse_mode: "HTML" } : body);
    const status = first.res.status >= 400 ? first.res.status : first.json.error_code;
    if (!html || first.json.ok === true || status !== 400 || !(first.json.description ?? "").toLowerCase().includes("can't parse entities")) return first;
    return call({ ...body, text: telegramPlainText(text) });
  };
  return {
    platform: TELEGRAM_PLATFORM,
    maxMessageLength: TELEGRAM_MAX_MESSAGE_LENGTH,
    captionMaxLength: 1024,
    ...(markdown ? { formatMessage: toTelegramHtml } : {}),
    async send(chatId, content, replyTo, sendOptions): Promise<SendResult> {
      const { url, body } = buildSendMessageRequest(options.botToken, chatId, content, replyTo, sendOptions);
      try {
        const { res, json } = await post(url, body, content);
        if (json.ok === true) {
          return { success: true, ...(json.result?.message_id !== undefined ? { messageId: String(json.result.message_id) } : {}) };
        }
        return { success: false, ...(json.description !== undefined ? { error: json.description } : {}), ...failure(res, json) };
      } catch (error) {
        return { success: false, error: scrubToken(error, options.botToken), retryable: true };
      }
    },
    /**
     * Upload one file as multipart/form-data: a PNG or JPEG image of at most 10 MB with `sendPhoto`, anything else
     * (and a larger image) with `sendDocument` (at most 50 MB), in the reply's topic (`message_thread_id`) and as a reply to the
     * inbound message (`reply_parameters`). A `caption` goes with the file (at most 1024 characters), as HTML when it holds
     * markup; a caption Telegram cannot parse is sent once more as its plain text. `silent` sends the file without an alert
     * (`disable_notification`).
     */
    async sendFile(chatId, file, replyTo, sendOptions): Promise<SendResult> {
      const photo = TELEGRAM_PHOTO_TYPES.has(file.mimeType) && file.data.byteLength <= TELEGRAM_PHOTO_MAX_BYTES;
      const form = new FormData();
      form.set("chat_id", chatId);
      if (sendOptions?.threadId !== undefined) form.set("message_thread_id", String(Number(sendOptions.threadId)));
      const replyId = replyTo !== undefined ? Number(replyTo) : Number.NaN;
      if (Number.isFinite(replyId)) form.set("reply_parameters", JSON.stringify({ message_id: replyId }));
      // https://core.telegram.org/bots/api#sendphoto and #senddocument: disable_notification sends the file silently.
      if (sendOptions?.silent === true) form.set("disable_notification", "true");
      form.set(photo ? "photo" : "document", new Blob([new Uint8Array(file.data)], { type: file.mimeType }), file.filename);
      const caption = sendOptions?.caption;
      const html = caption !== undefined && markdown && (caption.includes("<") || caption.includes("&"));
      if (caption !== undefined && caption !== "") { form.set("caption", caption); if (html) form.set("parse_mode", "HTML"); }
      try {
        const upload = async () => {
          const res = await doFetch(api(photo ? "sendPhoto" : "sendDocument"), { method: "POST", body: form });
          return { res, json: (await res.json()) as TelegramAnswer };
        };
        let { res, json } = await upload();
        const status = res.status >= 400 ? res.status : json.error_code;
        if (html && json.ok !== true && status === 400 && (json.description ?? "").toLowerCase().includes("can't parse entities")) {
          form.set("caption", telegramPlainText(caption!)); form.delete("parse_mode");
          ({ res, json } = await upload());
        }
        if (json.ok === true) {
          return { success: true, ...(json.result?.message_id !== undefined ? { messageId: String(json.result.message_id) } : {}) };
        }
        return { success: false, ...(json.description !== undefined ? { error: json.description } : {}), ...failure(res, json) };
      } catch (error) {
        return { success: false, error: scrubToken(error, options.botToken), retryable: true };
      }
    },
    async edit(chatId, messageId, content): Promise<SendResult> {
      try {
        const { res, json } = await post(api("editMessageText"), { chat_id: chatId, message_id: Number(messageId), text: content }, content);
        // "message is not modified" is a benign no-op (identical text) — treat as success.
        if (json.ok === true || (json.description ?? "").includes("not modified")) {
          return { success: true, messageId };
        }
        return { success: false, ...(json.description !== undefined ? { error: json.description } : {}), ...failure(res, json) };
      } catch (error) {
        return { success: false, error: scrubToken(error, options.botToken), retryable: true };
      }
    },
    async delete(chatId, messageId): Promise<SendResult> {
      try {
        const res = await doFetch(api("deleteMessage"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chat_id: chatId, message_id: Number(messageId) })
        });
        const json = (await res.json()) as { ok?: boolean; description?: string; error_code?: number; parameters?: { retry_after?: unknown } };
        if (json.ok === true) return { success: true, messageId };
        return { success: false, ...(json.description !== undefined ? { error: json.description } : {}), ...failure(res, json) };
      } catch (error) {
        return { success: false, error: scrubToken(error, options.botToken), retryable: true };
      }
    },
    async draft(chatId, draftId, content, draftOptions): Promise<SendResult> {
      // https://core.telegram.org/bots/api#sendmessagedraft: streams a partial message to a private chat while it is written; the
      // same draft_id animates one draft. A draft never alerts and is replaced by the message that follows. The result is `true`.
      const body: Record<string, unknown> = { chat_id: chatId, draft_id: draftId, text: content };
      if (draftOptions?.threadId !== undefined) body["message_thread_id"] = Number(draftOptions.threadId);
      try {
        const res = await doFetch(api("sendMessageDraft"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        const json = (await res.json()) as { ok?: boolean; description?: string; error_code?: number; parameters?: { retry_after?: unknown } };
        if (json.ok === true) return { success: true };
        return { success: false, ...(json.description !== undefined ? { error: json.description } : {}), ...failure(res, json) };
      } catch (error) {
        return { success: false, error: scrubToken(error, options.botToken), retryable: true };
      }
    },
    async typing(chatId, typingOptions): Promise<boolean> {
      const body: Record<string, unknown> = { chat_id: chatId, action: "typing" };
      if (typingOptions?.threadId !== undefined) {
        body["message_thread_id"] = Number(typingOptions.threadId);
      }
      try {
        // Telegram shows the action for 5 seconds or less; a caller that keeps it up repeats the call. Each call has its
        // own 5 second deadline and never follows a redirect.
        const res = await doFetch(api("sendChatAction"), {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(5_000),
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body)
        });
        const json = (await res.json()) as { ok?: boolean };
        return json.ok === true;
      } catch {
        // typing is a cosmetic best-effort — never surface a failure
        return false;
      }
    }
  };
}

/** Extra time after Telegram's long-poll timeout for the response to reach the client. */
export const TELEGRAM_POLL_DEADLINE_MARGIN_MS = 5_000;

function telegramPollDeadlineMs(timeoutSec: number): number {
  return Math.max(1, timeoutSec * 1_000 + TELEGRAM_POLL_DEADLINE_MARGIN_MS);
}

/** Input to `pollTelegramOnce`. */
export interface TelegramPollOnceDeps {
  /** `fetch` for the Bot API call. */
  readonly fetch: typeof fetch;
  /** The bot token. */
  readonly botToken: string;
  /** The first update id to fetch. */
  readonly offset: number;
  /** Called with the event and the error when its dispatch throws, so a dropped message is visible. A throw from it is ignored. */
  readonly onDispatchError?: (event: MessageEvent, error: unknown) => void;
  /** How long Telegram holds the request open when there are no updates. */
  readonly timeoutSec: number;
}

/**
 * One long-poll cycle: `getUpdates(offset, timeout)`, dispatch each parsed message, return the next offset.
 * Injected fetch → fully testable. THROWS when the Bot API answers `ok: false` (e.g. 409 Conflict from a
 * second poller, 401 from a revoked token) — as it does when the fetch or the JSON parse fails — so the
 * poller loop backs off instead of re-polling at once. An `ok: true` body with no updates returns the
 * unchanged offset. A `dispatch` that throws is swallowed for that update: the offset still moves past it, so
 * one poison message cannot stall the queue.
 */
export async function pollTelegramOnce(deps: TelegramPollOnceDeps, dispatch: (e: MessageEvent) => Promise<void>): Promise<number> {
  const url = `https://api.telegram.org/bot${deps.botToken}/getUpdates?offset=${deps.offset}&timeout=${deps.timeoutSec}&allowed_updates=${JSON.stringify(TELEGRAM_ALLOWED_UPDATES)}`;
  const res = await deps.fetch(url, { signal: AbortSignal.timeout(telegramPollDeadlineMs(deps.timeoutSec)) });
  const json = (await res.json()) as { ok?: boolean; result?: readonly TelegramUpdate[]; error_code?: number; description?: string };
  if (json.ok !== true) {
    throw new Error(`telegram getUpdates failed${json.error_code !== undefined ? ` (${json.error_code})` : ""}: ${json.description ?? "ok is not true"}`);
  }
  const updates = Array.isArray(json.result) ? json.result : [];
  let next = deps.offset;
  for (const update of updates) {
    next = Math.max(next, update.update_id + 1);
    const event = parseTelegramUpdate(update);
    if (event !== undefined) {
      try {
        await dispatch(event);
      } catch (error) {
        // At-most-once: a message whose dispatch throws is not fetched again. Re-polling it would loop on one
        // poison message forever and starve every message behind it. The drop is reported, never silent.
        try { deps.onDispatchError?.(event, error); } catch { /* a failing hook must not stall the queue */ }
      }
    }
  }
  return next;
}

/** Options for `createTelegramPoller`. */
export interface TelegramPollerOptions {
  /** The bot token. */
  readonly botToken: string;
  /** The shared runner — the poller drives it, then sends the reply through {@link createTelegramAdapter}. */
  readonly runner: GatewayRunner;
  /** `fetch` for the Bot API. Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** Long-poll timeout in seconds (Telegram holds the request open this long). Default 30. */
  readonly timeoutSec?: number;
  /** Backoff (ms) after a poll error (a failed fetch, or an `ok: false` answer such as 409/401) before retrying. Default 1000. */
  readonly errorBackoffMs?: number;
  /** Injected sleep (tests pass immediate). Default: real setTimeout. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Bounded retry for refused final reply chunks. Defaults to the shared retry policy. */
  readonly retry?: SendRetryOptions;
  /** Called when a message's dispatch throws (the message is dropped, at-most-once), so the loss is observable. */
  readonly onDispatchError?: (event: MessageEvent, error: unknown) => void;
  /** Called when Telegram refuses part of a reply after retrying. A default error log is emitted when absent. */
  readonly onDeliveryError?: (error: unknown, context: { readonly platform: string; readonly event: MessageEvent }) => void;
  /** Start each message's delivery without waiting for earlier ones (default false), so a slow turn does not hold later messages. An update is confirmed to Telegram only once its delivery and every earlier one have settled. */
  readonly concurrentDispatch?: boolean;
}

/** Health information for a long-polling Telegram ingress. */
export interface TelegramPollerStatus {
  /** Whether the poller should continue making requests. */
  readonly running: boolean;
  /** Unix timestamp of the most recent completed getUpdates call, if one has completed. */
  readonly lastSuccessfulPollAt?: number;
  /** Number of consecutive failed poll cycles since the last successful call. */
  readonly consecutiveFailures: number;
}

/** A long-polling Telegram ingress for local use, without a public webhook URL. */
export interface TelegramPoller {
  /** Validate the token (getMe) and start the background loop. Returns false on a bad token. */
  start(): Promise<boolean>;
  /** Stop the loop after the in-flight cycle. */
  stop(): void;
  /** Return poller health without exposing the bot token or affecting the loop. */
  getStatus(): TelegramPollerStatus;
}

/**
 * The long-poll ingress for local dev (no public URL). Pulls updates, drives the SAME runner as the webhook
 * ingress, and delivers the reply through the Telegram adapter — so webhook and poll modes share one brain
 * and one delivery path.
 */
export function createTelegramPoller(options: TelegramPollerOptions): TelegramPoller {
  const doFetch = options.fetch ?? fetch;
  const timeoutSec = options.timeoutSec ?? 30;
  const backoffMs = options.errorBackoffMs ?? 1000;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const adapter = createTelegramAdapter({ botToken: options.botToken, ...(options.fetch !== undefined ? { fetch: options.fetch } : {}) });
  let running = false;
  let looping = false;
  let lastSuccessfulPollAt: number | undefined;
  let consecutiveFailures = 0;

  const reportDeliveryError = (error: unknown, event: MessageEvent): void => {
    try {
      if (options.onDeliveryError !== undefined) {
        options.onDeliveryError(error, { platform: TELEGRAM_PLATFORM, event });
      } else {
        // Never the message text: only where it failed and why.
        console.error(`[omega-gateway] ${TELEGRAM_PLATFORM}: delivery failed (delivered:false): ${error instanceof Error ? error.message : String(error)}`);
      }
    } catch { /* telemetry must not throw */ }
  };
  const sendIncompleteNotice = async (event: MessageEvent): Promise<void> => {
    const sendOptions = event.source.threadId !== undefined ? { threadId: event.source.threadId } : undefined;
    try {
      const send = () => adapter.send(event.source.chatId, "Reply incomplete: some messages could not be delivered.", event.messageId, sendOptions);
      await (options.retry === undefined ? send() : sendWithRetry(send, options.retry));
    } catch { /* the original delivery error is already reported */ }
  };

  // Long-poll ingress shares the SAME streaming delivery (typing → placeholder → live edits → final) as the
  // webhook ingress, so a Telegram DM streams identically whether the bot runs via webhook or getUpdates.
  const dispatch = async (event: MessageEvent): Promise<void> => {
    const result: DeliveryResult = await deliverStreaming({ adapter, runner: options.runner, event, retry: options.retry ?? {} });
    if (result.delivered === false) {
      const error = new Error(result.deliveryError ?? "send_failed");
      reportDeliveryError(error, event);
      await sendIncompleteNotice(event);
    }
  };

  const concurrent = options.concurrentDispatch === true
    ? concurrentPollCycle({ fetch: doFetch, botToken: options.botToken, timeoutSec, sleep, deliver: dispatch, ...(options.onDispatchError !== undefined ? { onDispatchError: options.onDispatchError } : {}) })
    : undefined;

  const loop = async (): Promise<void> => {
    // One loop at a time: start() twice, or stop() then start() while the old loop is still in its last cycle,
    // must not leave two pollers fighting over getUpdates (Telegram answers the loser 409 Conflict).
    if (looping) { return; }
    looping = true;
    let offset = 0;
    try {
      while (running) {
        try {
          if (concurrent !== undefined) { await concurrent(); }
          else { offset = await pollTelegramOnce({ fetch: doFetch, botToken: options.botToken, offset, timeoutSec, ...(options.onDispatchError !== undefined ? { onDispatchError: options.onDispatchError } : {}) }, dispatch); }
          lastSuccessfulPollAt = Date.now();
          consecutiveFailures = 0;
        } catch {
          consecutiveFailures += 1;
          await sleep(backoffMs);
        }
      }
    } finally {
      looping = false;
    }
  };

  return {
    async start(): Promise<boolean> {
      try {
        const res = await doFetch(`https://api.telegram.org/bot${options.botToken}/getMe`, { signal: AbortSignal.timeout(10_000) });
        const json = (await res.json()) as { ok?: boolean };
        if (json.ok !== true) { return false; }
      } catch {
        return false;
      }
      running = true;
      void loop();
      return true;
    },
    stop(): void { running = false; },
    getStatus(): TelegramPollerStatus {
      return { running, consecutiveFailures, ...(lastSuccessfulPollAt !== undefined ? { lastSuccessfulPollAt } : {}) };
    }
  };
}

/** A caught error's message with the bot token replaced: a fetch error can quote the request URL, which carries it. */
function scrubToken(error: unknown, botToken: string): string {
  const message = error instanceof Error ? error.message : String(error);
  return botToken.length > 0 ? message.split(botToken).join("<bot-token>") : message;
}

/** How long a concurrent poller waits before asking again when a poll brought nothing new but deliveries are still running. */
const CONCURRENT_IDLE_MS = 1000;

/**
 * One poll cycle of the concurrent mode (`concurrentDispatch: true`). Each new update's delivery starts at once
 * and is not awaited, so a message from one sender does not wait for another sender's turn to finish, and the
 * runner's brain sees every queued message (so it can bound each sender's queue).
 *
 * DELIVERY GUARANTEE. Telegram confirms every update below the `offset` of a `getUpdates` call. This mode asks
 * with the offset held at the OLDEST update whose delivery has not settled, so no update is confirmed before
 * its delivery and every earlier one have settled. Updates Telegram returns again while they are in flight (or
 * settled above that oldest one) are skipped by update id, so within one process no update is delivered twice.
 * After a crash or restart Telegram re-sends every unconfirmed update: each unsettled one, and any later one that
 * settled after it, may run again. That is the same at-least-once the one-at-a-time mode gives, where a crash
 * re-sends the whole unfinished batch. A delivery that throws is reported through `onDispatchError` and not
 * fetched again (at-most-once for a throw, as in the one-at-a-time mode). While any delivery runs Telegram answers
 * at once with the unconfirmed updates, so a cycle that brought nothing new waits for a delivery to settle (or a
 * short pause) instead of asking again at once. Telegram returns at most 100 updates a call, counted from the oldest
 * unsettled one (settled or not), so with 100 updates at or after it a newer one is read only once that one settles.
 */
function concurrentPollCycle(deps: {
  readonly fetch: typeof fetch;
  readonly botToken: string;
  readonly timeoutSec: number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly deliver: (event: MessageEvent) => Promise<void>;
  readonly onDispatchError?: (event: MessageEvent, error: unknown) => void;
}): () => Promise<void> {
  const inFlight = new Map<number, Promise<void>>();
  const started = new Set<number>();
  let next = 0;
  return async () => {
    const offset = inFlight.size > 0 ? Math.min(...inFlight.keys()) : next;
    for (const id of started) { if (id < offset) { started.delete(id); } }
    const pollTimeoutSec = inFlight.size > 0 ? 0 : deps.timeoutSec;
    const url = `https://api.telegram.org/bot${deps.botToken}/getUpdates?offset=${offset}&timeout=${pollTimeoutSec}&allowed_updates=${JSON.stringify(TELEGRAM_ALLOWED_UPDATES)}`;
    const res = await deps.fetch(url, { signal: AbortSignal.timeout(telegramPollDeadlineMs(pollTimeoutSec)) });
    const json = (await res.json()) as { ok?: boolean; result?: readonly TelegramUpdate[]; error_code?: number; description?: string };
    if (json.ok !== true) {
      throw new Error(`telegram getUpdates failed${json.error_code !== undefined ? ` (${json.error_code})` : ""}: ${json.description ?? "ok is not true"}`);
    }
    let fresh = 0;
    for (const update of Array.isArray(json.result) ? json.result : []) {
      const id = update.update_id;
      if (id < offset || started.has(id)) { continue; }
      started.add(id);
      fresh += 1;
      next = Math.max(next, id + 1);
      const event = parseTelegramUpdate(update);
      if (event === undefined) { continue; } // nothing to deliver: settled at once
      const delivery = deps.deliver(event)
        .catch((error: unknown) => { try { deps.onDispatchError?.(event, error); } catch { /* a failing hook must not stall the queue */ } })
        .finally(() => { inFlight.delete(id); });
      inFlight.set(id, delivery);
    }
    if (fresh === 0 && inFlight.size > 0) {
      await Promise.race([...inFlight.values(), deps.sleep(CONCURRENT_IDLE_MS)]);
    }
  };
}
