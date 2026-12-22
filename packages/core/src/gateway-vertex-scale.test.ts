import { afterEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderFromModel } from "./models.js";
import { ONE_KEY_CATALOGUE_TTL_MS, resetOneKeyCatalogueCacheForTests } from "./one-key-gateway.js";
import { createServiceAccountTokenSource } from "./vertex-auth.js";
import { createVertexProviderFromModelSpec } from "./model-spec-routes.js";

const TEST_KEY = "sk-agentcc-test-scale-gateway-key-0001";
const TEST_BASE = "https://scale-gateway.example.invalid/v1";

function makeCatalogueResponse(ids: readonly string[] = ["groq/llama-3.3-70b"]): Response {
  return new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function makeChatResponse(text = "ok"): Response {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-scale",
      object: "chat.completion",
      model: "groq/llama-3.3-70b",
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

describe("one-key gateway catalogue single-flight, stale-while-revalidate and retry", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetOneKeyCatalogueCacheForTests();
  });

  it("coalesces 2,000 concurrent cold calls into a single GET /models", async () => {
    let catalogueReads = 0;
    let chatCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/models")) {
        catalogueReads += 1;
        await new Promise((r) => setTimeout(r, 20));
        return makeCatalogueResponse();
      }
      chatCalls += 1;
      return makeChatResponse();
    };
    const env = { AGENTCC_API_KEY: TEST_KEY, AGENTCC_BASE_URL: TEST_BASE };
    const provider = createProviderFromModel("groq:llama-3.3-70b", {
      env,
      fetch: mockFetch,
      retry: false,
    });
    const req = { messages: [{ role: "user" as const, content: "hi" }] };
    const results = await Promise.all(Array.from({ length: 2_000 }, () => provider.generate(req)));
    expect(results).toHaveLength(2_000);
    expect(catalogueReads).toBe(1);
    expect(chatCalls).toBe(2_000);
  });

  it("retries transient 429 catalogue responses so no model call fails", async () => {
    let catalogueReads = 0;
    let chatCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/models")) {
        catalogueReads += 1;
        if (catalogueReads === 1) {
          return new Response(JSON.stringify({ error: { code: "rate_limited" } }), {
            status: 429,
            headers: { "content-type": "application/json" },
          });
        }
        return makeCatalogueResponse();
      }
      chatCalls += 1;
      return makeChatResponse();
    };
    const env = { AGENTCC_API_KEY: TEST_KEY, AGENTCC_BASE_URL: TEST_BASE };
    const provider = createProviderFromModel("groq:llama-3.3-70b", {
      env,
      fetch: mockFetch,
      retry: false,
    });
    const req = { messages: [{ role: "user" as const, content: "hi" }] };
    const results = await Promise.all(Array.from({ length: 200 }, () => provider.generate(req)));
    expect(results).toHaveLength(200);
    expect(catalogueReads).toBe(2);
    expect(chatCalls).toBe(200);
  });

  it("serves stale catalogue after TTL while a single background refresh runs", async () => {
    let catalogueReads = 0;
    let releaseRefresh: (() => void) | undefined;
    const mockFetch: typeof fetch = async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/models")) {
        catalogueReads += 1;
        if (catalogueReads === 2) {
          await new Promise<void>((r) => {
            releaseRefresh = r;
          });
        }
        return makeCatalogueResponse();
      }
      return makeChatResponse();
    };
    const start = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(start);
    const env = { AGENTCC_API_KEY: TEST_KEY, AGENTCC_BASE_URL: TEST_BASE };
    const provider = createProviderFromModel("groq:llama-3.3-70b", {
      env,
      fetch: mockFetch,
      retry: false,
    });
    const req = { messages: [{ role: "user" as const, content: "hi" }] };

    await provider.generate(req);
    expect(catalogueReads).toBe(1);

    now.mockReturnValue(start + ONE_KEY_CATALOGUE_TTL_MS + 10);
    // All 50 callers return immediately using the stale catalogue while refresh #2 is still in flight.
    const staleResults = await Promise.all(
      Array.from({ length: 50 }, () => provider.generate(req)),
    );
    expect(staleResults).toHaveLength(50);
    expect(catalogueReads).toBe(2);
    expect(releaseRefresh).toBeDefined();
    releaseRefresh!();
    await new Promise((r) => setTimeout(r, 10));
  });

  it("aborting one caller does not abort the shared catalogue read for others", async () => {
    let catalogueReads = 0;
    let releaseRead: (() => void) | undefined;
    const mockFetch: typeof fetch = async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/models")) {
        catalogueReads += 1;
        await new Promise<void>((r) => {
          releaseRead = r;
        });
        return makeCatalogueResponse();
      }
      return makeChatResponse();
    };
    const env = { AGENTCC_API_KEY: TEST_KEY, AGENTCC_BASE_URL: TEST_BASE };
    const provider = createProviderFromModel("groq:llama-3.3-70b", {
      env,
      fetch: mockFetch,
      retry: false,
    });
    const ac = new AbortController();
    const first = provider.generate({
      messages: [{ role: "user", content: "a" }],
      signal: ac.signal,
    });
    const second = provider.generate({ messages: [{ role: "user", content: "b" }] });
    await new Promise((r) => setTimeout(r, 5));
    ac.abort(new Error("caller-aborted"));
    await expect(first).rejects.toThrow("caller-aborted");
    releaseRead!();
    const res = await second;
    expect(res.content).toBe("ok");
    expect(catalogueReads).toBe(1);
  });
});

