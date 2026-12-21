/**
 * Model registry overlay lookups are scoped to the provider a session runs on. An entry applies to (provider, id)
 * only: the same id under another provider never sets this session's window or compaction, an id that two providers
 * use is told apart by the session's provider, a bare id is used only when no provider is known and exactly one
 * provider has it, and an in-session `/model edit` is read on the next turn.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  autoCompactionThresholdsFor,
  compactionKeepRecentTurnsFor,
} from "../chat/auto-compaction.js";
import { CLAUDE_CODE_BACKEND } from "../chat/claude-code-backend.js";
import { compactArgsForModel, parseCompactArgs } from "../chat/compact-surface.js";
import { resolveCustomProviderBackend } from "../chat/custom-providers.js";
import { modelRegistryConfigView } from "../chat/model-registry-config.js";
import { formatModelRegistryConfigLines } from "../chat/status-formatters.js";
import {
  contextWindowForModel,
  createContextLedger,
  DEFAULT_CONTEXT_WINDOW,
} from "../chat/tui/context-ledger.js";
import { runModelRegistryArgv } from "../chat/tui/model-registry-slash.js";
import {
  effectiveCompactionSettings,
  findOverlayModel,
  isReservedBackendName,
  overlaySessionVendor,
  RESERVED_BACKEND_NAMES,
  resetModelRegistryCache,
  setModelRegistryProjectRoot,
} from "./model-registry-overlay.js";

let root: string;
let home: string;
let project: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-registry-vendor-scope-"));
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

const writeGlobal = (doc: unknown) => {
  writeFileSync(path.join(home, "models.json"), JSON.stringify(doc));
  resetModelRegistryCache();
};

const LOCAL_SERVERS = {
  "local-vllm": { baseUrl: "http://127.0.0.1:9/v1", auth: "none" },
  "wiz-local": { baseUrl: "http://127.0.0.1:9/v2", auth: "none" },
};

/** An 8k gpt-4o-mini on a local server that folds at 30%: none of it is OpenAI's gpt-4o-mini. */
const LOCAL_GPT_4O_MINI = {
  providers: { "local-vllm": LOCAL_SERVERS["local-vllm"] },
  models: [
    {
      id: "gpt-4o-mini",
      provider: "local-vllm",
      contextWindow: 8_000,
      compaction: { autoCompactPercent: 30, strategy: "keep-recent", keepRecentTurns: 2 },
    },
  ],
};

/** `tiny-ctx` under two local servers, each with its own window and compaction. */
const TINY_CTX_TWICE = {
  providers: LOCAL_SERVERS,
  models: [
    {
      id: "tiny-ctx",
      provider: "local-vllm",
      contextWindow: 24_000,
      compaction: { autoCompactPercent: 40, strategy: "tool-gist" },
    },
    {
      id: "tiny-ctx",
      provider: "wiz-local",
      contextWindow: 16_000,
      compaction: { autoCompactPercent: 60, strategy: "keep-recent", keepRecentTurns: 5 },
    },
  ],
};

