import type { ChatSlashCommand } from "../chat-slash-registry.js";
import { BROWSER_APPROVAL_INVARIANT, BROWSER_PAGE_CHANGING_TOOLS } from "./browser-approval-posture.js";
import { browserDriverStatus } from "./browser-driver-status.js";
import { describeBrowserOriginPolicy, type ChatBrowserOriginPolicy } from "./browser-origin-policy.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

/**
 * `/browser` — discoverability for the governed browser tools. The agent already ships browser_open /
 * browser_click / browser_type / browser_snapshot (loaded by default via the platform-tools layer, a real
 * headless Chromium that launches lazily on first use), but the capability is invisible — a user has no
 * way to know it's there. This surfaces its status + how it's governed. It does NOT itself drive a
 * browser; the agent does, when you ask it to and approve the (risk-gated) call.
 */

export const CHAT_BROWSER_PROTOCOL = "omega-chat-browser/v0";

/**
 * DEFECT C — the take-over handle. The provider's lock/unlock/close API has always been public; the CLI
 * simply had no reference to a provider. When this is present the human can pause the agent, drive the
 * real window themselves, hand control back, and close the browser.
 */
export interface ChatBrowserProfileControl {
  readonly name: string;
  readonly path: string;
  readonly clear: () => boolean;
  readonly save: () => Promise<boolean>;
}

export interface ChatBrowserTakeover {
  /** True when this session launched a browser the human can actually SEE. */
  readonly visible: boolean;
  /** Pause the agent: every browser_* drive verb refuses until control is given back. */
  readonly take: () => void;
  /** Hand control back to the agent. */
  readonly give: () => void;
  /** True while the human holds the control lock. */
  readonly held: () => boolean;
  /** Close the browser and release its process tree. */
  readonly close: () => Promise<void>;
}

