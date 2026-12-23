import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { Composer, applyComposerKey, type ComposerKey, type ComposerSubmitOptions } from "./Composer.js";
import type { SlashMenuEntry } from "./SlashMenu.js";
import { defaultTuiTheme } from "../theme.js";
import type { ChatCompletionListPathEntries } from "../../input-completion.js";
import type { TuiClipboardReader } from "../clipboard.js";
import { collapsePaste } from "../paste-collapse.js";
import { PASTE_FLUSH_MS } from "../terminal-input.js";

/**
 * Composer fluidity — the release-readiness defects measured in the real TUI (F2, F15) and the
 * composer hazards from the inventory. Every rendered test drives the composer through real stdin
 * bytes, exactly as a terminal delivers them.
 */

const ESC = String.fromCharCode(27);
const DOWN = `${ESC}[B`;
const CTRL_LEFT = `${ESC}[1;5D`;
const CTRL_RIGHT = `${ESC}[1;5C`;
const settle = (ms = 40): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const noKeys: ComposerKey = {
  return: false, shift: false, backspace: false, delete: false,
  upArrow: false, downArrow: false, leftArrow: false, rightArrow: false,
  ctrl: false, meta: false, tab: false, escape: false
};
const k = (over: Partial<ComposerKey>): ComposerKey => ({ ...noKeys, ...over });

/** A catalog shaped like the live one where it matters: canonical rows, aliases, and alias STUBS. */
const CATALOG: readonly SlashMenuEntry[] = [
  { name: "/help", summary: "see what you can do here", aliases: ["/?", "/commands"] },
  { name: "/docs", summary: "alias for /help", isAlias: true },
  { name: "/stop", summary: "stop the current response", aliases: ["/cancel"] },
  { name: "/cancel-task", summary: "cancel a background task" },
  { name: "/todos", summary: "show the plan checklist" },
  { name: "/todo", summary: "alias for /todos", isAlias: true },
  { name: "/model", summary: "choose which AI model to use" },
  { name: "/effort", summary: "reasoning effort", acceptsArgs: true },
  { name: "/background", summary: "start an agent in the background — inspect docs --json" }
];

interface HarnessProps {
  readonly initial?: string;
  readonly onSubmit?: (v: string, options?: ComposerSubmitOptions) => void;
  readonly onEscapeConsumed?: () => void;
  readonly commandEntries?: readonly SlashMenuEntry[];
  readonly listPathEntries?: ChatCompletionListPathEntries;
  readonly vimEnabled?: boolean;
  readonly readClipboard?: TuiClipboardReader;
  readonly messageDraft?: string;
  readonly expose?: (setValue: (v: string) => void) => void;
}

/** Controlled wrapper — the draft lives in the parent and is echoed back, exactly as App wires it. */
function Harness(props: HarnessProps) {
  const [value, setValue] = useState(props.initial ?? "");
  props.expose?.(setValue);
  return (
    <Composer
      theme={defaultTuiTheme}
      value={value}
      onChange={setValue}
      onSubmit={props.onSubmit ?? (() => {})}
      placeholder="type here"
      columns={100}
      {...(props.commandEntries !== undefined ? { commandEntries: props.commandEntries } : {})}
      {...(props.listPathEntries !== undefined ? { listPathEntries: props.listPathEntries } : {})}
      {...(props.onEscapeConsumed !== undefined ? { onEscapeConsumed: props.onEscapeConsumed } : {})}
      {...(props.vimEnabled !== undefined ? { vimEnabled: props.vimEnabled } : {})}
      {...(props.readClipboard !== undefined ? { readClipboard: props.readClipboard } : {})}
      {...(props.messageDraft !== undefined ? { messageDraft: props.messageDraft } : {})}
    />
  );
}

/** The composer's draft line(s): the last bordered box, minus the frame, prompt and caret. */
function draft(frame: string | undefined): string {
  const lines = (frame ?? "").split("\n");
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i]?.startsWith("╭") === true) { start = i; }
  }
  const out: string[] = [];
  for (let i = start + 1; i < lines.length && !(lines[i] ?? "").startsWith("╰"); i += 1) {
    out.push((lines[i] ?? "").replace(/^│ ?/, "").replace(/ ?│$/, "").replace(/^› /, "").replace(/^ {2}/, "").replace(/▍/g, "").trimEnd());
  }
  const text = out.join("\n").trim();
  return text === "type here" ? "" : text;
}

