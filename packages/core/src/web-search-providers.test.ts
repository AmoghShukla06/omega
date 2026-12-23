import { describe, expect, it } from "vitest";
import {
  DEFAULT_SEARCH_PROVIDER_ID,
  SEARCH_PROVIDER_AUTO_ORDER,
  createDefaultWebSearchTool,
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

describe("the google provider when Google turns the request down", () => {
  const ENDS =
    "Google has closed this API to new customers and ends it for everyone on 1 January 2027. To search with another provider, set its key and name it: for example TAVILY_API_KEY with OMEGA_SEARCH_PROVIDER=tavily (in code, the `preferred` option).";
  /** The error body Google sends, with the parts a caller can tell apart. */
  const googleError = (code: number, status: string, message: string, reason: string, info?: string) => ({
    error: {
      code, message, errors: [{ message, domain: "global", reason }], status,
      ...(info === undefined ? {} : {
        details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: info, domain: "googleapis.com", metadata: { service: "customsearch.googleapis.com" } }]
      })
    }
  });
  async function search(status: number, body: unknown): Promise<{ readonly answer: unknown; readonly sent: number }> {
    let sent = 0;
    const tool = createDefaultWebSearchTool({
      env: { OMEGA_SEARCH_PROVIDER: "google", GOOGLE_SEARCH_API_KEY: "the-key", GOOGLE_SEARCH_CX: "cx" },
      fetchImpl: async () => {
        sent += 1;
        return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
      }
    });
    return { answer: await tool.execute({ query: "q" }, {} as never), sent };
  }
  const failed = (text: string) => ({ ok: false, error: `web_search failed: Google Programmable Search HTTP ${text}` });

  it("says Google ended the API and how to pick another provider when the project has no access", async () => {
    const body = googleError(403, "PERMISSION_DENIED", "This project does not have the access to Custom Search JSON API.", "forbidden");
    expect(await search(403, body)).toEqual({
      answer: failed(`403: this Google project has no access to the Custom Search JSON API. ${ENDS}`),
      sent: 1
    });
  });

  it("says the same when Google refuses the key or its project, without repeating Google's text", async () => {
    const refused = (status: number) => failed(`${status}: Google refused the key in GOOGLE_SEARCH_API_KEY or its project. ${ENDS}`);
    const badKey = googleError(400, "INVALID_ARGUMENT", "API key not valid. Please pass a valid API key.", "badRequest", "API_KEY_INVALID");
    expect((await search(400, badKey)).answer).toEqual(refused(400));
    const denied = googleError(403, "PERMISSION_DENIED", "Permission denied on the service.", "forbidden", "ACCESS_DENIED");
    expect((await search(403, denied)).answer).toEqual(refused(403));
    expect((await search(403, "<html>not JSON</html>")).answer).toEqual(refused(403));
  });

  it("says it when the address itself is gone", async () => {
    expect((await search(404, "")).answer).toEqual(failed(`404. ${ENDS}`));
    expect((await search(410, "")).answer).toEqual(failed(`410. ${ENDS}`));
  });

  it("keeps the status alone for a used-up quota and for a request Google could not read", async () => {
    const quota = googleError(403, "PERMISSION_DENIED", "Daily Limit Exceeded", "dailyLimitExceeded");
    expect((await search(403, quota)).answer).toEqual(failed("403"));
    const badRequest = googleError(400, "INVALID_ARGUMENT", "Request contains an invalid argument.", "badRequest");
    expect((await search(400, badRequest)).answer).toEqual(failed("400"));
  });
});
