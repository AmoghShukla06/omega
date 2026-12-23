/**
 * Context.dev web search provider.
 *
 * Context.dev exposes ranked web results from a small JSON POST API. Keep the
 * adapter narrow: the provider owns transport and response normalization while
 * the shared web-search tool owns execution and error handling.
 */
import { ownField } from "./own-fields.js";
import {
  webRequestSignal,
  WEB_REQUEST_TIMEOUT_MS,
  type WebSearchPort,
  type WebSearchResult,
} from "./web-research.js";
import { linkedResults } from "./web-search-results.js";

type ContextFetch = (
  input: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

const CONTEXT_SEARCH_ENDPOINT = "https://api.context.dev/v1/search";
const MAX_QUERY_CHARS = 500;
const MAX_LIMIT = 100;

/** A field the value holds itself. Options and response JSON never answer from `Object.prototype`. */
function own(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && Object.hasOwn(value, key)
    ? ownField(value, key)
    : undefined;
}

function ownString(value: unknown, key: string): string | undefined {
  const field = own(value, key);
  return typeof field === "string" ? field : undefined;
}

function resultLimit(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(Math.max(Math.trunc(value), 1), MAX_LIMIT)
    : 5;
}

function resultSnippet(record: object): string {
  const description = ownString(record, "description");
  if (description !== undefined) return description;
  const highlights = own(record, "highlights");
  if (!Array.isArray(highlights)) return "";
  return highlights.filter((value): value is string => typeof value === "string").join("\n");
}

export function createContextSearchPort(options: {
  readonly apiKey: string;
  readonly fetchImpl?: ContextFetch;
  readonly endpoint?: string;
  readonly timeoutMs?: number;
}): WebSearchPort {
  const apiKey = (ownString(options, "apiKey") ?? "").trim();
  if (apiKey.length === 0) {
    throw new Error("createContextSearchPort: apiKey is required (web search is fail-closed).");
  }
  const fetchImpl = sameHostFetch(
    (own(options, "fetchImpl") as ContextFetch | undefined) ??
      (globalThis.fetch as unknown as ContextFetch),
  );
  const endpoint = ownString(options, "endpoint") ?? CONTEXT_SEARCH_ENDPOINT;
  const timeoutMs = (own(options, "timeoutMs") as number | undefined) ?? WEB_REQUEST_TIMEOUT_MS;

  return {
    id: "context",
    async search(query, opts) {
      const trimmed = query.trim();
      if (trimmed.length === 0) return [];
      const limit = resultLimit(own(opts, "count"));
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          query: trimmed.slice(0, MAX_QUERY_CHARS),
          index: { id: "web" },
          limit,
        }),
        ...webRequestSignal(timeoutMs),
      });

      if (!response.ok) {
        throw new Error(`Context.dev search HTTP ${String(response.status)}`);
      }

      const entries = own(await response.json(), "results");
      const results: WebSearchResult[] = [];
      if (Array.isArray(entries)) {
        for (const entry of entries) {
          if (
            results.length >= limit ||
            typeof entry !== "object" ||
            entry === null ||
            Array.isArray(entry)
          )
            continue;
          const url = ownString(entry, "url")?.trim() ?? "";
          if (url.length === 0) continue;
          const title = ownString(entry, "title");
          results.push({
            title: title !== undefined && title.trim().length > 0 ? title : url,
            url,
            snippet: resultSnippet(entry),
          });
        }
      }
      return linkedResults(results, limit);
    },
  };
}
import { sameHostFetch } from "./same-host-fetch.js";
