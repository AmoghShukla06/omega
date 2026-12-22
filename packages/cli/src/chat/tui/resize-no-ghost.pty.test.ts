import { EventEmitter } from "node:events";
import { createElement } from "react";
import { afterAll, describe, expect, it, vi } from "vitest";

const savedCiEnv = vi.hoisted(() => {
  const saved = { CI: process.env.CI, CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION };
  process.env.CI = "false";
  process.env.CONTINUOUS_INTEGRATION = "false";
  return saved;
});

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

import { render as inkRender } from "ink";
import { Terminal } from "@xterm/headless";
import { ChatApp } from "./App.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

afterAll(() => {
  for (const [key, value] of Object.entries(savedCiEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

class ResizableTerminalStdout extends EventEmitter {
  readonly isTTY = true;
  written = "";
  constructor(public columns: number, public rows: number, private readonly terminal: Terminal) {
    super();
  }
  write = (chunk: string): boolean => {
    this.written += chunk;
    this.terminal.write(chunk);
    return true;
  };
  resizeTo(cols: number, rows: number): void {
    this.columns = cols;
    this.rows = rows;
    this.terminal.resize(cols, rows);
    this.emit("resize");
  }
}

class KeyStdin extends EventEmitter {
  readonly isTTY = true;
  setRawMode(): void {}
  setEncoding(): void {}
  ref(): void {}
  unref(): void {}
  resume(): void {}
  pause(): void {}
  read(): string | null { return null; }
}

const STATUS: TuiStatus = {
  model: "sim-model", branch: "main", sandbox: true, turn: 0, inputTokens: 0, outputTokens: 0,
  costUsd: 0, costPriced: false, bgTasks: 0, busy: false, statusLabel: "ready"
};

function viewportText(terminal: Terminal): string {
  const buf = terminal.buffer.active;
  const lines: string[] = [];
  for (let y = 0; y < terminal.rows; y += 1) {
    lines.push(buf.getLine(buf.baseY + y)?.translateToString(true) ?? "");
  }
  return lines.join("\n");
}

describe("live terminal resize (120x36 -> 80x24 -> 120x36)", () => {
  it("reflows the composer cleanly with zero duplicate ghost composer boxes and zero scrollback wipes", async () => {
    const terminal = new Terminal({ cols: 120, rows: 36, scrollback: 500, convertEol: true, allowProposedApi: true });
    const stdout = new ResizableTerminalStdout(120, 36, terminal);
    const stdin = new KeyStdin();
    let handlers: TuiEventHandlers | undefined;
    const controller: ChatTuiController = {
      start(h) { handlers = h; },
      submit() {},
      interrupt() {},
      resolveApproval() {},
      stop() {}
    };

    const inst = inkRender(
      createElement(ChatApp, { controller, initialStatus: STATUS, onboarding: false }),
      { stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, stderr: stdout as unknown as NodeJS.WriteStream, exitOnCtrlC: false }
    );

    try {
      await vi.waitFor(() => expect(viewportText(terminal)).toContain("type a task, or /help"), { timeout: 5_000 });
      handlers?.onMessage({ id: "u1", role: "user", text: "hello resize check" });
      handlers?.onMessage({ id: "a1", role: "assistant", text: "Echo: hello resize check" });
      await vi.waitFor(() => expect(viewportText(terminal)).toContain("Echo: hello resize check"), { timeout: 5_000 });

      // Shrink from 120x36 to 80x24
      stdout.resizeTo(80, 24);
      await new Promise((r) => setTimeout(r, 250));
      const shrunk = viewportText(terminal);
      const shrunkCount = (shrunk.match(/type a task, or \/help/g) ?? []).length;
      expect(shrunkCount, `expected exactly 1 composer after shrink, got:\n${shrunk}`).toBe(1);
      expect(stdout.written).not.toContain("\x1b[3J");

      // Widen back to 120x36
      stdout.resizeTo(120, 36);
      await new Promise((r) => setTimeout(r, 250));
      const widened = viewportText(terminal);
      const widenedCount = (widened.match(/type a task, or \/help/g) ?? []).length;
      expect(widenedCount, `expected exactly 1 composer after widen, got:\n${widened}`).toBe(1);
      expect(stdout.written).not.toContain("\x1b[3J");
    } finally {
      inst.unmount();
      terminal.dispose();
    }
  }, 15_000);
});

describe("live terminal resize across 64 columns", () => {
  it.each([
    { name: "100 -> 60 -> 100", widths: [100, 60, 100] },
    { name: "100 -> 50 -> 60 -> 70 -> 100", widths: [100, 50, 60, 70, 100] },
    { name: "opened at 58, then 120", widths: [58, 120] },
  ])("keeps the banner and every row of the conversation on screen: $name", async ({ widths }) => {
    const [first, ...rest] = widths as [number, ...number[]];
    const terminal = new Terminal({ cols: first, rows: 60, scrollback: 500, convertEol: true, allowProposedApi: true });
    const stdout = new ResizableTerminalStdout(first, 60, terminal);
    let handlers: TuiEventHandlers | undefined;
    const controller: ChatTuiController = {
      start(h) { handlers = h; },
      submit() {},
      interrupt() {},
      resolveApproval() {},
      stop() {}
    };
    const inst = inkRender(
      createElement(ChatApp, { controller, initialStatus: STATUS, onboarding: false }),
      { stdout: stdout as unknown as NodeJS.WriteStream, stdin: new KeyStdin() as unknown as NodeJS.ReadStream, stderr: stdout as unknown as NodeJS.WriteStream, exitOnCtrlC: false }
    );
    const rows = [1, 2, 3].flatMap((turn) => [`question ${turn}`, `answer ${turn} first row`, `answer ${turn} last row`]);
    try {
      await vi.waitFor(() => expect(viewportText(terminal)).toContain("type a task, or /help"), { timeout: 5_000 });
      for (const turn of [1, 2, 3]) {
        handlers?.onMessage({ id: `u${turn}`, role: "user", text: `question ${turn}` });
        handlers?.onMessage({ id: `a${turn}`, role: "assistant", text: `answer ${turn} first row\n\nanswer ${turn} last row` });
      }
      await vi.waitFor(() => expect(viewportText(terminal)).toContain("answer 3 last row"), { timeout: 5_000 });
      for (const width of rest) {
        stdout.resizeTo(width, 60);
        await new Promise((r) => setTimeout(r, 250));
      }
      const screen = viewportText(terminal);
      expect(screen).toContain("Ω OMEGA");
      expect(rows.filter((row) => !screen.includes(row)), `missing from the screen:\n${screen}`).toEqual([]);
      expect(screen.match(/type a task, or \/help/g)).toHaveLength(1);
      expect(stdout.written).not.toContain("\x1b[3J");
    } finally {
      inst.unmount();
      terminal.dispose();
    }
  }, 15_000);
});
