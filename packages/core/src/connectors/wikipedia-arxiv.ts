/**
 * Wikipedia and arXiv connector: read-only tools that let an agent search Wikipedia, read a page's
 * summary or plain-text extract, search arXiv and read one arXiv paper's metadata. Neither service
 * needs an account or a key.
 *
 * - Wikipedia: the Action API (`/w/api.php`) for search and extracts, the REST API
 *   (`/api/rest_v1/page/summary/`) for summaries, on `https://<language>.wikipedia.org`.
 * - arXiv: the export API (`https://export.arxiv.org/api/query`), which answers in Atom XML. A small
 *   tolerant parser ({@link parseArxivAtomFeed}) reads it; no XML dependency is added.
 *
 * Every request goes through an injected `fetch` (default `globalThis.fetch`, looked up per call), with
 * a timeout and the run's abort signal, a byte cap on the response, and capped result counts and
 * text sizes ({@link WIKIPEDIA_ARXIV_LIMITS}). Results are projected to compact JSON. A failure is a
 * {@link WikipediaArxivError} that carries only an HTTP status and a vendor error code: never the
 * response body, the request URL or the caller's input.
 *
 * Politeness: every request sends a `User-Agent` (Wikipedia also gets `Api-User-Agent`, because a
 * browser refuses to set `User-Agent`); set `userAgent` to name your application and a contact.
 * Calls to arXiv are spaced at least `arxivMinIntervalMs` apart (default 3 seconds, as arXiv asks),
 * across every arXiv tool of one toolkit.
 *
 * Option, input and vendor JSON fields are read as own properties only, so a polluted
 * `Object.prototype` never supplies one.
 */

import { ownField, regExpTest, setOwn } from "../own-fields.js";
import type { JsonObject, ToolAnnotations, ToolDefinition, ToolExecutionContext } from "../types.js";

// ---------------------------------------------------------------------------
// Limits and defaults
// ---------------------------------------------------------------------------

/**
 * The caps and defaults of the Wikipedia and arXiv tools. A requested count or size above its cap is
 * reduced to the cap; it is not refused.
 */
export const WIKIPEDIA_ARXIV_LIMITS = Object.freeze({
  /** Per-request timeout, in milliseconds, unless `timeoutMs` says otherwise. */
  timeoutMs: 15_000,
  /** Minimum time between the starts of two arXiv requests, unless `arxivMinIntervalMs` says otherwise. */
  arxivMinIntervalMs: 3_000,
  /** The `User-Agent` (and Wikipedia `Api-User-Agent`) sent when `userAgent` is not set. */
  defaultUserAgent: "omega-core-wikipedia-arxiv/1.0",
  /** The Wikipedia language edition used when neither the call nor `language` names one. */
  defaultLanguage: "en",
  /** `wikipedia_search` results per call when `limit` is not given. */
  wikipediaSearchDefaultResults: 5,
  /** The most `wikipedia_search` results one call returns. */
  wikipediaSearchMaxResults: 20,
  /** The largest `wikipedia_search` `offset`. */
  wikipediaSearchMaxOffset: 10_000,
  /** Characters of a `wikipedia_extract` text when `maxChars` is not given (or the toolkit cap, if lower). */
  wikipediaExtractDefaultChars: 8_000,
  /** The toolkit cap on a `wikipedia_extract` text when `extractMaxChars` is not set. */
  wikipediaExtractMaxChars: 20_000,
  /** The highest `extractMaxChars` a toolkit accepts. */
  wikipediaExtractCeilingChars: 100_000,
  /** `arxiv_search` results per call when `maxResults` is not given. */
  arxivSearchDefaultResults: 10,
  /** The most `arxiv_search` results one call returns. */
  arxivSearchMaxResults: 50,
  /** The largest `arxiv_search` `start`. */
  arxivMaxStart: 10_000,
  /** Characters of an arXiv abstract a result keeps (`summaryTruncated` marks a cut). */
  arxivAbstractMaxChars: 5_000,
  /** Author names an arXiv result keeps (`authorCount` gives the full count when it is higher). */
  arxivMaxAuthors: 50,
  /** The longest search query or page title a call accepts, in characters. */
  maxQueryChars: 300,
  /** The largest response body read, in bytes; a larger one fails with `response_too_large`. */
  responseMaxBytes: 4 * 1024 * 1024
});

// ---------------------------------------------------------------------------
// Transport types
// ---------------------------------------------------------------------------

/** What the connector passes to its `fetch`: always a `GET` with these headers and an abort signal. */
export interface WikipediaArxivRequestInit {
  /** Always `GET`: every tool only reads. */
  readonly method: "GET";
  /** `User-Agent` and `Accept`, plus `Api-User-Agent` for Wikipedia. */
  readonly headers: Record<string, string>;
  /** Fires on the request timeout or when the run is cancelled. */
  readonly signal: AbortSignal;
  /** Redirects are followed (Wikipedia redirects a summary to its canonical title). */
  readonly redirect: "follow";
}

/** The part of a fetch `Response` the connector reads. */
export interface WikipediaArxivResponse {
  /** The HTTP status. */
  readonly status: number;
  /** The body stream; when present it is read up to the byte cap. */
  readonly body?: ReadableStream<Uint8Array> | null;
  /** The whole body as text; used when there is no `body` stream. */
  text(): Promise<string>;
}

/** A `fetch` the connector can call: `globalThis.fetch` fits, and so does a test double. */
export type WikipediaArxivFetch = (url: string, init: WikipediaArxivRequestInit) => Promise<WikipediaArxivResponse>;

/** Options for {@link createWikipediaArxivTools}, {@link createWikipediaTools} and {@link createArxivTools}. */
export interface WikipediaArxivToolsOptions {
  /** The fetch every request goes through. Default: `globalThis.fetch`, looked up at each call. */
  readonly fetch?: WikipediaArxivFetch;
  /**
   * Sent as `User-Agent`, and to Wikipedia also as `Api-User-Agent` (browsers forbid setting
   * `User-Agent`). Name your application and a contact, as the Wikimedia policy asks, for example
   * `my-app/1.0 (ops@example.org)`. Printable ASCII, at most 256 characters. Default:
   * `WIKIPEDIA_ARXIV_LIMITS.defaultUserAgent`.
   */
  readonly userAgent?: string;
  /** Wikipedia language edition (subdomain) such as `en`, `de` or `simple`, when a call names none. Default `en`. */
  readonly language?: string;
  /** Per-request timeout in milliseconds, covering the response body too. Default 15,000. */
  readonly timeoutMs?: number;
  /**
   * Minimum milliseconds between the starts of two arXiv requests, shared by the toolkit's arXiv tools
   * and applied in call order. arXiv asks for about 3 seconds; `0` turns spacing off. Default 3,000.
   */
  readonly arxivMinIntervalMs?: number;
  /** The clock the arXiv spacing reads, in milliseconds. Default `Date.now`. */
  readonly now?: () => number;
  /** How the arXiv spacing waits. Default: a timer that ends early, with a rejection, when `signal` aborts. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** The cap on a `wikipedia_extract` text, in characters: 1 to 100,000. Default 20,000. */
  readonly extractMaxChars?: number;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * A failed Wikipedia or arXiv request. It carries only the HTTP `status` (`0` when no response
 * arrived) and a short `code`: the vendor's error code (`not_found`, `missingtitle`, `badvalue`,
 * `incorrect_id_format`, ...) or one of `timeout`, `aborted`, `network_error`, `invalid_response`,
 * `response_too_large`, `rate_limited` and `http_error`. The message names the service, the status and
 * the code, never the response body, the request URL or the caller's input, and the error has no
 * `cause`.
 */
