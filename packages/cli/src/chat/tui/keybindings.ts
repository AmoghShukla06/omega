import type { KeyBindingSpec, TuiKeymap, TuiKeymapAction } from "./keymap.js";

/**
 * Keybinding reference (K1a) — the keys the TUI ACTUALLY handles, grouped for discovery via `/keys`.
 * Mirrors the real handlers: `Composer.applyComposerKey` + the slash dropdown, `App` global `useInput`,
 * `input-source.ts` ($EDITOR), and the overlay pickers. Pure data + a renderer that shows the ACTIVE
 * chord for every action `/keymap` can rebind. Keep this in sync with those handlers — no invented keys.
 */
export interface KeyBinding {
  /** The DEFAULT chord(s), as the card shows them when nothing is rebound. */
  readonly keys: string;
  readonly action: string;
  /** Set when `/keymap` can rebind this row: the card then shows the active chord, not `keys`. */
  readonly rebind?: TuiKeymapAction;
}

export interface KeyBindingGroup {
  readonly title: string;
  readonly bindings: readonly KeyBinding[];
}

export const KEYBINDINGS: readonly KeyBindingGroup[] = [
  {
    title: "composer",
    bindings: [
      { keys: "⏎", action: "send (queues while a turn is running)", rebind: "submit" },
      { keys: "⌃S", action: "steer now while a turn is running" },
      // ⇧⏎ only where the terminal reports it (kitty/CSI-u); elsewhere it is a plain ⏎ and SENDS.
      { keys: "⌃J · ⌥⏎ · \\⏎", action: "newline (⇧⏎ too, on terminals that report it)", rebind: "newline" },
      { keys: "⇥", action: "complete / apply slash item" },
      { keys: "↑ ↓", action: "history (or move in the slash menu)" },
      // W1-03 pop-to-edit (finding 34): the App's global handler claims alt+↑ while items are queued.
      { keys: "⌥↑", action: "edit the newest queued item (pops it into the composer)" },
      { keys: "⌃A · ⌃E · Home · End", action: "line start · line end (⌃Home · ⌃End: whole draft)" },
      { keys: "⌃← ⌃→ · ⌥← ⌥→", action: "move by word" },
      { keys: "⌃W · ⌥⌫", action: "delete word before cursor" },
      { keys: "⌃K", action: "delete to end of line" },
      { keys: "⌃U", action: "delete to start of line" },
      // W4-06 — Emacs kill ring + composer undo/redo (real handled composer keys).
      { keys: "⌃Y", action: "yank the last ⌃K/⌃U/⌃W cut (survives submit)" },
      { keys: "⌃⇧Z · ⌃_", action: "undo · redo the draft (up to 200 steps)" },
      { keys: "⌃R", action: "reverse history search", rebind: "history-search" },
      { keys: "⌃V", action: "paste clipboard (text · image attaches as @file)", rebind: "clipboard-paste" },
      { keys: "⌃G", action: "edit draft in $EDITOR", rebind: "editor" }
    ]
  },
  {
    title: "global",
    bindings: [
      { keys: "⌃Z", action: "suspend to the shell; `fg` resumes the TUI" },
      { keys: "⌃C", action: "interrupt the turn · clear the draft · exit when idle (press twice)" },
      { keys: "⌃P", action: "command palette", rebind: "palette" },
      // App's global handler opens it before any keymap lookup (and /keymap reserves the chord).
      { keys: "⌃T", action: "transcript pager — full tool output · /copy · /raw" },
      { keys: "⌃X", action: "switch session (resume picker)", rebind: "sessions" },
      // CALM-B — the App's global handler opens the Society Watch drill-in, but only while a society runs.
      { keys: "⌃A", action: "watch the society — per-member activity (while a society runs)" },
      // W2-18 — the App's global handler steps reasoning effort down/up (routes through /effort).
      { keys: "⌃,", action: "reasoning effort — lower (⌥, also)", rebind: "effort-down" },
      { keys: "⌃.", action: "reasoning effort — deeper (⌥. also)", rebind: "effort-up" }
    ]
  },
  {
    title: "overlays (model · session · approval · onboarding)",
    bindings: [
      { keys: "↑ ↓", action: "move" },
      { keys: "1–9", action: "quick-pick in pickers; at an armed approval: 1 once · 2 session · 3 always (when offered)" },
      { keys: "⏎", action: "choose" },
      { keys: "↑ ↓ ⇥", action: "approval: move (workspace edits open on once; commands/hidden diffs open on deny)" },
      { keys: "⏎", action: "approval: confirm highlighted option (`always` needs a second Enter)" },
      { keys: "v · ⌃O", action: "approval: view full hidden diff or command" },
      { keys: "esc", action: "back / cancel / approval deny (while submitting: stop waiting)" },
      { keys: "⌃C", action: "approval: deny and stop the turn" }
    ]
  },
  {
    title: "prefixes",
    bindings: [
      { keys: "/", action: "slash command" },
      { keys: "!", action: "shell command" },
      { keys: "@", action: "file mention" }
    ]
  }
];

/** A chord in the card's glyph style: `ctrl+o` → `⌃O`, `meta+h` → `⌥H`, `enter` → `⏎`. */
export function keyBindingGlyph(binding: KeyBindingSpec): string {
  const input = binding.input === "enter" ? "⏎" : binding.input.toUpperCase();
  return `${binding.shift ? "⇧" : ""}${binding.ctrl ? "⌃" : ""}${binding.meta ? "⌥" : ""}${input}`;
}

/**
 * Render the keybinding reference as a transcript card. `keymap` is the ACTIVE keymap (defaults plus
 * `/keymap` overrides): a rebindable row shows the chord that works now. It used to render the static
 * table only, so after `/keymap set palette ctrl+o` the card still promised ⌃P (flow-keymap-rebind).
 */
export function renderKeybindings(keymap?: TuiKeymap): string {
  const keysOf = (b: KeyBinding): string => {
    const active = b.rebind !== undefined ? keymap?.get(b.rebind) : undefined;
    if (active === undefined) return b.keys;
    const activeGlyph = keyBindingGlyph(active);
    // Newline has several deliberately retained terminal-safe aliases. Keep those visible while
    // showing a custom primary chord; the other rebindable rows have one chord and stay compact.
    if (b.rebind === "newline" || b.rebind === "submit") {
      return b.keys.includes(activeGlyph) ? b.keys : `${activeGlyph} · ${b.keys}`;
    }
    return activeGlyph;
  };
  const width = Math.max(
    ...KEYBINDINGS.flatMap((g) => g.bindings.map((b) => keysOf(b).length))
  );
  const lines: string[] = ["keybindings", ""];
  for (const group of KEYBINDINGS) {
    lines.push(`  ${group.title}`);
    for (const b of group.bindings) {
      lines.push(`    ${keysOf(b).padEnd(width)}   ${b.action}`);
    }
    lines.push("");
  }
  return lines.join("\n").replace(/\n+$/, "");
}
