/** Microsoft Teams / Bot Framework connector. All HTTP is injectable; no SDK or JWT dependency. */
import { retryAfterMs, transientStatus } from "./send-failure.js";
import { constants, createPublicKey, verify, type JsonWebKey, type KeyObject } from "node:crypto";
import type { FileNotSent } from "../files.js";
import type { InboundAttachment, MessageEvent, OutboundFile, PlatformAdapter, SendResult } from "../types.js";

/** Platform id of the Microsoft Teams (Bot Framework) adapter, as carried on its message events. */
export const TEAMS_PLATFORM = "teams";
const METADATA_URL = "https://login.botframework.com/v1/.well-known/openidconfiguration";
const ISSUER = "https://api.botframework.com", KEY_CACHE_MS = 3_600_000, SKEW_SEC = 300;
const DEFAULT_SERVICE_HOSTS = ["*.botframework.com", "smba.trafficmanager.net"];
/** Teams renders inline images of PNG, JPEG or GIF up to 1 MB; other files cannot go inline. */
const TEAMS_INLINE_IMAGE_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/gif"]);
const TEAMS_INLINE_IMAGE_MAX_BYTES = 1024 * 1024;
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const nonempty = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/**
 * Options for {@link createTeamsTokenVerifier}: the bot's Microsoft app id (the expected token audience), plus an
 * injectable `fetch` for the Bot Framework OpenID metadata and keys and an injectable clock for fixtures.
 */
export interface TeamsTokenVerifierOptions {
  readonly appId: string;
  readonly fetch?: typeof fetch;
  /** Millisecond clock for fixtures. */
  readonly now?: () => number;
}

