import { describe, expect, it } from "vitest";
import { probeLocalModelMemory } from "./local-model-memory.js";

function ollamaFixture(
  options: { readonly contextLength?: number; readonly spill?: boolean } = {},
): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/show")) {
      return new Response(
        JSON.stringify({
          size_bytes: 5 * 1024 ** 3,
          model_info: {
            "llama.context_length": options.contextLength ?? 32_768,
            "llama.block_count": 32,
            "llama.embedding_length": 4_096,
            "llama.attention.head_count": 32,
            "llama.attention.head_count_kv": 8,
          },
          details: { quantization_level: "Q4_K_M" },
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/api/ps")) {
      const size = 5 * 1024 ** 3;
      return new Response(
        JSON.stringify({
          models: [{ model: "qwen3:8b", size, size_vram: options.spill ? size / 2 : size }],
        }),
        { status: 200 },
      );
    }
    throw new Error(`unexpected URL: ${url}`);
  }) as typeof fetch;
}

describe("probeLocalModelMemory", () => {
  it("warns before a context larger than the local model's advertised window", async () => {
    const result = await probeLocalModelMemory({
      vendor: "ollama",
      model: "qwen3:8b",
      contextTokens: 128_000,
      fetch: ollamaFixture(),
    });

    expect(result.modelContextTokens).toBe(32_768);
    expect(result.kvCacheBytes).toBeGreaterThan(0);
    expect(result.suggestedContextTokens).toBe(32_768);
    expect(result.warning).toContain("may not fit in GPU memory");
    expect(result.warning).toContain("Try 32k tokens");
  });

  it("warns when Ollama reports the model spilling from GPU to CPU", async () => {
    const result = await probeLocalModelMemory({
      vendor: "ollama",
      model: "qwen3:8b",
      contextTokens: 16_384,
      fetch: ollamaFixture({ spill: true }),
    });

    expect(result.warning).toContain("already spilling this model to CPU");
  });

  it("stays advisory when the requested context fits and the model is fully resident", async () => {
    const result = await probeLocalModelMemory({
      vendor: "ollama",
      model: "qwen3:8b",
      contextTokens: 16_384,
      fetch: ollamaFixture(),
    });

    expect(result.warning).toBeUndefined();
  });
});
