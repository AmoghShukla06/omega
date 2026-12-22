import { render } from "ink-testing-library";
import { afterEach, describe, expect, it } from "vitest";
import { defaultTuiTheme } from "../theme.js";
import type { TuiApprovalDecision, TuiApprovalRequest } from "../types.js";
import { ApprovalOverlay } from "./ApprovalOverlay.js";
import {
  APPROVAL_TOO_SMALL_NOTICE,
  approvalCardRowBudget,
  approvalTooSmallRows,
  planApprovalView,
} from "./approval-card-layout.js";
import { wrapWords } from "./approval-card-text.js";

const DOWN = "\u001b[B";
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const plain = (frame: string | undefined): string => (frame ?? "").replace(/\u001b\[[0-9;]*m/g, "");
const flat = (frame: string | undefined): string => plain(frame).replace(/\s+/g, " ");

const deletion: TuiApprovalRequest = {
  id: "delete",
  command: "rm -rf build_tmp",
  risk: "recursive force-remove",
  kind: "shell",
  origin: "foreground",
  allowedDecisions: ["once", "deny"],
};
const toolCall: TuiApprovalRequest = {
  id: "tool",
  command: "echo",
  detail: '{"text":"hello"}',
  kind: "tool",
  origin: "foreground",
  risk: "this tool can change or destroy state, so every call is asked",
  allowedDecisions: ["once", "session", "always", "deny"],
};
const longCommand: TuiApprovalRequest = {
  id: "long",
  risk: "shell",
  kind: "shell",
  origin: "foreground",
  allowedDecisions: ["once", "deny"],
  command:
    "git log --oneline -20 && grep -rn needle packages/cli/src/chat --include=*.ts && cat package.json && echo done",
  detail: "cwd: /work/project\nreason: look around",
};
const edit: TuiApprovalRequest = {
  id: "edit",
  command: "src/app.ts",
  risk: "edit",
  kind: "file_edit",
  fromLocalGate: true,
  allowedDecisions: ["once", "session", "deny"],
  detail: "@@ -1,3 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n const c = 4;",
};

const views: Array<{ unmount: () => void }> = [];
afterEach(() => {
  for (const view of views.splice(0)) view.unmount();
});

function open(request: TuiApprovalRequest, columns: number, rows: number) {
  const decisions: TuiApprovalDecision[] = [];
  const card = (size: { columns: number; rows: number }) => (
    <ApprovalOverlay
      theme={defaultTuiTheme}
      request={request}
      motion="off"
      onDecide={(decision) => decisions.push(decision)}
      {...size}
    />
  );
  const view = render(card({ columns, rows }));
  views.push(view);
  return {
    view,
    decisions,
    resize: (size: { columns: number; rows: number }) => view.rerender(card(size)),
  };
}

const sizes: ReadonlyArray<readonly [number, number]> = [
  [40, 10],
  [30, 10],
  [40, 12],
  [60, 10],
  [60, 11],
  [80, 9],
];

describe("an approval card in a small window", () => {
  for (const [name, request, line] of [
    ["shell command", deletion, "rm -rf build_tmp"],
    ["long shell command", longCommand, "git log --oneline -20"],
    ["file edit", edit, "src/app.ts"],
  ] as const) {
    for (const [columns, rows] of sizes) {
      it(`keeps the risk, the ${name} and the choices on screen at ${columns}x${rows}, and can be approved`, async () => {
        const { view, decisions } = open(request, columns, rows);
        const check = (): void => {
          expect(plain(view.lastFrame()).split("\n").length).toBeLessThanOrEqual(
            approvalCardRowBudget(rows),
          );
          expect(flat(view.lastFrame())).toContain(`risk: ${request.risk.split(" ")[0]}`);
          expect(plain(view.lastFrame())).toContain(line);
          expect(flat(view.lastFrame())).toContain("deny");
          expect(flat(view.lastFrame())).toMatch(/⏎ (deny|once)/u);
        };
        await pause(680);
        check();
        if (/shows all|to view|review/u.test(flat(view.lastFrame()))) {
          view.stdin.write("v");
          await pause(40);
          for (let page = 0; page < 30; page += 1) {
            const [, from, to, total] = /lines (\d+)–(\d+) of (\d+)/u
              .exec(flat(view.lastFrame()))!
              .map(Number);
            expect(from!).toBeGreaterThan(0);
            expect(to!).toBeGreaterThanOrEqual(from!);
            expect(plain(view.lastFrame()).split("\n").length).toBeLessThanOrEqual(
              approvalCardRowBudget(rows),
            );
            if (to === total) break;
            view.stdin.write(" ");
            await pause(20);
          }
          view.stdin.write("q");
          await pause(140);
          check();
        }
        for (let step = 0; step < 4 && !flat(view.lastFrame()).includes("⏎ once"); step += 1) {
          view.stdin.write(DOWN);
          await pause(60);
        }
        expect(flat(view.lastFrame())).toContain("⏎ once");
        check();
        expect(decisions).toEqual([]);
        view.stdin.write("\r");
        await pause(60);
        expect(decisions).toEqual(["once"]);
      });
    }
  }

  it("names the tool, its arguments and every choice at 40x10", async () => {
    const { view } = open(toolCall, 40, 10);
    await pause(680);
    const frame = flat(view.lastFrame());
    for (const text of [
      "every call is asked",
      "from · foreground",
      "echo",
      '{"text":"hello"}',
      "esc deny",
      "1 once",
      "2 session",
      "3 always",
    ]) {
      expect(frame).toContain(text);
    }
  });

  it("asks for the second Enter of a saved rule at 40x10 before it takes it", async () => {
    const { view, decisions } = open(toolCall, 40, 10);
    await pause(680);
    view.stdin.write("3");
    await pause(60);
    expect(flat(view.lastFrame())).toContain("⏎ again saves “always”");
    expect(decisions).toEqual([]);
    view.stdin.write("\r");
    await pause(60);
    expect(decisions).toEqual(["always"]);
  });

  it("approves a long command at 40x10 only after every line of it was on screen", async () => {
    const command = Array.from({ length: 60 }, (_, index) => `step-${index} --flag value`).join(
      " && ",
    );
    const { view, decisions } = open({ ...longCommand, command }, 40, 10);
    await pause(700);
    expect(flat(view.lastFrame())).toMatch(/\+\d+ more · (v|ctrl-o) shows all/);
    view.stdin.write(DOWN);
    await pause(40);
    view.stdin.write("\r");
    await pause(40);
    expect(decisions).toEqual([]);
    expect(flat(view.lastFrame())).toContain("read it all first");
    view.stdin.write("\u000f");
    await pause(40);
    for (let page = 0; page < 80; page += 1) {
      view.stdin.write(" ");
      await pause(5);
    }
    view.stdin.write("q");
    await pause(40);
    view.stdin.write(DOWN);
    await pause(40);
    view.stdin.write("\r");
    await pause(40);
    expect(decisions).toEqual(["once"]);
  });

  it("opens on deny, also for an edit it shows whole", async () => {
    const { view, decisions } = open(edit, 60, 11);
    await pause(680);
    expect(flat(view.lastFrame())).toContain("⏎ deny");
    view.stdin.write("\r");
    await pause(60);
    expect(decisions).toEqual(["deny"]);
  });

  it("says the window is too small when nothing fits, and approves nothing until it is larger", async () => {
    const { view, decisions, resize } = open(deletion, 40, 6);
    await pause(680);
    expect(flat(view.lastFrame())).toContain(APPROVAL_TOO_SMALL_NOTICE);
    for (const key of ["1", DOWN, "\r"]) {
      view.stdin.write(key);
      await pause(60);
    }
    expect(decisions.filter((decision) => decision !== "deny")).toEqual([]);
    expect(plain(view.lastFrame()).split("\n").length).toBeLessThanOrEqual(
      approvalCardRowBudget(6),
    );
    resize({ columns: 80, rows: 24 });
    await pause(60);
    expect(flat(view.lastFrame())).toContain("rm -rf build_tmp");
    expect(flat(view.lastFrame())).not.toContain(APPROVAL_TOO_SMALL_NOTICE);
  });

  it("takes Esc as deny while the window is too small to show the request", async () => {
    const { view, decisions } = open(deletion, 40, 6);
    await pause(680);
    view.stdin.write("\u001b");
    await pause(120);
    expect(decisions).toEqual(["deny"]);
  });

  it("keeps what was read when the window grows after the review", async () => {
    const { view, decisions, resize } = open(edit, 40, 10);
    await pause(680);
    view.stdin.write("v");
    await pause(40);
    for (let page = 0; page < 6; page += 1) {
      view.stdin.write(" ");
      await pause(20);
    }
    view.stdin.write("q");
    await pause(140);
    resize({ columns: 40, rows: 14 });
    await pause(60);
    view.stdin.write(DOWN);
    await pause(60);
    view.stdin.write("\r");
    await pause(60);
    expect(decisions).toEqual(["once"]);
  });
});

describe("planApprovalView", () => {
  const body = wrapWords(Array.from({ length: 12 }, (_, i) => `word${i}`).join(" "), 6).map(
    (text) => ({ text }),
  );
  const page = (columns: number, rows: number, top: number) =>
    planApprovalView({
      columns,
      rows,
      body,
      bodyWidth: Math.max(1, columns - 7),
      top,
      headline: "Approval required · risk: shell",
      warnings: [],
      origins: ["from · foreground"],
      label: "the whole request",
      hint: "↑/↓ scroll · space/b page · v, q or esc back to the choice",
    });

  it("covers every row with valid ranges at every size that fits one", () => {
    for (const columns of [24, 30, 40, 60, 80, 120]) {
      for (let rows = 3; rows <= 30; rows += 1) {
        const seen = new Set<number>();
        let top = 0;
        for (let i = 0; i < body.length * 2; i += 1) {
          const view = page(columns, rows, top);
          if (!view.fits) {
            expect(view.count).toBe(0);
            break;
          }
          expect(view.count).toBeGreaterThan(0);
          for (let row = view.start; row < view.start + view.count; row += 1) seen.add(row);
          top = Math.min(
            Math.max(0, body.length - view.count),
            view.start + Math.max(1, view.count - 1),
          );
        }
        if (page(columns, rows, 0).fits) expect(seen.size).toBe(body.length);
      }
    }
  });

  it("keeps the frame while it leaves room for the request", () => {
    expect(page(80, 24, 0).framed).toBe(true);
    expect(page(40, 10, 0).framed).toBe(false);
  });
});

describe("approvalTooSmallRows", () => {
  it("never paints more rows than the window has, and always how to deny", () => {
    for (const columns of [12, 20, 30, 40, 80]) {
      for (let rows = 5; rows <= 12; rows += 1) {
        const painted = approvalTooSmallRows({
          columns,
          rows,
          headline: "Approval required · risk: shell",
          warning: "hidden characters",
          request: "rm -rf build_tmp",
        });
        expect(painted.length).toBeLessThanOrEqual(approvalCardRowBudget(rows));
        if (columns >= 20)
          expect(painted.map((row) => row.text).join(" ")).toMatch(/esc\s+to\s+deny/u);
      }
    }
  });
});
