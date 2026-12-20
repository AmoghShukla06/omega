import { describe, expect, it } from "vitest";
import {
  DEFAULT_SEARCH_PROVIDER_ID,
  SEARCH_PROVIDER_AUTO_ORDER,
  createDefaultWebSearchTool,
  firstKeyedSearchProvider,
  resolveSearchProvider,
  type SearchFetch
} from "./web-search-providers.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

const CTX = {} as ToolExecutionContext;

function fetchAnswering(status: number): SearchFetch {
  return async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => ({}),
    text: async () => `<html><body><div class="no-results">No results.</div></body></html>`
  });
}

function fetchFailingFirstThenAnswer(): SearchFetch & { calls: number } {
  const fetch = Object.assign(
    async (input: string) => {
      fetch.calls += 1;
      if (input.startsWith("https://api.tavily.com")) {
        return { ok: false, status: 503, json: async () => ({}), text: async () => "" };
      }
      if (input.startsWith("https://api.search.brave.com")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ web: { results: [{ title: "Omega", url: "https://example.com/omega", description: "found" }] } }),
          text: async () => ""
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ results: [{ title: "Omega", url: "https://example.com/omega", content: "found" }] }),
        text: async () => ""
      };
    },
    { calls: 0 }
  );
  return fetch as SearchFetch & { calls: number };
}

describe("resolveSearchProvider fallback note", () => {
  it("names GOOGLE_SEARCH_CX when only the Google API key is set", () => {
    const resolved = resolveSearchProvider({ env: { OMEGA_SEARCH_PROVIDER: "google", GOOGLE_SEARCH_API_KEY: "key" } });
    expect(resolved.providerId).toBe("duckduckgo");
    expect(resolved.note).toBe(
      "web_search: Google Programmable Search is unavailable — set GOOGLE_SEARCH_CX; trying DuckDuckGo Instant Answer (keyless) next."
    );
  });

  it("names GOOGLE_SEARCH_API_KEY when only the search-engine id is set", () => {
    const resolved = resolveSearchProvider({ env: { OMEGA_SEARCH_PROVIDER: "google", GOOGLE_SEARCH_CX: "cx" } });
    expect(resolved.note).toContain("set GOOGLE_SEARCH_API_KEY; trying DuckDuckGo");
  });

  it("names the first variable when none is set (alternative names for one key stay one hint)", () => {
    expect(resolveSearchProvider({ env: { OMEGA_SEARCH_PROVIDER: "google" } }).note).toContain("set GOOGLE_SEARCH_API_KEY; trying");
    expect(resolveSearchProvider({ env: { OMEGA_SEARCH_PROVIDER: "you" } }).note).toContain("set YOUCOM_API_KEY; trying");
  });
});

