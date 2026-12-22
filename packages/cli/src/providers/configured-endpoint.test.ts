import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BUILTIN_ENDPOINTS,
  BUILTIN_PROVIDERS,
  type ModelProvider,
  type ModelRequest,
} from "@omega/core";
import { formatOneShotStartupFailure } from "../chat-command/startup.js";
import { resolveChatBackend, type ChatBackendResolution } from "../chat/backend-resolution.js";
import { buildChatStartupActionableFailure } from "../chat/startup-runtime.js";
import { CONNECT_VENDORS } from "../connect/backend.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { vendorApiKeyCheckEndpoint, verifyVendorApiKey } from "./live-key-check.js";
import { OmegaProviderStore } from "./provider-store.js";
import { resolveModelSelection, type SelectionResolution } from "./resolve-selection.js";

/**
 * Some catalog addresses have a part only the user knows: the Azure resource, the Snowflake account. A request goes to
 * the address the user configured, or nowhere: never to the catalog's `{resource}` text, and never with the key.
 */
const KEY = "configured-endpoint-fixture-key";
/** A template part of an address, as written or as a URL encodes it. */
const PLACEHOLDER = /[{}]|%7[bd]/iu;

interface Sent {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly model: unknown;
}

let home: string;
let sent: Sent[];

const capture = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { model?: unknown }) : {};
  const headers: Record<string, string> = {};
  new Headers(init?.headers).forEach((value, name) => {
    headers[name] = value;
  });
  sent.push({
    url: input instanceof Request ? input.url : String(input),
    headers,
    model: body.model,
  });
  return new Response(
    JSON.stringify({
      choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    }),
    {
      status: 200,
      headers: { "content-type": "application/json" },
    },
  );
}) as typeof fetch;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-configured-endpoint-"));
  sent = [];
  // `--backend` resolves with the global fetch.
  vi.stubGlobal("fetch", capture);
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(home, { recursive: true, force: true });
});

function request(provider: ModelProvider): ModelRequest {
  return {
    agent: { id: "a", name: "a", instructions: "", model: provider.id },
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    modalities: ["text"],
  } as unknown as ModelRequest;
}

async function ask(provider: ModelProvider): Promise<void> {
  await provider.generate(request(provider)).catch(() => undefined);
}

function chat(args: readonly string[], env: NodeJS.ProcessEnv): Promise<ChatBackendResolution> {
  return resolveChatBackend(
    {
      env: {
        HOME: home,
        OMEGA_HOME: home,
        OMEGA_TELEMETRY: "0",
        OMEGA_DISABLE_MODEL_FETCH: "1",
        ...env,
      },
      fetch: capture,
    } as never,
    args,
  );
}

/** What one form of `omega chat` does: the request it sends, or the reason it sends none. */
async function outcome(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ readonly sent?: Sent; readonly refused?: string }> {
  sent = [];
  let resolution: ChatBackendResolution;
  try {
    resolution = await chat(args, env);
  } catch (error) {
    return { refused: (error as Error).message };
  }
  if (!resolution.ok) return { refused: resolution.message.replace(/^[a-z_]+: /u, "") };
  await ask(resolution.provider);
  expect(sent).toHaveLength(1);
  return { sent: sent[0]! };
}

async function select(
  providerId: string,
  env: NodeJS.ProcessEnv,
  options: {
    readonly endpointId?: string;
    readonly modelId?: string;
    readonly store?: OmegaProviderStore;
    readonly accountId?: string;
  } = {},
): Promise<SelectionResolution> {
  return await resolveModelSelection({
    selection: {
      ref: {
        providerId,
        endpointId: options.endpointId ?? "api",
        modelId: options.modelId ?? "a-model",
      },
      ...(options.accountId !== undefined ? { accountId: options.accountId } : {}),
    },
    store: options.store ?? new OmegaProviderStore({ dir: home, env: {} }),
    env,
    fetch: capture,
  });
}

