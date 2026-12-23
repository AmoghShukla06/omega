import type { ChatCommandIo } from "../chat/types.js";
import { hasFlag, writeOut } from "../chat/utils.js";
import { chatHelpText } from "../chat/help-text.js";
import { formatWorkspaceLaunchRefusal, launchFlagValue, workspaceLaunchFlagProblems, workspaceLaunchTransport } from "../chat/workspace-launch-flags.js";
import { CHAT_USER_FLAGS, chatUserIdLaunchRefusal, formatChatRefusal, type ChatRefusal } from "../chat/chat-user-id.js";
import { CHAT_INITIATOR_FLAGS, chatInitiatorLaunchRefusal } from "../chat/run-initiator.js";
import { CHAT_TUI_HARNESS_VALUE_FLAGS, chatHarnessFlagsAllowed, chatLaunchFlagRedirect, chatLaunchFlagTakesValue } from "./launch-flag-redirects.js";
import { hasEmptyChatPromptArgument } from "./launch-args.js";
import { loadWithProductionReact } from "../chat/tui/react-production-load.js";
import { workspaceRootLaunchError } from "../chat/workspace-root.js";

export function shouldRouteToChatTui(
  args: readonly string[],
  io: ChatCommandIo,
  stdinIsTty = process.stdin.isTTY === true,
): boolean {
  // Launch attachments are implemented by the line/headless path. Do not silently open the TUI and
  // drop a user's explicit file flags; --tui remains an explicit opt-in only when no launch files exist.
  const hasLaunchAttachment = args.some((arg) =>
    arg === "--image" || arg.startsWith("--image=") || arg === "--attach" || arg.startsWith("--attach=")
  );
  if (hasLaunchAttachment) return false;
  if (hasFlag(args, "--tui")) {
    return true;
  }
  const tuiOptOut = hasFlag(args, "--classic") || hasFlag(args, "--no-tui");
  return (
    !tuiOptOut &&
    !hasFlag(args, "--json") &&
    !args.some((a) => a === "--input-format" || a.startsWith("--input-format=") || a === "--output-schema" || a.startsWith("--output-schema=")) &&
    io.stdin === undefined &&
    io.stdout === undefined &&
    io.provider === undefined &&
    stdinIsTty
  );
}

/**
 * Fail closed on unknown launch flags — mcp-command's QA #6 pattern, applied to the chat path. A
 * typo'd `--moodel gpt-5` used to be silently dropped while its VALUE stayed positional, so the TUI
 * launched on the default model with no sign anything was wrong. The error names the flag, suggests
 * the closest real one, and lists what this command actually supports.
 *
 * The allowlist below is every flag the chat/TUI launch path consumes (chat-command.ts,
 * chat/startup-runtime.ts, chat/config.ts, chat/tui/entry.tsx, chat/tui/workspace-controller.ts,
 * chat/tui/live-controller.ts, chat/directory-trust-argv.ts, …). Adding a launch flag means adding it
 * here too — tui-routing tests pin the behavior. A flag that only another command reads does not belong
 * here: it is refused with a line naming the command that reads it (`launch-flag-redirects.ts`).
 */
export const CHAT_TUI_VALUE_FLAGS: readonly string[] = [
  "--backend", "--model", "--session", "--continue", "--image", "--attach", "--timeout",
  "--workspace", "--project", "--workspace-id", "--memory-store", "--session-store",
  "--worktree", "--from", "--branch", // chat/chat-worktree.ts consumes these together and turns the worktree into --workspace
  "--learning", "--max-retries", "--retry-window", "--max-turns", "--token-budget", "--cost-budget-usd", "--max-budget-usd",
  "--input-format", "--output-schema",
  "--trust-directory", "--forged-tool-store", "--mcp",
  // Remote workspace selection (chat/tui/workspace-controller.ts).
  "--workspace-server", "--workspace-server-url", "--workspace-transport", "--tui-workspace-transport",
  "--workspace-server-api-key-env", "--workspace-api-key-env", "--server-api-key-env",
  "--workspace-api-key", "--api-key", "--workspace-agent", "--agent-id",
  "--workspace-title", "--title", "--workspace-conversation", "--conversation-id", "--workspace-mode",
  "--url", "--server", "--server-url",
  // Society lanes read the SAME launch args (society/brain-dir.ts reads --brain-dir; the TUI simulation harness
  // passes it). The flags only `omega code-worker` reads are refused (launch-flag-redirects.ts). The --spend-*
  // flags pass this check so chat/spend-cap-guard.ts can refuse them, naming the command that reads them.
  "--brain-dir",
  "--spend-default-ceiling", "--spend-max-tokens", "--spend-max-usd",
  // Runtime organ posture accepts both `--organs lean` and `--organs=lean`; keep the TUI's
  // fail-closed launch validator aligned with the resolver it fronts.
  "--organs", "--context-repair-policy-record-store", "--context-store", // the last two: run-context-repair-policies.ts
  // the chat's user inside the project (chat/chat-user-id.ts).
  ...CHAT_USER_FLAGS, ...CHAT_INITIATOR_FLAGS, "--verify-gate", // the headless verify gate (chat/headless-verify-gate.ts)
  "--permission-profile", "--sandbox-network", "--sandbox-egress-allowlist", "--org",
  "--atif-path", "--effort", "--reasoning-effort", "--context-window", "--max-output-tokens",
];