export class WikipediaArxivError extends Error {
  /** The HTTP status, or `0` when the request got no response (timeout, abort, network failure). */
  readonly status: number;
  /** The vendor's error code, or the connector's own code for a failure with none. */
  readonly code: string;

  /**
   * @param service - `"Wikipedia"` or `"arXiv"`, named in the message.
   * @param status - The HTTP status, or `0`.
   * @param code - The error code; anything but a short identifier becomes `http_error`.
   */
  constructor(service: "Wikipedia" | "arXiv", status: number, code: string) {
    const safeCode = safeErrorCode(code) ?? "http_error";
    const safeStatus = Number.isInteger(status) && status >= 0 && status <= 999 ? status : 0;
    super(safeStatus === 0 ? `${service} request failed (${safeCode}).` : `${service} request failed (HTTP ${safeStatus}, ${safeCode}).`);
    this.status = safeStatus;
    this.code = safeCode;
  }
}
Object.defineProperty(WikipediaArxivError.prototype, "name", { value: "WikipediaArxivError", writable: true, enumerable: false, configurable: true });

function safeErrorCode(code: unknown): string | undefined {
  return typeof code === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u.test(code) ? code : undefined;
}

// ---------------------------------------------------------------------------
// Atom parsing (arXiv)
// ---------------------------------------------------------------------------

/** One arXiv paper as {@link parseArxivAtomFeed} reads it from an Atom `<entry>`. */
export interface ArxivEntry {
  /** The arXiv id with its version, such as `2101.00001v2` or `hep-th/9901001v1`; `""` when the entry has none. */
  readonly id: string;
  /** The title, whitespace collapsed. */
  readonly title: string;
  /** Author names in feed order; empty names are dropped. */
  readonly authors: readonly string[];
  /** The abstract, whitespace collapsed; `""` when the entry has none. */
  readonly summary: string;
  /** When the first version was submitted (ISO 8601), when the feed says. */
  readonly published?: string;
  /** When the latest version was submitted (ISO 8601), when the feed says. */
  readonly updated?: string;
  /** The primary category, such as `cs.LG`, when the feed says. */
  readonly primaryCategory?: string;
  /** Every category term, without repeats. */
  readonly categories: readonly string[];
  /** The abstract page, as an `https://arxiv.org/` URL, when the feed links one. */
  readonly absUrl?: string;
  /** The PDF, as an `https://arxiv.org/` URL, when the feed links one. */
  readonly pdfUrl?: string;
  /** The DOI, when the feed says. */
  readonly doi?: string;
  /** The journal reference, when the feed says. */
  readonly journalRef?: string;
  /** The authors' comment (pages, figures), when the feed says. */
  readonly comment?: string;
}

/** An arXiv Atom feed as {@link parseArxivAtomFeed} reads it. */
export interface ArxivFeed {
  /** `opensearch:totalResults`, when present. */
  readonly totalResults?: number;
  /** `opensearch:startIndex`, when present. */
  readonly startIndex?: number;
  /** `opensearch:itemsPerPage`, when present. */
  readonly itemsPerPage?: number;
  /** The paper entries; an error entry is not among them. */
  readonly entries: readonly ArxivEntry[];
  /**
   * Set when the feed holds arXiv's error entry (its id is under `/api/errors`). `code` is the error
   * name from that id with any echoed input removed, such as `incorrect_id_format`.
   */
  readonly error?: { readonly code: string };
}

interface XmlElement {
  readonly attributes: string;
  readonly inner: string;
}

interface ProtectedXml {
  readonly text: string;
  readonly cdata: readonly string[];
}

const PLACEHOLDER = "\u0000";

/**
 * Removes comments and replaces each CDATA section with a placeholder, in one linear pass, so that
 * element scanning never looks inside either. An unclosed comment or CDATA section runs to the end.
 */
function protectXml(xml: string): ProtectedXml {
  const source = xml.split(PLACEHOLDER).join("");
  const cdata: string[] = [];
  let text = "";
  let at = 0;
  while (at < source.length) {
    const mark = source.indexOf("<!", at);
    if (mark < 0) {
      text += source.slice(at);
      break;
    }
    text += source.slice(at, mark);
    if (source.startsWith("<![CDATA[", mark)) {
      const end = source.indexOf("]]>", mark + 9);
      cdata.push(end < 0 ? source.slice(mark + 9) : source.slice(mark + 9, end));
      text += `${PLACEHOLDER}${cdata.length - 1}${PLACEHOLDER}`;
      at = end < 0 ? source.length : end + 3;
    } else if (source.startsWith("<!--", mark)) {
      const end = source.indexOf("-->", mark + 4);
      at = end < 0 ? source.length : end + 3;
    } else {
      text += "<!";
      at = mark + 2;
    }
  }
  return { text, cdata };
}

function isXmlNameChar(code: number): boolean {
  return (code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a) || (code >= 0x30 && code <= 0x39)
    || code === 0x5f || code === 0x2e || code === 0x2d || code === 0x3a;
}

function isXmlNameStart(code: number): boolean {
  return (code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a) || code === 0x5f;
}

function isWhitespace(char: string | undefined): boolean {
  return char !== undefined && /\s/u.test(char);
}

const XML_PREFIX = /^[A-Za-z_][\w.-]*$/u;

/** Whether the tag name `tag` is `local` or `prefix:local`. */
function isTagNamed(tag: string, local: string): boolean {
  if (tag === local) return true;
  if (!tag.endsWith(`:${local}`)) return false;
  return XML_PREFIX.test(tag.slice(0, tag.length - local.length - 1));
}

interface OpenTag {
  readonly start: number;
  readonly tag: string;
  readonly nameEnd: number;
  /** The index of the tag's `>`, or -1 when the tag is never closed. */
  readonly end: number;
}

/**
 * The next `<local` or `<prefix:local` open tag at or after `from`, by a linear `indexOf` scan (no
 * backtracking regex). `undefined` when there is none.
 */