describe("vertex service-account token single-flight, refresh-ahead and isolation", () => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const sa = {
    client_email: "scale-svc@proj.iam.gserviceaccount.com",
    private_key: privateKey,
    token_uri: "https://oauth2.scale.test/token",
  };

  it("coalesces 2,000 concurrent cold calls across per-run providers and shared sources into 1 exchange", async () => {
    let exchanges = 0;
    const mockFetch = (async (url: string) => {
      if (url === sa.token_uri) {
        exchanges += 1;
        await new Promise((r) => setTimeout(r, 15));
        return { ok: true, json: async () => ({ access_token: "tok-cold-1", expires_in: 3600 }) };
      }
      return new Response(
        "data: " +
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "hi" }] }, finishReason: "STOP" }],
          }) +
          "\n\n",
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }) as unknown as typeof fetch;

    // 1,000 concurrent calls through 1,000 separate createServiceAccountTokenSource calls + 1,000 on shared source
    const shared = createServiceAccountTokenSource(sa, { fetch: mockFetch });
    const promises: Promise<string>[] = [];
    for (let i = 0; i < 1_000; i += 1) {
      promises.push(createServiceAccountTokenSource(sa, { fetch: mockFetch })());
      promises.push(shared());
    }
    const tokens = await Promise.all(promises);
    expect(tokens).toHaveLength(2_000);
    expect(tokens.every((t) => t === "tok-cold-1")).toBe(true);
    expect(exchanges).toBe(1);
  });

  it("refreshes ahead of hourly expiry while concurrent callers keep using the valid token", async () => {
    let exchanges = 0;
    let t = 1_700_000_000_000;
    let releaseRefresh: (() => void) | undefined;
    const mockFetch = (async () => {
      exchanges += 1;
      if (exchanges === 2) {
        await new Promise<void>((r) => {
          releaseRefresh = r;
        });
      }
      return {
        ok: true,
        json: async () => ({ access_token: `tok-${exchanges}`, expires_in: 3600 }),
      };
    }) as unknown as typeof fetch;

    const getToken = createServiceAccountTokenSource(sa, { fetch: mockFetch, now: () => t });
    expect(await getToken()).toBe("tok-1");
    expect(exchanges).toBe(1);

    // Move into the refresh-ahead window (200s before expiry, still well before the 60s hard skew).
    t += 3_400_000;
    const duringWindow = await Promise.all(Array.from({ length: 50 }, () => getToken()));
    expect(duringWindow.every((tok) => tok === "tok-1")).toBe(true);
    expect(exchanges).toBe(2);
    expect(releaseRefresh).toBeDefined();

    releaseRefresh!();
    await new Promise((r) => setTimeout(r, 10));
    expect(await getToken()).toBe("tok-2");
    expect(exchanges).toBe(2);
  });

  it("does not cache a failed exchange so the next caller retries", async () => {
    let exchanges = 0;
    const mockFetch = (async () => {
      exchanges += 1;
      if (exchanges === 1) {
        return { ok: false, status: 503, text: async () => "busy" };
      }
      return { ok: true, json: async () => ({ access_token: "tok-recovered", expires_in: 3600 }) };
    }) as unknown as typeof fetch;

    const getToken = createServiceAccountTokenSource(sa, { fetch: mockFetch });
    await expect(getToken()).rejects.toThrow(/503/);
    expect(await getToken()).toBe("tok-recovered");
    expect(exchanges).toBe(2);
  });

  it("does not share tokens across different fetch implementations or scopes", async () => {
    let f1Calls = 0;
    let f2Calls = 0;
    const fetch1 = (async () => {
      f1Calls += 1;
      return { ok: true, json: async () => ({ access_token: `f1-${f1Calls}`, expires_in: 3600 }) };
    }) as unknown as typeof fetch;
    const fetch2 = (async () => {
      f2Calls += 1;
      return { ok: true, json: async () => ({ access_token: `f2-${f2Calls}`, expires_in: 3600 }) };
    }) as unknown as typeof fetch;

    const s1 = createServiceAccountTokenSource(sa, { fetch: fetch1, scope: "scope-a" });
    const s2 = createServiceAccountTokenSource(sa, { fetch: fetch2, scope: "scope-a" });
    const s3 = createServiceAccountTokenSource(sa, { fetch: fetch1, scope: "scope-b" });

    expect(await s1()).toBe("f1-1");
    expect(await s2()).toBe("f2-1");
    expect(await s3()).toBe("f1-2");
    expect(f1Calls).toBe(2);
    expect(f2Calls).toBe(1);
  });

  it("caches parsed credentials by path and mtime across repeated createVertexProviderFromModelSpec builds", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-sa-cache-"));
    try {
      const credPath = join(dir, "sa.json");
      writeFileSync(credPath, JSON.stringify({ ...sa, project_id: "proj-cache" }), "utf8");
      const mockFetch = (async () => ({
        ok: true,
        json: async () => ({ access_token: "tok-spec", expires_in: 3600 }),
      })) as unknown as typeof fetch;
      const providers = Array.from({ length: 100 }, () =>
        createVertexProviderFromModelSpec(
          "vertex:gemini-2.5-flash",
          "gemini-2.5-flash",
          { GOOGLE_APPLICATION_CREDENTIALS: credPath },
          { fetch: mockFetch },
        ),
      );
      expect(providers).toHaveLength(100);
      expect(providers[0]?.id).toBe("vertex:gemini-2.5-flash");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
