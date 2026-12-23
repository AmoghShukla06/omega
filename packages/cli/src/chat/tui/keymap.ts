import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connectHomeDir } from "../../connect/store.js";

/**
 * K1 — user-rebindable keymap. The rebindable set is CURATED to the keys the app actually dispatches
 * (rebinding plain letters would break typing; layout keys like ⇥/arrows stay fixed). `/keymap set
 * <action> <key>` persists to `~/.omega/tui-keymap.json`, takes effect live, and rejects conflicts —
 * two actions can never share a chord. `/keymap reset [action]` restores defaults. The reference card
 * (`/keys`) renders the ACTIVE bindings, not the defaults. The effort
 * fallback chords deliberately use Ctrl punctuation so they work when macOS Option is not Meta.
 */

export interface KeyBindingSpec {
  readonly ctrl: boolean;
  readonly meta: boolean;
  /** Shift is only accepted for named keys such as `shift+enter`, never printable letters. */
  readonly shift?: boolean;
  /** A single character (lowercase), or the named `enter` key. */
  readonly input: string;
}

export type TuiKeymapAction =
  | "palette"
  | "sessions"
  | "editor"
  | "history-search"
  | "clipboard-paste"
  | "effort-down"
  | "effort-up"
  | "newline"
  | "submit";

export const TUI_KEYMAP_ACTIONS: readonly { readonly action: TuiKeymapAction; readonly label: string; readonly defaultKey: string }[] = [
  { action: "palette", label: "open the command palette", defaultKey: "ctrl+p" },
  { action: "sessions", label: "switch session (resume picker)", defaultKey: "ctrl+x" },
  { action: "editor", label: "edit draft in $EDITOR", defaultKey: "ctrl+g" },
  { action: "history-search", label: "reverse history search", defaultKey: "ctrl+r" },
  { action: "clipboard-paste", label: "paste clipboard (text/image)", defaultKey: "ctrl+v" },
  { action: "effort-down", label: "lower reasoning effort", defaultKey: "ctrl+," },
  { action: "effort-up", label: "raise reasoning effort", defaultKey: "ctrl+." },
  { action: "newline", label: "insert a newline", defaultKey: "ctrl+j" },
  { action: "submit", label: "send the draft", defaultKey: "enter" }
];

const ACTION_SET = new Set<string>(TUI_KEYMAP_ACTIONS.map((a) => a.action));
/**
 * Chords the keymap may NOT claim — they have fixed meanings that App or the composer take BEFORE
 * any keymap lookup. A rebind onto one of these was accepted with "✓ keymap" and could never fire:
 * `/keymap set palette ctrl+t` left ⌃T opening the transcript pager and ⌃P unbound, so the palette
 * was unreachable until `/keymap reset`.
 */
const RESERVED_CHORDS: Readonly<Record<string, string>> = {
  "ctrl+c": "interrupt/exit",
  "ctrl+t": "transcript pager",
  "ctrl+s": "steer the running turn",
  "ctrl+a": "composer line editing",
  "ctrl+e": "composer line editing",
  "ctrl+w": "composer line editing",
  "ctrl+k": "composer line editing",
  "ctrl+u": "composer line editing",
  "ctrl+y": "composer yank",
  "ctrl+z": "suspend to the shell",
  "meta+b": "composer word motion",
  "meta+f": "composer word motion"
};
const RESERVED = new Set(Object.keys(RESERVED_CHORDS));

export function isTuiKeymapAction(value: string): value is TuiKeymapAction {
  return ACTION_SET.has(value);
}

