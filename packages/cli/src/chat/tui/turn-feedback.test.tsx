import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { render } from "ink-testing-library";
import { buildTrustCeremony } from "../directory-trust.js";
import { defaultTuiTheme } from "./theme.js";
import { TrustPrompt } from "./components/TrustPrompt.js";
import { answerLinks } from "./answer-links.js";
import { answerEvidence } from "./answer-evidence.js";
import { formatTuiTurnFailure } from "./turn-failure-disposition.js";
import { formatCostStatus } from "../cost-surface.js";
import { formatUsageStatus } from "../status-formatters.js";
import { priceChatTurn } from "../turn-cost.js";

describe("settled turn feedback", () => {
  it("keeps the target and decision together at 40x13", () => {
    const ceremony = buildTrustCeremony({
      workspaceRoot: "/work/short-project",
      homeDir: "/home/dev",
    });
    const view = render(
      <TrustPrompt
        ceremony={ceremony}
        columns={40}
        rows={13}
        theme={defaultTuiTheme}
        onDecide={() => {}}
      />,
    );
    const frame = view.lastFrame() ?? "";
    expect(frame.split("\n").length).toBeLessThanOrEqual(12);
    expect(frame).toContain("/work/short-project");
    expect(frame).toContain("Selected:");
    expect(frame).toContain("Remember: off");
    view.unmount();
  });
  it("reports failed and interrupted work separately even when history is compacted", () => {
    const outcomes = { submitted: 6, completed: 3, failed: 1, interrupted: 2 };
    const cost = { outcomes, priced: false, usd: 0, inputTokens: 23, outputTokens: 7 };
    const usage = formatUsageStatus({
      json: false,
      turn: 3,
      historyMessages: 2,
      cost,
      sentinel: {
        level: "ok",
        summary: "",
        repeatStreak: 0,
        stallStreak: 0,
        totalTokens: 30,
        totalCostUsd: 0,
      },
      backgroundTasks: [],
    });
    for (const line of [usage, formatCostStatus(cost, false)]) {
      expect(line).toContain("6 submitted · 3 completed · 2 interrupted · 1 failed");
      expect(line).toContain("not billed spend");
    }
    expect(
      priceChatTurn({ providerId: "ollama:qwen", usage: { inputTokens: 12 } })?.unpricedReason,
    ).toContain("local");
    expect(
      priceChatTurn({ providerId: "unknown:hosted", usage: { inputTokens: 12 } })?.unpricedReason,
    ).toContain("unknown");
  });
  it("does not take printed calls or unrelated results as evidence", () => {
    const request = "use the web_fetch tool";
    const result = { name: "web_fetch", ok: true, content: "ok" };
    const missing = answerEvidence(
      request,
      '~~~json\n{"tool":"web_fetch"}\n~~~',
      [{ ...result, name: "file_read" }],
      [],
    );
    expect(missing).toContain("not run");
    expect(missing).toContain("suggestion");
    expect(answerEvidence(request, "title", [result], [])).toContain("Tool ran");
    expect(answerEvidence(request, "title", [{ ...result, ok: false }], [])).toContain(
      "no tool result",
    );
  });
  it("lists bare links and existing workspace files, excluding outside paths", () => {
    const links = answerLinks(
      "https://example.org/news. `src/index.ts` ../core/package.json missing.json",
      fileURLToPath(new URL("../../../", import.meta.url)),
    );
    expect(links.map((link) => link.label)).toEqual(["https://example.org/news", "src/index.ts"]);
    expect(links[1]?.href).toMatch(/^file:/u);
  });
  it("resolves quoted paths with spaces and home-relative paths without leaving the workspace", () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-links-home-"));
    const workspace = path.join(home, "project");
    mkdirSync(path.join(workspace, "docs"), { recursive: true });
    writeFileSync(path.join(workspace, "docs", "My Report.pdf"), "report");
    writeFileSync(path.join(workspace, "notes.md"), "notes");
    try {
      const links = answerLinks(
        'See `docs/My Report.pdf`, "~/project/notes.md", and `~/outside.txt`.',
        workspace,
        [],
        home,
      );
      expect(links.map((link) => link.label)).toEqual(["docs/My Report.pdf", "~/project/notes.md"]);
      expect(links.map((link) => decodeURIComponent(new URL(link.href).pathname))).toEqual([
        path.join(workspace, "docs", "My Report.pdf"),
        path.join(workspace, "notes.md"),
      ]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
  it("keeps the line number of a quoted path with spaces", () => {
    const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-links-line-")));
    writeFileSync(path.join(workspace, "My notes.md"), "notes");
    writeFileSync(path.join(workspace, "a.ts"), "a");
    try {
      const links = answerLinks('See "My notes.md:12:3" and `a.ts:7`.', workspace);
      expect(
        links.map(({ label, filePath, line, column }) => ({ label, filePath, line, column })),
      ).toEqual([
        {
          label: "My notes.md:12:3",
          filePath: path.join(workspace, "My notes.md"),
          line: 12,
          column: 3,
        },
        { label: "a.ts:7", filePath: path.join(workspace, "a.ts"), line: 7, column: undefined },
      ]);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
  it("recognizes wrapped stream stalls without printing payloads", () => {
    const cause = Object.assign(new Error("private detail"), { code: "MODEL_STREAM_STALLED" });
    const text = formatTuiTurnFailure(new Error("private wrapper", { cause }), {
      elapsedMs: 45700,
      retries: 1,
    });
    expect(text).toMatch(/stream stalled[\s\S]*45\.7s · stream retries: 1[\s\S]*\/retry/);
    expect(text).not.toContain("private");
  });
});
