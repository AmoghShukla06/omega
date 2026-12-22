import { EventEmitter } from "node:events";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

/**
 * Ink paints no repainting region (and so no cursor) when it believes it runs in CI (`is-in-ci`,
 * read once at import). Pin it off for this file before Ink loads; the original values come back
 * afterwards.
 */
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

const SHOW_CURSOR = "\u001b[?25h";
const HIDE_CURSOR = "\u001b[?25l";

/** A TTY-shaped stdout that feeds every byte Ink writes into a headless terminal of the same size. */
class TerminalStdout extends EventEmitter {
  readonly isTTY = true;
  written = "";
  constructor(
    readonly columns: number,
    readonly rows: number,
    private readonly terminal: Terminal,
  ) {
    super();
  }
  write = (chunk: string): boolean => {
    this.written += chunk;
    this.terminal.write(chunk);
    return true;
  };
}

/** A TTY-shaped stdin the test types into: Ink pulls each chunk with `read()` after a `readable` event. */
class KeyStdin extends EventEmitter {
  readonly isTTY = true;
  private pending: string | null = null;
  setRawMode(): void {}
  setEncoding(): void {}
  ref(): void {}
  unref(): void {}
  resume(): void {}
  pause(): void {}
  read(): string | null {
    const chunk = this.pending;
    this.pending = null;
    return chunk;
  }
  type(chunk: string): void {
    this.pending = chunk;
    this.emit("readable");
  }
}

const STATUS: TuiStatus = {
  model: "sim-model",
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

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function viewportRows(terminal: Terminal): string[] {
  const buffer = terminal.buffer.active;
  return Array.from(
    { length: terminal.rows },
    (_, i) => buffer.getLine(buffer.baseY + i)?.translateToString(true) ?? "",
  );
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function mount(columns: number, rows: number) {
  const terminal = new Terminal({
    cols: columns,
    rows,
    scrollback: 1000,
    allowProposedApi: true,
    convertEol: true,
  });
  const stdout = new TerminalStdout(columns, rows, terminal);
  const stdin = new KeyStdin();
  let handlers: TuiEventHandlers | undefined;
  const controller: ChatTuiController = {
    start(h) {
      handlers = h;
      h.onStatus({ statusLabel: "ready", busy: false });
    },
    stop() {},
    submit() {},
    interrupt() {},
    resolveApproval() {},
  };
  const instance = inkRender(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={columns}
      rows={rows}
      keymapStore={{ load: () => ({}), save: () => {} }}
      detectReusableLogins={() => []}
    />,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: stdout as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  );
  cleanups.push(() => {
    instance.unmount();
    instance.cleanup();
    terminal.dispose();
  });
  await vi.waitFor(() => expect(viewportRows(terminal).join("\n")).toContain("type a task"));
  return { terminal, stdout, stdin, handlers: () => handlers! };
}

/** The terminal's cursor is right after `before` on the composer row (the row holding the prompt). */
function expectCursorAfter(
  h: Awaited<ReturnType<typeof mount>>,
  rowText: string,
  before: string,
): void {
  const rows = viewportRows(h.terminal);
  const row = rows.findIndex((text) => text.includes(rowText));
  expect(row).toBeGreaterThanOrEqual(0);
  const buffer = h.terminal.buffer.active;
  expect({ x: buffer.cursorX, y: buffer.cursorY }).toEqual({
    x: rows[row]!.indexOf(before) + before.length,
    y: row,
  });
}

async function runLine(
  h: Awaited<ReturnType<typeof mount>>,
  line: string,
  receipt: string,
): Promise<void> {
  h.stdin.type(line);
  await pause(60);
  h.stdin.type("\r");
  await vi.waitFor(() => expect(viewportRows(h.terminal).join("\n")).toContain(receipt));
}

describe("the hardware cursor option", () => {
  it("is visible at the composer caret by default and /ime off hides it", async () => {
    const h = await mount(90, 30);
    h.stdin.type("hello");
    await vi.waitFor(
      () => {
        const rows = viewportRows(h.terminal);
        const row = rows.findIndex((text) => text.includes("› hello"));
        expect(row).toBeGreaterThanOrEqual(0);
        expect(h.terminal.buffer.active.cursorX).toBe(rows[row]!.indexOf("› hello") + "› hello".length);
      },
      { timeout: 4000 },
    );
    expect(h.stdout.written).toContain(SHOW_CURSOR);
    h.stdin.type("\u0005");
    await pause(60);
    h.stdin.type("\u0015");
    await pause(60);
    await runLine(h, "/ime off", "IME cursor off");
    expect(h.stdout.written.lastIndexOf(HIDE_CURSOR)).toBeGreaterThan(h.stdout.written.lastIndexOf(SHOW_CURSOR));
  });

  it("/access on shows the terminal cursor at the composer's insertion point, and /access off hides it again", async () => {
    const h = await mount(90, 30);
    expect(h.stdout.written).toContain(SHOW_CURSOR);
    await runLine(h, "/ime off", "IME cursor off");

    await runLine(h, "/access on", "accessibility on");
    h.stdin.type("hello");
    await vi.waitFor(
      () => {
        const rows = viewportRows(h.terminal);
        const row = rows.findIndex((text) => text.includes("› hello"));
        expect(row).toBeGreaterThanOrEqual(0);
        const buffer = h.terminal.buffer.active;
        expect({ x: buffer.cursorX, y: buffer.cursorY }).toEqual({
          x: rows[row]!.indexOf("› hello") + "› hello".length,
          y: row,
        });
      },
      { timeout: 4000 },
    );
    expect(h.stdout.written).toContain(SHOW_CURSOR);

    // A running turn streams text above the composer: the cursor stays on the draft as the frame grows.
    h.handlers().onStatus({ busy: true, statusLabel: "thinking" });
    for (let chunk = 0; chunk < 12; chunk += 1) {
      h.handlers().onStreamDelta(`streamed line ${chunk}\n`);
      await pause(15);
    }
    await vi.waitFor(
      () => {
        expect(viewportRows(h.terminal).join("\n")).toContain("streamed line 11");
        expectCursorAfter(h, "\u203a hello", "\u203a hello");
      },
      { timeout: 4000 },
    );
    h.handlers().onStreamEnd();
    h.handlers().onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
    await pause(200);

    // Move the caret left: the terminal cursor follows it.
    h.stdin.type("\u001b[D");
    await vi.waitFor(
      () => {
        const rows = viewportRows(h.terminal);
        const row = rows.findIndex((text) => text.includes("› hell"));
        expect(row).toBeGreaterThanOrEqual(0);
        expect(h.terminal.buffer.active.cursorX).toBe(
          rows[row]!.indexOf("› hell") + "› hell".length,
        );
      },
      { timeout: 4000 },
    );

    h.stdin.type("\u0005"); // Ctrl-E to the end of the line, then Ctrl-U clears the draft
    await pause(60);
    h.stdin.type("\u0015");
    await pause(60);
    await runLine(h, "/access off", "accessibility off");
    h.stdin.type("x");
    await vi.waitFor(
      () => {
        expect(h.stdout.written.lastIndexOf(HIDE_CURSOR)).toBeGreaterThan(
          h.stdout.written.lastIndexOf(SHOW_CURSOR),
        );
      },
      { timeout: 4000 },
    );
  });
});
