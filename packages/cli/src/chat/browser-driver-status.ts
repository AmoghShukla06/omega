import type { JsonObject } from "@omega/core";
import { getBuiltInPersonalTool } from "@omega/core";
import { BROWSER_ACTING_TOOLS } from "./browser-acting-tools.js"; export { BROWSER_ACTING_TOOLS };

export const CHAT_BROWSER_DRIVER_PROTOCOL = "omega-chat-browser-driver/v0" as const;

const FALLBACK_BROWSER_DRIVER_TOOLS = [
  "browser_open",
  "browser_click",
  "browser_type",
  "browser_fill_form",
  "browser_snapshot",
  "browser_dom_query",
  "browser_table_aggregate",
  "browser_scroll",
  "browser_press_key",
  "browser_hover",
  "browser_select",
  "browser_wait",
  "browser_navigate",
] as const;

/**
 * Tools a browser provider registers only when it supports them (`browser_drag` needs `drag`, `browser_close_tab`
 * needs the model close path, `browser_upload_file` needs an upload resolver). All three are in BROWSER_ACTING_TOOLS (approval posture); only drag and close_tab are also in core's personal.browser,
 * but they are not driver tools the status requires: a provider without them is still `available`.
 */
export const BROWSER_OPTIONAL_DRIVER_TOOLS: readonly string[] = ["browser_drag", "browser_close_tab", "browser_upload_file"];
const OPTIONAL_BROWSER_TOOLS: ReadonlySet<string> = new Set(BROWSER_OPTIONAL_DRIVER_TOOLS);

export const BROWSER_DRIVER_TOOLS: readonly string[] = [
  ...new Set([
    ...FALLBACK_BROWSER_DRIVER_TOOLS,
    ...(getBuiltInPersonalTool("personal.browser")?.tools ?? []),
  ]),
].filter((tool) => !OPTIONAL_BROWSER_TOOLS.has(tool));

const BROWSER_READ_ONLY_TOOLS = [
  "browser_open",
  "browser_snapshot",
  "browser_dom_query",
  "browser_table_aggregate",
  "browser_scroll",
  "browser_hover",
  "browser_wait",
] as const;


/**
 * How the engine is described, given what the caller actually knows (GATE-CT-008).
 *
 * This used to be the constant "headless Chromium (Playwright)", while `interactiveBrowserVisible`
 * decides headless-or-visible at launch from the TTY, CI, DISPLAY and the OMEGA_BROWSER_* switches.
 * So `/help browser` promised headless while `/browser` reported "visible Chromium" in the same
 * session, and one of the two was always wrong.
 *
 * A caller that knows the resolved answer says it. A caller that does not — the organism, tooling and
 * workflow receipts have no takeover handle — says that it is decided at launch and points at the
 * command that knows, rather than picking one and being wrong half the time.
 */
export function browserEngineDescription(visible: boolean | undefined): string {
  if (visible === undefined) {
    return "Chromium (Playwright), launched lazily on first use; headless or visible is decided at launch — /browser reports which";
  }
  return `${visible ? "visible" : "headless"} Chromium (Playwright), launched lazily on first use`;
}

export function browserDriverStatus(input: {
  readonly toolNames?: ReadonlySet<string>;
  /** The RESOLVED visibility for this session, when the caller has it. */
  readonly visible?: boolean;
} = {}): JsonObject {
  const presentTools = BROWSER_DRIVER_TOOLS.filter((tool) => input.toolNames?.has(tool) === true);
  const missingTools = BROWSER_DRIVER_TOOLS.filter((tool) => !presentTools.includes(tool));
  return {
    protocol: CHAT_BROWSER_DRIVER_PROTOCOL,
    available: missingTools.length === 0,
    partial: presentTools.length > 0 && missingTools.length > 0,
    tools: [...BROWSER_DRIVER_TOOLS],
    presentTools,
    missingTools,
    readOnlyTools: [...BROWSER_READ_ONLY_TOOLS],
    actingTools: [...BROWSER_ACTING_TOOLS],
    engine: browserEngineDescription(input.visible),
    governance: {
      approval: "on-risk",
      permission: "browser.control per call",
      provenance: "Browser origin policy and SSRF enforcement are not attested by this status.",
      failClosedWhenNonInteractive: true,
    },
    safety: {
      startsBrowser: false,
      probesNetwork: false,
      drivesPage: false,
      readsSecrets: false,
      mutatesConfig: false,
      modelTurn: false,
    },
    commands: {
      browser: "/browser --json",
      tooling: "tooling_status",
      organism: "organism_status",
    },
  };
}
