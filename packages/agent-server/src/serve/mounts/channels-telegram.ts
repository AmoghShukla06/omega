import { setPresetDecision } from "../preset-decision.js";
import { createHash } from "node:crypto";
import { registerKnownSecretValuesSource, type ContentPart, type OmegaSpeechProvider } from "@omega/core";
import { createTelegramAdapter, formatChunks, parseTelegramUpdate, telegramPlainText, verifyTelegramSecretToken, type MessageEvent, type OutboundFile } from "@omega/gateway";
import { findOperation } from "@omega/studio-protocol";
import { StudioClient } from "@omega/studio-protocol/client";
import type { StudioRunView } from "@omega/studio-protocol";
import { decideServeRequest, serveActionOf, serveThreadScopeOf, serveThreadStampOf, type ServeAuthHandlers } from "../auth/actions.js";
import type { ServeUpstream } from "../proxy.js";
import type { ServeMount } from "./types.js";
import { channelRunFailure, channelRunText, deliverIncomplete, dropReplyPreview, finishOwedPreviewDelete, markedIncomplete, readReplyPreview, recordReplyPreview, replyChunks, sendFinalOverPreview, sendReplyChunks, type IncompleteReason } from "./channel-send.js";
import { bucketFor, startCue, type CueTicker, type TokenBucketSpec } from "./channel-cue.js";
import { openReplyPreview, type ReplyPreview } from "./channel-stream.js";
import { ChannelInbox, replyProgressKey, type ChannelInboxItem } from "./channel-inbox.js";
import { recoverChannelRun } from "./channel-run-recovery.js";
import { isReservedCredentialEnvName } from "./channel-credential-env.js";
import { createChannelStopHold } from "./channel-stop-hold.js";
import { markChannelRunBody } from "./channel-run-body.js";
import { MEDIA_REFUSAL, MediaRefusal, buildMediaParts, guardedFetch, mediaLimits, readCapped, readJson, type ChannelMediaOptions, type MediaFields, type MediaRef } from "./channel-media.js";
import { ChannelSpeechRefusal, transcribeAudioParts } from "../../channels/channel-speech.js";
import { createTelegramApprovals } from "./channels-telegram-approvals.js";
import { createChannelRedrive } from "./channel-redrive.js";
import { channelCancelledText, channelRunControl, createChannelRunControl, type ChannelRunControlSource } from "./channel-run-control.js";

/** A decoded update; one with attachments also carries their identifiers and caption (never bytes), which the inbox persists. */
type TelegramEvent = MessageEvent & Partial<MediaFields> & { readonly senderAbsent?: true; readonly senderChat?: true };

/** Trusted host-only configuration, not a project manifest field. Credentials are environment references only. */
export interface TelegramChannelConfig {
  /** Stable deployment identity; retained across restarts and credential rotation. */
  readonly deploymentId: string;
  /** Deployed Studio entry and exact POST /channels/telegram/<entryId> route. */
  readonly entryId: string;
  /** Canonical decimal chat IDs (negative for groups); an empty list admits nobody, including DMs. */
  readonly allowedChats: readonly string[];
  /**
   * Canonical positive decimal Telegram user ids who may start runs in the allowed chats. Omitted: every member of an allowed
   * chat. When set, a message from anyone else, or with no sender (a channel post), gets 403; an empty list admits nobody.
   */
  readonly allowedUsers?: readonly string[];
  readonly botTokenRef: { readonly env: string };
  /** The setWebhook secret_token, 16–256 characters from Telegram's A-Z, a-z, 0-9, underscore and hyphen alphabet. */
  readonly secretTokenRef: { readonly env: string };
  /**
   * Show Telegram's typing action while a run works: at run start, then whenever 2.5 seconds pass with no other visible change
   * (Telegram shows it for 5 seconds or less, and chat actions do not count against its message limits), for at most 2 minutes.
   * Defaults to true; `false` turns it off.
   */
  readonly indicators?: boolean;
  /**
   * How the agent's Markdown reply is sent. `"markdown"` (the default) converts it to Telegram's HTML style
   * (`parse_mode: "HTML"`), chunking the Markdown before it is converted so no tag is cut; a chunk Telegram cannot parse
   * is sent once more as plain text. `"plain"` sends the reply text as it is. Failed or cancelled run endings go out in plain
   * text, including on replay. Matching legacy text-only replies replay in plain text and skip chunks recorded as sent. A bare
   * count of one with no preview is treated as complete. Marked agent replies follow `format`, even if they quote an old ending.
   */
  readonly format?: "markdown" | "plain";
  /**
   * Telegram numeric user ids (decimal strings) who may Approve or Reject a run's pending approval from the chat. Omitted: only
   * the user whose message started the run. An empty list denies every decision there; Studio can still decide.
   */
  readonly approvers?: readonly string[];
  /**
   * Show the reply while the run works. A private chat gets a silent draft (`sendMessageDraft`) and a separate final reply.
   * In groups the preview can become the first part of the final reply. If an accepted message replaces the preview of a
   * reply that stopped early, recovery can retry the deletion alone. Defaults to true; `false` sends the final reply only.
   */
  readonly streaming?: boolean;
}
interface TelegramChannelOptions {
  readonly upstream: ServeUpstream & { readonly token: string };
  readonly auth?: ServeAuthHandlers;
  readonly draining: () => boolean;
  /**
   * Studio's reversible deployment stop. While it answers true, fresh updates get 503 before admission: the delivery stays
   * unacknowledged and eligible for Telegram's own limited webhook retries, and a retry that arrives after resume is
   * admitted. Nothing is persisted and there is no internal retry. The mount stays open.
   */
  readonly stopped?: () => boolean;
  /**
   * Studio's deployment stop as a control source. With it a new message while stopped is admitted, held and answered once (the update
   * gets 200), each applied stop posts once in the chats with work, and a resume posts once and runs what was held.
   */
  readonly control?: ChannelRunControlSource;
  readonly inbox?: ChannelInbox;
  /** Trusted Bot API transport override for offline fixtures; Studio still uses its private loopback. */
  readonly fetch?: typeof fetch;
  /** Lower the inbound media limits (10 MiB per item, 4 items per message, 30 s per download); a higher value is ignored. */
  readonly media?: ChannelMediaOptions;
  /** Host-held speech-to-text for inbound audio parts; when absent, audio goes to the model unchanged. */
  readonly channelSpeechProvider?: Pick<OmegaSpeechProvider, "transcribe">;
}
const fault = () => new Error("Telegram channel operation failed");
// Match only the fixed replies written before the inbox recorded the reply kind, not arbitrary text after a label.
const LEGACY_ENDINGS = [
  ["Stopped", "I couldn't finish this. Send your message again the same way to retry. If it fails again, try rewording it."],
  ["Stopped", "I couldn't finish this, so nothing was attached. Send your message again the same way to retry. If it fails again, try rewording it."],
  ["Cancelled", "This was stopped before it finished. Send your message again the same way to run it."],
  ["Cancelled", "This was stopped before it finished, so nothing was attached. Send your message again the same way to run it."],
] as const;
const isLegacyEnding = (reply: string) => LEGACY_ENDINGS.some(([label, fixed]) => reply === fixed || reply.endsWith(`\n\n${label}: ${fixed}`));
/**
 * The update kinds this mount needs from Telegram: pass them as setWebhook's `allowed_updates`. Approval buttons arrive as
 * `callback_query`; Telegram keeps a previous `allowed_updates` when a later setWebhook omits it.
 */
