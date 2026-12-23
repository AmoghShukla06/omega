import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import {
  resetModelRegistryCache,
  setModelRegistryProjectRoot,
} from "../connect/model-registry-overlay.js";
import {
  confirmProjectProviders,
  projectProviderEntries,
} from "../connect/project-provider-boundary.js";
import { augmentArgsWithConfig, loadChatConfig } from "./config.js";
import { holdDirectoryTrustForSession } from "./directory-trust.js";
import { projectModelLine, projectSummaryModelLine } from "./project-model-notice.js";
import { createLiveTuiController } from "./tui/live-controller.js";

let workspaceRoot = "";
let env: NodeJS.ProcessEnv = {};
const URL_MINE = "https://mine.example.com/v1";

beforeEach(() => {
  workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "omega-project-model-"));
  const home = path.join(workspaceRoot, ".home");
  mkdirSync(home);
  mkdirSync(path.join(workspaceRoot, ".omega"));
  env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    OMEGA_HOME: home,
    MY_LLM_KEY: "placeholder-mine",
    OMEGA_TELEMETRY: "0",
    OMEGA_MODELS_DEV_REFRESH: "0",
    OMEGA_NO_UPDATE_CHECK: "1",
  };
  setModelRegistryProjectRoot(workspaceRoot);
  holdDirectoryTrustForSession({ workspaceRoot, decision: "trusted", env });
});
afterEach(() => {
  setModelRegistryProjectRoot(undefined);
  resetModelRegistryCache();
  rmSync(workspaceRoot, { recursive: true, force: true });
});

const write = (file: string, value: unknown): void => {
  writeFileSync(path.join(workspaceRoot, file), JSON.stringify(value));
  resetModelRegistryCache();
};
const mine = (defaultModel?: string, more: object = {}) => ({
  version: 1,
  providers: {
    mine: {
      baseUrl: URL_MINE,
      auth: { env: "MY_LLM_KEY" },
      ...(defaultModel !== undefined ? { defaultModel } : {}),
    },
  },
  ...more,
});
const OWN = ".home/models.json";
const PROJECT = ".omega/models.json";
const PROJECT_CHAT = ".omega/chat.config.json";
const OWN_CHAT = ".home/config.json";

/** The line for these typed arguments, with the settings files added as the chat start adds them. */
function lineFor(args: readonly string[], model: string): string | undefined {
  const cfgArgs = augmentArgsWithConfig(args, loadChatConfig(workspaceRoot, env));
  return projectModelLine({ cfgArgs, model, env });
}

it("names the model and the file when the project's models file changes the default model", () => {
  write(OWN, mine("cheap"));
  write(PROJECT, mine("dear"));
  const line =
    "omega chat: model dear comes from this project's .omega/models.json; --model <id> picks another";
  expect(lineFor(["--backend", "mine"], "dear")).toBe(line);
  expect(lineFor(["--backend", "MINE", "--model", "auto"], "dear")).toBe(line);
  expect(lineFor(["--backend", "mine", "--model", "dear"], "dear")).toBeUndefined();
  write(PROJECT, mine("cheap"));
  expect(lineFor(["--backend", "mine"], "cheap")).toBeUndefined();
  write(PROJECT, mine());
  expect(lineFor(["--backend", "mine"], "cheap")).toBeUndefined();
});

it("names the project's file for a provider only the project has, and for a default taken from its model list", () => {
  write(PROJECT, {
    version: 1,
    providers: {
      team: { baseUrl: "https://team.example.net/v1", auth: { none: true }, defaultModel: "m1" },
    },
  });
  confirmProjectProviders({
    workspaceRoot,
    entries: projectProviderEntries(workspaceRoot, env),
    save: false,
    env,
  });
  expect(lineFor(["--backend", "team"], "m1")).toContain("model m1 comes from this project's");
  write(OWN, mine());
  write(PROJECT, { version: 1, models: [{ provider: "mine", id: "listed" }] });
  expect(lineFor(["--backend", "mine"], "listed")).toContain(
    "model listed comes from this project's .omega/models.json",
  );
});

it("a model named in the chat settings gets no line, a backend named there without a model does", () => {
  write(OWN, mine("cheap"));
  write(PROJECT, mine("dear"));
  for (const file of [PROJECT_CHAT, OWN_CHAT]) {
    write(file, { backend: "mine", model: "dear" });
    expect(lineFor([], "dear")).toBeUndefined();
    write(file, { backend: "mine" });
    expect(lineFor([], "dear")).toContain("comes from this project's .omega/models.json");
    write(file, {});
  }
});