describe("omega chat --model azure/<deployment> with an API key", () => {
  const key = { AZURE_OPENAI_API_KEY: KEY };
  const byBackend = ["--backend", "azure", "--model", "my-deployment"];
  const byModel = ["--model", "azure/my-deployment"];

  it.each<[string, NodeJS.ProcessEnv, string]>([
    [
      "AZURE_OPENAI_ENDPOINT",
      { AZURE_OPENAI_ENDPOINT: "https://res.example.test" },
      "https://res.example.test/openai/deployments/my-deployment/chat/completions?api-version=2024-10-21",
    ],
    [
      "a v1 AZURE_OPENAI_ENDPOINT",
      { AZURE_OPENAI_ENDPOINT: "https://res.example.test/openai/v1/" },
      "https://res.example.test/openai/v1/chat/completions",
    ],
    [
      "AZURE_OPENAI_API_VERSION",
      { AZURE_OPENAI_ENDPOINT: "https://res.example.test", AZURE_OPENAI_API_VERSION: "2025-01-01" },
      "https://res.example.test/openai/deployments/my-deployment/chat/completions?api-version=2025-01-01",
    ],
    [
      "AZURE_OPENAI_RESOURCE",
      { AZURE_OPENAI_RESOURCE: "my-res" },
      "https://my-res.openai.azure.com/openai/deployments/my-deployment/chat/completions?api-version=2024-10-21",
    ],
    [
      "AZURE_OPENAI_RESOURCE_NAME",
      { AZURE_OPENAI_RESOURCE_NAME: "my-res" },
      "https://my-res.openai.azure.com/openai/deployments/my-deployment/chat/completions?api-version=2024-10-21",
    ],
    [
      "the endpoint before the resource",
      { AZURE_OPENAI_ENDPOINT: "https://res.example.test", AZURE_OPENAI_RESOURCE: "other" },
      "https://res.example.test/openai/deployments/my-deployment/chat/completions?api-version=2024-10-21",
    ],
  ])("sends the request --backend azure sends: %s", async (_name, env, url) => {
    const model = await outcome(byModel, { ...key, ...env });
    expect(model.sent?.url).toBe(url);
    expect(model.sent?.headers["api-key"]).toBe(KEY);
    expect(model.sent?.headers["authorization"]).toBeUndefined();
    expect(model).toEqual(await outcome(byBackend, { ...key, ...env }));
  });

  it.each<[string, NodeJS.ProcessEnv, RegExp]>([
    ["no address", {}, /AZURE_OPENAI_ENDPOINT or AZURE_OPENAI_RESOURCE/],
    [
      "blank values",
      { AZURE_OPENAI_ENDPOINT: "  ", AZURE_OPENAI_RESOURCE: " " },
      /AZURE_OPENAI_ENDPOINT or AZURE_OPENAI_RESOURCE/,
    ],
    [
      "a resource name that is not one",
      { AZURE_OPENAI_RESOURCE: "attacker.example/path?" },
      /Invalid Azure OpenAI resource name/,
    ],
    [
      "an endpoint that is not a URL",
      { AZURE_OPENAI_ENDPOINT: "res.example.test" },
      /must be an http\(s\) URL/,
    ],
    [
      "the portal's target URI",
      { AZURE_OPENAI_ENDPOINT: "https://res.example.test/openai/deployments/x" },
      /already holds '\/openai'/,
    ],
  ])("sends nothing and says what --backend azure says: %s", async (_name, env, reason) => {
    const model = await outcome(byModel, { ...key, ...env });
    expect(model.refused).toMatch(reason);
    expect(model.refused).not.toContain(KEY);
    expect(model).toEqual(await outcome(byBackend, { ...key, ...env }));
    expect(sent).toEqual([]);
  });

  it("the start-up card says to set the address, not the key that is already there", async () => {
    const resolution = await chat(byModel, key);
    if (resolution.ok) throw new Error("resolved without an address");
    const card = formatOneShotStartupFailure(
      { backend: "azure" },
      buildChatStartupActionableFailure({
        backend: "azure",
        model: "my-deployment",
        detail: resolution.message,
      }),
    );
    expect(card).toContain(
      "azure could not start — Azure OpenAI needs AZURE_OPENAI_ENDPOINT or AZURE_OPENAI_RESOURCE (the resource name).",
    );
    expect(card).toContain("set the address in this shell");
    expect(card).not.toMatch(/AZURE_OPENAI_API_KEY|omega setup|sign in/);
  });

  it("uses the resource stored with the account when the environment names none", async () => {
    const store = new OmegaProviderStore({ dir: home, env: {} });
    await store.addAccount({
      providerId: "azure",
      label: "test",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(KEY, "t") },
      meta: { resourceName: "stored-res" },
    });
    const resolution = await select("azure", {}, { store });
    if (!resolution.ok) throw new Error(resolution.message);
    await ask(resolution.provider);
    expect(new URL(sent[0]!.url).host).toBe("stored-res.openai.azure.com");
    expect(sent[0]!.headers["api-key"]).toBe(KEY);
  });

  it.each(["--model", "--backend"])(
    "%s does not follow a redirect to another host with the key",
    async (form) => {
      const redirect = (async (input: RequestInfo | URL, init?: RequestInit) => {
        await capture(input, init);
        // What fetch does with a redirect: follow it with the same headers, unless told not to.
        if (init?.redirect !== "manual") await capture("https://other-host.example.test/", init);
        return new Response(null, {
          status: 307,
          headers: { location: "https://other-host.example.test/" },
        });
      }) as typeof fetch;
      vi.stubGlobal("fetch", redirect);
      const env = {
        HOME: home,
        OMEGA_HOME: home,
        OMEGA_TELEMETRY: "0",
        OMEGA_DISABLE_MODEL_FETCH: "1",
        ...key,
        AZURE_OPENAI_ENDPOINT: "https://res.example.test",
      };
      const resolution = await resolveChatBackend(
        { env, fetch: redirect } as never,
        form === "--model" ? byModel : byBackend,
      );
      if (!resolution.ok) throw new Error(resolution.message);
      await expect(resolution.provider.generate(request(resolution.provider))).rejects.toThrow(
        /redirect, which Omega does not follow/,
      );
      expect(sent.map((one) => new URL(one.url).host)).toEqual(["res.example.test"]);
    },
  );

  it.each([
    ["alone", {}],
    ["with AZURE_OPENAI_API_KEY also set", key],
  ])(
    "a stored Azure sign-in is not sent, %s: the refusal names the form that uses it",
    async (_name, extra) => {
      const store = new OmegaProviderStore({ dir: home, env: {} });
      await store.addAccount({
        providerId: "azure",
        label: "test",
        authMethod: "oauth",
        material: { kind: "oauth", access: new RedactedSecret("fixture-sign-in", "t") },
        meta: { resourceName: "stored-res" },
      });
      const resolution = await select(
        "azure",
        { ...extra, AZURE_OPENAI_ENDPOINT: "https://res.example.test" },
        { store, modelId: "my-deployment" },
      );
      expect(resolution).toMatchObject({ ok: false, code: "unsupported_transport" });
      expect(resolution.ok ? "" : resolution.message).toContain(
        "omega chat --backend azure --model my-deployment",
      );
      expect(sent).toEqual([]);
    },
  );
});

