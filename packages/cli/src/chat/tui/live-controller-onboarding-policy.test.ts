import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { forgetLocalServerProbes } from "../../connect/local-server-probe.js";
import { projectChatConfigPath } from "../config.js";
import { setManagedSettingsSystemPathForTests } from "../managed-settings.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

/**
 * Provider setup inside the TUI binds a model and saves it for the project, so it takes the same managed model
 * policy as `/model`. Every session here is already running on an allowed model: after a refused setup the next
 * message must still go to that model, and the project config must be byte for byte what it was before setup.
 */
const DEFAULT_MODEL = "corp-default";
const RUNNING_MODEL = "corp-allowed";
const LOCAL_MODEL = "local-stub:latest"; // what the stub Ollama has installed, not Omega's own Ollama default
const PROJECT_CONFIG = { chat: { learning: true, setup: { projectId: "project-a" } } };

const roots: string[] = [];
const controllers: ChatTuiController[] = [];
afterEach(async () => {
  setManagedSettingsSystemPathForTests(undefined);
  forgetLocalServerProbes();
  vi.unstubAllEnvs();
  for (const controller of controllers.splice(0)) {
    if (controller.shutdown !== undefined) await controller.shutdown();
    else controller.stop();
  }
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

async function runningSession(policy: string) {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-tui-setup-policy-"));
  roots.push(root);
  const workspaceRoot = path.join(root, "ws");
  const home = path.join(root, "home");
  mkdirSync(workspaceRoot);
  mkdirSync(home);
  execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
  const configFile = projectChatConfigPath(workspaceRoot);
  mkdirSync(path.dirname(configFile), { recursive: true });
  writeFileSync(configFile, JSON.stringify(PROJECT_CONFIG));
  const providersFile = path.join(root, "providers.json");
  writeFileSync(
    providersFile,
    JSON.stringify({
      providers: [
        {
          id: "corp",
          label: "Corp",
          kind: "openai-compatible",
          baseUrl: "https://corp.test/v1",
          apiKeyEnv: "CORP_KEY",
          defaultModel: DEFAULT_MODEL,
          models: [DEFAULT_MODEL, RUNNING_MODEL],
        },
      ],
    }),
  );
  const policyFile = path.join(root, "managed-settings.json");
  const setPolicy = (text: string): void => writeFileSync(policyFile, text);
  setPolicy(policy);
  setManagedSettingsSystemPathForTests(policyFile);
  vi.stubEnv("OMEGA_HOME", home);

  const models: string[] = [];
  const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === "http://ollama.test:11434/api/tags")
      return Response.json({ models: [{ name: LOCAL_MODEL }] });
    if (typeof init?.body !== "string") throw new Error(`blocked in this test: ${url}`);
    const body = JSON.parse(init.body) as { readonly model: string; readonly stream?: boolean };
    models.push(body.model);
    if (body.stream !== true)
      return Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
    const event = {
      id: "stub",
      model: body.model,
      choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
    };
    return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof fetch;

  const status: Partial<TuiStatus>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: () => {},
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (next) => status.push(next),
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  };
  const controller = createLiveTuiController({
    args: ["--backend", "corp", "--model", RUNNING_MODEL, "--no-society-auto", "--lean"],
    workspaceRoot,
    io: {
      memory: new InMemoryMemoryStore(),
      workspace: workspaceRoot,
      fetch: fetchStub,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        OMEGA_HOME: home,
        OMEGA_PROVIDERS_FILE: providersFile,
        CORP_KEY: "corp-test-key",
        OLLAMA_HOST: "http://ollama.test:11434",
        OMEGA_MODELS_DEV_REFRESH: "0",
        OMEGA_NO_UPDATE_CHECK: "1",
      } as NodeJS.ProcessEnv,
    },
  });
  controllers.push(controller);
  await controller.start(handlers);
  /** Sends one message and returns the model of every request it made. */
  const send = async (): Promise<readonly string[]> => {
    const calls = models.length;
    const frames = status.length;
    controller.submit("hello there");
    await vi.waitFor(
      () => expect(status.slice(frames).some((s) => s.settledTurn === true)).toBe(true),
      { timeout: 20_000 },
    );
    return [...new Set(models.slice(calls))];
  };
  return { controller, setPolicy, send, savedConfig: () => readFileSync(configFile, "utf8") };
}

