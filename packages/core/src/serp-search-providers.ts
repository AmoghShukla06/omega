/**
 * Google-results search providers for `web_search`: Serper.dev and SerpApi.
 *
 * Both return the ranked Google results as JSON. Each factory builds a `WebSearchPort` the same way the other
 * keyed providers do, so a key alone turns it on (`SERPER_API_KEY`, `SERPAPI_API_KEY`) and the registry in
 * `web-search-providers.ts` selects it. Search is read-only, so no approval is involved.
 *
 * Failures are payload-free. A {@link SerpSearchError} carries a code, the provider and the HTTP status; its
 * message never holds the API key, the query, the request URL or any of the reply. A non-2xx status reads
 * exactly "Serper search HTTP <status>" or "SerpApi search HTTP <status>", the form `web_search`'s retry
 * layer recognises for 429 and 5xx.
 */
import { ownField } from "./own-fields.js";
import type { WebSearchPort, WebSearchResult } from "./web-research.js";
import { WEB_REQUEST_TIMEOUT_MS } from "./web-research.js";
import { linkedResults } from "./web-search-results.js";

/** The part of `fetch` these providers use (a local copy of `SearchFetch`, so this module imports no provider file). */
type SerpFetch = (
  input: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

/** Why a Serper or SerpApi search failed. */
export type SerpSearchErrorCode =
  | "invalid_option"
  | "invalid_query"
  | "http_status"
  | "provider_error"
  | "too_large"
  | "malformed_reply";

/** A failed Serper or SerpApi search. The message holds the code (or the HTTP status), never the key, query, URL or reply. */
export class SerpSearchError extends Error {
  /** What failed. */
  readonly code: SerpSearchErrorCode;
  /** Which provider failed. */
  readonly provider: "serper" | "serpapi";
  /** The HTTP status, for `http_status`. */
  readonly status?: number;

  constructor(provider: "serper" | "serpapi", code: SerpSearchErrorCode, status?: number) {
    super(code === "http_status" ? `${labelOf(provider)} search HTTP ${String(status)}` : `${labelOf(provider)} search failed: ${code}`);
    this.name = "SerpSearchError";
    this.code = code;
    this.provider = provider;
    // A defined property, not an assignment: an inherited `status` setter cannot swallow it.
    if (status !== undefined) Object.defineProperty(this, "status", { value: status, enumerable: true, writable: true, configurable: true });
  }
}

function labelOf(provider: "serper" | "serpapi"): string {
  return provider === "serper" ? "Serper" : "SerpApi";
}

/** Options for {@link createSerperSearchPort} and {@link createSerpApiSearchPort}. */
interface SerpOptions {
  readonly apiKey: string;
  readonly gl?: string;
  readonly hl?: string;
  readonly location?: string;
  readonly includeAnswerBox?: boolean;
  readonly fetchImpl?: SerpFetch;
  readonly endpoint?: string;
  readonly timeoutMs?: number;
}

const SERPER_ENDPOINT = "https://google.serper.dev/search";
const SERPAPI_ENDPOINT = "https://serpapi.com/search.json";
const MAX_QUERY_CHARS = 2048;
const MAX_REPLY_CHARS = 2_000_000;
const MAX_KEY_CHARS = 512;
const MAX_LOCALE_CHARS = 128;
const MAX_TIMEOUT_MS = 120_000;
const FRESHNESS: Readonly<Record<string, string>> = { pd: "qdr:d", pw: "qdr:w", pm: "qdr:m", py: "qdr:y" };

interface Settings {
  readonly provider: "serper" | "serpapi";
  readonly apiKey: string;
  readonly gl: string | undefined;
  readonly hl: string | undefined;
  readonly location: string | undefined;
  readonly includeAnswerBox: boolean;
  readonly fetchImpl: SerpFetch;
  readonly endpoint: string;
  readonly timeoutMs: number;
}

function own(value: object, key: string): unknown {
  return Object.hasOwn(value, key) ? ownField(value, key) : undefined;
}

function boundedString(value: unknown, max: number, provider: "serper" | "serpapi"): string {
  if (typeof value !== "string") throw new SerpSearchError(provider, "invalid_option");
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > max) throw new SerpSearchError(provider, "invalid_option");
  return trimmed;
}

