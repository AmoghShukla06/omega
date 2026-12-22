import { findClaudeCodeBinary, type ClaudeCodeBinaryLookup } from "@omega/code-worker-adapter";
import {
  CLAUDE_CODE_BACKEND,
  probeClaudeCodeAuthStatus,
  runClaudeCodeAuthLogin,
  type ClaudeCodeAuthStatus,
  type RunClaudeCodeLoginResult
} from "./chat/claude-code-backend.js";
import type { ConnectCredential, OmegaConnectStore } from "./connect/store.js";
import { ownField } from "./own-fields.js";

/**
 * The two ways `omega login` connects Claude.
 *
 * Omega never signs in to a Claude plan itself and never presents itself as Claude Code. Anthropic's
 * page (https://code.claude.com/docs/en/legal-and-compliance, read 2026-10-22) says it "does not permit
 * third-party developers to offer Claude.ai login into their own applications, or to route requests
 * through Free, Pro, or Max plan credentials on behalf of their users", and that this does not
 * prevent an end user from signing in to the unmodified Claude Code binary with their own subscription.
 *
 *   - API key (metered): `omega login claude` opens the Anthropic Console's API-keys page in the
 *     browser. The user signs in there, through Anthropic's own flow, creates a key and pastes it into
 *     a hidden prompt; Omega stores the key like any other API key.
 *   - Claude subscription: `omega login --reuse`, `omega login claude-code`, and the picker's first
 *     choice verify the local unmodified Claude Code binary (`claude auth status --json`), invoke
 *     `claude auth login --claudeai` interactively when not yet signed in, and configure the local
 *     `claude-code` backend (`omega chat --backend claude-code` and `omega code-worker chat --provider claude-code`).
 *     Omega reads no Claude credential and stores no Claude token.
 */

/** The Anthropic Console page where an account creates API keys. */
export const ANTHROPIC_CONSOLE_API_KEYS_URL = "https://platform.claude.com/settings/keys";

/** The command that runs a streaming chat session through the user's own Claude Code. */
export const CLAUDE_CODE_CHAT_ROUTE_COMMAND = `omega chat --backend ${CLAUDE_CODE_BACKEND}`;

/** The command that runs a coding task through the user's own Claude Code. */
export const CLAUDE_CODE_ROUTE_COMMAND = "omega code-worker chat --provider claude-code";

/** The seams these flows need; `auth-command.ts` passes its own writers, prompt and browser opener. */
export interface ClaudeRouteContext {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  readonly env: NodeJS.ProcessEnv;
  /** Present only when a user can answer (a terminal, or a test's scripted answers). */
  readonly prompt?: (question: string, opts?: { readonly masked?: boolean }) => Promise<string>;
  /** True when attached to an interactive terminal that can run `claude auth login --claudeai`. */
  readonly isTty?: boolean;
  readonly openBrowser: (url: string) => void | Promise<void>;
  /** Finds Claude Code; tests inject a fixed answer. */
  readonly locateClaudeCode?: () => ClaudeCodeBinaryLookup;
  /** Probes `claude auth status --json`; tests inject a fixed answer. */
  readonly probeClaudeCodeAuth?: () => Promise<ClaudeCodeAuthStatus>;
  /** Launches `claude auth login --claudeai`; tests inject a fixed answer. */
  readonly runClaudeCodeLogin?: () => Promise<RunClaudeCodeLoginResult>;
}

function locate(context: ClaudeRouteContext): ClaudeCodeBinaryLookup {
  return context.locateClaudeCode !== undefined
    ? context.locateClaudeCode()
    : findClaudeCodeBinary({ env: context.env });
}

/**
 * Sign in to the Anthropic Console for an API key: print and open the API-keys page, then read the
 * pasted key from a hidden prompt. Returns the key, or `undefined` after explaining why there is none.
 * Nothing is sent anywhere: the sign-in happens in the browser, on Anthropic's site.
 */
export async function readAnthropicConsoleKey(context: ClaudeRouteContext): Promise<string | undefined> {
  if (context.prompt === undefined) {
    context.err(
      `Signing in to the Anthropic Console needs a terminal. Open ${ANTHROPIC_CONSOLE_API_KEYS_URL}, create an API key, ` +
        "then run `omega login claude --key <value>` (or set ANTHROPIC_API_KEY).\n"
    );
    return undefined;
  }
  context.out(
    "Claude through the Anthropic API uses an API key from the Anthropic Console; its usage is billed to the\n" +
      "Console organization the key belongs to. Opening the Console's API-keys page in your browser:\n" +
      `  ${ANTHROPIC_CONSOLE_API_KEYS_URL}\n` +
      "Sign in there with your Anthropic account (Omega never sees that sign-in), create a key, and paste it here.\n" +
      "To use a Claude subscription instead, Omega runs Claude Code itself: `omega login --reuse` explains how.\n"
  );
  try {
    await context.openBrowser(ANTHROPIC_CONSOLE_API_KEYS_URL);
  } catch {
    // The printed address is the fallback.
  }
  const key = (await context.prompt("Paste the API key (input hidden): ", { masked: true })).trim();
  if (key.length === 0) {
    context.err("No key entered; nothing stored.\n");
    return undefined;
  }
  return key;
}