function nextOpenTag(xml: string, local: string, from: number): OpenTag | undefined {
  let at = from;
  for (;;) {
    const start = xml.indexOf("<", at);
    if (start < 0) return undefined;
    let nameEnd = start + 1;
    while (nameEnd < xml.length && isXmlNameChar(xml.charCodeAt(nameEnd))) nameEnd += 1;
    const after = xml[nameEnd];
    const tag = xml.slice(start + 1, nameEnd);
    if ((after === "/" || after === ">" || isWhitespace(after)) && isTagNamed(tag, local)) {
      return { start, tag, nameEnd, end: xml.indexOf(">", nameEnd) };
    }
    at = nameEnd > start + 1 ? nameEnd : start + 1;
  }
}

/**
 * Every `<local>` or `<prefix:local>` element in `xml`, outermost first: its attribute text and its
 * inner text (empty for a self-closing tag). Scanning stops at a tag or element that is never closed,
 * and every step is an `indexOf` from the last position, so the scan is linear in `xml`.
 */
function xmlElements(xml: string, local: string, limit = Number.POSITIVE_INFINITY): XmlElement[] {
  const found: XmlElement[] = [];
  let at = 0;
  while (found.length < limit) {
    const open = nextOpenTag(xml, local, at);
    if (open === undefined || open.end < 0) break;
    const attributes = xml.slice(open.nameEnd, open.end);
    if (attributes.endsWith("/")) {
      found.push({ attributes: attributes.slice(0, -1), inner: "" });
      at = open.end + 1;
      continue;
    }
    const close = xml.indexOf(`</${open.tag}`, open.end + 1);
    if (close < 0) break;
    found.push({ attributes, inner: xml.slice(open.end + 1, close) });
    const end = xml.indexOf(">", close);
    at = end < 0 ? xml.length : end + 1;
  }
  return found;
}

/** The attributes of a tag (`name="value"` or `name='value'`), first occurrence wins; one linear pass. */
function xmlAttributes(attributes: string): Map<string, string> {
  const values = new Map<string, string>();
  const length = attributes.length;
  let at = 0;
  while (at < length) {
    if (!isXmlNameStart(attributes.charCodeAt(at))) {
      at += 1;
      continue;
    }
    let nameEnd = at + 1;
    while (nameEnd < length && isXmlNameChar(attributes.charCodeAt(nameEnd))) nameEnd += 1;
    const name = attributes.slice(at, nameEnd);
    at = nameEnd;
    let cursor = nameEnd;
    while (isWhitespace(attributes[cursor])) cursor += 1;
    if (attributes[cursor] !== "=") continue;
    cursor += 1;
    while (isWhitespace(attributes[cursor])) cursor += 1;
    const quote = attributes[cursor];
    if (quote !== "\"" && quote !== "'") continue;
    const close = attributes.indexOf(quote, cursor + 1);
    if (close < 0) continue;
    if (!values.has(name)) values.set(name, decodeEntities(attributes.slice(cursor + 1, close)));
    at = close + 1;
  }
  return values;
}

/** `fragment` without its `<...>` tags, in one linear pass; an unclosed `<` and what follows are kept. */
function stripTags(fragment: string): string {
  let text = "";
  let at = 0;
  for (;;) {
    const open = fragment.indexOf("<", at);
    if (open < 0) return text + fragment.slice(at);
    const close = fragment.indexOf(">", open + 1);
    if (close < 0) return text + fragment.slice(at);
    text += fragment.slice(at, open);
    at = close + 1;
  }
}

const NAMED_ENTITIES = new Map<string, string>([["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", "\""], ["apos", "'"], ["nbsp", " "]]);
const ENTITY_PATTERN = /&(#[xX][0-9a-fA-F]{1,8}|#[0-9]{1,10}|[A-Za-z][A-Za-z0-9]{0,31});/gu;

/** Decodes the five XML entities, `&nbsp;` and numeric references; an unknown named entity is kept as written. */
function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(ENTITY_PATTERN, (whole: string, name: string) => {
    if (name.startsWith("#")) {
      const point = name[1] === "x" || name[1] === "X" ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
      const valid = Number.isInteger(point) && point > 0 && point <= 0x10ffff && (point < 0xd800 || point > 0xdfff);
      return valid ? String.fromCodePoint(point) : "�";
    }
    return NAMED_ENTITIES.get(name) ?? whole;
  });
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

/** Drops markup tags and decodes entities: the plain text of an HTML or XML fragment. */
function plainText(fragment: string): string {
  return collapseWhitespace(decodeEntities(stripTags(fragment)));
}

/** The text of an element's inner XML: CDATA kept literally, the rest without tags and with entities decoded. */
function elementText(inner: string, cdata: readonly string[]): string {
  const parts = inner.split(PLACEHOLDER);
  let text = "";
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index] ?? "";
    if (index % 2 === 1 && /^\d+$/u.test(part)) text += cdata[Number(part)] ?? "";
    else text += decodeEntities(stripTags(part));
  }
  return collapseWhitespace(text);
}

function firstText(xml: string, local: string, cdata: readonly string[]): string | undefined {
  const element = xmlElements(xml, local, 1)[0];
  return element === undefined ? undefined : elementText(element.inner, cdata);
}

function firstCount(xml: string, local: string, cdata: readonly string[]): number | undefined {
  const text = firstText(xml, local, cdata);
  return text !== undefined && /^\d{1,9}$/u.test(text) ? Number(text) : undefined;
}

