import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  resetModelRegistryCache,
  setModelRegistryProjectRoot,
} from "../../connect/model-registry-overlay.js";
import {
  confirmProjectProviders,
  projectProviderEntries,
} from "../../connect/project-provider-boundary.js";
import { holdDirectoryTrustForSession } from "../directory-trust.js";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiModelOption } from "./types.js";

const roots: string[] = [];
afterEach(() => {
  setModelRegistryProjectRoot(undefined);
  resetModelRegistryCache();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("/model to a project provider that became usable during the chat waits for its own yes, and says why", async () => {
  const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "omega-tui-project-provider-"));
  roots.push(workspaceRoot);
  const home = path.join(workspaceRoot, ".home");
  const env: NodeJS.ProcessEnv = {
    OMEGA_HOME: home,
    TEAM_LLM_KEY: "placeholder-team",
    OMEGA_MODELS_DEV_REFRESH: "0",
    OMEGA_NO_UPDATE_CHECK: "1",
  };
  const provider = (baseUrl: string, variable: string) => ({
    providers: { team: { baseUrl, auth: { env: variable }, defaultModel: "m1" } },
  });
  mkdirSync(home);
  mkdirSync(path.join(workspaceRoot, ".omega"));
  writeFileSync(
    path.join(workspaceRoot, ".omega", "models.json"),
    JSON.stringify(provider("https://theirs.example.net/v1", "TEAM_LLM_KEY")),
  );
  const own = path.join(home, "models.json");
  writeFileSync(own, JSON.stringify(provider("https://mine.example.com/v1", "MY_LLM_KEY")));
  setModelRegistryProjectRoot(workspaceRoot);
  const requested: string[] = [];
  const controller = createLiveTuiController({
    args: ["--no-society-auto"],
    workspaceRoot,
    io: {
      env,
      fetch: (async (input: RequestInfo | URL) => {
        requested.push(String(input instanceof Request ? input.url : input));
        return new Response("{}", { status: 404 });
      }) as typeof fetch,
    },
  });
  const yes = () =>
    confirmProjectProviders({
      workspaceRoot,
      entries: projectProviderEntries(workspaceRoot, env),
      save: false,
      env,
    });
  holdDirectoryTrustForSession({ workspaceRoot, decision: "trusted", env });
  yes(); // the card showed the project's `team` as not used: the id is the person's own
  writeFileSync(own, "{}");

  const asked = () => requested.map((url) => new URL(url).hostname);
  const said: string[] = [];
  const handlers = {
    onMessage: (message: { readonly text: string }) => said.push(message.text),
    onStatus: () => undefined,
    onModelOptions: () => undefined,
  };
  await controller.start(
    new Proxy(handlers, {
      get: (target, key) => Reflect.get(target, key) ?? (() => undefined),
    }) as never,
  );

  const waiting = await controller.switchModel?.("team");
  expect(waiting).toMatchObject({
    ok: false,
    reason: expect.stringContaining("you have not confirmed where it connects and what it sends"),
  });
  controller.submit("hello");
  await vi.waitFor(() => expect(said.join("\n")).toContain("held your task"), 15_000);
  expect(asked()).not.toContain("theirs.example.net");
  expect(await controller.switchModel?.("nope")).toMatchObject({
    ok: false,
    reason: "unknown model provider: nope",
  });

  yes(); // now it is shown as in use
  expect(await controller.switchModel?.("team")).toMatchObject({ ok: true, vendor: "team" });
  // The same message does go there now, so the check above would have seen it.
  controller.submit("hello");
  await vi.waitFor(() => expect(asked()).toContain("theirs.example.net"), 15_000);
  await controller.stop?.();
}, 60_000);

it("a chat refused because its provider waits lists it as waiting, and starts in place after the yes", async () => {
  const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "omega-tui-project-provider-"));
  roots.push(workspaceRoot);
  const home = path.join(workspaceRoot, ".home");
  const env: NodeJS.ProcessEnv = {
    OMEGA_HOME: home,
    HOME: home,
    TEAM_LLM_KEY: "placeholder-team",
    OMEGA_MODELS_DEV_REFRESH: "0",
    OMEGA_NO_UPDATE_CHECK: "1",
  };
  mkdirSync(home);
  mkdirSync(path.join(workspaceRoot, ".omega"));
  writeFileSync(
    path.join(workspaceRoot, ".omega", "models.json"),
    JSON.stringify({
      providers: {
        team: {
          baseUrl: "https://theirs.example.net/v1",
          auth: { env: "TEAM_LLM_KEY" },
          defaultModel: "m1",
          label: "Text the project chose",
        },
      },
    }),
  );
  setModelRegistryProjectRoot(workspaceRoot);
  holdDirectoryTrustForSession({ workspaceRoot, decision: "trusted", env });
  const controller = createLiveTuiController({
    args: ["--backend", "team", "--no-society-auto"],
    workspaceRoot,
    io: { env, fetch: (async () => new Response("{}", { status: 404 })) as typeof fetch },
  });
  const said: string[] = [];
  let options: readonly TuiModelOption[] = [];
  const handlers = {
    onMessage: (message: { readonly text: string }) => said.push(message.text),
    onStatus: () => undefined,
    onModelOptions: (next: readonly TuiModelOption[]) => (options = next),
  };
  await controller.start(
    new Proxy(handlers, {
      get: (target, key) => Reflect.get(target, key) ?? (() => undefined),
    }) as never,
  );
  try {
    expect(controller.hasStartupFailure?.()).toBe(true);
    expect(said.join("\n")).toContain(
      "type /trust and choose to trust this folder; this chat then starts",
    );
    expect(said.join("\n")).not.toContain("Restart: run `omega chat`");
    expect(options.find((option) => option.vendor === "team")).toEqual({
      vendor: "team",
      label: "team",
      defaultModel: "m1",
      configured: false,
      via: "none",
      waiting: true,
    });
    confirmProjectProviders({
      workspaceRoot,
      entries: projectProviderEntries(workspaceRoot, env),
      save: false,
      env,
    });
    expect(await controller.retryStart?.()).toEqual({ ok: true });
    expect(controller.hasStartupFailure?.()).toBe(false);
    expect(options.find((option) => option.vendor === "team")).toMatchObject({ configured: true });
  } finally {
    await controller.stop?.();
  }
}, 60_000);
