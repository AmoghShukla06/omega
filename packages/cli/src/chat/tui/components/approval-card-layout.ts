import type { K1SemanticIdentity, K1DisplayEnvelope, K1PaintFragment } from "../../decision-surface-envelope.js";
import type { TuiApprovalRequest } from "../types.js";
import {
  approvalCardKind,
  approvalBodyLabel,
  approvalDetailLabel,
  approvalCellWidth,
  wrapApprovalPaint as wrapApprovalText,
  approvalDiffHiddenLine,
  fitApprovalDiff,
  layoutDetailRows,
  wrapWords,
  type ApprovalDetailRow
} from "./approval-card-text.js";

/**
 * The approval card's height budget and layout (X01, X06), kept pure like approval-card-text.ts so the
 * rules are testable without mounting Ink. `ApprovalOverlay` renders from {@link planApprovalCard}.
 */

/**
 * X01 (LOOP-01) — rows the card leaves free: the status bar under it and the one row Ink needs below every
 * frame. A card as tall as the terminal made Ink clear the screen AND the scrollback on every repaint (the
 * wait clock repaints it each second): measured at 80x24, 60 lines of earlier shell output gone in 3 s.
 */
export const APPROVAL_CARD_RESERVED_ROWS = 2;

/** X06 (PAR-04) — the fewest diff rows an edit card gives its diff, however short the terminal. */
export const APPROVAL_MIN_DIFF_ROWS = 6;

/** The most rows the whole card may take at this terminal height. */
export function approvalCardRowBudget(rows: number): number {
  return Math.max(1, Math.floor(rows) - APPROVAL_CARD_RESERVED_ROWS);
}

/** Rows `text` takes when Ink word-wraps it at `width` (the card's own wrap rule, approval-card-text.ts). */
export function wrappedRows(text: string, width: number): number {
  return wrapApprovalText(text, width).length;
}

/** Shown over the whole command and diff when `v` opens them inside the card. */
export const APPROVAL_FULL_VIEW_HINT = "↑/↓ scroll · space/b page · v, q or esc back to the choice · ctrl-c deny + stop the turn";

/** Shown on the choice screen when the user tries to approve while hidden lines have not been reviewed yet (M10K-003). */
export const APPROVAL_REVIEW_REQUIRED_HINT = "review hidden lines first: press v (or ctrl-o) and page through with Space before approving · esc deny";

/** The same refusal in the `mini` tier. */
export const APPROVAL_REVIEW_REQUIRED_MINI_HINT = "read it all first: v, then space";

/** Shown on the choice screen when parts of the change cannot be reviewed at the current terminal size / preview cap (M10K-003). */
export const APPROVAL_UNREVIEWABLE_HINT = "cannot approve while parts of the change cannot be reviewed here — resize terminal or press esc to deny";

/** The card's key line: what Enter picks right now, or, after typing, that the next key only hands the keys back. */
export function approvalFooterHint(label: string, typed: boolean): string {
  return typed
    ? "↑/↓ or tab hands the keys back (choice does not move) · esc deny · your typing is kept for your next message · ctrl-c deny + stop the turn"
    : `↑/↓ or tab select · ⏎ ${label} · esc deny · typing goes to your next message · ctrl-c deny + stop the turn`;
}

/** The key line of a card in the `tight` tier (a short terminal): the same keys in fewer words. */
export function approvalTightFooterHint(label: string, typed: boolean): string {
  return typed
    ? "↑/↓ hands the keys back · esc deny · ctrl-c deny + stop"
    : `↑/↓ select · ⏎ ${label} · esc deny · ctrl-c deny + stop`;
}

/**
 * How much chrome the card keeps: `full` (headline, tip), `compact` (short headline, no tip), `tight` (no margins,
 * no gloss), `mini` (no frame, no labels, one short key line: a split pane of about ten rows). When even `mini`
 * does not fit, `paintFits` is false and the overlay paints {@link approvalTooSmallRows} instead.
 */
