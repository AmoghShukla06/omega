import { describe, it, expect } from "vitest";
import { isFileWritingToolCard } from "../first-touch-hints.js";
import { isFileWriterTool } from "./tool-diff-evidence.js";
import {
  formatTurnDuration,
  formatWorkedSeparator,
  formatToolOnlyTurnSummary,
  formatTokenCount,
  formatCostUsd,
  formatExitStats,
  filesTouchedInDiffs,
  countFilesTouched,
  writerCardDiffs,
  WORKED_SEPARATOR_MIN_MS,
  VERBOSE_RECEIPT_HINT,
} from "./turn-summary.js";

describe("formatTurnDuration", () => {
  it("bare seconds under a minute, no padding", () => {
    expect(formatTurnDuration(0)).toBe("0s");
    expect(formatTurnDuration(9_000)).toBe("9s");
    expect(formatTurnDuration(45_400)).toBe("45s");
  });
  it("zero-pads seconds once minutes are present", () => {
    expect(formatTurnDuration(123_000)).toBe("2m 03s"); // the packet's canonical example
    expect(formatTurnDuration(60_000)).toBe("1m 00s");
    expect(formatTurnDuration(600_000)).toBe("10m 00s");
  });
  it("hours pad minutes and seconds", () => {
    expect(formatTurnDuration(3_723_000)).toBe("1h 02m 03s");
  });
  it("clamps negative / non-finite to 0s", () => {
    expect(formatTurnDuration(-5000)).toBe("0s");
    expect(formatTurnDuration(Number.NaN)).toBe("0s");
  });
});

describe("formatWorkedSeparator", () => {
  it("renders the canonical multi-tool multi-agent line", () => {
    expect(formatWorkedSeparator({ elapsedMs: 123_000, tools: 4, agents: 2 })).toBe(
      "─ worked 2m 03s · 4 tools · 2 agents · /verbose for the receipt ─",
    );
  });
  it("omits the tools segment when no tools ran, keeps the verbose hint", () => {
    expect(formatWorkedSeparator({ elapsedMs: 30_000, tools: 0, agents: 0 })).toBe(
      "─ worked 30s · /verbose for the receipt ─",
    );
  });
  it("singularises one tool / one agent", () => {
    expect(formatWorkedSeparator({ elapsedMs: 20_000, tools: 1, agents: 1 })).toBe(
      "─ worked 20s · 1 tool · 1 agent · /verbose for the receipt ─",
    );
  });
  it("a short single-agent turn prints no separator", () => {
    expect(formatWorkedSeparator({ elapsedMs: 2_000, tools: 5, agents: 0 })).toBeUndefined();
    expect(formatWorkedSeparator({ elapsedMs: WORKED_SEPARATOR_MIN_MS - 1, tools: 0, agents: 0 })).toBeUndefined();
  });
  it("qualifies exactly at the min-ms boundary", () => {
    expect(formatWorkedSeparator({ elapsedMs: WORKED_SEPARATOR_MIN_MS, tools: 0, agents: 0 })).toContain("worked");
  });
  it("a short society turn (agents >= 1) always prints", () => {
    const line = formatWorkedSeparator({ elapsedMs: 500, tools: 0, agents: 3 });
    expect(line).toBe("─ worked 1s · 3 agents · /verbose for the receipt ─");
  });
  it("respects a custom minMs threshold", () => {
    expect(formatWorkedSeparator({ elapsedMs: 5_000, tools: 1, agents: 0 }, { minMs: 60_000 })).toBeUndefined();
    expect(formatWorkedSeparator({ elapsedMs: 5_000, tools: 1, agents: 0 }, { minMs: 1_000 })).toContain("1 tool");
  });
  it("clamps negative/fractional counts", () => {
    expect(formatWorkedSeparator({ elapsedMs: 20_000, tools: -3, agents: 1.9 })).toBe(
      "─ worked 20s · 1 agent · /verbose for the receipt ─",
    );
  });
  it("always ends with the verbose receipt hint", () => {
    const line = formatWorkedSeparator({ elapsedMs: 20_000, tools: 2, agents: 0 });
    expect(line?.includes(VERBOSE_RECEIPT_HINT)).toBe(true);
  });
});

