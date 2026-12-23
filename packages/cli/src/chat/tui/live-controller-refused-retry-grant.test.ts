import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ModelProviderHttpError,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelStreamEvent,
} from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers } from "./types.js";

describe("live chat controller refused-request retry grant", () => {
  let workspace: string | undefined;
  let controller: ChatTuiController | undefined;

  afterEach(async () => {
    if (controller !== undefined) {
      await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
      controller = undefined;
    }
    if (workspace !== undefined) {
      await rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
      workspace = undefined;
    }
  });

  it("retries one 429 after Retry-After and completes without failover", async () => {
    workspace = await mkdtemp(path.join(tmpdir(), "omega-refused-retry-"));
    let attempts = 0;
    const provider: ModelProvider = {
      id: "fixture",
      supports: ["text"],
      async *stream(): AsyncIterable<ModelStreamEvent> {
        attempts += 1;
        if (attempts === 1) {
          throw new ModelProviderHttpError("rate limited", 429, 2_000);
        }
        yield { kind: "model.stream.delta", content: "recovered" };
        yield { kind: "model.stream.completed", response: { content: "recovered" } };
      },
      async generate() {
        attempts += 1;
        if (attempts === 1) throw new ModelProviderHttpError("rate limited", 429, 2_000);
        return { content: "recovered" };
      },
    };
    const deltas: string[] = [];
    const messages: string[] = [];
    const statuses: string[] = [];
    const handlers: TuiEventHandlers = {
      onMessage: (message) => messages.push(message.text),
      onStreamDelta: (text) => deltas.push(text),
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: (status) => {
        if (status.statusLabel !== undefined) statuses.push(status.statusLabel);
      },
      onApproval: () => {},
      onModelOptions: () => {},
      onExit: () => {},
    };
    controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace },
      args: ["--model", "fixture", "--no-society-auto"],
      workspaceRoot: workspace,
    });

    await controller.start(handlers);
    controller.submit("hello");
    await vi.waitFor(() => expect(deltas.join("")).toContain("recovered"), { timeout: 10_000 });

    expect(attempts).toBe(2);
    expect(messages.join(" ")).not.toMatch(/failover/i);
    expect(statuses.some((label) => /reconnect|retry/i.test(label))).toBe(true);
  }, 15_000);
});