function readSettings(options: SerpOptions, provider: "serper" | "serpapi", defaultEndpoint: string, factory: string): Settings {
  if (typeof options !== "object" || options === null) throw new SerpSearchError(provider, "invalid_option");
  const apiKey = boundedString(own(options, "apiKey"), MAX_KEY_CHARS, provider);
  const optional = (key: string): string | undefined => {
    const value = own(options, key);
    return value === undefined ? undefined : boundedString(value, MAX_LOCALE_CHARS, provider);
  };
  const gl = optional("gl");
  const hl = optional("hl");
  const location = optional("location");
  const answerBox = own(options, "includeAnswerBox");
  if (answerBox !== undefined && typeof answerBox !== "boolean") throw new TypeError(`${factory}: includeAnswerBox must be true or false.`);
  const fetchOption = own(options, "fetchImpl");
  if (fetchOption !== undefined && typeof fetchOption !== "function") throw new SerpSearchError(provider, "invalid_option");
  const endpoint = own(options, "endpoint");
  if (endpoint !== undefined && (typeof endpoint !== "string" || endpoint.trim().length === 0)) throw new SerpSearchError(provider, "invalid_option");
  const timeout = own(options, "timeoutMs");
  if (timeout !== undefined && (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT_MS)) {
    throw new SerpSearchError(provider, "invalid_option");
  }
  return {
    provider,
    apiKey,
    gl,
    hl,
    location,
    includeAnswerBox: answerBox ?? true,
    fetchImpl: sameHostFetch((fetchOption as SerpFetch | undefined) ?? (globalThis.fetch as unknown as SerpFetch)),
    endpoint: typeof endpoint === "string" ? endpoint.trim() : defaultEndpoint,
    timeoutMs: typeof timeout === "number" ? timeout : WEB_REQUEST_TIMEOUT_MS
  };
}

function clampCount(count: number | undefined): number {
  if (typeof count !== "number" || !Number.isFinite(count)) return 5;
  return Math.max(1, Math.min(20, Math.trunc(count)));
}

function checkedQuery(query: string, provider: "serper" | "serpapi"): string {
  const trimmed = typeof query === "string" ? query.trim() : "";
  if (trimmed.length === 0 || trimmed.length > MAX_QUERY_CHARS) throw new SerpSearchError(provider, "invalid_query");
  return trimmed;
}

async function readJson(settings: Settings, url: string, init: { method: string; headers: Record<string, string>; body?: string }): Promise<Record<string, unknown>> {
  const { provider } = settings;
  let status: number;
  let ok: boolean;
  let text: string;
  try {
    const response = await settings.fetchImpl(url, { ...init, signal: AbortSignal.timeout(settings.timeoutMs) });
    status = response.status;
    ok = response.ok;
    if (!ok) throw new SerpSearchError(provider, "http_status", status);
    text = await response.text();
  } catch (error) {
    if (error instanceof SerpSearchError) throw error;
    // A transport failure's own message can name the URL, which for SerpApi holds the key.
    throw withRedirectReason(new SerpSearchError(provider, "provider_error"), error);
  }
  if (typeof text !== "string" || text.length > MAX_REPLY_CHARS) throw new SerpSearchError(provider, "too_large");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SerpSearchError(provider, "malformed_reply");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new SerpSearchError(provider, "malformed_reply");
  return parsed as Record<string, unknown>;
}

function slot(body: Record<string, unknown>, key: string, provider: "serper" | "serpapi"): Array<Record<string, unknown>> {
  const value = Object.hasOwn(body, key) ? body[key] : undefined;
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new SerpSearchError(provider, "malformed_reply");
  return value.filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null && !Array.isArray(entry));
}

function str(record: Record<string, unknown>, key: string): string | undefined {
  const value = Object.hasOwn(record, key) ? record[key] : undefined;
  return typeof value === "string" ? value : undefined;
}

function organicResult(entry: Record<string, unknown>): WebSearchResult {
  const date = str(entry, "date");
  return { title: str(entry, "title") ?? "", url: str(entry, "link") ?? "", snippet: str(entry, "snippet") ?? "", ...(date === undefined ? {} : { age: date }) };
}

