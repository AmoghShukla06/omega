export type TuiBidiMode = "auto" | "on" | "off";
export type BidiDirection = "ltr" | "rtl";

interface BidiUnit {
  readonly text: string;
  readonly direction: BidiDirection | "neutral";
}

/** A visual paragraph plus reversible cursor maps between logical and terminal order. */
export interface BidiLayout {
  readonly text: string;
  readonly direction: BidiDirection;
  /** Logical grapheme boundary → visual grapheme boundary. */
  readonly logicalBoundaryToVisual: readonly number[];
  /** Visual grapheme boundary → logical grapheme boundary. */
  readonly visualBoundaryToLogical: readonly number[];
  /** UTF-16 offsets of logical grapheme boundaries. */
  readonly logicalOffsets: readonly number[];
  /** UTF-16 offsets of visual grapheme boundaries. */
  readonly visualOffsets: readonly number[];
}

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const RTL_CHAR = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff\u{10800}-\u{10fff}]/u;
const STRONG_CHAR = /[\p{L}\p{N}]/u;

/**
 * Resolve the user-facing bidi switch. `auto` is the default so terminals that advertise native bidi
 * do not receive an already-reordered paragraph. `OMEGA_TUI_BIDI=on|off` is an explicit override for
 * terminals whose capability detection is incomplete.
 */
export function resolveTuiBidiMode(env: NodeJS.ProcessEnv = process.env): TuiBidiMode {
  const value = env.OMEGA_TUI_BIDI?.trim().toLowerCase();
  if (value === "on" || value === "1" || value === "true") return "on";
  if (value === "off" || value === "0" || value === "false") return "off";
  return "auto";
}

/** Terminals with a shaping/layout engine already do bidi; explicit declaration wins for new emulators. */
export function terminalHandlesBidi(env: NodeJS.ProcessEnv = process.env): boolean {
  const declared = env.OMEGA_TUI_BIDI_TERMINAL?.trim().toLowerCase();
  if (declared === "1" || declared === "true" || declared === "on") return true;
  // VTE (GNOME Terminal, Tilix, etc.) and Windows Terminal apply paragraph bidi themselves.
  return Boolean(env.VTE_VERSION || env.WT_SESSION);
}

function bidiEnabled(mode: TuiBidiMode | undefined): boolean {
  const resolved = mode ?? resolveTuiBidiMode();
  return resolved === "on" || (resolved === "auto" && !terminalHandlesBidi());
}

function unitDirection(text: string): BidiUnit["direction"] {
  if (RTL_CHAR.test(text)) return "rtl";
  return STRONG_CHAR.test(text) ? "ltr" : "neutral";
}

function resolveNeutralDirections(units: readonly BidiUnit[], base: BidiDirection): BidiUnit[] {
  const resolved = units.slice();
  for (let i = 0; i < resolved.length; ) {
    if (resolved[i]?.direction !== "neutral") {
      i += 1;
      continue;
    }
    const start = i;
    while (i < resolved.length && resolved[i]?.direction === "neutral") i += 1;
    const before = start > 0 ? resolved[start - 1]?.direction : undefined;
    const after = i < resolved.length ? resolved[i]?.direction : undefined;
    const direction =
      before !== undefined && before !== "neutral" && before === after
        ? before
        : after !== undefined && after !== "neutral" && after === before
          ? after
          : base;
    for (let j = start; j < i; j += 1) {
      resolved[j] = { ...resolved[j]!, direction };
    }
  }
  return resolved;
}

function identityLayout(text: string): BidiLayout {
  const segments = [...GRAPHEMES.segment(text)];
  const offsets = [0, ...segments.map((segment) => segment.index + segment.segment.length)];
  const boundaries = segments.map((_segment, index) => index);
  return {
    text,
    direction: "ltr",
    logicalBoundaryToVisual: boundaries.concat(segments.length),
    visualBoundaryToLogical: boundaries.concat(segments.length),
    logicalOffsets: offsets,
    visualOffsets: offsets,
  };
}

/**
 * Apply the paragraph-level Unicode bidi ordering needed by a terminal row. This is intentionally
 * grapheme-based: emoji, combining marks and Arabic combining signs remain atomic while LTR runs
 * (including numbers and code-like punctuation) keep their order.
 */
