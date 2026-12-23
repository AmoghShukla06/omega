import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { ProcessPanel, processPanelKeyAction } from "./ProcessPanel.js";
import { defaultTuiTheme } from "../theme.js";
import { aggregateProcesses } from "../../process-registry.js";

const SAMPLE = aggregateProcesses({
  backgroundTasks: [
    { id: "bt-run", label: "write integration tests", state: "running", detail: "code-worker" },
    { id: "bt-done", label: "refactor auth module", state: "done" },
    { id: "bt-fail", label: "flaky migration", state: "failed" }
  ],
  societyActive: true,
  societyLabel: "research the X market",
  mcpServers: ["filesystem"]
});

describe("ProcessPanel (Phase U — pure consumer of process-registry)", () => {
  it("renders the header with the running/total summary", () => {
    const frame = render(<ProcessPanel theme={defaultTuiTheme} processes={SAMPLE} />).lastFrame() ?? "";
    expect(frame).toContain("running work");
    // 3 active (bt-run, society, mcp) of 5 total.
    expect(frame).toContain("3 active");
    expect(frame).toContain("5 total");
  });

  it("renders a row per process with its label and kind tag", () => {
    const frame = render(<ProcessPanel theme={defaultTuiTheme} processes={SAMPLE} />).lastFrame() ?? "";
    expect(frame).toContain("write integration tests");
    expect(frame).toContain("refactor auth module");
    expect(frame).toContain("research the X market");
    expect(frame).toContain("filesystem");
    expect(frame).toContain("[task");
    expect(frame).toContain("[agent");
    expect(frame).not.toContain("[soc ");
    expect(frame).toContain("[mcp");
  });

  it("shows all three status glyphs from a mixed list", () => {
    const frame = render(<ProcessPanel theme={defaultTuiTheme} processes={SAMPLE} />).lastFrame() ?? "";
    expect(frame).toContain("⟳"); // running
    expect(frame).toContain("✓"); // done
    expect(frame).toContain("✗"); // failed
  });

  it("renders the optional detail for a row", () => {
    const frame = render(<ProcessPanel theme={defaultTuiTheme} processes={SAMPLE} />).lastFrame() ?? "";
    expect(frame).toContain("code-worker"); // background-task detail
    expect(frame).toContain("connected"); // mcp detail
  });

  it("shows the newest output line of the selected background shell only", () => {
    const processes = aggregateProcesses({ shellJobs: [{ id: "job_1", command: "npm run dev", output: "listening on 3000" }] });
    const frame = render(<ProcessPanel theme={defaultTuiTheme} processes={processes} selectedId="job_1" />).lastFrame() ?? "";
    expect(frame).toContain("↳ listening on 3000");
    expect(render(<ProcessPanel theme={defaultTuiTheme} processes={processes} />).lastFrame() ?? "").not.toContain("listening");
  });

  it("keeps how a background shell ended on screen beside a long command line", () => {
    const processes = aggregateProcesses({ shellJobs: [{ id: "job_1", command: "long ".repeat(60), state: "failed", detail: "background shell", ended: "exit 3" }] });
    const rows = (render(<ProcessPanel theme={defaultTuiTheme} processes={processes} />).lastFrame() ?? "").split("\n").filter((line) => line.includes("long"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain("✗ [shell] long long");
    expect(rows[0]).toContain("· background shell · exit 3");
  });

  it("highlights the selected row marker", () => {
    const frame = render(
      <ProcessPanel theme={defaultTuiTheme} processes={SAMPLE} selectedId="bt-run" />
    ).lastFrame() ?? "";
    expect(frame).toContain("▸");
  });

  it("shows the cancel hint only when onCancel is wired", () => {
    const without = render(<ProcessPanel theme={defaultTuiTheme} processes={SAMPLE} />).lastFrame() ?? "";
    expect(without).not.toContain("cancel");
    const withCb = render(
      <ProcessPanel theme={defaultTuiTheme} processes={SAMPLE} onCancel={() => {}} />
    ).lastFrame() ?? "";
    expect(withCb).toContain("k cancel");
  });

  it("renders the empty state when nothing is running", () => {
    const frame = render(<ProcessPanel theme={defaultTuiTheme} processes={[]} />).lastFrame() ?? "";
    expect(frame).toContain("nothing running right now");
    expect(frame).toContain("0 active");
  });

  // W2-05 — stale ≠ failed: a resumable lane wears ↻ with the real resume command, never ✗.
  it("renders a STALE lane as ↻ resumable (not ✗) with its /resume-task hint", () => {
    const stale = aggregateProcesses({
      backgroundTasks: [{ id: "bg-9", label: "interrupted refactor", state: "stale" }]
    });
    const frame = render(<ProcessPanel theme={defaultTuiTheme} processes={stale} />).lastFrame() ?? "";
    expect(frame).toContain("↻");
    expect(frame).toContain("resumable — /resume-task bg-9");
    expect(frame).not.toContain("✗");
  });
});

describe("ProcessPanel — bordered + single-Text rows (S2/S27)", () => {
  it("renders a border + the ◇ running work header (peer-overlay parity, no ▌ speaker gutter)", () => {
    const frame = render(<ProcessPanel theme={defaultTuiTheme} processes={SAMPLE} />).lastFrame() ?? "";
    expect(frame).toContain("◇ running work");
    expect(frame).toContain("╭"); // round border, like SessionPicker/ModelPicker
    expect(frame).not.toContain("▌");
  });
});

describe("processPanelKeyAction — the destructive keys need the BARE key", () => {
  it("Ctrl-C closes (Ink reports it as `c` + ctrl) and never cancels", () => {
    expect(processPanelKeyAction("c", { ctrl: true })).toEqual({ kind: "close" });
    expect(processPanelKeyAction("", { escape: true })).toEqual({ kind: "close" });
  });
  it("Enter follows the selected row and modified destructive keys stay inert", () => {
    expect(processPanelKeyAction("", { return: true })).toEqual({ kind: "followSelected" });
    expect(processPanelKeyAction("k", { ctrl: true })).toEqual({ kind: "noop" });
    expect(processPanelKeyAction("k", { meta: true })).toEqual({ kind: "noop" });
    expect(processPanelKeyAction("c", { meta: true })).toEqual({ kind: "noop" });
    expect(processPanelKeyAction("k", {})).toEqual({ kind: "cancelSelected" });
    expect(processPanelKeyAction("c", {})).toEqual({ kind: "cancelSelected" });
  });
  it("arrows and the wheel move; a click is consumed and never cancels", () => {
    expect(processPanelKeyAction("", { upArrow: true })).toEqual({ kind: "move", delta: -1 });
    expect(processPanelKeyAction("", { downArrow: true })).toEqual({ kind: "move", delta: 1 });
    expect(processPanelKeyAction("[<64;10;5M", {})).toEqual({ kind: "move", delta: -1 });
    expect(processPanelKeyAction("[<65;10;5M", {})).toEqual({ kind: "move", delta: 1 });
    expect(processPanelKeyAction("[<0;10;5M", {})).toEqual({ kind: "noop" });
  });
});