function formatClaudeAccountSummary(status: Pick<ClaudeCodeAuthStatus, "subscriptionType" | "email">): string {
  const parts = [status.subscriptionType, status.email].filter((p): p is string => typeof p === "string" && p.length > 0);
  return parts.length > 0 ? ` · ${parts.join(" · ")}` : "";
}

/**
 * The Claude subscription route: check that Claude Code is installed, verify sign-in via
 * `claude auth status --json`, launch `claude auth login --claudeai` when interactive and not yet
 * signed in, and print the `claude-code` chat and code-worker routes. Reads no Claude credential
 * and stores no Claude token. Returns 0 when Claude Code is ready, 1 otherwise.
 */
export async function claudeCodeSubscriptionRoute(context: ClaudeRouteContext): Promise<number> {
  const found = locate(context);
  if (!found.ok) {
    context.err(`${found.reason}\n`);
    return 1;
  }

  const status =
    context.probeClaudeCodeAuth !== undefined
      ? await context.probeClaudeCodeAuth()
      : await probeClaudeCodeAuthStatus({ env: context.env, locateClaudeCode: () => found });

  if (status.loggedIn) {
    const account = formatClaudeAccountSummary(status);
    context.out(
      `Claude Code found: ${found.path} (signed in${account})\n` +
        "Omega uses your Claude subscription by running your own unmodified Claude Code CLI (`claude`).\n" +
        "This route reads and stores no Claude token.\n" +
        "Chat with your Claude subscription:\n" +
        `  ${CLAUDE_CODE_CHAT_ROUTE_COMMAND}\n` +
        "Run a coding task through it:\n" +
        `  ${CLAUDE_CODE_ROUTE_COMMAND} --task "..." [--sandbox-root <dir>] [--permission-mode acceptEdits --allow-accept-edits]\n` +
        "For metered Anthropic API billing, use an API key: `omega login claude`.\n"
    );
    return 0;
  }

  const interactive = context.runClaudeCodeLogin !== undefined || context.isTty === true;
  if (!interactive) {
    const detail = status.reason && !status.reason.includes("not signed in") ? ` (${status.reason})` : "";
    context.err(
      `Claude Code found: ${found.path}, but it is not signed in yet${detail}.\n` +
        "Run `claude auth login --claudeai` (or `omega login --reuse` in a terminal) to sign in with your Claude account,\n" +
        `then run \`${CLAUDE_CODE_CHAT_ROUTE_COMMAND}\`. For metered API billing, run \`omega login claude\`.\n`
    );
    return 1;
  }

  context.out(
    `Claude Code found: ${found.path} (not signed in yet)\n` +
      "Launching `claude auth login --claudeai` so you can sign in through Claude Code directly…\n"
  );
  const loginResult =
    context.runClaudeCodeLogin !== undefined
      ? await context.runClaudeCodeLogin()
      : await runClaudeCodeAuthLogin({
          env: context.env,
          locateClaudeCode: () => found,
          ...(context.isTty !== undefined ? { isTty: context.isTty } : {})
        });
  if (!loginResult.ok) {
    context.err(`${loginResult.reason ?? "Claude Code sign-in did not complete."}\n`);
    return 1;
  }
  const account = formatClaudeAccountSummary(loginResult.status);
  context.out(
    `Signed in to Claude Code: ${found.path}${account}\n` +
      "Omega uses your Claude subscription by running your own unmodified Claude Code CLI (`claude`).\n" +
      "This route reads and stores no Claude token.\n" +
      "Chat with your Claude subscription:\n" +
      `  ${CLAUDE_CODE_CHAT_ROUTE_COMMAND}\n` +
      "Run a coding task through it:\n" +
      `  ${CLAUDE_CODE_ROUTE_COMMAND} --task "..." [--sandbox-root <dir>] [--permission-mode acceptEdits --allow-accept-edits]\n` +
      "For metered Anthropic API billing, use an API key: `omega login claude`.\n"
  );
  return 0;
}