export type ApprovalCardTier = "full" | "compact" | "tight" | "mini";

export interface ApprovalCardPlanInput {
  readonly decisionIdentity?: K1SemanticIdentity;
  readonly decisionDisplay?: K1DisplayEnvelope;
  readonly request: Pick<TuiApprovalRequest, "command" | "detail" | "kind" | "allowedDecisions">;
  readonly columns: number;
  readonly rows: number;
  /** Takeovers paint these exact instruction/destination Text nodes, not a row estimate. */
  readonly takeover?: boolean;
  readonly takeoverBody?: readonly ApprovalPaintRow[];
  /** Headline text per tier (the full one, and the short one compact and tight use). */
  readonly headline: { readonly full: string; readonly short: string };
  /** Legacy call-site compatibility only; measurement uses the actual meta Text nodes. */
  readonly metaLines: number;
  readonly meta?: readonly string[];
  /** Actual wait row; room for its later appearance is still reserved when absent. */
  readonly waitLine?: string;
  /** The option pills as painted (`" esc deny "`, …), to count the rows they wrap onto. */
  readonly pills: readonly string[];
  /** The line under the pills: the highlighted option's gloss, or a notice (kept in every tier). */
  readonly gloss: { readonly text: string; readonly notice: boolean };
  readonly footer: { readonly full: string; readonly tight: string };
  readonly tip?: string;
  /** Persistent display disclosure, counted in every tier. */
  readonly warning?: string;
  /** `v` opens the whole command and diff right now (the hidden-line copy names it only then). */
  readonly viewKey: boolean;
  /** Preview slots, including one for a collapsed-tail notice (the overlay's `PREVIEW_LINES`). */
  readonly previewLines: number;
  /** A command's byte disclosure is part of the bounded body, including every wrapped row. */
  readonly commandHiddenLine?: (shown: readonly string[], overflow: number) => string;
  /** The shorter wording the `mini` tier uses. */
  readonly mini?: {
    readonly pills: readonly string[];
    readonly footer: string;
    /** What replaces the key line, best first. When none fits the key line stays, unless `noticeRequired`. */
    readonly notices?: readonly string[];
    readonly noticeRequired?: boolean;
  };
}

/** Each entry is an actual body Text node, shared by measurement and painting. */
export interface ApprovalPaintRow {
  readonly sourceFragments?: readonly K1PaintFragment[];
  readonly text: string;
  readonly tone: ApprovalDetailRow["tone"] | "main" | "label" | "muted" | "warning";
}

export interface ApprovalCardChrome {
  readonly headline: string;
  readonly warning: string | undefined;
  readonly wait: string | undefined;
  readonly meta: readonly string[];
  /** The option pills as this tier words them. */
  readonly pills: readonly string[];
  /** Explicit groups: the renderer paints one Text per group, with nested styled pills. */
  readonly pillGroups: readonly (readonly number[])[];
  readonly gloss: string | undefined;
  readonly footer: string;
  readonly tip: string | undefined;
  readonly margin: 0 | 1;
  /** The double border and its padding: every tier but `mini`. */
  readonly framed: boolean;
}

export interface ApprovalCardPlan {
  readonly requiredCoverageComplete?: boolean;
  readonly chrome: ApprovalCardChrome;
  readonly body: readonly ApprovalPaintRow[];
  /** Every actual Text and border/margin fits; this applies even without a warning. */
  readonly paintFits: boolean;
  readonly tier: ApprovalCardTier;
  readonly inner: number;
  readonly bodyWidth: number;
  /** Command / file lines on the card, and how many more the request carries. */
  readonly shown: readonly string[];
  readonly overflow: number;
  /** The fitted diff (edit cards) or detail (other cards), and the line that says what it hid. */
  readonly detail: readonly ApprovalDetailRow[];
  readonly detailHiddenLine: string | undefined;
  /** Changed lines of an edit's diff (as the approval previews it) that are not on the card. */
  readonly hiddenChanged: number;
  /** Diff lines past the approval's own preview (its `… +N more diff lines`, kept on the card): `v` cannot show them either. */
  readonly notPreviewed: number;
  /**
   * Not every changed line can be seen on this card: some are left off it, the preview itself was cut, or even
   * the smallest layout is taller than the terminal can paint (a very short terminal). An edit card then
   * opens on deny.
   */
  readonly hidesChanges: boolean;
  /** The entire disclosure lies within the painted terminal viewport, not scrollback. */
  readonly warningVisible: boolean;
  /** A budget-fallback hunk is not the changed content. */
  readonly reviewable: boolean;
  /** Something the request carries is not on the card, so `v` has something to show. */
  readonly anythingHidden: boolean;
  /** Rows the body may take: what the full view (`v`) scrolls in. */
  readonly bodyRows: number;
}

