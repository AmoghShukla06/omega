import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { MessageLine, truncateBlock, TOOL_OUTPUT_MAX } from "./MessageLine.js";
import { defaultTuiTheme } from "../theme.js";
import { previewToolResult } from "../tool-output-preview.js";
import { summarizeToolResult } from "../tool-result-summary.js";
import { deriveToolResultState } from "../tool-result-status.js";
import { applyTuiEvent, initialTuiState } from "../state.js";
import { buildTranscriptEntries, pagerLines, resolveCopyTarget } from "../transcript-source.js";
import { formatToolOutput } from "../tool-card-body.js";
import type { ToolResult } from "@omega/core";

describe("settled assistant reasoning", () => {
  const message = {
    id: "thought-answer",
    role: "assistant" as const,
    text: "The answer",
    reasoning: "I inspected the relevant config and checked the fallback.",
    reasoningDurationMs: 1200,
  };

  it("is collapsed in scrollback and expanded in fullscreen", () => {
    const compact = render(<MessageLine theme={defaultTuiTheme} message={message} />);
    const compactFrame = compact.lastFrame() ?? "";
    compact.unmount();
    expect(compactFrame).toContain("Thought for 1.2s");
    expect(compactFrame).toContain("Ctrl-T to inspect");
    expect(compactFrame).not.toContain("I inspected the relevant config");

    const fullscreen = render(<MessageLine theme={defaultTuiTheme} message={message} fullscreen />);
    const fullscreenFrame = fullscreen.lastFrame() ?? "";
    fullscreen.unmount();
    expect(fullscreenFrame).toContain("Thought for 1.2s");
    expect(fullscreenFrame).toContain("I inspected the relevant config");
  });
});

describe("DX8-REVIEW-COR-01 preview to reducer and card", () => {
  it.each(["shell", "terminal_exec"])("keeps %s successful while retaining a quoted nonzero exit beyond the compact fold", (name) => {
    const tail = "example: exit 1 is used in this script";
    const stdout = "normal output\n".repeat(350) + tail + "\n";
    expect(stdout.indexOf(tail)).toBeGreaterThan(4000);
    const result: ToolResult = {
      id: "shell-receipt",
      name,
      ok: true,
      content: { exitCode: 0, timedOut: false, stdout, stderr: "" },
    };
    const summary = summarizeToolResult(result.name, result.content, true);
    expect(summary).toBe("exit 0 · normal output");
    const preview = previewToolResult(result, summary);
    const tool = {
      id: "shell-receipt",
      name,
      state: deriveToolResultState(result),
      ...preview,
      ...(summary !== undefined ? { summary } : {}),
    };
    expect(tool.state).toBe("ok");
    let state = initialTuiState({
      model: "echo", sandbox: true, turn: 0, inputTokens: 0, outputTokens: 0,
      costUsd: 0, costPriced: false, bgTasks: 0, busy: false, statusLabel: "ready",
    });
    state = applyTuiEvent(state, { type: "tool", tool });
    expect.soft(state.messages).toHaveLength(0);
    expect.soft(state.toolRun[0]?.state).toBe("ok");
    state = applyTuiEvent(state, { type: "streamEnd" });
    expect(state.messages).toHaveLength(1);
    const message = state.messages[0]!;
    expect.soft(message.tool?.state).toBe("ok");
    expect(message.tool?.output).toContain(tail);
    expect(JSON.parse(message.tool?.raw ?? "{}")).toEqual(result.content);

    const compact = render(<MessageLine theme={defaultTuiTheme} message={message} />);
    const compactFrame = compact.lastFrame() ?? "";
    compact.unmount();
    expect.soft(compactFrame).toContain("✓ Shell");
    expect.soft(compactFrame).not.toContain("✗");
    expect(compactFrame).not.toContain(tail);
    expect(compactFrame).toContain("more lines");

    const verbose = render(<MessageLine theme={defaultTuiTheme} message={message} outputMax={1000} />);
    const verboseFrame = verbose.lastFrame() ?? "";
    verbose.unmount();
    expect.soft(verboseFrame).toContain("✓ Shell");
    expect(verboseFrame).toContain(tail);
    expect(verboseFrame).not.toContain('"exitCode"');

    const { entries } = buildTranscriptEntries(state.messages, undefined);
    expect.soft(entries[0]?.title).toContain("✓");
    expect(pagerLines(entries, false).some((line) => line.text === tail)).toBe(true);
    const copy = resolveCopyTarget(entries, 1);
    expect(copy.ok && copy.entry.rawText).toBe(preview.output);
    expect(copy.ok && copy.entry.rawText).toContain(tail);
  });
});

