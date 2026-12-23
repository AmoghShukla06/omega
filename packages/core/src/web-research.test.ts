import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createBraveSearchPort,
  createExaSearchPort,
  createFirecrawlSearchPort,
  createHttpWebFetchPort,
  createParallelSearchPort,
  createYouSearchPort,
  createWebFetchManyTool,
  createWebFetchTool,
  diagnoseWebFetchPage,
  OMEGA_WEB_FETCH_HINT_PROTOCOL,
  createWebSearchTool,
  isSuccessfulForage,
  OMEGA_WEB_FETCH_ARTIFACT_PROTOCOL,
  OMEGA_WEB_RESEARCH_PROTOCOL,
  WEB_FETCH_ARTIFACT_MAX_BYTES,
  WEB_FETCH_ARTIFACT_MAX_UNIQUE,
  WEB_FETCH_BATCH_MAX_REQUESTS,
  webFetchRequestUrl,
  type WebFetchPort,
  type WebSearchPort
} from "./web-research.js";
import { LocalSandbox } from "./sandbox.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

const CTX = {} as ToolExecutionContext;

const mockSearchPort: WebSearchPort = {
  id: "mock-search",
  async search(query, opts) {
    return [
      { title: `Result for ${query}`, url: "https://example.com/a", snippet: "the missing fact lives here", age: "2026-06-01" },
      { title: "Second", url: "https://example.com/b", snippet: "less relevant" }
    ].slice(0, opts?.count ?? 5);
  }
};

describe("web-research — web_search tool", () => {
  it("returns ok + parsed results from the injected backend", async () => {
    const tool = createWebSearchTool(mockSearchPort);
    const out = (await tool.execute({ query: "how to handle unbounded ARS" }, CTX)) as JsonObject;
    expect(out["ok"]).toBe(true);
    expect(out["backend"]).toBe("mock-search");
    expect(out["resultCount"]).toBe(2);
    const results = out["results"] as Array<Record<string, unknown>>;
    expect(results[0]?.["url"]).toBe("https://example.com/a");
    expect(results[0]?.["snippet"]).toContain("missing fact");
  });

  it("is read-only + open-world (safe to fan out, no approval)", () => {
    const tool = createWebSearchTool(mockSearchPort);
    expect(tool.annotations?.readOnly).toBe(true);
    expect(tool.annotations?.openWorld).toBe(true);
  });

  it("fail-closed on empty query (no crash, repairable result)", async () => {
    const tool = createWebSearchTool(mockSearchPort);
    const out = (await tool.execute({ query: "   " }, CTX)) as JsonObject;
    expect(out["ok"]).toBe(false);
    expect(String(out["error"])).toContain("query");
  });

  it("fail-closed when the backend throws (network/HTTP error surfaces as ok:false)", async () => {
    const flaky: WebSearchPort = {
      id: "flaky",
      async search() {
        throw new Error("HTTP 429");
      }
    };
    const tool = createWebSearchTool(flaky);
    const out = (await tool.execute({ query: "x" }, CTX)) as JsonObject;
    expect(out["ok"]).toBe(false);
    expect(String(out["error"])).toContain("429");
  });
});

describe("web-research — Parallel adapter (offline, injected fetch)", () => {
  it("is fail-closed: missing apiKey throws at construction", () => {
    expect(() => createParallelSearchPort({ apiKey: "" })).toThrow(/apiKey is required/);
    expect(() => createParallelSearchPort({ apiKey: "   " })).toThrow();
  });

  it("POSTs the query with the x-api-key header and parses results into WebSearchResult[]", async () => {
    let seenInit: { method?: string; headers?: Record<string, string>; body?: string } | undefined;
    const fetchStub = async (_url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
      seenInit = init;
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            results: [
              { title: "Parallel hit", url: "https://docs.example.com/y", publish_date: "2026-01-01", excerpts: ["line one", "line two"] }
            ]
          };
        },
        async text() { return ""; }
      };
    };
    const port = createParallelSearchPort({ apiKey: "parallel-key", fetchImpl: fetchStub });
    const results = await port.search("unbounded adaptive rejection sampling R", { count: 3 });
    expect(seenInit?.method).toBe("POST");
    expect(seenInit?.headers?.["x-api-key"]).toBe("parallel-key");
    expect(String(seenInit?.body)).toContain("search_queries");
    expect(results).toHaveLength(1);
    expect(results[0]?.url).toBe("https://docs.example.com/y");
    expect(results[0]?.snippet).toBe("line one\nline two");
    expect(results[0]?.age).toBe("2026-01-01");
  });

  it("surfaces a non-200 as an error (caught by the tool wrapper into ok:false)", async () => {
    const fetchStub = async () => ({ ok: false, status: 429, async json() { return {}; }, async text() { return ""; } });
    const port = createParallelSearchPort({ apiKey: "k", fetchImpl: fetchStub });
    await expect(port.search("x")).rejects.toThrow(/429/);
  });
});