export const TELEGRAM_APPROVALS_ALLOWED_UPDATES: readonly string[] = Object.freeze(["message", "callback_query"]);
// A continuation after a landed decision retries with backoff (250 ms doubling, at most 60 s) and then waits for a restart.
const RETRY_LIMIT = 10;
// Core's own-fields helper is internal, not a package export. Use the existing memories-mount
// own-data-field convention here rather than importing sibling source or widening Core's public API.
function ownField<T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined;
function ownField(value: unknown, key: PropertyKey): unknown;
function ownField(value: unknown, key: PropertyKey): unknown {
  if (value === null || typeof value !== "object") return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}
const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);
// Telegram system accounts: 777000 (service notifications / linked channel forwards), 1087968824 (GroupAnonymousBot) and 136817688 (Channel_Bot).
const TELEGRAM_SYSTEM_ACCOUNTS: ReadonlySet<string> = new Set(["777000", "1087968824", "136817688"]);


/** Resolve and register host-held credentials before the project worker starts; rotation requires a restart. */
export function resolveTelegramChannel(config: TelegramChannelConfig, env: NodeJS.ProcessEnv) {
  const deploymentId = ownField(config, "deploymentId"), entryId = ownField(config, "entryId"), allowedChats = ownField(config, "allowedChats");
  const botRef = ownField(ownField(config, "botTokenRef"), "env"), secretRef = ownField(ownField(config, "secretTokenRef"), "env");
  if (typeof deploymentId !== "string" || !deploymentId || typeof entryId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(entryId) ||
    !Array.isArray(allowedChats) || !allowedChats.every(id => typeof id === "string" && /^-?[1-9][0-9]*$/.test(id) && Number.isSafeInteger(Number(id))) ||
    typeof botRef !== "string" || !botRef || typeof secretRef !== "string" || !secretRef ||
    isReservedCredentialEnvName(botRef) || isReservedCredentialEnvName(secretRef)) throw fault();
  const allowedUsers = Object.hasOwn(config, "allowedUsers") ? ownField(config, "allowedUsers") : undefined;
  if (allowedUsers !== undefined && (!Array.isArray(allowedUsers) || !allowedUsers.every(id => typeof id === "string" && /^[1-9][0-9]*$/.test(id) && Number.isSafeInteger(Number(id))))) throw fault();
  const approvers = Object.hasOwn(config, "approvers") ? ownField(config, "approvers") : undefined;
  if (approvers !== undefined && (!Array.isArray(approvers) || !approvers.every(id => typeof id === "string" && /^[1-9][0-9]*$/.test(id) && Number.isSafeInteger(Number(id))))) throw fault();
  const botToken = ownField(env, botRef), secretToken = ownField(env, secretRef);
  if (typeof botToken !== "string" || botToken.length < 16 || !/^[1-9][0-9]*:[A-Za-z0-9_-]+$/.test(botToken) ||
    typeof secretToken !== "string" || !/^[A-Za-z0-9_-]{16,256}$/.test(secretToken)) throw fault();
  const format = ownField(config, "format");
  if (format !== undefined && format !== "markdown" && format !== "plain") throw fault();
  // Telegram's numeric bot id survives token rotation; never persist or hash the secret suffix as identity.
  const botId = botToken.slice(0, botToken.indexOf(":"));
  const resolved: TelegramChannelConfig = { deploymentId, entryId, allowedChats: [...allowedChats],
    ...(allowedUsers === undefined ? {} : { allowedUsers: [...allowedUsers as string[]] }), botTokenRef: { env: botRef }, secretTokenRef: { env: secretRef },
    // Only an own `false` turns the indicator off; anything else keeps the default.
    ...(ownField(config, "indicators") === false ? { indicators: false } : {}), ...(format === "plain" ? { format } : {}),
    ...(approvers === undefined ? {} : { approvers: [...approvers as string[]] }),
    // Only an own `false` turns streamed replies off.
    ...(ownField(config, "streaming") === false ? { streaming: false } : {}) };
  // Keep held values registered across close/rotation, just like the other channel mounts.
  registerKnownSecretValuesSource(() => [botToken, secretToken]);
  const mount = (options: TelegramChannelOptions) => telegramMount(resolved, botId, botToken, secretToken, options);
  // The exact names resolved above, so the worker env scrub never rereads a caller-owned reference.
  return Object.assign(mount, { credentialEnvNames: Object.freeze([botRef, secretRef]) as readonly string[] });
}
/** Construct a webhook mount; without a supplied durable inbox, deduplication is process-local only. */
export function createTelegramChannelMount(config: TelegramChannelConfig, options: TelegramChannelOptions & { readonly env?: NodeJS.ProcessEnv }) {
  return resolveTelegramChannel(config, ownField(options, "env") ?? process.env)(options);
}

