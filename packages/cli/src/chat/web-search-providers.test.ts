import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SEARCH_PROVIDER_ID,
  SEARCH_PROVIDERS,
  SEARCH_PROVIDER_AUTO_ORDER,
  createDefaultWebSearchTool,
  createDuckDuckGoSearchPort,
  createGoogleSearchPort,
  createPerplexitySearchPort,
  createSearxngSearchPort,
  createTavilySearchPort,
  firstKeyedSearchProvider,
  resolveSearchProvider,
  searchProviderById,
  type SearchFetch
} from "./web-search-providers.js";

/** Build a stubbed fetch returning a fixed JSON body (no network). */
function stubFetch(body: unknown, init: { ok?: boolean; status?: number } = {}): SearchFetch {
  return vi.fn(async () => ({
    ok: init.ok ?? true,
    status: init.status ?? 200,
    json: async () => body,
    text: async () => JSON.stringify(body)
  })) as unknown as SearchFetch;
}

/** A capturing fetch that records the URL + init it was called with (to PROVE method/body/params). */
interface CapturedCall {
  url: string;
  init?: { method?: string; headers?: Record<string, string>; body?: string };
}
function capturingFetch(body: unknown, init: { ok?: boolean; status?: number } = {}): {
  fetchImpl: SearchFetch;
  calls: CapturedCall[];
} {
  const calls: CapturedCall[] = [];
  const fetchImpl = vi.fn(async (url: string, callInit?: CapturedCall["init"]) => {
    calls.push({ url, ...(callInit ? { init: callInit } : {}) });
    return {
      ok: init.ok ?? true,
      status: init.status ?? 200,
      json: async () => body,
      text: async () => JSON.stringify(body)
    };
  }) as unknown as SearchFetch;
  return { fetchImpl, calls };
}

describe("SEARCH_PROVIDERS registry", () => {
  it("lists every supported provider and keeps brave as the default", () => {
    const ids = SEARCH_PROVIDERS.map((p) => p.id);
    expect(ids).toEqual([
      "parallel",
      "brave",
      "firecrawl",
      "exa",
      "you",
      "google",
      "tavily",
      "searxng",
      "perplexity",
      "serper",
      "serpapi",
      "duckduckgo"
    ]);
    expect(DEFAULT_SEARCH_PROVIDER_ID).toBe("brave");

    const brave = searchProviderById("brave");
    expect(brave?.needsKey).toBe(true);
    expect(brave?.keyEnvVars).toContain("OMEGA_BRAVE_API_KEY");
    expect(brave?.keyEnvVars).toContain("BRAVE_API_KEY");

    const ddg = searchProviderById("duckduckgo");
    expect(ddg?.needsKey).toBe(false);
    expect(ddg?.keyEnvVars).toEqual([]);

    const google = searchProviderById("google");
    expect(google?.needsKey).toBe(true);
    expect(google?.keyEnvVars).toContain("GOOGLE_SEARCH_API_KEY");
    expect(google?.keyEnvVars).toContain("GOOGLE_SEARCH_CX");

    const tavily = searchProviderById("tavily");
    expect(tavily?.needsKey).toBe(true);
    expect(tavily?.keyEnvVars).toContain("TAVILY_API_KEY");

    // searxng is keyless in API terms but gated on a base URL (reuses the needsKey mechanism).
    const searxng = searchProviderById("searxng");
    expect(searxng?.needsKey).toBe(true);
    expect(searxng?.keyEnvVars).toContain("SEARXNG_URL");

    const perplexity = searchProviderById("perplexity");
    expect(perplexity?.needsKey).toBe(true);
    expect(perplexity?.keyEnvVars).toContain("PERPLEXITY_API_KEY");
  });

  it("searxng createPort returns null without SEARXNG_URL, a port with it", () => {
    const searxng = searchProviderById("searxng");
    expect(searxng?.createPort({ env: {} })).toBeNull();
    expect(searxng?.createPort({ env: { SEARXNG_URL: "https://searx.example.org" } })?.id).toBe("searxng-search");
  });

  it("perplexity createPort returns null without PERPLEXITY_API_KEY, a port with it", () => {
    const perplexity = searchProviderById("perplexity");
    expect(perplexity?.createPort({ env: {} })).toBeNull();
    expect(perplexity?.createPort({ env: { PERPLEXITY_API_KEY: "k" } })?.id).toBe("perplexity-search");
  });

  it("google createPort needs BOTH key and cx (returns null if either is missing)", () => {
    const google = searchProviderById("google");
    expect(google?.createPort({ env: { GOOGLE_SEARCH_API_KEY: "k" } })).toBeNull();
    expect(google?.createPort({ env: { GOOGLE_SEARCH_CX: "c" } })).toBeNull();
    expect(google?.createPort({ env: {} })).toBeNull();
    const port = google?.createPort({ env: { GOOGLE_SEARCH_API_KEY: "k", GOOGLE_SEARCH_CX: "c" } });
    expect(port?.id).toBe("google-programmable-search");
  });

  it("tavily createPort returns null without TAVILY_API_KEY, a port with it", () => {
    const tavily = searchProviderById("tavily");
    expect(tavily?.createPort({ env: {} })).toBeNull();
    expect(tavily?.createPort({ env: { TAVILY_API_KEY: "k" } })?.id).toBe("tavily-search");
  });

  it("every entry has id, label and a createPort factory", () => {
    for (const p of SEARCH_PROVIDERS) {
      expect(p.id.length).toBeGreaterThan(0);
      expect(p.label.length).toBeGreaterThan(0);
      expect(typeof p.createPort).toBe("function");
    }
  });
});

