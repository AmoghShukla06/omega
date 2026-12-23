/**
 * web-research — native EXTERNAL knowledge acquisition for Omega agents (epistemic foraging).
 *
 * WHY THIS EXISTS. An agent's parametric knowledge + its memory of past runs is finite and often
 * STALE or INCOMPLETE: the fact needed to finish a task frequently is not in the model's head and
 * never was. Humans handle this by *foraging* — they go read related work, search, and pull in new
 * information. Omega models the same as a first-class capability rather than hoping the weights know.
 *
 * GROUNDING (real prior work, cited so the design is auditable):
 *   - Information Foraging Theory (Pirolli & Card, PARC): agents maximize information gain per unit
 *     cost, following "information scent" (the perceived value of a source from proximal cues) across
 *     "patches", choosing an "information diet" of which sources to pursue. → the relevance-judge
 *     port supplies the scent; this module supplies the patches (search results, fetched pages).
 *   - Active retrieval in LLM agents (FLARE forward-looking retrieval, Self-RAG reflection tokens,
 *     SeaKR self-aware retrieval, Agentic-RAG): retrieve EXACTLY when the model is low-confidence,
 *     and assess the quality of what comes back. → the metacognition port (feeling-of-knowing) is the
 *     trigger; the foraging organ (built on top of these tools) decides WHEN to call them.
 *
 * SCOPE OF THIS FILE: the two foraging ACTIONS as registrable tools — `web_search` (find patches)
 * and `web_fetch` (read a patch) — behind injectable ports so they are testable offline and
 * FAIL-CLOSED (a missing API key or a network error returns a clean `{ ok:false }` result the agent
 * can react to, never an uncaught crash). The decision of *when* to forage is a separate organ that
 * composes these with the metacognition + relevance-judge ports.
 *
 * NOTE: benchmark surfaces expose these tools only through their explicit allowlists. The mechanics
 * here remain task-agnostic: they know URLs, bounded text, and sandbox artifacts, never benchmark
 * identities, prompts, graders, or expected answers.
 */

import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { pdfConnector } from "@omega/memory/ingest";
import { isIpAddressInCidrs, isPublicIpAddress, normalizeUrlHostname } from "./ip-address-policy.js";
import { envProxyFetch, resolveEnvProxyUrl } from "./env-proxy-fetch.js";
import type { JsonObject, JsonValue, ToolDefinition, ToolExecutionContext } from "./types.js";
import { linkedResults, resultRecords } from "./web-search-results.js"; import { withBuiltInToolIdentity } from "./built-in-tool-identity.js"; import { regExpTest } from "./own-fields.js";
import { DEFAULT_WEB_SEARCH_RETRIES, DEFAULT_WEB_SEARCH_RETRY_DELAY_MS, searchWithRetry, WebSearchAttemptsError } from "./web-search-retry.js";

export const OMEGA_WEB_RESEARCH_PROTOCOL = "omega-web-research/v0" as const;
/** Stable machine-readable contract for `web_fetch` and each `web_fetch_many` result. */
export const OMEGA_WEB_FETCH_RESPONSE_PROTOCOL = "omega-web-fetch/v1" as const;
/** The stable `code` of a failed `web_fetch` result. */
export type WebFetchErrorCode =
  | "invalid_url" | "invalid_query" | "invalid_batch"
  | "fetch_failed" | "structured_error_document";
/** The protocol of a saved `web_fetch` page artifact. */
export const OMEGA_WEB_FETCH_ARTIFACT_PROTOCOL = "omega-web-fetch-artifact/v1" as const;
/** The protocol of a {@link WebFetchHint}. */
export const OMEGA_WEB_FETCH_HINT_PROTOCOL = "omega-web-fetch-hint/v1" as const;
/** Honest default identity for the native web_fetch transport. */
export const DEFAULT_WEB_FETCH_USER_AGENT = "OmegaBot/1.0 (+https://docs.futureagi.com/)" as const;
const WEB_FETCH_USER_AGENT_MAX_LENGTH = 256;
/** Encoded artifacts above this on-disk bound stay preview-only instead of consuming workspace disk. */
export const WEB_FETCH_ARTIFACT_MAX_BYTES = 8 * 1024 * 1024;
/** No HTTP response body may cross this source-byte boundary. */
export const WEB_FETCH_RESPONSE_MAX_BYTES = 8 * 1024 * 1024;
/** Backward-compatible name for the PDF parser's source-byte boundary. */
export const WEB_FETCH_PDF_MAX_BYTES = WEB_FETCH_RESPONSE_MAX_BYTES;
const WEB_FETCH_RESPONSE_MAX_CHUNKS = 8_192;
/** The native HTTP adapter follows at most this many independently validated redirect targets. */
export const WEB_FETCH_MAX_REDIRECTS = 5;
/** Per tool/session CAS budget; repeated content counts once. */
export const WEB_FETCH_ARTIFACT_TOTAL_MAX_BYTES = 64 * 1024 * 1024;
export const WEB_FETCH_ARTIFACT_MAX_UNIQUE = 256;
/** One bounded collection call may acquire at most this many independently receipted resources. */
export const WEB_FETCH_BATCH_MAX_REQUESTS = 32;
/** Bound network amplification while avoiding one model round trip per collection item. */
export const WEB_FETCH_BATCH_CONCURRENCY = 8;
/** Environment variable that names private/fake-IP ranges permitted by `web_fetch`. */
export const OMEGA_WEB_FETCH_ALLOW_CIDRS_ENV = "OMEGA_WEB_FETCH_ALLOW_CIDRS";
const WEB_FETCH_ALLOW_CIDR_CONFIG_HINT = "OMEGA_WEB_FETCH_ALLOW_CIDRS (or chat.webFetch.allowCidrs)";

function configuredWebFetchCidrs(env: NodeJS.ProcessEnv, configured: readonly string[] | undefined): readonly string[] {
  const fromEnv = env[OMEGA_WEB_FETCH_ALLOW_CIDRS_ENV]
    ?.split(/[\s,]+/u)
    .map((cidr) => cidr.trim())
    .filter((cidr) => cidr.length > 0) ?? [];
  return [...new Set([...(configured ?? []), ...fromEnv])];
}

function webFetchAddressIsAllowed(address: string, cidrs: readonly string[]): boolean {
  return isPublicIpAddress(address) || isIpAddressInCidrs(address, cidrs);
}

const NON_PUBLIC_DNS_REFUSAL = `Refusing a web destination whose DNS includes a non-public address. Set ${WEB_FETCH_ALLOW_CIDR_CONFIG_HINT} to a narrow CIDR range only when this deployment requires it.`;

function nonPublicWebFetchRefusal(setting: string): string {
  return `Refusing a non-public web destination. Set ${WEB_FETCH_ALLOW_CIDR_CONFIG_HINT} to a narrow CIDR range only when this deployment requires it (for example, ${setting}).`;
}

function isBlockedWebFetchHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname.endsWith(".localhost") ||
    hostname === "metadata" || hostname === "metadata.google.internal" || hostname === "metadata.goog" ||
    hostname === "instance-data" || hostname === "instance-data.ec2.internal";
}

// ---------------------------------------------------------------------------
// Result shapes
// ---------------------------------------------------------------------------

/** One search hit — a candidate "information patch" with proximal cues for scent estimation. */
export interface WebSearchResult {
  readonly title: string;
  readonly url: string;
  /** Snippet / description — the proximal cue a relevance judge scores for information scent. */
  readonly snippet: string;
  /** Freshness hint when the backend supplies it (e.g. "2026-06-01" or "3 days ago"). */
  readonly age?: string;
}

/** Why a programmatic read is incomplete and should be continued in the interactive browser. */
export type WebFetchHintKind = "javascript-shell" | "consent-wall" | "anti-bot-challenge";
/** A programmatic read that is incomplete, with why and what to do next in the interactive browser. */
export interface WebFetchHint extends JsonObject {
  readonly protocol: typeof OMEGA_WEB_FETCH_HINT_PROTOCOL;
  readonly kind: WebFetchHintKind;
  readonly browserRecommended: true;
  readonly reason: string;
  readonly nextAction: string;
}

/** Options passed to an optional browser fallback for a diagnosed interactive page. */
export interface WebFetchBrowserOpenOptions {
  readonly maxChars?: number;
  readonly signal?: AbortSignal;
  readonly hintKind?: WebFetchHintKind;
}

/** Browser result seam kept structural so core does not depend on the optional browser package. */
export type WebFetchBrowserOpen = (url: string, options?: WebFetchBrowserOpenOptions) => Promise<WebPage>;

/** A fetched page reduced to text the agent can read ("reading the related work"). */
export interface WebPage {
  readonly url: string;
  readonly title: string;
  readonly text: string;
  /** True when `text` was truncated to `maxChars`. */
  readonly truncated: boolean;
  /** Transport media type, when the server supplied one. */
  readonly contentType?: string;
  /** How the text was obtained; absent on older/custom ports. */
  readonly retrievalPath?: "programmatic" | "browser";
  /** A programmatic read diagnosed a page that needs browser state or interaction. */
  readonly hint?: WebFetchHint;
  /** Page accounting for extracted PDFs. Omitted for ordinary text/HTML responses. */
  readonly pageCount?: number;
  readonly droppedPageCount?: number;
  /** Optional complete UTF-8 response body for durable local analysis; never returned directly to the model. */
  readonly rawBody?: string;
  /** Optional complete binary response body. Persisted as base64; never returned directly to the model. */
  readonly rawBytes?: Uint8Array;
}

// ---------------------------------------------------------------------------
// Injected backends (ports) — real adapters below; tests inject mocks
// ---------------------------------------------------------------------------

/** Search backend. The Brave adapter is one implementation; a mock satisfies it in tests. */
export interface WebSearchPort {
  readonly id: string;
  search(query: string, opts?: { count?: number; freshness?: string }): Promise<readonly WebSearchResult[]>;
}

/** Page-reading backend. */
export interface WebFetchPort {
  readonly id: string;
  fetchPage(url: string, opts?: { maxChars?: number }): Promise<WebPage>;
}

// ---------------------------------------------------------------------------
// Brave Search adapter (the "inbuilt" search backend)
// ---------------------------------------------------------------------------

