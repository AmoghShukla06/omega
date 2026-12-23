// Model resolution — one concern: does every supported spec construct correctly, and does an
// unresolvable one fail CLOSED with a clear, actionable message (never a silent stub)? Construction
// never makes a network call, so these are fast and need no real API keys.

import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  EchoModelProvider,
  MODELS_DEV_PROVIDERS,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  isHandRoutedModelVendor,
  isRetryingModelProvider,
  type ModelResponse
} from "@omega/core";
import { markTestFetch } from "@omega/core/testing";
import { ProviderResolutionError, listModelVendors, modelVendorEnvLabel, resolveModelProvider } from "./provider.js";

const VENDOR_SPECS: readonly { spec: string; env: string }[] = [
  { spec: "openai:gpt-4o-mini", env: "OPENAI_API_KEY" },
  { spec: "anthropic:claude-sonnet-4-6", env: "ANTHROPIC_API_KEY" },
  { spec: "claude:claude-sonnet-4-6", env: "ANTHROPIC_API_KEY" }, // alias
  { spec: "google:gemini-3.5-flash", env: "GEMINI_API_KEY" },
  { spec: "gemini:gemini-3.5-flash", env: "GEMINI_API_KEY" }, // alias
  { spec: "groq:openai/gpt-oss-20b", env: "GROQ_API_KEY" },
  { spec: "openrouter:meta-llama/llama-3.3-70b-instruct", env: "OPENROUTER_API_KEY" },
  { spec: "xai:grok-4.3", env: "XAI_API_KEY" },
  { spec: "grok:grok-4.3", env: "XAI_API_KEY" }, // alias
  { spec: "deepseek:deepseek-flash", env: "DEEPSEEK_API_KEY" },
  { spec: "mistral:mistral-large-latest", env: "MISTRAL_API_KEY" }
];

const AZURE_ENV = { AZURE_OPENAI_API_KEY: "test-key", AZURE_OPENAI_ENDPOINT: "https://my-resource.openai.azure.com" };

