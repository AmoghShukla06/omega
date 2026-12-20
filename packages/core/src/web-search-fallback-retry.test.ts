import { describe, expect, it } from "vitest";
import type { JsonObject, ToolExecutionContext } from "./types.js";
import { createWebSearchTool, type WebSearchPort } from "./web-research.js";
import { createDefaultWebSearchTool, resolveSearchProvider, type SearchFetch } from "./web-search-providers.js";

const CTX = {} as ToolExecutionContext;

/** A fetch that answers every request the same way, and counts them. */
function fetchAnswering(status: number): SearchFetch & { calls: number } {
  const stub = Object.assign(
    async () => {
      stub.calls += 1;
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => ({}),
        text: async () => `<html><body><div class="no-results">No  results.</div></body></html>`
      };
    },
    { calls: 0 }
  );
  return stub as unknown as SearchFetch & { calls: number };
}

/** A port that throws the given errors in turn, then returns one result. */
function portFailing(...errors: string[]): WebSearchPort & { calls: number } {
  const port = {
    id: "scripted",
    calls: 0,
    async search() {
      port.calls += 1;
      const error = errors[port.calls - 1];
      if (error !== undefined) {
        throw new Error(error);
      }
      return [{ title: "Omega", url: "https://example.com/omega", snippet: "found" }];
    }
  };
  return port;
}

describe("the default web_search tool says when it fell back", () => {
  const note = "web_search: Brave Search is unavailable — set OMEGA_BRAVE_API_KEY; trying DuckDuckGo Instant Answer (keyless) next.";

  it("adds the fallback note to every result when the provider you named has no key", async () => {
    for (const options of [{ env: { OMEGA_SEARCH_PROVIDER: "brave" } }, { env: {}, preferred: "brave" }]) {
      expect(resolveSearchProvider(options)).toMatchObject({ fallback: true, requested: true, note });

      const tool = createDefaultWebSearchTool({ ...options, fetchImpl: fetchAnswering(200) });
      for (let call = 0; call < 2; call += 1) {
        const answered = await tool.execute({ query: "omega" }, CTX) as JsonObject;
        expect(answered).toMatchObject({ ok: true, backend: "duckduckgo-instant-answer", resultCount: 0, note });
      }

      const failed = await createDefaultWebSearchTool({ ...options, fetchImpl: fetchAnswering(403) }).execute({ query: "omega" }, CTX) as JsonObject;
      expect(failed).toMatchObject({ ok: false, note });
      expect(String(failed.error)).toContain("HTTP 403");
    }
  });

  it("adds the fallback note to the first result only when no provider was named", async () => {
    const env = {};
    const resolved = resolveSearchProvider({ env });
    const defaultNote = "web_search: using duckduckgo (keyless) — set OMEGA_BRAVE_API_KEY for Brave Search.";
    expect(resolved).toMatchObject({ fallback: true, note: defaultNote });
    expect(resolved).not.toHaveProperty("requested");

    const tool = createDefaultWebSearchTool({ env, fetchImpl: fetchAnswering(200) });
    const first = await tool.execute({ query: "omega" }, CTX) as JsonObject;
    expect(first).toMatchObject({ ok: true, note: defaultNote });
    const second = await tool.execute({ query: "omega" }, CTX) as JsonObject;
    expect(second.ok).toBe(true);
    expect(second).not.toHaveProperty("note");
  });

  it("adds a note to the first result only with noteOnce", async () => {
    const tool = createWebSearchTool(portFailing(), { note: "hello", noteOnce: true });
    expect(await tool.execute({ query: "omega" }, CTX)).toMatchObject({ ok: true, note: "hello" });
    expect(await tool.execute({ query: "omega" }, CTX)).not.toHaveProperty("note");
  });

  it("adds no note when the chosen provider was built", async () => {
    const env = { OMEGA_SEARCH_PROVIDER: "duckduckgo" };
    expect(resolveSearchProvider({ env }).fallback).toBeUndefined();
    const result = await createDefaultWebSearchTool({ env, fetchImpl: fetchAnswering(200) }).execute({ query: "omega" }, CTX) as JsonObject;
    expect(result.ok).toBe(true);
    expect(result).not.toHaveProperty("note");
  });
});

describe("web_search retries a transient failure once", () => {
  it("retries a 5xx, a 429 or a network error, and reports the attempts", async () => {
    for (const transient of ["Brave Search HTTP 503", "Tavily search HTTP 429", "fetch failed"]) {
      const port = portFailing(transient);
      const result = await createWebSearchTool(port, { retryDelayMs: 1 }).execute({ query: "omega" }, CTX) as JsonObject;
      expect(result).toMatchObject({ ok: true, resultCount: 1, attempts: 2 });
      expect(port.calls).toBe(2);
    }
  });

  it("gives up after one retry, and never retries other errors", async () => {
    const twice = portFailing("HTTP 502", "HTTP 502");
    const failed = await createWebSearchTool(twice, { retryDelayMs: 1 }).execute({ query: "omega" }, CTX) as JsonObject;
    expect(failed).toMatchObject({ ok: false, error: "web_search failed: HTTP 502", attempts: 2 });
    expect(twice.calls).toBe(2);

    const badRequest = portFailing("HTTP 400");
    const refused = await createWebSearchTool(badRequest, { retryDelayMs: 1 }).execute({ query: "omega" }, CTX) as JsonObject;
    expect(refused).toEqual({ ok: false, error: "web_search failed: HTTP 400" });
    expect(badRequest.calls).toBe(1);
  });

  it("does not retry with retries 0, and the first answer needs no attempts field", async () => {
    const port = portFailing("HTTP 503");
    const result = await createWebSearchTool(port, { retries: 0 }).execute({ query: "omega" }, CTX) as JsonObject;
    expect(result).toEqual({ ok: false, error: "web_search failed: HTTP 503" });
    expect(port.calls).toBe(1);
    const fine = await createWebSearchTool(portFailing()).execute({ query: "omega" }, CTX) as JsonObject;
    expect(fine).not.toHaveProperty("attempts");
  });

  it("does not retry when the backoff would run past the deadline", async () => {
    const port = portFailing("HTTP 503");
    const result = await createWebSearchTool(port, { deadlineMs: 100, retryDelayMs: 500 }).execute({ query: "omega" }, CTX) as JsonObject;
    expect(result).toEqual({ ok: false, error: "web_search failed: HTTP 503" });
    expect(port.calls).toBe(1);
  });
});