describe("resolveSearchProvider picks a provider from its key alone", () => {
  it("keeps the no-key result and note exactly as before", () => {
    const resolved = resolveSearchProvider({ env: {} });
    expect(resolved.providerId).toBe("duckduckgo");
    expect(resolved.port?.id).toBe("duckduckgo-instant-answer");
    expect(resolved.note).toBe("web_search: using duckduckgo (keyless) — set OMEGA_BRAVE_API_KEY for Brave Search.");
    expect(resolved.fallback).toBe(true);
    expect(resolved.requested).toBeUndefined();
    expect(DEFAULT_SEARCH_PROVIDER_ID).toBe("brave");
  });

  it("TAVILY_API_KEY alone picks tavily, and the note names the variable", () => {
    const resolved = resolveSearchProvider({ env: { TAVILY_API_KEY: "k" } });
    expect(resolved.providerId).toBe("tavily");
    expect(resolved.port?.id).toBe("tavily-search");
    expect(resolved.note).toBe("web_search: using Tavily Search (from TAVILY_API_KEY).");
    expect(resolved.fallback).toBeUndefined();
    expect(resolved.requested).toBeUndefined();
  });

  it("the Exa key alone picks exa, naming whichever of its variables is set", () => {
    expect(resolveSearchProvider({ env: { EXA_API_KEY: "k" } }).providerId).toBe("exa");
    const alias = resolveSearchProvider({ env: { OMEGA_EXA_API_KEY: "k" } });
    expect(alias.providerId).toBe("exa");
    expect(alias.note).toBe("web_search: using Exa Search (from OMEGA_EXA_API_KEY).");
  });

  it("Firecrawl, You.com and Perplexity keys alone pick their providers", () => {
    expect(resolveSearchProvider({ env: { FIRECRAWL_API_KEY: "k" } }).providerId).toBe("firecrawl");
    expect(resolveSearchProvider({ env: { YOU_API_KEY: "k" } }).providerId).toBe("you");
    expect(resolveSearchProvider({ env: { PERPLEXITY_API_KEY: "k" } }).providerId).toBe("perplexity");
  });

  it("PARALLEL plus TAVILY picks parallel", () => {
    const resolved = resolveSearchProvider({ env: { PARALLEL_API_KEY: "k", TAVILY_API_KEY: "k" } });
    expect(resolved.providerId).toBe("parallel");
    expect(resolved.note).toBe("web_search: using Parallel Search (from PARALLEL_API_KEY).");
  });

  it("BRAVE plus TAVILY picks brave", () => {
    const resolved = resolveSearchProvider({ env: { BRAVE_API_KEY: "k", TAVILY_API_KEY: "k" } });
    expect(resolved.providerId).toBe("brave");
    expect(resolved.note).toBe("web_search: using Brave Search (from BRAVE_API_KEY).");
  });

  it("the Google key plus CX alone picks Google", () => {
    const resolved = resolveSearchProvider({ env: { GOOGLE_SEARCH_API_KEY: "k", GOOGLE_SEARCH_CX: "cx" } });
    expect(resolved.providerId).toBe("google");
    expect(resolved.note).toBe("web_search: using Google Programmable Search (from GOOGLE_SEARCH_API_KEY).");
  });

  it("SEARXNG_URL alone picks SearXNG before DuckDuckGo", () => {
    expect(resolveSearchProvider({ env: { SEARXNG_URL: "http://127.0.0.1:8888" } }).providerId).toBe("searxng");
  });

  it("OMEGA_SEARCH_PROVIDER=google with both Google variables set picks google", () => {
    const resolved = resolveSearchProvider({
      env: { OMEGA_SEARCH_PROVIDER: "google", GOOGLE_SEARCH_API_KEY: "k", GOOGLE_SEARCH_CX: "cx", TAVILY_API_KEY: "k" }
    });
    expect(resolved.providerId).toBe("google");
    expect(resolved.port?.id).toBe("google-programmable-search");
    expect(resolved.note).toBe("web_search: using Google Programmable Search.");
    expect(resolved.requested).toBe(true);
  });

  it("OMEGA_SEARCH_PROVIDER wins over a keyed provider earlier in the order", () => {
    const resolved = resolveSearchProvider({ env: { OMEGA_SEARCH_PROVIDER: "tavily", BRAVE_API_KEY: "k", TAVILY_API_KEY: "k" } });
    expect(resolved.providerId).toBe("tavily");
    expect(resolved.note).toBe("web_search: using Tavily Search.");
  });

  it("a named provider without its key moves to another keyed provider", () => {
    const resolved = resolveSearchProvider({ env: { OMEGA_SEARCH_PROVIDER: "exa", TAVILY_API_KEY: "k" } });
    expect(resolved.providerId).toBe("tavily");
    expect(resolved.note).toBe("web_search: Exa Search is unavailable — set EXA_API_KEY; trying Tavily Search next.");
    expect(resolved.fallback).toBe(true);
    expect(resolved.requested).toBe(true);
  });

  it("an unknown provider tries a configured provider before DuckDuckGo", () => {
    const resolved = resolveSearchProvider({ env: { OMEGA_SEARCH_PROVIDER: "bing", TAVILY_API_KEY: "k" } });
    expect(resolved.providerId).toBe("tavily");
    expect(resolved.note).toBe('unknown search provider "bing"; trying Tavily Search (keyless fallback).');
  });

  it("OMEGA_SEARCH_PROVIDER=duckduckgo keeps the keyless provider when a key is set", () => {
    const resolved = resolveSearchProvider({ env: { OMEGA_SEARCH_PROVIDER: "duckduckgo", PERPLEXITY_API_KEY: "k" } });
    expect(resolved.providerId).toBe("duckduckgo");
    expect(resolved.fallback).toBeUndefined();
  });

  it("an empty or blank key does not count", () => {
    expect(resolveSearchProvider({ env: { TAVILY_API_KEY: "   ", EXA_API_KEY: "" } }).providerId).toBe("duckduckgo");
  });
});