describe("F2 — Esc on a menu opened by a lone trigger takes the trigger back", () => {
  it("`/` then Esc empties the composer, so the next message is not sent as `/fix the bug`", async () => {
    const submitted: string[] = [];
    const consumed = vi.fn();
    const { stdin, lastFrame } = render(
      <Harness commandEntries={CATALOG} onSubmit={(v) => submitted.push(v)} onEscapeConsumed={consumed} />
    );
    stdin.write("/");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("/model"));
    stdin.write(ESC);
    await vi.waitFor(() => expect(draft(lastFrame())).toBe(""));
    expect(consumed).toHaveBeenCalledTimes(1);
    for (const ch of "fix the bug") { stdin.write(ch); }
    await vi.waitFor(() => expect(draft(lastFrame())).toBe("fix the bug"));
    await settle();
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toEqual(["fix the bug"]));
  });

  it("Esc on a menu for a typed command closes the menu and KEEPS the text", async () => {
    const { stdin, lastFrame } = render(<Harness commandEntries={CATALOG} />);
    stdin.write("/mo");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("choose which AI model"));
    stdin.write(ESC);
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("choose which AI model"));
    expect(draft(lastFrame())).toBe("/mo");
  });

  it("`@` then Esc removes the lone `@` (and only it)", async () => {
    const list: ChatCompletionListPathEntries = async () => [{ name: "README.md", kind: "file" }];
    const consumed = vi.fn();
    const { stdin, lastFrame } = render(<Harness listPathEntries={list} onEscapeConsumed={consumed} />);
    stdin.write("look at @");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("@README.md"));
    stdin.write(ESC);
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("@README.md"));
    expect(draft(lastFrame())).toBe("look at");
    expect(consumed).toHaveBeenCalledTimes(1);
  });
});

describe("the \"No command\" panel takes the Esc it advertises (flow-slash-discovery)", () => {
  it("with NO suggestions, Esc closes the panel, keeps the text, and tells App the Esc was used", async () => {
    const consumed = vi.fn();
    const { stdin, lastFrame } = render(<Harness commandEntries={CATALOG} onEscapeConsumed={consumed} />);
    stdin.write("/qqqqqq");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("No command /qqqqqq"));
    expect(lastFrame() ?? "").toContain("esc dismiss");
    stdin.write(ESC);
    // It used to fall through unclaimed: the panel stayed up, and App — which only skips its idle
    // clear for an Esc the Composer claimed — could wipe the line under a panel promising "dismiss".
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("No command /qqqqqq"));
    expect(draft(lastFrame())).toBe("/qqqqqq");
    expect(consumed).toHaveBeenCalledTimes(1);
  });
});

describe("F15 — Enter runs a command typed in full, whatever the menu highlights", () => {
  async function typeAndEnter(text: string): Promise<{ submitted: string[]; frame: string }> {
    const submitted: string[] = [];
    const { stdin, lastFrame } = render(<Harness commandEntries={CATALOG} onSubmit={(v) => submitted.push(v)} />);
    for (const ch of text) { stdin.write(ch); await settle(5); }
    await settle();
    stdin.write("\r");
    await settle(60);
    return { submitted, frame: lastFrame() ?? "" };
  }

  it("`/cancel` runs /cancel — it used to complete to the highlighted `/cancel-task `", async () => {
    const { submitted, frame } = await typeAndEnter("/cancel");
    expect(submitted).toEqual(["/cancel"]);
    expect(draft(frame)).toBe("");
  });

  it("`/todo` (an alias stub the menu never lists) runs, instead of completing to `/todos `", async () => {
    const { submitted } = await typeAndEnter("/todo");
    expect(submitted).toEqual(["/todo"]);
  });

  it("`/docs` while the fuzzy search highlights `/background` runs `/docs`", async () => {
    const { submitted } = await typeAndEnter("/docs");
    expect(submitted).toEqual(["/docs"]);
  });

  it("a half-typed name runs the highlighted command (Tab is the key that completes)", async () => {
    const { submitted } = await typeAndEnter("/mod");
    expect(submitted).toEqual(["/model"]);
  });
});

describe("argument picker — Enter runs what was typed; only a CHOSEN value is submitted", () => {
  it("`/effort ` + Enter runs the bare command (it used to send `/effort low`)", async () => {
    const submitted: string[] = [];
    const { stdin } = render(<Harness initial="/effort " onSubmit={(v) => submitted.push(v)} />);
    await settle();
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toEqual(["/effort"]));
  });

  it("`/eff` Enter Enter completes then runs `/effort` — never a setting nobody chose", async () => {
    const submitted: string[] = [];
    const { stdin, lastFrame } = render(<Harness commandEntries={CATALOG} onSubmit={(v) => submitted.push(v)} />);
    stdin.write("/eff");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("reasoning effort"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("xhigh"));
    expect(submitted).toEqual([]);
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toEqual(["/effort"]));
  });

  it("↓ then Enter submits the value the user moved to", async () => {
    const submitted: string[] = [];
    const { stdin, lastFrame } = render(<Harness initial="/effort " onSubmit={(v) => submitted.push(v)} />);
    stdin.write(DOWN);
    stdin.write(DOWN);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("▸ medium"));
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toEqual(["/effort medium"]));
  });

  it("Tab fills the highlighted value WITHOUT sending; the next Enter sends it", async () => {
    const submitted: string[] = [];
    const { stdin, lastFrame } = render(<Harness initial="/effort h" onSubmit={(v) => submitted.push(v)} />);
    stdin.write("\t");
    await vi.waitFor(() => expect(draft(lastFrame())).toBe("/effort high"));
    expect(submitted).toEqual([]);
    await settle();
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toEqual(["/effort high"]));
  });

  it("Enter on a typed prefix runs the highlighted value the hint line names", async () => {
    const submitted: string[] = [];
    const { stdin, lastFrame } = render(<Harness initial="/effort x" onSubmit={(v) => submitted.push(v)} />);
    await settle();
    expect(lastFrame() ?? "").toContain("⏎ run /effort xhigh");
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toEqual(["/effort xhigh"]));
  });
});