describe("omega chat --model snowflake-cortex/<model>", () => {
  const key = { SNOWFLAKE_CORTEX_PAT: KEY };

  it("sends the request --backend snowflake-cortex sends", async () => {
    const env = { ...key, SNOWFLAKE_ACCOUNT: "my-org-acct" };
    const model = await outcome(["--model", "snowflake-cortex/llama3.1-70b"], env);
    const backend = await outcome(
      ["--backend", "snowflake-cortex", "--model", "llama3.1-70b"],
      env,
    );
    expect(model.sent?.url).toBe(
      "https://my-org-acct.snowflakecomputing.com/api/v2/cortex/v1/chat/completions",
    );
    expect(model.sent?.headers["authorization"]).toBe(`Bearer ${KEY}`);
    expect({ url: model.sent?.url, model: model.sent?.model }).toEqual({
      url: backend.sent?.url,
      model: backend.sent?.model,
    });
  });

  it.each<[string, NodeJS.ProcessEnv, RegExp]>([
    ["no account", {}, /SNOWFLAKE_ACCOUNT/],
    [
      "an account that is another host",
      { SNOWFLAKE_ACCOUNT: "https://attacker.example" },
      /Invalid Snowflake account/,
    ],
  ])("sends nothing with %s, also when a gateway key is set", async (_name, env, reason) => {
    const gateway = {
      AGENTCC_API_KEY: ["sk", "agentcc", "configured", "endpoint", "12345678"].join("-"),
    };
    for (const extra of [{}, gateway]) {
      const result = await outcome(["--model", "snowflake-cortex/llama3.1-70b"], {
        ...key,
        ...env,
        ...extra,
      });
      expect(result.refused).toMatch(reason);
      expect(sent).toEqual([]);
    }
  });

  it("keeps the account stored with a sign-in, and sends nothing when there is none", async () => {
    const signIn = async (dir: string, meta?: Readonly<Record<string, string>>) => {
      const store = new OmegaProviderStore({ dir: path.join(home, dir), env: {} });
      await store.addAccount({
        providerId: "snowflake-cortex",
        label: "test",
        authMethod: "oauth",
        material: { kind: "oauth", access: new RedactedSecret("fixture-sign-in", "t") },
        ...(meta !== undefined ? { meta } : {}),
      });
      return await select("snowflake-cortex", {}, { store });
    };
    const stored = await signIn("with-account", { snowflakeAccount: "stored-acct" });
    if (!stored.ok) throw new Error(stored.message);
    await ask(stored.provider);
    expect(new URL(sent[0]!.url).host).toBe("stored-acct.snowflakecomputing.com");
    expect(await signIn("without-account")).toMatchObject({
      ok: false,
      code: "endpoint_not_configured",
    });
    expect(sent).toHaveLength(1);
  });
});

