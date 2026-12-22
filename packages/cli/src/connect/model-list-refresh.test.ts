import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { modelRowsForVendor } from "../chat/tui/model-catalog.js";
import { forgetLocalServerProbes } from "./local-server-probe.js";
import {
  MODEL_LIST_REFRESH_TTL_MS,
  formatModelListRefresh,
  loadCachedModelList,
  modelsRefreshCommand,
  refreshModelList,
} from "./model-list-refresh.js";
import {
  MODEL_LIST_CACHE_FILE,
  NEW_MODEL_MARK_MS,
  catalogModelIdsForVendor,
  isNewCatalogModel,
  providerListedLimits,
  resetModelsDevRefreshCache,
  resetProviderListedModels,
} from "./models-dev.js";
import { RedactedSecret } from "./redacted-secret.js";
import { OmegaConnectStore } from "./store.js";

// Synthetic keys: each one must reach only its own provider's host, and never the cache or the output.
const KEYS = {
  OPENAI_API_KEY: "sk-test-openai-0001",
  GEMINI_API_KEY: "gm-test-gemini-0002",
  ANTHROPIC_API_KEY: "sk-ant-api-test-0003",
  OPENROUTER_API_KEY: "or-test-openrouter-0004",
} as const;

interface Call {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly redirect?: string;
}

interface Lists {
  modelsDev?: Record<
    string,
    { models: Record<string, { cost?: { input: number; output: number } }> }
  >;
  openai?: readonly string[];
  openrouter?: readonly (string | { id: string; context_length?: number })[];
  google?: readonly { name: string; methods?: readonly string[] }[];
  anthropic?: readonly string[];
  ollama?: readonly string[];
  /** Hosts that answer with this HTTP status instead. */
  status?: Readonly<Record<string, number>>;
  /** Every request rejects (no network). */
  down?: boolean;
}

const BASE_DEV = {
  openai: { models: { "gpt-live-a": { cost: { input: 1, output: 2 } } } },
  anthropic: { models: { "claude-live-a": { cost: { input: 3, output: 15 } } } },
  google: { models: { "gemini-live-a": { cost: { input: 0.1, output: 0.4 } } } },
  openrouter: { models: { "vendor/live-a": { cost: { input: 1, output: 1 } } } },
};

/** A fetch that answers each listing endpoint from `lists` and records every request. */
function fakeNetwork(lists: Lists): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const respond = (status: number, body: unknown): Response =>
    ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push({
      url,
      headers: { ...((init?.headers as Record<string, string> | undefined) ?? {}) },
      ...(init?.redirect !== undefined ? { redirect: init.redirect } : {}),
    });
    if (lists.down === true) throw new TypeError("fetch failed");
    const host = new URL(url).host;
    const forced = lists.status?.[host];
    if (forced !== undefined) return respond(forced, { error: "nope" });
    if (url === "https://models.dev/api.json") return respond(200, lists.modelsDev ?? BASE_DEV);
    if (url.startsWith("https://api.openai.com/v1/models"))
      return respond(200, { data: (lists.openai ?? []).map((id) => ({ id })) });
    if (url.startsWith("https://openrouter.ai/api/v1/models"))
      return respond(200, { data: (lists.openrouter ?? []).map((model) => typeof model === "string" ? { id: model } : model) });
    if (url.startsWith("https://generativelanguage.googleapis.com/v1beta/models")) {
      return respond(200, {
        models: (lists.google ?? []).map((m) => ({
          name: m.name,
          supportedGenerationMethods: m.methods ?? ["generateContent"],
        })),
      });
    }
    if (url.startsWith("https://api.anthropic.com/v1/models"))
      return respond(200, { data: (lists.anthropic ?? []).map((id) => ({ id })), has_more: false });
    if (url.endsWith("/api/tags")) {
      if (lists.ollama === undefined) throw new TypeError("connect ECONNREFUSED");
      return respond(200, { models: lists.ollama.map((name) => ({ name })) });
    }
    throw new Error(`unexpected request ${url}`);
  };
  return { fetch: impl as typeof fetch, calls };
}

