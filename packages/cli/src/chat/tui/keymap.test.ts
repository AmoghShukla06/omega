import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyKeymapCommand,
  bindingMatches,
  describeTuiKeymap,
  fileTuiKeymapStore,
  formatBinding,
  metaChordActs,
  parseBindingSpec,
  resolveTuiKeymap,
  tuiKeymapFilePath
} from "./keymap.js";

describe("parseBindingSpec (K1)", () => {
  it("parses ctrl/meta chords case- and order-insensitively", () => {
    expect(parseBindingSpec("ctrl+p")).toEqual({ ok: true, binding: { ctrl: true, meta: false, input: "p" } });
    expect(parseBindingSpec("Meta+K")).toEqual({ ok: true, binding: { ctrl: false, meta: true, input: "k" } });
  });

  it("rejects plain keys, unknown modifiers, and reserved chords", () => {
    expect(parseBindingSpec("p").ok).toBe(false);
    expect(parseBindingSpec("hyper+p").ok).toBe(false);
    expect(parseBindingSpec("ctrl+c").ok).toBe(false); // interrupt is not rebindable
    expect(parseBindingSpec("ctrl+u").ok).toBe(false); // composer line editing is reserved
  });
});

describe("resolveTuiKeymap (K1)", () => {
  it("defaults resolve cleanly and match the live chords", () => {
    const r = resolveTuiKeymap({});
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(formatBinding(r.keymap.get("palette")!)).toBe("ctrl+p");
    expect(bindingMatches(r.keymap.get("sessions")!, "x", { ctrl: true, meta: false })).toBe(true);
  });

  it("rejects two actions on one chord", () => {
    const r = resolveTuiKeymap({ palette: "ctrl+x" }); // collides with sessions
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("conflict");
  });
});

describe("applyKeymapCommand (K1)", () => {
  it("set rebinds live and reset restores", () => {
    const set = applyKeymapCommand({}, "set", "palette", "ctrl+o");
    expect(set.ok).toBe(true);
    if (!set.ok) return;
    expect(formatBinding(set.keymap.get("palette")!)).toBe("ctrl+o");
    const reset = applyKeymapCommand(set.overrides, "reset", "palette");
    expect(reset.ok).toBe(true);
    if (!reset.ok) return;
    expect(formatBinding(reset.keymap.get("palette")!)).toBe("ctrl+p");
  });

  it("a conflicting set mutates NOTHING", () => {
    const r = applyKeymapCommand({}, "set", "palette", "ctrl+g"); // editor's chord
    expect(r.ok).toBe(false);
  });

  it("refuses chords App or the composer claims before any keymap lookup (they could never fire)", () => {
    // `/keymap set palette ctrl+t` used to answer ✓ while ⌃T kept opening the transcript pager and
    // ⌃P was unbound — the palette became unreachable until `/keymap reset`.
    for (const chord of ["ctrl+t", "ctrl+s", "ctrl+y", "ctrl+z", "meta+b", "meta+f"]) {
      const r = applyKeymapCommand({}, "set", "palette", chord);
      expect(r.ok, chord).toBe(false);
      if (!r.ok) { expect(r.reason).toContain("reserved"); }
    }
    expect(parseBindingSpec("ctrl+t")).toEqual({ ok: false, reason: "ctrl+t is reserved (transcript pager)" });
  });

  it("refuses ctrl+d (exits on an empty prompt) and ctrl+i/m/h (Tab, Enter and Backspace on legacy terminals)", () => {
    for (const chord of ["ctrl+d", "ctrl+i", "ctrl+m", "ctrl+h"]) {
      const r = applyKeymapCommand({}, "set", "history-search", chord);
      expect(r.ok, chord).toBe(false);
      if (!r.ok) { expect(r.reason).toContain("reserved"); }
    }
  });

  it("unknown actions and malformed keys are typed errors", () => {
    expect(applyKeymapCommand({}, "set", "warp", "ctrl+o").ok).toBe(false);
    expect(applyKeymapCommand({}, "set", "palette", "banana").ok).toBe(false);
  });

  it("describeTuiKeymap lists every action with its ACTIVE chord", () => {
    const set = applyKeymapCommand({}, "set", "editor", "ctrl+o");
    if (!set.ok) throw new Error("setup failed");
    const text = describeTuiKeymap(set.keymap);
    expect(text).toContain("ctrl+o");
    expect(text).toContain("history-search");
  });
});

describe("fileTuiKeymapStore (K1)", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "omega-keymap-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("round-trips overrides and tolerates a missing/corrupt file", () => {
    const store = fileTuiKeymapStore(path.join(dir, "keymap.json"));
    expect(store.load()).toEqual({});
    store.save({ palette: "ctrl+o" });
    expect(store.load()).toEqual({ palette: "ctrl+o" });
    const bad = fileTuiKeymapStore(path.join(dir, "nope", "..", "keymap.json"));
    expect(bad.load()).toEqual({ palette: "ctrl+o" }); // same resolved path still reads
  });

  it("drops unknown actions and non-string values on load", () => {
    const file = path.join(dir, "keymap2.json");
    const store = fileTuiKeymapStore(file);
    store.save({ palette: "ctrl+o", bogus: "ctrl+z" } as never);
    expect(store.load()).toEqual({ palette: "ctrl+o" });
  });

  it("drops a saved chord that is now reserved, keeping the other overrides and allowing new rebinds", () => {
    const file = path.join(dir, "keymap3.json");
    const store = fileTuiKeymapStore(file);
    store.save({ palette: "ctrl+d", sessions: "ctrl+o" });
    const loaded = store.load();
    expect(loaded).toEqual({ sessions: "ctrl+o" });
    const set = applyKeymapCommand(loaded, "set", "editor", "ctrl+b");
    expect(set.ok).toBe(true);
    if (set.ok) {
      expect(formatBinding(set.keymap.get("palette")!)).toBe("ctrl+p");
      expect(formatBinding(set.keymap.get("sessions")!)).toBe("ctrl+o");
    }
  });

  it("defaults to the connect home dir ($OMEGA_HOME / profile-aware), like the neighboring stores", () => {
    expect(tuiKeymapFilePath({ OMEGA_HOME: dir })).toBe(path.join(dir, "tui-keymap.json"));
    expect(tuiKeymapFilePath({ OMEGA_HOME: dir, OMEGA_PROFILE: "work" })).toBe(
      path.join(dir, "profiles", "work", "tui-keymap.json")
    );
  });
});

describe("metaChordActs (input guard rule 6)", () => {
  const resolved = resolveTuiKeymap({});
  if (!resolved.ok) throw new Error("default keymap must resolve");
  const keymap = resolved.keymap;

  it("an overlay ignores Alt chords, so a merged ESC + key splits into Esc then the key", () => {
    expect(metaChordActs("x", { composerFocused: false, draft: "", keymap })).toBe(false);
  });

  it("the trust card keeps every merged ESC + key whole: its Esc decides, so a split would close the card and type the key", () => {
    for (const ch of ["x", "a", " ", "1", ","]) {
      expect(metaChordActs(ch, { composerFocused: false, trustCardShown: true, draft: "", keymap })).toBe(true);
    }
  });
});
