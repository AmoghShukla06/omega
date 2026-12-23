import { Box, Text, useInput, useStdout, type Key } from "ink";
import { useMemo, useRef, useState } from "react";
import type { TuiModelOption, WithTheme } from "../types.js";
import { modelRowsForVendor, modelsForVendor, isCustomModelEntry } from "../model-catalog.js";
import { parseMouseEvent } from "../mouse.js";
import { asConsentKey, PASTE_STALE_MS } from "../terminal-input-guard.js";
import { carriesPasteMarker } from "../terminal-input.js";
import { consentShortcutsArmed } from "../consent-gesture.js";
import { filterChunkText } from "./SessionPicker.js";
import { assessModelSwitchCost, type ModelSwitchCostAssessment } from "../model-switch-action.js";
import type { ModelRateTable, UsageVolume } from "../../model-cost.js";

import { textRowCount } from "../live-viewport.js";
import { modelPickerDetail, modelPickerRowBudget, modelPickerWindow } from "./model-picker-window.js";

interface PickerKey {
  readonly upArrow?: boolean;
  readonly downArrow?: boolean;
  readonly return?: boolean;
  readonly escape?: boolean;
  /** Ink reports Ctrl-C as `c` + ctrl: it cancels, and no other chord is a picker key. */
  readonly ctrl?: boolean;
  readonly meta?: boolean;
}

export type PickerAction =
  | { readonly kind: "select"; readonly index: number }
  | { readonly kind: "move"; readonly delta: -1 | 1 }
  | { readonly kind: "cancel" }
  | { readonly kind: "noop" };

/**
 * Pure key dispatch for the model picker — exported for deterministic testing of
 * the keystroke matrix without a fake stdin. Digits 1-9 name the n-th row (the model picker only highlights it);
 * Enter selects the highlighted row; arrows (and vim `j`/`k`) move within bounds; Esc cancels.
 * (`j`/`k` are safe here: the model and session pickers read typed text as their filter, see
 * {@link pickerFilterText}, before this machine ever sees it.)
 */
export function modelPickerAction(ch: string, key: PickerKey, sel: number, count: number): PickerAction {
  if (key.escape || (key.ctrl === true && ch === "c")) {
    return { kind: "cancel" };
  }
  if (key.ctrl === true || key.meta === true) {
    return { kind: "noop" };
  }

  // One digit key only: a pasted or fast-typed chunk that starts with a digit (`9f3c…`) is text.
  const digit = /^[1-9]$/u.test(ch) ? Number(ch) : 0;
  if (digit >= 1 && digit <= Math.min(count, 9)) {
    return { kind: "select", index: digit - 1 };
  }

  if (key.return) {
    return count > 0 ? { kind: "select", index: sel } : { kind: "noop" };
  }

  if ((key.upArrow || ch === "k") && sel > 0) {
    return { kind: "move", delta: -1 };
  }

  if ((key.downArrow || ch === "j") && sel < count - 1) {
    return { kind: "move", delta: 1 };
  }

  return { kind: "noop" };
}

export type ExpensiveConfirmAction = "accept" | "cheaper" | "cancel" | "noop";

/** Pure key dispatch for the one-key actions on the expensive-model confirmation card. */
export function expensiveConfirmAction(
  ch: string,
  key: PickerKey,
  armed: boolean,
  hasCheaper: boolean
): ExpensiveConfirmAction {
  if (key.escape === true) { return "cancel"; }
  if (key.ctrl === true && ch === "c") { return "cancel"; }
  if (key.ctrl === true || key.meta === true) { return "noop"; }
  // Enter picked the row that opened this card; a held or doubled Enter must not also accept it.
  if (key.return === true) { return armed ? "accept" : "noop"; }
  if (ch === "n" || ch === "N") { return "cancel"; }
  if (armed && (ch === "y" || ch === "Y")) { return "accept"; }
  if (armed && hasCheaper && (ch === "c" || ch === "C")) { return "cheaper"; }
  return "noop";
}

/**
 * The text an input chunk adds to the model picker's filter, or `undefined` when it adds none (pure).
 *
 * The picker opens over the composer, sometimes unasked (a mistyped `/model` name), so what a person types
 * next is usually text. It used to act key by key: a digit chose a provider and then a model, and `a` turned
 * on automatic model choice. Typed or pasted text now only narrows the list. `filter` is the open filter,
 * `undefined` for none: then `/` opens an empty one, and a lone digit stays a row number.
 */