/** Verify before parsing an activity. A cached key set lives for one hour; endorsements are not required. */
export function createTeamsTokenVerifier(options: TeamsTokenVerifierOptions) {
  const doFetch = options.fetch ?? fetch, now = options.now ?? Date.now;
  let keys = new Map<string, KeyObject>(), expiresAt = 0, loading: Promise<void> | undefined;
  const load = async () => {
    const started = now();
    const metadataResponse = await doFetch(METADATA_URL, { redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (!metadataResponse.ok) throw new Error("Teams authentication unavailable");
    const metadata = record(await metadataResponse.json());
    if (!nonempty(metadata?.jwks_uri)) throw new Error("Teams authentication unavailable");
    // Metadata is fetched only from Microsoft's fixed endpoint; do not follow arbitrary key locations.
    const uri = new URL(metadata.jwks_uri);
    if (uri.origin !== "https://login.botframework.com" || uri.username || uri.password || uri.hash) throw new Error("Teams authentication unavailable");
    const response = await doFetch(uri.href, { redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error("Teams authentication unavailable");
    const jwks = record(await response.json()), next = new Map<string, KeyObject>();
    if (!Array.isArray(jwks?.keys)) throw new Error("Teams authentication unavailable");
    for (const value of jwks.keys) {
      const jwk = record(value);
      if (!jwk || !nonempty(jwk.kid) || jwk.kty !== "RSA" || !nonempty(jwk.n) || !nonempty(jwk.e) ||
        (jwk.use !== undefined && jwk.use !== "sig") || (jwk.alg !== undefined && jwk.alg !== "RS256")) continue;
      try { next.set(jwk.kid, createPublicKey({ key: jwk as JsonWebKey, format: "jwk" })); } catch { /* Ignore an unusable key, not the other signing keys. */ }
    }
    keys = next; expiresAt = started + KEY_CACHE_MS;
  };
  return async (authorization: string | undefined): Promise<boolean> => {
    try {
      if (!options.appId || !authorization || authorization.length > 16_384) return false;
      const token = /^Bearer\s+(\S+)$/i.exec(authorization)?.[1], parts = token?.split(".");
      if (!parts || parts.length !== 3 || !parts.every(part => /^[A-Za-z0-9_-]+$/.test(part))) return false;
      const [head, body, signature] = parts as [string, string, string];
      const header = record(JSON.parse(Buffer.from(head, "base64url").toString("utf8")));
      const claims = record(JSON.parse(Buffer.from(body, "base64url").toString("utf8")));
      const seconds = now() / 1000;
      if (header?.alg !== "RS256" || !nonempty(header.kid) || claims?.iss !== ISSUER || claims.aud !== options.appId ||
        !finite(claims.exp) || !finite(claims.nbf) || seconds >= claims.exp + SKEW_SEC || claims.nbf > seconds + SKEW_SEC) return false;
      if (now() >= expiresAt) {
        loading ??= load().finally(() => { loading = undefined; });
        await loading;
      }
      const key = keys.get(header.kid);
      return key !== undefined && verify("RSA-SHA256", Buffer.from(`${head}.${body}`), { key, padding: constants.RSA_PKCS1_PADDING }, Buffer.from(signature, "base64url"));
    } catch { return false; }
  };
}

const FILE_DOWNLOAD_INFO = "application/vnd.microsoft.teams.file.download.info";
const FILE_TYPES: Readonly<Record<string, string>> = { pdf: "application/pdf", txt: "text/plain", csv: "text/csv", json: "application/json",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", mp3: "audio/mpeg", wav: "audio/wav" };
/** Image attachments (fetched with the bot token) and uploaded files (a download URL with its own grant); other attachments are not files. */
function teamsAttachments(value: unknown): readonly InboundAttachment[] {
  if (!Array.isArray(value)) return [];
  const found: InboundAttachment[] = [];
  for (const item of value.slice(0, 16)) {
    const attachment = record(item);
    const type = typeof attachment?.contentType === "string" ? attachment.contentType.trim().toLowerCase() : "";
    const name = nonempty(attachment?.name) ? attachment.name : undefined;
    if (type.startsWith("image/")) {
      found.push({ url: nonempty(attachment?.contentUrl) ? attachment.contentUrl : "", ...(name === undefined ? {} : { name }), mimeType: type, auth: "bot" });
    } else if (type === FILE_DOWNLOAD_INFO) {
      const content = record(attachment?.content), fileType = nonempty(content?.fileType) ? content.fileType.toLowerCase() : "";
      const mimeType = Object.hasOwn(FILE_TYPES, fileType) ? FILE_TYPES[fileType] : undefined;
      found.push({ url: nonempty(content?.downloadUrl) ? content.downloadUrl : "", ...(name === undefined ? {} : { name }),
        ...(mimeType === undefined ? {} : { mimeType }), auth: "none" });
    }
  }
  return found;
}

/** Decode only user text messages, or messages with image or file attachments. Conversation identity stays separate from activity/reply identity. */
export function decodeTeamsActivity(rawBody: string, appId?: string): MessageEvent | undefined {
  try {
    const activity = record(JSON.parse(rawBody)), from = record(activity?.from), recipient = record(activity?.recipient), conversation = record(activity?.conversation);
    // Tenant and sender fields are Teams identities only on the msteams channel (not Direct Line/Web Chat on the same bot).
    if (activity?.type !== "message" || activity.channelId !== "msteams" || (activity.text !== undefined && typeof activity.text !== "string") || !nonempty(activity.id) || !nonempty(conversation?.id) || !from ||
      from.role === "bot" || (nonempty(from.id) && from.id === recipient?.id) ||
      (appId !== undefined && (from.id === appId || from.id === `28:${appId}` || from.aadObjectId === appId))) return undefined;
    const userId = nonempty(from.aadObjectId) ? from.aadObjectId : from.id;
    if (!nonempty(userId)) return undefined;
    const attachments = teamsAttachments(activity.attachments);
    const text = (activity.text ?? "").replace(/<at\b(?<!<at\b(?:(?!<\/at>)[\s\S])*?<at)[^>]*>[\s\S]*?<\/at>/gi, "").trim();
    if (!text && attachments.length === 0) return undefined;
    const replyTo = nonempty(activity.replyToId) ? activity.replyToId : undefined;
    const chatType = conversation.conversationType === "personal" ? "dm" : conversation.conversationType === "channel" ? "channel" : "group";
    // A channel post is its own thread root; replies name it. Personal and group chats are one conversation thread.
    const threadId = chatType === "channel" ? replyTo ?? activity.id : replyTo ?? conversation.id;
    return { source: { platform: TEAMS_PLATFORM, chatId: conversation.id, userId, chatType, threadId },
      text, messageId: activity.id, replyToMessageId: replyTo ?? activity.id, ...(attachments.length > 0 ? { attachments } : {}) };
  } catch { return undefined; }
}

/** Host-only allow-list: exact DNS names or a leading `*.` for subdomains, never URL suffix matching. */
export function isTeamsServiceUrlAllowed(serviceUrl: string, allowedServiceHosts: readonly string[] = DEFAULT_SERVICE_HOSTS): boolean {
  try {
    const url = new URL(serviceUrl);
    return !url.search && !url.hash && hostAllowed(url, allowedServiceHosts);
  } catch { return false; }
}

/**
 * The same host rule for an attachment URL, which may carry a query (a download grant): https, no credentials, no port, and a
 * host on the allow-list (default the Bot Framework hosts).
 */
export function isTeamsAttachmentUrlAllowed(attachmentUrl: string, allowedServiceHosts: readonly string[] = DEFAULT_SERVICE_HOSTS): boolean {
  try { return hostAllowed(new URL(attachmentUrl), allowedServiceHosts); } catch { return false; }
}
function hostAllowed(url: URL, allowedServiceHosts: readonly string[]): boolean {
  const host = url.hostname.toLowerCase();
  return url.protocol === "https:" && !url.username && !url.password && !url.port &&
    allowedServiceHosts.some(value => {
      const rule = value.toLowerCase();
      // A wildcard needs at least two labels after the star: "*.com", "*." and "*" never match, whatever host code passes.
      if (rule.startsWith("*")) return rule.startsWith("*.") && rule.slice(2).split(".").filter(Boolean).length >= 2 && !rule.endsWith(".") &&
        host.endsWith(rule.slice(1)) && host.length > rule.length - 1;
      return host === rule;
    });
}

/**
 * Options for {@link createTeamsAdapter}: the bot's app id and password for the client-credentials grant, an optional
 * tenant (default `botframework.com`), the authenticated activity's service URL (checked against `allowedServiceHosts`,
 * default the Bot Framework hosts, before any credential request), injectable `fetch` and clock, and a host-only hook
 * that registers each issued access token with credential masking.
 */
export interface TeamsAdapterOptions {
  readonly appId: string;
  readonly appPassword: string;
  readonly tenantId?: string;
  /** Authenticated activity's service URL; validated before any credential request. */
  readonly serviceUrl: string;
  readonly allowedServiceHosts?: readonly string[];
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  /** Host credential redaction registry hook. Never forwarded to the project worker. */
  readonly onAccessToken?: (token: string) => void;
}

/** What Teams takes inline, for the not-sent notice. */
const TEAMS_ACCEPTED = "PNG, JPEG or GIF images (up to 1 MB)";
/**
 * The static rule Teams has for a file: only a PNG, JPEG or GIF image of at most 1 MB goes inline. A file past it is
 * `platform_type` (the type) or `platform_size` (over 1 MB), and nothing is sent for it.
 */
export function fileRefusal(file: OutboundFile): FileNotSent | undefined {
  const known = { filename: file.filename, mimeType: file.mimeType, bytes: file.data.byteLength, platform: "Teams" };
  if (!TEAMS_INLINE_IMAGE_TYPES.has(file.mimeType)) return { ...known, reason: "platform_type", accepted: TEAMS_ACCEPTED };
  if (file.data.byteLength > TEAMS_INLINE_IMAGE_MAX_BYTES) return { ...known, reason: "platform_size", limitBytes: TEAMS_INLINE_IMAGE_MAX_BYTES };
  return undefined;
}

/** Text and Adaptive Card replies; one service URL and one cached/coalesced client-credentials grant. */
export function createTeamsAdapter(options: TeamsAdapterOptions): PlatformAdapter & {
  /** Show the "typing" indicator in a conversation (Teams displays it for about 3 seconds). Resolves false on any failure; the typing request times out after 5 seconds (a token fetch, when one is needed first, after 10); never throws. */
  showTyping(chatId: string): Promise<boolean>;
  sendCard(chatId: string, card: Record<string, unknown>, replyTo: string): Promise<SendResult>;
  /** The current bot access token, for downloading an attachment that needs it. Never log or echo it. */
  accessToken(): Promise<string>;
  updateCard(chatId: string, messageId: string, card: Record<string, unknown>): Promise<SendResult>;
  /** Replace the text of a sent message (PUT of the activity). */
  edit(chatId: string, activityId: string, text: string): Promise<SendResult>;
  /**
   * Delete a sent activity (Bot Framework Delete Activity, `DELETE v3/conversations/{conversationId}/activities/{activityId}`,
   * https://learn.microsoft.com/azure/bot-service/rest-api/bot-framework-rest-connector-api-reference#delete-activity).
   * A delete posts no message, so it does not notify. Teams does not document whether a stream still open can be deleted; a
   * refusal is returned, not thrown.
   */
  remove(chatId: string, activityId: string): Promise<SendResult>;
  /** POST an activity to the conversation without a reply target (stream typing and final activities). A 201 `{id}` returns `messageId`; a 202 with any body is success. */
  streamActivity(chatId: string, body: Record<string, unknown>): Promise<SendResult>;
} {
  if (!isTeamsServiceUrlAllowed(options.serviceUrl, options.allowedServiceHosts)) throw new Error("Invalid Teams service URL");
  const tenant = (Object.hasOwn(options, "tenantId") ? options.tenantId : undefined) ?? "botframework.com";
  if (!options.appId || !options.appPassword || !/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(tenant)) throw new Error("Invalid Teams configuration");
  const base = new URL(options.serviceUrl); base.pathname = `${base.pathname.replace(/\/$/, "")}/`;
  const doFetch = options.fetch ?? fetch, now = options.now ?? Date.now;
  let cached: { value: string; expiresAt: number } | undefined, pending: Promise<string> | undefined;
  const getToken = async (): Promise<string> => {
    if (cached && now() < cached.expiresAt) return cached.value;
    pending ??= (async () => {
      const started = now();
      const response = await doFetch(`https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000), headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "client_credentials", client_id: options.appId, client_secret: options.appPassword,
          scope: "https://api.botframework.com/.default" }).toString()
      });
      if (!response.ok) { await response.body?.cancel(); throw new Error("Teams delivery failed"); }
      const body = record(await response.json());
      if (!nonempty(body?.access_token) || /[\r\n]/.test(body.access_token) || !finite(body.expires_in) || body.expires_in <= 0 ||
        (body.token_type !== undefined && (typeof body.token_type !== "string" || body.token_type.toLowerCase() !== "bearer"))) throw new Error("Teams delivery failed");
      options.onAccessToken?.(body.access_token);
      cached = { value: body.access_token, expiresAt: started + body.expires_in * 1000 };
      return cached.value;
    })().finally(() => { pending = undefined; });
    return pending;
  };
  const activity = async (method: "POST" | "PUT" | "DELETE", chatId: string, activityId: string | undefined, body?: Record<string, unknown>): Promise<SendResult> => {
    try {
      if (!chatId || !activityId) throw new Error("Teams delivery failed");
      const url = new URL(`v3/conversations/${pathSegment(chatId)}/activities/${pathSegment(activityId)}`, base);
      const token = await getToken();
      const response = await doFetch(url.href, { method, redirect: "error", signal: AbortSignal.timeout(60_000),
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, ...(method === "DELETE" ? {} : { body: JSON.stringify(body) }) });
      if (!response.ok) {
        if (response.status === 401) cached = undefined;
        await response.body?.cancel();
        // A throttle or a server error says to try again (Retry-After is the wait); any other refusal is final.
        if (transientStatus(response.status)) { const wait = retryAfterMs(response.headers); return { success: false, error: "Teams delivery failed", retryable: true, ...(wait !== undefined ? { retryAfterMs: wait } : {}) }; }
        throw new Error("Teams delivery failed");
      }
      if (method !== "POST") { await response.body?.cancel(); return { success: true, messageId: activityId }; }
      const value = record(await response.json());
      if (!nonempty(value?.id)) throw new Error("Teams delivery failed");
      return { success: true, messageId: value.id };
    } catch { return { success: false, error: "Teams delivery failed", retryable: false }; }
  };
  const streamActivity = async (chatId: string, body: Record<string, unknown>): Promise<SendResult> => {
    try {
      if (!chatId) throw new Error("Teams delivery failed");
      const url = new URL(`v3/conversations/${pathSegment(chatId)}/activities`, base);
      const token = await getToken();
      const response = await doFetch(url.href, { method: "POST", redirect: "error", signal: AbortSignal.timeout(60_000),
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
      if (!response.ok) {
        if (response.status === 401) cached = undefined;
        await response.body?.cancel();
        if (transientStatus(response.status)) { const wait = retryAfterMs(response.headers); return { success: false, error: "Teams delivery failed", retryable: true, ...(wait !== undefined ? { retryAfterMs: wait } : {}) }; }
        throw new Error("Teams delivery failed");
      }
      let id: unknown;
      try { id = record(JSON.parse(await response.text()))?.id; } catch { id = undefined; }
      return { success: true, ...(nonempty(id) ? { messageId: id } : {}) };
    } catch { return { success: false, error: "Teams delivery failed", retryable: false }; }
  };
  const showTyping = async (chatId: string): Promise<boolean> => {
    try {
      if (!chatId) return false;
      const url = new URL(`v3/conversations/${pathSegment(chatId)}/activities`, base);
      const token = await getToken();
      const response = await doFetch(url.href, { method: "POST", redirect: "error", signal: AbortSignal.timeout(5_000),
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ type: "typing" }) });
      if (response.status === 401) cached = undefined;
      await response.body?.cancel();
      return response.ok;
    } catch { return false; }
  };
  const attachments = (card: Record<string, unknown>) => [{ contentType: "application/vnd.microsoft.card.adaptive", content: card }];
  return {
    platform: TEAMS_PLATFORM, maxMessageLength: 3900, showTyping, accessToken: getToken, streamActivity,
    edit: (chatId, activityId, text) => activity("PUT", chatId, activityId, { type: "message", id: activityId, text }),
    remove: (chatId, activityId) => activity("DELETE", chatId, activityId),
    send: (chatId, content, replyTo) => activity("POST", chatId, replyTo, { type: "message", text: content, replyToId: replyTo }),
    /**
     * Teams shows a PNG, JPEG or GIF image of at most 1 MB inline, as a base64 data URI attachment. Any other file is refused
     * here (`retryable: false`), before any request, so the reply carries the not-sent line in its place.
     */
    fileRefusal: fileRefusal,
    sendFile: (chatId, file, replyTo) => {
      const refused = fileRefusal(file);
      if (refused !== undefined) {
        return Promise.resolve({ success: false, error: "Teams takes only small images inline", retryable: false, refusal: refused.reason === "platform_size" ? "size" : "type" });
      }
      return activity("POST", chatId, replyTo, { type: "message", replyToId: replyTo, attachments: [{ contentType: file.mimeType,
        contentUrl: `data:${file.mimeType};base64,${Buffer.from(file.data).toString("base64")}`, name: file.filename }] });
    },
    sendCard: (chatId, card, replyTo) => activity("POST", chatId, replyTo, { type: "message", replyToId: replyTo, attachments: attachments(card) }),
    updateCard: (chatId, messageId, card) => activity("PUT", chatId, messageId, { type: "message", id: messageId, attachments: attachments(card) })
  };
}

// At the end so that no line above it moves (the docs cite this file by line number).
import { pathSegment } from "./path-segment.js";