/** The rows an orchestration-script card needs on screen for its header (orchestration-script-card.ts). */
const SCRIPT_CARD_HEAD_ROWS = 9;

/**
 * X01 + X06 — lay the card out inside {@link approvalCardRowBudget}. The chrome is counted row by row (the
 * headline, the wait line that appears after a second, the meta lines, the labels, the pills, the gloss,
 * the footer and the tip, each word-wrapped at the card's width), then the loosest tier whose body still
 * fits whole is used, else (an edit) the loosest that still shows every changed line, else the `tight`
 * tier, which gives the body all it can. An edit's diff gets at least {@link APPROVAL_MIN_DIFF_ROWS} rows
 * and is fitted CHANGED LINES FIRST ({@link fitApprovalDiff}).
 * Pure: the overlay renders from it, and the opening highlight reads `hidesChanges` from it.
 */
export function planApprovalCard(input: ApprovalCardPlanInput): ApprovalCardPlan {
  const panelWidth = Math.max(1, Math.floor(input.columns || 1));
  const inner = Math.max(1, panelWidth - 6);
  const bodyWidth = Math.max(1, inner - 1);
  const budget = approvalCardRowBudget(input.rows);
  const cardKind = approvalCardKind(input.takeover === true ? undefined : input.request.kind, input.request.allowedDecisions);
  const isEdit = cardKind === "file_edit";
  const scriptCompact = cardKind === "orchestration-script" && input.request.detail !== undefined ? compactScriptDetail(input.request.detail) : undefined;
  const compactOn = scriptCompact?.hidden === true;
  const allLines = compactOn ? [] : input.request.command.split("\n").flatMap((line) => wrapWords(line, bodyWidth));
  const detailText = input.request.detail;
  const detailRows = detailText !== undefined ? layoutDetailRows(compactOn ? scriptCompact.text : detailText, bodyWidth, isEdit, cardKind === "orchestration-script") : [];
  const reviewable = !isEdit || !/^@@ rewrites the file · \d+ → \d+ lines \(too large to diff here\) @@$/u.test(detailText ?? "");
  const viewSuffix = input.viewKey ? " — v to view" : "";
  const commandNotice = (shown: readonly string[]): string | undefined => {
    const overflow = allLines.length - shown.length;
    if (overflow <= 0) return undefined;
    return !isEdit && input.commandHiddenLine !== undefined ? input.commandHiddenLine(shown, overflow)
      : `… +${overflow} more line${overflow === 1 ? "" : "s"}${viewSuffix}`;
  };
  const body = (shown: readonly string[], detail: readonly ApprovalDetailRow[], hidden: string | undefined): ApprovalPaintRow[] => {
    if (input.takeover === true) return [...(input.takeoverBody ?? [])];
    const notice = commandNotice(shown);
    return [
      ...(compactOn ? [] : [{ text: approvalBodyLabel(cardKind), tone: "label" as const }]),
      ...shown.map((text) => ({ text, tone: "main" as const })),
      ...(notice !== undefined ? [{ text: notice, tone: "muted" as const }] : []),
      ...(detail.length > 0 && !compactOn ? [{ text: approvalDetailLabel(cardKind), tone: "label" as const }] : []),
      ...detail,
      ...(hidden !== undefined ? [{ text: hidden, tone: "warning" as const }] : [])
    ];
  };
  // Packing is not a Yoga estimate: these very groups are rendered as separate Text nodes.
  const packPills = (pills: readonly string[], width: number): number[][] => {
    const groups: number[][] = [];
    for (const [index, pill] of pills.entries()) {
      const last = groups.at(-1);
      if (last === undefined || approvalCellWidth(last.map((i) => pills[i]!).join("") + pill) > width) {
        groups.push([index]);
      } else last.push(index);
    }
    return groups;
  };
  const pillGroups = packPills(input.pills, inner);
  const chrome = (tier: ApprovalCardTier): ApprovalCardChrome => ({
    headline: tier === "full" ? input.headline.full : input.headline.short,
    warning: input.warning,
    // The clock's reserved row is really painted, including before its first tick.
    wait: input.waitLine ?? " ",
    meta: input.meta ?? [],
    pills: input.pills,
    pillGroups,
    gloss: tier === "tight" && !input.gloss.notice ? undefined : input.gloss.text,
    footer: tier === "tight" ? input.footer.tight : input.footer.full,
    tip: tier === "full" ? input.tip : undefined,
    margin: tier === "tight" ? 0 : 1,
    framed: true
  });
  const chromeTexts = (value: ApprovalCardChrome): string[] => [
    value.headline, ...(value.warning !== undefined ? [value.warning] : []),
    ...(value.wait !== undefined ? [value.wait] : []), ...value.meta,
    ...value.pillGroups.map((group) => group.map((i) => value.pills[i]!).join("")),
    ...(value.gloss !== undefined ? [value.gloss] : []), value.footer,
    ...(value.tip !== undefined ? [value.tip] : [])
  ];
  const chromeWidth = (value: ApprovalCardChrome): number => value.framed ? inner : panelWidth;
  const chromeHeight = (value: ApprovalCardChrome): number => (value.framed ? 2 : 0) + 3 * value.margin
    + chromeTexts(value).reduce((sum, text) => sum + wrappedRows(text, chromeWidth(value)), 0);
  const bodyHeight = (value: readonly ApprovalPaintRow[]): number => value.reduce(
    (sum, row) => sum + wrappedRows(row.text || " ", bodyWidth), 0);
  const fitsWidth = (text: string, width: number): boolean => wrapApprovalText(text || " ", width)
    .every((row) => approvalCellWidth(row) <= width);
  // Every painted row takes at least one terminal row: a body longer than the budget is refused before wrapping it.
  const paintFits = (frame: ApprovalCardChrome, painted: readonly ApprovalPaintRow[]): boolean => panelWidth >= 7
    && painted.length <= budget
    && (input.takeover !== true || input.takeoverBody !== undefined)
    && chromeHeight(frame) + bodyHeight(painted) <= budget
    && chromeTexts(frame).every((text) => fitsWidth(text, chromeWidth(frame)))
    && painted.every((row) => fitsWidth(row.text, bodyWidth));
  const narrow = panelWidth <= 52 || input.rows <= 20;
  const tiers: readonly ApprovalCardTier[] = narrow ? ["compact", "tight"] : ["full", "compact", "tight"];
  const editShown = allLines.slice(0, allLines.length > 2 ? 1 : 2);
  const editFit = (tier: ApprovalCardTier) => {
    const frame = chrome(tier);
    // Remove the actual painted file/labels, not a per-variant line allowance.
    const firstDetail = detailRows.slice(0, 1);
    const labelHeight = bodyHeight(body(editShown, firstDetail, undefined)) - bodyHeight(firstDetail);
    const room = Math.max(APPROVAL_MIN_DIFF_ROWS, budget - chromeHeight(frame) - labelHeight);
    const window = detailRows.length > 0 ? fitApprovalDiff(detailText ?? "", bodyWidth, room, input.viewKey)
      : { rows: [], hiddenRows: 0, hiddenChanged: 0, notPreviewed: 0 };
    return { room, window };
  };
  // A collapsed tail occupies one preview slot; its full wrapped notice height
  // is still measured by paintFits against the whole-card budget below.
  const previewCount = allLines.length > input.previewLines ? Math.max(1, input.previewLines - 1) : allLines.length;
  const initialShown = isEdit ? editShown : allLines.slice(0, previewCount);
  // an orchestration-script card's detail is the whole script, rarely short enough to fit. The tier is
  // chosen for the card's header rows (size, sha256, agents, phases, caps, lanes, run), and the rest of the room is
  // filled with script rows below; `v` scrolls through every row, and approving waits for each to have been on screen.
  const isScript = cardKind === "orchestration-script";
  const detailHidden = (count: number): string | undefined => {
    if (compactOn) return scriptCardToggleRow(scriptCompact.scriptLines, detailRows.slice(0, count), input.viewKey ? "v" : "ctrl-o");
    const overflow = detailRows.length - count;
    return overflow > 0 ? `… +${overflow} more detail line${overflow === 1 ? "" : "s"}${viewSuffix}` : undefined;
  };
  const scriptHead = Math.min(detailRows.length, SCRIPT_CARD_HEAD_ROWS);
  const complete = isScript
    ? body(initialShown, detailRows.slice(0, scriptHead), detailHidden(scriptHead))
    : body(initialShown, detailRows, undefined);
  const tier = tiers.find((candidate) => paintFits(chrome(candidate), complete))
    ?? (isEdit ? tiers.find((candidate) => {
      const fitted = editFit(candidate).window;
      return fitted.hiddenChanged === 0 && paintFits(chrome(candidate), body(editShown, fitted.rows, approvalDiffHiddenLine(fitted, input.viewKey)));
    }) : undefined)
    ?? "tight";
  const frame = chrome(tier);
  const room = Math.max(0, budget - chromeHeight(frame));
  // The last resort before "the window is too small": no frame and no labels, and the request's own rows first.
  // The body keeps the width it has in every other tier, so rows already reviewed stay reviewed.
  const miniPlan = (): ApprovalCardPlan | undefined => {
    const mini = input.mini;
    // A browser hand-over keeps its own layout: every row of its destination, however tall.
    if (mini === undefined || input.takeover === true) return undefined;
    const total = isEdit ? 0 : allLines.length + detailRows.length;
    const wait = input.waitLine;
    const frameWith = (footer: string, waitLine: string | undefined): ApprovalCardChrome => ({
      headline: [input.headline.short, ...(input.meta ?? [])].join(" · "),
      warning: input.warning, wait: waitLine, meta: [], pills: mini.pills, pillGroups: packPills(mini.pills, panelWidth),
      gloss: undefined, footer, tip: undefined, margin: 0, framed: false
    });
    const footers = [...(mini.notices ?? []), ...(mini.noticeRequired === true ? [] : [mini.footer])];
    for (const footer of footers) {
      const bare = frameWith(footer, undefined);
      const settle = (
        painted: readonly ApprovalPaintRow[],
        rest: Pick<ApprovalCardPlan, "shown" | "overflow" | "detail" | "detailHiddenLine" | "hiddenChanged" | "notPreviewed" | "hidesChanges" | "anythingHidden">
      ): ApprovalCardPlan | undefined => {
        if (!paintFits(bare, painted)) return undefined;
        const clocked = frameWith(footer, wait);
        return {
          tier: "mini", inner: panelWidth, bodyWidth, chrome: paintFits(clocked, painted) ? clocked : bare, body: painted,
          paintFits: true, warningVisible: true, reviewable, bodyRows: Math.max(0, budget - chromeHeight(bare)), ...rest
        };
      };
      if (isEdit) {
        const files = allLines.slice(0, 1);
        const head = files.map((text) => ({ text, tone: "main" as const }));
        const overflow = allLines.length - files.length;
        // `fitApprovalDiff` sets rows aside for its own longer notice, so the search starts a little above the room.
        for (let diffRoom = Math.max(1, budget - chromeHeight(bare) - bodyHeight(head)) + 2; diffRoom > 0; diffRoom -= 1) {
          const fitted = detailRows.length > 0 ? fitApprovalDiff(detailText ?? "", bodyWidth, diffRoom, input.viewKey)
            : { rows: [], hiddenRows: 0, hiddenChanged: 0, notPreviewed: 0 };
          const hiddenRows = fitted.hiddenRows + overflow;
          const hidden = hiddenRows > 0 || fitted.notPreviewed > 0 ? miniHiddenLine(hiddenRows + fitted.notPreviewed, input.viewKey) : undefined;
          const plan = settle([...head, ...fitted.rows, ...(hidden !== undefined ? [{ text: hidden, tone: "warning" as const }] : [])], {
            shown: files, overflow, detail: fitted.rows, detailHiddenLine: hidden,
            hiddenChanged: fitted.hiddenChanged, notPreviewed: fitted.notPreviewed,
            hidesChanges: fitted.hiddenChanged > 0 || fitted.notPreviewed > 0 || !reviewable,
            anythingHidden: hiddenRows > 0
          });
          if (plan !== undefined) return plan;
        }
        continue;
      }
      for (let count = Math.min(total, budget); count > 0; count -= 1) {
        const shown = allLines.slice(0, count);
        const detail = detailRows.slice(0, Math.max(0, count - allLines.length));
        const left = total - count + (compactOn ? scriptCompact.scriptLines : 0);
        const hidden = left > 0 ? miniHiddenLine(left, input.viewKey) : undefined;
        const plan = settle([
          ...shown.map((text) => ({ text, tone: "main" as const })), ...detail,
          ...(hidden !== undefined ? [{ text: hidden, tone: "warning" as const }] : [])
        ], {
          shown, overflow: allLines.length - shown.length, detail, detailHiddenLine: hidden,
          hiddenChanged: 0, notPreviewed: 0, hidesChanges: false, anythingHidden: left > 0
        });
        if (plan !== undefined) return plan;
      }
    }
    return undefined;
  };
  if (isEdit) {
    const { room: diffRoom, window: fitted } = editFit(tier);
    const detailHiddenLine = approvalDiffHiddenLine(fitted, input.viewKey);
    const painted = body(editShown, fitted.rows, detailHiddenLine);
    const fits = paintFits(frame, painted);
    const mini = fits ? undefined : miniPlan();
    if (mini !== undefined) return mini;
    const overflow = allLines.length - editShown.length;
    return {
      tier, inner, bodyWidth, chrome: frame, body: painted, paintFits: fits,
      shown: editShown, overflow, detail: fitted.rows, detailHiddenLine,
      hiddenChanged: fitted.hiddenChanged, notPreviewed: fitted.notPreviewed,
      hidesChanges: fitted.hiddenChanged > 0 || fitted.notPreviewed > 0 || !fits || !reviewable,
      warningVisible: input.warning === undefined || fits, reviewable,
      anythingHidden: overflow > 0 || fitted.hiddenRows > 0 || !fits,
      bodyRows: Math.max(room, diffRoom)
    };
  }
  const detailCap = tier === "full" ? 4 : 2;
  let detailCount = Math.min(detailRows.length, detailRows.length > detailCap ? Math.max(1, detailCap - 1) : detailCap);
  if (isScript) {
    // The most script rows that fit (at least one), found by bisection: a script can run to thousands of rows.
    let low = Math.min(1, detailRows.length);
    let high = detailRows.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (paintFits(frame, body(initialShown, detailRows.slice(0, mid), detailHidden(mid)))) low = mid;
      else high = mid - 1;
    }
    detailCount = low;
  }
  const detail = detailRows.slice(0, detailCount);
  const detailOverflow = detailRows.length - detail.length;
  const detailHiddenLine = detailHidden(detail.length);
  // Start with the same capped preview used for tier selection, then shrink only
  // when the complete Text list cannot fit the physical viewport.
  let shownCount = initialShown.length;
  while (shownCount > 1 && !paintFits(frame, body(allLines.slice(0, shownCount), detail, detailHiddenLine))) shownCount -= 1;
  const shown = allLines.slice(0, shownCount);
  const painted = body(shown, detail, detailHiddenLine);
  const fits = paintFits(frame, painted);
  const mini = fits ? undefined : miniPlan();
  if (mini !== undefined) return mini;
  const overflow = input.takeover === true ? 0 : allLines.length - shown.length;
  return {
    tier, inner, bodyWidth, chrome: frame, body: painted, paintFits: fits,
    shown, overflow, detail, detailHiddenLine, hiddenChanged: 0, notPreviewed: 0,
    hidesChanges: false, reviewable, warningVisible: input.warning === undefined || fits,
    anythingHidden: overflow > 0 || detailOverflow > 0 || !fits || compactOn, bodyRows: room
  };
}

