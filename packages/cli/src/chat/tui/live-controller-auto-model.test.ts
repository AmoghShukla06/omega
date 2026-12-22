import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiMessage, TuiStatus } from "./types.js";

class SimpleStubProvider implements ModelProvider {
  readonly id = "stub-model";
  readonly supports = ["text"] as const;
  async generate(_req: ModelRequest): Promise<ModelResponse> {
    return { content: "ok" };
  }
  async *stream(_req: ModelRequest): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.delta", content: "ok" };
    yield { kind: "model.stream.completed", response: { content: "ok" } };
  }
}

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("live TUI controller auto model mode (item 3)", () => {
  it("stays off unless opted in, then announces per-turn pick and reason with zero config side effects", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-auto-model-"));
    dirs.push(dir);
    const messages: TuiMessage[] = [];
    const statuses: Partial<TuiStatus>[] = [];

    const controller = createLiveTuiController({
      args: ["--no-society-auto", "--trust-directory", "trusted"],
      workspaceRoot: dir,
      io: {
        provider: new SimpleStubProvider(),
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        env: { ...process.env, HOME: dir, OMEGA_HOME: path.join(dir, ".omega") },
      },
    });

    await controller.start({
      onMessage: (m) => messages.push(m),
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: (s) => statuses.push(s),
      onApproval: () => {},
      onModelOptions: () => {},
      onExit: () => {},
    });

    await vi.waitFor(() => expect(statuses.some((s) => s.sessionReady === true)).toBe(true));

    // 1. Off by default (opt-in): Turn 1 emits no auto-model notice
    controller.submit("hi");
    await vi.waitFor(() =>
      expect(statuses.filter((s) => s.settledTurn === true).length).toBeGreaterThanOrEqual(1),
    );
    expect(messages.some((m) => m.text.includes("auto model:"))).toBe(false);

    // 2. Opt in via setAutoModel(true) -> Turn 2 announces pick & reason with zero chat.config.json writes
    controller.setAutoModel?.(true);
    controller.submit("refactor the retry loop for race conditions");
    await vi.waitFor(() =>
      expect(statuses.filter((s) => s.settledTurn === true).length).toBeGreaterThanOrEqual(2),
    );
    expect(messages.some((m) => m.text.includes("auto model: ON"))).toBe(true);
    const autoMsgs = messages.map((m) => `${m.role}:${m.text}`);
    expect(autoMsgs, JSON.stringify(autoMsgs)).toEqual(
      expect.arrayContaining([expect.stringMatching(/auto model: .+complex coding\/reasoning/)]),
    );
    expect(existsSync(path.join(dir, ".omega", "chat.config.json"))).toBe(false);

    await controller.shutdown?.();
  });
});
