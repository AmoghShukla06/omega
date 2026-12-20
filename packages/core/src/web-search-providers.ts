/**
 * web-search-providers — a keyless-by-default web-search PROVIDER LAYER, co-located with the seam it
 * composes (`web-research.ts`: `WebSearchPort` + `createWebSearchTool` + `createBraveSearchPort`).
 *
 * WHY THIS LIVES IN CORE. The core seam ships only ONE adapter — Brave — which is KEY-REQUIRED. A fresh
 * chat with no key therefore has NO search at all. This module adds a REAL keyless adapter (DuckDuckGo
 * Instant Answer) plus keyed adapters (Google/Tavily/SearXNG/Perplexity) and a resolver that ALWAYS yields
 * a working search port: Brave when a key is present (best quality), DuckDuckGo otherwise (works out of the
 * box, no key). It composes the seam — it does not reimplement the tool. Both `@omega/cli` (chat) and
 * `@omega/server` (workspace agent) consume it from here, so the dependency graph stays a clean fan-in on
 * core rather than the server reaching sideways into the CLI app.
 *
 * HONEST LIMITATION. The DuckDuckGo Instant Answer JSON endpoint is NOT a general web index: it returns
 * instant answers, disambiguation topics, and a handful of related links — thinner and less fresh than
 * Brave's ranked web results. It exists so search is available with zero config; set OMEGA_BRAVE_API_KEY
 * (or a Tavily/Google/Perplexity key) for real ranked web search. (DDG's richer SERP has no documented
 * stable keyless JSON API, so Instant Answer is the honest keyless choice.)
 *
 * FAIL-CLOSED. Network / HTTP errors throw from `search()` and are caught by the core tool wrapper
 * (`createWebSearchTool`), which returns `{ ok:false, error }` — a repairable result, never a crash.
 */
import {
  createBraveSearchPort,
  createExaSearchPort,
  createFirecrawlSearchPort,
  createParallelSearchPort,
  createWebSearchTool,
  createYouSearchPort,
  webRequestSignal,
  type WebSearchExecution,
  type WebSearchPort,
  type WebSearchProviderFailure,
  type WebSearchResult
} from "./web-research.js";
import { createSerpApiSearchPort, createSerperSearchPort } from "./serp-search-providers.js";
import type { ToolDefinition } from "./types.js";
import { linkedResults, resultRecords } from "./web-search-results.js";

/**
 * Minimal structural fetch type (core's FetchLike is internal/not exported).
 * `method`/`body` are optional so the same type serves GET adapters (Brave, DuckDuckGo, Google) and
 * POST adapters (Tavily). Existing callers pass only `headers`; this stays assignable from global fetch.
 */
export type SearchFetch = (
  input: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}>;

function defaultFetch(): SearchFetch {
  return globalThis.fetch as unknown as SearchFetch;
}

// ---------------------------------------------------------------------------
// DuckDuckGo Instant Answer adapter (KEYLESS) — real WebSearchPort
// ---------------------------------------------------------------------------

const DDG_ENDPOINT = "https://api.duckduckgo.com/";
// The Instant Answer API (DDG_ENDPOINT) only resolves ENTITY/topic queries (e.g. "Notion", "quantum
// computing") — it returns NOTHING for real research queries ("privacy-first note-taking app
// competitors"). The HTML results endpoint returns actual ranked web results keylessly, so it is the
// fallback that makes `web_search` genuinely useful out-of-box (verified: IA→0, HTML→dozens of links).
const DDG_HTML_ENDPOINT = "https://html.duckduckgo.com/html/";
const DDG_HTML_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
/**
 * DuckDuckGo's own signs that its HTML page answered the query: `result__a`, the class of every result link
 * (the one `parseDuckDuckGoHtml` reads), or `no-results`, the class of the block the page shows when nothing
 * matched. A challenge page, an empty page or a changed layout has neither.
 */
const DDG_HTML_ANSWERED = /\bclass="[^"]*\b(?:result__a|no-results)\b/i;

/**
 * The first sentence a person sees when keyless web search could not run because the free search service
 * did not answer this machine. Every surface keeps it; a surface may replace only the second sentence.
 */
export const KEYLESS_SEARCH_DID_NOT_RUN_FIRST_SENTENCE =
  "Web search did not run: the free search service did not answer this machine.";

/**
 * The words the `web_search` tool's failed result carries when keyless search could not run: the first
 * sentence, then how to set a search provider. The HTTP statuses stay in the error detail, not in these words.
 */
export const KEYLESS_SEARCH_DID_NOT_RUN =
  `${KEYLESS_SEARCH_DID_NOT_RUN_FIRST_SENTENCE} To search from here, set a search provider key (for example TAVILY_API_KEY or OMEGA_BRAVE_API_KEY), or choose a provider with OMEGA_SEARCH_PROVIDER.`;

/** Minimal HTML-entity decode for the handful that appear in DDG result titles/snippets. */
function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#x27;|&#39;|&apos;/g, "'").replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_m, d) => { try { return String.fromCodePoint(Number(d)); } catch { return _m; } });
}