/** The attachments of a message, in a fixed order; a malformed identifier becomes a refused (unsupported) item. */
function mediaOf(message: unknown): MediaRef[] {
  const refs: MediaRef[] = [];
  const id = (value: unknown) => { const file = ownField(value, "file_id"); return typeof file === "string" && file.length > 0 && file.length <= 256 ? file : undefined; };
  const size = (value: unknown) => { const bytes = ownField(value, "file_size"); return integer(bytes) && bytes >= 0 ? bytes : undefined; };
  const text = (value: unknown, key: string) => { const field = ownField(value, key); return typeof field === "string" ? field : undefined; };
  const add = (item: unknown, fallback: string | undefined) => {
    const file = id(item);
    if (file === undefined) { refs.push({ id: "", unsupported: true }); return; }
    const mimeType = text(item, "mime_type") ?? fallback, filename = text(item, "file_name"), bytes = size(item);
    refs.push({ id: file, ...(mimeType === undefined ? {} : { mimeType }), ...(filename === undefined ? {} : { filename }), ...(bytes === undefined ? {} : { size: bytes }) });
  };
  const photo = ownField(message, "photo");
  if (photo !== undefined) {
    // The largest size: most pixels, then declared bytes, then the last (Telegram lists sizes ascending).
    const sizes = Array.isArray(photo) ? Array.from({ length: photo.length }, (_, index) => ownField(photo, String(index))) : [];
    const area = (item: unknown) => { const w = ownField(item, "width"), h = ownField(item, "height"); return integer(w) && integer(h) ? w * h : 0; };
    let best: unknown;
    for (const item of sizes) if (best === undefined || area(item) >= area(best)) best = item;
    add(best, "image/jpeg");
  }
  if (ownField(message, "document") !== undefined) add(ownField(message, "document"), undefined);
  if (ownField(message, "voice") !== undefined) add(ownField(message, "voice"), "audio/ogg");
  if (ownField(message, "audio") !== undefined) add(ownField(message, "audio"), "audio/mpeg");
  for (const kind of ["video", "video_note", "animation"]) if (ownField(message, kind) !== undefined) refs.push({ id: id(ownField(message, kind)) ?? "", unsupported: true });
  return refs;
}

/** Validate identities with own-field reads, then reuse the gateway's message mapping on explicit data only. */
function decode(raw: string): { eventId: string; event: TelegramEvent | undefined } {
  const update: unknown = JSON.parse(raw), updateId = ownField(update, "update_id"), message = ownField(update, "message");
  if (!integer(updateId) || updateId < 0) throw fault();
  const body = ownField(message, "text"), captionField = ownField(message, "caption");
  const media = mediaOf(message), text = typeof body === "string" ? body : "";
  if (media.length === 0 && !text) return { eventId: String(updateId), event: undefined };
  const messageId = ownField(message, "message_id"), chat = ownField(message, "chat"), chatId = ownField(chat, "id"), chatType = ownField(chat, "type");
  const topic = ownField(message, "message_thread_id"), from = ownField(message, "from"), userId = ownField(from, "id");
  const hasSenderChat = ownField(message, "sender_chat") !== undefined;
  if (!integer(messageId) || messageId <= 0 || !integer(chatId) || chatId === 0 ||
    !["private", "group", "supergroup", "channel"].includes(String(chatType)) ||
    (topic !== undefined && (!integer(topic) || topic <= 0)) || (from !== undefined && (!integer(userId) || userId <= 0))) throw fault();
  const caption = media.length === 0 ? "" : text || (typeof captionField === "string" ? captionField : "");
  // The legacy gateway decoder uses ordinary optional-property reads. Null-prototype input keeps absent
  // sender names/topics absent while sharing its DM/group mapping; no untrusted envelope is persisted.
  const normalized = Object.assign(Object.create(null) as object, { message_id: messageId, chat: { id: chatId, type: String(chatType) }, text: caption || text || "media" },
    from === undefined ? {} : { from: Object.assign(Object.create(null) as object, { id: userId as number }) },
    topic === undefined ? {} : { message_thread_id: topic as number });
  const event = parseTelegramUpdate({ update_id: updateId, message: normalized });
  if (event === undefined) return { eventId: String(updateId), event };
  const decoded: TelegramEvent = media.length === 0 ? event : { ...event, text: caption, media, caption };
  const flagged: TelegramEvent = from === undefined || hasSenderChat
    ? { ...decoded, ...(from === undefined ? { senderAbsent: true as const } : {}), ...(hasSenderChat ? { senderChat: true as const } : {}) }
    : decoded;
  return { eventId: String(updateId), event: flagged };
}

