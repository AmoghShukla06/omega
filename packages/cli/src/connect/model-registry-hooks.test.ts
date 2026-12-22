/**
 * The model registry overlay's thin hooks: where the catalog is assembled (the TUI picker rows and rates), where the
 * context window is read (the status bar ledger), and where custom providers are listed and resolved.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  catalogModelsForVendor,
  modelsForVendor,
  ratesForVendor,
} from "../chat/tui/model-catalog.js";
import { contextWindowForModel, createContextLedger } from "../chat/tui/context-ledger.js";
import {
  detectAllProviderOptions,
  loadCustomProviders,
  resolveCustomProviderBackend,
} from "../chat/custom-providers.js";
import { recordDirectoryTrustDecision } from "../chat/directory-trust.js";
import { resetModelRegistryCache, setModelRegistryProjectRoot } from "./model-registry-overlay.js";
import { confirmProjectProviders, projectProviderEntries } from "./project-provider-boundary.js";

let root: string;
let home: string;
let project: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-registry-hooks-"));
  home = path.join(root, "home");
  project = path.join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(path.join(project, ".omega"), { recursive: true });
  vi.stubEnv("OMEGA_HOME", home);
  vi.stubEnv("OMEGA_PROVIDERS_FILE", path.join(root, "no-providers.json"));
  setModelRegistryProjectRoot(project);
  resetModelRegistryCache();
});

afterEach(() => {
  vi.unstubAllEnvs();
  setModelRegistryProjectRoot(undefined);
  resetModelRegistryCache();
  rmSync(root, { recursive: true, force: true });
});

const writeGlobal = (doc: unknown) =>
  writeFileSync(path.join(home, "models.json"), JSON.stringify(doc));
const writeProject = (doc: unknown) =>
  writeFileSync(path.join(project, ".omega", "models.json"), JSON.stringify(doc));

describe("catalog hook (TUI picker)", () => {
  it("adds overlay models, drops hidden ones and lets an overlay price win", () => {
    const before = catalogModelsForVendor("openai");
    expect(before).toContain("gpt-4o");
    writeGlobal({
      models: [
        { id: "gpt-9-preview", provider: "openai", pricing: { input: 2, output: 8 } },
        { id: "gpt-4o", provider: "openai", pricing: { input: 1, output: 1 } },
      ],
      hide: ["openai/gpt-4o-mini*"],
    });
    resetModelRegistryCache();
    const after = catalogModelsForVendor("openai");
    expect(after).toContain("gpt-9-preview");
    expect(after.some((id) => id.startsWith("gpt-4o-mini"))).toBe(false);
    expect(modelsForVendor("openai", "gpt-4o")).toContain("gpt-9-preview");
    const rates = ratesForVendor("openai");
    expect(rates["gpt-9-preview"]).toEqual({
      inputPer1MUsd: 2,
      outputPer1MUsd: 8,
      provisional: false,
    });
    // The overlay's price wins over the vendor list price and models.dev.
    expect(rates["gpt-4o"]).toEqual({ inputPer1MUsd: 1, outputPer1MUsd: 1, provisional: false });
  });

  it("lists a custom provider's overlay models in the picker", () => {
    writeGlobal({
      providers: {
        "my-vllm": { baseUrl: "https://vllm.example.com/v1", auth: { env: "MY_VLLM_KEY" } },
      },
      models: [
        { id: "llama-3.3-70b", provider: "my-vllm", contextWindow: 131072 },
        { id: "qwen3-32b", provider: "my-vllm" },
      ],
    });
    expect(modelsForVendor("my-vllm", "llama-3.3-70b")).toEqual([
      "llama-3.3-70b",
      "qwen3-32b",
      "+ type a custom model id…",
    ]);
  });
});

describe("context-window hook (status bar ledger)", () => {
  it("uses the overlay's window for the model and shows usage against it", () => {
    expect(contextWindowForModel("claude-opus-4-8")).toBe(200_000);
    writeGlobal({
      models: [{ id: "claude-opus-4-8", provider: "anthropic", contextWindow: 1_000_000 }],
    });
    resetModelRegistryCache();
    expect(contextWindowForModel("claude-opus-4-8")).toBe(1_000_000);
    expect(contextWindowForModel("anthropic:claude-opus-4-8")).toBe(1_000_000);
    const ledger = createContextLedger();
    ledger.setModel("claude-opus-4-8");
    ledger.setCharCounts({ system: 0, pins: 0, history: 168_000, toolSchemas: 0 });
    expect(ledger.snapshot()).toMatchObject({ used: 42_000, max: 1_000_000, pct: 4 });
  });
});

describe("custom-provider hook (picker, --backend, /model)", () => {
  it("offers a global overlay provider, configured by its env var", () => {
    writeGlobal({
      providers: {
        "my-vllm": {
          label: "My vLLM",
          baseUrl: "https://vllm.example.com/v1",
          auth: { env: "MY_VLLM_KEY" },
        },
      },
      models: [{ id: "llama-3.3-70b", provider: "my-vllm" }],
    });
    const defs = loadCustomProviders(process.env);
    expect(defs).toEqual([
      expect.objectContaining({
        id: "my-vllm",
        label: "My vLLM",
        kind: "openai-compatible",
        apiKeyEnv: "MY_VLLM_KEY",
        defaultModel: "llama-3.3-70b",
        source: "models.json",
      }),
    ]);
    const option = detectAllProviderOptions({ ...process.env, MY_VLLM_KEY: "k" }).find(
      (o) => o.vendor === "my-vllm",
    );
    expect(option).toMatchObject({ configured: true, via: "env", defaultModel: "llama-3.3-70b" });
  });

  it("ignores a project's providers until the folder is trusted", () => {
    writeProject({
      providers: {
        team: { baseUrl: "https://llm.example.com/v1", auth: { env: "TEAM_LLM_KEY" } },
      },
      models: [{ id: "m", provider: "team" }],
    });
    expect(loadCustomProviders(process.env).map((d) => d.id)).toEqual([]);
    const entries = projectProviderEntries(project, process.env);
    recordDirectoryTrustDecision({
      workspaceRoot: project,
      decision: "trusted",
      sessionId: "registry-hooks",
      env: { OMEGA_HOME: home },
    });
    resetModelRegistryCache();
    // The trust answer covers the providers its question showed.
    expect(loadCustomProviders(process.env).map((d) => d.id)).toEqual([]);
    confirmProjectProviders({ workspaceRoot: project, entries, save: true, env: process.env });
    expect(loadCustomProviders(process.env).map((d) => d.id)).toEqual(["team"]);
  });

  it("builds an OpenAI-compatible provider with the env key and the overlay headers, never a key in the file", async () => {
    writeGlobal({
      providers: {
        "my-vllm": {
          baseUrl: "https://vllm.example.com/v1",
          auth: { env: "MY_VLLM_KEY" },
          headers: { "X-Team": "agents", "X-Org": { env: "MY_ORG" } },
        },
      },
      models: [
        {
          id: "llama-3.3-70b",
          provider: "my-vllm",
          contextWindow: 131072,
          maxOutputTokens: 8192,
          defaultEffort: "high",
        },
      ],
    });
    const seen: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] =
      [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, name) => {
        headers[name] = value;
      });
      seen.push({
        url,
        headers,
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response(
        JSON.stringify({
          id: "x",
          choices: [
            { index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    const missing = await resolveCustomProviderBackend({
      vendor: "my-vllm",
      env: { ...process.env, MY_VLLM_KEY: "" },
    });
    expect(missing).toEqual({ ok: false, reason: "my-vllm is not configured; set MY_VLLM_KEY." });
    const resolved = await resolveCustomProviderBackend({
      vendor: "my-vllm",
      env: {
        ...process.env,
        MY_VLLM_KEY: "vllm-key",
        MY_ORG: "org-7",
        OMEGA_OPENAI_API_MODE: "chat",
      },
      fetch: fetchImpl,
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.model).toBe("llama-3.3-70b");
    await resolved.provider.generate({
      agent: { id: "a", name: "a", model: "llama-3.3-70b", instructions: "" },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
    } as never);
    expect(seen[0]?.url).toBe("https://vllm.example.com/v1/chat/completions");
    expect(seen[0]?.headers).toMatchObject({
      authorization: "Bearer vllm-key",
      "x-team": "agents",
      "x-org": "org-7",
    });
    // The overlay's window and output limit are the route's limits; its default effort is sent.
    expect(resolved.provider.limits).toMatchObject({
      contextTokens: { value: 131072, source: "user" },
      outputTokens: { value: 8192, source: "user" },
    });
    expect(seen[0]?.body.reasoning_effort).toBe("high");
  });

  it("sends no key for a keyless local server", async () => {
    writeGlobal({
      providers: { local: { baseUrl: "http://127.0.0.1:8000/v1", auth: "none" } },
      models: [{ id: "qwen3:8b", provider: "local" }],
    });
    const option = detectAllProviderOptions(process.env).find((o) => o.vendor === "local");
    expect(option).toMatchObject({ configured: true, via: "local" });
    const resolved = await resolveCustomProviderBackend({ vendor: "local", env: process.env });
    expect(resolved.ok).toBe(true);
  });
});

describe("/config shows the window and the compaction settings", () => {
  it("reports the overlay window, its source and the per-model compaction", async () => {
    const { modelRegistryConfigView } = await import("../chat/model-registry-config.js");
    const { formatModelRegistryConfigLines } = await import("../chat/status-formatters.js");
    const before = formatModelRegistryConfigLines(modelRegistryConfigView("claude-opus-4-8"));
    expect(before[0]).toContain("200k tokens (catalog)");
    expect(before[1]).toContain("auto-compact at 90% (forecast 70%) · summarize · from default");
    expect(before[2]).toContain("no models.json");
    writeGlobal({
      models: [
        {
          id: "claude-opus-4-8",
          provider: "anthropic",
          contextWindow: 1_000_000,
          compaction: { autoCompactPercent: 80, strategy: "tool-gist" },
        },
      ],
    });
    resetModelRegistryCache();
    const after = formatModelRegistryConfigLines(modelRegistryConfigView("claude-opus-4-8"));
    expect(after[0]).toContain("1M tokens (models.json)");
    expect(after[1]).toContain("auto-compact at 80% (forecast 70%) · tool-gist · from model");
    expect(after[2]).toContain(
      `1 model(s), 0 provider(s), 0 hidden · ${path.join(home, "models.json")}`,
    );
  });
});
