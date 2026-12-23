/**
 * card fixes. (1) The orchestration-script card wraps its numbered rows losslessly: a hard wrap at the column
 * limit that keeps every character (leading, trailing and repeated spaces included), each wrapped continuation row
 * starting with a blank-number gutter, so a wrap reads differently from a new line; the overlay paints every row
 * through `v` before "once" can be chosen. (2) The card shows the call's args in full (escaped, numbered, with byte
 * count and sha256), refuses args over 32 KiB with args_too_large, and the approval binds the args as well as the
 * script: the same script with different args under the same call id is refused script_not_approved, zero lanes.
 * No model or provider is called.
 */
import { createHash } from "node:crypto";
import type { JsonObject, LocalSandbox, ToolApprovalRequest, ToolDefinition, ToolExecutionContext } from "@omega/core";
import { InMemoryOmegaDurableTaskJournalStore } from "@omega/core";
import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import { makeChatApproveTool } from "./approval-gate.js";
import { buildOrchestrationScriptCard, escapeOrchestrationScriptText } from "./orchestration-script-card.js";
import { FakeLaneLauncher, RUN_A, TEST_ROSTER } from "./orchestration-script.test-helper.js";
import { ApprovalOverlay } from "./tui/components/ApprovalOverlay.js";
import { approvalCellWidth, layoutDetailRows } from "./tui/components/approval-card-text.js";
import { defaultTuiTheme } from "./tui/theme.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";
import type { TuiApprovalRequest } from "./tui/types.js";

const ESC = "\u001b";
const DOWN = `${ESC}[B`;
const ENTER = "\r";
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const readable = (text: string): string =>
  text.split(new RegExp(`${ESC}\\[[0-9;]*m`, "g")).join("").replace(/[║╔╗╚╝═]/g, " ").split("\n").map((line) => line.trim()).join("\n");
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

const SPACES = " ".repeat(200);
const SPACE_SCRIPT = [
  `const pad = "a${SPACES}b";`,
  `log("${" ".repeat(37)}lead and trail${" ".repeat(41)}");`,
  "return pad.length;"
].join("\n");

function okCard(input: unknown) {
  const card = buildOrchestrationScriptCard(input, { env: {} });
  if (!card.ok) throw new Error(`${card.reason}: ${card.error}`);
  return card;
}

/** The script lines read back from the painted rows: gutters stripped, continuations joined to their line. */
function readBackSection(rows: readonly string[], heading: string): string[] {
  const start = rows.findIndex((row) => row.startsWith(heading));
  expect(start).toBeGreaterThanOrEqual(0);
  const lines: string[] = [];
  for (const row of rows.slice(start + 1)) {
    const numbered = /^( *\d+) │ /u.exec(row);
    const continued = /^( +) │ /u.exec(row);
    if (numbered !== null) lines.push(row.slice(numbered[0].length));
    else if (continued !== null && lines.length > 0) lines[lines.length - 1] += row.slice(continued[0].length);
    else if (lines.length > 0) break;
    // else: the heading itself wrapped onto this row.
  }
  return lines;
}

describe("orchestration-script card wraps losslessly", () => {
  it.each([40, 80, 120])("keeps every space of a 200-space string literal at %i columns", (columns) => {
    const card = okCard({ script: SPACE_SCRIPT });
    const bodyWidth = columns - 7;
    const rows = layoutDetailRows(card.text, bodyWidth, false, true).map((row) => row.text);
    for (const row of rows) expect(approvalCellWidth(row)).toBeLessThanOrEqual(bodyWidth);
    const lines = readBackSection(rows, "Script (every byte");
    expect(lines.join("\n")).toBe(escapeOrchestrationScriptText(SPACE_SCRIPT));
    // The long line wraps, and each continuation row starts with the blank-number gutter.
    const first = rows.findIndex((row) => row.startsWith("   1 │ "));
    expect(rows[first + 1]!.startsWith("     │ ")).toBe(true);
  });

  it("leaves other card kinds on word wrapping", () => {
    const rows = layoutDetailRows(`   1 │ a${" ".repeat(60)}b`, 33, false).map((row) => row.text);
    expect(rows.some((row) => row.startsWith("     │ "))).toBe(false);
  });

  it.each([40, 80, 120])("paints every row through v at %i columns and allows once only after that", async (columns) => {
    const card = okCard({ script: SPACE_SCRIPT, args: { files: ["a.ts", "b.ts"] } });
    const request: TuiApprovalRequest = {
      id: `orch-lossless-${columns}`, command: "run_orchestration_script", risk: "high", factor: "orchestration_script",
      kind: "orchestration-script", detail: card.text, allowedDecisions: ["deny", "once"], allowPermanent: false,
      requestedAt: new Date().toISOString()
    };
    const raw = layoutDetailRows(card.text, columns - 7, false, true).map((row) => row.text);
    expect(raw.some((row) => row.startsWith("     │ "))).toBe(true);
    const expected = raw.map((row) => row.trim());
    const onDecide = vi.fn();
    const { lastFrame, stdin, unmount } = render(<ApprovalOverlay theme={defaultTuiTheme} request={request} onDecide={onDecide} columns={columns} rows={24} />);
    await sleep(700);
    stdin.write(DOWN);
    await sleep(80);
    expect(readable(lastFrame() ?? "")).toContain("⏎ deny");
    stdin.write("v");
    await vi.waitFor(() => expect(readable(lastFrame() ?? "")).toMatch(/lines 1–\d+\s+of\s+\d+/u), { timeout: 5_000 });
    const painted = new Set<number>();
    let total = 0;
    for (let page = 0; page < 200; page += 1) {
      const frame = readable(lastFrame() ?? "");
      const position = /lines (\d+)–(\d+)\s+of\s+(\d+)/u.exec(frame);
      expect(position).not.toBeNull();
      const [from, to, all] = [Number(position![1]), Number(position![2]), Number(position![3])];
      total = all;
      const frameLines = frame.split("\n");
      // Full-view rows 1 and 2 are the `tool` label and the command; the detail label then the detail rows follow.
      let cursor = 0;
      for (let index = from; index <= to; index += 1) {
        const detailIndex = index - 4;
        if (detailIndex >= 0) {
          const at = frameLines.indexOf(expected[detailIndex]!, cursor);
          expect(at, `row ${index} "${expected[detailIndex]}"`).toBeGreaterThanOrEqual(0);
          cursor = at + 1;
        }
        painted.add(index);
      }
      if (to === all) break;
      stdin.write(" ");
      await sleep(60);
    }
    expect(total).toBe(expected.length + 3);
    expect(painted.size).toBe(total);
    expect(onDecide).not.toHaveBeenCalled();
    stdin.write("q");
    await sleep(80);
    stdin.write(DOWN);
    await sleep(80);
    stdin.write(ENTER);
    await sleep(80);
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("once"), { timeout: 5_000 });
    unmount();
  }, 60_000);
});

