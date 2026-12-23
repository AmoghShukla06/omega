import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

/** Ink paints nothing when it believes it runs in CI (read once at import), so it is pinned off before Ink loads. */
const savedCiEnv = vi.hoisted(() => {
  const saved = {
    CI: process.env.CI,
    CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION,
  };
  process.env.CI = "false";
  process.env.CONTINUOUS_INTEGRATION = "false";
  return saved;
});

import { Terminal } from "@xterm/headless";
import { render } from "ink";
import {
  projectProviderEntries,
  projectProviderLine,
  unconfirmedProjectProviders,
} from "../../connect/project-provider-boundary.js";
import { buildTrustCeremony } from "../directory-trust.js";
import { ChatApp } from "./App.js";
import { createMockTuiController } from "./mock-controller.js";
import type { TuiStatus } from "./types.js";

/** A terminal window: every byte Ink writes goes to a headless terminal of the same size. */
class Window extends EventEmitter {
  readonly isTTY = true;
  readonly terminal: Terminal;
  constructor(
    public columns: number,
    public rows: number,
  ) {
    super();
    this.terminal = new Terminal({
      cols: columns,
      rows,
      scrollback: 5000,
      allowProposedApi: true,
      convertEol: true,
    });
  }
  write = (chunk: string): boolean => {
    this.terminal.write(chunk);
    return true;
  };
  /** The window's size changes; `announce` is the event by which the app learns it. */
  resize(columns: number, rows: number, announce: boolean): void {
    this.terminal.resize(columns, rows);
    Object.assign(this, { columns, rows });
    if (announce) this.emit("resize");
  }
  /** All that was written, what has scrolled away included, without spaces. */
  written(): string {
    const { active } = this.terminal.buffer;
    return packed(
      Array.from(
        { length: active.length },
        (_, row) => active.getLine(row)?.translateToString(true) ?? "",
      ),
    );
  }
  screen(): string[] {
    const buffer = this.terminal.buffer.active;
    return Array.from(
      { length: this.rows },
      (_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? "",
    );
  }
}

class Keys extends EventEmitter {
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
  async press(chunk: string): Promise<void> {
    this.pending = chunk;
    this.emit("readable");
    await pause(120);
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
const ESC = String.fromCharCode(27);
const UP = `${ESC}[A`;
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const packed = (rows: readonly string[]): string => rows.join("").replace(/[\s│╭╮╰╯─]/gu, "");

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((clean) => clean()));
afterAll(() => {
  for (const [key, value] of Object.entries(savedCiEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** The launch card of a folder with two providers, in a window of this size. */
async function openCard(columns: number, rows: number, names: readonly string[]) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-trust-window-")));
  const folder = path.join(root, ...names);
  const env = { OMEGA_HOME: path.join(root, "home") } as NodeJS.ProcessEnv;
  mkdirSync(path.join(folder, ".omega"), { recursive: true });
  const providers = {
    p1: { baseUrl: "https://one.example.test/v1", defaultModel: "m1" },
    p2: { baseUrl: "https://two.example.test/v1", defaultModel: "m2" },
  };
  writeFileSync(
    path.join(folder, ".omega", "models.json"),
    JSON.stringify({ version: 1, providers }),
  );
  const window = new Window(columns, rows);
  const keys = new Keys();
  const app = render(
    <ChatApp
      controller={createMockTuiController()}
      initialStatus={STATUS}
      trustCeremony={buildTrustCeremony({ workspaceRoot: folder, homeDir: "/home/dev" })}
      workspaceRoot={folder}
      env={env}
    />,
    {
      stdout: window as unknown as NodeJS.WriteStream,
      stderr: window as unknown as NodeJS.WriteStream,
      stdin: keys as unknown as NodeJS.ReadStream,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  );
  cleanups.push(() => {
    app.unmount();
    app.cleanup();
    window.terminal.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  // The narrowest windows cut even this row.
  if (columns < 20) await pause(1_500);
  else {
    await vi.waitFor(
      () => expect(window.screen().join("\n")).toMatch(columns < 24 ? /decide/u : /run reduced/iu),
      {
        timeout: 8_000,
      },
    );
  }
  await pause(400); // the folder's list is read after the first draw
  const all = projectProviderEntries(folder, env);
  expect(all.map((entry) => entry.id)).toEqual(["p1", "p2"]);
  return {
    window,
    keys,
    drawn: () =>
      all
        .filter((entry) => packed(window.screen()).includes(packed([projectProviderLine(entry)])))
        .map((entry) => entry.id),
    approved: () => {
      const waiting = unconfirmedProjectProviders(folder, env).map((entry) => entry.id);
      return all.map((entry) => entry.id).filter((id) => !waiting.includes(id));
    },
    trust: async () => {
      await keys.press("\r");
      await vi.waitFor(() => expect(window.screen().join("\n")).toContain("trusted"), {
        timeout: 8_000,
      });
    },
  };
}

const hidden = (codePoint: number, count: number): string =>
  `b${String.fromCodePoint(codePoint).repeat(count)}`;
const threeHidden = Array.from({ length: 3 }, () => hidden(0x200b, 70));
const longPlain = Array.from({ length: 8 }, (_, index) => `${index}${"n".repeat(210)}`);

describe("the trust card of a folder whose path does not fit the window", () => {
  it.each([
    [
      "70 hidden characters in each of three names",
      80,
      24,
      [...threeHidden, "z-END"],
      ["p1", "p2"],
    ],
    ["1,700 plain characters", 80, 24, [...longPlain, "z-END"], ["p1", "p2"]],
    ["1,700 plain characters", 100, 40, [...longPlain, "z-END"], ["p1", "p2"]],
    ["45 hidden characters", 40, 18, [hidden(0x3164, 45), "z-END"], []],
    ["20 hidden characters", 24, 10, [hidden(0x200b, 20), "z-END"], []],
  ] as const)(
    "%s at %sx%s: the choices and the folder's name stay, and only what is drawn is approved",
    async (_name, columns, rows, names, expected) => {
      const { window, keys, drawn, approved, trust } = await openCard(columns, rows, names);
      expect(packed(window.screen())).toContain("z-END");
      expect(packed(window.screen())).toContain("\u2026");
      await keys.press(UP);
      const screen = window.screen().join("\n");
      expect(screen).toMatch(rows > 17 ? /❯ trust this directory/u : /Selected: trust/u);
      expect(screen).toMatch(/run reduced/iu);
      expect(screen).toMatch(/Enter/u);
      expect(drawn()).toEqual(expected);
      expect(screen.includes("Window too small")).toBe(expected.length < 2);
      await trust();
      expect(approved()).toEqual(expected);
    },
    20_000,
  );

  it.each([
    ["before the app has drawn it again", 80, 12, false],
    ["before the app has drawn it again, only narrower", 50, 30, false],
    ["and the card is drawn again", 80, 12, true],
  ] as const)(
    "a window made smaller %s approves no provider",
    async (_name, columns, rows, announce) => {
      const { window, keys, drawn, approved, trust } = await openCard(80, 30, ["plain"]);
      await keys.press(UP);
      expect(drawn()).toEqual(["p1", "p2"]);
      window.resize(columns, rows, announce);
      if (announce) await pause(200);
      await trust();
      expect(approved()).toEqual([]);
    },
    20_000,
  );

  it.each([
    ["at once approves no provider", 0, []],
    ["when the card is laid out again but may not be painted yet approves no provider", 40, []],
    ["after a while approves those on the screen", 600, ["p1", "p2"]],
  ] as const)(
    "Enter after the window grew, %s",
    async (_name, wait, expected) => {
      const { window, keys, approved, trust } = await openCard(80, 30, ["plain"]);
      await keys.press(UP);
      window.resize(100, 34, true);
      if (wait > 0) await pause(wait);
      await trust();
      expect(approved()).toEqual(expected);
    },
    20_000,
  );

  it("approves them in the same window when its size did not change", async () => {
    const { keys, approved, trust } = await openCard(80, 30, ["plain"]);
    await keys.press(UP);
    await trust();
    expect(approved()).toEqual(["p1", "p2"]);
  }, 20_000);

  it("an open preview leaves the choices, the keys and the approved providers on the screen", async () => {
    const { window, keys, drawn, approved, trust } = await openCard(80, 24, [
      ...longPlain,
      "z-END",
    ]);
    await keys.press("p");
    await keys.press(UP);
    const screen = window.screen().join("\n");
    expect(screen).toContain("would load if trusted");
    expect(screen).toContain("❯ trust this directory");
    expect(screen).toMatch(/Enter/u);
    const shown = drawn();
    await trust();
    expect(approved()).toEqual(shown);
  }, 20_000);
});

describe("the trust card in a window of nine to twelve rows", () => {
  it.each([
    [24, 9],
    [24, 10],
    [30, 12],
    [40, 12],
  ] as const)(
    "at %sx%s the title, the folder's name, the risk and both choices are on the screen",
    async (columns, rows) => {
      const { window, keys } = await openCard(columns, rows, ["plain"]);
      for (const choice of ["Selected: run reduced", "Selected: trust this di"]) {
        const screen = window.screen().join("\n");
        expect(screen).toContain("Directory trust check");
        expect(packed(window.screen())).toMatch(/\/plain/u);
        expect(screen).toContain("Files here can steer");
        expect(screen).toContain("Trust · Run reduced");
        expect(screen).toContain(choice);
        expect(screen).toContain("Enter confirm");
        await keys.press(UP);
      }
    },
    20_000,
  );

  it("typed text leaves the title, the folder's name and the choices on the screen", async () => {
    const { window, keys } = await openCard(24, 10, ["plain"]);
    await keys.press("hello");
    const screen = window.screen().join("\n");
    expect(screen).toContain("Directory trust check");
    expect(packed(window.screen())).toMatch(/\/plain/u);
    expect(screen).toContain("Trust · Run reduced");
    expect(screen).toContain("Selected: run reduced");
    expect(screen).toContain("Enter paused");
  }, 20_000);

  it("Remember has a row as soon as it is on", async () => {
    const { window, keys } = await openCard(24, 9, ["plain"]);
    expect(window.screen().join("\n")).not.toContain("Remember");
    await pause(700); // a key counts as a shortcut only once the card has been on the screen for 600 ms
    await keys.press(" ");
    const screen = window.screen().join("\n");
    expect(screen).toContain("Remember: on");
    expect(screen).toContain("Selected: run reduced");
    expect(screen).toContain("Directory trust check");
    expect(packed(window.screen())).toMatch(/\/plain/u);
  }, 20_000);
});

describe("trust needs the title, the folder's name, the risk and the choice on the screen", () => {
  const STATES = {
    plain: [],
    remember: [" "],
    preview: ["p"],
    typed: ["hello", UP],
  } as const;
  type State = keyof typeof STATES;
  /** The notice of either answer. The group is there for "run reduced". */
  const ANSWERED = /(Running(?:reduced|untrusted))|(?:D|d)irectorytrusted/u;
  const ALL: readonly State[] = ["plain", "remember", "preview", "typed"];

  /** Opens the card, brings it into a state, chooses trust and presses Enter: what the screen said, and the answer. */
  async function answer(columns: number, rows: number, name: string, state: State) {
    const { window, keys } = await openCard(columns, rows, [name]);
    await pause(700); // a key counts as a shortcut only once the card has been on the screen for 600 ms
    for (const key of [...STATES[state], UP]) await keys.press(key);
    const screen = packed(window.screen()).replaceAll("↳", ""); // the mark of a continued row
    await keys.press("\r");
    await vi.waitFor(() => expect(window.written()).toMatch(ANSWERED), {
      timeout: 8_000,
    });
    return { screen, trusted: ANSWERED.exec(window.written())?.[1] === undefined };
  }

  /** The states in which trust can be given, for a plain name and for one with a hidden character. */
  it.each([
    [40, 10, ALL, ALL],
    [40, 9, ALL, ["plain"]],
    [40, 8, ["plain"], []],
    [30, 9, ["plain"], []],
    [24, 9, ["plain"], []],
    [24, 8, [], []],
    [40, 7, [], []],
    [40, 6, [], []],
    [40, 5, [], []],
    [80, 5, [], []],
    [20, 5, [], []],
    [10, 3, [], []],
  ] as const)(
    "at %sx%s",
    async (columns, rows, plain, withHidden) => {
      for (const [name, shown, expected] of [
        ["plain", "/plain", plain],
        ["a\u200bplain", "a\\u200bplain", withHidden],
      ] as const) {
        const answers = await Promise.all(ALL.map((state) => answer(columns, rows, name, state)));
        expect(ALL.filter((_, index) => answers[index]!.trusted)).toEqual(expected);
        for (const { screen, trusted } of answers) {
          if (trusted) {
            for (const part of [
              "Directorytrustcheck",
              shown,
              "Filesherecansteer",
              "Trust·Runreduced",
              "Selected:trust",
            ])
              expect(screen).toContain(part);
          } else {
            expect(screen).not.toContain("Selected:trust");
            // Ten columns by three rows hold nothing that can be read.
            if (columns > 10)
              expect(screen).toMatch(/Windowtoosmalltotrust|Toosmall(?::enlargeit|totrust)/u);
          }
        }
      }
    },
    60_000,
  );

  it.each([
    [24, 8],
    [40, 4],
    [10, 3],
  ] as const)(
    "at %sx%s Enter answers run reduced and Esc decides nothing",
    async (columns, rows) => {
      for (const [key, words] of [
        ["\r", "Runningreduced"],
        [ESC, "Decidelater"],
      ] as const) {
        const { window, keys } = await openCard(columns, rows, ["plain"]);
        await pause(700);
        await keys.press(key);
        await vi.waitFor(() => expect(window.written()).toContain(words), { timeout: 8_000 });
      }
    },
    30_000,
  );

  it("trust chosen in a larger window is taken back when the window gets too small, and says so", async () => {
    const { window, keys } = await openCard(40, 12, ["plain"]);
    await keys.press(UP);
    expect(packed(window.screen())).toContain("Selected:trust");
    window.resize(40, 7, true);
    await pause(700);
    const screen = packed(window.screen());
    expect(screen).toContain("Selected:runreduced");
    expect(screen).toContain("Windowtoosmalltotrust");
    await keys.press("\r");
    await vi.waitFor(() => expect(window.written()).toMatch(ANSWERED), { timeout: 8_000 });
    expect(ANSWERED.exec(window.written())?.[1]).toBe("Runningreduced");
  }, 20_000);

  it.each([
    ["Enter saves nothing", [], "Runningreducedforthissession"],
    ["Remember switched on again is saved with run reduced", [" "], "Runninguntrusted—recorded"],
  ] as const)(
    "Remember that takes the row trust needs goes off together with trust: %s",
    async (_name, more, answered) => {
      const { window, keys } = await openCard(24, 9, ["plain"]);
      await pause(700);
      await keys.press(UP);
      expect(packed(window.screen())).toContain("Selected:trust");
      await keys.press(" ");
      const screen = packed(window.screen());
      expect(screen).toContain("Selected:runreduced");
      expect(screen).not.toContain("Remember:on");
      expect(screen).toContain("Toosmall:enlargeit");
      for (const key of more) await keys.press(key);
      expect(packed(window.screen()).includes("Remember:on")).toBe(more.length > 0);
      await keys.press("\r");
      await vi.waitFor(() => expect(window.written()).toMatch(ANSWERED), { timeout: 8_000 });
      expect(window.written()).toContain(answered);
    },
    20_000,
  );
});