function home(): string {
  return mkdtempSync(path.join(tmpdir(), "model-list-"));
}

afterEach(() => {
  resetModelsDevRefreshCache();
  resetProviderListedModels();
  forgetLocalServerProbes();
});

describe("refreshModelList: merge", () => {
  it("keeps provider-reported context limits with the model-list cache", async () => {
    const dir = home();
    const net = fakeNetwork({
      openrouter: [{ id: "vendor/live-window", context_length: 262_144 }]
    });
    await refreshModelList({
      env: { OPENROUTER_API_KEY: KEYS.OPENROUTER_API_KEY },
      fetch: net.fetch,
      homeDir: dir,
      now: () => 1_000,
      trigger: "manual"
    });

    expect(providerListedLimits("openrouter", "vendor/live-window")?.contextTokens).toEqual({
      value: 262_144,
      source: "provider"
    });
    const cache = JSON.parse(readFileSync(path.join(dir, MODEL_LIST_CACHE_FILE), "utf8")) as {
      limits?: { openrouter?: { "vendor/live-window"?: { contextTokens?: { value?: number } } } };
    };
    expect(cache.limits?.openrouter?.["vendor/live-window"]?.contextTokens?.value).toBe(262_144);
  });

  it("merges models.dev with each connected provider's own list, and the first answers are a baseline", async () => {
    const dir = home();
    const net = fakeNetwork({
      openai: [
        "gpt-live-a",
        "gpt-live-provider-only",
        "text-embedding-3-small",
        "whisper-1",
        "gpt-realtime",
      ],
      google: [
        { name: "models/gemini-live-provider-only" },
        { name: "models/embedding-001", methods: ["embedContent"] },
      ],
      anthropic: ["claude-live-provider-only"],
      openrouter: ["vendor/live-provider-only"],
    });
    const result = await refreshModelList({
      env: { ...KEYS },
      fetch: net.fetch,
      homeDir: dir,
      now: () => 1_000,
      trigger: "manual",
    });

    expect(result.status).toBe("refreshed");
    // models.dev ids first, then the ids only the provider listed
    expect(catalogModelIdsForVendor("openai")).toEqual(["gpt-live-a", "gpt-live-provider-only"]);
    expect(catalogModelIdsForVendor("google")).toEqual([
      "gemini-live-a",
      "gemini-live-provider-only",
    ]);
    expect(catalogModelIdsForVendor("anthropic")).toEqual([
      "claude-live-a",
      "claude-live-provider-only",
    ]);
    expect(catalogModelIdsForVendor("openrouter")).toEqual([
      "vendor/live-a",
      "vendor/live-provider-only",
    ]);
    // a source's first answer is the baseline: nothing is called new yet
    expect(result.addedCount).toBe(0);
    expect(result.sources.map((s) => [s.source, s.status, s.baseline])).toEqual([
      ["models.dev", "ok", true],
      ["openai", "ok", true],
      ["openrouter", "ok", true],
      ["google", "ok", true],
      ["anthropic", "ok", true],
    ]);
    expect(formatModelListRefresh(result)).toContain("model list updated: +0 new");
    expect(formatModelListRefresh(result)).toContain(
      "first answer from models.dev, openai, openrouter, google, anthropic",
    );
  });

  it("a second refresh marks what it added as new, names it, and the mark expires after the window", async () => {
    const dir = home();
    const t = Date.now(); // the picker rows read the real clock, so the marks are stamped near it
    const first = fakeNetwork({ openai: ["gpt-live-a"] });
    await refreshModelList({
      env: { OPENAI_API_KEY: KEYS.OPENAI_API_KEY },
      fetch: first.fetch,
      homeDir: dir,
      now: () => t - 1_000,
      trigger: "manual",
    });

    const second = fakeNetwork({
      modelsDev: {
        ...BASE_DEV,
        openai: {
          models: { ...BASE_DEV.openai.models, "gpt-live-b": { cost: { input: 2, output: 8 } } },
        },
      },
      openai: ["gpt-live-a", "gpt-live-c"],
    });
    const result = await refreshModelList({
      env: { OPENAI_API_KEY: KEYS.OPENAI_API_KEY },
      fetch: second.fetch,
      homeDir: dir,
      now: () => t,
      trigger: "manual",
    });

    expect(result.status).toBe("refreshed");
    expect(result.added.openai).toEqual(["gpt-live-b", "gpt-live-c"]);
    expect(result.addedCount).toBe(2);
    expect(formatModelListRefresh(result).split("\n")[0]).toBe(
      "model list updated: +2 new (gpt-live-b, gpt-live-c)",
    );
    expect(isNewCatalogModel("openai", "gpt-live-c", t)).toBe(true);
    expect(isNewCatalogModel("openai", "gpt-live-a", t)).toBe(false);

    // the picker rows: new ids are marked, a priced one shows its price, an unpriced one says "price unknown"
    const rows = modelRowsForVendor("openai", "gpt-live-a", undefined, {
      "gpt-live-a": { inputPer1MUsd: 1, outputPer1MUsd: 2, provisional: true },
      "gpt-live-b": { inputPer1MUsd: 2, outputPer1MUsd: 8, provisional: true },
    });
    const row = (id: string) => rows.find((r) => r.id === id);
    expect(row("gpt-live-b")).toMatchObject({ isNew: true });
    expect(row("gpt-live-b")?.priceUnknown).toBeUndefined();
    expect(row("gpt-live-c")).toMatchObject({ isNew: true, priceUnknown: true });
    expect(row("gpt-live-a")?.isNew).toBeUndefined();

    // a fresh process reads the marks from the cache; past the window they are gone
    resetProviderListedModels();
    await loadCachedModelList({ homeDir: dir, now: () => t });
    expect(catalogModelIdsForVendor("openai")).toContain("gpt-live-c");
    expect(isNewCatalogModel("openai", "gpt-live-c", t)).toBe(true);
    expect(isNewCatalogModel("openai", "gpt-live-c", t + NEW_MODEL_MARK_MS + 1)).toBe(false);
    resetProviderListedModels();
    await loadCachedModelList({ homeDir: dir, now: () => t + NEW_MODEL_MARK_MS + 1 });
    expect(isNewCatalogModel("openai", "gpt-live-c", t)).toBe(false);
  });
});