/**
 * DEADLINES FOR THE WEB PATH.
 *
 * Node's `fetch` has NO default timeout. A server that accepts the TCP connection and then never
 * responds parks the promise for as long as the socket stays open — there is no error to catch,
 * because nothing failed. Every fetch in this stack was unbounded, so `web_search` could hang the
 * turn indefinitely: the tool card sat on "running", the agent never got a result, and the run
 * produced nothing. That is not a network failure mode, it is a MISSING DEADLINE.
 *
 * Two layers, because they fail differently:
 *  - REQUEST: an `AbortSignal.timeout` on the fetch itself, which also frees the socket.
 *  - TOOL: a wall-clock bound around the whole port call, so a custom port that ignores the signal
 *    (or wedges in parsing, redirects, or a retry loop of its own) still cannot hang the turn.
 *
 * A blown deadline returns the tool's normal `{ ok:false, error }` — a repairable result the agent
 * can react to and report — never a silent hang and never a thrown crash.
 */
export const WEB_REQUEST_TIMEOUT_MS = 15_000;
/** The tool-layer backstop. Above the request timeout so the specific cause wins when it fires. */
export const WEB_TOOL_DEADLINE_MS = 30_000;

/** Reject if `op` outruns `ms`. The underlying request is already aborted by its own signal. */
export async function withWebDeadline<T>(op: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      op,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      })
    ]);
  } finally {
    if (timer !== undefined) { clearTimeout(timer); }
  }
}

/** The request-level deadline, as a fetch init fragment. Callers spread this into their own init. */
export function webRequestSignal(ms: number = WEB_REQUEST_TIMEOUT_MS): { signal: AbortSignal } {
  return { signal: AbortSignal.timeout(ms) };
}

interface FetchLikeResponse {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
  json(): Promise<unknown>;
  text(): Promise<string>;
  arrayBuffer?(): Promise<ArrayBuffer>;
}

type FetchLike = (input: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<FetchLikeResponse>;

/**
 * Brave Search API adapter. https://api.search.brave.com/res/v1/web/search
 * Fail-closed: an empty apiKey throws at CONSTRUCTION (a misconfigured tool must not silently
 * pretend to search). Network/HTTP errors surface from `search()` and are caught by the tool wrapper.
 */
export function createBraveSearchPort(options: {
  readonly apiKey: string;
  /** Injected fetch (defaults to global fetch). Tests pass a stub; no network in unit tests. */
  readonly fetchImpl?: FetchLike;
  /** Request deadline for this port's calls. Defaults to WEB_REQUEST_TIMEOUT_MS. */
  readonly timeoutMs?: number;
  /** Override endpoint (default the public Brave web-search endpoint). */
  readonly endpoint?: string;
}): WebSearchPort {
  const apiKey = options.apiKey?.trim();
  if (!apiKey) {
    throw new Error("createBraveSearchPort: apiKey is required (web search is fail-closed).");
  }
  const endpoint = options.endpoint ?? "https://api.search.brave.com/res/v1/web/search";
  const fetchImpl: FetchLike = sameHostFetch(options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike));
  return {
    id: "brave-search",
    async search(query, opts) {
      const count = Math.max(1, Math.min(20, opts?.count ?? 5));
      const params = new URLSearchParams({ q: query, count: String(count) });
      if (opts?.freshness) params.set("freshness", opts.freshness);
      const res = await fetchImpl(`${endpoint}?${params.toString()}`, {
        headers: { Accept: "application/json", "X-Subscription-Token": apiKey },
        ...webRequestSignal(options.timeoutMs)
      });
      if (!res.ok) {
        throw new Error(`Brave search HTTP ${res.status}`);
      }
      const body = (await res.json()) as { web?: { results?: Array<Record<string, unknown>> } };
      const results = resultRecords(body.web?.results, "Brave");
      return linkedResults(results.map((r) => {
        const age = typeof r["age"] === "string" ? (r["age"] as string) : undefined;
        return {
          title: String(r["title"] ?? ""),
          url: String(r["url"] ?? ""),
          snippet: String(r["description"] ?? r["snippet"] ?? ""),
          ...(age !== undefined ? { age } : {})
        };
      }), count);
    }
  };
}

// ---------------------------------------------------------------------------
// Parallel Search API (api.parallel.ai/v1/search) — agent-native search backend.
// ---------------------------------------------------------------------------

/**
 * The `parallel` search port — Parallel's agent-native Search API. Unlike browser front-ends it is
 * built for programmatic clients: no anti-bot interstitials, excerpts included inline. Keyed
 * (x-api-key); the caller's env gate decides absence.
 */
export function createParallelSearchPort(options: {
  readonly apiKey: string;
  /** Injected fetch (defaults to global fetch). Tests pass a stub; no network in unit tests. */
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
  /** Override endpoint (default the public Parallel search endpoint). */
  readonly endpoint?: string;
}): WebSearchPort {
  const apiKey = options.apiKey?.trim();
  if (!apiKey) {
    throw new Error("createParallelSearchPort: apiKey is required (web search is fail-closed).");
  }
  const endpoint = options.endpoint ?? "https://api.parallel.ai/v1/search";
  const fetchImpl: FetchLike = sameHostFetch(options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike));
  return {
    id: "parallel-search",
    async search(query, opts) {
      const count = Math.max(1, Math.min(20, opts?.count ?? 5));
      const res = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": apiKey },
        body: JSON.stringify({
          search_queries: [query],
          objective: query,
          max_chars_total: 6_000,
        }),
        ...webRequestSignal(options.timeoutMs)
      });
      if (!res.ok) {
        throw new Error(`Parallel search HTTP ${res.status}`);
      }
      const body = (await res.json()) as {
        results?: Array<Record<string, unknown>>;
      };
      const results = resultRecords(body.results, "Parallel");
      return linkedResults(results.map((r) => {
        const excerpts = Array.isArray(r["excerpts"]) ? (r["excerpts"] as unknown[]) : [];
        const publishDate = typeof r["publish_date"] === "string" ? (r["publish_date"] as string) : undefined;
        return {
          title: String(r["title"] ?? ""),
          url: String(r["url"] ?? ""),
          snippet: excerpts.map((e) => String(e)).join("\n").slice(0, 2_000),
          ...(publishDate !== undefined ? { age: publishDate } : {})
        };
      }), count);
    }
  };
}

// ---------------------------------------------------------------------------
// Firecrawl Search API (api.firecrawl.dev/v2/search)
// ---------------------------------------------------------------------------

/** The `firecrawl` search port — POST /v2/search, Bearer key, results carry full markdown. */
export function createFirecrawlSearchPort(options: {
  readonly apiKey: string;
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
  readonly endpoint?: string;
}): WebSearchPort {
  const apiKey = options.apiKey?.trim();
  if (!apiKey) {
    throw new Error("createFirecrawlSearchPort: apiKey is required (web search is fail-closed).");
  }
  const endpoint = options.endpoint ?? "https://api.firecrawl.dev/v2/search";
  const fetchImpl: FetchLike = sameHostFetch(options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike));
  return {
    id: "firecrawl-search",
    async search(query, opts) {
      const count = Math.max(1, Math.min(20, opts?.count ?? 5));
      const res = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ query, limit: count }),
        ...webRequestSignal(options.timeoutMs)
      });
      if (!res.ok) throw new Error(`Firecrawl search HTTP ${res.status}`);
      const body = (await res.json()) as { data?: { web?: Array<Record<string, unknown>> } };
      const results = resultRecords(body.data?.web, "Firecrawl");
      return linkedResults(results.map((r) => ({
        title: String(r["title"] ?? ""),
        url: String(r["url"] ?? ""),
        snippet: String(r["description"] ?? "").slice(0, 2_000),
      })), count);
    }
  };
}

// ---------------------------------------------------------------------------
// Exa Search API (api.exa.ai/search)
// ---------------------------------------------------------------------------

/** The `exa` search port — POST /search, x-api-key, neural retrieval with inline text. */
export function createExaSearchPort(options: {
  readonly apiKey: string;
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
  readonly endpoint?: string;
}): WebSearchPort {
  const apiKey = options.apiKey?.trim();
  if (!apiKey) {
    throw new Error("createExaSearchPort: apiKey is required (web search is fail-closed).");
  }
  const endpoint = options.endpoint ?? "https://api.exa.ai/search";
  const fetchImpl: FetchLike = sameHostFetch(options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike));
  return {
    id: "exa-search",
    async search(query, opts) {
      const count = Math.max(1, Math.min(20, opts?.count ?? 5));
      const res = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": apiKey },
        body: JSON.stringify({ query, numResults: count, contents: { text: { maxCharacters: 2_000 } } }),
        ...webRequestSignal(options.timeoutMs)
      });
      if (!res.ok) throw new Error(`Exa search HTTP ${res.status}`);
      const body = (await res.json()) as { results?: Array<Record<string, unknown>> };
      const results = resultRecords(body.results, "Exa");
      return linkedResults(results.map((r) => {
        const published = typeof r["publishedDate"] === "string" ? (r["publishedDate"] as string) : undefined;
        return {
          title: String(r["title"] ?? ""),
          url: String(r["url"] ?? ""),
          snippet: String(r["text"] ?? r["summary"] ?? "").slice(0, 2_000),
          ...(published !== undefined ? { age: published } : {})
        };
      }), count);
    }
  };
}

// ---------------------------------------------------------------------------
// You.com Search API (api.ydc-index.io/v1/search)
// ---------------------------------------------------------------------------

