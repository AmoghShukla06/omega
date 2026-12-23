import { describe, expect, it } from "vitest";
import {
  customProvidersPath,
  normalizeCustomProvider,
  loadCustomProviders,
  customProviderOptions,
  customProviderDefaultModel,
  detectAllProviderOptions,
  resolveCustomProviderBackend
} from "./custom-providers.js";
import { CONNECT_VENDORS } from "../connect/backend.js";

const RESERVED = new Set(["anthropic", "openai", "google"]);

const valid = {
  id: "local-llama",
  label: "Local Llama",
  kind: "openai-compatible",
  baseUrl: "http://127.0.0.1:1234/v1",
  apiKeyEnv: "LOCAL_LLAMA_KEY",
  defaultModel: "llama-3.1-70b",
  models: ["llama-3.1-70b", "mixtral-8x7b"]
};

describe("customProvidersPath", () => {
  it("honors $OMEGA_PROVIDERS_FILE", () => {
    expect(customProvidersPath({ OMEGA_PROVIDERS_FILE: "/tmp/p.json" })).toBe("/tmp/p.json");
  });
  it("falls back to ~/.omega/providers.json (via $OMEGA_HOME)", () => {
    expect(customProvidersPath({ OMEGA_HOME: "/custom/home" })).toBe("/custom/home/providers.json");
  });
});

describe("normalizeCustomProvider", () => {
  it("accepts a well-formed openai-compatible provider", () => {
    const def = normalizeCustomProvider(valid, RESERVED);
    expect(def).not.toBeNull();
    expect(def!.id).toBe("local-llama");
    expect(def!.kind).toBe("openai-compatible");
    expect(def!.models).toEqual(["llama-3.1-70b", "mixtral-8x7b"]);
  });

  it("defaults models to [defaultModel] and label to id", () => {
    const def = normalizeCustomProvider({ id: "x", kind: "anthropic", apiKeyEnv: "X_KEY", defaultModel: "m" }, RESERVED);
    expect(def!.models).toEqual(["m"]);
    expect(def!.label).toBe("x");
  });

  it("keeps endpoint capability overrides", () => {
    const def = normalizeCustomProvider({
      ...valid,
      capabilities: {
        temperature: false,
        tokenParameter: "max_completion_tokens",
        toolChoice: false,
        strictTools: true,
        reasoningField: "reasoning_effort",
      },
    }, RESERVED);
    expect(def?.capabilities).toEqual({
      temperature: false,
      tokenParameter: "max_completion_tokens",
      toolChoice: false,
      strictTools: true,
      reasoningField: "reasoning_effort",
    });
    expect(normalizeCustomProvider({ ...valid, capabilities: { tokenParameter: "max_tokensish" } }, RESERVED)).toBeNull();
  });

  it("rejects an id colliding with a built-in vendor", () => {
    expect(normalizeCustomProvider({ ...valid, id: "openai" }, RESERVED)).toBeNull();
  });

  it("rejects an unknown transport kind", () => {
    expect(normalizeCustomProvider({ ...valid, kind: "telepathy" }, RESERVED)).toBeNull();
  });

  it("rejects an openai-compatible provider with no baseUrl (no default endpoint)", () => {
    const { baseUrl, ...noUrl } = valid;
    expect(normalizeCustomProvider(noUrl, RESERVED)).toBeNull();
  });

  it("allows an anthropic provider without baseUrl", () => {
    const def = normalizeCustomProvider({ id: "claude-proxy", kind: "anthropic", apiKeyEnv: "K", defaultModel: "claude" }, RESERVED);
    expect(def).not.toBeNull();
    expect(def!.baseUrl).toBeUndefined();
  });

  it("rejects entries missing apiKeyEnv or defaultModel, or non-objects", () => {
    expect(normalizeCustomProvider({ ...valid, apiKeyEnv: "" }, RESERVED)).toBeNull();
    expect(normalizeCustomProvider({ ...valid, defaultModel: "" }, RESERVED)).toBeNull();
    expect(normalizeCustomProvider("nope", RESERVED)).toBeNull();
    expect(normalizeCustomProvider(null, RESERVED)).toBeNull();
  });
});

describe("loadCustomProviders (fail-soft)", () => {
  const read = (json: string) => () => json;

  it("loads valid providers and drops invalid ones", () => {
    const file = JSON.stringify({ providers: [valid, { id: "", kind: "openai-compatible" }, { ...valid, id: "anthropic" }] });
    const out = loadCustomProviders({}, read(file));
    expect(out.map((p) => p.id)).toEqual(["local-llama"]);
  });

  it("dedupes by id (first wins)", () => {
    const file = JSON.stringify({ providers: [valid, { ...valid, label: "Dupe" }] });
    const out = loadCustomProviders({}, read(file));
    expect(out).toHaveLength(1);
    expect(out[0]!.label).toBe("Local Llama");
  });

  it("returns [] on a missing file, bad JSON, or non-array providers", () => {
    expect(loadCustomProviders({}, () => { throw new Error("ENOENT"); })).toEqual([]);
    expect(loadCustomProviders({}, read("{not json"))).toEqual([]);
    expect(loadCustomProviders({}, read(JSON.stringify({ providers: "nope" })))).toEqual([]);
    expect(loadCustomProviders({}, read(JSON.stringify({})))).toEqual([]);
  });
});

