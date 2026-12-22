export const BUILT_IN_THEME_NAMES = [
  "future-agi",
  "midnight-obsidian",
  "tokyo-night",
  "catppuccin-mocha",
  "nord-frost",
  "solarized-light",
  "paper-light",
  "color",
  "dark",
  "auto",
  "light",
  "plain",
  "forge",
  "nebula",
  "matrix",
  "ice",
] as const;

/** The live theme catalog shared by slash completion, picker UI, and theme resolution. */
export const TUI_THEME_NAMES: string[] = [...BUILT_IN_THEME_NAMES];
export let TUI_THEME_COUNT = TUI_THEME_NAMES.length;

export function setCustomThemeNames(customNames: readonly string[]): void {
  TUI_THEME_NAMES.splice(0, TUI_THEME_NAMES.length, ...BUILT_IN_THEME_NAMES, ...customNames);
  TUI_THEME_COUNT = TUI_THEME_NAMES.length;
}
