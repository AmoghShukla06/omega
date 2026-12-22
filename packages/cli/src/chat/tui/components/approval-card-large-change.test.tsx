import { render } from "ink-testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultTuiTheme } from "../theme.js";
import type { TuiApprovalRequest } from "../types.js";
import { ApprovalOverlay } from "./ApprovalOverlay.js";
import { planApprovalCard, type ApprovalCardPlanInput } from "./approval-card-layout.js";
import { fitApprovalDiff } from "./approval-card-text.js";

// The characters the card's layout tokenizes: the work a repaint costs, whatever the machine.
const tokenized = vi.hoisted(() => ({ units: 0 }));
vi.mock("@alcalzone/ansi-tokenize", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alcalzone/ansi-tokenize")>();
  return {
    ...actual,
    tokenize: (...args: Parameters<typeof actual.tokenize>) => {
      tokenized.units += args[0].length;
      return actual.tokenize(...args);
    },
  };
});

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const plain = (frame: string | undefined): string => (frame ?? "").replace(/\u001b\[[0-9;]*m/g, "");
const words = (count: number): string =>
  Array.from({ length: count }, (_, i) => `w${String(i).padStart(6, "0")}`).join(" ");

const changes: ReadonlyArray<readonly [string, string]> = [
  [
    "a new file of 3,000 lines",
    [
      "@@ new file · 3000 lines @@",
      ...Array.from({ length: 3_000 }, (_, i) => `+${i},name ${i},value ${i * 7}`),
    ].join("\n"),
  ],
  ["one line of 150,000 characters", `@@ -1 +1 @@\n-old content\n+${words(18_750)}`],
  [
    "a long file with a change every third line",
    Array.from({ length: 3_000 }, (_, i) => (i % 3 === 0 ? `+add ${i}` : ` context ${i}`)).join(
      "\n",
    ),
  ],
];

function cardInput(detail: string, waitLine: string): ApprovalCardPlanInput {
  return {
    request: { command: "data/big.csv", detail, kind: "file_edit" },
    columns: 120,
    rows: 40,
    headline: {
      full: "⚠ Omega wants to change a file · a file edit",
      short: "Approval required · a file edit",
    },
    metaLines: 0,
    pills: [" esc deny ", " 1 once ", " 2 allow edits this session "],
    gloss: { text: "deny: do not make this change", notice: false },
    footer: {
      full: "↑/↓ or tab select · ⏎ deny · esc deny",
      tight: "↑/↓ select · ⏎ deny · esc deny",
    },
    waitLine,
    viewKey: true,
    previewLines: 12,
  };
}

let view: ReturnType<typeof render> | undefined;
beforeEach(() => {
  tokenized.units = 0;
});
afterEach(() => {
  view?.unmount();
  view = undefined;
});

describe("the approval card of a large change", () => {
  for (const [name, detail] of changes) {
    it(`does not lay out ${name} again when only the wait clock moved`, () => {
      const first = planApprovalCard(cardInput(detail, "waiting 1s"));
      tokenized.units = 0;
      const next = planApprovalCard(cardInput(detail, "waiting 2s"));
      expect(tokenized.units).toBeLessThan(10_000);
      expect(next.detail).toEqual(first.detail);
      expect(next.hidesChanges).toBe(true);
    });

    it(`answers each key without laying out ${name} again`, async () => {
      const request: TuiApprovalRequest = {
        id: name,
        command: "data/big.csv",
        detail,
        risk: "a file edit",
        kind: "file_edit",
        fromLocalGate: true,
        allowedDecisions: ["once", "session", "deny"],
      };
      view = render(
        <ApprovalOverlay
          theme={defaultTuiTheme}
          request={request}
          columns={120}
          rows={40}
          motion="off"
          onDecide={() => {}}
        />,
      );
      await pause(650);
      view.stdin.write("v");
      await pause(60);
      const first = /lines 1–\d+ of \d+/u.exec(plain(view.lastFrame()));
      expect(first).not.toBeNull();
      tokenized.units = 0;
      view.stdin.write(" ");
      await pause(60);
      expect(plain(view.lastFrame())).not.toContain(first![0]);
      // One page of rows is wrapped again, not the change (its size is 60,000 characters or more).
      expect(tokenized.units).toBeLessThan(25_000);
    });
  }

  it("keeps the context nearest to a change, on either side of it and never across a hunk header", () => {
    const lines = [
      "@@ -1,9 +1,9 @@",
      " a1",
      " a2",
      " a3",
      " a4",
      "-old",
      "+new",
      " b1",
      " b2",
      " b3",
      " b4",
      "@@ -40,4 +40,4 @@",
      " c1",
      " c2",
      " c3",
      "+more",
    ];
    const shown = (rows: number): string[] =>
      fitApprovalDiff(lines.join("\n"), 40, rows).rows.map((row) => row.text);
    expect(shown(15)).toEqual([
      "@@ -1,9 +1,9 @@",
      "⋯",
      " a3",
      " a4",
      "-old",
      "+new",
      " b1",
      " b2",
      "@@ -40,4 +40,4 @@",
      "⋯",
      " c2",
      " c3",
      "+more",
    ]);
    expect(shown(12)).toEqual([
      "@@ -1,9 +1,9 @@",
      "⋯",
      " a4",
      "-old",
      "+new",
      " b1",
      "@@ -40,4 +40,4 @@",
      "⋯",
      " c3",
      "+more",
    ]);
    expect(shown(6)).toEqual(["@@ -1,9 +1,9 @@", "-old", "+new", "@@ -40,4 +40,4 @@", "+more"]);
  });
});