describe("an entry under one provider never reaches a session on another", () => {
  it("an OpenAI session keeps the catalog window and default compaction for a local-vllm gpt-4o-mini", () => {
    writeGlobal(LOCAL_GPT_4O_MINI);
    expect(findOverlayModel("gpt-4o-mini", "openai")).toBeUndefined();
    // Spelled with the other provider's name, it still does not apply to this session.
    expect(findOverlayModel("local-vllm/gpt-4o-mini", "openai")).toBeUndefined();
    expect(findOverlayModel("local-vllm:gpt-4o-mini", "openai")).toBeUndefined();

    expect(contextWindowForModel("gpt-4o-mini", undefined, "openai")).toBe(DEFAULT_CONTEXT_WINDOW);
    const ledger = createContextLedger();
    ledger.setModel("gpt-4o-mini", undefined, "openai");
    ledger.setCharCounts({ system: 0, pins: 0, history: 64_000, toolSchemas: 0 });
    expect(ledger.snapshot()).toMatchObject({ used: 16_000, max: DEFAULT_CONTEXT_WINDOW, pct: 13 });

    expect(autoCompactionThresholdsFor("gpt-4o-mini", "openai")).toEqual({
      forecastPct: 70,
      consentPct: 90,
    });
    expect(compactionKeepRecentTurnsFor("gpt-4o-mini", "openai")).toBeUndefined();
    const bare = parseCompactArgs("/compact");
    expect(compactArgsForModel(bare, "gpt-4o-mini", "openai")).toBe(bare);

    const lines = formatModelRegistryConfigLines(
      modelRegistryConfigView("gpt-4o-mini", undefined, "openai"),
    );
    expect(lines[0]).toContain("128k tokens (catalog)");
    expect(lines[1]).toContain("auto-compact at 90% (forecast 70%) · summarize · from default");
  });

  it("the local-vllm session itself gets its entry", () => {
    writeGlobal(LOCAL_GPT_4O_MINI);
    expect(findOverlayModel("gpt-4o-mini", "local-vllm")?.provider).toBe("local-vllm");
    expect(findOverlayModel("local-vllm/gpt-4o-mini", "local-vllm")?.contextWindow).toBe(8_000);
    expect(findOverlayModel("LOCAL-VLLM:gpt-4o-mini", "local-vllm")?.contextWindow).toBe(8_000);
    expect(contextWindowForModel("gpt-4o-mini", undefined, "local-vllm")).toBe(8_000);
    expect(autoCompactionThresholdsFor("gpt-4o-mini", "local-vllm").consentPct).toBe(30);
    expect(compactionKeepRecentTurnsFor("gpt-4o-mini", "local-vllm")).toBe(2);
    const lines = formatModelRegistryConfigLines(
      modelRegistryConfigView("gpt-4o-mini", undefined, "local-vllm"),
    );
    expect(lines[0]).toContain("8k tokens (models.json)");
    expect(lines[1]).toContain("auto-compact at 30%");
    expect(lines[1]).toContain("from model");
  });

  it("a publisher path under OpenRouter is not read as another provider's entry", () => {
    writeGlobal({
      models: [
        { id: "gpt-4o", provider: "openai", contextWindow: 64_000 },
        { id: "openai/gpt-4o", provider: "openrouter", contextWindow: 96_000 },
      ],
    });
    expect(findOverlayModel("openai/gpt-4o", "openrouter")?.contextWindow).toBe(96_000);
    expect(findOverlayModel("gpt-4o", "openrouter")).toBeUndefined();
    expect(findOverlayModel("gpt-4o", "openai")?.contextWindow).toBe(64_000);
  });
});

describe("one id under two providers", () => {
  it("each session gets its own provider's entry", () => {
    writeGlobal(TINY_CTX_TWICE);
    expect(contextWindowForModel("tiny-ctx", undefined, "local-vllm")).toBe(24_000);
    expect(contextWindowForModel("tiny-ctx", undefined, "wiz-local")).toBe(16_000);
    expect(autoCompactionThresholdsFor("tiny-ctx", "local-vllm").consentPct).toBe(40);
    expect(autoCompactionThresholdsFor("tiny-ctx", "wiz-local").consentPct).toBe(60);
    expect(effectiveCompactionSettings("tiny-ctx", "local-vllm").strategy).toBe("tool-gist");
    expect(compactionKeepRecentTurnsFor("tiny-ctx", "wiz-local")).toBe(5);

    const local = formatModelRegistryConfigLines(
      modelRegistryConfigView("tiny-ctx", undefined, "local-vllm"),
    );
    expect(local[0]).toContain("24k tokens (models.json)");
    expect(local[1]).toContain("auto-compact at 40% (forecast 20%) · tool-gist · from model");
    const wiz = formatModelRegistryConfigLines(
      modelRegistryConfigView("tiny-ctx", undefined, "wiz-local"),
    );
    expect(wiz[0]).toContain("16k tokens (models.json)");
    expect(wiz[1]).toContain("auto-compact at 60%");
  });

  it("a session bound to local-vllm/tiny-ctx reads its overlay entry, not just the limits copied at bind", async () => {
    writeGlobal(TINY_CTX_TWICE);
    const bound = await resolveCustomProviderBackend({ vendor: "local-vllm", model: "tiny-ctx" });
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;
    const view = modelRegistryConfigView("tiny-ctx", bound.provider, "local-vllm");
    expect(view.contextWindow).toBe(24_000);
    expect(view.contextWindowSource).toBe("overlay");
    expect(view.compaction).toMatchObject({ autoCompactPercent: 40, strategy: "tool-gist" });
  });
});