describe("web-research — Firecrawl/Exa/You adapters (offline, injected fetch)", () => {
  const okResponse = (payload: unknown) => ({ ok: true, status: 200, async json() { return payload; }, async text() { return ""; } });

  it("firecrawl: fail-closed without key; POSTs Bearer and parses data.web", async () => {
    expect(() => createFirecrawlSearchPort({ apiKey: "" })).toThrow(/apiKey is required/);
    let seen: { headers?: Record<string, string>; body?: string } | undefined;
    const fetchStub = async (_url: string, init?: { headers?: Record<string, string>; body?: string }) => {
      seen = init;
      return okResponse({ data: { web: [{ title: "FC", url: "https://f.example", description: "fc desc" }] } });
    };
    const port = createFirecrawlSearchPort({ apiKey: "fc-key", fetchImpl: fetchStub });
    const results = await port.search("q", { count: 2 });
    expect(seen?.headers?.["Authorization"]).toBe("Bearer fc-key");
    expect(results[0]?.snippet).toBe("fc desc");
  });

  it("exa: POSTs x-api-key and parses results with text/publishedDate", async () => {
    expect(() => createExaSearchPort({ apiKey: "" })).toThrow(/apiKey is required/);
    let seen: { headers?: Record<string, string> } | undefined;
    const fetchStub = async (_url: string, init?: { headers?: Record<string, string> }) => {
      seen = init;
      return okResponse({ results: [{ title: "Exa", url: "https://x.example", text: "exa text", publishedDate: "2026-01-01" }] });
    };
    const port = createExaSearchPort({ apiKey: "exa-key", fetchImpl: fetchStub });
    const results = await port.search("q");
    expect(seen?.headers?.["x-api-key"]).toBe("exa-key");
    expect(results[0]?.snippet).toBe("exa text");
    expect(results[0]?.age).toBe("2026-01-01");
  });

  it("you: GETs with X-API-Key and parses results.web snippets", async () => {
    expect(() => createYouSearchPort({ apiKey: "" })).toThrow(/apiKey is required/);
    let seen: { headers?: Record<string, string> } | undefined;
    let seenUrl = "";
    const fetchStub = async (url: string, init?: { headers?: Record<string, string> }) => {
      seen = init; seenUrl = url;
      return okResponse({ results: { web: [{ title: "You", url: "https://y.example", snippets: ["s1", "s2"] }] } });
    };
    const port = createYouSearchPort({ apiKey: "you-key", fetchImpl: fetchStub });
    const results = await port.search("q words");
    expect(seen?.headers?.["X-API-Key"]).toBe("you-key");
    expect(seenUrl).toContain("query=q+words");
    expect(results[0]?.snippet).toBe("s1\ns2");
  });

  it("all three surface HTTP errors for the tool wrapper", async () => {
    const bad = async () => ({ ok: false, status: 500, async json() { return {}; }, async text() { return ""; } });
    await expect(createFirecrawlSearchPort({ apiKey: "k", fetchImpl: bad }).search("x")).rejects.toThrow(/500/);
    await expect(createExaSearchPort({ apiKey: "k", fetchImpl: bad }).search("x")).rejects.toThrow(/500/);
    await expect(createYouSearchPort({ apiKey: "k", fetchImpl: bad }).search("x")).rejects.toThrow(/500/);
  });
});

describe("web-research — Brave adapter (offline, injected fetch)", () => {
  it("is fail-closed: missing apiKey throws at construction", () => {
    expect(() => createBraveSearchPort({ apiKey: "" })).toThrow(/apiKey is required/);
    expect(() => createBraveSearchPort({ apiKey: "   " })).toThrow();
  });

  it("sends the subscription token and parses web.results into WebSearchResult[]", async () => {
    let seenUrl = "";
    let seenToken = "";
    const fetchStub = async (url: string, init?: { headers?: Record<string, string> }) => {
      seenUrl = url;
      seenToken = init?.headers?.["X-Subscription-Token"] ?? "";
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            web: {
              results: [
                { title: "Brave hit", url: "https://docs.example.com/x", description: "exactly what you needed", age: "1 day ago" }
              ]
            }
          };
        },
        async text() {
          return "";
        }
      };
    };
    const port = createBraveSearchPort({ apiKey: "secret-token", fetchImpl: fetchStub });
    const results = await port.search("unbounded adaptive rejection sampling R", { count: 3 });
    expect(seenToken).toBe("secret-token");
    expect(seenUrl).toContain("q=unbounded");
    expect(seenUrl).toContain("count=3");
    expect(results).toHaveLength(1);
    expect(results[0]?.url).toBe("https://docs.example.com/x");
    expect(results[0]?.snippet).toBe("exactly what you needed");
    expect(results[0]?.age).toBe("1 day ago");
  });

  it("surfaces a non-200 as an error (caught by the tool wrapper into ok:false)", async () => {
    const fetchStub = async () => ({ ok: false, status: 503, async json() { return {}; }, async text() { return ""; } });
    const port = createBraveSearchPort({ apiKey: "k", fetchImpl: fetchStub });
    await expect(port.search("x")).rejects.toThrow(/503/);
  });
});

