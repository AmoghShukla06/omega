import { setPresetDecision } from "../preset-decision.js";
import { createHash } from "node:crypto";
import { registerKnownSecretValuesSource, type ContentPart, type OmegaSpeechProvider } from "@omega/core";
import { WHATSAPP_GRAPH_API_VERSION, createWhatsAppAdapter, formatChunks, decodeWhatsAppMessages, verifyWhatsAppSignature, whatsAppChallenge, type MessageEvent } from "@omega/gateway";
import { findOperation } from "@omega/studio-protocol";
import { StudioClient, StudioClientError } from "@omega/studio-protocol/client";
import { decideServeRequest, serveActionOf, serveThreadScopeOf, serveThreadStampOf, type ServeAuthHandlers } from "../auth/actions.js";
import type { ServeUpstream } from "../proxy.js";
import type { ServeMount } from "./types.js";
import { channelRunFailure, channelRunNotice, sendReplyChunks } from "./channel-send.js";
import { channelCancelledText, channelRunControl } from "./channel-run-control.js";
import { ChannelInbox, type ChannelInboxItem } from "./channel-inbox.js";
import { recoverChannelRun } from "./channel-run-recovery.js";
import { isReservedCredentialEnvName } from "./channel-credential-env.js";
import { createWhatsAppApprovals, type WhatsAppButtonReply } from "./channels-whatsapp-approvals.js";
import { createChannelStopHold } from "./channel-stop-hold.js";
import { createChannelRedrive } from "./channel-redrive.js";
import { markChannelRunBody } from "./channel-run-body.js";
import { MEDIA_REFUSAL, MediaRefusal, buildMediaParts, guardedFetch, mediaLimits, readCapped, readJson, type ChannelMediaOptions, type MediaFields, type MediaRef } from "./channel-media.js";
import { ChannelSpeechRefusal, transcribeAudioParts } from "../../channels/channel-speech.js";

/** A decoded message; one with attachments also carries their identifiers and caption (never bytes), which the inbox persists. */
type WhatsAppEvent = MessageEvent & Partial<MediaFields>;

/** Trusted host configuration, not a project manifest field. Credentials are environment references only. */
export interface WhatsAppChannelConfig {
  readonly deploymentId: string;
  /** Exact GET/POST /channels/whatsapp/<entryId> route and deployed Studio entry. */
  readonly entryId: string;
  /** Stable Meta business phone-number ID, not the display phone number. */
  readonly phoneNumberId: string;
  /** Exact international sender numbers, digits only without '+'. Empty denies all senders. */
  readonly allowedNumbers: readonly string[];
  /** WhatsApp ids (digits only) allowed to approve or reject a run's pending approval from the chat; defaults to `allowedNumbers`. Empty denies every decision. */
  readonly approvers?: readonly string[];
  readonly verifyTokenRef: { readonly env: string };
  readonly appSecretRef: { readonly env: string };
  readonly accessTokenRef: { readonly env: string };
  /** Mark each inbound message read with WhatsApp's typing indicator when its run starts. Defaults to true; `false` turns it off. */
  readonly indicators?: boolean;
  /**
   * How the agent's Markdown reply is sent. `"markdown"` (the default) converts it to WhatsApp formatting (`*bold*`,
   * `_italic_`, `~strike~`, code, and `text (url)` for a link); the Markdown is chunked before it is converted.
   * `"plain"` sends the reply text as it is.
   */
  readonly format?: "markdown" | "plain";
}
interface WhatsAppChannelOptions {
  readonly upstream: ServeUpstream & { readonly token: string };
  readonly auth?: ServeAuthHandlers;
  readonly draining: () => boolean;
  /** Studio's deployment stop state: a stopped deployment refuses fresh webhooks before admission (Meta redelivers). */
  readonly stopped?: () => boolean;
  readonly inbox?: ChannelInbox;
  /** Trusted test seam: how often (ms) a conversation with no approval buttons checks Studio for its run. Default 10 s. */
  readonly approvalPollMs?: number;
  /** Trusted offline Cloud API transport override; Studio still uses private loopback. */
  readonly fetch?: typeof fetch;
  /** Lower the inbound media limits (10 MiB per item, 4 items per message, 30 s per download); a higher value is ignored. */
  readonly media?: ChannelMediaOptions;
  /** Host-held speech-to-text for inbound audio parts; when absent, audio goes to the model unchanged. */
  readonly channelSpeechProvider?: Pick<OmegaSpeechProvider, "transcribe">;
}
const fault = () => new Error("WhatsApp channel operation failed");
/** The most of Meta's media-upload error message and details handed to the adapter to tell a type or size refusal. */
const MEDIA_REFUSAL_TEXT_MAX = 500;
// Core's ownField is internal. Follow memories-mount's local own-data descriptor convention.
function ownField<T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined;
function ownField(value: unknown, key: PropertyKey): unknown;
function ownField(value: unknown, key: PropertyKey): unknown {
  if (value === null || typeof value !== "object") return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}