/** Strip tags + collapse whitespace from an HTML fragment (result titles/snippets carry <b> etc.). */
function stripHtml(fragment: string): string {
  return decodeHtmlEntities(fragment.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
}

/** DDG HTML result links are sometimes wrapped in a `/l/?…&uddg=<encoded-real-url>` redirect. */
function unwrapDdgRedirect(href: string): string {
  const m = href.match(/[?&]uddg=([^&]+)/);
  if (m?.[1]) { try { return decodeURIComponent(m[1]); } catch { /* fall through */ } }
  return href.startsWith("//") ? `https:${href}` : href;
}

/**
 * Parse the DuckDuckGo HTML results page into WebSearchResults. Each hit is an anchor
 * `<a … class="result__a" href="URL">TITLE</a>` optionally followed by a `result__snippet`. Robust to
 * markup drift: title+url come from the anchor; the snippet is best-effort by document order.
 */
function parseDuckDuckGoHtml(html: string, out: WebSearchResult[], limit: number, seen: Set<string>): void {
  const linkRe = /<a\b[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe = /class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippets: string[] = [];
  let sm: RegExpExecArray | null;
  while ((sm = snippetRe.exec(html)) !== null) { snippets.push(stripHtml(sm[1] ?? "")); }
  let m: RegExpExecArray | null;
  let idx = 0;
  while ((m = linkRe.exec(html)) !== null && out.length < limit) {
    const url = unwrapDdgRedirect(m[1] ?? "");
    const title = stripHtml(m[2] ?? "");
    idx += 1;
    if (url.length === 0 || title.length === 0 || seen.has(url)) continue;
    if (!/^https?:\/\//i.test(url)) continue;
    seen.add(url);
    out.push({ title, url, snippet: snippets[idx - 1] ?? "" });
  }
}

/** Shape of the bits of the DuckDuckGo Instant Answer JSON we read (everything optional/untrusted). */
interface DdgRelatedTopic {
  readonly Text?: unknown;
  readonly FirstURL?: unknown;
  /** Grouped disambiguation entries nest their topics here (e.g. category headers). */
  readonly Topics?: unknown;
}

/** Derive a human title from a DDG topic. DDG has no title field; `Text` is usually "Title - description". */
function titleFromText(text: string, url: string): string {
  const trimmed = text.trim();
  if (trimmed.length > 0) {
    const dash = trimmed.indexOf(" - ");
    return dash > 0 ? trimmed.slice(0, dash).trim() : trimmed;
  }
  // Fall back to the last meaningful URL path segment.
  try {
    const u = new URL(url);
    const seg = u.pathname.split("/").filter(Boolean).pop();
    return (seg ?? u.hostname).replace(/[_+]/g, " ");
  } catch {
    return url;
  }
}

/**
 * Flatten the nested DuckDuckGo `RelatedTopics` / `Results` arrays into flat WebSearchResults.
 * `seen` de-duplicates URLs across the abstract + Results + RelatedTopics (DDG often repeats the
 * AbstractURL as the first Result), so the model does not see the same link twice.
 */
function flattenDdgTopics(raw: unknown, out: WebSearchResult[], limit: number, seen: Set<string>): void {
  if (!Array.isArray(raw)) return;
  for (const entry of raw) {
    if (out.length >= limit) return;
    if (typeof entry !== "object" || entry === null) continue;
    const topic = entry as DdgRelatedTopic;
    // A grouped entry has no FirstURL but carries nested `Topics` — recurse into it.
    if (Array.isArray(topic.Topics)) {
      flattenDdgTopics(topic.Topics, out, limit, seen);
      continue;
    }
    const url = typeof topic.FirstURL === "string" ? topic.FirstURL : "";
    if (url.length === 0 || seen.has(url)) continue;
    seen.add(url);
    const text = typeof topic.Text === "string" ? topic.Text : "";
    out.push({ title: titleFromText(text, url), url, snippet: text });
  }
}

/**
 * DuckDuckGo Instant Answer adapter — KEYLESS. https://api.duckduckgo.com/?q=<q>&format=json&no_html=1
 * Maps the instant `AbstractText` (when present) plus `Results` and (flattened) `RelatedTopics` into
 * WebSearchResult[]. Fail-closed: when nothing came back and the HTML results page did not really answer,
 * `search()` throws with both HTTP statuses and {@link KEYLESS_SEARCH_DID_NOT_RUN} (the tool wrapper turns the
 * error into a failed result), so a search that never ran does not look like a search that found nothing.
 */
export function createDuckDuckGoSearchPort(options: { readonly fetchImpl?: SearchFetch; readonly endpoint?: string; readonly htmlEndpoint?: string } = {}): WebSearchPort {
  const endpoint = options.endpoint ?? DDG_ENDPOINT;
  const htmlEndpoint = options.htmlEndpoint ?? DDG_HTML_ENDPOINT;
  const fetchImpl: SearchFetch = options.fetchImpl ?? defaultFetch();
  // Best-effort HTML top-up: POST the query to the DDG HTML results page and parse real web results.
  // NEVER throws — a scrape can rate-limit or drift. `ok` says whether the page REALLY answered: HTTP 200
  // with a result link or the no-results block (DDG_HTML_ANSWERED). A 202 (DDG's challenge), another 2xx or a
  // 200 page with neither did not answer, so the caller never reports it as "reached, no results".
  async function htmlTopUp(query: string, out: WebSearchResult[], count: number, seen: Set<string>): Promise<{ ok: boolean; status?: number; unrecognized?: true }> {
    try {
      const res = await fetchImpl(htmlEndpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": DDG_HTML_UA, Accept: "text/html" },
        body: new URLSearchParams({ q: query, kl: "us-en" }).toString(),
        ...webRequestSignal()
      });
      if (res.status !== 200) { return { ok: false, status: res.status }; }
      const page = await res.text();
      parseDuckDuckGoHtml(page, out, count, seen);
      return DDG_HTML_ANSWERED.test(page) ? { ok: true, status: 200 } : { ok: false, status: 200, unrecognized: true };
    } catch { return { ok: false }; }
  }
  return {
    // Kept for the surfaced-backend contract even though the port now also reads the HTML results page.
    id: "duckduckgo-instant-answer",
    async search(query, opts) {
      const count = Math.max(1, Math.min(20, opts?.count ?? 5));
      const out: WebSearchResult[] = [];
      const seen = new Set<string>();
      // 1. The Instant Answer API — fast, and the ONLY source of the curated abstract for entity queries.
      //    Fail-SOFT here (unlike before): a flaky IA response must not sink the whole search when the HTML
      //    results endpoint can still answer. Its status is kept for the error when the search cannot run.
      let iaStatus: number | undefined;
      try {
        const params = new URLSearchParams({ q: query, format: "json", no_html: "1", no_redirect: "1", t: "omega" });
        const res = await fetchImpl(`${endpoint}?${params.toString()}`, { headers: { Accept: "application/json" }, ...webRequestSignal() });
        iaStatus = res.status;
        if (res.ok) {
          const body = (await res.json()) as {
            AbstractText?: unknown; AbstractURL?: unknown; Heading?: unknown; Results?: unknown; RelatedTopics?: unknown;
          };
          const abstract = typeof body.AbstractText === "string" ? body.AbstractText : "";
          const abstractUrl = typeof body.AbstractURL === "string" ? body.AbstractURL : "";
          if (abstract.length > 0 && abstractUrl.length > 0) {
            const heading = typeof body.Heading === "string" && body.Heading.trim().length > 0 ? body.Heading.trim() : titleFromText(abstract, abstractUrl);
            out.push({ title: heading, url: abstractUrl, snippet: abstract });
            seen.add(abstractUrl);
          }
          flattenDdgTopics(body.Results, out, count, seen);
          flattenDdgTopics(body.RelatedTopics, out, count, seen);
        }
      } catch { /* fall through to the HTML results endpoint */ }
      // 2. Top up with REAL ranked web results whenever the IA API came up short (the common case for
      //    research-style queries, where the IA API returns nothing). This is what makes keyless search work.
      let html: { ok: boolean; status?: number; unrecognized?: true } = { ok: false };
      if (out.length < count) {
        html = await htmlTopUp(query, out, count, seen);
      }
      // Fail closed when nothing came back and the HTML page did not really answer. An empty 200 from the
      // Instant Answer API does not mean "found nothing" (it knows only entities): [] is honest only when the
      // HTML page answered with its results or its no-results block.
      if (out.length === 0 && !html.ok) {
        const htmlStatus = `${html.status ?? "error"}${html.unrecognized === true ? " without a results page" : ""}`;
        throw new Error(`DuckDuckGo search failed (Instant Answer HTTP ${iaStatus ?? "error"}, HTML HTTP ${htmlStatus}). ${KEYLESS_SEARCH_DID_NOT_RUN}`);
      }
      return out.slice(0, count);
    }
  };
}

// ---------------------------------------------------------------------------
// Google Programmable Search adapter (KEY + CX required) — real WebSearchPort
// ---------------------------------------------------------------------------

const GOOGLE_ENDPOINT = "https://www.googleapis.com/customsearch/v1";

/**
 * Google Programmable Search (Custom Search JSON API) adapter. Requires BOTH an API key and a
 * Programmable Search Engine id (`cx`) — a key alone cannot search, so construction is fail-closed on
 * either being empty. https://www.googleapis.com/customsearch/v1?key=KEY&cx=CX&q=Q
 * Maps `items[]` ({title, link, snippet}) → WebSearchResult. Network/HTTP errors throw from `search()`
 * and are caught by the core tool wrapper. The API caps `num` at 10 (unlike Brave's 20).
 */
export function createGoogleSearchPort(options: {
  readonly apiKey: string;
  readonly cx: string;
  readonly fetchImpl?: SearchFetch;
  readonly endpoint?: string;
}): WebSearchPort {
  const apiKey = options.apiKey?.trim();
  const cx = options.cx?.trim();
  if (!apiKey || !cx) {
    throw new Error("createGoogleSearchPort: apiKey and cx are both required (web search is fail-closed).");
  }
  const endpoint = options.endpoint ?? GOOGLE_ENDPOINT;
  const fetchImpl: SearchFetch = options.fetchImpl ?? defaultFetch();
  return {
    id: "google-programmable-search",
    async search(query, opts) {
      // Google Custom Search JSON API caps `num` at 10.
      const count = Math.max(1, Math.min(10, opts?.count ?? 5));
      const params = new URLSearchParams({ key: apiKey, cx, q: query, num: String(count) });
      const res = await fetchImpl(`${endpoint}?${params.toString()}`, { headers: { Accept: "application/json" }, ...webRequestSignal() });
      if (!res.ok) {
        throw new Error(`Google Programmable Search HTTP ${res.status}`);
      }
      const body = (await res.json()) as { items?: Array<Record<string, unknown>> };
      return linkedResults(resultRecords(body.items, "Google").map((it) => ({
        title: String(it["title"] ?? ""),
        url: String(it["link"] ?? ""),
        snippet: String(it["snippet"] ?? "")
      })), count);
    }
  };
}

// ---------------------------------------------------------------------------
// Tavily Search adapter (KEY required, POST) — real WebSearchPort
// ---------------------------------------------------------------------------

const TAVILY_ENDPOINT = "https://api.tavily.com/search";

/**
 * Tavily Search API adapter — a POST JSON endpoint built for agents.
 * POST https://api.tavily.com/search with body {api_key, query, max_results}. Fail-closed on an empty
 * apiKey at construction. Maps `results[]` ({title, url, content}) → WebSearchResult (content→snippet).
 * Network/HTTP errors throw from `search()` and are caught by the core tool wrapper.
 */
export function createTavilySearchPort(options: {
  readonly apiKey: string;
  readonly fetchImpl?: SearchFetch;
  readonly endpoint?: string;
}): WebSearchPort {
  const apiKey = options.apiKey?.trim();
  if (!apiKey) {
    throw new Error("createTavilySearchPort: apiKey is required (web search is fail-closed).");
  }
  const endpoint = options.endpoint ?? TAVILY_ENDPOINT;
  const fetchImpl: SearchFetch = options.fetchImpl ?? defaultFetch();
  return {
    id: "tavily-search",
    async search(query, opts) {
      const maxResults = Math.max(1, Math.min(20, opts?.count ?? 5));
      const res = await fetchImpl(endpoint, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ api_key: apiKey, query, max_results: maxResults }),
        ...webRequestSignal()
      });
      if (!res.ok) {
        throw new Error(`Tavily search HTTP ${res.status}`);
      }
      const body = (await res.json()) as { results?: Array<Record<string, unknown>> };
      return linkedResults(resultRecords(body.results, "Tavily").map((r) => ({
        title: String(r["title"] ?? ""),
        url: String(r["url"] ?? ""),
        snippet: String(r["content"] ?? "")
      })), maxResults);
    }
  };
}