function telegramMount(config: TelegramChannelConfig, botId: string, botToken: string, secretToken: string, options: TelegramChannelOptions) {
  const inbox = ownField(options, "inbox") ?? new ChannelInbox();
  const installation = createHash("sha256").update(JSON.stringify([config.deploymentId, "telegram", config.entryId, botId])).digest("hex");
  const active = new Set<string>(), retries = new Map<string, number>(), timers = new Set<NodeJS.Timeout>(), jobs = new Set<Promise<void>>(), queues = new Map<string, Promise<void>>(), closing = new AbortController();
  let stopping = false;
  // Without allowedUsers every member of an allowed chat is admitted; with it, only a listed sender.
  const userAllowed = (event: MessageEvent) => { const users = ownField(config, "allowedUsers"); return users === undefined || users.includes(event.source.userId); };
  // A call's own deadline (a typing call's 5 seconds) replaces the 60-second default; close aborts every call.
  const transport: typeof fetch = (url, init) => (ownField(options, "fetch") ?? fetch)(url, {
    ...init, redirect: "error", signal: AbortSignal.any([closing.signal, (init === undefined ? undefined : ownField(init, "signal")) ?? AbortSignal.timeout(60_000)])
  });
  const adapter = createTelegramAdapter({ botToken, ...(config.format === "plain" ? { format: "plain" as const } : {}), fetch: transport });
  // Previews, drafts and the endings built from them are plain text: no parse_mode, so a preview that holds `<` or `&` shows as typed.
  // The final reply goes through `adapter`, which converts it with the configured format and re-sends a refused chunk as plain text.
  const plainAdapter = config.format === "plain" ? adapter : createTelegramAdapter({ botToken, format: "plain", fetch: transport });
  const clientFor = (principal: string) => new StudioClient({
    baseUrl: `http://${options.upstream.host.includes(":") ? `[${options.upstream.host}]` : options.upstream.host}:${options.upstream.port}`, token: options.upstream.token,
    fetch: async (url, init) => {
      const method = (init === undefined ? undefined : ownField(init, "method")) ?? "GET", pathname = new URL(String(url)).pathname;
      const operation = findOperation(method.toLowerCase(), pathname), action = operation && serveActionOf(operation.operationId);
      if (!operation || !action) throw fault();
      // Join owns an admitted run until completion or shutdown, and the preview stream until its reader closes it (its own
      // signal rides along); only other calls have a transport deadline.
      const streaming = operation.operationId === "streamRun", initSignal = init === undefined ? undefined : ownField(init, "signal");
      const signal = operation.operationId === "joinRun" ? closing.signal : streaming ? AbortSignal.any([closing.signal, ...(initSignal ? [initSignal] : [])])
        : AbortSignal.any([closing.signal, AbortSignal.timeout(60_000)]);
      signal.throwIfAborted(); let onAbort!: () => void;
      try {
        const decision = await Promise.race([decideServeRequest(ownField(options, "auth") ?? {}, { ...action, operationId: operation.operationId, method, pathname,
          principal: { kind: "channel", id: `channel:telegram:${principal}` } }),
          new Promise<never>((_resolve, reject) => { onAbort = () => reject(fault()); signal.addEventListener("abort", onAbort, { once: true }); })]);
        signal.throwIfAborted();
        // This client only serves admitted work. Drain/stop gates ingress, not its remaining grace period.
        // A denied preview stream is a refusal the reader does not retry; every other denial ends the call.
        if (!decision.allow) { if (streaming) return new Response(null, { status: 403 }); throw fault(); }
        const stamp = serveThreadStampOf(operation.operationId, decision), scope = serveThreadScopeOf(operation.operationId, decision);
        if (stamp === null || scope === null) throw fault();
        const headers = new Headers(init === undefined ? undefined : ownField(init, "headers"));
        if (stamp !== undefined) headers.set("x-omega-thread-stamp", JSON.stringify(stamp));
        if (scope !== undefined) headers.set("x-omega-thread-scope", JSON.stringify(scope));
        markChannelRunBody(headers, operation.operationId);
        // A run this channel starts carries its actor's decision on the one assistant it uses (preset-decision.ts).
        const decide = options.upstream.presetDecision;
        await setPresetDecision(headers, decide === undefined ? undefined : (verb, path, sent) =>
          decide(options.auth, { kind: "channel", id: `channel:telegram:${principal}` }, verb, path, sent), method, pathname, init === undefined ? undefined : ownField(init, "body"));
        return await fetch(url, { ...init, headers, redirect: "error", signal });
      } finally { signal.removeEventListener("abort", onAbort); }
    }
  });
  const limits = mediaLimits(ownField(options, "media")), mediaFetch = guardedFetch(ownField(options, "fetch") ?? fetch, closing.signal, limits.timeoutMs);
  // Bot API host only; the token rides in the URL as the Bot API requires and no response text ever leaves this function.
  const download = async (ref: MediaRef, maxBytes: number) => {
    const info = await readJson(await mediaFetch(`https://api.telegram.org/bot${botToken}/getFile`,
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ file_id: ref.id }) }));
    const result = ownField(info, "result"), path = ownField(result, "file_path"), bytes = ownField(result, "file_size");
    if (ownField(info, "ok") !== true || typeof path !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9_./-]{0,255}$/.test(path) || path.split("/").includes("..") ||
      (integer(bytes) && bytes > maxBytes)) throw new MediaRefusal();
    const response = await mediaFetch(`https://api.telegram.org/file/bot${botToken}/${path}`, { method: "GET" });
    return { bytes: await readCapped(response, maxBytes), contentType: response.headers.get("content-type") ?? undefined };
  };
  // Every message call of a chat (draft, send, edit, delete) takes a token from that chat's bucket, shared by all replies in it:
  // a private chat bursts 2 and refills 1 a second (Telegram: about one message a second in a chat), a group bursts 3 and refills
  // one per 3 seconds (20 messages a minute in a group). Chat actions such as typing are not messages and bypass it.
  // https://core.telegram.org/bots/faq#my-bot-is-hitting-limits-how-do-i-avoid-this
  const bucketSpec = (event: TelegramEvent): TokenBucketSpec => event.source.chatType === "dm" ? { capacity: 2, refillPerSec: 1 } : { capacity: 3, refillPerSec: 1 / 3 };
  // A preview call (`also`: it gives way when the run ends) in a group leaves one token in the bucket (a private chat refills faster than drafts go), so retries after a throttle never starve the final.
  const paced = async <T>(event: TelegramEvent, call: () => Promise<T>, also?: AbortSignal): Promise<T> => {
    await bucketFor(`telegram:${event.source.chatId}`, bucketSpec(event)).take(also === undefined ? closing.signal : AbortSignal.any([closing.signal, also]), also === undefined || event.source.chatType === "dm" ? 0 : 1);
    return call();
  };
  // `silent` sends without an alert (https://core.telegram.org/bots/api#sendmessage): used for a message that goes out beside a live
  // draft the user was already alerted to, so one reply alerts once.
  const replyTo = (event: TelegramEvent, text: string, silent = false, plain = false) => {
    const topic = ownField(event.source, "threadId");
    return paced(event, () => (plain ? plainAdapter : adapter).send(event.source.chatId, text, ownField(event, "messageId"), silent || topic !== undefined ? { ...(silent ? { silent: true } : {}), ...(topic === undefined ? {} : { threadId: topic }) } : undefined));
  };
  // A file of the final reply, in the reply's topic and paced like every other message call of the chat. A `plain` caption goes
  // with no parse mode, as the text of a plain reply does, so no markup in it renders.
  const fileTo = (event: TelegramEvent, file: OutboundFile, silent = false, caption?: string, plain = false) => {
    const topic = ownField(event.source, "threadId");
    return paced(event, () => (plain ? plainAdapter : adapter).sendFile!(event.source.chatId, file, ownField(event, "messageId"), silent || topic !== undefined || caption !== undefined
      ? { ...(silent ? { silent: true } : {}), ...(topic === undefined ? {} : { threadId: topic }), ...(caption === undefined ? {} : { caption }) } : undefined));
  };
  const deletePreview = (event: TelegramEvent, id: string) => paced(event, () => adapter.delete!(event.source.chatId, id));
  // For empty output, keep what the user saw and add an incomplete line. A failed or cancelled run's ending instead replaces
  // the shown text. After a replacement send, the admission is left pending if the original preview still needs cleanup.
  const endIncomplete = async (item: ChannelInboxItem<TelegramEvent>, reason: IncompleteReason, shown: string | undefined, fixed?: string) => {
    const event = item.payload;
    const marked = fixed ?? (shown === undefined || shown === "" ? undefined : markedIncomplete(shown, reason, adapter.maxMessageLength, true));
    // Store the same text as the live edit or replacement send, with no extra chunk on replay.
    if (fixed !== undefined) inbox.recordOutput(item, fixed, { ending: true });
    if (event.source.chatType === "dm" && shown !== undefined && shown !== "" && marked !== undefined) {
      // A private chat showed drafts, which nothing edits: the final message replaces them.
      await sendReplyChunks({ inbox, item, signal: closing.signal, fail: fault, platform: "Telegram", chunks: [marked], send: text => replyTo(event, text, false, true) });
      dropReplyPreview(inbox, item);
      settle(item); return;
    }
    // A message beside a live draft goes out silent: the draft already alerted the user, so one reply alerts once. The edit of the
    // draft is tried once even after an earlier refusal; when it fails the same text goes out as one new silent message and the
    // draft is deleted after it.
    const draft = readReplyPreview(inbox, item) !== undefined;
    const told = await deliverIncomplete({ inbox, item, signal: closing.signal, reason, shown, fixed, replace: fixed !== undefined, maxLength: adapter.maxMessageLength,
      edit: (preview, text) => paced(event, () => plainAdapter.edit!(event.source.chatId, preview.id, text)), send: text => replyTo(event, text, draft, true),
      remove: preview => deletePreview(event, preview.id), retainFailedRemoval: true });
    if (!told) throw fault(); // the admission stays for a retry
    settle(item);
  };
  // One reply per run: any other admission that reached the same run is settled by it, never answered again.
  const settle = (item: ChannelInboxItem<TelegramEvent>) => {
    inbox.deliver(item); active.delete(item.eventId);
    const runId = inbox.get(item)?.runId;
    for (const other of runId === undefined ? [] : inbox.pending<TelegramEvent>("telegram", installation)) {
      if (other.runId === runId && other.eventId !== item.eventId) { inbox.deliver(other); active.delete(other.eventId); }
    }
  };
  const deliver = async (item: ChannelInboxItem<TelegramEvent>, output: unknown, notice = false, shown?: string) => {
    const reply = notice ? inbox.recordNotice(item, String(output)) : inbox.recordOutput(item, output, { ending: false }), event = item.payload;
    // Empty successful output is not a valid Telegram sendMessage payload: it ends like a reply that stopped early, unless the
    // reply carries files, which go out on their own.
    if (!notice && reply === "" && inbox.outputFiles(item).length === 0) { await endIncomplete(item, "empty", shown); return; }
    // Both recorded and legacy text-only endings go as the live end did, with no parse mode.
    const recorded = inbox.get(item), ending = ownField(recorded, "ending") === true;
    const legacyEnding = !notice && !ending && ownField(recorded, "agentOutput") !== true && isLegacyEnding(reply) && inbox.outputFiles(item).length === 0;
    const draft = !notice && readReplyPreview(inbox, item) !== undefined;
    // A bounded legacy ending wrote "1" and dropped its preview. A group reply in flight retains the preview as its chunks go out.
    if (legacyEnding && !draft && inbox.getCursor(item.channel, replyProgressKey(item)) === "1") { settle(item); return; }
    const plain = !notice && (ending || legacyEnding);
    const chunks = replyChunks(reply, text => formatChunks(text, adapter.maxMessageLength, plain ? undefined : adapter.formatMessage?.bind(adapter)));
    // A notice goes out as a plain final: no stream and no preview.
    // The caption layout (one file with a short text as its caption, a refusal carried into the next file's caption) counts the
    // caption as Telegram does, after formatting.
    const captions = { platform: "Telegram", captionMaxLength: adapter.captionMaxLength, measureCaption: (chunk: string) => (plain ? chunk : telegramPlainText(chunk)).length } as const;
    if (notice) { await sendReplyChunks({ inbox, item, ...captions, signal: closing.signal, fail: fault, chunks, send: text => replyTo(event, text), sendFile: (file, extra) => fileTo(event, file, false, extra.caption) }); settle(item); return; }
    // A group draft already alerted the user, so everything after it goes out silent: the draft becomes the first chunk through one
    // edit, or (when the edit fails) stays until the final is sent as a new silent message and is then deleted.
    let delivered = false;
    await sendFinalOverPreview({ inbox, item, ...captions, signal: closing.signal, fail: fault, chunks,
      edit: (preview, text) => paced(event, () => (plain ? plainAdapter : adapter).edit!(event.source.chatId, preview.id, text)),
      remove: preview => deletePreview(event, preview.id),
      // A draft that already shows the whole first chunk needs no edit (Telegram refuses an edit that changes nothing).
      unchanged: shown,
      // One alert per reply, including a legacy tail whose first chunk went out before recovery.
      send: async (text, index) => { const sent = await replyTo(event, text, draft || delivered || (legacyEnding && index > 0), plain); if (sent.success === true) delivered = true; return sent; },
      sendFile: async (file, extra) => { const sent = await fileTo(event, file, draft || delivered, extra.caption, plain); if (sent.success === true) delivered = true; return sent; } });
    settle(item);
  };
  // The working cues of the replies in progress, so a close can show one more before the mount goes down.
  const working = new Set<() => Promise<unknown>>();
  const sleep = (ms: number) => new Promise<void>(resolve => { const timer = setTimeout(resolve, ms); timer.unref(); });
  // Every Telegram draft lives 30 seconds; one sent again with the same text keeps it, so a quiet reply refreshes it every 20.
  const DRAFT_REFRESH_MS = 20_000;
  const THINKING = "Thinking…";
  // Telegram's limits (core.telegram.org/bots/faq, "My bot is hitting limits"): "In a single chat, avoid sending more than one
  // message per second" and "In a group, bots are not be able to send more than 20 messages per minute". A private chat shows
  // `sendMessageDraft` every 1.2 seconds (core.telegram.org/bots/api#sendmessagedraft); a group edits one message every 3.5
  // seconds (17 a minute, under 20). The engine's timer ticks every 100 ms so these periods are kept to the tick.
  const TYPING_RENEW_MS = 4_000;
  const PRIVATE_INTERVAL_MS = 1_200, GROUP_INTERVAL_MS = 3_500, ENGINE_TICK_MS = 100;
  /**
   * Everything a working reply shows before its final: the typing cue (every 2.5 s without another change; in a group also 1.5 s
   * after each accepted edit, so the screen changes at least every 2 s while text flows), a "Thinking…" draft in a private chat,
   * and the reply so far as drafts (private) or as one message edited in place (group). Best effort and never awaited by the run:
   * a failing typing call is one fixed line and ends the cue; no message text, token or platform error is kept.
   */
  const beginWork = (event: TelegramEvent, item: ChannelInboxItem<TelegramEvent>) => {
    const chatId = event.source.chatId, topic = ownField(event.source, "threadId"), dm = event.source.chatType === "dm", isChannel = event.source.chatType === "channel";
    const threadOptions = topic === undefined ? undefined : { threadId: topic };
    const typingNow = async (): Promise<boolean> => (await adapter.typing?.(chatId, threadOptions)) === true;
    const cueOn = ownField(config, "indicators") !== false && !isChannel; // Telegram refuses chat actions in channels
    let firstCue!: () => void;
    const firstCueDone = cueOn ? new Promise<void>(resolve => { firstCue = resolve; }) : Promise.resolve();
    let cue: CueTicker | undefined;
    if (cueOn) {
      // Typing shows about 5 s: it is sent again at most 4.0 s after the last one, also while drafts or edits flow.
      cue = startCue({ ...(dm ? {} : { afterText: 1_500 }), renewEvery: TYPING_RENEW_MS, signal: closing.signal, send: async () => {
        try {
          if (stopping || options.draining() || ownField(options, "stopped")?.() === true) return false;
          if (await typingNow()) return true;
          if (!closing.signal.aborted) process.stderr.write("omega serve: Telegram typing indicator failed\n");
          return false;
        } finally { firstCue(); }
      } });
      working.add(typingNow);
    }
    // A text call goes after the first cue (a resumed reply shows its cue before any text), but never waits for a stuck cue.
    const cueFirst = async () => { let timer: ReturnType<typeof setTimeout> | undefined; await Promise.race([firstCueDone, new Promise<void>(resolve => { timer = setTimeout(resolve, 300); })]); clearTimeout(timer); };
    // A preview call still waiting for a token when the run ends gives way: the final takes the first token that is free.
    const ended = new AbortController();
    const ifRunning = async <T,>(work: () => Promise<T>): Promise<T | undefined> => { try { return await work(); } catch (error) { if (ended.signal.aborted && !closing.signal.aborted) return undefined; throw error; } };
    let done = false, refreshTimer: ReturnType<typeof setTimeout> | undefined, waiting = false, calls = 0, draftsOff = false, lastDraft = "";
    const idle = ownField(config, "streaming") === false || isChannel || (dm ? adapter.draft === undefined : adapter.edit === undefined);
    // A private reply's draft id is stable for the reply (the same id animates one draft) and never 0.
    const draftId = (createHash("sha256").update(JSON.stringify([installation, item.eventId])).digest().readUInt32BE(0) & 0x7fffffff) || 1;
    const sendDraft = async (text: string) => {
      await cueFirst(); calls += 1;
      try {
        const result = await paced(event, () => adapter.draft!(chatId, draftId, text, threadOptions), ended.signal);
        if (result.success === true) { lastDraft = text; cue?.change("text"); armRefresh(); }
        else if (!(result.retryable === true && result.retryAfterMs !== undefined)) draftsOff = true;
        return result;
      } finally { calls -= 1; }
    };
    const armRefresh = () => {
      if (refreshTimer !== undefined) clearTimeout(refreshTimer);
      refreshTimer = undefined;
      if (done || draftsOff) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined;
        if (done || draftsOff || stopping || options.draining() || ownField(options, "stopped")?.() === true) return;
        if (waiting || calls > 0) { armRefresh(); return; }
        void sendDraft(lastDraft).then(result => { if (result.success !== true) armRefresh(); }, () => armRefresh());
      }, DRAFT_REFRESH_MS);
      refreshTimer.unref();
    };
    if (!idle && dm) void sendDraft(THINKING).catch(() => undefined);
    const stop = () => { done = true; ended.abort(); cue?.stop(); working.delete(typingNow); if (refreshTimer !== undefined) clearTimeout(refreshTimer); refreshTimer = undefined; };
    const open = (client: StudioClient, runId: string): ReplyPreview => {
      const unused: ReplyPreview = { shownId: () => undefined, mode: () => undefined, shown: () => "", refused: () => false, finish: async () => {} };
      if (idle) return unused;
      if (dm) {
        // Drafts are never edited or deleted and nothing is recorded for them: the final is the one alerting sendMessage at run end.
        // A refused draft stops drafting; the typing cue goes on.
        return openReplyPreview({ client, runId, signal: closing.signal, interval: PRIVATE_INTERVAL_MS, firstInterval: ENGINE_TICK_MS, maxLength: adapter.maxMessageLength,
          onWait: value => { waiting = value; },
          onPreview: async ({ text }) => draftsOff ? { success: false, retryable: false } : ifRunning(() => sendDraft(text === "" ? THINKING : text)) });
      }
      const recorded = readReplyPreview(inbox, item);
      // The first message alerts the user once (sendMessage); the edits after it, and the final edit, do not. A group's reply is never
      // deleted and re-posted while it works: when an edit is refused the draft stays with the cue, and the final goes at the end
      // (one edit, else one new silent message and the draft is deleted, which is the only delete).
      return openReplyPreview({ client, runId, ...(recorded === undefined ? {} : { resume: recorded }), signal: closing.signal, interval: GROUP_INTERVAL_MS, firstInterval: ENGINE_TICK_MS, maxLength: adapter.maxMessageLength,
        onShown: shown => recordReplyPreview(inbox, item, shown),
        onPreview: async ({ text, id }) => ifRunning(async () => {
          await cueFirst();
          const body = text === "" ? "…" : text;
          const result = id === undefined
            ? await paced(event, () => plainAdapter.send(chatId, body, ownField(event, "messageId"), threadOptions), ended.signal)
            : await paced(event, () => plainAdapter.edit!(chatId, id, body), ended.signal);
          if (result.success === true) cue?.change("text");
          return result;
        }) });
    };
    return { open, stop };
  };
  const run = async (item: ChannelInboxItem<TelegramEvent>): Promise<boolean> => {
    const event = item.payload, key = item.threadKey;
    if (!config.allowedChats.includes(event.source.chatId) || !userAllowed(event)) throw fault();
    closing.signal.throwIfAborted();
    const preview = readReplyPreview(inbox, item);
    if (preview?.deleteOwed === true) {
      if (!(await finishOwedPreviewDelete(draft => deletePreview(event, draft.id), preview, closing.signal))) throw fault();
      settle(item); return false;
    }
    const output = ownField(item, "output");
    if (output !== undefined) { await deliver(item, output, inbox.get(item)?.runId === undefined); return false; }
    // While the deployment is stopped, an admission that never attempted its run waits, unattempted, for the resume.
    if (stopHold.hold(inbox.get(item) ?? item)) { runControl.held(key, event); return false; }
    // Attachments are read now, not at the webhook, so the download honours draining and a refused one starts no run.
    const current = inbox.get(item);
    let input: string | ContentPart[] = event.text;
    if (event.media !== undefined && current !== undefined && current.runId === undefined && current.runAttempted !== true) {
      try {
        input = await buildMediaParts({ media: event.media, caption: event.caption ?? "" }, limits, download, closing.signal);
        input = await transcribeAudioParts(input, options.channelSpeechProvider, closing.signal);
      } catch (error) {
        if (!(error instanceof MediaRefusal || error instanceof ChannelSpeechRefusal) || closing.signal.aborted) throw fault(); // Shutdown leaves the admission to be retried.
        await deliver(item, MEDIA_REFUSAL, true); return false;
      }
    }
    // Recovery of an attempted run adopts that run and posts nothing; a message with attachments never runs without them.
    if (event.media !== undefined && typeof input === "string") input = [];
    // The first sign of life (typing, and a "Thinking…" draft in a private chat) goes out before the run is looked up; a resumed
    // reply shows it before any text call. A refused attachment starts none of it: its notice is a plain final.
    const work = beginWork(event, item);
    try { return await runWork(item, work, input); } finally { work.stop(); }
  };
  const runWork = async (item: ChannelInboxItem<TelegramEvent>, work: ReturnType<typeof beginWork>, input: string | ContentPart[]): Promise<boolean> => {
    const event = item.payload, key = item.threadKey;
    const client = clientFor(`${event.source.chatId}:${event.source.userId}`), metadata = { channelKey: key };
    // Keep a conversation binding beyond inbox retention and Studio's 24-hour create idempotency cache.
    // It intentionally shares the deployment/chat/topic identity across bot replacements, unlike admissions.
    const binding = `thread:${key}`, boundId = inbox.getCursor("telegram", binding);
    const threadId = ownField(item, "threadId") ?? boundId;
    let thread;
    if (threadId !== undefined) thread = await client.getThread(threadId);
    else {
      const listed = await client.listThreads({ entry: config.entryId, metadata: JSON.stringify(metadata), limit: "2" });
      // Copies inherit metadata. Adopt only a unique legacy match, never the first of several copies.
      if (listed.total !== listed.threads.length || listed.total > 1 || listed.nextOffset !== null) throw fault();
      thread = listed.threads[0] ?? await client.createThread({ entryId: config.entryId, metadata }, key);
    }
    if (!thread.id || thread.entryId !== config.entryId || ownField(thread.metadata, "channelKey") !== key ||
      (threadId !== undefined && threadId !== thread.id)) throw fault();
    if (boundId === undefined) inbox.setCursor("telegram", binding, thread.id);
    const senderId = ownField(event, "senderAbsent") === true || ownField(event, "senderChat") === true
      ? undefined
      : ownField(event.source, "userId");
    const startedBy = typeof senderId === "string" && /^[1-9][0-9]*$/.test(senderId) && !TELEGRAM_SYSTEM_ACCOUNTS.has(senderId)
      ? { channel: "Telegram" as const, userId: senderId }
      : undefined;
    const started = await recoverChannelRun(client, inbox, item, { threadId: thread.id, entryId: config.entryId, input,
      idempotencyKey: createHash("sha256").update(JSON.stringify([installation, key, item.eventId])).digest("hex"),
      ...(startedBy === undefined ? {} : { startedBy }) });
    if (!started.id || started.entryId !== config.entryId || started.threadId !== thread.id) throw fault();
    runControl.running(key, started.id);
    const preview = work.open(client, started.id);
    let joined;
    try { joined = await client.join(started.id).finally(work.stop); } finally { await preview.finish(); }
    if (joined.id !== started.id || joined.entryId !== config.entryId || joined.threadId !== thread.id) throw fault();
    // A run that waits for an approval leaves its preview as shown; the reply after the decision is a normal final that opens no stream.
    if (joined.status === "waiting" || joined.status === "interrupted") dropReplyPreview(inbox, item);
    // A run waiting on an approval keeps its admission undelivered until the decision's continuation has replied.
    if (await approvals.post(client, joined, item, key)) return true;
    // A run that waits for a decision is not an error: it stays admitted, as before. Any other run that did not succeed ends the
    // shown text with the reply for a failed or cancelled run, which names its cause class and held files (channelRunText), or sends
    // it alone, else with the incomplete line.
    if (joined.status === "waiting" || joined.status === "interrupted") throw fault();
    // A cancelled run whose view names who stopped it says so; without that it keeps the standard cancelled reply.
    if (joined.status !== "succeeded") { await endIncomplete(item, "failed", preview.shown(), channelCancelledText(joined.status, channelRunControl(joined)) ?? channelRunText(joined.status, ownField(joined, "output"), channelRunFailure(joined))); return false; }
    await deliver(item, ownField(joined, "output"), false, preview.shown());
    return false;
  };
  const enqueue = (key: string, task: () => Promise<void>) => {
    const work = (queues.get(key) ?? Promise.resolve()).then(task)
      .catch(() => { process.stderr.write("omega serve: Telegram delivery failed\n"); })
      .finally(() => { jobs.delete(work); if (queues.get(key) === work) queues.delete(key); });
    jobs.add(work); queues.set(key, work);
  };
  const call = async (method: string, body: Record<string, unknown>) => {
    closing.signal.throwIfAborted();
    const response = await (ownField(options, "fetch") ?? fetch)(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), redirect: "error",
      signal: AbortSignal.any([closing.signal, AbortSignal.timeout(60_000)]) });
    const json: unknown = await response.json();
    if (ownField(json, "ok") !== true) throw fault(); // Never expose a provider body or a URL containing the bot token.
    const result = ownField(json, "result");
    const messageId = ownField(result, "message_id");
    return typeof messageId === "number" ? { message_id: messageId } : undefined;
  };
  // The admission that started the run: the one its Studio admission stamp names, so a later message that reached the same run
  // never counts and a run started elsewhere has no default approver. A run view without metadata falls back to the earliest
  // admission bound to the run, in admission order.
  const stampOf = (eventId: string) => createHash("sha256").update(JSON.stringify(["telegram", installation, eventId])).digest("hex");
  const requester = (_item: ChannelInboxItem<TelegramEvent>, run: StudioRunView) => {
    const stamp = ownField(ownField(run, "metadata"), "channelInboxAdmission");
    const bound = inbox.pending<TelegramEvent>("telegram", installation).filter(value => value.runId === run.id).sort((a, b) => a.createdAt - b.createdAt);
    return (typeof stamp === "string" ? bound.find(value => stampOf(value.eventId) === stamp) : bound[0])?.payload.source.userId;
  };
  const retry = (item: ChannelInboxItem<TelegramEvent>) => {
    active.delete(item.eventId);
    const attempt = (retries.get(item.eventId) ?? 0) + 1;
    if (attempt > RETRY_LIMIT || stopping || closing.signal.aborted) {
      retries.delete(item.eventId); process.stderr.write("omega serve: Telegram reply left for recovery\n"); return;
    }
    retries.set(item.eventId, attempt);
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (stopping || closing.signal.aborted) return; // Left for restart recovery: close() no longer waits for new work.
      const current = inbox.get(item);
      if (current?.state === "admitted") schedule(current); else retries.delete(item.eventId);
    }, Math.min(250 * 2 ** (attempt - 1), 60_000));
    timer.unref(); timers.add(timer);
  };
  const approvals = createTelegramApprovals<ChannelInboxItem<TelegramEvent>>(config, botId, secretToken, {
    clientFor: userId => clientFor(`${botId}:${userId}`), call, deliver, requester, retry, enqueue, draining: options.draining,
    unavailable: () => closing.signal.aborted });
  const schedule = (item: ChannelInboxItem<TelegramEvent>) => {
    if (item.state !== "admitted" || active.has(item.eventId)) return;
    active.add(item.eventId);
    let waiting = false;
    const release = runControl.begin(item.threadKey, item.payload);
    enqueue(item.threadKey, async () => {
      try { waiting = await run(item); retries.delete(item.eventId); }
      catch (error) {
        // A retried continuation keeps retrying until the reply is delivered once (or the limit leaves it for a restart);
        // any other failed admission is re-driven with its own backoff.
        if (retries.has(item.eventId)) retry(item); else redrive.failed(item);
        throw error;
      } finally { release(); if (!waiting) active.delete(item.eventId); }
    });
  };
  const stopHold = createChannelStopHold<TelegramEvent>(() => ownField(options, "stopped")?.() === true, held => { const current = inbox.get(held); if (current) schedule(current); }, options.draining, Date.now, () => { runControl.resumedByCheck(); });
  // Run-control notices: a stop, an emergency stop and a resume post once in each chat (and topic) they concern, as plain text.
  const runControl = createChannelRunControl<TelegramEvent>({ channel: "Telegram", stopped: () => ownField(options, "stopped")?.() === true,
    source: ownField(options, "control"),
    post: async (event, text) => {
      if (closing.signal.aborted) return;
      const sent = await replyTo(event, text, false, true);
      if (sent.success !== true) throw fault();
    },
    resumed: () => { stopHold.recheck(); } });
  const redrive = createChannelRedrive<TelegramEvent>(schedule, { inbox, draining: options.draining, stopped: () => ownField(options, "stopped")?.() === true, hold: item => stopHold.hold(item) });
  for (const item of inbox.pending<TelegramEvent>("telegram", installation)) schedule(item);
  const mount = {
    name: "channels-telegram", matches: ({ method, pathname }) => method === "POST" && pathname === `/channels/telegram/${config.entryId}`,
    access: () => "open",
    async handle(c) {
      const reply = (status: number, body: unknown) => c.sendJson(status, body, false, { ...c.cors });
      // Header authentication precedes both body consumption and JSON parsing, regardless of deployment bearer.
      if (!verifyTelegramSecretToken(secretToken, "", name => {
        const value = ownField(c.req.headers, name); return typeof value === "string" ? value : undefined;
      })) { c.req.resume(); reply(401, { error: "Invalid Telegram authentication" }); return; }
      const chunks: Buffer[] = []; let size = 0;
      const timer = setTimeout(() => c.req.destroy(), 2_500); timer.unref();
      try {
        for await (const chunk of c.req.iterator({ destroyOnReturn: false })) {
          size += Buffer.byteLength(chunk);
          if (size > 200_000) { c.req.resume(); reply(413, { error: "Request too large" }); return; }
          chunks.push(Buffer.from(chunk));
        }
        const raw = Buffer.concat(chunks).toString("utf8"), parsed: unknown = JSON.parse(raw);
        const query = ownField(parsed, "callback_query");
        if (query !== undefined) {
          // A button press: only from a configured chat, and never during drain or stop. It admits nothing and starts no run.
          const chat = ownField(ownField(ownField(query, "message"), "chat"), "id");
          if (!integer(chat) || !config.allowedChats.includes(String(chat))) { reply(403, { error: "Channel not permitted" }); return; }
          if (options.draining() || stopping || closing.signal.aborted) { reply(503, { error: "Server draining" }); return; }
          if (options.stopped?.() === true) { reply(503, { error: "Deployment stopped" }); return; }
          await approvals.interact(parsed); reply(200, { ok: true }); return;
        }
        const { eventId, event } = decode(raw);
        if (!event) { reply(200, { ok: true }); return; }
        if (!config.allowedChats.includes(event.source.chatId)) { reply(403, { error: "Channel not permitted" }); return; }
        // A message without `from` has the chat id as its user id, so with a list set it is refused by its missing sender.
        if (ownField(config, "allowedUsers") !== undefined && (ownField(ownField(parsed, "message"), "from") === undefined || !userAllowed(event))) {
          reply(403, { error: "Channel not permitted" }); return;
        }
        if (options.draining() || stopping || closing.signal.aborted) { reply(503, { error: "Server draining" }); return; }
        // Stopped with a known stop actor: the message is admitted and held, and answered once; without one it gets the 503.
        const holding = options.stopped?.() === true && runControl.holding();
        if (options.stopped?.() === true && !holding) { reply(503, { error: "Deployment stopped" }); return; }
        // One conversation per DM chat (and topic), and per member in a group or channel. A DM keeps its pre-member key.
        const conversation = [config.deploymentId, "telegram", config.entryId, event.source.chatId, ownField(event.source, "threadId") ?? null];
        if (event.source.chatType !== "dm") conversation.push(event.source.userId);
        const key = createHash("sha256").update(JSON.stringify(conversation)).digest("hex");
        let item: ChannelInboxItem<TelegramEvent>;
        try { item = inbox.admit({ channel: "telegram", installation, eventId, threadKey: key, payload: event }); }
        catch { reply(503, { error: "Channel inbox unavailable" }); return; }
        reply(200, { ok: true }); schedule(item);
        if (holding) runControl.heldReply(key, event);
      } catch { c.req.resume(); if (!c.res.headersSent && !c.res.destroyed) reply(400, { error: "Invalid Telegram request" }); }
      finally { clearTimeout(timer); }
    }
  } satisfies ServeMount;
  const settled = async () => { await Promise.all([...jobs]); await runControl.settled(); };
  return Object.assign(mount, { settled, close: async (graceMs: number) => {
    redrive.close();
    stopHold.close(); runControl.close();
    stopping = true;
    // One more cue for every reply in progress, so a restart does not leave the chat looking dead while the mount is down.
    await Promise.race([Promise.allSettled([...working].map(cue => cue())), sleep(500)]);
    const timer = setTimeout(() => closing.abort(), graceMs); timer.unref();
    try { await settled(); } finally {
      clearTimeout(timer); closing.abort(); approvals.clear();
      for (const pending of timers) clearTimeout(pending);
      timers.clear(); retries.clear();
    }
  } });
}
