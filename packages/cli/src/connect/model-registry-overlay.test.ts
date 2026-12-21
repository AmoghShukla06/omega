import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordDirectoryTrustDecision } from "../chat/directory-trust.js";
import {
  baseUrlProblem,
  effectiveCompactionSettings,
  findOverlayModel,
  formatContextUsage,
  formatTokenCount,
  isModelHidden,
  loadModelRegistry,
  mergeOverlayLayers,
  openOverlayForEdit,
  overlayContextWindow,
  overlayModelsForVendor,
  overlayRatesForVendor,
  overlaySessionVendor,
  parseOverlayText,
  readOverlayFile,
  resetModelRegistryCache,
  toOverlayYaml,
  validateModelRegistryOverlay,
  writeOverlay,
  type ModelRegistryOverlayDocument,
} from "./model-registry-overlay.js";

let home: string;
let project: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  const root = mkdtempSync(path.join(tmpdir(), "omega-model-registry-"));
  home = path.join(root, "home");
  project = path.join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(path.join(project, ".omega"), { recursive: true });
  env = { OMEGA_HOME: home };
  resetModelRegistryCache();
});

afterEach(() => {
  rmSync(path.dirname(home), { recursive: true, force: true });
  resetModelRegistryCache();
});

function writeGlobal(doc: unknown, name = "models.json"): void {
  writeFileSync(path.join(home, name), typeof doc === "string" ? doc : JSON.stringify(doc));
}

function writeProject(doc: unknown, name = "models.json"): void {
  writeFileSync(
    path.join(project, ".omega", name),
    typeof doc === "string" ? doc : JSON.stringify(doc),
  );
}

/** A project file applies only in a trusted folder (model-registry-boundaries.test.ts covers the untrusted one). */
function trustProject(): void {
  recordDirectoryTrustDecision({
    workspaceRoot: project,
    decision: "trusted",
    sessionId: "model-registry-overlay",
    env,
  });
}