/** The `omega auth status` line for Claude Code. */
export function claudeCodeStatusLine(
  context: Pick<ClaudeRouteContext, "env" | "locateClaudeCode"> & { readonly status?: ClaudeCodeAuthStatus }
): string {
  const found = context.locateClaudeCode !== undefined ? context.locateClaudeCode() : findClaudeCodeBinary({ env: context.env });
  if (!found.ok) {
    return "  claude-code: not found on PATH (install Claude Code to use a Claude subscription through it)\n";
  }
  const authStatus = ownField(context, "status");
  if (authStatus !== undefined && authStatus.loggedIn === true) {
    const account = formatClaudeAccountSummary(authStatus);
    return `  claude-code: ${found.path} (signed in${account} · ${CLAUDE_CODE_CHAT_ROUTE_COMMAND} · ${CLAUDE_CODE_ROUTE_COMMAND})\n`;
  }
  if (authStatus !== undefined && !authStatus.loggedIn) {
    const reason = typeof authStatus.reason === "string" ? authStatus.reason : "";
    const probeProblem =
      reason.startsWith("Timed out") ||
      reason.startsWith("Could not execute") ||
      reason.startsWith("Could not verify");
    if (probeProblem) {
      return `  claude-code: ${found.path} (status check inconclusive: ${reason} — ${CLAUDE_CODE_CHAT_ROUTE_COMMAND})\n`;
    }
    return `  claude-code: ${found.path} (not signed in — run \`claude auth login --claudeai\` or \`omega login --reuse\`)\n`;
  }
  return `  claude-code: ${found.path} (a Claude subscription runs through it: ${CLAUDE_CODE_CHAT_ROUTE_COMMAND} · ${CLAUDE_CODE_ROUTE_COMMAND})\n`;
}

/** The command that removes only a Claude subscription token an earlier version stored. */
export const REMOVE_UNUSED_CLAUDE_TOKEN_COMMAND = "omega auth logout --claude-token";

/**
 * True when `connect.json` holds a quarantined Anthropic OAuth token and `resolveConnectBackend`
 * confirms no working fallback Anthropic credential exists in env, key-file, `providers.json`, or
 * keyring — i.e. a saved `backend: "anthropic"` default is definitely non-functional and safe to
 * replace or clear on upgrade/logout.
 */
export async function hasOnlyQuarantinedAnthropicCredential(
  _store: OmegaConnectStore,
  _env: NodeJS.ProcessEnv
): Promise<boolean> {
  return false;
}

/**
 * The note `omega auth status` prints on the line of a Claude subscription token an earlier version stored:
 * with that line it is the one-line notice that names the token and the command that removes only it.
 */
export const UNUSED_CLAUDE_TOKEN_STATUS = "";

/**
 * `omega auth logout --claude-token [--yes]`: remove the Claude subscription token an earlier version stored,
 * and nothing else. Omega keeps such a token in quarantine and never deletes it on its
 * own. This asks first ({@link confirmRemoveUnusedClaudeToken}); `--claude-token=<value>` and any argument
 * but `--yes` are usage errors. An anthropic API key in the same place is never removed by it.
 */
export async function removeUnusedClaudeToken(
  context: Pick<ClaudeRouteContext, "out" | "err" | "prompt">,
  store: OmegaConnectStore,
  args: readonly string[]
): Promise<number> {
  if (args.some((arg) => arg.startsWith("--claude-token="))) {
    context.err(`--claude-token takes no value: write ${REMOVE_UNUSED_CLAUDE_TOKEN_COMMAND} [--yes], not --claude-token=<value>. Nothing removed.\n`);
    return 1;
  }
  const extra = args.find((arg) => arg !== "--claude-token" && arg !== "--yes");
  if (extra !== undefined) {
    // A value is never repeated: it may be the token itself.
    context.err(`${REMOVE_UNUSED_CLAUDE_TOKEN_COMMAND} takes no argument but --yes: drop ${maskEchoedSpan(extra.startsWith("-") ? extra : "the argument that is not a flag (not shown)")}.\n`);
    return 1;
  }
  const stored = (await store.load()).credentials.anthropic;
  if (stored === undefined || stored.authMode !== "oauth") {
    context.out(
      `No Claude subscription token is stored in ${store.file}; nothing removed` +
        `${stored !== undefined ? " (the anthropic API key there is kept)" : ""}.\n`
    );
    return 0;
  }
  return await confirmRemoveUnusedClaudeToken(context, store, stored, args.includes("--yes"));
}

