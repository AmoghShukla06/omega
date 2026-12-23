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
import { deliverStreaming } from "../delivery.js";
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

/** Give a long poll a little longer than Telegram's server-side hold time to kill half-open sockets after sleep or network changes. */
function telegramPollTimeoutMs(timeoutSec: number): number {
  return Math.max(5_000, (timeoutSec + 5) * 1_000);
}

/** Fetch with a deadline whose timer is cleared when the request settles (important for a fast injected fetch in tests). */
async function fetchTelegramWithTimeout(doFetch: typeof fetch, url: string, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => { controller.abort(); }, timeoutMs);
  try {
    return await doFetch(url, { redirect: "error", signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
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
  const res = await fetchTelegramWithTimeout(deps.fetch, url, telegramPollTimeoutMs(deps.timeoutSec));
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

/** A user-visible lifecycle update from the Telegram long-poll connection. */
export type TelegramPollerStatus =
  | { readonly state: "connecting"; readonly attempt: number }
  | { readonly state: "connected" }
  | {
    readonly state: "reconnecting";
    readonly phase: "startup" | "poll";
    readonly error: string;
    readonly retryInMs: number;
    readonly retryAt: number;
    readonly failures: number;
  }
  | { readonly state: "failed"; readonly error: string };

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
  /** Number of bounded retries for a network failure while validating the token. Default 2; auth failures are not retried. */
  readonly startupRetries?: number;
  /** Do not report the same poll error more often than this interval. A changed cause is reported immediately. Default 10000. */
  readonly statusIntervalMs?: number;
  /** Injected sleep (tests pass immediate). Default: real setTimeout. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Called when a message's dispatch throws (the message is dropped, at-most-once), so the loss is observable. */
  readonly onDispatchError?: (event: MessageEvent, error: unknown) => void;
  /** Called for startup, connection, and reconnect diagnostics. A throwing callback is ignored. */
  readonly onStatus?: (status: TelegramPollerStatus) => void;
  /** Start each message's delivery without waiting for earlier ones (default false), so a slow turn does not hold later messages. An update is confirmed to Telegram only once its delivery and every earlier one have settled. */
  readonly concurrentDispatch?: boolean;
}

/** A long-polling Telegram ingress for local use, without a public webhook URL. */
export interface TelegramPoller {
  /** Validate the token (getMe) and start the background loop. Returns false on a bad token. */
  start(): Promise<boolean>;
  /** Stop polling and close the open `getUpdates` call. With `graceMs` (`concurrentDispatch` only), then wait that long for started deliveries, confirm the settled messages to Telegram and close the calls still open. Resolves with how many deliveries have not settled: Telegram sends those messages again. Without `concurrentDispatch`, `graceMs` changes nothing: the delivery being sent goes on, and this resolves with 0. */ stop(graceMs?: number): Promise<number>;
  /** With `concurrentDispatch`, for a process about to exit: close every call and release each message whose delivery has not settled, all before this returns. Telegram sends those messages again. */ abandon?(): void;
}

/**
 * The long-poll ingress for local dev (no public URL). Pulls updates, drives the SAME runner as the webhook
 * ingress, and delivers the reply through the Telegram adapter — so webhook and poll modes share one brain
 * and one delivery path.
 */
export function createTelegramPoller(options: TelegramPollerOptions): TelegramPoller {
  const doFetch = options.fetch ?? fetch, calls = createPollerCalls(doFetch);
  const timeoutSec = options.timeoutSec ?? 30;
  const backoffMs = Math.max(0, options.errorBackoffMs ?? 1000);
  const startupRetries = Math.max(0, Math.floor(options.startupRetries ?? 2));
  const statusIntervalMs = Math.max(0, options.statusIntervalMs ?? 10_000);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deliver = (event: MessageEvent, fetch: typeof doFetch) => deliverStreaming({ adapter: createTelegramAdapter({ botToken: options.botToken, fetch }), runner: options.runner, event });
  let running = false;
  let looping = false;
  let pollFailures = 0;
  let lastPollError: string | undefined;
  let lastPollReportAt = Number.NEGATIVE_INFINITY;

  const report = (status: TelegramPollerStatus): void => {
    try { options.onStatus?.(status); } catch { /* diagnostics must never stop the gateway */ }
  };
  const retryDelay = (failure: number): number => Math.min(backoffMs * 2 ** Math.max(0, failure - 1), 30_000);
  const reportPollFailure = (error: unknown): void => {
    pollFailures += 1;
    const message = scrubToken(error, options.botToken);
    const now = Date.now();
    if (message !== lastPollError || now - lastPollReportAt >= statusIntervalMs) {
      const retryInMs = backoffMs;
      report({ state: "reconnecting", phase: "poll", error: message, retryInMs, retryAt: now + retryInMs, failures: pollFailures });
      lastPollError = message;
      lastPollReportAt = now;
    }
  };
  const reportPollSuccess = (): void => {
    if (pollFailures > 0) {
      pollFailures = 0;
      lastPollError = undefined;
      lastPollReportAt = Number.NEGATIVE_INFINITY;
      report({ state: "connected" });
    }
  };

  // Long-poll ingress shares the SAME streaming delivery (typing → placeholder → live edits → final) as the
  // webhook ingress, so a Telegram DM streams identically whether the bot runs via webhook or getUpdates.
  const dispatch = async (event: MessageEvent): Promise<void> => {
    await calls.delivery((fetch) => deliver(event, fetch));
  };

  const concurrent = options.concurrentDispatch === true
    ? concurrentPollCycle({ fetch: calls.poll, confirm: doFetch, stopped: () => !running, botToken: options.botToken, timeoutSec, sleep, deliver: dispatch, release: (event) => options.runner.release?.(event), ...(options.onDispatchError !== undefined ? { onDispatchError: options.onDispatchError } : {}) })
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
          if (concurrent !== undefined) { await concurrent.cycle(); }
          else { offset = await pollTelegramOnce({ fetch: calls.poll, botToken: options.botToken, offset, timeoutSec, ...(options.onDispatchError !== undefined ? { onDispatchError: options.onDispatchError } : {}) }, dispatch); }
          reportPollSuccess();
        } catch (error) {
          if (!running) { break; } // stop() ends the open poll: that is no failure to report
          reportPollFailure(error);
          await sleep(backoffMs);
        }
      }
    } finally {
      looping = false;
    }
  };

  return {
    async start(): Promise<boolean> {
      report({ state: "connecting", attempt: 1 });
      let lastError = "telegram getMe failed";
      for (let attempt = 1; attempt <= startupRetries + 1; attempt += 1) {
        try {
          const res = await doFetch(`https://api.telegram.org/bot${options.botToken}/getMe`, { redirect: "error", signal: AbortSignal.timeout(5_000) });
          const json = (await res.json()) as { ok?: boolean; error_code?: number; description?: string };
          if (json.ok !== true) {
            const authError = `telegram getMe failed${json.error_code !== undefined ? ` (${json.error_code})` : ""}: ${json.description ?? "ok is not true"}`;
            report({ state: "failed", error: authError });
            return false;
          }
          running = true;
          report({ state: "connected" });
          void loop();
          return true;
        } catch (error) {
          lastError = scrubToken(error, options.botToken);
          if (attempt > startupRetries) { break; }
          const retryInMs = retryDelay(attempt);
          const now = Date.now();
          report({ state: "reconnecting", phase: "startup", error: lastError, retryInMs, retryAt: now + retryInMs, failures: attempt });
          await sleep(retryInMs);
          report({ state: "connecting", attempt: attempt + 1 });
        }
      }
      report({ state: "failed", error: lastError });
      return false;
    },
    abandon(): void { running = false; calls.closePoll(); if (concurrent !== undefined) { calls.closeDeliveries(); concurrent.releaseUndelivered(); } }, async stop(graceMs?: number): Promise<number> { running = false; calls.closePoll(); const unsettled = (await concurrent?.finish(graceMs)) ?? 0; if (graceMs !== undefined && concurrent !== undefined) { calls.closeDeliveries(); concurrent.releaseUndelivered(); } return unsettled; } // released only now: until its call is closed, a reply can still be accepted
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
 * re-sends the whole unfinished batch. With a `dedupeStore` in the runner (`omega gateway`), an update whose turn
 * had started runs again only if a stop with `graceMs` gave it up. A delivery that throws is reported through `onDispatchError` and not
 * fetched again (at-most-once for a throw, as in the one-at-a-time mode). While any delivery runs Telegram answers
 * at once with the unconfirmed updates, so a cycle that brought nothing new waits for a delivery to settle (or a
 * short pause) instead of asking again at once. Telegram returns at most 100 updates a call, counted from the oldest
 * unsettled one (settled or not), so with 100 updates at or after it a newer one is read only once that one settles.
 */
function concurrentPollCycle(deps: {
  readonly fetch: typeof fetch; readonly confirm: typeof fetch; readonly stopped: () => boolean;
  readonly botToken: string;
  readonly timeoutSec: number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly deliver: (event: MessageEvent) => Promise<void>; readonly release: (event: MessageEvent) => void;
  readonly onDispatchError?: (event: MessageEvent, error: unknown) => void;
}): { cycle(): Promise<void>; finish(graceMs?: number): Promise<number>; releaseUndelivered(): void } {
  const inFlight = new Map<number, Promise<void>>(), undelivered = new Map<number, MessageEvent>();
  const started = new Set<number>();
  let next = 0, confirmed = 0; const unconfirmed = (): number => inFlight.size > 0 ? Math.min(...inFlight.keys()) : next;
  const cycle = async (): Promise<void> => {
    const offset = unconfirmed();
    for (const id of started) { if (id < offset) { started.delete(id); } }
    const url = `https://api.telegram.org/bot${deps.botToken}/getUpdates?offset=${offset}&timeout=${inFlight.size > 0 ? 0 : deps.timeoutSec}&allowed_updates=${JSON.stringify(TELEGRAM_ALLOWED_UPDATES)}`;
    const res = await fetchTelegramWithTimeout(deps.fetch, url, telegramPollTimeoutMs(deps.timeoutSec));
    const json = (await res.json()) as { ok?: boolean; result?: readonly TelegramUpdate[]; error_code?: number; description?: string };
    if (json.ok !== true) {
      throw new Error(`telegram getUpdates failed${json.error_code !== undefined ? ` (${json.error_code})` : ""}: ${json.description ?? "ok is not true"}`);
    }
    confirmed = offset;
    if (deps.stopped()) return; // not started, so not confirmed: Telegram sends them again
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
        .finally(() => { inFlight.delete(id); undelivered.delete(id); });
      inFlight.set(id, delivery); undelivered.set(id, event);
    }
    if (fresh === 0 && inFlight.size > 0) {
      await Promise.race([...inFlight.values(), deps.sleep(CONCURRENT_IDLE_MS)]);
    }
  };
  const finish = async (graceMs?: number): Promise<number> => {
    if (graceMs === undefined) return inFlight.size;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.all(inFlight.values()), new Promise((resolve) => { timer = setTimeout(resolve, graceMs); })]);
    clearTimeout(timer);
    const offset = unconfirmed();
    if (offset > confirmed) {
      // Only the next getUpdates confirms a settled message. Without this last one, Telegram sends an answered message again.
      const url = `https://api.telegram.org/bot${deps.botToken}/getUpdates?offset=${offset}&limit=1&timeout=0&allowed_updates=${JSON.stringify(TELEGRAM_ALLOWED_UPDATES)}`;
      await deps.confirm(url, { signal: AbortSignal.timeout(CONFIRM_TIMEOUT_MS) }).then((res) => res.json()).catch(() => undefined);
    }
    return inFlight.size; // counted last: a reply can be accepted during that call
  };
  return { cycle, finish, releaseUndelivered: () => { for (const event of undelivered.values()) deps.release(event); } };
}

/** How long the last `getUpdates` of a stop may take. */
const CONFIRM_TIMEOUT_MS = 1000;

/** A poller's Bot API calls. An open call keeps the process alive, so a stop closes them. */
function createPollerCalls(base: typeof fetch) {
  let poll: AbortController | undefined;
  const deliveries = new Set<AbortController>();
  const closable = (controller: AbortController): typeof fetch => (input, init) =>
    base(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal });
  return {
    poll: ((input, init) => closable(poll = new AbortController())(input, init)) as typeof fetch,
    /** Runs one delivery with a `fetch` that `closeDeliveries` can end. */
    async delivery(run: (fetch: typeof base) => Promise<unknown>): Promise<void> {
      const controller = new AbortController();
      deliveries.add(controller);
      try { await run(closable(controller)); } finally { deliveries.delete(controller); }
    },
    closePoll: (): void => { poll?.abort(); },
    closeDeliveries: (): void => { for (const controller of deliveries) controller.abort(); }
  };
}
