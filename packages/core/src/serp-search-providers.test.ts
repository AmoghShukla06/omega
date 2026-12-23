import { beforeEach, describe, expect, it } from "vitest";
import type * as SerpModule from "./serp-search-providers.js";
import { SEARCH_PROVIDERS, createDefaultWebSearchTool, firstKeyedSearchProvider, resolveSearchProvider } from "./web-search-providers.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let serp: typeof SerpModule;
beforeEach(async () => {
  serp ??= await import("./serp-search-providers.js");
});

const SERPER_KEY = "placeholder-serper-key";
const SERPAPI_KEY = "placeholder-serpapi-key";

interface Recorded {
  readonly url: URL;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown> | undefined;
}

type Reply = { status?: number; json?: unknown; text?: string };

function fakeFetch(reply: (request: Recorded) => Reply = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetchImpl = async (input: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    const request: Recorded = {
      url: new URL(input),
      method: init?.method ?? "GET",
      headers: { ...(init?.headers ?? {}) },
      body: init?.body === undefined ? undefined : (JSON.parse(init.body) as Record<string, unknown>)
    };
    requests.push(request);
    const answer = reply(request);
    const status = answer.status ?? 200;
    const text = answer.text ?? JSON.stringify(answer.json ?? {});
    return { ok: status >= 200 && status < 300, status, json: async () => JSON.parse(text) as unknown, text: async () => text };
  };
  return { fetchImpl, requests };
}

const ORGANIC = (n: number) => Array.from({ length: n }, (_, i) => ({ title: `T${i}`, link: `https://example.com/${i}`, snippet: `S${i}`, date: i === 0 ? "2 days ago" : undefined }));