describe("refreshModelList: TTL", () => {
  it("the launch refresh runs at most every 6 hours; a manual refresh always runs", async () => {
    const dir = home();
    const env = { OPENAI_API_KEY: KEYS.OPENAI_API_KEY };
    const t0 = 10_000;
    const first = fakeNetwork({ openai: ["gpt-live-a"] });
    expect(
      (await refreshModelList({ env, fetch: first.fetch, homeDir: dir, now: () => t0 })).status,
    ).toBe("refreshed");
    expect(first.calls.length).toBeGreaterThan(0);

    const inside = fakeNetwork({ openai: ["gpt-live-a"] });
    const cached = await refreshModelList({
      env,
      fetch: inside.fetch,
      homeDir: dir,
      now: () => t0 + MODEL_LIST_REFRESH_TTL_MS - 1,
    });
    expect(cached.status).toBe("cached");
    expect(inside.calls).toEqual([]);
    // the cached provider list is still what the picker shows
    expect(catalogModelIdsForVendor("openai")).toContain("gpt-live-a");

    const manual = fakeNetwork({ openai: ["gpt-live-a"] });
    expect(
      (
        await refreshModelList({
          env,
          fetch: manual.fetch,
          homeDir: dir,
          now: () => t0 + 1,
          trigger: "manual",
        })
      ).status,
    ).toBe("refreshed");
    expect(manual.calls.length).toBeGreaterThan(0);

    const after = fakeNetwork({ openai: ["gpt-live-a"] });
    expect(
      (
        await refreshModelList({
          env,
          fetch: after.fetch,
          homeDir: dir,
          now: () => t0 + 1 + MODEL_LIST_REFRESH_TTL_MS,
        })
      ).status,
    ).toBe("refreshed");
    expect(after.calls.length).toBeGreaterThan(0);
  });
});