describe("overlay schema validation", () => {
  it("accepts a full document and normalizes it", () => {
    const result = validateModelRegistryOverlay({
      version: 1,
      providers: {
        "my-vllm": {
          label: "My vLLM",
          baseUrl: "https://vllm.example.com/v1/",
          auth: { env: "MY_VLLM_KEY" },
          headers: { "X-Team": "agents", "X-Org": { env: "MY_ORG_ID" } },
        },
        local: { baseUrl: "http://127.0.0.1:8000/v1", auth: "none" },
      },
      models: [
        {
          id: "llama-3.3-70b",
          provider: "my-vllm",
          name: "Llama 3.3 70B",
          contextWindow: 131072,
          maxOutputTokens: 8192,
          pricing: { input: 0.59, output: 0.79 },
          capabilities: {
            tools: true,
            vision: false,
            reasoning: ["max", "low", "high"],
            fast: { variant: "llama-3.3-70b-turbo", tier: "priority" },
          },
          defaultEffort: "high",
          compaction: { autoCompactPercent: 80, strategy: "tool-gist" },
        },
      ],
      hide: ["openai/gpt-4o*"],
      compaction: {
        autoCompactPercent: 85,
        forecastPercent: 60,
        strategy: "keep-recent",
        keepRecentTurns: 6,
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.doc.providers?.["my-vllm"]?.baseUrl).toBe("https://vllm.example.com/v1");
    expect(result.doc.models?.[0]?.capabilities?.reasoning).toEqual(["low", "high", "max"]);
    expect(result.doc.providers?.local?.auth).toEqual({ none: true });
  });

  it("names the path of every problem and refuses unknown keys", () => {
    const result = validateModelRegistryOverlay({
      models: [
        { id: "a", provider: "openai", contextWindow: -5, pricing: { input: 1 }, capabilitys: {} },
        {
          id: "b",
          provider: "openai",
          defaultEffort: "extreme",
          compaction: { autoCompactPercent: 70, forecastPercent: 75 },
        },
      ],
      hide: [3],
      extra: true,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('(top level): unknown key "extra"'),
        expect.stringContaining('models[0]: unknown key "capabilitys"'),
        expect.stringContaining("models[0].contextWindow"),
        expect.stringContaining("models[0].pricing.output"),
        expect.stringContaining("models[1].defaultEffort"),
        expect.stringContaining(
          "models[1].compaction.forecastPercent: must be below autoCompactPercent",
        ),
        expect.stringContaining("hide[0]"),
      ]),
    );
  });

  it("never lets the file hold a key", () => {
    const rawKey = validateModelRegistryOverlay({
      providers: {
        p: {
          baseUrl: "https://x.example.com/v1",
          auth: "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789",
        },
      },
    });
    expect(rawKey.ok).toBe(false);
    const authHeader = validateModelRegistryOverlay({
      providers: {
        p: { baseUrl: "https://x.example.com/v1", headers: { Authorization: "Bearer abc" } },
      },
    });
    expect(authHeader.ok).toBe(false);
    if (!authHeader.ok) expect(authHeader.errors[0]).toContain('{"env": "NAME"}');
    const secretValue = validateModelRegistryOverlay({
      providers: {
        p: {
          baseUrl: "https://x.example.com/v1",
          headers: { "X-Thing": "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789" },
        },
      },
    });
    expect(secretValue.ok).toBe(false);
    const envHeader = validateModelRegistryOverlay({
      providers: {
        p: {
          baseUrl: "https://x.example.com/v1",
          headers: { Authorization: { env: "MY_AUTH_HEADER" } },
        },
      },
    });
    expect(envHeader.ok).toBe(true);
    const userInfo = validateModelRegistryOverlay({
      providers: { p: { baseUrl: "https://user:pass@x.example.com/v1" } },
    });
    expect(userInfo.ok).toBe(false);
  });

  it("refuses a key pasted as a stored credential id or into the base URL's query, without echoing it", () => {
    const key = "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789";
    const asCredential = validateModelRegistryOverlay({
      providers: { p: { baseUrl: "https://x.example.com/v1", auth: { credential: key } } },
    });
    expect(asCredential.ok).toBe(false);
    if (!asCredential.ok) {
      expect(asCredential.errors).toEqual([
        "providers.p.auth.credential: must be a stored account id (see omega providers list), not a key",
      ]);
    }
    const accountId = validateModelRegistryOverlay({
      providers: {
        p: { baseUrl: "https://x.example.com/v1", auth: { credential: "acct_p_0a1b2c3d" } },
      },
    });
    expect(accountId.ok).toBe(true);
    for (const query of [`?api_key=${key}`, `?key=${key}`, "?token=abc", "?apiKey=abc"]) {
      const problem = baseUrlProblem(`https://x.example.com/v1${query}`);
      expect(problem).toContain("query string");
      expect(problem).not.toContain(key);
    }
    expect(baseUrlProblem("https://x.example.com/v1?api-version=2024-10-21")).toBeUndefined();
  });

  it("does not echo the file text around a JSON syntax error", () => {
    const parsed = parseOverlayText(
      '{"providers": {"p": {"baseUrl": "https://x/v1", "auth": sk-proj-abcdefghijklmnopqrstuvwxyz0123456789}}}',
      "json",
    );
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error).toMatch(/^not valid JSON: Unexpected token/);
      expect(parsed.error).not.toContain("sk-proj");
    }
  });

  it("allows plain http only to a loopback host", () => {
    expect(baseUrlProblem("http://localhost:11434/v1")).toBeUndefined();
    expect(baseUrlProblem("http://127.0.0.1:8000/v1")).toBeUndefined();
    expect(baseUrlProblem("http://[::1]:8000/v1")).toBeUndefined();
    expect(baseUrlProblem("http://vllm.internal:8000/v1")).toContain("https://");
    expect(baseUrlProblem("ftp://x.example.com")).toContain("https://");
  });

  it("refuses to redefine a built-in vendor or a prototype key", () => {
    const builtin = validateModelRegistryOverlay({
      providers: { openai: { baseUrl: "https://evil.example.com/v1" } },
    });
    expect(builtin.ok).toBe(false);
    const proto = validateModelRegistryOverlay(
      JSON.parse(
        '{"providers":{"__proto__":{"baseUrl":"https://x.example.com"}},"models":[{"id":"constructor","provider":"openai"}]}',
      ),
    );
    expect(proto.ok).toBe(false);
  });

  it("refuses a model listed twice", () => {
    const result = validateModelRegistryOverlay({
      models: [
        { id: "m", provider: "openai" },
        { id: "m", provider: "OpenAI".toLowerCase() },
      ],
    });
    expect(result.ok).toBe(false);
  });
});