describe("serper and serpapi ports", () => {
  it("serper posts q and num with the key in the X-API-KEY header and maps organic results", async () => {
    const { fetchImpl, requests } = fakeFetch(() => ({ json: { organic: ORGANIC(2) } }));
    const port = serp.createSerperSearchPort({ apiKey: ` ${SERPER_KEY} `, gl: "us", hl: "en", location: "Austin, Texas", fetchImpl });
    expect(port.id).toBe("serper-search");
    const results = await port.search("  omega agents  ", { count: 2 });
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request.method).toBe("POST");
    expect(`${request.url.origin}${request.url.pathname}`).toBe("https://google.serper.dev/search");
    expect(request.headers["X-API-KEY"]).toBe(SERPER_KEY);
    expect(request.headers["Content-Type"]).toBe("application/json");
    expect(request.url.href).not.toContain(SERPER_KEY);
    expect(request.body).toEqual({ q: "omega agents", num: 2, gl: "us", hl: "en", location: "Austin, Texas" });
    expect(results).toEqual([
      { title: "T0", url: "https://example.com/0", snippet: "S0", age: "2 days ago" },
      { title: "T1", url: "https://example.com/1", snippet: "S1" }
    ]);
  });

  it("serpapi sends engine google, q, num and api_key in the URL and maps organic_results", async () => {
    const { fetchImpl, requests } = fakeFetch(() => ({ json: { search_metadata: { status: "Success" }, organic_results: ORGANIC(2) } }));
    const port = serp.createSerpApiSearchPort({ apiKey: SERPAPI_KEY, gl: "us", hl: "en", location: "Austin, Texas", fetchImpl });
    expect(port.id).toBe("serpapi-search");
    const results = await port.search("omega agents", { count: 3 });
    const request = requests[0]!;
    expect(request.method).toBe("GET");
    expect(`${request.url.origin}${request.url.pathname}`).toBe("https://serpapi.com/search.json");
    expect(Object.fromEntries(request.url.searchParams)).toEqual({ engine: "google", q: "omega agents", num: "3", api_key: SERPAPI_KEY, gl: "us", hl: "en", location: "Austin, Texas" });
    expect(request.body).toBeUndefined();
    expect(results.map((r) => r.url)).toEqual(["https://example.com/0", "https://example.com/1"]);
    expect(results[0]!.age).toBe("2 days ago");
  });

  it("count is clamped to 1 to 20 and at most count linked results come back", async () => {
    const organic = [{ title: "blank", link: "", snippet: "x" }, ...ORGANIC(30)];
    const { fetchImpl, requests } = fakeFetch(() => ({ json: { organic } }));
    const port = serp.createSerperSearchPort({ apiKey: SERPER_KEY, fetchImpl });
    expect(await port.search("q")).toHaveLength(5);
    expect(requests[0]!.body!.num).toBe(5);
    expect(await port.search("q", { count: 500 })).toHaveLength(20);
    expect(requests[1]!.body!.num).toBe(20);
    expect(await port.search("q", { count: 0 })).toHaveLength(1);
    expect(requests[2]!.body!.num).toBe(1);
    const api = fakeFetch(() => ({ json: { search_metadata: { status: "Success" }, organic_results: organic } }));
    const apiPort = serp.createSerpApiSearchPort({ apiKey: SERPAPI_KEY, fetchImpl: api.fetchImpl });
    expect(await apiPort.search("q", { count: 99 })).toHaveLength(20);
    expect(api.requests[0]!.url.searchParams.get("num")).toBe("20");
    expect((await apiPort.search("q", { count: 3 })).every((r) => r.url !== "")).toBe(true);
  });

  it("freshness pd, pw, pm and py are sent as tbs qdr values and other values are not sent", async () => {
    const serper = fakeFetch(() => ({ json: { organic: [] } }));
    const api = fakeFetch(() => ({ json: { search_metadata: { status: "Success" } } }));
    const a = serp.createSerperSearchPort({ apiKey: SERPER_KEY, fetchImpl: serper.fetchImpl });
    const b = serp.createSerpApiSearchPort({ apiKey: SERPAPI_KEY, fetchImpl: api.fetchImpl });
    for (const freshness of ["pd", "pw", "pm", "py", "yesterday", "__proto__", ""]) {
      await a.search("q", { freshness });
      await b.search("q", { freshness });
    }
    expect(serper.requests.map((r) => r.body!.tbs)).toEqual(["qdr:d", "qdr:w", "qdr:m", "qdr:y", undefined, undefined, undefined]);
    expect(api.requests.map((r) => r.url.searchParams.get("tbs"))).toEqual(["qdr:d", "qdr:w", "qdr:m", "qdr:y", null, null, null]);
  });

  it("the answer box comes first when includeAnswerBox is true and is left out when false", async () => {
    const box = { title: "Answer", link: "https://example.com/1", snippet: "Direct" };
    const serper = fakeFetch(() => ({ json: { answerBox: box, organic: ORGANIC(3) } }));
    const api = fakeFetch(() => ({ json: { search_metadata: { status: "Success" }, answer_box: { title: "Answer", link: "https://example.com/1", answer: "42" }, organic_results: ORGANIC(3) } }));
    const on = await serp.createSerperSearchPort({ apiKey: SERPER_KEY, fetchImpl: serper.fetchImpl }).search("q");
    expect(on.map((r) => r.url)).toEqual(["https://example.com/1", "https://example.com/0", "https://example.com/2"]);
    expect(on[0]).toMatchObject({ title: "Answer", snippet: "Direct" });
    const off = await serp.createSerperSearchPort({ apiKey: SERPER_KEY, includeAnswerBox: false, fetchImpl: serper.fetchImpl }).search("q");
    expect(off.map((r) => r.url)).toEqual(["https://example.com/0", "https://example.com/1", "https://example.com/2"]);
    const apiOn = await serp.createSerpApiSearchPort({ apiKey: SERPAPI_KEY, fetchImpl: api.fetchImpl }).search("q");
    expect(apiOn[0]).toMatchObject({ title: "Answer", snippet: "42", url: "https://example.com/1" });
    expect(apiOn).toHaveLength(3);
    const apiOff = await serp.createSerpApiSearchPort({ apiKey: SERPAPI_KEY, includeAnswerBox: false, fetchImpl: api.fetchImpl }).search("q");
    expect(apiOff[0]!.url).toBe("https://example.com/0");
    const noLink = fakeFetch(() => ({ json: { answerBox: { title: "No link" }, organic: ORGANIC(1) } }));
    expect(await serp.createSerperSearchPort({ apiKey: SERPER_KEY, fetchImpl: noLink.fetchImpl }).search("q")).toHaveLength(1);
  });

  it("serpapi treats a Success reply without organic_results as no results and an Error status as provider_error", async () => {
    const none = fakeFetch(() => ({ json: { search_metadata: { status: "Success" }, error: "Google hasn't returned any results for this query." } }));
    expect(await serp.createSerpApiSearchPort({ apiKey: SERPAPI_KEY, fetchImpl: none.fetchImpl }).search("q")).toEqual([]);
    const failed = fakeFetch(() => ({ json: { search_metadata: { status: "Error" }, error: "Invalid API key. secret" } }));
    await expect(serp.createSerpApiSearchPort({ apiKey: SERPAPI_KEY, fetchImpl: failed.fetchImpl }).search("q")).rejects.toMatchObject({ code: "provider_error", provider: "serpapi" });
    const bare = fakeFetch(() => ({ json: { error: "Invalid API key." } }));
    await expect(serp.createSerpApiSearchPort({ apiKey: SERPAPI_KEY, fetchImpl: bare.fetchImpl }).search("q")).rejects.toMatchObject({ code: "provider_error" });
  });

  it("an HTTP 429 or 503 keeps HTTP and the status in the message so web_search retries it", async () => {
    for (const status of [429, 503]) {
      const { fetchImpl } = fakeFetch(() => ({ status, json: { error: "slow down" } }));
      const serper = await serp.createSerperSearchPort({ apiKey: SERPER_KEY, fetchImpl }).search("q").catch((e: unknown) => e) as Error;
      expect(serper.message).toBe(`Serper search HTTP ${status}`);
      expect(serper).toMatchObject({ name: "SerpSearchError", code: "http_status", provider: "serper", status });
      const api = await serp.createSerpApiSearchPort({ apiKey: SERPAPI_KEY, fetchImpl }).search("q").catch((e: unknown) => e) as Error;
      expect(api.message).toBe(`SerpApi search HTTP ${status}`);
      expect(api.message).toMatch(/\bHTTP (?:429|5\d\d)\b/);
    }
  });

  it("an over-cap reply fails with too_large and a non-list result slot fails with malformed_reply", async () => {
    const big = fakeFetch(() => ({ text: `{"organic":[],"pad":"${"x".repeat(2_000_001)}"}` }));
    await expect(serp.createSerperSearchPort({ apiKey: SERPER_KEY, fetchImpl: big.fetchImpl }).search("q")).rejects.toMatchObject({ code: "too_large" });
    const slot = fakeFetch(() => ({ json: { organic: "rate limited" } }));
    await expect(serp.createSerperSearchPort({ apiKey: SERPER_KEY, fetchImpl: slot.fetchImpl }).search("q")).rejects.toMatchObject({ code: "malformed_reply" });
    const apiSlot = fakeFetch(() => ({ json: { search_metadata: { status: "Success" }, organic_results: { a: 1 } } }));
    await expect(serp.createSerpApiSearchPort({ apiKey: SERPAPI_KEY, fetchImpl: apiSlot.fetchImpl }).search("q")).rejects.toMatchObject({ code: "malformed_reply" });
    const html = fakeFetch(() => ({ text: "<html>gateway</html>" }));
    await expect(serp.createSerperSearchPort({ apiKey: SERPER_KEY, fetchImpl: html.fetchImpl }).search("q")).rejects.toMatchObject({ code: "malformed_reply" });
    const entries = fakeFetch(() => ({ json: { organic: ["junk", 7, null, ...ORGANIC(1)] } }));
    expect(await serp.createSerperSearchPort({ apiKey: SERPER_KEY, fetchImpl: entries.fetchImpl }).search("q")).toHaveLength(1);
  });

  it("errors carry code, provider and status only, never the key, the query or the reply text", async () => {
    const leaky = fakeFetch(() => ({ status: 400, text: `bad key ${SERPER_KEY} for secret-query` }));
    const thrown = fakeFetch(() => { throw new Error(`connect failed https://serpapi.com/search.json?api_key=${SERPAPI_KEY}&q=secret-query`); });
    const cases: Array<Promise<unknown>> = [
      serp.createSerperSearchPort({ apiKey: SERPER_KEY, fetchImpl: leaky.fetchImpl }).search("secret-query"),
      serp.createSerpApiSearchPort({ apiKey: SERPAPI_KEY, fetchImpl: thrown.fetchImpl }).search("secret-query"),
      serp.createSerperSearchPort({ apiKey: SERPER_KEY, fetchImpl: fakeFetch(() => ({ text: `not json ${SERPER_KEY}` })).fetchImpl }).search("secret-query")
    ];
    for (const attempt of cases) {
      const error = await attempt.catch((e: unknown) => e) as SerpModule.SerpSearchError;
      expect(error).toBeInstanceOf(serp.SerpSearchError);
      for (const leak of [SERPER_KEY, SERPAPI_KEY, "secret-query", "bad key", "connect failed"]) expect(error.message).not.toContain(leak);
      expect(JSON.stringify(Object.entries(error))).not.toContain("secret");
    }
    const error = await cases[0]!.catch((e: unknown) => e) as SerpModule.SerpSearchError;
    expect(error).toMatchObject({ code: "http_status", provider: "serper", status: 400 });
    expect(await (cases[1] as Promise<unknown>).catch((e: unknown) => e)).toMatchObject({ code: "provider_error", provider: "serpapi" });
  });

  it("a blank apiKey, a non-boolean includeAnswerBox or a query over 2,048 characters throws before any request", async () => {
    const { fetchImpl, requests } = fakeFetch();
    for (const make of [serp.createSerperSearchPort, serp.createSerpApiSearchPort]) {
      for (const apiKey of ["", "   ", "k".repeat(513), 7, undefined]) {
        expect(() => make({ apiKey } as never)).toThrow(expect.objectContaining({ code: "invalid_option" }));
      }
      for (const bad of [{ gl: "" }, { hl: "x".repeat(129) }, { location: 4 }, { timeoutMs: 0 }, { timeoutMs: 120_001 }, { timeoutMs: 1.5 }]) {
        expect(() => make({ apiKey: "k", fetchImpl, ...bad } as never)).toThrow(expect.objectContaining({ code: "invalid_option" }));
      }
      expect(() => make({ apiKey: "k", fetchImpl, timeoutMs: 120_000 })).not.toThrow();
      const port = make({ apiKey: "k", fetchImpl });
      await expect(port.search("x".repeat(2049))).rejects.toMatchObject({ code: "invalid_query" });
      await expect(port.search("   ")).rejects.toMatchObject({ code: "invalid_query" });
      await expect(port.search("")).rejects.toMatchObject({ code: "invalid_query" });
    }
    expect(requests).toHaveLength(0);
  });

  it("includeAnswerBox other than true or false throws a TypeError naming the factory and not the value", () => {
    const { fetchImpl, requests } = fakeFetch();
    const factories = [
      [serp.createSerperSearchPort, "createSerperSearchPort"],
      [serp.createSerpApiSearchPort, "createSerpApiSearchPort"]
    ] as const;
    for (const [make, name] of factories) {
      for (const includeAnswerBox of ["false", 0, null, 1, "yes"]) {
        let thrown: unknown;
        try {
          make({ apiKey: "k", includeAnswerBox, fetchImpl } as never);
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(TypeError);
        expect((thrown as Error).message).toBe(`${name}: includeAnswerBox must be true or false.`);
      }
      expect(() => make({ apiKey: "k", includeAnswerBox: true, fetchImpl })).not.toThrow();
      expect(() => make({ apiKey: "k", includeAnswerBox: false, fetchImpl })).not.toThrow();
      expect(() => make({ apiKey: "k", fetchImpl })).not.toThrow();
    }
    expect(requests).toHaveLength(0);
  });

  it("ignores options inherited from an Object.create base", async () => {
    const { fetchImpl, requests } = fakeFetch();
    const base = { apiKey: SERPER_KEY, includeAnswerBox: false, gl: "us", fetchImpl };
    expect(() => serp.createSerperSearchPort(Object.create(base) as never)).toThrow(expect.objectContaining({ code: "invalid_option" }));
    const port = serp.createSerperSearchPort(Object.assign(Object.create({ gl: "de", includeAnswerBox: "nope", location: "x" }) as object, { apiKey: SERPER_KEY, fetchImpl }) as never);
    await port.search("q");
    expect(requests[0]!.body).toEqual({ q: "q", num: 5 });
  });
});