function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw fault();
  return Array.from({ length: value.length }, (_, index) => ownField(value, String(index)));
}
const phone = (value: unknown): value is string => typeof value === "string" && /^[1-9][0-9]{0,19}$/.test(value);
// Length-prefix primitive strings: no inherited toJSON participates in a durable identity.
const hash = (parts: readonly string[]) => createHash("sha256").update(parts.map(part => `${part.length}:${part}`).join("|")).digest("hex");

/** Resolve and register host-held credentials before starting the project worker. Rotation requires restart. */
export function resolveWhatsAppChannel(config: WhatsAppChannelConfig, env: NodeJS.ProcessEnv) {
  const deploymentId = ownField(config, "deploymentId"), entryId = ownField(config, "entryId"), phoneNumberId = ownField(config, "phoneNumberId");
  const allowedNumbers = array(ownField(config, "allowedNumbers"));
  const named = ownField(config, "approvers"), approvers = named === undefined ? allowedNumbers : array(named);
  const refs = ["verifyTokenRef", "appSecretRef", "accessTokenRef"].map(key => ownField(ownField(config, key), "env"));
  if (typeof deploymentId !== "string" || !deploymentId || typeof entryId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(entryId) ||
    !phone(phoneNumberId) || !allowedNumbers.every(phone) || !approvers.every(phone) || !refs.every((ref): ref is string => typeof ref === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(ref))) throw fault();
  if (refs.some(isReservedCredentialEnvName)) throw fault();
  const format = ownField(config, "format");
  if (format !== undefined && format !== "markdown" && format !== "plain") throw fault();
  const values = refs.map(ref => ownField(env, ref));
  if (!values.every((value): value is string => typeof value === "string" && value.length >= 16 && !/[\r\n]/.test(value))) throw fault();
  const [verifyToken, appSecret, accessToken] = values as [string, string, string];
  const resolved: WhatsAppChannelConfig = { deploymentId, entryId, phoneNumberId, allowedNumbers, approvers: approvers as string[],
    verifyTokenRef: { env: refs[0]! }, appSecretRef: { env: refs[1]! }, accessTokenRef: { env: refs[2]! },
    ...(ownField(config, "indicators") === false ? { indicators: false } : {}), ...(format === "plain" ? { format } : {}) };
  registerKnownSecretValuesSource(() => [verifyToken, appSecret, accessToken]);
  // Expose only normalized, value-free wiring to the server; never re-read caller config accessors there.
  return Object.assign((options: WhatsAppChannelOptions) => whatsappMount(resolved, verifyToken, appSecret, accessToken, options),
    { entryId, credentialNames: refs });
}
/** Without a durable inbox, deduplication and thread bindings are process-local only. */
export function createWhatsAppChannelMount(config: WhatsAppChannelConfig, options: WhatsAppChannelOptions & { readonly env?: NodeJS.ProcessEnv }) {
  return resolveWhatsAppChannel(config, ownField(options, "env") ?? process.env)(options);
}

