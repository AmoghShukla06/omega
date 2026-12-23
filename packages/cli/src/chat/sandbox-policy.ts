import os from "node:os";
import path from "node:path"; import { omegaToolCallEnv } from "./tool-call-ancestry.js"; import { chatOwnShellOnHost, type ChatOwnShell } from "./sandbox-start-line.js"; import type { ChatCommandIo } from "./types.js";
import type { ChatShellEnvironmentConfig } from "./config.js";
import {
  classifyProtectedPath,
  describeSandboxNetworkNoneHost,
  resolveSandboxNetworkConfinement,
  SANDBOX_NETWORK_NONE_HOST_PROTOCOL,
  LocalSandbox, SANDBOX_DEFAULT_HOME_SECRET_PATHS,
  type LocalSandboxPolicy,
  type SandboxAntiLeakPolicy,
  type SandboxConfinementReport,
  type SandboxNetworkNoneHostInput,
  type SandboxNetworkNoneHostReport,
  type SandboxShellConfinementMode,
  type SandboxTempDirectoryReport
} from "@omega/core";

export const CHAT_DENIED_COMMANDS: readonly string[] = ["rm", "sudo", "shutdown", "reboot", "mkfs", "dd"];
export const CHAT_FORBIDDEN_PATHS: readonly string[] = [".git", ".env", ".ssh", "secrets", ".omega"]; /** The names protected at any depth, with the variants of `.env` (`.env.local`) and not its templates (`.env.example`). A `secrets` folder below the root is often ordinary source code, so that name counts at the root only. */ export const CHAT_FORBIDDEN_NAMES: readonly string[] = [...CHAT_FORBIDDEN_PATHS.filter((entry) => entry !== "secrets"), ".env.*"];

/** Credential stores (directories and single files) under the user's home that chat never reads or writes (shell and file tools): the list core's kernel denies. */
export const CHAT_HOME_SECRET_DIRS: readonly string[] = SANDBOX_DEFAULT_HOME_SECRET_PATHS;

function chatHomeSecretPaths(): string[] {
  const home = os.homedir();
  return home === "" ? [] : CHAT_HOME_SECRET_DIRS.map((entry) => path.join(home, entry));
}

/**
 * Omega's own credential/state vault directories (`~/.omega` and `$OMEGA_HOME` when set).
 * Always included in chat's forbidden paths (unless the workspace itself resides inside the vault
 * path) so a shell command cannot exfiltrate `auth.json`, `connect.json`, or stored API keys from
 * Omega's own home directory.
 */
function chatOmegaVaultPaths(
  workspaceRoot?: string,
  env: Record<string, string | undefined> = process.env
): string[] {
  const paths = new Set<string>();
  const resolvedRoot = workspaceRoot !== undefined ? path.resolve(workspaceRoot) : undefined;
  const addIfOutsideWorkspace = (candidate: string): void => {
    const resolved = path.resolve(candidate);
    if (
      resolvedRoot !== undefined
      && (resolvedRoot === resolved || resolvedRoot.startsWith(`${resolved}${path.sep}`))
    ) {
      return;
    }
    paths.add(resolved);
  };
  const home = os.homedir();
  if (home !== "") {
    addIfOutsideWorkspace(path.join(home, ".omega"));
    addIfOutsideWorkspace(path.join(home, ".config", "omega"));
  }
  const omegaHome = env["OMEGA_HOME"]?.trim();
  if (omegaHome !== undefined && omegaHome.length > 0) {
    addIfOutsideWorkspace(omegaHome);
  }
  const xdgConfigHome = env["XDG_CONFIG_HOME"]?.trim();
  if (xdgConfigHome !== undefined && xdgConfigHome.length > 0) {
    addIfOutsideWorkspace(path.join(xdgConfigHome, "omega"));
  }
  return [...paths];
}

