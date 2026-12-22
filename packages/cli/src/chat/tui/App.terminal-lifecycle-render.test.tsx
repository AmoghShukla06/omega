import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp, IDLE_CTRL_C_EXIT_WINDOW_MS } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import { MOUSE_DISABLE, MOUSE_ENABLE } from "./mouse.js";
import {
  COMPOSER_ALT_ENTER_MS,
  disableKeyboardEnhance,
  enableKeyboardEnhance,
  KEYBOARD_ENHANCE_DISABLE,
  KEYBOARD_ENHANCE_ENABLE,
  writeTtyControlSequence,
} from "./terminal-input.js";
import type { TuiStatus } from "./types.js";

// Records the TTY-channel writes; never writes to the runner's real terminal.
vi.mock("./terminal-input.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./terminal-input.js")>();
  return { ...actual, writeTtyControlSequence: vi.fn() };
});

const { render, cleanup } = createTrackedInkRenderer();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.mocked(writeTtyControlSequence).mockClear();
});

const STATUS: TuiStatus = {
  model: "claude-opus-4-8",
  branch: "main",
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

const CTRL_C = "\u0003";
const CTRL_T = "\u0014";
const pause = (ms = 40): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Pretend stdout is a terminal with no descriptor; returns what reached `stdout.write` and a restore. */
function fakeTtyStdout(): { readonly written: string[]; readonly restore: () => void } {
  const originalIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  const originalFd = Object.getOwnPropertyDescriptor(process.stdout, "fd");
  const written: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
    written.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write);
  Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
  Object.defineProperty(process.stdout, "fd", { value: undefined, configurable: true });
  const restore = (): void => {
    if (originalIsTTY !== undefined) Object.defineProperty(process.stdout, "isTTY", originalIsTTY);
    else delete (process.stdout as { isTTY?: boolean }).isTTY;
    if (originalFd !== undefined) Object.defineProperty(process.stdout, "fd", originalFd);
    else delete (process.stdout as { fd?: number }).fd;
  };
  return { written, restore };
}

const ttyWrites = (): string[] =>
  vi.mocked(writeTtyControlSequence).mock.calls.map((call) => call[1]);

describe("terminal mode writes stay ordered with the frames", () => {
  const renderApp = () =>
    render(
      <ChatApp
        controller={createMockTuiController({
          schedule: (fn) => {
            fn();
          },
        })}
        initialStatus={STATUS}
        columns={110}
        rows={30}
      />,
    );

  it("closing an overlay mid-session turns mouse reporting off on the stdout stream, never by a direct TTY write", async () => {
    const { written, restore } = fakeTtyStdout();
    try {
      const view = renderApp();
      await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("type a task"));
      view.stdin.write(CTRL_T);
      await vi.waitFor(() => expect(written).toContain(MOUSE_ENABLE));
      expect(ttyWrites()).not.toContain(MOUSE_ENABLE);
      view.stdin.write("q");
      await vi.waitFor(() => expect(written).toContain(MOUSE_DISABLE));
      expect(ttyWrites()).not.toContain(MOUSE_DISABLE);
      view.unmount();
      expect(ttyWrites()).not.toContain(MOUSE_DISABLE);
    } finally {
      restore();
    }
  });

  it("unmounting with an overlay open turns mouse reporting off on the TTY channel, not the stream", async () => {
    const { written, restore } = fakeTtyStdout();
    try {
      const view = renderApp();
      await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("type a task"));
      view.stdin.write(CTRL_T);
      await vi.waitFor(() => expect(written).toContain(MOUSE_ENABLE));
      view.unmount();
      expect(ttyWrites()).toContain(MOUSE_DISABLE);
      expect(written.join("")).not.toContain("\x1b[?1000l");
    } finally {
      restore();
    }
  });

  it("left to the mount (fast boot, a frame already queued), the input modes go on the stdout stream, never by a direct TTY write", async () => {
    const { written, restore } = fakeTtyStdout();
    try {
      const view = renderApp();
      await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("type a task"));
      await vi.waitFor(() =>
        expect(written.join("")).toContain(`\x1b[?2004h${KEYBOARD_ENHANCE_ENABLE}`),
      );
      expect(ttyWrites()).not.toContain("\x1b[?2004h");
      view.unmount();
      expect(ttyWrites()).toContain("\x1b[?2004l");
    } finally {
      disableKeyboardEnhance(process.stdout);
      restore();
    }
  });

  it("with the input modes already on before the first frame, the mount writes none of them, and the unmount still turns them off", async () => {
    const { written, restore } = fakeTtyStdout();
    try {
      enableKeyboardEnhance(process.stdout);
      written.length = 0;
      const view = render(
        <ChatApp
          controller={createMockTuiController({
            schedule: (fn) => {
              fn();
            },
          })}
          initialStatus={STATUS}
          columns={110}
          rows={30}
          inputModesEnabled
        />,
      );
      await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("type a task"));
      expect(ttyWrites()).not.toContain("\x1b[?2004h");
      expect(written.join("")).not.toContain(KEYBOARD_ENHANCE_ENABLE);
      view.unmount();
      expect(ttyWrites()).toContain("\x1b[?2004l");
      expect(written.join("")).toContain(KEYBOARD_ENHANCE_DISABLE);
    } finally {
      disableKeyboardEnhance(process.stdout);
      restore();
    }
  });
});

describe("idle Ctrl-C exit hint", () => {
  it("repeated idle presses show one HUD hint and add no transcript lines", async () => {
    const controller = createMockTuiController({
      schedule: (fn) => {
        fn();
      },
    });
    const stopSpy = vi.fn();
    const originalStop = controller.stop.bind(controller);
    controller.stop = () => {
      stopSpy();
      originalStop();
    };
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} rows={30} />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    const nowSpy = vi.spyOn(Date, "now");
    for (let press = 0; press < 3; press += 1) {
      nowSpy.mockReturnValue(1_000_000 + press * (IDLE_CTRL_C_EXIT_WINDOW_MS + 100));
      stdin.write(CTRL_C);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("press Ctrl-C again to exit"));
      await pause();
    }
    expect(stopSpy).not.toHaveBeenCalled();
    const frame = lastFrame() ?? "";
    expect(frame.split("press Ctrl-C again to exit").length - 1).toBe(1);
    expect(frame).not.toContain("(or type /exit)");
  });
});

describe("bare ! in the composer", () => {
  it("goes to the quick shell (which shows its help), never to the model", async () => {
    const controller = createMockTuiController({
      schedule: (fn) => {
        fn();
      },
    });
    const submitted: string[] = [];
    controller.submit = (text) => {
      submitted.push(text);
    };
    const shells: string[] = [];
    controller.runShell = (cmd) => {
      shells.push(cmd);
    };
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={110} rows={30} />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    stdin.write("!");
    await pause(COMPOSER_ALT_ENTER_MS + 50);
    stdin.write("\r");
    await vi.waitFor(() => expect(shells).toEqual([""]));
    expect(submitted).toEqual([]);
  });
});
