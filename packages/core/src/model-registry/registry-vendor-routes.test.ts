import { describe, expect, it } from "vitest";
import { createProviderFromModel } from "../models.js";
import type { AgentSpec, ModelProvider, ModelRequest } from "../types.js";
import { BUILTIN_ENDPOINTS, BUILTIN_PROVIDERS } from "./builtin-providers.js";
import { findModelsDevProvider } from "./models-dev-routes.js";
import { registryBaseUrl, registryVendorRoute, urlPlaceholders } from "./registry-vendor-routes.js";

/**
 * Keyless tests for every `vendor:` prefix that resolves through Omega's provider table: the Connect names
 * (`together:`, `qwen:`, `kimi:`...), the vendors models.dev lacks (`sambanova:`, `deepinfra:`...) and the two
 * model-string-only vendors (`azure-foundry:`, `runpod:`). A recording `fetch` stands in for each vendor and
 * the tests read what the provider sent: URL, auth header, model id, tool schema, streamed text.
 *
 * Doc URLs for each vendor's base URL, auth scheme and key variable are in `builtin-providers.ts` and
 * `registry-vendor-routes.ts` next to the entry; a variable marked LangChain's there is not named by the vendor.
 */

const agent: AgentSpec = { id: "agent_registry", name: "Probe", instructions: "Answer.", model: "x", sandbox: { mode: "none" } };
const tool = { name: "get_weather", description: "Weather.", inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } };
const request = (extra: Partial<ModelRequest> = {}): ModelRequest => ({ agent, messages: [{ role: "user", content: "Weather in Paris?" }], tools: [tool], modalities: ["text"], ...extra });

interface Seen {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, any>;
}

function recorder(respond?: (seen: Seen) => Response): { seen: Seen[]; fetch: typeof fetch } {
  const seen: Seen[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => { headers[key] = value; });
    const entry = { url: String(input instanceof Request ? input.url : input), headers, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, any> };
    seen.push(entry);
    if (respond !== undefined) return respond(entry);
    if (entry.body.stream === true) return sse(["Par", "is"]);
    return Response.json({
      id: "c",
      choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: "{\"city\":\"Paris\"}" } }] }, finish_reason: "tool_calls" }]
    });
  }) as typeof fetch;
  return { seen, fetch: fetchImpl };
}

function sse(parts: readonly string[]): Response {
  const chunks = parts.map((text) => `data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta: { content: text } }] })}\n\n`);
  chunks.push(`data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`, "data: [DONE]\n\n");
  return new Response(chunks.join(""), { headers: { "content-type": "text/event-stream" } });
}

async function streamedText(provider: ModelProvider): Promise<string> {
  let text = "";
  for await (const event of provider.stream!(request({ tools: [] }))) {
    if (event.kind === "model.stream.delta" && typeof event.content === "string") text += event.content;
  }
  return text;
}

/** [prefix, base URL requests go to, key variable, key header]: written out by hand from the vendors' docs. */
const DIRECT: readonly (readonly [string, string, string])[] = [
  ["sambanova", "https://api.sambanova.ai/v1", "SAMBANOVA_API_KEY"],
  ["aimlapi", "https://api.aimlapi.com/v1", "AIMLAPI_API_KEY"],
  ["clova", "https://clovastudio.stream.ntruss.com/v1/openai", "CLOVASTUDIO_API_KEY"],
  ["featherless", "https://api.featherless.ai/v1", "FEATHERLESS_API_KEY"],
  ["telnyx", "https://api.telnyx.com/v2/ai/openai", "TELNYX_API_KEY"],
  ["apertis", "https://api.apertis.ai/v1", "APERTIS_API_KEY"],
  ["doubleword", "https://api.doubleword.ai/v1", "DOUBLEWORD_API_KEY"]
];

