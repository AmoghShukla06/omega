import { describe, expect, it } from "vitest";
import { Box, Text, renderToString } from "ink";
import { Markdown } from "./components/Markdown.js";
import { plainTuiTheme } from "./theme.js";
import {
  MIN_LIVE_BLOCK_ROWS,
  estimateMarkdownRows,
  fitLiveBody,
  liveBlockRowBudget,
  liveRegionRowLimit,
  planLiveBlock,
  tailWrappedRows,
  textRowCount,
  wrapTextRows
} from "./live-viewport.js";

/** What Ink actually paints: the body sits in the live block's 2-cell indent, like StreamingAssistant. */
function paintedRows(text: string, columns: number): number {
  const frame = renderToString(
    <Box paddingLeft={2} flexDirection="column"><Markdown theme={plainTuiTheme} text={text} columns={columns} /></Box>,
    { columns }
  );
  return frame.split("\n").length;
}

function paintedTextRows(text: string, width: number): number {
  return renderToString(<Text wrap="wrap">{text}</Text>, { columns: width }).split("\n").length;
}

const CORPUS: readonly string[] = [
  "Here is code:\n\n```js\n" + Array.from({ length: 12 }, (_, i) => `const v${i} = ${i} * 2; // ${"x".repeat(i * 7)}`).join("\n") + "\n```\nDone.",
  "A paragraph that is long enough to wrap more than once at narrow widths, with **bold**, `code`, *italic* and a [link](https://example.com/some/long/path) inside it.",
  "# A heading that also runs long enough that it has to wrap onto another row at forty columns\n\nbody",
  "> a quoted remark that keeps going and going so that the quote bar has to wrap it across rows\n> second quote line",
  "- first bullet item with enough words to wrap around at the narrow width we test\n  - nested bullet also long enough to wrap when the terminal is narrow\n1. numbered item\n- [x] done task that is long enough to wrap at forty columns for sure\n- [ ] open task",
  "| name | value | notes |\n|---|---|---|\n" + Array.from({ length: 6 }, (_, i) => `| row${i} | ${i * i} | ${"note ".repeat(i + 1)}|`).join("\n"),
  "Line one\n\n---\n\nLine after a rule\n\n$$\nE = mc^2\n$$\n\nInline math $a^2 + b^2$ in prose.",
  "averyveryverylongtokenwithoutanyspacesthatmustbehardwrappedbyinkbecauseitisfarwiderthantheterminal ok",
  "```\n\n```\nstray empty fence above\n\n```diff\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n```",
  '{\n  "json": true,\n  "list": [1, 2, 3]\n}',
  "wide glyphs: 日本語のテキストが折り返されるかどうかを確認するための長い文章です。さらに続きます。",
  "exact fit edge " + "x".repeat(60) + " y " + "z".repeat(15),
  `![chart](./charts/${"quarter/".repeat(30)}total.png)`,
  `Before ![a ${"long ".repeat(60)}description](a.png) after, with enough words behind the picture to wrap again at the narrow width.`,
  `# ![logo](logo.png) Title\n> quoted ![q](${"q".repeat(200)}.png)\n- item ![i](${"i".repeat(200)}.png)\n  - [x] ![t](${"t".repeat(200)}.png) done`,
  `![inline](data:image/png;base64,${"QUJD".repeat(500)})\n\n![cut](data:image/png;base64,${"QUJD".repeat(500)}`,
  `| plot | notes |\n|---|---|\n| ![p](data:image/png;base64,${"QUJD".repeat(500)}) | ${"note ".repeat(20)}|\n| ![p](${"deep/".repeat(60)}p.png) | short |`,
  "[![build](https://example.com/build.svg)](https://example.com/ci) `![not](a-picture.png)`"
];

describe("live-viewport: row estimates match what Ink paints", () => {
  for (const columns of [40, 60, 80, 100, 120]) {
    it(`markdown bodies at ${columns} columns`, () => {
      for (const text of CORPUS) {
        expect({ text: text.slice(0, 40), rows: estimateMarkdownRows(text, columns - 2, columns) })
          .toEqual({ text: text.slice(0, 40), rows: paintedRows(text, columns) });
      }
    });
  }

  it("wrapped text rows mirror Ink's word wrap (a plain ceil under-counts)", () => {
    const text = `${"a".repeat(41)} ${"b".repeat(41)} ${"c".repeat(39)}`;
    expect(Math.ceil(text.length / 80)).toBe(2);
    expect(textRowCount(text, 80)).toBe(3);
    expect(textRowCount(text, 80)).toBe(paintedTextRows(text, 80));
    for (const width of [7, 13, 20, 33]) {
      for (const sample of ["", "short", "two  spaces  here and there", `x${"y".repeat(50)} z`, "a b c d e f g h i j k l m n o p", "trailing space " ]) {
        expect(textRowCount(sample, width)).toBe(paintedTextRows(sample === "" ? " " : sample, width));
      }
    }
  });

  it("a live body with a very long picture path keeps its text, and the picture is one row", () => {
    const stable = `Intro.\n![chart](data:image/png;base64,${"QUJD".repeat(2000)})`;
    const fit = fitLiveBody({ stable, pending: [], width: 38, columns: 40, maxRows: 5 });
    expect(fit).toMatchObject({ stable, hiddenLines: 0, rows: 2 });
  });

  it("a tail of wrapped rows re-wraps to exactly those rows", () => {
    const text = Array.from({ length: 80 }, (_, i) => `word${i}`).join(" ");
    const tail = tailWrappedRows(text, 30, 3, "▍");
    expect(tail.hiddenRows).toBeGreaterThan(0);
    expect(wrapTextRows(`${tail.text}▍`, 30)).toHaveLength(3);
    expect(tail.text.endsWith("word79")).toBe(true);
  });
});

