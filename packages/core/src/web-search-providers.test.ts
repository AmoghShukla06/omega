import { describe, expect, it } from "vitest";
import {
  DEFAULT_SEARCH_PROVIDER_ID,
  SEARCH_PROVIDER_AUTO_ORDER,
  firstKeyedSearchProvider,
  resolveSearchProvider
} from "./web-search-providers.js";

describe("resolveSearchProvider fallback note", () => {
  it("names GOOGLE_SEARCH_CX when only the Google API key is set", () => {
    const resolved = resolveSearchProvider({ env: { OMEGA_SEARCH_PROVIDER: "google", GOOGLE_SEARCH_API_KEY: "key" } });
    expect(resolved.providerId).toBe("duckduckgo");
    expect(resolved.note).toBe(
      "web_search: using duckduckgo (keyless) — set GOOGLE_SEARCH_CX for Google Programmable Search."
    );
  });

  it("names GOOGLE_SEARCH_API_KEY when only the search-engine id is set", () => {
    const resolved = resolveSearchProvider({ env: { OMEGA_SEARCH_PROVIDER: "google", GOOGLE_SEARCH_CX: "cx" } });
    expect(resolved.note).toContain("set GOOGLE_SEARCH_API_KEY for Google");
  });

  it("names the first variable when none is set (alternative names for one key stay one hint)", () => {
    expect(resolveSearchProvider({ env: { OMEGA_SEARCH_PROVIDER: "google" } }).note).toContain("set GOOGLE_SEARCH_API_KEY for");
    expect(resolveSearchProvider({ env: { OMEGA_SEARCH_PROVIDER: "you" } }).note).toContain("set YOUCOM_API_KEY for You.com");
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

  it("the Google key plus CX alone picks duckduckgo: Google is used only when named", () => {
    const resolved = resolveSearchProvider({ env: { GOOGLE_SEARCH_API_KEY: "k", GOOGLE_SEARCH_CX: "cx" } });
    expect(resolved.providerId).toBe("duckduckgo");
    expect(resolved.note).toBe("web_search: using duckduckgo (keyless) — set OMEGA_BRAVE_API_KEY for Brave Search.");
  });

  it("SEARXNG_URL alone picks duckduckgo: SearXNG is used only when named", () => {
    expect(resolveSearchProvider({ env: { SEARXNG_URL: "http://127.0.0.1:8888" } }).providerId).toBe("duckduckgo");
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

  it("a named provider without its key falls back to duckduckgo, not to another keyed provider", () => {
    const resolved = resolveSearchProvider({ env: { OMEGA_SEARCH_PROVIDER: "exa", TAVILY_API_KEY: "k" } });
    expect(resolved.providerId).toBe("duckduckgo");
    expect(resolved.note).toBe("web_search: using duckduckgo (keyless) — set EXA_API_KEY for Exa Search.");
    expect(resolved.fallback).toBe(true);
    expect(resolved.requested).toBe(true);
  });

  it("an unknown provider picks duckduckgo, as before, even with a key set", () => {
    const resolved = resolveSearchProvider({ env: { OMEGA_SEARCH_PROVIDER: "bing", TAVILY_API_KEY: "k" } });
    expect(resolved.providerId).toBe("duckduckgo");
    expect(resolved.note).toBe('unknown search provider "bing"; using duckduckgo (keyless). Set OMEGA_BRAVE_API_KEY for Brave.');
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
  it("walks SEARCH_PROVIDER_AUTO_ORDER: Parallel and Brave first, Google and SearXNG absent", () => {
    expect(SEARCH_PROVIDER_AUTO_ORDER).toEqual(["parallel", "brave", "tavily", "exa", "firecrawl", "you", "context", "perplexity", "serper", "serpapi"]);
  });

  it("returns undefined when no provider in the order has a key", () => {
    expect(firstKeyedSearchProvider({})).toBeUndefined();
    expect(firstKeyedSearchProvider({ GOOGLE_SEARCH_API_KEY: "k", GOOGLE_SEARCH_CX: "cx", SEARXNG_URL: "http://x" })).toBeUndefined();
  });

  it("returns the first keyed entry, its port and the variable that selected it", () => {
    const picked = firstKeyedSearchProvider({ PERPLEXITY_API_KEY: "k", FIRECRAWL_API_KEY: "k" });
    expect(picked?.provider.id).toBe("firecrawl");
    expect(picked?.port.id).toBe("firecrawl-search");
    expect(picked?.envVar).toBe("FIRECRAWL_API_KEY");
  });
});
