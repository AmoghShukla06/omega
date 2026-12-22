import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import {
  QuickHelp,
  buildQuickHelp,
  countCommandUsage,
  pickUnderusedCommands,
  resolveQuickHelpCommands,
  QUICK_HELP_BUSY_NOTE,
  QUICK_HELP_TYPE_THROUGH_MS,
  quickHelpKeyAction,
  resolveQuickHelpKeys,
  QUICK_HELP_BUSY_KEYS,
  QUICK_HELP_IDLE_KEYS,
  type QuickHelpCommand,
} from "./QuickHelp.js";
import { defaultTuiTheme } from "../theme.js";
import { resolveTuiKeymap, type TuiKeymap } from "../keymap.js";

function keymapOf(overrides: Readonly<Record<string, string>>): TuiKeymap {
  const resolved = resolveTuiKeymap(overrides);
  if (!resolved.ok) throw new Error(resolved.reason);
  return resolved.keymap;
}

/** The sheet line whose label contains `label`. */
function lineWith(frame: string, label: string): string {
  return frame.split("\n").find((line) => line.includes(label)) ?? "";
}

const CATALOG: readonly QuickHelpCommand[] = [
  { name: "/compact", summary: "fold older turns into a summary" },
  { name: "/schedule", summary: "run a prompt later or on a schedule" },
  { name: "/talk", summary: "talk to one agent on the team" },
  { name: "/overview", summary: "session at a glance" },
  { name: "/diff", summary: "see what files were changed" },
];

describe("countCommandUsage (pure)", () => {
  it("counts only whole leading-token matches, case-insensitively", () => {
    const history = ["/compact", "/COMPACT now", "compact the repo please", "/compactfoo"];
    // Row 1 + row 2 match; row 3's first token is "compact" (no slash); row 4 is a different token.
    expect(countCommandUsage(history, "/compact")).toBe(2);
  });

  it("is 0 for a command never used", () => {
    expect(countCommandUsage(["hello", "/diff"], "/schedule")).toBe(0);
  });
});

describe("resolveQuickHelpCommands (pure)", () => {
  it("keeps only real commands, in curated order, with the live summary", () => {
    const resolved = resolveQuickHelpCommands(CATALOG, ["/talk", "/nope", "/compact"]);
    expect(resolved.map((c) => c.name)).toEqual(["/talk", "/compact"]);
    expect(resolved[0]!.summary).toBe("talk to one agent on the team");
  });

  it("drops a name with no live match — never advertises a missing command", () => {
    const resolved = resolveQuickHelpCommands([{ name: "/diff", summary: "x" }], ["/ghost", "/diff"]);
    expect(resolved.map((c) => c.name)).toEqual(["/diff"]);
  });

  it("drops a summary-less (alias-stub) entry", () => {
    const resolved = resolveQuickHelpCommands([{ name: "/talk", summary: "   " }], ["/talk"]);
    expect(resolved).toHaveLength(0);
  });

  it("dedupes repeated curated names", () => {
    const resolved = resolveQuickHelpCommands(CATALOG, ["/diff", "/diff"]);
    expect(resolved).toHaveLength(1);
  });
});

describe("pickUnderusedCommands (pure)", () => {
  it("returns the least-used first, stable within ties", () => {
    const history = ["/compact", "/compact", "/talk"]; // compact:2, talk:1, rest:0
    const picked = pickUnderusedCommands(history, resolveQuickHelpCommands(CATALOG), 3);
    // /schedule + /overview are unused (curated order), then /talk (1 use); /compact (2) is last, cut.
    expect(picked.map((c) => c.name)).toEqual(["/schedule", "/overview", "/diff"]);
    expect(picked.map((c) => c.name)).not.toContain("/compact");
  });

  it("caps at the limit", () => {
    expect(pickUnderusedCommands([], CATALOG, 3)).toHaveLength(3);
  });

  it("returns everything when fewer candidates than the limit", () => {
    expect(pickUnderusedCommands([], CATALOG.slice(0, 2), 3)).toHaveLength(2);
  });
});