describe("orchestration-script card shows and binds args", () => {
  it("shows the args in full, escaped and numbered, with byte count and sha256", () => {
    const args = { files: ["a.ts", "b.ts"], note: "x\u202Ey\u200B" };
    const json = JSON.stringify(args, null, 2);
    const card = okCard({ script: "return args.files.length;", args });
    expect(card.argsSha256).toBe(sha256(json));
    expect(card.text).toContain(`Args: ${Buffer.byteLength(json, "utf8")} bytes · ${json.split("\n").length} lines · sha256 ${sha256(json)}`);
    const rows = card.text.split("\n");
    expect(readBackSection(rows, "Args (every byte").join("\n")).toBe(escapeOrchestrationScriptText(json));
    expect(card.text).toContain('   6 │   "note": "x‹U+202E›y‹U+200B›"');
  });

  it("says Args: none when the call passes none", () => {
    const card = okCard({ script: "return 1;" });
    expect(card.text).toContain("Args: none");
    expect(card.text).not.toContain("Args (every byte");
    expect(card.argsSha256).toBe(sha256("null"));
  });

  it("refuses args over 32 KiB with args_too_large and no card", () => {
    const card = buildOrchestrationScriptCard({ script: "return 1;", args: { blob: "a".repeat(32 * 1024) } }, { env: {} });
    expect(card).toMatchObject({ ok: false, reason: "args_too_large" });
  });

  it("binds the approval to the args: the same script with other args under the same call id is refused, zero lanes", async () => {
    const [{ createOrchestrationScriptTool }, { createInlineInterpreterHost }] = await Promise.all([
      import("./orchestration-script-tool.js"),
      import("./orchestration-script-inline-host.test-helper.js")
    ]);
    const launcher = new FakeLaneLauncher();
    const journals = new Map<string, InMemoryOmegaDurableTaskJournalStore>();
    const tool: ToolDefinition = createOrchestrationScriptTool({
      getLauncher: () => launcher,
      getSubagents: () => TEST_ROSTER,
      openJournal: (runId) => {
        const journal = journals.get(runId) ?? new InMemoryOmegaDurableTaskJournalStore();
        journals.set(runId, journal);
        return journal;
      },
      host: createInlineInterpreterHost(),
      env: {},
      newRunId: () => RUN_A
    });
    const asked: ChatConfirmRequest[] = [];
    const io = { env: {}, confirm: async (request: ChatConfirmRequest) => { asked.push(request); return true; } } as unknown as ChatCommandIo;
    const sandbox = { root: "/work", async readFile(): Promise<string> { return ""; }, inspectCommand: () => ({ unresolved: [] }) } as unknown as LocalSandbox;
    const approve = makeChatApproveTool(io, true, sandbox, false, () => [], undefined, undefined, () => "default", undefined, () => true, undefined, undefined, () => TEST_ROSTER);
    const request = (callId: string, args: JsonObject): ToolApprovalRequest => ({
      id: `approval-${callId}`, toolName: tool.name, callId, arguments: args, reason: "high-risk tool",
      ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {})
    }) as ToolApprovalRequest;
    const identity = { sessionId: "card-lossless-fixture", userId: "operator" };
    const context = (toolCallId: string): ToolExecutionContext => ({ toolCallId, ...identity }) as ToolExecutionContext;
    const script = "return await agent(args.prompt);";

    expect((await approve(request("call-args-1", { script, args: { prompt: "summarise" } }), identity)).approved).toBe(true);
    expect(asked[0]!.detail).toContain('"prompt": "summarise"');
    expect(await tool.execute({ script, args: { prompt: "delete everything" } }, context("call-args-1"))).toMatchObject({
      ok: false, status: "refused", reason: "script_not_approved"
    });
    expect(launcher.launches).toHaveLength(0);
    expect(journals.size).toBe(0);

    expect((await approve(request("call-args-2", { script, args: { prompt: "summarise" } }), identity)).approved).toBe(true);
    expect(await tool.execute({ script, args: { prompt: "summarise" } }, context("call-args-2"))).toMatchObject({ ok: true, status: "done" });
    expect(launcher.launches).toHaveLength(1);

    const big = await approve(request("call-args-3", { script, args: { blob: "a".repeat(32 * 1024) } }), identity);
    expect(big.approved).toBe(false);
    expect(big.reason).toContain("args_too_large");
    expect(asked).toHaveLength(2);
  });
});