// ---------------------------------------------------------------------------
// SearXNG adapter (NO API key — needs a self-hosted/community BASE URL) — real WebSearchPort
// ---------------------------------------------------------------------------

/**
 * SearXNG adapter — a privacy-respecting metasearch engine with a public JSON API. It is KEYLESS but
 * NOT zero-config: there is no single canonical host, so an instance BASE URL is required (your own or a
 * community one). GET `${baseUrl}/search?q=<q>&format=json`. Fail-closed on an empty baseUrl at
 * construction. Maps `results[]` ({title, url, content}) → WebSearchResult (content→snippet).
 * Network/HTTP errors throw from `search()` and are caught by the core tool wrapper.
 */
export function createSearxngSearchPort(options: {
  readonly baseUrl: string;
  readonly fetchImpl?: SearchFetch;
}): WebSearchPort {
  // Strip a trailing slash so `${baseUrl}/search` never double-slashes.
  const baseUrl = options.baseUrl?.trim().replace(/\/+$/, "");
  if (!baseUrl) {
    throw new Error("createSearxngSearchPort: baseUrl is required (web search is fail-closed).");
  }
  const fetchImpl: SearchFetch = options.fetchImpl ?? defaultFetch();
  return {
    id: "searxng-search",
    async search(query, opts) {
      const count = Math.max(1, Math.min(20, opts?.count ?? 5));
      const params = new URLSearchParams({ q: query, format: "json" });
      const res = await fetchImpl(`${baseUrl}/search?${params.toString()}`, { headers: { Accept: "application/json" }, ...webRequestSignal() });
      if (!res.ok) {
        throw new Error(`SearXNG search HTTP ${res.status}`);
      }
      const body = (await res.json()) as { results?: Array<Record<string, unknown>> };
      return linkedResults(resultRecords(body.results, "SearXNG").map((r) => ({
        title: String(r["title"] ?? ""),
        url: String(r["url"] ?? ""),
        snippet: String(r["content"] ?? "")
      })), count);
    }
  };
}