describe("vendors only Omega's table routes", () => {
  it.each(DIRECT)("%s: posts a tool-calling request to %s with the key as a Bearer token", async (prefix, base, keyEnv) => {
    const { seen, fetch } = recorder();
    const provider = createProviderFromModel(`${prefix}:org/probe-model:v1`, { env: { [keyEnv]: "k-probe" }, fetch });
    const response = await provider.generate(request());
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(`${base}/chat/completions`);
    expect(seen[0]!.headers.authorization).toBe("Bearer k-probe");
    expect(seen[0]!.body.model).toBe("org/probe-model:v1");
    expect(seen[0]!.body.tools?.[0]?.function?.name).toBe("get_weather");
    expect(response.toolCalls?.[0]).toMatchObject({ name: "get_weather", arguments: { city: "Paris" } });
    expect(provider.id).toBe(`${prefix}:org/probe-model:v1`);
  });

  it.each(DIRECT)("%s: streams text deltas from server-sent events", async (prefix, _base, keyEnv) => {
    const { seen, fetch } = recorder();
    const provider = createProviderFromModel(`${prefix}:m`, { env: { [keyEnv]: "k" }, fetch });
    expect(await streamedText(provider)).toBe("Paris");
    expect(seen[0]!.body.stream).toBe(true);
  });

  it.each(DIRECT)("%s: surfaces the vendor's error status and body", async (prefix, _base, keyEnv) => {
    const { fetch } = recorder(() => new Response("{\"error\":\"rate limited\"}", { status: 429 }));
    const provider = createProviderFromModel(`${prefix}:m`, { env: { [keyEnv]: "k" }, fetch });
    await expect(provider.generate(request())).rejects.toThrow(`Model provider ${prefix}:m failed: 429 {"error":"rate limited"}`);
  });

  it.each(DIRECT)("%s: with no key, nothing is sent and the error names the variable to set", async (prefix, _base, keyEnv) => {
    const { seen, fetch } = recorder(() => new Response("unauthorized", { status: 401 }));
    const provider = createProviderFromModel(`${prefix}:m`, { env: {}, fetch });
    await expect(provider.generate(request())).rejects.toThrow(`Set ${keyEnv} and run again`);
    expect(seen).toHaveLength(0);
  });

  it("clova: sends no stream_options (Naver lists the field as unsupported); others still send include_usage", async () => {
    const naver = recorder();
    await streamedText(createProviderFromModel("clova:HCX-005", { env: { CLOVASTUDIO_API_KEY: "k" }, fetch: naver.fetch }));
    expect(naver.seen[0]!.body.stream).toBe(true);
    expect("stream_options" in naver.seen[0]!.body).toBe(false);
    const other = recorder();
    await streamedText(createProviderFromModel("sambanova:m", { env: { SAMBANOVA_API_KEY: "k" }, fetch: other.fetch }));
    expect(other.seen[0]!.body.stream_options).toEqual({ include_usage: true });
  });

  it("the apiKey option wins over the variable", async () => {
    const { seen, fetch } = recorder();
    await createProviderFromModel("sambanova:m", { apiKey: "from-option", env: { SAMBANOVA_API_KEY: "from-env" }, fetch }).generate(request());
    expect(seen[0]!.headers.authorization).toBe("Bearer from-option");
  });

  it("deepinfra: is a models.dev id whose URL Omega's table supplies", async () => {
    expect(findModelsDevProvider("deepinfra")).toBeDefined();
    const { seen, fetch } = recorder();
    await createProviderFromModel("deepinfra:meta-llama/Llama-3.3-70B-Instruct-Turbo", { env: { DEEPINFRA_API_KEY: "k" }, fetch }).generate(request());
    expect(seen[0]!.url).toBe("https://api.deepinfra.com/v1/openai/chat/completions");
    expect(seen[0]!.headers.authorization).toBe("Bearer k");
  });
});