describe("DuckDuckGo adapter (keyless)", () => {
  it("maps an abstract, Results, and FLATTENED nested RelatedTopics → WebSearchResult[]", async () => {
    // Realistic Instant Answer shape: an abstract, one direct Result, one FLAT related topic,
    // and one GROUPED entry that nests its real topics under `Topics` (the flatten path).
    const body = {
      Heading: "TypeScript",
      AbstractText: "TypeScript is a typed superset of JavaScript.",
      AbstractURL: "https://www.typescriptlang.org/",
      Results: [
        { Text: "Official Site - typescriptlang.org", FirstURL: "https://www.typescriptlang.org/" }
      ],
      RelatedTopics: [
        { Text: "TypeScript handbook - The docs", FirstURL: "https://www.typescriptlang.org/docs/" },
        {
          Name: "Languages",
          Topics: [
            { Text: "JavaScript - A scripting language", FirstURL: "https://developer.mozilla.org/JavaScript" }
          ]
        }
      ]
    };
    const fetchImpl = stubFetch(body);
    const port = createDuckDuckGoSearchPort({ fetchImpl });
    expect(port.id).toBe("duckduckgo-instant-answer");

    const results = await port.search("typescript", { count: 10 });
    const urls = results.map((r) => r.url);

    // The grouped entry itself (no FirstURL) is skipped, but its nested topic IS included.
    expect(urls).toContain("https://www.typescriptlang.org/");
    expect(urls).toContain("https://www.typescriptlang.org/docs/");
    expect(urls).toContain("https://developer.mozilla.org/JavaScript");

    // Titles are derived (DDG has no title field): "Title - description" → "Title".
    const nested = results.find((r) => r.url === "https://developer.mozilla.org/JavaScript");
    expect(nested?.title).toBe("JavaScript");
    expect(nested?.snippet).toBe("JavaScript - A scripting language");

    // The AbstractURL is repeated as the first Result — it must appear exactly once (de-duplicated).
    expect(urls.filter((u) => u === "https://www.typescriptlang.org/").length).toBe(1);

    // Every result is well-formed.
    for (const r of results) {
      expect(typeof r.title).toBe("string");
      expect(r.url.length).toBeGreaterThan(0);
      expect(typeof r.snippet).toBe("string");
    }
  });

  it("fails closed on a non-2xx response (throws → caught by the core tool wrapper)", async () => {
    const port = createDuckDuckGoSearchPort({ fetchImpl: stubFetch({}, { ok: false, status: 503 }) });
    await expect(port.search("anything")).rejects.toThrow(/503/);
  });

  it("respects the count cap when many topics are returned", async () => {
    const RelatedTopics = Array.from({ length: 10 }, (_, i) => ({
      Text: `Topic ${i} - desc`,
      FirstURL: `https://example.com/${i}`
    }));
    const port = createDuckDuckGoSearchPort({ fetchImpl: stubFetch({ RelatedTopics }) });
    const results = await port.search("q", { count: 3 });
    expect(results.length).toBe(3);
  });

  const DDG_HTML = `
    <div class="result">
      <a rel="nofollow" class="result__a" href="https://privacypilothq.com/best-apps">Best Privacy Note Apps in 2026</a>
      <a class="result__snippet" href="x">Secure alternatives to Evernote &amp; Notion.</a>
    </div>
    <div class="result">
      <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Ffoo&rut=abc">Example &#x27;Foo&#x27; Site</a>
      <a class="result__snippet" href="y">A redirected result with an entity.</a>
    </div>`;

  function routedFetch(iaBody: unknown): SearchFetch {
    return vi.fn(async (url: string) => {
      const isHtml = url.includes("html.duckduckgo.com");
      return {
        ok: true,
        status: 200,
        json: async () => (isHtml ? {} : iaBody),
        text: async () => (isHtml ? DDG_HTML : JSON.stringify(iaBody))
      };
    }) as unknown as SearchFetch;
  }

  it("falls back to HTML results when the Instant Answer API is empty", async () => {
    const port = createDuckDuckGoSearchPort({ fetchImpl: routedFetch({}) });
    const results = await port.search("privacy-first note-taking app competitors", { count: 5 });

    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({
      title: "Best Privacy Note Apps in 2026",
      url: "https://privacypilothq.com/best-apps",
      snippet: "Secure alternatives to Evernote & Notion."
    });
    expect(results[1]?.url).toBe("https://example.com/foo");
    expect(results[1]?.title).toBe("Example 'Foo' Site");
  });

  it("keeps the IA abstract and tops up short results from HTML", async () => {
    const iaBody = {
      Heading: "Notion",
      AbstractText: "Notion is a notes app.",
      AbstractURL: "https://notion.so/"
    };
    const port = createDuckDuckGoSearchPort({ fetchImpl: routedFetch(iaBody) });
    const results = await port.search("notion", { count: 5 });

    expect(results[0]?.url).toBe("https://notion.so/");
    expect(results.map((result) => result.url)).toContain("https://privacypilothq.com/best-apps");
    expect(results).toHaveLength(3);
  });

  it("does not hit HTML when Instant Answer already returned enough results", async () => {
    const RelatedTopics = Array.from({ length: 5 }, (_, i) => ({
      Text: `T${i} - d`,
      FirstURL: `https://ex.com/${i}`
    }));
    const fetchImpl = routedFetch({ RelatedTopics });
    const port = createDuckDuckGoSearchPort({ fetchImpl });
    await port.search("q", { count: 3 });

    const urls = (fetchImpl as unknown as { mock: { calls: [string][] } }).mock.calls.map((call) => call[0]);
    expect(urls.some((url) => url.includes("html.duckduckgo.com"))).toBe(false);
  });

  it("fails only when both Instant Answer and HTML return non-2xx responses", async () => {
    const bothDown = vi.fn(async () => ({
      ok: false,
      status: 503,
      json: async () => ({}),
      text: async () => ""
    })) as unknown as SearchFetch;

    await expect(createDuckDuckGoSearchPort({ fetchImpl: bothDown }).search("q")).rejects.toThrow(/503/);
  });
});

