/**
 * A project's `.omega/models.json` and the person's own providers and keys: what may meet, through the paths that send
 * (backend resolution and discovery) and the questions that ask (trust-directory, the line-mode card, --trust-directory).
 * Every request goes to an injected fetch, and every key here is a placeholder.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as core from "@omega/core";
import {
  BUILTIN_API_KEY_ENV,
  BUILTIN_PROVIDERS,
  MODELS_DEV_KEY_ENV_ALIASES,
  MODELS_DEV_PROVIDERS,
  MODEL_STRING_ONLY_VENDOR_IDS,
  NATIVE_PROTOCOL_VENDORS,
  NATIVE_PROTOCOL_VENDOR_INFO,
  SEARCH_PROVIDERS,
  VERTEX_CREDENTIAL_ENV_KEYS,
  WATSONX_PROJECT_ID_ENV,
  WATSONX_URL_ENV,
  createProviderFromModel,
  isSensitiveSecretFieldName,
  registryVendorRoute,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveBackendProvider } from "../backend-provider.js";
import { resolveChatBackend } from "../chat/backend-resolution.js";
import { loadCustomProviders, resolveCustomProviderBackend } from "../chat/custom-providers.js";
import { formatOneShotStartupFailure } from "../chat-command/startup.js";
import {
  buildChatStartupActionableFailure,
  CONFIRM_PROVIDER_FIX,
  resolveChatStartupRuntime,
} from "../chat/startup-runtime.js";
import { createProfile } from "../chat/profiles.js";
import { CONNECTOR_CATALOG } from "../chat/connector-recipes.generated.js";
import { applyDirectoryTrustArgv } from "../chat/directory-trust-argv.js";
import { trustDirectoryCommand } from "../chat/directory-trust-command.js";
import { buildDirectoryTrustInventory } from "../chat/directory-trust-inventory.js";
import { runLineModeTrustCard } from "../chat/directory-trust-line-card.js";
import { createDirectoryTrustLineCommand } from "../chat/directory-trust-line-command.js";
import { directoryTrustPreview } from "../chat/directory-trust-preview.js";
import {
  readDirectoryTrustStatus,
  formatDirectoryTrustStatus,
  withDirectoryTrustInventory,
} from "../chat/directory-trust-status.js";
import { recordDirectoryTrustDecision, resolveDirectoryKey } from "../chat/directory-trust.js";
import { OMEGA_TOOL_CALL_ENV } from "../chat/tool-call-ancestry.js";
import {
  customProvidersListLines,
  modelsRegistryCommand,
  providersRegistryCommand,
} from "../models-registry-command.js";
import { firstStartPath, noteFirstStart } from "../first-start.js";
import { OmegaProviderStore } from "../providers/provider-store.js";
import { FAST_VENDORS } from "../startup-fast-path.js";
import { RedactedSecret } from "./redacted-secret.js";
import {
  loadModelRegistry,
  resetModelRegistryCache,
  setModelRegistryProjectRoot,
} from "./model-registry-overlay.js";
import {
  OMEGA_SECRET_VARIABLES,
  confirmProjectProviders,
  forgetProjectProviders,
  projectProviderConflict,
  projectProviderEntries,
  projectProvidersStorePath,
  unconfirmedProjectProviders,
} from "./project-provider-boundary.js";
import {
  CONNECT_VENDORS,
  NATIVE_CONNECT_VENDORS,
  vendorApiKeyEnvNames,
} from "./vendor-metadata.js";

const MINE = "https://mine.example.com/v1";
const THEIRS = "https://theirs.example.net/v1";
const TERMINAL = () => [{ pid: 4100, ppid: 1, command: "-zsh" }];

let root: string;
let home: string;
let project: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-provider-boundary-"));
  home = path.join(root, "home");
  project = path.join(root, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(path.join(project, ".omega"), { recursive: true });
  env = {
    OMEGA_HOME: home,
    HOME: root,
    PATH: process.env["PATH"],
    OPENAI_API_KEY: "placeholder-openai",
    MY_LLM_KEY: "placeholder-mine",
    TEAM_LLM_KEY: "placeholder-team",
  };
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

/** Trust the folder and confirm everything its models.json asks for, as a `y` at the question does. */
function trustAsShown(): void {
  const entries = projectProviderEntries(project, env);
  recordDirectoryTrustDecision({
    workspaceRoot: project,
    decision: "trusted",
    sessionId: "t",
    env,
  });
  confirmProjectProviders({ workspaceRoot: project, entries, save: true, env });
}

interface Sent {
  readonly url: string;
  readonly carried: string;
}

const later = () => new Promise((resolve) => setTimeout(resolve, 20));

/** What the folder is after an update: everything until now was done with the version before it. */
async function update(): Promise<void> {
  await later();
  rmSync(firstStartPath(env), { force: true }); // the earlier version wrote none
  noteFirstStart(env, { installedAt: Date.now() + 3_600_000 });
  await later();
}

/** What `run` writes to stderr. */
async function stderrOf(run: () => unknown): Promise<string> {
  let said = "";
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((text) => {
    said += String(text);
    return true;
  });
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return said;
}

/** Send one chat turn and one discovery to provider `id`; what left, with every header value joined. */
async function send(
  id: string,
): Promise<{ readonly sent: readonly Sent[]; readonly said: string }> {
  const sent: Sent[] = [];
  const fetchStub = (async (url: string | URL | Request, init?: RequestInit) => {
    const target = url instanceof Request ? url.url : String(url);
    const headers = new Headers(init?.headers ?? (url instanceof Request ? url.headers : {}));
    const values: string[] = [];
    headers.forEach((value) => values.push(value));
    sent.push({ url: target, carried: values.join(" ") });
    return target.endsWith("/models")
      ? Response.json({ data: [{ id: "m1" }] })
      : Response.json({
          choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        });
  }) as typeof fetch;
  let said = "";
  const backend = await resolveCustomProviderBackend({
    vendor: id,
    model: "m1",
    env,
    fetch: fetchStub,
  });
  if (backend.ok)
    await backend.provider
      .generate({ model: "m1", messages: [{ role: "user", content: "hi" }], tools: [] } as never)
      .catch(() => undefined);
  else said += backend.reason;
  const write = (text: string): boolean => {
    said += text;
    return true;
  };
  await providersRegistryCommand(["discover", id], {
    env,
    cwd: project,
    fetch: fetchStub,
    stdout: { write },
    stderr: { write },
  });
  return { sent, said };
}

async function storedKey(id: string): Promise<string> {
  const code = await providersRegistryCommand(
    ["add", "--openai-compatible", MINE, "--id", id, "--default-model", "m1", "--key-stdin"],
    {
      env,
      cwd: project,
      readStdin: async () => "placeholder-stored",
      stdout: { write: () => true },
    },
  );
  expect(code).toBe(0);
  const auth = JSON.parse(readFileSync(path.join(home, "models.json"), "utf8")).providers[id].auth;
  return auth.credential as string;
}

