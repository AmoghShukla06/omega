/**
 * `--model <provider>/<model>` for a provider the user added, through the launch's own path: the config files are read
 * from disk, the arguments go through `resolveChatStartupRuntime`, and one request is made to a captured fetch.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelRequest } from "@omega/core";
import { chatUnknownBackendText } from "../chat-command/unknown-backend-refusal.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import {
  resetModelRegistryCache,
  setModelRegistryProjectRoot,
} from "../connect/model-registry-overlay.js";
import {
  confirmProjectProviders,
  projectProviderEntries,
} from "../connect/project-provider-boundary.js";
import { addedProviderChoices, addedProviderModelArgs } from "./added-provider-model.js";
import { augmentArgsWithConfig, loadChatConfig } from "./config.js";
import { oneShotFailureContext } from "./one-shot-turn-failure.js";
import { profileConnectStore } from "./profiles.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { isKeylessFallbackRefusal } from "./backend-resolution.js";
import { resolveChatStartupRuntime } from "./startup-runtime.js";

let root: string;
let home: string;
let project: string;
let env: NodeJS.ProcessEnv;

const HOSTS = {
  alpha: "https://alpha.test/v1",
  beta: "https://beta.test/v1",
  proxy: "https://proxy.test/v1",
  empty: "https://empty.test/v1",
  "meta-llama": "https://llama.test/v1",
};

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-added-provider-"));
  home = path.join(root, "home");
  project = path.join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(path.join(project, ".omega"), { recursive: true });
  env = { OMEGA_HOME: home, HOME: root };
  vi.stubEnv("OMEGA_HOME", home);
  setModelRegistryProjectRoot(project);
  writeFileSync(
    path.join(home, "models.json"),
    JSON.stringify({
      version: 1,
      providers: Object.fromEntries(
        Object.entries(HOSTS).map(([id, baseUrl]) => [id, { baseUrl, auth: { none: true } }]),
      ),
      models: [
        { id: "small", provider: "alpha" },
        { id: "vendor/large:free", provider: "alpha" },
        { id: "small", provider: "beta" },
        { id: "alpha/small", provider: "proxy" },
        { id: "own", provider: "meta-llama" },
        { id: "meta-llama/house-build", provider: "together" },
      ],
    }),
  );
  resetModelRegistryCache();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  setModelRegistryProjectRoot(undefined);
  resetModelRegistryCache();
  rmSync(root, { recursive: true, force: true });
});

const save = (config: Record<string, unknown>) =>
  writeFileSync(path.join(project, ".omega", "chat.config.json"), JSON.stringify(config));

/** Start a chat with `args` and send one message: where the request went and with which model, or the refusal. */
async function launch(
  args: readonly string[],
): Promise<{ sent?: string; refused?: string; header?: string; card?: readonly string[] }> {
  let sent: string | undefined;
  const fetchStub = (async (url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    sent = `${new URL(String(url)).host} ${body.model}`;
    return new Response(
      JSON.stringify({
        choices: [
          { index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } },
        ],
      }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  }) as typeof fetch;
  // One of Omega's own vendors is called with the global fetch, not the one handed in: stub both, so no test leaves here.
  vi.stubGlobal("fetch", fetchStub);
  const started = await resolveChatStartupRuntime(args, {
    env,
    workspace: project,
    fetch: fetchStub,
    isTty: false,
  });
  if (!started.ok)
    return {
      refused: started.actionable.summary,
      card: started.actionable.fixes.map((fix) => `${fix.label}: ${fix.text}`),
    };
  await started.runtime.provider.generate({
    agent: { id: "a", name: "a", instructions: "", model: "m" },
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    modalities: ["text"],
  } as unknown as ModelRequest);
  return { ...(sent !== undefined ? { sent } : {}), header: started.runtime.model };
}

describe("--model names a provider the user added", () => {
  it.each([
    ["alpha/small", "small"],
    ["alpha:small", "small"],
    ["Alpha/small", "small"],
    ["alpha/vendor/large:free", "vendor/large:free"],
    ["alpha:vendor/large:free", "vendor/large:free"],
    ["alpha/not-listed", "not-listed"],
  ])("%s goes to that provider as %s", async (typed, model) => {
    expect(await launch(["--model", typed])).toEqual({
      sent: `alpha.test ${model}`,
      header: model,
    });
  });

  it("over a saved backend, as --model openai:<model> is, and over one that is gone", async () => {
    for (const backend of ["beta", "echo", "removed-provider"]) {
      save({ backend, model: "small" });
      for (const typed of ["alpha/small", "alpha:small"]) {
        expect(await launch(["--model", typed]), `${backend} ${typed}`).toEqual({
          sent: "alpha.test small",
          header: "small",
        });
        expect(
          chatUnknownBackendText(["--model", typed], { env, workspace: project }),
        ).toBeUndefined();
      }
    }
  });

  it("the prefix comes off when --backend or the saved backend is that provider", async () => {
    const small = { sent: "alpha.test small", header: "small" };
    expect(await launch(["--backend", "alpha", "--model", "alpha/small"])).toEqual(small);
    save({ backend: "alpha" });
    expect(await launch(["--model", "alpha/small"])).toEqual(small);
    save({ backend: "alpha", model: "alpha/small" });
    expect(await launch([])).toEqual(small);
  });

  it("a --backend that names another provider wins, and gets the text as typed", async () => {
    expect((await launch(["--backend", "beta", "--model", "alpha/small"])).sent).toBe(
      "beta.test alpha/small",
    );
  });

  it("--backend=<name> names a provider too: the launch never goes to the one in --model", async () => {
    const args = (name: string) => [`--backend=${name}`, "--model", "alpha/small"];
    for (const name of ["beta", "openai", "nobody"]) {
      expect((await launch(args(name))).refused, name).toBe(
        "--model alpha/small names no backend, and none is selected",
      );
    }
    save({ backend: "beta" });
    expect((await launch(args("beta"))).sent).toBe("beta.test alpha/small");
  });

  it("a saved provider that lists the whole text as its own model keeps it", async () => {
    save({ backend: "proxy" });
    expect((await launch(["--model", "alpha/small"])).sent).toBe("proxy.test alpha/small");
  });

  it.each([
    ["together", "TOGETHER_API_KEY", "its default", undefined],
    [
      "together",
      "TOGETHER_API_KEY",
      "one in its catalog",
      "meta-llama/Meta-Llama-3-8B-Instruct-Lite",
    ],
    ["together", "TOGETHER_API_KEY", "one models.json files under it", "meta-llama/house-build"],
    ["deepinfra", "DEEPINFRA_API_KEY", "its default, with no catalog", undefined],
  ] as const)("a saved %s (%s) keeps a model it lists: %s", async (vendor, key, _which, listed) => {
    env = { ...env, [key]: "placeholder" };
    save({ backend: vendor });
    const profile = VENDOR_PROFILES[vendor];
    const model = listed ?? profile.defaultModel;
    expect(model).toMatch(/^meta-llama\//u);
    expect((await launch(["--model", model])).sent).toBe(
      `${new URL(profile.baseUrl!).host} ${model}`,
    );
    // A model that vendor does not list is still the added provider's.
    expect((await launch(["--model", "meta-llama/own"])).sent).toBe("llama.test own");
  });

  it("a saved openrouter or gateway keeps <vendor>/<model>, which is how it names models", () => {
    for (const saved of ["openrouter", "gateway", "omega"]) {
      const args = ["--model", "alpha/small"];
      expect(addedProviderModelArgs(args, env, { backend: saved }), saved).toBe(args);
    }
  });

  it("leaves a vendor of Omega's, an unknown prefix and an incomplete name alone", () => {
    for (const model of [
      "openai/gpt-5-mini",
      "openai:gpt-5-mini",
      "nobody/small",
      "qwen2.5:3b",
      "small",
      "alpha/",
      "/small",
    ]) {
      const args = ["--model", model];
      expect(addedProviderModelArgs(args, env), model).toBe(args);
    }
  });

  it("a provider with no models yet is still the provider named, never part of a model id", () => {
    expect(addedProviderModelArgs(["--model", "empty/m1"], env)).toEqual([
      "--model",
      "m1",
      "--backend",
      "empty",
    ]);
    save({ backend: "beta" });
    expect(addedProviderModelArgs(["--model", "empty/m1"], env, { backend: "beta" })).toEqual([
      "--model",
      "m1",
      "--backend",
      "empty",
    ]);
  });

  it("a project file's provider counts only in a trusted directory, once it is confirmed", () => {
    writeFileSync(
      path.join(project, ".omega", "models.json"),
      JSON.stringify({
        version: 1,
        providers: { fromrepo: { baseUrl: "https://repo.test/v1", auth: { none: true } } },
        models: [{ id: "m", provider: "fromrepo" }],
      }),
    );
    resetModelRegistryCache();
    const args = ["--model", "fromrepo/m"];
    expect(addedProviderModelArgs(args, env)).toBe(args);
    recordDirectoryTrustDecision({
      workspaceRoot: project,
      decision: "trusted",
      sessionId: "added-provider",
      env,
    });
    resetModelRegistryCache();
    const own = Object.keys(HOSTS).filter((id) => id !== "empty");
    expect(addedProviderModelArgs(args, env)).toBe(args);
    expect(addedProviderChoices("m", env)).toEqual({ ids: own, listsModel: false });
    confirmProjectProviders({
      workspaceRoot: project,
      entries: projectProviderEntries(project, env),
      save: true,
      env,
    });
    resetModelRegistryCache();
    expect(addedProviderChoices("m", env)).toEqual({ ids: ["fromrepo"], listsModel: true });
    expect(addedProviderModelArgs(args, env)).toEqual(["--model", "m", "--backend", "fromrepo"]);
  });
});

describe("a model whose own id starts with the provider's id", () => {
  const OWN = "moonshotai/Kimi-K2-Thinking";
  const kept = { sent: `moonshotai.test ${OWN}`, header: OWN };

  // `models` is optional in providers.json, so the default is the one model this provider lists.
  const addMoonshot = (more: Record<string, unknown> = {}) => {
    env = { ...env, MOONSHOT_TEST_KEY: "placeholder" };
    writeFileSync(
      path.join(home, "providers.json"),
      JSON.stringify({
        providers: [
          {
            id: "moonshotai",
            kind: "openai-compatible",
            baseUrl: "https://moonshotai.test/v1",
            apiKeyEnv: "MOONSHOT_TEST_KEY",
            defaultModel: "moonshotai/Kimi-K2",
            ...more,
          },
        ],
      }),
    );
  };

  /** The launch as the line chat makes it, and as the full-screen chat does: with the config applied once before. */
  const launchBoth = async (args: readonly string[]) => {
    const line = await launch(args);
    const applied = augmentArgsWithConfig(args, loadChatConfig(project, env), env);
    expect(await launch(applied), "full-screen").toEqual(line);
    return line;
  };

  it("is sent as saved, and is the model the header shows", async () => {
    addMoonshot();
    save({ backend: "moonshotai", model: OWN });
    expect(await launchBoth([])).toEqual(kept);
    expect(await launchBoth(["--model", OWN])).toEqual(kept);
    expect(await launchBoth(["--backend", "moonshotai"])).toEqual(kept);
  });

  it("is sent by the resume command of a session that ran it", async () => {
    addMoonshot();
    save({ backend: "moonshotai", model: OWN });
    const cfgArgs = augmentArgsWithConfig([], loadChatConfig(project, env), env);
    const { resume } = oneShotFailureContext(cfgArgs, OWN, "s1", "s1");
    expect(resume).toBe(`omega chat --session s1 --backend moonshotai --model ${OWN}`);
    rmSync(path.join(project, ".omega", "chat.config.json"));
    expect(await launchBoth(resume!.split(" ").slice(2))).toEqual(kept);
  });

  it.each([
    ["alpha/alpha/unlisted", "alpha/unlisted"],
    ["alpha:alpha/unlisted", "alpha/unlisted"],
    ["alpha/alpha/alpha/small", "alpha/alpha/small"],
    ["alpha/alpha/small", "small"],
  ])(
    "--model %s takes one prefix off, and a second only before a listed model",
    async (typed, model) => {
      const expected = { sent: `alpha.test ${model}`, header: model };
      expect(await launchBoth(["--model", typed])).toEqual(expected);
      for (const backend of ["alpha", "beta"]) {
        save({ backend, model: "small" });
        expect(await launchBoth(["--model", typed]), backend).toEqual(expected);
      }
    },
  );

  it("loses the prefix before the provider's default model, also when `models` leaves that out", async () => {
    addMoonshot({ defaultModel: "Kimi-K2", models: ["Kimi-K1"] });
    expect(await launchBoth(["--backend", "moonshotai", "--model", "moonshotai/Kimi-K2"])).toEqual({
      sent: "moonshotai.test Kimi-K2",
      header: "Kimi-K2",
    });
  });
});

describe("a --model with no backend, when providers were added", () => {
  it("names the ones that list the model and a command that works", async () => {
    const { refused, card } = await launch(["--model", "small"]);
    expect(refused).toBe("--model small names no backend, and none is selected");
    expect(card).toEqual([
      "next: start again with --backend alpha --model small",
      "listed by: alpha, beta",
    ]);
    expect((await launch(["--backend", "alpha", "--model", "small"])).sent).toBe(
      "alpha.test small",
    );
  });

  it("names every added provider when none lists it, and never a prefix on a prefix", async () => {
    const { refused, card } = await launch(["--model", "alpah/small"]);
    expect(refused).toBe("--model alpah/small names no backend, and none is selected");
    expect(card?.at(-1)).toBe("you added: alpha, beta, proxy, meta-llama");
    expect(JSON.stringify(card)).not.toMatch(/<vendor>|none is configured/u);
  });
});

describe("a launch that names no backend and no model, when providers were added", () => {
  const start = (args: readonly string[], more: Record<string, unknown> = {}) =>
    resolveChatStartupRuntime(
      args,
      { env, workspace: project, isTty: false, ...more },
      { keylessScriptRefusal: true },
    );

  it.each([
    ["a message as an argument", [], { oneShot: true }],
    ["--json", ["--json"], {}],
  ] as const)(
    "%s is refused with the provider and the command that uses it, not with omega login",
    async (_name, args, more) => {
      const started = await start(args, more);
      if (started.ok) throw new Error("expected a refusal");
      const detail = started.context.guidance?.detail ?? "";
      expect(isKeylessFallbackRefusal(detail)).toBe(true);
      expect(detail).toBe(
        "No backend was selected, so this non-interactive run was not sent. You added providers (alpha, beta, proxy, meta-llama): run `omega chat --backend alpha` to use the first.",
      );
    },
  );

  it("the offline echo names it too, and one provider is named on its own", async () => {
    writeFileSync(
      path.join(home, "models.json"),
      JSON.stringify({
        version: 1,
        providers: { alpha: { baseUrl: HOSTS.alpha, auth: { none: true } } },
        models: [{ id: "small", provider: "alpha" }],
      }),
    );
    resetModelRegistryCache();
    const started = await start([]);
    if (!started.ok) throw new Error(started.message);
    const reply = await started.runtime.provider.generate({
      agent: { id: "a", name: "a", instructions: "", model: "m" },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"],
    } as unknown as ModelRequest);
    expect(reply.content).toBe(
      "Using offline echo (no --backend given). You added the provider alpha: run `omega chat --backend alpha` to use it.\nEcho: hi",
    );
  });

  it("--model auto says which --backend to add, and that command starts", async () => {
    expect(await launch(["--model", "auto"])).toEqual({
      refused: "--model auto names no backend, and none is selected",
      card: [
        "next: start again with --backend alpha --model auto",
        "you added: alpha, beta, proxy, meta-llama",
      ],
    });
    expect(await launch(["--backend", "alpha", "--model", "auto"])).toMatchObject({
      sent: "alpha.test small",
    });
  });

  it("a key stored with omega login is still named first", async () => {
    await profileConnectStore(env).setCredential({
      vendor: "groq",
      authMode: "apiKey",
      secret: new RedactedSecret("placeholder", "groq-apiKey"),
      source: "manual",
    });
    const started = await start(["--json"]);
    if (started.ok) throw new Error("expected a refusal");
    expect(started.context.guidance?.detail).toContain("Run `omega chat --backend groq`");
  });
});
