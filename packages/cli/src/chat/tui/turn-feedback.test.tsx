import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { approvalDeclineReason } from "../approval-decline-copy.js";
import { formatCostStatus } from "../cost-surface.js";
import { formatUsageStatus } from "../status-formatters.js";
import { priceChatTurn } from "../turn-cost.js";

describe("settled turn feedback", () => {
  it("keeps the target and decision together at 40x13", () => {
    const ceremony = buildTrustCeremony({ workspaceRoot: "/work/short-project", homeDir: "/home/dev" });
    const view = render(<TrustPrompt ceremony={ceremony} columns={40} rows={13} theme={defaultTuiTheme} onDecide={() => {}} />);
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
    const usage = formatUsageStatus({ json: false, turn: 3, historyMessages: 2, cost,
      sentinel: { level: "ok", summary: "", repeatStreak: 0, stallStreak: 0, totalTokens: 30, totalCostUsd: 0 }, backgroundTasks: [] });
    for (const line of [usage, formatCostStatus(cost, false)]) {
      expect(line).toContain("6 submitted · 3 completed · 2 interrupted · 1 failed");
      expect(line).toContain("not billed spend");
    }
    expect(priceChatTurn({ providerId: "ollama:qwen", usage: { inputTokens: 12 } })?.unpricedReason).toContain("local");
    expect(priceChatTurn({ providerId: "unknown:hosted", usage: { inputTokens: 12 } })?.unpricedReason).toContain("unknown");
  });
  it("does not take printed calls or unrelated results as evidence", () => {
    const request = "use the web_fetch tool";
    const result = { name: "web_fetch", ok: true, content: "ok" };
    const missing = answerEvidence(request, '~~~json\n{"tool":"web_fetch"}\n~~~', [{ ...result, name: "file_read" }], []);
    expect(missing).toContain("not run");
    expect(missing).toContain("suggestion");
    expect(answerEvidence(request, "title", [result], [])).toContain("Tool ran");
    expect(answerEvidence(request, "title", [{ ...result, ok: false }], [])).toContain("no tool result");
    const paced = "read a.txt and b.txt, one file per tool call, one call per step";
    expect(answerEvidence(paced, "2 lines", [{ ...result, name: "file_read" }], [])).toBe("");
    expect(answerEvidence(`${paced}, then use the web_fetch tool`, "2 lines", [], [])).toContain("not run");
  });
  it.each([
    ["you declined it", { approval: "rejected", refusedBy: "operator", promptShown: true }, approvalDeclineReason("the fetch", "denied", "")],
    ["its approval got no answer", { approval: "rejected", refusedBy: "no_answer", promptShown: true }, approvalDeclineReason("the fetch", "timed_out", "")],
    ["it was refused before it started", { approval: "rejected" }, 'Blocked by permission profile "paranoid"'],
    ["it was refused before it started", null, "Tool call skipped: the shared tool-call budget was exhausted."],
  ])("says a stopped tool did not run: %s", (why, content, error) => {
    const refused = { name: "web_fetch", ok: false, content, error };
    expect(answerEvidence("use the web_fetch tool", "title", [refused], [])).toBe(`Tool not run · ${why}`);
    // One attempt that did start and failed is still a failure.
    const failed = { name: "web_fetch", ok: false, content: null, error: "fetch failed: connect ECONNREFUSED 127.0.0.1:9" };
    expect(answerEvidence("use the web_fetch tool", "title", [refused, failed], [])).toBe("Tool ran but failed · no tool result");
  });
  it("lists bare links and existing workspace files, excluding outside paths", () => {
    const links = answerLinks("https://example.org/news. `src/index.ts` ../core/package.json missing.json", fileURLToPath(new URL("../../../", import.meta.url)));
    expect(links.map(link => link.label)).toEqual(["https://example.org/news", "src/index.ts"]);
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
        home
      );
      expect(links.map(link => link.label)).toEqual(["docs/My Report.pdf", "~/project/notes.md"]);
      expect(links.map(link => decodeURIComponent(new URL(link.href).pathname))).toEqual([
        path.join(workspace, "docs", "My Report.pdf"),
        path.join(workspace, "notes.md")
      ]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
  it("recognizes wrapped stream stalls without printing payloads", () => {
    const cause = Object.assign(new Error("private detail"), { code: "MODEL_STREAM_STALLED" });
    const text = formatTuiTurnFailure(new Error("private wrapper", { cause }), { elapsedMs: 45700, retries: 1 });
    expect(text).toMatch(/stream stalled[\s\S]*45\.7s · stream retries: 1[\s\S]*\/retry/);
    expect(text).not.toContain("private");
  });
});