/** An arXiv link as an `https://arxiv.org/` URL, or `undefined` for a link to anywhere else. */
function arxivUrl(href: string | undefined): string | undefined {
  if (href === undefined) return undefined;
  const match = /^https?:\/\/(?:www\.)?arxiv\.org(\/[^\s"<>]*)$/u.exec(href.trim());
  return match === null ? undefined : `https://arxiv.org${match[1] ?? ""}`;
}

/** The error name from an arXiv error entry id, with the echoed input (`_for_...`) removed. */
function arxivErrorCode(id: string): string {
  const fragment = id.slice(id.indexOf("#") + 1);
  const cut = fragment.indexOf("_for_");
  const name = (cut < 0 ? fragment : fragment.slice(0, cut)).toLowerCase();
  const match = /^[a-z][a-z0-9_]{0,63}/u.exec(name);
  return match === null ? "arxiv_error" : match[0].replace(/_+$/u, "") || "arxiv_error";
}

function parseEntry(inner: string, cdata: readonly string[]): ArxivEntry {
  const rawId = firstText(inner, "id", cdata) ?? "";
  const id = rawId.replace(/^https?:\/\/(?:www\.)?arxiv\.org\/abs\//u, "");
  const authors: string[] = [];
  for (const author of xmlElements(inner, "author")) {
    const name = firstText(author.inner, "name", cdata);
    if (name !== undefined && name.length > 0) authors.push(name);
  }
  let absUrl: string | undefined;
  let pdfUrl: string | undefined;
  for (const link of xmlElements(inner, "link")) {
    const attributes = xmlAttributes(link.attributes);
    const href = arxivUrl(attributes.get("href"));
    if (href === undefined) continue;
    if (pdfUrl === undefined && (attributes.get("title") === "pdf" || attributes.get("type") === "application/pdf")) pdfUrl = href;
    else if (absUrl === undefined && attributes.get("rel") === "alternate") absUrl = href;
  }
  const categories: string[] = [];
  for (const category of xmlElements(inner, "category")) {
    const term = xmlAttributes(category.attributes).get("term")?.trim();
    if (term !== undefined && term.length > 0 && !categories.includes(term)) categories.push(term);
  }
  const primaryElement = xmlElements(inner, "primary_category", 1)[0];
  const primaryCategory = primaryElement === undefined ? undefined : xmlAttributes(primaryElement.attributes).get("term")?.trim();
  const entry: {
    -readonly [K in keyof ArxivEntry]: ArxivEntry[K];
  } = {
    id,
    title: firstText(inner, "title", cdata) ?? "",
    authors,
    summary: firstText(inner, "summary", cdata) ?? "",
    categories
  };
  const optional: ReadonlyArray<readonly ["published" | "updated" | "doi" | "journalRef" | "comment", string]> = [
    ["published", "published"], ["updated", "updated"], ["doi", "doi"], ["journalRef", "journal_ref"], ["comment", "comment"]
  ];
  for (const [key, local] of optional) {
    const value = firstText(inner, local, cdata);
    if (value !== undefined && value.length > 0) entry[key] = value;
  }
  if (primaryCategory !== undefined && primaryCategory.length > 0) entry.primaryCategory = primaryCategory;
  if (absUrl !== undefined) entry.absUrl = absUrl;
  if (pdfUrl !== undefined) entry.pdfUrl = pdfUrl;
  return entry;
}

/**
 * Reads an arXiv export API Atom feed without an XML library. It is tolerant: namespace prefixes
 * (`atom:entry`), single- or double-quoted attributes, CDATA sections, comments, the XML entities and
 * numeric character references, and missing elements are all accepted, and text that is not Atom
 * gives an empty feed. arXiv's error entry becomes `error` with only its code. Nothing is capped here;
 * the tools cap what they return.
 */
export function parseArxivAtomFeed(xml: string): ArxivFeed {
  const { text, cdata } = protectXml(typeof xml === "string" ? xml : "");
  const entries: ArxivEntry[] = [];
  let error: { readonly code: string } | undefined;
  for (const element of xmlElements(text, "entry")) {
    const rawId = firstText(element.inner, "id", cdata) ?? "";
    if (/^https?:\/\/(?:www\.)?arxiv\.org\/api\/errors/u.test(rawId)) {
      error ??= { code: arxivErrorCode(rawId) };
      continue;
    }
    entries.push(parseEntry(element.inner, cdata));
  }
  const feed: { -readonly [K in keyof ArxivFeed]: ArxivFeed[K] } = { entries };
  const head = text.slice(0, nextOpenTag(text, "entry", 0)?.start ?? text.length);
  const totalResults = firstCount(head, "totalResults", cdata);
  const startIndex = firstCount(head, "startIndex", cdata);
  const itemsPerPage = firstCount(head, "itemsPerPage", cdata);
  if (totalResults !== undefined) feed.totalResults = totalResults;
  if (startIndex !== undefined) feed.startIndex = startIndex;
  if (itemsPerPage !== undefined) feed.itemsPerPage = itemsPerPage;
  if (error !== undefined) feed.error = error;
  return feed;
}

// ---------------------------------------------------------------------------
// Options and inputs
// ---------------------------------------------------------------------------

interface ResolvedOptions {
  readonly fetch: WikipediaArxivFetch;
  readonly userAgent: string;
  readonly language: string;
  readonly timeoutMs: number;
  readonly arxivMinIntervalMs: number;
  readonly now: () => number;
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly extractMaxChars: number;
}

const LANGUAGE_PATTERN = /^[a-z][a-z0-9]{1,11}(?:-[a-z0-9]{1,8}){0,2}$/u;

function isLanguage(value: unknown): value is string {
  return typeof value === "string" && value.length <= 20 && LANGUAGE_PATTERN.test(value);
}

const defaultFetch: WikipediaArxivFetch = (url, init) => globalThis.fetch(url, init);

/** A timer that resolves after `ms`, or rejects as soon as `signal` aborts. */
function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new Error("aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * A caller-supplied object's (options, tool input) own property `key`, never one it inherits from any
 * prototype, including an `Object.create` base or a class prototype; `undefined` when it is not its own.
 */
function callerField<T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined;
function callerField(value: object, key: PropertyKey): unknown;
function callerField(value: object, key: PropertyKey): unknown {
  return Object.hasOwn(value, key) ? ownField(value, key) : undefined;
}

function optionNumber(options: WikipediaArxivToolsOptions, key: "timeoutMs" | "arxivMinIntervalMs" | "extractMaxChars", fallback: number, min: number, max: number): number {
  const value = callerField(options, key);
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new TypeError(`Wikipedia/arXiv tools: ${key} must be a number from ${min} to ${max}.`);
  }
  return value;
}

function resolveOptions(options: WikipediaArxivToolsOptions | undefined): ResolvedOptions {
  const source: WikipediaArxivToolsOptions = options ?? {};
  const fetch = callerField(source, "fetch");
  if (fetch !== undefined && typeof fetch !== "function") throw new TypeError("Wikipedia/arXiv tools: fetch must be a function.");
  const userAgent = callerField(source, "userAgent");
  if (userAgent !== undefined && (typeof userAgent !== "string" || userAgent.trim().length === 0 || userAgent.length > 256 || !/^[\x20-\x7e]+$/u.test(userAgent))) {
    throw new TypeError("Wikipedia/arXiv tools: userAgent must be 1 to 256 printable ASCII characters.");
  }
  const language = callerField(source, "language");
  if (language !== undefined && !isLanguage(language)) {
    throw new TypeError("Wikipedia/arXiv tools: language must be a Wikipedia language code such as en, de or simple.");
  }
  const now = callerField(source, "now");
  if (now !== undefined && typeof now !== "function") throw new TypeError("Wikipedia/arXiv tools: now must be a function.");
  const sleep = callerField(source, "sleep");
  if (sleep !== undefined && typeof sleep !== "function") throw new TypeError("Wikipedia/arXiv tools: sleep must be a function.");
  const limits = WIKIPEDIA_ARXIV_LIMITS;
  return {
    fetch: fetch ?? defaultFetch,
    userAgent: userAgent?.trim() ?? limits.defaultUserAgent,
    language: language ?? limits.defaultLanguage,
    timeoutMs: optionNumber(source, "timeoutMs", limits.timeoutMs, 1, 600_000),
    arxivMinIntervalMs: optionNumber(source, "arxivMinIntervalMs", limits.arxivMinIntervalMs, 0, 600_000),
    now: now ?? Date.now,
    sleep: sleep ?? defaultSleep,
    extractMaxChars: Math.floor(optionNumber(source, "extractMaxChars", limits.wikipediaExtractMaxChars, 1, limits.wikipediaExtractCeilingChars))
  };
}

function inputString(tool: string, input: JsonObject, key: string, maxChars: number): string | undefined {
  const value = callerField(input, key);
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maxChars) {
    throw new TypeError(`${tool}: ${key} must be a non-empty string of at most ${maxChars} characters.`);
  }
  return value.trim();
}

function requiredString(tool: string, input: JsonObject, key: string): string {
  const value = inputString(tool, input, key, WIKIPEDIA_ARXIV_LIMITS.maxQueryChars);
  if (value === undefined) throw new TypeError(`${tool}: ${key} is required.`);
  return value;
}

function inputCount(tool: string, input: JsonObject, key: string, fallback: number, min: number, max: number): number {
  const value = callerField(input, key);
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) throw new TypeError(`${tool}: ${key} must be a number.`);
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function inputChoice<T extends string>(tool: string, input: JsonObject, key: string, choices: readonly T[], fallback: T): T {
  const value = callerField(input, key);
  if (value === undefined || value === null) return fallback;
  const match = choices.find((choice) => choice === value);
  if (match === undefined) throw new TypeError(`${tool}: ${key} must be one of ${choices.join(", ")}.`);
  return match;
}

function inputLanguage(tool: string, input: JsonObject, fallback: string): string {
  const value = callerField(input, "language");
  if (value === undefined || value === null) return fallback;
  if (!isLanguage(value)) throw new TypeError(`${tool}: language must be a Wikipedia language code such as en, de or simple.`);
  return value;
}

function pageTitle(tool: string, input: JsonObject): string {
  const title = requiredString(tool, input, "title");
  if (title.includes("|") || /[\u0000-\u001f\u007f]/u.test(title)) {
    throw new TypeError(`${tool}: title must be one page title, without "|" or control characters.`);
  }
  if (title === "." || title === "..") throw new TypeError(`${tool}: title must not be "." or "..".`);
  return title;
}

function callerSignal(context: ToolExecutionContext | undefined): AbortSignal | undefined {
  if (context === undefined || context === null || typeof context !== "object") return undefined;
  const signal = ownField(context, "signal");
  return signal instanceof AbortSignal ? signal : undefined;
}

// ---------------------------------------------------------------------------
// Vendor JSON, read as own properties
// ---------------------------------------------------------------------------

type Record_ = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is Record_ {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function field(value: unknown, key: string): unknown {
  return isRecord(value) ? ownField(value, key) : undefined;
}

function stringField(value: unknown, key: string): string | undefined {
  const found = field(value, key);
  return typeof found === "string" ? found : undefined;
}

function numberField(value: unknown, key: string): number | undefined {
  const found = field(value, key);
  return typeof found === "number" && Number.isFinite(found) ? found : undefined;
}

function arrayField(value: unknown, key: string): readonly unknown[] {
  const found = field(value, key);
  return Array.isArray(found) ? found : [];
}

function httpsUrl(value: string | undefined): string | undefined {
  return value !== undefined && value.startsWith("https://") && !/\s/u.test(value) ? value : undefined;
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

type Service = "Wikipedia" | "arXiv";

/** Whether `signal` has aborted, read fresh (a function call, so an earlier check never narrows it). */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && signal.aborted;
}

interface FetchedText {
  readonly status: number;
  readonly text: string;
}

function untilAborted<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const onAbort = () => reject(new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new Error("failed"));
      }
    );
  });
}