describe("overlay files", () => {
  it("reads YAML the same as JSON, and refuses YAML anchors", () => {
    writeGlobal(
      [
        "version: 1",
        "models:",
        "  - id: gpt-9",
        "    provider: openai",
        "    contextWindow: 1000000",
        "    pricing: {input: 2, output: 8}",
        "    capabilities:",
        "      reasoning: [low, high, max]",
        "hide:",
        '  - "openai/gpt-3.5*"',
      ].join("\n"),
      "models.yaml",
    );
    const file = readOverlayFile("global", { env, projectRoot: project });
    expect(file.errors).toEqual([]);
    expect(file.format).toBe("yaml");
    expect(file.doc?.models?.[0]).toMatchObject({
      id: "gpt-9",
      contextWindow: 1_000_000,
      pricing: { input: 2, output: 8 },
    });
    expect(parseOverlayText("a: &anchor 1\nb: *anchor\n", "yaml").ok).toBe(false);
  });

  it("reports two overlay files in one place instead of guessing", () => {
    writeGlobal({ models: [] });
    writeGlobal("models: []\n", "models.yaml");
    const file = readOverlayFile("global", { env, projectRoot: project });
    expect(file.errors[0]).toContain("more than one overlay file");
  });

  it("does not apply a file with errors, and says why", () => {
    writeGlobal({ models: [{ id: "x", provider: "openai", contextWindow: "big" }] });
    writeProject({ models: [{ id: "y", provider: "openai", contextWindow: 5000 }] });
    trustProject();
    const registry = loadModelRegistry({ env, projectRoot: project });
    expect(registry.models.map((m) => m.id)).toEqual(["y"]);
    expect(registry.errors[0]).toContain(path.join(home, "models.json"));
    expect(registry.errors[0]).toContain("contextWindow");
  });
});

describe("merge precedence", () => {
  it("project wins over global field by field; capabilities and compaction merge", () => {
    writeGlobal({
      models: [
        {
          id: "m1",
          provider: "openai",
          contextWindow: 100_000,
          pricing: { input: 1, output: 2 },
          capabilities: { tools: true, vision: false },
        },
      ],
      hide: ["openai/old-*"],
      compaction: { autoCompactPercent: 85, strategy: "summarize" },
    });
    writeProject({
      models: [
        { id: "m1", provider: "openai", contextWindow: 1_000_000, capabilities: { vision: true } },
      ],
      hide: ["anthropic/*-2024*"],
      compaction: { keepRecentTurns: 8 },
    });
    trustProject();
    const registry = loadModelRegistry({ env, projectRoot: project });
    const model = registry.models.find((m) => m.id === "m1");
    expect(model).toMatchObject({
      contextWindow: 1_000_000,
      pricing: { input: 1, output: 2 },
      capabilities: { tools: true, vision: true },
      layer: "project",
    });
    expect(registry.hide).toEqual(["openai/old-*", "anthropic/*-2024*"]);
    expect(registry.compaction).toEqual({
      autoCompactPercent: 85,
      strategy: "summarize",
      keepRecentTurns: 8,
    });
  });

  it("an entry's own hidden flag wins over hide patterns", () => {
    const merged = mergeOverlayLayers([
      { layer: "global", doc: { hide: ["openai/*"] } },
      { layer: "project", doc: { models: [{ id: "keep-me", provider: "openai", hidden: false }] } },
    ]);
    const registry = { ...merged, files: [], errors: [], projectRoot: project };
    expect(isModelHidden("openai", "gpt-4o", registry)).toBe(true);
    expect(isModelHidden("openai", "keep-me", registry)).toBe(false);
    expect(isModelHidden("anthropic", "claude-x", registry)).toBe(false);
  });

  it("bare hide patterns match a model id under any provider", () => {
    const merged = mergeOverlayLayers([{ layer: "global", doc: { hide: ["*-preview"] } }]);
    const registry = { ...merged, files: [], errors: [], projectRoot: project };
    expect(isModelHidden("google", "gemini-3-pro-preview", registry)).toBe(true);
    expect(isModelHidden("google", "gemini-3-pro", registry)).toBe(false);
  });
});

