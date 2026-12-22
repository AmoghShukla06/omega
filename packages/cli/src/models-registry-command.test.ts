import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  modelsRegistryCommand,
  parseTokenCount,
  providerIdFromBaseUrl,
  providersRegistryCommand,
} from "./models-registry-command.js";
import { providersCommand } from "./providers/providers-command.js";
import { modelCatalogList } from "./model-catalog-list.js";
import {
  overlayContextWindow,
  loadModelRegistry,
  resetModelRegistryCache,
} from "./connect/model-registry-overlay.js";
import { OmegaProviderStore } from "./providers/provider-store.js";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";

const FIXTURES = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "__fixtures__",
  "model-registry",
);
const KEY = "sk-test-registry-0123456789abcdefABCDEF";

let root: string;
let home: string;
let project: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-models-cmd-"));
  home = path.join(root, "home");
  project = path.join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  env = { OMEGA_HOME: home, PATH: process.env.PATH ?? "" };
  resetModelRegistryCache();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  resetModelRegistryCache();
});

function capture() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: {
        write: (chunk: string) => {
          stdout += chunk;
        },
      },
      stderr: {
        write: (chunk: string) => {
          stderr += chunk;
        },
      },
    },
    out: () => stdout,
    err: () => stderr,
  };
}

async function models(args: string[], extra: Record<string, unknown> = {}) {
  const c = capture();
  const code = await modelsRegistryCommand(args, { ...c.io, env, cwd: project, ...extra });
  return { code, out: c.out(), err: c.err() };
}

async function providers(args: string[], extra: Record<string, unknown> = {}) {
  const c = capture();
  const code = await providersRegistryCommand(args, { ...c.io, env, cwd: project, ...extra });
  return { code, out: c.out(), err: c.err() };
}

const globalFile = () =>
  JSON.parse(readFileSync(path.join(home, "models.json"), "utf8")) as Record<string, any>;