describe("azure-foundry: (the /openai/v1 form)", () => {
  const env = { AZURE_AI_PROJECT_ENDPOINT: "https://res-1.services.ai.azure.com/api/projects/proj-1", AZURE_AI_API_KEY: "k-foundry" };

  it("posts to the resource's /openai/v1 with the key in the api-key header and the deployment as the model", async () => {
    const { seen, fetch } = recorder();
    const provider = createProviderFromModel("azure-foundry:my-deployment", { env, fetch });
    const response = await provider.generate(request());
    expect(seen[0]!.url).toBe("https://res-1.services.ai.azure.com/openai/v1/chat/completions");
    expect(seen[0]!.headers["api-key"]).toBe("k-foundry");
    expect(seen[0]!.headers.authorization).toBeUndefined();
    expect(seen[0]!.body.model).toBe("my-deployment");
    expect(response.toolCalls?.[0]?.name).toBe("get_weather");
    expect(await streamedText(createProviderFromModel("azure-foundry:my-deployment", { env, fetch }))).toBe("Paris");
  });

  it("falls back to AZURE_OPENAI_API_KEY, the variable Microsoft's REST example reads", async () => {
    const { seen, fetch } = recorder();
    await createProviderFromModel("azure-foundry:d", { env: { AZURE_AI_PROJECT_ENDPOINT: env.AZURE_AI_PROJECT_ENDPOINT, AZURE_OPENAI_API_KEY: "k-aoai" }, fetch }).generate(request());
    expect(seen[0]!.headers["api-key"]).toBe("k-aoai");
  });

  it("names the missing project endpoint, and refuses a value that is not a URL", () => {
    expect(() => createProviderFromModel("azure-foundry:d", { env: { AZURE_AI_API_KEY: "k" } })).toThrow("needs AZURE_AI_PROJECT_ENDPOINT set");
    expect(() => createProviderFromModel("azure-foundry:d", { env: { AZURE_AI_PROJECT_ENDPOINT: "not a url" } })).toThrow("AZURE_AI_PROJECT_ENDPOINT to be a URL");
  });

  it("with no key, a 401 names the variables to set", async () => {
    const { fetch } = recorder(() => new Response("denied", { status: 401 }));
    const provider = createProviderFromModel("azure-foundry:d", { env: { AZURE_AI_PROJECT_ENDPOINT: env.AZURE_AI_PROJECT_ENDPOINT }, fetch });
    await expect(provider.generate(request())).rejects.toThrow("Set AZURE_AI_API_KEY or AZURE_OPENAI_API_KEY");
  });
});

describe("runpod: (a serverless vLLM endpoint)", () => {
  it("posts to the endpoint's /openai/v1 with the Runpod key as a Bearer token", async () => {
    const { seen, fetch } = recorder();
    const provider = createProviderFromModel("runpod:mistralai/Mistral-7B-Instruct-v0.2", { env: { RUNPOD_API_KEY: "k-rp", RUNPOD_ENDPOINT_ID: "ep123" }, fetch });
    await provider.generate(request());
    expect(seen[0]!.url).toBe("https://api.runpod.ai/v2/ep123/openai/v1/chat/completions");
    expect(seen[0]!.headers.authorization).toBe("Bearer k-rp");
    expect(seen[0]!.body.model).toBe("mistralai/Mistral-7B-Instruct-v0.2");
  });

  it("names the missing endpoint id", () => {
    expect(() => createProviderFromModel("runpod:m", { env: { RUNPOD_API_KEY: "k" } })).toThrow("needs RUNPOD_ENDPOINT_ID set");
  });
});

