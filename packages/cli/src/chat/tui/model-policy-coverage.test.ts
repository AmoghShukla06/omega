import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../../chat-command.js";
import { forgetLocalServerProbes } from "../../connect/local-server-probe.js";
import { setupCommand } from "../../setup-command.js";
import {
  checkManagedProviderSwitchPolicy,
  multiProviderAuthCommand,
} from "../../auth/cli-commands.js";
import { projectChatConfigPath } from "../config.js";
import { evaluateChatManagedLaunchPolicy } from "../managed-launch-policy.js";
import {
  checkCurrentModelPolicy,
  checkManagedModelPolicy,
  setManagedSettingsSystemPathForTests,
} from "../managed-settings.js";
import { resolveChatStartupRuntime } from "../startup-runtime.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers } from "./types.js";

/**
 * A provider-wide rule (`together/*`) covers every model of that provider, whatever the id looks like and however
 * the session came to use it: a flag, a saved config, `--model auto`, a second model, or provider setup. Every
 * request goes to a stub, so `sent` is the proof: `host|model` for each call that would have left the machine.
 */
const SLASH_MODEL = "meta-llama/Llama-3.3-70B-Instruct-Turbo"; // Together's default
const deny = (...denylist: string[]) => ({ models: { denylist } });
const allow = (...allowlist: string[]) => ({ models: { allowlist } });