describe("customProviderOptions (configured state from env)", () => {
  const read = () => JSON.stringify({ providers: [valid] });

  it("marks configured when the apiKeyEnv is set", () => {
    const opt = customProviderOptions({ LOCAL_LLAMA_KEY: "sk-123" }, read)[0]!;
    expect(opt.vendor).toBe("local-llama");
    expect(opt.configured).toBe(true);
    expect(opt.via).toBe("env");
  });

  it("marks unconfigured (needs a key) when the env var is absent", () => {
    const opt = customProviderOptions({}, read)[0]!;
    expect(opt.configured).toBe(false);
    expect(opt.via).toBe("none");
  });
});

describe("customProviderDefaultModel", () => {
  const read = () => JSON.stringify({ providers: [valid] });

  it("returns the configured default model without requiring credentials", () => {
    expect(customProviderDefaultModel("local-llama", {}, read)).toBe("llama-3.1-70b");
  });

  it("returns undefined for unknown custom providers", () => {
    expect(customProviderDefaultModel("missing-provider", {}, read)).toBeUndefined();
  });
});

describe("detectAllProviderOptions (merged registry)", () => {
  const read = () => JSON.stringify({ providers: [valid] });

  it("lists the 8 built-in vendors first, then custom providers", () => {
    const all = detectAllProviderOptions({ LOCAL_LLAMA_KEY: "k" }, read);
    const vendors = all.map((o) => o.vendor);
    expect(vendors).toContain("anthropic");
    expect(vendors).toContain("openai");
    expect(vendors).toContain("local-llama");
    // custom provider appears after the built-ins
    expect(vendors.indexOf("local-llama")).toBeGreaterThan(vendors.indexOf("anthropic"));
  });

  it("with no config file, returns exactly the built-in providers (house model + every Connect vendor)", () => {
    const all = detectAllProviderOptions({}, () => { throw new Error("ENOENT"); });
    // The house model (Vertex/gemini-3.5-flash) is a built-in that is deliberately NOT a ConnectVendor,
    // and it leads the list — this array is the TUI's flat numbered `/model` picker.
    expect(all.length).toBe(CONNECT_VENDORS.length + 1);
    expect(all[0]!.vendor).toBe("vertex");
    expect(all.every((o) => o.vendor !== "local-llama")).toBe(true);
  });
});

