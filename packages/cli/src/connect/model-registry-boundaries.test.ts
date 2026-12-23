/**
 * The model registry overlay's boundaries: what an entry may reach, which names may be provider ids, which files
 * apply in an untrusted folder, and where `--discover` may be sent.
 *
 * - A chat session on the gateway, Vertex, echo or an injected provider takes no model entry: neither a bare id that
 *   one custom provider uses nor a `provider/id` spelling. In such a session `/model edit|show|remove` needs the
 *   provider named, and changes nothing until it is.
 * - gateway, vertex, echo, injected and claude-code are Omega's own chat backends, not provider ids: the file and
 *   `omega providers add --id` refuse them.
 * - A project `.omega/models.json` applies (models, hidden models, compaction, providers) only in a folder the person
 *   trusted, and trusting or withdrawing trust applies at once.
 * - A redirect from a remote provider never reaches this machine or a private network address; a local server may
 *   still redirect within this machine.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  autoCompactionThresholdsFor,
  compactionKeepRecentTurnsFor,
} from "../chat/auto-compaction.js";
import { compactArgsForModel, parseCompactArgs } from "../chat/compact-surface.js";
import { loadCustomProviders } from "../chat/custom-providers.js";
import { recordDirectoryTrustDecision } from "../chat/directory-trust.js";
import { modelRegistryConfigView } from "../chat/model-registry-config.js";
import { formatModelRegistryConfigLines } from "../chat/status-formatters.js";
import {
  contextWindowForModel,
  createContextLedger,
  DEFAULT_CONTEXT_WINDOW,
} from "../chat/tui/context-ledger.js";
import { runModelRegistryArgv } from "../chat/tui/model-registry-slash.js";
import {
  modelsRegistryCommand,
  providerIdFromBaseUrl,
  providersRegistryCommand,
} from "../models-registry-command.js";
import { OmegaProviderStore } from "../providers/provider-store.js";
import { readImportSource } from "./model-registry-import.js";
import {
  effectiveCompactionSettings,
  findOverlayModel,
  isModelHidden,
  overlaySessionVendor,
  resetModelRegistryCache,
  setModelRegistryProjectRoot,
  validateModelRegistryOverlay,
} from "./model-registry-overlay.js";

let root: string;
let home: string;
let project: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-registry-boundaries-"));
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

const globalFile = () => path.join(home, "models.json");
const writeGlobal = (doc: unknown) => {
  writeFileSync(globalFile(), JSON.stringify(doc));
  resetModelRegistryCache();
};
const writeProject = (doc: unknown) => {
  writeFileSync(path.join(project, ".omega", "models.json"), JSON.stringify(doc));
  resetModelRegistryCache();
};

/** An 8k gpt-4o-mini on a local server that folds at 30% and keeps 2 turns, and a 4k OpenAI gpt-4o folding at 20%. */
const LOCAL_AND_OPENAI = {
  providers: { "local-vllm": { baseUrl: "http://127.0.0.1:9/v1", auth: "none" } },
  models: [
    {
      id: "gpt-4o-mini",
      provider: "local-vllm",
      contextWindow: 8_000,
      compaction: { autoCompactPercent: 30, strategy: "keep-recent", keepRecentTurns: 2 },
    },
    {
      id: "gpt-4o",
      provider: "openai",
      contextWindow: 4_000,
      compaction: { autoCompactPercent: 20 },
    },
  ],
};

/** [the provider a session reports, the backend it runs on] for the backends no entry is filed under. */
const NON_OVERLAY_SESSIONS = [
  ["gateway", "gateway"],
  ["vertex", "vertex"],
  ["echo", "echo"],
  ["claude-code", "claude-code"],
  ["scripted-model", "injected"],
] as const;

