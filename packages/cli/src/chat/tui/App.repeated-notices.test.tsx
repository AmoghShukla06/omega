import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createLiveTuiController } from "./live-controller.js";
import { createManagedTuiUnavailableController } from "./managed-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
const dirs: string[] = [];
let controller: ChatTuiController | undefined;
afterEach(async () => {
  cleanup();
  await controller?.shutdown?.();
  controller = undefined;
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const STATUS: TuiStatus = {
  model: "fixture",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};

const count = (frame: string | undefined, text: string): number =>
  (frame ?? "").split(text).length - 1;

/** Type each message in the rendered chat, press Enter, and wait for its own reply. */
async function sendEach(live: ChatTuiController, messages: readonly string[], reply: string) {
  const { stdin, lastFrame } = render(
    <ChatApp controller={live} initialStatus={STATUS} columns={120} rows={60} />,
  );
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
  return async (start: number): Promise<void> => {
    for (const [index, message] of messages.entries()) {
      for (const ch of message) stdin.write(ch);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain(message));
      stdin.write("\r");
      await vi.waitFor(() => expect(count(lastFrame(), reply)).toBe(start + index + 1), {
        timeout: 10_000,
      });
    }
  };
}

describe("every message that cannot run gets its own reply", () => {
  it("answers the second and third message to a session that failed to start", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-notices-"));
    dirs.push(root);
    controller = createLiveTuiController({
      io: {
        memory: new InMemoryMemoryStore(),
        workspace: root,
        env: { PATH: process.env.PATH, HOME: root, OMEGA_HOME: root },
      },
      args: ["--backend", "vertex"],
      workspaceRoot: root,
    });
    const send = await sendEach(controller, ["same", "same", "other"], "Not sent —");
    await vi.waitFor(() => expect(controller!.hasStartupFailure?.()).toBe(true), {
      timeout: 20_000,
    });
    await send(0);
  }, 60_000);

  it("answers the second and third message while the daemon is down", async () => {
    controller = createManagedTuiUnavailableController("the managed daemon is down");
    const send = await sendEach(
      controller,
      ["same", "same", "other"],
      "the managed daemon is down",
    );
    await send(1); // the notice shown at the start
  }, 60_000);
});

describe("a message marked as an update", () => {
  const scripted = () => {
    let handlers: TuiEventHandlers | undefined;
    const live = {
      start(next: TuiEventHandlers) {
        handlers = next;
      },
      submit() {},
      interrupt() {},
      resolveApproval() {},
      stop() {},
    } as unknown as ChatTuiController;
    return {
      live,
      onMessage: (...args: Parameters<TuiEventHandlers["onMessage"]>) =>
        handlers!.onMessage(...args),
    };
  };

  it("replaces its row in the full-screen transcript", async () => {
    const { live, onMessage } = scripted();
    const { lastFrame } = render(
      <ChatApp controller={live} initialStatus={STATUS} columns={100} rows={40} fullscreen />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    onMessage({ id: "server-1", updatesRow: true, role: "assistant", text: "first version" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("first version"));
    onMessage({ id: "server-1", updatesRow: true, role: "assistant", text: "second version" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("second version"));
    expect(lastFrame() ?? "").not.toContain("first version");
  });

  it("redraws the scrollback, where the old version is already printed", async () => {
    const { live, onMessage } = scripted();
    const { lastFrame, stdout } = render(
      <ChatApp controller={live} initialStatus={STATUS} columns={100} rows={40} />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    onMessage({ id: "server-1", updatesRow: true, role: "assistant", text: "first version" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("first version"));
    const clears = () => stdout.frames.filter((frame) => frame.includes("\u001b[2J")).length;
    const before = clears();
    onMessage({ id: "server-1", updatesRow: true, role: "assistant", text: "first version" });
    onMessage({ id: "server-1", updatesRow: true, role: "assistant", text: "second version" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("second version"));
    expect(clears()).toBe(before + 1);
  });
});