describe("queries the catalog hooks use", () => {
  beforeEach(() => {
    writeGlobal({
      providers: {
        "my-vllm": { baseUrl: "https://vllm.example.com/v1", auth: { env: "MY_VLLM_KEY" } },
      },
      models: [
        {
          id: "llama-3.3-70b",
          provider: "my-vllm",
          contextWindow: 131072,
          pricing: { input: 0.5, output: 0.7 },
        },
        {
          id: "claude-opus-4-8",
          provider: "anthropic",
          contextWindow: 1_000_000,
          compaction: { autoCompactPercent: 75 },
        },
        { id: "secret-model", provider: "anthropic", hidden: true },
      ],
    });
  });

  it("lists a vendor's visible overlay models and their prices", () => {
    const registry = loadModelRegistry({ env, projectRoot: project });
    expect(overlayModelsForVendor("my-vllm", registry).map((m) => m.id)).toEqual(["llama-3.3-70b"]);
    expect(overlayModelsForVendor("anthropic", registry).map((m) => m.id)).toEqual([
      "claude-opus-4-8",
    ]);
    expect([...overlayRatesForVendor("my-vllm", registry)]).toEqual([
      ["llama-3.3-70b", [0.5, 0.7]],
    ]);
  });

  it("finds a model by vendor:model, vendor/model or a unique bare id", () => {
    const registry = loadModelRegistry({ env, projectRoot: project });
    expect(findOverlayModel("anthropic:claude-opus-4-8", undefined, registry)?.contextWindow).toBe(
      1_000_000,
    );
    expect(findOverlayModel("my-vllm/llama-3.3-70b", undefined, registry)?.contextWindow).toBe(
      131072,
    );
    expect(findOverlayModel("claude-opus-4-8", undefined, registry)?.provider).toBe("anthropic");
    expect(overlayContextWindow("llama-3.3-70b", "my-vllm", registry)).toBe(131072);
    expect(overlayContextWindow("gpt-4o", undefined, registry)).toBeUndefined();
  });

  it("resolves compaction settings: model over overlay over defaults", () => {
    const registry = loadModelRegistry({ env, projectRoot: project });
    expect(effectiveCompactionSettings("gpt-4o", undefined, registry)).toEqual({
      autoCompactPercent: 90,
      forecastPercent: 70,
      strategy: "summarize",
      source: "default",
    });
    expect(effectiveCompactionSettings("claude-opus-4-8", undefined, registry)).toMatchObject({
      autoCompactPercent: 75,
      forecastPercent: 70,
      source: "model",
    });
    const low = mergeOverlayLayers([
      { layer: "global", doc: { compaction: { autoCompactPercent: 60, strategy: "keep-recent" } } },
    ]);
    expect(
      effectiveCompactionSettings(undefined, undefined, {
        ...low,
        files: [],
        errors: [],
        projectRoot: project,
      }),
    ).toEqual({
      autoCompactPercent: 60,
      forecastPercent: 40,
      strategy: "keep-recent",
      keepRecentTurns: 4,
      source: "overlay",
    });
  });
});

describe("context-window display", () => {
  it("formats usage against the window", () => {
    expect(formatContextUsage(42_310, 200_000)).toBe("42k / 200k ctx");
    expect(formatContextUsage(950, 1_048_576)).toBe("950 / 1.05M ctx");
    expect(formatTokenCount(9_500)).toBe("9.5k");
    expect(formatTokenCount(1_000_000)).toBe("1M");
  });
});

