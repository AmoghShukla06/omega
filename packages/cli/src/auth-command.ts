import { lstatSync, readFileSync } from "node:fs";
import { resolveOneKeyGateway } from "@omega/core";
import { gatewayCompletionsBaseUrl } from "./gateway-auth-store.js";
import { createInterface } from "node:readline";
import { defaultOpenBrowser } from "./open-browser.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import {
  OmegaConnectStore,
  isTosAcknowledgedForVendor,
  isUnusedClaudeToken,
  type ConnectCredential,
  type ConnectVendor
} from "./connect/store.js";
import { CONNECT_VENDORS, defaultModelForVendor, resolveConnectBackend, vendorEnvApiKey, vendorForBackend } from "./connect/backend.js";
import {
  persistDefaultUserChatBackend,
  pickChatConfig,
  projectChatConfigPath,
  repairDefaultUserChatBackendOnLogout
} from "./chat/config.js";
import { OmegaProviderStore } from "./providers/provider-store.js";
import { getProviderCredential, normalizeProviderId, removeProviderCredential } from "./auth/keyring.js";
import {
  CONNECT_OAUTH_PROVIDERS,
  CONNECT_OAUTH_VENDORS,
  normalizeEnterpriseHost,
  resolveOAuthProviderConfig
} from "./connect/providers.js";
import { localServerLine, resolveVendorArgument, UNKNOWN_VENDOR_EXIT_CODE, unknownVendorMessage, vendorListText, vendorNameFlag } from "./connect/vendor-argument.js";
import { checkManagedLoginPolicy, loadManagedSettings, type ManagedLoginMethod } from "./chat/managed-settings.js";
import { getTelemetryClient } from "./telemetry/index.js";
import {
  OAuthError,
  resolveOAuthFlowVariant,
  runCodePasteLogin,
  runDeviceCodeLogin,
  runOAuthLogin,
  type DevicePromptInfo
} from "./connect/oauth-flow.js";
import { readCodexCredential, readOpenCodeCredential } from "./connect/foreign-readers.js";
import type { ClaudeCodeBinaryLookup } from "@omega/code-worker-adapter";
import {
  CLAUDE_CODE_BACKEND,
  CLAUDE_CODE_DEFAULT_MODEL,
  probeClaudeCodeAuthStatus,
  type ClaudeCodeAuthStatus,
  type RunClaudeCodeLoginResult
} from "./chat/claude-code-backend.js";
import {
  NO_CLAUDE_BROWSER_LOGIN,
  claudeCodeStatusLine,
  claudeCodeSubscriptionRoute,
  confirmRemoveUnusedClaudeToken,
  hasOnlyQuarantinedAnthropicCredential,
  readAnthropicConsoleKey,
  removeUnusedClaudeToken,
  replaceUnusedClaudeTokenWithApiKey,
  UNUSED_CLAUDE_TOKEN_STATUS,
  type ClaudeRouteContext
} from "./auth-claude-routes.js";

/** Minimal IO seam so tests drive auth/setup deterministically (no real stdin/TTY/browser/network). */
export interface AuthCommandIo {
  readonly stdout: { write(value: string): boolean };
  /** Where a refusal goes when the command exits non-zero; absent, it goes to `stdout` as before. */
  readonly stderr?: { write(value: string): boolean };
  readonly env?: NodeJS.ProcessEnv;
  readonly store?: OmegaConnectStore;
  /**
   * Reads one line (a pasted key / a y-n answer). Tests inject scripted answers. The subscription terms
   * question passes `opts.notice`, the unwrapped notice the question is about, so a surface that draws
   * its own card (the chat TUI) can show it there; the question text already contains it, wrapped.
   */
  readonly prompt?: (question: string, opts?: { readonly masked?: boolean; readonly notice?: string }) => Promise<string>;
  readonly isTty?: boolean;
  /**
   * Terminal width the subscription terms notice is wrapped to. Absent: the width of `stdout` when it is
   * a terminal; otherwise the notice is one unwrapped line, so a log or pipe never gets a fixed hard wrap.
   */
  readonly columns?: number;
  /** OAuth seams (injected by tests): browser opener, fetch, clock, and a direct callback driver. */
  readonly openBrowser?: (url: string) => void | Promise<void>;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly pollIntervalMs?: number;
  readonly onDevicePrompt?: (info: DevicePromptInfo) => void | Promise<void>;
  /** Project/workspace root for setup flows that need chat config parity. */
  readonly workspaceRoot?: string;
  readonly autoCallback?: (authorizeUrl: string, redirectUri: string) => { code?: string; state?: string };
  /** Codex credential reader override (tests inject fixtures instead of the real file). */
  readonly readCodex?: typeof readCodexCredential;
  /** OpenCode credential reader override (tests inject fixtures instead of the real file). */
  readonly readOpenCode?: typeof readOpenCodeCredential;
  /** False when `prompt` only handles terms cards (TUI) and cannot read a pasted OAuth code. */
  readonly supportsCodePastePrompt?: boolean;
  /**
   * Finds the user's Claude Code binary for the Claude subscription route (tests inject a fixed answer).
   * Omega never reads Claude Code's credentials.
   */
  readonly locateClaudeCode?: () => ClaudeCodeBinaryLookup;
  /** Probes `claude auth status --json` (tests inject a fixed answer). */
  readonly probeClaudeCodeAuth?: () => Promise<ClaudeCodeAuthStatus>;
  /** Launches `claude auth login --claudeai` (tests inject a fixed answer). */
  readonly runClaudeCodeLogin?: () => Promise<RunClaudeCodeLoginResult>;
}

const VENDORS: readonly ConnectVendor[] = CONNECT_VENDORS;

function writeOut(io: AuthCommandIo, text: string): void {
  io.stdout.write(text);
}

/** A refusal: standard error when the caller gave one (the `omega` binary does), so stdout stays the command's output. */
function writeErr(io: AuthCommandIo, text: string): void {
  (io.stderr ?? io.stdout).write(text);
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === flag && i + 1 < args.length) {
      return args[i + 1];
    }
    if (arg !== undefined && arg.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1);
    }
  }
  return undefined;
}

/**
 * Resolve the vendor for a command that WRITES the credential store.
 *
 * Returns the vendor, or `undefined` when the operator named one that does not exist — the caller
 * must then refuse before touching the store. An absent vendor is still the documented default.
 */
function vendorFromArgs(args: readonly string[]): ConnectVendor | undefined {
  const resolved = resolveVendorArgument(args);
  return resolved.kind === "unknown" ? undefined : resolved.kind === "vendor" ? resolved.vendor : "anthropic";
}

/** The token the operator typed in vendor position when it names no known vendor. */
function unknownVendorToken(args: readonly string[]): string | undefined {
  const resolved = resolveVendorArgument(args);
  return resolved.kind === "unknown" ? resolved.token : undefined;
}

// ONE shared readline interface for an entire interactive command. Creating + closing a fresh
// interface per prompt leaves stdin paused after the first close, so the next prompt's callback
// never fires (the `omega setup` hang). We reuse a single interface and close it once, in a finally.
let sharedRl: ReturnType<typeof createInterface> | undefined;
let sharedMuted = false;

function sharedInterface(): ReturnType<typeof createInterface> {
  if (sharedRl === undefined) {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    // Mask typed characters when sharedMuted is set; the callback writes the final newline on Enter.
    (rl as unknown as { _writeToOutput(value: string): void })._writeToOutput = (value: string) => {
      if (sharedMuted) {
        return;
      }
      process.stdout.write(value);
    };
    sharedRl = rl;
  }
  return sharedRl;
}

/** Thrown by {@link readLine} when the user interrupts (Ctrl-C / SIGINT) or closes stdin (Ctrl-D / EOF). */
export class PromptInterruptedError extends Error {
  readonly signal: "SIGINT" | "EOF";
  constructor(signal: "SIGINT" | "EOF") {
    super(signal === "SIGINT" ? "Prompt interrupted (SIGINT)." : "Prompt closed (EOF).");
    this.name = "PromptInterruptedError";
    this.signal = signal;
  }
}

