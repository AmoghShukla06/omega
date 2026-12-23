import { Box, Text } from "ink";
import { Component, Fragment, type ReactNode } from "react";
import { formatTuiRenderCrash } from "../turn-error-copy.js";
import { safeTuiErrorDetail } from "../error-safety.js";
import { fileTuiPreferencesStore, seedTuiAppearance, tuiPreferencesFilePath } from "../preferences.js";
import { DEFAULT_TUI_THEME_NAME, detectColorCapability, plainTuiTheme, resolveTuiTheme, type TuiTheme } from "../theme.js";

export interface TuiCrashBoundaryProps {
  readonly children?: ReactNode;
  /**
   * Fires once per crash with the redacted one-line cause, after the card has been committed. The
   * third argument is true when this boundary will perform its one allowed presentation reset;
   * callers can capture telemetry without exiting on that first attempt. Never throws itself.
   */
  readonly onCrash?: (detail: string, error?: unknown, recoverable?: boolean) => void;
  /** Reset the children once after the first crash, without remounting this boundary. */
  readonly recoverOnce?: boolean;
  /**
   * The palette to draw the card in. Omitted (as entry.tsx does), the card reads the palette the chat
   * opens on: see {@link crashCardTheme}. `NO_COLOR` wins over it either way.
   */
  readonly theme?: TuiTheme;
  /** Where `NO_COLOR` and the preferences file are looked up; `process.env` when omitted, as for the App. */
  readonly env?: NodeJS.ProcessEnv;
}

interface TuiCrashBoundaryState {
  readonly detail: string | undefined;
  readonly resetKey: number;
  readonly recoveryNotice?: string;
}

/**
 * The palette the crash card is drawn in. The boundary sits outside the App, so it
 * cannot see the App's live theme; it uses the same sources the App seeds from:
 *   - `NO_COLOR` set (non-empty): the plain palette, whatever else is given;
 *   - else the `theme` handed to the boundary, when one is;
 *   - else the saved theme and skin (`~/.omega/tui-preferences.json`, which `/theme`, `/skin` and
 *     `/access` write on every change), resolved as at launch; a fresh install's `auto` follows the
 *     background registered at launch.
 * The card takes that palette's `danger` for its border and title. The plain palette's `danger` is
 * `bold`, so under `NO_COLOR` or `/theme plain` the card writes no colour code: bold and the `✗` glyph
 * mark it. A theme that could not be saved, or a configurator preview not yet kept, is not seen here.
 * Never throws: an unreadable or corrupt preferences file counts as none saved (the launch default).
 */
export function crashCardTheme(options: { readonly theme?: TuiTheme; readonly env?: NodeJS.ProcessEnv } = {}): TuiTheme {
  const env = options.env ?? process.env;
  if (detectColorCapability(env) === "mono") {
    return plainTuiTheme;
  }
  if (options.theme !== undefined) {
    return options.theme;
  }
  try {
    const saved = fileTuiPreferencesStore(tuiPreferencesFilePath(env), env).load();
    return seedTuiAppearance(saved, { noColor: false, fallbackTheme: resolveTuiTheme(DEFAULT_TUI_THEME_NAME) }).theme;
  } catch {
    return plainTuiTheme;
  }
}

/**
 * The one error boundary around the TUI app tree (audit: a component throw used to reject Ink's
 * `waitUntilExit` into a `finally { exitProcess(0) }` — the UI vanished and the shell saw SUCCESS).
 * A throw now renders this card — what happened, the redacted cause, the next step — matching the
 * turn-error-copy conventions, and the host exits non-zero instead of pretending a clean quit. The
 * card is drawn in {@link crashCardTheme}: the theme's own danger colour, no colour at all under
 * `NO_COLOR` or the plain theme.
 */
export class TuiCrashBoundary extends Component<TuiCrashBoundaryProps, TuiCrashBoundaryState> {
  override state: TuiCrashBoundaryState = { detail: undefined, resetKey: 0 };
  private recoveryAttempted = false;

  static getDerivedStateFromError(error: unknown): TuiCrashBoundaryState {
    return { detail: safeTuiErrorDetail(error), resetKey: 0 };
  }

  override componentDidCatch(error: unknown): void {
    const detail = safeTuiErrorDetail(error);
    const recoverable = this.props.recoverOnce === true && !this.recoveryAttempted;
    try {
      this.props.onCrash?.(detail, error, recoverable);
    } catch {
      // A crash reporter must never crash the crash card.
    }
    if (recoverable) {
      this.recoveryAttempted = true;
      this.setState((state) => ({
        detail: undefined,
        resetKey: state.resetKey + 1,
        recoveryNotice: "↻ reloaded after render error",
      }));
    }
  }

  override render(): ReactNode {
    const { detail, recoveryNotice, resetKey } = this.state;
    if (detail === undefined) {
      const children = <Fragment key={resetKey}>{this.props.children}</Fragment>;
      return recoveryNotice === undefined
        ? children
        : <Box flexDirection="column"><Text>{recoveryNotice}</Text>{children}</Box>;
    }
    const theme = crashCardTheme({
      ...(this.props.theme !== undefined ? { theme: this.props.theme } : {}),
      ...(this.props.env !== undefined ? { env: this.props.env } : {}),
    });
    return (
      <Box flexDirection="column" borderStyle="round" borderColor={theme.danger} paddingX={1}>
        <Text color={theme.danger} bold>{"✗ omega chat crashed"}</Text>
        <Text>{formatTuiRenderCrash(detail)}</Text>
      </Box>
    );
  }
}