import { compactScriptDetail, scriptCardToggleRow } from "./approval-script-compact.js";

/**
 * The key line while lines of the request are still unread: the arrows cannot reach an approval yet, so it
 * names the key that shows those lines instead of `↑/↓ select`. `v` is a key only while `viewKey` says so.
 */
export function approvalReviewFooterHint(label: string, viewKey: boolean): { readonly full: string; readonly tight: string } {
  return {
    full: `${viewKey ? "v or ctrl-o" : "ctrl-o"} review hidden lines to approve · ⏎ ${label} · esc deny · typing goes to your next message · ctrl-c deny + stop the turn`,
    tight: `${viewKey ? "v" : "ctrl-o"} review to approve · ⏎ ${label} · esc deny · ctrl-c deny + stop`
  };
}

/** The `mini` tier's one line for everything it leaves out. */
function miniHiddenLine(count: number, viewKey: boolean): string {
  return `… +${count} more · ${viewKey ? "v" : "ctrl-o"} shows all`;
}

/** What the card says when no layout can show the request: approving stays locked until the window is larger. */
export const APPROVAL_TOO_SMALL_NOTICE = "window too small to show this request: make it larger, or press esc to deny";
const APPROVAL_TOO_SMALL_SHORT_NOTICE = "window too small · enlarge it, or esc to deny";