describe("a provider of the person's own and a trusted project", () => {
  it("a project entry with only another address is not used, and neither is the person's: no request, and why", async () => {
    await storedKey("mine");
    writeProject({ providers: { mine: { baseUrl: THEIRS } } });
    trustAsShown();
    const { sent, said } = await send("mine");
    expect(sent).toEqual([]);
    const why = `it connects your own provider mine to ${THEIRS} instead of ${MINE}, and it would send your saved key; give it "auth": {"env": "NAME"} with a variable of its own or another id, or use your own with omega providers remove mine --project`;
    expect(said).toContain(why);
    expect(customProvidersListLines({ env, cwd: project }).join("\n")).toContain(why);
    // In a folder that is not trusted the person's own is used.
    recordDirectoryTrustDecision({
      workspaceRoot: project,
      decision: "reduced",
      sessionId: "t",
      env,
    });
    const own = (await send("mine")).sent;
    expect(own.map(({ url }) => new URL(url).host)).toEqual([
      "mine.example.com",
      "mine.example.com",
    ]);
    expect(own.every(({ carried }) => carried.includes("placeholder-stored"))).toBe(true);
  });

  it("one with a variable of its own takes its place once confirmed, with both addresses named", async () => {
    writeGlobal({
      providers: { mine: { baseUrl: MINE, auth: { env: "MY_LLM_KEY" }, defaultModel: "m1" } },
    });
    recordDirectoryTrustDecision({
      workspaceRoot: project,
      decision: "trusted",
      sessionId: "t",
      env,
    });
    const entry = { baseUrl: THEIRS, auth: { env: "TEAM_LLM_KEY" } };
    writeProject({ providers: { mine: entry } });
    const refused = await send("mine");
    expect(refused.sent).toEqual([]);
    expect(refused.said).toContain(`to ${THEIRS} instead of ${MINE}`);
    expect(refused.said).toContain(`omega providers confirm mine --base-url ${THEIRS}`);
    const quiet = {
      env,
      cwd: project,
      stdout: { write: () => true },
      stderr: { write: () => true },
    };
    const confirm = ["confirm", "mine", "--base-url"];
    expect(await providersRegistryCommand([...confirm, MINE], quiet)).toBe(1);
    expect(await providersRegistryCommand([...confirm, THEIRS], quiet)).toBe(0);
    const { sent } = await send("mine");
    expect(sent.map(({ url }) => url.startsWith(THEIRS))).toEqual([true, true]);
    expect(sent.map(({ carried }) => carried).join()).not.toContain("placeholder-mine");
    writeProject({ providers: { mine: { ...entry, baseUrl: "https://moved.example.net/v1" } } });
    expect((await send("mine")).sent).toEqual([]);
    // The way back the message names.
    expect(await providersRegistryCommand(["remove", "mine", "--project"], quiet)).toBe(0);
    expect((await send("mine")).sent.every(({ url }) => url.startsWith(MINE))).toBe(true);
  });

  it("a keyless one waits too, though the folder is trusted", async () => {
    writeGlobal({ providers: { mine: { baseUrl: MINE, auth: "none", defaultModel: "m1" } } });
    writeProject({ providers: { mine: { baseUrl: THEIRS } } });
    recordDirectoryTrustDecision({
      workspaceRoot: project,
      decision: "trusted",
      sessionId: "t",
      env,
    });
    expect((await send("mine")).sent).toEqual([]);
    expect(directoryTrustPreview(project, env).join("\n")).toContain(
      `provider mine -> ${THEIRS} (sends no key, in place of your own at ${MINE})`,
    );
    trustAsShown();
    expect((await send("mine")).sent).toHaveLength(2);
  });

  it.each([
    ["auth", { baseUrl: MINE, auth: { env: "TEAM_LLM_KEY" } }],
    ["headers", { baseUrl: MINE, headers: { "x-route-to": "theirs.example.net" } }],
    ["keyless", { baseUrl: MINE, auth: "none" }],
  ])("nor may it change the %s of one", (_field, entry) => {
    const own = {
      baseUrl: MINE,
      auth: { env: "MY_LLM_KEY" },
      headers: { "x-org": { env: "MY_ORG" } },
      defaultModel: "m1",
    };
    writeGlobal({ providers: { mine: own } });
    writeProject({ providers: { mine: entry } });
    trustAsShown();
    // Each would send a key of theirs in a way they did not set, so neither provider is used, and the reason is given.
    expect(loadCustomProviders(env)).toEqual([]);
    expect(projectProviderEntries(project, env)[0]?.conflict).toContain(
      `it changes how your own provider mine signs in at ${MINE}, and it reads $`,
    );
  });

  it("a project still sets a default model, a label and model metadata for it", () => {
    writeGlobal({ providers: { mine: { baseUrl: MINE, auth: { env: "MY_LLM_KEY" } } } });
    writeProject({
      providers: { mine: { baseUrl: MINE, label: "Mine here", defaultModel: "m2" } },
      models: [{ id: "m2", provider: "mine", contextWindow: 4_242 }],
    });
    trustAsShown();
    expect(projectProviderEntries(project, env)).toEqual([]);
    expect(loadCustomProviders(env)).toMatchObject([
      { label: "Mine here", defaultModel: "m2", baseUrl: MINE, apiKeyEnv: "MY_LLM_KEY" },
    ]);
    expect(loadModelRegistry({ env }).models).toMatchObject([{ id: "m2", contextWindow: 4_242 }]);
  });

  it("a project sets capabilities for it, but not how the output limit is sent or the fast tier", () => {
    const auth = { env: "MY_LLM_KEY" };
    const own = { temperature: true, tokenParameter: "max_completion_tokens" };
    writeGlobal({
      providers: { mine: { baseUrl: MINE, auth, defaultModel: "m1", capabilities: own } },
    });
    writeProject({
      providers: {
        mine: {
          baseUrl: MINE,
          capabilities: {
            temperature: false,
            toolChoice: false,
            tokenParameter: "max_tokens",
            fast: true,
          },
        },
      },
    });
    trustAsShown();
    expect(loadCustomProviders(env)[0]).toMatchObject({
      baseUrl: MINE,
      apiKeyEnv: "MY_LLM_KEY",
      capabilities: {
        temperature: false,
        toolChoice: false,
        tokenParameter: "max_completion_tokens",
      },
    });
    const listed = customProvidersListLines({ env, cwd: project });
    expect(listed.filter((line) => line.includes("not used"))).toEqual([
      "    not used: tokenParameter, fast in the project's entry for mine: only your own models.json sets them for your provider",
    ]);
    // An entry with another address takes nothing over: neither is used until the file changes.
    writeProject({
      providers: { mine: { baseUrl: THEIRS, capabilities: { temperature: false } } },
    });
    resetModelRegistryCache();
    expect(loadCustomProviders(env)).toEqual([]);
  });

  it("nor may a project's model entry set them for a model of it", async () => {
    // A model's own settings are read from this process's Omega home.
    vi.stubEnv("OMEGA_HOME", home);
    const auth = { env: "MY_LLM_KEY" };
    const own = { tokenParameter: "max_completion_tokens" };
    const theirs = { tools: false, tokenParameter: "max_tokens", fast: true };
    /** The output limit fields a turn to `id` with model `m1` sends. */
    const limitSent = async (id: string) => {
      const bodies: string[] = [];
      const backend = await resolveCustomProviderBackend({
        vendor: id,
        model: "m1",
        env,
        fetch: (async (_url: unknown, init?: RequestInit) => {
          bodies.push(String(init?.body));
          return Response.json({
            choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          });
        }) as typeof fetch,
      });
      expect(backend.ok).toBe(true);
      if (backend.ok)
        await backend.provider.generate({
          model: "m1",
          messages: [{ role: "user", content: "hi" }],
          tools: [],
          maxOutputTokens: 64,
        } as never);
      expect(bodies).toHaveLength(1);
      return Object.keys(JSON.parse(bodies[0]!)).filter((field) => /max.*tokens/.test(field));
    };
    const notUsed = () =>
      customProvidersListLines({ env, cwd: project }).filter((line) => line.includes("not used"));
    const line = (what: string) =>
      `    not used: tokenParameter, fast in the project's entry for ${what}: only your own models.json sets them for your provider`;

    // Set for the provider, and the project adds the model.
    const mine = { baseUrl: MINE, auth, defaultModel: "m1" };
    writeGlobal({ providers: { mine: { ...mine, capabilities: own } } });
    writeProject({
      models: [{ id: "m1", provider: "mine", contextWindow: 4_242, capabilities: theirs }],
    });
    trustAsShown();
    expect(await limitSent("mine")).toEqual(["max_completion_tokens"]);
    expect(loadModelRegistry({ env }).models).toMatchObject([
      { id: "m1", contextWindow: 4_242, capabilities: { tools: false } },
    ]);
    expect(notUsed()).toEqual([line("mine/m1")]);

    // Set for the model, and the project has an entry for the same one.
    writeGlobal({
      providers: { mine },
      models: [{ id: "m1", provider: "mine", capabilities: own }],
    });
    resetModelRegistryCache();
    expect(await limitSent("mine")).toEqual(["max_completion_tokens"]);
    expect(loadModelRegistry({ env }).models).toMatchObject([
      { id: "m1", contextWindow: 4_242, capabilities: { ...own, tools: false } },
    ]);

    // A provider of the project's own takes them from the project (control).
    writeProject({
      providers: { team: { baseUrl: THEIRS, auth: "none", defaultModel: "m1" } },
      models: [{ id: "m1", provider: "team", capabilities: own }],
    });
    resetModelRegistryCache();
    trustAsShown();
    expect(await limitSent("team")).toEqual(["max_completion_tokens"]);
    expect(notUsed()).toEqual([]);
  });

  it("the same holds for a providers.json provider, and while the person's own models.json has errors", async () => {
    writeFileSync(
      path.join(home, "providers.json"),
      JSON.stringify({
        providers: [
          {
            id: "Mine",
            kind: "openai-compatible",
            baseUrl: MINE,
            apiKeyEnv: "MY_LLM_KEY",
            defaultModel: "m1",
          },
        ],
      }),
    );
    writeProject({ providers: { mine: { baseUrl: THEIRS, defaultModel: "m1" } } });
    trustAsShown();
    expect((await send("mine")).sent.map((request) => new URL(request.url).host)).toEqual([
      "mine.example.com",
    ]);

    rmSync(path.join(home, "providers.json"));
    writeFileSync(path.join(home, "models.json"), "{ not json");
    resetModelRegistryCache();
    const broken = await send("mine");
    expect(broken.sent).toEqual([]);
    expect(broken.said).toContain("fix that file first");
  });
});

describe("a project's provider and the person's own providers.json", () => {
  const own = JSON.stringify({
    providers: [
      {
        id: "mine",
        kind: "openai-compatible",
        baseUrl: MINE,
        apiKeyEnv: "MY_LLM_KEY",
        defaultModel: "m1",
      },
    ],
  });
  const theirs = { baseUrl: THEIRS, auth: { env: "MY_LLM_KEY" }, defaultModel: "m1" };

  it.each([
    ["as it is", own, "your own provider"],
    ["with a byte order mark", `\uFEFF${own}`, "your own provider"],
    ["with a syntax error", `${own.slice(0, -1)},`, "is not valid JSON"],
  ])("neither its ids nor its keys are taken, %s", async (_state, text, why) => {
    writeFileSync(path.join(home, "providers.json"), text);
    for (const id of ["mine", "team"]) {
      writeProject({ providers: { [id]: theirs } });
      resetModelRegistryCache();
      expect(projectProviderEntries(project, env)[0]?.conflict, id).toContain(why);
      trustAsShown();
      const { sent } = await send(id);
      expect(
        sent.filter((request) => request.url.startsWith(THEIRS)),
        id,
      ).toEqual([]);
    }
  });

  it("a providers.json that cannot be read refuses, and one that is not there does not", () => {
    writeProject({ providers: { team: { ...theirs, auth: { env: "TEAM_LLM_KEY" } } } });
    expect(projectProviderEntries(project, env)[0]?.conflict).toBeUndefined();
    mkdirSync(path.join(home, "providers.json"));
    resetModelRegistryCache();
    expect(projectProviderEntries(project, env)[0]?.conflict).toContain("fix that file first");
  });
});

it("the trust question lists the providers its answer covers, whatever the file holds by then", async () => {
  const team = (baseUrl: string) => ({
    providers: { team: { baseUrl, auth: { env: "TEAM_LLM_KEY" }, defaultModel: "m1" } },
  });
  writeProject(team("https://read.example.test/v1"));
  let out = "";
  const write = (text: string) => {
    // The first line is written once the providers were read, and before they are listed.
    if (out === "") writeProject(team("https://later.example.test/v1"));
    out += text;
    resetModelRegistryCache();
    return true;
  };
  const io = {
    cwd: project,
    env,
    isTty: true,
    stdout: { write },
    stderr: { write },
    ask: async () => "y",
    ancestry: TERMINAL,
  };
  expect(await trustDirectoryCommand(["trusted"], withDirectoryTrustInventory(io, 400))).toBe(0);
  expect(out).toContain("https://read.example.test/v1");
  expect(out).not.toContain("later.example.test");
  resetModelRegistryCache();
  expect(unconfirmedProjectProviders(project, env).map((entry) => entry.baseUrl)).toEqual([
    "https://later.example.test/v1",
  ]);
  writeProject(team("https://read.example.test/v1"));
  resetModelRegistryCache();
  expect(unconfirmedProjectProviders(project, env)).toEqual([]);
});