/** The attachments of a message: one item per media object present, in a fixed order. Video is read as a refused item. */
function mediaOf(message: unknown): { media: MediaRef[]; caption: string } {
  const media: MediaRef[] = []; let caption = "";
  for (const kind of ["image", "document", "audio", "sticker", "video"]) {
    const item = ownField(message, kind);
    if (item === undefined) continue;
    const id = ownField(item, "id"), mime = ownField(item, "mime_type"), name = ownField(item, "filename"), words = ownField(item, "caption");
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id) || kind === "video") { media.push({ id: "", unsupported: true }); continue; }
    if (typeof words === "string" && caption === "") caption = words;
    media.push({ id, ...(typeof mime === "string" ? { mimeType: mime } : {}), ...(typeof name === "string" ? { filename: name } : {}) });
  }
  return { media, caption };
}

/** Validate the business number and each message identity before handing explicit own data to the legacy decoder. */
function decode(raw: string, phoneNumberId: string): WhatsAppEvent[] {
  const payload: unknown = JSON.parse(raw), messages: Array<{ from: string; id: string; type: string; text: { body: string } }> = [];
  const extras: Array<MediaFields | undefined> = [];
  for (const entry of array(ownField(payload, "entry") ?? [])) {
    for (const change of array(ownField(entry, "changes") ?? [])) {
      const value = ownField(change, "value");
      // App secrets are shared across business numbers. Missing/foreign metadata cannot route to this entry.
      if (ownField(ownField(value, "metadata"), "phone_number_id") !== phoneNumberId) continue;
      for (const message of array(ownField(value, "messages") ?? [])) {
        const found = mediaOf(message);
        if (ownField(message, "type") !== "text" && found.media.length === 0) continue;
        const from = ownField(message, "from"), id = ownField(message, "id");
        const body = found.media.length > 0 ? found.caption || "media" : ownField(ownField(message, "text"), "body");
        if (!phone(from) || typeof id !== "string" || !id || typeof body !== "string") throw fault();
        if (body.length) { messages.push({ from, id, type: "text", text: { body } }); extras.push(found.media.length > 0 ? found : undefined); }
      }
    }
  }
  // Every field the gateway reads is explicit; contacts is empty, so profile/name inheritance cannot participate.
  const events = decodeWhatsAppMessages(JSON.stringify({ entry: [{ changes: [{ value: { contacts: [], messages } }] }] }));
  return events.map((event, index) => { const found = extras[index]; return found === undefined ? event : { ...event, text: found.caption, media: found.media, caption: found.caption }; });
}

/** The button replies (`interactive.button_reply`) addressed to this business number; anything malformed is skipped, never an error. */
function buttonReplies(raw: string, phoneNumberId: string): WhatsAppButtonReply[] {
  const found: WhatsAppButtonReply[] = [];
  const payload: unknown = JSON.parse(raw);
  for (const entry of array(ownField(payload, "entry") ?? [])) {
    for (const change of array(ownField(entry, "changes") ?? [])) {
      const value = ownField(change, "value");
      if (ownField(ownField(value, "metadata"), "phone_number_id") !== phoneNumberId) continue;
      for (const message of array(ownField(value, "messages") ?? [])) {
        if (ownField(message, "type") !== "interactive") continue;
        const interactive = ownField(message, "interactive");
        if (ownField(interactive, "type") !== "button_reply") continue;
        const from = ownField(message, "from"), messageId = ownField(message, "id"), buttonId = ownField(ownField(interactive, "button_reply"), "id");
        if (phone(from) && typeof messageId === "string" && messageId && typeof buttonId === "string" && buttonId.length <= 256) {
          // The sender's profile name, read only from its own contacts entry: shown as who decided, never used to authorize.
          const contacts = ownField(value, "contacts"), contact = (Array.isArray(contacts) ? array(contacts) : []).find(item => ownField(item, "wa_id") === from);
          const name = ownField(ownField(contact, "profile"), "name");
          found.push({ from, messageId, buttonId, ...(typeof name === "string" && name.length <= 256 ? { name } : {}) });
        }
      }
    }
  }
  return found;
}