const ORCHESTRATION_TOGGLE_FLAGS: readonly string[] = ["--orchestration-scripts", "--no-orchestration-scripts"];

/** Boolean flags the chat launch accepts; `chat/help-text.test.ts` checks each is in `omega chat --help`. */
export const CHAT_TUI_BOOL_FLAGS: readonly string[] = [
  "--tui", "--classic", "--no-tui", "--json", "--events", "--demo", "--fullscreen", "--shared",
  "--onboarding", "--getstarted", "--no-onboarding", "--local", "--in-process",
  "--no-auto-compact", "--no-learning", "--no-memory-blocks", "--no-learned-skills", "--rsi", "--forge-tools", "--forge-tools-in-process", "--no-forge-tools", "--forge-governed", "--no-forge-governed",
  ...ORCHESTRATION_TOGGLE_FLAGS,
  "--dangerously-allow-all-tools", "--yolo", "--full-access", "--plain", "--preaction-deny",
  "--workspace-remote", "--managed-agent-tui",
  "--society-auto", "--no-society-auto", "--no-society-roster-seed", "--no-sleep-inhibitor", "--browser-approve", "--allow-metered-failover",
  // Society lane toggles (same harness-forwarded launch args as the value flags above).
  "--solo", "--lean",
  "--spend-warn",
  "--no-record-tool-arguments", "--no-context-repair-policy",
  "--help",
];

/** Every flag the chat launch accepts (includes rejected `--spend-*` flags so spend-cap-guard emits a targeted refusal). */
export const CHAT_TUI_KNOWN_FLAGS: readonly string[] = [...CHAT_TUI_VALUE_FLAGS, ...CHAT_TUI_BOOL_FLAGS];

const REJECTED_SPEND_FLAGS: ReadonlySet<string> = new Set([
  "--spend-default-ceiling", "--spend-max-tokens", "--spend-max-usd", "--spend-warn"
]);
/** Flags that chat actually honors (excludes rejected `--spend-*` flags routed to spend-cap-guard). */
const CHAT_TUI_SUPPORTED_FLAGS: readonly string[] = CHAT_TUI_KNOWN_FLAGS.filter((f) => !REJECTED_SPEND_FLAGS.has(f));

function valuedOrchestrationToggle(token: string): string | undefined {
  const equals = token.indexOf("=");
  if (equals < 0) return undefined;
  const flag = token.slice(0, equals);
  return ORCHESTRATION_TOGGLE_FLAGS.includes(flag) ? flag : undefined;
}

/** `--flag` tokens in argv that the chat launch does not honor (values of known value-flags skipped); `env` admits harness flags. */
export function unknownChatTuiFlags(args: readonly string[], env?: NodeJS.ProcessEnv): string[] {
  const found: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === "--") break;
    if (!token.startsWith("--")) continue;
    if (valuedOrchestrationToggle(token) !== undefined) {
      if (!found.includes(token)) found.push(token);
      continue;
    }
    const flag = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
    if (CHAT_TUI_KNOWN_FLAGS.includes(flag) || (CHAT_TUI_HARNESS_VALUE_FLAGS.includes(flag) && chatHarnessFlagsAllowed(env))) {
      // A value flag consumes the next token when it is not itself a flag (matching valueAfter).
      if (chatLaunchFlagTakesValue(flag, CHAT_TUI_VALUE_FLAGS) && !token.includes("=") && args[i + 1] !== undefined && !args[i + 1]!.startsWith("--")) {
        i += 1;
      }
      continue;
    }
    if (!found.includes(flag)) found.push(flag);
  }
  return found;
}