export function pickerFilterText(
  chunk: string,
  key: PickerKey & { readonly tab?: boolean; readonly backspace?: boolean; readonly delete?: boolean },
  filter: string | undefined
): string | undefined {
  if (key.ctrl || key.meta || key.return || key.escape || key.tab || key.backspace || key.delete || key.upArrow || key.downArrow) {
    return undefined;
  }
  // A copied line often ends in a line break; the filter is one line.
  const text = filterChunkText(chunk.replace(/(?<=.)[\r\n]+$/u, ""));
  if (text === undefined || filter !== undefined) return text;
  return /^[1-9]$/u.test(text) ? undefined : text.replace(/^\//u, "");
}

/** Whether a provider's own name (label or id) contains the filter text. */
function providerNameMatches(row: TuiModelOption, needle: string): boolean {
  return row.label.toLowerCase().includes(needle) || row.vendor.toLowerCase().includes(needle);
}

/**
 * The rows a provider-list filter keeps: a case-insensitive match on the label, the id, the default model, or
 * one of the model ids `modelIds` lists for the row. No filter = every row.
 */
export function filterProviderRows(
  rows: readonly TuiModelOption[],
  filter: string | undefined,
  modelIds: (row: TuiModelOption) => readonly string[] = () => []
): readonly TuiModelOption[] {
  const needle = (filter ?? "").trim().toLowerCase();
  if (needle.length === 0) return rows;
  return rows.filter((row) => providerNameMatches(row, needle) || row.defaultModel.toLowerCase().includes(needle)
    || modelIds(row).some((id) => id.toLowerCase().includes(needle)));
}

/**
 * the rows a model-list filter keeps: a case-insensitive substring match on the model id.
 * The custom-id row always stays, so an id the catalog lacks can still be typed. No filter = every row.
 */
export function filterModelRows<T extends { readonly id: string; readonly custom?: boolean }>(rows: readonly T[], filter: string | undefined): readonly T[] {
  const needle = (filter ?? "").trim().toLowerCase();
  if (needle.length === 0) return rows;
  return rows.filter((row) => row.custom === true || row.id.toLowerCase().includes(needle));
}

export interface ModelPickerRowProps extends WithTheme {
  readonly option: TuiModelOption;
  readonly index: number;
  readonly active: boolean;
  /** Show the 1-9 quick-pick prefix (off inside the wizard's denser layout). */
  readonly showNumber?: boolean;
  /** Tag this row as the recommended default (the best already-configured provider). */
  readonly recommended?: boolean;
  /** A windowed picker gives each entry exactly one terminal row. */
  readonly singleLine?: boolean;
}

/**
 * One presentational row of the model list. Exported so the onboarding wizard can
 * render the same visual without mounting a second `useInput` owner. `●` = a
 * configured vendor with its default model (+ via), `○` = needs a credential.
 */
export function ModelPickerRow({ theme, option, index, active, showNumber = true, recommended = false, singleLine = false }: ModelPickerRowProps) {
  // A keyless LOCAL vendor (via "local") needs no credential — it is selectable but its server may not
  // be running, so it reads as a hollow marker with a "no key needed · needs the server running" hint
  // rather than the "needs KEY" warning shown for unconfigured cloud vendors. Once the TUI has asked the
  // server (TUI-B06), the row says what it found: "running · 2 models" or "not running: start it with …".
  const isLocal = !option.configured && option.via === "local";
  const marker = option.configured ? "●" : "○";
  const markerColor = option.configured ? theme.success : isLocal ? theme.muted : theme.dim;
  const detail = modelPickerDetail(option);
  const detailColor = option.configured ? theme.muted : isLocal ? theme.muted : theme.warn;
  const pointer = active ? "▸ " : "  ";
  const num = showNumber ? `${index + 1}. ` : "";

  return (
    <Text wrap={singleLine ? "truncate-end" : "wrap"}>
      <Text color={active ? theme.accentBright : theme.dim}>{pointer}</Text>
      <Text color={markerColor}>{`${marker} `}</Text>
      <Text color={active ? theme.accentBright : theme.text} bold={active} inverse={active}>{`${num}${option.label}`}</Text>
      <Text color={detailColor}>{`  ${detail}`}</Text>
      {recommended ? <Text color={theme.accent}>{"  ★ recommended"}</Text> : null}
    </Text>
  );
}

export interface ModelPickerProps extends WithTheme {
  readonly options: readonly TuiModelOption[];
  /** Total card rows; omitted derives the budget from the terminal height. */
  readonly maxRows?: number;
  readonly currentVendor?: string;
  readonly currentModel?: string;
  readonly onSelect: (vendor: string) => void;
  /**
   * When provided, the picker is TWO-LEVEL: Enter on a vendor opens its model list; Enter on a model
   * calls this with (vendor, modelId). Without it, the picker stays single-level (Enter → onSelect).
   */
  readonly onSelectModel?: (vendor: string, modelId: string) => void;
  /**
   * When provided, the picker shows a final "+ connect another provider" row (Hermes-style): selecting it opens
   * the login menu, so a user can add a provider (or, with none configured, connect a first one) without leaving chat.
   */
  readonly onLogin?: () => void;
  readonly autoModel?: boolean;
  /**
   * When provided, the list ends with an "automatic model choice" row that turns the mode on or off. It is a
   * row and not a letter: choosing the model for every later turn must not be one stray key away.
   */
  readonly onSelectAuto?: () => void;
  /**
   * When provided, the vendor list shows a "↻ refresh model list" row (before the login row): selecting it
   * calls this, the picker stays open and says "refreshing…", and the one-line outcome it resolves to is shown
   * under the list. The model lists read the refreshed catalog when they next render.
   */
  readonly onRefresh?: () => Promise<string>;
  readonly onCancel?: () => void;
  /**
   * F31 — Enter (or a click / quick-pick) on the model that is ALREADY current. The list opens with its
   * highlight there, so this is what a confirm-on-open means: keep it. It never reaches `onSelectModel`
   * (a rebind is not free and the switch path saves the choice for the project) and never opens the
   * expensive-pick confirm. Absent → the picker just closes via `onCancel`.
   */
  readonly onKeep?: (vendor: string, modelId: string) => void;
  /**
   * W3-10 — the operator's OWN metered token volume (last-7-day slice). When provided, each model row
   * shows a projected `≈ $/day` and an expensive pick asks to confirm with a did-you-mean cheaper
   * model. Absent → the picker behaves exactly as before (no cost column, no confirm) — we never quote
   * list prices, only your meter.
   */
  readonly usageVolume?: UsageVolume;
  /** Injectable rate table (defaults to the cli mirror of the billing table); for tests + the ratified table. */
  readonly modelRates?: ModelRateTable;
  /** Environment used to resolve managed model policy (injectable for tests). */
  readonly env?: NodeJS.ProcessEnv;
}

/** Level-2 confirm state for an expensive model pick (W3-10). */
interface ExpensiveConfirm {
  readonly modelId: string;
  readonly assessment: ModelSwitchCostAssessment;
}

/** Where the picker is: which list, which row, and what is typed. */
interface PickerPosition {
  /** The highlighted vendor row; -1 while a filter matches no provider, so Enter after typed text chooses nothing. */
  readonly sel: number;
  /** The provider whose model list is open (level 2). */
  readonly vendorForModels?: TuiModelOption | undefined;
  /** The highlighted model row; -1 while a filter matches no model, though the custom-id row stays listed. */
  readonly modelSel: number;
  /** The text narrowing the list on screen; undefined = not filtering. */
  readonly modelFilter?: string | undefined;
  readonly confirm?: ExpensiveConfirm | undefined;
}

/**
 * A bordered, arrow-navigable model picker. Single-level (vendor → onSelect) by default; TWO-LEVEL when
 * `onSelectModel` is given — vendor list → that vendor's model list (M1). Typed or pasted text filters the
 * list on screen. 1-9 only moves the highlight, in both lists: a message can start with a digit, and choosing a
 * row opens a provider, turns a mode on or is saved for the project. Enter advances/selects, Esc clears the filter, then backs out / cancels. One
 * `useInput` owner across both levels (no competing handlers).
 */
export function ModelPicker({ theme, options, currentVendor, currentModel, autoModel, onSelect, onSelectModel, onSelectAuto, onLogin, onRefresh, onCancel, onKeep, usageVolume, modelRates, env, maxRows }: ModelPickerProps) {
  const { stdout } = useStdout();
  const budget = maxRows ?? modelPickerRowBudget(stdout?.rows);
  const initial = Math.max(0, options.findIndex((o) => o.vendor === currentVendor));
  // F31 — whether `vendor`'s row `modelId` is the model this session runs now: the `● current` row, the
  // row its list opens on, and the row whose Enter is a keep. When `currentVendor` names none of the
  // listed vendors (a controller that reports only a provider id), the model id alone decides.
  const currentVendorKnown = currentVendor !== undefined && options.some((o) => o.vendor === currentVendor);
  const isCurrentModel = (vendor: string, modelId: string): boolean =>
    currentModel !== undefined && modelId === currentModel && (!currentVendorKnown || vendor === currentVendor);
  // Keys read and write the position through `positionRef`, never through the render they were created in: keys
  // typed faster than the screen redraws (`add`, or a name and its Enter) used to act on the list before them.
  const [position, setRenderedPosition] = useState<PickerPosition>({ sel: initial, modelSel: 0 });
  const positionRef = useRef(position);
  const setPosition = (change: Partial<PickerPosition>): void => {
    positionRef.current = { ...positionRef.current, ...change };
    setRenderedPosition(positionRef.current);
  };
  const { sel, vendorForModels, modelSel, modelFilter, confirm } = position;
  // The refresh row's state: undefined until used, then "refreshing…" and the outcome's first line.
  const [refreshNote, setRefreshNote] = useState<string | undefined>(undefined);
  const [refreshing, setRefreshing] = useState(false);
  // Digits typed as row numbers: they join the filter when more text follows (`3` then `.5`, `2` then ` tests fail`).
  const heldDigits = useRef("");
  // When a bracketed paste is under way, the time of its last event: a paste never presses a key.
  const pasteEventAt = useRef<number | undefined>(undefined);
  /** When the expensive-pick confirm appeared: its keys wait for it to settle. */
  const confirmShownAt = useRef(0);
  // The ids each connected provider lists, read once per picker and refresh, and only when a filter asks.
  const listedModels = useMemo(() => new Map<string, readonly string[]>(), [options, refreshNote]);
  const listedModelIds = (row: TuiModelOption): readonly string[] => {
    if (!row.configured || onSelectModel === undefined) return [];
    const ids = listedModels.get(row.vendor) ?? modelsForVendor(row.vendor, row.defaultModel, row.authMode).filter((id) => !isCustomModelEntry(id));
    listedModels.set(row.vendor, ids);
    return ids;
  };
  // Catalog and pricing reads are synchronous and can be large (OpenRouter alone has hundreds of
  // rows). Keep them stable across keyboard/render churn so multiple concurrent TUI windows do not
  // repeatedly reload the registry while a picker is open.
  const catalogRows = useMemo(() => new Map<TuiModelOption, ReturnType<typeof modelRowsForVendor>>(), [usageVolume, modelRates, env, refreshNote]);
  const catalogRowsOf = (vendor: TuiModelOption): ReturnType<typeof modelRowsForVendor> => {
    const rows = catalogRows.get(vendor) ?? modelRowsForVendor(vendor.vendor, vendor.defaultModel, usageVolume, modelRates, vendor.authMode, env);
    catalogRows.set(vendor, rows);
    return rows;
  };
  /** The vendor rows a position shows, and the rows pinned after them: refresh, login, automatic choice. */
  const vendorListAt = (at: PickerPosition) => {
    const rows = filterProviderRows(options, at.vendorForModels === undefined ? at.modelFilter : undefined, listedModelIds);
    const refreshIndex = onRefresh !== undefined ? rows.length : -1;
    const loginIndex = onLogin !== undefined ? rows.length + (onRefresh !== undefined ? 1 : 0) : -1;
    const pinned = (onRefresh !== undefined ? 1 : 0) + (onLogin !== undefined ? 1 : 0);
    const autoIndex = onSelectAuto !== undefined ? rows.length + pinned : -1;
    return { rows, refreshIndex, loginIndex, autoIndex, count: rows.length + pinned + (onSelectAuto !== undefined ? 1 : 0) };
  };
  /** The model rows a position shows (none at the vendor list). */
  const modelListAt = (at: PickerPosition) =>
    at.vendorForModels === undefined ? [] : filterModelRows(catalogRowsOf(at.vendorForModels), at.modelFilter);
  const { rows: providerRows, refreshIndex, loginIndex, autoIndex, count: level1Count } = vendorListAt(position);
  const providerFilter = vendorForModels === undefined ? modelFilter : undefined;
  const allModelRows = vendorForModels === undefined ? [] : catalogRowsOf(vendorForModels);
  const modelRows = modelListAt(position);
  const catalogCount = allModelRows.filter((r) => !r.custom).length;
  const shownCount = modelRows.filter((r) => !r.custom).length;
  const models = modelRows.map((r) => r.id);
  const anyProvisional = modelRows.some((r) => r.cost?.provisional === true);
  // Borders (2), heading (1), gaps (2), keys (1), plus pinned login / cost note.
  const width = Math.max(1, (stdout?.columns ?? 80) - 4); // borders and horizontal padding
  const vendorRows = providerRows.reduce((sum, option, i) =>
    sum + textRowCount(`  ${option.configured ? "●" : "○"} ${i + 1}. ${option.label}  ${modelPickerDetail(option)}`, width), 0);
  const naturalModelRows = modelRows.reduce((sum, row, i) => sum + textRowCount(
    `    ${i + 1}. ${row.id}${row.cost ? `  ${row.cost.label}` : ""}${modelRowNote(row, usageVolume !== undefined)}${vendorForModels && isCurrentModel(vendorForModels.vendor, row.id) ? "  ● current" : ""}`, width), 0);
  const vendors = modelPickerWindow(providerRows.length, Math.min(sel, Math.max(0, providerRows.length - 1)), budget, 6 + (onLogin ? 1 : 0) + (onRefresh ? 1 : 0) + (onSelectAuto ? 1 : 0) + (refreshNote !== undefined ? 1 : 0), vendorRows);
  const modelWindow = modelPickerWindow(models.length, modelSel, budget, 6 + (anyProvisional ? 1 : 0), naturalModelRows);

  /**
   * Open `picked`'s model list with the highlight on the current model (F31), so Enter-on-open keeps it.
   * Another vendor's list, or a current model the list does not carry, opens on row 1 as before. When the
   * provider was found by a model name, the list opens filtered to that name.
   */
  function openVendor(picked: TuiModelOption): void {
    const rows = catalogRowsOf(picked);
    const needle = (positionRef.current.modelFilter ?? "").trim().toLowerCase();
    const byModel = needle.length > 0 && !providerNameMatches(picked, needle) && filterModelRows(rows, needle).some((row) => !row.custom);
    heldDigits.current = "";
    setPosition({
      vendorForModels: picked,
      modelFilter: byModel ? needle : undefined,
      modelSel: byModel ? 0 : Math.max(0, rows.findIndex((row) => isCurrentModel(picked.vendor, row.id))),
      confirm: undefined
    });
  }

  /** Enter or a click on a row of the vendor list. No row (-1) is nothing. */
  function openRow(index: number): void {
    const list = vendorListAt(positionRef.current);
    if (index < 0) return;
    if (index === list.loginIndex) { onLogin?.(); return; }
    if (index === list.refreshIndex) { runRefresh(); return; }
    if (index === list.autoIndex) { onSelectAuto?.(); return; }
    const picked = list.rows[index];
    if (picked === undefined) return;
    // A provider that waits for the person's answer has no model list yet: the caller says how to answer.
    if (onSelectModel !== undefined && picked.waiting !== true) { openVendor(picked); } else { onSelect(picked.vendor); }
  }

  /** Enter or a click on a row of the open model list. */
  function openModel(index: number): void {
    const at = positionRef.current;
    const picked = modelListAt(at)[index];
    if (at.vendorForModels !== undefined && picked !== undefined) { pickModel(at.vendorForModels, picked.id); }
  }

  /** Move the highlight of the list on screen by one row, inside its bounds. */
  function moveHighlight(delta: -1 | 1): void {
    const at = positionRef.current;
    if (at.vendorForModels !== undefined) {
      setPosition({ modelSel: Math.min(Math.max(0, at.modelSel + delta), modelListAt(at).length - 1) });
    } else {
      setPosition({ sel: Math.min(Math.max(0, at.sel + delta), vendorListAt(at).count - 1) });
    }
  }

  /** Set the filter of the list on screen, and put the highlight on its first match: with none, Enter takes no row. */
  function filterTo(modelFilter: string | undefined): void {
    heldDigits.current = "";
    if (positionRef.current.vendorForModels !== undefined) {
      setPosition({ modelFilter, modelSel: modelListAt({ ...positionRef.current, modelFilter }).findIndex((row) => !row.custom) });
      return;
    }
    setPosition({ modelFilter, sel: filterProviderRows(options, modelFilter, listedModelIds).length > 0 ? 0 : -1 });
  }

  /** Run the refresh row: one refresh at a time, the picker stays open and shows the outcome's first line. */
  function runRefresh(): void {
    if (onRefresh === undefined || refreshing) { return; }
    setRefreshing(true);
    setRefreshNote("refreshing the model list…");
    void onRefresh()
      .then((text) => { setRefreshNote(text.split("\n")[0] ?? text); })
      .catch(() => { setRefreshNote("model list refresh failed: kept the previous list."); })
      .finally(() => { setRefreshing(false); });
  }

  /**
   * Route a level-2 pick: the CURRENT model is a keep (F31 — never a switch, never a cost confirm); an
   * expensive model opens the confirm; everything else switches immediately.
   */
  function pickModel(option: TuiModelOption, modelId: string): void {
    const vendor = option.vendor;
    const catalog = catalogRowsOf(option);
    const policyBlocked = catalog.find((row) => row.id === modelId)?.managedPolicyReason;
    if (policyBlocked !== undefined) return;
    if (isCurrentModel(vendor, modelId)) {
      if (onKeep !== undefined) { onKeep(vendor, modelId); } else { onCancel?.(); }
      return;
    }
    if (isCustomModelEntry(modelId)) { onSelectModel?.(vendor, modelId); return; }
    const assessment = assessModelSwitchCost({
      targetModelId: modelId,
      currentModelId: currentModel,
      volume: usageVolume,
      // The whole catalog, not just the rows an active `/` filter shows, so the cheaper suggestion
      // can name a model the filter hides.
      candidates: catalog.map((r) => r.id).filter((m) => !isCustomModelEntry(m)),
      rates: modelRates
    });
    if (assessment.expensive) {
      confirmShownAt.current = Date.now();
      setPosition({ confirm: { modelId, assessment } });
      return;
    }
    onSelectModel?.(vendor, modelId);
  }

  // Ink re-subscribes useInput in a passive effect, so a key that lands right after a render (text typed just
  // after `/` opened the filter, on a loaded machine) reached the previous render's handler: `2.5-pro` typed
  // into a filter that had just opened quick-picked row 2. The subscribed handler calls this render's.
  const handleKey = useRef<(ch: string, key: Key, pasting: boolean) => void>(() => undefined);
  useInput((ch, key) => {
    // Text between bracketed-paste markers is pasted, never keys: an Enter inside it chooses nothing. A paste
    // whose end marker never arrives is over after PASTE_STALE_MS, as in the session picker.
    const at = Date.now();
    const pasting = carriesPasteMarker(ch) || (pasteEventAt.current !== undefined && at - pasteEventAt.current <= PASTE_STALE_MS);
    pasteEventAt.current = pasting && !/\[201~/u.test(ch) ? at : undefined;
    if (pasting && key.return) return;
    handleKey.current(ch, key, pasting);
  });
  handleKey.current = (ch, key, pasting) => {
    const { sel, vendorForModels, modelSel, modelFilter, confirm } = positionRef.current;
    // Ctrl-C leaves the picker from ANY level — including the expensive-pick confirm, where a bare
    // `c` means "take the cheaper model" and Ctrl-C (Ink: `c` + ctrl) used to do exactly that.
    if (key.ctrl && ch === "c") { onCancel?.(); return; }
    // W4-03 — mouse: the wheel moves the highlight at the ACTIVE level (vendor list or model list),
    // a left-click opens the highlighted row exactly as Enter would. Handled FIRST so the raw SGR
    // sequence never leaks into the key machine below. The expensive-pick confirm stays keyboard-only.
    const mouse = parseMouseEvent(ch);
    if (mouse !== undefined) {
      if (confirm !== undefined) { return; }
      if (mouse.kind === "wheel-up" || mouse.kind === "wheel-down") {
        moveHighlight(mouse.kind === "wheel-down" ? 1 : -1);
      } else if (mouse.kind === "click" && mouse.button === "left") {
        if (vendorForModels !== undefined) { openModel(modelSel); } else { openRow(sel); }
      }
      return;
    }
    if (confirm !== undefined && vendorForModels !== undefined) {
      if (pasting) return; // pasted text answers nothing
      // Expensive-pick confirm: Enter is explicit; one-key shortcuts wait for the card to settle so a
      // key that arrived with the picker cannot switch models accidentally.
      const armed = consentShortcutsArmed({
        shownMs: Date.now() - confirmShownAt.current,
        strayText: false,
        arrivalBarrier: false
      });
      const action = expensiveConfirmAction(ch, asConsentKey(key), armed, confirm.assessment.cheaper !== undefined);
      if (action === "cancel") { setPosition({ confirm: undefined }); return; }
      if (action === "accept") {
        onSelectModel?.(vendorForModels.vendor, confirm.modelId);
        setPosition({ confirm: undefined });
        return;
      }
      if (action === "cheaper" && confirm.assessment.cheaper !== undefined) {
        onSelectModel?.(vendorForModels.vendor, confirm.assessment.cheaper.modelId);
        setPosition({ confirm: undefined });
      }
      return;
    }
    // Typed or pasted text narrows the list on screen, at both levels. Esc clears the filter; a second Esc
    // backs out. Arrows and Enter drive the list as without a filter.
    const typed = pickerFilterText(ch, key, pasting ? (modelFilter ?? "") : modelFilter);
    if (typed !== undefined) {
      filterTo((modelFilter ?? heldDigits.current) + typed);
      return;
    }
    if (modelFilter !== undefined) {
      if (key.escape) { filterTo(undefined); return; }
      if (key.ctrl && ch.toLowerCase() === "u") { filterTo(""); return; }
      if (key.backspace || key.delete) { filterTo(modelFilter.slice(0, -1)); return; }
    }
    const action = vendorForModels !== undefined
      ? modelPickerAction(ch, key, modelSel, modelListAt(positionRef.current).length)
      : modelPickerAction(ch, key, sel, vendorListAt(positionRef.current).count);
    // A digit only moves the highlight, as in the setup wizard, and is kept even when it names no row: "42 tests
    // fail" must not open a provider, turn automatic choice on or save a model, and it filters as it was typed.
    if (/^[1-9]$/u.test(ch) && !key.ctrl && !key.meta) {
      heldDigits.current += ch;
      if (action.kind === "select") setPosition(vendorForModels !== undefined ? { modelSel: action.index } : { sel: action.index });
      return;
    }
    heldDigits.current = "";
    if (vendorForModels !== undefined) {
      // Level 2 — model list for the chosen vendor.
      if (action.kind === "select") {
        openModel(action.index);
      } else if (action.kind === "move") {
        moveHighlight(action.delta);
      } else if (action.kind === "cancel") {
        setPosition({ vendorForModels: undefined }); // back to the vendor list
      }
      return;
    }
    // Level 1 — provider list (+ optional trailing refresh, login and automatic-choice rows).
    if (action.kind === "select") {
      openRow(action.index);
    } else if (action.kind === "move") {
      moveHighlight(action.delta);
    } else if (action.kind === "cancel") {
      onCancel?.();
    }
  };

  if (vendorForModels !== undefined && confirm !== undefined) {
    // W3-10 — expensive-pick confirm: quote the operator's own projected $/day + a cheaper option.
    const hasCheaper = confirm.assessment.cheaper !== undefined;
    return (
      <Box borderStyle="round" borderColor={theme.warn} backgroundColor={theme.panel} flexDirection="column" paddingX={1}>
        <Text bold color={theme.warn}>{"confirm model switch"}</Text>
        <Box marginTop={1}>
          <Text color={theme.text}>{confirm.assessment.prompt ?? `switch to ${confirm.modelId}?`}</Text>
        </Box>
        {confirm.assessment.suggestion !== undefined ? (
          <Text color={theme.muted}>{confirm.assessment.suggestion}</Text>
        ) : null}
        <Box marginTop={1}>
          <Text color={theme.dim}>{`enter/y switch anyway${hasCheaper ? " · c use cheaper" : ""} · esc/n cancel`}</Text>
        </Box>
      </Box>
    );
  }

  if (vendorForModels !== undefined) {
    return (
      <Box borderStyle="round" borderColor={theme.glow} backgroundColor={theme.panel} flexDirection="column" paddingX={1}>
        <Text bold color={theme.accent} wrap={modelWindow.windowed ? "truncate-end" : "wrap"}>
          {modelFilter !== undefined
            ? `${vendorForModels.label} — pick a model · showing ${shownCount} of ${catalogCount}`
            : `${vendorForModels.label} — pick a model · ${catalogCount} ${catalogCount === 1 ? "model" : "models"}`}
        </Text>
        <Box flexDirection="column" marginTop={1}>
          {modelRows.slice(modelWindow.start, modelWindow.start + modelWindow.count).map((row, offset) => {
            const i = modelWindow.start + offset;
            const active = modelSel === i;
            const isCurrent = isCurrentModel(vendorForModels.vendor, row.id);
            return (
              <Text key={row.id} wrap={modelWindow.windowed ? "truncate-end" : "wrap"}>
                <Text color={active ? theme.accentBright : theme.dim}>{active ? "▸ " : "  "}</Text>
                {/* S23: reserve the 2-cell marker gutter that level-1 rows use for ●/○, so the number/label column
                    stays at the same x across both picker levels (no left lurch when entering the model list). */}
                <Text>{"  "}</Text>
                <Text color={active ? theme.accentBright : row.custom ? theme.muted : theme.text} bold={active} inverse={active}>
                  {`${i + 1}. ${row.id}`}
                </Text>
                {row.cost !== undefined ? <Text color={theme.muted}>{`  ${row.cost.label}`}</Text> : null}
                {row.isNew === true ? <Text color={theme.accent}>{"  new"}</Text> : null}
                {row.priceUnknown === true && (row.isNew === true || usageVolume !== undefined) ? <Text color={theme.dim}>{"  price unknown"}</Text> : null}
                {row.managedPolicyReason !== undefined ? <Text color={theme.warn}>{`  blocked: ${row.managedPolicyReason}`}</Text> : null}
                {isCurrent ? <Text color={theme.success}>{"  ● current"}</Text> : null}
              </Text>
            );
          })}
        </Box>
        <Box marginTop={1} flexDirection="column">
          {modelFilter !== undefined ? (
            <Text color={theme.dim}>{`filter: ${modelFilter}▏ · ${modelSel < 0 ? "no model matches · ↑/↓ select" : "↑/↓ select · enter use"} · esc clear filter`}</Text>
          ) : (
            <Text color={theme.dim}>{"↑/↓ or 1-9 select · type to filter · enter use · esc back"}</Text>
          )}
          {anyProvisional ? (
            <Text color={theme.dim}>{"≈ = projected at your last-7-day volume · provisional rates"}</Text>
          ) : null}
        </Box>
      </Box>
    );
  }

  const activeBadge = currentModel !== undefined && currentModel.length > 0 ? ` · active: ${currentModel}` : "";
  return (
    <Box borderStyle="round" borderColor={theme.glow} backgroundColor={theme.panel} flexDirection="column" paddingX={1}>
      <Text bold color={theme.accent} wrap="truncate-end">
        {providerFilter !== undefined
          ? `select model${activeBadge} · showing ${providerRows.length} of ${options.length} providers`
          : vendors.windowed
            ? `select model${activeBadge} · ${vendors.start + 1}–${vendors.start + vendors.count} of ${providerRows.length} providers`
            : `select model${activeBadge}`}
      </Text>
      <Box flexDirection="column" marginTop={1}>
        {providerRows.length === 0 ? (
          <Text color={theme.muted}>{options.length > 0 ? "no provider matches — backspace or esc" : "no models available"}</Text>
        ) : (
          providerRows.slice(vendors.start, vendors.start + vendors.count).map((option, offset) => (
            <ModelPickerRow key={option.vendor} theme={theme} option={option} index={vendors.start + offset} active={sel === vendors.start + offset} singleLine={vendors.windowed} />
          ))
        )}
        {onRefresh !== undefined ? (
          <Text key="__refresh__" wrap={vendors.windowed ? "truncate-end" : "wrap"}>
            <Text color={sel === refreshIndex ? theme.accentBright : theme.dim}>{sel === refreshIndex ? "▸ " : "  "}</Text>
            <Text color={sel === refreshIndex ? theme.accentBright : theme.accent} bold={sel === refreshIndex} inverse={sel === refreshIndex}>
              {`${refreshIndex + 1}. ↻ refresh model list`}
            </Text>
          </Text>
        ) : null}
        {onLogin !== undefined ? (
          <Text key="__login__" wrap={vendors.windowed ? "truncate-end" : "wrap"}>
            <Text color={sel === loginIndex ? theme.accentBright : theme.dim}>{sel === loginIndex ? "▸ " : "  "}</Text>
            <Text color={sel === loginIndex ? theme.accentBright : theme.success} bold={sel === loginIndex} inverse={sel === loginIndex}>
              {/* Keep the login row in the same one-based sequence as providers and refresh. ASCII + renders
                  consistently in terminals whose fonts lack the fullwidth plus glyph. */}
              {`${loginIndex + 1}. + ${connectProviderRowLabel(options)}`}
            </Text>
          </Text>
        ) : null}
        {onSelectAuto !== undefined ? (
          <Text key="__auto__" wrap={vendors.windowed ? "truncate-end" : "wrap"}>
            <Text color={sel === autoIndex ? theme.accentBright : theme.dim}>{sel === autoIndex ? "▸ " : "  "}</Text>
            <Text color={sel === autoIndex ? theme.accentBright : autoModel === true ? theme.accent : theme.muted} bold={sel === autoIndex} inverse={sel === autoIndex}>
              {`${autoIndex + 1}. automatic model choice: ${autoModel === true ? "ON" : "off"}`}
            </Text>
            <Text color={theme.muted}>{autoModel === true ? "  Omega picks each turn's model · enter turns it off" : "  enter lets Omega pick each turn's model"}</Text>
          </Text>
        ) : null}
      </Box>
      {refreshNote !== undefined ? (
        <Text color={refreshing ? theme.muted : theme.text} wrap="truncate-end">{refreshNote}</Text>
      ) : null}
      <Box marginTop={1}>
        {/* S24: with no rows at all, don't advertise nav actions that do nothing — only Esc is live. */}
        <Text color={theme.dim}>{level1Count === 0
          ? "esc cancel"
          : providerFilter !== undefined
            ? `filter: ${providerFilter}▏ · ↑/↓ select · enter use · ctrl-u empty · esc clear filter`
            : `↑/↓ or 1-9 select · enter ${onSelectModel !== undefined ? "▶ models" : "switch"} · type to filter · esc cancel`}</Text>
      </Box>
    </Box>
  );
}

/**
 * The picker's last row, which opens the login menu: "connect another provider" once one is connected,
 * "connect a provider" while none is (the offline `echo` row is always available and does not count).
 */
export function connectProviderRowLabel(options: readonly TuiModelOption[]): string {
  return options.some((option) => option.configured && option.vendor !== "echo") ? "connect another provider" : "connect a provider";
}

/**
 * The marks after a model row's id, as the row renders them: "new" for a model a refresh added recently, and
 * "price unknown" when no rate is known and a price would otherwise be expected (a new row, or any row while
 * costs are shown). Never a guessed figure.
 */
export function modelRowNote(row: { readonly isNew?: boolean; readonly priceUnknown?: boolean; readonly managedPolicyReason?: string }, showingCosts: boolean): string {
  return `${row.isNew === true ? "  new" : ""}${row.priceUnknown === true && (row.isNew === true || showingCosts) ? "  price unknown" : ""}${row.managedPolicyReason !== undefined ? `  blocked: ${row.managedPolicyReason}` : ""}`;
}