export function bidiLayout(
  text: string,
  options: { readonly mode?: TuiBidiMode; readonly direction?: BidiDirection } = {},
): BidiLayout {
  if (!bidiEnabled(options.mode) || options.direction === "ltr") return identityLayout(text);
  const segments = [...GRAPHEMES.segment(text)];
  const units: BidiUnit[] = segments.map((segment) => ({
    text: segment.segment,
    direction: unitDirection(segment.segment),
  }));
  const hasRtl = units.some((unit) => unit.direction === "rtl");
  if (!hasRtl) return identityLayout(text);
  const base: BidiDirection =
    options.direction ??
    (units.find((unit) => unit.direction !== "neutral")?.direction === "rtl" ? "rtl" : "ltr");
  const resolved = resolveNeutralDirections(units, base);
  const runs: Array<{
    readonly direction: BidiDirection;
    readonly start: number;
    readonly end: number;
  }> = [];
  for (let i = 0; i < resolved.length; ) {
    const direction = resolved[i]!.direction as BidiDirection;
    const start = i;
    while (i < resolved.length && resolved[i]!.direction === direction) i += 1;
    runs.push({ direction, start, end: i });
  }
  const visualRuns = base === "rtl" ? [...runs].reverse() : runs;
  const visualUnits: Array<{ readonly logicalIndex: number; readonly text: string }> = [];
  const logicalBoundaryToVisual = Array<number>(units.length + 1).fill(0);
  const visualBoundaryToLogical = Array<number>(units.length + 1).fill(0);
  let visualBoundary = 0;
  for (const run of visualRuns) {
    const length = run.end - run.start;
    for (let local = 0; local <= length; local += 1) {
      const logicalBoundary = run.direction === "rtl" ? run.end - local : run.start + local;
      logicalBoundaryToVisual[logicalBoundary] = visualBoundary + local;
      visualBoundaryToLogical[visualBoundary + local] = logicalBoundary;
    }
    const indices = Array.from({ length }, (_value, index) => run.start + index);
    if (run.direction === "rtl") indices.reverse();
    for (const logicalIndex of indices) {
      visualUnits.push({ logicalIndex, text: units[logicalIndex]!.text });
    }
    visualBoundary += length;
  }
  const visualText = visualUnits.map((unit) => unit.text).join("");
  const logicalOffsets = [0, ...segments.map((segment) => segment.index + segment.segment.length)];
  const visualOffsets = [0];
  for (const unit of visualUnits) visualOffsets.push(visualOffsets.at(-1)! + unit.text.length);
  return {
    text: visualText,
    direction: base,
    logicalBoundaryToVisual,
    visualBoundaryToLogical,
    logicalOffsets,
    visualOffsets,
  };
}

function logicalBoundaryAtOffset(layout: BidiLayout, offset: number): number {
  const clamped = Math.max(0, Math.min(layout.logicalOffsets.at(-1) ?? 0, offset));
  for (let index = 0; index < layout.logicalOffsets.length; index += 1) {
    if (layout.logicalOffsets[index] === clamped) return index;
    if ((layout.logicalOffsets[index] ?? 0) > clamped) return Math.max(0, index - 1);
  }
  return layout.logicalOffsets.length - 1;
}

/** Map a logical UTF-16 cursor boundary to its visual UTF-16 offset. */
export function bidiCursorVisualOffset(layout: BidiLayout, logicalOffset: number): number {
  const logicalBoundary = logicalBoundaryAtOffset(layout, logicalOffset);
  const visualBoundary = layout.logicalBoundaryToVisual[logicalBoundary] ?? 0;
  return layout.visualOffsets[visualBoundary] ?? 0;
}

/** Map a visual UTF-16 cursor boundary back to a logical UTF-16 offset. */
export function bidiCursorLogicalOffset(layout: BidiLayout, visualOffset: number): number {
  const clamped = Math.max(0, Math.min(layout.visualOffsets.at(-1) ?? 0, visualOffset));
  let visualBoundary = 0;
  for (let index = 0; index < layout.visualOffsets.length; index += 1) {
    if (layout.visualOffsets[index] === clamped) {
      visualBoundary = index;
      break;
    }
    if ((layout.visualOffsets[index] ?? 0) > clamped) {
      visualBoundary = Math.max(0, index - 1);
      break;
    }
    visualBoundary = index;
  }
  const logicalBoundary = layout.visualBoundaryToLogical[visualBoundary] ?? 0;
  return layout.logicalOffsets[logicalBoundary] ?? 0;
}

/** Convert a logical cursor position into the terminal cell column used by the composer. */
export function bidiCursorVisualIndex(layout: BidiLayout, logicalOffset: number): number {
  return bidiCursorVisualOffset(layout, logicalOffset);
}

/** Move one grapheme in visual order without changing the logical draft representation. */
export function moveBidiCursor(value: string, cursor: number, delta: -1 | 1): number {
  const lineStart = value.lastIndexOf("\n", Math.max(0, cursor) - 1) + 1;
  const lineEnd = (() => {
    const nextBreak = value.indexOf("\n", cursor);
    return nextBreak === -1 ? value.length : nextBreak;
  })();
  const line = value.slice(lineStart, lineEnd);
  const localCursor = Math.max(0, Math.min(line.length, cursor - lineStart));
  const layout = bidiLayout(line);
  const logicalBoundary = logicalBoundaryAtOffset(layout, localCursor);
  const visualBoundary = layout.logicalBoundaryToVisual[logicalBoundary] ?? 0;
  const nextVisual = Math.max(
    0,
    Math.min(layout.visualBoundaryToLogical.length - 1, visualBoundary + delta),
  );
  const nextLogical = layout.visualBoundaryToLogical[nextVisual] ?? 0;
  return lineStart + (layout.logicalOffsets[nextLogical] ?? 0);
}

/** Render a single paragraph or a multiline message in terminal visual order. */
export function bidiVisualText(
  text: string,
  options: { readonly direction?: BidiDirection; readonly mode?: TuiBidiMode } = {},
): string {
  return text
    .split("\n")
    .map((line) => bidiLayout(line, options).text)
    .join("\n");
}

/** Preserve source order for fenced code, shell commands and other explicitly LTR rows. */
export function bidiLtrText(text: string): string {
  return bidiVisualText(text, { direction: "ltr" });
}