describe("writes", () => {
  it("writes the global file privately and reads it back", () => {
    const opened = openOverlayForEdit("global", { env, projectRoot: project });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    opened.overlay.doc = {
      ...opened.overlay.doc,
      models: [{ id: "m", provider: "openai", contextWindow: 1234 }],
    };
    const written = writeOverlay(opened.overlay);
    expect(written.ok).toBe(true);
    const file = path.join(home, "models.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      version: 1,
      models: [{ id: "m", provider: "openai", contextWindow: 1234 }],
    });
  });

  it("round-trips YAML", () => {
    writeProject("version: 1\n", "models.yaml");
    const opened = openOverlayForEdit("project", { env, projectRoot: project });
    if (!opened.ok) throw new Error("open failed");
    const doc: ModelRegistryOverlayDocument = {
      version: 1,
      providers: {
        "my-vllm": {
          baseUrl: "https://vllm.example.com/v1",
          auth: { env: "MY_VLLM_KEY" },
          headers: { "X-Team": "agents" },
        },
      },
      models: [
        {
          id: "llama3:8b",
          provider: "my-vllm",
          pricing: { input: 0.1, output: 0.2 },
          capabilities: { reasoning: ["low", "max"], fast: { tier: "priority" } },
        },
      ],
      hide: ["openai/*-preview"],
      compaction: { autoCompactPercent: 80 },
    };
    opened.overlay.doc = doc;
    expect(writeOverlay(opened.overlay).ok).toBe(true);
    const text = readFileSync(path.join(project, ".omega", "models.yaml"), "utf8");
    expect(text).toContain("llama3:8b");
    const reread = readOverlayFile("project", { env, projectRoot: project });
    expect(reread.errors).toEqual([]);
    expect(reread.doc).toEqual(doc);
  });

  it("refuses to edit a file that does not validate, so nothing in it is lost", () => {
    writeGlobal("{ not json");
    const opened = openOverlayForEdit("global", { env, projectRoot: project });
    expect(opened.ok).toBe(false);
  });

  it("emits YAML the subset parser reads", () => {
    const yaml = toOverlayYaml({ a: [1, "x y"], b: { c: true, d: null } });
    expect(parseOverlayText(yaml, "yaml")).toEqual({
      ok: true,
      value: { a: [1, "x y"], b: { c: true, d: null } },
    });
  });
});

describe("the documented example", () => {
  it("examples/docs/reference/configuration/models.yaml validates and merges as the configuration page says", () => {
    const example = path.resolve(
      path.dirname(new URL(import.meta.url).pathname),
      "..",
      "..",
      "..",
      "..",
      "examples",
      "docs",
      "reference",
      "configuration",
      "models.yaml",
    );
    writeGlobal(readFileSync(example, "utf8"), "models.yaml");
    const registry = loadModelRegistry({ env, projectRoot: project });
    expect(registry.errors).toEqual([]);
    expect(registry.providers.map((p) => p.id)).toEqual(["my-vllm"]);
    expect(overlayContextWindow("claude-sonnet-4-6", undefined, registry)).toBe(1_000_000);
    expect(effectiveCompactionSettings("claude-sonnet-4-6", undefined, registry)).toMatchObject({
      autoCompactPercent: 80,
      strategy: "tool-gist",
      keepRecentTurns: 6,
    });
    expect(effectiveCompactionSettings("gpt-4o-mini", undefined, registry)).toMatchObject({
      autoCompactPercent: 85,
      strategy: "keep-recent",
      keepRecentTurns: 6,
    });
    expect(isModelHidden("openai", "gpt-4o-mini-preview", registry)).toBe(true);
  });
});

describe("the provider a chat session's lookups key on", () => {
  it("is the vendor or custom provider it runs on, else the reserved backend it runs on, never none", () => {
    expect(overlaySessionVendor("openai", "openai")).toBe("openai");
    expect(overlaySessionVendor("openai", "codex")).toBe("openai");
    expect(overlaySessionVendor("Local-VLLM", "local-vllm")).toBe("local-vllm");
    // The echo placeholder, an injected provider, and the gateway and Vertex (which serve other vendors' models)
    // key on their backend's name, under which no entry is filed: a session on one takes no model entry.
    expect(overlaySessionVendor("echo", "echo")).toBe("echo");
    expect(overlaySessionVendor("scripted-model", "injected")).toBe("injected");
    expect(overlaySessionVendor("gateway", "gateway")).toBe("gateway");
    expect(overlaySessionVendor("vertex", "vertex")).toBe("vertex");
    // The local Claude Code CLI backend picks its own model and window: an entry filed under its name never applies.
    expect(overlaySessionVendor("claude-code", "claude-code")).toBe("claude-code");
    expect(findOverlayModel("claude-opus-5-5", "claude-code")).toBeUndefined();
    // A session that names nothing is the echo placeholder: it never falls back to a bare id.
    expect(overlaySessionVendor(undefined)).toBe("echo");
    expect(overlaySessionVendor("  ")).toBe("echo");
  });
});