/** Parses `ctrl+p`, `shift+enter`, or `enter` (order-insensitive, case-insensitive). */
export function parseBindingSpec(spec: string): { readonly ok: true; readonly binding: KeyBindingSpec } | { readonly ok: false; readonly reason: string } {
  const parts = spec.trim().toLowerCase().split("+").map((p) => p.trim()).filter((p) => p.length > 0);
  const mods = new Set(parts.slice(0, -1));
  const rawInput = parts[parts.length - 1] ?? "";
  const input = rawInput === "return" ? "enter" : rawInput;
  const namedKey = input === "enter";
  if (parts.length === 0 || (!namedKey && (parts.length < 2 || input.length !== 1 || !/[a-z0-9,.]/.test(input)))) {
    return { ok: false, reason: "binding must be ctrl+<char>, meta+<char>, or enter (e.g. ctrl+p, ctrl+, or ctrl+enter)" };
  }
  for (const mod of mods) {
    if (mod !== "ctrl" && mod !== "meta" && mod !== "cmd" && mod !== "alt" && mod !== "shift") {
      return { ok: false, reason: `unknown modifier "${mod}" (use ctrl, meta, or shift)` };
    }
  }
  const binding: KeyBindingSpec = {
    ctrl: mods.has("ctrl"),
    meta: mods.has("meta") || mods.has("cmd") || mods.has("alt"),
    ...(mods.has("shift") ? { shift: true } : {}),
    input
  };
  if (!namedKey && !binding.ctrl && !binding.meta) {
    return { ok: false, reason: "a modifier is required (plain keys would break typing)" };
  }
  if (RESERVED.has(formatBinding(binding))) {
    return { ok: false, reason: `${formatBinding(binding)} is reserved (${describeReserved(formatBinding(binding))})` };
  }
  return { ok: true, binding };
}

function describeReserved(chord: string): string {
  return RESERVED_CHORDS[chord] ?? "composer line editing";
}

export function formatBinding(binding: KeyBindingSpec): string {
  return `${binding.ctrl ? "ctrl+" : ""}${binding.meta ? "meta+" : ""}${binding.shift ? "shift+" : ""}${binding.input}`;
}

/** True when a `useInput` (input, key) event matches the binding. */
export function bindingMatches(
  binding: KeyBindingSpec,
  input: string,
  key: { readonly ctrl: boolean; readonly meta: boolean; readonly shift?: boolean; readonly return?: boolean }
): boolean {
  const inputMatches = binding.input === "enter" ? key.return === true : input === binding.input;
  return key.ctrl === binding.ctrl
    && key.meta === binding.meta
    && (key.shift === true) === (binding.shift === true)
    && inputMatches;
}

export type TuiKeymap = ReadonlyMap<TuiKeymapAction, KeyBindingSpec>;
export type EffortKeymapDirection = "down" | "up";

/** Resolves the portable Ctrl punctuation bindings, while retaining the legacy Alt aliases. */
export function effortDirectionForKeymap(
  keymap: TuiKeymap,
  input: string,
  key: { readonly ctrl: boolean; readonly meta: boolean }
): EffortKeymapDirection | undefined {
  const down = keymap.get("effort-down");
  if (down !== undefined && bindingMatches(down, input, key)) return "down";
  const up = keymap.get("effort-up");
  if (up !== undefined && bindingMatches(up, input, key)) return "up";
  if (key.meta && (input === "," || input === ".")) return input === "." ? "up" : "down";
  return undefined;
}

/** Resolves defaults + overrides into the active keymap; rejects any chord claimed twice. */
export function resolveTuiKeymap(
  overrides: Readonly<Record<string, string>>
): { readonly ok: true; readonly keymap: TuiKeymap } | { readonly ok: false; readonly reason: string } {
  const map = new Map<TuiKeymapAction, KeyBindingSpec>();
  for (const entry of TUI_KEYMAP_ACTIONS) {
    const spec = overrides[entry.action] ?? entry.defaultKey;
    const parsed = parseBindingSpec(spec);
    if (!parsed.ok) {
      return { ok: false, reason: `${entry.action}: ${parsed.reason}` };
    }
    map.set(entry.action, parsed.binding);
  }
  const seen = new Map<string, TuiKeymapAction>();
  for (const [action, binding] of map) {
    const chord = formatBinding(binding);
    const holder = seen.get(chord);
    if (holder !== undefined) {
      return { ok: false, reason: `conflict: ${chord} is bound to both "${holder}" and "${action}"` };
    }
    seen.set(chord, action);
  }
  return { ok: true, keymap: map };
}

/** One line per action — the ACTIVE chord + label (used by `/keymap` and the `/keys` card). */
export function describeTuiKeymap(keymap: TuiKeymap): string {
  const lines = TUI_KEYMAP_ACTIONS.map((entry) => {
    const binding = keymap.get(entry.action);
    const chord = binding !== undefined ? formatBinding(binding) : entry.defaultKey;
    return `  ${chord.padEnd(12)} ${entry.action.padEnd(16)} ${entry.label}`;
  });
  return [
    "keymap (rebind: /keymap set <action> <key> · /keymap reset [action])",
    "tip: Ctrl+, and Ctrl+. change effort even when Option is not sent as Meta.",
    ...lines
  ].join("\n");
}