describe("resolveModelProvider — every vendor", () => {
  it("resolves echo offline with no env at all", () => {
    const provider = resolveModelProvider("echo", { env: {} });
    expect(provider).toBeInstanceOf(EchoModelProvider);
    expect(provider.id).toBe("echo");
  });

  it("is case-insensitive on both the spec keyword and the vendor", () => {
    expect(resolveModelProvider("ECHO", { env: {} }).id).toBe("echo");
    const provider = resolveModelProvider("OpenAI:gpt-4o-mini", { env: { OPENAI_API_KEY: "k" } });
    expect(provider.id).toBe("OpenAI:gpt-4o-mini"); // id preserves the caller's exact spec casing
  });

  it.each(VENDOR_SPECS)("constructs $spec when $env is set, with id equal to the spec", ({ spec, env }) => {
    const provider = resolveModelProvider(spec, { env: { [env]: "test-key" } });
    expect(provider.id).toBe(spec);
  });

  it.each(VENDOR_SPECS)("fails CLOSED for $spec when $env is absent — never a silent stub", ({ spec, env }) => {
    expect(() => resolveModelProvider(spec, { env: {} })).toThrow(ProviderResolutionError);
    try {
      resolveModelProvider(spec, { env: {} });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderResolutionError);
      expect((error as Error).message).toContain(env);
    }
  });

  it("names the variable and the apiKey alternative in the refusal", () => {
    expect(() => resolveModelProvider("openai:gpt-4o-mini", { env: {} })).toThrow(
      'Model spec "openai:gpt-4o-mini" needs OPENAI_API_KEY set (or pass an explicit API key). Run `agent-harness models` to see every vendor\'s required env var.'
    );
  });

  it("accepts an explicit apiKey in place of the env var", () => {
    const provider = resolveModelProvider("openai:gpt-4o-mini", { env: {}, apiKey: "explicit-key" });
    expect(provider.id).toBe("openai:gpt-4o-mini");
  });

  it("delegates an unknown-to-this-mirror vendor straight to core (no false negative)", () => {
    // core's createProviderFromModel is the authority; this mirror never blocks a vendor it doesn't
    // recognize — it just skips the nicer pre-flight error for it.
    expect(() => resolveModelProvider("totally-unknown-vendor:some-model", { env: {} })).toThrow(/Unknown model vendor/);
  });

  it("fails CLOSED for a models.dev catalog vendor with no key, naming its variables", () => {
    expect(() => resolveModelProvider("togetherai:meta-llama/Llama-3.3-70B-Instruct-Turbo", { env: {} })).toThrow(ProviderResolutionError);
    expect(() => resolveModelProvider("togetherai:meta-llama/Llama-3.3-70B-Instruct-Turbo", { env: {} })).toThrow(
      'Model spec "togetherai:meta-llama/Llama-3.3-70B-Instruct-Turbo" needs TOGETHER_API_KEY or TOGETHER_AI_API_KEY set (or pass an explicit API key)'
    );
    // zai: models.dev's ZHIPU_API_KEY first, then the ZAI_API_KEY Omega's CLI uses; an empty value counts as unset.
    expect(() => resolveModelProvider("zai:glm-4.6", { env: { ZHIPU_API_KEY: "" } })).toThrow("needs ZHIPU_API_KEY or ZAI_API_KEY set");
    expect(() => resolveModelProvider("minimax:MiniMax-M2", { env: {} })).toThrow(ProviderResolutionError);
  });

  it("fails CLOSED for Connect names and provider-table vendors with no key", () => {
    for (const spec of ["together:m", "glm:glm-4.6", "sambanova:m"]) {
      expect(() => resolveModelProvider(spec, { env: {} })).toThrow(ProviderResolutionError);
    }
    expect(() => resolveModelProvider("sambanova:m", { env: {} })).toThrow("needs SAMBANOVA_API_KEY");
    expect(resolveModelProvider("sambanova:m", { env: { SAMBANOVA_API_KEY: "k" } }).id).toBe("sambanova:m");
  });

  it("builds a catalog vendor once a key variable, or an explicit apiKey, is there", () => {
    expect(resolveModelProvider("togetherai:meta-llama/x", { env: { TOGETHER_API_KEY: "k" } }).id).toBe("togetherai:meta-llama/x");
    expect(resolveModelProvider("zai:glm-4.6", { env: { ZAI_API_KEY: "k" } }).id).toBe("zai:glm-4.6");
    expect(resolveModelProvider("minimax:MiniMax-M2", { env: {}, apiKey: "explicit" }).id).toBe("minimax:MiniMax-M2");
  });

  it("lets a catalog route to a server on this machine run with no key", () => {
    expect(resolveModelProvider("lmstudio:qwen2.5", { env: {} }).id).toBe("lmstudio:qwen2.5");
    expect(resolveModelProvider("privatemode-ai:latest", { env: {} }).id).toBe("privatemode-ai:latest");
  });

  it("names an unset base-URL variable of a catalog vendor before building it", () => {
    expect(() => resolveModelProvider("cloudflare-workers-ai:@cf/meta/llama", { env: { CLOUDFLARE_API_KEY: "k" } })).toThrow(ProviderResolutionError);
    expect(() => resolveModelProvider("cloudflare-workers-ai:@cf/meta/llama", { env: { CLOUDFLARE_API_KEY: "k" } })).toThrow("needs CLOUDFLARE_ACCOUNT_ID set");
    expect(resolveModelProvider("cloudflare-workers-ai:@cf/meta/llama", { env: { CLOUDFLARE_API_KEY: "k", CLOUDFLARE_ACCOUNT_ID: "a" } }).id)
      .toBe("cloudflare-workers-ai:@cf/meta/llama");
  });

  it("mirrors exactly the vendors core routes by hand; every other catalog id is checked from core's route data", () => {
    // echo, vertex and vertex-maas are routed here in the harness, not by core.
    const listed = listModelVendors({}).map((v) => v.vendor).filter((v) => v !== "echo" && v !== "vertex" && v !== "vertex-maas");
    for (const vendor of [...listed, "claude", "gemini", "grok"]) expect(isHandRoutedModelVendor(vendor), vendor).toBe(true);
    expect(MODELS_DEV_PROVIDERS.map((provider) => provider.id).filter((id) => isHandRoutedModelVendor(id))).toEqual(
      MODELS_DEV_PROVIDERS.map((provider) => provider.id).filter((id) => listed.includes(id))
    );
  });

  it("leaves a catalog vendor core refuses to core's own error", () => {
    expect(() => resolveModelProvider("azure-cognitive-services:gpt-4o", { env: {} })).toThrow(/has no route in Omega/);
  });

  it("rejects a spec with no vendor separator", () => {
    expect(() => resolveModelProvider("just-a-model-name", { env: {} })).toThrow(ProviderResolutionError);
  });

  it("constructs azure:<deployment> when both the key and the endpoint are set", () => {
    const provider = resolveModelProvider("azure:my-gpt-4o", { env: AZURE_ENV });
    expect(provider.id).toBe("azure:my-gpt-4o");
  });

  it.each([
    { missing: "AZURE_OPENAI_ENDPOINT", env: { AZURE_OPENAI_API_KEY: "test-key" } },
    { missing: "AZURE_OPENAI_API_KEY", env: { AZURE_OPENAI_ENDPOINT: AZURE_ENV.AZURE_OPENAI_ENDPOINT } },
    { missing: "AZURE_OPENAI_API_KEY and AZURE_OPENAI_ENDPOINT", env: {} }
  ])("fails CLOSED for azure:<deployment> without $missing, before any provider is built", ({ missing, env }) => {
    expect(() => resolveModelProvider("azure:my-gpt-4o", { env })).toThrow(ProviderResolutionError);
    expect(() => resolveModelProvider("azure:my-gpt-4o", { env })).toThrow(`needs ${missing} set`);
  });

  it("accepts an explicit apiKey for azure, but still needs the endpoint", () => {
    expect(resolveModelProvider("azure:my-gpt-4o", { env: { AZURE_OPENAI_ENDPOINT: AZURE_ENV.AZURE_OPENAI_ENDPOINT }, apiKey: "k" }).id).toBe("azure:my-gpt-4o");
    expect(() => resolveModelProvider("azure:my-gpt-4o", { env: {}, apiKey: "k" })).toThrow(/needs AZURE_OPENAI_ENDPOINT set\./);
  });

  it("fails closed for vertex with no creds configured", () => {
    expect(() => resolveModelProvider("vertex:gemini-3.5-flash", { env: {} })).toThrow(/Vertex service-account/);
  });

  it("vertex: the provider id equals the spec, with the region in the spec; a bare spec under a regional GOOGLE_CLOUD_LOCATION is refused with the fix", () => {
    const dir = mkdtempSync(join(tmpdir(), "vtx-"));
    const file = join(dir, "sa.json");
    writeFileSync(file, JSON.stringify({ client_email: "a@b.iam", private_key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }), project_id: "p" }));
    const env = { OMEGA_VERTEX_CREDS: file, GOOGLE_CLOUD_LOCATION: "us-central1" };
    expect(resolveModelProvider("vertex:gemini-3.5-flash@us-central1", { env }).id).toBe("vertex:gemini-3.5-flash@us-central1");
    expect(() => resolveModelProvider("vertex:gemini-3.5-flash", { env })).toThrow(/write "vertex:gemini-3.5-flash@us-central1" or unset GOOGLE_CLOUD_LOCATION/);
    expect(resolveModelProvider("vertex:gemini-3.5-flash", { env: { OMEGA_VERTEX_CREDS: file } }).id).toBe("vertex:gemini-3.5-flash");
  });

  it("vertex: retries a refused request by default, as the vendor routes do; OMEGA_MODEL_RETRY=off builds it bare", () => {
    const dir = mkdtempSync(join(tmpdir(), "vtx-"));
    const file = join(dir, "sa.json");
    writeFileSync(file, JSON.stringify({ client_email: "a@b.iam", private_key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }), project_id: "p" }));
    const retrying = resolveModelProvider("vertex:gemini-3.5-flash", { env: { OMEGA_VERTEX_CREDS: file } });
    expect(isRetryingModelProvider(retrying)).toBe(true);
    expect(retrying.id).toBe("vertex:gemini-3.5-flash");
    const bare = resolveModelProvider("vertex:gemini-3.5-flash", { env: { OMEGA_VERTEX_CREDS: file, OMEGA_MODEL_RETRY: "off" } });
    expect(isRetryingModelProvider(bare)).toBe(false);
    expect(isRetryingModelProvider(resolveModelProvider("openai:gpt-4o-mini", { env: { OPENAI_API_KEY: "k" } }))).toBe(true);
  });

  it("vertex-maas: an open model on Vertex MaaS, through the openapi chat-completions endpoint with the vertex service account", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vtx-maas-"));
    const file = join(dir, "sa.json");
    writeFileSync(file, JSON.stringify({ client_email: "a@b.iam", private_key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }), project_id: "proj-1", token_uri: "https://oauth2.test/token" }));
    const sent: { url: string; auth?: string; body?: Record<string, unknown> }[] = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://oauth2.test/token") return new Response(JSON.stringify({ access_token: "tok-maas", expires_in: 3600 }), { status: 200 });
      sent.push({ url, auth: new Headers(init?.headers).get("authorization") ?? undefined, body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "391", reasoning_content: "17 * 23 = 391" } }],
        usage: { prompt_tokens: 19, completion_tokens: 247, total_tokens: 266 }
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    const provider = resolveModelProvider("vertex-maas:zai-org/glm-5-maas", { env: { OMEGA_VERTEX_CREDS: file }, fetch: fakeFetch });
    expect(provider.id).toBe("vertex-maas:zai-org/glm-5-maas");
    expect(isRetryingModelProvider(provider)).toBe(true);
    const reply = await provider.generate({ messages: [{ role: "user", content: "17 * 23?" }] } as never);
    expect(reply.content).toBe("391");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("https://aiplatform.googleapis.com/v1/projects/proj-1/locations/global/endpoints/openapi/chat/completions");
    expect(sent[0]!.auth).toBe("Bearer tok-maas");
    expect(sent[0]!.body?.model).toBe("zai-org/glm-5-maas");

    // A region goes in the spec and the id keeps it; the host and location follow it.
    const regional = resolveModelProvider("vertex-maas:zai-org/glm-5-maas@us-central1", { env: { OMEGA_VERTEX_CREDS: file, GOOGLE_CLOUD_PROJECT: "proj-2" }, fetch: fakeFetch });
    expect(regional.id).toBe("vertex-maas:zai-org/glm-5-maas@us-central1");
    await regional.generate({ messages: [{ role: "user", content: "again" }] } as never);
    expect(sent[1]!.url).toBe("https://us-central1-aiplatform.googleapis.com/v1/projects/proj-2/locations/us-central1/endpoints/openapi/chat/completions");
    expect(sent[1]!.body?.model).toBe("zai-org/glm-5-maas");

    expect(isRetryingModelProvider(resolveModelProvider("vertex-maas:zai-org/glm-5-maas", { env: { OMEGA_VERTEX_CREDS: file, OMEGA_MODEL_RETRY: "off" } }))).toBe(false);
    expect(() => resolveModelProvider("vertex-maas:glm-5-maas", { env: { OMEGA_VERTEX_CREDS: file } })).toThrow(/needs a <publisher>\/<model> id/);
    expect(() => resolveModelProvider("vertex-maas:zai-org/glm-5-maas@", { env: { OMEGA_VERTEX_CREDS: file } })).toThrow(/ends in '@' with no region/);
    expect(() => resolveModelProvider("vertex-maas:zai-org/glm-5-maas", { env: {} })).toThrow(/Vertex service-account/);

    const listed = new Map(listModelVendors({ OMEGA_VERTEX_CREDS: file }).map((v) => [v.vendor, v]));
    expect(listed.get("vertex-maas")).toMatchObject({ ready: true, example: "vertex-maas:zai-org/glm-5-maas" });
    expect(new Map(listModelVendors({}).map((v) => [v.vendor, v])).get("vertex-maas")?.ready).toBe(false);
  });

  it("vertex-maas: no 300 s per-request deadline, and a region in the environment must be in the spec", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vtx-maas-limits-"));
    const file = join(dir, "sa.json");
    writeFileSync(file, JSON.stringify({ client_email: "a@b.iam", private_key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }), project_id: "proj-1", token_uri: "https://oauth2.test/token" }));
    const signals: (AbortSignal | undefined)[] = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) === "https://oauth2.test/token") return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 });
      signals.push(init?.signal ?? undefined);
      return new Response(JSON.stringify({ choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }] }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    // The chat-completions provider's default deadline (AbortSignal.timeout(300_000)) would cut a long reasoning call;
    // the route sets none, as vertex: does, and createModelHttpFetch's idle timeout bounds a stalled socket instead.
    const provider = resolveModelProvider("vertex-maas:zai-org/glm-5-maas", { env: { OMEGA_VERTEX_CREDS: file, OMEGA_MODEL_RETRY: "off" }, fetch: fakeFetch });
    await provider.generate({ messages: [{ role: "user", content: "go" }] } as never);
    expect(signals).toEqual([undefined]);

    expect(() => resolveModelProvider("vertex-maas:zai-org/glm-5-maas", { env: { OMEGA_VERTEX_CREDS: file, GOOGLE_CLOUD_LOCATION: "us-central1" } })).toThrow(
      /would use GOOGLE_CLOUD_LOCATION=us-central1, whose provider id is "vertex-maas:zai-org\/glm-5-maas@us-central1"/
    );
    expect(resolveModelProvider("vertex-maas:zai-org/glm-5-maas", { env: { OMEGA_VERTEX_CREDS: file, GOOGLE_CLOUD_LOCATION: "global" } }).id).toBe("vertex-maas:zai-org/glm-5-maas");
    expect(resolveModelProvider("vertex-maas:zai-org/glm-5-maas@us-central1", { env: { OMEGA_VERTEX_CREDS: file, GOOGLE_CLOUD_LOCATION: "us-central1" } }).id).toBe("vertex-maas:zai-org/glm-5-maas@us-central1");
  });

  it("vertex-maas: with no fetch option, model calls go to a marked test stand-in on globalThis.fetch, never to an application's unmarked wrapper", async () => {
    // The same rule as vertex: (core's defaultModelFetch). Omega's transport opens its own socket, so net.Socket#connect
    // is replaced with a refusal: a model call that reaches the transport fails with it, offline.
    const dir = mkdtempSync(join(tmpdir(), "vtx-maas-default-fetch-"));
    const file = join(dir, "sa.json");
    writeFileSync(file, JSON.stringify({ client_email: "a@b.iam", private_key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }), project_id: "proj-1", token_uri: "https://oauth2.test/token" }));
    const MODEL_URL = "https://aiplatform.googleapis.com/v1/projects/proj-1/locations/global/endpoints/openapi/chat/completions";
    const REFUSED = "test: Omega's model transport opened its socket";
    const seen: string[] = [];
    // Answers the token exchange (which uses the global fetch, as on vertex:) and, when it is honoured, the model call.
    const standIn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      seen.push(url);
      if (url === "https://oauth2.test/token") return new Response(JSON.stringify({ access_token: "tok-std", expires_in: 3600 }), { status: 200 });
      seen.push(`auth ${new Headers(init?.headers).get("authorization")}`);
      return new Response(JSON.stringify({ choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "from the stand-in" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }) as typeof fetch;
    const env = { OMEGA_VERTEX_CREDS: file, OMEGA_MODEL_RETRY: "off" };
    const loadedFetch = globalThis.fetch;
    const loadedConnect = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function refuse(): never {
      throw new Error(REFUSED);
    } as typeof loadedConnect;
    try {
      // A stand-in marked as a test's (what @omega/core/testing installs, or markTestFetch) receives the model call.
      globalThis.fetch = markTestFetch(standIn);
      const marked = await resolveModelProvider("vertex-maas:zai-org/glm-5-maas", { env }).generate({ messages: [{ role: "user", content: "hi" }] } as never);
      expect(marked.content).toBe("from the stand-in");
      expect(seen).toEqual(["https://oauth2.test/token", MODEL_URL, "auth Bearer tok-std"]);

      // An unmarked wrapper (Sentry, OpenTelemetry, Datadog, Next.js) is not used for model calls: they keep Omega's
      // transport, which has no 300 s limit on a silent response. The token exchange still goes through the global.
      seen.length = 0;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => standIn(input, init)) as typeof fetch;
      const failure = await resolveModelProvider("vertex-maas:zai-org/glm-5-maas", { env })
        .generate({ messages: [{ role: "user", content: "hi" }] } as never)
        .then(() => undefined, (error: unknown) => error);
      const chain: string[] = [];
      for (let error = failure; error instanceof Error; error = error.cause) chain.push(error.message);
      expect(chain.join(" <- ")).toContain(REFUSED);
      expect(seen).toEqual(["https://oauth2.test/token"]);
    } finally {
      globalThis.fetch = loadedFetch;
      net.Socket.prototype.connect = loadedConnect;
    }
  });

  it("vertex-maas: a model's reasoning_content goes back on the next request, whichever publisher; a response without one sends none", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vtx-maas-reasoning-"));
    const file = join(dir, "sa.json");
    writeFileSync(file, JSON.stringify({ client_email: "a@b.iam", private_key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }), project_id: "proj-1", token_uri: "https://oauth2.test/token" }));
    const bodies: Record<string, unknown>[] = [];
    let carriesReasoning = true;
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) === "https://oauth2.test/token") return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 });
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({
        choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: "", ...(carriesReasoning ? { reasoning_content: "17 * 23 first" } : {}), tool_calls: [{ id: "c0", type: "function", function: { name: "calc", arguments: "{}" } }] } }]
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const tools = [{ name: "calc", description: "c", inputSchema: { type: "object", properties: {} } }];
    const replayedAssistant = async (spec: string): Promise<Record<string, unknown>> => {
      const provider = resolveModelProvider(spec, { env: { OMEGA_VERTEX_CREDS: file, OMEGA_MODEL_RETRY: "off" }, fetch: fakeFetch });
      const first = await provider.generate({ messages: [{ role: "user", content: "go" }], tools } as never);
      await provider.generate({
        messages: [{ role: "user", content: "go" }, { role: "assistant", content: "", toolCalls: first.toolCalls }, { role: "tool", toolCallId: "c0", name: "calc", content: "391" }],
        tools
      } as never);
      return (bodies.at(-1)!.messages as Record<string, unknown>[]).find((m) => m.role === "assistant")!;
    };
    expect((await replayedAssistant("vertex-maas:zai-org/glm-5-maas")).reasoning_content).toBe("17 * 23 first");
    // The echo keys on the response, not on the publisher: another publisher's model gets the field back when its response carried it.
    expect((await replayedAssistant("vertex-maas:meta/llama-4-maverick-17b-128e-instruct-maas")).reasoning_content).toBe("17 * 23 first");
    carriesReasoning = false;
    expect(await replayedAssistant("vertex-maas:meta/llama-4-maverick-17b-128e-instruct-maas")).not.toHaveProperty("reasoning_content");
  });

  it("vertex-maas: GLM-5's cached prompt tokens are counted from the stream's usage chunk and priced at the cache-hit rate", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vtx-maas-cache-"));
    const file = join(dir, "sa.json");
    writeFileSync(file, JSON.stringify({ client_email: "a@b.iam", private_key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }), project_id: "proj-1", token_uri: "https://oauth2.test/token" }));
    // The openapi endpoint reports the cached part of the prompt inside prompt_tokens, in the stream's last chunk.
    const usage = { prompt_tokens: 7_000, completion_tokens: 20, total_tokens: 7_020, prompt_tokens_details: { cached_tokens: 5_000 } };
    const fakeFetch = (async (input: string | URL | Request) => {
      if (String(input) === "https://oauth2.test/token") return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 });
      const chunks = [{ id: "c1", choices: [{ index: 0, delta: { role: "assistant", content: "391" }, finish_reason: "stop" }] }, { id: "c1", choices: [], usage }];
      return new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    const provider = resolveModelProvider("vertex-maas:zai-org/glm-5-maas", { env: { OMEGA_VERTEX_CREDS: file }, fetch: fakeFetch });
    // No caller price table: the route's built-in price applies.
    const charged: number[] = [];
    const ledger = createSpendBudgetLedger({ policy: { maxRunUsd: 1 }, onSettle: (settlement) => { charged.push(settlement.chargedSpend.usd); } });
    let completed: ModelResponse | undefined;
    const request = { agent: { id: "a", name: "a", instructions: "x", model: provider.id }, messages: [{ role: "user", content: "17 * 23?" }], tools: [], modalities: ["text"], maxOutputTokens: 32 };
    for await (const event of createSpendBudgetedModelProvider(provider, ledger).stream!(request as never)) {
      if (event.kind === "model.stream.completed") completed = event.response;
    }
    expect(completed?.usage).toMatchObject({ inputTokens: 7_000, outputTokens: 20, cacheReadInputTokens: 5_000 });
    // 2,000 uncached at $1/M + 5,000 cached at $0.10/M + 20 output at $3.20/M.
    expect(charged.map((usd) => Math.round(usd * 1_000_000))).toEqual([2_564]);
  });

  it("ollama: needs no key, and gemini:/google: accept GOOGLE_API_KEY alone", () => {
    expect(resolveModelProvider("ollama:qwen2.5:3b", { env: {} }).id).toBe("ollama:qwen2.5:3b");
    expect(resolveModelProvider("gemini:gemini-2.5-flash", { env: { GOOGLE_API_KEY: "k" } }).id).toBe("gemini:gemini-2.5-flash");
    expect(() => resolveModelProvider("gemini:gemini-2.5-flash", { env: {} })).toThrow(/GEMINI_API_KEY or GOOGLE_API_KEY|GEMINI_API_KEY/);
  });
});

