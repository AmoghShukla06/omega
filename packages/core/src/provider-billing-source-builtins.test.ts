import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import * as ts from "typescript";
import * as core from "./index.js";
import { nativeProtocolVendors } from "./native-protocol-registry.js";
import { ONE_KEY_OWN_ROUTE_KEY_ENV } from "./one-key-gateway.js";
import type { ModelProvider } from "./types.js";

// Construction-only probes: no inference, token exchange, real credential file or network.
// Mock the file boundary, not an ESM namespace spy; every provider implementation remains real.
vi.mock("./vertex-credentials.js", async (original) => {
  const actual = await original<typeof import("./vertex-credentials.js")>();
  return { ...actual, requireVertexCredentialsPath: (env: Record<string, string | undefined>) => {
    if (env.OMEGA_VERTEX_CREDS === "/__omega_billing_fixture__/vertex.json") return env.OMEGA_VERTEX_CREDS;
    throw new Error("Unexpected credential lookup in billing construction probe");
  } };
});
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual, readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
    if (String(args[0]) === "/__omega_billing_fixture__/vertex.json") {
      return JSON.stringify({ client_email: "fixture@example.invalid", private_key: "not-a-private-key", project_id: "billing-fixture" });
    }
    return actual.readFileSync(...args);
  } };
});
vi.mock("./native-protocol-registry.js", async (original) => {
  const actual = await original<typeof import("./native-protocol-registry.js")>();
  return { ...actual, nativeProtocolRoute: (vendor: string) => vendor === "billing-custom-fixture"
    ? () => ({ id: "custom-undeclared", supports: ["text"] as const, generate: async () => ({ content: "unused" }) })
    : actual.nativeProtocolRoute(vendor) };
});

const noFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => { throw new Error("Construction must not dispatch"); });
const env = (): Record<string, string | undefined> => ({
  OMEGA_VERTEX_CREDS: "/__omega_billing_fixture__/vertex.json",
  GOOGLE_CLOUD_PROJECT: "billing-fixture",
  GOOGLE_CLOUD_LOCATION: "global",
  AZURE_OPENAI_ENDPOINT: "https://billing-fixture.example.invalid",
  WATSONX_AI_APIKEY: "synthetic-billing-fixture",
  WATSONX_AI_PROJECT_ID: "billing-fixture",
  AICORE_SERVICE_KEY: JSON.stringify({ clientid: "fixture", clientsecret: "synthetic-not-a-secret", url: "https://auth.example.invalid", serviceurls: { AI_API_URL: "https://api.example.invalid" } })
});
const options = () => ({
  id: "billing-fixture", model: "billing-probe", baseUrl: "https://billing.example.invalid/v1",
  endpoint: "https://billing.example.invalid", deployment: "billing-probe", apiUrl: "https://billing.example.invalid",
  project: "billing-fixture", projectId: "billing-fixture", location: "global",
  authMode: "apiKey" as const, token: async () => "synthetic-billing-fixture", tokenSource: async () => "synthetic-billing-fixture",
  fetch: noFetch, env: env()
});
beforeEach(() => { noFetch.mockClear(); vi.stubGlobal("fetch", noFetch); });
afterEach(() => { expect(noFetch).not.toHaveBeenCalled(); vi.unstubAllGlobals(); core.resetKnownSecretValuesSourcesForTests(); });