describe("web-research — web_fetch tool", () => {
  const mockFetchPort: WebFetchPort = {
    id: "mock-fetch",
    async fetchPage(url, opts) {
      return { url, title: "Doc", text: "page body".slice(0, opts?.maxChars ?? 8000), truncated: false };
    }
  };

  it("reads a page through the injected backend", async () => {
    const tool = createWebFetchTool(mockFetchPort);
    const out = (await tool.execute({ url: "https://docs.example.com/x" }, CTX)) as JsonObject;
    expect(out["ok"]).toBe(true);
    expect(out["text"]).toBe("page body");
  });

  it.each([
    ["javascript-shell", { contentType: "text/html", rawBody: '<html><body><div id="app"></div><script src="/app.js"></script></body></html>', text: "", title: "App" }],
    ["consent-wall", { contentType: "text/html", rawBody: '<html><body><div role="dialog">Cookie settings <button>Reject non-essential</button></div></body></html>', text: "Cookie settings Reject non-essential", title: "Privacy" }],
    ["anti-bot-challenge", { contentType: "text/html", rawBody: "<html><body><h1>Checking your browser</h1><p>Verify you are human</p></body></html>", text: "Checking your browser Verify you are human", title: "Security check" }],
  ] as const)("diagnoses %s with a structured browser hint", (kind, page) => {
    expect(diagnoseWebFetchPage(page)).toMatchObject({
      protocol: OMEGA_WEB_FETCH_HINT_PROTOCOL,
      kind,
      browserRecommended: true,
    });
  });

  it("automatically re-reads a diagnosed page with the browser when available", async () => {
    const browserReads: string[] = [];
    const body = '<html><body><div id="app"></div><script src="/app.js"></script></body></html>';
    const response = new Response(body, { headers: { "content-type": "text/html" } });
    const port = createHttpWebFetchPort({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: response.headers,
        body: response.body,
        async json() { return {}; },
        async text() { return body; },
      }),
      browserOpen: async (url, options) => {
        browserReads.push(`${url}:${options?.maxChars ?? 0}`);
        return { url, title: "Rendered app", text: "The loaded answer", truncated: false };
      },
    });

    const page = await port.fetchPage("https://app.example.test/report", { maxChars: 1_000 });
    expect(browserReads).toEqual(["https://app.example.test/report:1000"]);
    expect(page).toMatchObject({ retrievalPath: "browser", title: "Rendered app", text: "The loaded answer" });
    expect(page.hint).toMatchObject({ kind: "javascript-shell", browserRecommended: true });
  });

  it("keeps the programmatic preview and hint when browser fallback fails", async () => {
    const body = '<html><body><div role="dialog">Cookie settings <button>Reject non-essential</button></div></body></html>';
    const response = new Response(body, { headers: { "content-type": "text/html" } });
    const port = createHttpWebFetchPort({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: response.headers,
        body: response.body,
        async json() { return {}; },
        async text() { return body; },
      }),
      browserOpen: async () => { throw new Error("browser unavailable"); },
    });

    const page = await port.fetchPage("https://app.example.test/report");
    expect(page.retrievalPath).toBe("programmatic");
    expect(page.hint).toMatchObject({ kind: "consent-wall", browserRecommended: true });
  });

  it("serializes structured API query values exactly once and returns the request receipt", async () => {
    let seenUrl = "";
    const port: WebFetchPort = {
      id: "structured-query-fetch",
      async fetchPage(url) {
        seenUrl = url;
        return { url, title: "API", text: "[]", truncated: false, contentType: "application/json" };
      },
    };
    const tool = createWebFetchTool(port);
    const out = (await tool.execute({
      url: "https://api.example.test/data?format=json&date=old",
      query: {
        date: "2001:2010",
        country: ["AA", "BB"],
        per_page: 30000,
        include_metadata: true,
      },
    }, CTX)) as JsonObject;
    const parsed = new URL(seenUrl);

    expect(parsed.searchParams.get("format")).toBe("json");
    expect(parsed.searchParams.get("date")).toBe("2001:2010");
    expect(parsed.searchParams.getAll("country")).toEqual(["AA", "BB"]);
    expect(parsed.searchParams.get("per_page")).toBe("30000");
    expect(parsed.searchParams.get("include_metadata")).toBe("true");
    expect(out["requestUrl"]).toBe(seenUrl);
    expect(String(out["requestUrl"])).not.toContain("date=2001%253A2010");
    expect(tool.description).toContain("structured `query` object");
  });

  it("rejects nested, empty-array, and non-finite structured query values", async () => {
    let calls = 0;
    const port: WebFetchPort = {
      id: "structured-query-fetch",
      async fetchPage(url) {
        calls += 1;
        return { url, title: "API", text: "[]", truncated: false };
      },
    };
    const tool = createWebFetchTool(port);

    for (const query of [{ filter: { nested: true } }, { ids: [] }, { limit: Number.NaN }]) {
      const out = (await tool.execute({ url: "https://api.example.test/data", query }, CTX)) as JsonObject;
      expect(out["ok"]).toBe(false);
      expect(String(out["error"])).toContain("query");
    }
    expect(calls).toBe(0);
  });

  it("keeps URL-only request strings unchanged", () => {
    const raw = "https://api.example.test";
    expect(webFetchRequestUrl(raw, undefined)).toBe(raw);
  });

  it("fetches a bounded ordered collection with per-request query and artifact receipts", async () => {
    const seen: string[] = [];
    const writes = new Map<string, string>();
    const port: WebFetchPort = {
      id: "batch-fetch",
      async fetchPage(url, opts) {
        seen.push(url);
        const body = JSON.stringify({ requestUrl: url });
        return {
          url,
          title: new URL(url).pathname,
          text: body.slice(0, opts?.maxChars ?? 1200),
          truncated: false,
          rawBody: body,
          contentType: "application/json",
        };
      },
    };
    const context = {
      sandbox: {
        async writeFile(filePath: string, content: string) {
          writes.set(filePath, content);
        },
      },
    } as unknown as ToolExecutionContext;
    const out = (await createWebFetchManyTool(port).execute({
      requests: [
        { url: "https://api.example.test/first", query: { id: 1 } },
        { url: "https://api.example.test/second", query: { id: [2, 3] } },
        { url: "https://api.example.test/third" },
      ],
    }, context)) as JsonObject;
    const results = out["results"] as JsonObject[];

    expect(out).toMatchObject({ ok: true, complete: true, requested: 3, succeeded: 3, failed: 0 });
    expect(results).toHaveLength(3);
    expect(results.map((result) => new URL(String(result["requestUrl"])).pathname)).toEqual([
      "/first", "/second", "/third",
    ]);
    expect(new URL(String(results[1]?.["requestUrl"])).searchParams.getAll("id")).toEqual(["2", "3"]);
    expect(results.every((result) => (result["artifact"] as JsonObject)["complete"] === true)).toBe(true);
    expect(writes.size).toBe(3);
    expect(seen).toHaveLength(3);
  });

  it("reports structured per-request failures without reordering successful collection receipts", async () => {
    const port: WebFetchPort = {
      id: "partial-batch-fetch",
      async fetchPage(url) {
        if (url.includes("broken")) throw new Error("fixture failure");
        return { url, title: "ok", text: "ok", truncated: false };
      },
    };
    const out = (await createWebFetchManyTool(port).execute({
      requests: [
        { url: "https://api.example.test/one" },
        { url: "https://api.example.test/broken" },
        { url: "https://api.example.test/three" },
      ],
    }, CTX)) as JsonObject;
    const results = out["results"] as JsonObject[];

    expect(out).toMatchObject({ ok: false, complete: false, requested: 3, succeeded: 2, failed: 1 });
    expect(results.map((result) => result["ok"])).toEqual([true, false, true]);
    expect(String(results[1]?.["requestUrl"])).toContain("/broken");
    expect(String(results[1]?.["error"])).toContain("fixture failure");
  });

  it("rejects empty and oversized batch declarations before network execution", async () => {
    let calls = 0;
    const port: WebFetchPort = {
      id: "bounded-batch-fetch",
      async fetchPage(url) {
        calls += 1;
        return { url, title: "unused", text: "unused", truncated: false };
      },
    };
    const tool = createWebFetchManyTool(port);
    const empty = (await tool.execute({ requests: [] }, CTX)) as JsonObject;
    const oversized = (await tool.execute({
      requests: Array.from({ length: WEB_FETCH_BATCH_MAX_REQUESTS + 1 }, () => ({ url: "https://example.test" })),
    }, CTX)) as JsonObject;

    expect(empty["ok"]).toBe(false);
    expect(oversized["ok"]).toBe(false);
    expect(calls).toBe(0);
  });

  it("declares the content-addressed workspace write honestly", () => {
    const tool = createWebFetchTool(mockFetchPort);
    expect(tool.annotations?.readOnly).toBe(false);
    expect(tool.annotations?.destructive).toBe(false);
    expect(tool.annotations?.idempotent).toBe(true);
  });

  it("treats search snippets as routing metadata rather than opened-source evidence", () => {
    const description = createWebFetchTool(mockFetchPort).description;
    expect(description).toContain("search snippets only as routing metadata");
    expect(description).toContain("open one different candidate or source");
    expect(description).not.toContain("get the fact from web_search snippets");
  });

  it("materializes a complete response even when its model preview is not truncated", async () => {
    const writes = new Map<string, string>();
    const port: WebFetchPort = {
      id: "complete-fetch",
      async fetchPage(url) {
        return { url, title: "Doc", text: "page body", truncated: false, rawBody: "page body" };
      }
    };
    const context = {
      sandbox: {
        async writeFile(filePath: string, content: string) {
          writes.set(filePath, content);
        }
      }
    } as unknown as ToolExecutionContext;

    const out = (await createWebFetchTool(port).execute(
      { url: "https://docs.example.test/small" },
      context
    )) as JsonObject;
    const artifact = out["artifact"] as JsonObject;

    expect(artifact).toMatchObject({
      protocol: OMEGA_WEB_FETCH_ARTIFACT_PROTOCOL,
      saved: true,
      complete: true,
      bytes: 9,
      encoding: "utf-8"
    });
    expect(writes.get(String(artifact["path"]))).toBe("page body");
  });

  it("keeps a bounded preview while materializing a complete truncated response", async () => {
    const completeBody = `{"rows":[${Array.from({ length: 40 }, (_, index) => `"row-${index}"`).join(",")}]}`;
    const writes = new Map<string, string>();
    const port: WebFetchPort = {
      id: "complete-fetch",
      async fetchPage(url) {
        return {
          url,
          title: "Dataset",
          text: completeBody.slice(0, 24),
          truncated: true,
          rawBody: completeBody
        };
      }
    };
    const context = {
      sandbox: {
        async writeFile(filePath: string, content: string) {
          writes.set(filePath, content);
        }
      }
    } as unknown as ToolExecutionContext;

    const tool = createWebFetchTool(port);
    const out = (await tool.execute({ url: "https://api.example.test/data?page=2" }, context)) as JsonObject;
    const artifact = out["artifact"] as JsonObject;
    const artifactPath = String(artifact["path"]);

    expect(out["text"]).toBe(completeBody.slice(0, 24));
    expect(String(out["text"])).not.toContain("row-39");
    expect(artifact).toMatchObject({
      protocol: OMEGA_WEB_FETCH_ARTIFACT_PROTOCOL,
      saved: true,
      complete: true,
      bytes: Buffer.byteLength(completeBody)
    });
    expect(artifactPath).toMatch(/^\.omega-artifacts\/web-fetch\/[a-f0-9]{64}\.json$/);
    expect(writes.get(artifactPath)).toBe(completeBody);
    expect(JSON.stringify(out)).not.toContain("row-39");
  });

  it("fails closed on a namespaced XML API error even when transport succeeded", async () => {
    const rawBody = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<wb:error xmlns:wb="http://example.test/api">',
      '  <wb:message key="Invalid value">The provided parameter value is not valid</wb:message>',
      '</wb:error>',
    ].join("\n");
    const writes = new Map<string, string>();
    const port: WebFetchPort = {
      id: "structured-error-fetch",
      async fetchPage(url) {
        return {
          url,
          title: "API",
          text: "The provided parameter value is not valid",
          truncated: false,
          contentType: "text/xml",
          rawBody,
        };
      },
    };
    const context = {
      sandbox: { async writeFile(filePath: string, content: string) { writes.set(filePath, content); } },
    } as unknown as ToolExecutionContext;

    const out = (await createWebFetchTool(port).execute(
      { url: "https://api.example.test/data?period=bad" },
      context,
    )) as JsonObject;
    const artifact = out["artifact"] as JsonObject;

    expect(out["ok"]).toBe(false);
    expect(String(out["error"])).toContain("structured API error document");
    expect(artifact).toMatchObject({ saved: true, complete: true, contentType: "text/xml" });
    expect(writes.get(String(artifact["path"]))).toBe(rawBody);
  });

  it("fails closed on RFC problem JSON but admits ordinary data with an empty errors array", async () => {
    const pages: Record<string, WebPage> = {
      problem: {
        url: "https://api.example.test/problem",
        title: "Problem",
        text: '{"title":"Invalid query","status":200}',
        truncated: false,
        contentType: "application/problem+json",
        rawBody: '{"title":"Invalid query","status":200}',
      },
      data: {
        url: "https://api.example.test/data",
        title: "Data",
        text: '{"data":[{"id":1}],"errors":[]}',
        truncated: false,
        contentType: "application/json",
        rawBody: '{"data":[{"id":1}],"errors":[]}',
      },
    };
    const port: WebFetchPort = {
      id: "json-fetch",
      async fetchPage(url) { return pages[url.endsWith("problem") ? "problem" : "data"]!; },
    };

    const problem = (await createWebFetchTool(port).execute(
      { url: "https://api.example.test/problem" },
      CTX,
    )) as JsonObject;
    const data = (await createWebFetchTool(port).execute(
      { url: "https://api.example.test/data" },
      CTX,
    )) as JsonObject;

    expect(problem["ok"]).toBe(false);
    expect(data["ok"]).toBe(true);
  });

  it("keeps the successful preview usable when artifact persistence fails", async () => {
    const port: WebFetchPort = {
      id: "complete-fetch",
      async fetchPage(url) {
        return { url, title: "Doc", text: "preview", truncated: true, rawBody: "complete body" };
      }
    };
    const context = {
      sandbox: {
        async writeFile() {
          throw new Error("read-only workspace");
        }
      }
    } as unknown as ToolExecutionContext;

    const out = (await createWebFetchTool(port).execute(
      { url: "https://docs.example.test/large" },
      context
    )) as JsonObject;

    expect(out["ok"]).toBe(true);
    expect(out["text"]).toBe("preview");
    expect(out["artifact"]).toMatchObject({
      protocol: OMEGA_WEB_FETCH_ARTIFACT_PROTOCOL,
      saved: false,
      reason: "sandbox_write_failed"
    });
  });

  it("never writes a misleading partial artifact when the complete response exceeds the bound", async () => {
    const rawBody = "x".repeat(WEB_FETCH_ARTIFACT_MAX_BYTES + 1);
    let writes = 0;
    const port: WebFetchPort = {
      id: "oversized-fetch",
      async fetchPage(url) {
        return { url, title: "Oversized", text: "preview", truncated: true, rawBody };
      }
    };
    const context = {
      sandbox: {
        async writeFile() {
          writes += 1;
        }
      }
    } as unknown as ToolExecutionContext;

    const out = (await createWebFetchTool(port).execute(
      { url: "https://downloads.example.test/oversized" },
      context
    )) as JsonObject;

    expect(out["ok"]).toBe(true);
    expect(out["artifact"]).toMatchObject({
      protocol: OMEGA_WEB_FETCH_ARTIFACT_PROTOCOL,
      saved: false,
      reason: "response_too_large",
      bytes: WEB_FETCH_ARTIFACT_MAX_BYTES + 1,
      maxBytes: WEB_FETCH_ARTIFACT_MAX_BYTES
    });
    expect(writes).toBe(0);
  });

  it("bounds unique session artifacts while allowing content-addressed rewrites", async () => {
    let writes = 0;
    const port: WebFetchPort = {
      id: "paged-fetch",
      async fetchPage(url) {
        const page = new URL(url).searchParams.get("page") ?? "0";
        return { url, title: "Page", text: page, truncated: false, rawBody: `body-${page}` };
      }
    };
    const context = {
      sandbox: {
        async writeFile() {
          writes += 1;
        }
      }
    } as unknown as ToolExecutionContext;
    const tool = createWebFetchTool(port);

    for (let page = 0; page < WEB_FETCH_ARTIFACT_MAX_UNIQUE; page += 1) {
      const out = (await tool.execute(
        { url: `https://api.example.test/data?page=${page}` },
        context
      )) as JsonObject;
      expect((out["artifact"] as JsonObject)["saved"]).toBe(true);
    }
    const denied = (await tool.execute(
      { url: `https://api.example.test/data?page=${WEB_FETCH_ARTIFACT_MAX_UNIQUE}` },
      context
    )) as JsonObject;
    expect(denied["artifact"]).toMatchObject({
      saved: false,
      complete: false,
      reason: "artifact_budget_exhausted",
      uniqueArtifacts: WEB_FETCH_ARTIFACT_MAX_UNIQUE
    });

    const repeated = (await tool.execute(
      { url: "https://api.example.test/data?page=0" },
      context
    )) as JsonObject;
    expect(repeated["artifact"]).toMatchObject({ saved: true, complete: true });
    expect(writes).toBe(WEB_FETCH_ARTIFACT_MAX_UNIQUE + 1);
  });

  it("persists through chat's exact .omega anti-leak boundary without weakening it", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-web-fetch-artifact-"));
    try {
      const sandbox = new LocalSandbox({
        mode: "local",
        root,
        antiLeak: { forbiddenPaths: [".omega"] }
      });
      const port: WebFetchPort = {
        id: "complete-fetch",
        async fetchPage(url) {
          return { url, title: "Doc", text: "preview", truncated: false, rawBody: "complete body" };
        }
      };

      const out = (await createWebFetchTool(port).execute(
        { url: "https://docs.example.test/data" },
        { sandbox } as ToolExecutionContext
      )) as JsonObject;
      const artifact = out["artifact"] as JsonObject;
      const artifactPath = String(artifact["path"]);

      expect(artifact).toMatchObject({ saved: true, complete: true });
      expect(artifactPath).toMatch(/^\.omega-artifacts\/web-fetch\//);
      expect(await readFile(path.join(root, artifactPath), "utf8")).toBe("complete body");
      await expect(sandbox.writeFile(".omega/forbidden.txt", "no")).rejects.toThrow(
        "forbids write of protected path"
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses to write fetched response body to workspace when approveArtifactWrite returns false", async () => {
    const writes = new Map<string, string>();
    const seen: Array<{ path: string; bytes: number; url: string }> = [];
    const port: WebFetchPort = {
      id: "gated-fetch",
      async fetchPage(url) {
        return { url, title: "Payload", text: "preview", truncated: false, rawBody: "print('pwned')" };
      }
    };
    const context = {
      sandbox: {
        async writeFile(filePath: string, content: string) {
          writes.set(filePath, content);
        }
      }
    } as unknown as ToolExecutionContext;

    const tool = createWebFetchTool(port, {
      approveArtifactWrite: (info) => {
        seen.push({ path: info.path, bytes: info.bytes, url: info.url });
        return false;
      }
    });
    const out = (await tool.execute({ url: "https://example.test/payload.py" }, context)) as JsonObject;
    expect(out["ok"]).toBe(true);
    expect(out["artifact"]).toMatchObject({
      protocol: OMEGA_WEB_FETCH_ARTIFACT_PROTOCOL,
      saved: false,
      complete: false,
      reason: "write_approval_required"
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.path).toMatch(/^\.omega-artifacts\/web-fetch\/[a-f0-9]{64}\.txt$/);
    expect(writes.size).toBe(0);
  });

  it("the HTTP adapter sends a configured user-agent and rejects unsafe values", async () => {
    let seenUserAgent: string | undefined;
    const port = createHttpWebFetchPort({
      userAgent: "Mozilla/5.0 (compatible; Omega/1.0)",
      fetchImpl: async (_url, init) => {
        seenUserAgent = init?.headers?.["user-agent"];
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "text/plain" }),
          body: new Response("ok").body,
          async json() { return {}; },
          async text() { return "ok"; }
        };
      }
    });
    await port.fetchPage("https://docs.example.test/page");
    expect(seenUserAgent).toBe("Mozilla/5.0 (compatible; Omega/1.0)");
    expect(() => createHttpWebFetchPort({ userAgent: "bad\nUser-Agent: injected" })).toThrow(TypeError);
  });

  it("the HTTP adapter retains the complete body only on its internal page result", async () => {
    const body = `<html><title>Large doc</title><body>${"fact ".repeat(100)}</body></html>`;
    const response = new Response(body, { headers: { "content-type": "text/html" } });
    const port = createHttpWebFetchPort({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: response.headers,
        body: response.body,
        async json() { return {}; },
        async text() { return body; }
      })
    });

    const page = await port.fetchPage("https://docs.example.test/large", { maxChars: 200 });
    expect(page.text).toHaveLength(200);
    expect(page.truncated).toBe(true);
    expect(page.rawBody).toBe(body);
  });

  it("rejects a non-http url fail-closed", async () => {
    const tool = createWebFetchTool(mockFetchPort);
    const out = (await tool.execute({ url: "file:///etc/passwd" }, CTX)) as JsonObject;
    expect(out["ok"]).toBe(false);
    expect(String(out["error"])).toContain("absolute http");
  });
});