describe("a bare id with no provider known", () => {
  it("uses the one entry that has the id", () => {
    writeGlobal(LOCAL_GPT_4O_MINI);
    expect(findOverlayModel("gpt-4o-mini")?.provider).toBe("local-vllm");
    expect(contextWindowForModel("gpt-4o-mini")).toBe(8_000);
    expect(autoCompactionThresholdsFor("gpt-4o-mini").consentPct).toBe(30);
    expect(modelRegistryConfigView("gpt-4o-mini").contextWindowSource).toBe("overlay");
  });

  it("does not guess when two providers have the id", () => {
    writeGlobal(TINY_CTX_TWICE);
    expect(findOverlayModel("tiny-ctx")).toBeUndefined();
    expect(contextWindowForModel("tiny-ctx")).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(autoCompactionThresholdsFor("tiny-ctx")).toEqual({ forecastPct: 70, consentPct: 90 });
    expect(compactionKeepRecentTurnsFor("tiny-ctx")).toBeUndefined();
    const view = modelRegistryConfigView("tiny-ctx");
    expect(view.contextWindowSource).toBe("catalog");
    expect(view.compaction.source).toBe("default");
    // A qualified spelling still names one entry.
    expect(findOverlayModel("wiz-local/tiny-ctx")?.contextWindow).toBe(16_000);
    // A provider with neither entry gets neither.
    expect(findOverlayModel("tiny-ctx", "openai")).toBeUndefined();
  });
});

describe("an in-session /model edit", () => {
  it("edits the session provider's model when the id names no provider", async () => {
    writeGlobal(LOCAL_GPT_4O_MINI);
    // An OpenAI session: the override is filed under openai, and the local-vllm entry is left alone.
    const openai = await runModelRegistryArgv(
      ["models", "edit", "gpt-4o-mini", "--context", "64k"],
      { env: process.env, cwd: project, sessionProvider: "openai" },
    );
    expect(openai).toContain("Saved an override for openai/gpt-4o-mini");
    expect(contextWindowForModel("gpt-4o-mini", undefined, "openai")).toBe(64_000);
    expect(contextWindowForModel("gpt-4o-mini", undefined, "local-vllm")).toBe(8_000);

    writeGlobal(TINY_CTX_TWICE);
    const local = await runModelRegistryArgv(["models", "edit", "tiny-ctx", "--context", "48k"], {
      env: process.env,
      cwd: project,
      sessionProvider: "local-vllm",
    });
    expect(local).toContain("Updated local-vllm/tiny-ctx");
    expect(contextWindowForModel("tiny-ctx", undefined, "local-vllm")).toBe(48_000);
    expect(contextWindowForModel("tiny-ctx", undefined, "wiz-local")).toBe(16_000);
    // An id spelled with another provider still names that provider.
    const other = await runModelRegistryArgv(
      ["models", "edit", "wiz-local/tiny-ctx", "--context", "20k"],
      { env: process.env, cwd: project, sessionProvider: "local-vllm" },
    );
    expect(other).toContain("Updated wiz-local/tiny-ctx");
    expect(contextWindowForModel("tiny-ctx", undefined, "wiz-local")).toBe(20_000);
    // In a shell (no session), an id two providers use is refused rather than guessed.
    const shell = await runModelRegistryArgv(["models", "edit", "tiny-ctx", "--context", "8k"], {
      env: process.env,
      cwd: project,
    });
    expect(shell).toContain('Name the provider for "tiny-ctx"');
    expect(contextWindowForModel("tiny-ctx", undefined, "local-vllm")).toBe(48_000);
  });

  it("applies on the next turn: the window, the source, the thresholds and the kept turns", async () => {
    writeGlobal(TINY_CTX_TWICE);
    const bound = await resolveCustomProviderBackend({ vendor: "local-vllm", model: "tiny-ctx" });
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;
    const ledger = createContextLedger();
    // Every status frame and turn binds the ledger again (live-controller contextHudFields).
    ledger.setModel("tiny-ctx", bound.provider, "local-vllm");
    expect(ledger.snapshot().max).toBe(24_000);
    expect(bound.provider.limits?.contextTokens?.value).toBe(24_000);

    const receipt = await runModelRegistryArgv(
      [
        "models",
        "edit",
        "tiny-ctx",
        "--provider",
        "local-vllm",
        "--context",
        "48k",
        "--compact-at",
        "55",
        "--compact-strategy",
        "keep-recent",
        "--keep-recent",
        "3",
      ],
      { env: process.env, cwd: project },
    );
    expect(receipt).toContain("Updated local-vllm/tiny-ctx");

    ledger.setModel("tiny-ctx", bound.provider, "local-vllm");
    expect(ledger.snapshot().max).toBe(48_000);
    // The bound provider's own limits (what the request budget reads) follow the edit too, with no rebind.
    expect(bound.provider.limits?.contextTokens?.value).toBe(48_000);
    expect(contextWindowForModel("tiny-ctx", bound.provider, "local-vllm")).toBe(48_000);
    expect(autoCompactionThresholdsFor("tiny-ctx", "local-vllm").consentPct).toBe(55);
    expect(compactionKeepRecentTurnsFor("tiny-ctx", "local-vllm")).toBe(3);
    const lines = formatModelRegistryConfigLines(
      modelRegistryConfigView("tiny-ctx", bound.provider, "local-vllm"),
    );
    expect(lines[0]).toContain("48k tokens (models.json)");
    expect(lines[1]).toContain("auto-compact at 55%");
    expect(lines[1]).toContain("keep last 3 turns");
    // The other provider's entry is untouched.
    expect(contextWindowForModel("tiny-ctx", undefined, "wiz-local")).toBe(16_000);
  });
});