/** The `you` search port — GET /v1/search?query=…, X-API-Key header, web+news snippets. */
export function createYouSearchPort(options: {
  readonly apiKey: string;
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
  readonly endpoint?: string;
}): WebSearchPort {
  const apiKey = options.apiKey?.trim();
  if (!apiKey) {
    throw new Error("createYouSearchPort: apiKey is required (web search is fail-closed).");
  }
  const endpoint = options.endpoint ?? "https://api.ydc-index.io/v1/search";
  const fetchImpl: FetchLike = sameHostFetch(options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike));
  return {
    id: "you-search",
    async search(query, opts) {
      const count = Math.max(1, Math.min(20, opts?.count ?? 5));
      const params = new URLSearchParams({ query, count: String(count) });
      const res = await fetchImpl(`${endpoint}?${params.toString()}`, {
        headers: { "X-API-Key": apiKey },
        ...webRequestSignal(options.timeoutMs)
      });
      if (!res.ok) throw new Error(`You.com search HTTP ${res.status}`);
      const body = (await res.json()) as { results?: { web?: Array<Record<string, unknown>> } };
      const results = resultRecords(body.results?.web, "You.com");
      return linkedResults(results.map((r) => {
        const snippets = Array.isArray(r["snippets"]) ? (r["snippets"] as unknown[]) : [];
        return {
          title: String(r["title"] ?? ""),
          url: String(r["url"] ?? ""),
          snippet: (snippets.length > 0 ? snippets.map((s) => String(s)).join("\n") : String(r["description"] ?? "")).slice(0, 2_000),
        };
      }), count);
    }
  };
}

// ---------------------------------------------------------------------------
// HTTP page-reading adapter (the "inbuilt" fetch backend)
// ---------------------------------------------------------------------------

/** Elements whose CONTENT is never page text. Dropped whole, not just tag-stripped. */
const NON_TEXT_ELEMENTS = ["script", "style", "noscript", "template", "svg"];
/**
 * Named entities that actually show up in extracted prose. `deg` earns its place on its own: a
 * weather page writes "72&deg;F", so leaving it encoded turns the ONE number the agent came for
 * into unreadable noise — which is how the first end-to-end run of this adapter failed.
 */
const HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  deg: "°", middot: "·", bull: "•", hellip: "…", mdash: "—", ndash: "–",
  lsquo: "'", rsquo: "'", ldquo: '"', rdquo: '"', times: "×", minus: "−",
  frac12: "½", frac14: "¼", frac34: "¾", plusmn: "±", micro: "µ", trade: "™",
  copy: "©", reg: "®", eacute: "é", egrave: "è", agrave: "à", ccedil: "ç", uuml: "ü", ouml: "ö"
};

/** Title from <title>, else the first <h1>, else the URL's host. */
function extractTitle(html: string, url: string): string {
  const title = firstElementContent(html, "title")
    ?? firstElementContent(html, "h1");
  if (title !== undefined) {
    const clean = htmlToText(title);
    if (clean.length > 0) { return clean; }
  }
  try { return new URL(url).host; } catch { return url; }
}

/** A numeric entity's character; a value that is not a Unicode scalar (a page's `&#99999999999;`, a lone surrogate, NUL) becomes U+FFFD, as the HTML spec says, instead of throwing. */
function codePointEntity(value: number): string {
  const scalar = Number.isInteger(value) && value > 0 && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff);
  return scalar ? String.fromCodePoint(value) : "\uFFFD";
}

/**
 * HTML -> readable text. Deliberately dependency-free and lossy: the agent needs the PROSE (the
 * temperature on a weather page, the paragraph under a heading), not a faithful DOM. Block-level
 * boundaries become newlines so headings and list items do not run together into one sentence.
 */