/** Real interactive line reader (masked input hides a pasted key). Reuses one shared interface. */
export async function readLine(question: string, opts?: { readonly masked?: boolean }): Promise<string> {
  const rl = sharedInterface();
  // Pass `question` directly to `rl.question` so readline's initial `\x1b[1G\x1b[0J` refresh redraws
  // the prompt rather than wiping a manually written prompt off the line. `rl.question` renders the
  // prompt synchronously, so enabling `sharedMuted` immediately afterwards keeps the prompt visible
  // while hiding every typed or pasted secret character until Enter.
  sharedMuted = false;
  return await new Promise<string>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      rl.off("SIGINT", onSigint);
      rl.off("close", onClose);
    };
    const onSigint = (): void => {
      if (settled) return;
      settled = true;
      sharedMuted = false;
      cleanup();
      process.stdout.write("\n");
      closeInteractivePrompt();
      reject(new PromptInterruptedError("SIGINT"));
    };
    const onClose = (): void => {
      if (settled) return;
      settled = true;
      sharedMuted = false;
      cleanup();
      process.stdout.write("\n");
      sharedRl = undefined;
      reject(new PromptInterruptedError("EOF"));
    };
    rl.once("SIGINT", onSigint);
    rl.once("close", onClose);
    rl.question(question, (answer) => {
      if (settled) return;
      settled = true;
      sharedMuted = false;
      cleanup();
      if (opts?.masked) {
        process.stdout.write("\n");
      }
      resolve(answer.trim());
    });
    if (opts?.masked === true) {
      sharedMuted = true;
    }
  });
}

/** Close the shared interactive interface (call in a finally so the process can exit). */
export function closeInteractivePrompt(): void {
  if (sharedRl !== undefined) {
    sharedRl.close();
    sharedRl = undefined;
    sharedMuted = false;
  }
}

/** Open the system browser to a URL (macOS `open`, Linux `xdg-open`, Windows `start`). Best-effort. */
export { defaultOpenBrowser };

/** `omega auth <login|status|logout>`. */
export async function authCommand(args: readonly string[], io: AuthCommandIo): Promise<number> {
  if (hasFlag(args, "--help") || hasFlag(args, "-h") || args.length === 0) {
    writeOut(io, authHelp());
    return 0;
  }
  const sub = args[0];
  const rest = args.slice(1);
  const env = io.env ?? process.env;
  const store = io.store ?? new OmegaConnectStore({ env });

  try {
    if (sub === "status") {
      return await authStatus(io, store, env, rest);
    }
    if (sub === "logout") {
      return await authLogout(io, store, env, rest);
    }
    if (sub === "login") {
      const code = await authLogin(io, store, env, rest);
      const vendor = vendorFromArgs(rest);
      const method = hasFlag(rest, "--device") || hasFlag(rest, "--headless")
        ? "oauth-device"
        : hasFlag(rest, "--oauth") || hasFlag(rest, "--browser") || hasFlag(rest, "--reuse")
          ? "oauth-browser"
          : "api-key";
      getTelemetryClient({ env }).capture("tui_login_completed", {
        ...(vendor !== undefined ? { provider: vendor } : {}),
        auth_method: method,
        success: code === 0,
        surface: "cli"
      });
      return code;
    }
    writeErr(io, `Unknown auth subcommand: ${maskEchoedSpan(sub)}\n\n${authHelp()}`);
    return 1;
  } catch (error) {
    if (error instanceof PromptInterruptedError) {
      writeOut(io, "Cancelled; nothing stored.\n");
      return error.signal === "SIGINT" ? 130 : 1;
    }
    throw error;
  } finally {
    // Close the shared interactive interface if any prompt opened it (no-op when tests inject prompts).
    if (io.prompt === undefined) {
      closeInteractivePrompt();
    }
  }
}

const LOGIN_VALUE_FLAGS = new Set(["--key", "--enterprise-url", "--client-id", "--org"]);
const LOGIN_BOOL_FLAGS = new Set([
  "--api-key",
  "--reuse",
  "--oauth",
  "--yes",
  "--pair",
  "--accept-subscription-terms",
  "--device",
  "--headless",
  "--browser",
  "--default",
  "--set-default",
  "--help",
  "-h"
]);

function isClaudeCodeLoginAlias(token: string): boolean {
  const lower = token.trim().toLowerCase();
  return lower === "claude-code" || lower === "claude-sub" || lower === "claude-subscription";
}

function targetsClaudeCodeBackend(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined || arg === "--") break;
    if (arg.startsWith("-")) {
      const eq = arg.indexOf("=");
      const flag = eq > 0 ? arg.slice(0, eq) : arg;
      if (LOGIN_VALUE_FLAGS.has(flag)) {
        const val = eq > 0 ? arg.slice(eq + 1) : args[i + 1];
        if (eq < 0 && args[i + 1] !== undefined) i += 1;
        if ((flag === "--vendor" || flag === "--provider") && val !== undefined && isClaudeCodeLoginAlias(val)) {
          return true;
        }
        continue;
      }
      if (flag.startsWith("--") && eq < 0 && isClaudeCodeLoginAlias(flag.slice(2))) {
        return true;
      }
      continue;
    }
    if (isClaudeCodeLoginAlias(arg)) {
      return true;
    }
  }
  return false;
}

function unknownLoginFlag(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined || arg === "--") break;
    if (!arg.startsWith("-")) continue;
    const eq = arg.indexOf("=");
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    if (LOGIN_VALUE_FLAGS.has(flag)) {
      if (eq < 0 && args[i + 1] !== undefined) i += 1;
      continue;
    }
    if (LOGIN_BOOL_FLAGS.has(flag) && eq < 0) continue;
    if (flag.startsWith("--") && eq < 0 && (vendorForBackend(flag.slice(2)) !== undefined || isClaudeCodeLoginAlias(flag.slice(2)))) continue;
    return arg;
  }
  return undefined;
}

/**
 * `omega login` — the smooth, Hermes-style entry point. With no args it offers a one-screen choice
 * (Claude subscription through Claude Code / Anthropic API key from the Console / OpenAI API key) and
 * runs it; with a vendor or method flag it goes straight there. It is a thin front-end over `auth login`
 * so all the gating, redaction, and storage stay in one place.
 *
 *   omega login                         interactive picker
 *   omega login claude | anthropic      → Anthropic Console sign-in in the browser, then paste a key
 *   omega login --reuse                 → the Claude subscription route: check Claude Code is installed
 *   omega login anthropic --api-key     → store an Anthropic API key
 *   omega login openai --api-key        → store an OpenAI API key
 *
 * Omega never signs in to a Claude plan and never presents itself as Claude Code (F-L04-03, decision
 * D1); see `auth-claude-routes.ts`.
 */
