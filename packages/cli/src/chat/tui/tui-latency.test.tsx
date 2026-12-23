import { Profiler } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp, type ChatAppProps } from "./App.js";
import { Composer } from "./components/Composer.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { allSlashCommandEntries, allSlashCommandNames, unlistedSlashTokens } from "./slash.js";
import { defaultTuiTheme } from "./theme.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const STATUS: TuiStatus = {
  model: "echo",
  branch: "main",
  sandbox: true,
  turn: 25,
  inputTokens: 1000,
  outputTokens: 500,
  costUsd: 0.01,
  costPriced: true,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};

/** Resolves once React has no redraw left to run: several turns of its queue pass with no new ChatApp render. */
async function redrawsDone(renders: () => number): Promise<void> {
  for (let quiet = 0; quiet < 5; ) {
    const before = renders();
    await new Promise((r) => setImmediate(r));
    quiet = renders() === before ? quiet + 1 : 0;
  }
}

/**
 * Resolves once the chat has finished starting. ChatApp loads its command lists when it mounts and redraws for each;
 * on a cold start they can take longer than any fixed wait. `started` turns true in the same pass that begins the loads.
 */
async function startupDone(started: () => boolean, renders: () => number): Promise<void> {
  await vi.waitFor(() => expect(started()).toBe(true), { timeout: 4_000 });
  await Promise.all([allSlashCommandNames(), allSlashCommandEntries(), unlistedSlashTokens()]);
  await redrawsDone(renders);
}

describe("TUI render isolation & latency budgets", () => {
  it("isolates typing keystrokes: 0 ChatApp re-renders across 30 characters and < 5ms p99 Composer render", async () => {
    let handlers: TuiEventHandlers | undefined;
    const controller: ChatTuiController = {
      start: async (h) => {
        handlers = h;
        for (let i = 0; i < 25; i += 1) {
          h.onMessage?.({ id: `u-${i}`, role: "user", text: `Prompt ${i}` });
          h.onMessage?.({
            id: `a-${i}`,
            role: "assistant",
            text: `Reply ${i} with markdown **bold** and code.`,
          });
        }
        h.onStatus?.({ ...STATUS, busy: false, statusLabel: "ready" });
      },
      submit: () => {},
      interrupt: () => {},
      resolveApproval: () => {},
      stop: () => {},
    };

    let chatAppRenders = 0;
    const TrackedChatApp = (props: ChatAppProps) => {
      chatAppRenders += 1;
      return ChatApp(props);
    };

    const view = render(
      <TrackedChatApp controller={controller} initialStatus={STATUS} columns={100} rows={32} />,
    );
    await startupDone(
      () => handlers !== undefined,
      () => chatAppRenders,
    );

    const rendersBeforeTyping = chatAppRenders;
    const typed = "fast typing speed in omega tui";
    for (const ch of typed) {
      view.stdin.write(ch);
      await new Promise((r) => setTimeout(r, 2));
    }
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain(typed));
    // A redraw that a keystroke set on a timer must show up too.
    await new Promise((r) => setTimeout(r, 30));
    await redrawsDone(() => chatAppRenders);

    expect(chatAppRenders - rendersBeforeTyping).toBe(0);

    // Also verify direct Composer render p99 budget (< 5ms after warmup).
    const durations: number[] = [];
    const draftBox = render(
      <Profiler
        id="composer"
        onRender={(_id, _phase, actualDuration) => {
          durations.push(actualDuration);
        }}
      >
        <Composer
          theme={defaultTuiTheme}
          value=""
          onChange={() => {}}
          onSubmit={() => {}}
          columns={100}
        />
      </Profiler>,
    );
    for (const ch of typed) {
      draftBox.stdin.write(ch);
      await new Promise((r) => setTimeout(r, 2));
    }
    const steady = durations.slice(3).sort((a, b) => a - b);
    const p99 = steady[Math.min(steady.length - 1, Math.floor(steady.length * 0.99))] ?? 0;
    expect(p99).toBeLessThan(5);
    expect(handlers).toBeDefined();
  });

  it("isolates streaming deltas and thinking updates: 0 ChatApp re-renders across live chunks", async () => {
    let handlers: TuiEventHandlers | undefined;
    const controller: ChatTuiController = {
      start: async (h) => {
        handlers = h;
        h.onStatus?.({ ...STATUS, busy: false, statusLabel: "ready" });
      },
      submit: () => {},
      interrupt: () => {},
      resolveApproval: () => {},
      stop: () => {},
    };

    let chatAppRenders = 0;
    const TrackedChatApp = (props: ChatAppProps) => {
      chatAppRenders += 1;
      return ChatApp(props);
    };

    const streamDurations: number[] = [];
    const view = render(
      <Profiler
        id="chat-app-stream"
        onRender={(_id, _phase, actualDuration) => {
          streamDurations.push(actualDuration);
        }}
      >
        <TrackedChatApp controller={controller} initialStatus={STATUS} columns={100} rows={32} />
      </Profiler>,
    );
    await startupDone(
      () => handlers !== undefined,
      () => chatAppRenders,
    );

    const rendersBeforeBusy = chatAppRenders;
    handlers?.onStatus?.({ busy: true, statusLabel: "streaming" });
    await vi.waitFor(() => expect(chatAppRenders).toBeGreaterThan(rendersBeforeBusy));
    await redrawsDone(() => chatAppRenders);

    const rendersBeforeStream = chatAppRenders;
    const chunksBefore = streamDurations.length;
    for (let i = 0; i < 20; i += 1) {
      handlers?.onThinking?.({ text: `step ${i}`, streaming: true });
      handlers?.onStreamDelta?.(`token${i} `);
      await new Promise((r) => setTimeout(r, 20));
    }
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("token19"));
    expect(chatAppRenders - rendersBeforeStream).toBe(0);
    expect(streamDurations.length - chunksBefore).toBeGreaterThan(0);

    handlers?.onStreamEnd?.();
    handlers?.onStatus?.({ busy: false, statusLabel: "ready", settledTurn: true });
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("token0"));
  });
});
