import {
  hiddenFullAccessRefusal,
  isHiddenFullAccessAlias,
  normalizePermissionMode,
  type ChatPermissionMode
} from "../operator-state.js";

export type TuiPermissionModeTarget =
  | { readonly kind: "show" }
  | { readonly kind: "cycle" }
  | { readonly kind: "set"; readonly mode: ChatPermissionMode }
  /** `/mode full-access --task`: full access for the current or next task only, then restore. */
  | { readonly kind: "set-for-task"; readonly mode: "full-access" }
  | { readonly kind: "refuse-hidden-full-access"; readonly token: string }
  | { readonly kind: "unknown"; readonly token: string };

export function resolveTuiPermissionModeTarget(raw: string | undefined): TuiPermissionModeTarget {
  const words = raw?.trim().toLowerCase().split(/\s+/u) ?? [];
  if (words.length === 2 && words[1] === "--task") {
    const mode = normalizePermissionMode(words[0] ?? "");
    return mode === "full-access" ? { kind: "set-for-task", mode } : { kind: "unknown", token: words.join(" ") };
  }
  const token = raw?.trim().toLowerCase() ?? "";
  // A bare `/mode` SHOWS the posture — the palette usage (`/mode [default|…]`) and the backend twin
  // both read it that way. It used to cycle, so a user checking the mode changed it. Stepping stays
  // one explicit word away (`/mode cycle`, the same step Shift+Tab takes).
  if (token.length === 0 || token === "status" || token === "show") {
    return { kind: "show" };
  }
  if (token === "cycle" || token === "next") {
    return { kind: "cycle" };
  }
  // Tokens that look like a mode but must never grant full access (the rule lives in operator-state,
  // shared with line mode's /mode): refused with a named way to opt in.
  if (isHiddenFullAccessAlias(token)) {
    return { kind: "refuse-hidden-full-access", token };
  }
  const normalized = normalizePermissionMode(token);
  if (normalized === undefined) {
    return { kind: "unknown", token };
  }
  return { kind: "set", mode: normalized };
}

/** The TUI's copy of the shared refusal; line mode's /mode prints the same sentence without "TUI". */
export function tuiHiddenFullAccessRefusal(token: string): string {
  return hiddenFullAccessRefusal(token, "TUI");
}