function withAnswerBox(box: unknown, organic: WebSearchResult[], settings: Settings, snippetKeys: readonly string[]): WebSearchResult[] {
  if (!settings.includeAnswerBox || typeof box !== "object" || box === null || Array.isArray(box)) return organic;
  const record = box as Record<string, unknown>;
  const link = str(record, "link");
  const title = str(record, "title");
  if (link === undefined || title === undefined || link.trim().length === 0) return organic;
  let snippet = "";
  for (const key of snippetKeys) {
    const value = str(record, key);
    if (value !== undefined) { snippet = value; break; }
  }
  return [{ title, url: link, snippet }, ...organic.filter((result) => result.url !== link)];
}

/**
 * A Serper.dev search port (id `serper-search`): POST `https://google.serper.dev/search` with the key in the
 * `X-API-KEY` header. Maps `organic[]` to results, with an `answerBox` first when `includeAnswerBox` is on
 * (the default). Freshness `pd`, `pw`, `pm` and `py` is sent as `tbs`. Throws a {@link SerpSearchError} with
 * code `invalid_option` for a bad option, or a `TypeError` when `includeAnswerBox` is not `true` or `false`.
 */
export function createSerperSearchPort(options: SerpOptions): WebSearchPort {
  const settings = readSettings(options, "serper", SERPER_ENDPOINT, "createSerperSearchPort");
  return {
    id: "serper-search",
    async search(query, opts) {
      const q = checkedQuery(query, "serper");
      const count = clampCount(opts?.count);
      const tbs = opts?.freshness === undefined ? undefined : Object.hasOwn(FRESHNESS, opts.freshness) ? FRESHNESS[opts.freshness] : undefined;
      const body: Record<string, string | number> = { q, num: count };
      if (settings.gl !== undefined) body.gl = settings.gl;
      if (settings.hl !== undefined) body.hl = settings.hl;
      if (settings.location !== undefined) body.location = settings.location;
      if (tbs !== undefined) body.tbs = tbs;
      const reply = await readJson(settings, settings.endpoint, {
        method: "POST",
        headers: { "X-API-KEY": settings.apiKey, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body)
      });
      const organic = slot(reply, "organic", "serper").map(organicResult);
      return linkedResults(withAnswerBox(Object.hasOwn(reply, "answerBox") ? reply.answerBox : undefined, organic, settings, ["snippet"]), count);
    }
  };
}

/**
 * A SerpApi search port (id `serpapi-search`): GET `https://serpapi.com/search.json` with `engine=google`
 * and the key as `api_key` in the URL. Maps `organic_results[]` to results, with an `answer_box` first when
 * `includeAnswerBox` is on (the default). A "Success" reply without `organic_results` is no results; a
 * status of "Error", or an `error` without "Success", throws `provider_error`.
 */
export function createSerpApiSearchPort(options: SerpOptions): WebSearchPort {
  const settings = readSettings(options, "serpapi", SERPAPI_ENDPOINT, "createSerpApiSearchPort");
  return {
    id: "serpapi-search",
    async search(query, opts) {
      const q = checkedQuery(query, "serpapi");
      const count = clampCount(opts?.count);
      const tbs = opts?.freshness === undefined ? undefined : Object.hasOwn(FRESHNESS, opts.freshness) ? FRESHNESS[opts.freshness] : undefined;
      const params = new URLSearchParams({ engine: "google", q, num: String(count), api_key: settings.apiKey });
      if (settings.gl !== undefined) params.set("gl", settings.gl);
      if (settings.hl !== undefined) params.set("hl", settings.hl);
      if (settings.location !== undefined) params.set("location", settings.location);
      if (tbs !== undefined) params.set("tbs", tbs);
      const reply = await readJson(settings, `${settings.endpoint}?${params.toString()}`, { method: "GET", headers: { Accept: "application/json" } });
      const metadata = Object.hasOwn(reply, "search_metadata") ? reply.search_metadata : undefined;
      const status = typeof metadata === "object" && metadata !== null && Object.hasOwn(metadata, "status") ? (metadata as Record<string, unknown>).status : undefined;
      if (status === "Error" || (Object.hasOwn(reply, "error") && status !== "Success")) throw new SerpSearchError("serpapi", "provider_error");
      const organic = slot(reply, "organic_results", "serpapi").map(organicResult);
      return linkedResults(withAnswerBox(Object.hasOwn(reply, "answer_box") ? reply.answer_box : undefined, organic, settings, ["snippet", "answer"]), count);
    }
  };
}
import { sameHostFetch, withRedirectReason } from "./same-host-fetch.js";
