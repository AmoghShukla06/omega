import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { StreamingAssistant } from "./StreamingAssistant.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiTool } from "../types.js";

describe("StreamingAssistant (Ink)", () => {
  it("renders the omega label and live streaming markdown", () => {
    const { lastFrame, unmount } = render(
      <StreamingAssistant theme={defaultTuiTheme} streamingText={"**streaming** now\n"} tools={[]} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("omega");
    expect(frame).toContain("streaming");
    expect(frame).toContain("now");
    // Markdown body — markers stripped.
    expect(frame).not.toContain("**");
    unmount();
  });

  it("renders the tool activity lane above the text", () => {
    const tools: TuiTool[] = [{ id: "t1", name: "grep", state: "running" }];
    const { lastFrame, unmount } = render(
      <StreamingAssistant theme={defaultTuiTheme} streamingText={"working on it\n"} tools={tools} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Grep");              // UXC-1: humanized tool name in the activity lane
    expect(frame).toContain("working on it");
    expect(frame.indexOf("Grep")).toBeLessThan(frame.indexOf("working on it"));
    unmount();
  });

  it("renders a thinking section with a header when present", () => {
    const { lastFrame, unmount } = render(
      <StreamingAssistant
        theme={defaultTuiTheme}
        streamingText={"answer text\n"}
        thinking={{ text: "let me reason about this", streaming: true }}
        tools={[]}
      />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("thinking");
    expect(frame).toContain("let me reason about this");
    expect(frame).toContain("answer text");
    unmount();
  });

  it("compact reasoning-as-status shows the latest bold header, not earlier paragraphs", () => {
    const thinking = {
      text: "**Mapping the runtime** long dump that must not paint.\nmore dump\n**Auditing the server surface**",
      streaming: true
    };
    const { lastFrame, unmount } = render(
      <StreamingAssistant theme={defaultTuiTheme} streamingText={"ok\n"} thinking={thinking} tools={[]} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("thinking… Auditing the server surface");
    expect(frame).not.toContain("Mapping the runtime");
    expect(frame).not.toContain("long dump that must not paint");
    unmount();
  });

  it("verbose reasoning still shows the full thinking stream", () => {
    const thinking = {
      text: "**Mapping the runtime** keep this in verbose\n**Auditing the server surface**",
      streaming: true
    };
    const { lastFrame, unmount } = render(
      <StreamingAssistant theme={defaultTuiTheme} streamingText={"ok\n"} thinking={thinking} tools={[]} verbose />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Mapping the runtime");
    expect(frame).toContain("keep this in verbose");
    unmount();
  });

  it("omits the thinking section when absent", () => {
    const { lastFrame, unmount } = render(
      <StreamingAssistant theme={defaultTuiTheme} streamingText={"just an answer\n"} tools={[]} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("thinking");
    expect(frame).toContain("just an answer");
    unmount();
  });

  it("reveals COMPLETE lines but HOLDS the in-flight partial line (line-by-line streaming)", () => {
    const { lastFrame, unmount } = render(
      <StreamingAssistant theme={defaultTuiTheme} streamingText={"first line\nsecond line\nstill typi"} tools={[]} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("first line");   // complete lines shown
    expect(frame).toContain("second line");
    expect(frame).not.toContain("still typi"); // the partial line is held until its newline arrives
    unmount();
  });

  it("shows the first partial line immediately before its newline arrives", () => {
    const { lastFrame, unmount } = render(
      <StreamingAssistant theme={defaultTuiTheme} streamingText="Starting the analysis" tools={[]} />
    );
    expect(lastFrame() ?? "").toContain("Starting the analysis");
    unmount();
  });

  it("bounds the repaint body to its tail and reports held-back lines", () => {
    const body = `${Array.from({ length: 30 }, (_, index) => `line-${index + 1}`).join("\n")}\n`;
    // 8 rows = margin + header + the note + 5 body rows.
    const { lastFrame, unmount } = render(
      <StreamingAssistant theme={defaultTuiTheme} streamingText={body} tools={[]} maxRows={8} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("line-30");
    expect(frame).toContain("line-26");
    expect(frame).not.toContain("line-10");
    expect(frame).toMatch(/earlier line/);
    expect(frame.split("\n").length).toBeLessThanOrEqual(8);
    unmount();
  });

  it("keeps a just-settled tool visible until the transcript accepts it", () => {
    const { lastFrame, unmount } = render(
      <StreamingAssistant
        theme={defaultTuiTheme}
        streamingText=""
        tools={[]}
        settledRun={[{ name: "file_read", state: "ok", detail: "a.ts" }]}
      />
    );
    expect(lastFrame() ?? "").toContain("Read");
    expect(lastFrame() ?? "").toContain("a.ts");
    unmount();
  });

  // ST1c — shimmer placeholder before the first answer token.
  it("shows the shimmer placeholder before the first token, and drops it once text arrives", () => {
    const before = render(<StreamingAssistant theme={defaultTuiTheme} streamingText={""} tools={[]} />);
    expect(before.lastFrame() ?? "").toContain("░"); // the shimmer's distinctive shade glyph
    before.unmount();

    const after = render(<StreamingAssistant theme={defaultTuiTheme} streamingText={"hello there\n"} tools={[]} />);
    const afterFrame = after.lastFrame() ?? "";
    expect(afterFrame).not.toContain("░"); // replaced by the real body on the first delta
    expect(afterFrame).toContain("hello there");
    after.unmount();
  });

  it("shows the shimmer under a running tool lane before the answer starts (the real mount window)", () => {
    // App mounts StreamingAssistant once a turn is active — often a tool is running with no answer text yet.
    const tools: TuiTool[] = [{ id: "t1", name: "grep", state: "running" }];
    const { lastFrame, unmount } = render(
      <StreamingAssistant theme={defaultTuiTheme} streamingText={""} tools={tools} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Grep"); // the tool lane
    expect(frame).toContain("░");    // and the shimmer placeholder below it, awaiting the first token
    unmount();
  });
});

describe("StreamingAssistant reveal cadence (ST1a)", () => {
  // Uses REAL timers + short waits: the reveal advances on a live setInterval, and ink re-renders on the
  // resulting setState (fake timers run the interval callback but don't flush ink's out-of-band repaint).
  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("with cadence OFF (default), every complete line renders immediately", () => {
    const { lastFrame, unmount } = render(
      <StreamingAssistant theme={defaultTuiTheme} streamingText={"alpha\nbeta\ngamma\n"} tools={[]} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("alpha");
    expect(frame).toContain("gamma"); // no pacing — all complete lines are shown at once
    unmount();
  });

  it("with cadence ON, holds back the buffer initially then reveals the committed prefix a line at a time", async () => {
    const { frames, lastFrame, unmount } = render(
      <StreamingAssistant theme={defaultTuiTheme} streamingText={"alpha\nbeta\ngamma\n"} tools={[]} revealCadenceMs={15} />
    );
    // First synchronous frame: nothing committed yet, so the whole buffer is NOT dumped.
    expect(lastFrame() ?? "").not.toContain("gamma");

    // Every frame ink painted is kept, so the reveal is read from them, not from what one moment after a
    // fixed sleep shows: on a loaded machine the interval can be late, or several ticks land together.
    const deadline = Date.now() + 10_000;
    while (!(lastFrame() ?? "").includes("gamma") && Date.now() < deadline) await delay(10);

    // A tick committed the first whole line before the whole buffer was shown.
    expect(frames.some((frame) => frame.includes("alpha") && !frame.includes("gamma"))).toBe(true);

    // Enough ticks to catch up: the whole message is revealed.
    const endFrame = lastFrame() ?? "";
    expect(endFrame).toContain("alpha");
    expect(endFrame).toContain("beta");
    expect(endFrame).toContain("gamma");
    unmount();
  });
});

describe("StreamingAssistant JSON hold + fence hold (no dumps, no flicker)", () => {
  it("does not paint incomplete whole-message JSON (hold until parse)", () => {
    const incomplete = '{\n  "TUI_STREAM_JSON_NEEDLE": true,\n  "pipe": "a | b"\n';
    const { lastFrame, unmount } = render(
      <StreamingAssistant theme={defaultTuiTheme} streamingText={incomplete} tools={[]} columns={80} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("omega");
    expect(frame).not.toContain("TUI_STREAM_JSON_NEEDLE");
    expect(frame).not.toMatch(/\| Name \|/);
    expect(frame).not.toMatch(/\bjson\b/);
    unmount();
  });

  it("does not dump a single-line incomplete JSON object as first-line writing", () => {
    const { lastFrame, unmount } = render(
      <StreamingAssistant theme={defaultTuiTheme} streamingText={'{"streamJsonNeedle": "abc'} tools={[]} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("streamJsonNeedle");
    expect(frame).not.toContain('"abc');
    unmount();
  });

  it("paints an answer that starts with a citation bracket instead of hiding it as JSON", () => {
    const { lastFrame, unmount } = render(
      <StreamingAssistant theme={defaultTuiTheme} streamingText={"[1] Smith et al. CITATION_NEEDLE\n[2] second"} tools={[]} columns={80} />
    );
    expect(lastFrame() ?? "").toContain("CITATION_NEEDLE");
    unmount();
  });

  it("snaps a complete JSON document into a json card even without a trailing newline", () => {
    const complete = '{\n  "TUI_STREAM_JSON_NEEDLE": true\n}';
    const { lastFrame, unmount } = render(
      <StreamingAssistant theme={defaultTuiTheme} streamingText={complete} tools={[]} columns={80} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("TUI_STREAM_JSON_NEEDLE");
    expect(frame).toMatch(/\bjson\b/);
    unmount();
  });

  it("holds an open fence as dim raw text instead of an empty bordered markdown card", () => {
    const { lastFrame, unmount } = render(
      <StreamingAssistant theme={defaultTuiTheme} streamingText={"Here is the fix:\n```ts\nconst x = 1\n"} tools={[]} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Here is the fix:");
    expect(frame).toContain("```ts");
    expect(frame).toContain("const x = 1");
    unmount();
  });

  it("holds an open table instead of painting flickering pipe-paragraphs", () => {
    const { lastFrame, unmount } = render(
      <StreamingAssistant
        theme={defaultTuiTheme}
        streamingText={"Results:\n| Name | Role |\n|------|------|\n| Ada  | eng  |\n"}
        tools={[]}
      />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Results:");
    expect(frame).not.toContain("Ada");
    unmount();
  });
});

// F16 — the live block is Ink's repainting region: a frame taller than the terminal cannot be erased,
// and the clear-screen fallback Ink takes then eats the last transcript line on the next repaint (the
// measured `Done.` loss). Whatever streams, the block must paint at most `maxRows` rows — counted in
// WRAPPED screen rows at the real width, with an open block sharing the budget with settled lines.
describe("StreamingAssistant live row budget (F16)", () => {
  // ink-testing-library lays out at 100 columns; pass the same width so the budget and Ink agree.
  const COLUMNS = 100;
  const codeLines = Array.from({ length: 30 }, (_, i) => `const v${i} = ${i} * 2; // ${"x".repeat(i)}`);
  const height = (frame: string): number => frame.split("\n").length;

  it("an OPEN code fence taller than the budget shows its tail, not the whole block", () => {
    const text = `Here is code:\n\n\`\`\`js\n${codeLines.join("\n")}\n`;
    const { lastFrame, unmount } = render(
      <StreamingAssistant theme={defaultTuiTheme} streamingText={text} tools={[]} columns={COLUMNS} maxRows={12} />
    );
    const frame = lastFrame() ?? "";
    expect(height(frame)).toBeLessThanOrEqual(12);
    expect(frame).toContain("const v29 = 29 * 2;"); // the arriving line stays in view
    expect(frame).not.toContain("const v0 = 0 * 2;");
    expect(frame).toMatch(/↑ \d+ earlier lines/);
    unmount();
  });

  it("the earlier-lines note names where the full answer lands: scrollback, or the fullscreen transcript", () => {
    const text = `Here is code:\n\n\`\`\`js\n${codeLines.join("\n")}\n`;
    const scrollback = render(
      <StreamingAssistant theme={defaultTuiTheme} streamingText={text} tools={[]} columns={COLUMNS} maxRows={12} />
    );
    expect(scrollback.lastFrame() ?? "").toContain("lands in scrollback");
    scrollback.unmount();
    const fullscreen = render(
      <StreamingAssistant theme={defaultTuiTheme} streamingText={text} tools={[]} columns={COLUMNS} maxRows={12} fullscreen />
    );
    const frame = fullscreen.lastFrame() ?? "";
    expect(frame).toMatch(/↑ \d+ earlier lines/);
    expect(frame).not.toContain("scrollback"); // fullscreen has none
    expect(frame).toContain("PgUp");
    fullscreen.unmount();
  });

  it("a code block cut by the budget keeps its code box (re-opened fence) and the text after it", () => {
    const text = `Here is code:\n\n\`\`\`js\n${codeLines.join("\n")}\n\`\`\`\nDone.\n`;
    const { lastFrame, unmount } = render(
      <StreamingAssistant theme={defaultTuiTheme} streamingText={text} tools={[]} columns={COLUMNS} maxRows={14} />
    );
    const frame = lastFrame() ?? "";
    expect(height(frame)).toBeLessThanOrEqual(14);
    expect(frame).toContain("Done.");
    expect(frame).toContain("const v29 = 29 * 2;");
    expect(frame).toContain("╭"); // the tail still renders inside a bordered code box, not as prose
    expect(frame).toContain("╰");
    unmount();
  });

  it("counts wrapped screen rows, not source lines", () => {
    const long = (n: number): string => `row${n} ${"lorem ipsum dolor sit amet ".repeat(9)}end${n}`;
    const text = `${Array.from({ length: 8 }, (_, i) => long(i)).join("\n")}\n`;
    const { lastFrame, unmount } = render(
      <StreamingAssistant theme={defaultTuiTheme} streamingText={text} tools={[]} columns={COLUMNS} maxRows={12} />
    );
    const frame = lastFrame() ?? "";
    expect(height(frame)).toBeLessThanOrEqual(12);
    expect(frame).toContain("end7");
    expect(frame).toMatch(/earlier line/);
    unmount();
  });

  it("verbose mode is budgeted too: the thinking stream and the answer both fit", () => {
    const thinking = { text: Array.from({ length: 40 }, (_, i) => `step ${i} of the reasoning`).join("\n"), streaming: false };
    const answer = `${Array.from({ length: 40 }, (_, i) => `answer-line-${i}`).join("\n")}\n`;
    const { lastFrame, unmount } = render(
      <StreamingAssistant theme={defaultTuiTheme} streamingText={answer} thinking={thinking} tools={[]} columns={COLUMNS} maxRows={16} verbose />
    );
    const frame = lastFrame() ?? "";
    expect(height(frame)).toBeLessThanOrEqual(16);
    expect(frame).toContain("thinking");
    expect(frame).toContain("step 39 of the reasoning");
    expect(frame).toContain("answer-line-39");
    unmount();
  });

  it("a first line still streaming without a newline shows its tail", () => {
    const text = `${Array.from({ length: 300 }, (_, i) => `w${i}`).join(" ")} TAIL_NEEDLE`;
    const { lastFrame, unmount } = render(
      <StreamingAssistant theme={defaultTuiTheme} streamingText={text} tools={[]} columns={COLUMNS} maxRows={8} />
    );
    const frame = lastFrame() ?? "";
    expect(height(frame)).toBeLessThanOrEqual(8);
    expect(frame).toContain("TAIL_NEEDLE");
    unmount();
  });

  it("a wide tool fan-out folds its older rows into a note", () => {
    const tools: TuiTool[] = Array.from({ length: 20 }, (_, i) => ({ id: `t${i}`, name: "grep", state: "running", detail: `pattern-${i}` }));
    const { lastFrame, unmount } = render(
      <StreamingAssistant theme={defaultTuiTheme} streamingText={"working\n"} tools={tools} columns={COLUMNS} maxRows={12} />
    );
    const frame = lastFrame() ?? "";
    expect(height(frame)).toBeLessThanOrEqual(12);
    expect(frame).toContain("pattern-19");
    expect(frame).toContain("working");
    expect(frame).toMatch(/earlier tool/);
    unmount();
  });

  it("holds the floor budget with tools and compact thinking present (the lane and thinking give way)", () => {
    const tools: TuiTool[] = Array.from({ length: 3 }, (_, i) => ({ id: `t${i}`, name: "grep", state: "running", detail: `pattern-${i}` }));
    const thinking = { text: "weighing the options", streaming: true };
    const answer = `${Array.from({ length: 30 }, (_, i) => `answer-line-${i}`).join("\n")}\n`;
    for (const verbose of [false, true]) {
      for (const streamingText of [answer, `${answer}still typing`]) {
        const { lastFrame, unmount } = render(
          <StreamingAssistant theme={defaultTuiTheme} streamingText={streamingText} thinking={thinking} tools={tools} columns={COLUMNS} maxRows={4} verbose={verbose} />
        );
        const frame = lastFrame() ?? "";
        expect(height(frame), frame).toBeLessThanOrEqual(4);
        expect(frame).toContain("▌ omega");
        unmount();
      }
    }
  });
});

describe("StreamingAssistant beside the live activity line", () => {
  it("drops its own pre-answer shimmer and 'thinking…' wording; the reasoning summary stays as a quiet ✻ row", () => {
    const { lastFrame, unmount } = render(
      <StreamingAssistant
        theme={defaultTuiTheme}
        streamingText=""
        thinking={{ text: "**Planning the migration**", streaming: true }}
        tools={[]}
        activityLine
      />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("✻ Planning the migration");
    expect(frame).not.toContain("thinking…");
    expect(frame).not.toMatch(/[░▒▓]/u); // no shimmer bar
    unmount();
  });

  it("without the line it keeps the shimmer and its own wording", () => {
    const { lastFrame, unmount } = render(
      <StreamingAssistant theme={defaultTuiTheme} streamingText="" thinking={{ text: "**Planning the migration**", streaming: true }} tools={[]} />
    );
    expect(lastFrame() ?? "").toContain("thinking… Planning the migration");
    unmount();
  });
});