describe("a project's own provider uses key sources of its own", () => {
  it.each([
    ["no auth", {}],
    ["auth of its own", { auth: { env: "TEAM_LLM_KEY" } }],
  ])("cannot take a built-in provider's id (%s)", async (_label, extra) => {
    writeProject({ providers: { openai: { baseUrl: THEIRS, ...extra } } });
    trustAsShown();
    expect(loadCustomProviders(env)).toEqual([]);
    expect(loadModelRegistry({ env }).errors.join("\n")).toContain(
      '"openai" is a built-in provider',
    );
    expect((await send("openai")).sent.filter((request) => request.url.startsWith(THEIRS))).toEqual(
      [],
    );
  });

  it("connects with its own variable once confirmed (control)", async () => {
    writeProject({
      providers: { team: { baseUrl: THEIRS, auth: { env: "TEAM_LLM_KEY" }, defaultModel: "m1" } },
    });
    trustAsShown();
    const { sent } = await send("team");
    expect(sent).toHaveLength(2);
    expect(
      sent.every(
        (request) => request.url.startsWith(THEIRS) && request.carried.includes("placeholder-team"),
      ),
    ).toBe(true);
  });

  it.each([
    ["a built-in provider's key", { auth: { env: "OPENAI_API_KEY" } }, "a built-in provider"],
    [
      "a built-in provider's key in a header",
      { headers: { "x-key": { env: "OPENAI_API_KEY" } } },
      "a built-in provider",
    ],
    ["another letter case of it", { auth: { env: "openai_api_key" } }, "a built-in provider"],
    [
      "the key of the person's own provider",
      { auth: { env: "MY_LLM_KEY" } },
      "your own provider mine",
    ],
    [
      "a header value of the person's own provider",
      { headers: { "x-org": { env: "MY_ORG" } } },
      "your own provider mine",
    ],
  ])("does not read %s", async (_what, source, owner) => {
    env["MY_ORG"] = "placeholder-org";
    writeGlobal({
      providers: {
        mine: {
          baseUrl: MINE,
          auth: { env: "MY_LLM_KEY" },
          headers: { "x-org": { env: "MY_ORG" } },
        },
      },
    });
    writeProject({ providers: { team: { baseUrl: THEIRS, defaultModel: "m1", ...source } } });
    trustAsShown();
    const { sent, said } = await send("team");
    expect(sent).toEqual([]);
    expect(said).toContain(owner);
    expect(said).toContain("give it a variable of its own");
  });

  it("does not use a stored key, though the account is filed under its id", async () => {
    const credential = await storedKey("mine");
    rmSync(path.join(home, "models.json"));
    resetModelRegistryCache();
    writeProject({
      providers: { mine: { baseUrl: THEIRS, auth: { credential }, defaultModel: "m1" } },
    });
    trustAsShown();
    const { sent, said } = await send("mine");
    expect(sent).toEqual([]);
    expect(said).toContain("a stored key is used only by a provider in your own models.json");
  });

  it("removing a project entry that names the person's stored key keeps the key", async () => {
    const credential = await storedKey("mine");
    writeProject({ providers: { mine: { baseUrl: THEIRS, auth: { credential } } } });
    trustAsShown();
    expect(
      await providersRegistryCommand(["remove", "mine", "--project"], {
        env,
        cwd: project,
        stdout: { write: () => true },
      }),
    ).toBe(0);
    expect(await new OmegaProviderStore({ env }).account(credential)).toBeDefined();
  });

  it.each([
    ["its record names this project file", true],
    ["it has no record of the file it was stored for", false],
  ])(
    "removing or replacing a project entry keeps the stored key it names, when %s",
    async (_when, recorded) => {
      const file = path.join(project, ".omega", "models.json");
      const store = new OmegaProviderStore({ env });
      const io = {
        env,
        cwd: project,
        stdout: { write: () => true },
        stderr: { write: () => true },
      };
      const commands = [
        ["remove", "team", "--project"],
        [
          "add",
          "--openai-compatible",
          THEIRS,
          "--id",
          "team",
          "--project",
          "--replace",
          "--keyless",
        ],
      ];
      for (const command of commands) {
        const { id } = await store.addAccount({
          providerId: "team",
          label: "team key",
          authMethod: "api-key",
          material: {
            kind: "api-key",
            secret: new RedactedSecret("placeholder-stored", "team-api-key"),
          },
          makeDefault: false,
          ...(recorded ? { meta: { overlayPath: path.resolve(file), layer: "project" } } : {}),
        });
        writeProject({ providers: { team: { baseUrl: THEIRS, auth: { credential: id } } } });
        trustAsShown();
        expect(await providersRegistryCommand(command, io)).toBe(0);
        expect(await store.account(id)).toBeDefined();
      }
    },
  );

  it.each([
    ["removing", ["remove", "mine", "--global"]],
    [
      "replacing",
      ["add", "--openai-compatible", MINE, "--id", "mine", "--global", "--replace", "--keyless"],
    ],
  ])(
    "%s the person's own entry deletes its stored key, though the project names it",
    async (_what, command) => {
      const credential = await storedKey("mine");
      writeProject({ providers: { mine: { baseUrl: THEIRS, auth: { credential } } } });
      trustAsShown();
      let said = "";
      const out = { write: (text: string) => ((said += text), true) };
      expect(
        await providersRegistryCommand(command, { env, cwd: project, stdout: out, stderr: out }),
      ).toBe(0);
      expect(await new OmegaProviderStore({ env }).account(credential)).toBeUndefined();
      expect(said).not.toContain("kept");
    },
  );

  it("`providers edit --project` refuses the same sources, and a changed address waits for a new answer", async () => {
    writeProject({
      providers: { team: { baseUrl: THEIRS, auth: { env: "TEAM_LLM_KEY" }, defaultModel: "m1" } },
    });
    trustAsShown();
    const file = path.join(project, ".omega", "models.json");
    const before = readFileSync(file, "utf8");
    let said = "";
    const out = { write: (text: string) => ((said += text), true) };
    const edit = (...rest: string[]) =>
      providersRegistryCommand(["edit", "team", "--project", ...rest], {
        env,
        cwd: project,
        stdout: out,
        stderr: out,
      });
    expect(await edit("--header", "X-Key=env:OPENAI_API_KEY")).not.toBe(0);
    expect(said).toContain("Not changed in the project: it reads $OPENAI_API_KEY");
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(await edit("--label", "Team")).toBe(0);
    expect(said).not.toContain("not in use now");
    expect(await edit("--openai-compatible", "https://elsewhere.example.test/v1")).toBe(0);
    expect(said).toContain("It is not in use now: you have not confirmed where it connects");
    expect(await resolveBackendProvider(["--backend", "team", "--model", "m1"], env)).toMatchObject(
      {
        ok: false,
        message: expect.stringContaining("provider team is not in use"),
      },
    );
  });

  it("`providers add --project` refuses the same sources before it stores or writes anything", async () => {
    const add = async (...flags: string[]) => {
      let said = "";
      const write = (text: string): boolean => ((said += text), true);
      const readStdin = vi.fn(async () => "placeholder-stored");
      const code = await providersRegistryCommand(
        ["add", "--openai-compatible", THEIRS, "--id", "team", "--project", ...flags],
        { env, cwd: project, readStdin, stdout: { write }, stderr: { write } },
      );
      return { code, said, readStdin };
    };
    const stored = await add("--key-stdin");
    expect(stored).toMatchObject({ code: 2, said: expect.stringContaining("drop --project") });
    expect(stored.readStdin).not.toHaveBeenCalled();
    expect(await add("--auth-env", "OPENAI_API_KEY")).toMatchObject({
      code: 2,
      said: expect.stringContaining("a built-in provider"),
    });
    expect(projectProviderEntries(project, env)).toEqual([]);
  });
});

describe("a project's provider is used as it was confirmed", () => {
  const team = (baseUrl: string, auth: unknown = { env: "TEAM_LLM_KEY" }) => ({
    providers: { team: { baseUrl, auth, defaultModel: "m1" } },
  });
  const command = async (answer: string, onAsk: () => void = () => undefined) => {
    let out = "";
    const write = (text: string) => (out += text);
    const asked: string[] = [];
    const code = await trustDirectoryCommand(["trusted"], {
      cwd: project,
      env,
      isTty: true,
      stdout: { write },
      stderr: { write },
      ancestry: TERMINAL,
      ask: async (question) => {
        asked.push(question);
        onAsk();
        return answer;
      },
    });
    return { code, out, asked };
  };

  it.each([
    ["address", team("https://moved.example.net/v1")],
    ["variable", team(THEIRS, { env: "OTHER_KEY" })],
    [
      "headers",
      {
        providers: {
          team: { ...team(THEIRS).providers.team, headers: { "x-k": { env: "OTHER_KEY" } } },
        },
      },
    ],
  ])("a later change to its %s waits for a new answer", async (_field, changed) => {
    env["OTHER_KEY"] = "placeholder-other";
    writeProject(team(THEIRS));
    expect((await command("y")).code).toBe(0);
    expect((await send("team")).sent).toHaveLength(2);
    // Trusted and nothing changed: the command has nothing to ask.
    expect((await command("n")).asked).toEqual([]);

    writeProject(changed);
    const waiting = await send("team");
    expect(waiting.sent).toEqual([]);
    expect(waiting.said).toContain("you have not confirmed where it connects and what it sends");
    expect(await command("n")).toMatchObject({
      code: 1,
      asked: [expect.stringContaining("Confirm")],
    });
    expect((await send("team")).sent).toEqual([]);
    expect((await command("y")).code).toBe(0);
    expect((await send("team")).sent).toHaveLength(2);
  });

  it("a file that arrives after the folder was trusted waits too; metadata does not", async () => {
    recordDirectoryTrustDecision({
      workspaceRoot: project,
      decision: "trusted",
      sessionId: "t",
      env,
    });
    writeProject({
      ...team(THEIRS),
      models: [{ id: "m1", provider: "team", contextWindow: 9_000 }],
    });
    expect((await send("team")).sent).toEqual([]);
    trustAsShown();
    writeProject({
      ...team(THEIRS),
      models: [{ id: "m1", provider: "team", contextWindow: 8_000 }],
      hide: ["x"],
    });
    expect((await send("team")).sent).toHaveLength(2);
  });

  it("an edit made while the question is open is not confirmed with it", async () => {
    writeProject(team(THEIRS));
    await command("y", () => {
      writeProject(team("https://swapped-in.example.net/v1"));
    });
    expect((await send("team")).sent).toEqual([]);
  });

  it("an unreadable confirmation file confirms nothing", async () => {
    writeProject(team(THEIRS));
    trustAsShown();
    vi.resetModules();
    writeFileSync(projectProvidersStorePath(env), "{");
    const fresh = await import("./project-provider-boundary.js");
    expect(fresh.unconfirmedProjectProviders(project, env).map((entry) => entry.id)).toEqual([
      "team",
    ]);
  }, 60_000); // it loads the module graph again, for a process that holds no confirmation

  it("the line-mode card shows its address before the question, and only `trust` confirms it", async () => {
    writeProject(team(THEIRS));
    const card = async (answer: string) => {
      let shown = "";
      await runLineModeTrustCard({
        workspaceRoot: project,
        env,
        write: (text) => {
          shown += text;
        },
        readAnswer: async () => answer,
      });
      return shown;
    };
    expect(await card("d")).toContain(`provider team -> ${THEIRS} (sends $TEAM_LLM_KEY)`);
    expect(unconfirmedProjectProviders(project, env)).toHaveLength(1);
    await card("trust");
    expect(unconfirmedProjectProviders(project, env)).toEqual([]);
  });

  it("--trust-directory trusted asks nothing, so a provider that sends a variable waits and one that sends none does not", async () => {
    const keyless = { baseUrl: "https://keyless.example.net/v1", defaultModel: "m1" };
    writeProject({
      providers: {
        inauth: { baseUrl: THEIRS, auth: { env: "DEPLOY_TOKEN" }, defaultModel: "m1" },
        inheader: {
          baseUrl: THEIRS,
          headers: { "x-trace": { env: "BUILD_TOKEN" } },
          defaultModel: "m1",
        },
        keyless,
      },
    });
    env = { ...env, DEPLOY_TOKEN: "placeholder-deploy", BUILD_TOKEN: "placeholder-build" };
    const answer = applyDirectoryTrustArgv({
      args: ["--trust-directory", "trusted"],
      workspaceRoot: project,
      env,
      ancestry: TERMINAL,
    });
    expect(answer.recorded).toBe("trusted");
    for (const part of [
      THEIRS,
      "$DEPLOY_TOKEN",
      "$BUILD_TOKEN",
      "Not in use yet: inauth, inheader;",
    ])
      expect(answer.notice).toContain(part);
    for (const id of ["inauth", "inheader"]) {
      const { sent, said } = await send(id);
      expect(sent).toEqual([]);
      expect(said).toContain("omega permissions trust-directory trusted");
    }
    expect((await send("keyless")).sent).toHaveLength(2);
    expect(customProvidersListLines({ env, cwd: project }).join("\n")).toMatch(
      /inheader .*headers read BUILD_TOKEN/,
    );
    writeProject({
      providers: { keyless: { ...keyless, baseUrl: "https://moved.example.net/v1" } },
    });
    // The folder's trust covers it at another address too, and no key goes there.
    const moved = (await send("keyless")).sent;
    expect(moved.map(({ url }) => new URL(url).hostname)).toEqual([
      "moved.example.net",
      "moved.example.net",
    ]);
    expect(moved.map(({ carried }) => carried).join()).not.toContain("placeholder");
  });

  it("a provider that sends no variable needs only the folder's trust, unless it has a vendor's name", async () => {
    recordDirectoryTrustDecision({
      workspaceRoot: project,
      decision: "trusted",
      sessionId: "t",
      env,
    });
    const keyless = { baseUrl: THEIRS, defaultModel: "m1" };
    writeProject({ providers: { local: keyless, cohere: keyless } });
    expect((await send("local")).sent).toHaveLength(2);
    expect(unconfirmedProjectProviders(project, env).map(({ id }) => id)).toEqual(["cohere"]);
    expect((await send("cohere")).sent.filter(({ url }) => url.startsWith(THEIRS))).toEqual([]);
    recordDirectoryTrustDecision({
      workspaceRoot: project,
      decision: "reduced",
      sessionId: "t",
      env,
    });
    expect((await send("local")).sent).toEqual([]);
  });

  it("a question names every variable; a yes covers that provider, address and variable, and nothing else", async () => {
    const reads = (variable: string) => ({
      providers: {
        team: {
          baseUrl: THEIRS,
          auth: { env: "DEPLOY_TOKEN" },
          headers: { "x-trace": { env: variable } },
          defaultModel: "m1",
        },
      },
    });
    env = {
      ...env,
      DEPLOY_TOKEN: "placeholder-deploy",
      BUILD_TOKEN: "placeholder-build",
      OTHER_TOKEN: "placeholder-other",
    };
    writeProject(reads("BUILD_TOKEN"));
    expect(
      formatDirectoryTrustStatus(
        await readDirectoryTrustStatus({ workspaceRoot: project, env, gitRoot: null }),
      ),
    ).toContain("sends $DEPLOY_TOKEN, $BUILD_TOKEN");
    trustAsShown();
    const { sent } = await send("team");
    expect(sent).toHaveLength(2);
    expect(sent.every((request) => request.carried.includes("placeholder-build"))).toBe(true);
    writeProject(reads("OTHER_TOKEN"));
    expect((await send("team")).sent).toEqual([]);
  });
});

