import { markTestFetch } from "@omega/core/testing";
// Test plumbing for the web search examples: recorded answers from each search backend, in that
// backend's own response format, served to the real provider code with no network and no key.
//
// `withSearchBackends(run)` swaps `globalThis.fetch` for the length of `run`. A request to a known
// search host is recorded and answered from RESPONSES; anything else goes to the fetch that was
// installed before (in a test, the model replay). The web search ports take `globalThis.fetch` when
// they are built, so the tool must be built inside `run`, which the examples do inside `main()`.

export interface SearchRequest {
  readonly method: string;
  readonly url: string;
  /** Header names lower-cased; the value of a key header reads `<key>`. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

const NODE_TEST = {
  title: "Test runner | Node.js Documentation",
  url: "https://nodejs.org/api/test.html",
  snippet: "The node:test module supports the creation of JavaScript tests. Stable since Node.js 20."
};
const RELEASE = {
  title: "Node.js 18 is now available",
  url: "https://nodejs.org/en/blog/announcements/v18-release-announce",
  snippet: "Node.js 18 adds an experimental test runner module, node:test."
};
const RESULTS = [NODE_TEST, RELEASE];

const DDG_HTML = RESULTS.map(
  (r) =>
    `<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(r.url)}">` +
    `${r.title}</a><a class="result__snippet" href="#">${r.snippet}</a></div>`
).join("\n");

/** What each search backend answers, keyed by host (SearXNG by the path of any host). */
export const RESPONSES: Readonly<Record<string, unknown>> = {
  "api.search.brave.com": {
    web: { results: RESULTS.map((r, i) => ({ title: r.title, url: r.url, description: r.snippet, age: `${i + 2} days ago` })) }
  },
  "api.parallel.ai": {
    results: RESULTS.map((r) => ({ title: r.title, url: r.url, excerpts: [r.snippet], publish_date: "2026-04-21" }))
  },
  "api.firecrawl.dev": { data: { web: RESULTS.map((r) => ({ title: r.title, url: r.url, description: r.snippet })) } },
  "api.exa.ai": { results: RESULTS.map((r) => ({ title: r.title, url: r.url, text: r.snippet, publishedDate: "2026-04-21" })) },
  "api.ydc-index.io": { results: { web: RESULTS.map((r) => ({ title: r.title, url: r.url, snippets: [r.snippet] })) } },
  "www.googleapis.com": { items: RESULTS.map((r) => ({ title: r.title, link: r.url, snippet: r.snippet })) },
  "api.tavily.com": { results: RESULTS.map((r) => ({ title: r.title, url: r.url, content: r.snippet })) },
  "searx.example.org": { results: RESULTS.map((r) => ({ title: r.title, url: r.url, content: r.snippet })) },
  "api.perplexity.ai": {
    choices: [{ message: { content: "Node.js added node:test in version 18; it is stable since version 20." } }],
    search_results: RESULTS.map((r) => ({ title: r.title, url: r.url }))
  },
  "google.serper.dev": { organic: RESULTS.map((r) => ({ title: r.title, link: r.url, snippet: r.snippet })) },
  "serpapi.com": {
    search_metadata: { status: "Success" },
    organic_results: RESULTS.map((r) => ({ title: r.title, link: r.url, snippet: r.snippet }))
  },
  "api.context.dev": { results: RESULTS.map((r) => ({ title: r.title, url: r.url, description: r.snippet })) },
  "api.duckduckgo.com": { AbstractText: "", AbstractURL: "", Heading: "", Results: [], RelatedTopics: [] },
  "html.duckduckgo.com": DDG_HTML
};

const KEY_HEADERS = new Set(["x-subscription-token", "x-api-key", "authorization"]);

function recordHeaders(init: RequestInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(init?.headers).forEach((value, name) => {
    out[name] = KEY_HEADERS.has(name) ? "<key>" : value;
  });
  return out;
}

function parseBody(body: unknown): unknown {
  if (typeof body !== "string") return undefined;
  try {
    return JSON.parse(body);
  } catch {
    return Object.fromEntries(new URLSearchParams(body));
  }
}

/** A fetch that answers every known search host from RESPONSES and records the request. */
export function recordingSearchFetch(
  requests: SearchRequest[],
  fallback: typeof fetch = () => Promise.reject(new Error("no route"))
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const answer = RESPONSES[url.host];
    if (answer === undefined) return fallback(input, init);
    requests.push({
      method: (init?.method ?? "GET").toUpperCase(),
      url: url.href,
      headers: recordHeaders(init),
      body: parseBody(init?.body)
    });
    const text = typeof answer === "string" ? answer : JSON.stringify(answer);
    const type = typeof answer === "string" ? "text/html" : "application/json";
    return new Response(text, { status: 200, headers: { "content-type": type } });
  }) as typeof fetch;
}

/** Run `run` with the search backends answered from RESPONSES; returns its result and the requests. */
export async function withSearchBackends<T>(
  run: () => Promise<T>
): Promise<{ readonly result: T; readonly searches: readonly SearchRequest[] }> {
  const searches: SearchRequest[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch(recordingSearchFetch(searches, previous));
  try {
    return { result: await run(), searches };
  } finally {
    globalThis.fetch = previous;
  }
}

/** Placeholder credentials for every keyed provider, so each one can be built. */
export const PLACEHOLDER_KEYS: Readonly<Record<string, string>> = {
  PARALLEL_API_KEY: "placeholder-key",
  BRAVE_API_KEY: "placeholder-key",
  FIRECRAWL_API_KEY: "placeholder-key",
  EXA_API_KEY: "placeholder-key",
  YOU_API_KEY: "placeholder-key",
  GOOGLE_SEARCH_API_KEY: "placeholder-key",
  GOOGLE_SEARCH_CX: "placeholder-engine-id",
  TAVILY_API_KEY: "placeholder-key",
  SEARXNG_URL: "https://searx.example.org",
  PERPLEXITY_API_KEY: "placeholder-key",
  SERPER_API_KEY: "placeholder-key",
  SERPAPI_API_KEY: "placeholder-key",
  CONTEXT_DEV_API_KEY: "placeholder-key"
};
