/**
 * TURN CONTROL regression suite.
 *
 * Every test here was written against a REPRODUCED defect and proven to FAIL on the pre-fix code.
 * They guard the owner-facing invariants for the interaction performed dozens of times a day:
 * type, send, interrupt, re-prompt.
 *
 *   T1  the composer must never drop characters, however fast they arrive
 *   T2  a bracketed paste split across Ink events must land as its payload, never as `[201~`
 *   T3  Enter must submit identically whether it arrives in its own chunk or glued to the text
 *   T4  a parked approval must not let the user's prose make the security decision
 *
 * The Composer is a CONTROLLED component: its `value` comes from App state. React commits state
 * asynchronously, so a handler that derives the next draft from the `value` prop reads a draft that
 * is one (or more) commits behind. Keystrokes that arrive inside one commit window therefore all
 * compute from the same stale base and overwrite each other — the defect the owner feels as
 * "HARBOR-9 arrived as BOR-9".
 *
 * These tests drive the real component through a real Ink render with a real controlled parent, and
 * deliver keystrokes WITHOUT awaiting a render between them — which is exactly what a terminal does
 * when a human types faster than the frame budget.
 */
import { act, useState } from "react";
import { describe, expect, it, afterEach, vi } from "vitest";
import { Composer } from "./components/Composer.js";
import { approvalAction } from "./components/ApprovalOverlay.js";
import { defaultTuiTheme } from "./theme.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";

const renderer = createTrackedInkRenderer();
afterEach(() => {
  renderer.cleanup();
});

/** Let Ink flush pending React commits and repaint. */
async function settle(ms = 30): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** The command on the dropdown's highlighted row, read off the PAINTED frame the user is looking at. */
function selectedRow(frame: string): string | undefined {
  for (const line of frame.split("\n")) {
    const match = /▸\s+(\/\S+)/.exec(line);
    if (match !== null) {
      return match[1];
    }
  }
  return undefined;
}

/**
 * A controlled host mirroring App's ownership of the draft: `useState` + `value`/`onChange`.
 * `seen` records every submitted line so a test can assert on what the TURN actually carried.
 */
function ControlledComposer(props: {
  readonly onSubmit?: (text: string) => void;
  readonly onDraft?: (text: string) => void;
}) {
  const [input, setInput] = useState("");
  return (
    <Composer
      theme={defaultTuiTheme}
      value={input}
      onChange={(next) => {
        setInput(next);
        props.onDraft?.(next);
      }}
      onSubmit={(text) => {
        setInput("");
        props.onSubmit?.(text);
      }}
      columns={120}
    />
  );
}

/**
 * A host that ALSO writes the draft FROM OUTSIDE the composer, which is what App really does: the
 * alt+↑ queue pop, the double-Esc steer rewind, the `$EDITOR` round-trip and the stray input an
 * overlay collected all call `setInput` directly. `setDraft.current` is that outside writer.
 */
function ExternallyWrittenComposer(props: {
  readonly setDraft: { current: ((text: string) => void) | undefined };
  readonly onDraft?: (text: string) => void;
}) {
  const [input, setInput] = useState("");
  props.setDraft.current = setInput;
  return (
    <Composer
      theme={defaultTuiTheme}
      value={input}
      onChange={(next) => {
        setInput(next);
        props.onDraft?.(next);
      }}
      onSubmit={() => setInput("")}
      columns={120}
    />
  );
}

/** A stable, fully-visible command list so the dropdown's contents never move under a test. */
const MENU_ENTRIES = [
  { name: "/reset", summary: "one" },
  { name: "/resume", summary: "two" },
  { name: "/retry", summary: "three" },
  { name: "/review", summary: "four" }
];

function MenuComposer(props: { readonly onDraft?: (text: string) => void }) {
  const [input, setInput] = useState("");
  return (
    <Composer
      theme={defaultTuiTheme}
      value={input}
      onChange={(next) => {
        setInput(next);
        props.onDraft?.(next);
      }}
      onSubmit={() => setInput("")}
      commands={MENU_ENTRIES.map((e) => e.name)}
      commandEntries={MENU_ENTRIES}
      columns={120}
    />
  );
}