describe("Google Programmable Search adapter (key + cx)", () => {
  it("maps items[] → WebSearchResult[] and sends key/cx/q in the query string", async () => {
    const body = {
      items: [
        { title: "TypeScript", link: "https://www.typescriptlang.org/", snippet: "A typed superset of JavaScript." },
        { title: "TS Docs", link: "https://www.typescriptlang.org/docs/", snippet: "The handbook." }
      ]
    };
    const { fetchImpl, calls } = capturingFetch(body);
    const port = createGoogleSearchPort({ apiKey: "test-key", cx: "test-cx", fetchImpl });
    expect(port.id).toBe("google-programmable-search");

    const results = await port.search("typescript", { count: 5 });
    expect(results).toEqual([
      { title: "TypeScript", url: "https://www.typescriptlang.org/", snippet: "A typed superset of JavaScript." },
      { title: "TS Docs", url: "https://www.typescriptlang.org/docs/", snippet: "The handbook." }
    ]);

    // The request actually carries the key, cx, the query and a num cap.
    expect(calls).toHaveLength(1);
    const url = calls[0]!.url;
    expect(url).toContain("key=test-key");
    expect(url).toContain("cx=test-cx");
    expect(url).toContain("q=typescript");
    expect(url).toContain("num=5");
  });

  it("caps num at 10 (the Google JSON API maximum)", async () => {
    const { fetchImpl, calls } = capturingFetch({ items: [] });
    const port = createGoogleSearchPort({ apiKey: "k", cx: "c", fetchImpl });
    await port.search("q", { count: 20 });
    expect(calls[0]!.url).toContain("num=10");
  });

  it("fails closed at construction when apiKey OR cx is missing", () => {
    expect(() => createGoogleSearchPort({ apiKey: "", cx: "c" })).toThrow(/required/);
    expect(() => createGoogleSearchPort({ apiKey: "k", cx: "" })).toThrow(/required/);
  });

  it("fails closed on a non-2xx response (throws → caught by the core tool wrapper)", async () => {
    const port = createGoogleSearchPort({ apiKey: "k", cx: "c", fetchImpl: stubFetch({}, { ok: false, status: 429 }) });
    await expect(port.search("anything")).rejects.toThrow(/429/);
  });
});

