/**
 * Rendered-ANSI proof for mid-line cursor highlights the character under the cursor
 * with SGR 7 inverse in place (zero inserted cell, zero phantom space on blink-off), preserves
 * paste-token accent tint, works cleanly under `plainTuiTheme` (bold+dim, zero color codes),
 * and falls back to `▍` on zero-width graphemes (e.g. U+200B) where SGR 7 would highlight 0 cells.
 *
 * Follows the same `FORCE_COLOR` + dynamic-import pattern as `MessageLine.command-diff-color.test.tsx`
 * so chalk initializes with 24-bit color enabled for this file only.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const COLD_IMPORT_BUDGET_MS = 60_000;
const LEFT = "\x1b[D";
const ANSI_RE = /\u001b\[([0-9;]*)m/gu;
const stripAnsi = (s: string): string => s.replace(ANSI_RE, "");

interface StyledCell {
  readonly ch: string;
  readonly inverse: boolean;
  readonly bold: boolean;
  readonly fg: string | undefined;
}

/**
 * Parse SGR styling per UTF-16 code unit in `line` without coupling assertions to Ink/Chalk's
 * exact open/close escape-sequence order.
 */
function parseAnsiCells(line: string): readonly StyledCell[] {
  const cells: StyledCell[] = [];
  let inverse = false;
  let bold = false;
  let fg: string | undefined;
  let lastIndex = 0;
  ANSI_RE.lastIndex = 0;
  for (let match = ANSI_RE.exec(line); match !== null; match = ANSI_RE.exec(line)) {
    for (let i = lastIndex; i < match.index; i += 1) {
      cells.push({ ch: line[i] ?? "", inverse, bold, fg });
    }
    const rawParams = match[1] ?? "";
    const params = rawParams.length === 0 ? [0] : rawParams.split(";").map(Number);
    for (let i = 0; i < params.length; i += 1) {
      const code = params[i] ?? 0;
      if (code === 0) {
        inverse = false;
        bold = false;
        fg = undefined;
      } else if (code === 1) {
        bold = true;
      } else if (code === 22) {
        bold = false;
      } else if (code === 7) {
        inverse = true;
      } else if (code === 27) {
        inverse = false;
      } else if (code === 39) {
        fg = undefined;
      } else if (code === 38 && params[i + 1] === 2) {
        fg = `38;2;${params[i + 2] ?? 0};${params[i + 3] ?? 0};${params[i + 4] ?? 0}`;
        i += 4;
      } else if (code === 38 && params[i + 1] === 5) {
        fg = `38;5;${params[i + 2] ?? 0}`;
        i += 2;
      } else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
        fg = String(code);
      }
    }
    lastIndex = match.index + match[0].length;
  }
  for (let i = lastIndex; i < line.length; i += 1) {
    cells.push({ ch: line[i] ?? "", inverse, bold, fg });
  }
  return cells;
}

/** Return the parsed SGR cells matching `needle` in `stripAnsi(line)`, or `undefined` if absent. */
function cellsOf(line: string, needle: string): readonly StyledCell[] | undefined {
  const plain = stripAnsi(line);
  const start = plain.indexOf(needle);
  if (start < 0) {
    return undefined;
  }
  return parseAnsiCells(line).slice(start, start + needle.length);
}

const rgbOf = (hex: string): string => {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (m === null) throw new Error(`not a hex colour: ${hex}`);
  return `38;2;${[m[1], m[2], m[3]].map((h) => Number.parseInt(String(h), 16)).join(";")}`;
};

