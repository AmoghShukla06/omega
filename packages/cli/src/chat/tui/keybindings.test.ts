import { describe, expect, it } from "vitest";
import { KEYBINDINGS, renderKeybindings } from "./keybindings.js";
import { resolveTuiKeymap, type TuiKeymap } from "./keymap.js";

function keymapWith(overrides: Readonly<Record<string, string>>): TuiKeymap {
  const resolved = resolveTuiKeymap(overrides);
  if (!resolved.ok) { throw new Error(resolved.reason); }
  return resolved.keymap;
}

describe("keybindings reference (K1a)", () => {
  it("groups the real bindings (composer / global / overlays / prefixes)", () => {
    const titles = KEYBINDINGS.map((g) => g.title);
    expect(titles).toContain("composer");
    expect(titles).toContain("global");
    expect(titles.some((t) => t.startsWith("overlays"))).toBe(true);
    expect(titles).toContain("prefixes");
  });

  it("renders a card naming the actual keys the app handles", () => {
    const card = renderKeybindings();
    expect(card).toContain("keybindings");
    expect(card).toContain("send");
    expect(card).toContain("newline");
    expect(card).toContain("⌃P"); // command palette (moved off ⌃K, which is composer kill-to-EOL)
    expect(card).toContain("⌃K"); // delete to end of line
    expect(card).toContain("⌃G"); // editor (I3 — Ctrl-G in the TUI; Ctrl-X Ctrl-E stays line-mode)
    expect(card).toContain("⌃R"); // reverse history search (I7)
    expect(card).toContain("⌃V"); // clipboard paste / image attach (I6)
    expect(card).not.toMatch(/\bo s a d\b/); // T4: letters never decide; advertising them is a lie
    expect(card).toMatch(/approval: confirm/i);
    expect(card).toMatch(/second Enter/i);
    expect(card.toLowerCase()).toContain("deny");
    expect(card).toContain("history");
    expect(card).toContain("⏎");
  });

  // Finding 34 — a user who saw the queue-panel footer once must be able to recall the chord from
  // /keys: the W1-03 alt+↑ pop-to-edit is a real handled key, so the reference names it.
  it("names the W1-03 alt+↑ queue pop-to-edit so /keys mirrors what the app actually handles", () => {
    const card = renderKeybindings();
    expect(card).toContain("⌥↑");
    expect(card).toContain("queued item");
  });

  // W2-18 — /keys claims completeness, so the alt+, / alt+. effort-step chords the App actually handles
  // must be named here too.
  it("names the W2-18 alt+, / alt+. effort-step keys", () => {
    const card = renderKeybindings();
    expect(card).toContain("⌥,");
    expect(card).toContain("⌥.");
    expect(card.toLowerCase()).toContain("effort");
  });

  // W4-06 — the kill-ring yank + composer undo/redo are real composer keys, so /keys must name them.
  it("names the W4-06 ⌃Y yank and ⌃⇧Z/⌃_ undo·redo composer keys, and ⌃Z suspend", () => {
    const card = renderKeybindings();
    expect(card).toContain("⌃Y");
    expect(card.toLowerCase()).toContain("yank");
    expect(card).toContain("⌃⇧Z · ⌃_");
    expect(card).toMatch(/⌃Z\s+suspend to the shell/u);
    expect(card.toLowerCase()).toContain("undo");
    expect(card.toLowerCase()).toContain("redo");
  });

  // flow-keymap-conflict (f0022.1): App's global handler opens the transcript pager on ⌃T, and /keymap
  // reserves ⌃T for it, but the reference card never named it.
  it("names ⌃T, the transcript pager, among the global keys", () => {
    const card = renderKeybindings();
    expect(card).toMatch(/global[\s\S]*⌃T\s+transcript pager[\s\S]*prefixes/u);
  });

  // flow-keymap-rebind (f0000.0): after `/keymap set palette ctrl+o` the card still said "⌃P command
  // palette" — it rendered the static table and never read the active keymap.
  it("shows the ACTIVE chord for every rebindable action", () => {
    const card = renderKeybindings(keymapWith({ palette: "ctrl+o", "history-search": "meta+h", sessions: "ctrl+b" }));
    expect(card).toMatch(/⌃O\s+command palette/u);
    expect(card).not.toMatch(/⌃P\s+command palette/u);
    expect(card).toMatch(/⌥H\s+reverse history search/u);
    expect(card).toMatch(/⌃B\s+switch session/u);
    // untouched actions keep their defaults
    expect(card).toMatch(/⌃G\s+edit draft/u);
    expect(card).toMatch(/⌃V\s+paste clipboard/u);
  });

  it("shows custom Enter/newline chords in the reference card", () => {
    const card = renderKeybindings(keymapWith({ submit: "ctrl+enter", newline: "enter" }));
    expect(card).toMatch(/⌃⏎.*send/u);
    expect(card).toMatch(/⏎.*newline/u);
  });

  it("with the default keymap the card is the one it always was", () => {
    expect(renderKeybindings(keymapWith({}))).toBe(renderKeybindings());
  });

  it("every binding has both keys and an action", () => {
    for (const g of KEYBINDINGS) {
      for (const b of g.bindings) {
        expect(b.keys.length).toBeGreaterThan(0);
        expect(b.action.length).toBeGreaterThan(0);
      }
    }
  });
});