// ---------------------------------------------------------------------------------------------
// Persistence — a tiny JSON file of overrides; absent file = all defaults. Injectable for tests.

/** The keymap file lives with the other per-user TUI stores (`$OMEGA_HOME` / profile-aware). */
export function tuiKeymapFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), "tui-keymap.json");
}

export interface TuiKeymapStore {
  readonly load: () => Readonly<Record<string, string>>;
  readonly save: (overrides: Readonly<Record<string, string>>) => void;
}

export function fileTuiKeymapStore(filePath = tuiKeymapFilePath()): TuiKeymapStore {
  return {
    load: () => {
      try {
        if (!existsSync(filePath)) return {};
        const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
        if (parsed === null || typeof parsed !== "object") return {};
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (isTuiKeymapAction(k) && typeof v === "string") out[k] = v;
        }
        return out;
      } catch {
        return {};
      }
    },
    save: (overrides) => {
      try {
        mkdirSync(path.dirname(filePath), { recursive: true });
        writeFileSync(filePath, `${JSON.stringify(overrides, null, 2)}\n`);
      } catch {
        // Fail-soft: the session keeps the live keymap; only persistence is lost.
      }
    }
  };
}

/** Applies one `/keymap` mutation to the stored overrides. Pure given the current overrides. */
export function applyKeymapCommand(
  overrides: Readonly<Record<string, string>>,
  verb: "set" | "reset",
  action?: string,
  key?: string
): { readonly ok: true; readonly overrides: Readonly<Record<string, string>>; readonly keymap: TuiKeymap; readonly note: string } | { readonly ok: false; readonly reason: string } {
  if (verb === "reset") {
    if (action === undefined) {
      const resolved = resolveTuiKeymap({});
      if (!resolved.ok) return resolved;
      return { ok: true, overrides: {}, keymap: resolved.keymap, note: "keymap reset to defaults" };
    }
    if (!isTuiKeymapAction(action)) {
      return { ok: false, reason: `unknown action "${action}" — actions: ${TUI_KEYMAP_ACTIONS.map((a) => a.action).join(" · ")}` };
    }
    const { [action]: _dropped, ...rest } = overrides;
    const resolved = resolveTuiKeymap(rest);
    if (!resolved.ok) return resolved;
    return { ok: true, overrides: rest, keymap: resolved.keymap, note: `${action} reset to default` };
  }
  if (action === undefined || key === undefined) {
    return { ok: false, reason: "usage: /keymap set <action> <key> (e.g. /keymap set palette ctrl+o)" };
  }
  if (!isTuiKeymapAction(action)) {
    return { ok: false, reason: `unknown action "${action}" — actions: ${TUI_KEYMAP_ACTIONS.map((a) => a.action).join(" · ")}` };
  }
  const parsed = parseBindingSpec(key);
  if (!parsed.ok) {
    return { ok: false, reason: parsed.reason };
  }
  const next = { ...overrides, [action]: formatBinding(parsed.binding) };
  const resolved = resolveTuiKeymap(next);
  if (!resolved.ok) {
    return resolved; // conflict — nothing mutated
  }
  return { ok: true, overrides: next, keymap: resolved.keymap, note: `${action} → ${formatBinding(parsed.binding)}` };
}

/**
 * Would Alt+`ch` act right now? The input guard asks this for an ESC + key read as one event (its rule
 * 6): a chord that would act stays Alt+key; any other is Esc, then the key. Live chords are
 * the ⌥, / ⌥. effort keys, ⌥b / ⌥f word motion on a non-empty draft, and the keymap's meta chords, and
 * only while the composer surface owns input (an overlay ignores every Alt chord). Pure.
 */
export function metaChordActs(
  ch: string,
  context: { readonly composerFocused: boolean; readonly draft: string; readonly keymap: TuiKeymap }
): boolean {
  if (!context.composerFocused) {
    return false;
  }
  if (ch === "," || ch === ".") {
    return true;
  }
  if ((ch === "b" || ch === "f") && context.draft.length > 0) {
    return true;
  }
  for (const binding of context.keymap.values()) {
    if (binding.meta && !binding.ctrl && binding.input === ch) {
      return true;
    }
  }
  return false;
}