// Enumerate actual public classes, not a copied list of vendors or constructors.
const constructors = Object.entries(core as unknown as Record<string, unknown>).filter((entry): entry is [string, new (...args: never[]) => ModelProvider] =>
  typeof entry[1] === "function" && typeof entry[1].prototype?.generate === "function"
);
const providerTypes = new Set(["ModelProvider", ...constructors.map(([name]) => name)]);
const exportsByName = core as unknown as Record<string, unknown>;
function isProviderReturn(node: ts.TypeNode | undefined): boolean {
  return node !== undefined && (ts.isTypeReferenceNode(node) && providerTypes.has(node.typeName.getText())
    || ts.isUnionTypeNode(node) && node.types.some(isProviderReturn));
}
// Source signatures plus the runtime root exports enumerate public physical factories/presets.
// An added exported factory is discovered automatically; a new calling convention must get a fixture.
// Wrappers accepting an injected ModelProvider or a provider list are not new funding identities.
const factories: { name: string; parameters: readonly string[] }[] = [];
function* sourceFiles(directory = new URL(".", import.meta.url), prefix = ""): Generator<string> {
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory()) yield* sourceFiles(new URL(`${entry.name}/`, directory), `${prefix}${entry.name}/`);
    else if (entry.isFile()) yield `${prefix}${entry.name}`;
  }
}
for (const file of sourceFiles()) {
  if (!file.endsWith(".ts") || file.endsWith(".test.ts") || file.endsWith(".d.ts")) continue;
  const text = readFileSync(new URL(file, import.meta.url), "utf8");
  if (!text.includes("export function")) continue;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  for (const node of source.statements) {
    if (!ts.isFunctionDeclaration(node) || node.name === undefined || !isProviderReturn(node.type)) continue;
    if (!node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue;
    const name = node.name.text;
    if (typeof exportsByName[name] !== "function") continue;
    if (node.parameters.some((parameter) => /\bModelProvider\b/.test(parameter.type?.getText(source) ?? ""))) continue;
    if (node.body?.getText(source).includes("options.providers")) continue;
    factories.push({ name, parameters: node.parameters.map((parameter) => parameter.name.getText(source)) });
  }
}
function factoryArgs(name: string, parameters: readonly string[]): unknown[] {
  if (parameters.length === 0) return [];
  if (parameters[0] === "subtasks" || parameters[0] === "recordings") return [[]];
  if (name === "echoModel") return ["renamed-billing-echo"];
  if (name === "createClthFusionProvider") {
    return [{ config: { model: "billing-probe", baseUrl: "https://models.example/v1", apiMode: "chat" }, sessionId: "billing-probe", fetch: noFetch }];
  }
  if (name === "createProviderFromModel") return ["openai:billing-probe", { env: {}, fetch: noFetch, retry: false, oneKey: false }];
  if (name === "createNativeProtocolProviderFromModelSpec") return ["cohere", "cohere:billing-probe", "billing-probe", env(), { fetch: noFetch }];
  if (parameters[0] === "modelSpec") {
    // Adapters are arguments, not the enumeration: every discovered export must be constructed.
    const prefixes: Record<string, string> = {
      createCohereProviderFromModelSpec: "cohere", createSapAiCoreProviderFromModelSpec: "sap-ai-core",
      createWatsonxProviderFromModelSpec: "watsonx", createVertexAnthropicProviderFromModelSpec: "vertex-anthropic"
    };
    const prefix = prefixes[name];
    if (prefix === undefined) throw new Error(`Add construction arguments for discovered factory ${name}`);
    return [`${prefix}:billing-probe`, "billing-probe", env(), { fetch: noFetch }];
  }
  if (parameters.length === 1 && parameters[0] === "options") return [options()];
  throw new Error(`Add construction arguments for discovered factory ${name}`);
}
function caller(provider: ModelProvider | undefined, label: string): void {
  expect.soft(provider, label).toBeDefined();
  expect.soft(provider?.billingSource, label).toBe("caller");
  if (provider !== undefined) {
    expect.soft(core.createRetryingModelProvider(provider).billingSource, `${label} retry`).toBe("caller");
    expect.soft(core.withModelProviderOperationDeadline(provider, 1_000).billingSource, `${label} deadline`).toBe("caller");
  }
}

const prefixes = [...new Set([
  ...core.BUILTIN_PROVIDERS.flatMap((provider) => [provider.id, ...(provider.aliases ?? [])]),
  ...core.MODELS_DEV_PROVIDERS.map((provider) => provider.id),
  ...core.MODEL_STRING_ONLY_VENDOR_IDS, ...nativeProtocolVendors(), ...Object.keys(ONE_KEY_OWN_ROUTE_KEY_ENV)
])].sort();
function routeFor(prefix: string) {
  const entry = core.findModelsDevProvider(prefix);
  const registry = entry === undefined ? core.registryVendorRoute(prefix) : undefined;
  const catalog = entry ?? (registry?.kind === "catalog" ? core.findModelsDevProvider(registry.catalogId) : undefined);
  const route = catalog === undefined ? undefined : core.modelsDevRoute(catalog);
  return { registry, route, supported: core.isHandRoutedModelVendor(prefix) || registry?.kind === "direct" || route?.ok === true };
}

describe("built-in funding declarations are complete at every public construction surface", () => {
  it("enumerates every exported concrete ModelProvider class without a vendor hand list", () => {
    expect(constructors.length).toBeGreaterThan(0);
    for (const [name, Constructor] of constructors) {
      const construct = Constructor as unknown as new (...args: unknown[]) => ModelProvider;
      caller(new construct(options(), core.ChatCompletionsCompatibleProvider), name);
    }
  });
  it("enumerates every exported physical factory and preset from its source signature", () => {
    expect(factories.length).toBeGreaterThan(0);
    expect(new Set(factories.map(({ name }) => name)).size).toBe(factories.length);
    for (const { name, parameters } of factories) {
      const factory = exportsByName[name] as (...args: unknown[]) => ModelProvider | undefined;
      caller(factory(...factoryArgs(name, parameters)), name);
    }
  });
  it("constructs every built-in endpoint directly, including account and native Vertex presets", () => {
    expect(core.BUILTIN_ENDPOINTS.length).toBeGreaterThan(0);
    for (const endpoint of core.BUILTIN_ENDPOINTS) {
      const configured = { ...options(), model: endpoint.defaultModel ?? "billing-probe", baseUrl: endpoint.baseUrl };
      let provider: ModelProvider;
      switch (endpoint.transport) {
        case "chat-completions": provider = new core.ChatCompletionsCompatibleProvider(configured); break;
        case "responses": provider = new core.StructuredResponsesProvider(configured); break;
        case "anthropic-messages": provider = new core.AnthropicMessagesProvider(configured); break;
        case "vertex-gemini-stream": provider = core.createVertexGeminiStreamingProvider(configured); break;
        default: throw new Error(`Add a construction probe for endpoint transport ${endpoint.transport}`);
      }
      caller(provider, `${endpoint.providerId}/${endpoint.id}`);
    }
  });
  it("enumerates all registry, catalog, native and own-key prefixes; unsupported routes explicitly refuse", () => {
    expect(prefixes.length).toBeGreaterThan(0);
    for (const prefix of prefixes) {
      const { registry, route, supported } = routeFor(prefix);
      const configuredEnv = env();
      for (const name of route?.ok ? route.urlEnv : registry?.kind === "direct" ? registry.urlEnv : []) {
        configuredEnv[name] = "https://billing.example.invalid";
      }
      for (const retry of [false, true] as const) {
        const construct = () => core.createProviderFromModel(`${prefix}:billing-probe`, { env: configuredEnv, fetch: noFetch, retry, oneKey: false });
        if (supported) caller(construct(), `${prefix} retry=${retry}`);
        else expect(construct, `${prefix} must refuse, not yield an unknown built-in`).toThrow(/Unknown model vendor|has no route in Omega/);
      }
    }
  });
  it("constructs every registered native route before the model-string wrapper", () => {
    expect(nativeProtocolVendors().length).toBeGreaterThan(0);
    for (const vendor of nativeProtocolVendors()) {
      caller(core.createNativeProtocolProviderFromModelSpec(vendor, `${vendor}:billing-probe`, "billing-probe", env(), { fetch: noFetch }), vendor);
    }
  });
  it("keeps the actual one-key route managed before and after default retry wrapping", () => {
    for (const retry of [false, true] as const) {
      const provider = core.createProviderFromModel("futureagi:openai/billing-probe", {
        env: { AGENTCC_API_KEY: "sk-agentcc-billing-synthetic-fixture", AGENTCC_BASE_URL: "https://billing.example.invalid/v1" }, fetch: noFetch, retry
      });
      expect(provider.billingSource).toBe("managed");
      expect(core.withModelProviderOperationDeadline(provider, 1_000).billingSource).toBe("managed");
    }
  });
  it("does not relabel an undeclared custom native route as a caller-funded built-in", () => {
    for (const retry of [false, true] as const) {
      const provider = core.createProviderFromModel("billing-custom-fixture:probe", { env: {}, fetch: noFetch, retry, oneKey: false });
      expect(provider.billingSource).toBeUndefined();
    }
  });
  it("keeps an undeclared custom object unknown through declaration-preserving wrappers", () => {
    const provider: ModelProvider = { id: "custom", supports: ["text"], generate: async () => ({ content: "unused" }) };
    expect(provider.billingSource).toBeUndefined();
    expect(core.createRetryingModelProvider(provider).billingSource).toBeUndefined();
    expect(core.withModelProviderOperationDeadline(provider, 1_000).billingSource).toBeUndefined();
  });
});