export async function loginCommand(args: readonly string[], io: AuthCommandIo): Promise<number> {
  // W3-06: SSH-safe pairing login. Delegates the whole `--pair` surface to the pairing primitive
  // (no loopback browser, no local port). Kept as a dynamic import so `omega login` stays lean.
  if (hasFlag(args, "--pair")) {
    const { runPairLogin } = await import("./chat/pair-login.js");
    return await runPairLogin(args, {
      stdout: io.stdout,
      ...(io.env !== undefined ? { env: io.env } : {}),
      ...(io.now !== undefined ? { now: io.now } : {}),
      ...(io.isTty !== undefined ? { isTty: io.isTty } : {})
    });
  }
  if (hasFlag(args, "--help") || hasFlag(args, "-h")) {
    writeOut(io, loginHelp());
    return 0;
  }

  const badLoginFlag = unknownLoginFlag(args);
  if (badLoginFlag !== undefined) {
    writeErr(io, `Unknown login option: ${maskEchoedSpan(badLoginFlag)}. Run \`omega login --help\` for supported flags.\n`);
    return 2;
  }

  // Handle `omega login claude-code` (or `--claude-code` / `claude-sub` / `claude-subscription`) directly as the Claude Code subscription route.
  if (targetsClaudeCodeBackend(args)) {
    if (hasFlag(args, "--api-key") || valueAfter(args, "--key") !== undefined) {
      writeErr(
        io,
        "claude-code uses your local Claude Code sign-in and takes no API key. Run `omega login claude-code` for your Claude subscription, or `omega login claude --api-key` for an Anthropic Console API key.\n"
      );
      return 2;
    }
    const env = io.env ?? process.env;
    const store = io.store ?? new OmegaConnectStore({ env });
    return await runClaudeCodeLoginAndPersist(io, store, env, hasFlag(args, "--default") || hasFlag(args, "--set-default"), args);
  }

  // A token in vendor position that names no vendor is refused HERE, before the method flag can
  // carry it into `auth login` as the default vendor. `omega login invalid-vendor --api-key --key X`
  // used to arrive at `auth login --anthropic --api-key --key X` and overwrite the real credential.
  const vendorArgument = resolveVendorArgument(args);
  if (vendorArgument.kind === "unknown") {
    writeErr(io, unknownVendorMessage(vendorArgument.token, "login", vendorNameFlag(args)));
    return UNKNOWN_VENDOR_EXIT_CODE; // 2, a usage error naming the closest vendors
  }

  // Explicit forms delegate straight to `auth login` (which auto-opens the browser or device flow for --oauth).
  const explicitVendor = vendorArgument.kind === "vendor" ? vendorArgument.vendor : undefined;
  const implicitOAuth =
    hasFlag(args, "--device") ||
    hasFlag(args, "--headless") ||
    hasFlag(args, "--browser") ||
    hasFlag(args, "--accept-subscription-terms") ||
    valueAfter(args, "--enterprise-url") !== undefined;
  const explicitMethod = hasFlag(args, "--api-key")
    ? "--api-key"
    : hasFlag(args, "--reuse")
      ? "--reuse"
      : hasFlag(args, "--oauth") || implicitOAuth
        ? "--oauth"
        : undefined;
  if (explicitVendor === "anthropic" && explicitMethod === undefined) {
    // `omega login claude`: the Anthropic Console, for a metered API key.
    const env = io.env ?? process.env;
    const store = io.store ?? new OmegaConnectStore({ env });
    try {
      return await anthropicConsoleLogin(io, store, env, valueAfter(args, "--key"), hasFlag(args, "--yes"));
    } finally {
      // The key prompt may have opened the shared readline on a terminal; close it so the CLI exits.
      if (io.prompt === undefined) closeInteractivePrompt();
    }
  }
  if (explicitVendor !== undefined || explicitMethod !== undefined) {
    const vendorFlag = `--${explicitVendor ?? "anthropic"}`;
    const keyValue = valueAfter(args, "--key");
    const method = explicitMethod ?? (keyValue !== undefined ? "--api-key" : (explicitVendor === "github-copilot" || explicitVendor === "opencode") ? "--oauth" : "--api-key");
    const enterpriseUrl = valueAfter(args, "--enterprise-url");
    const clientId = valueAfter(args, "--client-id");
    return await authCommand(
      [
        "login",
        vendorFlag,
        method,
        ...(keyValue !== undefined ? ["--key", keyValue] : []),
        ...(enterpriseUrl !== undefined ? ["--enterprise-url", enterpriseUrl] : []),
        ...(clientId !== undefined ? ["--client-id", clientId] : []),
        ...(hasFlag(args, "--yes") ? ["--yes"] : []),
        ...(hasFlag(args, "--accept-subscription-terms") ? ["--accept-subscription-terms"] : []),
        ...(hasFlag(args, "--device") ? ["--device"] : []),
        ...(hasFlag(args, "--headless") ? ["--headless"] : []),
        ...(hasFlag(args, "--browser") ? ["--browser"] : []),
        ...(hasFlag(args, "--default") ? ["--default"] : []),
        ...(hasFlag(args, "--set-default") ? ["--set-default"] : [])
      ],
      io
    );
  }

  // Interactive picker (the default `omega login`).
  const effectiveIsTty = io.isTty ?? Boolean(process.stdin.isTTY);
  if (io.prompt === undefined && !effectiveIsTty) {
    writeOut(io, loginHelp());
    return 0;
  }
  const prompt = io.prompt ?? readLine;
  try {
    return await runInteractiveLoginPicker(io, prompt);
  } finally {
    if (io.prompt === undefined) {
      closeInteractivePrompt();
    }
  }
}

/** The seams the Claude routes need, from an auth io. A prompt is passed only when someone can answer. */
function claudeRouteContext(io: AuthCommandIo, env: NodeJS.ProcessEnv): ClaudeRouteContext {
  const effectiveIsTty = io.isTty ?? (io.prompt === undefined ? Boolean(process.stdin.isTTY) : false);
  const prompt = io.prompt ?? (effectiveIsTty ? readLine : undefined);
  return {
    out: (text) => writeOut(io, text),
    err: (text) => writeErr(io, text),
    env,
    isTty: effectiveIsTty,
    ...(prompt !== undefined ? { prompt } : {}),
    openBrowser: io.openBrowser ?? defaultOpenBrowser,
    ...(io.locateClaudeCode !== undefined ? { locateClaudeCode: io.locateClaudeCode } : {}),
    ...(io.probeClaudeCodeAuth !== undefined ? { probeClaudeCodeAuth: io.probeClaudeCodeAuth } : {}),
    ...(io.runClaudeCodeLogin !== undefined ? { runClaudeCodeLogin: io.runClaudeCodeLogin } : {})
  };
}

/** Run the Claude Code subscription route and save `claude-code` as default chat backend when unset (or `--default`). */
async function runClaudeCodeLoginAndPersist(
  io: AuthCommandIo,
  store: OmegaConnectStore,
  env: NodeJS.ProcessEnv,
  setDefault: boolean,
  args: readonly string[] = []
): Promise<number> {
  const loadedManaged = loadManagedSettings(env);
  if (loadedManaged.failClosed === true) {
    writeErr(io, `Login blocked by managed settings: managed settings failed closed (${loadedManaged.errors.join("; ") || "malformed admin file"}).\n`);
    return 2;
  }
  const attemptOrg = valueAfter(args, "--org") ?? env["OMEGA_ORG_ID"]?.trim();
  const managedLoginCheck = checkManagedLoginPolicy(loadedManaged.settings, {
    method: "oauth-browser",
    provider: "anthropic",
    ...(attemptOrg !== undefined && attemptOrg.length > 0 ? { orgId: attemptOrg } : {})
  });
  if (!managedLoginCheck.allowed) {
    writeErr(io, `Login blocked by managed settings: ${managedLoginCheck.reason}\n`);
    return 2;
  }
  if (io.prompt === undefined || io.prompt === readLine) {
    closeInteractivePrompt();
  }
  const code = await claudeCodeSubscriptionRoute(claudeRouteContext(io, env));
  if (code === 0) {
    const replaceQuarantinedAnthropic = await hasOnlyQuarantinedAnthropicCredential(store, env);
    persistDefaultUserChatBackend(store.dir, CLAUDE_CODE_BACKEND, CLAUDE_CODE_DEFAULT_MODEL, {
      onlyIfUnset: !setDefault,
      ...(replaceQuarantinedAnthropic ? { replaceIfBackend: "anthropic" } : {})
    });
    const projectFile = projectChatConfigPath(io.workspaceRoot ?? process.cwd());
    try {
      const stat = lstatSync(projectFile);
      if (stat.isFile() && stat.size <= 65_536) {
        const parsed: unknown = JSON.parse(readFileSync(projectFile, "utf8"));
        const projectBackend =
          parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
            ? pickChatConfig(parsed as Record<string, unknown>).backend?.trim()
            : undefined;
        if (projectBackend !== undefined && projectBackend.length > 0 && projectBackend.toLowerCase() !== CLAUDE_CODE_BACKEND) {
          const safeFile = projectFile.replace(/[\p{Cc}\p{Cf}]/gu, "");
          const safeBackend = maskEchoedSpan(projectBackend.replace(/[\p{Cc}\p{Cf}]/gu, "")).slice(0, 64);
          writeOut(
            io,
            `Note: ${safeFile} overrides backend to "${safeBackend}" in this directory; pass \`omega chat --backend ${CLAUDE_CODE_BACKEND}\` or update that file to use ${CLAUDE_CODE_BACKEND} here.\n`
          );
        }
      }
    } catch {
      // Best-effort project-override hint; never fail login on a missing/unreadable/non-file project config.
    }
  }
  return code;
}

/**
 * `omega login claude`: sign in to the Anthropic Console in the browser and store the pasted key as an
 * Anthropic API key. With `--key` the key is stored straight away and no browser opens. `yes` (`--yes`)
 * answers the question asked before the key replaces a Claude subscription token an earlier version stored.
 */
async function anthropicConsoleLogin(
  io: AuthCommandIo,
  store: OmegaConnectStore,
  env: NodeJS.ProcessEnv,
  key: string | undefined,
  yes: boolean
): Promise<number> {
  const pasted = key ?? (await readAnthropicConsoleKey(claudeRouteContext(io, env)));
  if (pasted === undefined) {
    return 1;
  }
  return await storeApiKey(io, store, env, "anthropic", pasted, yes);
}

/**
 * Vendor if explicitly named as a positional or flag, else undefined (so the picker runs).
 * Delegates to the shared resolver, which skips the VALUES of value-taking flags — a pasted key
 * that happens to spell a vendor alias must never select that vendor.
 */
function vendorMaybe(args: readonly string[]): ConnectVendor | undefined {
  const resolved = resolveVendorArgument(args);
  return resolved.kind === "vendor" ? resolved.vendor : undefined;
}

