import { createIdentifierSuffix } from "../../identifiers.js";
import type { ChatConfigDiagnostic } from "../config.js";
import type { ChatStartupRuntimeResolution } from "../startup-runtime.js";
import type { TuiEventHandlers } from "./types.js";

/** How many config warnings the full-screen chat prints at startup before it points to `omega doctor`. */
const MAX_WARNINGS = 3;

/**
 * The first config warnings, and how many more `omega doctor` lists. The screen hides paths under `~/.omega`, so the
 * file a warning sends you to is named in words.
 */
export function configWarningNotice(
  diagnostics: readonly ChatConfigDiagnostic[],
): string | undefined {
  if (diagnostics.length === 0) return undefined;
  const more = diagnostics.length - MAX_WARNINGS;
  return [
    ...diagnostics
      .slice(0, MAX_WARNINGS)
      .map(
        ({ message }) =>
          `⚠ config warning: ${message.replaceAll("~/.omega/config.json", "your user chat config")}`,
      ),
    ...(more > 0 ? [`  ${more} more: run omega doctor`] : []),
  ].join("\n");
}

/** Prints what the line-mode chat prints about the config files. A retried start repeats it only when it changed. */
export function createConfigWarningPrinter(): (
  handlers: TuiEventHandlers,
  startup: ChatStartupRuntimeResolution,
) => void {
  let shown: string | undefined;
  return (handlers, startup) => {
    const text = configWarningNotice(
      (startup.ok ? startup.runtime : startup.context).configDiagnostics,
    );
    if (text !== undefined && text !== shown) {
      handlers.onMessage({ id: `sys-config-${createIdentifierSuffix()}`, role: "system", text });
    }
    shown = text;
  };
}