async function readCapped(service: Service, response: WikipediaArxivResponse, status: number): Promise<string> {
  const limit = WIKIPEDIA_ARXIV_LIMITS.responseMaxBytes;
  const stream = ownField(response, "body");
  if (stream !== undefined && stream !== null && typeof stream.getReader === "function") {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    let text = "";
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > limit) throw new WikipediaArxivError(service, status, "response_too_large");
        text += decoder.decode(chunk.value, { stream: true });
      }
      return text + decoder.decode();
    } finally {
      reader.cancel().catch(() => undefined);
    }
  }
  const text = await response.text();
  if (typeof text !== "string") throw new WikipediaArxivError(service, status, "invalid_response");
  if (new TextEncoder().encode(text).byteLength > limit) throw new WikipediaArxivError(service, status, "response_too_large");
  return text;
}

/**
 * One GET under the timeout and the caller's signal. Any failure that is not already a typed error
 * becomes `timeout`, `aborted` or `network_error`; the original error, which may hold the URL, is dropped.
 */
async function fetchText(service: Service, options: ResolvedOptions, url: string, headers: Record<string, string>, caller: AbortSignal | undefined): Promise<FetchedText> {
  if (isAborted(caller)) throw new WikipediaArxivError(service, 0, "aborted");
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs);
  const onCallerAbort = () => controller.abort();
  caller?.addEventListener("abort", onCallerAbort, { once: true });
  try {
    return await untilAborted((async () => {
      const fetchFn = options.fetch; // called unbound: a platform fetch such as window.fetch rejects any other receiver
      const response = await fetchFn(url, { method: "GET", headers, signal: controller.signal, redirect: "follow" });
      const status = ownField(response, "status");
      if (typeof status !== "number") throw new WikipediaArxivError(service, 0, "invalid_response");
      return { status, text: await readCapped(service, response, status) };
    })(), controller.signal);
  } catch (error) {
    if (timedOut) throw new WikipediaArxivError(service, 0, "timeout");
    if (isAborted(caller)) throw new WikipediaArxivError(service, 0, "aborted");
    if (error instanceof WikipediaArxivError) throw error;
    throw new WikipediaArxivError(service, 0, "network_error");
  } finally {
    clearTimeout(timer);
    caller?.removeEventListener("abort", onCallerAbort);
  }
}