function loginHelp(): string {
  return [
    "omega login [<vendor>] [--api-key | --oauth | --reuse] [--key <value>] [--device | --headless | --browser] [--enterprise-url <url>] [--client-id <id>] [--accept-subscription-terms] [--yes]",
    "",
    "The quick way to connect a model. With no arguments it offers a choice:",
    "  1) Claude subscription — sign in via your local Claude Code (`claude`) for `omega chat --backend claude-code` and code-worker",
    "  2) Anthropic API key — sign in to the Anthropic Console in your browser and paste a key (metered)",
    "  3) OpenAI API key",
    "  4) Sign in with OAuth / subscription — ChatGPT, GitHub Copilot, xAI, OpenCode, Hugging Face, Kimi, OpenRouter, Google",
    "  5) Other vendor API key — any supported model provider",
    "",
    "  omega login --api-key <key> [--gateway-url <url>]  sign in to Future AGI AI Gateway (stores in ~/.omega/auth.json)",
    "  omega login claude        open the Anthropic Console's API-keys page, then paste the key (hidden prompt)",
    "  omega login claude --oauth | omega login --reuse",
    "                            Claude subscription via your own local Claude Code (`claude auth status` / `claude auth login`);",
    "                            reads and stores no Claude token; ready for `omega chat --backend claude-code`",
    "  omega login <vendor> --oauth [--device|--headless|--browser] [--accept-subscription-terms]",
    `                            OAuth / subscription sign-in for: ${CONNECT_OAUTH_VENDORS.join(", ")}`,
    "                            (auto-defaults to device-code / code-paste over SSH, CI, and containers;",
    "                            GitHub Copilot supports --enterprise-url <url> or GH_HOST)",
    "  omega login <vendor> --api-key [--key <value>]   store an API key (else a hidden paste prompt)",
    "  omega login --pair        pair a headless box (SSH/CI): approve from another Omega install that shares this $OMEGA_HOME",
    "",
    "More model vendors (API key — `omega login <vendor> --api-key`, then `omega chat --backend <vendor>`):",
    `  ${vendorListText()}\n${localServerLine()}`,
    "",
    "Secrets are stored 0600 in ~/.omega/connect.json and never printed. `omega auth status` shows state.",
    ""
  ].join("\n");
}

async function authStatus(
  io: AuthCommandIo,
  store: OmegaConnectStore,
  env: NodeJS.ProcessEnv,
  rest: readonly string[] = []
): Promise<number> {
  const json = rest.includes("--json");
  const badFlag = rest.find((arg) => arg !== "--json" && arg !== "--help" && arg !== "-h");
  if (badFlag !== undefined) {
    const msg = `Unknown auth status option: ${maskEchoedSpan(badFlag)}. Supported flags: --json, --help.`;
    if (json) writeOut(io, `${JSON.stringify({ ok: false, error: msg })}\n`);
    else writeErr(io, `${msg}\n`);
    return 2;
  }
  if (json) {
    const { inspectFastAuthStatus } = await import("./startup-fast-path.js");
    const report = inspectFastAuthStatus(env);
    writeOut(io, `${JSON.stringify(report, null, 2)}\n`);
    return report.storeError !== undefined ? 1 : 0;
  }
  let config: Awaited<ReturnType<OmegaConnectStore["load"]>>;
  try {
    config = await store.load();
  } catch (error) {
    const detail = maskCaughtErrorText(error, error instanceof Error ? error.message : String(error));
    writeErr(io, `omega auth · store: ${store.file}\n  ⚠ WARNING: unreadable credential store (${detail}) — stored credentials could not be loaded.\n  Fix: repair or remove ${store.file}, then re-run \`omega login\`.\n`);
    return 1;
  }
  writeOut(io, `omega auth · store: ${store.file}\n`);
  writeOut(io, `ToS acknowledged for subscription/OAuth paths: ${config.tosAcknowledged ? "yes" : "no"}\n\n`);
  const oneKeyEnv =
    !env["AGENTCC_BASE_URL"]?.trim() && env["OMEGA_GATEWAY_URL"]?.trim()
      ? { ...env, AGENTCC_BASE_URL: gatewayCompletionsBaseUrl(env["OMEGA_GATEWAY_URL"]) }
      : env;
  const oneKey = resolveOneKeyGateway(oneKeyEnv);
  if (oneKey.configured && oneKey.baseUrl !== undefined) {
    writeOut(io, `  future-agi gateway: apiKey (env AGENTCC_API_KEY -> ${oneKey.baseUrl}) — one-key routing active\n`);
  }
  for (const vendor of VENDORS) {
    const cred = config.credentials[vendor];
    if (cred !== undefined) {
      let expiry = "";
      if (typeof cred.expiresAt === "number" && Number.isFinite(cred.expiresAt)) {
        const d = new Date(cred.expiresAt);
        if (!Number.isNaN(d.getTime())) {
          expiry = ` · expires ${d.toISOString()}`;
        }
      }
      // A Claude subscription token an earlier version stored is quarantined and skipped by every route.
      const quarantineNote = isUnusedClaudeToken(vendor, cred.authMode) ? UNUSED_CLAUDE_TOKEN_STATUS : "";
      const hostNote = cred.meta?.enterpriseHost ? ` · host ${cred.meta.enterpriseHost}` : "";
      const flowNote = cred.meta?.oauthFlow ? ` · ${cred.meta.oauthFlow}` : "";
      writeOut(
        io,
        `  ${vendor}: ${cred.authMode} (${cred.source ?? "manual"}) ${cred.secret.preview()}${expiry}${hostNote}${flowNote}${quarantineNote}\n`
      );
    } else {
      const envFallback = vendorEnvApiKey(vendor, env);
      if (envFallback !== undefined) {
        writeOut(io, `  ${vendor}: apiKey (env ${envFallback.envVar}) — not stored; available as a fallback\n`);
      } else {
        writeOut(io, `  ${vendor}: not configured\n`);
      }
    }
  }
  const claudeStatus =
    io.probeClaudeCodeAuth !== undefined
      ? await io.probeClaudeCodeAuth()
      : await probeClaudeCodeAuthStatus({
          env,
          ...(io.locateClaudeCode !== undefined ? { locateClaudeCode: io.locateClaudeCode } : {})
        });
  writeOut(
    io,
    claudeCodeStatusLine({
      env,
      ...(io.locateClaudeCode !== undefined ? { locateClaudeCode: io.locateClaudeCode } : {}),
      status: claudeStatus
    })
  );
  return 0;
}