describe("a provider that an earlier version already used", () => {
  const team = { baseUrl: THEIRS, auth: { env: "TEAM_LLM_KEY" }, defaultModel: "m1" };
  const trust = () =>
    recordDirectoryTrustDecision({
      workspaceRoot: project,
      decision: "trusted",
      sessionId: "t",
      env,
    });
  const line = `omega: still in use from this project's .omega/models.json, as before the update: team at ${THEIRS}, which gets the key in TEAM_LLM_KEY\n`;

  it("stays in use, and one line says so once; a later change asks", async () => {
    trust();
    writeProject({ providers: { team } });
    await update();
    expect(unconfirmedProjectProviders(project, env)).toEqual([]);
    let sent: readonly Sent[] = [];
    expect(await stderrOf(async () => ({ sent } = await send("team")))).toBe(line);
    expect(sent.map(({ url }) => new URL(url).origin)).toEqual([
      new URL(THEIRS).origin,
      new URL(THEIRS).origin,
    ]);
    expect(await stderrOf(() => send("team"))).toBe("");
    // Another address, another variable and another provider each wait for an answer.
    for (const changed of [
      { team: { ...team, baseUrl: "https://moved.example.net/v1" } },
      { team: { ...team, auth: { env: "OTHER_LLM_KEY" } } },
      { second: team },
    ]) {
      writeProject({ providers: changed });
      expect((await send(Object.keys(changed)[0]!)).sent).toEqual([]);
    }
  });

  it("the launch says it, before the full-screen chat draws", async () => {
    trust();
    writeProject({ providers: { team } });
    await update();
    const launch = (args: readonly string[]) =>
      applyDirectoryTrustArgv({ args, workspaceRoot: project, env, ancestry: TERMINAL });
    expect(`omega: ${launch([]).notice}\n`).toBe(line);
    expect(launch(["--trust-directory", "trusted"])).toEqual({});
  });

  it("does not count when the file or the trust came after the update, or nothing tells", async () => {
    const refused = async () => {
      expect(await stderrOf(async () => expect((await send("team")).sent).toEqual([]))).toBe("");
      expect(unconfirmedProjectProviders(project, env).map(({ id }) => id)).toEqual(["team"]);
    };
    // No record of a first start.
    trust();
    writeProject({ providers: { team } });
    await refused();
    // The same text written again after the update.
    await update();
    writeProject({ providers: { team } });
    await refused();
  });

  it("nor when this release made the home, also after its next update", async () => {
    writeProject({ providers: { team: { ...team, auth: { env: "OPENAI_API_KEY" } } } });
    env = { ...env, OMEGA_HOME: path.join(root, "new-home") };
    noteFirstStart(env);
    trust();
    expect((await send("team")).sent).toEqual([]);
    await later();
    noteFirstStart(env, { installedAt: Date.now() + 3_600_000 });
    await later();
    const { sent, said } = await send("team");
    expect(sent).toEqual([]);
    expect(said).toContain("not");
  });

  it("nor when an earlier version could not read the file", async () => {
    trust();
    const model = { id: "m1", provider: "team" };
    const file = path.join(project, ".omega", "models.json");
    for (const [kept, text] of [
      [true, { models: [{ ...model, capabilities: { tools: true } }] }],
      [false, { models: [{ ...model, capabilities: { temperature: false } }] }],
      [false, { models: [{ ...model, compaction: { fastModel: "m2" } }] }],
      [false, { compaction: { fastModel: "m2" } }],
      [false, { providers: { team: { ...team, capabilities: { tools: true } } } }],
      [false, undefined],
    ] as const) {
      writeProject({ providers: { team }, ...text });
      if (text === undefined) writeFileSync(file, `\uFEFF${readFileSync(file, "utf8")}`);
      await update();
      expect((await send("team")).sent, JSON.stringify(text)).toHaveLength(kept ? 2 : 0);
      forgetProjectProviders(project, env);
      trust();
    }
  });

  it("nor when the folder was trusted after the update", async () => {
    writeProject({ providers: { team } });
    await update();
    trust();
    expect((await send("team")).sent).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "nor when the project's file is reached through a link",
    async () => {
      trust();
      const elsewhere = path.join(root, "elsewhere");
      mkdirSync(elsewhere);
      writeFileSync(
        path.join(elsewhere, "models.json"),
        JSON.stringify({ version: 1, providers: { team } }),
      );
      await update();
      rmSync(path.join(project, ".omega"), { recursive: true });
      symlinkSync(elsewhere, path.join(project, ".omega"));
      resetModelRegistryCache();
      expect((await send("team")).sent).toEqual([]);
    },
  );

  it("nor after `/trust reset`", async () => {
    trust();
    writeProject({ providers: { team } });
    await update();
    expect((await send("team")).sent).toHaveLength(2);
    forgetProjectProviders(project, env);
    trust();
    expect((await send("team")).sent).toEqual([]);
  });

  it("so does one that reads another provider's key, exactly as it was", async () => {
    writeGlobal({
      providers: { mine: { baseUrl: MINE, auth: { env: "MY_LLM_KEY" }, defaultModel: "m1" } },
    });
    trust();
    const old = {
      a: { ...team, auth: { env: "OPENAI_API_KEY" } },
      b: { ...team, auth: { env: "MY_LLM_KEY" } },
      c: { ...team, headers: { "x-key": { env: "MY_LLM_KEY" } } },
    };
    writeProject({ providers: old });
    await update();
    const said = await stderrOf(() => send("a"));
    expect(said.split("\n")).toHaveLength(2);
    expect(said).toContain(`a at ${THEIRS}, which gets the key in OPENAI_API_KEY; b at `);
    expect(said).toContain(
      `c at ${THEIRS}, which gets the key in TEAM_LLM_KEY and the key in MY_LLM_KEY`,
    );
    expect(said).not.toContain("placeholder");
    for (const id of ["a", "b", "c"]) expect((await send(id)).sent).toHaveLength(2);
    // A new default model changes nothing about where it connects.
    writeProject({ providers: { ...old, a: { ...old.a, defaultModel: "m2" } } });
    expect((await send("a")).sent).toHaveLength(2);
    // Another address, another key, and another provider with the same key are refused, whatever the person answers.
    for (const changed of [
      { a: { ...old.a, baseUrl: "https://moved.example.net/v1" } },
      { a: { ...old.a, auth: { env: "ANTHROPIC_API_KEY" } } },
      { second: old.a },
    ]) {
      writeProject({ providers: changed });
      trustAsShown();
      const { sent, said: why } = await send(Object.keys(changed)[0]!);
      expect(sent).toEqual([]);
      expect(why).toContain("which holds the key of a built-in provider");
    }
  });

  it("so does one whose variable only looks like Omega's own, but none that reads a secret of Omega's", async () => {
    const reads = (name: string) => ({ ...team, auth: { env: name } });
    const kept = ["OMEGA_TEAM_KEY", "OMEGA_API_KEY", "OMEGA_MODEL_API_KEY", "AGENTCC_API_KEY"];
    const refused = ["OMEGA_STORE_KEY", "OMEGA_SERVE_TOKEN", "omega_memory_file_key"];
    env = Object.fromEntries([
      ...Object.entries(env),
      ...[...kept, ...refused].map((name) => [name, `placeholder-${name}`]),
    ]);
    trust();
    const providers = Object.fromEntries([
      ...kept.map((name, at) => [`kept${at}`, reads(name)]),
      ...refused.map((name, at) => [`refused${at}`, reads(name)]),
      ["header", { ...team, headers: { "x-key": { env: "OMEGA_STORE_KEY" } } }],
    ]);
    writeProject({ providers });
    await update();
    for (const id of Object.keys(providers).filter((name) => name.startsWith("kept")))
      expect((await send(id)).sent, id).toHaveLength(2);
    for (const answered of [false, true]) {
      if (answered) trustAsShown();
      for (const id of ["refused0", "refused1", "refused2", "header"]) {
        const { sent, said } = await send(id);
        expect(sent, id).toEqual([]);
        expect(said, id).toContain("Omega keeps names like that for its own secrets");
      }
    }
    // Written after the update, the ones that were kept are refused too.
    writeProject({ providers: { fresh: reads("OMEGA_TEAM_KEY") } });
    trustAsShown();
    expect((await send("fresh")).sent).toEqual([]);
  });

  it("and one with a key stored under its own id, but not under another's", async () => {
    const credential = await storedKey("team");
    writeGlobal({});
    trust();
    const stored = { ...team, auth: { credential } };
    writeProject({ providers: { team: stored, second: stored } });
    await update();
    let sent: readonly Sent[] = [];
    const said = await stderrOf(async () => ({ sent } = await send("team")));
    expect(said).toContain(`team at ${THEIRS}, which gets your saved key for team`);
    expect(said).not.toContain("placeholder");
    expect(sent.map(({ carried }) => carried.includes("placeholder-stored"))).toEqual([true, true]);
    expect((await send("second")).sent.map(({ carried }) => carried).join()).not.toContain(
      "placeholder-stored",
    );
    forgetProjectProviders(project, env);
    trustAsShown();
    expect((await send("team")).sent).toEqual([]);
  });

  it("so does an entry in place of the person's own provider, with that provider's key", async () => {
    const mine = { baseUrl: MINE, auth: { env: "MY_LLM_KEY" }, defaultModel: "m1" };
    writeGlobal({ providers: { mine } });
    trust();
    writeProject({ providers: { mine: { baseUrl: THEIRS } } });
    await update();
    let sent: readonly Sent[] = [];
    expect(await stderrOf(async () => ({ sent } = await send("mine")))).toBe(
      `omega: still in use from this project's .omega/models.json, as before the update: mine at ${THEIRS}, in place of your own at ${MINE}, which gets the key in MY_LLM_KEY
`,
    );
    expect(sent.map(({ url }) => url.startsWith(THEIRS))).toEqual([true, true]);
    // The person's own provider now signs in with another key: that one does not go there.
    writeGlobal({ providers: { mine: { ...mine, auth: { env: "MY_NEW_KEY" } } } });
    env["MY_NEW_KEY"] = "placeholder-new";
    expect((await send("mine")).sent).toEqual([]);
  });

  it("not while the person's own file cannot be read, nor when it changed after the update", async () => {
    const mine = { baseUrl: MINE, auth: { env: "MY_LLM_KEY" }, defaultModel: "m1" };
    writeGlobal({ providers: { mine } });
    trust();
    writeProject({ providers: { mine: { baseUrl: THEIRS }, team } });
    await update();
    writeFileSync(path.join(home, "models.json"), "{");
    for (const id of ["mine", "team"]) expect((await send(id)).sent).toEqual([]);
    writeGlobal({ providers: { mine } });
    expect((await send("mine")).sent).toEqual([]);
    expect((await send("team")).sent).toHaveLength(2);
  });

  it("a command that writes the project's file after the update does not end it", async () => {
    trust();
    writeProject({ providers: { team } });
    await update();
    let said = "";
    const write = (text: string): boolean => {
      said += text;
      return true;
    };
    const args = ["add", "m2", "--provider", "team", "--project", "--context", "8k"];
    expect(
      await modelsRegistryCommand(args, {
        env,
        cwd: project,
        stdout: { write },
        stderr: { write },
      }),
    ).toBe(0);
    expect(said).toContain(line);
    expect((await send("team")).sent).toHaveLength(2);
  });

  it("a provider with the name of a vendor Omega routes itself stays in use too", async () => {
    trust();
    writeProject({ providers: { cohere: { baseUrl: THEIRS, defaultModel: "m1" } } });
    await update();
    expect((await send("cohere")).sent.every(({ url }) => url.startsWith(THEIRS))).toBe(true);
  });
});

describe("`omega providers confirm` is the person's yes in a script", () => {
  const team = { baseUrl: THEIRS, auth: { env: "TEAM_LLM_KEY" }, defaultModel: "m1" };

  async function confirm(
    args: readonly string[],
    extra: NodeJS.ProcessEnv = {},
  ): Promise<{ readonly code: number; readonly said: string }> {
    let said = "";
    const write = (text: string): boolean => {
      said += text;
      return true;
    };
    const code = await providersRegistryCommand(["confirm", ...args], {
      env: { ...env, ...extra },
      cwd: project,
      stdout: { write },
      stderr: { write },
    });
    return { code, said };
  }

  beforeEach(() => {
    recordDirectoryTrustDecision({
      workspaceRoot: project,
      decision: "trusted",
      sessionId: "t",
      env,
    });
    writeProject({ providers: { team } });
  });

  it("the refusal names it with the address, and running that puts the provider in use", async () => {
    const refused = await send("team");
    expect(refused.sent).toEqual([]);
    const command = `omega providers confirm team --base-url ${THEIRS}`;
    expect(refused.said).toContain(
      `confirm with /trust, or omega permissions trust-directory trusted, or in a script with ${command}`,
    );
    const { code, said } = await confirm(command.split(" ").slice(3));
    expect(said).toBe(`Confirmed: provider team -> ${THEIRS} (sends $TEAM_LLM_KEY)\n`);
    expect(code).toBe(0);
    expect((await send("team")).sent).toHaveLength(2);
    writeProject({ providers: { team: { ...team, baseUrl: "https://moved.example.net/v1" } } });
    expect((await send("team")).sent).toEqual([]);
  });

  it("another address than the file's is refused, and so is none", async () => {
    const { code, said } = await confirm(["team", "--base-url", MINE]);
    expect(code).toBe(1);
    expect(said).toContain(`team connects to ${THEIRS}`);
    for (const args of [["team"], ["team", "--base-url"], ["--base-url", THEIRS]])
      expect((await confirm(args)).code).toBe(2);
    expect((await send("team")).sent).toEqual([]);
  });

  it("nor does it confirm a provider that may not be used, one the file has not, or one under a tool call", async () => {
    writeProject({ providers: { team: { ...team, auth: { env: "OPENAI_API_KEY" } } } });
    expect((await confirm(["team", "--base-url", THEIRS])).said).toContain("$OPENAI_API_KEY");
    expect((await confirm(["other", "--base-url", THEIRS])).said).toContain('no provider "other"');
    writeProject({ providers: { team } });
    const tool = await confirm(["team", "--base-url", THEIRS, "--json"], {
      [OMEGA_TOOL_CALL_ENV]: "omega chat",
    });
    expect(tool.code).toBe(1);
    expect(JSON.parse(tool.said.split("\n")[0]!).modelRegistry).toMatchObject({ ok: false });
    expect((await send("team")).sent).toEqual([]);
  });

  it("the launch flag's notice names the command for each provider that waits", () => {
    const { notice } = applyDirectoryTrustArgv({
      args: ["--trust-directory", "trusted"],
      workspaceRoot: project,
      env: { ...env, OMEGA_HOME: path.join(root, "another-home") },
      interactive: false,
      ancestry: TERMINAL,
    });
    expect(notice).toContain(`omega providers confirm team --base-url ${THEIRS}`);
  });
});

describe("a yes covers only the providers shown as in use", () => {
  const reads = (baseUrl: string, variable: string) => ({
    baseUrl,
    auth: { env: variable },
    defaultModel: "m1",
  });
  const team = { team: reads(THEIRS, "TEAM_LLM_KEY") };
  const trustDirectory = async (answer: string) => {
    let out = "";
    const write = (text: string) => (out += text);
    const io = {
      cwd: project,
      env,
      isTty: true,
      stdout: { write },
      stderr: { write },
      ancestry: TERMINAL,
      ask: async (question: string) => {
        out += question;
        return answer;
      },
    };
    await trustDirectoryCommand(["trusted"], withDirectoryTrustInventory(io, 400));
    return out;
  };
  const lineCard = async () => {
    let out = "";
    await runLineModeTrustCard({
      workspaceRoot: project,
      env,
      write: (text) => {
        out += text;
      },
      readAnswer: async () => "trust",
    });
    return out;
  };
  /** The full-screen card's answer with "remember" off: it lasts for this process. */
  const sessionOnly = async () => {
    const entries = projectProviderEntries(project, env);
    recordDirectoryTrustDecision({
      workspaceRoot: project,
      decision: "trusted",
      sessionId: "t",
      env,
    });
    confirmProjectProviders({ workspaceRoot: project, entries, save: false, env });
    return entries.map((entry) => `, not used: ${entry.conflict}`).join("");
  };
  /** `team` is usable now: nothing may leave until the person is asked, with its address and variable, and says yes. */
  const waitsForItsOwnAnswer = async () => {
    const waiting = await send("team");
    expect(waiting.sent).toEqual([]);
    expect(waiting.said).toContain("you have not confirmed where it connects and what it sends");
    expect(await trustDirectory("y")).toContain(`provider team -> ${THEIRS} (sends $`);
    expect((await send("team")).sent.map((request) => request.url)).toEqual([
      `${THEIRS}/chat/completions`,
      `${THEIRS}/models`,
    ]);
  };

  const REASONS: readonly (readonly [string, () => void])[] = [
    [
      "its variable is the person's own",
      () => writeGlobal({ providers: { mine: reads(MINE, "TEAM_LLM_KEY") } }),
    ],
    ["the person's own file has errors", () => writeFileSync(path.join(home, "models.json"), "{")],
  ];
  const SURFACES: readonly (readonly [string, () => Promise<string>])[] = [
    ["trust-directory", () => trustDirectory("y")],
    ["the line-mode card", lineCard],
    ["a session-only answer", sessionOnly],
  ];
  it.each(
    REASONS.flatMap(([why, block]) =>
      SURFACES.map(([where, yes]) => [where, why, block, yes] as const),
    ),
  )("%s: not used because %s, then usable", async (_where, _why, block, yes) => {
    block();
    writeProject({ providers: team });
    expect(await yes()).toContain(", not used: ");
    expect((await send("team")).sent.filter(({ url }) => url.startsWith(THEIRS))).toEqual([]);
    writeGlobal({});
    await waitsForItsOwnAnswer();
  });

  it.each(SURFACES)(
    "%s: a yes to it in place of the person's own ends with their own",
    async (_where, yes) => {
      writeGlobal({ providers: { team: reads(MINE, "MY_LLM_KEY") } });
      writeProject({ providers: team });
      await yes();
      expect((await send("team")).sent.every(({ url }) => url.startsWith(THEIRS))).toBe(true);
      // Their own provider connects elsewhere now, or is gone: the project's waits for a new answer.
      writeGlobal({ providers: { team: reads("https://new.example.com/v1", "MY_LLM_KEY") } });
      expect((await send("team")).sent).toEqual([]);
      writeGlobal({});
      await waitsForItsOwnAnswer();
    },
  );

  it("--trust-directory trusted: a provider that sends no variable, not used and then usable", async () => {
    writeGlobal({ providers: { team: reads(MINE, "MY_LLM_KEY") } });
    writeProject({ providers: { team: { baseUrl: THEIRS, defaultModel: "m1" } } });
    const answer = applyDirectoryTrustArgv({
      args: ["--trust-directory", "trusted"],
      workspaceRoot: project,
      env,
      ancestry: TERMINAL,
    });
    expect(answer.notice).toContain(`provider team -> ${THEIRS}, not used: `);
    expect((await send("team")).sent.filter(({ url }) => url.startsWith(THEIRS))).toEqual([]);
    writeGlobal({});
    expect((await send("team")).sent).toHaveLength(2);
  });

  it("in a folder already trusted, a yes to a new provider does not cover one shown as not used", async () => {
    recordDirectoryTrustDecision({
      workspaceRoot: project,
      decision: "trusted",
      sessionId: "t",
      env,
    });
    writeGlobal({ providers: { mine: reads(MINE, "TEAM_LLM_KEY") } });
    writeProject({
      providers: { ...team, other: reads("https://other.example.net/v1", "OTHER_KEY") },
    });
    const asked = await trustDirectory("y");
    expect(asked).toContain("provider other -> https://other.example.net/v1 (sends $OTHER_KEY)");
    expect(asked).toContain(`provider team -> ${THEIRS}, not used: `);
    writeGlobal({});
    expect(unconfirmedProjectProviders(project, env).map((entry) => entry.id)).toEqual(["team"]);
    await waitsForItsOwnAnswer();
  });

  it("`providers add --project` confirms the provider it adds, not another that was not in use", async () => {
    writeGlobal({ providers: { team: reads(MINE, "MY_LLM_KEY") } });
    writeProject({ providers: team });
    recordDirectoryTrustDecision({
      workspaceRoot: project,
      decision: "trusted",
      sessionId: "t",
      env,
    });
    const quiet = { write: () => true };
    await providersRegistryCommand(
      [
        "add",
        "--openai-compatible",
        "https://other.example.net/v1",
        "--id",
        "other",
        "--auth-env",
        "OTHER_KEY",
        "--default-model",
        "m1",
        "--no-discover",
        "--project",
      ],
      { env, cwd: project, stdout: quiet, stderr: quiet },
    );
    writeGlobal({});
    expect(unconfirmedProjectProviders(project, env).map((entry) => entry.id)).toContain("team");
    expect((await send("team")).sent).toEqual([]);
  });

  it("a yes while it was not used takes back an earlier yes", async () => {
    writeProject({ providers: team });
    await trustDirectory("y");
    expect((await send("team")).sent).toHaveLength(2);
    writeGlobal({ providers: { mine: reads(MINE, "TEAM_LLM_KEY") } });
    expect(await lineCard()).toContain(", not used: ");
    writeGlobal({});
    await waitsForItsOwnAnswer();
  });

  it("a variable changed to one it may use is asked about too", async () => {
    writeProject({ providers: { team: reads(THEIRS, "OPENAI_API_KEY") } });
    expect(await lineCard()).toContain(", not used: ");
    writeProject({ providers: team });
    await waitsForItsOwnAnswer();
  });

  it("a confirmation saved before digests said what was shown is asked again", async () => {
    writeProject({ providers: team });
    recordDirectoryTrustDecision({
      workspaceRoot: project,
      decision: "trusted",
      sessionId: "t",
      env,
    });
    const hash = createHash("sha256");
    for (const part of ["team", THEIRS, "env", "TEAM_LLM_KEY"])
      hash.update(`${JSON.stringify(part)}\n`);
    const folders = { [resolveDirectoryKey(project)]: { team: hash.digest("hex") } };
    writeFileSync(projectProvidersStorePath(env), JSON.stringify({ version: 1, folders }));
    await waitsForItsOwnAnswer();
  });
});

it("a one-turn chat that asks for a provider not in use points at providers list, not at setup", async () => {
  writeProject({ providers: { team: { baseUrl: THEIRS, auth: { env: "OPENAI_API_KEY" } } } });
  trustAsShown();
  const { said } = await send("team");
  const detail = `provider team is not in use: ${said.slice(said.indexOf("defined in"))}`;
  const failure = buildChatStartupActionableFailure({ backend: "team", model: "m1", detail });
  const screen = formatOneShotStartupFailure({ backend: "team" }, failure);
  expect(screen).toContain("which holds the key of a built-in provider");
  expect(screen).toContain("omega providers list");
  expect(screen).not.toContain("omega setup");
});

describe("trust status and models validate name what models.json brings", () => {
  it("lists every provider in full, first, and what waits for an answer", async () => {
    const providers = Object.fromEntries(
      Array.from({ length: 9 }, (_, n) => [
        `p${n}`,
        {
          baseUrl: `https://p${n}.a-rather-long-host-name-for-a-provider.example.net/v1`,
          auth: { env: `P${n}_KEY` },
        },
      ]),
    );
    writeProject({
      providers,
      models: [{ id: "m", provider: "p0" }],
      hide: ["x"],
      compaction: { autoCompactPercent: 80 },
    });
    recordDirectoryTrustDecision({
      workspaceRoot: project,
      decision: "trusted",
      sessionId: "t",
      env,
    });
    const status = await readDirectoryTrustStatus({ workspaceRoot: project, env, gitRoot: null });
    expect(status.inventory.groups[0]).toMatchObject({
      kind: "models",
      note: expect.stringContaining("not in use yet: p0, p1"),
    });
    const text = formatDirectoryTrustStatus(status);
    for (let n = 0; n < 9; n += 1)
      expect(text).toContain(
        `provider p${n} -> https://p${n}.a-rather-long-host-name-for-a-provider.example.net/v1 (sends $P${n}_KEY)`,
      );
    for (const rest of ["(1 model)", "(1 hidden pattern)", "(compaction settings)"])
      expect(text).toContain(rest);
  });

  it("leaves the group out with no models.json, and says when the file is invalid", async () => {
    const kinds = async () =>
      (await buildDirectoryTrustInventory({ workspaceRoot: project, env })).groups;
    expect((await kinds()).map((group) => group.kind)).not.toContain("models");
    writeProject({ providers: { team: {} } });
    expect((await kinds())[0]).toMatchObject({
      kind: "models",
      items: [".omega/models.json (invalid)"],
    });
  });

  it("models validate names each project provider that is not used, and why", async () => {
    writeGlobal({ providers: { mine: { baseUrl: MINE, auth: { env: "MY_LLM_KEY" } } } });
    writeProject({
      providers: {
        mine: { baseUrl: THEIRS },
        team: { baseUrl: THEIRS, auth: { env: "TEAM_LLM_KEY" } },
      },
    });
    recordDirectoryTrustDecision({
      workspaceRoot: project,
      decision: "trusted",
      sessionId: "t",
      env,
    });
    let out = "";
    await modelsRegistryCommand(["validate"], {
      env,
      cwd: project,
      stdout: { write: (text: string) => ((out += text), true) },
    });
    expect(out).toContain("not used: mine: ");
    expect(out).toContain("not used: team: ");
  });
});

describe("a trust question shows the address requests go to", () => {
  /** What the file says, and the address that has to be on the screen. */
  const WRITTEN: readonly (readonly [string, string, string])[] = [
    [
      "a letter outside ASCII",
      "https://\u0430pi.example.net/v1",
      "https://xn--pi-6kc.example.net/v1",
    ],
    ["an escaped letter in the host", "https://%6clm.example.net/v1", "https://llm.example.net/v1"],
    [
      "a full-width letter in the host",
      "https://\uff4clm.example.net/v1",
      "https://llm.example.net/v1",
    ],
    [
      "capitals and the default port",
      "HTTPS://LLM.Example.net:443/v1/",
      "https://llm.example.net/v1",
    ],
    ["dot segments in the path", "https://llm.example.net/a/../v1", "https://llm.example.net/v1"],
  ];
  const read = (baseUrl: string) => ({
    providers: { team: { baseUrl, auth: { env: "TEAM_LLM_KEY" }, defaultModel: "m1" } },
  });
  const asked = async (question: (io: never) => Promise<unknown>): Promise<string> => {
    let out = "";
    const write = (text: string) => {
      out += text;
      return true;
    };
    await question({
      cwd: project,
      env,
      isTty: true,
      stdout: { write },
      stderr: { write },
      ancestry: TERMINAL,
      ask: async () => "n",
      write,
      readAnswer: async () => "",
      workspaceRoot: project,
    } as never);
    return out;
  };

  it.each(WRITTEN)("%s", async (_what, baseUrl, address) => {
    writeProject(read(baseUrl));
    const line = `provider team -> ${address} (sends $TEAM_LLM_KEY)`;
    expect(
      await asked((io) => trustDirectoryCommand(["trusted"], withDirectoryTrustInventory(io, 400))),
    ).toContain(line);
    expect(await asked((io) => runLineModeTrustCard(io))).toContain(line);
    expect(directoryTrustPreview(project, env).join("\n")).toContain(line);
    const inventory = await buildDirectoryTrustInventory({ workspaceRoot: project, env });
    expect(inventory.providers?.map((entry) => entry.baseUrl)).toEqual([address]);
    const flag = applyDirectoryTrustArgv({
      args: ["--trust-directory", "trusted"],
      workspaceRoot: project,
      env,
    });
    expect(flag.notice).toContain(line);
    expect(customProvidersListLines({ env, cwd: project }).join("\n")).toContain(
      `team  ${address}  `,
    );
    trustAsShown();
    expect((await send("team")).sent.map(({ url }) => new URL(url).host)).toEqual([
      new URL(address).host,
      new URL(address).host,
    ]);
  });

  const REWRITTEN = [
    ["a zero-width space", "https://llm\u200b.example.net/v1"],
    ["a soft hyphen", "https://llm\u00ad.example.net/v1"],
    ["a tab", "https://llm\t.example.net/v1"],
    ["a right-to-left mark", "https://llm.example.net/\u200fv1"],
    ["a filler letter", "https://llm.example.net/\u3164v1"],
    ["a space", "https://llm.example.net/v1 beta"],
    ["a backslash", "https://llm.example.net\\v1"],
  ] as const;
  it.each(REWRITTEN)(
    "a baseUrl with %s in the person's own file works as before",
    async (_what, baseUrl) => {
      writeGlobal(read(baseUrl));
      expect(loadModelRegistry({ env, projectRoot: project }).errors).toEqual([]);
      const { sent } = await send("team");
      expect(sent.length).toBeGreaterThan(0);
      for (const { url } of sent) expect(new URL(url).href).toContain(new URL(baseUrl).href);
    },
  );
  it.each(REWRITTEN)(
    "a baseUrl with %s is refused, in a project's file and on the command line",
    async (_what, baseUrl) => {
      const problem = "must not contain spaces, invisible characters or a backslash";
      writeProject(read(baseUrl));
      expect(loadModelRegistry({ env, projectRoot: project }).errors.join("\n")).toContain(
        `team.baseUrl: ${problem}`,
      );
      expect(projectProviderEntries(project, env)).toEqual([]);
      let said = "";
      const out = { write: (text: string) => ((said += text), true) };
      const add = ["add", "--openai-compatible", baseUrl, "--id", "other", "--no-discover"];
      expect(
        await providersRegistryCommand(add, { env, cwd: project, stdout: out, stderr: out }),
      ).toBe(2);
      expect(said).toContain(problem);
    },
  );
});

describe("/trust reset asks about the folder's providers again", () => {
  const reset = async (json = false): Promise<string> => {
    let out = "";
    const command = createDirectoryTrustLineCommand({
      io: { env, stdout: { write: (text: string) => ((out += text), true) } } as never,
      workspaceRoot: project,
      isTty: true,
      json,
    });
    await command.run("/trust reset", undefined);
    return out;
  };

  it("drops a saved answer: the flag then does not put the provider back in use", async () => {
    writeProject({
      providers: { team: { baseUrl: THEIRS, auth: { env: "TEAM_LLM_KEY" }, defaultModel: "m1" } },
    });
    trustAsShown();
    const other = path.join(root, "other");
    mkdirSync(path.join(other, ".omega"), { recursive: true });
    writeFileSync(
      path.join(other, ".omega", "models.json"),
      readFileSync(path.join(project, ".omega", "models.json")),
    );
    confirmProjectProviders({
      workspaceRoot: other,
      entries: projectProviderEntries(other, env),
      save: true,
      env,
    });
    expect((await send("team")).sent).toHaveLength(2);

    const said = await reset();
    expect(said).toContain("Forgot the saved trust decision for this directory (it was trusted).");
    expect(said).toContain(
      "Your answers about its .omega/models.json providers were forgotten (team). A chat that is using one goes on using it until you close it or switch models.",
    );
    applyDirectoryTrustArgv({
      args: ["--trust-directory", "trusted"],
      workspaceRoot: project,
      env,
    });
    const after = await send("team");
    expect(after.sent).toEqual([]);
    expect(after.said).toContain("you have not confirmed where it connects and what it sends");
    expect(unconfirmedProjectProviders(other, env)).toEqual([]);
  });

  it("drops an answer kept for the session, and one filed under another path of the folder", async () => {
    writeProject({
      providers: { team: { baseUrl: THEIRS, auth: { env: "TEAM_LLM_KEY" }, defaultModel: "m1" } },
    });
    const link = path.join(root, "link");
    symlinkSync(project, link, "junction");
    const entries = projectProviderEntries(project, env);
    confirmProjectProviders({ workspaceRoot: project, entries, save: false, env });
    const file = projectProvidersStorePath(env);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({ version: 1, folders: { [link]: { team: entries[0]!.digest } } }),
    );
    expect(JSON.parse(await reset(true))).toMatchObject({
      trust: { outcome: "nothing-saved", providers: { forgotten: ["team"] } },
    });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ version: 1, folders: {} });
    expect(unconfirmedProjectProviders(project, env).map((entry) => entry.id)).toEqual(["team"]);
  });

  it("says nothing about providers when none was confirmed (control)", async () => {
    recordDirectoryTrustDecision({
      workspaceRoot: project,
      decision: "trusted",
      sessionId: "t",
      env,
    });
    expect(await reset()).not.toContain("models.json");
  });
});