function isChatHomeSecretPath(entry: string): boolean {
  // Both homes count, as in core: `$HOME` and the account's own, so overriding HOME changes neither answer.
  const homes = new Set<string>([os.homedir()]);
  try {
    homes.add(os.userInfo().homedir);
  } catch {
    // No passwd entry (a container's arbitrary uid).
  }
  return [...homes].some((home) => home !== "" && CHAT_HOME_SECRET_DIRS.some((dir) => path.join(home, dir) === entry));
}

// TEXTUAL command-token blocking is DISABLED (2026-07-14). It substring-scanned the whole command line
// for these tokens, so BENIGN commands were falsely blocked: `.git` matches `.gitignore`, `.env` matches
// `.env.example`, and ANY path/word containing `.omega` (e.g. `comparisons/omega/...`) tripped it — the
// user's `for r in omega hermes-agent; do echo ...` got blocked referencing a protected token. Real
// protection stays intact via forbiddenPaths, which the file tools AND the sandbox's path-candidate
// resolver enforce against ACTUAL resolved paths (not free-text) — so `cat .env` is still caught, while
// `cat .env.example` / `.gitignore` / an `.omega`-containing repo path are no longer false-flagged.
// Benchmark isolation adds back only the tokens it truly needs (e.g. `.swebench-env`) on top of this.
export const CHAT_FORBIDDEN_COMMAND_TOKENS: readonly string[] = [];

/**
 * Operator override for OS-level shell confinement. Chat defaults to `auto` because the TUI runs on
 * a real machine and its own `/sandbox` receipt advertises workspace roots; without confinement a
 * shell command could write anywhere while `file_write` refused the same path. `off` is available
 * for a workflow that genuinely needs to write outside the workspace (a global toolchain cache) —
 * and the choice is published in the `/sandbox` receipt either way, never silently assumed.
 */
export const CHAT_SHELL_CONFINEMENT_ENV_VAR = "OMEGA_SHELL_CONFINEMENT";

/**
 * Operator escape hatch for the kernel read-deny on a SECRET protected path (`.ssh`, or a custom
 * entry a policy adds). Naming one here restores its reads while keeping it unwritable, short of
 * turning confinement off entirely. `.env` and `secrets/` need no entry: they are toolchain config,
 * which programs the toolchain starts (vite, vitest, dotenv) can already read, and a secret git
 * already tracks is readable automatically. Comma- or space-separated; only secret protected paths
 * apply, the choice is published in the `/sandbox` receipt, and so is every entry that had no
 * effect ({@link ignoredChatKernelReadablePaths}).
 */
export const CHAT_SHELL_KERNEL_READABLE_ENV_VAR = "OMEGA_SHELL_KERNEL_READABLE";

/** Comma- or space-separated names of credentials the chat shell may receive. Values come from the
 * launch environment or the governed 0600 secret store; no other host variables are forwarded. */
export const CHAT_SHELL_SECRET_ENV_VAR = "OMEGA_CHAT_SECRET_ENV";

const CHAT_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

export function resolveChatSecretEnvNames(
  env: Record<string, string | undefined> = process.env
): readonly string[] {
  return [...new Set((env[CHAT_SHELL_SECRET_ENV_VAR] ?? "")
    .split(/[,\s]+/u)
    .map((entry) => entry.trim())
    .filter((entry) => regExpTest(CHAT_ENV_NAME, entry)))];
}

export function resolveChatShellConfinement(
  env: Record<string, string | undefined> = process.env
): SandboxShellConfinementMode {
  const requested = env[CHAT_SHELL_CONFINEMENT_ENV_VAR]?.trim().toLowerCase();
  return requested === "off" || requested === "auto" || requested === "required" ? requested : "auto";
}