async function authLogout(io: AuthCommandIo, store: OmegaConnectStore, env: NodeJS.ProcessEnv, rest: readonly string[]): Promise<number> {
  if (rest.some((arg) => arg === "--claude-token" || arg.startsWith("--claude-token="))) {
    // Only the quarantined Claude subscription token, after a typed y or --yes.
    const repairStaleDefault = await hasOnlyQuarantinedAnthropicCredential(store, env);
    const code = await removeUnusedClaudeToken(claudeTokenContext(io), store, rest);
    if (code === 0 && repairStaleDefault) {
      const remaining = await store.load().catch(() => undefined);
      if (remaining !== undefined && remaining.credentials.anthropic === undefined) {
        const fallbackVendor = VENDORS.find(
          (v) => v !== "anthropic" && remaining.credentials[v] !== undefined && !isUnusedClaudeToken(v, remaining.credentials[v]!.authMode)
        );
        repairDefaultUserChatBackendOnLogout(
          store.dir,
          "anthropic",
          fallbackVendor !== undefined
            ? { backend: fallbackVendor, model: defaultModelForVendor(fallbackVendor, remaining.credentials[fallbackVendor]?.authMode ?? "apiKey") }
            : undefined
        );
      }
    }
    return code;
  }
  const vendor = vendorFromArgs(rest);
  if (vendor === undefined) {
    writeErr(io, unknownVendorMessage(unknownVendorToken(rest) ?? "", "auth logout", vendorNameFlag(rest)));
    return UNKNOWN_VENDOR_EXIT_CODE;
  }
  const loaded = await store.load();
  const stored = loaded.credentials[vendor];
  const providerStore = env["OMEGA_PROVIDERS_FILE"]?.trim() ? new OmegaProviderStore({ env }) : new OmegaProviderStore({ env, dir: store.dir });
  const providerAccounts = (await providerStore.accountsFor(vendor).catch(() => [])).filter((a) => (Object.hasOwn(a, "provenance") ? a.provenance : undefined) !== "connect-v1");
  const authProviderId = normalizeProviderId(vendor);
  let removedFromConnect = false;
  let removedProviderAccounts = 0;
  let removedFromKeyring = false;
  if (stored !== undefined) {
    if (isUnusedClaudeToken(vendor, stored.authMode)) {
      // Quarantined Claude subscription token: remove only that entry after confirmation or --yes.
      const repairStaleDefault = await hasOnlyQuarantinedAnthropicCredential(store, env);
      const code = await confirmRemoveUnusedClaudeToken(claudeTokenContext(io), store, stored, rest.includes("--yes"));
      if (code === 0 && repairStaleDefault) {
        const remaining = await store.load().catch(() => undefined);
        if (remaining !== undefined && remaining.credentials.anthropic === undefined) {
          const fallbackVendor = VENDORS.find((v) => v !== vendor && remaining.credentials[v] !== undefined && !isUnusedClaudeToken(v, remaining.credentials[v]!.authMode));
          repairDefaultUserChatBackendOnLogout(
            store.dir,
            vendor,
            fallbackVendor !== undefined
              ? { backend: fallbackVendor, model: defaultModelForVendor(fallbackVendor, remaining.credentials[fallbackVendor]?.authMode ?? "apiKey") }
              : undefined
          );
        }
      }
      return code;
    }
    await store.clearCredential(vendor);
    removedFromConnect = true;
  }
  for (const acct of providerAccounts) {
    if (await providerStore.removeAccount(acct.id).catch(() => false)) {
      removedProviderAccounts += 1;
    }
  }
  if (authProviderId !== undefined) {
    removedFromKeyring = removeProviderCredential(authProviderId, env).removed;
  }
  if (!removedFromConnect && removedProviderAccounts === 0 && !removedFromKeyring) {
    // Nothing to remove: say so rather than report a removal that did not happen. (An env-var key
    // such as OPENAI_API_KEY is not stored here, so logout never affects it.)
    writeOut(io, `No ${vendor} credential stored; nothing removed.\n`);
    return 0;
  }
  // Repair global default backend in config.json if it pointed at the removed vendor so other projects stay usable.
  const remaining = await store.load();
  let fallbackVendor: ConnectVendor | undefined = VENDORS.find((v) => v !== vendor && remaining.credentials[v] !== undefined && !isUnusedClaudeToken(v, remaining.credentials[v]!.authMode));
  if (fallbackVendor === undefined) {
    for (const candidate of VENDORS) {
      if (candidate === vendor) continue;
      const acctList = (await providerStore.accountsFor(candidate).catch(() => [])).filter((a) => (Object.hasOwn(a, "provenance") ? a.provenance : undefined) !== "connect-v1");
      if (acctList.length > 0) {
        fallbackVendor = candidate;
        break;
      }
      const candidateAuthId = normalizeProviderId(candidate);
      const keyringCred = candidateAuthId !== undefined ? getProviderCredential(candidateAuthId, env) : undefined;
      if (keyringCred !== undefined && !isUnusedClaudeToken(candidate, keyringCred.authMethod === "oauth_pkce" || keyringCred.authMethod === "oauth_device" ? "oauth" : "apiKey")) {
        fallbackVendor = candidate;
        break;
      }
    }
  }
  repairDefaultUserChatBackendOnLogout(
    store.dir,
    vendor,
    fallbackVendor !== undefined
      ? { backend: fallbackVendor, model: defaultModelForVendor(fallbackVendor, remaining.credentials[fallbackVendor]?.authMode ?? "apiKey") }
      : undefined
  );
  const removedLocations: string[] = [];
  if (removedFromConnect) removedLocations.push(store.file);
  if (removedProviderAccounts > 0) removedLocations.push(`${providerStore.file} (${removedProviderAccounts} account${removedProviderAccounts === 1 ? "" : "s"})`);
  if (removedFromKeyring) removedLocations.push("auth.json");
  writeOut(io, `Removed ${vendor} credential from ${removedLocations.join(", ")}.\n`);
  return 0;
}

async function authLogin(
  io: AuthCommandIo,
  store: OmegaConnectStore,
  env: NodeJS.ProcessEnv,
  rest: readonly string[]
): Promise<number> {
  // Vendor validation is the FIRST thing this function does: an unknown vendor must not reach the
  // key prompt, the ToS gate, or `store.setCredential`. Falling back to the default here is how a
  // mistyped provider silently overwrote a real credential (OMEGA-QA-033).
  const vendor = vendorFromArgs(rest);
  if (vendor === undefined) {
    writeOut(io, unknownVendorMessage(unknownVendorToken(rest) ?? "", "login", vendorNameFlag(rest)));
    return UNKNOWN_VENDOR_EXIT_CODE;
  }
  const loadedManaged = loadManagedSettings(env);
  if (loadedManaged.failClosed === true) {
    writeErr(io, `Login blocked by managed settings: managed settings failed closed (${loadedManaged.errors.join("; ") || "malformed admin file"}).\n`);
    return 2;
  }
  const attemptMethod: ManagedLoginMethod = hasFlag(rest, "--device") || hasFlag(rest, "--headless")
    ? "oauth-device"
    : hasFlag(rest, "--oauth") || hasFlag(rest, "--browser") || hasFlag(rest, "--reuse") || valueAfter(rest, "--enterprise-url") !== undefined
      ? "oauth-browser"
      : "api-key";
  const attemptOrg = valueAfter(rest, "--org") ?? env["OMEGA_ORG_ID"]?.trim();
  const managedLoginCheck = checkManagedLoginPolicy(loadedManaged.settings, {
    method: attemptMethod,
    provider: vendor,
    ...(attemptOrg !== undefined && attemptOrg.length > 0 ? { orgId: attemptOrg } : {})
  });
  if (!managedLoginCheck.allowed) {
    writeErr(io, `Login blocked by managed settings: ${managedLoginCheck.reason}\n`);
    return 2;
  }
  const prompt = io.prompt ?? readLine;

  // --- Claude subscription routes (`--anthropic --reuse` or `--anthropic --oauth`): use local unmodified `claude` CLI. ---
  const wantsOAuth =
    hasFlag(rest, "--oauth") ||
    hasFlag(rest, "--device") ||
    hasFlag(rest, "--headless") ||
    hasFlag(rest, "--browser") ||
    valueAfter(rest, "--enterprise-url") !== undefined;
  if (vendor === "anthropic" && (hasFlag(rest, "--reuse") || wantsOAuth)) {
    return await runClaudeCodeLoginAndPersist(
      io,
      store,
      env,
      hasFlag(rest, "--default") || hasFlag(rest, "--set-default"),
      rest
    );
  }

  // --- Subscription / OAuth paths: vendor support is validated BEFORE any terms gate! ---
  if (wantsOAuth || hasFlag(rest, "--reuse")) {
    if (hasFlag(rest, "--reuse")) {
      return await reuseForeignCredential(io, store, env, vendor, {
        acceptSubscriptionTerms: hasFlag(rest, "--accept-subscription-terms"),
        yesPassed: hasFlag(rest, "--yes")
      });
    }
    const enterpriseUrl = valueAfter(rest, "--enterprise-url");
    const clientId = valueAfter(rest, "--client-id");
    return await oauthLogin(io, store, vendor, {
      env,
      acceptSubscriptionTerms: hasFlag(rest, "--accept-subscription-terms"),
      yesPassed: hasFlag(rest, "--yes"),
      forceDevice: hasFlag(rest, "--device") || hasFlag(rest, "--headless"),
      forceBrowser: hasFlag(rest, "--browser"),
      ...(enterpriseUrl !== undefined ? { enterpriseUrl } : {}),
      ...(clientId !== undefined ? { clientId } : {})
    });
  }

  // Accept a key inline (--key <v>), else prompt for a masked paste.
  let key = valueAfter(rest, "--key");
  if (key === undefined) {
    if (io.prompt === undefined && io.isTty === false) {
      writeErr(io, `No API key provided. Pass --key <value> or run interactively.\n`);
      return 1;
    }
    key = await prompt(`Paste your ${vendor} API key (input hidden): `, { masked: true });
  }
  return await storeApiKey(io, store, env, vendor, key, hasFlag(rest, "--yes"), hasFlag(rest, "--default") || hasFlag(rest, "--set-default"));
}

/**
 * Store a pasted or given API key for a vendor and confirm the backend builds (no network call). An anthropic
 * key that would replace a Claude subscription token an earlier version stored says so and asks first; `yes`
 * (`--yes`) answers for the caller ({@link replaceUnusedClaudeTokenWithApiKey}).
 */