function statusCode(status: number): string {
  return status === 429 ? "rate_limited" : "http_error";
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** The vendor's error code in a Wikipedia body: Action API `error.code`, REST `errorKey`, or the last segment of a REST error `type`. */
function wikipediaErrorCode(body: unknown, restShapes: boolean): string | undefined {
  const actionCode = safeErrorCode(stringField(field(body, "error"), "code"));
  if (actionCode !== undefined || !restShapes) return actionCode;
  const errorKey = safeErrorCode(stringField(body, "errorKey"));
  if (errorKey !== undefined) return errorKey;
  const type = stringField(body, "type");
  return type !== undefined && type.includes("/errors/") ? safeErrorCode(type.slice(type.lastIndexOf("/") + 1)) : undefined;
}

async function wikipediaJson(options: ResolvedOptions, url: string, caller: AbortSignal | undefined): Promise<unknown> {
  const headers = { "User-Agent": options.userAgent, "Api-User-Agent": options.userAgent, Accept: "application/json" };
  const { status, text } = await fetchText("Wikipedia", options, url, headers, caller);
  const body = parseJson(text);
  if (status < 200 || status > 299) throw new WikipediaArxivError("Wikipedia", status, wikipediaErrorCode(body, true) ?? statusCode(status));
  if (!isRecord(body)) throw new WikipediaArxivError("Wikipedia", status, "invalid_response");
  const code = wikipediaErrorCode(body, false);
  if (code !== undefined) throw new WikipediaArxivError("Wikipedia", status, code);
  return body;
}

/**
 * Orders the starts of arXiv requests by call order and keeps them at least `arxivMinIntervalMs` apart.
 * Only the starts are spaced: a slow response can still overlap the next request.
 */
function arxivSpacing(options: ResolvedOptions): (caller: AbortSignal | undefined) => Promise<void> {
  const now = options.now; // called unbound, like fetch, so performance.now and similar fit
  const sleep = options.sleep;
  let queue: Promise<unknown> = Promise.resolve();
  let lastStart: number | undefined;
  return async (caller) => {
    if (isAborted(caller)) throw new WikipediaArxivError("arXiv", 0, "aborted");
    const turn = queue.then(async () => {
      if (isAborted(caller)) return false;
      if (options.arxivMinIntervalMs > 0 && lastStart !== undefined) {
        const wait = lastStart + options.arxivMinIntervalMs - now();
        if (wait > 0) {
          try {
            await sleep(wait, caller);
          } catch {
            return false;
          }
        }
      }
      if (isAborted(caller)) return false;
      lastStart = now();
      return true;
    });
    queue = turn.catch(() => false);
    let started: boolean;
    try {
      started = caller === undefined ? await turn : await untilAborted(turn, caller);
    } catch {
      started = false;
    }
    if (!started) throw new WikipediaArxivError("arXiv", 0, "aborted");
  };
}

async function arxivFeed(options: ResolvedOptions, spacing: (caller: AbortSignal | undefined) => Promise<void>, params: URLSearchParams, caller: AbortSignal | undefined): Promise<ArxivFeed> {
  await spacing(caller);
  const headers = { "User-Agent": options.userAgent, Accept: "application/atom+xml" };
  const { status, text } = await fetchText("arXiv", options, `${ARXIV_ENDPOINT}?${params.toString()}`, headers, caller);
  const feed = parseArxivAtomFeed(text);
  if (feed.error !== undefined) throw new WikipediaArxivError("arXiv", status >= 400 ? status : 400, feed.error.code);
  if (status < 200 || status > 299) throw new WikipediaArxivError("arXiv", status, statusCode(status));
  if (nextOpenTag(text, "feed", 0) === undefined) throw new WikipediaArxivError("arXiv", status, "invalid_response");
  return feed;
}

const ARXIV_ENDPOINT = "https://export.arxiv.org/api/query";

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

function annotations(title: string): ToolAnnotations {
  return { title, readOnly: true, idempotent: true, openWorld: true, risk: "low" };
}

function wikipediaBase(language: string): string {
  return `https://${language}.wikipedia.org`;
}

function wikipediaPageUrl(language: string, title: string): string {
  return `${wikipediaBase(language)}/wiki/${encodeURIComponent(title.replaceAll(" ", "_"))}`;
}

function actionUrl(language: string, params: Record<string, string>): string {
  const query = new URLSearchParams(params);
  query.set("format", "json");
  query.set("formatversion", "2");
  query.set("origin", "*");
  return `${wikipediaBase(language)}/w/api.php?${query.toString()}`;
}

const LANGUAGE_SCHEMA: JsonObject = {
  type: "string",
  description: "Wikipedia language edition, such as en, de, fr or simple. Defaults to the toolkit's language."
};

function wikipediaSearchTool(options: ResolvedOptions): ToolDefinition {
  const limits = WIKIPEDIA_ARXIV_LIMITS;
  return {
    name: "wikipedia_search",
    description: `Search Wikipedia articles by keywords. Returns titles, page ids, URLs and short plain-text snippets (at most ${limits.wikipediaSearchMaxResults} per call).`,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1, maxLength: limits.maxQueryChars, description: "Search terms." },
        limit: { type: "integer", minimum: 1, maximum: limits.wikipediaSearchMaxResults, description: `Results to return (default ${limits.wikipediaSearchDefaultResults}).` },
        offset: { type: "integer", minimum: 0, maximum: limits.wikipediaSearchMaxOffset, description: "Skip this many results; pass nextOffset from a previous call for the next page." },
        language: LANGUAGE_SCHEMA
      },
      required: ["query"],
      additionalProperties: false
    },
    annotations: annotations("Search Wikipedia"),
    async execute(input, context) {
      const query = requiredString("wikipedia_search", input, "query");
      const limit = inputCount("wikipedia_search", input, "limit", limits.wikipediaSearchDefaultResults, 1, limits.wikipediaSearchMaxResults);
      const offset = inputCount("wikipedia_search", input, "offset", 0, 0, limits.wikipediaSearchMaxOffset);
      const language = inputLanguage("wikipedia_search", input, options.language);
      const url = actionUrl(language, {
        action: "query",
        list: "search",
        srsearch: query,
        srlimit: String(limit),
        sroffset: String(offset),
        srprop: "snippet|wordcount|timestamp"
      });
      const body = await wikipediaJson(options, url, callerSignal(context));
      const queryBlock = field(body, "query");
      const results: JsonObject[] = [];
      for (const hit of arrayField(queryBlock, "search").slice(0, limit)) {
        const title = stringField(hit, "title");
        if (title === undefined || title.length === 0) continue;
        const result: JsonObject = { title };
        const pageId = numberField(hit, "pageid");
        if (pageId !== undefined) result.pageId = pageId;
        setOwn(result, "url", wikipediaPageUrl(language, title));
        result.snippet = plainText(stringField(hit, "snippet") ?? "");
        const wordCount = numberField(hit, "wordcount");
        if (wordCount !== undefined) result.wordCount = wordCount;
        const timestamp = stringField(hit, "timestamp");
        if (timestamp !== undefined) result.timestamp = timestamp;
        results.push(result);
      }
      const output: JsonObject = {
        language,
        query,
        totalHits: numberField(field(queryBlock, "searchinfo"), "totalhits") ?? results.length,
        results
      };
      const nextOffset = numberField(field(body, "continue"), "sroffset");
      if (nextOffset !== undefined && Number.isInteger(nextOffset) && nextOffset > offset && nextOffset <= limits.wikipediaSearchMaxOffset) {
        output.nextOffset = nextOffset;
      }
      return output;
    }
  };
}

