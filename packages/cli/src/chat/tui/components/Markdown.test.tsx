import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { Markdown } from "./Markdown.js";
import { defaultTuiTheme } from "../theme.js";
import { detectTerminalImageProtocol, formatTerminalImageFallback } from "../terminal-images.js";

describe("Markdown (Ink renderer)", () => {
  it("keeps image markdown useful as text when graphics are unavailable", () => {
    expect(detectTerminalImageProtocol({ TERM: "dumb" })).toBeUndefined();
    expect(formatTerminalImageFallback("chart", "./chart.png")).toContain("./chart.png");
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"![chart](./chart.png)"} />
    );
    expect(lastFrame()).toContain("[image: chart · ./chart.png · unavailable]");
    unmount();
  });

  it("shows the text fallback, never an empty span, in a Kitty-protocol terminal", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-markdown-image-"));
    const png = path.join(dir, "pixel.png");
    writeFileSync(
      png,
      Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"),
    );
    vi.stubEnv("TERM_PROGRAM", "WezTerm");
    vi.stubEnv("OMEGA_TUI_IMAGES", "on");
    try {
      expect(detectTerminalImageProtocol()).toBe("kitty");
      const { lastFrame, unmount } = render(
        <Markdown theme={defaultTuiTheme} text={`before ![chart](${png}) after`} />
      );
      expect(lastFrame()).toContain("[image: chart");
      unmount();
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("renders a heading, inline emphasis, and a fenced code block, stripping markers", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"# Hi\n**bold** and `code`\n```\nx=1\n```"} />
    );
    const frame = lastFrame() ?? "";
    // Content survives.
    expect(frame).toContain("Hi");
    expect(frame).toContain("bold");
    expect(frame).toContain("code");
    expect(frame).toContain("x=1");
    // Markers are stripped (this is what actually proves rendering, not just passthrough).
    expect(frame).not.toContain("**");
    expect(frame).not.toContain("# Hi");
    expect(frame).not.toContain("```");
    unmount();
  });

  it("renders multiple inline tokens on one line", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"plain *italic* then **strong** end"} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("plain");
    expect(frame).toContain("italic");
    expect(frame).toContain("strong");
    expect(frame).toContain("end");
    expect(frame).not.toContain("*");
    unmount();
  });

  it("renders bulleted and numbered lists with bullets", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"- first item\n- second item\n1. step one"} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("first item");
    expect(frame).toContain("second item");
    expect(frame).toContain("step one");
    expect(frame).toContain("•");
    unmount();
  });

  it("renders a blockquote with a muted bar", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"> quoted text"} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("quoted text");
    expect(frame).toContain("│");
    unmount();
  });

  it("renders a whole-message JSON dump as a code card, not a pipe table", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={'{"name":"omega","pipe":"a | b"}'} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("json");
    expect(frame).toContain('"name"');
    expect(frame).toContain("omega");
    expect(frame).not.toContain("| Name |");
    unmount();
  });

  it("does not re-parse markdown inside a fenced code block", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"```\n**not bold** here\n```"} />
    );
    const frame = lastFrame() ?? "";
    // Verbatim inside a fence — markers preserved.
    expect(frame).toContain("**not bold**");
    unmount();
  });

  it("renders task lists with ☑/☐ glyphs, stripping the [x]/[ ] markers (W1-14)", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"- [x] shipped\n- [ ] pending"} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("☑ shipped");
    expect(frame).toContain("☐ pending");
    expect(frame).not.toContain("[x]");
    expect(frame).not.toContain("[ ]");
    unmount();
  });

  it("renders --- as a hairline rule, not literal dashes (W1-14)", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"above\n---\nbelow"} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/─{10,}/);
    expect(frame).not.toContain("---");
    unmount();
  });

  it("indents nested list items under their parent (W1-14)", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"- parent\n  - child"} />
    );
    const lines = (lastFrame() ?? "").split("\n");
    expect(lines[0]).toMatch(/^• parent/);
    expect(lines[1]).toMatch(/^ {2}• child/);
    unmount();
  });

  it("wrapped list-item lines continue under the text, not the marker (W1-14 hanging indent)", () => {
    const long = Array.from({ length: 40 }, () => "word").join(" ");
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={`- ${long}`} />);
    const lines = (lastFrame() ?? "").split("\n");
    expect(lines.length).toBeGreaterThan(1);
    expect(lines[0]).toMatch(/^• word/);
    expect(lines[1]).toMatch(/^ {2}word/); // continuation aligns under the text column, past the marker
    unmount();
  });

  it("emits an OSC-8 hyperlink for http(s) links and keeps the muted (url) suffix (W1-14)", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"see [docs](https://x.dev/guide) now"} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("\u001B]8;;https://x.dev/guide\u0007docs\u001B]8;;\u0007");
    expect(frame).toContain("(https://x.dev/guide)"); // non-supporting terminals still see the URL
    unmount();
  });

  it("never emits OSC-8 for a non-http(s) URL — styled label + suffix only (W1-14)", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"[evil](javascript:alert(1))"} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("\u001B]8");
    expect(frame).toContain("evil");
    unmount();
  });

  it("renders a fitting pipe table as a real grid (W2-14)", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"| Name | Role |\n|------|------|\n| Ada  | eng  |"} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Name │ Role");
    expect(frame).toContain("─┼─");
    expect(frame).toContain("Ada");
    expect(frame).not.toContain("|"); // raw source pipes are gone
    unmount();
  });

  it("transposes an over-wide table to key/value records at a narrow width (W2-14)", () => {
    const wide = [
      "| Name | Role | Team | Location | Started | Notes |",
      "|---|---|---|---|---|---|",
      "| Ada | eng | core | Berlin | 2021 | writes the kernels |"
    ].join("\n");
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={wide} columns={30} />);
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("|"); // never the raw over-wide grid
    const lines = frame.split("\n");
    expect(lines.some((l) => l.includes("Name") && l.includes("Ada"))).toBe(true);
    expect(lines.some((l) => l.includes("Location") && l.includes("Berlin"))).toBe(true);
    unmount();
  });

  it("token-highlights a tagged code fence without altering the visible source (W4-05)", () => {
    const src = ["```ts", 'const greeting = "hi"; // note', "function run() { return 42 }", "```"].join("\n");
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={src} />);
    const frame = lastFrame() ?? "";
    // Every character of the source survives verbatim — highlighting only adds (stripped-in-test) color.
    expect(frame).toContain('const greeting = "hi"; // note');
    expect(frame).toContain("function run() { return 42 }");
    expect(frame).toContain("ts"); // the language label still shows
    expect(frame).not.toContain("```");
    unmount();
  });

  it("preserves multi-line strings inside a code fence line-for-line (W4-05)", () => {
    const src = ["```js", "const t = `line one", "line two`;", "```"].join("\n");
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={src} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("line one");
    expect(frame).toContain("line two`;");
    unmount();
  });

  it("unwraps a whole-message ```md wrapper instead of rendering one giant code block (W2-14)", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"```md\n# Title\n**bold** body\n```"} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Title");
    expect(frame).toContain("bold");
    expect(frame).not.toContain("```");
    expect(frame).not.toContain("**"); // emphasis parsed, not shown verbatim
    expect(frame).not.toContain("#"); // heading parsed
    unmount();
  });

  it("renders a display math block as unicode, dropping the $$ delimiters (W4-07)", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"$$\nE = mc^2\n$$"} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("E = mc²");
    expect(frame).not.toContain("$$");
    unmount();
  });

  it("renders inline $…$ math as unicode inside a paragraph (W4-07)", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"kinetic energy $E = mc^2$ here"} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("E = mc²");
    expect(frame).toContain("kinetic energy");
    expect(frame).toContain("here");
    expect(frame).not.toContain("$");
    unmount();
  });

  it("renders inline math in a heading (W4-07)", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"# The identity $\\alpha + \\beta$"} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("α + β");
    expect(frame).not.toContain("$");
    unmount();
  });

  it("never mangles currency — a non-math $ stays literal (W4-07)", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"it costs $20 and $30 total"} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("$20");
    expect(frame).toContain("$30");
    unmount();
  });

  it("keeps fenced box diagrams to one terminal row per source line", () => {
    const diagram = "```\n┌───────────────┐\n│ a very wide box that exceeds the viewport │\n└───────────────┘\n```";
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={diagram} columns={24} />);
    const boxRows = (lastFrame() ?? "").split("\n").filter((line) => /[┌│└]/u.test(line)).length;
    expect(boxRows).toBe(3);
    unmount();
  });

  it("renders unfenced box-drawing lines as literal nonwrapping text", () => {
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={"Flow:\n│ start │ -> │ **end** │"} columns={80} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("│ start │");
    expect(frame).toContain("**end**");
    unmount();
  });

  it("wraps long lines inside normal code fences instead of silently truncating them", () => {
    const sig = "export async function withRetry<T>(fn: () => Promise<T>, opts: { maxAttempts: number; baseDelayMs: number; maxDelayMs: number }): Promise<T>";
    const { lastFrame, unmount } = render(
      <Markdown theme={defaultTuiTheme} text={`\`\`\`ts\n${sig}\n\`\`\``} columns={64} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("withRetry");
    expect(frame).toContain("maxDelayMs: number");
    expect(frame).toContain("Promise<T>");
    expect(frame).not.toContain("…");
    unmount();
  });

  it("renders inline markdown inside table cells without raw backticks or asterisks", () => {
    const md = [
      "| Feature | Formula |",
      "|---|---|",
      "| **Backoff** | `baseDelayMs * 2^(attempt-1)` |",
      "| Cap | `Math.min(delay, maxDelayMs)` |"
    ].join("\n");
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={md} columns={80} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Backoff");
    expect(frame).toContain("baseDelayMs * 2^(attempt-1)");
    expect(frame).toContain("Math.min(delay, maxDelayMs)");
    expect(frame).not.toContain("`");
    expect(frame).not.toContain("**");
    unmount();
  });

  it("renders unified diffs inside markdown fences with line-number gutter divider", () => {
    const diff = ["```diff", "@@ -1,2 +1,3 @@", " const a = 1;", "-const b = 2;", "+const b = 3;", "```"].join("\n");
    const { lastFrame, unmount } = render(<Markdown theme={defaultTuiTheme} text={diff} columns={80} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("│ -const b = 2;");
    expect(frame).toContain("│ +const b = 3;");
    unmount();
  });
});