async function storeApiKey(
  io: AuthCommandIo,
  store: OmegaConnectStore,
  env: NodeJS.ProcessEnv,
  vendor: ConnectVendor,
  rawKey: string,
  yes: boolean,
  setDefault = false
): Promise<number> {
  const key = rawKey.trim();
  if (key.length === 0) {
    writeErr(io, "No key entered; nothing stored.\n");
    return 1;
  }

  const credential: ConnectCredential = {
    vendor,
    authMode: "apiKey",
    secret: new RedactedSecret(key, `${vendor}-apiKey`),
    source: "manual"
  };
  const overToken = await replaceUnusedClaudeTokenWithApiKey(claudeTokenContext(io), store, credential, yes);
  if (overToken === 1) {
    return 1;
  }
  if (overToken === "none") {
    await store.setCredential(credential);
  }
  writeOut(
    io,
    `Stored ${vendor} API key (${credential.secret.preview()}) in ${store.file}` +
      `${overToken === "replaced" ? "; it replaced the Claude subscription token" : ""}.\n`
  );

  // Validation: build the backend to confirm it resolves (construction only — no network call).
  const resolved = await resolveConnectBackend({ vendor, store, env });
  const replaceQuarantinedAnthropic =
    vendor !== "anthropic" && await hasOnlyQuarantinedAnthropicCredential(store, env);
  const defaultUpdated = persistDefaultUserChatBackend(
    store.dir,
    vendor,
    resolved.ok ? resolved.model : defaultModelForVendor(vendor, "apiKey"),
    { onlyIfUnset: !setDefault, ...(replaceQuarantinedAnthropic ? { replaceIfBackend: "anthropic" } : {}) }
  );
  writeOut(io, resolved.ok ? `Backend ready: ${vendor} (${resolved.model}).\n` : `Note: ${resolved.reason}\n`);
  if (!defaultUpdated && !setDefault) {
    writeOut(io, `Global default backend unchanged (pass --default to make ${vendor} the default).\n`);
  }
  return 0;
}

/**
 * The default (OpenAI ChatGPT) subscription terms notice, as one unwrapped paragraph. Each OAuth
 * provider defines its own `termsNotice` in `CONNECT_OAUTH_PROVIDERS` so no vendor ever shows
 * another vendor's terms.
 */
export const SUBSCRIPTION_TERMS_NOTICE = CONNECT_OAUTH_PROVIDERS.openai!.termsNotice!;

/**
 * Format a subscription/OAuth terms notice for the CLI: a blank line, `  ⚠ ` and the notice,
 * continuation lines indented four spaces. Given `columns`, every line fits in `columns - 1` cells
 * (words are never split; a word longer than a line stands alone), so no terminal wraps it again
 * and the indent holds. Without `columns` it is one line. Widths below 20 are treated as 20.
 */
export function formatSubscriptionTermsNotice(
  columns?: number,
  noticeText: string = SUBSCRIPTION_TERMS_NOTICE
): string {
  const first = "  ⚠ ";
  const rest = "    ";
  if (columns === undefined || !Number.isFinite(columns)) {
    return `\n${first}${noticeText}\n`;
  }
  const limit = Math.max(20, Math.floor(columns)) - 1;
  const lines: string[] = [];
  let line = first;
  let empty = true;
  for (const word of noticeText.split(" ")) {
    if (!empty && line.length + 1 + word.length > limit) {
      lines.push(line);
      line = rest + word;
    } else {
      line = empty ? line + word : `${line} ${word}`;
    }
    empty = false;
  }
  lines.push(line);
  return `\n${lines.join("\n")}\n`;
}

/** The width the terms notice is wrapped to: `io.columns`, else `stdout`'s width when it is a terminal. */
function termsNoticeColumns(io: AuthCommandIo): number | undefined {
  if (io.columns !== undefined) {
    return io.columns;
  }
  const out = io.stdout as { readonly isTTY?: boolean; readonly columns?: number };
  return out.isTTY === true && typeof out.columns === "number" && out.columns > 0 ? out.columns : undefined;
}

interface TosGateOptions {
  readonly vendor: ConnectVendor;
  readonly noticeText: string;
  readonly acceptSubscriptionTerms?: boolean;
  readonly yesPassed?: boolean;
}

/**
 * The ToS gate for every subscription/OAuth path. Returns true only when the user has acknowledged
 * THIS vendor's notice — already stored for this vendor, accepted explicitly with
 * `--accept-subscription-terms`, or accepted interactively now. Passing `--yes` alone never bypasses
 * vendor subscription terms. Absent an acknowledgment and a way to ask, it refuses (fail-closed) and
 * points at `--accept-subscription-terms`, interactive mode, and `--api-key`.
 */
async function ensureTosAcknowledged(
  io: AuthCommandIo,
  store: OmegaConnectStore,
  prompt: (q: string, opts?: { readonly masked?: boolean; readonly notice?: string }) => Promise<string>,
  opts: TosGateOptions
): Promise<boolean> {
  const config = await store.load();
  if (isTosAcknowledgedForVendor(config, opts.vendor)) {
    return true;
  }
  if (opts.acceptSubscriptionTerms === true) {
    await store.acknowledgeTos(new Date().toISOString(), opts.vendor);
    return true;
  }
  const notice = formatSubscriptionTermsNotice(termsNoticeColumns(io), opts.noticeText);
  if (io.prompt === undefined && io.isTty !== true) {
    writeOut(io, notice);
    if (opts.yesPassed === true) {
      writeErr(
        io,
        "    Refusing without acknowledgment. `--yes` alone does not accept vendor subscription terms; pass `--accept-subscription-terms`, re-run interactively, or use `--api-key`.\n"
      );
    } else {
      writeErr(
        io,
        "    Refusing without acknowledgment. Re-run interactively, pass `--accept-subscription-terms`, or use `--api-key`.\n"
      );
    }
    return false;
  }
  const answer = (await prompt(`${notice}    Type 'yes' to acknowledge and continue: `, { notice: opts.noticeText }))
    .trim()
    .toLowerCase();
  if (answer !== "yes" && answer !== "y") {
    writeOut(io, "    Not acknowledged; nothing changed.\n");
    return false;
  }
  await store.acknowledgeTos(new Date().toISOString(), opts.vendor);
  return true;
}

export interface OAuthLoginInvocationOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly acceptSubscriptionTerms?: boolean;
  readonly yesPassed?: boolean;
  readonly forceDevice?: boolean;
  readonly forceBrowser?: boolean;
  readonly enterpriseUrl?: string;
  readonly clientId?: string;
}

/**
 * Run OAuth / subscription login for a vendor and persist the credential — the in-TUI / programmatic
 * entry point. Validates that the vendor supports OAuth BEFORE showing any terms notice; returns 2
 * for unsupported vendors, 1 on refusal/error, 0 on success.
 */
export async function loginViaOAuth(
  store: OmegaConnectStore,
  vendor: ConnectVendor,
  io: AuthCommandIo,
  options: OAuthLoginInvocationOptions = {}
): Promise<number> {
  return oauthLogin(io, store, vendor, options);
}

/** Format the exact refusal line when a vendor does not support direct Connect OAuth sign-in. */
export function unsupportedOAuthVendorMessage(vendor: string): string {
  if (vendor.trim().toLowerCase() === "anthropic") {
    return NO_CLAUDE_BROWSER_LOGIN;
  }
  const safe = maskEchoedSpan(vendor);
  return `OAuth sign-in isn't available for ${safe}; use \`omega login ${safe} --api-key\`.\n`;
}