const roots: string[] = [];
const controllers: ChatTuiController[] = [];
afterEach(async () => {
  setManagedSettingsSystemPathForTests(undefined);
  forgetLocalServerProbes();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const controller of controllers.splice(0)) {
    if (controller.shutdown !== undefined) await controller.shutdown();
    else controller.stop();
  }
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

function world(policy: object | string, extraEnv: Record<string, string> = {}, saved?: object) {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-model-policy-"));
  roots.push(root);
  const workspaceRoot = path.join(root, "ws");
  const home = path.join(root, "home");
  mkdirSync(workspaceRoot);
  mkdirSync(home);
  execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
  const configFile = projectChatConfigPath(workspaceRoot);
  if (saved !== undefined) {
    mkdirSync(path.dirname(configFile), { recursive: true });
    writeFileSync(configFile, JSON.stringify(saved));
  }
  const providersFile = path.join(root, "providers.json");
  const corp = {
    id: "corp",
    label: "Corp",
    kind: "openai-compatible",
    baseUrl: "https://corp.test/v1",
    apiKeyEnv: "CORP_KEY",
    defaultModel: "corp-default",
    models: ["corp-default", "corp-other"],
  };
  writeFileSync(providersFile, JSON.stringify({ providers: [corp] }), { mode: 0o600 });
  const policyFile = path.join(root, "managed-settings.json");
  writeFileSync(policyFile, typeof policy === "string" ? policy : JSON.stringify(policy));
  setManagedSettingsSystemPathForTests(policyFile);
  vi.stubEnv("OMEGA_HOME", home);
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    OMEGA_HOME: home,
    OMEGA_PROVIDERS_FILE: providersFile,
    CORP_KEY: "corp-stub",
    TOGETHER_API_KEY: "together-stub",
    OLLAMA_HOST: "http://ollama.test:11434",
    OMEGA_TELEMETRY: "0",
    OMEGA_MODELS_DEV_REFRESH: "0",
    OMEGA_NO_UPDATE_CHECK: "1",
    ...extraEnv,
  } as NodeJS.ProcessEnv;
  const sent: string[] = [];
  const down: { host?: string } = {}; // a host that answers 503 to every model call
  const fetchStub = (async (target: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(target instanceof Request ? target.url : String(target));
    if (url.pathname.endsWith("/api/tags"))
      return Response.json({ models: [{ name: "local-stub:latest" }] });
    if (typeof init?.body !== "string") return Response.json({ data: [] });
    const { model, stream } = JSON.parse(init.body) as { model: string; stream?: boolean };
    sent.push(`${url.host}|${model}`);
    if (url.host === down.host)
      return Response.json({ error: { message: "overloaded" } }, { status: 503 });
    const message = { role: "assistant", content: "STUB" };
    return stream === true
      ? new Response(
          `data: ${JSON.stringify({ model, choices: [{ index: 0, delta: message, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        )
      : Response.json({ model, choices: [{ index: 0, message, finish_reason: "stop" }] });
  }) as typeof fetch;
  vi.stubGlobal("fetch", fetchStub);

  /** `omega chat` in line mode: one prompt, or typed lines when `lines` is given. */
  const line = async (args: readonly string[], lines?: Iterable<string>, prompt = "hello") => {
    const out: string[] = [];
    async function* stdin() {
      yield* lines ?? [];
    }
    const code = await chatCommand(
      [...(lines === undefined ? [prompt] : []), ...args, "--no-tui", "--no-onboarding", "--lean"],
      {
        stdout: { write: (text: string) => (out.push(text), true) },
        ...(lines !== undefined ? { stdin: stdin() } : {}),
        isTty: false,
        workspace: workspaceRoot,
        fetch: fetchStub,
        env,
      },
    );
    return { code, out: out.join("") };
  };
  const tui = async (args: readonly string[]) => {
    const messages: string[] = [];
    const busy: boolean[] = [];
    const handlers: TuiEventHandlers = {
      onMessage: (message) => void messages.push(message.text),
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: (status) => {
        if (status.busy !== undefined) busy.push(status.busy);
      },
      onApproval: () => {},
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {},
    };
    const controller = createLiveTuiController({
      io: { memory: new InMemoryMemoryStore(), workspace: workspaceRoot, fetch: fetchStub, env },
      args: [...args, "--no-society-auto", "--lean"],
      workspaceRoot,
    });
    controllers.push(controller);
    await controller.start(handlers);
    const settled = () => busy.includes(true) && busy.at(-1) === false;
    return { controller, said: () => messages.join("\n"), settled };
  };
  const setup = async () => {
    const out: string[] = [];
    const write = (text: string) => (out.push(text), true);
    const answers = ["ollama", ""];
    const code = await setupCommand([], {
      stdout: { write },
      stderr: { write },
      isTty: true,
      prompt: async () => answers.shift() ?? "",
      fetch: fetchStub,
      env,
      workspaceRoot,
    } as Parameters<typeof setupCommand>[1]);
    return { code, out: out.join(""), saved: existsSync(path.join(home, "config.json")) };
  };
  const project = (): unknown =>
    existsSync(configFile) ? JSON.parse(readFileSync(configFile, "utf8")) : undefined;
  /** What the administrator's file says from now on. */
  const setPolicy = (next: object | string) =>
    writeFileSync(policyFile, typeof next === "string" ? next : JSON.stringify(next));
  return { env, root, workspaceRoot, sent, down, line, tui, setup, project, setPolicy };
}

describe("provider-wide model rules", () => {
  for (const model of [SLASH_MODEL, "plain-model"]) {
    for (const rule of [
      "together/*",
      "together:*",
      `together/${model}`,
      `together:${model}`,
      "Together/*",
    ]) {
      it(`${rule} covers ${model} on together, and only there`, () => {
        expect(checkManagedModelPolicy(deny(rule), model, "together").allowed).toBe(false);
        expect(checkManagedModelPolicy(allow(rule), model, "together").allowed).toBe(true);
        expect(checkManagedModelPolicy(deny(rule), model, "corp").allowed).toBe(true);
        expect(checkManagedModelPolicy(allow(rule), model, "corp").allowed).toBe(false);
      });
    }
  }

  it("keeps matching a slash id by its own prefix, and never by part of a provider name", () => {
    expect(
      checkManagedModelPolicy(deny("openai:gpt-5-mini"), "openai/gpt-5-mini", "gateway").allowed,
    ).toBe(false);
    expect(
      checkManagedModelPolicy(deny("openai/*"), "openai/gpt-5-mini", "openrouter").allowed,
    ).toBe(false);
    expect(checkManagedModelPolicy(deny("together/*"), SLASH_MODEL, "together-eu").allowed).toBe(
      true,
    );
    expect(checkManagedModelPolicy(deny("meta-llama"), SLASH_MODEL, "together").allowed).toBe(true);
  });

  it("drops only the provider's own name from an id", () => {
    expect(
      checkManagedModelPolicy(deny("meta-llama/*"), `together/${SLASH_MODEL}`, "together").allowed,
    ).toBe(false);
    expect(checkManagedModelPolicy(deny("gpt-5"), "together:gpt-5", "together").allowed).toBe(
      false,
    );
    expect(checkManagedModelPolicy(deny("gpt-5"), "openai/gpt-5", "openrouter").allowed).toBe(true);
    // Colon and slash separators are treated equivalently across vendor and router model ids.
    expect(
      checkManagedModelPolicy(deny("anthropic/*"), "anthropic:claude-opus-5-5", "openai").allowed,
    ).toBe(false);
    expect(
      checkManagedModelPolicy(deny("anthropic/*"), "anthropic:claude-opus-5-5", "openrouter")
        .allowed,
    ).toBe(false);
    expect(
      checkManagedModelPolicy(
        deny("openrouter/anthropic/*"),
        "anthropic:claude-opus-5-5",
        "openrouter",
      ).allowed,
    ).toBe(false);
    expect(
      checkManagedModelPolicy(deny("anthropic/*"), "anthropic:claude-opus-5-5", "together").allowed,
    ).toBe(false);
    // Allowlists keep exact separator forms, and local servers treat colons as model tags.
    expect(checkManagedModelPolicy(allow("mistral/*"), "mistral:7b", "ollama").allowed).toBe(false);
    expect(checkManagedModelPolicy(allow("mistral/*"), "mistral:7b", "lmstudio").allowed).toBe(
      false,
    );
    expect(
      checkManagedModelPolicy(allow("anthropic/*"), "anthropic:claude-opus-5-5", "openai").allowed,
    ).toBe(false);
    expect(checkManagedModelPolicy(deny("mistral/*"), "mistral:7b", "ollama").allowed).toBe(true);
    expect(checkManagedModelPolicy(deny("mistral/*"), "mistral:7b", "lmstudio").allowed).toBe(true);
  });

  it("refuses every model while the managed settings file cannot be read", () => {
    const { env } = world("{ not json");
    expect(checkCurrentModelPolicy(env, "corp-default", "corp").allowed).toBe(false);
  });
});

describe("chat startup names the provider the session sends to", () => {
  const launches: [string, readonly string[], object | undefined, string, string][] = [
    [
      "--backend together",
      ["--backend", "together"],
      undefined,
      "together",
      `api.together.xyz|${SLASH_MODEL}`,
    ],
    [
      "a --model together/... route",
      ["--model", `together/${SLASH_MODEL}`],
      undefined,
      "together",
      `api.together.xyz|${SLASH_MODEL}`,
    ],
    [
      "a saved custom provider",
      [],
      { backend: "corp", model: "corp-default" },
      "corp",
      "corp.test|corp-default",
    ],
    [
      "--model over a saved backend",
      ["--model", SLASH_MODEL],
      { backend: "together" },
      "together",
      `api.together.xyz|${SLASH_MODEL}`,
    ],
  ];
  for (const [name, args, saved, provider, request] of launches) {
    it(`${name}: refused by a denylist, sent under an allowlist`, async () => {
      const denied = world(deny(`${provider}/*`), {}, saved);
      const refused = await denied.line(args);
      expect(refused.code).toBe(2);
      expect(refused.out).toContain("Blocked by managed settings");
      expect(denied.sent).toEqual([]);

      const allowed = world(allow(`${provider}/*`), {}, saved);
      expect((await allowed.line(args)).code).toBe(0);
      expect(new Set(allowed.sent)).toEqual(new Set([request]));

      const elsewhere = world(allow("anthropic/*"), {}, saved);
      expect((await elsewhere.line(args)).code).toBe(2);
      expect(elsewhere.sent).toEqual([]);
    }, 60_000);
  }

  it("a --model together/... route follows a rule for the bare model id", async () => {
    const args = ["--model", `together/${SLASH_MODEL}`];
    for (const rule of ["meta-llama/*", SLASH_MODEL, "together:meta-llama/*"]) {
      const denied = world(deny(rule));
      expect((await denied.line(args)).code, rule).toBe(2);
      expect((await denied.tui(args)).said(), rule).toContain("Blocked by managed settings");
      expect(denied.sent).toEqual([]);
      const allowed = world(allow(rule));
      expect((await allowed.line(args)).code, rule).toBe(0);
      expect(new Set(allowed.sent)).toEqual(new Set([`api.together.xyz|${SLASH_MODEL}`]));
    }
  }, 60_000);

  it("a provider nickname in --model is checked as the provider it means", async () => {
    const chat = world(deny("together/meta-llama/*"));
    expect((await chat.line(["--model", `togetherai/${SLASH_MODEL}`])).code).toBe(2);
    expect(chat.sent).toEqual([]);
  }, 60_000);

  it("--backend bedrock follows a rule for the provider and for the model id", async () => {
    const id = "amazon.nova-lite-v1:0";
    const args = ["--backend", "bedrock", "--model", id];
    const aws = { AWS_BEARER_TOKEN_BEDROCK: "bedrock-stub", AWS_REGION: "us-east-1" };
    for (const rule of ["bedrock/*", "bedrock:amazon.*", id]) {
      const denied = world(deny(rule), aws);
      expect((await denied.line(args)).code, rule).toBe(2);
      expect((await denied.tui(args)).said(), rule).toContain("Blocked by managed settings");
      expect(denied.sent, rule).toEqual([]);
      const allowed = world(allow(rule), aws);
      await allowed.line([...args, "--max-retries", "0"]);
      expect(allowed.sent[0], rule).toContain("bedrock-runtime.us-east-1.amazonaws.com|");
    }
    const elsewhere = world(allow("anthropic/*"), aws, { backend: "bedrock", model: id });
    expect((await elsewhere.line([])).code).toBe(2);
    expect(elsewhere.sent).toEqual([]);
  }, 60_000);

  it("--model auto starts on no model of a denied provider", async () => {
    const chat = world(deny("together/*"));
    expect((await chat.line(["--model", "auto"])).code).toBe(2);
    expect(chat.sent).toEqual([]);
  }, 60_000);

  it("the full-screen chat checks a saved custom provider too", async () => {
    const saved = { backend: "corp", model: "corp-default" };
    const denied = await world(deny("corp/*"), {}, saved).tui([]);
    expect(denied.said()).toContain("Blocked by managed settings");
    const allowed = await world(allow("corp/*"), {}, saved).tui([]);
    expect(allowed.said()).not.toContain("Blocked by managed settings");
  }, 60_000);

  it("knows a provider that was picked because of the environment", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const chat = world(deny("vertex/*"));
    const keyFile = path.join(chat.root, "service-account.json");
    writeFileSync(
      keyFile,
      JSON.stringify({
        client_email: "stub@project-a.iam.gserviceaccount.com",
        private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
        project_id: "project-a",
      }),
    );
    const routes = [
      ["vertex/*", [], { GOOGLE_APPLICATION_CREDENTIALS: keyFile }],
      [
        "xai/*",
        ["--model", "grok/grok-4"],
        { AGENTCC_API_KEY: "sk-agentcc-test-fixture-12345678" },
      ],
      [
        "gateway/*",
        ["--model", "futureagi:openai/gpt-5-mini"],
        { AGENTCC_API_KEY: "sk-agentcc-test-fixture-12345678" },
      ],
      [
        "gateway/*",
        [],
        {
          OMEGA_CHAT_LIVE: "1",
          OMEGA_MODEL_BASE_URL: "https://gw.test/v1",
          OMEGA_MODEL_API_KEY: "gateway-stub",
        },
      ],
    ] as const;
    for (const [rule, args, extra] of routes) {
      const env = { ...chat.env, ...extra };
      const startup = await resolveChatStartupRuntime([...args], {
        env,
        workspace: chat.workspaceRoot,
      });
      if (!startup.ok)
        throw new Error(
          `startup failed for ${args.join(" ")}: ${JSON.stringify(startup).slice(0, 600)}`,
        );
      const input = {
        args,
        workspaceRoot: chat.workspaceRoot,
        env,
        resolvedModel: startup.runtime.model,
        started: startup.runtime,
      };
      writeFileSync(path.join(chat.root, "managed-settings.json"), JSON.stringify(deny(rule)));
      expect(evaluateChatManagedLaunchPolicy(input), `${rule} ${args.join(" ")}`).toMatchObject({
        ok: false,
      });
      writeFileSync(path.join(chat.root, "managed-settings.json"), JSON.stringify(allow(rule)));
      expect(evaluateChatManagedLaunchPolicy(input), `${rule} ${args.join(" ")}`).toMatchObject({
        ok: true,
      });
    }
  }, 60_000);

  it("decides before startup whatever a saved backend cannot change", () => {
    const early = (policy: object, args: readonly string[]) => {
      const { env, workspaceRoot } = world(policy);
      return evaluateChatManagedLaunchPolicy({ args, workspaceRoot, env, preflightOnly: true }).ok;
    };
    expect(early(allow("together/*"), ["--model", SLASH_MODEL])).toBe(true);
    expect(early(allow("together/*"), ["--backend", "corp", "--model", SLASH_MODEL])).toBe(false);
    expect(early(allow("claude-*"), ["--model", "gpt-5"])).toBe(false);
    expect(
      early({ models: { allowlist: ["together/*"], denylist: [SLASH_MODEL] } }, [
        "--model",
        SLASH_MODEL,
      ]),
    ).toBe(false);
  });
});

describe("a model other than the one the chat started on", () => {
  it("auto model keeps the current model when its pick is denied", async () => {
    const prompt =
      "fix the race condition in the scheduler, refactor the module and prove it with tests";
    const keys = { GROQ_API_KEY: "groq-stub", DEEPSEEK_API_KEY: "deepseek-stub" };
    const free = world({}, keys);
    await free.line(["--model", "auto"], undefined, prompt);
    const pick = free.sent.at(-1)!;
    expect(pick).toContain("api.deepseek.com|"); // the turn moved away from the model the chat started on

    const chat = world(deny("deepseek/*"), keys);
    const turn = await chat.line(["--model", "auto"], undefined, prompt);
    expect(turn.code).toBe(0);
    expect(turn.out).toContain("(kept ");
    expect(chat.sent.length).toBeGreaterThan(0);
    expect(chat.sent.filter((request) => request.startsWith("api.deepseek.com"))).toEqual([]);
  }, 60_000);

  it("the second model of a one-shot run is not called when the policy refuses it", async () => {
    const second = {
      OMEGA_FUSION_MODEL: "side-model",
      OMEGA_FUSION_BASE_URL: "https://side.test/v1",
      OMEGA_FUSION_API_KEY: "side-stub",
    };
    const free = world({}, second);
    await free.line(["--backend", "corp"]);
    expect(free.sent).toContain("side.test|side-model");
    for (const policy of [deny("side-model"), allow("corp/*")]) {
      const chat = world(policy, second);
      const run = await chat.line(["--backend", "corp"]);
      expect(run.code).toBe(0);
      expect(run.out).toContain("STUB"); // the first model's answer stands
      expect(run.out).toMatch(
        /error=Model "side-model" is (blocked|not permitted) by managed policy/u,
      );
      expect(new Set(chat.sent)).toEqual(new Set(["corp.test|corp-default"]));
    }
  }, 60_000);

  it("/model on a custom provider follows a rule for that provider", async () => {
    const chat = world(allow("corp/*"));
    const { controller, said } = await chat.tui(["--backend", "corp"]);
    controller.dispatchSlash!("/model corp-other");
    await vi.waitFor(() => expect(said()).toMatch(/status\s*: switched/u), { timeout: 10_000 });
  }, 60_000);
});

describe("choosing a provider saves nothing the policy refuses", () => {
  for (const [name, policy] of [
    ["denied", deny("together/*")],
    ["not on the allowlist", allow("corp/*")],
  ] as const) {
    it(`/getstarted use, line mode: ${name}`, async () => {
      const chat = world(policy);
      const typed = await chat.line(
        ["--backend", "corp"],
        ["/getstarted use together", "/getstarted use together --json", "/exit"],
      );
      expect(typed.out).toContain("Together AI was not selected.");
      expect(typed.out).toContain('"status":"blocked-by-policy"');
      expect(typed.out).not.toMatch(/ready to use|provider-set/u);
      expect(chat.project()).toBeUndefined();
    }, 60_000);

    it(`/getstarted use, full-screen chat: ${name}`, async () => {
      const chat = world(policy);
      const { controller, said } = await chat.tui(["--backend", "corp"]);
      controller.dispatchSlash!("/getstarted use together");
      await vi.waitFor(() => expect(said()).toContain("Together AI was not selected."), {
        timeout: 10_000,
      });
      expect(said()).not.toContain("ready to use");
      expect(chat.project()).toBeUndefined();
    }, 60_000);
  }

  it("/getstarted use still saves an allowed provider", async () => {
    const chat = world(allow("corp/*", "together/*"));
    const typed = await chat.line(["--backend", "corp"], ["/getstarted use together", "/exit"]);
    expect(typed.out).toContain("ready to use");
    expect(chat.project()).toMatchObject({ backend: "together", model: SLASH_MODEL });
  }, 60_000);

  it("/getstarted use claude-code answers to rules for Anthropic", async () => {
    const chat = world(deny("anthropic/*"));
    const typed = await chat.line(["--backend", "corp"], ["/getstarted use claude-code", "/exit"]);
    expect(typed.out).toContain("was not selected.");
    expect(chat.project()).toBeUndefined();
  }, 60_000);

  it("omega setup refuses a local server's model, and saves it when it is allowed", async () => {
    for (const policy of [deny("ollama/*"), allow("corp/*"), "{ not json"]) {
      const refused = await world(policy, { TOGETHER_API_KEY: "" }).setup();
      expect(refused).toMatchObject({ code: 1, saved: false });
      expect(refused.out).toMatch(/managed (policy|settings).*Nothing saved\./u);
      forgetLocalServerProbes();
    }
    expect(await world(allow("ollama/*"), { TOGETHER_API_KEY: "" }).setup()).toMatchObject({
      code: 0,
      saved: true,
    });
  }, 60_000);

  it("omega setup refuses unreadable managed settings and never reports Ready", async () => {
    const w = world("{ not json");
    const runSetup = async (args: readonly string[], isTty = false) => {
      const out: string[] = [];
      const write = (text: string) => {
        out.push(text);
        return true;
      };
      const code = await setupCommand(args, {
        stdout: { write },
        stderr: { write },
        isTty,
        env: w.env,
        workspaceRoot: w.workspaceRoot,
      } as Parameters<typeof setupCommand>[1]);
      return { code, out: out.join("") };
    };
    const text = await runSetup([], false);
    expect(text.code).toBe(1);
    expect(text.out).toMatch(/Managed settings failed closed/u);
    expect(text.out).not.toMatch(/✓ Ready|Ready\. Model:/u);

    const json = await runSetup(["--json"], false);
    expect(json.code).toBe(1);
    const parsed = JSON.parse(json.out) as {
      setupOnboarding: { status: string; managedPolicy?: { reason: string } };
    };
    expect(parsed.setupOnboarding.status).toBe("policy-blocked");
    expect(parsed.setupOnboarding.managedPolicy?.reason).toMatch(/Managed settings failed closed/u);

    const headless = await runSetup(
      [
        "--answers",
        JSON.stringify({ backend: "together", model: SLASH_MODEL }),
        "--dry-run",
        "--check",
      ],
      false,
    );
    expect(headless.code).toBe(1);
    expect(headless.out).toMatch(/Managed settings failed closed/u);
  }, 60_000);

  it("omega setup refuses policy-blocked detected, interactive, and headless backends", async () => {
    const w = world(deny("together/*"));
    const runSetup = async (args: readonly string[], answers: string[] = [], isTty = false) => {
      const out: string[] = [];
      const write = (text: string) => {
        out.push(text);
        return true;
      };
      const code = await setupCommand(args, {
        stdout: { write },
        stderr: { write },
        isTty,
        ...(isTty ? { prompt: async () => answers.shift() ?? "" } : {}),
        env: w.env,
        workspaceRoot: w.workspaceRoot,
      } as Parameters<typeof setupCommand>[1]);
      return { code, out: out.join("") };
    };

    // Detected TOGETHER_API_KEY must NOT be reported Ready when together/* is denied.
    const detected = await runSetup([], [], false);
    expect(detected.code).toBe(1);
    expect(detected.out).toMatch(/Blocked by managed policy/u);
    expect(detected.out).not.toMatch(/✓ Ready|Ready\. Model:/u);

    const detectedJson = await runSetup(["--json"], [], false);
    expect(detectedJson.code).toBe(1);
    const parsed = JSON.parse(detectedJson.out) as {
      setupOnboarding: { status: string; credentials: { readyBackends: unknown[] } };
    };
    expect(parsed.setupOnboarding.status).toBe("policy-blocked");
    expect(parsed.setupOnboarding.credentials.readyBackends).toEqual([]);

    // Interactive API-key setup refuses a denied vendor before asking for a key.
    const wNoKey = world(deny("together/*"), { TOGETHER_API_KEY: "" });
    const interactiveOut: string[] = [];
    const write = (text: string) => {
      interactiveOut.push(text);
      return true;
    };
    const interactiveAnswers = ["together"];
    const interactiveCode = await setupCommand([], {
      stdout: { write },
      stderr: { write },
      isTty: true,
      prompt: async () => interactiveAnswers.shift() ?? "",
      env: wNoKey.env,
      workspaceRoot: wNoKey.workspaceRoot,
    } as Parameters<typeof setupCommand>[1]);
    expect(interactiveCode).toBe(1);
    expect(interactiveOut.join("")).toMatch(/managed policy.*Nothing saved\./u);

    // Headless --apply --check --yes refuses a denied model and writes nothing.
    const headless = await runSetup(
      [
        "--answers",
        JSON.stringify({ backend: "together", model: SLASH_MODEL }),
        "--apply",
        "--check",
        "--yes",
      ],
      [],
      false,
    );
    expect(headless.code).toBe(1);
    expect(headless.out).toMatch(/managed policy/u);
    expect(w.project()).toBeUndefined();
  }, 60_000);

  it("omega setup --answers enforces managed policy for --dry-run --live, provider aliases, and model shorthands", async () => {
    const cases: readonly {
      readonly name: string;
      readonly policy: object;
      readonly extraEnv?: Record<string, string>;
      readonly args: readonly string[];
    }[] = [
      {
        name: "--dry-run --live on denied vendor",
        policy: deny("together/*"),
        args: ["--answers", JSON.stringify({ backend: "together" }), "--dry-run", "--live"],
      },
      {
        name: "provider alias togetherai",
        policy: deny("together/*"),
        args: [
          "--answers",
          JSON.stringify({ backend: "togetherai" }),
          "--apply",
          "--check",
          "--live",
          "--yes",
        ],
      },
      {
        name: "provider alias gemini",
        policy: deny("google/*"),
        extraEnv: { GEMINI_API_KEY: "gemini-stub" },
        args: [
          "--answers",
          JSON.stringify({ backend: "gemini" }),
          "--apply",
          "--check",
          "--live",
          "--yes",
        ],
      },
      {
        name: "model shorthand opus denied by canonical id",
        policy: deny("claude-opus-5-5"),
        extraEnv: { ANTHROPIC_API_KEY: "anthropic-stub" },
        args: [
          "--answers",
          JSON.stringify({ backend: "anthropic", model: "opus" }),
          "--apply",
          "--check",
          "--live",
          "--yes",
        ],
      },
    ];

    for (const tc of cases) {
      const w = world(tc.policy, tc.extraEnv ?? {});
      const out: string[] = [];
      const write = (text: string) => {
        out.push(text);
        return true;
      };
      const code = await setupCommand(tc.args, {
        stdout: { write },
        stderr: { write },
        isTty: false,
        fetch: globalThis.fetch,
        env: w.env,
        workspaceRoot: w.workspaceRoot,
      } as Parameters<typeof setupCommand>[1]);
      expect(code, `${tc.name}: ${out.join("")}`).toBe(1);
      expect(out.join(""), tc.name).toMatch(/managed policy/iu);
      expect(w.sent, tc.name).toEqual([]);
      expect(w.project(), tc.name).toBeUndefined();
    }
  }, 60_000);

  it("omega setup saves the checked OMEGA_*_MODEL and refuses denied model shorthands in env", async () => {
    // Interactive API-key setup checks OMEGA_TOGETHER_MODEL=allowed-model and must save that exact model.
    const wAllowed = world(allow("together/allowed-model"), {
      TOGETHER_API_KEY: "",
      OMEGA_TOGETHER_MODEL: "allowed-model",
    });
    const interactiveOut: string[] = [];
    const writeAllowed = (text: string) => {
      interactiveOut.push(text);
      return true;
    };
    const prompts = ["together", "together-stub-key"];
    const interactiveCode = await setupCommand([], {
      stdout: { write: writeAllowed },
      stderr: { write: writeAllowed },
      isTty: true,
      prompt: async () => prompts.shift() ?? "",
      fetch: globalThis.fetch,
      env: wAllowed.env,
      workspaceRoot: wAllowed.workspaceRoot,
    } as Parameters<typeof setupCommand>[1]);
    expect(interactiveCode, interactiveOut.join("")).toBe(0);
    expect(interactiveOut.join("")).toContain("Ready. Model: allowed-model");
    const savedConfig = JSON.parse(
      readFileSync(path.join(wAllowed.env.OMEGA_HOME!, "config.json"), "utf8"),
    ) as { backend?: string; model?: string };
    expect(savedConfig.backend).toBe("together");
    expect(savedConfig.model).toBe("allowed-model");

    // Detected ANTHROPIC_API_KEY with OMEGA_ANTHROPIC_MODEL=opus must be refused when claude-opus-5-5 is denied.
    const wShorthand = world(deny("claude-opus-5-5"), {
      TOGETHER_API_KEY: "",
      ANTHROPIC_API_KEY: "anthropic-stub-key",
      OMEGA_ANTHROPIC_MODEL: "opus",
    });
    const detectedOut: string[] = [];
    const writeDetected = (text: string) => {
      detectedOut.push(text);
      return true;
    };
    const detectedCode = await setupCommand([], {
      stdout: { write: writeDetected },
      stderr: { write: writeDetected },
      isTty: false,
      env: wShorthand.env,
      workspaceRoot: wShorthand.workspaceRoot,
    } as Parameters<typeof setupCommand>[1]);
    expect(detectedCode, detectedOut.join("")).toBe(1);
    expect(detectedOut.join("")).toMatch(/Blocked by managed policy/u);
    expect(detectedOut.join("")).not.toMatch(/✓ Ready|Ready\. Model:/u);
  }, 60_000);
});

describe("line-mode /model enforces managed model policy end to end", () => {
  const ALLOWED = "meta-llama/Llama-3.3-70B-Instruct-Turbo";
  const OTHER_ALLOWED = "together-allowed-other";
  const BLOCKED = "together-blocked-model";

  it("refuses denied and non-allowlisted /model targets and never calls them", async () => {
    const chat = world(allow(`together/${ALLOWED}`, `together/${OTHER_ALLOWED}`));
    const run = await chat.line(
      ["--backend", "together", "--model", ALLOWED],
      [
        `/model ${BLOCKED}`,
        `/model together/${BLOCKED}`,
        `/model together:${BLOCKED}`,
        "hello",
        `/model ${OTHER_ALLOWED}`,
        "hello again",
        "/exit",
      ],
    );
    expect(run.code).toBe(0);
    expect(run.out).toMatch(/status\s*:\s*failed/u);
    expect(run.out).toMatch(/not permitted by managed policy/u);
    expect(chat.sent.filter((r) => r.includes(BLOCKED))).toEqual([]);
    expect(chat.sent).toContain(`api.together.xyz|${ALLOWED}`);
    expect(chat.sent).toContain(`api.together.xyz|${OTHER_ALLOWED}`);
  }, 60_000);

  it("refuses line-mode /model when managed settings become unreadable mid-session", async () => {
    const chat = world(allow("together/*"));
    const policyFile = path.join(chat.root, "managed-settings.json");
    const out: string[] = [];
    async function* stdin() {
      writeFileSync(policyFile, "{ not json");
      yield `/model ${OTHER_ALLOWED}`;
      yield "still allowed?";
      yield "/exit";
    }
    const code = await chatCommand(
      ["--backend", "together", "--model", ALLOWED, "--no-tui", "--no-onboarding", "--lean"],
      {
        stdout: {
          write: (text: string) => {
            out.push(text);
            return true;
          },
        },
        stdin: stdin(),
        isTty: false,
        workspace: chat.workspaceRoot,
        fetch: globalThis.fetch,
        env: chat.env,
      },
    );
    expect(code).toBe(0);
    expect(out.join("")).toMatch(/managed settings failed closed/u);
    expect(chat.sent.filter((r) => r.includes(OTHER_ALLOWED))).toEqual([]);
    expect(chat.sent).toContain(`api.together.xyz|${ALLOWED}`);
  }, 60_000);
});

describe("provider-switch refusals name the managed policy", () => {
  it("TUI switchModel names the policy even when the target provider is unconfigured or settings fail closed", async () => {
    const chat = world(deny("openai/*"));
    const { controller } = await chat.tui(["--backend", "corp"]);
    await expect(controller.switchModel?.("openai")).resolves.toMatchObject({
      ok: false,
      reason: expect.stringMatching(/managed policy/i),
    });
    writeFileSync(path.join(chat.root, "managed-settings.json"), "{ not json");
    await expect(controller.switchModel?.("openai")).resolves.toMatchObject({
      ok: false,
      reason: expect.stringMatching(/managed settings failed closed/i),
    });
    await expect(controller.completeOnboarding?.("openai")).resolves.toMatchObject({
      ok: false,
      reason: expect.stringMatching(/managed settings failed closed/i),
    });
  }, 60_000);

  it("omega auth switch refuses policy-blocked providers and unreadable settings, naming the policy", async () => {
    for (const [policy, pattern] of [
      [deny("openai/*"), /managed policy/i],
      ["{ not json", /managed settings failed closed/i],
    ] as const) {
      const w = world(policy);
      const out: string[] = [];
      const err: string[] = [];
      const code = await multiProviderAuthCommand(["switch", "openai"], {
        stdout: {
          write: (t: string) => {
            out.push(t);
            return true;
          },
        },
        stderr: {
          write: (t: string) => {
            err.push(t);
            return true;
          },
        },
        env: w.env,
      });
      expect(code).toBe(2);
      expect(err.join("")).toMatch(pattern);
      expect(out.join("")).not.toContain("Active provider switched");
    }
  }, 60_000);

  it("omega auth switch permits allowed login methods and non-default allowlisted providers", async () => {
    const seedKeyring = (
      env: NodeJS.ProcessEnv,
      gatewayAuthMethod: "oauth_device" | "api_key" = "oauth_device",
    ) => {
      const now = "2026-10-01T00:00:00.000Z";
      writeFileSync(
        path.join(env.OMEGA_HOME!, "auth.json"),
        JSON.stringify({
          schemaVersion: 2,
          activeProvider: "anthropic",
          providers: {
            "future-agi": {
              provider: "future-agi",
              label: "Future AGI Gateway",
              authMethod: gatewayAuthMethod,
              accessToken: "stub-gateway-token",
              connectedAt: now,
              updatedAt: now,
            },
            openai: {
              provider: "openai",
              label: "OpenAI",
              authMethod: "api_key",
              accessToken: "stub-openai-token",
              connectedAt: now,
              updatedAt: now,
            },
            anthropic: {
              provider: "anthropic",
              label: "Anthropic",
              authMethod: "api_key",
              accessToken: "stub-anthropic-token",
              connectedAt: now,
              updatedAt: now,
            },
            google: {
              provider: "google",
              label: "Google",
              authMethod: "oauth_pkce",
              accessToken: "stub-google-token",
              connectedAt: now,
              updatedAt: now,
            },
            openrouter: {
              provider: "openrouter",
              label: "OpenRouter",
              authMethod: "api_key",
              accessToken: "stub-openrouter-token",
              connectedAt: now,
              updatedAt: now,
            },
            "github-copilot": {
              provider: "github-copilot",
              label: "GitHub Copilot",
              authMethod: "oauth_device",
              accessToken: "stub-copilot-token",
              connectedAt: now,
              updatedAt: now,
            },
          },
        }),
        { mode: 0o600 },
      );
    };

    const runSwitch = async (env: NodeJS.ProcessEnv, args: readonly string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await multiProviderAuthCommand(["switch", ...args], {
        stdout: { write: (t: string) => (out.push(t), true) },
        stderr: { write: (t: string) => (err.push(t), true) },
        env,
      });
      return { code, out: out.join(""), err: err.join("") };
    };

    // 1. auth.forceLoginMethod & auth.allowedLoginMethods permit switches whose stored credential matches.
    const wForce = world({ auth: { forceLoginMethod: "api-key" } }, { TOGETHER_API_KEY: "" });
    seedKeyring(wForce.env);
    expect(checkManagedProviderSwitchPolicy("openai", wForce.env)).toBeUndefined();
    const forceOk = await runSwitch(wForce.env, ["openai"]);
    expect(forceOk.code, forceOk.err).toBe(0);
    expect(forceOk.out).toContain("Active provider switched to openai");
    const forceJson = await runSwitch(wForce.env, ["openai", "--json"]);
    expect(forceJson.code, forceJson.err).toBe(0);
    expect(JSON.parse(forceJson.out)).toMatchObject({ ok: true, activeProvider: "openai" });
    const forceBlocked = await runSwitch(wForce.env, ["google"]);
    expect(forceBlocked.code).toBe(2);
    expect(forceBlocked.err).toMatch(/managed policy|requires login method/iu);

    const wAllowedMethods = world(
      { auth: { allowedLoginMethods: ["api-key", "oauth-browser"] } },
      { TOGETHER_API_KEY: "" },
    );
    seedKeyring(wAllowedMethods.env);
    expect((await runSwitch(wAllowedMethods.env, ["openai"])).code).toBe(0);
    expect((await runSwitch(wAllowedMethods.env, ["google"])).code).toBe(0);
    const deviceBlocked = await runSwitch(wAllowedMethods.env, ["github-copilot"]);
    expect(deviceBlocked.code).toBe(2);
    expect(deviceBlocked.err).toMatch(/not allowed by managed policy/iu);

    // 1b. Gateway sign-in (device or api_key) satisfies forceLoginMethod/allowedLoginMethods "gateway".
    for (const gwMethod of ["oauth_device", "api_key"] as const) {
      const wGw = world({ auth: { forceLoginMethod: "gateway" } }, { TOGETHER_API_KEY: "" });
      seedKeyring(wGw.env, gwMethod);
      const gwOk = await runSwitch(wGw.env, ["future-agi"]);
      expect(gwOk.code, `${gwMethod}: ${gwOk.err}`).toBe(0);
      expect(gwOk.out).toContain("Active provider switched to future-agi");
    }
    const wGwAllowed = world(
      { auth: { allowedLoginMethods: ["gateway", "api-key"] } },
      { TOGETHER_API_KEY: "" },
    );
    seedKeyring(wGwAllowed.env, "oauth_device");
    expect((await runSwitch(wGwAllowed.env, ["future-agi"])).code).toBe(0);

    // 2. Non-default models.allowlist permits switching to a vendor that has at least one permitted model.
    const wOpenAi5 = world(allow("openai/gpt-5*"), { TOGETHER_API_KEY: "" });
    seedKeyring(wOpenAi5.env);
    const openAiOk = await runSwitch(wOpenAi5.env, ["openai"]);
    expect(openAiOk.code, openAiOk.err).toBe(0);
    expect(openAiOk.out).toContain("Active provider switched to openai");
    const anthropicBlocked = await runSwitch(wOpenAi5.env, ["anthropic"]);
    expect(anthropicBlocked.code).toBe(2);
    expect(anthropicBlocked.err).toMatch(/managed policy/iu);

    const wAnthropicScoped = world(allow("anthropic/claude-sonnet-*"), { TOGETHER_API_KEY: "" });
    seedKeyring(wAnthropicScoped.env);
    const sonnetOk = await runSwitch(wAnthropicScoped.env, ["anthropic"]);
    expect(sonnetOk.code, sonnetOk.err).toBe(0);
    expect(sonnetOk.out).toContain("Active provider switched to anthropic");
    const openAiBlocked = await runSwitch(wAnthropicScoped.env, ["openai"]);
    expect(openAiBlocked.code).toBe(2);
    expect(openAiBlocked.err).toMatch(/managed policy/iu);

    // Bare model ids and multi-vendor router ids never falsely lock out permitted providers.
    for (const [provider, rules] of [
      ["openai", ["gpt-5.6-terra"]],
      ["openai", ["gpt-5.6*"]],
      ["openai", ["gpt-4.1"]],
      ["anthropic", ["claude-opus-5"]],
      ["anthropic", ["claude-sonnet-4-5*"]],
      ["google", ["gemini-2.5-flash"]],
      ["openrouter", ["anthropic/claude-sonnet-5-5"]],
      ["github-copilot", ["gpt-5.5"]],
      ["github-copilot", ["claude-*"]],
    ] as const) {
      const wBare = world(allow(...rules), { TOGETHER_API_KEY: "" });
      seedKeyring(wBare.env);
      const res = await runSwitch(wBare.env, [provider]);
      expect(res.code, `${provider} with ${rules.join(",")}: ${res.err}`).toBe(0);
    }

    // Single-model denylist of a vendor's default still allows switching to the vendor for other models.
    const wSingleDeny = world(deny("gpt-4o"), { TOGETHER_API_KEY: "" });
    seedKeyring(wSingleDeny.env);
    expect((await runSwitch(wSingleDeny.env, ["openai"])).code).toBe(0);
  }, 60_000);

  it("omega setup preserves develop defaults when no managed policy is present and refuses saved denied claude-code models", async () => {
    // 1. Saved claude-code config with a denied model must be refused rather than printing Ready.
    const wClaudeDenied = world(
      deny("claude-sonnet-5-5"),
      { TOGETHER_API_KEY: "" },
      { backend: "claude-code", model: "claude-sonnet-5-5" },
    );
    const claudeOut: string[] = [];
    const claudeCode = await setupCommand(["--provider", "claude-code"], {
      stdout: { write: (t: string) => (claudeOut.push(t), true) },
      stderr: { write: (t: string) => (claudeOut.push(t), true) },
      isTty: false,
      env: wClaudeDenied.env,
      workspaceRoot: wClaudeDenied.workspaceRoot,
    } as Parameters<typeof setupCommand>[1]);
    expect(claudeCode, claudeOut.join("")).toBe(1);
    expect(claudeOut.join("")).toMatch(/managed policy/iu);
    expect(claudeOut.join("")).not.toMatch(/Ready\. Model:/u);

    // 2. With no managed policy, interactive setup must NOT copy a project model into user config.json.
    const wNoPolicy = world(
      {},
      { TOGETHER_API_KEY: "" },
      { backend: "together", model: "other-model" },
    );
    setManagedSettingsSystemPathForTests(
      path.join(wNoPolicy.root, "missing-managed-settings.json"),
    );
    const keyOut: string[] = [];
    const keyPrompts = ["together", "together-stub-key"];
    const keyCode = await setupCommand([], {
      stdout: { write: (t: string) => (keyOut.push(t), true) },
      stderr: { write: (t: string) => (keyOut.push(t), true) },
      isTty: true,
      prompt: async () => keyPrompts.shift() ?? "",
      fetch: globalThis.fetch,
      env: wNoPolicy.env,
      workspaceRoot: wNoPolicy.workspaceRoot,
    } as Parameters<typeof setupCommand>[1]);
    expect(keyCode, keyOut.join("")).toBe(0);
    const userCfg = JSON.parse(
      readFileSync(path.join(wNoPolicy.env.OMEGA_HOME!, "config.json"), "utf8"),
    ) as { backend?: string; model?: string };
    expect(userCfg.backend).toBe("together");
    expect(userCfg.model).toBe(SLASH_MODEL);

    // 3. With no managed policy, headless --answers preserves typed aliases/shorthands and OMEGA_ANTHROPIC_MODEL=opus prints Ready. Model: opus.
    const wAnswers = world(
      {},
      { TOGETHER_API_KEY: "", ANTHROPIC_API_KEY: "anthropic-stub", OMEGA_ANTHROPIC_MODEL: "opus" },
    );
    setManagedSettingsSystemPathForTests(path.join(wAnswers.root, "missing-managed-settings.json"));
    const ansOut: string[] = [];
    const ansCode = await setupCommand(
      [
        "--answers",
        JSON.stringify({ backend: "anthropic", model: "opus" }),
        "--apply",
        "--check",
        "--yes",
      ],
      {
        stdout: { write: (t: string) => (ansOut.push(t), true) },
        stderr: { write: (t: string) => (ansOut.push(t), true) },
        isTty: false,
        env: wAnswers.env,
        workspaceRoot: wAnswers.workspaceRoot,
      } as Parameters<typeof setupCommand>[1],
    );
    expect(ansCode, ansOut.join("")).toBe(0);
    expect(wAnswers.project()).toMatchObject({ backend: "anthropic", model: "opus" });

    const readyOut: string[] = [];
    const readyCode = await setupCommand([], {
      stdout: { write: (t: string) => (readyOut.push(t), true) },
      stderr: { write: (t: string) => (readyOut.push(t), true) },
      isTty: false,
      env: wAnswers.env,
      workspaceRoot: wAnswers.workspaceRoot,
    } as Parameters<typeof setupCommand>[1]);
    expect(readyCode, readyOut.join("")).toBe(0);
    expect(readyOut.join("")).toContain("Ready. Model: opus");

    // 4. With no managed policy, plain setup with saved Claude Code shorthand preserves its text.
    const wClaudeNoPolicy = world(
      {},
      { TOGETHER_API_KEY: "" },
      { backend: "claude-code", model: "sonnet" },
    );
    setManagedSettingsSystemPathForTests(
      path.join(wClaudeNoPolicy.root, "missing-managed-settings.json"),
    );
    const claudeReadyOut: string[] = [];
    const claudeReadyCode = await setupCommand([], {
      stdout: { write: (t: string) => (claudeReadyOut.push(t), true) },
      stderr: { write: (t: string) => (claudeReadyOut.push(t), true) },
      isTty: false,
      locateClaudeCode: () => ({ ok: true, path: "/usr/local/bin/claude" }),
      env: wClaudeNoPolicy.env,
      workspaceRoot: wClaudeNoPolicy.workspaceRoot,
    } as Parameters<typeof setupCommand>[1]);
    expect(claudeReadyCode, claudeReadyOut.join("")).toBe(0);
    expect(claudeReadyOut.join("")).toContain("Ready. Model: sonnet");

    // 5. When Enter offers OAuth sign-in (openai), a policy permitting OAuth's default (gpt-5.6-terra)
    //    must still show the key/Enter prompt instead of refusing gpt-4o up front, while pasting an
    //    API key at that prompt is refused before verification or storage.
    for (const policy of [allow("openai/gpt-5*"), deny("gpt-4o")] as const) {
      const wEnter = world(policy, { TOGETHER_API_KEY: "" });
      const seenPrompts: string[] = [];
      const enterOut: string[] = [];
      const pasteAnswers = ["openai", "openai-stub-key"];
      const pasteCode = await setupCommand([], {
        stdout: { write: (t: string) => (enterOut.push(t), true) },
        stderr: { write: (t: string) => (enterOut.push(t), true) },
        isTty: true,
        prompt: async (q: string) => {
          seenPrompts.push(q);
          return pasteAnswers.shift() ?? "";
        },
        fetch: globalThis.fetch,
        env: wEnter.env,
        workspaceRoot: wEnter.workspaceRoot,
      } as Parameters<typeof setupCommand>[1]);
      expect(seenPrompts.some((q) => /press Enter for OAuth sign-in/i.test(q))).toBe(true);
      expect(pasteCode, enterOut.join("")).toBe(1);
      expect(enterOut.join("")).toMatch(/managed policy.*Nothing saved\./u);
      expect(wEnter.sent).toEqual([]);
      expect(existsSync(path.join(wEnter.env.OMEGA_HOME!, "connect.json"))).toBe(false);
    }

    // 6. Explicit OAuth setup refuses a vendor-wide denied provider before launching sign-in.
    const wOAuthDenied = world(deny("openai/*"), { TOGETHER_API_KEY: "" });
    const oauthOut: string[] = [];
    let openedBrowser = false;
    const oauthCode = await setupCommand(["--provider", "openai", "--oauth"], {
      stdout: { write: (t: string) => (oauthOut.push(t), true) },
      stderr: { write: (t: string) => (oauthOut.push(t), true) },
      isTty: true,
      prompt: async () => "",
      openBrowser: () => {
        openedBrowser = true;
      },
      env: wOAuthDenied.env,
      workspaceRoot: wOAuthDenied.workspaceRoot,
    } as Parameters<typeof setupCommand>[1]);
    expect(oauthCode, oauthOut.join("")).toBe(1);
    expect(oauthOut.join("")).toMatch(/managed policy.*Nothing saved\./u);
    expect(openedBrowser).toBe(false);
  }, 60_000);
});

describe("each way to a model reads the policy at that moment", () => {
  const OTHER = "corp.test|corp-other";
  const blocked = /managed policy|managed settings failed closed/iu;
  const cases: [string, object | string][] = [
    ["a denied model", deny("corp-other", "other-model", "openrouter/*", "ollama/*")],
    ["every model while the settings cannot be read", "{ not json"],
  ];

  it.each(cases)(
    "/model in the full-screen chat refuses %s",
    async (_name, policy) => {
      const chat = world({});
      const { controller, said } = await chat.tui(["--backend", "corp"]);
      chat.setPolicy(policy);
      controller.dispatchSlash!("/model corp-other");
      await vi.waitFor(() => expect(said()).toMatch(blocked), { timeout: 10_000 });
      expect(said()).not.toMatch(/status\s*: switched/u);
      expect(chat.sent).not.toContain(OTHER);
    },
    60_000,
  );

  const lineSwitch = async (backend: string, target: string, policy?: object | string) => {
    const chat = world({});
    function* typed() {
      yield "hello";
      if (policy !== undefined) chat.setPolicy(policy);
      yield `/model ${target}`;
      yield "hello again";
    }
    const { out } = await chat.line(["--backend", backend], typed());
    return { out, models: chat.sent.map((call) => call.slice(call.indexOf("|") + 1)) };
  };

  it("/model in line mode switches when the policy allows it", async () => {
    const { out, models } = await lineSwitch("together", "other-model");
    expect(models, out).toContain("other-model");
  }, 60_000);

  it.each(cases)(
    "/model in line mode refuses %s",
    async (_name, policy) => {
      const { out, models } = await lineSwitch("together", "other-model", policy);
      expect(out).toMatch(blocked);
      expect(models).toContain(SLASH_MODEL);
      expect(models).not.toContain("other-model");
    },
    60_000,
  );

  it("/model in line mode never switches a custom provider, whatever the policy", async () => {
    const { out, models } = await lineSwitch("corp", "corp-other");
    expect(out).toMatch(/not-switchable/u);
    expect(models).toContain("corp-default");
    expect(models).not.toContain("corp-other");
  }, 60_000);

  it.each(cases)(
    "--model at launch refuses %s",
    async (_name, policy) => {
      const chat = world(policy);
      const { code, out } = await chat.line(["--backend", "corp", "--model", "corp-other"]);
      expect(code, out).toBe(2);
      expect(out).toMatch(blocked);
      expect(chat.sent).toEqual([]);
    },
    60_000,
  );

  it.each(cases)(
    "omega setup on a local server refuses %s and saves nothing",
    async (_name, policy) => {
      const chat = world(policy, { TOGETHER_API_KEY: "" });
      const { code, out, saved } = await chat.setup();
      expect(code, out).not.toBe(0);
      expect(out).toMatch(blocked);
      expect(saved).toBe(false);
    },
    60_000,
  );

  const failOver = async (policy?: object | string) => {
    const chat = world(
      {},
      {
        OPENROUTER_API_KEY: "openrouter-stub",
        TOGETHER_API_KEY: "",
        OLLAMA_HOST: "http://127.0.0.1:9",
      },
    );
    const { controller, said, settled } = await chat.tui([
      "--backend",
      "corp",
      "--max-retries",
      "2",
    ]);
    controller.setWorkflowMode?.("direct");
    if (policy !== undefined) chat.setPolicy(policy);
    chat.down.host = "corp.test";
    controller.submit("hello");
    await vi.waitFor(() => expect(settled(), said()).toBe(true), { timeout: 40_000 });
    return {
      said,
      sent: chat.sent,
      other: chat.sent.filter((call) => !call.startsWith("corp.test|")),
    };
  };

  it("a provider that fails hands the turn to another when the policy allows it", async () => {
    const { said, other } = await failOver();
    expect(other.join(), said()).toContain("openrouter.ai|");
    expect(said()).toContain("switched to OpenRouter");
  }, 60_000);

  it.each(cases)(
    "a provider that fails never hands the turn to %s",
    async (_name, policy) => {
      const { said, sent, other } = await failOver(policy);
      expect(sent.length, said()).toBeGreaterThan(0);
      expect(other).toEqual([]);
      expect(said()).not.toContain("switched to");
    },
    60_000,
  );
});