describe("resolveCustomProviderBackend", () => {
  const agent = {
    id: "custom-provider-test",
    name: "Custom Provider Test",
    instructions: "Answer.",
    model: "placeholder",
    tools: [],
  };

  it("builds a real OpenAI-compatible provider from providers.json and env", async () => {
    const read = () => JSON.stringify({ providers: [valid] });
    const rec = { url: "" };
    const fetch = (async (url: string) => {
      rec.url = String(url);
      return new Response(
        JSON.stringify({
          id: "chatcmpl-test",
          model: "mixtral-8x7b",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        }),
        { headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof globalThis.fetch;

    const resolved = await resolveCustomProviderBackend({
      vendor: "local-llama",
      model: "mixtral-8x7b",
      env: { LOCAL_LLAMA_KEY: "sk-local" } as NodeJS.ProcessEnv,
      read,
      fetch,
    });

    expect(resolved).toMatchObject({
      ok: true,
      model: "mixtral-8x7b",
      definition: { id: "local-llama" },
    });
    if (!resolved.ok) return;
    await resolved.provider.generate({
      agent: { ...agent, model: resolved.model },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"],
    });
    expect(rec.url).toBe("http://127.0.0.1:1234/v1/chat/completions");
  });

  it("applies endpoint capabilities to the outgoing Chat Completions request", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetch = (async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return Response.json({
        id: "c", model: "m", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      });
    }) as unknown as typeof globalThis.fetch;
    const resolved = await resolveCustomProviderBackend({
      vendor: "strict-endpoint",
      model: "m",
      env: { STRICT_KEY: "k" } as NodeJS.ProcessEnv,
      read: () => JSON.stringify({ providers: [{ ...valid, id: "strict-endpoint", apiKeyEnv: "STRICT_KEY", defaultModel: "m", capabilities: {
        temperature: false,
        tokenParameter: "max_completion_tokens",
        toolChoice: false,
        strictTools: true,
        reasoningField: "reasoning_effort",
      } }] }),
      fetch,
    });
    if (!resolved.ok) throw new Error(resolved.reason);
    await resolved.provider.generate({
      agent: { ...agent, model: resolved.model },
      messages: [{ role: "user", content: "hi" }],
      tools: [{ name: "status.read", description: "Read status.", inputSchema: { type: "object", properties: {} } }],
      modalities: ["text"],
      temperature: 0.2,
      maxOutputTokens: 321,
      toolChoice: "none",
      reasoningEffort: "low",
    });
    expect(bodies[0]).toMatchObject({
      max_completion_tokens: 321,
      tools: [{ function: { strict: true } }],
      reasoning_effort: "low",
    });
    expect(bodies[0]?.temperature).toBeUndefined();
    expect(bodies[0]?.max_tokens).toBeUndefined();
    expect(bodies[0]?.tool_choice).toBeUndefined();
    expect(bodies[0]?.reasoning).toBeUndefined();
  });

  it("fills the Gemini thought-signature fallback for unsigned replayed tool calls (gemini models only)", async () => {
    const read = () => JSON.stringify({ providers: [{ ...valid, models: ["google/gemini-3.5-flash", "mixtral-8x7b"] }] });
    const bodies: string[] = [];
    const fetch = (async (_url: string, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ""));
      return new Response(
        JSON.stringify({ id: "c", model: "m", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }),
        { headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof globalThis.fetch;
    // History replays an assistant tool call that Omega SYNTHESIZED (no captured providerMetadata) —
    // the exact shape that made Gemini 3.x reject live turns with a missing-thought_signature 400.
    const history = [
      { role: "user" as const, content: "check status" },
      { role: "assistant" as const, content: "", toolCalls: [{ id: "t1", name: "organism_status", arguments: {} }] },
      { role: "tool" as const, content: "{\"ok\":true}", toolCallId: "t1", name: "organism_status" },
    ];
    const run = async (model: string): Promise<string> => {
      bodies.length = 0;
      const resolved = await resolveCustomProviderBackend({
        vendor: "local-llama",
        model,
        env: { LOCAL_LLAMA_KEY: "sk-local" } as NodeJS.ProcessEnv,
        read,
        fetch,
      });
      if (!resolved.ok) throw new Error("resolve failed");
      await resolved.provider.generate({
        agent: { ...agent, model: resolved.model },
        messages: history,
        tools: [],
        modalities: ["text"],
      });
      return bodies[0] ?? "";
    };
    expect(await run("google/gemini-3.5-flash")).toContain("skip_thought_signature_validator");
    expect(await run("mixtral-8x7b")).not.toContain("skip_thought_signature_validator"); // other endpoints: byte-identical
  });

  it("an anthropic-kind provider keeps named tool choice only on Anthropic's own API", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetch = (async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return Response.json({
        id: "msg_1", model: "m", role: "assistant", content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 },
      });
    }) as unknown as typeof globalThis.fetch;
    const resolve = async (baseUrl: string | undefined) => {
      const def = { id: "claude-proxy", label: "Proxy", kind: "anthropic", apiKeyEnv: "PROXY_KEY", defaultModel: "m", ...(baseUrl !== undefined ? { baseUrl } : {}) };
      const resolved = await resolveCustomProviderBackend({
        vendor: "claude-proxy",
        env: { PROXY_KEY: "k" } as NodeJS.ProcessEnv,
        read: () => JSON.stringify({ providers: [def] }),
        fetch,
      });
      if (!resolved.ok) throw new Error("resolve failed");
      return resolved.provider;
    };
    const request = {
      agent: { ...agent, model: "m" },
      messages: [{ role: "user" as const, content: "hi" }],
      tools: [{ name: "status.read", description: "Read status.", inputSchema: { type: "object" } }],
      modalities: ["text" as const],
      toolChoice: { type: "tool", name: "status.read" } as const,
    };
    // A third-party Anthropic-compatible endpoint may ignore a named choice: refuse it locally, before fetch.
    await expect((await resolve("https://api.minimax.io/anthropic")).generate(request)).rejects.toThrow(/does not support named toolChoice/);
    expect(bodies).toHaveLength(0);
    // Anthropic's own API (default or explicit base URL) receives it.
    await (await resolve(undefined)).generate(request);
    await (await resolve("https://api.anthropic.com")).generate(request);
    expect(bodies.map((body) => body.tool_choice)).toEqual([
      { type: "tool", name: "status_read" },
      { type: "tool", name: "status_read" },
    ]);
  });

  it("refuses a known custom provider when its configured env var is missing", async () => {
    const read = () => JSON.stringify({ providers: [valid] });

    await expect(resolveCustomProviderBackend({
      vendor: "local-llama",
      env: {} as NodeJS.ProcessEnv,
      read,
    })).resolves.toMatchObject({
      ok: false,
      reason: expect.stringContaining("LOCAL_LLAMA_KEY"),
    });
  });
});
