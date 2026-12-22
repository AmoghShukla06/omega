import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadConfigHistory } from "../config-forensics.js";
import { pickChatConfig, projectChatConfigPath, readJsonFileSafely } from "../config.js";
import { setManagedSettingsSystemPathForTests } from "../managed-settings.js";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiEventHandlers, TuiMessage } from "./types.js";

describe("live TUI onboarding completion", () => {
  it("persists provider/model plus setup.completedAt through the live controller action", async () => {
    const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "omega-tui-onboarding-"));
    try {
      const file = projectChatConfigPath(workspaceRoot);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify({
        chat: {
          learning: true,
          setup: {
            projectId: "project-a",
          },
        },
      })}\n`);
      const controller = createLiveTuiController({
        args: [],
        workspaceRoot,
        io: {
          env: {
            OMEGA_HOME: path.join(workspaceRoot, ".home"),
            ANTHROPIC_API_KEY: "sk-ant-test",
          } as NodeJS.ProcessEnv,
        },
      });

      const completion = await controller.completeOnboarding?.("anthropic");

      expect(completion).toMatchObject({
        ok: true,
        backend: "anthropic",
        model: "claude-opus-5-5",
        providerId: "claude-opus-5-5",
        liveRebound: false,
      });
      const stored = pickChatConfig(readJsonFileSafely(file));
      expect(stored).toMatchObject({
        backend: "anthropic",
        model: "claude-opus-5-5",
        learning: true,
        setup: {
          projectId: "project-a",
        },
      });
      expect(stored.setup?.completedAt).toEqual(expect.any(String));
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("refuses to complete setup for an unconfigured provider", async () => {
    const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "omega-tui-onboarding-"));
    try {
      const file = projectChatConfigPath(workspaceRoot);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify({
        chat: {
          setup: {
            projectId: "project-b",
          },
        },
      })}\n`);
      const controller = createLiveTuiController({
        args: [],
        workspaceRoot,
        io: { env: { OMEGA_HOME: path.join(workspaceRoot, ".home") } as NodeJS.ProcessEnv },
      });

      const completion = await controller.completeOnboarding?.("anthropic");

      expect(completion).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/not configured/i),
      });
      const stored = pickChatConfig(readJsonFileSafely(file));
      expect(stored.backend).toBeUndefined();
      expect(stored.model).toBeUndefined();
      expect(stored.setup?.completedAt).toBeUndefined();
      expect(stored.setup?.projectId).toBe("project-b");
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("keeps the model it is given and records the change in the config history", async () => {
    const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "omega-tui-onboarding-"));
    try {
      const controller = createLiveTuiController({
        args: [],
        workspaceRoot,
        io: { env: { OMEGA_HOME: path.join(workspaceRoot, ".home"), ANTHROPIC_API_KEY: "test-key" } as NodeJS.ProcessEnv },
      });

      const completion = await controller.completeOnboarding?.("anthropic", "claude-sonnet-5-5");

      expect(completion).toMatchObject({ ok: true, backend: "anthropic", model: "claude-sonnet-5-5" });
      expect(pickChatConfig(readJsonFileSafely(projectChatConfigPath(workspaceRoot))).model).toBe("claude-sonnet-5-5");
      const entries = loadConfigHistory(workspaceRoot).entries;
      expect(entries.map((entry) => entry.actor)).toEqual(["model-pick"]);
      expect(entries[0]?.keys).toEqual(expect.arrayContaining(["backend", "model"]));
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  /** A session whose start was refused (`--model` names no provider), with a stub provider it can use. */
  const refusedSession = async (workspaceRoot: string) => {
    const models: string[] = [];
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += String(chunk); });
      request.on("end", () => {
        if (request.method === "POST") models.push((JSON.parse(body) as { model: string }).model);
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "stub reply" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
      });
    });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    const providersFile = path.join(workspaceRoot, "providers.json");
    writeFileSync(providersFile, JSON.stringify({
      providers: [{
        id: "stub",
        label: "Stub",
        kind: "openai-compatible",
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
        apiKeyEnv: "STUB_KEY",
        defaultModel: "first-found",
        models: ["first-found", "chosen-model"],
      }],
    }));
    const messages: TuiMessage[] = [];
    const labels: string[] = [];
    const ignore = (): void => {};
    const handlers: TuiEventHandlers = {
      onStatus: (status) => { if (status.statusLabel !== undefined) labels.push(status.statusLabel); },
      onMessage: (message) => { messages.push(message); },
      onModelOptions: ignore,
      onStreamDelta: ignore,
      onStreamEnd: ignore,
      onThinking: ignore,
      onTool: ignore,
      onApproval: ignore,
      onExit: ignore,
    };
    const controller = createLiveTuiController({
      args: ["--model", "chosen-model", "--lean", "--max-retries", "0"],
      workspaceRoot,
      io: { env: { PATH: process.env.PATH, OMEGA_HOME: path.join(workspaceRoot, ".home"), OMEGA_PROVIDERS_FILE: providersFile, STUB_KEY: "test-key" } as NodeJS.ProcessEnv },
    });
    await controller.start(handlers);
    return { controller, models, messages, labels, close: async () => {
      await controller.shutdown?.();
      await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
    } };
  };

  it("starts a session whose start was refused, so the next message is sent to the chosen model", async () => {
    const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "omega-tui-onboarding-"));
    const session = await refusedSession(workspaceRoot);
    try {
      expect(session.controller.hasStartupFailure?.()).toBe(true);

      const completion = await session.controller.completeOnboarding?.("stub", "chosen-model");

      expect(completion).toMatchObject({ ok: true, backend: "stub", model: "chosen-model" });
      expect(session.controller.hasStartupFailure?.()).toBe(false);
      session.controller.submit("hello");
      await vi.waitFor(() => expect(session.messages.some((m) => m.role === "assistant" && m.text.includes("stub reply"))).toBe(true), { timeout: 20_000 });
      expect(new Set(session.models)).toEqual(new Set(["chosen-model"]));
      expect(session.messages.some((m) => m.text.includes("Not sent"))).toBe(false);
      // The way back names the provider the session runs on, not the launch that was refused.
      expect(session.controller.resumeHint?.({ sessionId: "s1", recordId: "chat-s1" })).toBe(
        "resume: omega chat --continue --backend stub --model chosen-model (or --session s1 --backend stub --model chosen-model)",
      );
    } finally {
      await session.close();
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  }, 60_000);

  it("does not claim or save a setup the session cannot start on", async () => {
    const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "omega-tui-onboarding-"));
    const session = await refusedSession(workspaceRoot);
    try {
      session.controller.retryStart = async () => ({ ok: false, reason: "still refused" });

      expect(await session.controller.completeOnboarding?.("stub", "chosen-model")).toEqual({ ok: false, reason: "still refused" });
      expect(session.labels).not.toContain("setup complete");
      expect(pickChatConfig(readJsonFileSafely(projectChatConfigPath(workspaceRoot))).backend).toBeUndefined();
    } finally {
      await session.close();
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  }, 60_000);

  it("does not start a refused session on a model the managed policy blocks", async () => {
    const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "omega-tui-onboarding-"));
    const session = await refusedSession(workspaceRoot);
    try {
      const policyFile = path.join(workspaceRoot, "managed-settings.json");
      writeFileSync(policyFile, JSON.stringify({ models: { denylist: ["chosen-model"] } }));
      setManagedSettingsSystemPathForTests(policyFile);
      let starts = 0;
      session.controller.retryStart = async () => { starts += 1; return { ok: true }; };

      expect(await session.controller.completeOnboarding?.("stub", "chosen-model")).toEqual({ ok: false, reason: 'Model "chosen-model" is blocked by managed policy (models.denylist).' });
      expect(starts).toBe(0);
      expect(pickChatConfig(readJsonFileSafely(projectChatConfigPath(workspaceRoot))).backend).toBeUndefined();
    } finally {
      setManagedSettingsSystemPathForTests(undefined);
      await session.close();
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  }, 60_000);

  it("switches to a configured custom provider without requiring a relaunch", async () => {
    const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "omega-tui-provider-switch-"));
    try {
      const providersFile = path.join(workspaceRoot, "providers.json");
      writeFileSync(providersFile, `${JSON.stringify({
        providers: [{
          id: "local-llama",
          label: "Local Llama",
          kind: "openai-compatible",
          baseUrl: "http://127.0.0.1:1234/v1",
          apiKeyEnv: "LOCAL_LLAMA_KEY",
          defaultModel: "llama-3.1-70b",
          models: ["llama-3.1-70b", "mixtral-8x7b"],
        }],
      })}\n`);
      const controller = createLiveTuiController({
        args: [],
        workspaceRoot,
        io: {
          env: {
            OMEGA_HOME: path.join(workspaceRoot, ".home"),
            OMEGA_PROVIDERS_FILE: providersFile,
            LOCAL_LLAMA_KEY: "sk-local",
          } as NodeJS.ProcessEnv,
        },
      });

      const switched = await controller.switchModel?.("local-llama", "mixtral-8x7b");

      expect(switched).toMatchObject({
        ok: true,
        vendor: "local-llama",
        model: "mixtral-8x7b",
        providerId: "mixtral-8x7b",
        liveRebound: false,
      });
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });
});
