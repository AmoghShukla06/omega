import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Box, renderToString } from "ink";
import stringWidth from "string-width";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Markdown } from "./Markdown.js";
import { plainTuiTheme } from "../theme.js";

/** Every path given to a function of node:fs. */
const looked = vi.hoisted(() => [] as string[]);

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const recorded = Object.fromEntries(
    Object.entries(actual).map(([name, value]) => [
      name,
      typeof value === "function" && /^[a-z]/u.test(name)
        ? Object.assign((...args: unknown[]) => {
            looked.push(String(args[0]));
            return (value as (...a: unknown[]) => unknown)(...args);
          }, value)
        : value,
    ]),
  );
  return { ...recorded, default: recorded };
});

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const DATA_URI = `data:image/png;base64,${"QUJD".repeat(5000)}`;
const TERMINALS = ["iTerm.app", "WezTerm", "ghostty", "Apple_Terminal", ""];

/** The rows Ink paints for `text` as an answer, in its 2-cell indent. */
function rows(text: string, columns = 80): string[] {
  const frame = renderToString(
    <Box paddingLeft={2} flexDirection="column">
      <Markdown theme={plainTuiTheme} text={text} columns={columns} />
    </Box>,
    { columns },
  );
  return frame.split("\n");
}

function shown(text: string, columns = 80): string[] {
  return rows(text, columns).map((row) => row.trim());
}

describe("a picture in an answer", () => {
  beforeEach(() => {
    looked.length = 0;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(TERMINALS)(
    "is its description and path, whether or not the file exists (%s)",
    (terminal) => {
      const dir = mkdtempSync(path.join(tmpdir(), "omega-pictures-"));
      try {
        const png = path.join(dir, "p.png");
        writeFileSync(png, PNG);
        vi.stubEnv("TERM_PROGRAM", terminal);
        for (const name of ["TMUX", "STY", "SSH_CONNECTION", "SSH_TTY", "KITTY_WINDOW_ID"])
          vi.stubEnv(name, undefined);
        looked.length = 0;
        expect(shown(`![chart](${png})`, 200)).toEqual([`[image: chart · ${png}]`]);
        expect(shown(`![chart](file://${png})`, 200)).toEqual([`[image: chart · file://${png}]`]);
        expect(shown(`![chart](${dir}/missing.png)`, 200)).toEqual([
          `[image: chart · ${dir}/missing.png]`,
        ]);
        expect(shown("![chart](//host.invalid/share/p.png)")).toEqual([
          "[image: chart · //host.invalid/share/p.png]",
        ]);
        expect(
          looked.filter((entry) => entry.includes("p.png") || entry.includes("missing.png")),
        ).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  const LONG: readonly (readonly [string, string])[] = [
    ["a long description", `![${"word ".repeat(200)}](a.png)`],
    ["a long path", `![chart](./${"deep/".repeat(200)}total.png)`],
    ["both", `![${"word ".repeat(200)}](./${"deep/".repeat(200)}total.png)`],
    ["wide characters", `![${"図表".repeat(100)}](./${"図/".repeat(200)}図.png)`],
    ["a data: URI", `![chart](${DATA_URI})`],
    ["a data: URI cut off before its bracket", `![chart](${DATA_URI}`],
    ["a path with spaces and brackets", `![chart](./my plots/${"a b ".repeat(80)}plot (1).png)`],
  ];

  it.each(LONG)("is one row inside the terminal: %s", (_name, text) => {
    for (const columns of [12, 20, 24, 40, 80, 120]) {
      const painted = rows(text, columns);
      expect({ columns, painted }).toMatchObject({
        painted: [expect.stringContaining(columns < 20 ? "[" : "[image: ")],
      });
      expect(stringWidth(painted[0]!)).toBeLessThanOrEqual(columns);
    }
  });

  it.each(LONG)("is one row in a heading, a quote and a list: %s", (_name, text) => {
    for (const columns of [24, 40, 80]) {
      expect(rows(`# ${text}`, columns)).toHaveLength(1);
      expect(shown(`> ${text}`, columns)).toEqual([expect.stringMatching(/^│ \[image: /u)]);
      expect(shown(`- ${text}`, columns)).toEqual([expect.stringMatching(/^• \[image: /u)]);
      expect(shown(`  - [x] ${text}`, columns)).toEqual([expect.stringMatching(/^☑ \[image: /u)]);
    }
  });

  it.each(LONG)("is one row in a table: %s", (_name, text) => {
    if (!text.endsWith(")")) return; // a cell ends at its bar
    for (const columns of [40, 80, 120]) {
      const painted = rows(`| plot | n |\n|---|---|\n| ${text} | 1 |`, columns);
      expect(painted).toHaveLength(3);
      for (const row of painted) expect(stringWidth(row)).toBeLessThanOrEqual(columns);
    }
  });

  it("keeps the start and the end of a long path, and the kind of a data: URI without its bytes", () => {
    expect(shown(`![chart](./start/${"deep/".repeat(200)}total.png)`, 60)[0]).toMatch(
      /^\[image: chart · \.\/start\/.*….*\/total\.png\]$/u,
    );
    expect(shown(`![chart](${DATA_URI})`)).toEqual(["[image: chart · data:image/png;base64,…]"]);
    expect(shown("![](a.png)")).toEqual(["[image: untitled · a.png]"]);
  });

  it("still names the file in a very narrow row or table cell", () => {
    expect(shown("![chart](some/deep/path/total.png)", 14)).toEqual(["[som…al.png]"]);
    expect(
      shown(
        "| plot | n |\n|---|---|\n| ![chart](some/deep/path/total.png) | note note note |",
        24,
      ).join("\n"),
    ).toContain("al.png]");
  });

  it("has a row of its own between the text around it", () => {
    expect(shown("Before ![one](1.png) between **bold** ![two](2.png) after.")).toEqual([
      "Before",
      "[image: one · 1.png]",
      "between bold",
      "[image: two · 2.png]",
      "after.",
    ]);
    expect(shown("[![build](build.svg)](./ci.md)")).toEqual([
      "[image: build · build.svg]",
      "./ci.md",
    ]);
  });

  it("shows no control, escape or direction characters of its description and path", () => {
    const text =
      "![a\u001b]0;title\u0007b\u202ec\td](x\u001b[2J\u0000\u009b1m\u200b/\u2066y\r.png)";
    expect(shown(text)).toEqual(["[image: abc d · x/y.png]"]);
    expect(shown(`| p |\n|---|\n| ${text} |`).at(-1)).toBe("[image: abc d · x/y.png]");
  });

  it("leaves a picture in code as code", () => {
    expect(shown("Write `![alt](a.png)` here")).toEqual(["Write ![alt](a.png) here"]);
    expect(shown("```\n![alt](a.png)\n```", 40).join("\n")).toContain("![alt](a.png)");
  });
});