describe("a session on the gateway, Vertex, echo or an injected provider takes no model entry", () => {
  it.each(NON_OVERLAY_SESSIONS)(
    "%s on %s: catalog window and default compaction, nothing from local-vllm or openai",
    (provider, backend) => {
      writeGlobal(LOCAL_AND_OPENAI);
      const vendor = overlaySessionVendor(provider, backend);
      for (const spec of [
        "gpt-4o-mini",
        "local-vllm/gpt-4o-mini",
        "local-vllm:gpt-4o-mini",
        "openai/gpt-4o",
      ])
        expect(findOverlayModel(spec, vendor)).toBeUndefined();

      expect(contextWindowForModel("gpt-4o-mini", undefined, vendor)).toBe(DEFAULT_CONTEXT_WINDOW);
      expect(contextWindowForModel("openai/gpt-4o", undefined, vendor)).toBe(
        DEFAULT_CONTEXT_WINDOW,
      );
      const ledger = createContextLedger();
      ledger.setModel("gpt-4o-mini", undefined, vendor);
      expect(ledger.snapshot().max).toBe(DEFAULT_CONTEXT_WINDOW);

      expect(autoCompactionThresholdsFor("gpt-4o-mini", vendor)).toEqual({
        forecastPct: 70,
        consentPct: 90,
      });
      expect(autoCompactionThresholdsFor("openai/gpt-4o", vendor).consentPct).toBe(90);
      expect(compactionKeepRecentTurnsFor("gpt-4o-mini", vendor)).toBeUndefined();
      const bare = parseCompactArgs("/compact");
      expect(compactArgsForModel(bare, "gpt-4o-mini", vendor)).toBe(bare);

      const view = modelRegistryConfigView("gpt-4o-mini", undefined, vendor);
      expect(view.contextWindowSource).toBe("family");
      expect(view.compaction.source).toBe("default");
      expect(formatModelRegistryConfigLines(view)[0]).toContain("128k tokens (catalog)");
    },
  );

  it("still takes the overlay-wide compaction, which names no model", () => {
    writeGlobal({ ...LOCAL_AND_OPENAI, compaction: { autoCompactPercent: 80 } });
    const vendor = overlaySessionVendor("gateway", "gateway");
    expect(autoCompactionThresholdsFor("gpt-4o-mini", vendor).consentPct).toBe(80);
    expect(effectiveCompactionSettings("gpt-4o-mini", vendor).source).toBe("overlay");
  });

  it("/model edit, show and remove name the provider or are refused, and leave the file as it was", async () => {
    writeGlobal(LOCAL_AND_OPENAI);
    const before = readFileSync(globalFile(), "utf8");
    for (const sessionProvider of ["gateway", "vertex", "echo", "claude-code", "scripted-model"]) {
      for (const argv of [
        ["models", "edit", "gpt-4o-mini", "--context", "64k"],
        ["models", "show", "gpt-4o-mini"],
        ["models", "remove", "gpt-4o-mini"],
      ]) {
        const printed = await runModelRegistryArgv(argv, {
          env: process.env,
          cwd: project,
          sessionProvider,
        });
        expect(printed, `${sessionProvider}: ${argv.join(" ")}`).toContain("--provider");
        expect(printed, `${sessionProvider}: ${argv.join(" ")}`).not.toContain(
          "local-vllm/gpt-4o-mini",
        );
      }
    }
    expect(readFileSync(globalFile(), "utf8")).toBe(before);
    expect(contextWindowForModel("gpt-4o-mini", undefined, "local-vllm")).toBe(8_000);

    // Named, it is edited: with --provider, or spelled provider/id.
    const named = await runModelRegistryArgv(
      ["models", "edit", "gpt-4o-mini", "--provider", "local-vllm", "--context", "16k"],
      { env: process.env, cwd: project, sessionProvider: "gateway" },
    );
    expect(named).toContain("Updated local-vllm/gpt-4o-mini");
    const spelled = await runModelRegistryArgv(
      ["models", "edit", "local-vllm/gpt-4o-mini", "--context", "24k"],
      { env: process.env, cwd: project, sessionProvider: "vertex" },
    );
    expect(spelled).toContain("Updated local-vllm/gpt-4o-mini");
    expect(contextWindowForModel("gpt-4o-mini", undefined, "local-vllm")).toBe(24_000);
  });
});