function SearchComposer(props: {
  readonly history: readonly string[];
  readonly onDraft?: (text: string) => void;
}) {
  const [input, setInput] = useState("");
  return (
    <Composer
      theme={defaultTuiTheme}
      value={input}
      history={props.history}
      onChange={(next) => {
        setInput(next);
        props.onDraft?.(next);
      }}
      onSubmit={() => setInput("")}
      columns={120}
    />
  );
}

describe("T1 — the composer never drops characters under load", () => {
  it("keeps every character of a burst typed inside ONE React commit window", async () => {
    const drafts: string[] = [];
    const { stdin } = renderer.render(<ControlledComposer onDraft={(d) => drafts.push(d)} />);
    await settle();

    // A human at ~180 wpm delivers runs of characters faster than Ink can repaint. Writing them
    // back-to-back with no await between is the faithful reproduction: React batches, so every
    // handler in this window sees the SAME stale `value` prop.
    const typed = "HARBOR-9";
    for (const ch of typed) {
      stdin.write(ch);
    }
    await settle();

    expect(drafts.at(-1)).toBe(typed);
  });

  it("keeps every character across several commit windows with no gaps", async () => {
    const drafts: string[] = [];
    const { stdin } = renderer.render(<ControlledComposer onDraft={(d) => drafts.push(d)} />);
    await settle();

    const typed = "List the topics of every message I have sent you so far, verbatim.";
    for (const ch of typed) {
      stdin.write(ch);
    }
    await settle(60);

    expect(drafts.at(-1)).toBe(typed);
  });

  it("submits the WHOLE typed line — the turn carries what the user typed", async () => {
    const submitted: string[] = [];
    const { stdin } = renderer.render(<ControlledComposer onSubmit={(t) => submitted.push(t)} />);
    await settle();

    const typed = "sleep 45; echo LATE > /tmp/omega-marker.txt";
    for (const ch of typed) {
      stdin.write(ch);
    }
    await settle();
    stdin.write("\r");
    await settle();

    expect(submitted).toEqual([typed]);
  });

  it("backspace mid-burst removes exactly one character, not a stale-base rewrite", async () => {
    const drafts: string[] = [];
    const { stdin } = renderer.render(<ControlledComposer onDraft={(d) => drafts.push(d)} />);
    await settle();

    for (const ch of "abcd") {
      stdin.write(ch);
    }
    stdin.write("\x7f"); // Backspace (DEL) in the same commit window as the typing
    await settle();

    expect(drafts.at(-1)).toBe("abc");
  });
});

/**
 * T1 · THE SAME DEFECT ON THE OTHER PATHS INTO THE COMPOSER.
 *
 * Making the DRAFT authoritative fixed the typing path. Everything else the key handler folds —
 * which dropdown row is selected, what the reverse-search query is, whether App's own write to the
 * draft is adopted — was still read from React state, so it still lagged a commit. The failure is
 * identical in kind: keystrokes inside one commit window compute from the same stale base and only
 * the last survives, and on the adopt path the user's restored text is destroyed outright.
 */
