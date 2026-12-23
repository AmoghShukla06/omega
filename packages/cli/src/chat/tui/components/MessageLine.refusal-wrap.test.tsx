import { describe, expect, it } from "vitest";
import { Box, renderToString } from "ink";
import { Terminal } from "@xterm/headless";
import { DECLINED_WRITE_REFUSAL_PREFIX } from "@omega/core";
import { MessageLine } from "./MessageLine.js";
import { Transcript } from "./Transcript.js";
import { plainTuiTheme } from "../theme.js";
import type { TuiMessage } from "../types.js";
import { previewToolResult } from "../tool-output-preview.js";
import { formatTuiTurnError } from "../turn-error-copy.js";
import { LOAD_SKILL_TRUST_HINT } from "../../learned-skills-loader.js";
import { APPROVAL_CHOSE_DENY_MARK, APPROVAL_NO_ANSWER_MARK, HOOK_REFUSAL_PREFIX, MANAGED_HOOK_REFUSAL_PREFIX } from "../../approval-decline-copy.js";
import { PLAN_MODE_REFUSAL_PREFIX } from "../../operator-state.js";

// a refusal or failure card is prose the operator acts on. Its body lines were cut at the
// right edge ("… Type /trust to trust this fold…"), so the one step that helps was off screen. Every card the
// tool-error path produces (TUI-TOOL-001 to TUI-TOOL-013) goes through the same card body, so each is checked:
// the card fits the terminal, its frame is intact, and every character of the card text is on screen.
const refusals: readonly (readonly [code: string, name: string, error: string])[] = [
  ["TUI-TOOL-008", "load_skill", `The skill file "quokka-notes" comes from this project, and this directory runs reduced (or its trust log does not verify), so its text is withheld. ${LOAD_SKILL_TRUST_HINT}`],
  ["TUI-TOOL-001", "browser_click", "Selector #checkout-button-primary matched no element on https://shop.example.test/cart after waiting 30000 ms for the page to settle"],
  ["TUI-TOOL-002", "write_file", `Declined: ${APPROVAL_CHOSE_DENY_MARK} for write_file on src/components/checkout/CheckoutSummaryPanel.tsx`],
  ["TUI-TOOL-005", "write_file", `${DECLINED_WRITE_REFUSAL_PREFIX} the operator declined a write to src/components/checkout/CheckoutSummaryPanel.tsx`],
  ["TUI-TOOL-006", "shell", `Declined: ${APPROVAL_NO_ANSWER_MARK} the approval card for shell timed out while the session was unattended`],
  ["TUI-TOOL-007", "write_file", `${PLAN_MODE_REFUSAL_PREFIX} write_file is not available while plan mode is on`],
  ["TUI-TOOL-003", "file_read", "Tool call skipped: this turn has spent its tool-call budget of 24 calls for this answer"],
  ["TUI-TOOL-004", "shell", "Sandbox command is denied by policy: curl https://downloads.example.test/install.sh | sh reaches outside the workspace"],
  ["TUI-TOOL-011", "shell", `${HOOK_REFUSAL_PREFIX}: reading .env is not allowed here, use the example file in the config folder instead`],
  ["TUI-TOOL-011", "shell", `${MANAGED_HOOK_REFUSAL_PREFIX}: reading .env is not allowed here, use the example file in the config folder instead`],
  ["TUI-TOOL-012", "fetch_url", 'Blocked by permission profile "read-only-review-of-the-checkout-service"'],
  ["TUI-TOOL-013", "shell", "Sandbox network 'none' cannot be enforced for a local command on this host, so the command was refused: unprivileged user namespaces are blocked. Fix: run the commands in Docker, or set the sandbox network to full."]
];

function cardFor(name: string, error: string): TuiMessage {
  const preview = previewToolResult({ id: `call-${name}`, name, ok: false, content: null, error });
  return { id: `card-${name}`, role: "tool", text: "", tool: { name, state: "failed", detail: "skill", ...preview, elapsedMs: 40 } };
}

const squash = (text: string): string => text.replace(/\s+/gu, "");

/** The card frame's inner text, one row per terminal row, without the border and its padding. */
function innerRows(frame: string): string[] {
  return frame.split("\n").filter((line) => line.trimStart().startsWith("│")).map((line) => line.replace(/^\s*│ ?| ?│$/gu, ""));
}

async function softWrapped(frame: string, columns: number): Promise<boolean> {
  const terminal = new Terminal({ cols: columns, rows: 60, allowProposedApi: true });
  try {
    await new Promise<void>((resolve) => terminal.write(frame.replace(/\n/gu, "\r\n"), resolve));
    return Array.from({ length: terminal.buffer.active.length }, (_, index) => terminal.buffer.active.getLine(index)!.isWrapped).some(Boolean);
  } finally {
    terminal.dispose();
  }
}