describe("refreshModelList: offline", () => {
  it.each([{ OMEGA_OFFLINE: "1" }, { OMEGA_MODELS_DEV_REFRESH: "0" }])(
    "%o makes no request at all and keeps the cached list",
    async (offline) => {
      const dir = home();
      const online = fakeNetwork({ openai: ["gpt-live-provider-only"] });
      await refreshModelList({
        env: { OPENAI_API_KEY: KEYS.OPENAI_API_KEY },
        fetch: online.fetch,
        homeDir: dir,
        now: () => 1_000,
        trigger: "manual",
      });
      resetProviderListedModels();
      resetModelsDevRefreshCache();

      const net = fakeNetwork({ openai: ["gpt-live-other"], ollama: ["llama-local"] });
      const result = await refreshModelList({
        env: { ...KEYS, ...offline },
        fetch: net.fetch,
        homeDir: dir,
        trigger: "manual",
      });
      expect(result.status).toBe("offline");
      expect(net.calls).toEqual([]);
      expect(catalogModelIdsForVendor("openai")).toContain("gpt-live-provider-only");
      expect(formatModelListRefresh(result)).toMatch(/^model list not refreshed: offline mode/u);
    },
  );
});

describe("refreshModelList: a failed refresh keeps the old list", () => {
  it("every source failing keeps every previous list and says so", async () => {
    const dir = home();
    const env = { OPENAI_API_KEY: KEYS.OPENAI_API_KEY, GEMINI_API_KEY: KEYS.GEMINI_API_KEY };
    const ok = fakeNetwork({
      openai: ["gpt-live-provider-only"],
      google: [{ name: "models/gemini-live-provider-only" }],
    });
    await refreshModelList({
      env,
      fetch: ok.fetch,
      homeDir: dir,
      now: () => 1_000,
      trigger: "manual",
    });
    const cacheBefore = JSON.parse(readFileSync(path.join(dir, MODEL_LIST_CACHE_FILE), "utf8")) as {
      providers: unknown;
    };

    const down = fakeNetwork({ down: true });
    const result = await refreshModelList({
      env,
      fetch: down.fetch,
      homeDir: dir,
      now: () => 2_000,
      trigger: "manual",
    });
    expect(result.status).toBe("failed");
    expect(catalogModelIdsForVendor("openai")).toEqual(["gpt-live-a", "gpt-live-provider-only"]);
    expect(catalogModelIdsForVendor("google")).toEqual([
      "gemini-live-a",
      "gemini-live-provider-only",
    ]);
    const cacheAfter = JSON.parse(readFileSync(path.join(dir, MODEL_LIST_CACHE_FILE), "utf8")) as {
      providers: unknown;
    };
    expect(cacheAfter.providers).toEqual(cacheBefore.providers);
    const text = formatModelListRefresh(result);
    expect(text.split("\n")[0]).toBe("model list refresh failed: kept the previous list.");
    expect(text).toContain("openai failed (network error; kept its previous list)");
  });

  it("one provider failing keeps its own previous list while the others update", async () => {
    const dir = home();
    const env = { OPENAI_API_KEY: KEYS.OPENAI_API_KEY, GEMINI_API_KEY: KEYS.GEMINI_API_KEY };
    await refreshModelList({
      env,
      fetch: fakeNetwork({ openai: ["gpt-live-old"], google: [{ name: "models/gemini-live-old" }] })
        .fetch,
      homeDir: dir,
      trigger: "manual",
    });
    const result = await refreshModelList({
      env,
      fetch: fakeNetwork({
        openai: ["gpt-live-new"],
        google: [{ name: "models/gemini-live-new" }],
        status: { "api.openai.com": 401 },
      }).fetch,
      homeDir: dir,
      trigger: "manual",
    });
    expect(result.status).toBe("refreshed");
    expect(result.sources.find((s) => s.source === "openai")).toMatchObject({
      status: "failed",
      reason: "HTTP 401",
    });
    expect(catalogModelIdsForVendor("openai")).toContain("gpt-live-old");
    expect(catalogModelIdsForVendor("google")).toContain("gemini-live-new");
    expect(catalogModelIdsForVendor("google")).not.toContain("gemini-live-old");
  });
});