describe("formatToolOnlyTurnSummary", () => {
  it("summarizes successful edits and commands without exposing tool names", () => {
    expect(formatToolOnlyTurnSummary([
      { name: "edit_file", ok: true },
      { name: "society:file_write", ok: true },
      { name: "terminal_exec", ok: true },
      { name: "elastic:terminal_exec", ok: true },
      { name: "terminal_exec", ok: false },
    ])).toBe("Edited 2 files, ran 2 commands.");
  });

  it("returns no summary when every tool failed", () => {
    expect(formatToolOnlyTurnSummary([{ name: "terminal_exec", ok: false }])).toBeUndefined();
  });

  it("keeps read and unclassified successful tools useful", () => {
    expect(formatToolOnlyTurnSummary([{ name: "file_read", ok: true }])).toBe("Read 1 file.");
    expect(formatToolOnlyTurnSummary([{ name: "web_search", ok: true }])).toBe("Completed 1 tool.");
  });
});

describe("formatTokenCount", () => {
  it("bare counts under 1000", () => {
    expect(formatTokenCount(0)).toBe("0");
    expect(formatTokenCount(842)).toBe("842");
  });
  it("k with one decimal below 100k, rounded above", () => {
    expect(formatTokenCount(12_340)).toBe("12.3k");
    expect(formatTokenCount(1_000)).toBe("1.0k");
    expect(formatTokenCount(150_000)).toBe("150k");
  });
  it("M for millions", () => {
    expect(formatTokenCount(1_200_000)).toBe("1.2M");
  });
  it("clamps negatives", () => {
    expect(formatTokenCount(-5)).toBe("0");
  });
});

describe("formatCostUsd", () => {
  it("4 decimals sub-dollar, 2 at/above a dollar", () => {
    expect(formatCostUsd(0.0421)).toBe("$0.0421");
    expect(formatCostUsd(12.345)).toBe("$12.35");
    expect(formatCostUsd(1)).toBe("$1.00");
  });
  it("clamps negatives to zero", () => {
    expect(formatCostUsd(-1)).toBe("$0.0000");
  });
});

describe("formatExitStats", () => {
  it("full line: tokens + priced cost + files", () => {
    expect(
      formatExitStats({ inputTokens: 12_300, outputTokens: 5_900, costUsd: 0.0421, costPriced: true, filesTouched: 3 }),
    ).toBe("─ 18.2k tokens · $0.0421 · 3 files touched ─");
  });
  it("qualifies a MANAGED session's dollars as the internal-rate meter, with the ledger command", () => {
    expect(
      formatExitStats({
        inputTokens: 12_300,
        outputTokens: 5_900,
        costUsd: 0.0421,
        costPriced: true,
        internalRateMeter: true,
        filesTouched: 3,
      }),
    ).toBe("─ 18.2k tokens · $0.0421 at internal rate (bill: `omega account usage`) · 3 files touched ─");
  });
  it("leaves a LOCAL session's dollars bare — it bills through no Omega ledger", () => {
    expect(
      formatExitStats({
        inputTokens: 12_300,
        outputTokens: 5_900,
        costUsd: 0.0421,
        costPriced: true,
        internalRateMeter: false,
        filesTouched: 3,
      }),
    ).toBe("─ 18.2k tokens · $0.0421 · 3 files touched ─");
  });
  it("omits cost when the run was not priced (honest meters)", () => {
    expect(
      formatExitStats({ inputTokens: 100, outputTokens: 100, costUsd: 5, costPriced: false, filesTouched: 1 }),
    ).toBe("─ 200 tokens · 1 file touched ─");
  });
  it("omits cost when priced but zero", () => {
    expect(
      formatExitStats({ inputTokens: 40, outputTokens: 10, costUsd: 0, costPriced: true, filesTouched: 0 }),
    ).toBe("─ 50 tokens ─");
  });
  it("singular file", () => {
    expect(
      formatExitStats({ inputTokens: 0, outputTokens: 0, costUsd: 0, costPriced: false, filesTouched: 1 }),
    ).toBe("─ 1 file touched ─");
  });
  it("returns undefined when there is nothing to state", () => {
    expect(
      formatExitStats({ inputTokens: 0, outputTokens: 0, costUsd: 0, costPriced: false, filesTouched: 0 }),
    ).toBeUndefined();
  });
});

