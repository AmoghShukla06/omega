import { createPublicKey, randomBytes, verify, type JsonWebKey } from "node:crypto";
import { hasMarkdownFormatting, toEmailHtml } from "../format/markdown.js";
import { fileNotSentNotice, withNotSentNotice, type FileNotSent } from "../files.js";
import type { OutboundFile } from "../types.js";

/** An authenticated Gmail Pub/Sub push, decoded by {@link decodeGmailPush}: the mailbox, its new history id and the push message id. */
export interface GmailPush {
  readonly emailAddress: string; readonly historyId: string; readonly messageId: string;
}
/** One inbound Gmail message as the adapter reads it: ids, sender, subject, reply-threading headers and plain text. */
export interface GmailInboundMessage {
  readonly id: string; readonly threadId: string; readonly from: string; readonly subject: string;
  /** RFC 2822 identity, distinct from the Gmail API's opaque message id. */
  readonly messageId: string; readonly references: string; readonly text: string;
  /**
   * The value of the TOPMOST Authentication-Results header when its authserv-id is `mx.google.com` (Google's own stamp), as
   * Gmail returned it. Absent when the topmost one is another server's, when more than one claims mx.google.com, when the
   * message has none, or when it holds a control character. A lower header is never searched for. The adapter does not
   * interpret it.
   */
  readonly authenticationResults?: string;
}
/**
 * Options for {@link createGmailAdapter}: the watched mailbox address; the Pub/Sub push audience and service account
 * that every push token must match; the OAuth client and refresh token used to read and reply; injectable `fetch`
 * and clock; a default delivery cancellation signal; and a host-only hook that registers refreshed tokens with
 * credential masking.
 */
export interface GmailAdapterOptions {
  readonly address: string; readonly pushAudience: string; readonly pushServiceAccount: string;
  readonly clientId: string; readonly clientSecret: string; readonly refreshToken: string;
  readonly fetch?: typeof fetch; readonly now?: () => number;
  /** Default delivery cancellation; a host-only accessToken signal overrides it. */
  readonly signal?: AbortSignal;
  /** Host-only hook for registering refreshed tokens with credential masking. */
  readonly onAccessToken?: (value: string) => void;
}
/** A new message that starts a Gmail thread of its own: one recipient mailbox, a plain subject line and plain text. */
export interface GmailOutboundMessage {
  /** Exactly one bare mailbox address (no display name, no list). */
  readonly to: string;
  /** A non-empty subject without control characters; non-ASCII is sent RFC 2047 encoded. */
  readonly subject: string;
  /** The plain-text body, sent as UTF-8. */
  readonly text: string;
}
/**
 * Where Gmail filed a message sent by `send`: its Gmail message and thread ids and the RFC 2822 Message-ID the adapter
 * generated, so later mail can reply into that thread with `reply`.
 */
export interface GmailSentMessage {
  /** Gmail API message id of the sent message. */
  readonly id: string;
  /** Gmail thread id the message started. */
  readonly threadId: string;
  /** The RFC 2822 Message-ID the adapter generated, including angle brackets. */
  readonly messageId: string;
}
/** Messages added to the mailbox since a history id, and the history id to resume from next time. */
export interface GmailHistory {
  readonly historyId: string; readonly messages: readonly GmailInboundMessage[];
}
const fault = () => new Error("Gmail channel operation failed");
/**
 * The attachments one reply carries in all, counted in file bytes. Gmail's upload limit is 36,700,160 bytes for the whole
 * message, and base64 with line breaks makes a file about 1.37 times larger, which leaves room for the text and its HTML part.
 */
