import { Box, Text, useInput } from "ink";
import { useState } from "react";
import type { WithTheme } from "../types.js";
import { modelPickerAction } from "./ModelPicker.js";
import { truncateText } from "../../utils.js";
import { boundedOverlayWidth } from "./overlay-width.js";

/**
 * W4-02 — a generic LIVE-PREVIEW configurator overlay. Same bordered grammar as the model / session
 * pickers (ModelPicker / SessionPicker), but arrowing a row doesn't just highlight it — it PREVIEWS
 * the setting live in the running TUI (`onPreview`), so a `/theme`, `/skin`, or spinner pick is seen
 * before it is kept. Enter (or a 1-9 quick-pick) COMMITS the highlighted value (`onCommit`, which the
 * App wires to persist + a "(saved)" receipt); Esc RESTORES the value that was active when the overlay
 * opened (`onCancel`, which re-applies the snapshot) so trying a look is always free.
 *
 * Delight AS legibility: you see the look instead of reading a list of names and guessing. There is no
 * timer/animation here — the preview is the live app recolor (theme/skin) or a static glyph sample
 * (spinner) — so this overlay owns no motion primitive and never needs the motion module.
 *
 * A single `useInput` owner reusing the model picker's pure key machine (arrows move · Enter/1-9 select
 * · Esc cancel); the App mounts exactly one Configurator at a time, so there are no competing handlers.
 */

export interface ConfiguratorOption {
  /** The slug committed + persisted (a theme / skin / spinner-style name). */
  readonly name: string;
  /** Human label for the row. */
  readonly label: string;
  /** A one-line, TRUE gloss of what the option is (optional). */
  readonly detail?: string;
  /**
   * An optional STATIC sample rendered dim on the row (e.g. a spinner style's frame glyphs
   * `⠋ ⠙ ⠹ …`) — never animated, so no timer is introduced.
   */
  readonly sample?: string;
  /** Optional TrueColor swatch hexes rendered as compact `██` blocks next to the theme name. */
  readonly swatches?: readonly string[];
}

export interface ConfiguratorProps extends WithTheme {
  /** Overlay heading, e.g. `"theme — live preview"`. */
  readonly title: string;
  readonly options: readonly ConfiguratorOption[];
  /** The value active when the overlay opened — the initial highlight AND the Esc-restore target. */
  readonly currentName: string;
  /** Fired on every highlight move: apply the setting live WITHOUT persisting it (the preview). */
  readonly onPreview: (name: string) => void;
  /** Fired on Enter / a 1-9 quick-pick: keep + persist the value (the App appends the "(saved)" receipt). */
  readonly onCommit: (name: string) => void;
  /** Fired on Esc: restore the value active at open (the App re-applies the snapshotted `currentName`). */
  readonly onCancel: () => void;
  /** Optional visible row cap so tall option lists scroll cleanly on compact (e.g. 80x24) terminals. */
  readonly maxRows?: number;
  readonly columns?: number;
}

/** The row index the overlay opens on: the current value, or 0 when it is not in the list (pure). */
export function configuratorInitialIndex(
  options: readonly ConfiguratorOption[],
  currentName: string,
): number {
  const i = options.findIndex((o) => o.name === currentName);
  return i >= 0 ? i : 0;
}

export function Configurator({ theme, title, options, currentName, onPreview, onCommit, onCancel, maxRows, columns }: ConfiguratorProps) {
  const [sel, setSel] = useState(() => configuratorInitialIndex(options, currentName));

  useInput((ch, key) => {
    const action = modelPickerAction(ch, key, sel, options.length);
    if (action.kind === "select") {
      // Enter on the highlight, or a digit jumping straight to the n-th row. `onCommit` applies the
      // value itself, so a quick-pick that skipped the intermediate previews still lands correctly.
      const picked = options[action.index];
      if (picked !== undefined) {
        onCommit(picked.name);
      }
    } else if (action.kind === "move") {
      const next = Math.min(Math.max(0, sel + action.delta), options.length - 1);
      if (next !== sel) {
        setSel(next);
        const opt = options[next];
        if (opt !== undefined) {
          onPreview(opt.name); // live, non-persisting — the whole TUI reflects the highlighted value
        }
      }
    } else if (action.kind === "cancel") {
      onCancel();
    }
  });

  const windowSize = maxRows !== undefined && maxRows > 0 && options.length > maxRows ? maxRows : options.length;
  const maxStart = Math.max(0, options.length - windowSize);
  const start = windowSize < options.length
    ? Math.min(maxStart, Math.max(0, sel - Math.floor(windowSize / 2)))
    : 0;
  const visible = options.slice(start, start + windowSize);
  const above = start;
  const below = Math.max(0, options.length - (start + visible.length));
  const width = boundedOverlayWidth(columns, 114);
  const contentWidth = width === undefined ? undefined : Math.max(8, width - 4);
  const clip = (text: string, reserve = 0): string => contentWidth === undefined
    ? text
    : truncateText(text, Math.max(1, contentWidth - reserve));

  return (
    <Box borderStyle="round" borderColor={theme.glow} backgroundColor={theme.panel} flexDirection="column" paddingX={1} {...(width !== undefined ? { width } : {})}>
      <Text bold color={theme.accent} wrap="truncate-end">{clip(title)}</Text>
      <Text color={theme.muted} wrap="truncate-end">{clip("live preview — arrow to try each · esc keeps the one you started with")}</Text>
      <Box flexDirection="column" marginTop={1}>
        {above > 0 ? <Text color={theme.dim}>{`  ↑ ${above} more above`}</Text> : null}
        {visible.map((opt, offset) => {
          const i = start + offset;
          const active = sel === i;
          const isCurrent = opt.name === currentName;
          return (
            <Text key={opt.name}>
              <Text color={active ? theme.accentBright : theme.dim}>{active ? "▸ " : "  "}</Text>
              <Text color={active ? theme.accentBright : theme.text} bold={active} inverse={active}>
                {clip(`${i + 1}. ${opt.label}`, (opt.swatches?.length ?? 0) * 2 + (opt.detail !== undefined ? opt.detail.length + 2 : 0) + (opt.sample !== undefined ? opt.sample.length + 2 : 0) + (isCurrent ? 10 : 0))}
              </Text>
              {opt.swatches !== undefined && opt.swatches.length > 0 ? (
                <>
                  <Text>{"  "}</Text>
                  {opt.swatches.map((hex, sIdx) => (
                    <Text key={`${opt.name}-sw-${sIdx}`} color={hex}>{"██"}</Text>
                  ))}
                </>
              ) : null}
              {opt.detail !== undefined ? <Text color={theme.muted} wrap="truncate-end">{`  ${clip(opt.detail)}`}</Text> : null}
              {opt.sample !== undefined ? <Text color={theme.dim} wrap="truncate-end">{`  ${clip(opt.sample)}`}</Text> : null}
              {isCurrent ? <Text color={theme.success}>{"  ● current"}</Text> : null}
            </Text>
          );
        })}
        {below > 0 ? <Text color={theme.dim}>{`  ↓ ${below} more below`}</Text> : null}
      </Box>
      <Box marginTop={1}>
        <Text color={theme.dim} wrap="truncate-end">{clip("↑/↓ preview · 1-9 quick · enter keep · esc restore")}</Text>
      </Box>
    </Box>
  );
}