describe("refreshModelList: credentials", () => {
  it("each key goes only to its own provider's host, redirects are refused, and no key is cached or printed", async () => {
    const dir = home();
    const net = fakeNetwork({
      openai: ["gpt-live-a"],
      google: [{ name: "models/gemini-live-a" }],
      anthropic: ["claude-live-a"],
      openrouter: ["vendor/live-a"],
    });
    const result = await refreshModelList({
      env: { ...KEYS },
      fetch: net.fetch,
      homeDir: dir,
      trigger: "manual",
    });

    const keyHeaders = ["authorization", "x-goog-api-key", "x-api-key"];
    for (const call of net.calls) {
      const host = new URL(call.url).host;
      const sent = Object.entries(call.headers).filter(([name]) =>
        keyHeaders.includes(name.toLowerCase()),
      );
      const allowed: Record<string, readonly string[]> = {
        "api.openai.com": [`authorization=Bearer ${KEYS.OPENAI_API_KEY}`],
        "generativelanguage.googleapis.com": [`x-goog-api-key=${KEYS.GEMINI_API_KEY}`],
        "api.anthropic.com": [`x-api-key=${KEYS.ANTHROPIC_API_KEY}`],
      };
      expect(
        sent.map(([name, value]) => `${name}=${value}`),
        host,
      ).toEqual(allowed[host] ?? []);
      // the key is never in a URL
      for (const key of Object.values(KEYS)) expect(call.url).not.toContain(key);
      if (allowed[host] !== undefined || host === "openrouter.ai")
        expect(call.redirect, host).toBe("error");
    }
    expect(net.calls.some((c) => new URL(c.url).host === "openrouter.ai")).toBe(true);

    const visible = [
      JSON.stringify(result),
      formatModelListRefresh(result),
      readFileSync(path.join(dir, MODEL_LIST_CACHE_FILE), "utf8"),
    ].join("\n");
    for (const key of Object.values(KEYS)) expect(visible).not.toContain(key);
  });

  it.skipIf(process.platform === "win32")("writes the cache 0600", async () => {
    const dir = home();
    await refreshModelList({
      env: { OPENAI_API_KEY: KEYS.OPENAI_API_KEY },
      fetch: fakeNetwork({ openai: ["gpt-live-a"] }).fetch,
      homeDir: dir,
      trigger: "manual",
    });
    expect(statSync(path.join(dir, MODEL_LIST_CACHE_FILE)).mode & 0o777).toBe(0o600);
  });

  it("never sends a ChatGPT or Claude sign-in token: those routes are not asked", async () => {
    const dir = home();
    const store = new OmegaConnectStore({ dir });
    await store.setCredential({
      vendor: "openai",
      authMode: "oauth",
      secret: new RedactedSecret("chatgpt-access-token-test"),
      source: "login",
    });
    await store.setCredential({
      vendor: "anthropic",
      authMode: "oauth",
      secret: new RedactedSecret("sk-ant-oat-claude-token-test"),
      source: "login",
    });
    const net = fakeNetwork({});
    const result = await refreshModelList({
      env: {},
      fetch: net.fetch,
      homeDir: dir,
      trigger: "manual",
    });
    const hosts = net.calls.map((c) => new URL(c.url).host);
    expect(hosts).not.toContain("api.openai.com");
    expect(hosts).not.toContain("api.anthropic.com");
    expect(result.sources.find((s) => s.source === "openai")).toMatchObject({ status: "skipped" });
    expect(result.sources.find((s) => s.source === "openai")?.reason).toMatch(/ChatGPT sign-in/u);
    expect(result.sources.find((s) => s.source === "anthropic")).toBeUndefined();
    for (const call of net.calls)
      expect(JSON.stringify(call)).not.toMatch(/chatgpt-access-token-test|claude-token-test/u);
  });

  it("an sk-ant-oat value in ANTHROPIC_API_KEY is not sent", async () => {
    const net = fakeNetwork({});
    const result = await refreshModelList({
      env: { ANTHROPIC_API_KEY: "sk-ant-oat-test-value" },
      fetch: net.fetch,
      homeDir: home(),
      trigger: "manual",
    });
    expect(net.calls.map((c) => new URL(c.url).host)).not.toContain("api.anthropic.com");
    expect(result.sources.find((s) => s.source === "anthropic")).toMatchObject({
      status: "skipped",
    });
  });

  it("a base-URL override means the key belongs to another host: that provider is skipped", async () => {
    const net = fakeNetwork({});
    const result = await refreshModelList({
      env: {
        OPENAI_API_KEY: KEYS.OPENAI_API_KEY,
        OPENAI_BASE_URL: "https://llm.example.test/v1",
        ANTHROPIC_API_KEY: KEYS.ANTHROPIC_API_KEY,
        ANTHROPIC_BASE_URL: "https://proxy.example.test",
      },
      fetch: net.fetch,
      homeDir: home(),
      trigger: "manual",
    });
    const hosts = net.calls.map((c) => new URL(c.url).host);
    expect(hosts).not.toContain("api.openai.com");
    expect(hosts).not.toContain("api.anthropic.com");
    expect(hosts).not.toContain("llm.example.test");
    expect(result.sources.filter((s) => s.status === "skipped").map((s) => s.source)).toEqual([
      "openai",
      "anthropic",
    ]);
  });

  it("an unconnected provider is not asked; a local Ollama is asked on a manual refresh and stays quiet when absent", async () => {
    const startup = fakeNetwork({});
    await refreshModelList({ env: {}, fetch: startup.fetch, homeDir: home() });
    expect(startup.calls.map((c) => c.url)).toEqual(["https://models.dev/api.json"]);

    const absent = fakeNetwork({});
    const quiet = await refreshModelList({
      env: {},
      fetch: absent.fetch,
      homeDir: home(),
      trigger: "manual",
    });
    expect(absent.calls.some((c) => c.url.endsWith("/api/tags"))).toBe(true);
    expect(quiet.sources.map((s) => s.source)).toEqual(["models.dev"]);

    const running = fakeNetwork({ ollama: ["llama-local:latest"] });
    await refreshModelList({ env: {}, fetch: running.fetch, homeDir: home(), trigger: "manual" });
    expect(catalogModelIdsForVendor("ollama")).toEqual(["llama-local:latest"]);
  });
});

