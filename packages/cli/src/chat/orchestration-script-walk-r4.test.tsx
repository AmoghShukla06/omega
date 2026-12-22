/**
 * SUB-5 round 4: the full-screen (TUI) side of the walk-lead blind grade r1 items. No model or provider is
 * called; the cards are rendered with ink-testing-library.
 */
import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { buildOrchestrationScriptCard } from "./orchestration-script-card.js";
import { ApprovalOverlay } from "./tui/components/ApprovalOverlay.js";
import type { TuiApprovalRequest } from "./tui/types.js";
import { MessageLine } from "./tui/components/MessageLine.js";
import { defaultTuiTheme } from "./tui/theme.js";
import { previewToolResult } from "./tui/tool-output-preview.js";
import { deriveToolResultState } from "./tui/tool-result-status.js";
import { summarizeToolResult } from "./tui/tool-result-summary.js";
import { failingHostResult, SANDBOX_UNAVAILABLE_REASON } from "./orchestration-script-walk-r4.test-helper.js";

const ESC = "\u001b";
const DOWN = `${ESC}[B`;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const readable = (text: string): string =>
  text.split(new RegExp(`${ESC}\\[[0-9;]*m`, "g")).join("").split("\n").map((line) => line.trimEnd()).join("\n");

describe("G1: a sandbox_unavailable refusal in the full-screen transcript", () => {
  it("shows the refusal outcome, the code sandbox_unavailable and the reason, not a bare `failed`", async () => {
    const content = await failingHostResult();
    expect(content).toMatchObject({ ok: false, reason: "sandbox_unavailable" });
    // The tool card as live-controller's onToolExecutionSettled builds it from the settled result.
    const result = { id: "call-g1", name: "run_orchestration_script", ok: true, content };
    const summary = summarizeToolResult(result.name, result.content, true);
    const preview = previewToolResult(result, summary);
    const tool = {
      name: result.name,
      state: deriveToolResultState(result),
      ...(preview.output.length > 0 ? { output: preview.output } : {}),
      ...(preview.raw !== undefined ? { raw: preview.raw } : {}),
      ...(summary !== undefined ? { summary } : {})
    };
    const frame = readable(render(<MessageLine theme={defaultTuiTheme} columns={200} message={{ id: "t-g1", role: "tool", text: "", tool }} />).lastFrame() ?? "");
    expect(frame).toMatch(/\brefused\b/u);
    expect(frame).toContain("sandbox_unavailable");
    expect(frame).toContain(SANDBOX_UNAVAILABLE_REASON);
  });
});

/** A script card taller than the overlay, so once is held until every row was on screen. */
function tallScriptRequest(lines: number): TuiApprovalRequest {
  const script = [...Array.from({ length: lines - 1 }, (_, i) => `const v${i + 1} = await agent("step ${i + 1}");`), "return 1;"].join("\n");
  const card = buildOrchestrationScriptCard({ script }, { env: {} });
  if (!card.ok) throw new Error(card.error);
  return {
    id: "orch-script-g4", command: "run_orchestration_script", risk: "high", factor: "orchestration_script",
    kind: "orchestration-script", detail: card.text, allowedDecisions: ["deny", "once"], allowPermanent: false,
    requestedAt: new Date().toISOString()
  } as TuiApprovalRequest;
}

const cardLines = (frame: string): string[] => readable(frame).replace(/[║╔╗╚╝═]/gu, " ").split("\n").map((line) => line.trim());

describe("G4: the script card says why once is unavailable and how to reach v", () => {
  it("explains that once needs every line on screen, and that Tab or the arrow keys focus the card before v", async () => {
    const onDecide = vi.fn();
    const { lastFrame, stdin, unmount } = render(<ApprovalOverlay theme={defaultTuiTheme} request={tallScriptRequest(40)} onDecide={onDecide} columns={160} rows={40} />);
    try {
      await sleep(500);
      const explainsOnce = (line: string): boolean =>
        /\bonce\b/iu.test(line) && /\b(every|all|whole)\b/iu.test(line) && /\b(lines?|rows?|script)\b/iu.test(line);
      // Not every row was on screen: once is held. The card says why, beyond the pill itself.
      expect(cardLines(lastFrame() ?? "").filter(explainsOnce)).not.toEqual([]);
      stdin.write(DOWN);
      await sleep(80);
      const afterDown = cardLines(lastFrame() ?? "");
      expect(afterDown.some((line) => line.includes("⏎ deny"))).toBe(true);
      expect(afterDown.filter(explainsOnce)).not.toEqual([]);
      // A typed letter hands the keys to the composer; v then types into the draft. The card says how to get back.
      stdin.write("o");
      await sleep(80);
      const typed = cardLines(lastFrame() ?? "");
      expect(typed.filter((line) => /\btab\b/iu.test(line) && /(arrow|↑|↓)/u.test(line) && /(^|[^\w])v([^\w]|$)/u.test(line))).not.toEqual([]);
      expect(onDecide).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  }, 30_000);
});