// ---------------------------------------------------------------------------
// Perplexity adapter (KEY required, POST chat-completions) — real WebSearchPort
// ---------------------------------------------------------------------------

const PERPLEXITY_ENDPOINT = "https://api.perplexity.ai/chat/completions";

/** Derive a human title for a Perplexity citation URL (it has no title field): use the host, else a label. */
function titleFromCitationUrl(url: string): string {
  try {
    return new URL(url).hostname || "Perplexity citation";
  } catch {
    return "Perplexity citation";
  }
}

/**
 * Perplexity adapter — Perplexity answers a query and grounds it with web sources.
 * POST https://api.perplexity.ai/chat/completions with {model:"sonar", messages:[{role:"user", content:q}]}
 * and `Authorization: Bearer <key>`. Fail-closed on an empty apiKey at construction.
 *
 * Response shape is defensive: prefer a structured `search_results`/`results` array ({title,url}) when
 * present, otherwise fall back to the top-level `citations` array (URL strings) — each citation becomes a
 * WebSearchResult with a host-derived title and a slice of the model's answer as the snippet.
 * Network/HTTP errors throw from `search()` and are caught by the core tool wrapper.
 */
export function createPerplexitySearchPort(options: {
  readonly apiKey: string;
  readonly model?: string;
  readonly fetchImpl?: SearchFetch;
  readonly endpoint?: string;
}): WebSearchPort {
  const apiKey = options.apiKey?.trim();
  if (!apiKey) {
    throw new Error("createPerplexitySearchPort: apiKey is required (web search is fail-closed).");
  }
  const model = options.model ?? "sonar";
  const endpoint = options.endpoint ?? PERPLEXITY_ENDPOINT;
  const fetchImpl: SearchFetch = options.fetchImpl ?? defaultFetch();
  return {
    id: "perplexity-search",
    async search(query, opts) {
      const count = Math.max(1, Math.min(20, opts?.count ?? 5));
      const res = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({ model, messages: [{ role: "user", content: query }] }),
        ...webRequestSignal()
      });
      if (!res.ok) {
        throw new Error(`Perplexity search HTTP ${res.status}`);
      }
      const body = (await res.json()) as {
        citations?: unknown;
        search_results?: unknown;
        results?: unknown;
        choices?: Array<{ message?: { content?: unknown } }>;
      };

      // The model's answer text — used as a snippet for bare citation URLs.
      const answer =
        typeof body.choices?.[0]?.message?.content === "string" ? (body.choices[0]!.message!.content as string) : "";
      const answerSnippet = answer.length > 0 ? answer.slice(0, 280) : "";

      // 1. Prefer a structured results array carrying titles + urls when Perplexity returns a NON-EMPTY
      //    one (an empty structured array must fall through to the citations fallback below).
      const structured =
        Array.isArray(body.search_results) && body.search_results.length > 0
          ? body.search_results
          : Array.isArray(body.results) && body.results.length > 0
            ? body.results
            : null;
      if (structured) {
        const out: WebSearchResult[] = [];
        for (const entry of structured) {
          if (out.length >= count) break;
          if (typeof entry !== "object" || entry === null) continue;
          const rec = entry as Record<string, unknown>;
          const url = typeof rec["url"] === "string" ? rec["url"] : "";
          if (url.length === 0) continue;
          const title = typeof rec["title"] === "string" && rec["title"].length > 0 ? rec["title"] : titleFromCitationUrl(url);
          const snippet = typeof rec["snippet"] === "string" ? rec["snippet"] : answerSnippet;
          out.push({ title, url, snippet });
        }
        return out;
      }

      // 2. Fall back to the top-level `citations` array of URL strings.
      const out: WebSearchResult[] = [];
      if (Array.isArray(body.citations)) {
        for (const citation of body.citations) {
          if (out.length >= count) break;
          if (typeof citation !== "string" || citation.length === 0) continue;
          out.push({ title: titleFromCitationUrl(citation), url: citation, snippet: answerSnippet });
        }
      }
      return out;
    }
  };
}

