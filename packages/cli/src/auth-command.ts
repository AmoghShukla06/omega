import { lstatSync, readFileSync } from "node:fs";
import { resolveOneKeyGateway, type SandboxNetworkNoneHostInput } from "@omega/core";
import { gatewayCompletionsBaseUrl, loadGatewayAuth, loadGatewayAuthStrict, resolveGatewayAuthPath, type StoredGatewayAuth } from "./gateway-auth-store.js";
import { logoutGatewaySession } from "./gateway-client.js";
import { createInterface } from "node:readline";
import { defaultOpenBrowser } from "./open-browser.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import {
  OmegaConnectStore,
  connectHomeDir,
  isTosAcknowledgedForVendor,
  scrubConnectStoreBackup,
  type ConnectAuthMode,
  type ConnectCredential,
  type ConnectVendor
} from "./connect/store.js";
import { scrubConnectBackups } from "./user-data-migration.js";
import { CONNECT_VENDORS, defaultModelForVendor, resolveConnectBackend, vendorEnvApiKey, vendorForBackend } from "./connect/backend.js";
import {
  persistDefaultUserChatBackend,
  pickChatConfig,
  projectChatConfigPath,
  repairDefaultUserChatBackendOnLogout,
  repairProjectChatBackendOnLogout
} from "./chat/config.js";
import { OmegaProviderStore } from "./providers/provider-store.js";
import { ALL_AUTH_PROVIDERS, getProviderCredential, loadAuthKeyringStrict, normalizeProviderId, removeGatewayCredentialOnly, removeProviderCredential, scrubAuthKeyringBackup, type MultiProviderKeyring } from "./auth/keyring.js";
import {
  CONNECT_OAUTH_PROVIDERS,
  CONNECT_OAUTH_VENDORS,
  configuredOAuthProviderIds,
  configuredOAuthProviderLabel,
  normalizeEnterpriseHost,
  oauthProviderVendors,
  resolveOAuthProviderConfig,
  resolveOAuthProviderConfigAsync
} from "./connect/providers.js";
import { localServerLine, looksLikePastedCredential, resolveVendorArgument, UNKNOWN_VENDOR_EXIT_CODE, unknownVendorMessage, vendorListText, vendorNameFlag } from "./connect/vendor-argument.js";
import { checkLoadedModelPolicy, checkManagedLoginPolicy, loadManagedSettings, type ManagedLoginMethod } from "./chat/managed-settings.js";
import { getTelemetryClient } from "./telemetry/index.js";
import {
  OAuthError,
  resolveOAuthFlowVariant,
  runCodePasteLogin,
  runDeviceCodeLogin,
  runOAuthLogin,
  revokeOAuthToken,
  type DevicePromptInfo
} from "./connect/oauth-flow.js";
import { readAzureCliCredential } from "./connect/azure-cli.js";
import { readClaudeCodeCredential, readCodexCredential, readCopilotAppsCredential, readGeminiCredential, readOpenCodeCredential, readQwenCredential } from "./connect/foreign-readers.js";
import { resolveGoogleAdcCredential } from "./connect/vertex-adc.js";
import type { ClaudeCodeBinaryLookup } from "@omega/code-worker-adapter";
import {
  CLAUDE_CODE_BACKEND,
  CLAUDE_CODE_DEFAULT_MODEL,
  probeClaudeCodeAuthStatus,
  type ClaudeCodeAuthStatus,
  type RunClaudeCodeLoginResult
} from "./chat/claude-code-backend.js";
import {
  claudeCodeStatusLine,
  claudeCodeSubscriptionRoute,
  confirmRemoveUnusedClaudeToken,
  hasOnlyQuarantinedAnthropicCredential,
  readAnthropicConsoleKey,
  removeUnusedClaudeToken,
  replaceUnusedClaudeTokenWithApiKey,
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
  /** Test seam for the read-only gcloud ADC fallback. */
  readonly execGcloud?: (args: readonly string[]) => Promise<string>;
  /** Project/workspace root for setup flows that need chat config parity. */
  readonly workspaceRoot?: string;
  /** Test seam: the host probe behind setup's project sandbox readiness gate. */
  readonly sandboxNetworkHost?: SandboxNetworkNoneHostInput;
  readonly autoCallback?: (authorizeUrl: string, redirectUri: string) => { code?: string; state?: string; clientId?: string };
  /** Codex credential reader override (tests inject fixtures instead of the real file). */
  readonly readCodex?: typeof readCodexCredential;
  /** Claude Code credential reader override (tests inject fixtures instead of the real file). */
  readonly readClaudeCode?: typeof readClaudeCodeCredential;
  /** OpenCode credential reader override (tests inject fixtures instead of the real file). */
  readonly readOpenCode?: typeof readOpenCodeCredential;
  /** Gemini CLI credential reader override (tests inject fixtures instead of the real file). */
  readonly readGemini?: typeof readGeminiCredential;
  /** GitHub Copilot editor credential reader override (tests inject fixtures instead of the real file). */
  readonly readCopilot?: typeof readCopilotAppsCredential;
  /** Azure CLI credential reader override (tests inject a fixture instead of invoking `az`). */
  readonly readAzureCli?: typeof readAzureCliCredential;
  /** Qwen Code credential reader override (tests inject fixtures instead of the real file). */
  readonly readQwen?: typeof readQwenCredential;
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
  /** Optional stdin reader for `--key-stdin` in tests; defaults to reading piped stdin to EOF. */
  readonly readStdin?: () => Promise<string>;
}

const VENDORS: readonly ConnectVendor[] = [...CONNECT_VENDORS, "vertex"];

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
function vendorFromArgs(args: readonly string[], env: NodeJS.ProcessEnv = process.env): ConnectVendor | undefined {
  const resolved = resolveVendorArgument(args, undefined, env);
  return resolved.kind === "unknown" ? undefined : resolved.kind === "vendor" ? resolved.vendor : "anthropic";
}