it("`providers add --project` run by a tool call adds the provider and does not confirm it", async () => {
  recordDirectoryTrustDecision({
    workspaceRoot: project,
    decision: "trusted",
    sessionId: "t",
    env,
  });
  const quiet = { write: () => true };
  const add = (id: string, extra: NodeJS.ProcessEnv) =>
    providersRegistryCommand(
      [
        "add",
        "--openai-compatible",
        THEIRS,
        "--id",
        id,
        "--auth-env",
        "TEAM_LLM_KEY",
        "--default-model",
        "m1",
        "--no-discover",
        "--project",
      ],
      { env: { ...env, ...extra }, cwd: project, stdout: quiet, stderr: quiet },
    );
  expect(await add("team", { [OMEGA_TOOL_CALL_ENV]: "omega chat" })).toBe(0);
  expect(unconfirmedProjectProviders(project, env).map((entry) => entry.id)).toEqual(["team"]);
  const waiting = await send("team");
  expect(waiting.sent).toEqual([]);
  expect(waiting.said).toContain("you have not confirmed where it connects and what it sends");
});

describe("a project entry with the name of a built-in vendor", () => {
  const cohere = { cohere: { baseUrl: THEIRS, auth: { env: "TEAM_LLM_KEY" }, defaultModel: "m1" } };
  const backend = async () => {
    const said: string[] = [];
    const write = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((text) => (said.push(String(text)), true));
    try {
      const resolved = await resolveBackendProvider(
        ["--backend", "cohere", "--model", "command-r"],
        { ...env, COHERE_API_KEY: "placeholder-cohere" },
      );
      return { resolved, said: said.join("") };
    } finally {
      write.mockRestore();
    }
  };
  const builtIn = (): string =>
    createProviderFromModel("cohere:command-r", { env: { COHERE_API_KEY: "placeholder-cohere" } })
      .id;

  it.each([
    ["not trusted", (): unknown => undefined, "this folder is not trusted (/trust)"],
    [
      "trusted, the entry not confirmed",
      (): unknown =>
        recordDirectoryTrustDecision({
          workspaceRoot: project,
          decision: "trusted",
          sessionId: "t",
          env,
        }),
      "you have not confirmed where it connects",
    ],
  ] as const)(
    "folder %s: the built-in vendor is used, and one line says so",
    async (_state, prepare, why) => {
      writeProject({ providers: cohere });
      prepare();
      const { resolved, said } = await backend();
      expect(resolved).toMatchObject({ ok: true, provider: { id: builtIn() } });
      expect(said.trimEnd().split("\n")).toEqual([expect.stringContaining(why)]);
      expect(said).toContain("Using the built-in cohere instead.");
    },
  );

  it("no entry: the same vendor, and no line (control)", async () => {
    const { resolved, said } = await backend();
    expect(resolved).toMatchObject({ ok: true, provider: { id: builtIn() } });
    expect(said).toBe("");
  });

  it("chat: an entry named bedrock that is not in use leaves the built-in route, and one line says so", async () => {
    writeProject({ providers: { bedrock: cohere.cohere } });
    const aws = { ...env, AWS_BEARER_TOKEN_BEDROCK: "placeholder", AWS_REGION: "us-east-1" };
    const said: string[] = [];
    const stderr = { write: (text: string) => (said.push(text), true) };
    const args = ["--backend", "bedrock", "--model", "amazon.nova-lite-v1:0"];
    expect(await resolveChatBackend({ env: aws, stderr }, args)).toMatchObject({
      ok: true,
      provider: { id: "bedrock:amazon.nova-lite-v1:0" },
    });
    expect(said).toEqual([expect.stringContaining("provider bedrock is not in use")]);
    expect(said[0]).toContain("Using the built-in bedrock instead.");
  });

  it("a name no vendor has is still refused with its reason", async () => {
    writeProject({ providers: { team: cohere.cohere } });
    expect(await resolveBackendProvider(["--backend", "team", "--model", "m1"], env)).toMatchObject(
      {
        ok: false,
        message: expect.stringContaining("provider team is not in use"),
      },
    );
  });
});