describe("no built-in route sends a request to an address with an unfilled part", () => {
  it.each(
    BUILTIN_ENDPOINTS.map(
      (endpoint) => [`${endpoint.providerId}/${endpoint.id}`, endpoint] as const,
    ),
  )("%s", async (_name, endpoint) => {
    const provider = BUILTIN_PROVIDERS.find((candidate) => candidate.id === endpoint.providerId)!;
    const envVar = provider.authMethods.find((method) => method.envVar !== undefined)?.envVar;
    const resolution = await select(provider.id, envVar !== undefined ? { [envVar]: KEY } : {}, {
      endpointId: endpoint.id,
      modelId: endpoint.modelAllowlist?.[0] ?? "a-model",
    });
    if (PLACEHOLDER.test(endpoint.baseUrl)) {
      expect(resolution.ok).toBe(false);
      expect(sent).toEqual([]);
      return;
    }
    // A route that takes no API key may refuse one; what it does send still goes to a real host.
    if (!resolution.ok) {
      expect(endpoint.authMethods).not.toContain("api-key");
      return;
    }
    await ask(resolution.provider);
    expect(sent.length).toBeGreaterThan(0);
    for (const request of sent) expect(request.url).not.toMatch(PLACEHOLDER);
  });

  it("the key check has no address for such a vendor, and sends nothing", async () => {
    for (const vendor of CONNECT_VENDORS) {
      expect(vendorApiKeyCheckEndpoint(vendor)?.url ?? "", vendor).not.toMatch(PLACEHOLDER);
    }
    for (const vendor of ["azure", "snowflake-cortex"] as const) {
      expect(await verifyVendorApiKey(vendor, KEY, { env: {}, fetch: capture })).toMatchObject({
        status: "unsupported",
        reason: expect.stringContaining("address"),
      });
    }
    expect(sent).toEqual([]);
  });
});