describe("listModelVendors", () => {
  it("reports echo always ready and every real vendor's readiness against the given env", () => {
    const vendors = listModelVendors({ OPENAI_API_KEY: "k" });
    const byVendor = new Map(vendors.map((v) => [v.vendor, v]));
    expect(byVendor.get("echo")?.ready).toBe(true);
    expect(byVendor.get("openai")?.ready).toBe(true);
    expect(byVendor.get("anthropic")?.ready).toBe(false);
    expect(byVendor.get("vertex")?.ready).toBe(false);
  });

  it("reports vertex ready when a creds env var points at an existing file", () => {
    // provider.test.ts itself is a real file — reused purely as "a file that exists" for this check.
    const vendors = listModelVendors({ OMEGA_VERTEX_CREDS: import.meta.url.replace("file://", "") });
    expect(vendors.find((v) => v.vendor === "vertex")?.ready).toBe(false); // exists but isn't valid SA JSON — still fails, honestly
  });

  it("reports azure ready only when both its key and its endpoint are set", () => {
    const keyOnly = listModelVendors({ AZURE_OPENAI_API_KEY: "k" }).find((v) => v.vendor === "azure");
    expect(keyOnly).toMatchObject({ ready: false, detail: "set AZURE_OPENAI_ENDPOINT to enable" });
    const both = listModelVendors(AZURE_ENV).find((v) => v.vendor === "azure");
    expect(both).toMatchObject({ ready: true, detail: "AZURE_OPENAI_API_KEY and AZURE_OPENAI_ENDPOINT are set" });
    expect(modelVendorEnvLabel(both!)).toBe("AZURE_OPENAI_API_KEY and AZURE_OPENAI_ENDPOINT");
    expect(modelVendorEnvLabel(listModelVendors({}).find((v) => v.vendor === "openai")!)).toBe("OPENAI_API_KEY");
  });

  it("every listed vendor has a non-empty example spec that itself resolves with its variables present", () => {
    for (const v of listModelVendors({})) {
      // These need a service-account file, not a key; the vertex and vertex-maas tests resolve their examples with one.
      if (v.vendor === "echo" || v.vendor === "vertex" || v.vendor === "vertex-maas") continue;
      const groups = v.requiredEnv ?? [[v.apiKeyEnv]];
      const env = Object.fromEntries(groups.map((group) => [group[0]!, group[0] === "AICORE_SERVICE_KEY" ? SAP_SERVICE_KEY : group[0] === "AZURE_OPENAI_ENDPOINT" ? "https://example.test" : "k"]));
      expect(v.example.startsWith(`${v.vendor}:`), v.vendor).toBe(true);
      expect(() => resolveModelProvider(v.example, { env }), v.example).not.toThrow();
    }
  });

  it("lists the native-protocol vendors core routes, with every variable each needs", () => {
    const byVendor = new Map(listModelVendors({ CO_API_KEY: "k", WATSONX_AI_APIKEY: "k" }).map((v) => [v.vendor, v]));
    expect(byVendor.get("cohere")).toMatchObject({ ready: true, apiKeyEnv: "COHERE_API_KEY", requiredEnv: [["COHERE_API_KEY", "CO_API_KEY"]] });
    expect(byVendor.get("watsonx")).toMatchObject({ ready: false, detail: "set WATSONX_AI_PROJECT_ID to enable" });
    expect(byVendor.get("sap-ai-core")).toMatchObject({ ready: false, detail: "set AICORE_SERVICE_KEY to enable" });
    expect(byVendor.get("openai")).toMatchObject({ ready: false, detail: "set OPENAI_API_KEY to enable" });
    expect(modelVendorEnvLabel(byVendor.get("watsonx")!)).toBe("WATSONX_AI_APIKEY and WATSONX_AI_PROJECT_ID");
    expect(modelVendorEnvLabel(byVendor.get("cohere")!)).toBe("COHERE_API_KEY or CO_API_KEY");
    expect(modelVendorEnvLabel(byVendor.get("openai")!)).toBe("OPENAI_API_KEY");
    expect(listModelVendors({ WATSONX_AI_APIKEY: "k", WATSONX_AI_PROJECT_ID: "p" }).find((v) => v.vendor === "watsonx")).toMatchObject({
      ready: true,
      detail: "WATSONX_AI_APIKEY and WATSONX_AI_PROJECT_ID are set"
    });
  });
});