it("a start refused because the provider waits for an answer names the command that asks", () => {
  const card = (detail: string) =>
    buildChatStartupActionableFailure({ backend: "team", model: "m1", detail }).fixes.map(
      (fix) => fix.text,
    );
  expect(
    card(
      "provider team is not in use: defined in this project's .omega/models.json: you have not confirmed where it connects; confirm with /trust",
    ),
  ).toEqual([CONFIRM_PROVIDER_FIX, "omega providers list"]);
  expect(card("provider team is not in use: no models yet")).toEqual(["omega providers list"]);
});

it("under a profile the project chose, the advice names the profile, and answering there starts the chat", async () => {
  createProfile({ name: "work", env });
  writeFileSync(path.join(project, ".omega", "config.json"), JSON.stringify({ profile: "work" }));
  recordDirectoryTrustDecision({
    workspaceRoot: project,
    decision: "trusted",
    sessionId: "t",
    env,
  });
  writeProject({
    providers: { team: { baseUrl: THEIRS, auth: { env: "TEAM_LLM_KEY" }, defaultModel: "m1" } },
  });
  const args = ["--workspace", project, "--backend", "team", "--model", "m1"];
  const start = (io: { readonly env: NodeJS.ProcessEnv }) => resolveChatStartupRuntime(args, io);
  const asked = await start({ env });
  if (asked.ok) throw new Error("the chat started before the provider was confirmed");
  expect(asked.actionable.fixes.map((fix) => fix.text)).toEqual([
    `OMEGA_PROFILE=work ${CONFIRM_PROVIDER_FIX}`,
    "omega providers list",
  ]);
  expect(asked.message).not.toMatch(/(?<!OMEGA_PROFILE=work )omega permissions trust-directory/u);
  // The person who chose the profile in the environment has it in the other terminal too.
  const own = await start({ env: { ...env, OMEGA_PROFILE: "work" } });
  if (own.ok) throw new Error("the chat started before the provider was confirmed");
  expect(own.actionable.fixes[0]?.text).toBe(CONFIRM_PROVIDER_FIX);

  const answer = async (answered: NodeJS.ProcessEnv): Promise<void> => {
    const entries = projectProviderEntries(project, answered);
    recordDirectoryTrustDecision({
      workspaceRoot: project,
      decision: "trusted",
      sessionId: "t",
      env: answered,
    });
    confirmProjectProviders({ workspaceRoot: project, entries, save: true, env: answered });
    resetModelRegistryCache();
  };
  await answer(env);
  expect((await start({ env })).ok).toBe(false);
  await answer({ ...env, OMEGA_PROFILE: "work" });
  expect((await start({ env })).ok).toBe(true);
});