function wikipediaSummaryTool(options: ResolvedOptions): ToolDefinition {
  return {
    name: "wikipedia_summary",
    description: "Read the short summary of one Wikipedia page by its title: the lead paragraph as plain text, a one-line description and the page URL. Redirects are followed.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", minLength: 1, maxLength: WIKIPEDIA_ARXIV_LIMITS.maxQueryChars, description: "The page title, such as Alan Turing." },
        language: LANGUAGE_SCHEMA
      },
      required: ["title"],
      additionalProperties: false
    },
    annotations: annotations("Wikipedia page summary"),
    async execute(input, context) {
      const title = pageTitle("wikipedia_summary", input);
      const language = inputLanguage("wikipedia_summary", input, options.language);
      const url = `${wikipediaBase(language)}/api/rest_v1/page/summary/${encodeURIComponent(title.replaceAll(" ", "_"))}?redirect=true`;
      const body = await wikipediaJson(options, url, callerSignal(context));
      const output: JsonObject = { language, title: stringField(body, "title") ?? title };
      const pageId = numberField(body, "pageid");
      if (pageId !== undefined) output.pageId = pageId;
      const type = stringField(body, "type");
      if (type !== undefined) output.type = type;
      const description = stringField(body, "description");
      if (description !== undefined) output.description = description;
      output.extract = (stringField(body, "extract") ?? "").slice(0, options.extractMaxChars);
      const pageUrl = httpsUrl(stringField(field(field(body, "content_urls"), "desktop"), "page"));
      setOwn(output, "url", pageUrl ?? wikipediaPageUrl(language, stringField(body, "title") ?? title));
      const timestamp = stringField(body, "timestamp");
      if (timestamp !== undefined) output.timestamp = timestamp;
      return output;
    }
  };
}

function wikipediaExtractTool(options: ResolvedOptions): ToolDefinition {
  const cap = options.extractMaxChars;
  const fallback = Math.min(WIKIPEDIA_ARXIV_LIMITS.wikipediaExtractDefaultChars, cap);
  return {
    name: "wikipedia_extract",
    description: `Read the plain text of one Wikipedia page by its title, cut to maxChars (default ${fallback}, at most ${cap}). Set introOnly for the lead section only. Redirects are followed.`,
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", minLength: 1, maxLength: WIKIPEDIA_ARXIV_LIMITS.maxQueryChars, description: "The page title, such as Alan Turing." },
        maxChars: { type: "integer", minimum: 1, maximum: cap, description: `Characters of text to return (default ${fallback}).` },
        introOnly: { type: "boolean", description: "Return only the lead section." },
        language: LANGUAGE_SCHEMA
      },
      required: ["title"],
      additionalProperties: false
    },
    annotations: annotations("Wikipedia page text"),
    async execute(input, context) {
      const title = pageTitle("wikipedia_extract", input);
      const maxChars = inputCount("wikipedia_extract", input, "maxChars", fallback, 1, cap);
      const introOnly = callerField(input, "introOnly") === true;
      const language = inputLanguage("wikipedia_extract", input, options.language);
      const params: Record<string, string> = {
        action: "query",
        prop: "extracts|info",
        inprop: "url",
        explaintext: "1",
        exsectionformat: "plain",
        redirects: "1",
        titles: title
      };
      if (introOnly) params.exintro = "1";
      const body = await wikipediaJson(options, actionUrl(language, params), callerSignal(context));
      const page = arrayField(field(body, "query"), "pages")[0];
      if (!isRecord(page)) throw new WikipediaArxivError("Wikipedia", 200, "invalid_response");
      if (field(page, "missing") === true) throw new WikipediaArxivError("Wikipedia", 404, "missingtitle");
      if (field(page, "invalid") === true) throw new WikipediaArxivError("Wikipedia", 400, "invalidtitle");
      const resolvedTitle = stringField(page, "title") ?? title;
      const full = stringField(page, "extract") ?? "";
      const text = full.slice(0, maxChars);
      const output: JsonObject = { language, title: resolvedTitle };
      const pageId = numberField(page, "pageid");
      if (pageId !== undefined) output.pageId = pageId;
      setOwn(output, "url", httpsUrl(stringField(page, "fullurl")) ?? wikipediaPageUrl(language, resolvedTitle));
      output.text = text;
      output.chars = text.length;
      output.totalChars = full.length;
      output.truncated = text.length < full.length;
      return output;
    }
  };
}