describe("firstKeyedSearchProvider", () => {
  it("walks SEARCH_PROVIDER_AUTO_ORDER with configured keyed providers first", () => {
    expect(SEARCH_PROVIDER_AUTO_ORDER).toEqual(["parallel", "brave", "tavily", "exa", "firecrawl", "you", "perplexity", "serper", "serpapi", "google"]);
  });

  it("returns undefined when no provider in the order has a key", () => {
    expect(firstKeyedSearchProvider({})).toBeUndefined();
    expect(firstKeyedSearchProvider({ SEARXNG_URL: "http://x" })).toBeUndefined();
  });

  it("returns the first keyed entry, its port and the variable that selected it", () => {
    const picked = firstKeyedSearchProvider({ PERPLEXITY_API_KEY: "k", FIRECRAWL_API_KEY: "k" });
    expect(picked?.provider.id).toBe("firecrawl");
    expect(picked?.port.id).toBe("firecrawl-search");
    expect(picked?.envVar).toBe("FIRECRAWL_API_KEY");
  });
});

describe("configured web-search providers fail over in order", () => {
  it("uses the next keyed provider after a named provider is unavailable", async () => {
    const fetch = fetchFailingFirstThenAnswer();
    const tool = createDefaultWebSearchTool({
      env: { OMEGA_SEARCH_PROVIDER: "tavily", TAVILY_API_KEY: "tavily", BRAVE_API_KEY: "brave" },
      fetchImpl: fetch
    });
    const result = await tool.execute({ query: "omega" }, CTX) as JsonObject;
    expect(result).toMatchObject({ ok: true, backend: "brave-search", provider: "brave", resultCount: 1 });
    expect(result.failures).toEqual([
      { providerId: "tavily", provider: "Tavily Search", reason: "Tavily search HTTP 503" }
    ]);
    expect(fetch.calls).toBe(2);
  });

  it("reports every failed provider when the configured chain is exhausted", async () => {
    const tool = createDefaultWebSearchTool({
      env: { OMEGA_SEARCH_PROVIDER: "tavily", TAVILY_API_KEY: "tavily", BRAVE_API_KEY: "brave" },
      fetchImpl: fetchAnswering(403)
    });
    const result = await tool.execute({ query: "omega" }, CTX) as JsonObject;
    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain("Tavily Search: Tavily search HTTP 403");
    expect(String(result.error)).toContain("Brave Search: Brave search HTTP 403");
    expect(String(result.error)).toContain("DuckDuckGo Instant Answer (keyless)");
  });

  it("keeps an explicit DuckDuckGo choice from selecting configured paid providers", () => {
    const resolved = resolveSearchProvider({ env: { OMEGA_SEARCH_PROVIDER: "duckduckgo", TAVILY_API_KEY: "tavily" } });
    expect(resolved.providerId).toBe("duckduckgo");
    expect(resolved.fallback).toBeUndefined();
  });
});