/**
 * The rows painted when even the `mini` tier (or one line of the full view) does not fit: the notice always,
 * then as much of the headline, the warning and the request as the terminal has room for.
 */
export function approvalTooSmallRows(input: {
  readonly columns: number;
  readonly rows: number;
  readonly headline: string;
  readonly warning?: string;
  readonly request: string;
}): readonly ApprovalPaintRow[] {
  const width = Math.max(1, Math.floor(input.columns || 1));
  const budget = approvalCardRowBudget(input.rows);
  const whole = wrapApprovalText(APPROVAL_TOO_SMALL_NOTICE, width);
  const notice = whole.length <= budget ? whole : wrapApprovalText(APPROVAL_TOO_SMALL_SHORT_NOTICE, width).slice(0, budget);
  let room = budget - notice.length;
  const take = (text: string | undefined, tone: ApprovalPaintRow["tone"]): ApprovalPaintRow[] => {
    if (text === undefined || room <= 0) return [];
    const lines = wrapApprovalText(text, width).slice(0, room);
    room -= lines.length;
    return lines.map((line) => ({ text: line, tone }));
  };
  // The warning first: it says the text on screen is not all there is.
  const warning = take(input.warning, "warning");
  const headline = take(input.headline, "label");
  const request = take(input.request, "main");
  return [...headline, ...warning, ...request, ...notice.map((text) => ({ text, tone: "warning" as const }))];
}