// ---------------------------------------------------------------------------
// Provider registry
// ---------------------------------------------------------------------------

export interface SearchProviderEntry {
  readonly id: string;
  readonly label: string;
  /** True when this provider cannot search without an API key. */
  readonly needsKey: boolean;
  /** Env var names checked (in order) for the key when `needsKey` is true. */
  readonly keyEnvVars: readonly string[];
  /** Build a core WebSearchPort, or return null when a required key is missing. */
  createPort(opts: { readonly env: Record<string, string | undefined>; readonly fetchImpl?: SearchFetch }): WebSearchPort | null;
}

function readEnvKey(env: Record<string, string | undefined>, vars: readonly string[]): string {
  for (const name of vars) {
    const value = (env[name] ?? "").trim();
    if (value.length > 0) return value;
  }
  return "";
}

/** The web-search providers Omega knows about. With no provider named, the first in `SEARCH_PROVIDER_AUTO_ORDER` whose key is set is used (`parallel`, agent-native with no anti-bot walls, then `brave`); `duckduckgo` is the keyless fallback. */
export const SEARCH_PROVIDERS: readonly SearchProviderEntry[] = [
  {
    id: "parallel",
    label: "Parallel Search",
    needsKey: true,
    keyEnvVars: ["PARALLEL_API_KEY", "OMEGA_PARALLEL_API_KEY"],
    createPort({ env, fetchImpl }) {
      const apiKey = readEnvKey(env, ["PARALLEL_API_KEY", "OMEGA_PARALLEL_API_KEY"]);
      if (apiKey.length === 0) return null;
      return createParallelSearchPort({ apiKey, ...(fetchImpl ? { fetchImpl } : {}) });
    }
  },
  {
    id: "brave",
    label: "Brave Search",
    needsKey: true,
    keyEnvVars: ["OMEGA_BRAVE_API_KEY", "BRAVE_API_KEY"],
    createPort({ env, fetchImpl }) {
      const apiKey = readEnvKey(env, ["OMEGA_BRAVE_API_KEY", "BRAVE_API_KEY"]);
      if (apiKey.length === 0) return null;
      return createBraveSearchPort({ apiKey, ...(fetchImpl ? { fetchImpl } : {}) });
    }
  },
  {
    id: "firecrawl",
    label: "Firecrawl Search",
    needsKey: true,
    keyEnvVars: ["FIRECRAWL_API_KEY", "OMEGA_FIRECRAWL_API_KEY"],
    createPort({ env, fetchImpl }) {
      const apiKey = readEnvKey(env, ["FIRECRAWL_API_KEY", "OMEGA_FIRECRAWL_API_KEY"]);
      if (apiKey.length === 0) return null;
      return createFirecrawlSearchPort({ apiKey, ...(fetchImpl ? { fetchImpl } : {}) });
    }
  },
  {
    id: "exa",
    label: "Exa Search",
    needsKey: true,
    keyEnvVars: ["EXA_API_KEY", "OMEGA_EXA_API_KEY"],
    createPort({ env, fetchImpl }) {
      const apiKey = readEnvKey(env, ["EXA_API_KEY", "OMEGA_EXA_API_KEY"]);
      if (apiKey.length === 0) return null;
      return createExaSearchPort({ apiKey, ...(fetchImpl ? { fetchImpl } : {}) });
    }
  },
  {
    id: "you",
    label: "You.com Search",
    needsKey: true,
    keyEnvVars: ["YOUCOM_API_KEY", "YOU_API_KEY", "OMEGA_YOU_API_KEY"],
    createPort({ env, fetchImpl }) {
      const apiKey = readEnvKey(env, ["YOUCOM_API_KEY", "YOU_API_KEY", "OMEGA_YOU_API_KEY"]);
      if (apiKey.length === 0) return null;
      return createYouSearchPort({ apiKey, ...(fetchImpl ? { fetchImpl } : {}) });
    }
  },
  {
    id: "google",
    label: "Google Programmable Search",
    needsKey: true,
    // Both are listed for the operator hint; the gate below requires BOTH (AND), not either.
    keyEnvVars: ["GOOGLE_SEARCH_API_KEY", "GOOGLE_SEARCH_CX"],
    createPort({ env, fetchImpl }) {
      // Google needs a key AND a search-engine id; readEnvKey is OR, so read each separately.
      const apiKey = readEnvKey(env, ["GOOGLE_SEARCH_API_KEY"]);
      const cx = readEnvKey(env, ["GOOGLE_SEARCH_CX"]);
      if (apiKey.length === 0 || cx.length === 0) return null;
      return createGoogleSearchPort({ apiKey, cx, ...(fetchImpl ? { fetchImpl } : {}) });
    }
  },
  {
    id: "tavily",
    label: "Tavily Search",
    needsKey: true,
    keyEnvVars: ["TAVILY_API_KEY"],
    createPort({ env, fetchImpl }) {
      const apiKey = readEnvKey(env, ["TAVILY_API_KEY"]);
      if (apiKey.length === 0) return null;
      return createTavilySearchPort({ apiKey, ...(fetchImpl ? { fetchImpl } : {}) });
    }
  },
  {
    id: "searxng",
    label: "SearXNG (self-hosted/community metasearch)",
    // No API key, but a base URL is required — reuse the needsKey/keyEnvVars gate so resolution falls
    // back to duckduckgo when SEARXNG_URL is unset (the URL plays the role of the "key" here).
    needsKey: true,
    keyEnvVars: ["SEARXNG_URL"],
    createPort({ env, fetchImpl }) {
      const baseUrl = readEnvKey(env, ["SEARXNG_URL"]);
      if (baseUrl.length === 0) return null;
      return createSearxngSearchPort({ baseUrl, ...(fetchImpl ? { fetchImpl } : {}) });
    }
  },
  {
    id: "perplexity",
    label: "Perplexity",
    needsKey: true,
    keyEnvVars: ["PERPLEXITY_API_KEY"],
    createPort({ env, fetchImpl }) {
      const apiKey = readEnvKey(env, ["PERPLEXITY_API_KEY"]);
      if (apiKey.length === 0) return null;
      return createPerplexitySearchPort({ apiKey, ...(fetchImpl ? { fetchImpl } : {}) });
    }
  },
  {
    id: "serper",
    label: "Serper (Google results)",
    needsKey: true,
    keyEnvVars: ["SERPER_API_KEY", "OMEGA_SERPER_API_KEY"],
    createPort({ env, fetchImpl }) {
      const apiKey = readEnvKey(env, ["SERPER_API_KEY", "OMEGA_SERPER_API_KEY"]);
      if (apiKey.length === 0 || apiKey.length > 512) return null; // over the factory's key bound: fall back, do not throw
      return createSerperSearchPort({ apiKey, ...(fetchImpl ? { fetchImpl } : {}) });
    }
  },
  {
    id: "serpapi",
    label: "SerpApi (Google results)",
    needsKey: true,
    keyEnvVars: ["SERPAPI_API_KEY", "OMEGA_SERPAPI_API_KEY"],
    createPort({ env, fetchImpl }) {
      const apiKey = readEnvKey(env, ["SERPAPI_API_KEY", "OMEGA_SERPAPI_API_KEY"]);
      if (apiKey.length === 0 || apiKey.length > 512) return null; // over the factory's key bound: fall back, do not throw
      return createSerpApiSearchPort({ apiKey, ...(fetchImpl ? { fetchImpl } : {}) });
    }
  },
  {
    id: "duckduckgo",
    label: "DuckDuckGo Instant Answer (keyless)",
    needsKey: false,
    keyEnvVars: [],
    createPort({ fetchImpl }) {
      return createDuckDuckGoSearchPort(fetchImpl ? { fetchImpl } : {});
    }
  }
];