const GMAIL_ATTACHMENTS_MAX_BYTES = 20 * 1024 * 1024;
/** A MIME parameter value: quoted when it is printable ASCII, otherwise RFC 2231 UTF-8 percent-encoding. */
function mimeParameter(name: string, value: string): string {
  if (/^[\x20-\x7e]+$/.test(value) && !/["\\]/.test(value)) return `${name}="${value}"`;
  return `${name}*=UTF-8''${encodeURIComponent(value).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}
const historyId = (value: unknown): value is string => typeof value === "string" && /^[0-9]{1,64}$/.test(value);
const safeHeader = (value: string) => !/[\x00-\x1f\x7f]/.test(value);
function mailbox(value: string): string | undefined {
  if (!safeHeader(value)) return undefined;
  let display = "", candidate = "", commentDepth = 0;
  let quoted = false, escaped = false, angle = false, closed = false;
  // Comments and quoted display names have independent escapes; neither may hide a top-level list.
  for (const char of value) {
    if (escaped) { escaped = false; continue; }
    if (commentDepth) {
      if (char === "\\") escaped = true;
      else if (char === "(") commentDepth++;
      else if (char === ")") commentDepth--;
      continue;
    }
    if (quoted) {
      if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === "(") {
      commentDepth = 1;
      if (angle) candidate += " "; else if (!closed) display += " ";
      continue;
    }
    if (char === ")" || char === "\\") return undefined;
    if (char === '"') {
      if (angle || closed) return undefined;
      quoted = true; display += " "; continue;
    }
    if (!angle && /[,;:]/.test(char)) return undefined;
    if (char === "<") {
      if (angle || closed || display.includes("@")) return undefined;
      angle = true; continue;
    }
    if (char === ">") {
      if (!angle) return undefined;
      angle = false; closed = true; continue;
    }
    if (angle) candidate += char;
    else if (closed) { if (char.trim()) return undefined; }
    else display += char;
  }
  if (quoted || escaped || commentDepth || angle) return undefined;
  candidate = (closed ? candidate : display).trim();
  return candidate && /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(candidate)
    ? candidate.toLowerCase() : undefined;
}
function decode(data: string): string {
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(data) || data.length % 4 === 1) throw fault();
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(data, "base64url"));
}
/** Decode only after authenticating the push. Gmail history ids are opaque decimal strings, never JS numbers. */
export function decodeGmailPush(raw: string): GmailPush | undefined {
  try {
    const body = JSON.parse(raw) as { message?: { data?: unknown; messageId?: unknown } };
    if (typeof body.message?.data !== "string" || typeof body.message.messageId !== "string" || !body.message.messageId) return undefined;
    const data = JSON.parse(decode(body.message.data)) as { emailAddress?: unknown; historyId?: unknown };
    if (typeof data.emailAddress !== "string" || !mailbox(data.emailAddress) || !historyId(data.historyId)) return undefined;
    return { emailAddress: data.emailAddress.toLowerCase(), historyId: data.historyId, messageId: body.message.messageId };
  } catch { return undefined; }
}
interface GmailPart {
  readonly mimeType?: string; readonly filename?: string; readonly body?: { readonly data?: string };
  readonly headers?: readonly { readonly name: string; readonly value: string }[]; readonly parts?: readonly GmailPart[];
}
interface GoogleMessage {
  readonly id?: string; readonly threadId?: string; readonly labelIds?: readonly string[]; readonly payload?: GmailPart;
}
interface GoogleHistory {
  readonly historyId?: string; readonly nextPageToken?: string;
  readonly history?: readonly { readonly messagesAdded?: readonly { readonly message?: { readonly id?: string } }[] }[];
}
function header(part: GmailPart, name: string): string {
  return part.headers?.find(item => item.name.toLowerCase() === name.toLowerCase())?.value ?? "";
}
/**
 * Google's own stamp: the TOPMOST Authentication-Results header, and only when its authserv-id is exactly mx.google.com.
 * A lower header is never searched for (a sender can add its own below or, if Google's is missing, on top). Two headers
 * claiming mx.google.com are ambiguous, so neither counts.
 */
function googleAuthenticationResults(part: GmailPart): string | undefined {
  const results = (part.headers ?? []).filter(item => item.name.toLowerCase() === "authentication-results");
  const google = (value: unknown) => typeof value === "string" && /^mx\.google\.com(?:[ \t]+\d+)?[ \t]*(?:;|$)/i.test(value.trimStart());
  const top = results[0];
  if (top === undefined || !google(top.value) || results.filter(item => google(item.value)).length !== 1) return undefined;
  // Control characters (a folded or CRLF-split value), line separators and an oversized value make it unreadable.
  return safeHeader(top.value) && top.value.length <= 4_096 && !/[\u2028\u2029]/.test(top.value) ? top.value : undefined;
}
function textBody(part: GmailPart, depth = 0): { text: string; plain: boolean } | undefined {
  if (depth > 32 || part.filename || header(part, "content-disposition").split(";", 1)[0]!.trim().toLowerCase() === "attachment") return undefined;
  const bodies: { text: string; plain: boolean }[] = [];
  if (part.body?.data && (part.mimeType === "text/plain" || part.mimeType === "text/html")) {
    // Decode each part independently so unusable content cannot discard its siblings.
    try {
      const plain = part.mimeType === "text/plain", decoded = decode(part.body.data);
      const text = plain ? decoded.trim() : stripHtml(decoded);
      if (text) bodies.push({ text, plain });
    } catch { /* Skip this part only. */ }
  }
  for (const child of part.parts ?? []) {
    const body = textBody(child, depth + 1);
    if (body) bodies.push(body);
  }
  // Alternatives are representations; all other containers hold cumulative sections.
  if (part.mimeType === "multipart/alternative") return bodies.find(body => body.plain) ?? bodies[0];
  const text = bodies.map(body => body.text).join("\n");
  return text ? { text, plain: bodies.some(body => body.plain) } : undefined;
}
function stripHtml(html: string): string {
  return withoutComments(withoutHiddenElements(html))
    .replace(/<(?:br|\/p|\/div|\/li)\b(?<!<(?:br|\/p|\/div|\/li)\b[^>]*?<(?:br|\/p|\/div|\/li))[^>]*>/gi, "\n").replace(/<(?<!<[^>]*?<)[^>]*>/g, "")
    .replace(/&(?:amp|lt|gt|quot|apos|nbsp|#\d+|#x[0-9a-f]+);/gi, entity => {
      const named: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'", "&nbsp;": " " };
      if (entity[1] !== "#") return named[entity.toLowerCase()] ?? entity;
      const code = entity[2]?.toLowerCase() === "x" ? parseInt(entity.slice(3, -1), 16) : Number(entity.slice(2, -1));
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "";
    }).trim();
}
function inbound(message: GoogleMessage, address: string): GmailInboundMessage | undefined {
  if (!message.id || !message.threadId || !message.payload || message.labelIds?.some(label => label === "SENT" || label === "DRAFT")) return undefined;
  if ((message.payload.headers ?? []).filter(item => item.name.toLowerCase() === "from").length !== 1) return undefined;
  const from = mailbox(header(message.payload, "from"));
  if (!from || from === address) return undefined;
  const messageId = header(message.payload, "message-id"), references = header(message.payload, "references"), subject = header(message.payload, "subject");
  if (!messageId || ![messageId, references, subject].every(safeHeader)) return undefined;
  const text = textBody(message.payload)?.text;
  if (!text) return undefined;
  const authenticationResults = googleAuthenticationResults(message.payload);
  return { id: message.id, threadId: message.threadId, from, messageId, references, subject, text,
    ...(authenticationResults === undefined ? {} : { authenticationResults }) };
}

/** Google transport with instance-local JWKS and OAuth caches. No credential or provider error body escapes. */
export function createGmailAdapter(options: GmailAdapterOptions) {
  const doFetch = options.fetch ?? fetch, now = options.now ?? Date.now, address = mailbox(options.address);
  if (!address || !options.pushAudience || !options.pushServiceAccount || !options.clientId || !options.clientSecret || !options.refreshToken) throw fault();
  type GoogleKey = JsonWebKey & { readonly kid?: string; readonly alg?: string; readonly use?: string };
  let keys: GoogleKey[] = [], keysUntil = 0, keysLoading: Promise<void> | undefined;
  let token: { value: string; until: number } | undefined, refreshing: Promise<string> | undefined;
  const requestSignal = (timeout: number) => options.signal === undefined ? AbortSignal.timeout(timeout)
    : AbortSignal.any([options.signal, AbortSignal.timeout(timeout)]);
  async function json(url: string | URL, init: RequestInit, timeout = 60_000): Promise<unknown> {
    try {
      const response = await doFetch(url, { ...init, redirect: "error", signal: init.signal ?? requestSignal(timeout) });
      if (!response.ok) { await response.body?.cancel(); throw fault(); }
      return await response.json();
    } catch { throw fault(); }
  }
  async function loadKeys() {
    keysLoading ??= (async () => {
      const response = await doFetch("https://www.googleapis.com/oauth2/v3/certs", { redirect: "error", signal: requestSignal(2_000) });
      if (!response.ok) { await response.body?.cancel(); throw fault(); }
      const body = await response.json() as { keys?: GoogleKey[] };
      if (!Array.isArray(body.keys)) throw fault();
      keys = body.keys.filter(key => key && key.kty === "RSA" && typeof key.kid === "string" && typeof key.n === "string" && typeof key.e === "string"
        && (key.alg === undefined || key.alg === "RS256") && (key.use === undefined || key.use === "sig"));
      const seconds = Number(/max-age=(\d+)/i.exec(response.headers.get("cache-control") ?? "")?.[1] ?? 3600);
      keysUntil = now() + Math.min(seconds, 86_400) * 1000;
    })();
    try { await keysLoading; } finally { keysLoading = undefined; }
  }
  async function accessToken(signal?: AbortSignal): Promise<string> {
    if (token && now() < token.until) return token.value;
    refreshing ??= (async () => {
      const body = await json("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
        ...(signal === undefined ? {} : { signal }),
        body: new URLSearchParams({ grant_type: "refresh_token", client_id: options.clientId, client_secret: options.clientSecret, refresh_token: options.refreshToken }).toString() }) as { access_token?: unknown; expires_in?: unknown };
      if (typeof body.access_token !== "string" || !body.access_token || typeof body.expires_in !== "number" || !Number.isFinite(body.expires_in) || body.expires_in <= 0) throw fault();
      options.onAccessToken?.(body.access_token);
      token = { value: body.access_token, until: now() + Math.max(0, body.expires_in - Math.min(60, body.expires_in / 10)) * 1000 };
      return token.value;
    })();
    try { return await refreshing; } finally { refreshing = undefined; }
  }
  async function api(path: string, init: RequestInit = {}): Promise<unknown> {
    const value = await accessToken();
    return json(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, { ...init,
      headers: { "content-type": "application/json", authorization: `Bearer ${value}` } });
  }
  /** Send a whole RFC 822 message through Gmail's upload URI (`uploadType=multipart`): the JSON metadata, then the message. */
  async function uploadMessage(metadata: Record<string, string>, raw: string): Promise<unknown> {
    const value = await accessToken();
    // The boundary is random hex after a fixed prefix, and the message's own boundaries use other prefixes.
    const boundary = `omega-upload-${randomBytes(16).toString("hex")}`;
    const body = [`--${boundary}`, "Content-Type: application/json; charset=UTF-8", "", JSON.stringify(metadata), `--${boundary}`,
      "Content-Type: message/rfc822", "", raw, `--${boundary}--`, ""].join("\r\n");
    return json("https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=multipart", { method: "POST",
      headers: { "content-type": `multipart/related; boundary=${boundary}`, authorization: `Bearer ${value}` }, body });
  }

  return {
    /** Host-only token provider; an optional lifecycle signal overrides delivery cancellation without replacing the cache or credential hook. */
    accessToken,
    async verifyPush(authorization: string | undefined): Promise<boolean> {
      try {
        if (!authorization || authorization.length > 16_384) return false;
        const match = /^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/i.exec(authorization);
        if (!match) return false;
        const head = JSON.parse(decode(match[1]!)) as { alg?: unknown; kid?: unknown };
        const claims = JSON.parse(decode(match[2]!)) as { iss?: unknown; aud?: unknown; email?: unknown; email_verified?: unknown; exp?: unknown; iat?: unknown; nbf?: unknown };
        const seconds = now() / 1000;
        if (head.alg !== "RS256" || typeof head.kid !== "string" || !head.kid ||
          (claims.iss !== "accounts.google.com" && claims.iss !== "https://accounts.google.com") || claims.aud !== options.pushAudience ||
          claims.email !== options.pushServiceAccount || claims.email_verified !== true || typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp < seconds - 300 ||
          [claims.iat, claims.nbf].some(time => time !== undefined && (typeof time !== "number" || !Number.isFinite(time) || time > seconds + 300))) return false;
        if (now() >= keysUntil || !keys.some(key => key.kid === head.kid)) await loadKeys();
        const key = keys.find(key => key.kid === head.kid);
        return key !== undefined && verify("RSA-SHA256", Buffer.from(`${match[1]}.${match[2]}`), createPublicKey({ key, format: "jwk" }), Buffer.from(match[3]!, "base64url"));
      } catch { return false; }
    },
    async readHistory(startHistoryId: string): Promise<GmailHistory> {
      try {
        if (!historyId(startHistoryId)) throw fault();
        const ids = new Set<string>(), pages = new Set<string>();
        let cursor = startHistoryId, pageToken: string | undefined;
        do {
          const query = new URLSearchParams({ startHistoryId, historyTypes: "messageAdded" });
          if (pageToken) query.set("pageToken", pageToken);
          const body = await api(`history?${query}`) as GoogleHistory;
          if (!historyId(body.historyId)) throw fault();
          if (BigInt(body.historyId) > BigInt(cursor)) cursor = body.historyId;
          for (const record of body.history ?? []) for (const added of record.messagesAdded ?? []) {
            if (typeof added.message?.id === "string" && added.message.id) ids.add(added.message.id);
          }
          pageToken = body.nextPageToken;
          if (pageToken && (typeof pageToken !== "string" || pages.has(pageToken) || pages.size >= 100)) throw fault();
          if (pageToken) pages.add(pageToken);
        } while (pageToken);
        const messages: GmailInboundMessage[] = [];
        for (const id of ids) {
          const message = await api(`messages/${pathSegment(id)}?format=full`) as GoogleMessage;
          if (message.id !== id) throw fault();
          // Undecodable or malformed content skips this message only; systemic history/OAuth errors still fail.
          let decoded: GmailInboundMessage | undefined;
          try { decoded = inbound(message, address); } catch { decoded = undefined; }
          if (decoded) messages.push(decoded);
        }
        return { historyId: cursor, messages };
      } catch { throw fault(); }
    },
    /**
     * Send a new message that starts its own Gmail thread, addressed to exactly one mailbox, with a random Message-ID.
     * Refuses header control characters and anything but a single address; no provider error body escapes.
     */
    async send(message: GmailOutboundMessage): Promise<GmailSentMessage> {
      try {
        const to = mailbox(message.to);
        if (!to || to !== message.to.toLowerCase() || !safeHeader(message.subject) || !message.subject) throw fault();
        const messageId = `<omega-${randomBytes(16).toString("hex")}@${address.slice(address.lastIndexOf("@") + 1)}>`;
        const encodedSubject = /[^\x20-\x7e]/.test(message.subject) ? `=?UTF-8?B?${Buffer.from(message.subject).toString("base64")}?=` : message.subject;
        const raw = [`From: ${address}`, `To: ${to}`, `Subject: ${encodedSubject}`, `Message-ID: ${messageId}`, "MIME-Version: 1.0",
          "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "",
          Buffer.from(message.text).toString("base64").match(/.{1,76}/g)?.join("\r\n") ?? ""].join("\r\n");
        const sent = await api("messages/send", { method: "POST", body: JSON.stringify({ raw: Buffer.from(raw).toString("base64url") }) }) as { id?: unknown; threadId?: unknown };
        if (typeof sent.id !== "string" || !sent.id || typeof sent.threadId !== "string" || !sent.threadId) throw fault();
        return { id: sent.id, threadId: sent.threadId, messageId };
      } catch { throw fault(); }
    },
    /**
     * Reply in the message's Gmail thread. With `format: "markdown"` (the default), text that holds Markdown formatting goes
     * as multipart/alternative: the text itself as text/plain and a text/html part built from it, whose every tag is
     * generated (HTML in the text is escaped, not passed through). Text with nothing to convert, and any text with
     * `format: "plain"`, goes as one text/plain part. With `files`, the reply is one multipart/mixed message sent through the
     * upload URI: that body, then each file as a base64 attachment while their bytes total at most 20 MiB; a file past that
     * is named in a `Not attached:` notice with the Gmail limit, after the text when some file is attached and before it when none is.
     */
    async reply(message: GmailInboundMessage, text: string, replyOptions?: { readonly format?: "markdown" | "plain"; readonly files?: readonly OutboundFile[] }): Promise<void> {
      try {
        // Files go as attachments while their bytes total at most 20 MiB; each one past that is named in the notice.
        const attached: OutboundFile[] = [], refused: FileNotSent[] = [];
        let total = 0;
        for (const file of replyOptions?.files ?? []) {
          if (!safeHeader(file.filename) || !safeHeader(file.mimeType) || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(file.mimeType)) throw fault();
          if (total + file.data.byteLength > GMAIL_ATTACHMENTS_MAX_BYTES) {
            refused.push({ filename: file.filename, mimeType: file.mimeType, bytes: file.data.byteLength, reason: "platform_total", platform: "Gmail", limitBytes: GMAIL_ATTACHMENTS_MAX_BYTES });
            continue;
          }
          total += file.data.byteLength; attached.push(file);
        }
        const content = refused.length > 0 ? withNotSentNotice(text, fileNotSentNotice(refused), attached.length > 0) : text;
        if (![message.from, message.subject, message.messageId, message.references, options.address].every(safeHeader) || !message.threadId || !message.messageId) throw fault();
        const to = mailbox(message.from);
        if (!to) throw fault();
        const subject = /^re:/i.test(message.subject) ? message.subject : `Re: ${message.subject}`;
        const encodedSubject = /[^\x20-\x7e]/.test(subject) ? `=?UTF-8?B?${Buffer.from(subject).toString("base64")}?=` : subject;
        const head = [`From: ${address}`, `To: ${to}`, `Subject: ${encodedSubject}`, `In-Reply-To: ${message.messageId}`,
          `References: ${[message.references, message.messageId].filter(Boolean).join(" ")}`, "MIME-Version: 1.0"];
        const encoded = (value: string) => Buffer.from(value).toString("base64").match(/.{1,76}/g)?.join("\r\n") ?? "";
        const plain = ["Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", encoded(content)];
        let body: string[];
        if (replyOptions?.format !== "plain" && hasMarkdownFormatting(content)) {
          // Base64 never holds "-", so the boundary cannot occur inside a part.
          const boundary = `omega-alt-${randomBytes(12).toString("hex")}`;
          body = [`Content-Type: multipart/alternative; boundary="${boundary}"`, "", `--${boundary}`, ...plain, `--${boundary}`,
            "Content-Type: text/html; charset=UTF-8", "Content-Transfer-Encoding: base64", "", encoded(toEmailHtml(content)), `--${boundary}--`, ""];
        } else body = plain;
        if (attached.length === 0) {
          const raw = [...head, ...body].join("\r\n");
          await api("messages/send", { method: "POST", body: JSON.stringify({ threadId: message.threadId, raw: Buffer.from(raw).toString("base64url") }) });
          return;
        }
        // multipart/mixed: the reply text first, then one base64 attachment part per file.
        const mixed = `omega-mixed-${randomBytes(12).toString("hex")}`, parts = [`--${mixed}`, ...body];
        for (const file of attached) {
          parts.push(`--${mixed}`, `Content-Type: ${file.mimeType}; ${mimeParameter("name", file.filename)}`,
            `Content-Disposition: attachment; ${mimeParameter("filename", file.filename)}`, "Content-Transfer-Encoding: base64", "",
            Buffer.from(file.data).toString("base64").match(/.{1,76}/g)?.join("\r\n") ?? "");
        }
        const raw = [...head, `Content-Type: multipart/mixed; boundary="${mixed}"`, "", ...parts, `--${mixed}--`, ""].join("\r\n");
        await uploadMessage({ threadId: message.threadId }, raw);
      } catch { throw fault(); }
    }
  };
}

// At the end so that no line above it moves (the docs cite this file by line number).
import { pathSegment } from "./path-segment.js";

/** `html` without its script, style and head elements: each goes from its opening tag to the next closing tag of its name. */
function withoutHiddenElements(html: string): string {
  const next = new Map<string, { start: number; end: number } | null>();
  const closer = (name: string, from: number): { start: number; end: number } | null => {
    let found = next.get(name);
    if (found === undefined || (found !== null && found.start < from)) {
      const pattern = new RegExp(`</${name}\\s*>`, "gi");
      pattern.lastIndex = from;
      const match = pattern.exec(html);
      found = match === null ? null : { start: match.index, end: pattern.lastIndex };
      next.set(name, found);
    }
    return found;
  };
  const openers = /<(script|style|head)\b/gi;
  let kept = "";
  let at = 0;
  let tagEnd = -1;
  for (let opener = openers.exec(html); opener !== null; opener = openers.exec(html)) {
    if (tagEnd < openers.lastIndex) tagEnd = html.indexOf(">", openers.lastIndex);
    if (tagEnd === -1) break;
    const close = closer(opener[1]!.toLowerCase(), tagEnd + 1);
    if (close === null) continue;
    kept += html.slice(at, opener.index);
    at = close.end;
    openers.lastIndex = at;
  }
  return kept + html.slice(at);
}

/** `html` without its comments. What follows the last `-->` holds none, so it is not searched. */
function withoutComments(html: string): string {
  const end = html.lastIndexOf("-->") + 3;
  return end < 3 ? html : html.slice(0, end).replace(/<!--[^]*?-->/g, "") + html.slice(end);
}
