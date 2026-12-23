import {
  createChatActivityIndicator,
  type ChatActivityIndicator,
} from "../chat/activity-indicator.js";
import {
  CHAT_STARTUP_RETRY_EXIT_CODE,
  runChatStartupRemediationShell,
} from "../chat/startup-remediation-shell.js";
import { chatProviderCatalogEntryForBackend } from "../chat/provider-catalog.js";
import {
  GATEWAY_ENDPOINT_FIX, chatBackendNameForCard, chatStartupFailureExitCode, resolveChatStartupRuntime,
  type ChatStartupActionableFailure,
  type ChatStartupFailureContext,
  type ChatStartupRuntimeResolution,
} from "../chat/startup-runtime.js";
import {
  chatOutputColumns,
  isChatOutputTty,
  isInteractiveChatIo,
} from "../chat/terminal-io.js";
import type { ChatCommandIo } from "../chat/types.js";
import { hasFlag, writeOut } from "../chat/utils.js";

export type ChatCommandStartupResult =
  | {
      readonly kind: "ready";
      readonly startup: Extract<ChatStartupRuntimeResolution, { readonly ok: true }>;
      readonly startupActivity: ChatActivityIndicator;
      readonly stdin: AsyncIterable<string> | undefined;
    }
  | {
      readonly kind: "exit";
      readonly code: number;
    };

/**
 * A start that failed when the prompt was given as an argument (`omega chat --model openai:gpt-4o-mini "hello"`).
 * That launch is one turn with no session after it, so setup mode's `/retry-start` and `/exit` cannot be typed:
 * the screen says what went wrong and the fix, and that the message was not sent, and the command exits 1.
 * A missing credential's fix is `omega setup` (or the vendor's key variable), then the same command again; a
 * start that needs other flags (no backend, an unknown backend or model) lists its own fixes.
 */
export function formatOneShotStartupFailure(
  context: Pick<ChatStartupFailureContext, "backend">,
  actionable: ChatStartupActionableFailure,
): string {
  const lines = ["", `  ⚠ Omega can't chat yet: ${actionable.summary}`];
  if (actionable.fixes[0]?.label === "next") {
    const width = actionable.fixes.reduce((max, fix) => Math.max(max, fix.label.length), 0);
    lines.push(...actionable.fixes.map((fix) => `      ${fix.label.padEnd(width)}  ${fix.text}`));
  } else {
    lines.push(`  Fix: ${oneShotCredentialFix(context.backend)}`);
  }
  lines.push("  The message was not sent.", "");
  return lines.join("\n");
}

/** `run \`omega setup\` (or set OPENAI_API_KEY), then run this command again.` The gateway needs an endpoint, not a key. */
function oneShotCredentialFix(backend: string): string {
  const entry = chatProviderCatalogEntryForBackend(backend);
  if (entry?.credential === "gateway") return `${GATEWAY_ENDPOINT_FIX}, then run this command again.`;
  const env = entry?.apiKeyEnv;
  const alternative =
    env === undefined
      ? ""
      : entry?.credential === "service-account"
        ? ` (or point ${env} at a service-account key file)`
        : ` (or set ${env})`;
  return `run \`omega setup\`${alternative}, then run this command again.`;
}

/**
 * The `--json` twin: the last record of a one-shot launch whose start failed, after the `setupRequired` record.
 * Its `next` holds shell commands only (setup mode's `/retry-start` and `/exit` have no session to be typed into).
 */
export function oneShotStartupFailureRecord(
  context: Pick<ChatStartupFailureContext, "backend">,
  actionable: ChatStartupActionableFailure,
  prompt: string,
): Record<string, unknown> {
  const flagFix = actionable.fixes[0]?.label === "next";
  const entry = chatProviderCatalogEntryForBackend(context.backend);
  const login = entry?.credential === "omega-connect" ? [`omega login ${entry.backend} --api-key`] : [];
  const setup = entry?.credential === "gateway" ? [] : ["omega setup"];
  return {
    turn: 1,
    input: prompt,
    error: actionable.summary,
    recovery: {
      protocol: "omega-chat-one-shot-startup-failure/v0",
      status: "not-sent",
      summary: "The message was not sent, and chat has exited.",
      fix: flagFix ? actionable.fixes.map((fix) => `${fix.label}: ${fix.text}`).join("; ") : oneShotCredentialFix(context.backend),
      next: flagFix ? [] : [...login, ...setup],
    },
  };
}