const ARXIV_FIELDED_QUERY = /(?:^|[\s(])(?:ti|au|abs|co|jr|cat|rn|id|all|submittedDate):/u;
const ARXIV_CATEGORY = /^[a-z][a-z-]{0,15}(?:\.[A-Za-z][A-Za-z-]{0,15})?$/u;
const ARXIV_NEW_ID = /^\d{4}\.\d{4,5}(?:v\d{1,3})?$/u;
const ARXIV_OLD_ID = /^[a-z][a-z-]{0,15}(?:\.[A-Z]{2})?\/\d{7}(?:v\d{1,3})?$/u;
const ARXIV_SORT_BY = ["relevance", "lastUpdatedDate", "submittedDate"] as const;
const ARXIV_SORT_ORDER = ["descending", "ascending"] as const;

/** The `search_query` for free-text terms (each must appear) or a fielded query passed as written. */
function arxivSearchQuery(query: string | undefined, category: string | undefined): string {
  let terms: string | undefined;
  if (query !== undefined) {
    if (ARXIV_FIELDED_QUERY.test(query)) terms = query;
    else {
      const words = query.split(/\s+/u).map((word) => word.replace(/["()]/gu, "")).filter((word) => word.length > 0);
      if (words.length > 0) terms = words.map((word) => `all:${word}`).join(" AND ");
    }
  }
  if (terms === undefined && category === undefined) throw new TypeError("arxiv_search: give a query, a category, or both.");
  if (category === undefined) return terms ?? "";
  return terms === undefined ? `cat:${category}` : `(${terms}) AND cat:${category}`;
}

/** An arXiv id from any spelling a reader pastes: a bare id, `arXiv:<id>`, or an abs or pdf URL. */
function arxivId(raw: string): string | undefined {
  let id = raw.trim().replace(/^arxiv:/iu, "");
  const url = /^https?:\/\/(?:www\.|export\.)?arxiv\.org\/(?:abs|pdf)\/(.+?)(?:\.pdf)?\/?$/u.exec(id);
  if (url !== null) id = url[1] ?? "";
  return regExpTest(ARXIV_NEW_ID, id) || regExpTest(ARXIV_OLD_ID, id) ? id : undefined;
}

function arxivResult(entry: ArxivEntry): JsonObject {
  const limits = WIKIPEDIA_ARXIV_LIMITS;
  const result: JsonObject = { id: entry.id, title: entry.title, authors: entry.authors.slice(0, limits.arxivMaxAuthors) };
  if (entry.authors.length > limits.arxivMaxAuthors) result.authorCount = entry.authors.length;
  result.summary = entry.summary.slice(0, limits.arxivAbstractMaxChars);
  if (entry.summary.length > limits.arxivAbstractMaxChars) result.summaryTruncated = true;
  const optional: Array<[string, string | undefined]> = [
    ["published", entry.published], ["updated", entry.updated], ["primaryCategory", entry.primaryCategory]
  ];
  for (const [key, value] of optional) if (value !== undefined) result[key] = value;
  result.categories = [...entry.categories];
  const links: Array<[string, string | undefined]> = [
    ["absUrl", entry.absUrl ?? (entry.id.length > 0 ? `https://arxiv.org/abs/${entry.id}` : undefined)],
    ["pdfUrl", entry.pdfUrl], ["doi", entry.doi], ["journalRef", entry.journalRef], ["comment", entry.comment]
  ];
  for (const [key, value] of links) if (value !== undefined) result[key] = value;
  return result;
}

function arxivSearchTool(options: ResolvedOptions, spacing: (caller: AbortSignal | undefined) => Promise<void>): ToolDefinition {
  const limits = WIKIPEDIA_ARXIV_LIMITS;
  return {
    name: "arxiv_search",
    description: "Search arXiv papers. Free-text terms must all appear; a fielded query (ti:, au:, abs:, cat:, all: with AND, OR, ANDNOT) is passed as written. Returns ids, titles, authors, abstracts, categories and abs/pdf links.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1, maxLength: limits.maxQueryChars, description: "Search terms, or an arXiv fielded query such as au:hinton AND ti:boltzmann." },
        category: { type: "string", description: "Restrict to one arXiv category, such as cs.LG, math.CO or hep-th." },
        maxResults: { type: "integer", minimum: 1, maximum: limits.arxivSearchMaxResults, description: `Results to return (default ${limits.arxivSearchDefaultResults}).` },
        start: { type: "integer", minimum: 0, maximum: limits.arxivMaxStart, description: "Skip this many results; pass nextStart from a previous call for the next page." },
        sortBy: { type: "string", enum: [...ARXIV_SORT_BY], description: "Sort key (default relevance)." },
        sortOrder: { type: "string", enum: [...ARXIV_SORT_ORDER], description: "Sort direction (default descending)." }
      },
      additionalProperties: false
    },
    annotations: annotations("Search arXiv"),
    async execute(input, context) {
      const query = inputString("arxiv_search", input, "query", limits.maxQueryChars);
      const category = inputString("arxiv_search", input, "category", 40);
      if (category !== undefined && !ARXIV_CATEGORY.test(category)) throw new TypeError("arxiv_search: category must be an arXiv category such as cs.LG or hep-th.");
      const maxResults = inputCount("arxiv_search", input, "maxResults", limits.arxivSearchDefaultResults, 1, limits.arxivSearchMaxResults);
      const start = inputCount("arxiv_search", input, "start", 0, 0, limits.arxivMaxStart);
      const sortBy = inputChoice("arxiv_search", input, "sortBy", ARXIV_SORT_BY, "relevance");
      const sortOrder = inputChoice("arxiv_search", input, "sortOrder", ARXIV_SORT_ORDER, "descending");
      const params = new URLSearchParams({
        search_query: arxivSearchQuery(query, category),
        start: String(start),
        max_results: String(maxResults),
        sortBy,
        sortOrder
      });
      const feed = await arxivFeed(options, spacing, params, callerSignal(context));
      const results = feed.entries.filter((entry) => entry.title.length > 0).slice(0, maxResults).map(arxivResult);
      const totalResults = feed.totalResults ?? start + results.length;
      const output: JsonObject = { totalResults, start, results };
      const nextStart = start + results.length;
      if (results.length > 0 && nextStart < totalResults && nextStart <= limits.arxivMaxStart) output.nextStart = nextStart;
      return output;
    }
  };
}

function arxivPaperTool(options: ResolvedOptions, spacing: (caller: AbortSignal | undefined) => Promise<void>): ToolDefinition {
  return {
    name: "arxiv_get_paper",
    description: "Read one arXiv paper's metadata by its id (2101.00001, 2101.00001v2, hep-th/9901001, arXiv:<id> or an arxiv.org abs/pdf URL): title, authors, abstract, categories and abs/pdf links.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", minLength: 1, maxLength: 100, description: "The arXiv id, with or without a version." }
      },
      required: ["id"],
      additionalProperties: false
    },
    annotations: annotations("arXiv paper"),
    async execute(input, context) {
      const raw = inputString("arxiv_get_paper", input, "id", 100);
      const id = raw === undefined ? undefined : arxivId(raw);
      if (id === undefined) throw new TypeError("arxiv_get_paper: id must be an arXiv id such as 2101.00001 or hep-th/9901001.");
      const params = new URLSearchParams({ id_list: id, max_results: "1" });
      const feed = await arxivFeed(options, spacing, params, callerSignal(context));
      const entry = feed.entries[0];
      if (entry === undefined || entry.title.length === 0) throw new WikipediaArxivError("arXiv", 404, "not_found");
      return arxivResult(entry);
    }
  };
}

/**
 * The Wikipedia tools: `wikipedia_search`, `wikipedia_summary` and `wikipedia_extract`. All are
 * read-only, idempotent, open-world and low risk, and need no account. See
 * {@link WikipediaArxivToolsOptions} for the transport, User-Agent and language options.
 */
export function createWikipediaTools(options?: WikipediaArxivToolsOptions): ToolDefinition[] {
  const resolved = resolveOptions(options);
  return [wikipediaSearchTool(resolved), wikipediaSummaryTool(resolved), wikipediaExtractTool(resolved)];
}

/**
 * The arXiv tools: `arxiv_search` and `arxiv_get_paper`, sharing one request spacing
 * (`arxivMinIntervalMs`, default 3 seconds). Both are read-only, idempotent, open-world and low risk,
 * and need no account.
 */
export function createArxivTools(options?: WikipediaArxivToolsOptions): ToolDefinition[] {
  const resolved = resolveOptions(options);
  const spacing = arxivSpacing(resolved);
  return [arxivSearchTool(resolved, spacing), arxivPaperTool(resolved, spacing)];
}

/**
 * All five Wikipedia and arXiv tools, in this order: `wikipedia_search`, `wikipedia_summary`,
 * `wikipedia_extract`, `arxiv_search`, `arxiv_get_paper`. Each is annotated `readOnly`, `idempotent`,
 * `openWorld` and `risk: "low"`, with no auth, so the runtime runs it without an approval handler.
 * Options are checked here, and a bad one throws a `TypeError`; caps are in
 * {@link WIKIPEDIA_ARXIV_LIMITS}, and failed requests throw {@link WikipediaArxivError}.
 */
export function createWikipediaArxivTools(options?: WikipediaArxivToolsOptions): ToolDefinition[] {
  return [...createWikipediaTools(options), ...createArxivTools(options)];
}
