import {
  filterSlashEntries,
  slashMenuBrowseRows,
  slashMenuCategoryIds,
  slashMenuEntryTabId,
  slashMenuNoMatchSuggestions,
  type SlashMenuEntry,
  type SlashMenuEntryList,
} from "./components/SlashMenu.js";
import {
  activeSlashArg,
  filterSlashArgChoices,
  slashArgChoices,
  type ActiveSlashArg,
  type SlashArgMatch,
  type SlashArgSources,
} from "./slash-args.js";

/**
 * Which slash card the composer shows for a draft, and what it holds — one pure function of the draft and
 * the few things the user did to the menu (dismissed it, picked a group tab).
 *
 * The composer computes this TWICE per keystroke on purpose: once to PAINT, and once inside the key
 * handler from the draft as it is at that keystroke. Keys arrive faster than frames. When `/mo` and Tab
 * arrive inside one render window, a handler that consulted the last painted list (the bare-"/" list)
 * completed `/help`; reading the live draft makes the outcome depend only on the keys pressed, never on
 * how fast the screen kept up. The painted frame shows the same list a moment later.
 */
export interface SlashMenuInputs {
  readonly value: string;
  readonly commandEntries: readonly SlashMenuEntry[];
  readonly knownCommandTokens: ReadonlySet<string>;
  readonly recency?: ReadonlyMap<string, number>;
  readonly argumentChoices?: SlashArgSources;
  readonly menuDismissed: boolean;
  readonly slashCategory: string | undefined;
  readonly slashArgDismissed: boolean;
}

export interface SlashMenus {
  /** Every command matching the first token (all groups); on a bare "/", also the rows its group tabs browse. */
  readonly rawMenuMatches: SlashMenuEntryList;
  readonly slashCategories: readonly string[];
  readonly defaultSlashCategory: string | undefined;
  readonly activeSlashCategory: string | undefined;
  /** The rows the command menu lists (the active group's, when a group tab is chosen). */
  readonly menuMatches: readonly SlashMenuEntry[];
  /** The typed token when nothing matches it and it is not a known command (the did-you-mean card). */
  readonly slashNoMatchToken: string | undefined;
  readonly slashNoMatchSuggestions: readonly SlashMenuEntry[];
  /** `/command <partial>` when the command has a value list. */
  readonly slashArg: ActiveSlashArg | undefined;
  readonly slashArgMatches: readonly SlashArgMatch[];
  /** All values of the active value list (for the digit rule and the "of N" count). */
  readonly slashArgAll: number;
  readonly slashOpen: boolean;
  readonly slashArgOpen: boolean;
}

export function computeSlashMenus(input: SlashMenuInputs): SlashMenus {
  const { value, commandEntries } = input;
  const listed = input.menuDismissed
    ? []
    : filterSlashEntries(
        value,
        commandEntries,
        input.recency !== undefined ? { recency: input.recency } : {},
      );
  // Over the real catalog a bare "/" lists the curated core tier, Essentials. The group tabs after
  // it browse the rest of the menu one group at a time: ←/→ reach them before anything is typed.
  const browseRows =
    value === "/" && listed.some((entry) => entry.coreTier === true)
      ? slashMenuBrowseRows(commandEntries)
      : [];
  const rawMenuMatches: SlashMenuEntryList =
    browseRows.length > 0 ? [...listed, ...browseRows] : listed;
  const essentials =
    browseRows.length > 0 && listed[0] !== undefined
      ? slashMenuEntryTabId(listed[0], listed)
      : undefined;
  const slashCategories = slashMenuCategoryIds(rawMenuMatches);
  const defaultSlashCategory =
    value === "/" && rawMenuMatches[0] !== undefined && slashCategories.length > 1
      ? slashMenuEntryTabId(rawMenuMatches[0], rawMenuMatches)
      : undefined;
  const activeSlashCategory =
    input.slashCategory !== undefined && slashCategories.includes(input.slashCategory)
      ? input.slashCategory
      : defaultSlashCategory;
  const menuMatches =
    activeSlashCategory === undefined
      ? rawMenuMatches
      : activeSlashCategory === essentials
        ? listed // the curated list itself, which still counts the commands it holds back
        : rawMenuMatches.filter(
            (entry) => slashMenuEntryTabId(entry, rawMenuMatches) === activeSlashCategory,
          );
  const slashNoMatchToken =
    !input.menuDismissed &&
    commandEntries.length > 0 &&
    value.startsWith("/") &&
    value !== "/" &&
    !/\s/.test(value) &&
    rawMenuMatches.length === 0 &&
    // A command the composer knows is never "No command": `/m1` (an alias of the unlisted /readiness) matches no
    // menu row, yet Enter runs it.
    !input.knownCommandTokens.has(value.toLowerCase())
      ? value
      : undefined;
  const slashNoMatchSuggestions =
    slashNoMatchToken !== undefined
      ? slashMenuNoMatchSuggestions(slashNoMatchToken, commandEntries)
      : [];
  const slashArg = activeSlashArg(value, input.argumentChoices);
  const slashArgMatches =
    slashArg !== undefined && !input.slashArgDismissed
      ? filterSlashArgChoices(slashArg, input.argumentChoices)
      : [];
  const slashOpen = menuMatches.length > 0;
  return {
    rawMenuMatches,
    slashCategories,
    defaultSlashCategory,
    activeSlashCategory,
    menuMatches,
    slashNoMatchToken,
    slashNoMatchSuggestions,
    slashArg,
    slashArgMatches,
    slashArgAll:
      slashArg !== undefined ? slashArgChoices(slashArg.command, input.argumentChoices).length : 0,
    slashOpen,
    slashArgOpen: !slashOpen && slashArgMatches.length > 0,
  };
}

/**
 * Split a chunk a fast typist's terminal delivered in one piece (`/mo⇥`, `/eff⇥hi`) at its Tab characters,
 * so each Tab acts as the completion key it was. Only on a slash line — the draft or the chunk starts with
 * `/` — where a Tab is never content; anywhere else a Tab in a chunk is pasted text and stays as it is.
 * Undefined when there is nothing to split.
 */
export function slashTabPieces(input: string, draft: string): readonly string[] | undefined {
  if (input.length < 2 || !input.includes("\t") || /[\r\n]/.test(input)) {
    return undefined;
  }
  if (!draft.trimStart().startsWith("/") && !(draft.length === 0 && input.startsWith("/"))) {
    return undefined;
  }
  return input.split(/(\t)/).filter((piece) => piece.length > 0);
}