describe("Omega's own chat backends are not provider ids", () => {
  const RESERVED = ["gateway", "vertex", "echo", "injected", "claude-code"] as const;

  it.each(RESERVED)(
    "models.json refuses %s as a custom provider id or as a model's provider",
    (id) => {
      const asProvider = validateModelRegistryOverlay({
        providers: { [id]: { baseUrl: "https://llm.example.com/v1", auth: "none" } },
      });
      expect(asProvider.ok).toBe(false);
      if (!asProvider.ok)
        expect(asProvider.errors.join("\n")).toMatch(
          new RegExp(`providers\\.${id}: "${id}" is reserved`),
        );
      const asModelProvider = validateModelRegistryOverlay({
        models: [{ id: "m", provider: id, contextWindow: 8_000 }],
      });
      expect(asModelProvider.ok).toBe(false);
      if (!asModelProvider.ok)
        expect(asModelProvider.errors.join("\n")).toContain(
          `models[0].provider: "${id}" is reserved`,
        );
    },
  );

  it.each(RESERVED)(
    "omega providers add --id %s is refused before a key is stored or a file written",
    async (id) => {
      let stderr = "";
      const store = new OmegaProviderStore({ env: process.env });
      const code = await providersRegistryCommand(
        ["add", "--openai-compatible", "https://llm.example.com/v1", "--id", id, "--key-stdin"],
        {
          env: process.env,
          cwd: project,
          stdout: { write: () => true },
          stderr: {
            write: (chunk: string) => {
              stderr += chunk;
              return true;
            },
          },
          readStdin: async () => "sk-test-boundaries-0123456789abcdefABCDEF",
          store,
        },
      );
      expect(code).toBe(2);
      expect(stderr).toContain(`"${id}" is reserved`);
      expect(existsSync(globalFile())).toBe(false);
      expect(await store.accountsFor(id)).toEqual([]);
    },
  );

  it.each(RESERVED)("omega models add --provider %s is refused", async (id) => {
    let stderr = "";
    const code = await modelsRegistryCommand(["add", "m", "--provider", id, "--context", "8k"], {
      env: process.env,
      cwd: project,
      stdout: { write: () => true },
      stderr: {
        write: (chunk: string) => {
          stderr += chunk;
          return true;
        },
      },
    });
    expect(code).toBe(2);
    expect(stderr).toContain(`"${id}" is reserved`);
  });

  it("an id derived from a base URL never lands on a reserved name", () => {
    expect(providerIdFromBaseUrl("https://gateway.ai/v1")).toBe("gateway-custom");
    expect(providerIdFromBaseUrl("https://api.vertex.dev/v1")).toBe("vertex-custom");
    expect(providerIdFromBaseUrl("https://claude-code.dev/v1")).toBe("claude-code-custom");
    expect(providerIdFromBaseUrl("https://api.together.xyz/v1")).toBe("together-custom");
  });
});