describe("the Connect names and the table cannot drift from the prefixes", () => {
  // github-copilot authenticates via Device OAuth in Connect rather than bare GITHUB_TOKEN in createProviderFromModel (see models-dev-routes.test.ts).
  // azure and snowflake-cortex need the user's own resource or account in their base URL, and gitlab exchanges its
  // OAuth token for a Duo gateway token in Connect, so none of them can post from a bare key.
  const nonHand = BUILTIN_PROVIDERS.filter(
    (provider) => !["anthropic", "openai", "ollama", "github-copilot", "azure", "snowflake-cortex", "gitlab"].includes(provider.id)
  );

  for (const provider of nonHand) {
    const names = [provider.id, ...(provider.aliases ?? [])].filter((name) => name !== "claude" && name !== "gpt" && name !== "codex");
    const endpoint = BUILTIN_ENDPOINTS.find((candidate) => candidate.providerId === provider.id && candidate.id === "api")!;
    const key = provider.authMethods.find((method) => method.envVar !== undefined)!.envVar!;
    for (const name of names) {
      it(`${name}: builds a provider that posts where ${provider.id}'s endpoint (or its catalog twin) does`, async () => {
        const { seen, fetch } = recorder();
        await createProviderFromModel(`${name}:probe`, { env: { [key]: "k" }, fetch }).generate(request({ tools: [] }));
        // The prefix must post to the URL the Connect endpoint names and read the Connect key variable; the one
        // allowed difference is lmstudio, whose Connect URL says 127.0.0.1 where its route says localhost.
        const expected = `${endpoint.baseUrl.replace(/\/$/, "")}/chat/completions`;
        expect(seen[0]!.url.replace("localhost", "127.0.0.1")).toBe(expected.replace("localhost", "127.0.0.1"));
        expect(seen[0]!.headers.authorization).toBe("Bearer k");
        expect(seen[0]!.body.model).toBe("probe");
      });
    }
  }

  it("resolves nothing for a name the table does not hold, and own keys only", () => {
    expect(registryVendorRoute("nonesuch")).toBeUndefined();
    expect(registryVendorRoute("constructor")).toBeUndefined();
    expect(registryVendorRoute("__proto__")).toBeUndefined();
  });

  it("registryBaseUrl fills placeholders and names every unset variable", () => {
    const route = registryVendorRoute("runpod");
    expect(route?.kind).toBe("direct");
    if (route?.kind !== "direct") return;
    expect(urlPlaceholders(route.baseUrl)).toEqual(["RUNPOD_ENDPOINT_ID"]);
    expect(registryBaseUrl(route, { RUNPOD_ENDPOINT_ID: " abc " }, "runpod:m")).toBe("https://api.runpod.ai/v2/abc/openai/v1");
    expect(() => registryBaseUrl(route, {}, "runpod:m")).toThrow("needs RUNPOD_ENDPOINT_ID set");
  });
});

describe("key variables other tools export", () => {
  const cases: readonly (readonly [string, string, string])[] = [
    ["google:gemini-2.5-flash", "GOOGLE_API_KEY", "generativelanguage.googleapis.com"],
    ["gemini:gemini-2.5-flash", "GOOGLE_API_KEY", "generativelanguage.googleapis.com"],
    ["huggingface:meta-llama/Llama-3.3-70B-Instruct", "HUGGINGFACEHUB_API_TOKEN", "router.huggingface.co"],
    ["perplexity:sonar", "PPLX_API_KEY", "api.perplexity.ai"],
    ["togetherai:m", "TOGETHER_AI_API_KEY", "api.together.xyz"],
    ["together:m", "TOGETHER_AI_API_KEY", "api.together.xyz"]
  ];
  it.each(cases)("%s reads %s", async (spec, variable, host) => {
    const { seen, fetch } = recorder();
    await createProviderFromModel(spec, { env: { [variable]: "k-alias" }, fetch }).generate(request({ tools: [] }));
    expect(seen[0]!.url).toContain(host);
    expect(seen[0]!.headers.authorization).toBe("Bearer k-alias");
  });

  it("the vendor's own variable wins over the alias", async () => {
    const { seen, fetch } = recorder();
    await createProviderFromModel("google:m", { env: { GEMINI_API_KEY: "own", GOOGLE_API_KEY: "alias" }, fetch }).generate(request({ tools: [] }));
    expect(seen[0]!.headers.authorization).toBe("Bearer own");
  });

  it("a 401 with no key names every variable the route reads", async () => {
    const { fetch } = recorder(() => new Response("no", { status: 401 }));
    await expect(createProviderFromModel("google:m", { env: {}, fetch }).generate(request({ tools: [] }))).rejects.toThrow("Set GEMINI_API_KEY or GOOGLE_API_KEY");
    await expect(createProviderFromModel("perplexity:sonar", { env: {}, fetch }).generate(request({ tools: [] }))).rejects.toThrow("PPLX_API_KEY");
  });
});