describe("T1 — every path that writes the draft is authoritative, not render-lagged", () => {
  it("adopts App's write even after an edit that left App's state unchanged", async () => {
    // "type a character, change your mind" leaves App at the SAME value it started with, so React
    // commits nothing and the composer's own "that change was mine" flag was never cleared. The next
    // write from App — the alt+↑ queue pop, the double-Esc rewind, the stray input an overlay
    // collected — was then mistaken for the composer's own echo and dropped on the floor.
    const setDraft: { current: ((text: string) => void) | undefined } = { current: undefined };
    const drafts: string[] = [];
    const { stdin } = renderer.render(
      <ExternallyWrittenComposer setDraft={setDraft} onDraft={(d) => drafts.push(d)} />
    );
    await settle();

    stdin.write("a");
    stdin.write("\x7f"); // back to "" — App's state ends where it began
    await settle();

    setDraft.current?.("restored by the app");
    await settle();

    stdin.write("!");
    await settle();

    expect(drafts.at(-1)).toBe("restored by the app!");
  });

  it("keeps App's write when the composer never edited at all", async () => {
    const setDraft: { current: ((text: string) => void) | undefined } = { current: undefined };
    const drafts: string[] = [];
    const { stdin } = renderer.render(
      <ExternallyWrittenComposer setDraft={setDraft} onDraft={(d) => drafts.push(d)} />
    );
    await settle();

    setDraft.current?.("popped from the queue");
    await settle();
    stdin.write("?");
    await settle();

    expect(drafts.at(-1)).toBe("popped from the queue?");
  });

  it("moves the dropdown one row per ↓, even when the presses share a commit window", async () => {
    // Wait for commits, not a fixed delay: even the paced control can otherwise read a stale frame.
    // The visible fourth row is the independent oracle; two equally wrong walks must not pass.
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const walk = async (paced: boolean) => {
      const drafts: string[] = [];
      let view!: ReturnType<typeof renderer.render>;
      await act(async () => {
        view = renderer.render(<MenuComposer onDraft={(d) => drafts.push(d)} />);
      });
      const { stdin, lastFrame } = view;
      try {
        await act(async () => { stdin.write("/re"); });
        const frame = lastFrame() ?? "";
        const rows = frame.split("\n").flatMap((line) => {
          const match = /^\s*│\s*(?:▸\s+)?(\/\S+)\s+\d+\s/.exec(line);
          return match === null ? [] : [match[1]];
        });
        expect(rows).toHaveLength(MENU_ENTRIES.length);
        expect(new Set(rows)).toEqual(new Set(MENU_ENTRIES.map((entry) => entry.name)));
        const first = selectedRow(frame);
        expect(first).toBe(rows[0]);
        if (paced) {
          for (let i = 1; i <= 3; i += 1) {
            await act(async () => { stdin.write("[B"); });
            expect(selectedRow(lastFrame() ?? "")).toBe(rows[i]);
          }
        } else {
          // All three keys arrive before React commits; there is no await between them.
          await act(async () => {
            for (let i = 0; i < 3; i += 1) { stdin.write("[B"); }
          });
        }
        const landed = selectedRow(lastFrame() ?? "");
        expect(landed).toBe(rows[3]);
        // ⇥ completes the row the highlight landed on (⏎ would run it), so the draft shows which row it was.
        await act(async () => { stdin.write("\t"); });
        expect(drafts.at(-1)).toBe(`${rows[3]} `);
        return { first, landed, applied: drafts.at(-1) };
      } finally {
        await act(async () => view.unmount());
      }
    };

    try {
      const paced = await walk(true);
      const burst = await walk(false);

      expect(paced.first).toBeDefined();
      expect(paced.landed).not.toBe(paced.first);
      expect(burst.landed).toBe(paced.landed);
      expect(burst.applied).toBe(`${paced.landed} `);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps every character of a reverse-history-search query typed in one burst", async () => {
    const drafts: string[] = [];
    const { stdin } = renderer.render(
      <SearchComposer history={["alpha zebra", "beta"]} onDraft={(d) => drafts.push(d)} />
    );
    await settle();

    stdin.write(""); // ⌃R
    await settle();

    for (const ch of "zeb") {
      stdin.write(ch);
    }
    stdin.write("\r"); // accept the match
    await settle();

    // "zeb" matches only the OLDER entry. A query collapsed to its last character ("b") matches the
    // newer one, so this asserts the whole query survived, not just that something was accepted.
    expect(drafts.at(-1)).toBe("alpha zebra");
  });
});

describe("T2 — bracketed paste split across Ink events lands as its payload", () => {
  it("assembles a paste delivered as three separate useInput calls", async () => {
    const drafts: string[] = [];
    const { stdin } = renderer.render(<ControlledComposer onDraft={(d) => drafts.push(d)} />);
    await settle();

    // Ink 6.8 delivers a bracketed paste as THREE calls: start marker, payload, end marker.
    stdin.write("[200~");
    stdin.write("burst paste payload");
    stdin.write("[201~");
    await settle();

    expect(drafts.at(-1)).toBe("burst paste payload");
  });

  it("assembles a paste whose events are spaced far apart in time", async () => {
    const drafts: string[] = [];
    const { stdin } = renderer.render(<ControlledComposer onDraft={(d) => drafts.push(d)} />);
    await settle();

    stdin.write("[200~");
    await settle(40);
    stdin.write("paced paste payload");
    await settle(40);
    stdin.write("[201~");
    await settle();

    expect(drafts.at(-1)).toBe("paced paste payload");
  });

  it("never leaves a bracketed-paste marker in the draft", async () => {
    const drafts: string[] = [];
    const { stdin } = renderer.render(<ControlledComposer onDraft={(d) => drafts.push(d)} />);
    await settle();

    stdin.write("[200~");
    stdin.write("hello");
    stdin.write("[201~");
    await settle();

    const draft = drafts.at(-1) ?? "";
    expect(draft).not.toContain("200~");
    expect(draft).not.toContain("201~");
  });

  it("keeps a multi-line paste intact and does NOT submit it", async () => {
    const submitted: string[] = [];
    const drafts: string[] = [];
    const { stdin } = renderer.render(
      <ControlledComposer onSubmit={(t) => submitted.push(t)} onDraft={(d) => drafts.push(d)} />
    );
    await settle();

    stdin.write("[200~");
    stdin.write("line one\r\nline two");
    stdin.write("[201~");
    await settle();

    expect(drafts.at(-1)).toBe("line one\nline two");
    expect(submitted).toEqual([]);
  });

  it("a pasted single line then a separate Enter submits the pasted text", async () => {
    const submitted: string[] = [];
    const { stdin } = renderer.render(<ControlledComposer onSubmit={(t) => submitted.push(t)} />);
    await settle();

    stdin.write("[200~");
    stdin.write("pasted prompt");
    stdin.write("[201~");
    await settle();
    stdin.write("\r");
    await settle();

    expect(submitted).toEqual(["pasted prompt"]);
  });
});

describe("T3 — Enter behaves identically for typed and pasted input", () => {
  it("submits when Enter arrives glued to the text in ONE chunk", async () => {
    const submitted: string[] = [];
    const { stdin } = renderer.render(<ControlledComposer onSubmit={(t) => submitted.push(t)} />);
    await settle();

    stdin.write("ship it\r");
    await settle();

    expect(submitted).toEqual(["ship it"]);
  });

  it("submits when a fast burst is followed immediately by Enter", async () => {
    const submitted: string[] = [];
    const { stdin } = renderer.render(<ControlledComposer onSubmit={(t) => submitted.push(t)} />);
    await settle();

    for (const ch of "run the tests") {
      stdin.write(ch);
    }
    stdin.write("\r");
    await settle();

    expect(submitted).toEqual(["run the tests"]);
  });

  it("submits when Enter arrives in its own chunk after the text", async () => {
    const submitted: string[] = [];
    const { stdin } = renderer.render(<ControlledComposer onSubmit={(t) => submitted.push(t)} />);
    await settle();

    stdin.write("ship it");
    await settle();
    stdin.write("\r");
    await settle();

    expect(submitted).toEqual(["ship it"]);
  });
});

describe("T4 — a parked approval must not let prose make the security decision", () => {
  // T4b — menu order is least-permissive first now (see APPROVAL_PERMISSION_RANK).
  const opts = ["deny", "once", "session", "always"] as const;
  const noKey = {};

  it("does not approve from the letters of a typed sentence", () => {
    // The owner typed "ok do this instead" at a parked `rm -rf`; the leading `o` APPROVED it.
    for (const ch of "ok do this instead") {
      const action = approvalAction(ch, noKey, 0, opts);
      expect(action.kind).not.toBe("decide");
    }
  });

  it("does not approve from 'stop, run the tests first'", () => {
    for (const ch of "stop, run the tests first") {
      const action = approvalAction(ch, noKey, 0, opts);
      expect(action.kind).not.toBe("decide");
    }
  });

  it("does not deny from the 'd' inside 'actually never mind just say hello'", () => {
    for (const ch of "actually never mind just say hello") {
      const action = approvalAction(ch, noKey, 0, opts);
      expect(action.kind).not.toBe("decide");
    }
  });

  it("still decides on an explicit, unambiguous confirm (arrow + Enter)", () => {
    expect(approvalAction("", { downArrow: true }, 0, opts)).toEqual({ kind: "move", delta: 1 });
    expect(approvalAction("", { return: true }, 1, opts)).toEqual({ kind: "decide", decision: "once" });
  });

  it("Esc still denies — cancelling a parked approval stays one keypress", () => {
    expect(approvalAction("", { escape: true }, 0, opts)).toEqual({ kind: "decide", decision: "deny" });
  });
});