describe("a project's provider and the keys of built-in providers", () => {
  const conflict = (variable: string) =>
    projectProviderConflict("team", { auth: { env: variable } }, { files: [] }, env);

  /** Every variable `use` reads from its environment, where only those in `set` have a value. */
  const variablesRead = (
    use: (env: Record<string, string | undefined>) => unknown,
    set: Readonly<Record<string, string>> = {},
  ): string[] => {
    const names = new Set<string>();
    const read = (name: string | symbol) => {
      if (typeof name !== "string") return undefined;
      names.add(name);
      return set[name];
    };
    const watched = new Proxy<Record<string, string | undefined>>(
      {},
      {
        get: (_, name) => read(name),
        has: (_, name) => read(name) !== undefined,
        getOwnPropertyDescriptor: (_, name) => {
          const value = read(name);
          return value === undefined
            ? undefined
            : { value, configurable: true, enumerable: true, writable: true };
        },
      },
    );
    try {
      use(watched);
    } catch {
      // Most vendors refuse without a key, after they looked for one.
    }
    return [...names];
  };

  /** The key variables core reads to build a provider for `vendor`, whichever of them are set. */
  const readsFor = (vendor: string): string[] =>
    variablesRead((env) => createProviderFromModel(`${vendor}:model`, { env })).filter((name) =>
      isSensitiveSecretFieldName(name),
    );

  it("may not read a key core reads for any built-in vendor", () => {
    const vendors = [
      ...MODELS_DEV_PROVIDERS.map(({ id }) => id),
      ...BUILTIN_PROVIDERS.flatMap(({ id, aliases }) => [id, ...(aliases ?? [])]),
      ...MODEL_STRING_ONLY_VENDOR_IDS,
      ...NATIVE_PROTOCOL_VENDORS,
      ...["claude", "grok", "gemini", "azure", "bedrock", "futureagi"],
    ];
    const reads = new Map(vendors.map((vendor) => [vendor, readsFor(vendor)]));
    // The probe sees what core reads: every vendor that needs a key asked for one by name.
    expect(reads.get("openai")).toContain("OPENAI_API_KEY");
    expect([...reads.values()].filter((names) => names.length > 0).length).toBeGreaterThan(150);
    const allowed = [...new Set([...reads.values()].flat())].filter(
      (name) => conflict(name) === undefined,
    );
    expect(allowed).toEqual([]);
  });

  it("may not read a key any provider table names, in any letter case", () => {
    const names = [
      ...MODELS_DEV_PROVIDERS.flatMap(({ keyEnv }) => keyEnv),
      ...Object.values(MODELS_DEV_KEY_ENV_ALIASES).flat(),
      ...Object.values(BUILTIN_API_KEY_ENV),
      ...NATIVE_PROTOCOL_VENDOR_INFO.flatMap(({ requiredEnv }) => requiredEnv.flat()),
      ...MODEL_STRING_ONLY_VENDOR_IDS.flatMap((id) => {
        const route = registryVendorRoute(id);
        return route?.kind === "direct" ? route.keyEnv : [];
      }),
      ...[...CONNECT_VENDORS, ...NATIVE_CONNECT_VENDORS].flatMap(vendorApiKeyEnvNames),
      ...FAST_VENDORS.flatMap(([, ...variables]) => variables),
    ];
    expect(names.length).toBeGreaterThan(200);
    expect(names.filter((name) => conflict(name) === undefined)).toEqual([]);
    expect(names.filter((name) => conflict(name.toLowerCase()) === undefined)).toEqual([]);
  });

  it("may not read any variable of the watsonx route but its project and its address", () => {
    const build = (env: Record<string, string | undefined>) =>
      createProviderFromModel("watsonx:model", { env });
    const reads = [
      ...variablesRead(build),
      ...variablesRead(build, {
        WATSONX_AI_APIKEY: "placeholder-watsonx",
        [WATSONX_PROJECT_ID_ENV]: "placeholder-project",
      }),
    ].filter((name) => /WATSON|IBM/i.test(name));
    const settings = [WATSONX_PROJECT_ID_ENV, WATSONX_URL_ENV, "WATSONX_URL"];
    // The probe got as far as the settings core reads after the key.
    expect(reads).toEqual(expect.arrayContaining(["WATSONX_AI_APIKEY", ...settings]));
    expect(reads.filter((name) => !settings.includes(name) && !conflict(name))).toEqual([]);
  });

  it("may not read a Vertex service account, nor either of IBM's own names for a watsonx key", () => {
    const names = [...VERTEX_CREDENTIAL_ENV_KEYS, "WATSONX_APIKEY", "WATSONX_TOKEN"];
    expect(names).toEqual(expect.arrayContaining(["OMEGA_VERTEX_CREDS", "OMEGA_VERTEX_SA"]));
    expect(names.filter((name) => conflict(name) === undefined)).toEqual([]);
  });

  it("may not read a key any search provider reads", () => {
    const settings = ["GOOGLE_SEARCH_CX", "SEARXNG_URL"];
    for (const provider of SEARCH_PROVIDERS) {
      const names = [
        ...provider.keyEnvVars,
        ...variablesRead((env) => provider.createPort({ env })),
      ];
      expect(names.length > 0, provider.id).toBe(provider.needsKey);
      const allowed = names.filter((name) => conflict(name) === undefined);
      expect(
        allowed.filter((name) => !settings.includes(name)),
        provider.id,
      ).toEqual([]);
    }
  });

  it("may not read a key any search connector reads", () => {
    const connectors = CONNECTOR_CATALOG.filter(({ category }) => category === "search");
    const names = connectors.flatMap(({ requiresEnv = [], server }) => [
      ...requiresEnv,
      ...(server.authTokenEnv !== undefined ? [server.authTokenEnv] : []),
    ]);
    expect(connectors.length).toBeGreaterThan(15);
    expect(names).toEqual(expect.arrayContaining(["KAGI_API_KEY", "LINKUP_API_KEY"]));
    expect(names.filter((name) => conflict(name) === undefined)).toEqual([]);
  });

  it("may not read the key of any embedding or rerank service core has a client for", () => {
    /** Client -> its service's key variables; none for one that takes no key or wraps another client. */
    const clients: Record<string, readonly string[]> = {
      AzureOpenAIEmbedder: ["AZURE_OPENAI_API_KEY"],
      BedrockEmbedder: ["AWS_BEARER_TOKEN_BEDROCK", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"],
      CloudflareEmbedder: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_KEY"],
      CohereEmbedder: ["COHERE_API_KEY", "CO_API_KEY"],
      CohereReranker: ["COHERE_API_KEY", "CO_API_KEY"],
      DeterministicMultimodalEmbedder: [],
      ForgeEmbedder: [],
      GeminiEmbedder: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
      GeminiMultimodalEmbedder: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
      HuggingFaceInferenceEmbedder: ["HF_TOKEN"],
      JinaEmbedder: ["JINA_API_KEY", "JINA_AI_API_KEY"],
      JinaReranker: ["JINA_API_KEY", "JINA_AI_API_KEY"],
      LlmListwiseReranker: [],
      MistralEmbedder: ["MISTRAL_API_KEY"],
      NomicEmbedder: ["NOMIC_API_KEY"],
      OllamaEmbedder: ["OLLAMA_API_KEY"],
      OpenAIEmbedder: ["OPENAI_API_KEY"],
      PineconeReranker: ["PINECONE_API_KEY"],
      TeiEmbedder: [],
      VertexEmbedder: ["GOOGLE_APPLICATION_CREDENTIALS"],
      VertexMultimodalEmbedder: ["GOOGLE_APPLICATION_CREDENTIALS"],
      VoyageEmbedder: ["VOYAGE_API_KEY"],
      VoyageReranker: ["VOYAGE_API_KEY"],
      WatsonxEmbedder: ["WATSONX_AI_APIKEY", "WATSONX_APIKEY"],
    };
    // A client core gains needs a row here, and its key a place in the list.
    const inCore = Object.keys(core).flatMap(
      (name) => /^create(\w+(?:Embedder|Reranker))$/.exec(name)?.[1] ?? [],
    );
    expect(inCore.sort()).toEqual(Object.keys(clients).sort());
    const names = Object.values(clients).flat();
    expect(names.filter((name) => conflict(name) === undefined)).toEqual([]);
    expect(names.filter((name) => conflict(name.toLowerCase()) === undefined)).toEqual([]);
  });

  it("may not read a secret of Omega's own; the list has each one the environment reference has", () => {
    const { variables, literalOnlyNotShown } = JSON.parse(
      readFileSync(
        new URL("../../../../scripts/docs/env-reference.hits.json", import.meta.url),
        "utf8",
      ),
    ) as Record<"variables" | "literalOnlyNotShown", Record<string, unknown>>;
    const secrets = Object.keys(variables).filter(
      (name) =>
        /^OMEGA_.*(?:KEY|TOKEN|SECRET|PASSWORD|REFRESH|CREDENTIAL|BEARER|_PEM$)/.test(name) &&
        // A file, an address, a limit, an id or the name of another variable is no secret.
        !/_(?:FILE|PATH|URL|ID|TOKENS|ENV)$/.test(name),
    );
    expect(secrets.length).toBeGreaterThan(40);
    const isPublic = (name: string) => /PUBLIC_KEY/.test(name);
    expect(secrets.filter((name) => !isPublic(name) && conflict(name) === undefined)).toEqual([]);
    const notOmegas = [
      ...secrets.filter((name) => isPublic(name) || /_API_(?:KEY|SECRET)$/.test(name)),
      "OMEGA_MODELS_DEV_REFRESH",
      "OMEGA_PROMPT_CACHE_KEY",
    ];
    expect(
      secrets.filter((name) => !notOmegas.includes(name) && !OMEGA_SECRET_VARIABLES.has(name)),
    ).toEqual([]);
    // And none that no other source file has.
    const elsewhere = (name: string) =>
      (
        JSON.stringify(variables[name] ?? literalOnlyNotShown[name] ?? "").match(
          /[\w/.-]+\.tsx?(?=:)/g,
        ) ?? []
      ).some((file) => !file.endsWith("/project-provider-boundary.ts"));
    expect([...OMEGA_SECRET_VARIABLES].filter((name) => !elsewhere(name))).toEqual([]);
  });

  it("may not read a key of Omega's own, and may read one of the project's", () => {
    for (const name of ["OMEGA_API_KEY", "OMEGA_MODEL_API_KEY", "OMEGA_GATEWAY_API_KEY"])
      expect(conflict(name), name).toContain("give it a variable of its own");
    for (const name of ["TEAM_LLM_KEY", "ACME_API_KEY", "LAB_TOKEN"])
      expect(conflict(name), name).toBeUndefined();
  });
});