/** Damerau (optimal string alignment): adjacent transpositions cost 1 — what a typo actually costs. */
function flagEditDistance(a: string, b: string): number {
  const rows: number[][] = Array.from(
    { length: a.length + 1 },
    (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0))
  );
  for (let i = 1; i <= a.length; i += 1) {
    const row = rows[i]!;
    const previousRow = rows[i - 1]!;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(previousRow[j]! + 1, row[j - 1]! + 1, previousRow[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        value = Math.min(value, rows[i - 2]![j - 2]! + 1);
      }
      row[j] = value;
    }
  }
  return rows[a.length]![b.length]!;
}

/** The closest known flag, when one is close enough to be a plausible intent (else undefined). */
export function suggestChatTuiFlag(flag: string): string | undefined {
  const stem = flag.replace(/^--/, "");
  if (stem.length <= 1) return undefined;
  let best: string | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const known of CHAT_TUI_SUPPORTED_FLAGS) {
    const knownStem = known.replace(/^--/, "");
    const distance = flagEditDistance(stem, knownStem);
    if (distance < bestDistance) {
      best = known;
      bestDistance = distance;
    }
  }
  // Short stems (e.g. `--lsp`, 3 chars) require an edit distance <= 1 so unrelated 3-letter flags like `--rsi` are not suggested.
  const threshold = stem.length <= 3 ? 1 : stem.length <= 6 ? 2 : 3;
  return bestDistance <= threshold ? best : undefined;
}

/** The exact copy printed when chat refuses to launch on an unknown flag. Pure + tested. */
export function formatUnknownChatTuiFlagError(unknown: readonly string[]): string {
  const displayFlags = unknown.map((token) => {
    const flag = valuedOrchestrationToggle(token);
    return flag === undefined ? token : `${flag}=<value>`;
  });
  const suggestions = unknown
    .map((flag) => {
      const toggle = valuedOrchestrationToggle(flag);
      if (toggle !== undefined) return `${toggle} does not take a value. Use --orchestration-scripts to enable scripts or --no-orchestration-scripts to disable them.`;
      const suggestion = chatLaunchFlagRedirect(flag) === undefined ? suggestChatTuiFlag(flag) : undefined;
      return chatLaunchFlagRedirect(flag) ?? (suggestion === undefined ? undefined : `did you mean ${suggestion}?`);
    })
    .filter((line): line is string => line !== undefined);
  return [
    `omega chat did not start: unknown flag${unknown.length === 1 ? "" : "s"} ${displayFlags.join(", ")}.`,
    ...suggestions,
    `Supported flags: ${CHAT_TUI_SUPPORTED_FLAGS.join(", ")}`,
    "",
  ].join("\n");
}

export async function maybeRunChatTui(
  args: readonly string[],
  io: ChatCommandIo,
): Promise<number | undefined> {
  if (!shouldRouteToChatTui(args, io)) {
    return undefined;
  }
  // Validate BEFORE mounting Ink: the failure must read as a plain CLI error, not a flashing UI.
  const refusal = chatLaunchError(args, io.env ?? process.env, io.workspace);
  if (refusal !== undefined) {
    // The exit-2 usage error goes to stderr and leaves stdout empty; the exit-1 refusals print to stdout.
    if (refusal.exitCode === 2 && refusal.stdout !== true) process.stderr.write(refusal.message);
    else writeOut(io, refusal.message);
    return refusal.exitCode;
  }
  // React and Ink load with their production builds; see react-production-load.ts.
  const { runChatTui } = await loadWithProductionReact(() => import("../chat/tui/entry.js"));
  return await runChatTui(args, io);
}

/**
 * Why a chat launch is refused before either surface starts, or `undefined` when it may start: an
 * unknown flag (with a did-you-mean, or the command that reads it), then a remote-workspace flag with a
 * value or transport nothing reads (`chat/workspace-launch-flags.ts`). `chatCommand` runs it for every
 * surface before routing, and {@link maybeRunChatTui} again for callers that route directly.
 */
export function chatLaunchRefusal(args: readonly string[], env?: NodeJS.ProcessEnv): string | undefined {
  return chatLaunchError(args, env)?.message;
}

