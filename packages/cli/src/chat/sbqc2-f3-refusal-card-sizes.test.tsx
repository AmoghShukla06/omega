/**
 * sbqc2 fix 3: the pre-launch "Not run" card and the run-time "Ran and was stopped" outcome at 100x40 and 80x24.
 * Every line fits the width, the refusal sentence reads whole (wrapped between words), and the action line is on screen.
 * No model or provider is called; runs use the inline host in a temp workspace.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { render } from "ink-testing-library";
import {
  FileOmegaDurableTaskJournalStore,
  type JsonObject,
  type ToolApprovalRequest,
  type ToolExecutionContext,
  type ToolResult,
} from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { makeChatApproveTool } from "./approval-gate.js";
import { createInlineInterpreterHost } from "./orchestration-script-inline-host.test-helper.js";
import { orchestrationJournalPath } from "./orchestration-script-journal.js";
import { createOrchestrationScriptTool } from "./orchestration-script-tool.js";
import { FakeLaneLauncher, TEST_ROSTER } from "./orchestration-script.test-helper.js";
import {
  GATE_CHAT,
  fixtureSandbox,
  overlayRequestFrom,
  scriptApprovalRequest,
  sleep,
} from "./orchestration-script-sbux2.test-helper.js";
import { previewToolResult } from "./tui/tool-output-preview.js";
import { summarizeToolResult } from "./tui/tool-result-summary.js";
import { ApprovalOverlay } from "./tui/components/ApprovalOverlay.js";
import { MessageLine } from "./tui/components/MessageLine.js";
import { defaultTuiTheme } from "./tui/theme.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

const SIZES = [
  { columns: 100, rows: 40 },
  { columns: 80, rows: 24 },
] as const;
const ESC = "\u001b";
const plain = (text: string): string => text.split(new RegExp(`${ESC}\\[[0-9;]*m`, "g")).join("");
const flat = (text: string): string =>
  text
    .replace(/[║╔╗╚╝═╭╮╰╯─│]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup() {
  const root = mkdtempSync(path.join(tmpdir(), "omega-sbqc2-f3-"));
  roots.push(root);
  const asked: ChatConfirmRequest[] = [];
  const io = {
    env: {},
    confirm: async (request: ChatConfirmRequest) => {
      asked.push(request);
      return true;
    },
  } as unknown as ChatCommandIo;
  const approve = makeChatApproveTool(
    io,
    true,
    fixtureSandbox(root),
    false,
    () => [],
    undefined,
    undefined,
    () => "full-access",
    undefined,
    undefined,
    undefined,
    undefined,
    () => TEST_ROSTER,
  );
  const tool = createOrchestrationScriptTool({
    permissionMode: () => "full-access",
    getLauncher: () => new FakeLaneLauncher(),
    getSubagents: () => TEST_ROSTER,
    openJournal: (runId: string) =>
      new FileOmegaDurableTaskJournalStore(orchestrationJournalPath(root, runId)),
    journalPath: (runId) => orchestrationJournalPath(root, runId),
    host: { kind: "inline", open: (i, o) => createInlineInterpreterHost().open(i, o) },
    env: {},
  });
  return { root, asked, approve, tool };
}

describe("sbqc2 f3: the pre-launch refusal card fits 100x40 and 80x24", () => {
  it.each(SIZES)(
    "f3-card-$columns x $rows: lines fit, the sentence reads whole, the dismiss key line is on screen",
    async ({ columns, rows }) => {
      const s = setup();
      const args: JsonObject = { script: 'return fetch("https://example.com");' };
      const decision = await s.approve(
        scriptApprovalRequest(s.tool, "f3-card", args) as ToolApprovalRequest,
        GATE_CHAT,
      );
      expect(decision.approved).toBe(false);
      const view = render(
        <ApprovalOverlay
          theme={defaultTuiTheme}
          request={overlayRequestFrom(s.asked[0]!)}
          onDecide={() => {}}
          columns={columns}
          rows={rows}
        />,
      );
      try {
        await sleep(300);
        const frame = plain(view.lastFrame() ?? "");
        const lines = frame.split("\n");
        expect(lines.length).toBeLessThanOrEqual(rows);
        for (const line of lines) expect([...line].length).toBeLessThanOrEqual(columns);
        const text = flat(frame);
        expect(text).toContain(
          "Not run: this script uses the network and the network is off for scripts.",
        );
        expect(text).toContain("Edit it or ask for a version without network.");
        expect(text).toContain("fetch at line 1");
        // The action rows, whole: the only key the card offers, what it does, and the key hint line.
        expect(text).toContain("esc deny");
        expect(text).toContain("deny: closes this card · nothing runs (⏎ or Esc)");
        expect(text).toContain("⏎ deny · esc deny");
        expect(text).not.toMatch(/\bonce\b|a approve/u);
      } finally {
        view.unmount();
      }
    },
  );
});

describe("sbqc2 f3: the run-time outcome fits 100x40 and 80x24", () => {
  it.each(SIZES)(
    "f3-outcome-$columns x $rows: lines fit and the stop sentence reads whole",
    async ({ columns, rows }) => {
      const s = setup();
      const args: JsonObject = {
        script: '{ let fetch = 0; }\nreturn fetch("https://example.com/data");',
      };
      const request = scriptApprovalRequest(s.tool, "f3-run", args) as ToolApprovalRequest;
      expect((await s.approve(request, GATE_CHAT)).approved).toBe(true);
      const content = (await s.tool.execute(args, {
        ...GATE_CHAT,
        toolCallId: "f3-run",
        sandbox: fixtureSandbox(s.root),
      } as unknown as ToolExecutionContext)) as JsonObject;
      expect(content).toMatchObject({ reason: "network_disabled" });
      const name = "run_orchestration_script";
      const result = { id: "f3-run", name, ok: true, content } as ToolResult;
      const summary = summarizeToolResult(name, content, true);
      const preview = previewToolResult(result, summary);
      const view = render(
        <MessageLine
          theme={defaultTuiTheme}
          columns={columns}
          message={{
            id: "row",
            role: "tool",
            text: "",
            tool: {
              name,
              state: "ok",
              ...(preview.output.length > 0 ? { output: preview.output } : {}),
              ...(preview.raw !== undefined ? { raw: preview.raw } : {}),
              ...(summary !== undefined ? { summary, detail: summary } : {}),
            },
          }}
        />,
      );
      const frame = plain(view.lastFrame() ?? "");
      view.unmount();
      expect(frame.split("\n").length).toBeLessThanOrEqual(rows);
      for (const line of frame.split("\n")) expect([...line].length).toBeLessThanOrEqual(columns);
      const text = flat(frame);
      expect(text).toContain("Ran and was stopped: network is off");
      // The advice line is the action: it wraps between words and is not cut with an ellipsis.
      expect(text).toContain(
        "Network access is off in orchestration scripts (sandbox policy). Ask a lane agent to fetch it with its tools, or pass the data through args.",
      );
      expect(frame).not.toContain("…");
      expect(text).toMatch(/\/scripts inspect osr-[a-z2-7]{16}/u);
    },
  );
});
