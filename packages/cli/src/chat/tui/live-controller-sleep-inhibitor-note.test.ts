/**
 * the sleep-inhibitor "unavailable" note belongs in the status line, never the transcript.
 *
 * The transcript holds only the conversation, so the live controller wires the inhibitor's
 * `onUnavailable` to `onStatus({ statusLabel })` and must never post it via `onMessage`. The
 * inhibitor module is wrapped (not replaced) so the test can capture the options the controller
 * hands it and fire the degrade callback without spawning a real inhibitor binary.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider, type ModelStreamEvent } from "@omega/core";
import type { SleepInhibitorOptions } from "./sleep-inhibitor.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

const captured = vi.hoisted(() => ({ options: [] as SleepInhibitorOptions[] }));

vi.mock("./sleep-inhibitor.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./sleep-inhibitor.js")>();
  return {
    ...actual,
    createSleepInhibitor: (options: SleepInhibitorOptions) => {
      captured.options.push(options);
      return actual.createSleepInhibitor(options);
    },
  };
});

const { createLiveTuiController } = await import("./live-controller.js");

class QuietProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  async generate(): Promise<{ content: string }> {
    return { content: "ok" };
  }
  async *stream(): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.completed", response: { content: "ok" } };
  }
}

const started: { controller: ChatTuiController; workspaceRoot: string }[] = [];

afterEach(async () => {
  captured.options.length = 0;
  while (started.length > 0) {
    const entry = started.pop()!;
    if (entry.controller.shutdown !== undefined) {
      await entry.controller.shutdown();
    } else {
      entry.controller.stop();
    }
    await rm(entry.workspaceRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

describe("live controller — sleep-inhibitor unavailable note", () => {
  it("onUnavailable updates the status line and never posts a transcript message", async () => {
    const workspaceRoot = await mkdtemp(path.join(tmpdir(), "omega-tui-sleep-note-"));
    execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
    const messages: TuiMessage[] = [];
    const status: Partial<TuiStatus>[] = [];
    const handlers: TuiEventHandlers = {
      onMessage: (m) => messages.push(m),
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: (s) => status.push(s),
      onApproval: () => {},
      onModelOptions: () => {},
      onExit: () => {}
    };
    const controller = createLiveTuiController({
      io: { provider: new QuietProvider(), memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--no-society-auto"],
      workspaceRoot
    });
    started.push({ controller, workspaceRoot });
    await controller.start(handlers);

    expect(captured.options).toHaveLength(1);
    const onUnavailable = captured.options[0]!.onUnavailable;
    expect(onUnavailable).toBeTypeOf("function");

    const note = "sleep-inhibitor: `systemd-inhibit` unavailable — this machine may sleep during long turns.";
    const messagesBefore = messages.length;
    const statusBefore = status.length;
    onUnavailable!(note);

    expect(status.slice(statusBefore)).toEqual([{ statusLabel: note }]);
    expect(messages.length).toBe(messagesBefore);
    expect(messages.some((m) => m.text.includes("sleep-inhibitor"))).toBe(false);
  }, 30_000);
});