describe("Composer — rendered ANSI mid-line cursor highlight", () => {
  const prevForceColor = process.env.FORCE_COLOR;
  const prevNoColor = process.env.NO_COLOR;
  let React: typeof import("react");
  let render: typeof import("ink-testing-library").render;
  let Composer: typeof import("./Composer.js").Composer;
  let defaultTuiTheme: typeof import("../theme.js").defaultTuiTheme;
  let plainTuiTheme: typeof import("../theme.js").plainTuiTheme;

  beforeAll(async () => {
    delete process.env.NO_COLOR;
    process.env.FORCE_COLOR = "3";
    React = await import("react");
    ({ render } = await import("ink-testing-library"));
    ({ Composer } = await import("./Composer.js"));
    ({ defaultTuiTheme, plainTuiTheme } = await import("../theme.js"));
  }, COLD_IMPORT_BUDGET_MS);

  afterAll(() => {
    if (prevForceColor === undefined) delete process.env.FORCE_COLOR;
    else process.env.FORCE_COLOR = prevForceColor;
    if (prevNoColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = prevNoColor;
  });

  function makeHarness(initial: string, theme: typeof defaultTuiTheme) {
    return function Harness() {
      const [value, setValue] = React.useState(initial);
      return React.createElement(Composer, {
        theme,
        value,
        onChange: setValue,
        onSubmit: () => {},
      });
    };
  }

  const rawPromptLine = (frame: string): string =>
    frame.split("\n").find((l) => stripAnsi(l).includes("›")) ?? "";

  it("inverts the character under the cursor on blink-on, restores normal text on blink-off, and re-shows on move", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const Harness = makeHarness("do", defaultTuiTheme);
      const { stdin, lastFrame, unmount } = render(React.createElement(Harness));
      const accentRgb = rgbOf(defaultTuiTheme.accent);

      await vi.waitFor(() =>
        expect(stripAnsi(rawPromptLine(lastFrame() ?? ""))).toContain("› do▍"),
      );

      // Move cursor left onto 'o': inverted with accent styling, zero inserted cell.
      stdin.write(LEFT);
      await vi.waitFor(() => {
        const cells = cellsOf(rawPromptLine(lastFrame() ?? ""), "› do");
        expect(cells?.[3]?.inverse).toBe(true);
      });
      const onLine = rawPromptLine(lastFrame() ?? "");
      expect(stripAnsi(onLine)).toContain("› do");
      expect(stripAnsi(onLine)).not.toContain("d o");
      expect(stripAnsi(onLine)).not.toContain("▍");
      const onCells = cellsOf(onLine, "› do")!;
      expect(onCells[2]).toMatchObject({ ch: "d", inverse: false });
      expect(onCells[3]).toMatchObject({ ch: "o", inverse: true, fg: accentRgb });

      // Blink-off: inverse clears, text remains "do" with zero phantom space.
      vi.advanceTimersByTime(500);
      await vi.waitFor(() => {
        const cells = cellsOf(rawPromptLine(lastFrame() ?? ""), "› do");
        expect(cells?.[3]?.inverse).toBe(false);
      });
      const offLine = rawPromptLine(lastFrame() ?? "");
      expect(stripAnsi(offLine)).toContain("› do");
      expect(stripAnsi(offLine)).not.toContain("d o");
      expect(stripAnsi(offLine)).not.toContain("▍");
      const offCells = cellsOf(offLine, "› do")!;
      expect(offCells[2]?.inverse).toBe(false);
      expect(offCells[3]?.inverse).toBe(false);

      // Moving left onto 'd' during a blink-off beat immediately illuminates 'd' with SGR 7.
      stdin.write(LEFT);
      await vi.waitFor(() => {
        const cells = cellsOf(rawPromptLine(lastFrame() ?? ""), "› do");
        expect(cells?.[2]?.inverse).toBe(true);
      });
      const movedLine = rawPromptLine(lastFrame() ?? "");
      expect(stripAnsi(movedLine)).toContain("› do");
      expect(stripAnsi(movedLine)).not.toContain("▍");
      const movedCells = cellsOf(movedLine, "› do")!;
      expect(movedCells[2]).toMatchObject({ ch: "d", inverse: true, fg: accentRgb });
      expect(movedCells[3]).toMatchObject({ ch: "o", inverse: false });
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps paste-token accent tint intact when the cursor sits on its leading '['", async () => {
    const token = "[pasted 8 lines — sent in full]";
    const initial = `fix ${token} now`;
    const Harness = makeHarness(initial, defaultTuiTheme);
    const { stdin, lastFrame, unmount } = render(React.createElement(Harness));
    const accentRgb = rgbOf(defaultTuiTheme.accent);

    // Wait for mount before stepping left past " now" (4 chars) and atomically onto the paste token's '['.
    await vi.waitFor(() => expect(stripAnsi(rawPromptLine(lastFrame() ?? ""))).toContain("now▍"));
    for (let i = 0; i < 5; i += 1) {
      stdin.write(LEFT);
    }
    await vi.waitFor(() => {
      const tokenCells = cellsOf(rawPromptLine(lastFrame() ?? ""), token);
      expect(tokenCells?.[0]?.inverse).toBe(true);
    });
    const line = rawPromptLine(lastFrame() ?? "");
    expect(stripAnsi(line)).toContain(`› ${initial}`);
    expect(stripAnsi(line)).not.toContain("▍");
    const tokenCells = cellsOf(line, token)!;
    expect(tokenCells[0]).toMatchObject({ ch: "[", inverse: true, fg: accentRgb });
    for (const cell of tokenCells.slice(1)) {
      expect(cell.inverse).toBe(false);
      expect(cell.fg).toBe(accentRgb);
    }
    unmount();
  });

  it("renders a mid-line cursor cleanly under plainTuiTheme (accent: 'bold', zero color codes) when SGR 7 is available", async () => {
    const Harness = makeHarness("do", plainTuiTheme);
    const { stdin, lastFrame, unmount } = render(React.createElement(Harness));
    await vi.waitFor(() => expect(stripAnsi(rawPromptLine(lastFrame() ?? ""))).toContain("› do▍"));
    stdin.write(LEFT);
    await vi.waitFor(() => {
      const cells = cellsOf(rawPromptLine(lastFrame() ?? ""), "› do");
      expect(cells?.[3]?.inverse).toBe(true);
    });
    const line = rawPromptLine(lastFrame() ?? "");
    expect(stripAnsi(line)).toContain("› do");
    expect(stripAnsi(line)).not.toContain("d o");
    expect(stripAnsi(line)).not.toContain("▍");
    const cells = cellsOf(line, "› do")!;
    expect(cells[2]).toMatchObject({ ch: "d", inverse: false, fg: undefined });
    expect(cells[3]).toMatchObject({ ch: "o", inverse: true, bold: true, fg: undefined });
    unmount();
  });

  it("falls back to a visible cursor glyph on zero-width graphemes (U+200B) even when SGR 7 is enabled", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const Harness = makeHarness("a\u200bb", defaultTuiTheme);
      const { stdin, lastFrame, unmount } = render(React.createElement(Harness));
      const accentRgb = rgbOf(defaultTuiTheme.accent);

      await vi.waitFor(() =>
        expect(stripAnsi(rawPromptLine(lastFrame() ?? ""))).toContain("› a\u200bb▍"),
      );

      // Step left onto 'b': regular cell uses in-place SGR 7 inverse with no extra glyph.
      stdin.write(LEFT);
      await vi.waitFor(() => {
        const cells = cellsOf(rawPromptLine(lastFrame() ?? ""), "› a\u200bb");
        expect(cells?.[4]?.inverse).toBe(true);
      });
      expect(stripAnsi(rawPromptLine(lastFrame() ?? ""))).not.toContain("▍");

      // Step left onto U+200B (0-width): falls back to visible '▍' on blink-on so the caret isn't invisible.
      stdin.write(LEFT);
      await vi.waitFor(() =>
        expect(stripAnsi(rawPromptLine(lastFrame() ?? ""))).toContain("› a▍\u200bb"),
      );
      const zwOnLine = rawPromptLine(lastFrame() ?? "");
      const zwCells = cellsOf(zwOnLine, "a▍\u200bb")!;
      expect(zwCells[1]).toMatchObject({ ch: "▍", inverse: false, fg: accentRgb });

      // Blink-off: clears '▍' without inserting a phantom space.
      vi.advanceTimersByTime(500);
      await vi.waitFor(() =>
        expect(stripAnsi(rawPromptLine(lastFrame() ?? ""))).not.toContain("▍"),
      );
      const zwOffPlain = stripAnsi(rawPromptLine(lastFrame() ?? ""));
      expect(zwOffPlain).toContain("› a\u200bb");
      expect(zwOffPlain).not.toContain("a \u200bb");
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});
