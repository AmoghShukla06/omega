import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createVertexProviderFromModelSpec } from "./model-spec-routes.js";
import { createServiceAccountTokenSource, createVertexGeminiProvider } from "./vertex-auth.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";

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
        `data: ${JSON.stringify({
          candidates: [{ content: { parts: [{ text: "hi" }] }, finishReason: "STOP" }],
        })}\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }) as unknown as typeof fetch;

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

  it("shares a cached token across Vertex Gemini streaming and OpenAI-compatible providers", async () => {
    let exchanges = 0;
    const mockFetch = (async (url: string | URL | Request) => {
      const target = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
      if (target === sa.token_uri) {
        exchanges += 1;
        return Response.json({ access_token: "tok-shared-providers", expires_in: 3600 });
      }
      if (target.includes(":generateContent")) {
        return Response.json({
          candidates: [{ content: { parts: [{ text: "native-ok" }] }, finishReason: "STOP" }],
        });
      }
      return Response.json({
        choices: [
          { index: 0, message: { role: "assistant", content: "compat-ok" }, finish_reason: "stop" },
        ],
      });
    }) as unknown as typeof fetch;

    const streamProvider = createVertexGeminiStreamingProvider({
      project: "proj-shared",
      location: "global",
      model: "gemini-2.5-flash",
      serviceAccount: sa,
      fetch: mockFetch,
    });
    const compatProvider = createVertexGeminiProvider({
      project: "proj-shared",
      location: "global",
      model: "gemini-2.5-flash",
      serviceAccount: sa,
      fetch: mockFetch,
    });

    const [a, b] = await Promise.all([
      streamProvider.generate({
        agent: { id: "a", name: "A", instructions: "x", model: streamProvider.id },
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        modalities: ["text"],
      }),
      compatProvider.generate({
        agent: { id: "b", name: "B", instructions: "x", model: compatProvider.id },
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        modalities: ["text"],
      }),
    ]);

    expect(a.content).toBe("native-ok");
    expect(b.content).toBe("compat-ok");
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