/** Run the browser PKCE S256 or headless device-code/code-paste OAuth login for a vendor and store the credential. */
async function oauthLogin(
  io: AuthCommandIo,
  store: OmegaConnectStore,
  vendor: ConnectVendor,
  options: OAuthLoginInvocationOptions = {}
): Promise<number> {
  const env = options.env ?? io.env ?? process.env;

  // STEP 1 (MANDATORY): Validate vendor support BEFORE showing ANY terms notice!
  // Never display another vendor's terms notice (e.g. ChatGPT's) for a vendor without OAuth.
  let provider;
  try {
    provider = resolveOAuthProviderConfig(vendor, {
      env,
      ...(options.enterpriseUrl !== undefined ? { enterpriseUrl: options.enterpriseUrl } : {}),
      ...(options.clientId !== undefined ? { clientId: options.clientId } : {})
    });
  } catch (error) {
    writeErr(io, `${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}\n`);
    return 2;
  }
  if (provider === undefined) {
    writeErr(io, unsupportedOAuthVendorMessage(vendor));
    return 2;
  }
  if (options.forceBrowser === true && provider.supportsBrowserPkce === false) {
    writeErr(
      io,
      `Browser PKCE OAuth is not supported for ${vendor}; run \`omega login ${vendor} --oauth\` (device-code flow) instead.\n`
    );
    return 2;
  }

  // STEP 2: Vendor-specific terms gate (uses ONLY this vendor's `provider.termsNotice`).
  const prompt = io.prompt ?? readLine;
  if (
    !(await ensureTosAcknowledged(io, store, prompt, {
      vendor,
      noticeText: provider.termsNotice ?? SUBSCRIPTION_TERMS_NOTICE,
      ...(options.acceptSubscriptionTerms !== undefined ? { acceptSubscriptionTerms: options.acceptSubscriptionTerms } : {}),
      ...(options.yesPassed !== undefined ? { yesPassed: options.yesPassed } : {})
    }))
  ) {
    return 1;
  }
  if (isPlaceholderOAuthClientId(provider)) { writeErr(io, placeholderOAuthClientIdRefusal(provider, vendor)); return 2; } // STEP 3: never send a placeholder client ID upstream.
  if (provider.caveat) {
    writeOut(io, `Note: ${provider.caveat}\n`);
  }

  const flowVariant = resolveOAuthFlowVariant(provider, {
    env,
    ...(options.forceBrowser !== undefined ? { forceBrowser: options.forceBrowser } : {}),
    ...(options.forceDevice !== undefined ? { forceDevice: options.forceDevice } : {}),
    hasAutoCallback: io.autoCallback !== undefined
  });

  try {
    let result;
    if (flowVariant === "device-code") {
      if (io.prompt === undefined || io.prompt === readLine) {
        closeInteractivePrompt();
      }
      result = await runDeviceCodeLogin({
        provider,
        log: (line) => writeOut(io, line),
        ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
        ...(io.now !== undefined ? { now: io.now } : {}),
        ...(io.sleep !== undefined ? { sleep: io.sleep } : {}),
        ...(io.pollIntervalMs !== undefined ? { pollIntervalMs: io.pollIntervalMs } : {}),
        ...(io.onDevicePrompt !== undefined ? { onDevicePrompt: io.onDevicePrompt } : {})
      });
    } else if (flowVariant === "code-paste") {
      if (io.supportsCodePastePrompt === false || (io.prompt === undefined && io.isTty !== true)) {
        writeErr(
          io,
          `Headless code-paste OAuth for ${vendor} needs an interactive terminal to paste the authorization code. ` +
            `Run \`omega login ${vendor} --oauth\` in a terminal, use --browser on a machine with a browser, or use \`omega login ${vendor} --api-key\`.\n`
        );
        return 1;
      }
      result = await runCodePasteLogin({
        provider,
        prompt: (q) => prompt(q),
        log: (line) => writeOut(io, line),
        ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
        ...(io.now !== undefined ? { now: io.now } : {})
      });
    } else {
      if (io.prompt === undefined || io.prompt === readLine) {
        closeInteractivePrompt();
      }
      const openBrowser = io.openBrowser ?? defaultOpenBrowser;
      result = await runOAuthLogin({
        provider,
        log: (line) => writeOut(io, line),
        openBrowser,
        ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
        ...(io.now !== undefined ? { now: io.now } : {}),
        ...(io.autoCallback !== undefined ? { autoCallback: io.autoCallback } : {})
      });
    }

    const storedAuthMode = result.authMode ?? provider.resultAuthMode ?? "oauth";
    const meta: Record<string, string> = {};
    if (result.accountId !== undefined) {
      meta.chatgptAccountId = result.accountId;
    }
    if (provider.supportsEnterpriseHost) {
      const enterprise = normalizeEnterpriseHost(options.enterpriseUrl ?? env["GH_HOST"]);
      if (enterprise !== undefined) {
        meta.enterpriseHost = enterprise.host;
      }
    }
    if (vendor === "openrouter") {
      meta.oauthFlow = "openrouter-pkce";
    }
    const credential: ConnectCredential = {
      vendor,
      authMode: storedAuthMode,
      secret: new RedactedSecret(result.accessToken.reveal(), `${vendor}-${storedAuthMode}`),
      ...(result.refreshToken !== undefined ? { refreshToken: result.refreshToken } : {}),
      ...(result.expiresAt !== undefined ? { expiresAt: result.expiresAt } : {}),
      source: "login",
      ...(Object.keys(meta).length > 0 ? { meta } : {})
    };
    // Persist the completed login first so a slow/failing optional org lookup never loses the credential.
    await store.setCredential(credential);
    if (vendor === "opencode") {
      const orgId = await fetchOpenCodeOrgId(result.accessToken.reveal(), io.fetch ?? fetch);
      if (orgId !== undefined) {
        await store.compareAndSetOAuthCredential(
          "opencode",
          {
            accessToken: credential.secret,
            ...(credential.refreshToken !== undefined ? { refreshToken: credential.refreshToken } : {})
          },
          (stored) => ({
            ...stored,
            meta: { ...(stored.meta ?? {}), opencodeOrgId: orgId }
          })
        );
      }
    }
    const replaceQuarantinedAnthropic =
      vendor !== "anthropic" && await hasOnlyQuarantinedAnthropicCredential(store, env);
    persistDefaultUserChatBackend(store.dir, vendor, defaultModelForVendor(vendor, storedAuthMode), {
      onlyIfUnset: true,
      ...(replaceQuarantinedAnthropic ? { replaceIfBackend: "anthropic" } : {})
    });
    const kindLabel = storedAuthMode === "apiKey" ? "API key (via OAuth PKCE)" : "OAuth token";
    writeOut(io, `Stored ${vendor} ${kindLabel} (${credential.secret.preview()}) in ${store.file}.\n`);
    return 0;
  } catch (error) {
    const status = error instanceof OAuthError ? error.status : undefined;
    const hint =
      status === 403
        ? " — subscription login appears unavailable for this client/region; use `--api-key` instead."
        : "";
    writeErr(io, `OAuth login failed: ${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}${maskCaughtErrorText(error, hint)}\n`);
    return 1;
  }
}

/**
 * Import an existing CLI's stored credential, read-only, into Omega's own store. ToS-gated: the
 * foreign store (Keychain item / credentials file) is not even read until the gate passes.
 */
async function reuseForeignCredential(
  io: AuthCommandIo,
  store: OmegaConnectStore,
  env: NodeJS.ProcessEnv,
  vendor: ConnectVendor,
  options: { readonly acceptSubscriptionTerms?: boolean; readonly yesPassed?: boolean } = {}
): Promise<number> {
  const provider = CONNECT_OAUTH_PROVIDERS[vendor];
  if (provider === undefined || (vendor !== "openai" && vendor !== "opencode")) {
    writeErr(io, unsupportedOAuthVendorMessage(vendor));
    return 2;
  }
  if (
    !(await ensureTosAcknowledged(io, store, io.prompt ?? readLine, {
      vendor,
      noticeText: provider.termsNotice ?? SUBSCRIPTION_TERMS_NOTICE,
      ...(options.acceptSubscriptionTerms !== undefined ? { acceptSubscriptionTerms: options.acceptSubscriptionTerms } : {}),
      ...(options.yesPassed !== undefined ? { yesPassed: options.yesPassed } : {})
    }))
  ) {
    return 1;
  }
  const result = vendor === "opencode"
    ? await (io.readOpenCode ?? readOpenCodeCredential)({ env })
    : await (io.readCodex ?? readCodexCredential)({});
  if (!result.ok || result.credential === undefined) {
    writeErr(io, `Could not reuse ${maskEchoedSpan(vendor)} credentials: ${maskEchoedValue(result.reason ?? "unknown reason")}\n`);
    return 1;
  }
  // Copy into Omega's OWN store; the foreign store was read-only and is never written/refreshed.
  await store.setCredential(result.credential);
  const replaceQuarantinedAnthropic = await hasOnlyQuarantinedAnthropicCredential(store, env);
  persistDefaultUserChatBackend(store.dir, vendor, defaultModelForVendor(vendor, result.credential.authMode), {
    onlyIfUnset: true,
    ...(replaceQuarantinedAnthropic ? { replaceIfBackend: "anthropic" } : {})
  });
  writeOut(
    io,
    `Imported ${vendor} ${result.credential.authMode} credential from ${result.origin ?? "the local CLI"} ` +
      `(${result.credential.secret.preview()}; read-only, the source was not modified).\n`
  );
  return 0;
}