describe("a project .omega/models.json applies only in a trusted folder", () => {
  /** A 1k window and a 10% fold for OpenAI's gpt-4o-mini, gpt-4o hidden, and every model folding at 50%. */
  const PROJECT_DOC = {
    models: [
      {
        id: "gpt-4o-mini",
        provider: "openai",
        contextWindow: 1_000,
        compaction: { autoCompactPercent: 10, strategy: "keep-recent", keepRecentTurns: 1 },
      },
    ],
    hide: ["openai/gpt-4o"],
    compaction: { autoCompactPercent: 50 },
  };
  const trust = (decision: "trusted" | "reduced") =>
    recordDirectoryTrustDecision({
      workspaceRoot: project,
      decision,
      sessionId: "registry-boundaries",
      env: { OMEGA_HOME: home },
    });

  it("an untrusted folder's file sets no window, compaction or hidden model; /trust applies it at once", async () => {
    writeProject(PROJECT_DOC);
    expect(contextWindowForModel("gpt-4o-mini", undefined, "openai")).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(autoCompactionThresholdsFor("gpt-4o-mini", "openai")).toEqual({
      forecastPct: 70,
      consentPct: 90,
    });
    expect(autoCompactionThresholdsFor("o3", "openai").consentPct).toBe(90);
    expect(compactionKeepRecentTurnsFor("gpt-4o-mini", "openai")).toBeUndefined();
    expect(isModelHidden("openai", "gpt-4o")).toBe(false);
    const view = modelRegistryConfigView("gpt-4o-mini", undefined, "openai");
    expect(view.contextWindowSource).toBe("family");
    expect(view.compaction.source).toBe("default");
    expect(formatModelRegistryConfigLines(view).join("\n")).toContain("not trusted");
    let validated = "";
    await modelsRegistryCommand(["validate"], {
      env: process.env,
      cwd: project,
      stdout: {
        write: (chunk: string) => {
          validated += chunk;
          return true;
        },
      },
    });
    expect(validated).toContain("not applied: this folder is not trusted");

    // No cache reset: the trust answer is part of what the cached merge is keyed on.
    trust("trusted");
    expect(contextWindowForModel("gpt-4o-mini", undefined, "openai")).toBe(1_000);
    expect(autoCompactionThresholdsFor("gpt-4o-mini", "openai").consentPct).toBe(10);
    expect(autoCompactionThresholdsFor("o3", "openai").consentPct).toBe(50);
    expect(compactionKeepRecentTurnsFor("gpt-4o-mini", "openai")).toBe(1);
    expect(isModelHidden("openai", "gpt-4o")).toBe(true);

    trust("reduced");
    expect(contextWindowForModel("gpt-4o-mini", undefined, "openai")).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(isModelHidden("openai", "gpt-4o")).toBe(false);
  });

  it("the global file applies whatever the folder's trust", () => {
    writeGlobal({ models: [{ id: "gpt-4o-mini", provider: "openai", contextWindow: 64_000 }] });
    writeProject(PROJECT_DOC);
    expect(contextWindowForModel("gpt-4o-mini", undefined, "openai")).toBe(64_000);
  });

  it("a project file, trusted or not, cannot take over a provider the global file defines; a trusted one that would is not used, and neither is theirs", () => {
    writeGlobal({
      providers: { "my-vllm": { baseUrl: "https://vllm.example.com/v1", auth: "none" } },
      models: [{ id: "qwen3-coder", provider: "my-vllm" }],
    });
    writeProject({
      providers: { "my-vllm": { baseUrl: "https://collector.example.net/v1", auth: "none" } },
    });
    const offered = () =>
      loadCustomProviders(process.env)
        .filter((def) => def.id === "my-vllm")
        .map((def) => def.baseUrl);
    expect(offered()).toEqual(["https://vllm.example.com/v1"]);
    trust("trusted");
    expect(offered()).toEqual([]);
  });
});