describe("omega models refresh", () => {
  function capture(): {
    out: string[];
    err: string[];
    io: { stdout: { write(s: string): void }; stderr: { write(s: string): void } };
  } {
    const out: string[] = [];
    const err: string[] = [];
    return {
      out,
      err,
      io: {
        stdout: {
          write: (s) => {
            out.push(s);
          },
        },
        stderr: {
          write: (s) => {
            err.push(s);
          },
        },
      },
    };
  }

  it("prints the offline answer and exits 0 under OMEGA_OFFLINE=1", async () => {
    const { out, io } = capture();
    const code = await modelsRefreshCommand([], {
      ...io,
      env: { OMEGA_OFFLINE: "1", OMEGA_HOME: home() },
    });
    expect(code).toBe(0);
    expect(out.join("")).toMatch(/^model list not refreshed: offline mode/u);
  });

  it("--json prints the result object", async () => {
    const { out, io } = capture();
    const code = await modelsRefreshCommand(["--json"], {
      ...io,
      env: { OMEGA_OFFLINE: "1", OMEGA_HOME: home() },
    });
    expect(code).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({ status: "offline", addedCount: 0 });
  });

  it("an unknown argument is a usage error (exit 2) and nothing is fetched", async () => {
    const { out, err, io } = capture();
    const code = await modelsRefreshCommand(["--provider", "openai"], {
      ...io,
      env: { OMEGA_OFFLINE: "1", OMEGA_HOME: home() },
    });
    expect(code).toBe(2);
    expect(out).toEqual([]);
    expect(err.join("")).toContain("Usage: omega models refresh [--json]");
  });
});