describe("live-viewport: fitting the body", () => {
  const code = Array.from({ length: 30 }, (_, i) => `const v${i} = ${i};`);

  it("returns the body untouched when it fits", () => {
    const fit = fitLiveBody({ stable: "a\nb", pending: ["```js", "x"], width: 78, columns: 80, maxRows: 10 });
    expect(fit).toEqual({ stable: "a\nb", pending: ["```js", "x"], tailRows: [], hiddenLines: 0, rows: 4 });
  });

  it("gives the open block its tail first and hides the rest behind one note row", () => {
    const fit = fitLiveBody({ stable: "Here is code:\n", pending: ["```js", ...code], width: 78, columns: 80, maxRows: 10 });
    expect(fit.pending).toEqual(code.slice(-9));
    expect(fit.stable).toBe("");
    expect(fit.rows + 1).toBeLessThanOrEqual(10);
    expect(fit.hiddenLines).toBe(2 + 1 + 21); // "Here is code:" + blank, the fence opener, 21 code lines
  });

  it("re-opens a closed code block cut by the budget so its tail keeps the box", () => {
    const stable = ["Here is code:", "", "```js", ...code, "```", "Done."].join("\n");
    const fit = fitLiveBody({ stable, pending: [], width: 78, columns: 80, maxRows: 10 });
    expect(fit.stable.split("\n")[0]).toBe("```js");
    expect(fit.stable.endsWith("```\nDone.")).toBe(true);
    expect(fit.rows).toBe(9);
    expect(paintedRows(fit.stable, 80)).toBe(fit.rows);
  });

  it("shows the last rows of one block that alone is taller than the budget", () => {
    const paragraph = Array.from({ length: 200 }, (_, i) => `w${i}`).join(" ");
    const fit = fitLiveBody({ stable: paragraph, pending: [], width: 40, columns: 42, maxRows: 5 });
    expect(fit.tailRows).toHaveLength(4);
    expect(fit.tailRows.at(-1)).toContain("w199");
    expect(fit.hiddenLines).toBeGreaterThan(0);
  });
});

describe("live-viewport: sharing the block's budget", () => {
  it("derives the block budget from the terminal and the rest of the live region", () => {
    expect(liveBlockRowBudget(30, 6)).toBe(22);
    expect(liveBlockRowBudget(10, 30)).toBe(MIN_LIVE_BLOCK_ROWS);
  });

  it("limits the whole region to one row under the terminal", () => {
    expect(liveRegionRowLimit(30)).toBe(29); // Ink clears the screen only once a frame reaches `rows`
    expect(liveRegionRowLimit(24)).toBe(23);
  });

  it("folds an oversized tool lane and caps verbose thinking once the answer streams", () => {
    const plan = planLiveBlock({ maxRows: 20, settledCount: 4, toolRows: Array.from({ length: 12 }, () => 1), thinking: "verbose", thinkingTextRows: 40, hasAnswer: true, extraRows: 1 });
    // 17 rows after header + cursor → lane ≤ 8 (7 newest tools + the note), thinking 2 + 2, body the rest.
    expect(plan).toEqual({ settledShown: 0, toolsShown: 7, laneHidden: 9, laneNote: true, thinkingShown: true, thinkingTextRows: 2, bodyRows: 5 });
    const total = 2 + 1 + (plan.toolsShown + plan.settledShown + 1) + (2 + plan.thinkingTextRows) + plan.bodyRows;
    expect(total).toBeLessThanOrEqual(20);
  });

  it("holds a floor-sized budget: the lane, its note and thinking drop before the body's one row", () => {
    const toolRows = [1, 2, 1];
    const rowsOf = (plan: ReturnType<typeof planLiveBlock>, extraRows: number): number =>
      2 + extraRows + plan.settledShown + toolRows.slice(toolRows.length - plan.toolsShown).reduce((sum, r) => sum + r, 0)
      + (plan.laneNote ? 1 : 0) + (plan.thinkingShown ? 2 + plan.thinkingTextRows : 0) + plan.bodyRows;
    for (const thinking of ["none", "compact", "verbose"] as const) {
      for (const extraRows of [0, 1]) {
        for (let maxRows = MIN_LIVE_BLOCK_ROWS; maxRows <= 12; maxRows += 1) {
          const plan = planLiveBlock({ maxRows, settledCount: 2, toolRows, thinking, thinkingTextRows: 6, hasAnswer: true, extraRows });
          expect(rowsOf(plan, extraRows), JSON.stringify({ thinking, extraRows, maxRows, plan })).toBeLessThanOrEqual(maxRows);
          expect(plan.bodyRows).toBeGreaterThanOrEqual(1);
        }
      }
    }
    const floor = planLiveBlock({ maxRows: 4, settledCount: 0, toolRows: [1, 1], thinking: "none", thinkingTextRows: 0, hasAnswer: true, extraRows: 1 });
    expect(floor).toEqual({ settledShown: 0, toolsShown: 0, laneHidden: 2, laneNote: false, thinkingShown: false, thinkingTextRows: 0, bodyRows: 1 });
  });
});