describe("Tavily Search adapter (key, POST)", () => {
  it("maps results[] → WebSearchResult[] via a POST carrying api_key/query/max_results", async () => {
    const body = {
      results: [
        { title: "Tavily Docs", url: "https://docs.tavily.com/", content: "Search API for agents." },
        { title: "Result two", url: "https://example.com/two", content: "Second snippet." }
      ]
    };
    const { fetchImpl, calls } = capturingFetch(body);
    const port = createTavilySearchPort({ apiKey: "tvly-key", fetchImpl });
    expect(port.id).toBe("tavily-search");

    const results = await port.search("agents", { count: 5 });
    // content → snippet.
    expect(results).toEqual([
      { title: "Tavily Docs", url: "https://docs.tavily.com/", snippet: "Search API for agents." },
      { title: "Result two", url: "https://example.com/two", snippet: "Second snippet." }
    ]);

    // PROVE it is a POST to the Tavily endpoint with the right JSON body.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.tavily.com/search");
    expect(calls[0]!.init?.method).toBe("POST");
    const sent = JSON.parse(calls[0]!.init?.body ?? "{}") as { api_key?: string; query?: string; max_results?: number };
    expect(sent.api_key).toBe("tvly-key");
    expect(sent.query).toBe("agents");
    expect(sent.max_results).toBe(5);
  });

  it("fails closed at construction when apiKey is missing", () => {
    expect(() => createTavilySearchPort({ apiKey: "" })).toThrow(/required/);
  });

  it("fails closed on a non-2xx response (throws → caught by the core tool wrapper)", async () => {
    const port = createTavilySearchPort({ apiKey: "k", fetchImpl: stubFetch({}, { ok: false, status: 401 }) });
    await expect(port.search("anything")).rejects.toThrow(/401/);
  });
});