describe("truncateBlock", () => {
  it("returns all lines when within max", () => {
    expect(truncateBlock("a\nb\nc", 8)).toEqual({ lines: ["a", "b", "c"], omitted: 0 });
  });
  it("keeps the first max lines and reports the omitted count", () => {
    const text = Array.from({ length: 12 }, (_, i) => `l${i}`).join("\n");
    const r = truncateBlock(text, 8);
    expect(r.lines).toHaveLength(8);
    expect(r.omitted).toBe(4);
  });
  it("empty text → no lines", () => {
    expect(truncateBlock("", 8)).toEqual({ lines: [], omitted: 0 });
  });
});

describe("MessageLine — tool card (ST2b/ST2c)", () => {
  it("renders a successful tool group as an explored header plus named members", () => {
    const frame = render(
      <MessageLine
        theme={defaultTuiTheme}
        message={{
          id: "group-1",
          role: "tool",
          text: "",
          toolGroup: [
            { name: "file_read", state: "ok", detail: "a.ts", summary: "12 lines", elapsedMs: 100 },
            { name: "file_read", state: "ok", detail: "b.ts", summary: "8 lines", elapsedMs: 200 },
            { name: "find_files", state: "ok", detail: "src", summary: "4 files", elapsedMs: 300 },
          ],
        }}
      />
    ).lastFrame() ?? "";

    expect(frame).toContain("✓ Explored");
    expect(frame).toContain("2 reads");
    expect(frame).toContain("1 find");
    expect(frame).toContain("(0.6s)");
    expect(frame).toContain("a.ts");
    expect(frame).toContain("b.ts");
    expect(frame).toContain("12 lines");
  });

  it("expands tool-group members in verbose mode and never hides failures", () => {
    const verbose = render(
      <MessageLine
        theme={defaultTuiTheme}
        outputMax={1000}
        message={{
          id: "group-verbose",
          role: "tool",
          text: "",
          toolGroup: [
            { name: "file_read", state: "ok", detail: "a.ts", summary: "12 lines" },
            { name: "find_files", state: "ok", detail: "src", summary: "4 files" },
          ],
        }}
      />
    ).lastFrame() ?? "";
    const failed = render(
      <MessageLine
        theme={defaultTuiTheme}
        message={{
          id: "group-failed",
          role: "tool",
          text: "",
          toolGroup: [{ name: "terminal_exec", state: "failed", detail: "pnpm test", output: "exit 1" }],
        }}
      />
    ).lastFrame() ?? "";

    expect(verbose).toContain("a.ts");
    expect(verbose).toContain("4 files");
    expect(failed).toContain("✗");
    expect(failed).not.toContain("Explored");
  });

  it("shows the args preview, output body, and a truncation hint", () => {
    const output = Array.from({ length: TOOL_OUTPUT_MAX + 4 }, (_, i) => `line ${i + 1}`).join("\n");
    const { lastFrame } = render(
      <MessageLine theme={defaultTuiTheme} message={{ id: "t1", role: "tool", text: "", tool: { name: "terminal_exec", state: "ok", detail: "$ pnpm test", output } }} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("✓");
    expect(frame).toContain("Shell");             // UXC-1: humanized name (terminal_exec → Shell)
    expect(frame).not.toContain("terminal_exec"); // …raw snake_case never shown
    expect(frame).toContain("$ pnpm test");      // args preview (ST2b)
    expect(frame).toContain("line 1");            // output body (ST2c)
    expect(frame).toContain("+4 more lines");     // truncation
  });

  it("renders 50 JSON-lines tool records as readable formatted blocks", () => {
    const output = Array.from({ length: 50 }, (_, index) => JSON.stringify({ index, message: `record-${index}` })).join("\n");
    const frame = render(
      <MessageLine
        theme={defaultTuiTheme}
        outputMax={300}
        message={{ id: "jsonl", role: "tool", text: "", tool: { name: "terminal_exec", state: "ok", output }} }
      />
    ).lastFrame() ?? "";

    expect(frame).toContain('"index": 0');
    expect(frame).toContain('"message": "record-0"');
    expect(frame).toContain('"index": 49');
    expect(frame).toContain('"message": "record-49"');
    expect(frame).not.toContain('{"index":0,"message":"record-0"}');
  });

  it("renders a diff-shaped tool output with the diff +/- lines present (ST9c)", () => {
    const diff = "--- a/app.ts\n+++ b/app.ts\n@@ -1,2 +1,2 @@\n-const a = 1\n+const a = 2";
    const { lastFrame } = render(
      <MessageLine theme={defaultTuiTheme} message={{ id: "t3", role: "tool", text: "", tool: { name: "edit_file", state: "ok", detail: "app.ts", output: diff } }} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("edit_file"); // UXC-1: humanized to "Edit"
    expect(frame).toContain("-const a = 1");
    expect(frame).toContain("+const a = 2");
    expect(frame).toContain("@@ -1,2 +1,2 @@");
  });

  it("ST12: clean diff card — drops git-meta noise, shows the file-state header (no raw --- / +++ rows)", () => {
    const diff = "diff --git a/app.ts b/app.ts\nindex 111..222 100644\n--- a/app.ts\n+++ b/app.ts\n@@ -1,2 +1,2 @@\n-const a = 1\n+const a = 2";
    const { lastFrame } = render(
      <MessageLine theme={defaultTuiTheme} message={{ id: "t4", role: "tool", text: "", tool: { name: "edit_file", state: "ok", detail: "app.ts", output: diff } }} />
    );
    const frame = lastFrame() ?? "";
    // headline file-state affordance (summarizeDiff) is shown…
    expect(frame).toContain("Edited");
    expect(frame).toContain("app.ts");
    // …and the noisy meta rows are gone from the body
    expect(frame).not.toContain("diff --git");
    expect(frame).not.toContain("index 111..222");
    expect(frame).not.toContain("--- a/app.ts");
    expect(frame).not.toContain("+++ b/app.ts");
    // the actual change still reads
    expect(frame).toContain("-const a = 1");
    expect(frame).toContain("+const a = 2");
    expect(frame).not.toContain("edit_file"); // UXC-1: humanized name
  });

  it("UI-G6: a settled tool card shows its duration (persisted from elapsedMs)", () => {
    const { lastFrame } = render(
      <MessageLine theme={defaultTuiTheme} message={{ id: "t5", role: "tool", text: "", tool: { name: "file_read", state: "ok", detail: "app.ts", output: "ok", elapsedMs: 840 } }} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Read");              // UXC-1: file_read → Read
    expect(frame).not.toContain("file_read");
    expect(frame).toContain("(0.8s)");
  });

  it("shows the trusted remote execution target on a settled tool card", () => {
    const { lastFrame } = render(
      <MessageLine
        theme={defaultTuiTheme}
        message={{ id: "remote-tool", role: "tool", text: "", tool: { name: "terminal_exec", state: "ok", detail: "pwd", output: "/workspace", executionTarget: "https://workspace.example" } }}
      />
    );
    expect(lastFrame() ?? "").toContain("on remote workspace https://workspace.example");
  });

  it("renders status-organ JSON as a readable capability board instead of raw payload", () => {
    const output = JSON.stringify({
      organism: {
        fullCapabilityVisible: true,
        taskTreeCoreReady: true,
        statusOrgansReady: false,
        threeLaneToolsReady: true,
      },
      lanes: {
        background: { available: true },
        society: { available: false },
        direct: { available: true },
      },
      evidence: {
        organismEvidence: {
          lanes: "partial",
          organs: "partial",
          routes: "partial",
        },
      },
      nextActions: ["Call component_status before claiming full Omega organism integration."],
    });
    const { lastFrame } = render(
      <MessageLine
        theme={defaultTuiTheme}
        message={{ id: "status-1", role: "tool", text: "", tool: { name: "organism_status", state: "ok", output } }}
      />
    );

    const frame = lastFrame() ?? "";
    expect(frame).toContain("System status");           // friendly display name, not the raw tool id
    expect(frame).not.toContain("Organism Status");     // internal mythology never headlines a card
    expect(frame).not.toContain("board");
    expect(frame).toContain("organism full y");
    expect(frame).toContain("bg y");
    expect(frame).toContain("soc n");
    expect(frame).toContain("evidence lanes partial");
    expect(frame).toContain("Call component_status");
    expect(frame).not.toContain("fullCapabilityVisible");
    expect(frame).not.toContain('"organism"');
  });

  it("UXC-1: an UNMAPPED tool name still cleans up to Title Case (never bare snake_case)", () => {
    const { lastFrame } = render(
      <MessageLine theme={defaultTuiTheme} message={{ id: "t6", role: "tool", text: "", tool: { name: "github_create_issue", state: "ok", detail: "bug report" } }} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Github Create Issue");
    expect(frame).not.toContain("github_create_issue");
  });

  it("UXC-3: the truncation footer pluralizes correctly (+1 more line, +N more lines)", () => {
    const nine = Array.from({ length: 9 }, (_, i) => `line ${i + 1}`).join("\n"); // TOOL_OUTPUT_MAX(8) + 1 → omit 1
    const one = render(
      <MessageLine theme={defaultTuiTheme} message={{ id: "p1", role: "tool", text: "", tool: { name: "file_read", state: "ok", output: nine } }} />
    ).lastFrame() ?? "";
    expect(one).toContain("+1 more line");
    expect(one).not.toContain("+1 more lines");

    const twelve = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n"); // omit 4
    const many = render(
      <MessageLine theme={defaultTuiTheme} message={{ id: "p2", role: "tool", text: "", tool: { name: "file_read", state: "ok", output: twelve } }} />
    ).lastFrame() ?? "";
    expect(many).toContain("+4 more lines");
  });

  it("shows the error output on a failed tool", () => {
    const { lastFrame } = render(
      <MessageLine theme={defaultTuiTheme} message={{ id: "t2", role: "tool", text: "", tool: { name: "read_file", state: "failed", output: "ENOENT: no such file" } }} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("✗");
    expect(frame).toContain("ENOENT: no such file");
  });
});

describe("MessageLine (Ink)", () => {
  it("renders a user message with a `you` label and plain text", () => {
    const { lastFrame, unmount } = render(
      <MessageLine theme={defaultTuiTheme} message={{ id: "u1", role: "user", text: "hello there" }} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("you");
    expect(frame).toContain("hello there");
    unmount();
  });

  it("renders mixed RTL user and markdown text in visual order", () => {
    vi.stubEnv("OMEGA_TUI_BIDI", "on");
    const user = render(<MessageLine theme={defaultTuiTheme} message={{ id: "u-rtl", role: "user", text: "Review שלום now" }} />).lastFrame() ?? "";
    expect(user).toContain("Review םולש now");
    const assistant = render(<MessageLine theme={defaultTuiTheme} message={{ id: "a-rtl", role: "assistant", text: "**שלום** now" }} />).lastFrame() ?? "";
    expect(assistant).toContain("םולש");
    expect(assistant).toContain("now");
    vi.unstubAllEnvs();
  });

  it("renders an assistant message with an `omega` label and markdown body", () => {
    const { lastFrame, unmount } = render(
      <MessageLine theme={defaultTuiTheme} message={{ id: "a1", role: "assistant", text: "**done**" }} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("omega");
    expect(frame).toContain("done");
    // Assistant body is markdown — markers stripped.
    expect(frame).not.toContain("**");
    unmount();
  });

  it("renders a system message muted", () => {
    const { lastFrame, unmount } = render(
      <MessageLine theme={defaultTuiTheme} message={{ id: "s1", role: "system", text: "context loaded" }} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("context loaded");
    // No role labels on system lines.
    expect(frame).not.toContain("you");
    expect(frame).not.toContain("omega");
    unmount();
  });

  it("renders a whole-message JSON assistant reply as a json card, not a pipe table", () => {
    const { lastFrame, unmount } = render(
      <MessageLine
        theme={defaultTuiTheme}
        columns={80}
        message={{ id: "a-json", role: "assistant", text: '{"name":"omega","pipe":"a | b"}' }}
      />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("omega");
    expect(frame).toContain("json");
    expect(frame).toContain('"name"');
    expect(frame).not.toContain("| Name |");
    unmount();
  });
});

describe("tool card body (WOW-1: the result, never Omega's wire envelope)", () => {
  // Verbatim from a live Codex-OAuth first run: the Read card printed its own envelope.
  const READ_ENVELOPE = JSON.stringify(
    {
      path: "index.js",
      content: "1: export function add(a,b){return a+b}\n",
      evidence: {
        path: "index.js",
        contentPreview: "1: export function add(a,b){return a+b}\n",
        contentBytes: 37,
        lineNumbers: { start: 1, end: 1 }
      }
    },
    null,
    2
  );

  it("shows the file text and none of the envelope keys", () => {
    const { lastFrame } = render(
      <MessageLine
        theme={defaultTuiTheme}
        columns={110}
        message={{
          id: "e1",
          role: "tool",
          text: "",
          tool: { name: "read_file", state: "ok", detail: "index.js", output: READ_ENVELOPE, summary: "1 line" }
        }}
      />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("export function add(a,b){return a+b}");
    expect(frame).not.toContain("evidence");
    expect(frame).not.toContain("contentBytes");
    expect(frame).not.toContain("lineNumbers");
    expect(frame).not.toContain("contentPreview");
  });

  it("/verbose (a raised outputMax) still condenses a wire envelope — it only raises the line cap", () => {
    const { lastFrame } = render(
      <MessageLine
        theme={defaultTuiTheme}
        columns={110}
        outputMax={1000}
        message={{
          id: "e2",
          role: "tool",
          text: "",
          tool: { name: "read_file", state: "ok", detail: "index.js", output: READ_ENVELOPE, summary: "1 line" }
        }}
      />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("export function add(a,b){return a+b}");
    expect(frame).not.toContain("contentBytes");
    expect(frame).not.toContain('"evidence"');
  });

  it("renders a directory listing as entries, not as `{ \"entries\": [...] }`", () => {
    const output = JSON.stringify({ path: ".", entries: [".git", "index.js", "package.json"] }, null, 2);
    const { lastFrame } = render(
      <MessageLine
        theme={defaultTuiTheme}
        columns={110}
        message={{ id: "e3", role: "tool", text: "", tool: { name: "list_dir", state: "ok", detail: ".", output, summary: "3 items" } }}
      />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("index.js");
    expect(frame).toContain("package.json");
    expect(frame).not.toContain('"entries"');
  });

  it("leaves plain-text tool output completely untouched (shell stdout keeps its shape)", () => {
    const output = "total 24\ndrwxr-xr-x  5 me staff 160 Jul 27 05:25 .";
    const { lastFrame } = render(
      <MessageLine
        theme={defaultTuiTheme}
        columns={110}
        message={{ id: "e4", role: "tool", text: "", tool: { name: "terminal_exec", state: "ok", detail: "$ ls -la", output } }}
      />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("total 24");
    expect(frame).toContain("drwxr-xr-x");
  });

  it("a FAILED tool still shows its error text (the failure path is never condensed away)", () => {
    const { lastFrame } = render(
      <MessageLine
        theme={defaultTuiTheme}
        columns={110}
        message={{ id: "e5", role: "tool", text: "", tool: { name: "read_file", state: "failed", output: "ENOENT: no such file" } }}
      />
    );
    expect(lastFrame() ?? "").toContain("ENOENT: no such file");
  });

  it("a catted JSON FILE renders as the file text — the card never substitutes 'N lines' for the bytes asked for", () => {
    // The controller-presented path: file_read's structured envelope was already reduced upstream, so
    // `output` IS the file text and `raw` keeps the receipt. Re-parsing that text as an envelope and
    // "reducing" it replaced `cat package.json` with the summary line — content destroyed on the very
    // card whose job is to show it.
    const fileText = JSON.stringify({ name: "omega", version: "1.2.3", private: true, scripts: { build: "tsc", test: "vitest" } }, null, 2);
    const rawReceipt = JSON.stringify({ path: "package.json", content: fileText, evidence: { contentBytes: fileText.length } }, null, 2);
    const { lastFrame } = render(
      <MessageLine
        theme={defaultTuiTheme}
        columns={110}
        message={{ id: "e6", role: "tool", text: "", tool: { name: "file_read", state: "ok", detail: "package.json", output: fileText, raw: rawReceipt, summary: "read 8 lines" } }}
      />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain('"name": "omega"');
    expect(frame).toContain('"build": "tsc"');
    expect(frame).not.toContain("read 8 lines"); // the summary must not REPLACE the body
  });

  it("a JSON stdout whose fields LOOK extractable still renders verbatim when the controller presented it", () => {
    // `cat fixture.json` where the fixture is `{"stdout": "…"}`: the card-level rescue would "extract"
    // the inner field and show only "hello" — the user asked for the file. `raw` marks the output as
    // controller-presented, so the card trusts it byte for byte.
    const fileText = JSON.stringify({ stdout: "hello", exitCode: 0 }, null, 2);
    const rawReceipt = JSON.stringify({ path: "fixture.json", content: fileText }, null, 2);
    const { lastFrame } = render(
      <MessageLine
        theme={defaultTuiTheme}
        columns={110}
        message={{ id: "e7", role: "tool", text: "", tool: { name: "file_read", state: "ok", detail: "fixture.json", output: fileText, raw: rawReceipt, summary: "read 2 lines" } }}
      />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain('"stdout": "hello"');
    expect(frame).toContain('"exitCode": 0');
  });

  it("END TO END (controller → card): `file_read package.json` shows the file text, never the 'N lines' substitute", () => {
    // The exact live path: previewToolResult presents the structured envelope (body + raw receipt +
    // summary), then the card renders what it was handed. Guards the seam contract, not just the units.
    const fileText = JSON.stringify({ name: "omega", version: "1.2.3", scripts: { build: "tsc" } }, null, 2);
    const result: ToolResult = {
      id: "r1",
      name: "file_read",
      ok: true,
      content: { path: "package.json", content: fileText, totalLines: 6 },
    };
    const summary = summarizeToolResult(result.name, result.content, true);
    const preview = previewToolResult(result, summary);
    const { lastFrame } = render(
      <MessageLine
        theme={defaultTuiTheme}
        columns={110}
        message={{ id: "e8", role: "tool", text: "", tool: { name: result.name, state: "ok", detail: "package.json", output: preview.output, ...(preview.raw !== undefined ? { raw: preview.raw } : {}), ...(summary !== undefined ? { summary } : {}) } }}
      />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain('"name": "omega"');
    expect(frame).toContain('"build": "tsc"');
  });

  it("a dumped shell envelope with `raw` set still shows the listing, not `{\"exitCode\"…}`", () => {
    const stdout = "total 24\ndrwxr-xr-x  6 me wheel  192 .\nREADME.md\nnotes.txt\npackage.json\n";
    const envelope = JSON.stringify({
      exitCode: 0,
      timedOut: false,
      stdout,
      stderr: "",
      evidence: { commandLine: ["bash", "-lc", "ls -la"], stdoutPreview: "total 24\n" }
    }, null, 2);
    const { lastFrame } = render(
      <MessageLine
        theme={defaultTuiTheme}
        columns={110}
        message={{
          id: "e9",
          role: "tool",
          text: "",
          tool: { name: "shell", state: "ok", detail: "ls -la", output: envelope, raw: envelope, summary: "exit 0" }
        }}
      />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("README.md");
    expect(frame).toContain("notes.txt");
    expect(frame).not.toContain('"exitCode"');
    expect(frame).not.toContain("commandLine");
  });

  it("a dumped shell envelope stays a listing even when /verbose raises outputMax", () => {
    const stdout = "total 24\ndrwxr-xr-x  6 me wheel  192 .\nREADME.md\nnotes.txt\npackage.json\n";
    const envelope = JSON.stringify({
      exitCode: 0,
      timedOut: false,
      stdout,
      stderr: "",
      evidence: { commandLine: ["bash", "-lc", "ls -la"], stdoutPreview: "total 24\n" }
    }, null, 2);
    const { lastFrame } = render(
      <MessageLine
        theme={defaultTuiTheme}
        columns={110}
        outputMax={1000}
        message={{
          id: "e10",
          role: "tool",
          text: "",
          tool: { name: "shell", state: "ok", detail: "ls -la", output: envelope, raw: envelope, summary: "exit 0" }
        }}
      />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("README.md");
    expect(frame).not.toContain('"exitCode"');
  });
});


describe("DX8-CORE-05 successful grouped bodies", () => {
  it("shows every body with verbose enabled and keeps the default explored summary compact", () => {
    const message = { id: "group-bodies", role: "tool" as const, text: "", toolGroup: ["ALPHA", "BETA", "GAMMA"].map((id) => ({ name: "file_read", state: "ok" as const, detail: `${id}.txt`, summary: "1 line", output: `BODY_${id}` })) };
    const compact = render(<MessageLine theme={defaultTuiTheme} message={message} />).lastFrame() ?? "";
    expect(compact).toContain("Explored");
    expect(compact).toContain("1 line");
    for (const id of ["ALPHA", "BETA", "GAMMA"]) expect(compact).not.toContain(`BODY_${id}`);
    const verbose = render(<MessageLine theme={defaultTuiTheme} message={message} outputMax={1000} />).lastFrame() ?? "";
    for (const id of ["ALPHA", "BETA", "GAMMA"]) expect.soft(verbose).toContain(`BODY_${id}`);
  });
});

describe("DX8-CORE-04 full body inspection", () => {
  it.each(["plain", "object", "envelope"])("recovers the tail of %s content only in verbose mode", (shape) => {
    const text = Array.from({ length: 90 }, (_, i) => `line-${i} ${"x".repeat(50)}`).join("\n") + "\nTAIL_DX8_04";
    const receipt = { exitCode: 0, timedOut: false, stdout: text, stderr: "stderr fixture" };
    const content = shape === "plain" ? text : shape === "object" ? receipt : JSON.stringify(receipt);
    const preview = previewToolResult({ name: "shell", callId: "long", ok: true, content } as unknown as ToolResult);
    const message = { id: "long", role: "tool" as const, text: "", tool: { name: "shell", state: "ok" as const, ...preview } };
    const compact = render(<MessageLine theme={defaultTuiTheme} message={message} />).lastFrame() ?? "";
    expect(compact).not.toContain("TAIL_DX8_04");
    expect(compact).toMatch(/more lines|truncated/);
    const verbose = render(<MessageLine theme={defaultTuiTheme} message={message} outputMax={1000} />).lastFrame() ?? "";
    expect(verbose).toContain("TAIL_DX8_04");
    expect(verbose).not.toContain('"exitCode"');
    expect(verbose).not.toContain('"stdout"');
  });
  it("bounds a single long line only in the compact card", () => {
    const output = "x".repeat(5000) + "TAIL_SINGLE_LINE";
    const message = { id: "wide", role: "tool" as const, text: "", tool: { name: "file_read", state: "ok" as const, output } };
    const frame = render(<MessageLine theme={defaultTuiTheme} message={message} />).lastFrame() ?? "";
    expect(frame).not.toContain("TAIL_SINGLE_LINE");
    expect(frame).toContain("truncated");
  });
});

describe("DX8-REVIEW-COR-02 file content is not process status", () => {
  it("keeps a successful file_read successful when the retained file quotes a curl exit beyond the compact fold", () => {
    const tail = "example: curl exit 22 means HTTP failure";
    const text = "normal output\n".repeat(350) + tail + "\n";
    expect(text.indexOf(tail)).toBeGreaterThan(4000);
    const result: ToolResult = {
      id: "read-receipt",
      name: "file_read",
      ok: true,
      content: { path: "logs/diagnostic.log", content: text },
    };
    const summary = summarizeToolResult(result.name, result.content, true);
    const preview = previewToolResult(result, summary);
    const tool = {
      id: "read-receipt",
      name: result.name,
      state: deriveToolResultState(result),
      ...preview,
      ...(summary !== undefined ? { summary } : {}),
    };
    expect(tool.state).toBe("ok");
    let state = initialTuiState({
      model: "echo", sandbox: true, turn: 0, inputTokens: 0, outputTokens: 0,
      costUsd: 0, costPriced: false, bgTasks: 0, busy: false, statusLabel: "ready",
    });
    state = applyTuiEvent(state, { type: "tool", tool });
    expect.soft(state.toolRun[0]?.state).toBe("ok");
    state = applyTuiEvent(state, { type: "streamEnd" });
    expect(state.messages).toHaveLength(1);
    const message = state.messages[0]!;
    expect.soft(message.tool?.state).toBe("ok");
    expect(message.tool?.output).toContain(tail);

    const compact = render(<MessageLine theme={defaultTuiTheme} message={message} />);
    const compactFrame = compact.lastFrame() ?? "";
    compact.unmount();
    expect.soft(compactFrame).toContain("✓");
    expect(compactFrame).not.toContain("✗");

    const verbose = render(<MessageLine theme={defaultTuiTheme} message={message} outputMax={1000} />);
    const verboseFrame = verbose.lastFrame() ?? "";
    verbose.unmount();
    expect(verboseFrame).not.toContain("✗");
    expect(verboseFrame).toContain(tail);

    const { entries } = buildTranscriptEntries(state.messages, undefined);
    expect(entries[0]?.title).not.toContain("✗");
    expect(pagerLines(entries, false).some((line) => line.text === tail)).toBe(true);
    const copy = resolveCopyTarget(entries, 1);
    expect(copy.ok && copy.entry.rawText).toContain(tail);
  });
});

describe("DX8-REVIEW-COR-03 successful non-shell document receipts", () => {
  it.each(["web_fetch", "file_read"] as const)("keeps %s successful from preview through compact/verbose cards, pager and copy", (name) => {
    const quote = "example: curl exit 22 means HTTP failure";
    const text = name === "web_fetch"
      ? "normal output\n".repeat(350) + quote + "\n"
      : JSON.stringify({ ok: false, response: "x".repeat(4900) });
    expect(text.length).toBeGreaterThan(4000);
    expect(text.length).toBeLessThan(8000);
    if (name === "web_fetch") expect(text.indexOf(quote)).toBeGreaterThan(4000);
    const result: ToolResult = name === "web_fetch" ? {
      id: "document-receipt", name, ok: true,
      content: {
        ok: true, backend: "fixture", requestUrl: "https://example.test/docs",
        url: "https://example.test/docs", title: "Exit codes", truncated: false, text,
      },
    } : {
      id: "document-receipt", name, ok: true,
      content: {
        path: "fixtures/failure.json", content: text,
        startLine: 1, endLine: 1, totalLines: 1, truncated: false,
        evidence: { path: "fixtures/failure.json", contentPreview: text.slice(0, 2000), contentBytes: text.length, lines: "1-1 of 1" },
      },
    };
    const summary = summarizeToolResult(name, result.content, true);
    const preview = previewToolResult(result, summary);
    // The existing presenter trims trailing whitespace; retain all of its bounded body, not its receipt.
    const expectedBody = text.trimEnd();
    expect(preview.output).toBe(expectedBody);
    expect(JSON.parse(preview.raw ?? "{}")).toEqual(result.content);
    const tool = {
      id: result.id, name, state: deriveToolResultState(result), ...preview,
      ...(summary !== undefined ? { summary } : {}),
    };
    expect(tool.state).toBe("ok");
    let state = initialTuiState({
      model: "echo", sandbox: true, turn: 0, inputTokens: 0, outputTokens: 0,
      costUsd: 0, costPriced: false, bgTasks: 0, busy: false, statusLabel: "ready",
    });
    state = applyTuiEvent(state, { type: "tool", tool });
    expect.soft(state.messages).toHaveLength(0);
    expect.soft(state.toolRun[0]?.state).toBe("ok");
    state = applyTuiEvent(state, { type: "streamEnd" });
    expect(state.messages).toHaveLength(1);
    const message = state.messages[0]!;
    expect.soft(message.tool?.state).toBe("ok");
    expect(message.tool?.output).toBe(expectedBody);
    expect(message.tool?.raw).toBe(preview.raw);

    const compact = render(<MessageLine theme={defaultTuiTheme} message={message} />);
    const compactFrame = compact.lastFrame() ?? "";
    compact.unmount();
    expect.soft(compactFrame).toContain("✓");
    expect.soft(compactFrame).not.toContain("✗");
    expect(compactFrame).toMatch(/more lines|truncated/u);
    if (name === "web_fetch") expect(compactFrame).not.toContain(quote);

    const verbose = render(<MessageLine theme={defaultTuiTheme} message={message} outputMax={1000} />);
    const verboseFrame = verbose.lastFrame() ?? "";
    verbose.unmount();
    expect.soft(verboseFrame).toContain("✓");
    expect.soft(verboseFrame).not.toContain("✗");
    // Cards clip a wide line at the terminal edge; exact bytes belong to pager/copy below.
    if (name === "web_fetch") {
      expect(verboseFrame).toContain(quote);
    } else {
      expect(verboseFrame).toContain('"ok": false');
      expect(verboseFrame).toContain('"response":');
      expect(verboseFrame).not.toContain('{"ok":false,"response":"');
    }
    expect(verboseFrame).not.toContain('"contentPreview"');

    const { entries } = buildTranscriptEntries(state.messages, undefined);
    expect.soft(entries[0]?.title).toContain("✓");
    expect(entries[0]?.rawText).toBe(expectedBody);
    expect(pagerLines(entries, false).filter((line) => line.kind !== "header").map((line) => line.text).join("\n"))
      .toBe(name === "file_read" ? formatToolOutput(expectedBody) : expectedBody);
    expect(pagerLines(entries, true).filter((line) => line.kind !== "header").map((line) => line.text).join("\n"))
      .toBe(expectedBody);
    const copy = resolveCopyTarget(entries, 1);
    expect(copy.ok && copy.entry.rawText).toBe(expectedBody);
  });

  it("computes multi-file diff totals over the full diff even past 4,000 characters", () => {
    const bigLines = Array.from({ length: 300 }, (_, i) => `+const line_${i} = "padding-to-exceed-four-thousand-chars";`).join("\n");
    const fullDiff = [
      "diff --git a/big.ts b/big.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/big.ts",
      "@@ -0,0 +1,300 @@",
      bigLines,
      "diff --git a/second.ts b/second.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/second.ts",
      "@@ -0,0 +1,2 @@",
      "+export const a = 1;",
      "+export const b = 2;"
    ].join("\n");
    expect(fullDiff.length).toBeGreaterThan(4000);
    const message = { id: "diff-big", role: "tool" as const, text: "", tool: { name: "diff", state: "ok" as const, detail: "staged", output: fullDiff } };
    const compact = render(<MessageLine theme={defaultTuiTheme} message={message} />);
    const frame = compact.lastFrame() ?? "";
    compact.unmount();
    expect(frame).toContain("2 files");
    expect(frame).toContain("big.ts");
    expect(frame).toContain("second.ts");
    expect(frame).toContain("+302");
  });
});