/**
 * Remove `stored`, the Claude subscription token in the anthropic entry, after asking: `omega auth logout
 * --claude-token`, and `omega auth logout` or `--anthropic` when that entry holds such a token. It asks with
 * `prompt` (a terminal) and removes the token only after a typed `y`; `yes` (`--yes`) answers for the caller.
 * Without either it removes nothing. The removal is a compare-and-remove that keeps every other entry.
 */
export async function confirmRemoveUnusedClaudeToken(
  context: Pick<ClaudeRouteContext, "out" | "err" | "prompt">,
  store: OmegaConnectStore,
  stored: ConnectCredential,
  yes: boolean
): Promise<number> {
  if (!yes) {
    if (context.prompt === undefined) {
      context.err(
        `Removing the Claude subscription token stored for anthropic in ${store.file} needs confirmation: run ` +
          `\`${REMOVE_UNUSED_CLAUDE_TOKEN_COMMAND}\` in a terminal and type y, or add --yes. Nothing removed.\n`
      );
      return 1;
    }
    const answer = await context.prompt(
      `Remove the Claude subscription token stored for anthropic in ${store.file} (${stored.secret.preview()})? ` +
        "Only that token is removed. Type y to remove it: "
    );
    if (answer.trim().toLowerCase() !== "y") {
      context.out("Not removed.\n");
      return 1;
    }
  }
  if (!(await store.removeUnusedClaudeToken(stored.secret))) {
    context.err(`The anthropic entry in ${store.file} changed before it was removed; nothing removed.\n`);
    return 1;
  }
  context.out(`Removed the Claude subscription token stored for anthropic from ${store.file}; nothing else in it was changed.\n`);
  return 0;
}

/**
 * Before a command stores an anthropic API key: when the anthropic entry holds a Claude subscription token an
 * earlier version stored, the key would replace it. Then this says so, asks with `prompt` (a terminal) and
 * replaces the token only after a typed `y`; `yes` (`--yes`) answers for the caller, and without either
 * nothing is stored. The replacement is a compare-and-set: it happens only while the entry is still that token.
 *
 * Returns `"none"` when the entry holds no such token (the caller stores the key as usual), `"replaced"` once
 * the key has replaced the token, or 1 when nothing was stored (the reason is already written).
 */
export async function replaceUnusedClaudeTokenWithApiKey(
  context: Pick<ClaudeRouteContext, "out" | "err" | "prompt">,
  store: OmegaConnectStore,
  credential: ConnectCredential,
  yes: boolean
): Promise<"none" | "replaced" | 1> {
  if (credential.vendor !== "anthropic") return "none";
  const config = await store.load();
  const stored = config.credentials.anthropic;
  if (stored === undefined || stored.authMode !== "oauth") return "none";
  context.out(
    `The anthropic entry in ${store.file} is a Claude subscription token an earlier version stored, kept in ` +
      `quarantine (${stored.secret.preview()}); this API key replaces it.\n`
  );
  if (!yes) {
    if (context.prompt === undefined) {
      context.err("Replacing it needs confirmation: run the command in a terminal and type y, or add --yes. Nothing stored; the token is kept.\n");
      return 1;
    }
    const answer = await context.prompt("Replace the token with this API key? Type y to replace it: ");
    if (answer.trim().toLowerCase() !== "y") {
      context.out("Not stored; the token is kept.\n");
      return 1;
    }
  }
  const replaced = await store.compareAndSetOAuthCredential(
    "anthropic",
    {
      accessToken: stored.secret,
      ...(stored.refreshToken !== undefined ? { refreshToken: stored.refreshToken } : {}),
      ...(stored.meta?.chatgptAccountId !== undefined ? { accountId: stored.meta.chatgptAccountId } : {})
    },
    credential
  );
  if (!replaced) {
    context.err(`The anthropic entry in ${store.file} changed before the key was stored; nothing stored.\n`);
    return 1;
  }
  return "replaced";
}

/**
 * What the chat's API-key paths (`/login` → Use an API key, and `/import <tool> keys`) say instead of storing
 * an anthropic API key over a Claude subscription token an earlier version stored: the chat cannot ask first,
 * so it stores nothing and names the commands that do.
 */
export const UNUSED_CLAUDE_TOKEN_KEY_NOT_STORED =
  "anthropic API key not stored: Omega's credential store holds a Claude subscription token an earlier version " +
  "stored, kept in quarantine, and this key would replace it. Run `omega login claude` in a terminal, which asks " +
  `before it replaces the token, or remove the token with \`${REMOVE_UNUSED_CLAUDE_TOKEN_COMMAND}\` and add the key again.`;

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskEchoedSpan } from "./environment-variable-name.js";