describe("SearXNG adapter (keyless, base URL)", () => {
  it("maps results[] → WebSearchResult[] via a GET carrying q + format=json", async () => {
    const body = {
      results: [
        { title: "SearXNG", url: "https://docs.searxng.org/", content: "Privacy-respecting metasearch." },
        { title: "Result two", url: "https://example.com/two", content: "Second snippet." }
      ]
    };
    const { fetchImpl, calls } = capturingFetch(body);
    const port = createSearxngSearchPort({ baseUrl: "https://searx.example.org", fetchImpl });
    expect(port.id).toBe("searxng-search");

    const results = await port.search("metasearch", { count: 5 });
    // content → snippet.
    expect(results).toEqual([
      { title: "SearXNG", url: "https://docs.searxng.org/", snippet: "Privacy-respecting metasearch." },
      { title: "Result two", url: "https://example.com/two", snippet: "Second snippet." }
    ]);

    // PROVE it is a GET to the instance /search with the query + format=json.
    expect(calls).toHaveLength(1);
    const url = calls[0]!.url;
    expect(url).toContain("https://searx.example.org/search?");
    expect(url).toContain("format=json");
    expect(url).toContain("q=metasearch");
  });

  it("strips a trailing slash on the base URL (no double slash before /search)", async () => {
    const { fetchImpl, calls } = capturingFetch({ results: [] });
    const port = createSearxngSearchPort({ baseUrl: "https://searx.example.org/", fetchImpl });
    await port.search("q");
    expect(calls[0]!.url).toContain("https://searx.example.org/search?");
    expect(calls[0]!.url).not.toContain("org//search");
  });

  it("fails closed at construction when baseUrl is missing", () => {
    expect(() => createSearxngSearchPort({ baseUrl: "" })).toThrow(/required/);
  });

  it("is unavailable (createPort returns null) when SEARXNG_URL is unset", () => {
    const searxng = searchProviderById("searxng");
    expect(searxng?.createPort({ env: {} })).toBeNull();
  });

  it("fails closed on a non-2xx response (throws → caught by the core tool wrapper)", async () => {
    const port = createSearxngSearchPort({ baseUrl: "https://searx.example.org", fetchImpl: stubFetch({}, { ok: false, status: 502 }) });
    await expect(port.search("anything")).rejects.toThrow(/502/);
  });
});

describe("Perplexity adapter (key, POST)", () => {
  it("maps top-level citations[] → WebSearchResult[] via a POST with Bearer auth + the query in the body", async () => {
    const body = {
      citations: ["https://en.wikipedia.org/wiki/TypeScript", "https://www.typescriptlang.org/"],
      choices: [{ message: { content: "TypeScript is a typed superset of JavaScript." } }]
    };
    const { fetchImpl, calls } = capturingFetch(body);
    const port = createPerplexitySearchPort({ apiKey: "pplx-key", fetchImpl });
    expect(port.id).toBe("perplexity-search");

    const results = await port.search("typescript", { count: 5 });
    // Each citation URL → a result; title derived from the URL host, snippet from the answer.
    expect(results.map((r) => r.url)).toEqual([
      "https://en.wikipedia.org/wiki/TypeScript",
      "https://www.typescriptlang.org/"
    ]);
    expect(results[0]!.title).toBe("en.wikipedia.org");
    expect(results[0]!.snippet).toBe("TypeScript is a typed superset of JavaScript.");

    // PROVE it is a POST to the Perplexity endpoint with Bearer auth + the right JSON body.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.perplexity.ai/chat/completions");
    expect(calls[0]!.init?.method).toBe("POST");
    expect(calls[0]!.init?.headers?.["Authorization"]).toBe("Bearer pplx-key");
    const sent = JSON.parse(calls[0]!.init?.body ?? "{}") as { model?: string; messages?: Array<{ role: string; content: string }> };
    expect(sent.model).toBe("sonar");
    expect(sent.messages?.[0]?.content).toBe("typescript");
  });

  it("prefers a structured search_results[] (title+url) over bare citations when present", async () => {
    const body = {
      search_results: [{ title: "TS Handbook", url: "https://www.typescriptlang.org/docs/", snippet: "The docs." }],
      citations: ["https://example.com/ignored"]
    };
    const port = createPerplexitySearchPort({ apiKey: "k", fetchImpl: stubFetch(body) });
    const results = await port.search("typescript");
    expect(results).toEqual([
      { title: "TS Handbook", url: "https://www.typescriptlang.org/docs/", snippet: "The docs." }
    ]);
  });

  it("falls through to citations when search_results is an EMPTY array", async () => {
    const body = {
      search_results: [],
      citations: ["https://example.com/from-citations"],
      choices: [{ message: { content: "answer" } }]
    };
    const port = createPerplexitySearchPort({ apiKey: "k", fetchImpl: stubFetch(body) });
    const results = await port.search("q");
    expect(results.map((r) => r.url)).toEqual(["https://example.com/from-citations"]);
  });

  it("is defensive about a missing/empty response (returns [])", async () => {
    const port = createPerplexitySearchPort({ apiKey: "k", fetchImpl: stubFetch({}) });
    expect(await port.search("anything")).toEqual([]);
  });

  it("fails closed at construction when apiKey is missing", () => {
    expect(() => createPerplexitySearchPort({ apiKey: "" })).toThrow(/required/);
  });

  it("fails closed on a non-2xx response (throws → caught by the core tool wrapper)", async () => {
    const port = createPerplexitySearchPort({ apiKey: "k", fetchImpl: stubFetch({}, { ok: false, status: 401 }) });
    await expect(port.search("anything")).rejects.toThrow(/401/);
  });
});