/** The token the operator typed in vendor position when it names no known vendor. */
function unknownVendorToken(args: readonly string[], env: NodeJS.ProcessEnv = process.env): string | undefined {
  const resolved = resolveVendorArgument(args, undefined, env);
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
      const vendor = vendorFromArgs(rest, env);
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

const LOGIN_VALUE_FLAGS = new Set(["--key", "--vendor", "--provider", "--enterprise-url", "--client-id", "--account", "--org", "--resource"]);
const LOGIN_BOOL_FLAGS = new Set([
  "--api-key",
  "--key-stdin",
  "--reuse",
  "--oauth",
  "--yes",
  "--pair",
  "--accept-subscription-terms",
  "--device",
  "--headless",
  "--browser",
  "--adc",
  "--default",
  "--set-default",
  "--help",
  "-h"
]);

const LOGOUT_VALUE_FLAGS = new Set(["--vendor", "--provider"]);
const LOGOUT_BOOL_FLAGS = new Set(["--all", "--yes", "-y", "--claude-token", "--json", "--help", "-h"]);

function formatUnknownFlagForError(flag: string): string {
  const bare = flag.replace(/^-+/, "");
  if (flag.length <= 32 && /^--?[A-Za-z0-9][A-Za-z0-9-]*$/.test(flag) && !looksLikePastedCredential(bare)) {
    return flag;
  }
  return "(not shown)";
}

async function readAllStdinBytes(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function formatStoredKeyHint(rawKey: string): string {
  return rawKey.length >= 20 ? `ending in …${rawKey.slice(-4)}` : "masked";
}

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

function unknownLoginFlag(args: readonly string[], env: NodeJS.ProcessEnv = process.env): string | undefined {
  const configured = new Set<string>(configuredOAuthProviderIds(env));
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
    const bare = flag.startsWith("--") ? flag.slice(2) : "";
    if (bare.length > 0 && eq < 0 && (vendorForBackend(bare) !== undefined || isClaudeCodeLoginAlias(bare) || configured.has(bare))) continue;
    return arg;
  }
  return undefined;
}

function unknownLogoutFlags(args: readonly string[], env: NodeJS.ProcessEnv = process.env): string[] {
  const configured = new Set<string>(configuredOAuthProviderIds(env));
  const unknown: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined || arg === "--") break;
    if (!arg.startsWith("-")) continue;
    const eq = arg.indexOf("=");
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    if (LOGOUT_VALUE_FLAGS.has(flag)) {
      if (eq < 0 && args[i + 1] !== undefined) i += 1;
      continue;
    }
    if (flag === "--claude-token") continue;
    if (LOGOUT_BOOL_FLAGS.has(flag) && eq < 0) continue;
    const bare = flag.startsWith("--") ? flag.slice(2) : "";
    if (bare.length > 0 && eq < 0 && (vendorForBackend(bare) !== undefined || configured.has(bare))) continue;
    unknown.push(arg);
  }
  return unknown;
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

  const badLoginFlag = unknownLoginFlag(args, io.env ?? process.env);
  if (badLoginFlag !== undefined) {
    writeErr(io, `Unknown login option: ${formatUnknownFlagForError(badLoginFlag)}. Run \`omega login --help\` for supported flags.\n`);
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

  // Keep the legacy no-vendor shorthand as the local Claude Code route. The explicit
  // `omega auth login --anthropic --reuse` form is the read-only credential import.
  const initialVendorArgument = resolveVendorArgument(args);
  if (hasFlag(args, "--reuse") && initialVendorArgument.kind === "none") {
    const env = io.env ?? process.env;
    const store = io.store ?? new OmegaConnectStore({ env });
    return await runClaudeCodeLoginAndPersist(io, store, env, hasFlag(args, "--default") || hasFlag(args, "--set-default"), args);
  }

  // A token in vendor position that names no vendor is refused HERE, before the method flag can
  // carry it into `auth login` as the default vendor. `omega login invalid-vendor --api-key --key X`
  // used to arrive at `auth login --anthropic --api-key --key X` and overwrite the real credential.
  const vendorArgument = resolveVendorArgument(args, undefined, io.env ?? process.env);
  if (vendorArgument.kind === "unknown") {
    writeErr(io, unknownVendorMessage(vendorArgument.token, "login", vendorNameFlag(args)));
    return UNKNOWN_VENDOR_EXIT_CODE; // 2, a usage error naming the closest vendors
  }

  // Explicit forms delegate straight to `auth login` (which auto-opens the browser or device flow for --oauth).
  const explicitVendor = vendorArgument.kind === "vendor" ? vendorArgument.vendor : undefined;
  const implicitOAuth =
    hasFlag(args, "--adc") ||
    hasFlag(args, "--device") ||
    hasFlag(args, "--headless") ||
    hasFlag(args, "--browser") ||
    hasFlag(args, "--accept-subscription-terms") ||
    valueAfter(args, "--enterprise-url") !== undefined ||
    valueAfter(args, "--account") !== undefined;
  const explicitMethod = hasFlag(args, "--api-key") || hasFlag(args, "--key-stdin")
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
    const method = explicitMethod ?? (keyValue !== undefined
      ? "--api-key"
      : explicitVendor === "azure"
        ? "--reuse"
        : (explicitVendor === "github-copilot" || explicitVendor === "opencode" || explicitVendor === "openai-chatgpt" || explicitVendor === "gitlab")
          ? "--oauth"
          : "--api-key");
    const enterpriseUrl = valueAfter(args, "--enterprise-url");
    const clientId = valueAfter(args, "--client-id");
    const account = valueAfter(args, "--account");
    return await authCommand(
      [
        "login",
        vendorFlag,
        method,
        ...(keyValue !== undefined ? ["--key", keyValue] : []),
        ...(hasFlag(args, "--key-stdin") ? ["--key-stdin"] : []),
        ...(enterpriseUrl !== undefined ? ["--enterprise-url", enterpriseUrl] : []),
        ...(clientId !== undefined ? ["--client-id", clientId] : []),
        ...(valueAfter(args, "--resource") !== undefined ? ["--resource", valueAfter(args, "--resource")!] : []),
        ...(account !== undefined ? ["--account", account] : []),
        ...(hasFlag(args, "--yes") ? ["--yes"] : []),
        ...(hasFlag(args, "--accept-subscription-terms") ? ["--accept-subscription-terms"] : []),
        ...(hasFlag(args, "--device") ? ["--device"] : []),
        ...(hasFlag(args, "--headless") ? ["--headless"] : []),
        ...(hasFlag(args, "--browser") ? ["--browser"] : []),
        ...(hasFlag(args, "--adc") ? ["--adc"] : []),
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
    "omega login [<vendor>] [--api-key | --oauth | --reuse] [--key <value>] [--resource <name>] [--device | --headless | --browser] [--enterprise-url <url>] [--account <account>] [--accept-subscription-terms] [--yes]",
    "",
    "The quick way to connect a model. With no arguments it offers a choice:",
    "  1) Claude subscription — sign in via your local Claude Code (`claude`) for `omega chat --backend claude-code` and code-worker",
    "  2) Anthropic API key — sign in to the Anthropic Console in your browser and paste a key (metered)",
    "  3) OpenAI API key",
    "  4) Sign in with OAuth / subscription — Claude Pro/Max, ChatGPT, GitHub Copilot, xAI, OpenCode, Hugging Face, Qwen Code, Kimi, OpenRouter, Google, Vertex AI, GitLab Duo, Snowflake Cortex, Poe",
    "  5) Other vendor API key — any supported model provider",
    "",
    "  omega login [--device | --api-key <key>] [--gateway-url <url>]  sign in to Future AGI AI Gateway (stores in ~/.omega/auth.json; default: device-code)\n  omega login --provider <id> [--api-key <k> | --oauth | --device] [--base-url <url>]  multi-provider keyring login",
    "  omega login claude        open the Anthropic Console's API-keys page, then paste the key (hidden prompt)",
    "  omega login claude --oauth",
    "  omega login --reuse",
    "                            Claude subscription via your own local Claude Code (`claude auth status` / `claude auth login`);",
    "                            reads and stores no Claude token; ready for `omega chat --backend claude-code`",
    "  omega login <vendor> --oauth [--device|--headless|--browser] [--accept-subscription-terms]",
    `                            OAuth / subscription sign-in for: ${CONNECT_OAUTH_VENDORS.join(", ")} (vertex uses --adc)`,
    "                            (auto-defaults to device-code / code-paste over SSH, CI, and containers;",
    "                            GitHub Copilot supports --enterprise-url <url> or GH_HOST; Snowflake Cortex accepts --account <account> or SNOWFLAKE_ACCOUNT)",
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
    return (report.credentialStoreErrors?.length ?? 0) > 0 ? 1 : 0;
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
  // Use the same resolver that requests use for the effective source. The fast report supplies
  // display-safe previews and shadowing notes; the resolver is authoritative for precedence.
  const { inspectFastAuthStatus } = await import("./startup-fast-path.js");
  const fastReport = inspectFastAuthStatus({ ...env, OMEGA_HOME: store.dir });
  for (const storeError of fastReport.credentialStoreErrors ?? []) {
    if (storeError.path === store.file) continue; // connect.json failures already returned above
    writeErr(io, `omega auth · store: ${storeError.path}\n  ⚠ WARNING: unreadable credential store (${storeError.error}) — stored credentials could not be loaded.\n  Fix: repair or remove ${storeError.path}, then re-run \`omega login\`.\n`);
  }
  for (const vendor of VENDORS) {
    const cred = config.credentials[vendor];
    const fastEntry = fastReport.vendors.find((entry) => entry.vendor === vendor);
    const resolved = fastEntry?.configured
      ? await resolveConnectBackend({ vendor, store, env }).catch(() => undefined)
      : undefined;
    if (fastEntry?.configured === true && resolved?.ok === true) {
      const source = resolved.source === "env"
        ? `env ${fastEntry.envVar ?? vendorEnvApiKey(vendor, env)?.envVar ?? "API key"}`
        : resolved.source === "key-file"
          ? `key file ${fastEntry.keyFile ?? `${store.dir}/${vendor}.key`}`
          : cred?.source ?? fastEntry.credentialSource ?? "stored";
      const preview = cred?.secret.preview() ?? fastEntry.preview ?? "****";
      let expiry = "";
      if (cred?.expiresAt !== undefined && Number.isFinite(cred.expiresAt)) {
        const date = new Date(cred.expiresAt);
        if (!Number.isNaN(date.getTime())) expiry = ` · expires ${date.toISOString()}`;
      }
      const hostNote = cred?.meta?.enterpriseHost ? ` · host ${cred.meta.enterpriseHost}` : "";
      const flowNote = cred?.meta?.oauthFlow ? ` · ${cred.meta.oauthFlow}` : "";
      const overrideNote = fastEntry.overrideNote !== undefined ? ` — ${fastEntry.overrideNote}` : "";
      writeOut(io, `  ${vendor}: ${resolved.authMode} (${source}) ${preview}${expiry}${hostNote}${flowNote}${overrideNote}\n`);
    } else if (cred !== undefined) {
      let expiry = "";
      if (typeof cred.expiresAt === "number" && Number.isFinite(cred.expiresAt)) {
        const d = new Date(cred.expiresAt);
        if (!Number.isNaN(d.getTime())) expiry = ` · expires ${d.toISOString()}`;
      }
      const hostNote = cred.meta?.enterpriseHost ? ` · host ${cred.meta.enterpriseHost}` : "";
      const flowNote = cred.meta?.oauthFlow ? ` · ${cred.meta.oauthFlow}` : "";
      writeOut(
        io,
        `  ${vendor}: ${cred.authMode} (${cred.source ?? "manual"}) ${cred.secret.preview()}${expiry}${hostNote}${flowNote}\n`
      );
    } else if (fastEntry?.source === "env") {
      writeOut(io, `  ${vendor}: apiKey (env ${fastEntry.envVar}) — not stored; available as a fallback${fastEntry.overrideNote !== undefined ? ` — ${fastEntry.overrideNote}` : ""}\n`);
    } else if (fastEntry?.source === "key-file") {
      writeOut(io, `  ${vendor}: apiKey (key file ${fastEntry.keyFile}) — not stored${fastEntry.overrideNote !== undefined ? ` — ${fastEntry.overrideNote}` : ""}\n`);
    } else if (vendor === "vertex") {
      writeOut(io, "  vertex: not configured (run `omega auth login --vertex --adc`)\n");
    } else {
      const envFallback = vendorEnvApiKey(vendor, env);
      writeOut(io, envFallback !== undefined
        ? `  ${vendor}: apiKey (env ${envFallback.envVar}) — not stored; available as a fallback\n`
        : `  ${vendor}: not configured\n`);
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
  return (fastReport.credentialStoreErrors?.length ?? 0) > 0 ? 1 : 0;
}

async function authLogout(io: AuthCommandIo, store: OmegaConnectStore, env: NodeJS.ProcessEnv, rest: readonly string[]): Promise<number> {
  const unknownFlags = unknownLogoutFlags(rest, env);
  if (hasFlag(rest, "--all")) {
    const allowedWithAll = new Set(["--all", "--json", "--yes", "-y", "--help", "-h"]);
    for (const arg of rest) {
      if (arg === "--") break;
      if (arg.startsWith("-") && !allowedWithAll.has(arg)) {
        writeErr(io, `Unknown logout option: ${formatUnknownFlagForError(arg)}. Run \`omega auth --help\` for supported flags.\n`);
        return 2;
      }
    }
  } else if (unknownFlags.length > 0) {
    const preResolved = resolveVendorArgument(rest, undefined, env);
    const hasExplicitTarget =
      rest.some((arg) => arg === "--claude-token" || arg.startsWith("--claude-token=")) ||
      preResolved.kind === "vendor" ||
      (preResolved.kind === "unknown" &&
        (preResolved.token.trim().toLowerCase() === "gateway" || preResolved.token.trim().toLowerCase() === "custom"));
    if (!hasExplicitTarget) {
      writeErr(io, `Unknown logout option: ${formatUnknownFlagForError(unknownFlags[0]!)}. Run \`omega auth --help\` for supported flags.\n`);
      return 2;
    }
    for (const ignoredFlag of unknownFlags) {
      writeErr(io, `Warning: ignoring unrecognized logout option ${formatUnknownFlagForError(ignoredFlag)}. Run \`omega auth --help\` for supported flags.\n`);
    }
  }
  if (rest.some((arg) => arg === "--claude-token" || arg.startsWith("--claude-token="))) {
    // Only the quarantined Claude subscription token, after a typed y or --yes.
    const repairStaleDefault = (await store.load().catch(() => undefined))?.credentials.anthropic?.authMode === "oauth";
    let code: number;
    try {
      code = await removeUnusedClaudeToken(claudeTokenContext(io), store, rest);
    } catch (error) {
      const detail = error instanceof SyntaxError ? "not valid JSON" : (error instanceof Error ? error.message : String(error));
      writeErr(io, `Could not read connect store (${store.file}): ${detail}\n`);
      return 1;
    }
    if (code === 0) {
      try {
        await scrubConnectStoreBackup(store.file, "anthropic-claude-token");
      } catch (error) {
        const detail = error instanceof SyntaxError ? "not valid JSON" : (error instanceof Error ? error.message : String(error));
        writeErr(io, `Could not update connect store backup (${store.file}.bak): ${detail}\n`);
        return 1;
      }
      scrubConnectBackups(connectHomeDir(env), "anthropic-claude-token");
    }
    if (code === 0 && repairStaleDefault) {
      const remaining = await store.load().catch(() => undefined);
      if (remaining !== undefined && remaining.credentials.anthropic === undefined && !(await anthropicStillResolves(store, env))) {
        const fallback = await findFallbackLogoutVendor(
          "anthropic", remaining, logoutProviderStore(store, env), env
        );
        const repaired = repairDefaultUserChatBackendOnLogout(
          store.dir,
          "anthropic",
          fallback.vendor !== undefined
            ? { backend: fallback.vendor, model: defaultModelForVendor(fallback.vendor, remaining.credentials[fallback.vendor]?.authMode ?? "apiKey") }
            : undefined
        );
        repairProjectChatBackendOnLogout(io.workspaceRoot ?? process.cwd(), "anthropic");
        if (repaired && fallback.vendor === undefined && fallback.skippedByPolicy.length > 0) {
          writeOut(
            io,
            `Cleared default backend (remaining stored ${fallback.skippedByPolicy.length === 1 ? "provider" : "providers"} ${fallback.skippedByPolicy.join(", ")} blocked by managed policy).\n`
          );
        }
      }
    }
    return code;
  }
  const providerStore = env["OMEGA_PROVIDERS_FILE"]?.trim() ? new OmegaProviderStore({ env }) : new OmegaProviderStore({ env, dir: store.dir });
  const formatStoreError = (action: string, label: string, filePath: string, error: unknown): string => {
    const detail = error instanceof SyntaxError ? "not valid JSON" : (error instanceof Error ? error.message : String(error));
    return `Could not ${action} ${label} (${filePath}): ${detail}`;
  };
  if (hasFlag(rest, "--all")) {
    const storeErrors: string[] = [];
    let credentialsById: Partial<Record<string, ConnectCredential>> = {};
    try {
      const loaded = await store.load();
      credentialsById = loaded.credentials as Partial<Record<string, ConnectCredential>>;
    } catch (error) {
      storeErrors.push(formatStoreError("read", "connect store", store.file, error));
    }
    const removedVendors: string[] = [];
    let allProviderAccounts: Awaited<ReturnType<OmegaProviderStore["list"]>>["accounts"] = [];
    try {
      allProviderAccounts = (await providerStore.list()).accounts.filter(
        (a) => (Object.hasOwn(a, "provenance") ? a.provenance : undefined) !== "connect-v1"
      );
    } catch (error) {
      storeErrors.push(formatStoreError("read", "providers store", providerStore.file, error));
    }
    let authKeyring: MultiProviderKeyring | undefined;
    let storedGateway: StoredGatewayAuth | undefined;
    try {
      authKeyring = loadAuthKeyringStrict(env);
      storedGateway = loadGatewayAuthStrict(env);
    } catch (error) {
      storeErrors.push(formatStoreError("read", "auth store", resolveGatewayAuthPath(env), error));
    }
    const logoutCandidates = Array.from(new Set<string>([
      ...VENDORS,
      ...configuredOAuthProviderIds(env),
      ...Object.keys(credentialsById),
      ...ALL_AUTH_PROVIDERS.filter((id) => id !== "future-agi"),
      ...allProviderAccounts.map((a) => a.providerId)
    ]));
    for (const candidate of logoutCandidates) {
      const stored = credentialsById[candidate];
      const providerAccounts = allProviderAccounts.filter((a) => a.providerId === candidate);
      const authProviderId = normalizeProviderId(candidate);
      let removedAny = false;
      if (stored !== undefined) {
        let oauthProvider: ReturnType<typeof resolveOAuthProviderConfig>;
        if (stored.authMode === "oauth") {
          try {
            oauthProvider = resolveOAuthProviderConfig(candidate as ConnectVendor, {
              env,
              ...(stored.meta?.snowflakeAccount !== undefined ? { account: stored.meta.snowflakeAccount } : {}),
              ...(stored.meta?.enterpriseHost !== undefined ? { enterpriseUrl: stored.meta.enterpriseHost } : {})
            });
          } catch {
            oauthProvider = undefined;
          }
        }
        if (oauthProvider?.revokeUrl !== undefined) {
          await revokeOAuthToken({ provider: oauthProvider, accessToken: stored.secret.reveal(), fetch: io.fetch ?? fetch }).catch(() => undefined);
        }
        try {
          await store.clearCredential(candidate as ConnectVendor);
          removedAny = true;
        } catch (error) {
          storeErrors.push(formatStoreError("update", "connect store", store.file, error));
        }
      }
      for (const acct of providerAccounts) {
        try {
          if (await providerStore.removeAccount(acct.id)) {
            removedAny = true;
          }
        } catch (error) {
          storeErrors.push(formatStoreError("update", "providers store", providerStore.file, error));
        }
      }
      if (authProviderId !== undefined && authKeyring !== undefined && authKeyring.providers[authProviderId] !== undefined) {
        try {
          if (removeProviderCredential(authProviderId, env).removed) {
            removedAny = true;
          }
        } catch (error) {
          storeErrors.push(formatStoreError("update", "auth store", resolveGatewayAuthPath(env), error));
        }
      }
      if (removedAny) {
        removedVendors.push(candidate);
        repairDefaultUserChatBackendOnLogout(store.dir, candidate, undefined);
        repairProjectChatBackendOnLogout(io.workspaceRoot ?? process.cwd(), candidate);
      }
    }
    let gatewayRemoteRevoked = true;
    let removedGateway = false;
    if (authKeyring !== undefined && storedGateway !== undefined) {
      gatewayRemoteRevoked = await logoutGatewaySession({
        gatewayUrl: storedGateway.gatewayUrl,
        accessToken: storedGateway.accessToken,
        ...(io.fetch !== undefined ? { fetchImpl: io.fetch } : {})
      });
      try {
        removedGateway = removeGatewayCredentialOnly(env);
      } catch (error) {
        storeErrors.push(formatStoreError("update", "auth store", resolveGatewayAuthPath(env), error));
      }
    }
    if (removedGateway) {
      removedVendors.push("gateway");
      repairDefaultUserChatBackendOnLogout(store.dir, "gateway", undefined);
      repairProjectChatBackendOnLogout(io.workspaceRoot ?? process.cwd(), "gateway");
    }
    try {
      await scrubConnectStoreBackup(store.file, "all");
    } catch (error) {
      storeErrors.push(formatStoreError("update", "connect store backup", `${store.file}.bak`, error));
    }
    try {
      await providerStore.scrubBackupForProvider("all");
    } catch (error) {
      storeErrors.push(formatStoreError("update", "providers store backup", `${providerStore.file}.bak`, error));
    }
    try {
      scrubAuthKeyringBackup("all", env);
    } catch (error) {
      storeErrors.push(formatStoreError("update", "auth store backup", `${resolveGatewayAuthPath(env)}.bak`, error));
    }
    const scrubbedUpgradeBackups = scrubConnectBackups(connectHomeDir(env));
    if (removedVendors.length > 0) {
      writeOut(io, `Removed stored credentials for: ${removedVendors.join(", ")}.\n`);
    } else if (scrubbedUpgradeBackups > 0 && storeErrors.length === 0) {
      writeOut(io, "Removed stored credentials from upgrade backups.\n");
    }
    if (removedGateway && !gatewayRemoteRevoked) {
      writeErr(
        io,
        "Warning: local gateway credential removed, but remote session revocation failed; the session may still be active on the server.\n"
      );
    }
    if (storeErrors.length > 0) {
      for (const errLine of storeErrors) {
        writeErr(io, `${errLine}\n`);
      }
      return 1;
    }
    if (removedVendors.length === 0 && scrubbedUpgradeBackups === 0) {
      writeOut(io, "No stored credentials; nothing removed.\n");
    }
    return 0;
  }
  const resolvedVendor = resolveVendorArgument(rest, undefined, env);
  let vendor: ConnectVendor | undefined;
  if (resolvedVendor.kind === "none") {
    const isInteractive = io.isTty ?? Boolean(process.stdin.isTTY);
    if (!isInteractive) {
      writeErr(
        io,
        "Warning: `omega auth logout` without a vendor defaults to anthropic for compatibility; pass a vendor name (e.g. `omega auth logout anthropic`) or `--all`.\n"
      );
      vendor = "anthropic";
    } else {
      const storeErrors: string[] = [];
      let credentialsById: Partial<Record<string, ConnectCredential>> = {};
      try {
        const loaded = await store.load();
        credentialsById = loaded.credentials as Partial<Record<string, ConnectCredential>>;
      } catch (error) {
        storeErrors.push(formatStoreError("read", "connect store", store.file, error));
      }
      const storedNames: string[] = [];
      let allProviderAccounts: Awaited<ReturnType<OmegaProviderStore["list"]>>["accounts"] = [];
      try {
        allProviderAccounts = (await providerStore.list()).accounts.filter(
          (a) => (Object.hasOwn(a, "provenance") ? a.provenance : undefined) !== "connect-v1"
        );
      } catch (error) {
        storeErrors.push(formatStoreError("read", "providers store", providerStore.file, error));
      }
      let authKeyring: MultiProviderKeyring | undefined;
      let storedGateway: StoredGatewayAuth | undefined;
      try {
        authKeyring = loadAuthKeyringStrict(env);
        storedGateway = loadGatewayAuthStrict(env);
      } catch (error) {
        storeErrors.push(formatStoreError("read", "auth store", resolveGatewayAuthPath(env), error));
      }
      const logoutCandidates = Array.from(new Set<string>([
        ...VENDORS,
        ...configuredOAuthProviderIds(env),
        ...Object.keys(credentialsById),
        ...ALL_AUTH_PROVIDERS.filter((id) => id !== "future-agi"),
        ...allProviderAccounts.map((a) => a.providerId)
      ]));
      for (const candidate of logoutCandidates) {
        const hasConnect = credentialsById[candidate] !== undefined;
        const accounts = allProviderAccounts.filter((a) => a.providerId === candidate);
        const authProviderId = normalizeProviderId(candidate);
        const hasKeyring = authProviderId !== undefined && authKeyring?.providers[authProviderId] !== undefined;
        if (hasConnect || accounts.length > 0 || hasKeyring) {
          storedNames.push(candidate);
        }
      }
      if (storedGateway !== undefined) {
        storedNames.push("gateway");
      }
      if (storedNames.length > 0) {
        writeErr(io, `Stored credentials: ${storedNames.join(", ")}.\n`);
      } else if (storeErrors.length === 0) {
        writeErr(io, "No stored vendor credentials found.\n");
      }
      if (storeErrors.length > 0) {
        for (const errLine of storeErrors) {
          writeErr(io, `${errLine}\n`);
        }
        return 1;
      }
      writeErr(io, "Specify a vendor to log out: omega auth logout <vendor>  (or omega auth logout --all; for custom providers, run omega providers remove <id>).\n");
      return UNKNOWN_VENDOR_EXIT_CODE;
    }
  } else if (resolvedVendor.kind === "vendor") {
    vendor = resolvedVendor.vendor;
  }
  if (resolvedVendor.kind === "unknown") {
    const tokenLower = resolvedVendor.token.trim().toLowerCase();
    if (tokenLower === "gateway") {
      let storedGateway: StoredGatewayAuth | undefined;
      try {
        storedGateway = loadGatewayAuthStrict(env);
      } catch (error) {
        writeErr(io, `${formatStoreError("read", "auth store", resolveGatewayAuthPath(env), error)}\n`);
        return 1;
      }
      if (storedGateway === undefined) {
        try {
          scrubAuthKeyringBackup("future-agi", env);
        } catch (error) {
          writeErr(io, `${formatStoreError("update", "auth store backup", `${resolveGatewayAuthPath(env)}.bak`, error)}\n`);
          return 1;
        }
        writeOut(io, "No gateway credential stored; nothing removed.\n");
        return 0;
      }
      const revokedRemote = await logoutGatewaySession({
        gatewayUrl: storedGateway.gatewayUrl,
        accessToken: storedGateway.accessToken,
        ...(io.fetch !== undefined ? { fetchImpl: io.fetch } : {})
      });
      let removedGateway = false;
      try {
        removedGateway = removeGatewayCredentialOnly(env);
      } catch (error) {
        writeErr(io, `${formatStoreError("update", "auth store", resolveGatewayAuthPath(env), error)}\n`);
        return 1;
      }
      try {
        scrubAuthKeyringBackup("future-agi", env);
      } catch (error) {
        writeErr(io, `${formatStoreError("update", "auth store backup", `${resolveGatewayAuthPath(env)}.bak`, error)}\n`);
        return 1;
      }
      if (removedGateway) {
        repairDefaultUserChatBackendOnLogout(store.dir, "gateway", undefined);
        repairProjectChatBackendOnLogout(io.workspaceRoot ?? process.cwd(), "gateway");
        writeOut(io, "Removed stored credentials for: gateway.\n");
        if (!revokedRemote) {
          writeErr(
            io,
            "Warning: local gateway credential removed, but remote session revocation failed; the session may still be active on the server.\n"
          );
        }
      } else {
        writeOut(io, "No gateway credential stored; nothing removed.\n");
      }
      return 0;
    }
    if (tokenLower === "custom") {
      let authKeyring: MultiProviderKeyring;
      try {
        authKeyring = loadAuthKeyringStrict(env);
      } catch (error) {
        writeErr(io, `${formatStoreError("read", "auth store", resolveGatewayAuthPath(env), error)}\n`);
        return 1;
      }
      if (authKeyring.providers["custom"] === undefined) {
        try {
          scrubAuthKeyringBackup("custom", env);
        } catch (error) {
          writeErr(io, `${formatStoreError("update", "auth store backup", `${resolveGatewayAuthPath(env)}.bak`, error)}\n`);
          return 1;
        }
        writeOut(io, "No custom credential stored; nothing removed.\n");
        return 0;
      }
      let removedCustom = false;
      try {
        removedCustom = removeProviderCredential("custom", env).removed;
      } catch (error) {
        writeErr(io, `${formatStoreError("update", "auth store", resolveGatewayAuthPath(env), error)}\n`);
        return 1;
      }
      try {
        scrubAuthKeyringBackup("custom", env);
      } catch (error) {
        writeErr(io, `${formatStoreError("update", "auth store backup", `${resolveGatewayAuthPath(env)}.bak`, error)}\n`);
        return 1;
      }
      if (removedCustom) {
        repairDefaultUserChatBackendOnLogout(store.dir, "custom", undefined);
        repairProjectChatBackendOnLogout(io.workspaceRoot ?? process.cwd(), "custom");
        writeOut(io, "Removed stored credentials for: custom.\n");
      } else {
        writeOut(io, "No custom credential stored; nothing removed.\n");
      }
      return 0;
    }
    const [{ loadModelRegistry }, { loadCustomProviders }] = await Promise.all([
      import("./connect/model-registry-overlay.js"),
      import("./chat/custom-providers/load.js")
    ]);
    const customIds = new Set<string>([
      ...loadModelRegistry({ env }).providers.map((p) => p.id.toLowerCase()),
      ...loadCustomProviders(env).map((p) => p.id.toLowerCase())
    ]);
    if (customIds.has(tokenLower)) {
      writeErr(io, `Custom provider '${tokenLower}' is managed separately from built-in vendors. Remove it with \`omega providers remove ${tokenLower}\`.\n`);
      return UNKNOWN_VENDOR_EXIT_CODE;
    }
    writeErr(io, unknownVendorMessage(resolvedVendor.token, "auth logout", vendorNameFlag(rest)));
    return UNKNOWN_VENDOR_EXIT_CODE;
  }
  if (vendor === undefined) {
    return UNKNOWN_VENDOR_EXIT_CODE;
  }
  const storeErrors: string[] = [];
  let stored: ConnectCredential | undefined;
  try {
    const loaded = await store.load();
    stored = loaded.credentials[vendor];
  } catch (error) {
    storeErrors.push(formatStoreError("read", "connect store", store.file, error));
  }
  let providerAccounts: Awaited<ReturnType<OmegaProviderStore["accountsFor"]>> = [];
  try {
    providerAccounts = (await providerStore.accountsFor(vendor)).filter(
      (a) => (Object.hasOwn(a, "provenance") ? a.provenance : undefined) !== "connect-v1"
    );
  } catch (error) {
    storeErrors.push(formatStoreError("read", "providers store", providerStore.file, error));
  }
  const authProviderId = normalizeProviderId(vendor);
  let authKeyring: MultiProviderKeyring | undefined;
  if (authProviderId !== undefined) {
    try {
      authKeyring = loadAuthKeyringStrict(env);
    } catch (error) {
      storeErrors.push(formatStoreError("read", "auth store", resolveGatewayAuthPath(env), error));
    }
  }
  let removedFromConnect = false;
  let removedProviderAccounts = 0;
  let removedFromKeyring = false;
  if (stored !== undefined) {
    let oauthProvider: ReturnType<typeof resolveOAuthProviderConfig>;
    if (stored.authMode === "oauth") {
      try {
        oauthProvider = resolveOAuthProviderConfig(vendor, {
          env,
          ...(stored.meta?.snowflakeAccount !== undefined ? { account: stored.meta.snowflakeAccount } : {}),
          ...(stored.meta?.enterpriseHost !== undefined ? { enterpriseUrl: stored.meta.enterpriseHost } : {})
        });
      } catch {
        // Logout must always clear stored credentials even if provider env or config is missing/invalid.
        oauthProvider = undefined;
      }
    }
    if (oauthProvider?.revokeUrl !== undefined) {
      await revokeOAuthToken({ provider: oauthProvider, accessToken: stored.secret.reveal(), fetch: io.fetch ?? fetch }).catch(() => undefined);
    }
    try {
      await store.clearCredential(vendor);
      removedFromConnect = true;
    } catch (error) {
      storeErrors.push(formatStoreError("update", "connect store", store.file, error));
    }
  }
  for (const acct of providerAccounts) {
    try {
      if (await providerStore.removeAccount(acct.id)) {
        removedProviderAccounts += 1;
      }
    } catch (error) {
      storeErrors.push(formatStoreError("update", "providers store", providerStore.file, error));
    }
  }
  if (authProviderId !== undefined && authKeyring?.providers[authProviderId] !== undefined) {
    try {
      removedFromKeyring = removeProviderCredential(authProviderId, env).removed;
    } catch (error) {
      storeErrors.push(formatStoreError("update", "auth store", resolveGatewayAuthPath(env), error));
    }
  }
  try {
    await scrubConnectStoreBackup(store.file, vendor);
  } catch (error) {
    storeErrors.push(formatStoreError("update", "connect store backup", `${store.file}.bak`, error));
  }
  try {
    await providerStore.scrubBackupForProvider(vendor);
  } catch (error) {
    storeErrors.push(formatStoreError("update", "providers store backup", `${providerStore.file}.bak`, error));
  }
  if (authProviderId !== undefined) {
    try {
      scrubAuthKeyringBackup(authProviderId, env);
    } catch (error) {
      storeErrors.push(formatStoreError("update", "auth store backup", `${resolveGatewayAuthPath(env)}.bak`, error));
    }
  }
  if (removedFromConnect || removedProviderAccounts > 0 || removedFromKeyring) {
    // Repair global default backend in config.json if it pointed at the removed vendor so other projects stay usable.
    const remaining = await store.load().catch(() => undefined);
    const fallback = await findFallbackLogoutVendor(vendor, remaining, providerStore, env);
    const repaired = repairDefaultUserChatBackendOnLogout(
      store.dir,
      vendor,
      fallback.vendor !== undefined
        ? { backend: fallback.vendor, model: defaultModelForVendor(fallback.vendor, remaining?.credentials[fallback.vendor]?.authMode ?? "apiKey") }
        : undefined
    );
    repairProjectChatBackendOnLogout(io.workspaceRoot ?? process.cwd(), vendor);
    const removedLocations: string[] = [];
    if (removedFromConnect) removedLocations.push(store.file);
    if (removedProviderAccounts > 0) removedLocations.push(`${providerStore.file} (${removedProviderAccounts} account${removedProviderAccounts === 1 ? "" : "s"})`);
    if (removedFromKeyring) removedLocations.push("auth.json");
    writeOut(io, `Removed ${vendor} credential from ${removedLocations.join(", ")}.\n`);
    if (repaired && fallback.vendor === undefined && fallback.skippedByPolicy.length > 0) {
      writeOut(
        io,
        `Cleared default backend (remaining stored ${fallback.skippedByPolicy.length === 1 ? "provider" : "providers"} ${fallback.skippedByPolicy.join(", ")} blocked by managed policy).\n`
      );
    }
  }
  if (storeErrors.length > 0) {
    for (const errLine of storeErrors) {
      writeErr(io, `${errLine}\n`);
    }
    return 1;
  }
  const scrubbedBackups = scrubConnectBackups(connectHomeDir(env), vendor);
  if (!removedFromConnect && removedProviderAccounts === 0 && !removedFromKeyring && scrubbedBackups === 0) {
    // Nothing to remove: say so rather than report a removal that did not happen. (An env-var key
    // such as OPENAI_API_KEY is not stored here, so logout never affects it.)
    writeOut(io, `No ${vendor} credential stored; nothing removed.\n`);
  }
  return 0;
}

/** Whether managed policy permits switching the saved default to `candidate` after logout. */
function isLogoutFallbackPermitted(
  loadedManaged: ReturnType<typeof loadManagedSettings>,
  candidate: ConnectVendor,
  authMode: ConnectAuthMode
): boolean {
  if (loadedManaged.failClosed === true) return false;
  const allowedProviders = loadedManaged.settings.auth?.allowedProviders;
  if (
    allowedProviders !== undefined &&
    !checkManagedLoginPolicy({ auth: { allowedProviders } }, { provider: candidate }).allowed
  ) {
    return false;
  }
  const model = defaultModelForVendor(candidate, authMode);
  return checkLoadedModelPolicy(loadedManaged, model, candidate).allowed;
}

/** Pick a remaining permitted vendor across connect, providers, and auth stores for logout default repair. */
async function findFallbackLogoutVendor(
  removedVendor: ConnectVendor,
  remaining: Awaited<ReturnType<OmegaConnectStore["load"]>> | undefined,
  providerStore: OmegaProviderStore,
  env: NodeJS.ProcessEnv
): Promise<{ readonly vendor: ConnectVendor | undefined; readonly skippedByPolicy: readonly ConnectVendor[] }> {
  const loadedManaged = loadManagedSettings(env);
  const skippedByPolicy: ConnectVendor[] = [];
  const consider = (candidate: ConnectVendor, authMode: ConnectAuthMode): boolean => {
    if (isLogoutFallbackPermitted(loadedManaged, candidate, authMode)) {
      return true;
    }
    if (!skippedByPolicy.includes(candidate)) {
      skippedByPolicy.push(candidate);
    }
    return false;
  };
  if (remaining !== undefined) {
    for (const candidate of VENDORS) {
      if (candidate === removedVendor) continue;
      const cred = remaining.credentials[candidate];
      if (cred !== undefined && consider(candidate, cred.authMode)) {
        return { vendor: candidate, skippedByPolicy };
      }
    }
  }
  for (const candidate of VENDORS) {
    if (candidate === removedVendor) continue;
    const hasProviderAccount = (await providerStore.accountsFor(candidate).catch(() => [])).some(
      (a) => (Object.hasOwn(a, "provenance") ? a.provenance : undefined) !== "connect-v1"
    );
    const candidateAuthId = normalizeProviderId(candidate);
    const hasAuthKey = candidateAuthId !== undefined && getProviderCredential(candidateAuthId, env) !== undefined;
    if ((hasProviderAccount || hasAuthKey) && consider(candidate, "apiKey")) {
      return { vendor: candidate, skippedByPolicy };
    }
  }
  return { vendor: undefined, skippedByPolicy };
}

async function authLogin(
  io: AuthCommandIo,
  store: OmegaConnectStore,
  env: NodeJS.ProcessEnv,
  rest: readonly string[]
): Promise<number> {
  // Reject unknown flags BEFORE vendor resolution so a typo like `--anthropc` or `--opneai`
  // never falls back to the default vendor and never sends another vendor's key to Anthropic.
  const badLoginFlag = unknownLoginFlag(rest, env);
  if (badLoginFlag !== undefined) {
    writeErr(io, `Unknown login option: ${formatUnknownFlagForError(badLoginFlag)}. Run \`omega auth --help\` for supported flags.\n`);
    return 2;
  }
  // Vendor validation is the next thing this function does: an unknown vendor must not reach the
  // key prompt, the ToS gate, or `store.setCredential`. Falling back to the default here is how a
  // mistyped provider silently overwrote a real credential (OMEGA-QA-033).
  const vendor = vendorFromArgs(rest, env);
  if (vendor === undefined) {
    writeErr(io, unknownVendorMessage(unknownVendorToken(rest, env) ?? "", "login", vendorNameFlag(rest)));
    return UNKNOWN_VENDOR_EXIT_CODE;
  }
  const loadedManaged = loadManagedSettings(env);
  if (loadedManaged.failClosed === true) {
    writeErr(io, `Login blocked by managed settings: managed settings failed closed (${loadedManaged.errors.join("; ") || "malformed admin file"}).\n`);
    return 2;
  }
  const attemptMethod: ManagedLoginMethod = hasFlag(rest, "--device") || hasFlag(rest, "--headless")
    ? "oauth-device"
    : hasFlag(rest, "--adc") || hasFlag(rest, "--oauth") || hasFlag(rest, "--browser") || hasFlag(rest, "--reuse") || valueAfter(rest, "--enterprise-url") !== undefined || valueAfter(rest, "--account") !== undefined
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

  // --- OAuth paths: vendor support is validated BEFORE any terms gate. ---
  const wantsOAuth =
    hasFlag(rest, "--adc") ||
    hasFlag(rest, "--oauth") ||
    hasFlag(rest, "--device") ||
    hasFlag(rest, "--headless") ||
    hasFlag(rest, "--browser") ||
    valueAfter(rest, "--enterprise-url") !== undefined ||
    valueAfter(rest, "--account") !== undefined;
  // `--reuse` imports the selected vendor's existing CLI login read-only. Keep the historical
  // no-vendor form as the local Claude Code route; explicit `--anthropic --reuse` is the import.
  if (hasFlag(rest, "--reuse") && resolveVendorArgument(rest).kind === "none") {
    return await runClaudeCodeLoginAndPersist(
      io,
      store,
      env,
      hasFlag(rest, "--default") || hasFlag(rest, "--set-default"),
      rest
    );
  }
  // Azure CLI is an official Entra sign-in, not a browser OAuth flow. Both `--oauth` and `--reuse`
  // select the read-only Azure CLI token importer so the shell and TUI use the same path.
  if (vendor === "azure" && (wantsOAuth || hasFlag(rest, "--reuse"))) {
    return await reuseForeignCredential(io, store, env, vendor, {
      ...(valueAfter(rest, "--resource") !== undefined ? { resourceName: valueAfter(rest, "--resource") } : {})
    });
  }
  if (hasFlag(rest, "--reuse")) {
    return await reuseForeignCredential(io, store, env, vendor, {
      acceptSubscriptionTerms: hasFlag(rest, "--accept-subscription-terms"),
      yesPassed: hasFlag(rest, "--yes")
    });
  }

  // --- Subscription / OAuth paths: vendor support is validated BEFORE any terms gate! ---
  if (wantsOAuth) {
    const enterpriseUrl = valueAfter(rest, "--enterprise-url");
    const clientId = valueAfter(rest, "--client-id");
    // An editor login is the least-friction Copilot sign-in. Prefer importing it before starting
    // device OAuth, but fall through silently when the editor has no saved GitHub token.
    if (
      vendor === "github-copilot" &&
      !hasFlag(rest, "--device") &&
      !hasFlag(rest, "--headless") &&
      !hasFlag(rest, "--browser")
    ) {
      const reused = await reuseForeignCredential(io, store, env, vendor, {
        acceptSubscriptionTerms: hasFlag(rest, "--accept-subscription-terms"),
        yesPassed: hasFlag(rest, "--yes"),
        silentIfMissing: true,
        ...(enterpriseUrl !== undefined ? { enterpriseHost: enterpriseUrl } : {})
      });
      if (reused !== -1) return reused;
    }
    const account = valueAfter(rest, "--account");
    return await oauthLogin(io, store, vendor, {
      env,
      acceptSubscriptionTerms: hasFlag(rest, "--accept-subscription-terms"),
      yesPassed: hasFlag(rest, "--yes"),
      forceDevice: hasFlag(rest, "--device") || hasFlag(rest, "--headless"),
      forceBrowser: hasFlag(rest, "--browser"),
      forceAdc: hasFlag(rest, "--adc"),
      ...(enterpriseUrl !== undefined ? { enterpriseUrl } : {}),
      ...(clientId !== undefined ? { clientId } : {}),
      ...(account !== undefined ? { account } : {})
    });
  }

  // Accept a key via --key-stdin (piped or hidden TTY prompt), inline (--key <v>), or interactive hidden prompt.
  const inlineKey = valueAfter(rest, "--key");
  const keyStdin = hasFlag(rest, "--key-stdin");
  if (inlineKey !== undefined && keyStdin) {
    writeErr(io, "Pass either --key-stdin or --key, not both.\n");
    return 2;
  }
  let key = inlineKey;
  if (keyStdin) {
    if (io.readStdin !== undefined) {
      key = (await io.readStdin()).trim();
    } else if (io.prompt !== undefined || (io.isTty ?? Boolean(process.stdin.isTTY))) {
      key = await prompt(`Paste your ${vendor} API key (input hidden): `, { masked: true });
    } else {
      key = (await readAllStdinBytes()).trim();
    }
    if (key.length === 0) {
      writeErr(io, "No API key on stdin; nothing stored.\n");
      return 1;
    }
  } else if (key === undefined) {
    if (io.prompt === undefined && io.isTty === false) {
      writeErr(io, `No API key provided. Pass --key-stdin or --key <value>, or run interactively.\n`);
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

  const verification = await verifyVendorApiKey(vendor, key, { env, ...(io.fetch !== undefined ? { fetch: io.fetch } : {}) });
  if (verification.status === "rejected") {
    const detail = verification.reason !== undefined ? `: ${maskEchoedSpan(verification.reason)}` : "";
    writeErr(io, `Rejected ${vendor} API key (HTTP ${verification.httpStatus}${detail}); nothing stored.\n`);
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
    `Stored ${vendor} API key (${formatStoredKeyHint(key)}) in ${store.file}` +
      `${overToken === "replaced" ? "; it replaced the Claude subscription token" : ""}.\n`
  );

  // A vendor that also needs its resource or account (Azure, Snowflake Cortex) cannot build a backend
  // yet; the key is stored all the same, and the note below names the missing setting.
  const resolved = await resolveConnectBackend({ vendor, store, env }).catch((error: unknown) => ({
    ok: false as const,
    reason: error instanceof Error ? error.message : String(error)
  }));
  const replaceQuarantinedAnthropic =
    vendor !== "anthropic" && await hasOnlyQuarantinedAnthropicCredential(store, env);
  const defaultUpdated = persistDefaultUserChatBackend(
    store.dir,
    vendor,
    resolved.ok ? resolved.model : defaultModelForVendor(vendor, "apiKey"),
    { onlyIfUnset: !setDefault, ...(replaceQuarantinedAnthropic ? { replaceIfBackend: "anthropic" } : {}) }
  );
  if (verification.status === "offline") {
    writeOut(io, `Note: could not verify ${vendor} API key (offline: ${verification.reason}); key saved unverified. Run \`omega doctor --online\` once online.\n`);
  } else if (verification.status === "unsupported" && verification.note === undefined && vendor !== "ollama" && vendor !== "lmstudio") {
    writeOut(io, `Note: ${vendor} API key saved unverified (${verification.reason}). Run \`omega doctor --online\` to test.\n`);
  } else {
    writeOut(io, resolved.ok ? `Backend ready: ${vendor} (${resolved.model}).\n` : `Note: ${resolved.reason}\n`);
    if (verification.status === "verified") {
      writeOut(io, `API key verified with ${vendor}.\n`);
    } else if (verification.note !== undefined) writeOut(io, `${verification.note}\n`);
  }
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
  readonly forceAdc?: boolean;
  readonly enterpriseUrl?: string;
  readonly clientId?: string;
  /** Account identifier used to build account-scoped OAuth endpoints (Snowflake Cortex). */
  readonly account?: string;
  /**
   * Stops a waiting browser or device login: the loopback callback listener closes (or polling stops), nothing is
   * stored, and the login returns 1 after reporting `{ kind: "cancelled" }` to {@link onFailure}.
   */
  readonly signal?: AbortSignal;
  /** How long to wait for the browser callback or the device approval (default: 5 minutes / the device code's expiry). */
  readonly timeoutMs?: number;
  /**
   * Told why a login ended without a credential, before the failure line is written, so a caller that shows its
   * own line (the chat TUI) can drop the generic one. Never carries the error text.
   */
  readonly onFailure?: (failure: OAuthLoginFailure) => void; readonly defaultModelOverride?: string;
}

/** Why an OAuth login ended without storing a credential (see {@link OAuthLoginInvocationOptions.onFailure}). */
export type OAuthLoginFailure =
  | { readonly kind: "cancelled" }
  /** The browser callback or the device approval did not arrive in time (or the device code expired). */
  | { readonly kind: "timeout" }
  /** The provider or the user declined (an `error` callback, `access_denied`, or a 403). */
  | { readonly kind: "denied" }
  | { readonly kind: "error" };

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
    provider = await resolveOAuthProviderConfigAsync(vendor, {
      env,
      ...(options.enterpriseUrl !== undefined ? { enterpriseUrl: options.enterpriseUrl } : {}),
      ...(options.clientId !== undefined ? { clientId: options.clientId } : {}),
      ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
      ...(options.account !== undefined ? { account: options.account } : {})
    });
  } catch (error) {
    writeErr(io, `${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}\n`);
    return 2;
  }
  if (provider === undefined) {
    writeErr(io, unsupportedOAuthVendorMessage(vendor));
    return 2;
  }
  if (vendor === "vertex" && options.forceAdc === true) {
    const adc = await resolveGoogleAdcCredential({ env, ...(io.fetch !== undefined ? { fetch: io.fetch } : {}), ...(io.now !== undefined ? { now: io.now } : {}), ...(io.execGcloud !== undefined ? { execGcloud: io.execGcloud } : {}) });
    if (!adc.ok) {
      writeErr(io, `Google Vertex AI sign-in failed: ${adc.reason}\n`);
      return 1;
    }
    const projectId = env.GOOGLE_CLOUD_PROJECT?.trim() || adc.projectId || adc.authorizedUser?.quotaProjectId;
    const credential: ConnectCredential = {
      vendor,
      authMode: "oauth",
      secret: new RedactedSecret(adc.token.accessToken, "vertex-oauth"),
      ...(adc.token.refreshToken !== undefined || adc.authorizedUser !== undefined
        ? { refreshToken: new RedactedSecret(adc.token.refreshToken ?? adc.authorizedUser!.refreshToken, "vertex-refresh") }
        : {}),
      expiresAt: adc.token.expiresAt,
      source: "login",
      meta: {
        adcPath: adc.path,
        ...(projectId !== undefined ? { projectId } : {})
      }
    };
    await store.setCredential(credential);
    persistDefaultUserChatBackend(store.dir, vendor, defaultModelForVendor(vendor, "oauth"), { onlyIfUnset: true });
    writeOut(io, `Stored ${vendor} ADC OAuth credential (${credential.secret.preview()}) in ${store.file}.\n`);
    return 0;
  }
  if (options.forceBrowser === true && provider.supportsBrowserPkce === false) {
    writeErr(
      io,
      `Browser PKCE OAuth is not supported for ${vendor}; run \`omega login ${vendor} --oauth\` (device-code flow) instead.\n`
    );
    return 2;
  }
  if (vendor === "gitlab") {
    const host = options.enterpriseUrl?.trim() || env["GITLAB_HOST"]?.trim() || env["GITLAB_INSTANCE_URL"]?.trim();
    const enterprise = normalizeEnterpriseHost(host, "gitlab.com");
    const bundled = CONNECT_OAUTH_PROVIDERS.gitlab?.clientId;
    if (enterprise !== undefined && provider.clientId === bundled) {
      writeErr(
        io,
        "GitLab self-managed OAuth needs a public GitLab OAuth application. Register the exact callback " +
          "http://127.0.0.1:8080/callback with the `api` scope, then pass `--client-id <id>` or set `GITLAB_OAUTH_CLIENT_ID`.\n"
      );
      return 2;
    }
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

  const signal = options.signal;
  const reportFailure = (failure: OAuthLoginFailure): void => {
    try {
      options.onFailure?.(failure);
    } catch {
      // Reporting why must never change what the login returns.
    }
  };
  try {
    let result;
    if (flowVariant === "device-code") {
      if (io.prompt === undefined || io.prompt === readLine) {
        closeInteractivePrompt();
      }
      result = await runDeviceCodeLogin({
        provider,
        ...(signal !== undefined ? { signal } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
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
        ...(signal !== undefined ? { signal } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        log: (line) => writeOut(io, line),
        openBrowser,
        ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
        ...(io.now !== undefined ? { now: io.now } : {}),
        ...(io.autoCallback !== undefined ? { autoCallback: io.autoCallback } : {})
      });
    }

    if (signal?.aborted === true) {
      // Cancelled after the provider answered: the answer is dropped, never stored.
      reportFailure({ kind: "cancelled" });
      writeOut(io, "Login cancelled; nothing was stored.\n");
      return 1;
    }
    const storedAuthMode = result.authMode ?? provider.resultAuthMode ?? "oauth";
    const meta: Record<string, string> = {};
    if (result.accountId !== undefined) {
      meta.chatgptAccountId = result.accountId;
    }
    if (result.clientId !== undefined) {
      meta.oauthClientId = result.clientId;
    }
    if (provider.supportsEnterpriseHost) {
      const enterpriseRaw = vendor === "gitlab"
        ? options.enterpriseUrl ?? env["GITLAB_HOST"] ?? env["GITLAB_INSTANCE_URL"]
        : options.enterpriseUrl ?? env["GH_HOST"];
      const enterprise = normalizeEnterpriseHost(enterpriseRaw, vendor === "gitlab" ? "gitlab.com" : "github.com");
      if (enterprise !== undefined) {
        if (vendor === "gitlab") meta.gitlabInstanceUrl = enterprise.origin;
        else meta.enterpriseHost = enterprise.host;
      }
    }
    if (vendor === "openrouter") {
      meta.oauthFlow = "openrouter-pkce";
    }
    if (vendor === "google") {
      meta.oauthFlow = "google-code-assist-pkce";
    }
    if (vendor === "snowflake-cortex") {
      const account = options.account ?? env["SNOWFLAKE_ACCOUNT"]?.trim();
      if (account !== undefined && account.length > 0) meta.snowflakeAccount = account;
    }
    // The token was issued to this client: a refresh must send the same client ID, not the built-in one.
    if (provider.clientId !== CONNECT_OAUTH_PROVIDERS[vendor]?.clientId && result.clientId === undefined) {
      meta.oauthClientId = provider.clientId;
    }
    // Config-declared providers keep discovered endpoints in non-secret credential metadata so
    // refresh works without repeating discovery on every model request.
    if (CONNECT_OAUTH_PROVIDERS[vendor] === undefined) {
      meta.oauthAuthorizeUrl = provider.authorizeUrl;
      meta.oauthTokenUrl = provider.tokenUrl;
      if (provider.deviceAuthorizationUrl !== undefined) meta.oauthDeviceAuthorizationUrl = provider.deviceAuthorizationUrl;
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
    if (CONNECT_OAUTH_PROVIDERS[vendor] !== undefined) {
      persistDefaultUserChatBackend(store.dir, vendor, options.defaultModelOverride ?? defaultModelForVendor(vendor, storedAuthMode), {
        onlyIfUnset: true,
        ...(replaceQuarantinedAnthropic ? { replaceIfBackend: "anthropic" } : {})
      });
    }
    const kindLabel = storedAuthMode === "apiKey" ? "API key (via OAuth PKCE)" : "OAuth token";
    writeOut(io, `Stored ${vendor} ${kindLabel} (${credential.secret.preview()}) in ${store.file}.\n`);
    return 0;
  } catch (error) {
    if (signal?.aborted === true || isOAuthLoginCancelled(error)) {
      reportFailure({ kind: "cancelled" });
      writeOut(io, "Login cancelled; nothing was stored.\n");
      return 1;
    }
    const status = error instanceof OAuthError ? error.status : undefined;
    reportFailure(oauthLoginFailureOf(error, status));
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
  options: {
    readonly acceptSubscriptionTerms?: boolean;
    readonly yesPassed?: boolean;
    /** Internal auto-import path: do not print a miss because OAuth will run next. */
    readonly silentIfMissing?: boolean;
    readonly enterpriseHost?: string;
    readonly resourceName?: string | undefined;
  } = {}
): Promise<number> {
  const provider = CONNECT_OAUTH_PROVIDERS[vendor];
  if (vendor === "azure") {
    const result = await (io.readAzureCli ?? readAzureCliCredential)({ env, ...(options.resourceName !== undefined ? { resourceName: options.resourceName } : {}) });
    if (!result.ok || result.credential === undefined) {
      writeErr(io, `Could not reuse Azure CLI credentials: ${maskEchoedValue(result.reason ?? "unknown reason")}\n`);
      return 1;
    }
    await store.setCredential(result.credential);
    persistDefaultUserChatBackend(store.dir, vendor, defaultModelForVendor(vendor, result.credential.authMode), { onlyIfUnset: true });
    writeOut(io, `Imported azure oauth credential from ${result.origin ?? "Azure CLI"} (${result.credential.secret.preview()}; read-only, the source was not modified).\n`);
    return 0;
  }
  if (provider === undefined || (vendor !== "openai" && vendor !== "opencode" && vendor !== "anthropic" && vendor !== "google" && vendor !== "github-copilot" && vendor !== "qwen")) {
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
    : vendor === "anthropic"
      ? await (io.readClaudeCode ?? readClaudeCodeCredential)({ env })
    : vendor === "google"
      ? await (io.readGemini ?? readGeminiCredential)({ env })
    : vendor === "github-copilot"
      ? await (io.readCopilot ?? readCopilotAppsCredential)({
          env,
          ...(options.enterpriseHost !== undefined ? { enterpriseHost: options.enterpriseHost } : {})
        })
    : vendor === "qwen"
      ? await (io.readQwen ?? readQwenCredential)({ env })
      : await (io.readCodex ?? readCodexCredential)({});
  if (!result.ok || result.credential === undefined) {
    if (options.silentIfMissing === true) return -1;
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
    "          --enterprise-url <url>           Enterprise URL for --github-copilot (GH_HOST) or --gitlab (GITLAB_HOST/GITLAB_INSTANCE_URL)",
    "          --resource <name>                Azure OpenAI resource name for --azure --reuse (or set AZURE_OPENAI_RESOURCE)",
    "          --account <account>              Snowflake Cortex account (or set SNOWFLAKE_ACCOUNT)",
    "          --client-id <id>                 override the public OAuth client id",
    "          --accept-subscription-terms      acknowledge the vendor's subscription/OAuth terms non-interactively",
    "                                           (--yes alone does not accept vendor subscription terms)",
    "          --reuse                          --openai / --opencode / --anthropic / --google / --github-copilot: import the local CLI/editor login, READ-ONLY;",
    "                                           --anthropic reads Claude Code's existing OAuth credential file (or macOS Keychain)",
    "                                           into ~/.omega/connect.json; the source is never modified",
    "                                           use the interactive Claude Code choice for `omega chat --backend claude-code`",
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

/** Prompt for a non-secret menu/vendor choice, re-prompting without echoing when the user pastes a key. */
async function promptChoiceWithoutKeyEcho(
  io: AuthCommandIo,
  prompt: (q: string, opts?: { readonly masked?: boolean; readonly notice?: string }) => Promise<string>,
  question: string
): Promise<string> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const answer = (await prompt(question)).trim();
    if (!looksLikePastedCredential(answer)) {
      return answer;
    }
    writeOut(io, "That looks like an API key — choose a provider name first (the next prompt hides your key).\n");
  }
  return "";
}

/** Interactive `omega login` picker supporting Claude Code, API keys, OAuth/subscription, and custom endpoints. */
async function runInteractiveLoginPicker(
  io: AuthCommandIo,
  prompt: (q: string, opts?: { readonly masked?: boolean; readonly notice?: string }) => Promise<string>
): Promise<number> {
  writeOut(io, "Connect a model to Omega:\n");
  writeOut(io, "  1) Claude subscription — sign in via your local Claude Code (`claude`) for `omega chat --backend claude-code` and code-worker\n");
  writeOut(io, "  2) Anthropic API key — sign in to the Anthropic Console in your browser and paste a key (metered)\n");
  writeOut(io, "  3) OpenAI API key\n");
  writeOut(io, "  4) Sign in with OAuth / subscription — ChatGPT, GitHub Copilot, xAI, OpenCode, Hugging Face, Qwen Code, Kimi, OpenRouter, Google, GitLab Duo, Snowflake Cortex, Poe\n");
  writeOut(io, "  5) Other vendor API key — any supported model provider\n");
  writeOut(io, "  6) Custom OpenAI-compatible endpoint — your own base URL, proxy, vLLM, or LiteLLM (`omega providers add`)\n");
  const choice = await promptChoiceWithoutKeyEcho(io, prompt, "Choose [1-6] or type a vendor name: ");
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
    const oauthVendors = oauthProviderVendors(io.env ?? process.env);
    for (let i = 0; i < oauthVendors.length; i += 1) {
      const v = oauthVendors[i]!;
      const cfg = CONNECT_OAUTH_PROVIDERS[v];
      writeOut(io, `  ${i + 1}) ${cfg?.label ?? configuredOAuthProviderLabel(v, io.env ?? process.env) ?? v} (${v})\n`);
    }
    const pick = await promptChoiceWithoutKeyEcho(io, prompt, `Choose provider [1-${oauthVendors.length}] or name: `);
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
      Number.isInteger(idx) && String(idx) === pick && idx >= 1 && idx <= oauthVendors.length
        ? oauthVendors[idx - 1]
        : (oauthVendors.find((candidate) => candidate === pick) ?? vendorForBackend(pick));
    if (chosenVendor === undefined || (!oauthVendors.includes(chosenVendor) && CONNECT_OAUTH_PROVIDERS[chosenVendor] === undefined)) {
      writeErr(io, `Invalid OAuth provider. Supported: ${oauthVendors.join(", ")}.\n`);
      return 2;
    }
    return await authCommand(["login", `--${chosenVendor}`, "--oauth"], { ...io, prompt });
  }
  if (choice === "5") {
    const rawVendor = await promptChoiceWithoutKeyEcho(io, prompt, "Vendor name (e.g. groq, deepseek, mistral, openrouter): ");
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
  if (choice === "6" || /^(?:custom|openai-compatible)$/iu.test(choice)) {
    const baseUrl = (await prompt("Base URL (e.g. https://api.example.com/v1): ")).trim();
    if (baseUrl.length === 0) {
      writeOut(io, "No base URL entered; nothing changed. Run `omega providers add --openai-compatible <url> --key-stdin` any time.\n");
      return 0;
    }
    const providerId = await promptChoiceWithoutKeyEcho(io, prompt, "Provider id (press Enter to derive from host): ");
    const apiKey = (await prompt("Paste API key (input hidden, or press Enter for keyless local endpoint): ", { masked: true })).trim();
    const { providersRegistryCommand } = await import("./models-registry-command.js");
    const env = io.env ?? process.env;
    const providerStore = env["OMEGA_PROVIDERS_FILE"]?.trim()
      ? new OmegaProviderStore({ env })
      : io.store !== undefined
        ? new OmegaProviderStore({ env, dir: io.store.dir })
        : new OmegaProviderStore({ env });
    return await providersRegistryCommand(
      [
        "add",
        "--openai-compatible",
        baseUrl,
        ...(providerId.length > 0 ? ["--id", providerId] : []),
        ...(apiKey.length > 0 ? ["--key-stdin"] : ["--keyless"])
      ],
      {
        stdout: io.stdout,
        stderr: io.stderr ?? io.stdout,
        env,
        store: providerStore,
        ...(io.workspaceRoot !== undefined ? { cwd: io.workspaceRoot } : {}),
        ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
        readStdin: async () => apiKey
      }
    );
  }
  if (choice.length > 0) {
    const directVendor = vendorForBackend(choice);
    if (directVendor !== undefined) {
      const useOAuth = hasUsableOAuthClient(directVendor, { env: io.env ?? process.env });
      return await authCommand(["login", `--${directVendor}`, useOAuth ? "--oauth" : "--api-key"], { ...io, prompt });
    }
    writeErr(io, "Invalid choice. Expected 1-6 or a supported vendor name (or choose 6 / run `omega providers add` for a custom endpoint).\n");
    return 2;
  }
  writeOut(io, "No choice made; nothing changed. Run `omega login` any time.\n");
  return 0;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedSpan, maskEchoedValue } from "./environment-variable-name.js";
import { hasUsableOAuthClient, isPlaceholderOAuthClientId, OPENCODE_CONSOLE_ORGS_URL, placeholderOAuthClientIdRefusal } from "./connect/providers.js";
import { isOAuthLoginCancelled } from "./connect/oauth-flow.js";

/** Classify a failed OAuth login from its status (408 timeout, 403 denied) and the flow's own expiry message. */
function oauthLoginFailureOf(error: unknown, status: number | undefined): OAuthLoginFailure {
  if (status === 408 || (error instanceof OAuthError && /\bexpired\b/i.test(error.message))) {
    return { kind: "timeout" };
  }
  if (status === 403) {
    return { kind: "denied" };
  }
  return { kind: "error" };
}

import { verifyVendorApiKey } from "./providers/live-key-check.js";

// Declared last so the lines above keep their numbers (docs cite them).
/**
 * After `omega auth logout --claude-token` removed the stored Anthropic OAuth token: whether another Anthropic
 * credential (the environment, `anthropic.key`, `providers.json` or the keyring) still resolves, so a saved
 * `backend: anthropic` default keeps working and is left as written. With no anthropic entry in connect.json
 * the resolution only reads: there is nothing to synchronize from a foreign store. A resolution that throws
 * counts as still resolving, so a broken lookup never rewrites the saved default.
 */
async function anthropicStillResolves(store: OmegaConnectStore, env: NodeJS.ProcessEnv): Promise<boolean> {
  const resolved = await resolveConnectBackend({ vendor: "anthropic", store, env }).catch(() => "threw" as const);
  return resolved === "threw" || resolved.ok === true;
}

function logoutProviderStore(store: OmegaConnectStore, env: NodeJS.ProcessEnv): OmegaProviderStore {
  const fromEnv = new OmegaProviderStore({ env });
  const defaultFromEnv = new OmegaProviderStore({ env, dir: connectHomeDir(env) });
  return fromEnv.file !== defaultFromEnv.file ? fromEnv : new OmegaProviderStore({ env, dir: store.dir });
}