describe("provider setup in the TUI applies the managed model policy", () => {
  const refusals: readonly {
    readonly name: string;
    readonly vendor: string;
    readonly policy: object;
    readonly reason: string;
  }[] = [
    {
      name: "a denylist naming the provider's default model",
      vendor: "corp",
      policy: { denylist: [DEFAULT_MODEL] },
      reason: `Model "${DEFAULT_MODEL}" is blocked by managed policy (models.denylist).`,
    },
    {
      name: "a denylist naming the model with its provider",
      vendor: "corp",
      policy: { denylist: [`corp/${DEFAULT_MODEL}`] },
      reason: `Model "${DEFAULT_MODEL}" is blocked by managed policy (models.denylist).`,
    },
    {
      name: "an allowlist without the provider's default model",
      vendor: "corp",
      policy: { allowlist: [RUNNING_MODEL] },
      reason: `Model "${DEFAULT_MODEL}" is not permitted by managed policy (allowed models: ${RUNNING_MODEL}).`,
    },
    {
      name: "a denylist naming the model a keyless local server has installed",
      vendor: "ollama",
      policy: { denylist: [LOCAL_MODEL] },
      reason: `Model "${LOCAL_MODEL}" is blocked by managed policy (models.denylist).`,
    },
    {
      name: "an allowlist without the model a keyless local server has installed",
      vendor: "ollama",
      policy: { allowlist: [RUNNING_MODEL] },
      reason: `Model "${LOCAL_MODEL}" is not permitted by managed policy (allowed models: ${RUNNING_MODEL}).`,
    },
  ];
  it.each(refusals)(
    "refuses $name",
    async ({ vendor, policy, reason }) => {
      const session = await runningSession(JSON.stringify({ models: policy }));
      const before = session.savedConfig();
      expect(await session.controller.completeOnboarding?.(vendor)).toEqual({ ok: false, reason });
      expect(session.savedConfig()).toBe(before);
      expect(await session.send()).toEqual([RUNNING_MODEL]);
    },
    60_000,
  );

  it("refuses the model quick setup named when only the provider's default is allowed", async () => {
    const denied = "corp-other";
    const session = await runningSession(JSON.stringify({ models: { denylist: [denied] } }));
    const before = session.savedConfig();
    expect(await session.controller.completeOnboarding?.("corp", denied)).toEqual({
      ok: false,
      reason: `Model "${denied}" is blocked by managed policy (models.denylist).`,
    });
    expect(session.savedConfig()).toBe(before);
    expect(await session.send()).toEqual([RUNNING_MODEL]);
  }, 60_000);

  it.each(["corp", "ollama"])(
    "refuses %s when the managed settings file cannot be read",
    async (vendor) => {
      const session = await runningSession("{}");
      const before = session.savedConfig();
      session.setPolicy("{ not json");
      expect(await session.controller.completeOnboarding?.(vendor)).toEqual({
        ok: false,
        reason: "Provider setup is blocked because managed settings failed closed.",
      });
      expect(session.savedConfig()).toBe(before);
      expect(await session.send()).toEqual([RUNNING_MODEL]);
    },
    60_000,
  );

  it.each([
    ["corp", DEFAULT_MODEL],
    ["ollama", LOCAL_MODEL],
  ])(
    "completes %s on a model the policy allows",
    async (vendor, model) => {
      const session = await runningSession(
        JSON.stringify({
          models: { allowlist: [RUNNING_MODEL, model], denylist: ["something-else"] },
        }),
      );
      expect(await session.controller.completeOnboarding?.(vendor)).toMatchObject({
        ok: true,
        backend: vendor,
        model,
      });
      expect(JSON.parse(session.savedConfig())).toMatchObject({
        chat: { backend: vendor, model, setup: { projectId: "project-a" } },
      });
      expect(await session.send()).toEqual([model]);
    },
    60_000,
  );
});