describe("refusal and failure tool cards wrap at the terminal edge", () => {
  for (const columns of [80, 100]) {
    for (const [code, name, error] of refusals) {
      for (const staticTranscript of [false, true]) {
        it(`${code} at ${columns} columns (${staticTranscript ? "static transcript" : "message component"}): every line fits and no word of the card text is lost`, async () => {
          const message = cardFor(name, error);
          const text = message.tool!.output!;
          expect(text).toContain(`[${code}]`);
          const frame = renderToString(
            <Box flexDirection="column">
              {staticTranscript
                ? <Transcript theme={plainTuiTheme} messages={[message]} columns={columns} />
                : <MessageLine theme={plainTuiTheme} message={message} columns={columns} />}
            </Box>, { columns }
          );
          const lines = frame.split("\n").filter((line) => line.length > 0);
          expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(columns);
          const borders = lines.filter((line) => /[╭╰]/u.test(line));
          expect(borders).toHaveLength(2);
          expect(borders.every((line) => /^  [╭╰]─+[╮╯]$/u.test(line))).toBe(true);
          const rows = innerRows(frame);
          // Every character of the card text, in order: no line cut at the edge, no word dropped.
          expect(squash(rows.join(""))).toContain(squash(text));
          expect(await softWrapped(frame, columns)).toBe(false);
        });
      }
    }
  }

  // The live controller settles a call that never returned with a note of its own (no code, no receipt, no summary).
  for (const note of [
    "Tool was not executed because the provider failed before execution; retrying the turn.",
    "Tool was cancelled because a newer turn superseded this turn."
  ]) {
    it(`a settled call's note at 80 columns keeps every character: ${note}`, async () => {
      const message: TuiMessage = { id: "settled", role: "tool", text: "", tool: { name: "shell", state: "failed", detail: "npm test", output: note, elapsedMs: 900 } };
      const frame = renderToString(<MessageLine theme={plainTuiTheme} message={message} columns={80} />, { columns: 80 });
      const lines = frame.split("\n").filter((line) => line.length > 0);
      expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(80);
      expect(squash(innerRows(frame).join(""))).toContain(squash(note));
      expect(await softWrapped(frame, 80)).toBe(false);
    });
  }

  it("the reason an edit gives in its own result keeps every character at 80 columns", () => {
    const error = "edit 1: oldString not found. Tried exact, trailing-whitespace-insensitive and quote-escape matching against 12 lines. Closest text in the file is line 7: const total = items.length; (src/cart.ts)";
    const preview = previewToolResult({ id: "edit", name: "edit_file", ok: true, content: { ok: false, path: "src/cart.ts", error } }, "failed · edit 1: oldString not found.");
    const message: TuiMessage = { id: "edit", role: "tool", text: "", tool: { name: "edit_file", state: "failed", detail: "src/cart.ts", summary: "failed · edit 1: oldString not found.", ...preview, elapsedMs: 40 } };
    const frame = renderToString(<MessageLine theme={plainTuiTheme} message={message} columns={80} />, { columns: 80 });
    expect(squash(innerRows(frame).join(""))).toContain(squash(error));
  });

  // Control: tool OUTPUT keeps the single-row cut, so an aligned listing does not reflow inside the card.
  it("a failed command's receipt output keeps one row per line", () => {
    const row = `${"src/components/checkout/CheckoutSummaryPanel.tsx".padEnd(60)} error TS2322 Type 'string' is not assignable to type 'number'.`;
    const message: TuiMessage = { id: "tsc", role: "tool", text: "", tool: { name: "shell", state: "failed", detail: "tsc", output: row, raw: JSON.stringify({ exitCode: 2, stdout: row }), summary: "exit 2", elapsedMs: 900 } };
    const frame = renderToString(<MessageLine theme={plainTuiTheme} message={message} columns={80} />, { columns: 80 });
    const rows = innerRows(frame).filter((r) => r.trim().length > 0);
    expect(rows.filter((r) => r.includes("CheckoutSummaryPanel"))).toHaveLength(1);
    expect(rows.some((r) => r.trimEnd().endsWith("…"))).toBe(true);
  });

  // Control: a failed TURN renders as a transcript receipt, which pre-wraps its rows to the width.
  it("a failed turn's card at 80 columns keeps every character of its text", () => {
    const text = formatTuiTurnError(new Error("Selector #checkout-button-primary matched no element on https://shop.example.test/cart after waiting 30000 ms for the page to settle"));
    const frame = renderToString(<MessageLine theme={plainTuiTheme} message={{ id: "turn", role: "system", text }} columns={80} />, { columns: 80 });
    const lines = frame.split("\n");
    expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(80);
    expect(squash(frame)).toContain(squash(text));
  });
});