export function runBrowserStatus(
  io: ChatCommandIo,
  line: string,
  json: boolean,
  workflow?: ChatWorkflowCockpitSummary,
  takeover?: ChatBrowserTakeover,
  toolNames?: ReadonlySet<string>,
  originPolicy?: ChatBrowserOriginPolicy,
  profile?: ChatBrowserProfileControl,
  cdpEndpoint?: string
): void {
  const wantsJson = json || /(^|\s)--json(\s|$)/.test(line);
  const driver = browserDriverStatus({
    ...(toolNames !== undefined ? { toolNames } : {}),
    ...(takeover !== undefined ? { visible: takeover.visible } : {}),
  });
  if (wantsJson) {
    writeOut(io, `${JSON.stringify({
      browser: {
        ...driver,
        protocol: CHAT_BROWSER_PROTOCOL,
        driverProtocol: driver.protocol,
        // GATE-CMP-003 — this string used to claim per-call risk gating while the gate auto-approved
        // every browser tool. It now states the invariant the gate actually enforces, from the same
        // module the gate reads (`browser-approval-posture.ts`).
        governed: `${BROWSER_APPROVAL_INVARIANT}; fail-closed when non-interactive`,
        pageChangingTools: [...BROWSER_PAGE_CHANGING_TOOLS],
        visible: takeover?.visible ?? false,
        ...(originPolicy !== undefined ? {
          originPolicy: {
            allowedOrigins: originPolicy.allowedOrigins === null ? null : [...originPolicy.allowedOrigins],
            deniedOrigins: [...originPolicy.deniedOrigins],
            blockIpLiterals: originPolicy.blockIpLiterals
          }
        } : {}),
        takeoverAvailable: takeover !== undefined,
        humanHasControl: takeover?.held() ?? false,
        ...(profile !== undefined ? { profile: { name: profile.name, path: profile.path } } : {}),
        ...(cdpEndpoint !== undefined ? {
          cdpEndpoint,
          cdpWarning: "Omega shares this Chrome's tabs, cookies, and page actions; /browser close only disconnects Omega."
        } : {}),
        modelTurn: false,
        ...(workflow !== undefined ? { workflow } : {}),
      },
    })}\n`);
    return;
  }
  const presentTools = driver.presentTools as string[];
  const missingTools = driver.missingTools as string[];
  writeOut(io, [
    "",
    `  Browser: ${driver.available === true ? "available" : driver.partial === true ? "partial" : "unavailable"}`,
    ...(workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(workflow)}`] : []),
    ...(profile !== undefined ? [`  Profile: ${profile.name} (${profile.path})`, "  /browser profile save   persist the current login", "  /browser profile clear  remove the saved login"] : []),
    ...(cdpEndpoint !== undefined ? [
      `  Attached Chrome: ${cdpEndpoint}`,
      "  Warning: the agent and you share this Chrome's tabs, cookies, and page actions.",
      "  Use /browser close to disconnect Omega; it will not close your Chrome.",
    ] : []),
    ...(driver.available === true ? [
      `  The agent can drive a real ${takeover?.visible === true ? "VISIBLE" : "headless"} browser when you ask it to:`,
      "    browser_open      open a URL and return bounded page evidence (title/text/screenshot)",
      "    browser_click     click by accessibility ref/selector/text/role/coords",
      "    browser_type      type into a field by exact ref or semantic target",
      "    browser_fill_form fill and verify multiple controls, then optionally submit",
      "    browser_snapshot  capture accessibility refs, controls, tables, text, and media",
      "    browser_dom_query query visible repeated DOM rows/cards and safe link paths",
      "    browser_table_aggregate  aggregate one complete table or all pagination pages",
      "    browser_scroll    scroll pages or bring an element into view",
      "    browser_press_key press keys such as Enter, Tab, Escape, or shortcuts",
      "    browser_hover     hover elements to reveal menus/tooltips",
      "    browser_drag      drag one element onto another (sortable lists, kanban cards, drop zones)",
      "    browser_select    choose select/dropdown options",
      "    browser_close_tab close a tab you no longer need (never the last one)",
      "    browser_wait      wait for elements or bounded time",
      "    browser_navigate  go back, forward, or reload",
      `  Engine: ${takeover?.visible === true ? "visible" : "headless"} Chromium (Playwright), launched lazily on first use.`,
    ] : [
      `  Present driver tools: ${presentTools.length > 0 ? presentTools.join(", ") : "none"}.`,
      `  Missing driver tools: ${missingTools.join(", ")}.`,
      "  Browser setup is incomplete; review the startup browser diagnostic and browser setup documentation.",
    ]),
    ...(takeover !== undefined
      ? [
        `  Control: ${takeover.held() ? "YOU have it (the agent is paused)" : "the agent has it"}.`,
        "    /browser take    pause the agent and drive the window yourself",
        "    /browser give    hand control back to the agent",
        "    /browser close   close the browser",
      ]
      : driver.available === true
        ? ["  Window: none — set OMEGA_BROWSER_HEADFUL=1 (or run in a terminal) for a browser you can see."] : []),
    ...(originPolicy !== undefined ? describeBrowserOriginPolicy(originPolicy) : []),
    `  Driver tools: ${presentTools.length} model-callable browser_* tools.`,
    `  Governed: ${BROWSER_APPROVAL_INVARIANT}.`,
    ...(driver.available === true ? ["  Try: ask \"open example.com and summarize the page\"."] : []),
    ""
  ].join("\n"));
}

export function createBrowserSlashCommands<Ctx>(input: {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  /** Present only on an interactive surface that actually owns a browser provider. */
  readonly getTakeover?: () => ChatBrowserTakeover | undefined;
  /** Current discovered inventory; absence is not evidence that the driver is available. */
  readonly getToolNames?: () => ReadonlySet<string>;
  /** The browser policy of this session (allowed, denied, IP literals), from the chat config. */
  readonly getOriginPolicy?: () => ChatBrowserOriginPolicy | undefined;
  /** The persistent profile controls for this session, if configured. */
  readonly getProfile?: () => ChatBrowserProfileControl | undefined;
  /** The configured CDP endpoint, if this session attaches to an existing Chrome. */
  readonly getCdpEndpoint?: () => string | undefined;
}): readonly ChatSlashCommand<Ctx>[] {
  return [
    {
      name: "/browser",
      summary: "show the browser the agent drives — and take it over (`/browser take` | `give` | `close`)",
      acceptsArgs: true,
      source: "builtin",
      run: (line) => {
        const takeover = input.getTakeover?.();
        const profile = input.getProfile?.();
        const verb = line.trim().split(/\s+/)[1]?.toLowerCase();
        const profileVerb = line.trim().split(/\s+/)[2]?.toLowerCase();
        if (verb === "profile" && (profileVerb === "save" || profileVerb === "clear")) {
          if (profile === undefined) {
            writeOut(input.io, "\n  No persistent browser profile is configured. Set chat.browser.profile first.\n\n");
            return;
          }
          if (profileVerb === "clear") {
            writeOut(input.io, `\n  ${profile.clear() ? "Cleared" : "No saved login found for"} browser profile ${profile.name}.\n\n`);
            return;
          }
          void profile.save().then((saved) => {
            writeOut(input.io, `\n  ${saved ? "Saved" : "Could not save"} browser profile ${profile.name}.\n\n`);
          });
          return;
        }
        if (verb === "take" || verb === "give" || verb === "close") {
          if (takeover === undefined) {
            writeOut(input.io, "\n  No browser is attached to this session, so there is nothing to take over.\n\n");
            return;
          }
          if (verb === "take") {
            takeover.take();
            writeOut(input.io, `\n  You have control${takeover.visible ? " of the browser window" : ""}. The agent's browser tools will refuse until \`/browser give\`.\n\n`);
            return;
          }
          if (verb === "give") {
            takeover.give();
            writeOut(input.io, "\n  Control handed back to the agent.\n\n");
            return;
          }
          void takeover.close();
          writeOut(input.io, "\n  Closing the browser.\n\n");
          return;
        }
        runBrowserStatus(
          input.io,
          line,
          input.json,
          input.getLastWorkflowReceipt !== undefined
            ? buildWorkflowCockpitSummary(input.getLastWorkflowReceipt())
            : undefined,
          takeover,
          input.getToolNames?.(),
          input.getOriginPolicy?.(),
          profile,
          input.getCdpEndpoint?.()
        );
      }
    }
  ];
}