describe("the registry", () => {
  it("SERPER_API_KEY or SERPAPI_API_KEY alone selects its provider and earlier keys still win", () => {
    expect(SEARCH_PROVIDERS.map((p) => p.id).slice(-4)).toEqual(["serper", "serpapi", "context", "duckduckgo"]);
    const serper = resolveSearchProvider({ env: { SERPER_API_KEY: SERPER_KEY } });
    expect(serper.providerId).toBe("serper");
    expect(serper.port?.id).toBe("serper-search");
    const viaOmega = resolveSearchProvider({ env: { OMEGA_SERPAPI_API_KEY: SERPAPI_KEY } });
    expect(viaOmega.providerId).toBe("serpapi");
    expect(viaOmega.port?.id).toBe("serpapi-search");
    expect(firstKeyedSearchProvider({ SERPAPI_API_KEY: SERPAPI_KEY })).toMatchObject({ envVar: "SERPAPI_API_KEY" });
    expect(firstKeyedSearchProvider({ SERPER_API_KEY: SERPER_KEY, SERPAPI_API_KEY: SERPAPI_KEY })?.provider.id).toBe("serper");
    expect(firstKeyedSearchProvider({ SERPER_API_KEY: SERPER_KEY, PERPLEXITY_API_KEY: "k" })?.provider.id).toBe("perplexity");
    expect(firstKeyedSearchProvider({ SERPER_API_KEY: SERPER_KEY, TAVILY_API_KEY: "k" })?.provider.id).toBe("tavily");
    expect(firstKeyedSearchProvider({ SERPAPI_API_KEY: SERPAPI_KEY, BRAVE_API_KEY: "k" })?.provider.id).toBe("brave");
  });

  it("a key over 512 characters falls back instead of throwing while the tool is built", () => {
    const long = "k".repeat(513);
    for (const name of ["SERPER_API_KEY", "SERPAPI_API_KEY"]) {
      const env = { [name]: long };
      expect(() => firstKeyedSearchProvider(env)).not.toThrow();
      expect(firstKeyedSearchProvider(env)).toBeUndefined();
      const auto = resolveSearchProvider({ env });
      expect(auto.providerId).toBe("duckduckgo");
      expect(auto.fallback).toBe(true);
    }
    for (const id of ["serper", "serpapi"]) {
      const named = resolveSearchProvider({ env: { OMEGA_SEARCH_PROVIDER: id, SERPER_API_KEY: long, SERPAPI_API_KEY: long } });
      expect(named.providerId).toBe("duckduckgo");
      expect(named.fallback).toBe(true);
      expect(named.requested).toBe(true);
    }
    expect(() => createDefaultWebSearchTool({ env: { SERPER_API_KEY: long, SERPAPI_API_KEY: long } })).not.toThrow();
  });
});