export function chatLaunchError(
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
  workspace?: string,
): { message: string; exitCode: 1 | 2; refusal?: ChatRefusal; stdout?: true } | undefined {
  const json = hasFlag(args, "--json");
  if (hasFlag(args, "--events") && !json) {
    return { message: "omega chat did not start: --events requires --json.\n", exitCode: 2 };
  }
  // A bare, empty or malformed --user/--initiator is a usage refusal (exit 2), checked before the missing-value usage.
  const userRefusal = unknownChatTuiFlags(args, env).length === 0 ? chatUserIdLaunchRefusal(args) : undefined;
  if (userRefusal !== undefined) {
    return { message: formatChatRefusal(userRefusal, json), exitCode: 2, refusal: userRefusal, ...(json ? { stdout: true as const } : {}) };
  }
  if (unknownChatTuiFlags(args, env).length === 0) {
    const initiatorRefusal = chatInitiatorLaunchRefusal(args);
    if (initiatorRefusal !== undefined) {
      return { message: json ? `${JSON.stringify({ ok: false, error: initiatorRefusal.trim() })}\n` : initiatorRefusal, exitCode: 2, ...(json ? { stdout: true as const } : {}) };
    }
  }
  const message = otherChatLaunchRefusal(args, env);
  if (message !== undefined) {
    if (json && !message.trimStart().startsWith("{")) {
      return {
        message: `${JSON.stringify({ ok: false, error: message.trim() })}\n`,
        exitCode: 1,
        stdout: true
      };
    }
    return { message, exitCode: 1 };
  }
  const workspaceError = workspaceRootLaunchError(args, workspace);
  if (workspaceError !== undefined) {
    if (json) {
      return {
        message: `${JSON.stringify({ ok: false, error: workspaceError.trim() })}\n`,
        exitCode: 2,
        stdout: true
      };
    }
    return { message: workspaceError, exitCode: 2 };
  }
  if (hasEmptyChatPromptArgument(args)) {
    const msg = "omega chat did not start: prompt must not be empty.";
    if (json) {
      return { message: `${JSON.stringify({ ok: false, error: msg })}\n`, exitCode: 2, stdout: true };
    }
    return { message: `${msg}\n`, exitCode: 2 };
  }
  return undefined;
}

function otherChatLaunchRefusal(args: readonly string[], env?: NodeJS.ProcessEnv): string | undefined {
  const unknown = unknownChatTuiFlags(args, env);
  if (unknown.length > 0) {
    return formatUnknownChatTuiFlagError(unknown);
  }
  const workspaceProblems = workspaceLaunchFlagProblems(args);
  if (workspaceProblems.length > 0) return formatWorkspaceLaunchRefusal(workspaceProblems);
  if (hasFlag(args, "--events") && hasFlag(args, "--json")) {
    const transport = workspaceLaunchTransport(args);
    if (hasFlag(args, "--tui") || hasFlag(args, "--workspace-remote") || hasFlag(args, "--managed-agent-tui") ||
        launchFlagValue(args, "--workspace-server").present || launchFlagValue(args, "--workspace-server-url").present ||
        (transport !== undefined && transport !== "local")) {
      return "omega chat did not start: --json --events runs in local line mode, not the TUI or a remote workspace. Remove --events for a TUI launch.\n";
    }
  }
  const missing = missingChatLaunchValues(args);
  if (missing.length > 0) {
    // Reuse the existing usage verbatim rather than inventing new refusal copy.
    return hasFlag(args, "--json")
      ? `${JSON.stringify({ commandError: {
          protocol: "omega-chat-command-error/v0",
          token: "omega chat",
          reason: "missing-arguments",
          args: missing,
          usage: chatHelpText()
        } })}\n`
      : chatHelpText();
  }
  return undefined;
}

/** Check every occurrence, not just the first; --continue intentionally accepts no title. */
function missingChatLaunchValues(args: readonly string[]): string[] {
  const missing: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === "--") break;
    const separator = token.indexOf("=");
    const flag = separator < 0 ? token : token.slice(0, separator);
    if (!chatLaunchFlagTakesValue(flag, CHAT_TUI_VALUE_FLAGS) || flag === "--continue") continue;
    const value = separator < 0 ? args[index + 1] : token.slice(separator + 1);
    // A title is free text and its reader knows the `=` form: `--title=--incident-review` names one.
    const inlineTitle = separator >= 0 && (flag === "--title" || flag === "--workspace-title");
    if (value === undefined || value.trim().length === 0 || (value.startsWith("--") && !inlineTitle)) {
      if (!missing.includes(flag)) missing.push(flag);
    } else if (separator < 0) {
      index += 1;
    }
  }
  return missing;
}
