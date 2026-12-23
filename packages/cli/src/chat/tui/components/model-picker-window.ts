import type { TuiModelOption } from "../types.js";

const VIA_LABEL: Record<NonNullable<TuiModelOption["via"]>, string> = {
  env: "via env", connect: "via connect", local: "local server", none: ""
};

/** Shared by the row renderer and its physical-row measurement. */
export function modelPickerDetail(option: TuiModelOption): string {
  if (option.waiting === true) return "waiting for your answer: /trust";
  const via = option.serverStatus ?? (option.via ? VIA_LABEL[option.via] : "");
  if (option.credential === "local-cli") {
    return option.serverStatus ?? `${option.defaultModel} · local claude CLI (Claude subscription)`;
  }
  if (option.configured) return [option.defaultModel, via].filter((s) => s.length > 0).join(" · ");
  if (option.via === "local") return option.serverStatus ?? `${option.defaultModel} · no key needed · needs the server running`;
  // A service-account vendor wants a key FILE, not a nonexistent "VERTEX key".
  return option.credential === "service-account"
    ? "needs a Google service-account key file"
    : `needs ${option.vendor.toUpperCase()} key`;
}

/** Leave room for status/draft/exit/daemon/crew lines and Ink's spare row. */
export function modelPickerRowBudget(rows: number | undefined): number {
  return rows !== undefined && Number.isFinite(rows) && rows > 0
    ? Math.max(1, Math.floor(rows) - 6)
    : Number.POSITIVE_INFINITY;
}

/**
 * Window the list, not the whole card: the heading, key hints and optional login row stay on screen.
 * Indices remain absolute, so Enter, quick-pick, wheel and keyboard movement keep their existing meaning.
 * Preserve the old rendering when its physical (including wrapped) rows fit; otherwise entries use one row.
 */
export function modelPickerWindow(total: number, selected: number, budget: number, fixedRows: number, naturalRows = total) {
  const count = Math.min(total, Math.max(1, Math.floor(budget) - fixedRows));
  const start = Math.min(Math.max(0, selected - count + 1), Math.max(0, total - count));
  return { start, count, windowed: naturalRows + fixedRows > budget };
}