export const DEFAULT_SEARCH_PROVIDER_ID = "brave" as const;

/** The keyed providers considered by the resolver when no provider is explicitly named. */
export const SEARCH_PROVIDER_AUTO_ORDER = ["parallel", "brave", "tavily", "exa", "firecrawl", "you", "perplexity", "serper", "serpapi", "google"] as const;

/** The web search provider entry with this id, or `undefined`. */
export function searchProviderById(id: string): SearchProviderEntry | undefined {
  return SEARCH_PROVIDERS.find((p) => p.id === id);
}

/** A provider picked from its key: the entry, the port it built and the variable that selected it. */
export interface KeyedSearchProvider {
  readonly provider: SearchProviderEntry;
  readonly port: WebSearchPort;
  readonly envVar: string;
}

/**
 * The first provider in {@link SEARCH_PROVIDER_AUTO_ORDER} whose `createPort({ env })` yields a port,
 * or `undefined` when none of their keys is set. Reads only `env`; sends no request.
 */
export function firstKeyedSearchProvider(
  env: Record<string, string | undefined>,
  options: { readonly fetchImpl?: SearchFetch } = {}
): KeyedSearchProvider | undefined {
  for (const id of SEARCH_PROVIDER_AUTO_ORDER) {
    const provider = searchProviderById(id);
    if (!provider) continue;
    const port = provider.createPort({ env, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) });
    if (!port) continue;
    const envVar = provider.keyEnvVars.find((name) => (env[name] ?? "").trim().length > 0) ?? provider.keyEnvVars[0] ?? id;
    return { provider, port, envVar };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Resolution — an ordered provider chain with a keyless fallback
// ---------------------------------------------------------------------------

const SEARCH_PROVIDER_CHAIN_ORDER = [...SEARCH_PROVIDER_AUTO_ORDER.filter((id) => id !== "google"), "google"] as const;

interface SearchProviderChain {
  readonly port: WebSearchPort;
  readonly primary: SearchProviderEntry;
  readonly primaryEnvVar: string;
  readonly preferredMissing?: SearchProviderEntry;
  readonly preferredUnknown?: string;
}

function createConfiguredPort(
  provider: SearchProviderEntry,
  env: Record<string, string | undefined>,
  fetchImpl?: SearchFetch
): WebSearchPort | null {
  try {
    return provider.createPort({ env, ...(fetchImpl ? { fetchImpl } : {}) });
  } catch {
    // A malformed configured key must not prevent another provider from answering.
    return null;
  }
}

function createSearchProviderChain(options: {
  readonly env: Record<string, string | undefined>;
  readonly preferredId?: string;
  readonly fetchImpl?: SearchFetch;
}): SearchProviderChain {
  const providers = new Map(SEARCH_PROVIDERS.map((provider) => [provider.id, provider] as const));
  const candidates: Array<{ readonly provider: SearchProviderEntry; readonly port: WebSearchPort }> = [];
  const visited = new Set<string>();
  const add = (provider: SearchProviderEntry): WebSearchPort | null => {
    if (visited.has(provider.id)) return candidates.find((candidate) => candidate.provider.id === provider.id)?.port ?? null;
    visited.add(provider.id);
    const port = createConfiguredPort(provider, options.env, options.fetchImpl);
    if (!port) return null;
    candidates.push({ provider, port });
    return port;
  };

  const preferred = options.preferredId === undefined ? undefined : providers.get(options.preferredId);
  const preferredPort = preferred === undefined ? null : add(preferred);
  const preferredMissing = preferred !== undefined && preferredPort === null ? preferred : undefined;
  const preferredUnknown = preferred === undefined && options.preferredId !== undefined ? options.preferredId : undefined;

  // An explicit keyless choice is intentional: do not silently select a paid provider instead.
  if (preferred?.id !== KEYLESS_FALLBACK_ID) {
    for (const id of SEARCH_PROVIDER_CHAIN_ORDER) {
      const provider = providers.get(id);
      if (provider) add(provider);
    }
    const searxng = providers.get("searxng");
    if (searxng) add(searxng);
  }
  const duckduckgo = providers.get(KEYLESS_FALLBACK_ID);
  if (duckduckgo) add(duckduckgo);

  // The registry always contains DuckDuckGo; this guard keeps the failure explicit if it ever changes.
  const first = candidates[0];
  if (!first) {
    throw new Error("web_search: no providers are configured");
  }
  return {
    port: {
      // Keep the historical resolved-port id for callers that inspect it; metadata reports the
      // provider that actually answered when the first candidate fails.
      id: first.port.id,
      async search(query, opts) {
        return (await this.searchWithMetadata!(query, opts)).results;
      },
      async searchWithMetadata(query, opts): Promise<WebSearchExecution> {
        const failures: WebSearchProviderFailure[] = [];
        for (const candidate of candidates) {
          try {
            const results = await candidate.port.search(query, opts);
            return {
              results,
              backend: candidate.port.id,
              provider: candidate.provider.id,
              ...(failures.length > 0 ? { failures } : {})
            };
          } catch (error) {
            failures.push({
              providerId: candidate.provider.id,
              provider: candidate.provider.label,
              reason: error instanceof Error ? error.message : String(error)
            });
          }
        }
        const detail = failures.map((failure) => `${failure.provider}: ${failure.reason}`).join("; ");
        throw new Error(`all configured web-search providers failed${detail.length > 0 ? `: ${detail}` : ""}`);
      }
    },
    primary: first.provider,
    primaryEnvVar: first.provider.keyEnvVars.find((name) => (options.env[name] ?? "").trim().length > 0)
      ?? first.provider.keyEnvVars[0]
      ?? first.provider.id,
    ...(preferredMissing ? { preferredMissing } : {}),
    ...(preferredUnknown !== undefined ? { preferredUnknown } : {})
  };
}

export interface ResolvedSearchProvider {
  readonly providerId: string;
  readonly port: WebSearchPort | null;
  /** Honest, human-readable note on what was chosen and why (surfaced to the operator). */
  readonly note: string;
  /** `true` when the chosen provider could not be built and the keyless fallback was used instead. */
  readonly fallback?: true;
  /** `true` when the provider was named by `preferred` or `OMEGA_SEARCH_PROVIDER`, not picked by default. */
  readonly requested?: true;
}

const KEYLESS_FALLBACK_ID = "duckduckgo";

/**
 * Resolve an ordered chain of configured providers. The requested provider is tried first, then all
 * other keyed providers, SearXNG, and finally keyless DuckDuckGo. A failed provider is recorded and the
 * next one is tried in the same tool call, so a retired endpoint or bot challenge does not end search.
 */
export function resolveSearchProvider(options: {
  readonly env: Record<string, string | undefined>;
  readonly preferred?: string;
  readonly fetchImpl?: SearchFetch;
}): ResolvedSearchProvider {
  const env = options.env;
  const envPreference = (env.OMEGA_SEARCH_PROVIDER ?? "").trim();
  const explicitId = options.preferred ?? (envPreference.length > 0 ? envPreference : undefined);
  const keyed = explicitId === undefined ? firstKeyedSearchProvider(env, options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) : undefined;
  const chain = createSearchProviderChain({
    env,
    ...(explicitId !== undefined ? { preferredId: explicitId } : keyed ? { preferredId: keyed.provider.id } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {})
  });
  const requested = explicitId !== undefined ? { requested: true as const } : {};
  const primary = chain.primary;
  const isKeylessOnly = explicitId === undefined && primary.id === KEYLESS_FALLBACK_ID;
  let note: string;
  let fallback = false;

  if (chain.preferredUnknown !== undefined) {
    note = `unknown search provider "${chain.preferredUnknown}"; trying ${primary.label} (keyless fallback).`;
    fallback = true;
  } else if (chain.preferredMissing !== undefined) {
    const keyHint = missingKeyHint(chain.preferredMissing.keyEnvVars, env);
    note = `web_search: ${chain.preferredMissing.label} is unavailable — set ${keyHint}; trying ${primary.label} next.`;
    fallback = true;
  } else if (isKeylessOnly) {
    note = `web_search: using duckduckgo (keyless) — set OMEGA_BRAVE_API_KEY for Brave Search.`;
    fallback = true;
  } else if (explicitId !== undefined) {
    note = `web_search: using ${primary.label}.`;
  } else {
    note = `web_search: using ${primary.label} (from ${chain.primaryEnvVar}).`;
  }

  return {
    providerId: primary.id,
    port: chain.port,
    note,
    ...(fallback ? { fallback: true as const } : {}),
    ...requested
  };
}

// ---------------------------------------------------------------------------
// Integration entry point — a default web_search tool that always works
// ---------------------------------------------------------------------------

/** A fail-closed port used only if resolution ever yields a null port (so the tool still exists, named web_search). */
function unavailablePort(note: string): WebSearchPort {
  return {
    id: "unavailable",
    async search() {
      throw new Error(`web_search unavailable: ${note}`);
    }
  };
}

/**
 * Resolve a provider and wrap it as the core `web_search` ToolDefinition. This is the integration
 * entry point: it always returns a tool named "web_search", keyless-by-default. When the chosen provider
 * could not be built and the keyless fallback is used, results carry the resolution `note`, so the model
 * and the trace both see why the backend is DuckDuckGo: every result when you named the provider
 * (`preferred` or `OMEGA_SEARCH_PROVIDER`), and only the tool's first result when it was the default
 * choice, so a keyless setup does not pay for the note on every call.
 */
export function createDefaultWebSearchTool(options: {
  readonly env: Record<string, string | undefined>;
  readonly preferred?: string;
  readonly fetchImpl?: SearchFetch;
}): ToolDefinition {
  const resolved = resolveSearchProvider(options);
  const port = resolved.port ?? unavailablePort(resolved.note);
  if (resolved.fallback !== true) {
    return createWebSearchTool(port);
  }
  return createWebSearchTool(port, { note: resolved.note, ...(resolved.requested === true ? {} : { noteOnce: true }) });
}

/**
 * Like {@link createDefaultWebSearchTool} but also returns the resolution `note` and the resolved
 * `WebSearchPort` so a caller can wrap the port (e.g. to capture the fetched sources for citations)
 * or surface the honest provider note. The tool is unwrapped core `web_search`; wrap `port` yourself.
 */
export function resolveDefaultWebSearchPort(options: {
  readonly env: Record<string, string | undefined>;
  readonly preferred?: string;
  readonly fetchImpl?: SearchFetch;
}): { readonly port: WebSearchPort; readonly providerId: string; readonly note: string } {
  const resolved = resolveSearchProvider(options);
  return { port: resolved.port ?? unavailablePort(resolved.note), providerId: resolved.providerId, note: resolved.note };
}

/**
 * The variable(s) the fallback note tells the operator to set. Most providers list alternative names
 * for one key (any one works), so when none is set the first is named. Google lists two that are BOTH
 * required: when some are set and others are not, the missing ones are named, so a key without a
 * search-engine id says to set `GOOGLE_SEARCH_CX`.
 */
function missingKeyHint(keyEnvVars: readonly string[], env: Record<string, string | undefined>): string {
  const missing = keyEnvVars.filter((name) => (env[name] ?? "").trim().length === 0);
  if (missing.length === 0 || missing.length === keyEnvVars.length) {
    return keyEnvVars[0] ?? "the provider API key";
  }
  return missing.join(" and ");
}
