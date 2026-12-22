import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import { writeApprovalPreview } from "../../approval-edit-preview.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiApprovalDecision, TuiApprovalRequest } from "../types.js";
import { ApprovalOverlay } from "./ApprovalOverlay.js";
import {
  APPROVAL_REVIEW_REQUIRED_HINT,
  APPROVAL_UNREVIEWABLE_HINT,
} from "./approval-card-layout.js";

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const DOWN = "\u001b[B";

/** The card's text on one line, without colour or its frame. */
function readable(frame: string | undefined): string {
  return (frame ?? "")
    .replace(/\u001b\[[0-9;]*m/gu, "")
    .replace(/[║╔╗╚╝═]/gu, " ")
    .replace(/\s+/gu, " ");
}

const longEdit: TuiApprovalRequest = {
  id: "long-edit",
  command: "write docs/faq.md",
  detail: writeApprovalPreview(
    "docs/faq.md",
    undefined,
    Array.from({ length: 60 }, (_, i) => `answer ${i}`).join("\n"),
  ),
  risk: "moderate",
  factor: "file_edit",
  kind: "file_edit",
  fromLocalGate: true,
  workspaceContained: true,
  allowedDecisions: ["once", "session", "deny"],
};
const longShell: TuiApprovalRequest = {
  id: "long-shell",
  command: `printf '%s\\n' ${Array.from({ length: 110 }, (_, i) => `word${i}`).join(" ")}`,
  risk: "high",
  kind: "command",
  allowedDecisions: ["once", "deny"],
};

function open(request: TuiApprovalRequest, columns: number, rows: number) {
  const decisions: TuiApprovalDecision[] = [];
  const view = render(
    <ApprovalOverlay
      theme={defaultTuiTheme}
      request={request}
      columns={columns}
      rows={rows}
      onDecide={(decision) => decisions.push(decision)}
    />,
  );
  return { decisions, view, card: () => readable(view.lastFrame()) };
}

describe("arrows on a card whose hidden lines are not reviewed", () => {
  for (const [name, request, columns, rows] of [
    ["an edit at 80x24", longEdit, 80, 24],
    ["an edit at 120x40", longEdit, 120, 40],
    ["a cut command at 60x20", longShell, 60, 20],
  ] as const) {
    for (const [key, bytes] of [
      ["down", DOWN],
      ["Tab", "\t"],
      ["right", "\u001b[C"],
    ] as const) {
      it(`${name}: ${key} says to review first, and the key line does not offer the arrows`, async () => {
        const { card, decisions, view } = open(request, columns, rows);
        try {
          await pause(700);
          expect(card()).toContain("⏎ deny");
          expect(card()).not.toMatch(/↑\/↓ (?:or tab )?select/u);
          expect(card()).toContain("review");
          view.stdin.write(bytes);
          await pause(80);
          expect(card()).toContain(APPROVAL_REVIEW_REQUIRED_HINT);
          expect(card()).toContain("⏎ deny");
          // The Enter of a quick "arrow, Enter" was aimed at the approval: it says why, it does not deny.
          view.stdin.write("\r");
          await pause(80);
          expect(decisions).toEqual([]);
          expect(card()).toContain(APPROVAL_REVIEW_REQUIRED_HINT);
          view.stdin.write("\r");
          await pause(80);
          expect(decisions).toEqual(["deny"]);
        } finally {
          view.unmount();
        }
      });
    }
  }

  it("after the whole change was on screen, the arrow moves and Enter approves", async () => {
    const { card, decisions, view } = open(longEdit, 80, 24);
    try {
      await pause(700);
      view.stdin.write(DOWN);
      await pause(60);
      view.stdin.write("v");
      await pause(60);
      for (let page = 0; page < 12; page += 1) {
        view.stdin.write(" ");
        await pause(20);
      }
      view.stdin.write("q");
      await pause(60);
      expect(card()).toMatch(/↑\/↓ (?:or tab )?select/u);
      view.stdin.write(DOWN);
      await pause(60);
      expect(card()).toContain("⏎ once");
      expect(card()).not.toContain(APPROVAL_REVIEW_REQUIRED_HINT);
      view.stdin.write("\r");
      await pause(60);
      expect(decisions).toEqual(["once"]);
    } finally {
      view.unmount();
    }
  });

  it("a change that cannot be shown here says so", async () => {
    const { card, view } = open(
      {
        ...longEdit,
        detail: "@@ rewrites the file · 9000 → 9001 lines (too large to diff here) @@",
      },
      100,
      30,
    );
    try {
      await pause(700);
      view.stdin.write(DOWN);
      await pause(60);
      expect(card()).toContain(APPROVAL_UNREVIEWABLE_HINT);
    } finally {
      view.unmount();
    }
  });
});

describe("a highlight the person moved", () => {
  it("says why when a changed request puts it back on deny", async () => {
    const { card, decisions, view } = open(
      { ...longEdit, detail: "@@ -1 +1 @@\n-old\n+new" },
      100,
      30,
    );
    try {
      await pause(700);
      view.stdin.write(DOWN);
      await pause(60);
      expect(card()).toContain("⏎ allow edits this session");
      view.rerender(
        <ApprovalOverlay
          theme={defaultTuiTheme}
          request={longEdit}
          columns={80}
          rows={24}
          onDecide={(decision) => decisions.push(decision)}
        />,
      );
      await pause(80);
      expect(card()).toContain("⏎ deny");
      expect(card()).toContain(APPROVAL_REVIEW_REQUIRED_HINT);
      view.stdin.write("\r");
      await pause(60);
      expect(decisions).toEqual([]);
    } finally {
      view.unmount();
    }
  });
});