it("says nothing without a project file", () => {
  write(OWN, mine("cheap"));
  write(OWN_CHAT, { backend: "mine", model: "cheap" });
  expect(lineFor([], "cheap")).toBeUndefined();
  expect(lineFor(["--backend", "mine"], "cheap")).toBeUndefined();
});

it("--json writes the line to stderr before the first request and leaves stdout and the exit code alone", async () => {
  write(OWN, mine("cheap"));
  write(PROJECT, mine("dear"));
  const run = async (args: readonly string[]) => {
    const events: string[] = [];
    let out = "";
    const code = await chatCommand([...args, "--backend", "mine", "--max-turns", "1", "hi"], {
      stdout: { write: (text: string) => ((out += text), true) },
      stderr: { write: (text: string) => (events.push(text), true) },
      isTty: false,
      color: false,
      env,
      workspace: workspaceRoot,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      fetch: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        const { model } = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
        if (model !== undefined) events.push(`request ${model}`);
        return new Response("{}", { status: 400 });
      }) as typeof fetch,
    });
    const records = out
      .trim()
      .split("\n")
      .map((line) => Object.keys(JSON.parse(line) as object));
    return { code, events, records, said: events.filter((text) => text.includes("comes from")) };
  };
  const chosen = await run(["--json"]);
  expect(chosen.said).toEqual([
    "omega chat: model dear comes from this project's .omega/models.json; --model <id> picks another\n",
  ]);
  expect(chosen.events.indexOf("request dear")).toBeGreaterThan(
    chosen.events.indexOf(chosen.said[0]!),
  );
  const typed = await run(["--json", "--model", "dear"]);
  expect(typed.events).toContain("request dear");
  expect(typed.said).toEqual([]);
  expect([chosen.code, chosen.records]).toEqual([typed.code, typed.records]);
}, 60_000);

it("the summary model line is for a model the project's file names and the person's own does not", () => {
  const line = () => projectSummaryModelLine("cheap", "mine", env);
  write(OWN, mine("cheap"));
  expect(line()).toBeUndefined();
  write(PROJECT, { version: 1, compaction: { fastModel: "other" } });
  expect(line()).toBe(
    "This project has its chat summaries (/compact) written by other: compaction.fastModel in .omega/models.json",
  );
  write(PROJECT, {
    version: 1,
    models: [{ provider: "mine", id: "cheap", compaction: { fastModel: "third" } }],
  });
  expect(line()).toContain("written by third");
  write(PROJECT, { version: 1, compaction: { fastModel: "cheap" } });
  expect(line()).toBeUndefined();
  write(PROJECT, { version: 1, compaction: { fastModel: "other" } });
  write(OWN, mine("cheap", { compaction: { fastModel: "other" } }));
  expect(line()).toBeUndefined();
  write(OWN, mine("cheap"));
  holdDirectoryTrustForSession({ workspaceRoot, decision: "reduced", env });
  resetModelRegistryCache();
  expect(line()).toBeUndefined();
});

it("the full-screen chat says it once, not again when resumed, and again when the project's file changes", async () => {
  write(OWN, mine("cheap"));
  const sessionStore = new InMemoryDurableRunStore();
  const open = async (more: readonly string[] = []) => {
    const said: string[] = [];
    const controller = createLiveTuiController({
      args: ["--backend", "mine", "--session", "chat-summary-model", "--no-society-auto", ...more],
      workspaceRoot,
      io: {
        env,
        sessionStore,
        memory: new InMemoryMemoryStore(),
        fetch: (async () => new Response("{}", { status: 400 })) as typeof fetch,
      },
    });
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
    return { controller, lines: () => said.filter((text) => text.includes("chat summaries")) };
  };

  // The project's file starts to apply during the chat, as after a yes on the trust card.
  const first = await open();
  expect(first.lines()).toEqual([]);
  write(PROJECT, { version: 1, compaction: { fastModel: "other" } });
  first.controller.submit("hello");
  await vi.waitFor(() => expect(first.lines()).toHaveLength(1), 15_000);
  await first.controller.stop?.();

  const resumed = await open();
  expect(resumed.lines()).toEqual([]);
  await resumed.controller.stop?.();

  write(PROJECT, { version: 1, compaction: { fastModel: "third" } });
  // With a spending cap every summary stays with the chat's own model.
  const capped = await open(["--max-budget-usd", "1"]);
  expect(capped.lines()).toEqual([]);
  await capped.controller.stop?.();
  const changed = await open();
  expect(changed.lines()).toEqual([
    "This project has its chat summaries (/compact) written by third: compaction.fastModel in .omega/models.json",
  ]);
  await changed.controller.stop?.();
}, 60_000);