describe("resolveSearchProvider", () => {
  it("falls back to duckduckgo with an honest note when no Brave key is set", () => {
    const resolved = resolveSearchProvider({ env: {}, fetchImpl: stubFetch({}) });
    expect(resolved.providerId).toBe("duckduckgo");
    expect(resolved.port).not.toBeNull();
    expect(resolved.note.toLowerCase()).toContain("duckduckgo");
    expect(resolved.note).toContain("OMEGA_BRAVE_API_KEY");
  });

  it("picks brave when OMEGA_BRAVE_API_KEY is set", () => {
    const resolved = resolveSearchProvider({ env: { OMEGA_BRAVE_API_KEY: "test-key" }, fetchImpl: stubFetch({}) });
    expect(resolved.providerId).toBe("brave");
    expect(resolved.port?.id).toBe("brave-search");
    expect(resolved.note).toContain("Brave");
  });

  it("picks brave via the BRAVE_API_KEY fallback env var", () => {
    const resolved = resolveSearchProvider({ env: { BRAVE_API_KEY: "test-key" }, fetchImpl: stubFetch({}) });
    expect(resolved.providerId).toBe("brave");
  });

  it("honours an explicit keyless preference", () => {
    const resolved = resolveSearchProvider({ env: { OMEGA_BRAVE_API_KEY: "k" }, preferred: "duckduckgo", fetchImpl: stubFetch({}) });
    expect(resolved.providerId).toBe("duckduckgo");
  });

  it("degrades an unknown preferred provider to the keyless fallback", () => {
    const resolved = resolveSearchProvider({ env: {}, preferred: "nope", fetchImpl: stubFetch({}) });
    expect(resolved.providerId).toBe("duckduckgo");
    expect(resolved.port).not.toBeNull();
    expect(resolved.note).toContain("nope");
  });

  it("picks google when both Google keys are set and google is preferred", () => {
    const resolved = resolveSearchProvider({
      env: { GOOGLE_SEARCH_API_KEY: "k", GOOGLE_SEARCH_CX: "c" },
      preferred: "google",
      fetchImpl: stubFetch({})
    });
    expect(resolved.providerId).toBe("google");
    expect(resolved.port?.id).toBe("google-programmable-search");
  });

  it("falls back to duckduckgo when google is preferred but a key is missing (resolve unchanged)", () => {
    const resolved = resolveSearchProvider({
      env: { GOOGLE_SEARCH_API_KEY: "k" }, // no GOOGLE_SEARCH_CX
      preferred: "google",
      fetchImpl: stubFetch({})
    });
    expect(resolved.providerId).toBe("duckduckgo");
    expect(resolved.note.toLowerCase()).toContain("duckduckgo");
  });

  it("picks tavily when TAVILY_API_KEY is set, whether or not tavily is preferred", () => {
    const preferred = resolveSearchProvider({
      env: { TAVILY_API_KEY: "k" },
      preferred: "tavily",
      fetchImpl: stubFetch({})
    });
    expect(preferred.providerId).toBe("tavily");
    expect(preferred.port?.id).toBe("tavily-search");
    const keyAlone = resolveSearchProvider({ env: { TAVILY_API_KEY: "k" }, fetchImpl: stubFetch({}) });
    expect(keyAlone.providerId).toBe("tavily");
    expect(keyAlone.port?.id).toBe("tavily-search");
    expect(keyAlone.note).toBe("web_search: using Tavily Search (from TAVILY_API_KEY).");
  });

  it("picks each auto-order provider from its key alone, without OMEGA_SEARCH_PROVIDER", () => {
    const cases: ReadonlyArray<readonly [Record<string, string>, string, string]> = [
      [{ EXA_API_KEY: "k" }, "exa", "exa-search"],
      [{ FIRECRAWL_API_KEY: "k" }, "firecrawl", "firecrawl-search"],
      [{ YOUCOM_API_KEY: "k" }, "you", "you-search"],
      [{ PERPLEXITY_API_KEY: "k" }, "perplexity", "perplexity-search"],
      [{ SERPER_API_KEY: "k" }, "serper", "serper-search"],
      [{ SERPAPI_API_KEY: "k" }, "serpapi", "serpapi-search"]
    ];
    for (const [env, providerId, portId] of cases) {
      const resolved = resolveSearchProvider({ env, fetchImpl: stubFetch({}) });
      expect(resolved.providerId).toBe(providerId);
      expect(resolved.port?.id).toBe(portId);
    }
    expect(SEARCH_PROVIDER_AUTO_ORDER).toEqual(["parallel", "brave", "tavily", "exa", "firecrawl", "you", "perplexity", "serper", "serpapi", "google"]);
  });

  it("tries google from both of its variables, and SearXNG from its URL, before the keyless fallback", () => {
    const google = { GOOGLE_SEARCH_API_KEY: "k", GOOGLE_SEARCH_CX: "c" };
    expect(resolveSearchProvider({ env: google, fetchImpl: stubFetch({}) }).providerId).toBe("google");
    const searxng = { SEARXNG_URL: "https://searx.example.org" };
    expect(resolveSearchProvider({ env: searxng, fetchImpl: stubFetch({}) }).providerId).toBe("searxng");
    expect(firstKeyedSearchProvider(searxng)).toBeUndefined();
  });

  it("picks searxng when SEARXNG_URL is set and searxng is preferred", () => {
    const resolved = resolveSearchProvider({
      env: { SEARXNG_URL: "https://searx.example.org" },
      preferred: "searxng",
      fetchImpl: stubFetch({})
    });
    expect(resolved.providerId).toBe("searxng");
    expect(resolved.port?.id).toBe("searxng-search");
  });

  it("falls back to duckduckgo when searxng is preferred but SEARXNG_URL is unset", () => {
    const resolved = resolveSearchProvider({ env: {}, preferred: "searxng", fetchImpl: stubFetch({}) });
    expect(resolved.providerId).toBe("duckduckgo");
    expect(resolved.note).toContain("SEARXNG_URL");
  });

  it("picks perplexity when PERPLEXITY_API_KEY is set and perplexity is preferred", () => {
    const resolved = resolveSearchProvider({
      env: { PERPLEXITY_API_KEY: "k" },
      preferred: "perplexity",
      fetchImpl: stubFetch({})
    });
    expect(resolved.providerId).toBe("perplexity");
    expect(resolved.port?.id).toBe("perplexity-search");
  });

  it("falls back to duckduckgo when perplexity is preferred but a key is missing", () => {
    const resolved = resolveSearchProvider({ env: {}, preferred: "perplexity", fetchImpl: stubFetch({}) });
    expect(resolved.providerId).toBe("duckduckgo");
    expect(resolved.note).toContain("PERPLEXITY_API_KEY");
  });
});

describe("createDefaultWebSearchTool", () => {
  it('returns a tool named "web_search" with no key (keyless fallback)', () => {
    const tool = createDefaultWebSearchTool({ env: {}, fetchImpl: stubFetch({}) });
    expect(tool.name).toBe("web_search");
    expect(typeof tool.execute).toBe("function");
  });

  it('returns a tool named "web_search" when Brave is configured', () => {
    const tool = createDefaultWebSearchTool({ env: { OMEGA_BRAVE_API_KEY: "k" }, fetchImpl: stubFetch({}) });
    expect(tool.name).toBe("web_search");
  });

  it("the keyless default tool executes end-to-end against a stubbed DDG response", async () => {
    const tool = createDefaultWebSearchTool({
      env: {},
      fetchImpl: stubFetch({
        RelatedTopics: [{ Text: "Result one - desc", FirstURL: "https://example.com/one" }]
      })
    });
    // The core web_search tool ignores the execution context; pass a minimal stub for the type.
    const out = (await tool.execute({ query: "hello" }, {} as never)) as { ok: boolean; backend: string; resultCount: number };
    expect(out.ok).toBe(true);
    expect(out.backend).toBe("duckduckgo-instant-answer");
    expect(out.resultCount).toBe(1);
  });
});
