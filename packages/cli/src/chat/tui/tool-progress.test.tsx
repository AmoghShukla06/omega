import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { MessageLine } from "./components/MessageLine.js";
import { StreamingAssistant } from "./components/StreamingAssistant.js";
import { applyTuiEvent, initialTuiState } from "./state.js";
import { defaultTuiTheme } from "./theme.js";
import {
  classifyToolProgressCategory,
  coalesceProgressSegments,
  summarizeToolProgressGroup,
} from "./tool-progress.js";
import type { TuiStatus, TuiToolCard } from "./types.js";

const STATUS: TuiStatus = {
  model: "echo",
  branch: "main",
  sandbox: true,
  turn: 1,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};

describe("grouped tool progress blocks", () => {
  it("coalesces consecutive explore, edit, and command tools cleanly and summarizes edit deltas", () => {
    const tools: TuiToolCard[] = [
      { name: "read_file", state: "ok", detail: "a.ts", elapsedMs: 12 },
      { name: "grep", state: "ok", detail: "foo", elapsedMs: 18 },
      {
        name: "file_edit",
        state: "ok",
        detail: "a.ts",
        output: "--- a.ts\n+++ a.ts\n@@ -1 +1 @@\n-old\n+new1\n+new2\n",
        elapsedMs: 25,
      },
      {
        name: "file_write",
        state: "ok",
        detail: "b.ts",
        output: "--- /dev/null\n+++ b.ts\n@@ -0,0 +1,2 @@\n+hello\n+world\n",
        elapsedMs: 15,
      },
      { name: "terminal_exec", state: "ok", detail: "pnpm test", elapsedMs: 40 },
      { name: "bash", state: "ok", detail: "pnpm lint", elapsedMs: 30 },
    ];

    expect(classifyToolProgressCategory(tools[0]!)).toBe("explore");
    expect(classifyToolProgressCategory(tools[2]!)).toBe("edit");
    expect(classifyToolProgressCategory(tools[4]!)).toBe("command");

    const segments = coalesceProgressSegments(tools, 2);
    expect(segments).toHaveLength(3);
    expect(segments[0]).toMatchObject({ kind: "group", category: "explore" });
    expect(segments[1]).toMatchObject({ kind: "group", category: "edit" });
    expect(segments[2]).toMatchObject({ kind: "group", category: "command" });

    const exploreSummary = summarizeToolProgressGroup(
      segments[0]!.kind === "group" ? segments[0]!.tools : [],
    );
    expect(exploreSummary.title).toBe("Explored");
    expect(exploreSummary.summary).toContain("1 read");
    expect(exploreSummary.summary).toContain("1 grep");

    const editSummary = summarizeToolProgressGroup(
      segments[1]!.kind === "group" ? segments[1]!.tools : [],
    );
    expect(editSummary.title).toBe("Edited");
    expect(editSummary.summary).toBe("2 files (+4 / -1)");

    const cmdSummary = summarizeToolProgressGroup(
      segments[2]!.kind === "group" ? segments[2]!.tools : [],
    );
    expect(cmdSummary.title).toBe("Ran");
    expect(cmdSummary.summary).toBe("2 commands");
  });

  it("reduces consecutive reads/edits in state.ts and expands cleanly under verbose/Ctrl+O", () => {
    let s = initialTuiState(STATUS);
    s = applyTuiEvent(s, {
      type: "tool",
      tool: { id: "r1", name: "read_file", state: "ok", detail: "src/a.ts", output: "line1" },
    });
    s = applyTuiEvent(s, {
      type: "tool",
      tool: { id: "r2", name: "grep", state: "ok", detail: "pattern", output: "src/a.ts:1" },
    });
    expect(s.toolRun).toHaveLength(2);

    // Compact live streaming view coalesces settledRun into one grouped block.
    const liveCompact = render(
      <StreamingAssistant
        theme={defaultTuiTheme}
        streamingText="Working..."
        tools={[]}
        settledRun={s.toolRun}
      />,
    );
    expect(liveCompact.lastFrame() ?? "").toContain("Explored");
    liveCompact.unmount();

    // Flushing on streamEnd commits the grouped tool message to transcript.
    s = applyTuiEvent(s, { type: "streamDelta", text: "Done." });
    s = applyTuiEvent(s, { type: "streamEnd" });
    const groupMsg = s.messages.find((m) => m.toolGroup !== undefined);
    expect(groupMsg?.toolGroup).toHaveLength(2);

    const compactRow = render(
      <MessageLine theme={defaultTuiTheme} message={groupMsg!} progressGrouping />,
    );
    const compactFrame = compactRow.lastFrame() ?? "";
    expect(compactFrame).toContain("Explored");
    expect(compactFrame).toContain("Ctrl+O details");
    compactRow.unmount();

    const expandedRow = render(
      <MessageLine theme={defaultTuiTheme} message={groupMsg!} progressGrouping outputMax={1000} />,
    );
    const expandedFrame = expandedRow.lastFrame() ?? "";
    expect(expandedFrame).toContain("Read");
    expect(expandedFrame).toContain("Grep");
    expandedRow.unmount();
  });
});
