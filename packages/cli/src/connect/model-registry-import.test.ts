import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  detectImportFormat,
  IMPORT_MAX_BYTES,
  mapImport,
  mapLiteLLM,
  mapModelsDev,
  mapOpenAIModels,
  mapOpenRouterModels,
  readImportSource,
} from "./model-registry-import.js";
import { validateModelRegistryOverlay } from "./model-registry-overlay.js";

const FIXTURES = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "__fixtures__",
  "model-registry",
);
const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(path.join(FIXTURES, name), "utf8")) as unknown;

function okModels(result: ReturnType<typeof mapImport>) {
  if (!result.ok) throw new Error(result.error);
  // Every mapper's output is a valid overlay.
  expect(validateModelRegistryOverlay({ models: result.models }).ok).toBe(true);
  return result;
}

describe("format detection", () => {
  it("tells the four formats apart", () => {
    expect(detectImportFormat(fixture("openai-v1-models.json"))).toBe("openai");
    expect(detectImportFormat(fixture("vllm-v1-models.json"))).toBe("openai");
    expect(detectImportFormat(fixture("openrouter-models.json"))).toBe("openrouter");
    expect(detectImportFormat(fixture("models-dev-api.json"))).toBe("models-dev");
    expect(detectImportFormat(fixture("litellm-prices.json"))).toBe("litellm");
    expect(detectImportFormat([1, 2])).toBeUndefined();
  });
});

describe("OpenAI /v1/models", () => {
  it("files every id under the named provider, with no price (unknown, not free)", () => {
    const result = okModels(
      mapOpenAIModels(fixture("openai-v1-models.json"), { provider: "my-proxy" }),
    );
    expect(result.models.map((m) => m.id)).toEqual([
      "gpt-4o-mini",
      "gpt-5.4-nano",
      "text-embedding-3-small",
    ]);
    expect(result.models.every((m) => m.provider === "my-proxy" && m.pricing === undefined)).toBe(
      true,
    );
  });

  it("maps vLLM's max_model_len to the context window", () => {
    const result = okModels(
      mapOpenAIModels(fixture("vllm-v1-models.json"), { provider: "my-vllm" }),
    );
    expect(result.models).toEqual([
      { id: "meta-llama/Llama-3.3-70B-Instruct", provider: "my-vllm", contextWindow: 131072 },
    ]);
  });

  it("needs a provider", () => {
    expect(mapOpenAIModels(fixture("openai-v1-models.json"), {}).ok).toBe(false);
  });
});

describe("OpenRouter /api/v1/models", () => {
  it("scales per-token string prices to USD per 1M and maps limits and capabilities", () => {
    const result = okModels(mapOpenRouterModels(fixture("openrouter-models.json"), {}));
    const byId = new Map(result.models.map((m) => [m.id, m]));
    expect(result.provider).toBe("openrouter");
    expect(byId.get("openai/gpt-4o-mini")).toMatchObject({
      provider: "openrouter",
      contextWindow: 128000,
      maxOutputTokens: 16384,
      pricing: { input: 0.15, output: 0.6 },
    });
    expect(byId.get("meta-llama/llama-3.3-70b-instruct")?.pricing).toEqual({
      input: 0.59,
      output: 0.79,
    });
    const deepseek = byId.get("deepseek/deepseek-v4.1-flash-1214");
    expect(deepseek).toMatchObject({
      contextWindow: 1048576,
      pricing: { input: 0.018, output: 0.3 },
      defaultEffort: "high",
    });
    expect(deepseek?.capabilities).toMatchObject({
      tools: true,
      vision: true,
      reasoning: ["none", "low", "high", "max"],
    });
  });

  it("leaves a routed price (-1) unknown instead of free", () => {
    const result = okModels(
      mapOpenRouterModels(fixture("openrouter-models.json"), { only: ["openrouter/*"] }),
    );
    expect(result.models).toHaveLength(1);
    expect(result.models[0]?.pricing).toBeUndefined();
  });
});