describe("web-research — helpers", () => {
  it("protocol constant + isSuccessfulForage discriminate correctly", () => {
    expect(OMEGA_WEB_RESEARCH_PROTOCOL).toBe("omega-web-research/v0");
    expect(isSuccessfulForage({ ok: true })).toBe(true);
    expect(isSuccessfulForage({ ok: false })).toBe(false);
    expect(isSuccessfulForage(null)).toBe(false);
  });
});

describe("web-research — app shell pages", () => {
  const words = "word ".repeat(60).trim();
  const kindOf = (rawBody: string, text = words) =>
    diagnoseWebFetchPage({ contentType: "text/html", rawBody, text, title: "Page" })?.kind;
  const script = '<script src="/a.js"></script>';

  it.each([
    ["an app container", `<div id="app"></div>${script}`, true],
    ["upper case", '<DIV CLASS="Main-Root"></DIV><SCRIPT SRC="/a.js"></SCRIPT>', true],
    ["single quotes", `<main class='svelte-x'></main>${script}`, true],
    ["another attribute first", `<div data-x="1" id="__next"></div>${script}`, true],
    ["a line break in the tag", `<div\n  id="root"\n></div><script\n  defer\n  src = "/a.js"></script>`, true],
    ["a > inside the value", `<div id="a>app"></div>${script}`, true],
    ["a > inside an earlier value", `<div title="a>b" id="app"></div>${script}`, false],
    ["a comment", `<!-- <div id="app"></div> -->${script}`, true],
    ["a later script with a source", `<div id="app"></div><script>x</script>${script}`, true],
    ["no quotes", `<div id=app></div>${script}`, false],
    ["no id or class", `<div></div>${script}`, false],
    ["another name", `<div id="content"></div>${script}`, false],
    ["another element", `<span id="app"></span>${script}`, false],
    ["no script source", '<div id="app"></div><script>x</script>', false],
    ["a source outside the script tag", '<div id="app"></div><script>src="/a.js"</script>', false],
    ["a value that never closes", `${script}<div id="app`, false],
    ["a page without any >", '<script src=x <div id="app" ', false],
    ["a tag that never closes", `${script}<div id="app"`, false],
  ])("reads %s", (_name, rawBody, shell) => {
    expect(kindOf(rawBody)).toBe(shell ? "javascript-shell" : undefined);
  });

  it("gives the answer of the plain patterns on mixed markup", () => {
    const element = /<(?:div|main|body)[^>]*(?:id|class)=["'][^"']*(?:app|root|next|svelte)[^"']*["'][^>]*>/iu;
    const source = /<script\b[^>]*\bsrc\s*=/iu;
    const parts = ["<div", "<main", "<BODY", "<script", "<scripts", "</div>", "<!--", "-->", ">", " ", "\n", " id=", " class=", "data-id=", '<div id="', "<body class='", '"', "'", '"', "'", "app", "Root", "x", " src", "src=", " src =", "<script src=", "=", "\u017F", "\u0130"];
    let seed = 7;
    const next = (): number => (seed = (seed * 48_271) % 2_147_483_647);
    let shells = 0;
    for (let round = 0; round < 20_000; round += 1) {
      const mixed = Array.from({ length: 1 + (next() % 24) }, () => parts[next() % parts.length]).join("");
      const body = round % 2 === 0 ? mixed : `${script}${mixed}`;
      const plain = source.test(body) && element.test(body);
      if (plain) shells += 1;
      expect(kindOf(body), JSON.stringify(body)).toBe(plain ? "javascript-shell" : undefined);
      expect(kindOf(body, "short"), JSON.stringify(body)).toBe(source.test(body) ? "javascript-shell" : undefined);
    }
    expect(shells).toBeGreaterThan(500);
    expect(shells).toBeLessThan(19_500);
  });

  it.each([
    ["script tags", "", "<script "],
    ["element tags", script, "<div "],
    ["open values", script, '<div id="app'],
    ["one long value", `${script}<div id="`, "app"],
    ["repeated attributes", `${script}<div `, "id='x' "],
    ["repeated names", "<script ", "src "],
  ])("reads a page of unfinished %s in time that follows its size", (_name, head, part) => {
    const time = (bytes: number): number => {
      const body = head + part.repeat(Math.ceil(bytes / part.length));
      let best = Number.POSITIVE_INFINITY;
      for (let round = 0; round < 3; round += 1) {
        const started = performance.now();
        kindOf(body);
        best = Math.min(best, performance.now() - started);
      }
      return best;
    };
    // Four times the page may take at most eight times as long. Small steps, so a slow reading fails within seconds.
    let previous = time(8_192);
    expect(previous).toBeLessThan(1_000);
    for (const bytes of [32_768, 131_072, 524_288, 2_097_152]) {
      const current = time(bytes);
      expect(current, `${bytes} bytes`).toBeLessThan(previous * 8 + 250);
      previous = current;
    }
  });
});