function whatsappMount(config: WhatsAppChannelConfig, verifyToken: string, appSecret: string, accessToken: string, options: WhatsAppChannelOptions) {
  const inbox = ownField(options, "inbox") ?? new ChannelInbox();
  const installation = hash([config.deploymentId, "whatsapp", config.entryId, config.phoneNumberId]);
  const active = new Set<string>(), jobs = new Set<Promise<void>>(), queues = new Map<string, Promise<void>>(), closing = new AbortController();
  let stopping = false;
  const adapter = createWhatsAppAdapter({ accessToken, phoneNumberId: config.phoneNumberId, ...(config.format === "plain" ? { format: "plain" as const } : {}), fetch: async (url, init) => {
    try {
      // A read receipt with the typing indicator is cosmetic: the adapter gives it its own 5 s deadline, kept here beside the
      // mount's abort signal, so a hung call is dropped. Replies carry no signal and get the 60 s one.
      const receipt = typeof init?.body === "string" && ownField(JSON.parse(init.body), "status") === "read";
      const response = await (ownField(options, "fetch") ?? fetch)(url, { ...init, redirect: "error",
        signal: AbortSignal.any([closing.signal, init?.signal ?? AbortSignal.timeout(60_000)]) });
      // Only the status, Retry-After and the numeric throttle hints of a refusal travel on, so the gateway can tell a
      // transient failure (retried) from a final one. A refused media upload also hands the adapter Meta's error message and
      // `error_data.details` (capped), which say whether the type or the size was refused; the sendFile result drops that
      // text again (see deliver), so no platform text or body reaches a log or a reply.
      const refusal = (status: number, headers?: HeadersInit, hints: Record<string, unknown> = {}) =>
        Response.json({ error: { message: "WhatsApp delivery failed", ...hints } }, { status, ...(headers === undefined ? {} : { headers }) });
      const media = new URL(String(url instanceof Request ? url.url : url)).pathname.endsWith("/media");
      if (!response.ok) {
        const wait = response.headers.get("retry-after"), body: unknown = await response.json().catch(() => response.body?.cancel().then(() => undefined, () => undefined));
        const error = typeof body === "object" && body !== null ? ownField(body, "error") : undefined;
        const code = typeof error === "object" && error !== null ? ownField(error, "code") : undefined;
        const said = (value: unknown) => typeof value === "string" && value !== "" ? value.slice(0, MEDIA_REFUSAL_TEXT_MAX) : undefined;
        const message = media ? said(ownField(error, "message")) : undefined, details = media ? said(ownField(ownField(error, "error_data"), "details")) : undefined;
        return refusal(response.status, wait === null ? undefined : { "retry-after": wait },
          { ...(typeof code === "number" ? { code } : {}),
            ...(typeof error === "object" && error !== null && ownField(error, "is_transient") === true ? { is_transient: true } : {}),
            ...(message === undefined ? {} : { message }), ...(details === undefined ? {} : { error_data: { details } }) });
      }
      // A read receipt is acknowledged with {success:true}, not a message id.
      if (receipt) {
        const ack: unknown = await response.json();
        if (ownField(ack, "error") !== undefined || ownField(ack, "success") !== true) throw fault();
        return Response.json({ success: true });
      }
      // A media upload (a reply's file) is acknowledged with the media id only; nothing else of the body travels on.
      if (media) {
        const uploaded: unknown = await response.json(), mediaId = ownField(uploaded, "id");
        if (ownField(uploaded, "error") !== undefined || typeof mediaId !== "string" || !mediaId) return refusal(200);
        return Response.json({ id: mediaId });
      }
      const data: unknown = await response.json(), messages = ownField(data, "messages");
      const id = ownField(Array.isArray(messages) ? ownField(messages, "0") : undefined, "id");
      // The gateway otherwise considers HTTP 500/{} successful. Require the Cloud API acknowledgement,
      // and give it only sanitized own fields, never raw platform errors or response bodies. A success that
      // lacks the acknowledgement is not retried: the message may already be on its way.
      if (ownField(data, "error") !== undefined || typeof id !== "string" || !id) return refusal(200);
      return Response.json({ messages: [{ id }], error: undefined });
    } catch { throw fault(); }
  } });
  const clientFor = (event: WhatsAppEvent) => new StudioClient({
    baseUrl: `http://${options.upstream.host.includes(":") ? `[${options.upstream.host}]` : options.upstream.host}:${options.upstream.port}`, token: options.upstream.token,
    fetch: async (url, init) => {
      const method = (init === undefined ? undefined : ownField(init, "method")) ?? "GET", pathname = new URL(String(url)).pathname;
      const operation = findOperation(method.toLowerCase(), pathname), action = operation && serveActionOf(operation.operationId);
      if (!operation || !action) throw fault();
      const signal = operation.operationId === "joinRun" ? closing.signal : AbortSignal.any([closing.signal, AbortSignal.timeout(60_000)]);
      signal.throwIfAborted(); let onAbort!: () => void;
      try {
        const decision = await Promise.race([decideServeRequest(ownField(options, "auth") ?? {}, { ...action, operationId: operation.operationId, method, pathname,
          principal: { kind: "channel", id: `channel:whatsapp:${config.phoneNumberId}:${event.source.userId}` } }),
          new Promise<never>((_resolve, reject) => { onAbort = () => reject(fault()); signal.addEventListener("abort", onAbort, { once: true }); })]);
        signal.throwIfAborted();
        // Only admitted jobs use this client. Draining gates ingress, not the remaining shutdown grace.
        if (!decision.allow) throw fault();
        const stamp = serveThreadStampOf(operation.operationId, decision), scope = serveThreadScopeOf(operation.operationId, decision);
        if (stamp === null || scope === null) throw fault();
        const headers = new Headers(init === undefined ? undefined : ownField(init, "headers"));
        if (stamp !== undefined) headers.set("x-omega-thread-stamp", JSON.stringify(stamp));
        if (scope !== undefined) headers.set("x-omega-thread-scope", JSON.stringify(scope));
        markChannelRunBody(headers, operation.operationId);
        // A run this channel starts carries its actor's decision on the one assistant it uses (preset-decision.ts).
        const decide = options.upstream.presetDecision;
        await setPresetDecision(headers, decide === undefined ? undefined : (verb, path, sent) =>
          decide(options.auth, { kind: "channel", id: `channel:whatsapp:${config.phoneNumberId}:${event.source.userId}` }, verb, path, sent), method, pathname, init === undefined ? undefined : ownField(init, "body"));
        return await fetch(url, { ...init, headers, redirect: "error", signal });
      } catch {
        // Only HTTP responses parsed by StudioClient may prove a missing backing thread.
        // Local denials (including masked 404s), policy throws and transport failures cannot.
        throw fault();
      } finally { signal.removeEventListener("abort", onAbort); }
    }
  });
  const limits = mediaLimits(ownField(options, "media")), mediaFetch = guardedFetch(ownField(options, "fetch") ?? fetch, closing.signal, limits.timeoutMs);
  // The media URL is on Meta's CDN, not the Graph host; the access token goes only to Graph and to a Meta media host over https.
  const metaHost = (host: string) => host === "graph.facebook.com" || [".fbsbx.com", ".fbcdn.net", ".whatsapp.net"].some(suffix => host.endsWith(suffix));
  const download = async (ref: MediaRef, maxBytes: number) => {
    const authorization = { authorization: `Bearer ${accessToken}` };
    const info = await readJson(await mediaFetch(`https://graph.facebook.com/${WHATSAPP_GRAPH_API_VERSION}/${encodeURIComponent(ref.id)}`, { method: "GET", headers: authorization }));
    const link = ownField(info, "url"), bytes = ownField(info, "file_size"), kind = ownField(info, "mime_type");
    const target = typeof link === "string" && URL.canParse(link) ? new URL(link) : undefined;
    if (target === undefined || target.protocol !== "https:" || target.username !== "" || target.password !== "" || target.port !== "" || !metaHost(target.hostname) ||
      (typeof bytes === "number" && bytes > maxBytes)) throw new MediaRefusal();
    const response = await mediaFetch(target.href, { method: "GET", headers: authorization });
    return { bytes: await readCapped(response, maxBytes), contentType: typeof kind === "string" ? kind : response.headers.get("content-type") ?? undefined };
  };
  const deliver = async (item: ChannelInboxItem<WhatsAppEvent>, output: unknown, kind: "answer" | "notice" | "ending" = "answer") => {
    const reply = kind === "notice" ? inbox.recordNotice(item, String(output)) : inbox.recordOutput(item, output, kind === "ending" ? { ending: true } : undefined);
    // Empty successful output is durable completion, not a valid WhatsApp text message.
    // A not-sent notice is not made the whole caption of another file: it goes as its own text right before that file.
    await sendReplyChunks({ inbox, item, platform: "WhatsApp", signal: closing.signal, fail: fault, captionMaxLength: adapter.captionMaxLength, noticeOwnMessage: true, introCaption: true, chunks: reply === "" ? [] : formatChunks(reply, adapter.maxMessageLength, adapter.formatMessage?.bind(adapter)),
      // The first chunk quotes the inbound message, so a long answer quotes it once; approval texts are sent unquoted.
      send: (text, _index, extra) => adapter.send(item.payload.source.chatId, text, extra?.first === true ? ownField(item.payload, "messageId") : undefined),
      // A failed file send keeps its refusal (type, size, upload) and drops the platform's error text the adapter read it from.
      sendFile: async (file, extra) => {
        const sent = await adapter.sendFile!(item.payload.source.chatId, file, extra.first ? ownField(item.payload, "messageId") : undefined, extra.caption === undefined ? undefined : { caption: extra.caption });
        return sent.success || sent.error === undefined ? sent : { ...sent, error: "WhatsApp delivery failed" };
      } });
    inbox.deliver(item);
  };
  const threadKeyOf = (waId: string) => hash([config.deploymentId, "whatsapp", config.entryId, waId]);
  const enqueue = (key: string, work: () => Promise<void>) => {
    const job = (queues.get(key) ?? Promise.resolve()).then(work)
      .catch(() => { process.stderr.write("omega serve: WhatsApp approval reply failed\n"); })
      .finally(() => { jobs.delete(job); if (queues.get(key) === job) queues.delete(key); });
    jobs.add(job); queues.set(key, job);
  };
  const approvals = createWhatsAppApprovals({ deploymentId: config.deploymentId, entryId: config.entryId, phoneNumberId: config.phoneNumberId,
    approvers: config.approvers ?? config.allowedNumbers, appSecret, adapter, clientFor, deliver, enqueue, keyOf: threadKeyOf, unavailable: () => closing.signal.aborted,
    ...(options.approvalPollMs === undefined ? {} : { pollMs: options.approvalPollMs }) });
  const run = async (item: ChannelInboxItem<WhatsAppEvent>) => {
    const event = item.payload, key = item.threadKey;
    if (!config.allowedNumbers.includes(event.source.userId)) throw fault();
    closing.signal.throwIfAborted();
    const output = ownField(item, "output");
    if (output !== undefined) { await deliver(item, output, inbox.get(item)?.runId === undefined ? "notice" : "answer"); return; }
    // While the deployment is stopped, an admission that never attempted its run waits, unattempted, for the resume.
    if (stopHold.hold(inbox.get(item) ?? item)) return;
    // Best effort, once per run, never awaited: a failure is one fixed line and nothing is retried.
    if (config.indicators !== false && event.messageId !== undefined && !options.draining() && !stopping && !closing.signal.aborted) {
      void Promise.resolve().then(() => adapter.markReadWithTyping(event.messageId!))
        .then(ok => { if (!ok) process.stderr.write("omega serve: WhatsApp typing indicator failed\n"); }).catch(() => undefined);
    }
    // Attachments are read now, not at the webhook, so the download honours draining and a refused one starts no run.
    const current0 = inbox.get(item);
    let input: string | ContentPart[] = event.text;
    if (event.media !== undefined && current0 !== undefined && current0.runId === undefined && current0.runAttempted !== true) {
      try {
        input = await buildMediaParts({ media: event.media, caption: event.caption ?? "" }, limits, download, closing.signal);
        input = await transcribeAudioParts(input, options.channelSpeechProvider, closing.signal);
      } catch (error) {
        if (!(error instanceof MediaRefusal || error instanceof ChannelSpeechRefusal) || closing.signal.aborted) throw fault(); // Shutdown leaves the admission to be retried.
        await deliver(item, MEDIA_REFUSAL, "notice"); return;
      }
    }
    // Recovery of an attempted run adopts that run and posts nothing; a message with attachments never runs without them.
    if (event.media !== undefined && typeof input === "string") input = [];
    const client = clientFor(event), metadata = { channelKey: key };
    // Persist the exact conversation binding beyond inbox retention and Studio create-idempotency expiry.
    const binding = `thread:${key}`, boundId = inbox.getCursor("whatsapp", binding), threadId = ownField(item, "threadId") ?? boundId;
    let thread, replaceBinding = false;
    if (threadId !== undefined) {
      try { thread = await client.getThread(threadId); }
      catch (error) {
        if (!(error instanceof StudioClientError) || ownField(error, "status") !== 404 || ownField(error, "code") !== "thread_not_found" ||
          ownField(ownField(error, "details"), "threadId") !== threadId) throw error;
        const current = inbox.get(item);
        if (current && ownField(current, "runAttempted") === true && ownField(current, "threadId") === threadId) {
          // No output was saved and the exact attempted thread is gone. Never retry this admission on a replacement.
          inbox.deadLetter(current);
          throw error;
        }
        if (ownField(current, "runAttempted") !== false || ownField(current, "threadId") !== undefined || ownField(current, "runId") !== undefined) throw error;
        // Retry the same creation identity if the process stopped before committing this cursor.
        // Ordinary metadata (including channelKey on a thread copy) does not establish ownership.
        thread = await client.createThread({ entryId: config.entryId, metadata }, hash([key, "replacement", threadId]));
        replaceBinding = true;
      }
    }
    if (threadId === undefined) {
      const listed = await client.listThreads({ entry: config.entryId, metadata: JSON.stringify(metadata), limit: "2" });
      const threads = ownField(listed, "threads"), total = ownField(listed, "total");
      if (!Array.isArray(threads) || total !== threads.length || total > 1 || ownField(listed, "nextOffset") !== null) throw fault();
      thread = ownField(threads, "0") ?? await client.createThread({ entryId: config.entryId, metadata }, key);
    }
    const id = ownField(thread, "id");
    if (typeof id !== "string" || !id || ownField(thread, "entryId") !== config.entryId || ownField(ownField(thread, "metadata"), "channelKey") !== key ||
      (replaceBinding ? id === threadId : (threadId !== undefined && threadId !== id) || (boundId !== undefined && boundId !== id))) throw fault();
    if (boundId === undefined || replaceBinding) inbox.setCursor("whatsapp", binding, id);
    const started = await recoverChannelRun(client, inbox, item, { threadId: id, entryId: config.entryId, input,
      idempotencyKey: hash([installation, key, item.eventId]) });
    const runId = ownField(started, "id");
    if (!runId || ownField(started, "entryId") !== config.entryId || ownField(started, "threadId") !== id) throw fault();
    const joined = await client.join(runId);
    if (ownField(joined, "id") !== runId || ownField(joined, "entryId") !== config.entryId || ownField(joined, "threadId") !== id) throw fault();
    // A run waiting on a human approval is answered from the chat; its reply is delivered when the decision lands.
    if (await approvals.post(client, joined, item)) return;
    // A failed or cancelled run that no approval handled gets one fixed reply and completes; Studio's error and output stay out of it.
    // Listed file names go as inline code, so a phone does not wrap one at its dot.
    // A cancelled run whose view names who stopped it says so; without that it keeps the standard reply.
    const ended = channelCancelledText(ownField(joined, "status"), channelRunControl(joined)) ?? channelRunNotice(ownField(joined, "status"), { failure: channelRunFailure(joined), output: ownField(joined, "output"), codeNames: true });
    if (ended !== undefined) { await deliver(item, ended, "ending"); return; }
    if (ownField(joined, "status") !== "succeeded") throw fault();
    await deliver(item, ownField(joined, "output"));
  };
  const schedule = (item: ChannelInboxItem<WhatsAppEvent>) => {
    if (item.state !== "admitted" || active.has(item.eventId)) return;
    active.add(item.eventId);
    const work = (queues.get(item.threadKey) ?? Promise.resolve()).then(() => run(item))
      .catch(() => { process.stderr.write("omega serve: WhatsApp delivery failed\n"); redrive.failed(item); })
      .finally(() => { active.delete(item.eventId); jobs.delete(work); if (queues.get(item.threadKey) === work) queues.delete(item.threadKey); });
    jobs.add(work); queues.set(item.threadKey, work);
  };
  const stopHold = createChannelStopHold<WhatsAppEvent>(() => ownField(options, "stopped")?.() === true, held => { const current = inbox.get(held); if (current) schedule(current); }, options.draining);
  const redrive = createChannelRedrive<WhatsAppEvent>(schedule, { inbox, draining: options.draining, stopped: () => options.stopped?.() === true, hold: item => stopHold.hold(item) });
  for (const item of inbox.pending<WhatsAppEvent>("whatsapp", installation)) schedule(item);
  const mount = {
    name: "channels-whatsapp", matches: ({ method, pathname }) => (method === "GET" || method === "POST") && pathname === `/channels/whatsapp/${config.entryId}`,
    access: () => "open",
    async handle(c) {
      const reply = (status: number, body: unknown) => c.sendJson(status, body, false, { ...c.cors });
      if (options.draining() || stopping || closing.signal.aborted) { c.req.resume(); reply(503, { error: "Server draining" }); return; }
      if (c.method === "GET") {
        const query = new URL(ownField(c.req, "url") ?? "/", "http://localhost").searchParams;
        const challenge = whatsAppChallenge(verifyToken)(name => query.get(name) ?? undefined);
        if (!challenge || typeof challenge.text !== "string") { reply(403, { error: "Invalid WhatsApp verification" }); return; }
        c.res.writeHead(200, { ...c.cors, "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }); c.res.end(challenge.text); return;
      }
      const chunks: Buffer[] = []; let size = 0;
      const timer = setTimeout(() => c.req.destroy(), 2_500); timer.unref();
      try {
        for await (const chunk of c.req.iterator({ destroyOnReturn: false })) {
          size += Buffer.byteLength(chunk);
          if (size > 200_000) { c.req.resume(); reply(413, { error: "Request too large" }); return; }
          chunks.push(Buffer.from(chunk));
        }
        const raw = Buffer.concat(chunks);
        if (!verifyWhatsAppSignature(appSecret, raw, name => { const value = ownField(c.req.headers, name); return typeof value === "string" ? value : undefined; })) {
          reply(401, { error: "Invalid signature" }); return;
        }
        const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
        const events = decode(text, config.phoneNumberId), allowed = events.filter(event => config.allowedNumbers.includes(event.source.userId));
        const replies = buttonReplies(text, config.phoneNumberId), allowedReplies = replies.filter(item => config.allowedNumbers.includes(item.from));
        if (events.length + replies.length > 0 && allowed.length + allowedReplies.length === 0) { reply(403, { error: "Channel not permitted" }); return; }
        if (options.draining() || stopping || closing.signal.aborted) { reply(503, { error: "Server draining" }); return; }
        if (options.stopped?.() === true) { reply(503, { error: "Deployment stopped" }); return; }
        // Admit the batch all-or-nothing: a refused batch (capacity or store failure) admits nothing and returns 503, so
        // the provider's full-batch retry is safe even after delivered items were pruned. Repeats map to stored items.
        let admitted: ChannelInboxItem<WhatsAppEvent>[] = [];
        try {
          if (allowed.length > 0) {
            admitted = inbox.admitAll(allowed.map(event => ({ channel: "whatsapp" as const, installation, eventId: event.messageId!,
              threadKey: hash([config.deploymentId, "whatsapp", config.entryId, event.source.userId]), payload: event })));
          }
        } catch { reply(503, { error: "Channel inbox unavailable" }); return; }
        for (const item of admitted) schedule(item);
        approvals.interact(allowedReplies);
        reply(200, { ok: true });
      } catch { c.req.resume(); if (!c.res.headersSent && !c.res.destroyed) reply(400, { error: "Invalid WhatsApp request" }); }
      finally { clearTimeout(timer); }
    }
  } satisfies ServeMount;
  const settled = async () => { await Promise.all([...jobs]); };
  return Object.assign(mount, { settled, close: async (graceMs: number) => {
    redrive.close();
    stopHold.close();
    stopping = true;
    const timer = setTimeout(() => closing.abort(), graceMs); timer.unref();
    try { await settled(); } finally { clearTimeout(timer); closing.abort(); approvals.clear(); }
  } });
}