describe("@-mention — Enter on a token that already IS the file sends", () => {
  const list: ChatCompletionListPathEntries = async () => [
    { name: "README.md", kind: "file" },
    { name: "READING.md", kind: "file" }
  ];

  it("typed `@README.md` + Enter sends the message instead of re-inserting the path", async () => {
    const submitted: string[] = [];
    const { stdin, lastFrame } = render(<Harness listPathEntries={list} onSubmit={(v) => submitted.push(v)} />);
    stdin.write("see @README.md");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("insert path"));
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toEqual(["see @README.md"]));
  });

  it("a PREFIX still completes on Enter (the list is how you finish a path)", async () => {
    const submitted: string[] = [];
    const { stdin, lastFrame } = render(<Harness listPathEntries={list} onSubmit={(v) => submitted.push(v)} />);
    stdin.write("see @READM");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("@README.md"));
    stdin.write("\r");
    await vi.waitFor(() => expect(draft(lastFrame())).toBe("see @README.md"));
    expect(submitted).toEqual([]);
  });
});

describe("word motion and word delete (reducer)", () => {
  const at = (value: string, cursor: number, input: string, key: ComposerKey) =>
    applyComposerKey({ value, historyIndex: 0, cursor }, input, key, []);

  it("⌃←/⌃→ move by word and NEVER delete (Ink reports them as ctrl + empty input)", () => {
    const left = at("run the tests now", 17, "", k({ ctrl: true, leftArrow: true }));
    expect(left.value).toBe("run the tests now");
    expect(left.cursor).toBe(14);
    expect(left.killed).toBeUndefined();
    const right = at("run the tests now", 0, "", k({ ctrl: true, rightArrow: true }));
    expect(right.cursor).toBe(3);
  });

  it("⌥B / ⌥F (Option+arrows on macOS terminals) move by word", () => {
    expect(at("alpha beta", 10, "b", k({ meta: true })).cursor).toBe(6);
    expect(at("alpha beta", 0, "f", k({ meta: true })).cursor).toBe(5);
  });

  it("⌥⌫ deletes the word before the cursor onto the kill ring", () => {
    const r = at("alpha beta", 10, "", k({ meta: true, delete: true }));
    expect(r.value).toBe("alpha ");
    expect(r.killed).toBe("beta");
  });

  it("⌃W deletes a paste token WHOLE — half a token dropped the pasted payload at submit", () => {
    const paste = collapsePaste(Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n"), "");
    expect(paste).toBeDefined();
    const token = paste!.placeholder;
    const value = `fix ${token}`;
    const r = at(value, value.length, "w", k({ ctrl: true }));
    expect(r.value).toBe("fix ");
    expect(r.killed).toBe(token);
  });

  it("rendered: ⌃← then typing inserts at the word boundary, the draft intact", async () => {
    const { stdin, lastFrame } = render(<Harness />);
    stdin.write("one two");
    await vi.waitFor(() => expect(draft(lastFrame())).toBe("one two"));
    stdin.write(CTRL_LEFT);
    await settle();
    stdin.write("X");
    await vi.waitFor(() => expect(draft(lastFrame())).toBe("one Xtwo"));
    stdin.write(CTRL_RIGHT);
    await settle();
    stdin.write("!");
    await vi.waitFor(() => expect(draft(lastFrame())).toBe("one Xtwo!"));
  });
});

describe("newline keys", () => {
  it("⌃J (a line feed) inserts a newline and never sends", async () => {
    const submitted: string[] = [];
    const { stdin, lastFrame } = render(<Harness onSubmit={(v) => submitted.push(v)} />);
    stdin.write("first");
    await settle();
    stdin.write("\n");
    await settle();
    stdin.write("second");
    await vi.waitFor(() => expect(draft(lastFrame())).toBe("first\nsecond"));
    expect(submitted).toEqual([]);
  });

  it("the idle footer no longer promises ⇧⏎ (a plain CR on most terminals, which SENDS)", () => {
    const frame = render(<Harness />).lastFrame() ?? "";
    expect(frame).toContain("⌃J/⌥⏎ newline");
    expect(frame).not.toContain("⇧⏎");
  });

  it("vim INSERT: a split ⌥⏎ (ESC, then CR inside the window) breaks the line instead of sending", async () => {
    const submitted: string[] = [];
    const { stdin, lastFrame } = render(<Harness vimEnabled onSubmit={(v) => submitted.push(v)} />);
    stdin.write("abc");
    await vi.waitFor(() => expect(draft(lastFrame())).toBe("abc"));
    stdin.write(ESC);
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    stdin.write("\r");
    await settle();
    stdin.write("d");
    await vi.waitFor(() => expect(draft(lastFrame())).toBe("abc\nd"));
    expect(submitted).toEqual([]);
    expect(lastFrame() ?? "").toContain("-- INSERT --");
  });
});

describe("slow bracketed paste", () => {
  it("a paste the flush timer cut short does not SEND its tail; a real ⏎ afterwards does", async () => {
    const submitted: string[] = [];
    const { stdin, lastFrame } = render(<Harness onSubmit={(v) => submitted.push(v)} />);
    stdin.write(`${ESC}[200~first line\n`);
    await settle(PASTE_FLUSH_MS + 80); // a laggy link: the rest of the paste is late
    stdin.write("second line\r");     // pre-fix: decoded as text + SUBMIT → half a paste sent
    await settle();
    stdin.write(`${ESC}[201~`);
    await settle();
    expect(submitted).toEqual([]);
    expect(draft(lastFrame())).toBe("first line\nsecond line");
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted.map((v) => v.trim())).toEqual(["first line\nsecond line"]));
  });
});