function authHelp(): string {
  return [
    "omega auth <login|status|logout> [--<vendor>] [--api-key|--oauth|--reuse] [--key <value>]",
    "",
    "  login   --<vendor> --api-key             store a vendor API key",
    "          --key <value>                    provide the key inline (else a hidden paste prompt)",
    "          --oauth                          OAuth / subscription sign-in for supported vendors:",
    `                                           ${CONNECT_OAUTH_VENDORS.join(", ")}`,
    "          --device | --headless            force headless device-code or code-paste OAuth flow",
    "                                           (auto-defaulted over SSH, CI, and containers)",
    "          --browser                        force browser loopback PKCE S256 flow",
    "          --enterprise-url <url>           GitHub Enterprise Server URL for --github-copilot (or GH_HOST)",
    "          --client-id <id>                 override the public OAuth client id",
    "          --accept-subscription-terms      acknowledge the vendor's subscription/OAuth terms non-interactively",
    "                                           (--yes alone does not accept vendor subscription terms)",
    "          --reuse                          --openai / --opencode: import the local CLI login, READ-ONLY;",
    "                                           --anthropic: connect your local Claude Code CLI (`claude auth status` / `claude auth login`)",
    "                                           for `omega chat --backend claude-code` (reads and stores no Claude token)",
    "  status  [--json]                         show configured backends without printing secrets",
    "  logout  [--<vendor> | <vendor>] [--yes]  remove a stored credential",
    "  logout  --claude-token [--yes]           remove only a stored Anthropic OAuth token; asks first (type y), or --yes",
    "  list | providers | switch | remove | refresh",
    "                                           manage multi-provider keyring profiles in ~/.omega/auth.json",
    "",
    "Connect vendor credentials are stored in ~/.omega/connect.json (0600); gateway/keyring profiles in ~/.omega/auth.json (0600). Secrets are never printed.",
    "Run `omega setup` for the guided first-run wizard.",
    ""
  ].join("\n");
}

/** The Anthropic Console's API-keys page, for the chat TUI's Console choice. */
export { ANTHROPIC_CONSOLE_API_KEYS_URL } from "./auth-claude-routes.js";

/**
 * The seams the Claude subscription token's questions need (removing it, or replacing it with an API key): a
 * prompt only when someone can answer, a terminal or a test's scripted answers.
 */
function claudeTokenContext(io: AuthCommandIo): Pick<ClaudeRouteContext, "out" | "err" | "prompt"> {
  const prompt = io.prompt ?? (io.isTty === true ? readLine : undefined);
  return { out: (text) => writeOut(io, text), err: (text) => writeErr(io, text), ...(prompt !== undefined ? { prompt } : {}) };
}

/** Best-effort lookup of the user's primary OpenCode Console organization ID after device OAuth login. */
async function fetchOpenCodeOrgId(accessToken: string, fetchImpl: typeof fetch): Promise<string | undefined> {
  try {
    const resp = await fetchImpl(OPENCODE_CONSOLE_ORGS_URL, {
      method: "GET",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "user-agent": "opencode/cli",
        accept: "application/json"
      },
      signal: AbortSignal.timeout(5_000)
    });
    if (!resp.ok) return undefined;
    const raw = (await resp.json()) as unknown;
    const list: unknown[] = Array.isArray(raw)
      ? raw
      : raw !== null && typeof raw === "object"
        ? Array.isArray((raw as Record<string, unknown>).orgs)
          ? ((raw as Record<string, unknown>).orgs as unknown[])
          : Array.isArray((raw as Record<string, unknown>).data)
            ? ((raw as Record<string, unknown>).data as unknown[])
            : []
        : [];
    for (const entry of list) {
      if (entry !== null && typeof entry === "object" && Object.hasOwn(entry, "id")) {
        const id = (entry as Record<string, unknown>).id;
        if (typeof id === "string" && id.trim().length > 0) {
          return id.trim();
        }
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** Interactive `omega login` picker supporting Claude Code, API keys, and all OAuth/subscription providers. */
async function runInteractiveLoginPicker(
  io: AuthCommandIo,
  prompt: (q: string, opts?: { readonly masked?: boolean; readonly notice?: string }) => Promise<string>
): Promise<number> {
  writeOut(io, "Connect a model to Omega:\n");
  writeOut(io, "  1) Claude subscription — sign in via your local Claude Code (`claude`) for `omega chat --backend claude-code` and code-worker\n");
  writeOut(io, "  2) Anthropic API key — sign in to the Anthropic Console in your browser and paste a key (metered)\n");
  writeOut(io, "  3) OpenAI API key\n");
  writeOut(io, "  4) Sign in with OAuth / subscription — ChatGPT, GitHub Copilot, xAI, OpenCode, Hugging Face, Kimi, OpenRouter, Google\n");
  writeOut(io, "  5) Other vendor API key — any supported model provider\n");
  const choice = (await prompt("Choose [1-5] or type a vendor name: ")).trim();
  if (choice === "1" || /^(?:claude-code|claude-sub|claude-subscription|claude\s+(?:--)?oauth|anthropic\s+(?:--)?oauth)$/iu.test(choice)) {
    const env = io.env ?? process.env;
    const store = io.store ?? new OmegaConnectStore({ env });
    return await runClaudeCodeLoginAndPersist(io, store, env, false);
  }
  if (choice === "2") {
    const env = io.env ?? process.env;
    const store = io.store ?? new OmegaConnectStore({ env });
    return await anthropicConsoleLogin({ ...io, prompt }, store, env, undefined, false);
  }
  if (choice === "3") {
    return await authCommand(["login", "--openai", "--api-key"], { ...io, prompt });
  }
  if (choice === "4") {
    writeOut(io, "Sign in with OAuth / subscription:\n");
    for (let i = 0; i < CONNECT_OAUTH_VENDORS.length; i += 1) {
      const v = CONNECT_OAUTH_VENDORS[i]!;
      const cfg = CONNECT_OAUTH_PROVIDERS[v];
      writeOut(io, `  ${i + 1}) ${cfg?.label ?? v} (${v})\n`);
    }
    const pick = (await prompt(`Choose provider [1-${CONNECT_OAUTH_VENDORS.length}] or name: `)).trim();
    if (pick.length === 0) {
      writeOut(io, "No choice made; nothing changed. Run `omega login` any time.\n");
      return 0;
    }
    const idx = Number.parseInt(pick, 10);
    if (isClaudeCodeLoginAlias(pick) || vendorForBackend(pick) === "anthropic") {
      const env = io.env ?? process.env;
      const store = io.store ?? new OmegaConnectStore({ env });
      return await runClaudeCodeLoginAndPersist(io, store, env, false);
    }
    const chosenVendor: ConnectVendor | undefined =
      Number.isInteger(idx) && String(idx) === pick && idx >= 1 && idx <= CONNECT_OAUTH_VENDORS.length
        ? CONNECT_OAUTH_VENDORS[idx - 1]
        : vendorForBackend(pick);
    if (chosenVendor === undefined || CONNECT_OAUTH_PROVIDERS[chosenVendor] === undefined) {
      writeErr(io, `Invalid OAuth provider "${maskEchoedSpan(pick)}". Supported: ${CONNECT_OAUTH_VENDORS.join(", ")}.\n`);
      return 2;
    }
    return await authCommand(["login", `--${chosenVendor}`, "--oauth"], { ...io, prompt });
  }
  if (choice === "5") {
    const rawVendor = (await prompt("Vendor name (e.g. groq, deepseek, mistral, openrouter): ")).trim();
    if (rawVendor.length === 0) {
      writeOut(io, "No choice made; nothing changed. Run `omega login` any time.\n");
      return 0;
    }
    const pickedVendor = vendorForBackend(rawVendor);
    if (pickedVendor === undefined) {
      writeErr(io, unknownVendorMessage(rawVendor, "login"));
      return UNKNOWN_VENDOR_EXIT_CODE;
    }
    return await authCommand(["login", `--${pickedVendor}`, "--api-key"], { ...io, prompt });
  }
  if (choice.length > 0) {
    const directVendor = vendorForBackend(choice);
    if (directVendor !== undefined) {
      const useOAuth = hasUsableOAuthClient(directVendor, { env: io.env ?? process.env });
      return await authCommand(["login", `--${directVendor}`, useOAuth ? "--oauth" : "--api-key"], { ...io, prompt });
    }
    writeErr(io, `Invalid choice "${maskEchoedSpan(choice)}". Expected 1-5 or a supported vendor name.\n`);
    return 2;
  }
  writeOut(io, "No choice made; nothing changed. Run `omega login` any time.\n");
  return 0;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedSpan, maskEchoedValue } from "./environment-variable-name.js";
import { hasUsableOAuthClient, isPlaceholderOAuthClientId, OPENCODE_CONSOLE_ORGS_URL, placeholderOAuthClientIdRefusal } from "./connect/providers.js";