/** The full view's keys when the terminal is too short for {@link APPROVAL_FULL_VIEW_HINT}. */
export const APPROVAL_COMPACT_VIEW_HINT = "space page · ↑/↓ · q back";

/** The framed full view gives way to the frameless one when it would show fewer rows of the request than this. */
const APPROVAL_VIEW_MIN_ROWS = 3;

export interface ApprovalViewPage {
  /** The first row of the request on this page, and how many. */
  readonly start: number;
  readonly count: number;
  /** The Text nodes above the rows (headline, warnings, origin, position) and the key line below. */
  readonly head: readonly { readonly text: string; readonly tone: "headline" | "warning" | "label" }[];
  readonly hint: string;
  readonly framed: boolean;
  readonly inner: number;
  /** False when not even one row fits: nothing on this page counts as read. */
  readonly fits: boolean;
}

/** One page of the full view (`v`): as many rows of the request as fit under the card's own row budget. */
export function planApprovalView(input: {
  readonly columns: number;
  readonly rows: number;
  readonly body: readonly { readonly text: string }[];
  readonly bodyWidth: number;
  readonly top: number;
  readonly headline: string;
  readonly warnings: readonly string[];
  readonly origins: readonly string[];
  /** What the position counts: "the whole request". */
  readonly label: string;
  readonly hint: string;
}): ApprovalViewPage {
  const panelWidth = Math.max(1, Math.floor(input.columns || 1));
  const budget = approvalCardRowBudget(input.rows);
  const total = input.body.length;
  const fitsWidth = (text: string, width: number): boolean => wrapApprovalText(text, width).every((row) => approvalCellWidth(row) <= width);
  const pageOf = (count: number, framed: boolean): ApprovalViewPage => {
    const inner = framed ? Math.max(1, panelWidth - 6) : panelWidth;
    const start = Math.max(0, Math.min(input.top, total - count));
    const position = `lines ${start + 1}–${Math.min(total, start + count)} of ${total}`;
    const extras = [
      ...input.warnings.map((text) => ({ text, tone: "warning" as const })),
      ...input.origins.map((text) => ({ text, tone: "label" as const }))
    ];
    const head = framed
      ? [{ text: input.headline, tone: "headline" as const }, ...extras, { text: `${input.label} · ${position}`, tone: "label" as const }]
      : [{ text: `${position} · ${input.headline}`, tone: "headline" as const }, ...extras];
    const hint = framed ? input.hint : APPROVAL_COMPACT_VIEW_HINT;
    const chrome = [...head.map((line) => line.text), hint];
    const body = input.body.slice(start, start + count);
    const fits = count > 0 && panelWidth >= 7
      && (framed ? 2 : 0) + chrome.reduce((sum, text) => sum + wrappedRows(text, inner), 0)
        + body.reduce((sum, row) => sum + wrappedRows(row.text || " ", input.bodyWidth), 0) <= budget
      && chrome.every((text) => fitsWidth(text, inner))
      && body.every((row) => fitsWidth(row.text || " ", input.bodyWidth));
    return { start, count, head, hint, framed, inner, fits };
  };
  const longest = (framed: boolean): ApprovalViewPage | undefined => {
    for (let count = Math.min(total, budget); count > 0; count -= 1) {
      const page = pageOf(count, framed);
      if (page.fits) return page;
    }
    return undefined;
  };
  const framed = longest(true);
  if (framed !== undefined && framed.count >= Math.min(total, APPROVAL_VIEW_MIN_ROWS)) return framed;
  const compact = longest(false);
  if (compact !== undefined && compact.count > (framed?.count ?? 0)) return compact;
  return framed ?? { ...pageOf(1, false), count: 0, fits: false };
}

/** The `mini` tier's key line. */
export function approvalMiniFooterHint(label: string, input: { readonly typed: boolean; readonly locked: boolean; readonly viewKey: boolean }): string {
  return input.typed ? `↑/↓ hands the keys back`
    : input.locked ? `${input.viewKey ? "v" : "ctrl-o"} review to approve · ⏎ ${label}`
      : `↑/↓ select · ⏎ ${label}`;
}
