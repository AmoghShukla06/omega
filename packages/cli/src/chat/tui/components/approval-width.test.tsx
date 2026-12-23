import { EventEmitter } from "node:events";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

/** Ink paints nothing interactive when it believes it runs in CI (read once at import): pin it off first. */
const savedCiEnv = vi.hoisted(() => {
  const saved = { CI: process.env.CI, CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION };
  process.env.CI = "false";
  process.env.CONTINUOUS_INTEGRATION = "false";
  return saved;
});

import { Terminal } from "@xterm/headless";
import { Box, cellsAtMost, render as inkRender } from "ink";
import stringWidth from "string-width";
import type { ReactElement } from "react";
import { buildTrustCeremony } from "../../directory-trust.js";
import { defaultTuiTheme } from "../theme.js";
import { ApprovalOverlay } from "./ApprovalOverlay.js";
import { mostCells } from "./approval-card-cells.js";
import {
  approvalCellWidth,
  shownCommandBytes,
  wrapApprovalPaint,
  wrapWords,
} from "./approval-card-text.js";
import { TrustPrompt } from "./TrustPrompt.js";

const ESC = String.fromCharCode(27);
const WARNING = "Hidden characters found.";
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
afterAll(() => {
  for (const [key, value] of Object.entries(savedCiEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** Width tables of this test's own: what a card shows may not depend on which of them a terminal uses. */
const is =
  (kind: RegExp) =>
  (point: number): boolean =>
    kind.test(String.fromCodePoint(point));
const ascii = (point: number): boolean => point < 0x7f;
const joins = is(/[\p{M}\p{Cf}]/u);
/** Letters that are one cell even where Greek, Cyrillic and part of the Latin letters take two, as in East Asian fonts. */
const narrow = is(
  /(?![éüßøł])[\p{Script=Latin}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Devanagari}\p{Script=Tamil}\p{Script=Thai}]/u,
);
const TABLES: Readonly<Record<string, (point: number) => 0 | 1 | 2>> = {
  "marks apart and symbols wide": (point) =>
    ascii(point) || (narrow(point) && !joins(point)) ? 1 : 2,
  "marks joined and symbols wide": (point) =>
    ascii(point) ? 1 : joins(point) ? 0 : narrow(point) ? 1 : 2,
  "every character in one cell": () => 1,
};

/** `tree` on the screen of a terminal with this width table, as one string per row. */
async function screenOf(
  tree: ReactElement,
  columns: number,
  rows: number,
  table: string,
): Promise<string[]> {
  const terminal = new Terminal({ cols: columns, rows, allowProposedApi: true, convertEol: true });
  const wcwidth = TABLES[table]!;
  terminal.unicode.register({
    version: table,
    wcwidth,
    charProperties: (point, before) => {
      const cells = wcwidth(point);
      const previous = (before >> 1) & 3;
      return cells === 0 && previous > 0 ? (previous << 1) | 1 : Math.max(1, cells) << 1;
    },
  });
  terminal.unicode.activeVersion = table;
  terminal.write(`${ESC}[?1049h${ESC}[H`);
  const stream = Object.assign(new EventEmitter(), {
    isTTY: true,
    columns,
    rows,
    write: (chunk: string) => {
      terminal.write(chunk);
      return true;
    },
    setRawMode() {},
    setEncoding() {},
    ref() {},
    unref() {},
    resume() {},
    pause() {},
    read: () => null,
  });
  const screen = (content?: ReactElement) => (
    <Box flexDirection="column" height={rows}>
      {content}
    </Box>
  );
  const instance = inkRender(screen(), {
    stdout: stream as unknown as NodeJS.WriteStream,
    stdin: stream as unknown as NodeJS.ReadStream,
    stderr: stream as unknown as NodeJS.WriteStream,
    exitOnCtrlC: false,
    patchConsole: false,
    maxFps: 0,
  });
  cleanups.push(() => {
    instance.unmount();
    instance.cleanup();
    terminal.dispose();
  });
  instance.rerender(screen(tree));
  await new Promise<void>((resolve) => terminal.write("", resolve));
  return Array.from(
    { length: rows },
    (_, y) => terminal.buffer.active.getLine(y)?.translateToString(true) ?? "",
  );
}
/** The text between the borders, without the ASCII spaces a wrap adds or takes, and with each code read back. */
const read = (rows: readonly string[]): string =>
  rows
    .map((row) =>
      row
        .replace(/^[║│]?\s*(?:\u21b3 )?/u, "")
        .replace(/[║│]?\s*$/u, "")
        .replaceAll(" ", ""),
    )
    .join("")
    .replace(/\\u(?:\{([0-9a-f]+)\}|([0-9a-f]{4}))/gu, (_, long, short) =>
      String.fromCodePoint(parseInt(long ?? short, 16)),
    );

const point = (...points: number[]): string => String.fromCodePoint(...points);
/** One sample of every kind of character, and whether a card writes it out as codes. */
const SAMPLES: readonly (readonly [name: string, sample: string, codes: boolean])[] = [
  ["Hangul fillers", point(0x3164, 0x115f, 0x1160, 0xffa0), true],
  ["spaces of other widths", point(0xa0, 0x2003, 0x202f, 0x205f, 0x3000), true],
  ["blank symbols", point(0x2800, 0x1d159, 0x16fe4), true],
  ["zero-width characters", point(0x200b, 0x2060, 0xfeff, 0xad, 0x34f), true],
  ["direction controls", point(0x202e, 0x2066, 0x200f, 0x61c, 0x2069), true],
  ["line separators", point(0x2028, 0x2029), true],
  ["variation selectors and tags", point(0xfe0f, 0xe0041, 0xe0100), true],
  ["circled numbers", point(0x3248, 0x324f, 0x2460, 0x24ff), false],
  ["single flag letters", `${point(0x1f1e6)} ${point(0x1f1ff)} `, false],
  ["hand signs and people", point(0x270c, 0x261d, 0x26f9, 0x1f3cb, 0x1f574, 0x1f590), false],
  ["joined emoji", "👨‍👩‍👧❤️👍🏽🇫🇷1️⃣", false],
  ["arrows, lines and dashes", "→⇒┼─■…—“”·×", false],
  ["symbols and private use", point(0x2603, 0x2318, 0x23ce, 0xe0b0, 0xf8ff), false],
  ["unassigned characters", point(0x378, 0x1fbff, 0x3ffff), false],
  ["digits of other scripts", "٣४๓５", false],
  ["accented, Greek and Cyrillic letters", "éüñßøłΩλЖщ", false],
  ["decomposed accents", "e\u0301u\u0308n\u0303", false],
  ["Chinese, Japanese and Korean", "短い行、長い行。한국어中文カナ㐀𠀀", false],
  ["Hangul parts", point(0x1100, 0x1161, 0x11a8, 0x3131), false],
  ["Hindi, Tamil and Thai", "नमस्ते दुनिया வணக்கம் สวัสดีน้ำ", false],
  ["Arabic and Hebrew", "مرحبا بالعالم שלום", false],
  ["joiners inside words", "می\u200cخواهم क्\u200dष", false],
];

const card = (command: string, columns: number, rows: number, extra = {}) => (
  <ApprovalOverlay
    theme={defaultTuiTheme}
    columns={columns}
    rows={rows}
    motion="off"
    onDecide={() => {}}
    request={{
      id: "A",
      command,
      risk: "high",
      kind: "command",
      allowedDecisions: ["deny", "once"],
      ...extra,
    }}
  />
);

describe.each(Object.keys(TABLES))("a card on a terminal with %s", (table) => {
  it.each(SAMPLES)("shows a whole command with %s", async (_, sample, codes) => {
    const command = `echo ${sample.repeat(Math.ceil(45 / [...sample].length))}; rm -rf ./keep-me`;
    for (const [columns, rows] of [
      [100, 34],
      [57, 40],
    ] as const) {
      const screen = await screenOf(card(command, columns, rows), columns, rows, table);
      expect(read(screen), `${columns} columns`).toContain(command.replaceAll(" ", ""));
      const joined = screen.join("").replace(/[\s║]/gu, "");
      expect(/\\u[0-9a-f{]/u.test(joined)).toBe(codes);
      if (codes) expect(screen.join(" ")).toContain(WARNING);
    }
  });

  it.each(SAMPLES)("shows a whole folder and what it loads with %s", async (_, sample, codes) => {
    const folder = `/work/${sample.replaceAll(" ", "").repeat(Math.ceil(40 / [...sample].length))}/keep-me`;
    const ceremony = { ...buildTrustCeremony({ workspaceRoot: "/work" }), directory: folder };
    const inventory = {
      directory: folder,
      total: 1,
      groups: [{ kind: "skills", label: "skills", items: [folder] }],
    } as const;
    const tree = (
      <TrustPrompt
        theme={defaultTuiTheme}
        ceremony={ceremony}
        inventory={inventory}
        columns={100}
        rows={44}
        onDecide={() => {}}
      />
    );
    const screen = await screenOf(tree, 100, 44, table);
    const shown = read(screen);
    expect(shown.split(folder).length - 1, "the folder and its skill").toBe(2);
    if (codes) expect(screen.join(" ")).toContain(WARNING);
    const short = await screenOf(
      <TrustPrompt
        theme={defaultTuiTheme}
        ceremony={ceremony}
        columns={50}
        rows={16}
        onDecide={() => {}}
      />,
      50,
      16,
      table,
    );
    expect(read(short)).toContain("/keep-me");
  });

  it("shows where a request comes from and runs, and its details", async () => {
    const filler = point(0x270c).repeat(50);
    const request = {
      origin: `lane ${filler} END1`,
      executionTarget: `host ${filler} END2`,
      detail: `cwd: ${filler} END3`,
    };
    const shown = read(await screenOf(card("ls", 80, 44, request), 80, 44, table));
    for (const text of Object.values(request)) expect(shown).toContain(text.replaceAll(" ", ""));
  });
});

describe("the measure of a card", () => {
  it("is never less than Ink's, and one cell only for ASCII and letters", () => {
    for (let code = 0x20; code <= 0x10ffff; code += code < 0x10000 ? 1 : 97) {
      if ((code >= 0x7f && code < 0xa0) || (code >= 0xd800 && code < 0xe000)) continue;
      const character = String.fromCodePoint(code);
      const cells = mostCells(character);
      if (
        cells < Math.max(stringWidth(character), cellsAtMost(character)) ||
        (cells === 1 && code > 0x7e && !/\p{L}/u.test(character))
      )
        expect.fail(`U+${code.toString(16)} counts as ${cells}`);
    }
    for (const [name, sample] of SAMPLES)
      expect(approvalCellWidth(sample), name).toBeGreaterThanOrEqual(cellsAtMost(sample));
  }, 30_000);

  it("wraps between words, and leaves text that fits alone", () => {
    expect(wrapApprovalPaint("a — b · c", 11)).toEqual(["a — b · c"]);
    // Two rows by string-width, the first of them one cell too long: its last word moves, and no row is left with it alone.
    expect(wrapApprovalPaint("a · b · c dd ee ff", 12)).toEqual(["a · b · c ", "dd ee ff"]);
    const rows = wrapApprovalPaint("one — two · three → four … five", 14);
    expect(rows.join("")).toBe("one — two · three → four … five");
    expect(rows.every((row) => approvalCellWidth(row) <= 14)).toBe(true);
    expect(
      rows.flatMap((row) => row.trim().split(" ")).filter((word) => /[a-z]/u.test(word)),
    ).toEqual(["one", "two", "three", "four", "five"]);
  });

  it("counts a hidden character as its own bytes, not as the code it is shown as", () => {
    const command = `a${point(0x3164)}b${point(0x202e)}\tc\nsecond`;
    const [first] = wrapWords("a\\u3164b\\u202e  c", 80);
    expect(shownCommandBytes(command, [first!])).toBe(
      Buffer.byteLength(command.split("\n")[0]!, "utf8"),
    );
    expect(shownCommandBytes(command, [first!, "second"])).toBe(Buffer.byteLength(command, "utf8"));
  });
});
