import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { TranscriptPager } from "./TranscriptPager.js";
import { defaultTuiTheme } from "../theme.js";
import {
  buildTranscriptEntries,
  pagerFooterHint,
  pagerPositionLine,
  type TranscriptSource,
} from "../transcript-source.js";
import type { TuiMessage } from "../types.js";

let seq = 0;
function msg(role: TuiMessage["role"], text: string, tool?: TuiMessage["tool"]): TuiMessage {
  seq += 1;
  return { id: `p${seq}`, role, text, ...(tool !== undefined ? { tool } : {}) };
}

function sourceOf(live: readonly TuiMessage[], durable?: readonly TuiMessage[]): TranscriptSource {
  return buildTranscriptEntries(live, durable);
}

const noop = (): void => {};

describe("TranscriptPager (Ctrl-T overlay)", () => {
  it("renders numbered entries with the FULL tool output (retro-expand) + honest provenance", () => {
    const output = Array.from({ length: 12 }, (_, i) => `tool out ${i + 1}`).join("\n");
    const source = sourceOf([
      msg("user", "run it"),
      msg("tool", "", { name: "bash", state: "ok", detail: "pnpm test", output, elapsedMs: 2100 }),
      msg("assistant", "done"),
    ]);
    const { lastFrame } = render(
      <TranscriptPager
        theme={defaultTuiTheme}
        source={source}
        raw={false}
        rows={40}
        onClose={noop}
        onToggleRaw={noop}
      />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("transcript · 3 entries");
    expect(frame).toContain("nothing in the saved record yet"); // no durable record — never claimed
    expect(frame).toContain("1 · user");
    expect(frame).toContain("2 · tool ✓ bash");
    for (let i = 1; i <= 12; i += 1) {
      expect(frame).toContain(`tool out ${i}`); // the scrollback card truncates; the pager never does
    }
    expect(frame).toContain("/copy <n>");
  });

  it("claims the saved record only when it contributed, and marks RAW mode in the header", () => {
    const source = sourceOf([msg("user", "hi")], [msg("user", "hi")]);
    const { lastFrame } = render(
      <TranscriptPager
        theme={defaultTuiTheme}
        source={source}
        raw={true}
        rows={10}
        onClose={noop}
        onToggleRaw={noop}
      />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("from the saved session record");
    expect(frame).toContain("· RAW");
    expect(frame).toContain("· saved");
  });

  it("wraps long lines by default and lets no-wrap mode scroll to the tail", async () => {
    const text = `${"x".repeat(60)} tail-visible`;
    const source = sourceOf([msg("assistant", text)]);
    const { lastFrame, stdin } = render(
      <TranscriptPager
        theme={defaultTuiTheme}
        source={source}
        raw={true}
        columns={24}
        rows={20}
        onClose={noop}
        onToggleRaw={noop}
      />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("tail-visible"));
    expect(lastFrame() ?? "").toContain("no-wrap");

    stdin.write("w");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("no-wrap"));
    expect(lastFrame() ?? "").not.toContain("tail-visible");

    for (let i = 0; i < 4; i += 1) stdin.write("\u001b[C");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("tail-visible"));
  });

  it("j/G/g scroll the line window", async () => {
    const body = Array.from({ length: 30 }, (_, i) => `line-${i + 1}`).join("\n");
    const source = sourceOf([msg("assistant", body)]);
    const { lastFrame, stdin } = render(
      <TranscriptPager
        theme={defaultTuiTheme}
        source={source}
        raw={true}
        rows={5}
        onClose={noop}
        onToggleRaw={noop}
      />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("lines 1–5 of 31"));
    expect(lastFrame() ?? "").not.toContain("line-30");
    stdin.write("G"); // jump to the bottom
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("line-30"));
    expect(lastFrame() ?? "").toContain("lines 27–31 of 31");
    stdin.write("g"); // back to the top
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("lines 1–5 of 31"));
    stdin.write("j"); // one line down
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("lines 2–6 of 31"));
    stdin.write("k"); // one line back up
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("lines 1–5 of 31"));
  });

  it("`/` search jumps to the match and shows the match counter; n steps through", async () => {
    const body = [
      ...Array.from({ length: 20 }, (_, i) => `filler ${i + 1}`),
      "needle one",
      "more filler",
      "needle two",
    ].join("\n");
    const source = sourceOf([msg("assistant", body)]);
    const { lastFrame, stdin } = render(
      <TranscriptPager
        theme={defaultTuiTheme}
        source={source}
        raw={true}
        rows={5}
        onClose={noop}
        onToggleRaw={noop}
      />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("filler 1"));
    stdin.write("/");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("enter jumps"));
    stdin.write("needle");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("/needle"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("2 matches · 1/2"));
    expect(lastFrame() ?? "").toContain("needle one");
    stdin.write("n");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("2 matches · 2/2"));
    expect(lastFrame() ?? "").toContain("needle two");
  });

  it("finds a query that the wrap column cuts in two", async () => {
    // Content is 36 cells wide at 40 columns: "ERROR: boom" starts at cell 31 and wraps after "ERROR".
    const body = [
      ...Array.from({ length: 12 }, (_, i) => `filler ${i + 1}`),
      `${"x".repeat(31)}ERROR: boom happened`,
    ].join("\n");
    const source = sourceOf([msg("assistant", body)]);
    const { lastFrame, stdin } = render(
      <TranscriptPager
        theme={defaultTuiTheme}
        source={source}
        raw={true}
        columns={40}
        rows={4}
        onClose={noop}
        onToggleRaw={noop}
      />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("filler 1"));
    stdin.write("/");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("enter jumps"));
    stdin.write("ERROR: boom");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("/ERROR: boom"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("1 match · 1/1"));
    expect(lastFrame() ?? "").toContain("ERROR");
  });

  it("e selects the user entry under the cursor", async () => {
    const onEdit = vi.fn();
    const source = sourceOf([msg("user", "fix this"), msg("assistant", "done")]);
    const { stdin, lastFrame } = render(
      <TranscriptPager
        theme={defaultTuiTheme}
        source={source}
        raw={false}
        rows={10}
        onClose={noop}
        onToggleRaw={noop}
        onEdit={onEdit}
      />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("fix this"));
    stdin.write("e");
    await vi.waitFor(() =>
      expect(onEdit).toHaveBeenCalledWith(
        expect.objectContaining({ rawText: "fix this", turn: 1 }),
      ),
    );
  });

  it("e edits the message on screen below a line that wraps", async () => {
    const onEdit = vi.fn();
    const source = sourceOf([
      msg("user", "x".repeat(200)),
      msg("assistant", "done"),
      msg("user", "second ask"),
      msg("assistant", `${"tail\n".repeat(12)}end`),
    ]);
    const { stdin, lastFrame } = render(
      <TranscriptPager
        theme={defaultTuiTheme}
        source={source}
        raw={false}
        columns={40}
        rows={4}
        onClose={noop}
        onToggleRaw={noop}
        onEdit={onEdit}
      />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("xxxx"));
    // The body starts below the blank row under the title.
    const firstBodyRow = (): string =>
      (lastFrame() ?? "")
        .split("\n")
        .slice(1)
        .join("\n")
        .split(/│ +│\n/u)[1]
        ?.split("\n")[0] ?? "";
    for (let step = 0; step < 30 && !firstBodyRow().includes("second ask"); step += 1) {
      const before = lastFrame();
      stdin.write("j");
      await vi.waitFor(() => expect(lastFrame()).not.toBe(before));
    }
    expect(firstBodyRow()).toContain("second ask");
    stdin.write("e");
    await vi.waitFor(() => expect(onEdit).toHaveBeenCalledTimes(1));
    expect(onEdit).toHaveBeenCalledWith(
      expect.objectContaining({ rawText: "second ask", turn: 2 }),
    );
  });

  it("the footer takes at most two rows at 80 columns, position included", () => {
    for (const [wrapMode, diffView] of [
      [true, undefined],
      [false, undefined],
      [true, "split"],
      [false, "inline"],
    ] as const) {
      const footer = `${pagerPositionLine(98_765, 40, 123_456)} · ${pagerFooterHint(wrapMode, diffView)}`;
      expect(footer.length).toBeLessThanOrEqual(2 * 76 - 12);
      for (const key of ["/ search", "e edit", "r raw", "/copy <n>", "q close"])
        expect(footer).toContain(key);
    }
    expect(pagerFooterHint(true)).toContain("w no-wrap");
    expect(pagerFooterHint(false)).toContain("w wrap ←/→");
  });

  it("q closes and r toggles raw mode", async () => {
    const onClose = vi.fn();
    const onToggleRaw = vi.fn();
    const source = sourceOf([msg("assistant", "hello")]);
    const { stdin, lastFrame } = render(
      <TranscriptPager
        theme={defaultTuiTheme}
        source={source}
        raw={false}
        rows={10}
        onClose={onClose}
        onToggleRaw={onToggleRaw}
      />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("hello"));
    stdin.write("r");
    await vi.waitFor(() => expect(onToggleRaw).toHaveBeenCalledTimes(1));
    stdin.write("q");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  // Persona sim (power-slash-tour): the footer promises "q close", so the FIRST q — and the first Esc —
  // must close the viewer, with no earlier key needed to "wake" it.
  it.each([
    ["q", "q"],
    ["Esc", "\u001b"],
  ])("the first %s closes the viewer, with no key before it", async (_label, keys) => {
    const onClose = vi.fn();
    const source = sourceOf([msg("assistant", "hello")]);
    const { stdin, lastFrame } = render(
      <TranscriptPager
        theme={defaultTuiTheme}
        source={source}
        raw={false}
        rows={10}
        onClose={onClose}
        onToggleRaw={noop}
      />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("hello"));
    stdin.write(keys);
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("the mouse wheel scrolls the line window a few lines at a time (W4-03)", async () => {
    const body = Array.from({ length: 30 }, (_, i) => `line-${i + 1}`).join("\n");
    const source = sourceOf([msg("assistant", body)]);
    const { lastFrame, stdin } = render(
      <TranscriptPager
        theme={defaultTuiTheme}
        source={source}
        raw={true}
        rows={5}
        onClose={noop}
        onToggleRaw={noop}
      />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("lines 1–5 of 31"));
    stdin.write("\x1b[<65;1;1M"); // wheel down one notch → +3 lines
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("lines 4–8 of 31"));
    stdin.write("\x1b[<64;1;1M"); // wheel up one notch → back to the top
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("lines 1–5 of 31"));
  });

  it("wheel scrolling works mid-search and never leaks the escape into the search draft (W4-03)", async () => {
    const body = Array.from({ length: 30 }, (_, i) => `line-${i + 1}`).join("\n");
    const source = sourceOf([msg("assistant", body)]);
    const { lastFrame, stdin } = render(
      <TranscriptPager
        theme={defaultTuiTheme}
        source={source}
        raw={true}
        rows={5}
        onClose={noop}
        onToggleRaw={noop}
      />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("lines 1–5 of 31"));
    stdin.write("/"); // open the search draft
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("enter jumps"));
    stdin.write("\x1b[<65;1;1M"); // wheel down while the search draft is open
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("lines 4–8 of 31"));
    // the draft stays a bare "/…" prompt — the raw sequence was NOT typed into it
    expect(lastFrame() ?? "").toContain("/▌");
  });

  it("advertises the edit shortcut", () => {
    expect(pagerFooterHint()).toContain("e edit");
  });

  it("automatically opens split diffs on a wide terminal and toggles with s", async () => {
    const source = sourceOf([msg("assistant", "@@ -1,2 +1,2 @@\n-old\n+new")]);
    const { lastFrame, stdin } = render(
      <TranscriptPager
        theme={defaultTuiTheme}
        source={source}
        raw={true}
        rows={10}
        columns={120}
        onClose={noop}
        onToggleRaw={noop}
      />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("SPLIT"));
    expect(lastFrame() ?? "").toContain("old");
    expect(lastFrame() ?? "").toContain("new");
    stdin.write("s");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("SPLIT"));
    stdin.write("s");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("SPLIT"));
  });

  it("jumps to the next and previous hunk with bracket keys", async () => {
    const source = sourceOf([
      msg("assistant", "@@ -1,1 +1,1 @@\n-first\n+first-new\n@@ -30,1 +30,1 @@\n-last\n+last-new"),
    ]);
    const { lastFrame, stdin } = render(
      <TranscriptPager
        theme={defaultTuiTheme}
        source={source}
        raw={true}
        rows={4}
        columns={80}
        onClose={noop}
        onToggleRaw={noop}
      />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("lines 1–4"));
    stdin.write("]");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("last-new"));
    stdin.write("[");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("first-new"));
  });

  it("wraps a long line in the split view, so search and scrolling still count terminal rows", async () => {
    const long = `${"word ".repeat(60)}tail-of-the-line`;
    const source = sourceOf([msg("assistant", `${long}\n@@ -1,1 +1,1 @@\n-old\n+new-side`)]);
    const { lastFrame, stdin } = render(
      <TranscriptPager
        theme={defaultTuiTheme}
        source={source}
        raw={true}
        rows={3}
        columns={100}
        onClose={noop}
        onToggleRaw={noop}
      />,
    );
    // The header, the long line on four rows, the hunk header and one row of two cells.
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/SPLIT[\s\S]*lines 1–3 of 7/u));
    const height = (lastFrame() ?? "").split("\n").length;
    stdin.write("/");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("enter jumps"));
    stdin.write("new-side");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("/new-side"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/old[^\n]*│[^\n]*new-side/u));
    expect(lastFrame() ?? "").toContain("lines 5–7 of 7");
    expect((lastFrame() ?? "").split("\n").length).toBe(height + 1); // plus the search line
    expect(lastFrame() ?? "").toContain("s inline");
    expect(lastFrame() ?? "").not.toContain("w no-wrap");
  });

  it("falls back to inline on a narrow terminal", async () => {
    const source = sourceOf([msg("assistant", "@@ -1,2 +1,2 @@\n-old\n+new")]);
    const { lastFrame } = render(
      <TranscriptPager
        theme={defaultTuiTheme}
        source={source}
        raw={true}
        rows={10}
        columns={80}
        onClose={noop}
        onToggleRaw={noop}
      />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("SPLIT"));
  });

  it("shows the empty-state line when there is nothing to page", () => {
    const { lastFrame } = render(
      <TranscriptPager
        theme={defaultTuiTheme}
        source={sourceOf([])}
        raw={false}
        rows={10}
        onClose={noop}
        onToggleRaw={noop}
      />,
    );
    expect(lastFrame() ?? "").toContain("nothing here yet — say something first.");
  });
});