/** Secret protected paths the operator downgraded to write-only, parsed from the environment. */
export function resolveChatKernelReadablePaths(
  env: Record<string, string | undefined> = process.env
): readonly string[] {
  return (env[CHAT_SHELL_KERNEL_READABLE_ENV_VAR] ?? "")
    .split(/[,\s]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

/**
 * The `OMEGA_SHELL_KERNEL_READABLE` entries that had no effect, and why — only a secret protected
 * path is downgraded — so `/sandbox` says so instead of letting the operator believe it applied.
 */
export function ignoredChatKernelReadablePaths(
  root: string,
  requested: readonly string[] = resolveChatKernelReadablePaths()
): { readonly entry: string; readonly reason: string }[] {
  return [...new Set(requested)].flatMap((entry) => {
    // A home credential store (absolute path) is a secret protected path the kernel denies: naming it downgrades it to write-only.
    if (isChatHomeSecretPath(entry)) return [];
    if (!CHAT_FORBIDDEN_PATHS.includes(entry)) return [{ entry, reason: "not a protected path" }];
    const kernelClass = classifyProtectedPath(entry, root);
    if (kernelClass === "secret") return [];
    return [{ entry, reason: kernelClass === "toolchain-config" ? "toolchain config, already readable" : "history/state, already readable" }];
  });
}

export interface ChatSandboxPolicyOptions {
  readonly confineShell?: SandboxShellConfinementMode;
  /** Project-selected venv/conda directory or BASH_ENV file for every chat shell command. */
  readonly shellEnvironment?: ChatShellEnvironmentConfig;
  /** Absolute paths a confined command may write to on top of the workspace and scratch dirs. */
  readonly extraWritablePaths?: readonly string[];
  /** Secret protected paths to downgrade to write-only (reads restored). */
  readonly kernelReadableProtectedPaths?: readonly string[];
  /** Treat Git's current ignored paths as protected from writes. */
  readonly protectIgnoredPaths?: boolean;
  /** Explicit credential names to pass to chat shell commands. */
  readonly secretEnv?: readonly string[];
  /** Stable per-lane variables inherited by every command in an isolated lane. */
  readonly laneEnvironment?: Readonly<Record<string, string>>;
}

/** Resolve the configured project environment into the minimal variables a shell needs. */
export function resolveChatShellEnvironment(
  root: string,
  config: ChatShellEnvironmentConfig | undefined,
  hostPath: string | undefined = process.env.PATH
): { readonly path: string; readonly env: Readonly<Record<string, string>> } | undefined {
  if (config === undefined) return undefined;
  const configuredPath = config.path ?? (config.kind === "venv" ? ".venv" : undefined);
  if (configuredPath === undefined || configuredPath.trim().length === 0) return undefined;
  const resolvedPath = path.resolve(root, configuredPath);
  if (config.kind === "bash-env") {
    return { path: resolvedPath, env: { BASH_ENV: resolvedPath } };
  }
  const bin = path.join(resolvedPath, process.platform === "win32" ? "Scripts" : "bin");
  const effectivePath = [bin, hostPath].filter((entry): entry is string => entry !== undefined && entry.length > 0).join(path.delimiter);
  return {
    path: resolvedPath,
    env: {
      PATH: effectivePath,
      ...(config.kind === "venv"
        ? { VIRTUAL_ENV: resolvedPath }
        : { CONDA_PREFIX: resolvedPath, CONDA_DEFAULT_ENV: path.basename(resolvedPath) })
    }
  };
}

export function chatSandboxPolicy(root: string, options: ChatSandboxPolicyOptions = {}): LocalSandboxPolicy {
  const containerFullAccess = options.containerFullAccess === true; const antiLeak: SandboxAntiLeakPolicy = {
    forbiddenPaths: containerFullAccess
      ? [".omega", ...chatHomeSecretPaths(), ...chatOmegaVaultPaths(root)]
      : chatForbiddenPaths(root),
    forbiddenNames: containerFullAccess ? [".omega"] : CHAT_FORBIDDEN_NAMES, forbiddenCommandTokens: [...CHAT_FORBIDDEN_COMMAND_TOKENS],
    // Reading every Git object and runtime-state artifact before and after each terminal command
    // makes one shell turn proportional to repository history + local session history, and can
    // transiently buffer multi-gigabyte files. Keep both trees forbidden and mutation-checked, but
    // fingerprint them from structure + mode/size/mtime/ctime instead of loading file bodies.
    commandMutationMetadataOnlyPaths: containerFullAccess ? [".omega"] : [".git/objects", ".omega"],
    // Omega's own session persistence writes inside `.omega/chat-sessions.*` concurrently with
    // read-only shell commands; exclude session store files/locks from triggering false `.omega`
    // mutation errors while keeping `.omega/state.json`, `.omega/hooks.json`, and agents protected.
    commandMutationExemptPaths: [
      ".omega/chat-sessions.json",
      ".omega/chat-sessions.json.lock",
      ".omega/chat-sessions.v2",
      ".omega/chat-sessions.v2.lock",
      ".omega/workspace-index.json"
    ]
  };
  return {
    mode: "local",
    root,
    inheritEnv: containerFullAccess,
    secretEnv: [...(options.secretEnv ?? resolveChatSecretEnvNames(options.env))],
    // `git status` refreshes the stat cache in .git/index, which the .git mutation check reports as a
    // write, so `!git status` failed in a fresh checkout. Git's own switch for readers that must not
    // write turns that refresh off; commits, checkouts and other real writes are still refused.
    env: {
      ...(containerFullAccess ? {} : { GIT_OPTIONAL_LOCKS: "0" }),
      ...omegaToolCallEnv("omega chat"),
      ...(resolveChatShellEnvironment(root, options.shellEnvironment)?.env ?? {}),
      ...(options.laneEnvironment ?? {})
    }, // OMEGA_TOOL_CALL: `omega permissions trust-directory` refuses under it
    commandDenylist: containerFullAccess ? [] : [...CHAT_DENIED_COMMANDS],
    // Asked instead of refused ONLY while shell confinement is active; LocalSandbox checks that itself.
    confinedDeletePrograms: containerFullAccess ? [] : [...CHAT_CONFINED_DELETE_PROGRAMS],
    antiLeak: {
      ...antiLeak,
      ...(options.protectIgnoredPaths === true ? { protectIgnoredPaths: true } : {})
    },
    confineShell: (() => { const eff = resolveEffectiveChatShellConfinement(options); return eff === "required" ? "required" : containerFullAccess ? "off" : eff; })(),
    ...(options.extraWritablePaths !== undefined ? { extraWritablePaths: options.extraWritablePaths } : {}), ...resolveEffectiveChatNetworkFields(options),
    kernelReadableProtectedPaths: options.kernelReadableProtectedPaths ?? resolveChatKernelReadablePaths(options.env)
  };
}

/** What {@link chatSandboxReceipt} returns. */
export interface ChatSandboxReceipt {
  /** `describeConfinement()`: the file tools, the shell plan and the network setting chat's commands run under. */
  readonly enforcement: SandboxConfinementReport;
  /** `describeTempDirectory()`: where the session's sandbox makes its temp directory, and what that directory does not do. */
  readonly tempDirectory: SandboxTempDirectoryReport;
  /**
   * `describeSandboxNetworkNoneHost()`: whether a local sandbox holds network "none" on this host, as the
   * `omega init` project and the personal-agent templates ask, and the fix where it does not. Chat's own
   * commands run with the network chat's policy sets (`enforcement.network`), which is unrestricted.
   */
  readonly networkNone: SandboxNetworkNoneHostReport;
}

/** {@link chatSandboxReceipt}'s options: the policy's, and the host probes' test seams. */
export interface ChatSandboxReceiptOptions extends ChatSandboxPolicyOptions {
  /** Test seam: the network-"none" host probes. Unset, the receipt asks this host (once per process). */
  readonly networkHost?: SandboxNetworkNoneHostInput;
}

/** The `fix` wording chat's receipts use: the spec field and `omega init`, which chat cannot change for a project. */
const CHAT_NETWORK_FIX_WORDING = {
  dockerSwitch: 'use a docker sandbox with "network": "none" (omega init writes one where Docker answers)',
  fullOptIn: 'opt in to full network with "network": "full" in the spec'
} as const;

/** Whether a local sandbox holds network "none" here, in the wording chat's receipts and first-run notice use. */
export function chatNetworkNoneHost(networkHost?: SandboxNetworkNoneHostInput): SandboxNetworkNoneHostReport {
  return describeSandboxNetworkNoneHost({ ...networkHost, ...CHAT_NETWORK_FIX_WORDING });
}

export function chatSandboxNetworkHost(
  project: { readonly mode: "local" | "docker"; readonly network: "none" | "egress" | "full"; readonly egressAllowlist?: readonly string[] } | undefined,
  networkHost?: SandboxNetworkNoneHostInput
): SandboxNetworkNoneHostReport {
  if (project?.mode !== "local" || project.network !== "egress") return chatNetworkNoneHost(networkHost);
  try {
    const plan = resolveSandboxNetworkConfinement({
      network: "egress",
      egressAllowlist: project.egressAllowlist ?? [],
      ...(networkHost?.platform === undefined ? {} : { platform: networkHost.platform }),
      ...(networkHost?.hasExecutable === undefined ? {} : { hasExecutable: networkHost.hasExecutable }),
      ...(networkHost?.probeEgressNamespace === undefined ? {} : { probeEgressNamespace: networkHost.probeEgressNamespace })
    });
    if (plan.enforcement === "enforced") {
      return {
        protocol: SANDBOX_NETWORK_NONE_HOST_PROTOCOL,
        enforceable: true,
        mechanism: plan.mechanism,
        backend: "local",
        summary: `network "egress": a local sandbox enforces it on this host (${plan.mechanism})`
      };
    }
    const reason = plan.reason ?? "no network confinement mechanism available";
    const shortReason = plan.restriction !== undefined
      ? `${plan.restriction.sysctl}=${plan.restriction.value} restricts unprivileged user namespaces`
      : "an egress network namespace could not be created";
    const fix = plan.fix ?? "use a remote sandbox with an egressAllowlist or opt in to full network";
    return {
      protocol: SANDBOX_NETWORK_NONE_HOST_PROTOCOL,
      enforceable: false,
      mechanism: plan.mechanism,
      backend: "refused",
      reason,
      shortReason,
      ...(plan.restriction !== undefined ? { restriction: plan.restriction } : {}),
      fix,
      summary: `network "egress": a local sandbox cannot enforce it on this host (${shortReason}), so its shell commands will be refused. Fix: ${fix}`
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : "invalid local egress sandbox policy";
    return {
      protocol: SANDBOX_NETWORK_NONE_HOST_PROTOCOL,
      enforceable: false,
      mechanism: "none",
      backend: "refused",
      reason,
      shortReason: "invalid local egress sandbox policy",
      fix: "fix egressAllowlist in omega.agent.json",
      summary: `network "egress": this project's local sandbox policy is invalid, so its shell commands will be refused. Fix: fix egressAllowlist in omega.agent.json`
    };
  }
}

/**
 * The receipt's `fix` without the host-wide sysctl option: a startup line points to the docker backend (or the opt-in
 * to full network) rather than suggesting a change that lowers a protection for the whole host. `/sandbox` and
 * `/permissions` keep every option, each with its risk.
 */
function noticeFix(report: SandboxNetworkNoneHostReport): string | undefined {
  const parts = report.fixParts;
  if (parts === undefined) return report.fix;
  const options = parts.options.filter((option) => !/\bsysctl\b/u.test(option.text));
  if (options.length === 0) return report.fix;
  const line = options.map((option, index) => (index === 0 ? option.text : `${option.separator ?? ", or "}${option.text}`)).join("");
  return parts.trailer !== undefined ? `${line}; ${parts.trailer}` : line;
}

/**
 * The first-run notice line where a local sandbox cannot hold network "none" on this host, or
 * `undefined` where it can. One line, printed before the first command. Its fix names the receipt's options except
 * the host-wide sysctl (see {@link noticeFix}).
 */
export function chatNetworkNoneNotice(report: SandboxNetworkNoneHostReport): string | undefined {
  if (report.enforceable) return undefined;
  const subject = `code scripts (orchestration scripts) run with the network off, and chat does not run one where it cannot turn the network off. This host cannot turn the network off for a local sandbox (${report.shortReason ?? "no mechanism"})`;
  const chatNetwork = "Chat's shell tool and ! commands, its web tools, MCP connectors and the model connection use this host's network.";
  return report.backend === "docker" && report.docker?.usable === true
    ? `  note: ${subject}, so a local sandbox that asks for network "none" refuses shell commands, and omega init writes a docker sandbox here (Docker ${report.docker.serverVersion}). ${chatNetwork}`
    : `  note: ${subject}, so shell commands of a local sandbox that asks for network "none", such as the omega init project's, are refused. Fix for that project: ${noticeFix(report) ?? "use a docker sandbox"}. ${chatNetwork}`;
}

/**
 * What chat's sandbox ACTUALLY enforces, read from a `LocalSandbox` built from the same policy the runtime
 * builds, so a status surface cannot drift from enforcement. `/sandbox` and `/permissions` render this
 * instead of restating the workspace root as "the sandbox": the file tools and a spawned shell do not
 * honour the same boundary, and this is the only place that says which is which.
 *
 * `enforcement` is that sandbox's `describeConfinement()`, with the operator's read dirs among its
 * file-tool read roots, `tempDirectory` is its `describeTempDirectory()`, and `networkNone` says whether a
 * local sandbox holds network "none" on this host (on Linux the first receipt runs the namespace probe and,
 * where that fails, `docker version`, each once per process; on macOS it checks one file). It has run no command, so
 * `enforcement.shell.writableRoots` list no temp directory yet: the session's sandbox makes one, under
 * `tempDirectory.parent` (its `TMPDIR`, `TMP` and `TEMP`), which the session's commands may also
 * write. Under shell confinement they may not write the OS temp directory, `/tmp` or `/var/tmp`.
 */
export function chatSandboxReceipt(
  workspaceRoot: string,
  extraReadDirs: readonly string[] = [],
  options: ChatSandboxReceiptOptions = {}
): ChatSandboxReceipt {
  const { networkHost, ...policyOptions } = options;
  const root = path.resolve(workspaceRoot);
  const readRoots = [root, ...extraReadDirs.map((entry) => path.resolve(root, entry))];
  const sandbox = new ChatReceiptSandbox(chatSandboxPolicy(root, policyOptions), readRoots);
  // Built, never run: no temp directory, proxy or child process exists to dispose of.
  return {
    enforcement: sandbox.describeConfinement(),
    tempDirectory: sandbox.describeTempDirectory(),
    networkNone: chatNetworkNoneHost(networkHost)
  };
}

/**
 * The denylisted programs that move from REFUSED to ALWAYS ASKED while the shell is kernel-confined
 * (`confinedDeletePrograms` on the policy). Release persona simulation (coder-py-cli): a routine test
 * line that removed a temp database was refused outright, and the user's task could not be verified.
 * Under active confinement (macOS seatbelt, the default there) the kernel keeps every shell write in
 * the workspace and `.git` write-denied, so an `rm` can never reach outside the workspace or into
 * history: committed work can be restored — but untracked or uncommitted files it deletes cannot, which
 * is why it is ASKED and never remembered. A line that runs it —
 * directly, after `&&`, through `xargs`/`env`, or as `find -delete` — reaches the approval card EVERY
 * time (high risk, once/deny only, the card opens on deny, no session or saved rule covers it; even
 * `/mode full-access` asks). Where confinement is inactive (Linux today, `OMEGA_SHELL_CONFINEMENT=off`)
 * `rm` stays refused outright.
 */
export const CHAT_CONFINED_DELETE_PROGRAMS: readonly string[] = ["rm"];

/** What happens to `rm` in this session, in one sentence, for `/sandbox` and the `!` help. */
export function chatConfinedDeletePosture(shellConfinementActive: boolean): string {
  return shellConfinementActive
    ? "asked every time (high risk; never auto-run; the card opens on deny; no session or saved rule covers it) — the shell is kernel-confined to the workspace and .git is write-protected, so committed work can be restored; untracked or uncommitted files rm deletes cannot"
    : "refused outright — the shell is not kernel-confined here, so nothing would keep a delete inside the workspace or away from .git";
}

/** Chat's sandbox as the receipt reads it: its file-tool read roots include the operator's read dirs, as `ReadRootSandbox`'s do. */
class ChatReceiptSandbox extends LocalSandbox {
  private readonly readRoots: readonly string[];

  constructor(policy: LocalSandboxPolicy, readRoots: readonly string[]) {
    super(policy);
    this.readRoots = readRoots;
  }

  protected override fileToolReadRoots(): readonly string[] {
    return this.readRoots;
  }
}

/** The paths chat file tools and the sandbox deny: protected names anywhere in the workspace, home credential stores, and Omega's vault (`~/.omega` / `$OMEGA_HOME`). */
export function chatForbiddenPaths(workspaceRoot?: string): string[] {
  return [...CHAT_FORBIDDEN_PATHS, ...chatHomeSecretPaths(), ...chatOmegaVaultPaths(workspaceRoot)];
}

// The launch line (chat/sandbox-start-line.ts) comes after the receipts so the lines the docs cite above stay where they are.
export { chatSandboxStartLine, chatSessionSandboxStartLine } from "./sandbox-start-line.js";

/**
 * Chat's own shell for the launch line: whether the session's tool runtime runs it on this host, and its Linux mount
 * namespace, read from a sandbox built from the policy `chatSandboxReceipt` uses, the report `omega doctor sandbox`
 * prints as its `chat's shell` row. That probe runs only when the line asks for it. `io.sandboxShellMountNamespace` is
 * the test seam for the answer.
 */
export function chatOwnShell(
  workspaceRoot: string,
  runtime: { readonly tools: readonly { readonly name: string }[]; readonly hardIsolationProven: boolean },
  io: Pick<ChatCommandIo, "sandboxShellMountNamespace"> = {}
): ChatOwnShell {
  let cachedReport: ReturnType<ChatReceiptSandbox["describeConfinement"]> | undefined;
  const report = (): ReturnType<ChatReceiptSandbox["describeConfinement"]> => {
    if (cachedReport !== undefined) return cachedReport;
    const root = path.resolve(workspaceRoot);
    cachedReport = new ChatReceiptSandbox(chatSandboxPolicy(root), [root]).describeConfinement();
    return cachedReport;
  };
  return {
    onHost: chatOwnShellOnHost(runtime),
    mountNamespace: () => io.sandboxShellMountNamespace !== undefined
      ? io.sandboxShellMountNamespace()
      : report().shell.mountNamespace,
    confinement: () => {
      const current = report();
      const shell = {
        writeConfinement: current.shell.writeConfinement,
        ...(current.shell.mountNamespace === undefined ? {} : { mountNamespace: current.shell.mountNamespace })
      };
      const mountNamespace = io.sandboxShellMountNamespace?.();
      return mountNamespace === undefined
        ? { shell }
        : { shell: { ...shell, mountNamespace } };
    }
  };
}

// Declared last (interfaces merge, imports are hoisted) so doc-cited line numbers above stay unchanged.
import { existsSync } from "node:fs";

export interface ChatSandboxPolicyOptions {
  /**
   * True only when the operator explicitly chose trusted full-access inside an isolated Linux OCI container
   * (`/.dockerenv` or `/run/.containerenv`): the container itself is the OS isolation boundary, so workspace
   * git/delete commands and container toolchain env vars stay usable while home credential stores, `.omega`,
   * and provider-credential env scrubbing remain enforced.
   */
  readonly containerFullAccess?: boolean;
}

/** True when running inside an isolated Linux OCI/Docker container (`/.dockerenv` or `/run/.containerenv`). */
export function isIsolatedLinuxContainer(
  platform: NodeJS.Platform = process.platform,
  hasMarker: (markerPath: string) => boolean = existsSync
): boolean {
  return platform === "linux" && (hasMarker("/.dockerenv") || hasMarker("/run/.containerenv"));
}

import type { SandboxNetworkPolicy } from "@omega/core";
import { loadManagedSettings, normalizeSandboxNetworkPolicy } from "./managed-settings.js";

export const CHAT_SANDBOX_NETWORK_ENV_VAR = "OMEGA_SANDBOX_NETWORK";
export const CHAT_SANDBOX_EGRESS_ALLOWLIST_ENV_VAR = "OMEGA_SANDBOX_EGRESS_ALLOWLIST";

export interface ChatSandboxPolicyOptions {
  readonly network?: SandboxNetworkPolicy;
  readonly egressAllowlist?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}

export function resolveChatSandboxNetworkPolicy(
  env: Record<string, string | undefined> = process.env,
  requested?: SandboxNetworkPolicy
): SandboxNetworkPolicy | undefined {
  const managedSandbox = loadManagedSettings(env as NodeJS.ProcessEnv).settings.sandbox;
  const managed = managedSandbox !== undefined ? ownField(managedSandbox, "network") : undefined;
  if (managed !== undefined) return managed;
  if (requested !== undefined) return requested;
  return normalizeSandboxNetworkPolicy(env[CHAT_SANDBOX_NETWORK_ENV_VAR]);
}

export function resolveChatSandboxEgressAllowlist(
  env: Record<string, string | undefined> = process.env,
  requested?: readonly string[]
): readonly string[] | undefined {
  const managed = loadManagedSettings(env as NodeJS.ProcessEnv).settings.sandbox?.egressAllowlist;
  if (managed !== undefined) return managed;
  if (requested !== undefined && requested.length > 0) return requested;
  const raw = env[CHAT_SANDBOX_EGRESS_ALLOWLIST_ENV_VAR]?.trim();
  if (!raw) return undefined;
  const parsed = raw.split(/[,\s]+/u).map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  return parsed.length > 0 ? parsed : undefined;
}

function resolveEffectiveChatShellConfinement(options: ChatSandboxPolicyOptions): SandboxShellConfinementMode {
  const env = options.env ?? process.env;
  const managed = loadManagedSettings(env).settings.sandbox?.confineShell;
  if (managed === "required") return "required";
  if (managed !== undefined) return managed;
  return options.confineShell ?? resolveChatShellConfinement(env);
}

function resolveEffectiveChatNetworkFields(
  options: ChatSandboxPolicyOptions
): Partial<Pick<LocalSandboxPolicy, "network" | "egressAllowlist">> {
  const env = options.env ?? process.env;
  const network = resolveChatSandboxNetworkPolicy(env, ownField(options, "network"));
  const egressAllowlist = resolveChatSandboxEgressAllowlist(env, options.egressAllowlist);
  return {
    ...(network !== undefined ? { network } : {}),
    ...(egressAllowlist !== undefined ? { egressAllowlist } : {})
  };
}

import { ownField, regExpTest } from "../own-fields.js";