describe("externally replaced drafts are undoable", () => {
  it("⌃⇧Z restores a draft App cleared (Esc-clear, steer flush, editor round-trip)", async () => {
    let setExternal: ((v: string) => void) | undefined;
    const { stdin, lastFrame } = render(<Harness expose={(set) => { setExternal = set; }} />);
    stdin.write("a long draft worth keeping");
    await vi.waitFor(() => expect(draft(lastFrame())).toBe("a long draft worth keeping"));
    setExternal!("");
    await vi.waitFor(() => expect(draft(lastFrame())).toBe(""));
    stdin.write("\x1b[122;6u"); // ⌃⇧Z (kitty CSI-u)
    await vi.waitFor(() => expect(draft(lastFrame())).toBe("a long draft worth keeping"));
  });
});

describe("⌃V clipboard — asynchronous, and never silent", () => {
  it("an async clipboard lands at the cursor when it resolves", async () => {
    let release: ((text: string) => void) | undefined;
    const reader: TuiClipboardReader = () => new Promise((resolve) => { release = (text) => resolve({ kind: "text", text }); });
    const { stdin, lastFrame } = render(<Harness readClipboard={reader} />);
    stdin.write("pre ");
    await settle();
    stdin.write("\x16");
    await settle();
    expect(release).toBeDefined();
    release!("PASTED");
    await vi.waitFor(() => expect(draft(lastFrame())).toBe("pre PASTED"));
  });

  it("an empty clipboard says so in the footer", async () => {
    const { stdin, lastFrame } = render(<Harness readClipboard={async () => ({ kind: "empty" })} />);
    stdin.write("\x16");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("nothing to paste"));
  });
});

describe("F2 — a `/word prose` line App gave back offers ⏎ send-as-message", () => {
  it("Enter sends the untouched draft as a MESSAGE and the footer says so first", async () => {
    const calls: Array<{ v: string; options?: ComposerSubmitOptions }> = [];
    const { stdin, lastFrame } = render(
      <Harness
        initial="/fix the bug"
        messageDraft="/fix the bug"
        onSubmit={(v, options) => calls.push({ v, ...(options !== undefined ? { options } : {}) })}
      />
    );
    expect(lastFrame() ?? "").toContain("/fix is not a command · ⏎ send this as a message");
    stdin.write("\r");
    await vi.waitFor(() => expect(calls).toEqual([{ v: "/fix the bug", options: { asMessage: true } }]));
  });

  it("once edited it is an ordinary draft again", async () => {
    const calls: Array<{ v: string; options?: ComposerSubmitOptions }> = [];
    const { stdin, lastFrame } = render(
      <Harness initial="/fix the bug" messageDraft="/fix the bug" onSubmit={(v, options) => calls.push({ v, ...(options !== undefined ? { options } : {}) })} />
    );
    stdin.write("s");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("is not a command"));
    await settle();
    stdin.write("\r");
    await vi.waitFor(() => expect(calls).toEqual([{ v: "/fix the bugs" }]));
  });
});