describe("buildQuickHelp (pure)", () => {
  it("idle → idle keys, no busy note, ≤3 commands", () => {
    const sheet = buildQuickHelp({ mode: "idle", history: [], commands: CATALOG });
    expect(sheet.stateLabel).toContain("ready");
    expect(sheet.keys.some((k) => k.keys === "⌃T")).toBe(true);
    expect(sheet.keys.some((k) => k.label.includes("command palette"))).toBe(true);
    expect(sheet.note).toBeUndefined();
    expect(sheet.commands.length).toBeLessThanOrEqual(3);
  });

  it("busy → steer/queue/pager keys + the todo footnote (Wave-2 verbs)", () => {
    const sheet = buildQuickHelp({ mode: "busy", history: [], commands: CATALOG });
    expect(sheet.stateLabel).toContain("working");
    expect(sheet.keys.some((k) => k.label.includes("steers"))).toBe(true); // steer
    expect(sheet.keys.some((k) => k.label.includes("queue"))).toBe(true); // queue
    expect(sheet.keys.some((k) => k.keys === "⌃T")).toBe(true); // pager
    expect(sheet.note).toBe(QUICK_HELP_BUSY_NOTE); // todo/plan panel
  });
});

describe("QuickHelp (Ink shell)", () => {
  it("keeps every rendered row within a narrow terminal", () => {
    const frame = render(
      <QuickHelp theme={defaultTuiTheme} mode="busy" history={[]} commands={CATALOG} columns={40} onClose={() => {}} />
    ).lastFrame() ?? "";
    for (const line of frame.split("\n")) {
      expect(line.length, line).toBeLessThanOrEqual(40);
    }
  });

  it("renders the state banner, keys, and the under-used commands", () => {
    const frame = render(
      <QuickHelp theme={defaultTuiTheme} mode="idle" history={[]} commands={CATALOG} onClose={() => {}} />
    ).lastFrame() ?? "";
    expect(frame).toContain("quick help");
    expect(frame).toContain("ready");
    expect(frame).toContain("command palette");
    expect(frame).toContain("you haven't tried these yet");
    expect(frame).toContain("/schedule");
  });

  it("renders the busy sheet with the steer key and the todo footnote", () => {
    const frame = render(
      <QuickHelp theme={defaultTuiTheme} mode="busy" history={[]} commands={CATALOG} onClose={() => {}} />
    ).lastFrame() ?? "";
    expect(frame).toContain("Omega is working");
    expect(frame).toContain("steers from here");
    expect(frame).toContain(QUICK_HELP_BUSY_NOTE);
  });

  it("closes on esc", async () => {
    const onClose = vi.fn();
    const { stdin } = render(
      <QuickHelp theme={defaultTuiTheme} mode="idle" history={[]} commands={CATALOG} onClose={onClose} />
    );
    stdin.write("\x1B");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("closes on a second `?` (toggle)", async () => {
    const onClose = vi.fn();
    const { stdin } = render(
      <QuickHelp theme={defaultTuiTheme} mode="idle" history={[]} commands={CATALOG} onClose={onClose} />
    );
    stdin.write("?");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("degrades cleanly when no commands are available", () => {
    const frame = render(
      <QuickHelp theme={defaultTuiTheme} mode="idle" history={[]} commands={[]} onClose={() => {}} />
    ).lastFrame() ?? "";
    expect(frame).toContain("quick help");
    expect(frame).not.toContain("you haven't tried these yet");
  });
});

describe("quickHelpKeyAction — the sheet never swallows a key", () => {
  it("Esc, Enter, `?` and Ctrl-C close it", () => {
    expect(quickHelpKeyAction("", { escape: true }, 5_000)).toEqual({ kind: "close" });
    expect(quickHelpKeyAction("", { return: true }, 5_000)).toEqual({ kind: "close" });
    expect(quickHelpKeyAction("?", {}, 5_000)).toEqual({ kind: "close" });
    expect(quickHelpKeyAction("c", { ctrl: true }, 5_000)).toEqual({ kind: "close" });
  });

  it("typing straight through the `?` keeps the whole question (`?how do I undo`)", () => {
    expect(quickHelpKeyAction("h", {}, 120)).toEqual({ kind: "type", text: "?h" });
  });

  it("typing after reading the sheet starts a fresh message", () => {
    expect(quickHelpKeyAction("f", {}, QUICK_HELP_TYPE_THROUGH_MS + 1)).toEqual({ kind: "type", text: "f" });
  });

  it("`/` does what the footer promises: close and start browsing commands", () => {
    expect(quickHelpKeyAction("/", {}, 120)).toEqual({ kind: "type", text: "/" });
  });

  it("any other key closes instead of being swallowed; paste markers type nothing", () => {
    expect(quickHelpKeyAction("", { upArrow: true }, 5_000)).toEqual({ kind: "close" });
    expect(quickHelpKeyAction("t", { ctrl: true }, 5_000)).toEqual({ kind: "close" });
    expect(quickHelpKeyAction("[200~", {}, 5_000)).toEqual({ kind: "close" });
  });
});

describe("QuickHelp hands typing back to the composer", () => {
  it("a letter closes the sheet and forwards the text", async () => {
    const onClose = vi.fn();
    const onType = vi.fn();
    const { stdin } = render(
      <QuickHelp theme={defaultTuiTheme} mode="idle" history={[]} commands={CATALOG} onClose={onClose} onType={onType} />
    );
    stdin.write("how");
    await vi.waitFor(() => expect(onType).toHaveBeenCalledWith("?how"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("quick help follows the active keymap", () => {
  it("shows the rebound chord for the palette and history-search rows, and the defaults otherwise", () => {
    const rebound = resolveQuickHelpKeys(QUICK_HELP_IDLE_KEYS, keymapOf({ palette: "ctrl+o", "history-search": "meta+h" }));
    expect(rebound.find((row) => row.label.startsWith("command palette"))?.keys).toBe("⌃O");
    expect(rebound.find((row) => row.label.startsWith("recall or search"))?.keys).toBe("↑ · ⌥H");
    const defaults = resolveQuickHelpKeys(QUICK_HELP_IDLE_KEYS, keymapOf({}));
    expect(defaults.map((row) => row.keys)).toEqual(QUICK_HELP_IDLE_KEYS.map((row) => row.keys));
    expect(resolveQuickHelpKeys(QUICK_HELP_IDLE_KEYS)).toBe(QUICK_HELP_IDLE_KEYS);
  });

  it("names a real keymap action on every rebindable row", () => {
    const actions = new Set(keymapOf({}).keys());
    for (const row of [...QUICK_HELP_IDLE_KEYS, ...QUICK_HELP_BUSY_KEYS]) {
      if (row.rebind === undefined) continue;
      expect(actions.has(row.rebind), row.keys).toBe(true);
      if (row.rebindGlyph !== undefined) expect(row.keys, row.label).toContain(row.rebindGlyph);
    }
  });

  it("the rendered sheet shows the rebound chord, not the default", () => {
    const frame = render(
      <QuickHelp theme={defaultTuiTheme} mode="idle" history={[]} commands={CATALOG}
        keymap={keymapOf({ palette: "ctrl+o", "history-search": "meta+h" })} onClose={() => {}} />
    ).lastFrame() ?? "";
    const palette = lineWith(frame, "command palette");
    expect(palette).toContain("⌃O");
    expect(palette).not.toContain("⌃P");
    const recall = lineWith(frame, "recall or search");
    expect(recall).toContain("⌥H");
    expect(recall).not.toContain("⌃R");
  });

  it("buildQuickHelp threads the keymap into the sheet", () => {
    const sheet = buildQuickHelp({ mode: "idle", history: [], commands: CATALOG, keymap: keymapOf({ palette: "ctrl+o" }) });
    expect(sheet.keys.find((row) => row.label.startsWith("command palette"))?.keys).toBe("⌃O");
  });
});