describe("models.dev", () => {
  it("needs a source provider for the whole catalog and maps one provider's models", () => {
    const whole = mapModelsDev(fixture("models-dev-api.json"), {});
    expect(whole.ok).toBe(false);
    if (!whole.ok) expect(whole.error).toContain("--source-provider");
    const result = okModels(
      mapModelsDev(fixture("models-dev-api.json"), { sourceProvider: "openai" }),
    );
    const byId = new Map(result.models.map((m) => [m.id, m]));
    expect(result.provider).toBe("openai");
    expect(byId.get("gpt-4o-mini")).toMatchObject({
      contextWindow: 128000,
      maxOutputTokens: 16384,
      pricing: { input: 0.15, output: 0.6 },
      capabilities: { tools: true, vision: true, reasoning: false, fast: { tier: "priority" } },
    });
    expect(byId.get("gpt-5.4-nano")?.capabilities?.reasoning).toEqual([
      "none",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
  });

  it("skips non-chat models", () => {
    const result = okModels(
      mapModelsDev(fixture("models-dev-api.json"), { sourceProvider: "groq" }),
    );
    expect(result.models.map((m) => m.id)).toEqual(["llama-3.3-70b-versatile"]);
    expect(result.skipped).toEqual([{ id: "whisper-large-v3", reason: "transcription model" }]);
  });
});

describe("LiteLLM model_prices_and_context_window.json", () => {
  it("takes one provider's chat models, scales per-token prices and maps limits", () => {
    const result = okModels(
      mapLiteLLM(fixture("litellm-prices.json"), { sourceProvider: "openai" }),
    );
    expect(result.models).toEqual([
      expect.objectContaining({
        id: "gpt-4o-mini",
        provider: "openai",
        contextWindow: 128000,
        maxOutputTokens: 16384,
        pricing: { input: 0.15, output: 0.6 },
        capabilities: expect.objectContaining({ tools: true, vision: true }),
      }),
    ]);
    expect(result.skipped).toEqual([{ id: "text-embedding-3-small", reason: "embedding model" }]);
    const anthropic = okModels(
      mapLiteLLM(fixture("litellm-prices.json"), { sourceProvider: "anthropic" }),
    );
    expect(anthropic.models[0]).toMatchObject({
      id: "claude-sonnet-4-5",
      contextWindow: 200000,
      maxOutputTokens: 64000,
      pricing: { input: 3, output: 15 },
    });
  });

  it("asks which provider when none is named", () => {
    const result = mapLiteLLM(fixture("litellm-prices.json"), {});
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("anthropic, openai");
  });
});

describe("reading a source", () => {
  const jsonResponse = (body: unknown, init: ResponseInit = {}) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
      ...init,
    });

  it("fetches https and sends no credentials", async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      seen.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
      return jsonResponse({ data: [{ id: "m" }] });
    }) as typeof fetch;
    const read = await readImportSource("https://catalog.example.com/models.json", {
      fetch: fetchImpl,
    });
    expect(read).toEqual({
      ok: true,
      body: { data: [{ id: "m" }] },
      from: "https://catalog.example.com/models.json",
    });
    expect(Object.keys(seen[0]!.headers).map((h) => h.toLowerCase())).toEqual(["accept"]);
  });

  it("refuses plain http, and a redirect to http", async () => {
    const never = (async () => {
      throw new Error("must not fetch");
    }) as typeof fetch;
    expect(
      await readImportSource("http://catalog.example.com/models.json", { fetch: never }),
    ).toMatchObject({ ok: false, error: expect.stringContaining("https://") });
    const redirecting = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: "http://catalog.example.com/x.json" },
      })) as typeof fetch;
    expect(
      await readImportSource("https://catalog.example.com/models.json", { fetch: redirecting }),
    ).toMatchObject({ ok: false, error: expect.stringContaining("redirect") });
  });

  it("allows http to loopback only when asked (discover of a local server)", async () => {
    const fetchImpl = (async () => jsonResponse({ data: [] })) as typeof fetch;
    expect(
      (await readImportSource("http://127.0.0.1:8000/v1/models", { fetch: fetchImpl })).ok,
    ).toBe(false);
    expect(
      (
        await readImportSource("http://127.0.0.1:8000/v1/models", {
          fetch: fetchImpl,
          allowLoopbackHttp: true,
        })
      ).ok,
    ).toBe(true);
  });

  it("refuses a body over the size cap and a non-JSON body", async () => {
    const big = (async () =>
      new Response("x", {
        status: 200,
        headers: { "content-length": String(IMPORT_MAX_BYTES + 1) },
      })) as typeof fetch;
    expect(
      await readImportSource("https://catalog.example.com/big.json", { fetch: big }),
    ).toMatchObject({ ok: false, error: expect.stringContaining("MB") });
    const html = (async () => new Response("<html>", { status: 200 })) as typeof fetch;
    expect(await readImportSource("https://catalog.example.com/page", { fetch: html })).toEqual({
      ok: false,
      error: "the source is not JSON",
    });
  });

  it("reads a local file", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-import-"));
    try {
      const file = path.join(dir, "models.json");
      writeFileSync(file, JSON.stringify({ data: [{ id: "a" }] }));
      expect(await readImportSource(file)).toMatchObject({
        ok: true,
        body: { data: [{ id: "a" }] },
      });
      expect(await readImportSource(path.join(dir, "missing.json"))).toMatchObject({ ok: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
