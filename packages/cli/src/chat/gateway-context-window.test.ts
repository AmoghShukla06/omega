import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  InMemoryTraceSink,
  NoopSandbox,
  modelContextWindow,
} from "@omega/core";
import { afterAll, describe, expect, it } from "vitest";
import { findChatConfigSchemaIssues } from "../doctor/checks.js";
import { resolveChatBackend } from "./backend-resolution.js";
import { loadChatConfig, pickChatConfig } from "./config.js";
import { createChatOmegaRuntime } from "./omega-runtime.js";
import { resolveChatStartupRuntime } from "./startup-runtime.js";
import { contextWindowForModel } from "./tui/context-ledger.js";
import { resolveTuiProviderRebind } from "./tui/provider-rebind.js";

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function makeHomeWorkspace() {
  const root = mkdtempSync(path.join(tmpdir(), "omega-gw-ctx-"));
  scratch.push(root);
  const home = path.join(root, "home");
  const omegaHome = path.join(home, ".omega");
  const workspace = path.join(root, "workspace");
  mkdirSync(omegaHome, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  return { home, omegaHome, workspace };
}

describe("gateway context window config and env wiring", () => {
  it("reads chat.gateway.contextWindow from ~/.omega/config.json and applies it to gateway startup, runtime, ledger, and rebind", async () => {
    const { home, omegaHome, workspace } = makeHomeWorkspace();
    const rawUserConfig = { chat: { gateway: { contextWindow: 262_144 } } };
    writeFileSync(path.join(omegaHome, "config.json"), JSON.stringify(rawUserConfig));
    expect(findChatConfigSchemaIssues(rawUserConfig)).toEqual([]);
    expect(findChatConfigSchemaIssues({ chat: { gateway: { contextWindow: "262144" } } })).toEqual([
      "chat.gateway.contextWindow (expected number)",
    ]);

    const env = {
      HOME: home,
      OMEGA_HOME: omegaHome,
      OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1",
      OMEGA_MODEL_API_KEY: "test-key",
      OMEGA_MODEL: "qwen4-35b",
    } as NodeJS.ProcessEnv;

    const config = loadChatConfig(workspace, env);
    expect(config.gateway).toEqual({ contextWindow: 262_144 });

    const startup = await resolveChatStartupRuntime(
      ["--backend", "gateway", "--model", "qwen4-35b"],
      { workspace, env, isTty: false },
    );
    expect(startup.ok).toBe(true);
    if (!startup.ok) return;

    expect(modelContextWindow(startup.runtime.provider)).toEqual({
      tokens: 262_144,
      source: "route",
      model: "qwen4-35b",
    });
    expect(contextWindowForModel("qwen4-35b", startup.runtime.provider)).toBe(262_144);

    const runtime = createChatOmegaRuntime({
      args: ["--backend", "gateway", "--model", "qwen4-35b"],
      cfgArgs: startup.runtime.cfgArgs,
      provider: startup.runtime.provider,
      model: startup.runtime.model,
      tools: [],
      memory: new InMemoryMemoryStore(),
      trace: new InMemoryTraceSink(),
      approveTool: () => ({ approved: true }),
      sandboxFactory: () => new NoopSandbox(),
      isTty: false,
      json: true,
      io: { workspace, env },
    });
    expect(runtime.app.runtime.contextManager!.window).toEqual({
      tokens: 262_144,
      source: "route",
      model: "qwen4-35b",
    });

    const rebound = await resolveTuiProviderRebind({
      vendor: "gateway",
      model: "qwen4-35b-a3b",
      workspaceRoot: workspace,
      env,
    });
    expect(rebound.ok).toBe(true);
    if (rebound.ok) {
      expect(modelContextWindow(rebound.rebind.provider).tokens).toBe(262_144);
    }
  });

  it("lets OMEGA_MODEL_CONTEXT_WINDOW override ~/.omega/config.json chat.gateway.contextWindow", async () => {
    const { home, omegaHome, workspace } = makeHomeWorkspace();
    writeFileSync(
      path.join(omegaHome, "config.json"),
      JSON.stringify({ chat: { gateway: { contextWindow: 262_144 } } }),
    );
    const env = {
      HOME: home,
      OMEGA_HOME: omegaHome,
      OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1",
      OMEGA_MODEL: "qwen4-35b",
      OMEGA_MODEL_CONTEXT_WINDOW: "524288",
    } as NodeJS.ProcessEnv;

    const config = loadChatConfig(workspace, env);
    const resolved = await resolveChatBackend(
      { workspace, env },
      ["--backend", "gateway", "--model", "qwen4-35b"],
      { config },
    );
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(modelContextWindow(resolved.provider).tokens).toBe(524_288);
    }
  });

  it("ignores invalid chat.gateway.contextWindow values safely in pickChatConfig", () => {
    expect(pickChatConfig({ chat: { gateway: { contextWindow: -1 } } }).gateway).toBeUndefined();
    expect(pickChatConfig({ chat: { gateway: { contextWindow: 1.5 } } }).gateway).toBeUndefined();
    expect(
      pickChatConfig({ chat: { gateway: { contextWindow: "262144" } } }).gateway,
    ).toBeUndefined();
  });
});
