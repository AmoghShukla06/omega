import { EventEmitter } from "node:events";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

/**
 * Ink paints nothing interactive when it believes it runs in CI (`is-in-ci`, read once at import), which
 * would make this terminal-level test vacuous on a CI runner. Pin it off before Ink loads.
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
import { createMockTuiController } from "./mock-controller.js";
import type {
  ChatTuiController,
  TuiApprovalDecision,
  TuiApprovalRequest,
  TuiEventHandlers,
  TuiStatus,
} from "./types.js";

/**
 * An approval card in a small window while a turn runs: the rows of the running turn sit above the card, so
 * only the whole app shows whether the card's last row (the key line, a refusal's reason, the request for the
 * second Enter of a saved rule) is on screen. Read from a real terminal's screen, in both screen modes.
 */

afterAll(() => {
  for (const [key, value] of Object.entries(savedCiEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** A TTY-shaped stdout that feeds every byte Ink writes into a headless terminal of the same size. */
class TerminalStdout extends EventEmitter {
  readonly isTTY = true;
  constructor(
    readonly columns: number,
    readonly rows: number,
    private readonly terminal: Terminal,
  ) {
    super();
  }
  write = (chunk: string): boolean => {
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

const ESC = String.fromCharCode(27);
const DOWN = `${ESC}[B`;
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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

const newFile: TuiApprovalRequest = {
  id: "write",
  command: "notes/plan.md",
  risk: "edit",
  kind: "file_edit",
  fromLocalGate: true,
  origin: "foreground",
  allowedDecisions: ["once", "session", "deny"],
  detail: `@@ new file · 30 lines @@\n${Array.from({ length: 30 }, (_, i) => `+line ${i + 1} of the plan`).join("\n")}`,
};

const toolCall: TuiApprovalRequest = {
  id: "tool",
  command: "echo",
  detail: JSON.stringify({ text: "a long argument of the tool call ".repeat(12).trim() }),
  kind: "tool",
  origin: "foreground",
  risk: "this tool can change or destroy state, so every call is asked",
  allowedDecisions: ["once", "session", "always", "deny"],
};

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** The app with a turn that is thinking, and `request` waiting for its answer. */
async function openCard(
  request: TuiApprovalRequest,
  columns: number,
  rows: number,
  fullscreen: boolean,
  duringTurn: (handlers: TuiEventHandlers) => void = () => {},
) {
  const terminal = new Terminal({
    cols: columns,
    rows,
    scrollback: 1000,
    allowProposedApi: true,
    convertEol: true,
  });
  if (fullscreen) terminal.write(`${ESC}[?1049h${ESC}[H`);
  const stdout = new TerminalStdout(columns, rows, terminal);
  const stdin = new KeyStdin();
  const decisions: TuiApprovalDecision[] = [];
  let handlers: TuiEventHandlers | undefined;
  const base = createMockTuiController({ schedule: (fn) => fn() });
  const controller: ChatTuiController = {
    ...base,
    start(next) {
      handlers = next;
      return base.start(next);
    },
    resolveApproval: async (_id, decision) => {
      decisions.push(decision);
    },
  };
  const instance = inkRender(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={columns}
      rows={rows}
      fullscreen={fullscreen}
      env={{ OMEGA_TUI_FULLSCREEN_MOUSE: "0" }}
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
  /** The rows on screen, top to bottom. */
  const screen = (): string => {
    const buffer = terminal.buffer.active;
    return Array.from(
      { length: rows },
      (_, i) => buffer.getLine(buffer.baseY + i)?.translateToString(true) ?? "",
    ).join("\n");
  };
  const press = async (key: string, ms = 90): Promise<string> => {
    stdin.type(key);
    await pause(ms);
    return screen();
  };
  /** Wait until the screen shows `pattern`: how long a repaint takes depends on the machine. */
  const shows = (pattern: RegExp): Promise<void> =>
    vi.waitFor(() => expect(screen()).toMatch(pattern), { timeout: 3_000 });
  await vi.waitFor(() => expect(handlers).toBeDefined());
  await pause(60);
  handlers!.onMessage({ id: "ask", role: "user", text: "write the plan" });
  handlers!.onStatus({ busy: true, statusLabel: "thinking" });
  handlers!.onThinking({ text: "", streaming: true });
  duringTurn(handlers!);
  await pause(60);
  handlers!.onApproval(request);
  await vi.waitFor(() => expect(screen()).toMatch(/deny/u));
  await pause(700); // past the card's arming window
  return { screen, shows, press, decisions };
}

const SIZES: ReadonlyArray<readonly [number, number]> = [
  [40, 10],
  [60, 10],
  [60, 11],
  [40, 12],
  [60, 12],
  [60, 13],
  [80, 12],
  [80, 14],
  [80, 16],
];

const KEY_LINE = /review to\s+approve · ⏎ deny|⏎ deny · esc deny/u;
const REASON = /read it all first|review hidden lines first/u;
const ASKS_AGAIN = /again saves/u;

describe.each([
  ["full screen", true],
  ["scrollback", false],
])("an approval card in a small window during a turn (%s)", (_mode, fullscreen) => {
  it.each(SIZES)(
    "keeps its key line, its reasons and the full view's keys on screen at %ix%i",
    async (columns, rows) => {
      const { screen, shows, press, decisions } = await openCard(
        newFile,
        columns,
        rows,
        fullscreen,
      );
      expect(screen()).toContain("risk: edit");
      expect(screen()).toContain("notes/plan.md");
      await shows(KEY_LINE);
      // An arrow at a card that still hides lines says why the highlight stays.
      await press(DOWN);
      await shows(REASON);
      // The full view names its own keys, also on its last page.
      await press("v");
      await shows(/lines 1–/u);
      await shows(/q back|q or esc back/u);
      for (let page = 0; page < 40 && !/lines \d+–(\d+) of \1\b/u.test(screen()); page += 1)
        await press(" ", 40);
      await shows(/lines \d+–(\d+) of \1\b/u);
      await shows(/q back|q or esc back/u);
      await press("q");
      await shows(/⏎ deny/u);
      expect(decisions).toEqual([]);
    },
    20_000,
  );

  it.each(SIZES)(
    "takes the second Enter of a saved rule only from a screen that asks for it at %ix%i",
    async (columns, rows) => {
      const { screen, shows, press, decisions } = await openCard(
        toolCall,
        columns,
        rows,
        fullscreen,
      );
      // `v` is a key only while the card hides lines; on a card that shows the whole call there is nothing to page.
      if (/shows all|to view|review/u.test(screen())) {
        await press("v");
        for (let page = 0; page < 60 && !/lines \d+–(\d+) of \1\b/u.test(screen()); page += 1)
          await press(" ", 40);
        await press("q");
      }
      for (let step = 0; step < 3; step += 1) await press(DOWN);
      await shows(/⏎ always/u);
      await press("\r");
      expect(decisions).toEqual([]);
      await shows(ASKS_AGAIN);
      await press("\r");
      await vi.waitFor(() => expect(decisions).toEqual(["always"]));
    },
    20_000,
  );
});

describe("an approval card under a busy turn's rows", () => {
  it.each([
    [40, 10],
    [80, 14],
  ])(
    "keeps its key line at %ix%i however much the turn shows above it",
    async (columns, rows) => {
      const { shows, press } = await openCard(newFile, columns, rows, true, (handlers) => {
        for (let i = 1; i <= 4; i += 1)
          handlers.onTool({
            id: `t${i}`,
            name: "file_read",
            state: "running",
            detail: `src/file-${i}.ts`,
          });
        handlers.onStreamDelta(
          Array.from({ length: 12 }, (_, i) => `answer line ${i + 1}`).join("\n\n"),
        );
      });
      await shows(KEY_LINE);
      await press(DOWN);
      await shows(REASON);
    },
    20_000,
  );
});