describe("gateway, Vertex, Claude Code and keyless sessions do not fall back to another provider", () => {
  it("keeps CLAUDE_CODE_BACKEND reserved alongside built-in session backends", () => {
    expect(isReservedBackendName(CLAUDE_CODE_BACKEND)).toBe(true);
    expect(RESERVED_BACKEND_NAMES).toContain(CLAUDE_CODE_BACKEND);
  });

  it.each([
    ["gateway", "gateway"],
    ["vertex", "vertex"],
    ["echo", "echo"],
    ["claude-code", "claude-code"],
    [undefined, undefined],
  ] as const)(
    "provider=%s backend=%s ignores local-vllm/gpt-4o-mini and refuses bare /model edits",
    async (provider, backend) => {
      writeGlobal(LOCAL_GPT_4O_MINI);
      const vendor = overlaySessionVendor(provider, backend);
      expect(vendor).toBe(backend ?? "echo");
      expect(findOverlayModel("gpt-4o-mini", vendor)).toBeUndefined();
      expect(findOverlayModel("local-vllm/gpt-4o-mini", vendor)).toBeUndefined();
      expect(contextWindowForModel("gpt-4o-mini", undefined, vendor)).toBe(DEFAULT_CONTEXT_WINDOW);
      expect(autoCompactionThresholdsFor("gpt-4o-mini", vendor)).toEqual({
        forecastPct: 70,
        consentPct: 90,
      });
      expect(compactionKeepRecentTurnsFor("gpt-4o-mini", vendor)).toBeUndefined();
      const view = modelRegistryConfigView("gpt-4o-mini", undefined, vendor);
      expect(view.contextWindowSource).toBe("catalog");
      expect(view.compaction.source).toBe("default");

      const editMsg = await runModelRegistryArgv(
        ["models", "edit", "gpt-4o-mini", "--context", "64k"],
        { env: process.env, cwd: project, sessionProvider: vendor },
      );
      expect(editMsg).toContain("--provider");
      expect(editMsg).not.toContain("local-vllm/gpt-4o-mini");
      expect(contextWindowForModel("gpt-4o-mini", undefined, "local-vllm")).toBe(8_000);
    },
  );
});