const SAP_SERVICE_KEY = JSON.stringify({
  clientid: "sb-client",
  clientsecret: "client-secret",
  url: "https://tenant.authentication.eu10.hana.ondemand.com",
  serviceurls: { AI_API_URL: "https://api.ai.prod.eu-central-1.aws.ml.hana.ondemand.com" }
});

describe("resolveModelProvider — native-protocol vendors fail closed too", () => {
  it.each([
    { spec: "cohere:command-a-03-2025", env: {}, missing: "COHERE_API_KEY or CO_API_KEY" },
    { spec: "watsonx:ibm/granite-4-h-small", env: {}, missing: "WATSONX_AI_APIKEY and WATSONX_AI_PROJECT_ID" },
    { spec: "watsonx:ibm/granite-4-h-small", env: { WATSONX_AI_APIKEY: "k" }, missing: "WATSONX_AI_PROJECT_ID" },
    { spec: "sap-ai-core:anthropic--claude-4.5-sonnet", env: {}, missing: "AICORE_SERVICE_KEY" }
  ])("refuses $spec before any call when $missing is unset", ({ spec, env, missing }) => {
    expect(() => resolveModelProvider(spec, { env })).toThrow(ProviderResolutionError);
    expect(() => resolveModelProvider(spec, { env })).toThrow(`Model spec "${spec}" needs ${missing} set`);
  });

  it("takes either Cohere variable, and an explicit apiKey stands in for the key but not for the watsonx project", () => {
    expect(resolveModelProvider("cohere:command-a-03-2025", { env: { CO_API_KEY: "k" } }).id).toBe("cohere:command-a-03-2025");
    expect(resolveModelProvider("cohere:command-a-03-2025", { env: {}, apiKey: "k" }).id).toBe("cohere:command-a-03-2025");
    expect(() => resolveModelProvider("watsonx:ibm/granite-4-h-small", { env: {}, apiKey: "k" })).toThrow(
      'Model spec "watsonx:ibm/granite-4-h-small" needs WATSONX_AI_PROJECT_ID set.'
    );
    expect(resolveModelProvider("watsonx:ibm/granite-4-h-small", { env: { WATSONX_AI_PROJECT_ID: "p" }, apiKey: "k" }).id).toBe(
      "watsonx:ibm/granite-4-h-small"
    );
  });
});
