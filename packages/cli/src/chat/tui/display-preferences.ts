import { loadChatConfig, type ChatTerminalPreferencesConfig } from "../config.js";
import type { ChatOperatorState } from "../operator-state.js";
import type { TuiDisplayPreferences } from "./types.js";

/**
 * F30 — ONE writer for the display settings the interactive TUI owns.
 *
 * `/theme`, `/vim`, `/ime` (and `/config keymap=…`), `/verbose` and `/raw` are TUI-native: the App applies them
 * in React state and the preferences file, and the backend twins never run on this surface. The receipts
 * that REPORT them — `/status`'s operator line, `/config`, `/terminal-setup`, the safety receipt — read
 * the controller's operator state, which used to keep its launch defaults forever: the theme picker said
 * `✓ theme → color (saved)` and `/status` said `theme=auto`. The App now hands its values to the
 * controller (`syncDisplayPreferences`), and this is the only function that writes them in, so there is
 * a single owner (the screen) and a single store every receipt reads (the operator state).
 *
 * `raw` here is the TUI's `/raw` (the transcript shows exact, unstyled source). Mirroring it — and a
 * `plain` theme — also turns the operator state's rich rendering off (`chatRichEnabled`), so backend
 * receipts render plain exactly when the screen does.
 */
export function applyTuiDisplayPreferences(state: ChatOperatorState, prefs: TuiDisplayPreferences): void {
  state.theme = prefs.theme;
  state.vimMode = prefs.vim;
  state.keymap = prefs.vim ? "vim" : "default";
  state.verboseMode = prefs.verbose;
  state.rawMode = prefs.raw;
}

/**
 * OT-FIX-TUI-2 — the vim preference the chat config states, or undefined when it states none.
 *
 * `terminalPreferences.keymap` (`vim` | `default`) and `terminalPreferences.vimMode` (boolean) used to be
 * read only by reports (`/status`, the status line). The full-screen terminal now starts its composer
 * with vim keys from them when `tui-preferences.json` holds no saved `/vim` choice (see
 * `seedTuiAppearance`). `vimMode` wins over `keymap`, the order `createChatOperatorState` applies them.
 */
export function chatConfigVimPreference(prefs: ChatTerminalPreferencesConfig | undefined): boolean | undefined {
  if (prefs === undefined) return undefined;
  if (typeof prefs.vimMode === "boolean") return prefs.vimMode;
  if (prefs.keymap === "vim") return true;
  if (prefs.keymap === "default") return false;
  return undefined;
}

/**
 * Read the chat config (user `config.json` merged with the project's `.omega/chat.config.json`, the
 * files line mode reads) and return its vim preference. A read only: it never migrates or writes, and an
 * unreadable config states no preference.
 */
export function readChatConfigVimPreference(workspaceRoot: string, env: NodeJS.ProcessEnv): { readonly vim?: boolean } {
  try {
    const vim = chatConfigVimPreference(loadChatConfig(workspaceRoot, env).terminalPreferences);
    return vim !== undefined ? { vim } : {};
  } catch {
    return {};
  }
}