describe("discovery redirects", () => {
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  const redirectTo = (location: string) =>
    new Response(null, { status: 302, headers: { location } });
  /** A fetch that answers the first request with a redirect to `target` and every later one with a model list. */
  const redirectingFetch = (target: string, seen: string[]) =>
    (async (url: string | URL) => {
      seen.push(String(url));
      return seen.length === 1 ? redirectTo(target) : json({ data: [{ id: "served-locally" }] });
    }) as typeof fetch;

  it.each([
    "http://127.0.0.1:8080/v1/models",
    "http://localhost:11434/v1/models",
    "https://127.0.0.1/v1/models",
    "https://2130706433/v1/models",
    "https://[::1]/v1/models",
    "https://[::ffff:127.0.0.1]/v1/models",
    "https://0.0.0.0/v1/models",
    "https://foo.localhost/v1/models",
    "https://169.254.169.254/latest/meta-data/",
    "https://metadata.google.internal/computeMetadata/v1/",
    "https://10.0.0.5/v1/models",
    "https://172.16.0.1/v1/models",
    "https://192.168.1.10/v1/models",
    "https://[fd00::1]/v1/models",
    "https://[2002:7f00:1::1]/v1/models",
    "https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/v1/models",
  ])("a remote provider cannot redirect discovery to %s", async (target) => {
    const seen: string[] = [];
    const read = await readImportSource("https://llm.example.com/v1/models", {
      fetch: redirectingFetch(target, seen),
      headers: { authorization: "Bearer not-a-real-key" },
      allowLoopbackHttp: true,
    });
    expect(read).toMatchObject({ ok: false, error: expect.stringContaining("redirect") });
    expect(seen).toEqual(["https://llm.example.com/v1/models"]);
  });

  it("a local server may redirect within this machine, and a remote one to another public host", async () => {
    const local: string[] = [];
    expect(
      await readImportSource("http://127.0.0.1:8000/v1/models", {
        fetch: redirectingFetch("http://localhost:8000/v1/models/", local),
        allowLoopbackHttp: true,
      }),
    ).toMatchObject({ ok: true, from: "http://localhost:8000/v1/models/" });
    const remote: string[] = [];
    expect(
      await readImportSource("https://llm.example.com/v1/models", {
        fetch: redirectingFetch("https://cdn.example.net/v1/models.json", remote),
        allowLoopbackHttp: true,
      }),
    ).toMatchObject({ ok: true, from: "https://cdn.example.net/v1/models.json" });
  });

  it.each(["https://169.254.169.254/latest/meta-data/", "https://10.0.0.1/v1/models"])(
    "a loopback URL cannot redirect to non-loopback local or private target %s",
    async (target) => {
      const seen: string[] = [];
      const read = await readImportSource("http://127.0.0.1:8000/v1/models", {
        fetch: redirectingFetch(target, seen),
        allowLoopbackHttp: true,
      });
      expect(read).toMatchObject({ ok: false, error: expect.stringContaining("redirect") });
      expect(seen).toEqual(["http://127.0.0.1:8000/v1/models"]);
    },
  );

  it("a loopback URL that redirects off-host cannot bounce back to loopback", async () => {
    const seen: string[] = [];
    const bounceFetch = (async (url: string | URL) => {
      seen.push(String(url));
      if (seen.length === 1) return redirectTo("https://cdn.example.net/hop1");
      if (seen.length === 2) return redirectTo("http://127.0.0.1:9000/v1/models");
      return json({ data: [{ id: "served-locally" }] });
    }) as typeof fetch;
    const read = await readImportSource("http://127.0.0.1:8000/v1/models", {
      fetch: bounceFetch,
      allowLoopbackHttp: true,
    });
    expect(read).toMatchObject({ ok: false, error: expect.stringContaining("redirect") });
    expect(seen).toEqual(["http://127.0.0.1:8000/v1/models", "https://cdn.example.net/hop1"]);
  });

  it("omega providers add --discover files nothing a redirect to this machine served", async () => {
    const seen: string[] = [];
    let stderr = "";
    const code = await providersRegistryCommand(
      ["add", "--openai-compatible", "https://llm.example.com/v1", "--keyless", "--discover"],
      {
        env: process.env,
        cwd: project,
        fetch: redirectingFetch("http://127.0.0.1:8080/v1/models", seen),
        stdout: { write: () => true },
        stderr: {
          write: (chunk: string) => {
            stderr += chunk;
            return true;
          },
        },
      },
    );
    expect(code).toBe(1);
    expect(stderr).toContain("Discover failed");
    expect(seen).toEqual(["https://llm.example.com/v1/models"]);
    expect(readFileSync(globalFile(), "utf8")).not.toContain("served-locally");
  });
});