export function htmlToText(html: string): string {
  // Each step reads the page once, whatever it holds (`linear-text.ts`). `<>` stays: it is not a tag.
  const content = replaceElements(html, NON_TEXT_ELEMENTS, " ");
  const lines = replaceSpans(content, "<!--", "-->", " ")
    .replace(/<\/(p|div|section|article|li|tr|h[1-6]|blockquote)>/gi, "\n")
    .replace(/<(br|hr)\s*\/?>/gi, "\n");
  return replaceTags(lines, " ", true)
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, name: string) => {
      const key = name.toLowerCase();
      if (HTML_ENTITIES[key] !== undefined) { return HTML_ENTITIES[key]; }
      const dec = /^#(\d+)$/.exec(name);
      if (dec?.[1] !== undefined) { return codePointEntity(Number(dec[1])); }
      const hex = /^#x([0-9a-f]+)$/i.exec(name);
      if (hex?.[1] !== undefined) { return codePointEntity(Number.parseInt(hex[1], 16)); }
      return whole;
    })
    .replace(/[ \t ]+/g, " ")
    .replace(/\s+/g, (space) => (space.includes("\n") ? "\n" : space))
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const WEB_FETCH_CONSENT_MARKER = /(?:cookie\s+(?:consent|policy|settings?)|privacy\s+(?:preferences?|choices?)|accept\s+(?:all|cookies?)|reject\s+(?:all|non[- ]essential)|manage\s+(?:cookies?|consent)|onetrust|cookiebot|didomi|quantcast|usercentrics|trustarc|iubenda)/iu;
const WEB_FETCH_CHALLENGE_MARKER = /(?:captcha|recaptcha|hcaptcha|verify\s+(?:you(?:'re| are)\s+)?human|checking\s+your\s+browser|unusual\s+traffic|access\s+denied|enable\s+(?:javascript|cookies)\s+to\s+continue|cf[-_]?challenge|challenge[-_]?platform)/iu;
const WEB_FETCH_APP_SHELL_NAME = /app|root|next|svelte/iu;

function webFetchHint(
  kind: WebFetchHintKind,
  reason: string,
  nextAction: string,
): WebFetchHint {
  return {
    protocol: OMEGA_WEB_FETCH_HINT_PROTOCOL,
    kind,
    browserRecommended: true,
    reason,
    nextAction,
  };
}

/** Diagnose a successful HTTP response that did not contain the page the user asked to read. */
export function diagnoseWebFetchPage(page: Pick<WebPage, "contentType" | "rawBody" | "text" | "title">): WebFetchHint | undefined {
  const contentType = String(page.contentType ?? "").toLowerCase();
  const rawBody = page.rawBody ?? "";
  const text = page.text.trim();
  const visibleSource = `${page.title}\n${text}`;
  const html = contentType.includes("html") || /<html\b|<body\b|<script\b/iu.test(rawBody);

  if (html && WEB_FETCH_CHALLENGE_MARKER.test(visibleSource) && text.length <= 4_000) {
    return webFetchHint(
      "anti-bot-challenge",
      "The response looks like an anti-bot or CAPTCHA interstitial rather than the requested page.",
      "Use another authoritative source. The interactive browser may settle a managed challenge, but never bypass a CAPTCHA or unusual-traffic check.",
    );
  }

  const consentFramework = WEB_FETCH_CONSENT_MARKER.test(visibleSource) ||
    /(?:onetrust|didomi|quantcast|cookiebot|usercentrics|trustarc|iubenda)/iu.test(rawBody);
  const consentWall = consentFramework && (
    text.length <= 2_000 ||
    /(?:role=["']dialog|aria-modal=["']true|(?:cookie|consent|privacy)[-_](?:banner|modal|dialog))/iu.test(rawBody)
  );
  if (html && consentWall) {
    return webFetchHint(
      "consent-wall",
      "The response is dominated by a cookie or privacy-consent wall, so the page content may be hidden until a choice is made.",
      "Use the interactive browser, inspect the consent dialog, and choose Reject non-essential or Manage preferences when available. Do not accept optional tracking unless the user asked.",
    );
  }

  const scriptShell = html && rawBody.length > 0 &&
    (text.length <= 160 || text.length <= 500 && hasAppShellElement(rawBody)) &&
    hasScriptSource(rawBody);
  if (scriptShell) {
    return webFetchHint(
      "javascript-shell",
      "The response is an application shell with little or no rendered page text; JavaScript is required to load the content.",
      "Re-read the URL with the interactive browser so JavaScript can render the page, then inspect the resulting text and controls.",
    );
  }

  return undefined;
}

/**
 * The page-reading half of foraging, over plain HTTP.
 *
 * WHY THIS EXISTS AT ALL: `web_fetch` was declared here from the start and NEVER IMPLEMENTED — the
 * interface shipped, no adapter did, and no surface registered the tool. So the agent could find
 * patches and could not read them, which is foraging with one leg. Asked "what's the weather in
 * Oakland" it got five links whose snippets say "check current conditions" and no temperature
 * anywhere, and had nothing left to try.
 *
 * Text-producing by design: HTML is reduced to prose and text-based PDFs are extracted page by
 * page. PDF bytes are passed to the existing pure memory connector instead of being decoded as
 * UTF-8 (which destroys compressed content streams). Scanned/encrypted/unsupported PDFs fail closed
 * rather than returning binary residue as if it were readable text.
 *
 * The DEFAULT transport is deliberately not `fetch`: native fetch follows redirects and performs
 * DNS inside its own connection path, which makes an application-level address check vulnerable to
 * redirect SSRF and DNS rebinding. The native path below resolves every hop, rejects the whole DNS
 * answer set if any address is non-public, and connects to one of those exact numeric addresses while
 * retaining the URL host for HTTP Host and TLS SNI/certificate validation.
 */
export function createHttpWebFetchPort(options: {
  /** Trusted adapter escape hatch. Injected fetches own their destination/redirect policy. */
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
  /** Sent so sites that reject unidentified clients still answer. */
  readonly userAgent?: string;
  /** Maximum redirects for the native transport. Clamped to a hard ceiling of ten. */
  readonly maxRedirects?: number;
  /** Environment used for proxy and scoped private-network configuration. Defaults to process.env. */
  readonly env?: NodeJS.ProcessEnv;
  /** Additional private/fake-IP CIDRs allowed without disabling the public-address guard. */
  readonly allowCidrs?: readonly string[];
  /**
   * LOCAL TESTING ONLY. Allows native requests to loopback/private destinations while retaining
   * DNS pinning and redirect bounds. Never enable this for agent-controlled URLs.
   */
  readonly allowPrivateNetworkForTesting?: boolean;
  /** @internal Trusted test seam for deterministic DNS-policy coverage. */
  readonly dnsLookupImpl?: WebFetchDnsLookup;
  /** @internal Trusted test seam for proving the selected address is the connection address. */
  readonly nativeRequestImpl?: NativeWebFetchRequest;
  /** Optional interactive-browser fallback for JavaScript, consent, or challenge pages. */
  readonly browserOpen?: WebFetchBrowserOpen;
} = {}): WebFetchPort {
  const userAgent = options.userAgent ?? DEFAULT_WEB_FETCH_USER_AGENT;
  if (
    userAgent.length === 0 ||
    userAgent.length > WEB_FETCH_USER_AGENT_MAX_LENGTH ||
    !/^[\x20-\x7e]+$/u.test(userAgent)
  ) {
    throw new TypeError("createHttpWebFetchPort: userAgent must be 1 to 256 printable ASCII characters.");
  }
  const environment = options.env ?? process.env;
  const allowCidrs = configuredWebFetchCidrs(environment, options.allowCidrs);
  const headers = {
    Accept: "text/html,application/xhtml+xml,application/pdf;q=0.9,text/plain;q=0.9,*/*;q=0.8",
    // Keep the streamed byte limit meaningful without adding an unbounded decompression stage.
    "Accept-Encoding": "identity",
    "user-agent": userAgent
  };
  const configuredRedirects = options.maxRedirects ?? WEB_FETCH_MAX_REDIRECTS;
  const maxRedirects = Number.isFinite(configuredRedirects)
    ? Math.max(0, Math.min(10, Math.floor(configuredRedirects)))
    : WEB_FETCH_MAX_REDIRECTS;
  return {
    id: "http-fetch",
    async fetchPage(url, opts) {
      const maxChars = Math.max(200, Math.min(200_000, opts?.maxChars ?? 8000));
      const requestSignal = webFetchPoolSignal(options, webRequestSignal(options.timeoutMs).signal);
      let responseUrl = url;
      let res: FetchLikeResponse;
      if (options.fetchImpl !== undefined) {
        // An injected fetch is a trusted adapter (unit fixtures and embedders may not use DNS at
        // all). Preserve that contract instead of pretending this module can pin its internals.
        res = await options.fetchImpl(url, { headers, signal: requestSignal });
      } else {
        const fetched = await fetchNativeWebPage(url, {
          headers,
          signal: requestSignal,
          maxRedirects,
          allowPrivateNetwork: options.allowPrivateNetworkForTesting === true,
          allowCidrs,
          proxyEnv: environment,
          lookup: options.dnsLookupImpl ?? defaultWebFetchDnsLookup,
          request: options.nativeRequestImpl ?? performNativeWebRequest
        });
        res = fetched.response;
        responseUrl = fetched.url;
      }
      if (!res.ok) {
        try {
          await res.body?.cancel("HTTP response status was not successful");
        } catch {
          // Best effort: the status refusal still wins if a custom response cannot be cancelled.
        }
        throw new Error(`HTTP ${res.status}`);
      }
      const contentEncoding = res.headers?.get("content-encoding");
      if (!isIdentityContentEncoding(contentEncoding)) {
        try {
          await res.body?.cancel("unsupported response content encoding");
        } catch {
          // Best effort: the encoding refusal still wins if a custom response cannot be cancelled.
        }
        throw new Error("Unsupported HTTP Content-Encoding; web_fetch requires identity encoding.");
      }
      const contentType = res.headers?.get("content-type") ?? undefined;
      const declaredPdf = isPdfContentType(contentType);
      const declaredLength = parseContentLength(res.headers?.get("content-length"));
      if (declaredLength !== undefined && declaredLength > WEB_FETCH_RESPONSE_MAX_BYTES) {
        try {
          await res.body?.cancel("declared response body exceeds safe limit");
        } catch {
          // Best effort: the size refusal still wins even if a custom response cannot be cancelled.
        }
        throw new Error(
          `HTTP response is ${declaredLength} bytes; the safe body limit is ${WEB_FETCH_RESPONSE_MAX_BYTES} bytes.`
        );
      }

      const bytes = await readBoundedResponseBytes(res, WEB_FETCH_RESPONSE_MAX_BYTES, declaredLength);
      if (declaredPdf || hasPdfMagic(bytes)) {
        const parsed = pdfConnector().parse({
          uri: responseUrl,
          bytes,
          ...(contentType !== undefined ? { mediaType: contentType } : {})
        });
        const preview = pdfTextPreview(parsed.segments, maxChars);
        return {
          url: responseUrl,
          title: parsed.title ?? fallbackUrlTitle(responseUrl),
          text: preview.text,
          truncated: preview.truncated,
          contentType: contentType ?? "application/pdf",
          retrievalPath: "programmatic",
          pageCount: parsed.segments.length + parsed.dropped.length,
          droppedPageCount: parsed.dropped.length,
          rawBytes: bytes
        };
      }

      const binaryType = binaryContentType(contentType);
      if (binaryType !== undefined) {
        throw new Error(`web_fetch reads text pages; ${binaryType} is binary content and was not decoded.`);
      }
      const body = new TextDecoder().decode(bytes);
      const text = htmlToText(body);
      const title = extractTitle(body, responseUrl);
      const page: WebPage = {
        url: responseUrl,
        title,
        text: text.slice(0, maxChars),
        truncated: text.length > maxChars,
        retrievalPath: "programmatic",
        ...(contentType !== undefined ? { contentType } : {}),
        rawBody: body
      };
      const hint = diagnoseWebFetchPage(page);
      if (hint !== undefined && options.browserOpen !== undefined) {
        try {
          const browserPage = await options.browserOpen(responseUrl, { maxChars, signal: requestSignal, hintKind: hint.kind });
          return { ...browserPage, retrievalPath: "browser", ...(browserPage.hint === undefined ? { hint } : {}) };
        } catch {
          // Keep the diagnostic programmatic result when the optional browser fallback is unavailable.
        }
      }
      return { ...page, ...(hint !== undefined ? { hint } : {}) };
    }
  };
}

interface WebFetchDnsAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

type WebFetchDnsLookup = (hostname: string) => Promise<readonly WebFetchDnsAddress[]>;

interface NativeWebFetchRequestInput {
  readonly url: URL;
  readonly address: string;
  readonly family: 4 | 6;
  readonly headers: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
  /** DNS hostname for TLS SNI/certificate verification. Omitted for literal-IP URLs. */
  readonly servername?: string;
}

type NativeWebFetchRequest = (input: NativeWebFetchRequestInput) => Promise<FetchLikeResponse>;

interface NativeWebFetchOptions {
  readonly headers: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
  readonly maxRedirects: number;
  readonly allowPrivateNetwork: boolean;
  readonly allowCidrs: readonly string[];
  readonly proxyEnv: NodeJS.ProcessEnv;
  readonly lookup: WebFetchDnsLookup;
  readonly request: NativeWebFetchRequest;
}

const WEB_FETCH_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const WEB_FETCH_MAX_DNS_ADDRESSES = 16;

async function defaultWebFetchDnsLookup(hostname: string): Promise<readonly WebFetchDnsAddress[]> {
  const answers = await dnsLookup(hostname, { all: true, verbatim: true });
  return answers.flatMap((answer) =>
    answer.family === 4 || answer.family === 6
      ? [{ address: answer.address, family: answer.family }]
      : []
  );
}

async function fetchNativeWebPage(
  inputUrl: string,
  options: NativeWebFetchOptions
): Promise<{ readonly response: FetchLikeResponse; readonly url: string }> {
  let current: URL;
  try {
    current = new URL(inputUrl);
  } catch {
    throw new Error("web_fetch requires an absolute http(s) URL.");
  }
  const seen = new Set<string>();
  let redirects = 0;

  for (;;) {
    assertSafeHttpUrl(current);
    const loopKey = `${current.protocol}//${current.host}${current.pathname}${current.search}`;
    if (seen.has(loopKey)) {
      throw new Error("Refusing a web redirect loop.");
    }
    seen.add(loopKey);

    const proxyUrl = resolveEnvProxyUrl(current, options.proxyEnv);
    let response: FetchLikeResponse | undefined;
    let lastConnectionError: unknown;
    if (proxyUrl !== undefined) {
      // The proxy reaches the target, so a name only the proxy can resolve (no local DNS, or a split
      // horizon) goes to it. A name that does resolve here meets the same address rule as a direct
      // fetch: a public-looking name pointing at loopback or a private network needs a matching CIDR
      // opt-in, as fake-IP DNS does. Loopback and metadata hostnames and private literals are refused.
      const hostname = normalizeUrlHostname(current.hostname);
      const literalFamily = isIP(hostname);
      if (isBlockedWebFetchHostname(hostname)) {
        throw new Error("Refusing a localhost or metadata web destination.");
      }
      if ((literalFamily === 4 || literalFamily === 6) && !options.allowPrivateNetwork && !webFetchAddressIsAllowed(hostname, options.allowCidrs)) {
        throw new Error(nonPublicWebFetchRefusal("198.18.0.0/15"));
      }
      if (literalFamily === 0 && !options.allowPrivateNetwork) {
        const answers = await awaitWithAbort(options.lookup(hostname), options.signal).catch(() => undefined);
        if (answers?.some((answer) => !webFetchAddressIsAllowed(answer.address, options.allowCidrs)) === true) {
          throw new Error(NON_PUBLIC_DNS_REFUSAL);
        }
      }
      response = await envProxyFetch(current.href, {
        headers: { ...options.headers, Host: current.host },
        redirect: "manual",
        signal: options.signal
      }, { env: options.proxyEnv });
    } else {
      const destinations = await resolveWebFetchDestinations(
        current,
        options.lookup,
        options.signal,
        options.allowPrivateNetwork,
        options.allowCidrs
      );
      for (const destination of destinations) {
        try {
          response = await options.request({
            url: current,
            address: destination.address,
            family: destination.family,
            headers: { ...options.headers, Host: current.host },
            signal: options.signal,
            ...(destination.servername !== undefined ? { servername: destination.servername } : {})
          });
          break;
        } catch (error) {
          if (options.signal.aborted) throw options.signal.reason ?? error;
          lastConnectionError = error;
        }
      }
      if (response === undefined) {
        throw lastConnectionError ?? new Error("Web destination had no reachable validated address.");
      }
    }
    const location = response.headers?.get("location");
    if (!WEB_FETCH_REDIRECT_STATUSES.has(response.status) || location === null || location === undefined) {
      return { response, url: current.href };
    }

    try { await response.body?.cancel("validating redirect destination"); } catch { /* best effort */ }
    if (redirects >= options.maxRedirects) {
      throw new Error(`Web redirect limit exceeded (${options.maxRedirects}).`);
    }
    try {
      current = new URL(location, current);
    } catch {
      throw new Error("Refusing an invalid web redirect target.");
    }
    redirects += 1;
  }
}

function assertSafeHttpUrl(url: URL): void {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("web_fetch requires an absolute http(s) URL.");
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new Error("Refusing a web URL containing credentials.");
  }
  if (url.hostname.length === 0) {
    throw new Error("Refusing a web URL without a destination host.");
  }
}

async function resolveWebFetchDestinations(
  url: URL,
  lookup: WebFetchDnsLookup,
  signal: AbortSignal,
  allowPrivateNetwork: boolean,
  allowCidrs: readonly string[]
): Promise<readonly (WebFetchDnsAddress & { readonly servername?: string })[]> {
  const hostname = normalizeUrlHostname(url.hostname);
  const literalFamily = isIP(hostname);
  if (literalFamily === 4 || literalFamily === 6) {
    if (!allowPrivateNetwork && !webFetchAddressIsAllowed(hostname, allowCidrs)) {
      throw new Error(nonPublicWebFetchRefusal("198.18.0.0/15"));
    }
    return [{ address: hostname, family: literalFamily }];
  }
  if (isBlockedWebFetchHostname(hostname)) {
    throw new Error("Refusing a localhost or metadata web destination. Set OMEGA_WEB_FETCH_ALLOW_CIDRS only for an explicit IP range; named metadata and localhost hosts remain blocked.");
  }

  const answers = await awaitWithAbort(lookup(hostname), signal);
  if (answers.length === 0) {
    throw new Error("Web destination DNS returned no usable addresses.");
  }
  if (answers.length > WEB_FETCH_MAX_DNS_ADDRESSES) {
    throw new Error(`Web destination DNS returned more than ${WEB_FETCH_MAX_DNS_ADDRESSES} addresses.`);
  }
  for (const answer of answers) {
    if (isIP(answer.address) !== answer.family) {
      throw new Error("Web destination DNS returned an invalid address.");
    }
    if (!allowPrivateNetwork && !webFetchAddressIsAllowed(answer.address, allowCidrs)) {
      // Reject the complete answer set, not merely the selected address. Otherwise a mixed DNS
      // response can be reordered into a private connection by retries or address-family fallback.
      throw new Error(NON_PUBLIC_DNS_REFUSAL);
    }
  }
  return answers.map((answer) => ({ ...answer, servername: hostname }));
}

async function awaitWithAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw signal.reason ?? new Error("Web request aborted.");
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("Web request aborted."));
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

async function performNativeWebRequest(input: NativeWebFetchRequestInput): Promise<FetchLikeResponse> {
  return await new Promise<FetchLikeResponse>((resolve, reject) => {
    const request = input.url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = request({
      protocol: input.url.protocol,
      hostname: input.address,
      family: input.family,
      ...(input.url.port.length > 0 ? { port: input.url.port } : {}),
      path: `${input.url.pathname}${input.url.search}`,
      method: "GET",
      headers: input.headers,
      signal: input.signal,
      agent: webFetchAgent(input),
      ...(input.url.protocol === "https:" && input.servername !== undefined
        ? { servername: input.servername }
        : {})
    }, (incoming) => {
      const body = Readable.toWeb(incoming) as unknown as ReadableStream<Uint8Array>;
      resolve({
        ok: incoming.statusCode !== undefined && incoming.statusCode >= 200 && incoming.statusCode < 300,
        status: incoming.statusCode ?? 0,
        headers: {
          get(name: string): string | null {
            const value = incoming.headers[name.toLowerCase()];
            if (value === undefined) return null;
            return Array.isArray(value) ? value.join(", ") : value;
          }
        },
        body,
        async json() { throw new Error("Native web responses must be consumed through their bounded byte stream."); },
        async text() { throw new Error("Native web responses must be consumed through their bounded byte stream."); }
      });
    });
    watchWebFetchRequest(req, input, resolve, reject);
    req.end();
  });
}

/** The media type when the response is binary (image, audio, video, font, archive, raw bytes), so it is never decoded as text. */
function binaryContentType(contentType: string | undefined): string | undefined {
  const type = contentType?.split(";", 1)[0]?.trim().toLowerCase();
  if (type === undefined || type === "") return undefined;
  if (/^(image|audio|video|font)\//.test(type)) return type;
  return ["application/octet-stream", "application/zip", "application/gzip", "application/x-tar", "application/wasm"].includes(type) ? type : undefined;
}

function isPdfContentType(contentType: string | undefined): boolean {
  const normalized = contentType?.split(";", 1)[0]?.trim().toLowerCase();
  return normalized === "application/pdf" || normalized === "application/x-pdf";
}

function isIdentityContentEncoding(contentEncoding: string | null | undefined): boolean {
  if (contentEncoding === null || contentEncoding === undefined || contentEncoding.trim().length === 0) {
    return true;
  }
  return contentEncoding
    .split(",")
    .every((encoding) => encoding.trim().toLowerCase() === "identity");
}

function hasPdfMagic(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 5 &&
    bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
}

function parseContentLength(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined || !/^\d+$/.test(value.trim())) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

async function readBoundedResponseBytes(
  response: FetchLikeResponse,
  maxBytes: number,
  declaredLength: number | undefined
): Promise<Uint8Array> {
  if (response.body === null || response.body === undefined) {
    if (declaredLength === 0 || response.status === 204 || response.status === 205) {
      return new Uint8Array();
    }
    // `arrayBuffer()` and `text()` allocate the complete body before the caller can inspect its
    // size. A custom/injected fetch without a byte stream therefore cannot safely satisfy this port.
    throw new Error("HTTP response has no bounded byte stream; refusing an unbounded body fallback.");
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytesRead = 0;
  let chunksRead = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunksRead += 1;
      if (chunksRead > WEB_FETCH_RESPONSE_MAX_CHUNKS) {
        try { await reader.cancel("response body emitted too many chunks"); } catch { /* best effort */ }
        throw new Error(`HTTP response exceeded the safe ${WEB_FETCH_RESPONSE_MAX_CHUNKS}-chunk body limit.`);
      }
      if (!(value instanceof Uint8Array)) {
        try { await reader.cancel("invalid response body chunk"); } catch { /* best effort */ }
        throw new Error("HTTP response emitted a non-byte body chunk.");
      }
      if (value.byteLength > maxBytes - bytesRead) {
        try { await reader.cancel("response body exceeded safe limit"); } catch { /* best effort */ }
        throw new Error(`HTTP response exceeded the safe ${maxBytes}-byte body limit.`);
      }
      if (value.byteLength === 0) continue;
      chunks.push(value);
      bytesRead += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(bytesRead);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function fallbackUrlTitle(url: string): string {
  try {
    const parsed = new URL(url);
    const file = parsed.pathname.split("/").filter(Boolean).at(-1);
    return file !== undefined && file.length > 0 ? decodeURIComponent(file).replace(/\.pdf$/i, "") : parsed.host;
  } catch {
    return url;
  }
}

function pdfTextPreview(
  segments: readonly { readonly text: string; readonly unit: { readonly ordinal: number } }[],
  maxChars: number
): { readonly text: string; readonly truncated: boolean } {
  let text = "";
  for (const segment of segments) {
    const part = `${text.length > 0 ? "\n\n" : ""}[Page ${segment.unit.ordinal}]\n${segment.text}`;
    const remaining = maxChars - text.length;
    if (part.length > remaining) {
      return { text: text + part.slice(0, Math.max(0, remaining)), truncated: true };
    }
    text += part;
  }
  return { text, truncated: false };
}

// ---------------------------------------------------------------------------
// Tools (registrable in a ToolRegistry — the agent calls these)
// ---------------------------------------------------------------------------

const WEB_SEARCH_INPUT_SCHEMA: JsonObject = {
  type: "object",
  properties: {
    query: { type: "string", description: "What to search for. Be specific; include exact error text, API names, versions." },
    count: { type: "number", description: "Max results (1-20, default 5)." }
  },
  required: ["query"]
};

/** Options for {@link createWebSearchTool}. */
export interface WebSearchToolOptions {
  /** Wall-clock limit on one call, retries and their waits included. Default: 30,000 ms. */
  readonly deadlineMs?: number;
  /**
   * How many times a transient failure (an HTTP 5xx or 429, or a network error) is tried again. Other
   * failures, such as an HTTP 4xx, are not retried. A retry that would start after the deadline is skipped.
   * Default: 1.
   */
  readonly retries?: number;
  /** The wait before each retry. Default: 500 ms. */
  readonly retryDelayMs?: number;
  /** Added to every result as `note`. `createDefaultWebSearchTool` passes the fallback note here. */
  readonly note?: string;
  /** Add `note` to the first result this tool returns only, not to every result. Default: false. */
  readonly noteOnce?: boolean;
}

/**
 * The `web_search` tool — foraging action 1: find information patches.
 * Read-only + open-world. FAIL-CLOSED: a backend error returns `{ ok:false, error }` (a repairable
 * result the agent can react to), never a thrown crash that aborts the run. A transient failure is
 * retried once by default (see {@link WebSearchToolOptions}); a result that took more than one attempt
 * carries `attempts`.
 */
export function createWebSearchTool(port: WebSearchPort, opts?: WebSearchToolOptions): ToolDefinition {
  const deadlineMs = opts?.deadlineMs ?? WEB_TOOL_DEADLINE_MS;
  const retries = Math.max(0, Math.floor(opts?.retries ?? DEFAULT_WEB_SEARCH_RETRIES));
  const retryDelayMs = Math.max(0, opts?.retryDelayMs ?? DEFAULT_WEB_SEARCH_RETRY_DELAY_MS);
  const note = opts?.note;
  let noteGiven = false;
  const noted = (): { readonly note?: string } => {
    if (note === undefined || (opts?.noteOnce === true && noteGiven)) {
      return {};
    }
    noteGiven = true;
    return { note };
  };
  return {
    name: "web_search",
    description:
      "Search the web for information you do not already have (errors, library docs, specs, related work). " +
      "Use it the moment you are uncertain and the answer is not in context — do not guess from stale memory. " +
      "Treat the ranked results as candidate pages, request enough candidates in one call, and read the best " +
      "unvisited candidate before reformulating the same evidence need. " +
      "Prefer this tool over opening a search-engine results page in the browser: google.com serves anti-bot " +
      "walls to automated browsers, while this backend is built for programmatic access.",
    inputSchema: WEB_SEARCH_INPUT_SCHEMA,
    annotations: withBuiltInToolIdentity("web_search", {
      readOnly: true,
      openWorld: true,
      risk: "low",
      title: "Web search",
      // P-14: web_search reaches the network (a search backend) — declare the capability so the syscall
      // table AUTHORIZES + RECORDS the egress into the tamper-evident ledger. A permission-less privileged
      // tool is an unrecorded allow — the exact audit hole the ledger exists to close.
      permissions: [
        { id: "web_search.network", label: "Reach the network", surface: "network", grants: ["network"], scope: "network", reason: "Query a web-search backend over the network.", risk: "low", duration: "per-call" }
      ]
    }),
    async execute(input: JsonObject): Promise<JsonValue> {
      const query = typeof declaredField(input, "query") === "string" ? (declaredField(input, "query") as string) : ""; // the call's input, never Object.prototype's
      if (query.trim().length === 0) {
        return { ok: false, error: "web_search: 'query' is required." };
      }
      const count = typeof declaredField(input, "count") === "number" ? (declaredField(input, "count") as number) : undefined;
      try {
        const { value: results, attempts } = await withWebDeadline(
          searchWithRetry(() => port.search(query, count !== undefined ? { count } : undefined), {
            retries,
            retryDelayMs,
            deadlineAt: Date.now() + deadlineMs
          }),
          deadlineMs,
          "web_search"
        );
        return {
          ok: true,
          backend: port.id,
          query,
          resultCount: results.length,
          results: results.map((r) => ({ title: r.title, url: r.url, snippet: r.snippet, ...(r.age ? { age: r.age } : {}) })),
          ...(attempts > 1 ? { attempts } : {}),
          ...noted()
        };
      } catch (err) {
        const attempts = err instanceof WebSearchAttemptsError && err.attempts > 1 ? { attempts: err.attempts } : {};
        return { ok: false, error: `web_search failed: ${err instanceof Error ? err.message : String(err)}`, ...attempts, ...noted() };
      }
    }
  };
}

const WEB_FETCH_INPUT_SCHEMA: JsonObject = {
  type: "object",
  properties: {
    url: { type: "string", description: "The URL to read." },
    query: {
      type: "object",
      description:
        "Optional structured query parameters. Values are encoded exactly once; arrays become repeated keys. " +
        "Use this instead of manually concatenating a parameterized API URL.",
      additionalProperties: {
        oneOf: [
          { type: "string" },
          { type: "number" },
          { type: "boolean" },
          {
            type: "array",
            minItems: 1,
            items: {
              oneOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }],
            },
          },
        ],
      },
    },
    maxChars: { type: "number", description: "Truncate the page text to this many characters (default 8000)." }
  },
  required: ["url"],
  additionalProperties: false,
};

const WEB_FETCH_MANY_INPUT_SCHEMA: JsonObject = {
  type: "object",
  properties: {
    requests: {
      type: "array",
      minItems: 1,
      maxItems: WEB_FETCH_BATCH_MAX_REQUESTS,
      description: "Ordered URL/query requests. Each response is validated and saved independently.",
      items: WEB_FETCH_INPUT_SCHEMA,
    },
  },
  required: ["requests"],
  additionalProperties: false,
};

function webFetchQueryScalar(value: unknown): string | undefined {
  if (typeof value === "string" || typeof value === "boolean") return String(value);
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

/** Build one deterministic request URL without asking the model to encode query syntax. */
export function webFetchRequestUrl(url: string, query: unknown): string {
  if (query === undefined) return url;
  const target = new URL(url);
  if (typeof query !== "object" || query === null || Array.isArray(query)) {
    throw new Error("web_fetch: 'query' must be an object of scalar values or non-empty scalar arrays.");
  }
  for (const [key, raw] of Object.entries(query as Record<string, unknown>)) {
    if (key.length === 0 || /[\u0000-\u001F\u007F]/u.test(key)) {
      throw new Error("web_fetch: query parameter names must be non-empty and contain no control characters.");
    }
    const values = Array.isArray(raw) ? raw : [raw];
    if (values.length === 0) {
      throw new Error("web_fetch: query parameter arrays must not be empty.");
    }
    const encoded = values.map((value) => webFetchQueryScalar(value));
    if (encoded.some((value) => value === undefined)) {
      throw new Error("web_fetch: query values must be strings, finite numbers, booleans, or non-empty arrays of those scalars.");
    }
    target.searchParams.delete(key);
    for (const value of encoded) target.searchParams.append(key, value!);
  }
  return target.href;
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function webFetchArtifactExtension(page: WebPage): "html" | "json" | "txt" | "pdf.base64" | "bin.base64" {
  if (page.rawBytes !== undefined) {
    return isPdfContentType(page.contentType) || hasPdfMagic(page.rawBytes) ? "pdf.base64" : "bin.base64";
  }
  const body = page.rawBody ?? "";
  const head = body.trimStart().slice(0, 32).toLowerCase();
  if (head.startsWith("{") || head.startsWith("[")) return "json";
  if (head.startsWith("<!doctype html") || head.startsWith("<html")) return "html";
  return "txt";
}

/**
 * Preserve a complete response beside the model-facing preview.
 *
 * The cache is content-addressed and sandbox-confined: repeated reads converge on one file,
 * URL credentials never enter the filename, and a failed/oversized write leaves the successful
 * bounded fetch usable. The receipt, not the body, is added to model context.
 */
export interface WebFetchArtifactWriteInfo {
  readonly path: string;
  readonly bytes: number;
  readonly contentType?: string;
  readonly url: string;
}

/** Options configuring deadline and workspace artifact-write approval for web-fetch tools. */
export interface WebFetchToolOptions {
  readonly deadlineMs?: number;
  /**
   * Optional write-approval callback invoked before persisting a fetched response body into the
   * workspace artifact cache (`.omega-artifacts/web-fetch/`). Return `false` to refuse the write
   * while still returning the bounded in-memory preview.
   */
  readonly approveArtifactWrite?: (info: WebFetchArtifactWriteInfo) => Promise<boolean> | boolean;
}

async function materializeWebFetch(
  page: WebPage,
  context: ToolExecutionContext | undefined,
  budget: { readonly hashes: Set<string>; bytes: number },
  writeDeadlineMs: number,
  approveArtifactWrite?: WebFetchToolOptions["approveArtifactWrite"]
): Promise<JsonObject | undefined> {
  // Custom ports may expose only a bounded projection. Never pretend that projection is complete.
  if (page.rawBody === undefined && page.rawBytes === undefined) return undefined;

  const binary = page.rawBytes !== undefined;
  const raw: string | Uint8Array = page.rawBytes ?? page.rawBody as string;
  const sourceBytes = typeof raw === "string" ? Buffer.byteLength(raw, "utf8") : raw.byteLength;
  const storedBytes = typeof raw === "string" ? sourceBytes : Math.ceil(sourceBytes / 3) * 4;
  const contentSha256 = sha256(raw);
  if (storedBytes > WEB_FETCH_ARTIFACT_MAX_BYTES) {
    return {
      protocol: OMEGA_WEB_FETCH_ARTIFACT_PROTOCOL,
      saved: false,
      complete: false,
      reason: "response_too_large",
      bytes: sourceBytes,
      storedBytes,
      maxBytes: WEB_FETCH_ARTIFACT_MAX_BYTES,
      sha256: contentSha256
    };
  }
  if (context?.sandbox === undefined) {
    return {
      protocol: OMEGA_WEB_FETCH_ARTIFACT_PROTOCOL,
      saved: false,
      complete: false,
      reason: "sandbox_unavailable",
      bytes: sourceBytes,
      storedBytes,
      sha256: contentSha256
    };
  }

  const extension = webFetchArtifactExtension(page);
  // Chat protects the exact `.omega` state directory from agent-visible writes. Keep runtime
  // artifacts in a distinct, ordinary workspace root so the sandbox can persist and the agent can
  // read them without weakening that protection.
  const artifactPath = `.omega-artifacts/web-fetch/${contentSha256}.${extension}`;
  const alreadyCounted = budget.hashes.has(contentSha256);
  if (
    !alreadyCounted &&
    (budget.hashes.size >= WEB_FETCH_ARTIFACT_MAX_UNIQUE ||
      budget.bytes + storedBytes > WEB_FETCH_ARTIFACT_TOTAL_MAX_BYTES)
  ) {
    return {
      protocol: OMEGA_WEB_FETCH_ARTIFACT_PROTOCOL,
      saved: false,
      complete: false,
      reason: "artifact_budget_exhausted",
      bytes: sourceBytes,
      storedBytes,
      sha256: contentSha256,
      totalBytes: budget.bytes,
      maxTotalBytes: WEB_FETCH_ARTIFACT_TOTAL_MAX_BYTES,
      uniqueArtifacts: budget.hashes.size,
      maxUniqueArtifacts: WEB_FETCH_ARTIFACT_MAX_UNIQUE
    };
  }
  if (approveArtifactWrite !== undefined) {
    let approved = false;
    try {
      approved = await approveArtifactWrite({
        path: artifactPath,
        bytes: sourceBytes,
        ...(page.contentType !== undefined ? { contentType: page.contentType } : {}),
        url: page.url
      });
    } catch {
      approved = false;
    }
    if (!approved) {
      return {
        protocol: OMEGA_WEB_FETCH_ARTIFACT_PROTOCOL,
        saved: false,
        complete: false,
        reason: "write_approval_required",
        bytes: sourceBytes,
        storedBytes,
        sha256: contentSha256
      };
    }
  }
  try {
    // Sandbox writes are UTF-8 strings. Base64 preserves binary bytes exactly and the receipt makes
    // the encoding explicit so local analysis can decode it without guessing.
    const artifactBody = typeof raw === "string" ? raw : Buffer.from(raw).toString("base64");
    await withWebDeadline(
      context.sandbox.writeFile(artifactPath, artifactBody),
      Math.max(1, writeDeadlineMs),
      "web_fetch artifact write"
    );
    if (!alreadyCounted) {
      budget.hashes.add(contentSha256);
      budget.bytes += storedBytes;
    }
    return {
      protocol: OMEGA_WEB_FETCH_ARTIFACT_PROTOCOL,
      saved: true,
      complete: true,
      path: artifactPath,
      bytes: sourceBytes,
      storedBytes,
      sha256: contentSha256,
      encoding: binary ? "base64" : "utf-8",
      ...(page.contentType !== undefined ? { contentType: page.contentType } : {})
    };
  } catch {
    return {
      protocol: OMEGA_WEB_FETCH_ARTIFACT_PROTOCOL,
      saved: false,
      complete: false,
      reason: "sandbox_write_failed",
      bytes: sourceBytes,
      storedBytes,
      sha256: contentSha256
    };
  }
}

/**
 * Some data APIs return HTTP 200 for a machine-readable error document. Transport success is not
 * evidence success: admitting an XML `<error>` or RFC problem JSON as an ordinary page lets later
 * aggregation silently operate on no records. Keep this deliberately structural and conservative
 * so prose pages that merely discuss an error are unaffected.
 */
function structuredWebFetchError(page: WebPage): boolean {
  const contentType = String(page.contentType ?? "").toLowerCase();
  const body = String(page.rawBody ?? page.text ?? "").trim();
  if (body.length === 0) return false;

  if (contentType.includes("application/problem+json")) return true;

  if (contentType.includes("json") || body.startsWith("{")) {
    try {
      const parsed = JSON.parse(body) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
      const record = parsed as Record<string, unknown>;
      const error = record["error"];
      const errors = record["errors"];
      const nonEmptyError = typeof error === "string"
        ? error.trim().length > 0
        : typeof error === "object" && error !== null && Object.keys(error).length > 0;
      const nonEmptyErrors = Array.isArray(errors)
        ? errors.length > 0
        : typeof errors === "object" && errors !== null && Object.keys(errors).length > 0;
      const hasData = ["data", "results", "items", "records", "value"].some((key) => key in record);
      if ((nonEmptyError || nonEmptyErrors) && !hasData) return true;
    } catch {
      // A body that merely claims JSON but does not parse is not classified here; callers still
      // receive the content type and artifact and can reject it against their expected schema.
    }
  }

  if (contentType.includes("xml") || body.startsWith("<")) {
    const withoutProlog = body
      .replace(/^\uFEFF/u, "")
      .replace(/^(?:\s*<\?xml[^>]*>\s*)+/iu, "")
      .replace(/^(?:\s*<!--[\s\S]*?-->\s*)+/u, "");
    return /^<(?:(?:[a-z][\w.-]*):)?(?:error|errors|fault)\b/iu.test(withoutProlog);
  }

  return false;
}

async function executeWebFetchRequest(options: {
  readonly port: WebFetchPort;
  readonly input: JsonObject;
  readonly context: ToolExecutionContext;
  readonly artifactBudget: { readonly hashes: Set<string>; bytes: number };
  readonly deadlineMs: number;
  readonly label: string;
  readonly defaultMaxChars: number;
  readonly approveArtifactWrite?: WebFetchToolOptions["approveArtifactWrite"];
  readonly materialize?: (
    page: WebPage,
    context: ToolExecutionContext,
    remainingMs: number,
  ) => Promise<JsonObject | undefined>;
}): Promise<JsonObject> {
  const url = typeof declaredField(options.input, "url") === "string" ? String(declaredField(options.input, "url")) : ""; // the request's own fields or its class's, never Object.prototype's
  if (!/^https?:\/\//i.test(url)) {
    return {
      protocol: OMEGA_WEB_FETCH_RESPONSE_PROTOCOL,
      ok: false,
      code: "invalid_url",
      error: `${options.label}: 'url' must be an absolute http(s) URL.`
    };
  }
  try {
    new URL(url);
  } catch {
    return {
      protocol: OMEGA_WEB_FETCH_RESPONSE_PROTOCOL,
      ok: false,
      code: "invalid_url",
      error: `${options.label}: 'url' must be an absolute http(s) URL.`
    };
  }
  const maxChars = typeof declaredField(options.input, "maxChars") === "number"
    ? Number(declaredField(options.input, "maxChars"))
    : options.defaultMaxChars;
  let requestUrl: string | undefined;
  try {
    try {
      requestUrl = webFetchRequestUrl(url, declaredField(options.input, "query"));
    } catch (err) {
      return {
        protocol: OMEGA_WEB_FETCH_RESPONSE_PROTOCOL,
        ok: false,
        code: "invalid_query",
        error: `${options.label}: ${err instanceof Error ? err.message : String(err)}`
      };
    }
    const startedAt = Date.now();
    const page = await withWebDeadline(
      options.port.fetchPage(requestUrl, { maxChars }),
      options.deadlineMs,
      options.label,
    );
    const remainingMs = options.deadlineMs - (Date.now() - startedAt);
    const artifact = options.materialize === undefined
      ? await materializeWebFetch(page, options.context, options.artifactBudget, remainingMs, options.approveArtifactWrite)
      : await options.materialize(page, options.context, remainingMs);
    if (structuredWebFetchError(page)) {
      return {
        protocol: OMEGA_WEB_FETCH_RESPONSE_PROTOCOL,
        ok: false,
        code: "structured_error_document",
        error: `${options.label} returned a structured API error document; correct the request before using it as evidence.`,
        backend: options.port.id,
        requestUrl,
        url: page.url,
        title: page.title,
        truncated: page.truncated,
        text: page.text,
        ...(page.retrievalPath !== undefined ? { retrievalPath: page.retrievalPath } : {}),
        ...(page.hint !== undefined ? { hint: page.hint } : {}),
        ...(page.contentType !== undefined ? { contentType: page.contentType } : {}),
        ...(artifact !== undefined ? { artifact } : {}),
      };
    }
    return {
      protocol: OMEGA_WEB_FETCH_RESPONSE_PROTOCOL,
      ok: true,
      backend: options.port.id,
      requestUrl,
      url: page.url,
      title: page.title,
      truncated: page.truncated,
      text: page.text,
      ...(page.retrievalPath !== undefined ? { retrievalPath: page.retrievalPath } : {}),
      ...(page.hint !== undefined ? { hint: page.hint } : {}),
      ...(page.contentType !== undefined ? { contentType: page.contentType } : {}),
      ...(page.pageCount !== undefined ? { pageCount: page.pageCount } : {}),
      ...(page.droppedPageCount !== undefined ? { droppedPageCount: page.droppedPageCount } : {}),
      ...(artifact !== undefined ? { artifact } : {}),
    };
  } catch (err) {
    return {
      protocol: OMEGA_WEB_FETCH_RESPONSE_PROTOCOL,
      ok: false,
      code: "fetch_failed",
      error: `${options.label} failed: ${err instanceof Error ? err.message : String(err)}`,
      ...(requestUrl !== undefined ? { requestUrl } : {}),
    };
  }
}

/**
 * The `web_fetch` tool — foraging action 2: read a chosen patch ("read the related work").
 * Open-world and idempotent, but not read-only: each complete response is preserved in the
 * sandbox-confined artifact cache. FAIL-CLOSED like `web_search`.
 */
export function createWebFetchTool(port: WebFetchPort, opts?: WebFetchToolOptions): ToolDefinition {
  const deadlineMs = opts?.deadlineMs ?? WEB_TOOL_DEADLINE_MS;
  const approveArtifactWrite = opts?.approveArtifactWrite;
  const artifactBudget = { hashes: new Set<string>(), bytes: 0 };
  return {
    name: "web_fetch",
    description:
      "Fetch and read a web page or text-based PDF (after web_search picks a promising result, or for a known URL). " +
      "Returns readable text, with page markers for PDFs, so you can extract the specific fact you were missing. If the page answers with " +
      "an anti-bot wall instead of content, do not retry the same URL repeatedly. When a JavaScript shell, consent wall, or challenge is detected, " +
      "the result includes a structured browser hint and automatically uses the interactive browser when this surface provides one. Treat search snippets only as routing metadata, " +
      "then open one different candidate or source before using its content as evidence. web_fetch also saves the complete response in a " +
      "content-addressed workspace artifact and returns its path (binary artifacts are base64 as labeled); analyze that file locally " +
      "instead of fetching the same endpoint again. For parameterized APIs, pass the base URL plus the structured `query` object so the host " +
      "encodes values exactly once and returns the effective request URL. Machine-readable API error documents fail closed even when their HTTP transport returned 200.",
    inputSchema: WEB_FETCH_INPUT_SCHEMA,
    annotations: withBuiltInToolIdentity("web_fetch", {
      // The network operation is observational, but the durable artifact is a visible workspace write.
      readOnly: false,
      destructive: false,
      idempotent: true,
      openWorld: true,
      risk: "low",
      title: "Web fetch",
      // P-14: web_fetch performs an outbound page GET — declare the network capability so the egress is
      // AUTHORIZED + RECORDED into the tamper-evident ledger rather than an unrecorded allow.
      permissions: [
        { id: "web_fetch.network", label: "Reach the network", surface: "network", grants: ["network"], scope: "network", reason: "Fetch a remote page over the network.", risk: "low", duration: "per-call" },
        { id: "web_fetch.artifact", label: "Save a fetched artifact", surface: "filesystem", grants: ["write"], scope: "sandbox", reason: "Preserve the complete response in the runtime-owned content-addressed artifact cache.", risk: "low", duration: "per-call" }
      ]
    }),
    async execute(input: JsonObject, context: ToolExecutionContext): Promise<JsonValue> {
      return await executeWebFetchRequest({
        port,
        input,
        context,
        artifactBudget,
        deadlineMs,
        label: "web_fetch",
        defaultMaxChars: 8000,
        ...(approveArtifactWrite !== undefined ? { approveArtifactWrite } : {})
      });
    }
  };
}

/**
 * Bounded collection reader. This is one explicit tool operation with ordered per-request receipts,
 * not implicit pagination: every URL/query pair is model-declared, independently policy-checked,
 * fetched once, and saved as its own content-addressed artifact.
 */
export function createWebFetchManyTool(port: WebFetchPort, opts?: WebFetchToolOptions): ToolDefinition {
  const deadlineMs = opts?.deadlineMs ?? WEB_TOOL_DEADLINE_MS;
  const approveArtifactWrite = opts?.approveArtifactWrite;
  const artifactBudget = { hashes: new Set<string>(), bytes: 0 };
  let artifactWriteTail: Promise<void> = Promise.resolve();
  const materialize = (
    page: WebPage,
    context: ToolExecutionContext,
    remainingMs: number,
  ): Promise<JsonObject | undefined> => {
    const write = artifactWriteTail.then(() =>
      materializeWebFetch(page, context, artifactBudget, remainingMs, approveArtifactWrite)
    );
    artifactWriteTail = write.then(() => undefined, () => undefined);
    return write;
  };
  return {
    name: "web_fetch_many",
    description:
      `Fetch an ordered finite collection of 1-${WEB_FETCH_BATCH_MAX_REQUESTS} known URLs or structured API requests in one bounded call. ` +
      "Use this after one representative request validates the endpoint/schema. Each request is independently checked against the same URL, DNS, redirect, error-document, deadline, and artifact policy as web_fetch; there is no implicit pagination or retry. " +
      "Returns a compact ordered preview and a complete artifact receipt per successful response so deterministic local computation can read the saved files.",
    inputSchema: WEB_FETCH_MANY_INPUT_SCHEMA,
    annotations: withBuiltInToolIdentity("web_fetch_many", {
      readOnly: false,
      destructive: false,
      idempotent: true,
      openWorld: true,
      risk: "low",
      title: "Web fetch many",
      permissions: [
        { id: "web_fetch_many.network", label: "Reach the network", surface: "network", grants: ["network"], scope: "network", reason: "Fetch a bounded collection of remote pages over the network.", risk: "low", duration: "per-call" },
        { id: "web_fetch_many.artifact", label: "Save fetched artifacts", surface: "filesystem", grants: ["write"], scope: "sandbox", reason: "Preserve each complete response in the runtime-owned content-addressed artifact cache.", risk: "low", duration: "per-call" },
      ],
    }),
    async execute(input: JsonObject, context: ToolExecutionContext): Promise<JsonValue> {
      const requests = declaredField(input, "requests"); // never Object.prototype.requests
      if (!Array.isArray(requests) || requests.length < 1 || requests.length > WEB_FETCH_BATCH_MAX_REQUESTS) {
        return {
          protocol: OMEGA_WEB_FETCH_RESPONSE_PROTOCOL,
          ok: false,
          code: "invalid_batch",
          error: `web_fetch_many: 'requests' must contain 1-${WEB_FETCH_BATCH_MAX_REQUESTS} request objects.`,
        };
      }
      const results: JsonObject[] = new Array(requests.length);
      let cursor = 0;
      const worker = async (): Promise<void> => {
        for (;;) {
          const index = cursor;
          cursor += 1;
          if (index >= requests.length) return;
          const request = requests[index];
          results[index] = typeof request === "object" && request !== null && !Array.isArray(request)
            ? await executeWebFetchRequest({
                port,
                input: request as JsonObject,
                context,
                artifactBudget,
                deadlineMs,
                label: `web_fetch_many[${index}]`,
                defaultMaxChars: 1200,
                materialize,
              })
            : {
                protocol: OMEGA_WEB_FETCH_RESPONSE_PROTOCOL,
                ok: false,
                code: "invalid_batch",
                error: `web_fetch_many[${index}]: request must be an object.`,
              };
        }
      };
      await Promise.all(
        Array.from(
          { length: Math.min(WEB_FETCH_BATCH_CONCURRENCY, requests.length) },
          () => worker(),
        ),
      );
      const succeeded = results.filter((result) => result["ok"] === true).length;
      return {
        protocol: OMEGA_WEB_FETCH_RESPONSE_PROTOCOL,
        ok: succeeded === results.length,
        complete: succeeded === results.length,
        requested: results.length,
        succeeded,
        failed: results.length - succeeded,
        results,
      };
    },
  };
}

/** True when a tool result object signals a successful foraging action. */
export function isSuccessfulForage(result: unknown): result is { ok: true } {
  return typeof result === "object" && result !== null && (result as { ok?: unknown }).ok === true;
}

// The read that never takes a field from Object.prototype (PPOLL-RUNTIME). At the end so that no line above it moves (the docs cite this file by line number).
import { declaredField } from "./declared-field.js";
import { firstElementContent, replaceElements, replaceSpans, replaceTags } from "./linear-text.js";

/** The attributes of each tag that `open` finds: from its name to the next `>`. Each part of the page is read once. */
function* webFetchTagAttributes(html: string, open: RegExp): Generator<{ readonly start: number; readonly text: string }> {
  for (let match = open.exec(html); match !== null; match = open.exec(html)) {
    const start = open.lastIndex;
    const end = html.indexOf(">", start);
    yield { start, text: html.slice(start, end < 0 ? html.length : end) };
    if (end < 0) return;
    open.lastIndex = end;
  }
}

/** Whether a script tag has a `src`. */
function hasScriptSource(html: string): boolean {
  for (const { text } of webFetchTagAttributes(html, /<script\b/giu)) if (/\bsrc\s*=/iu.test(text)) return true;
  return false;
}

/** Whether a div, main or body tag has a quoted id or class that names an app container. */
function hasAppShellElement(html: string): boolean {
  const lastClose = html.lastIndexOf(">");
  if (lastClose < 0) return false;
  for (const { start, text } of webFetchTagAttributes(html, /<(?:div|main|body)/giu)) {
    for (const attribute of text.matchAll(/(?:id|class)=["']/giu)) {
      const value = start + attribute.index + attribute[0].length;
      const length = html.slice(value, lastClose).search(/["']/u);
      if (length < 0) return false; // no closed value from here on
      if (regExpTest(WEB_FETCH_APP_SHELL_NAME, html.slice(value, value + length))) return true;
    }
  }
  return false;
}

// Connection reuse for the native page reader. Declared last so the lines above keep their numbers (docs cite them).
//
// Why a pool is safe here, while requests-toolkit.ts keeps `agent: false`: that toolkit connects by URL hostname
// through its own lookup, so a pooled socket there could reach an address the call never checked. This reader
// connects to `input.address`, the numeric address this hop has just resolved and validated, and Node's agent keys
// each pooled socket by that address, the port, the family and, for HTTPS, the TLS servername. A reused socket is
// therefore always one already connected to a validated address and verified for the same TLS name. Keep the
// request host the validated numeric address: connecting by hostname with a custom lookup would make this unsafe.
//
// Each createHttpWebFetchPort call owns its own pool (found through the request signal), so two ports never share
// a socket. TLS session resumption stays off (maxCachedSessions: 0), as it was with a fresh agent per request.
// Idle sockets close after 5 s and are unref'd, so a one-shot process still exits promptly.
import { Agent as HttpAgent, type ClientRequest } from "node:http";
import { Agent as HttpsAgent } from "node:https";

const WEB_FETCH_AGENT_OPTIONS = {
  keepAlive: true,
  keepAliveMsecs: 1_000,
  maxFreeSockets: 8,
  timeout: 5_000,
  scheduling: "lifo"
} as const;

interface WebFetchConnectionPool {
  readonly http: HttpAgent;
  readonly https: HttpsAgent;
}

const webFetchPortPools = new WeakMap<object, WebFetchConnectionPool>();
const webFetchSignalPools = new WeakMap<AbortSignal, WebFetchConnectionPool>();
/** Request inputs that must use a fresh, unpooled socket: the single reconnect after a stale pooled socket. */
const webFetchFreshInputs = new WeakSet<NativeWebFetchRequestInput>();

/** Ties one fetchPage call's request signal to its port's connection pool and returns the signal unchanged. */
function webFetchPoolSignal(portOptions: object, signal: AbortSignal): AbortSignal {
  let pool = webFetchPortPools.get(portOptions);
  if (pool === undefined) {
    pool = {
      http: new HttpAgent(WEB_FETCH_AGENT_OPTIONS),
      https: new HttpsAgent({ ...WEB_FETCH_AGENT_OPTIONS, maxCachedSessions: 0 })
    };
    webFetchPortPools.set(portOptions, pool);
  }
  webFetchSignalPools.set(signal, pool);
  return signal;
}

/** The port's pooled agent for this request, or `false` (a fresh socket per request) when it has no pool or is the reconnect. */
function webFetchAgent(input: NativeWebFetchRequestInput): HttpAgent | false {
  if (webFetchFreshInputs.has(input)) return false;
  const pool = webFetchSignalPools.get(input.signal);
  if (pool === undefined) return false;
  return input.url.protocol === "https:" ? pool.https : pool.http;
}

/**
 * Settles a native request's errors. A server can close an idle pooled socket just as a request is written to it.
 * That request is reconnected once, on a fresh unpooled socket, and only when the socket was a reused one, no
 * response has arrived, the deadline has not fired and the error is a reset. A reset after the response started,
 * or on the fresh socket, rejects as before, so the request is never sent a third time.
 */
function watchWebFetchRequest(
  req: ClientRequest,
  input: NativeWebFetchRequestInput,
  resolve: (response: FetchLikeResponse) => void,
  reject: (reason: unknown) => void
): void {
  let responded = false;
  req.once("response", () => {
    responded = true;
  });
  req.once("error", (error: NodeJS.ErrnoException) => {
    const code = error?.code;
    const staleSocket = code === "ECONNRESET" || code === "EPIPE";
    if (!responded && staleSocket && req.reusedSocket && !input.signal.aborted && !webFetchFreshInputs.has(input)) {
      const fresh: NativeWebFetchRequestInput = { ...input };
      webFetchFreshInputs.add(fresh);
      performNativeWebRequest(fresh).then(resolve, reject);
      return;
    }
    reject(error);
  });
}
import { sameHostFetch } from "./same-host-fetch.js";
