import { describe, expect, it } from "vitest";
import {
  createDefaultWebFetchPort,
  resolveWebFetchProvider,
  webFetchProviderById,
} from "./web-fetch-providers.js";

describe("web fetch provider resolution", () => {
  it("uses native HTTP by default, independently of search configuration", () => {
    const resolved = resolveWebFetchProvider({
      env: { OMEGA_SEARCH_PROVIDER: "tavily", TAVILY_API_KEY: "search-key" },
    });

    expect(resolved.providerId).toBe("native");
    expect(resolved.note).toBe("web_fetch: using Native HTTP.");
  });

  it("selects Firecrawl only when the fetch provider is requested and keyed", () => {
    const resolved = createDefaultWebFetchPort({
      env: {
        OMEGA_SEARCH_PROVIDER: "brave",
        OMEGA_FETCH_PROVIDER: "firecrawl",
        FIRECRAWL_API_KEY: "fetch-key",
      },
    });

    expect(resolved.providerId).toBe("firecrawl");
    expect(resolved.note).toContain("native fallback on provider errors");
  });

  it("falls back to native HTTP when the requested provider has no key", () => {
    const resolved = resolveWebFetchProvider({
      env: { OMEGA_FETCH_PROVIDER: "firecrawl" },
    });

    expect(resolved.providerId).toBe("native");
    expect(resolved.fallback).toBe(true);
    expect(resolved.note).toContain("FIRECRAWL_API_KEY");
  });

  it("keeps unknown provider choices safe and visible", () => {
    const resolved = resolveWebFetchProvider({
      env: { OMEGA_FETCH_PROVIDER: "made-up" },
    });

    expect(webFetchProviderById("made-up")).toBeUndefined();
    expect(resolved.providerId).toBe("native");
    expect(resolved.note).toContain('unknown provider "made-up"');
  });
});