describe("filesTouchedInDiffs / countFilesTouched", () => {
  it("extracts distinct b-side paths from git diffs", () => {
    const diffs = [
      "diff --git a/src/foo.ts b/src/foo.ts\nindex 111..222 100644\n--- a/src/foo.ts\n+++ b/src/foo.ts\n@@\n+added\n",
      "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@\n-old\n+new\n",
    ];
    expect(filesTouchedInDiffs(diffs)).toEqual(["src/foo.ts", "README.md"]);
    expect(countFilesTouched(diffs)).toBe(2);
  });
  it("dedupes the same file across multiple diffs/headers", () => {
    const diffs = [
      "diff --git a/x.ts b/x.ts\n+++ b/x.ts\n+a\n",
      "diff --git a/x.ts b/x.ts\n+++ b/x.ts\n+b\n",
    ];
    expect(filesTouchedInDiffs(diffs)).toEqual(["x.ts"]);
  });
  it("falls back to the +++ header when no git header is present", () => {
    const diffs = ["--- a/only.py\n+++ b/only.py\n@@\n+z\n"];
    expect(filesTouchedInDiffs(diffs)).toEqual(["only.py"]);
  });
  it("skips /dev/null deletion targets", () => {
    const diffs = ["diff --git a/gone.ts b/gone.ts\n--- a/gone.ts\n+++ /dev/null\n"];
    // git header still names the file; the +++ /dev/null is ignored, count stays right.
    expect(filesTouchedInDiffs(diffs)).toEqual(["gone.ts"]);
  });
  it("yields nothing for plain non-diff text (no false positives)", () => {
    expect(filesTouchedInDiffs(["hello world", "", "ok: read 3 lines"])).toEqual([]);
    expect(countFilesTouched(["totally not a diff"])).toBe(0);
  });
  it("handles CRLF line endings", () => {
    expect(filesTouchedInDiffs(["diff --git a/w.ts b/w.ts\r\n+++ b/w.ts\r\n+x\r\n"])).toEqual(["w.ts"]);
  });
});

/**
 * F28 follow-up — the exit "N files touched" and the first-touch baseline read EVERY tool card's output, so
 * a shell that printed `git diff` in a read-only session counted as touching files. Only writer cards count.
 */
describe("writerCardDiffs — only a writer's card is evidence of a touched file", () => {
  const shellGitDiff = [
    "diff --git a/calc.js b/calc.js",
    "--- a/calc.js",
    "+++ b/calc.js",
    "@@ -1 +1 @@",
    "-return a - b;",
    "+return a + b;",
  ].join("\n");
  const editDiff = "diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n-a\n+b";
  const helperDiff = "diff --git a/lib/y.ts b/lib/y.ts\n--- a/lib/y.ts\n+++ b/lib/y.ts\n@@ -1 +1 @@\n-c\n+d";
  const treeDiff = "diff --git a/old/untracked.md b/old/untracked.md\n--- a/old/untracked.md\n+++ b/old/untracked.md\n@@ -1 +1 @@\n-e\n+f";
  const messages = [
    { role: "user", text: "fix calc" },
    { role: "tool", tool: { name: "shell", output: shellGitDiff } },
    { role: "tool", tool: { name: "terminal_exec", output: shellGitDiff } },
    { role: "tool", tool: { name: "edit_file", output: editDiff } },
    { role: "tool", tool: { name: "society:edit_file", output: helperDiff } },
    { role: "tool", tool: { name: "diff", output: treeDiff } },
    { role: "tool", tool: { name: "file_write" } }, // a declined/failed write carries no output
  ];

  it("a shell or terminal that printed a diff touched nothing", () => {
    const shellOnly = messages.slice(0, 3);
    expect(filesTouchedInDiffs(writerCardDiffs(shellOnly, (t) => isFileWriterTool(t.name)))).toEqual([]);
    expect(filesTouchedInDiffs(writerCardDiffs(shellOnly, isFileWritingToolCard))).toEqual([]);
  });

  it("exit stats: the main agent's and a helper agent's writes count; `/diff` (the whole tree) does not", () => {
    expect(filesTouchedInDiffs(writerCardDiffs(messages, (t) => isFileWriterTool(t.name)))).toEqual(["src/x.ts", "lib/y.ts"]);
  });

  it("the /undo hint's count reads the main agent's writes only — the edits /undo can revert", () => {
    expect(filesTouchedInDiffs(writerCardDiffs(messages, isFileWritingToolCard))).toEqual(["src/x.ts"]);
  });
});