describe("omega models add / edit / remove", () => {
  it("adds a model with its context, output and price, and prints what it wrote", async () => {
    const result = await models([
      "add",
      "gpt-9",
      "--provider",
      "openai",
      "--context",
      "1m",
      "--max-output",
      "128k",
      "--input-price",
      "2",
      "--output-price",
      "8",
      "--reasoning",
      "low,high,max",
      "--default-effort",
      "high",
    ]);
    expect(result.code).toBe(0);
    expect(result.out).toContain(`Added openai/gpt-9 in ${path.join(home, "models.json")}`);
    expect(result.out).toContain(
      "1M ctx · 128k out · $2/$8 per 1M · reasoning low/high/max · effort high",
    );
    expect(globalFile().models).toEqual([
      {
        id: "gpt-9",
        provider: "openai",
        contextWindow: 1_000_000,
        maxOutputTokens: 128_000,
        pricing: { input: 2, output: 8 },
        capabilities: { reasoning: ["low", "high", "max"] },
        defaultEffort: "high",
      },
    ]);
  });

  it("says price unknown when no price is given", async () => {
    const result = await models(["add", "mystery", "--provider", "groq"]);
    expect(result.out).toContain("ctx from catalog · price unknown");
  });

  it("edits a catalog model's context window (omega models edit <id> --context 1000000)", async () => {
    const result = await models([
      "edit",
      "claude-opus-4-8",
      "--provider",
      "anthropic",
      "--context",
      "1000000",
      "--json",
    ]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({
      modelRegistry: {
        action: "edit",
        layer: "global",
        model: { id: "claude-opus-4-8", provider: "anthropic", contextWindow: 1_000_000 },
      },
    });
    expect(
      overlayContextWindow(
        "claude-opus-4-8",
        undefined,
        loadModelRegistry({ env, projectRoot: project }),
      ),
    ).toBe(1_000_000);
  });

  it("writes the project file with --project, and in a trusted folder it wins over the global one", async () => {
    await models(["add", "m", "--provider", "openai", "--context", "100k"]);
    const edit = await models([
      "edit",
      "m",
      "--provider",
      "openai",
      "--context",
      "300k",
      "--project",
    ]);
    expect(existsSync(path.join(project, ".omega", "models.json"))).toBe(true);
    // Not trusted yet: the receipt says so, and the global window stands.
    expect(edit.out).toContain("It applies once this folder is trusted");
    expect(
      overlayContextWindow("openai/m", undefined, loadModelRegistry({ env, projectRoot: project })),
    ).toBe(100_000);
    recordDirectoryTrustDecision({
      workspaceRoot: project,
      decision: "trusted",
      sessionId: "models-registry-command",
      env,
    });
    expect(
      overlayContextWindow("openai/m", undefined, loadModelRegistry({ env, projectRoot: project })),
    ).toBe(300_000);
    expect(
      (await models(["edit", "m", "--provider", "openai", "--context", "200k", "--project"])).out,
    ).not.toContain("It applies once this folder is trusted");
  });

  it("refuses an unknown provider and a duplicate add", async () => {
    const unknown = await models(["add", "x", "--provider", "nope"]);
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain('Unknown provider "nope"');
    await models(["add", "x", "--provider", "openai"]);
    const again = await models(["add", "x", "--provider", "openai"]);
    expect(again.code).toBe(2);
    expect(again.err).toContain("omega models edit x --provider openai");
  });

  it("removes an overlay entry, and hides a catalog model it cannot delete", async () => {
    await models(["add", "temp", "--provider", "openai"]);
    expect((await models(["remove", "temp", "--provider", "openai"])).out).toContain(
      "Removed openai/temp",
    );
    const hidden = await models(["remove", "gpt-4o", "--provider", "openai"]);
    expect(hidden.out).toContain("openai/gpt-4o is a catalog model, so it is now hidden");
    expect(globalFile().hide).toEqual(["openai/gpt-4o"]);
    await models(["unhide", "openai/gpt-4o"]);
    expect(globalFile().hide).toBeUndefined();
  });

  it("sets per-model compaction", async () => {
    await models([
      "edit",
      "gpt-4o",
      "--provider",
      "openai",
      "--compact-at",
      "80",
      "--compact-strategy",
      "tool-gist",
      "--keep-recent",
      "6",
    ]);
    expect(globalFile().models[0].compaction).toEqual({
      autoCompactPercent: 80,
      strategy: "tool-gist",
      keepRecentTurns: 6,
    });
    const bad = await models([
      "edit",
      "gpt-4o",
      "--provider",
      "openai",
      "--compact-at",
      "50",
      "--compact-forecast",
      "60",
    ]);
    expect(bad.code).toBe(2);
  });

  it("reads token counts in k and m", () => {
    expect(parseTokenCount("200k")).toBe(200_000);
    expect(parseTokenCount("1.5M")).toBe(1_500_000);
    expect(parseTokenCount("131072")).toBe(131_072);
    expect(parseTokenCount("lots")).toBeUndefined();
  });
});

describe("omega models import", () => {
  it("imports an OpenRouter file with a filter, and a dry run writes nothing", async () => {
    const file = path.join(FIXTURES, "openrouter-models.json");
    const dry = await models(["import", file, "--only", "openai/*,meta-llama/*", "--dry-run"]);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain(
      "Would import 2 openrouter model(s) under openrouter: 2 added, 0 updated, 0 unchanged, 0 skipped (dry run: nothing written)",
    );
    expect(existsSync(path.join(home, "models.json"))).toBe(false);
    const real = await models(["import", file, "--only", "openai/*"]);
    expect(real.out).toContain("Imported 1 openrouter model(s) under openrouter: 1 added");
    expect(globalFile().models[0]).toMatchObject({
      id: "openai/gpt-4o-mini",
      provider: "openrouter",
      contextWindow: 128000,
      pricing: { input: 0.15, output: 0.6 },
    });
    const again = await models(["import", file, "--only", "openai/*", "--json"]);
    expect(JSON.parse(again.out).modelRegistry).toMatchObject({
      added: 0,
      updated: 0,
      unchanged: 1,
    });
  });

  it("imports LiteLLM and models.dev with a source provider", async () => {
    const lite = await models([
      "import",
      path.join(FIXTURES, "litellm-prices.json"),
      "--source-provider",
      "anthropic",
    ]);
    expect(lite.out).toContain("Imported 1 litellm model(s) under anthropic");
    const dev = await models([
      "import",
      path.join(FIXTURES, "models-dev-api.json"),
      "--source-provider",
      "groq",
    ]);
    expect(dev.out).toContain("Imported 1 models-dev model(s) under groq: 1 added");
    expect(dev.out).toContain("skipped whisper-large-v3: transcription model");
  });

  it("fetches an https URL and refuses plain http", async () => {
    const body = readFileSync(path.join(FIXTURES, "vllm-v1-models.json"), "utf8");
    await providers([
      "add",
      "--openai-compatible",
      "https://vllm.example.com/v1",
      "--id",
      "my-vllm",
      "--keyless",
    ]);
    const fetchImpl = (async () => new Response(body, { status: 200 })) as typeof fetch;
    const ok = await models(
      ["import", "https://vllm.example.com/v1/models", "--provider", "my-vllm"],
      { fetch: fetchImpl },
    );
    expect(ok.out).toContain("Imported 1 openai model(s) under my-vllm");
    const refused = await models(
      ["import", "http://catalog.example.com/models.json", "--provider", "my-vllm"],
      { fetch: fetchImpl },
    );
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("https://");
  });

  it("refuses to file models under a provider that does not exist", async () => {
    const result = await models([
      "import",
      path.join(FIXTURES, "openai-v1-models.json"),
      "--provider",
      "ghost",
    ]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("omega providers add --openai-compatible");
  });
});

describe("omega models validate / compaction / show", () => {
  it("validates both files and exits 1 on errors", async () => {
    writeFileSync(
      path.join(home, "models.json"),
      JSON.stringify({ models: [{ id: "x", provider: "openai", contextWindow: 0 }] }),
    );
    const result = await models(["validate"]);
    expect(result.code).toBe(1);
    expect(result.out).toContain("has 1 error(s), so it is not applied:");
    expect(result.out).toContain("models[0].contextWindow");
    const edit = await models(["add", "y", "--provider", "openai"]);
    expect(edit.code).toBe(1);
    expect(edit.err).toContain("has errors, so it was not changed");
  });

  it("shows and sets the overlay-wide compaction settings", async () => {
    expect((await models(["compaction"])).out).toContain(
      "compaction: auto-compact at 90% of the context window (forecast at 70%) · strategy summarize · from default",
    );
    const set = await models([
      "compaction",
      "--auto-compact",
      "85",
      "--strategy",
      "keep-recent",
      "--keep-recent",
      "6",
    ]);
    expect(set.out).toContain(
      "auto-compact at 85% of the context window (forecast at 70%) · strategy keep-recent · keep last 6 turns · from overlay",
    );
    expect(globalFile().compaction).toEqual({
      autoCompactPercent: 85,
      strategy: "keep-recent",
      keepRecentTurns: 6,
    });
    await models(["compaction", "--reset"]);
    expect(globalFile().compaction).toBeUndefined();
  });

  it("shows one model's merged view", async () => {
    await models(["edit", "gpt-4o", "--provider", "openai", "--context", "2m"]);
    const result = await models(["show", "gpt-4o", "--provider", "openai"]);
    expect(result.out).toContain("openai/gpt-4o");
    expect(result.out).toContain("overlay (global): 2M ctx");
  });
});

describe("omega providers add --openai-compatible / discover / remove", () => {
  it("edits a custom provider's URL, without its trailing slashes", async () => {
    const add = ["--openai-compatible", "https://llm.example.com/v1//", "--id", "acme", "--keyless"];
    expect((await providers(["add", ...add])).code).toBe(0);
    const baseUrl = () => loadModelRegistry({ env, cwd: project }).providers[0]?.baseUrl;
    expect(baseUrl()).toBe("https://llm.example.com/v1");
    const edit = await providers(["edit", "acme", "--openai-compatible", "https://eu.example.com/v2///"]);
    expect(edit.err).toBe("");
    expect(baseUrl()).toBe("https://eu.example.com/v2");
    const started = performance.now();
    await providers(["edit", "acme", "--openai-compatible", `https://eu.example.com/${"/".repeat(100_000)}v3`]);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("adds a provider with an env var reference, never a key", async () => {
    const result = await providers([
      "add",
      "--openai-compatible",
      "https://api.llmhost.example/v1",
      "--auth-env",
      "LLMHOST_KEY_X",
    ]);
    expect(result.code).toBe(0);
    expect(result.out).toContain(
      "Added provider llmhost (https://api.llmhost.example/v1, key from $LLMHOST_KEY_X)",
    );
    expect(result.out).toContain("$LLMHOST_KEY_X is not set in this shell");
    expect(globalFile().providers.llmhost).toEqual({
      baseUrl: "https://api.llmhost.example/v1",
      auth: { env: "LLMHOST_KEY_X" },
    });
  });

  it("stores a piped key in the secret store and writes only the account id", async () => {
    const store = new OmegaProviderStore({ env });
    const result = await providers(
      ["add", "--openai-compatible", "https://llm.example.com/v1", "--id", "acme", "--key-stdin"],
      { readStdin: async () => `${KEY}\n`, store },
    );
    expect(result.code).toBe(0);
    expect(result.out).not.toContain(KEY);
    const text = readFileSync(path.join(home, "models.json"), "utf8");
    expect(text).not.toContain(KEY);
    const credential = globalFile().providers.acme.auth.credential as string;
    const material = await store.resolveSecret(credential);
    expect(material?.kind === "api-key" ? material.secret.reveal() : undefined).toBe(KEY);
    const removed = await providers(["remove", "acme"], { store });
    expect(removed.out).toContain("Removed provider acme and 0 model(s)");
    expect(removed.out).toContain("its stored key was deleted");
    expect(await store.account(credential)).toBeUndefined();
  });

  it("refuses a key in place of a variable name, plain http to a remote host, and a built-in id", async () => {
    expect(
      (
        await providers([
          "add",
          "--openai-compatible",
          "https://x.example.com/v1",
          "--auth-env",
          KEY,
        ])
      ).code,
    ).toBe(2);
    expect(
      (await providers(["add", "--openai-compatible", "http://x.example.com/v1", "--keyless"])).err,
    ).toContain("https://");
    expect(
      (
        await providers([
          "add",
          "--openai-compatible",
          "https://x.example.com/v1",
          "--id",
          "openai",
          "--keyless",
        ])
      ).err,
    ).toContain("built-in");
    expect(
      (await providers(["add", "--openai-compatible", "https://x.example.com/v1"])).err,
    ).toContain("--auth-env NAME");
  });

  it("discovers models with the provider's own key, sent only to its base URL", async () => {
    const calls: { url: string; auth: string | undefined }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, auth: (init?.headers as Record<string, string>)?.authorization });
      return new Response(readFileSync(path.join(FIXTURES, "vllm-v1-models.json"), "utf8"), {
        status: 200,
      });
    }) as typeof fetch;
    env.MY_VLLM_KEY = "vllm-secret-value";
    const result = await providers(
      [
        "add",
        "--openai-compatible",
        "https://vllm.example.com/v1",
        "--id",
        "my-vllm",
        "--auth-env",
        "MY_VLLM_KEY",
        "--discover",
      ],
      { fetch: fetchImpl },
    );
    expect(result.code).toBe(0);
    expect(calls).toEqual([
      { url: "https://vllm.example.com/v1/models", auth: "Bearer vllm-secret-value" },
    ]);
    expect(result.out).toContain(
      "Discovered 1 model(s) at https://vllm.example.com/v1/models: 1 added",
    );
    expect(result.out).not.toContain("vllm-secret-value");
    const file = globalFile();
    expect(file.providers["my-vllm"].defaultModel).toBe("meta-llama/Llama-3.3-70B-Instruct");
    expect(file.models).toEqual([
      { id: "meta-llama/Llama-3.3-70B-Instruct", provider: "my-vllm", contextWindow: 131072 },
    ]);
  });

  it("allows http discover on a loopback server", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ data: [{ id: "qwen3:8b" }] }), {
        status: 200,
      })) as typeof fetch;
    const result = await providers(
      ["add", "--openai-compatible", "http://127.0.0.1:11434/v1", "--discover"],
      { fetch: fetchImpl },
    );
    expect(result.code).toBe(0);
    expect(result.out).toContain("Added provider local-11434 (http://127.0.0.1:11434/v1, keyless)");
    expect(globalFile().models[0]).toEqual({ id: "qwen3:8b", provider: "local-11434" });
  });

  it("derives provider ids from the host", () => {
    expect(providerIdFromBaseUrl("https://api.llmhost.example/v1")).toBe("llmhost");
    // A host named like a built-in vendor gets a suffix, so it never shadows the built-in provider.
    expect(providerIdFromBaseUrl("https://api.together.xyz/v1")).toBe("together-custom");
    expect(providerIdFromBaseUrl("https://api.openai.com/v1")).toBe("openai-custom");
    expect(providerIdFromBaseUrl("http://localhost:8000/v1")).toBe("local-8000");
  });
});