export async function resolveChatCommandStartup(
  args: readonly string[],
  io: ChatCommandIo,
  quitCommands: ReadonlySet<string>,
  options: { readonly oneShot?: boolean; readonly prompt?: string } = {},
): Promise<ChatCommandStartupResult> {
  const startupJson = hasFlag(args, "--json");
  const startupActivityEnabled = !startupJson && isInteractiveChatIo(io) && isChatOutputTty(io);
  const startupActivityMaxWidth = chatOutputColumns(io);
  const startupActivity = createChatActivityIndicator({
    io,
    enabled: startupActivityEnabled,
    label: "starting omega chat",
    hint: "loading backend",
    ...(startupActivityMaxWidth !== undefined ? { maxWidth: startupActivityMaxWidth } : {}),
  });
  startupActivity.start();

  const runtimeOptions = { keylessScriptRefusal: true }; // a one-shot or --json launch never answers on the implicit echo; never the TUI
  let startup = await resolveChatStartupRuntime(args, io, runtimeOptions);
  let continuation: AsyncIterable<string> | undefined;
  while (!startup.ok) {
    startupActivity.stop();
    // A script launch with no model fails before any fake echo output; the fix goes to stderr, stdout stays clean.
    const keylessDetail = startup.context.guidance?.detail;
    if (keylessDetail !== undefined && isKeylessFallbackRefusal(keylessDetail)) {
      (io.stderr ?? process.stderr).write(`${keylessDetail}\n`);
      return { kind: "exit", code: 1 };
    }
    // A one-shot launch has no session after a failed start: a human gets the one-shot screen, --json a
    // setupRequired record with what failed and then a record whose next steps are shell commands.
    if (options.oneShot === true) {
      writeOut(
        io,
        startup.context.json
          ? `${JSON.stringify(oneShotSetupRequiredRecord(startup.context))}\n${JSON.stringify(oneShotStartupFailureRecord(startup.context, startup.actionable, options.prompt ?? ""))}\n`
          : formatOneShotStartupFailure(startup.context, startup.actionable),
      );
      return { kind: "exit", code: chatStartupFailureExitCode(startup.context) }; // 2 for a backend name it does not know
    }
    const shellIo = continuation === undefined ? io : { ...io, stdin: continuation };
    continuation = undefined; // While the remediation shell runs, it owns the input iterator.
    const remediationCode = await runChatStartupRemediationShell({
      args,
      io: shellIo,
      context: startup.context,
      message: startup.message,
      actionable: startup.actionable,
      quitCommands,
      onRetryInput: (stdin) => { continuation = stdin; }
    });
    if (remediationCode !== CHAT_STARTUP_RETRY_EXIT_CODE) {
      return { kind: "exit", code: remediationCode };
    }
    try {
      startupActivity.setLabel("starting omega chat", "loading backend");
      startupActivity.start();
      startup = await resolveChatStartupRuntime(args, io, runtimeOptions);
    } catch (error) {
      // No session will take over the stream if re-resolution throws.
      closeStartupInput(continuation);
      throw error;
    }
  }

  const choiceLine = startup.runtime.storedChoiceLine;
  if (choiceLine !== undefined) {
    startupActivity.stop();
    // Beside the answer on stderr for a script; at a terminal on the stream the activity line was on, so neither cuts the other.
    if (startupActivityEnabled) writeOut(io, `  ${choiceLine}\n`);
    else (io.stderr ?? process.stderr).write(`omega: ${choiceLine}\n`);
  }
  return { kind: "ready", startup, startupActivity, stdin: continuation };
}

function closeStartupInput(stdin: AsyncIterable<string> | undefined): void {
  try { void Promise.resolve(stdin?.[Symbol.asyncIterator]().return?.()).catch(() => undefined); } catch { /* closed */ }
}

/**
 * The first `--json` record of a one-shot launch whose start failed: what failed, for which backend and model. Setup
 * mode's receipt (`omega-chat-setup-required-guidance/v0`) also lists the slash commands of setup mode, its action
 * plan and the live-terminal states; a one-shot has no session to type them into, so this record keeps only the
 * plain fields and says so with its own protocol.
 */
export function oneShotSetupRequiredRecord(
  context: Pick<ChatStartupFailureContext, "backend" | "model" | "projectId" | "workspaceRoot" | "guidance">,
): { readonly setupRequired: Record<string, unknown> } {
  const guidance = context.guidance, backend = guidance?.backend ?? context.backend;
  // An unknown backend name is shown only as the card shows it: never a key given in its place.
  const unknown = chatStartupFailureExitCode(context) === 2 ? chatBackendNameForCard(backend, () => backend, (text) => text) : backend;
  return {
    setupRequired: {
      protocol: "omega-chat-one-shot-setup-required/v0",
      status: "setup-required",
      ...(guidance !== undefined ? { cause: guidance.cause } : {}),
      project: guidance?.project ?? context.projectId,
      workspace: guidance?.workspace ?? context.workspaceRoot,
      backend: unknown,
      model: unknown !== backend && (guidance?.model ?? context.model) === backend ? unknown : guidance?.model ?? context.model, // a model defaulted to the backend's name
      ...(guidance?.detail !== undefined ? { detail: unknown === backend ? guidance.detail : `unknown custom provider: ${unknown}` } : {}),
    },
  };
}

import { isKeylessFallbackRefusal } from "../chat/backend-resolution.js"; // appended so no line above moves
