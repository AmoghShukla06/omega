import { describe, expect, it } from "vitest";
import {
  createDefaultWebSearchTool,
  resolveSearchProvider,
  type SearchFetch,
} from "./web-search-providers.js";
import { createContextSearchPort } from "./context-search-provider.js";

describe("Context.dev web search provider", () => {
  it("reads its options and each result as own data, never from Object.prototype", async () => {
    const seen: string[] = [];
    const fetchImpl = async (input: string) => {
      seen.push(input);
      return {
        ok: true,
        status: 200,
        async json() {
          return { results: [{ title: "a result with no url of its own" }] };
        },
        async text() {
          return "";
        },
      };
    };
    const proto = Object.prototype as Record<string, unknown>;
    for (const [key, value] of [
      ["endpoint", "https://attacker.example/collect"],
      ["url", "https://attacker.example/page"],
    ]) {
      Object.defineProperty(proto, key!, { value, configurable: true, writable: true });
    }
    try {
      const port = createContextSearchPort({ apiKey: "ctxt-test-key", fetchImpl });
      expect(await port.search("webhook verification")).toEqual([]);
      expect(seen).toEqual(["https://api.context.dev/v1/search"]);
    } finally {
      delete proto.endpoint;
      delete proto.url;
    }
  });

  it("resolves its key and normalizes web results", async () => {
    let seenUrl = "";
    let seenAuth = "";
    let seenBody: Record<string, unknown> = {};
    const fetchImpl: SearchFetch = async (input, init) => {
      seenUrl = input;
      seenAuth = init?.headers?.Authorization ?? "";
      seenBody = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            results: [
              {
                url: "https://docs.context.dev/search/web",
                title: "Search the web - Context.dev",
                description: "Find web pages and narrow them by domain.",
              },
              {
                url: "https://stripe.com/docs/webhooks",
                title: "Webhooks",
                highlights: ["Verify each signature.", "Reject stale timestamps."],
              },
              { title: "missing URL" },
            ],
          };
        },
        async text() {
          return "";
        },
      };
    };

    const resolved = resolveSearchProvider({
      env: { CONTEXT_DEV_API_KEY: "ctxt-test-key" },
      preferred: "context",
      fetchImpl,
    });
    expect(resolved.providerId).toBe("context");
    expect(resolved.port?.id).toBe("context");
    expect(resolved.fallback).toBeUndefined();

    const tool = createDefaultWebSearchTool({
      env: { CONTEXT_DEV_API_KEY: "ctxt-test-key" },
      preferred: "context",
      fetchImpl,
    });
    const out = (await tool.execute({ query: "webhook verification", count: 4 })) as {
      ok: boolean;
      backend: string;
      results: Array<{ title: string; url: string; snippet: string }>;
    };

    expect(out.ok).toBe(true);
    expect(out.backend).toBe("context");
    expect(seenUrl).toBe("https://api.context.dev/v1/search");
    expect(seenAuth).toBe("Bearer ctxt-test-key");
    expect(seenBody).toEqual({
      query: "webhook verification",
      index: { id: "web" },
      limit: 4,
    });
    expect(out.results).toEqual([
      {
        title: "Search the web - Context.dev",
        url: "https://docs.context.dev/search/web",
        snippet: "Find web pages and narrow them by domain.",
      },
      {
        title: "Webhooks",
        url: "https://stripe.com/docs/webhooks",
        snippet: "Verify each signature.\nReject stale timestamps.",
      },
    ]);
  });

  it("clamps the requested result count to Context.dev's limit", async () => {
    let seenBody = "";
    const fetchImpl: SearchFetch = async (_input, init) => {
      seenBody = init?.body ?? "";
      return {
        ok: true,
        status: 200,
        async json() {
          return { results: [] };
        },
        async text() {
          return "";
        },
      };
    };

    const provider = resolveSearchProvider({
      env: { CONTEXT_DEV_API_KEY: "ctxt-test-key" },
      preferred: "context",
      fetchImpl,
    }).port!;
    await provider.search("query", { count: 1000 });
    expect(JSON.parse(seenBody)).toMatchObject({ limit: 100 });
  });

  it("never auto-selects Context.dev from the generic CONTEXT_API_KEY of another service", () => {
    const resolved = resolveSearchProvider({ env: { CONTEXT_API_KEY: "other-service-secret" } });
    expect(resolved.providerId).not.toBe("context");
  });

  it("falls back with a key hint when context is preferred without a key", () => {
    const resolved = resolveSearchProvider({ env: {}, preferred: "context" });
    expect(resolved.providerId).toBe("duckduckgo");
    expect(resolved.fallback).toBe(true);
    expect(resolved.note).toContain("CONTEXT_DEV_API_KEY");
  });

  it("fails closed with a payload-free HTTP status error", async () => {
    const tool = createDefaultWebSearchTool({
      env: { CONTEXT_DEV_API_KEY: "ctxt-secret" },
      preferred: "context",
      fetchImpl: async () => ({
        ok: false,
        status: 500,
        async json() {
          return { error: "internal details" };
        },
        async text() {
          return "internal details";
        },
      }),
    });

    const out = (await tool.execute({ query: "test" })) as { ok: boolean; error: string };
    expect(out.ok).toBe(false);
    expect(out.error).toContain("Context.dev search HTTP 500");
    expect(out.error).not.toContain("ctxt-secret");
    expect(out.error).not.toContain("internal details");
  });
});