describe("the existing commands show the overlay", () => {
  it("omega providers list adds a custom-providers section; the account forms still route as before", async () => {
    await providers([
      "add",
      "--openai-compatible",
      "https://vllm.example.com/v1",
      "--id",
      "my-vllm",
      "--auth-env",
      "MY_VLLM_KEY",
    ]);
    let out = "";
    const code = await providersCommand(["list"], {
      stdout: {
        write: (c: string) => {
          out += c;
        },
      },
      env,
      store: new OmegaProviderStore({ env }),
    });
    expect(code).toBe(0);
    expect(out).toContain("Custom providers (models.json):");
    expect(out).toContain(
      "my-vllm  https://vllm.example.com/v1  env MY_VLLM_KEY  0 model(s)  [global]  inactive: no models yet",
    );
  });

  it("omega models list joins overlay models, marks them and drops hidden ones", async () => {
    await models(["add", "gpt-9", "--provider", "openai", "--context", "1m"]);
    await models(["hide", "openai/gpt-4o"]);
    let out = "";
    const code = await modelCatalogList(["--provider", "openai"], {
      stdout: {
        write: (c: string) => {
          out += c;
        },
      },
      env,
    });
    expect(code).toBe(0);
    expect(out).toContain("  gpt-9  · models.json: 1M ctx · price unknown");
    expect(out.split("\n")).not.toContain("  gpt-4o");
  });
});
