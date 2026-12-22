/**
 * The context window right after a live `/model` switch. The switch measured the new model without its provider, so an id
 * that two providers serve took the built-in catalog's window, and the one written in models.json came back only
 * with the next turn.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetModelRegistryCache } from "../../connect/model-registry-overlay.js";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiEventHandlers, TuiStatus } from "./types.js";

let root = "";

afterEach(() => {
  vi.unstubAllEnvs();
  resetModelRegistryCache();
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

describe("the context window after a /model switch", () => {
  it("is the one models.json gives the model on that provider, before any turn", async () => {
    root = mkdtempSync(path.join(tmpdir(), "omega-switch-window-"));
    const home = path.join(root, "home");
    const workspaceRoot = path.join(root, "ws");
    mkdirSync(home);
    mkdirSync(workspaceRoot);
    writeFileSync(
      path.join(home, "models.json"),
      JSON.stringify({
        version: 1,
        providers: {
          fast: { baseUrl: "http://127.0.0.1:9/v1", auth: { env: "FAST_KEY" } },
          slow: { baseUrl: "http://127.0.0.1:10/v1", auth: { env: "SLOW_KEY" } },
        },
        models: [
          { id: "gpt-6.3-astra", provider: "fast", contextWindow: 200_000 },
          { id: "gpt-6.3-astra", provider: "slow", contextWindow: 90_000 },
        ],
      }),
    );
    vi.stubEnv("OMEGA_HOME", home);
    vi.stubEnv("FAST_KEY", "fast-test");
    vi.stubEnv("SLOW_KEY", "slow-test");
    resetModelRegistryCache();

    let status: Partial<TuiStatus> = {};
    const windows: number[] = []; // every context window the status line was given, in order
    const ignore = (): void => {};
    const handlers = {
      onMessage: ignore,
      onStreamDelta: ignore,
      onStreamEnd: ignore,
      onTool: ignore,
      onThinking: ignore,
      onApproval: ignore,
      onModelOptions: ignore,
      onSocietyTree: ignore,
      onExit: ignore,
      onStatus: (next: Partial<TuiStatus>) => {
        status = { ...status, ...next };
        if (next.contextMax !== undefined) windows.push(next.contextMax);
      },
    } as TuiEventHandlers;
    const controller = createLiveTuiController({
      io: { memory: new InMemoryMemoryStore(), workspace: workspaceRoot, env: { ...process.env } },
      args: ["--backend", "fast", "--model", "gpt-6.3-astra", "--no-society-auto"],
      workspaceRoot,
    });
    try {
      await controller.start(handlers);
      expect(status.contextMax).toBe(200_000);
      windows.length = 0;
      expect(await controller.switchModel!("slow", "gpt-6.3-astra")).toMatchObject({
        ok: true,
        vendor: "slow",
      });
      expect(status).toMatchObject({ vendor: "slow", model: "gpt-6.3-astra" });
      expect(new Set(windows)).toEqual(new Set([90_000]));
      windows.length = 0;
      expect(await controller.switchModel!("fast", "gpt-6.3-astra")).toMatchObject({
        ok: true,
        vendor: "fast",
      });
      expect(status).toMatchObject({ vendor: "fast", model: "gpt-6.3-astra" });
      expect(new Set(windows)).toEqual(new Set([200_000]));
    } finally {
      await controller.shutdown?.();
    }
  }, 60_000);
});
