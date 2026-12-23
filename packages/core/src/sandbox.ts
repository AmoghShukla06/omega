/**
 * @module sandbox
 *
 * Omega Sandbox — three isolation tiers:
 *
 * - **NoopSandbox** (`mode:"none"`): every operation throws. Used when execution is
 *   disabled for an agent slot.
 *
 * - **LocalSandbox** (`mode:"local"`): a governed wrapper over host
 *   `child_process.spawn`. It enforces path-confinement (resolveInsideRoot),
 *   allow/deny-lists, the opt-in {@link SandboxAntiLeakPolicy} guard, and optional
 *   risk-graded command-approval.
 *
 *   **The root means two different things depending on the surface, and callers must
 *   not conflate them:**
 *   - The FILE tools (`readFile`/`writeFile`/`listFiles`/`deleteFile`) are confined to
 *     the root in-process — lexically and through a realpath check.
 *   - A command spawned by `run()` is an ordinary OS process. Without
 *     `policy.confineShell` it is NOT confined to the root at all: it can read and
 *     write anywhere this OS user can, exactly as if it had been typed into a terminal.
 *     Set `confineShell:"auto"`/`"required"` to have the host kernel confine its
 *     WRITES to the root plus the sandbox's own temp directory, and enforce the
 *     policy's own protected and read-only paths and system-control denylist
 *     whatever program asks (secret paths unreadable, `.git`/`.omega` and
 *     `readOnlyPaths` unwritable, `sudo`/`shutdown`/`reboot`/`mkfs*` un-exec'able —
 *     `sandbox-seatbelt-profile.ts`). Its READS are otherwise not confined — the
 *     interpreters and toolchains an agent exists to drive live outside the
 *     workspace. Without a mechanism only the text guard checks them, and the
 *     read-only paths are copied before a command and put back after it.
 *
 *   Call {@link LocalSandbox.describeConfinement} for the machine-readable truth and
 *   render it verbatim; never advertise the root as "the sandbox" for shell.
 *
 *   **This is NOT OS-level process isolation** — the spawned command runs as the same
 *   OS user. Its network is the host's unless `policy.network` is `"none"` or
 *   `"egress"`, which the kernel enforces where the host can (macOS seatbelt; a Linux
 *   network namespace for `"none"`) and which otherwise makes `run()` refuse every
 *   command (`sandbox-network-confinement.ts`). The anti-leak policy guards
 *   filesystem paths, command tokens, and protected-path fingerprints, but it cannot
 *   prevent a child process from reading world-readable host files or escaping via
 *   setuid/setgid binaries. Use docker mode for hard process containment.
 *
 * - **DockerSandbox** (`mode:"docker"`): uses a named `docker create` plus
 *   `docker start --attach` lifecycle with exact-ID removal and a host-volume
 *   mount. This is the only tier that provides genuine
 *   OS-level process and network isolation:
 *   - **network=none** (`policy.network:"none"` → `--network none`): the container
 *     has no network interface beyond loopback — the only mode that truly prevents
 *     exfiltration via outbound network calls.
 *   - **per-key `--env` projection**: only explicit policy.env key=value pairs and
 *     named `secretEnv` keys are forwarded to the container. Host-env inheritance
 *     (`inheritEnv`) works through explicit `--env KEY` forwarding (value read from
 *     the host at spawn time), never a blanket environment pass-through.
 *
 * Inline: `createSandbox(policy)` is the canonical factory (NoopSandbox when
 * policy is undefined or mode:"none"; LocalSandbox for mode:"local"; DockerSandbox
 * for mode:"docker" — requires image + root).
 */
import { createRemoteSandbox, type RemoteSandboxLinePreflightOptions, type RemoteSandboxLinePreflightResult } from "./sandbox-remote.js";
import { isProviderCredentialEnvName, stripProviderCredentialEnv } from "./child-env-scrub.js"; import { keepAppleToolLookups } from "./sandbox-apple-tool-lookup.js";
import { copyFileInside, mkdirInside, readFileInside, removeDirectoryInside, renameInside, replaceFileInside, unlinkInside, type Admit } from "./confined-file-io.js";
import { routeWslProcess } from "./wsl.js";
import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  realpathSync,
  type BigIntStats,
  type Dirent,
  type Stats
} from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import {
  access,
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  opendir,
  readdir,
  readFile,
  readlink,
  realpath,
  rmdir,
  rm,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import type { Duplex } from "node:stream";
import path from "node:path";
import { isPathInsideRoot } from "./path-containment.js";
import {
  formatOmegaShellArgv,
  type OmegaWorkerCommandApproval, type OmegaWorkerCommandApproverContext,
  type OmegaWorkerCommandApprovalPolicy
} from "./worker-command-approval.js";
import { BASH_READ_SHELLS, guardShellCommandReading, type ShellLineGuardPolicy, type ShellLineVerdict } from "./shell-line-guard.js";
import { lexShellLine, plainText, type ShellToken } from "./shell-line-lexer.js";
import { GENERIC_LAUNCHERS, isShellProgram, scanShellInvocation, shellProgramName } from "./shell-line-wrappers.js";
import {
  ALLOWLIST_FREE_BUILTINS,
  CODE_RUNNING_ENVIRONMENT,
  LAUNCHER_ENVIRONMENT,
  DEFAULT_PINNED_PATH,
  allowlistBuiltinHazard,
  allowlistEnvironmentHazard,
  allowlistLineHazard,
  allowlistProgramArgumentHazard,
  allowlistValueHazard,
  pinnedPathDirectories,
  policyPathDirectories
} from "./sandbox-allowlist-guard.js";
import {
  dockerExecutableRefusal,
  dockerUsesUserNamespaceRemapping,
  isDockerExecutableTrustError,
  DockerProbeCleanupError,
  probeDockerRemappedWorkspace,
  probeDockerWorkspaceMount,
  resolveConfiguredDockerExecutableSymlink
} from "./sandbox-docker-preflight.js";
import { DOCKER_DAEMON_SECURITY_OPTIONS_ARGS, dockerDaemonUserModeFromSecurityOptions, containerRuntimeUserArgs, podmanUserModeFromInfo } from "./docker-daemon-user-mode.js";
import { containerBindRelabelOption, containerRuntimeFromExecutable, containerVolumeMount, containerRuntimePreference, resolveDefaultContainerRuntimeExecutable, type ContainerRuntime, type ContainerRuntimePreference } from "./container-runtime.js";
import {
  LINUX_COMMAND_ENV_RESTORE_SCRIPT,
  LINUX_MOUNT_HOST_SOCKET_PATHS,
  LINUX_MOUNT_ISOLATED_SOCKET_CENSUS_ROOTS,
  LINUX_MOUNT_SOCKET_CENSUS_ROOTS,
  hostLinuxAbstractRuntimeSocketRefusal,
  linuxMountCommand,
  linuxMountGate,
  linuxSocketCensusRefusal,
  linuxWrapperEnvironment,
  LINUX_MOUNT_GROUP_REFUSAL,
  warnUnrecognisedLinuxMountGate,
  planLinuxMountConfinement,
  probeLinuxGroupIsolation,
  probeLinuxMountConfinement,
  warnLinuxMountGroupExposure,
  watchLinuxMountExposedSockets,
  type LinuxMountPlan,
  type LinuxMountSocketWatchdog,
  type LinuxMountTools
} from "./sandbox-linux-mount-confinement.js"; import { throwClosedFolder } from "./sandbox-linux-hidden-folders.js";
import {
  MACOS_SEATBELT_EXECUTABLE,
  applySandboxShellConfinement,
  describeSandboxConfinement,
  resolveSandboxShellConfinement,
  sandboxShellConfinementUnavailableError,
  type SandboxConfinementReport,
  type SandboxMountNamespaceReport,
  type SandboxShellConfinement,
  type SandboxShellConfinementInput,
  type SandboxShellConfinementMode
} from "./sandbox-shell-confinement.js";
import { buildLinuxLandlockCommand, withUnixSocketsBlockedNote } from "./sandbox-linux-landlock.js";
import { SandboxTempDirectory, type SandboxTempDirectoryMode, type SandboxTempDirectoryOptions, type SandboxTempDirectoryReport } from "./sandbox-temp-directory.js";
import { applySandboxNpmCache } from "./sandbox-npm-cache.js";
import { SandboxOutputCapture, effectiveSandboxMaxOutputBytes, effectiveSandboxOutputEncoding, validatedSandboxOutputEncoding, type SandboxOutputDecoding } from "./sandbox-output-capture.js";
import {
  EGRESS_PROXY_BYPASS_VARIABLES,
  describeSandboxNetwork,
  egressProxyEnvironment,
  resolveSandboxNetworkConfinement,
  sandboxNetworkRefusedError,
  seatbeltNetworkOnlyProfile,
  seatbeltNetworkRules,
  type SandboxNetworkConfinement,
  LINUX_EGRESS_BRIDGE_SOURCE
} from "./sandbox-network-confinement.js";
import { parseSandboxEgressAllowlist } from "./sandbox-egress-allowlist.js";
import { SandboxEgressProxy } from "./sandbox-egress-proxy.js";
import { copyReadOnlyPath, restoreReadOnlyPath, SANDBOX_READ_ONLY_COPY_LIMIT_BYTES, type SandboxReadOnlyCopy } from "./sandbox-read-only-restore.js";
import type {
  ObservedDockerExecutedVerificationAttempt,
  Sandbox,
  SandboxBoundedDirectoryListing,
  SandboxBoundedListEntriesOptions,
  SandboxCommandInspection,
  SandboxCommandResult,
  SandboxCommandUnresolved,
  SandboxDeleteDirectoryOptions,
  SandboxDirectoryEntry,
  SandboxDirectoryEntryKind,
  SandboxExecutedVerificationAttempt,
  SandboxExecutedVerificationAttemptOptions,
  SandboxListEntriesOptions,
  SandboxMoveOptions,
  SandboxPolicy,
  SandboxRunCommand
} from "./types.js";

/** Stable implementation identity for core-observed Docker verifier attempts. */
export const OMEGA_CORE_DOCKER_EXECUTED_VERIFIER_IMPLEMENTATION =
  "omega-core-docker-workspace-snapshot/v1" as const;

// Registration is deliberately private. A caller can create a lookalike data record, but only the
// exact attempt object returned by this module after successful disposal has an entry here.
const observedDockerVerificationAttempts = new WeakMap<object, ObservedDockerExecutedVerificationAttempt>();
const LOCAL_SANDBOX_LIST_ENTRY_STAT_CONCURRENCY = 32;

function sandboxDirectoryEntry(dirent: Dirent): SandboxDirectoryEntry {
  const kind: SandboxDirectoryEntryKind = dirent.isDirectory()
    ? "directory"
    : dirent.isSymbolicLink()
      ? "symlink"
      : dirent.isFile()
        ? "file"
        : "other";
  return { name: dirent.name, kind };
}

function compareSandboxDirectoryEntries(
  left: SandboxDirectoryEntry,
  right: SandboxDirectoryEntry
): number {
  return left.name.localeCompare(right.name) ||
    (left.name < right.name ? -1 : left.name > right.name ? 1 : 0) ||
    left.kind.localeCompare(right.kind);
}

/** Retain the lexical first N values in a max-heap, so memory is O(N) while enumeration is O(M log N). */
function retainLexicalFirst(
  heap: SandboxDirectoryEntry[],
  candidate: SandboxDirectoryEntry,
  limit: number
): void {
  const siftUp = (index: number): void => {
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (compareSandboxDirectoryEntries(heap[parent]!, heap[index]!) >= 0) return;
      [heap[parent], heap[index]] = [heap[index]!, heap[parent]!];
      index = parent;
    }
  };
  const siftDown = (index: number): void => {
    for (;;) {
      const left = index * 2 + 1;
      const right = left + 1;
      let largest = index;
      if (left < heap.length && compareSandboxDirectoryEntries(heap[left]!, heap[largest]!) > 0) largest = left;
      if (right < heap.length && compareSandboxDirectoryEntries(heap[right]!, heap[largest]!) > 0) largest = right;
      if (largest === index) return;
      [heap[index], heap[largest]] = [heap[largest]!, heap[index]!];
      index = largest;
    }
  };

  if (heap.length < limit) {
    heap.push(candidate);
    siftUp(heap.length - 1);
    return;
  }
  if (compareSandboxDirectoryEntries(candidate, heap[0]!) >= 0) return;
  heap[0] = candidate;
  siftDown(0);
}

/**
 * Return core-observed Docker provenance only for an exact, fully disposed verifier attempt.
 * Arbitrary sandboxes, copies, JSON, and casts have no entry and therefore return `undefined`.
 */
export function getObservedDockerExecutedVerificationAttempt(
  attempt: SandboxExecutedVerificationAttempt
): ObservedDockerExecutedVerificationAttempt | undefined {
  return observedDockerVerificationAttempts.get(attempt);
}

/**
 * Optional, opt-in filesystem anti-leak guard for {@link LocalSandbox}.
 *
 * When omitted, sandbox behavior is byte-identical to the unguarded path. When
 * supplied, the sandbox denies operations that resolve into a protected path
 * before any filesystem call runs. This is the enforcement layer behind the
 * Terminal-Bench `antiLeakPolicy.forbiddenPaths` contract, which was previously
 * prompt-text only.
 *
 * The reliable guards are the lexical + realpath checks on `readFile`/`writeFile`
 * (and the cwd of `run`). The command-string/path-token scan on `run` is best-effort
 * defense-in-depth only: a shell command string (e.g. `bash -lc "cat sol*.sh"`) cannot be
 * statically resolved to every path, so callers MUST also grade from a pristine copy of the
 * test harness rather than relying on the scan alone.
 */
export interface SandboxAntiLeakPolicy {
  /**
   * Paths (relative to the sandbox root, or absolute inside it) that may not be read, written,
   * executed against, or used as a working directory. Use this for solution files, hidden
   * canary/task-private data, and test fixtures the worker must never see.
   */
  readonly forbiddenPaths?: readonly string[];
  /** Names refused at any depth below the root, such as `.env`: a file or folder with exactly that name and everything in it, as `forbiddenPaths` refuses an entry (`.env.example` is another name). `.env.*` refuses `.env.local` and the like, except templates (a last part of `example`, `sample`, `template` or `dist`). One name each, no path. A command is refused when it names such a path in a folder that exists; for `.env.*`, one of the usual variants (`local`, `production` and the like). It is not refused when it only prints or stores the name (`echo`, `printf`, the message of `git commit -m`) or searches for it as text (the pattern of `grep`, `rg` or `git grep`). It is reported in `unresolved`, so that an approval gate asks and a sandbox without one runs it, when it only lists names (`ls`, `find`, `git ls-files`, `git log --oneline`), creates or changes the file (`cp` to it, `touch`, `>`), or has a program load it (`source`, `node --env-file`, `docker run --env-file`). */
  readonly forbiddenNames?: readonly string[];
  /**
   * Paths that may be read and executed but never written. Use this for the
   * grading harness (e.g. `run-tests.sh`, the `tests/` directory) so a worker
   * cannot rewrite the validator before grading.
   *
   * The file tools refuse the write. For a command, the macOS kernel refuses it under shell
   * confinement, and a `DockerSandbox` mounts each existing path read-only; anywhere else the
   * sandbox copies the paths before the command (up to 64 MiB of file contents) and puts them back
   * after it, throwing {@link SandboxProtectedPathMutationError} with `reverted: true`.
   */
  readonly readOnlyPaths?: readonly string[];
  /**
   * Treat the paths Git ignores when the sandbox is built, and an ignored path that a file tool or a command names,
   * as read-only, in the way the sandbox options page describes for `LocalSandbox` and `DockerSandbox`; a remote sandbox
   * refuses the option. This is opt-in because the ignored set can include ordinary build output and dependency caches.
   */
  readonly protectIgnoredPaths?: boolean;
  /**
   * Best-effort substring tokens scanned in `run` command strings/args (defense
   * in depth on top of the path guards). A match denies execution. Optional.
   */
  readonly forbiddenCommandTokens?: readonly string[];
  /**
   * Protected-path entries (and their subtrees) to omit from the before/after command mutation
   * fingerprint. Direct sandbox operations, command-token checks, and resolved
   * command-path checks still deny these paths.
   *
   * Use this only for runtime-owned state that can legitimately change while a
   * child command is running. Fingerprinting such a path cannot attribute a
   * concurrent mutation to the child and can therefore produce false positives.
   */
  readonly commandMutationExemptPaths?: readonly string[];
  /**
   * Protected subtrees whose post-command fingerprint should use filesystem
   * identity metadata rather than reading every file body. This is intended for
   * content-addressed stores where filenames already bind content (for example
   * `.git/objects`) and full byte hashing would make each command proportional
   * to repository history size.
   */
  readonly commandMutationMetadataOnlyPaths?: readonly string[];
  /**
   * Called synchronously with every violation, before the operation throws, so a caller can collect
   * violations across the {@link Sandbox} interface (see `createSandboxAntiLeakViolationCollector`).
   * Errors it throws are ignored, so they cannot hide the violation.
   */
  readonly onViolation?: (violation: SandboxAntiLeakViolation) => void;
}

export type SandboxAntiLeakOperation = "read" | "write" | "exec" | "list";

/** Runs one read-only Git query in `root`, without the repository's or the system's monitor, pager and locks. */
function queryGit(root: string, args: readonly string[], options: { readonly timeout: number; readonly maxBuffer?: number; readonly input?: Buffer }): SpawnSyncReturns<Buffer> {
  return spawnSync("git", [
    "-C", root,
    "-c", "core.fsmonitor=false",
    "-c", "core.pager=cat",
    "-c", "protocol.ext.allow=never",
    "--no-optional-locks",
    ...args
  ], {
    cwd: root,
    // The system's settings count, as for the user's own Git: a `safe.directory` there lets it read the repository.
    env: { ...process.env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0" },
    encoding: "buffer",
    ...options
  });
}

/**
 * Why Git could not answer {@link queryGit} in `root`, without a path of the host; undefined outside any repository, where
 * nothing is ignored.
 */
function gitFailure(root: string, result: SpawnSyncReturns<Buffer>, query: string): string | undefined {
  let directory = root;
  while (!existsSync(path.join(directory, ".git"))) {
    if (directory === path.dirname(directory)) return undefined;
    directory = path.dirname(directory);
  }
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ETIMEDOUT") return `Git took too long to ${query}`;
  if (code === "ENOBUFS") return "Git ignores too many separate paths to list";
  if (code === "ENOENT") return "Git is not installed or not on PATH";
  if (/dubious ownership/u.test(result.stderr?.toString("utf8") ?? "")) return "the repository belongs to another user; add it to safe.directory in Git's settings";
  return `Git could not ${query}`;
}

/** Git's current ignored paths; `failure` says why the list may lack some. */
interface GitIgnoredPaths {
  readonly paths: readonly string[];
  readonly failure?: string;
}

/**
 * Git's current ignored paths, represented as root-relative paths. Directory
 * entries are retained so descendants created later remain protected too.
 * A root outside any repository has none. What a `failure` means is the caller's
 * decision: `LocalSandbox` keeps its explicitly configured anti-leak rules and
 * goes on, `DockerSandbox` refuses.
 */
function gitIgnoredPaths(root: string): GitIgnoredPaths {
  const result = queryGit(root, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory", "--"], { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 });
  if (result.status !== 0) {
    const failure = gitFailure(root, result, "list the ignored paths");
    return { paths: [], ...(failure !== undefined ? { failure } : {}) };
  }
  const listed = result.stdout.toString("utf8");
  const paths = listed.split("\0").filter((entry) => entry.length > 0 && !entry.startsWith("../") && !path.isAbsolute(entry));
  return { paths, ...(Buffer.from(listed, "utf8").equals(result.stdout) ? {} : { failure: "the name of an ignored path is not valid UTF-8" }) };
}

/** Return a root-relative path when Git's ignore rules match an existing or future path. */
function gitIgnoredPath(root: string, resolved: string): string | undefined {
  return matchIgnoredPaths(root, [resolved]).paths[0];
}

/** {@link gitIgnoredPath} for several paths, asked in one Git process. */
function matchIgnoredPaths(root: string, candidates: readonly string[]): GitIgnoredPaths {
  const inside = candidates.filter((resolved) => resolved !== root && isPathInsideRoot(root, resolved));
  if (inside.length === 0) return { paths: [] };
  const result = queryGit(root, ["check-ignore", "-z", "--stdin", "--no-index"], {
    timeout: 2_000,
    // `./` makes each a plain path: Git reads a word such as `:!lock.json` as its own syntax for leaving a file out.
    input: Buffer.from(inside.map((resolved) => `./${path.relative(root, resolved)}\0`).join(""))
  });
  if (result.status === 0) return { paths: result.stdout.toString("utf8").split("\0").filter((entry) => entry.length > 0).map((entry) => entry.slice(2)) };
  if (result.status === 1) return { paths: [] };
  // A path below a link or inside a submodule is not Git's to judge here, and ends the whole query: halve until it is alone.
  if (/beyond a symbolic link|is in submodule/u.test(result.stderr?.toString("utf8") ?? "")) {
    if (inside.length === 1) return { paths: [] };
    const half = inside.length >> 1, answers = [inside.slice(0, half), inside.slice(half)].map((part) => matchIgnoredPaths(root, part));
    const failure = answers.find((answer) => answer.failure !== undefined)?.failure;
    return { paths: answers.flatMap((answer) => answer.paths), ...(failure !== undefined ? { failure } : {}) };
  }
  const failure = gitFailure(root, result, "check the paths a command names");
  return { paths: [], ...(failure !== undefined ? { failure } : {}) };
}

const warnedIgnoredPathsUnlisted = new Set<string>();
/** Tells the user once per workspace that `protectIgnoredPaths` holds only in part for a local sandbox. */
function warnIgnoredPathsUnlisted(root: string, failure: string): void {
  if (warnedIgnoredPathsUnlisted.has(root)) return;
  warnedIgnoredPathsUnlisted.add(root);
  process.emitWarning(
    `Sandbox: protectIgnoredPaths protects only the ignored paths that a command or file tool names, because not every ignored path could be listed: ${failure}.`,
    { code: "OMEGA_SANDBOX_IGNORED_PATHS_UNLISTED" }
  );
}

/**
 * `antiLeak` with the paths Git ignores now, and the `earlier` ones, among its read-only paths when
 * {@link SandboxAntiLeakPolicy.protectIgnoredPaths} is on; `antiLeak` itself otherwise. The local and the Docker sandbox
 * both build their read-only set here.
 */
function withIgnoredPathsReadOnly(
  root: string,
  antiLeak: SandboxAntiLeakPolicy | undefined,
  earlier: readonly string[] = []
): { readonly antiLeak: SandboxAntiLeakPolicy | undefined; readonly ignored: readonly string[]; readonly failure?: string } {
  if (antiLeak === undefined || ownFieldOf(antiLeak, "protectIgnoredPaths") !== true) return { antiLeak, ignored: [] };
  const { paths, failure } = gitIgnoredPaths(root);
  const ignored = [...new Set([...earlier, ...paths])];
  return {
    antiLeak: { ...antiLeak, readOnlyPaths: [...(ownFieldOf(antiLeak, "readOnlyPaths") ?? []), ...ignored] },
    ignored,
    ...(failure !== undefined ? { failure } : {})
  };
}

/**
 * Thrown by `LocalSandbox.run` and `DockerSandbox.run` when a command changed a protected path that
 * only the after-the-fact check could see (no kernel rule or read-only mount held it). The command
 * has already run: its result is kept here. A read-only path is put back as it was before the command
 * (`reverted: true`); a forbidden path's change, and a read-only path that could not be put back, stay.
 */
export class SandboxProtectedPathMutationError extends Error {
  /** The protected path the command changed, relative to the root. */
  readonly protectedPath: string;
  /** What the command returned; absent when it failed without a result (for example, it could not start). */
  readonly commandResult?: SandboxCommandResult;
  /** `true` when the path was put back exactly as it was before the command. */
  readonly reverted: boolean;

  constructor(message: string, protectedPath: string, commandResult: SandboxCommandResult | undefined, reverted = false) {
    super(message);
    this.name = "SandboxProtectedPathMutationError";
    this.protectedPath = protectedPath;
    this.reverted = reverted;
    if (commandResult !== undefined) this.commandResult = commandResult;
  }
}

export interface SandboxAntiLeakViolation {
  readonly operation: SandboxAntiLeakOperation;
  /** Which rule fired: a forbidden path, a read-only write, or a command token. */
  readonly rule: "forbidden-path" | "read-only-write" | "forbidden-command-token";
  /** The path or command the caller requested. */
  readonly requested: string;
  /** The protected path/token that matched (relative to root when path-based). */
  readonly matched: string;
  readonly message: string;
}

interface AntiLeakProtectedPathSnapshot {
  readonly rule: "forbidden-path" | "read-only-write";
  readonly requested: string;
  readonly matched: string;
  readonly resolved: string;
  readonly fingerprint: string;
  readonly metadataOnlyPaths: readonly string[];
  readonly exemptPaths?: readonly string[];
  /** A read-only path's contents before the command, kept to put them back when no kernel rule held. */
  readonly copy?: SandboxReadOnlyCopy;
  /** An ignored path of a Docker command, which a read-only mount holds: see {@link ignoredPathState}. */
  readonly mountedReadOnly?: true;
}

/** A {@link SandboxPolicy} optionally carrying an opt-in {@link SandboxAntiLeakPolicy}. */
export type LocalSandboxPolicy = SandboxPolicy & SandboxAttendancePolicy & {
  /**
   * Protected paths and command tokens for this sandbox: paths that may never be touched, paths that
   * may be read but not written, and tokens that deny a command. Off when absent.
   *
   * @remarks Security: the path checks on the file tools are reliable; the scan of command strings is
   * best-effort, because a shell command cannot be resolved to every path it touches.
   */
  readonly antiLeak?: SandboxAntiLeakPolicy; readonly egressAllowedPorts?: readonly number[];
  /**
   * Optional risk-graded command approval enforced before execution (opt-in; default off).
   * When set, each command is graded by {@link createOmegaWorkerCommandApproval}, every simple
   * command of a `bash -c` line included, and its deny and require-approval rules also meet every
   * program the line starts (`sh -c 'git push'` and `env git push` meet `git push`). `denied` is
   * blocked before it runs, on top of the allow/deny lists; `requires_approval` goes to
   * {@link LocalSandboxPolicy.commandApprover}, and is blocked when there is none, unless the policy sets `ask: "approveTool"`: then
   * the run's approval gate (`approveTool`) is asked, when a tool call of a run with one runs the command. */
  readonly commandApproval?: OmegaWorkerCommandApprovalPolicy;
  /**
   * Asked about every command `commandApproval` grades `requires_approval`, before it runs. Return true to run it,
   * false to refuse it. Never asked about a `denied` command, nor by `inspectCommand`; without it, `requires_approval` is refused
   * (or, with `commandApproval.ask: "approveTool"`, decided by the runtime's approval gate). `context.command` is the whole line that runs on `true` (the approval keeps 4,000 bytes: `commandTruncated`).
   */
  readonly commandApprover?: (approval: OmegaWorkerCommandApproval, context: OmegaWorkerCommandApproverContext) => boolean | Promise<boolean>;
  /**
   * Operating-system confinement for commands started by `run()`: `"off"`, `"auto"` (confine where
   * the host supports it) or `"required"` (refuse to run a command when confinement is unavailable).
   *
   * Path checks cover only the file tools and the command's working directory; without confinement
   * the child process sees the whole host filesystem. With it, the host kernel keeps the child's
   * writes inside the root and the sandbox's own temp directory (macOS sandbox profiles), or the host's
   * shared temp directories with `tempDirectory: "shared"`, and refuses writes to `antiLeak.readOnlyPaths`.
   * With the private temp directory, npm then keeps its cache there instead of `$HOME/.npm` ({@link LocalSandbox.run}).
   * Reads are never confined; see {@link SandboxShellConfinementMode} and {@link LocalSandbox.describeConfinement}.
   *
   * @default "off"
   */
  readonly confineShell?: SandboxShellConfinementMode;
  /**
   * Absolute paths a confined command may also write to, besides the root and the temp directory,
   * such as a toolchain cache, or `/tmp` for a program that names it. Ignored when `confineShell` is
   * `"off"` or confinement is inactive.
   *
   * Each entry is listed in the {@link SandboxConfinementReport}, so the report shows the wider
   * write access.
   */
  readonly extraWritablePaths?: readonly string[];
  /**
   * Absolute directories outside `root` that read-only sandbox operations (`readFile`, `readFileBytes`)
   * may read (for example, OS temp scratch directories). Writes, deletes, moves, and shell working
   * directories stay confined to `root`, and the `antiLeak` rules and canonical symlink containment
   * still apply to every read.
   */
  readonly extraReadOnlyPaths?: readonly string[];
  /**
   * Protected secret paths that a confined command may read (writes stay denied), for a toolchain
   * that must read a credentials file, without turning `confineShell` off.
   *
   * Entries that are not protected secret paths are ignored: `.env` and `secrets` are readable by
   * toolchains already, and a git-tracked secret is readable without listing it. Each entry is listed
   * in the {@link SandboxConfinementReport}.
   */
  readonly kernelReadableProtectedPaths?: readonly string[];
  /**
   * Delete programs on the `commandDenylist` (such as `rm`) that are asked about instead of refused,
   * but only while shell confinement is active. Entries not on `commandDenylist` have no effect.
   *
   * Confinement keeps writes inside the workspace and `.git` write-protected, so a delete cannot reach
   * outside the workspace or into history. Uncommitted files it deletes cannot be restored, so every
   * such command is asked about: `inspectCommand` reports it as `confined_file_delete` in `unresolved`,
   * and `run()` no longer refuses it. Without active confinement (on Linux, or with `confineShell:
   * "off"`) the denylist refuses these programs.
   */
  readonly confinedDeletePrograms?: readonly string[];
  /**
   * Where a local command keeps temp files: `"private"` gives this sandbox a directory of its own and
   * points `TMPDIR`, `TMP` and `TEMP` at it, and under `confineShell` it is the only temp directory a
   * command may write; `"shared"` passes the host's temp variables through and keeps the shared temp
   * directories writable under confinement, as before this option existed. A `DockerSandbox` ignores
   * it: each of its commands runs in a fresh container, which has its own `/tmp`.
   *
   * The private directory is made in the OS temp directory (`os.tmpdir()` when the sandbox is built),
   * outside the root, the first time a command needs it. `dispose()` deletes it, and so does the
   * process when it exits. A variable that `env`, `secretEnv` or the command's own `env` sets keeps
   * that value. On Linux with mount confinement active, `"private"` isolates `/tmp` behind a fresh
   * private tmpfs that keeps only the workspace, the sandbox's own temp directory, and
   * operator-configured `env.TMPDIR` or `extraWritablePaths` entries under `/tmp` (with kept
   * non-workspace directories still censused for host Unix sockets), unless `extraWritablePaths` names
   * `/tmp` itself, which shares `/tmp` with a full socket census. Without Linux mount confinement (or
   * under `"shared"`), a command with no `XDG_RUNTIME_DIR` and no `/run/user/<uid>` keeps the host's
   * variables, and a command that names `/tmp` itself still shares it with every other process (and is
   * refused under confinement); see {@link LocalSandbox.describeTempDirectory}.
   *
   * @default "private"
   */
  readonly tempDirectory?: SandboxTempDirectoryMode;
};

/**
 * Convenience collector for {@link SandboxAntiLeakPolicy.onViolation}. Returns a
 * stable `violations` array plus an `onViolation` handler to wire into the
 * policy. Used by the benchmark grader to turn leak attempts into a
 * gate-failing integrity signal.
 */
export function createSandboxAntiLeakViolationCollector(): {
  readonly violations: SandboxAntiLeakViolation[];
  readonly onViolation: (violation: SandboxAntiLeakViolation) => void;
} {
  const violations: SandboxAntiLeakViolation[] = [];
  return {
    violations,
    onViolation: (violation) => {
      violations.push(violation);
    }
  };
}

/**
 * The sandbox for `mode: "none"`: every command and file operation throws. It is the default for an
 * agent without a sandbox policy.
 */
export class NoopSandbox implements Sandbox {
  /** Always `none`. */
  readonly mode = "none" as const;

  /** Always throws `Sandbox execution is disabled for this agent.` */
  async run(): Promise<SandboxCommandResult> {
    throw new Error("Sandbox execution is disabled for this agent.");
  }

  /** Always throws. */
  async readFile(): Promise<string> {
    throw new Error("Sandbox file reads are disabled for this agent.");
  }

  /** Always throws. */
  async writeFile(): Promise<void> {
    throw new Error("Sandbox file writes are disabled for this agent.");
  }

  /** Always throws. */
  async listFiles(): Promise<string[]> {
    throw new Error("Sandbox file listing is disabled for this agent.");
  }

  /** Always throws. */
  async deleteFile(): Promise<void> {
    throw new Error("Sandbox file deletes are disabled for this agent.");
  }
}

/**
 * The LocalSandboxes DockerSandbox runs its own docker CLI through ({@link dockerCliRunnerSandbox}). Each argv one of
 * them runs is built by Core (`docker create … --env HOME=/tmp …`, `docker container inspect …`): a program started
 * directly, with arguments Core chose, wrapping an agent command that `DockerSandbox.preflightDockerCommand` judged
 * first. The agent's allowlist guard (`assertEveryProgramAllowlisted`) is for the agent's argv, so it does not read
 * these; their own allowlist still names the one program they start.
 */
const DOCKER_CLI_RUNNER_SANDBOXES = new WeakSet<LocalSandbox>();

/**
 * Runs commands and file operations on the host, rooted at `root`. Paths are resolved and checked
 * (lexically and through symlinks) to stay inside the root; commands are checked against the allow and
 * deny lists, `antiLeak` and `commandApproval` before they run.
 *
 * @remarks Security: the root confines the file tools and a command's working directory, not the
 * command itself, which can read the whole host filesystem. `confineShell: "auto"` or `"required"`
 * confines a command's writes where the host supports it (macOS today); reads are never confined.
 * `describeConfinement()` reports what is enforced. Use `DockerSandbox` for untrusted commands.
 *
 * Commands get a temp directory of the sandbox's own through `TMPDIR`, `TMP` and `TEMP`, which
 * `dispose()` deletes, or the process when it exits (`tempDirectory`, `describeTempDirectory()`).
 */
export class LocalSandbox implements Sandbox {
  /** Always `local`. */
  readonly mode = "local" as const;
  /** Absolute workspace root, exposed so tools can give platform-specific guidance. */
  readonly root: string;
  private readonly extraReadOnlyRoots: readonly string[];
  private readonly policy: LocalSandboxPolicy;
  private readonly antiLeak: SandboxAntiLeakPolicy | undefined;
  private readonly commandApproval: OmegaWorkerCommandApprovalPolicy | undefined;
  /** The shell plan before any private temp directory exists; decides `required` and asks. */
  private readonly shellConfinement: SandboxShellConfinement;
  private readonly shellConfinementInput: SandboxShellConfinementInput;
  /** The shell plan per private temp directory: a confined command may write its own directory only. */
  private readonly shellConfinementByTempDirectory = new Map<string, SandboxShellConfinement>();
  /** The plan of the latest command when the plan is made again for every command. */
  private latestShellPlan: SandboxShellConfinement | undefined;
  private currentTempDirectory: string | undefined;
  private readonly tempDirectory: SandboxTempDirectory;
  private readonly network: SandboxNetworkConfinement;
  private egressProxy: SandboxEgressProxy | undefined;

  /**
   * Takes a root path, or a policy whose `root` defaults to the current working directory. Throws for
   * a `tempDirectory` other than `"private"` or `"shared"`.
   */
  constructor(rootOrPolicy: string | LocalSandboxPolicy = process.cwd()) {
    this.policy = typeof rootOrPolicy === "string" ? { mode: "local", root: rootOrPolicy } : rootOrPolicy;
    this.root = path.resolve(typeof rootOrPolicy === "string" ? rootOrPolicy : ownField(rootOrPolicy, "root") ?? process.cwd());
    const rawExtraReadOnly = typeof rootOrPolicy === "string" ? undefined : ownField(rootOrPolicy, "extraReadOnlyPaths");
    this.extraReadOnlyRoots = Array.isArray(rawExtraReadOnly)
      ? [...new Set(rawExtraReadOnly
          .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0 && path.isAbsolute(entry))
          .map((entry) => path.resolve(entry)))]
      : [];
    const configuredAntiLeak = typeof rootOrPolicy === "string" ? undefined : ownField(rootOrPolicy, "antiLeak");
    const withIgnoredPaths = withIgnoredPathsReadOnly(this.root, configuredAntiLeak);
    if (withIgnoredPaths.failure !== undefined) warnIgnoredPathsUnlisted(this.root, withIgnoredPaths.failure);
    this.antiLeak = withIgnoredPaths.antiLeak;
    this.commandApproval = typeof rootOrPolicy === "string" ? undefined : ownField(rootOrPolicy, "commandApproval");
    effectiveSandboxMaxOutputBytes(undefined, ownField(this.policy, "maxOutputBytes"));
    validatedSandboxOutputEncoding(ownField(this.policy, "outputEncoding"), "the sandbox policy's outputEncoding");
    // Made in `os.tmpdir()` read now. With confinement, a command may write this directory and not
    // the shared temp tree around it, where other sandboxes' roots and temp files live.
    this.tempDirectory = new SandboxTempDirectory(
      ownCopy<SandboxTempDirectoryOptions>(ownField(this.policy, "tempDirectory") !== undefined ? { mode: ownField(this.policy, "tempDirectory")! } : {})
    );
    // Throws only for a policy no host can enforce (`egress` without a valid allowlist); a host without
    // a mechanism gets a `refused` plan, and every command is then refused before it starts.
    this.network = resolveSandboxNetworkConfinement({
      ...(ownField(this.policy, "network") !== undefined ? { network: ownField(this.policy, "network")! } : {}),
      ...(ownField(this.policy, "egressAllowlist") !== undefined ? { egressAllowlist: ownField(this.policy, "egressAllowlist")! } : {})
    });
    this.shellConfinementInput = {
      root: this.root,
      mode: ownField(this.policy, "confineShell") ?? "off",
      ...(ownField(this.policy, "extraWritablePaths") !== undefined
        ? { extraWritablePaths: ownField(this.policy, "extraWritablePaths")! }
        : {}),
      ...(ownFieldOf(ownField(this.policy, "env"), "TMPDIR") !== undefined ? { tempDir: ownFieldOf(ownField(this.policy, "env"), "TMPDIR")! } : {}),
      // The kernel rules come from the same policy the text guard enforces: its protected paths, its
      // read-only paths and its denylist (`sandbox-seatbelt-profile.ts` classifies how each is enforced).
      ...(ownFieldOf(this.antiLeak, "forbiddenPaths") !== undefined ? { protectedPaths: ownFieldOf(this.antiLeak, "forbiddenPaths")! } : {}),
      ...(ownFieldOf(this.antiLeak, "readOnlyPaths") !== undefined ? { readOnlyPaths: ownFieldOf(this.antiLeak, "readOnlyPaths")! } : {}),
      ...(ownField(this.policy, "commandDenylist") !== undefined ? { commandDenylist: ownField(this.policy, "commandDenylist")! } : {}),
      ...(ownField(this.policy, "kernelReadableProtectedPaths") !== undefined ? { kernelReadableProtectedPaths: ownField(this.policy, "kernelReadableProtectedPaths")! } : {})
    };
    // Resolved from the same facts that will enforce it, so `describeConfinement()` cannot drift from
    // what `run()` actually does.
    this.shellConfinement = this.planShellConfinement(this.shellConfinementInputFor(undefined)); if (this.shellConfinement.active) keepAppleToolLookups();
  }

  /**
   * The confinement input for a command whose private temp directory is `directory`. `"shared"` keeps
   * the host's shared scratch directories writable, as before `tempDirectory` existed; `"private"`
   * admits the sandbox's own directory and a `TMPDIR` configured in the policy's `env` instead (under
   * Linux mount confinement, those operator-configured paths under `/tmp` plus `extraWritablePaths`
   * entries under `/tmp` are bind-mounted into the private `/tmp` tmpfs and censused for host sockets;
   * per-command `env.TMPDIR` overrides are never bind-mounted).
   */
  private shellConfinementInputFor(directory: string | undefined): SandboxShellConfinementInput {
    if (this.tempDirectory.mode === "shared") return this.shellConfinementInput;
    const scratchDirectories = [ownFieldOf(ownField(this.policy, "env"), "TMPDIR"), directory].filter((entry): entry is string => entry !== undefined && entry !== "");
    return { ...this.shellConfinementInput, scratchDirectories };
  }

  /** Resolves a shell plan from the facts that enforce it. Overridable only so a test can run it for another host. */
  protected planShellConfinement(input: SandboxShellConfinementInput): SandboxShellConfinement {
    return resolveSandboxShellConfinement(input);
  }

  /** The shell plan a command with this private temp directory runs under. */
  private shellConfinementFor(directory: string | undefined): SandboxShellConfinement {
    if (!this.shellConfinement.active) return this.shellConfinement;
    if (this.shellConfinement.replanEachCommand === true) {
      // A credential store holds the workspace: its other children are denied as they exist now, so a child
      // made by an earlier command (ssh-keygen, aws configure) is denied for the next one.
      const replanned = this.planShellConfinement(this.shellConfinementInputFor(directory));
      if (!replanned.active) {
        if (this.shellConfinement.requested === "required") throw sandboxShellConfinementUnavailableError(replanned);
        throw new Error(`Sandbox shell confinement could not be planned again for this command: ${replanned.inactiveReason ?? "unknown reason"}`);
      }
      this.latestShellPlan = replanned;
      if (directory !== undefined && this.tempDirectory.mode !== "shared") {
        this.shellConfinementByTempDirectory.clear();
        this.shellConfinementByTempDirectory.set(directory, replanned);
      }
      return replanned;
    }
    if (directory === undefined || this.tempDirectory.mode === "shared") {
      return this.shellConfinement;
    }
    let plan = this.shellConfinementByTempDirectory.get(directory);
    if (plan === undefined) {
      plan = this.planShellConfinement(this.shellConfinementInputFor(directory));
      if (!plan.active) {
        // The directory could not be expressed in the kernel policy: refuse rather than run unconfined.
        throw new Error(`Sandbox shell confinement could not admit the private temp directory ${directory}: ${plan.inactiveReason ?? "unknown reason"}`);
      }
      this.shellConfinementByTempDirectory.clear();
      this.shellConfinementByTempDirectory.set(directory, plan);
    }
    return plan;
  }

  /**
   * Exactly what this sandbox enforces, per surface, with the gaps named. Product surfaces MUST
   * render this instead of restating the root as "the sandbox": the file tools and a spawned shell
   * do not honour the same boundary, and this report is the only place that says so.
   */
  describeConfinement(): SandboxConfinementReport {
    const directory = this.tempDirectory.describe().path;
    const mount = this.linuxMount();
    const shell = directory !== undefined && directory === this.currentTempDirectory
      ? this.shellConfinementByTempDirectory.get(directory) ?? this.latestShellPlan ?? this.shellConfinement
      : this.latestShellPlan ?? this.shellConfinement;
    return describeSandboxConfinement({
      sandboxMode: "local",
      root: this.root,
      fileToolWritableRoots: [this.root],
      fileToolReadRoots: this.fileToolReadRoots(),
      shell,
      network: describeSandboxNetwork(this.network, this.egressProxy?.url()),
      ...(mount === undefined ? {} : { mountNamespace: mount.report, unixSockets: shell.active && blocksUnixSockets(this.policy, mount.tools !== undefined) ? "blocked" as const : "open" as const })
    });
  }

  /**
   * Linux, mount confinement on ({@link linuxMountGate}: protected or read-only paths set, or `confineShell` `auto`/`required`,
   * and anything but the exact value `"off"`): the mount namespace this sandbox's commands run in (protected paths read-only,
   * home credential stores and host sockets hidden), or why they cannot. Planned fresh each call (the paths are looked up now).
   * `undefined` when it is off or the host is not Linux. Fails closed: with no mount namespace the
   * command runs as before and the report says so.
   */
  private linuxMount(commandEnvironment?: NodeJS.ProcessEnv): { readonly report: SandboxMountNamespaceReport; readonly plan: LinuxMountPlan; readonly tools?: Required<LinuxMountTools> } | undefined {
    if (process.platform !== "linux") return undefined;
    const confineShell = ownField(this.policy, "confineShell");
    const hasProtectedPaths = [...(ownFieldOf(this.antiLeak, "forbiddenPaths") ?? []), ...(ownFieldOf(this.antiLeak, "readOnlyPaths") ?? [])].some((entry) => entry !== "");
    const gate = linuxMountGate(confineShell, hasProtectedPaths);
    if (!gate.active) return undefined;
    if (gate.unrecognised) warnUnrecognisedLinuxMountGate();
    const tryRealpath = (target: string): string | undefined => {
      try {
        return realpathSync(target);
      } catch {
        return undefined;
      }
    };
    const tmpRoot = tryRealpath("/tmp") ?? "/tmp";
    const isTmpRootPath = (candidate: string): boolean => {
      if (candidate.length === 0) return false;
      const normalized = path.resolve(candidate);
      if (normalized === "/tmp" || normalized === tmpRoot) return true;
      const resolved = tryRealpath(candidate);
      return resolved === "/tmp" || resolved === tmpRoot;
    };
    const isUnderTmpRoot = (candidate: string): boolean => {
      if (candidate.length === 0) return false;
      const resolved = tryRealpath(candidate);
      if (resolved !== undefined) {
        return resolved !== tmpRoot && resolved.startsWith(`${tmpRoot}/`);
      }
      const normalized = path.resolve(candidate);
      return normalized !== "/tmp" && normalized.startsWith("/tmp/");
    };
    const extraWritablePaths = ownField(this.policy, "extraWritablePaths") ?? [];
    const sharesHostTmp =
      this.tempDirectory.mode === "shared" ||
      extraWritablePaths.some((entry) => typeof entry === "string" && isTmpRootPath(entry));
    const policyTmpDir = ownFieldOf(ownField(this.policy, "env"), "TMPDIR");
    const tmpKeep: string[] = [];
    if (!sharesHostTmp) {
      if (this.currentTempDirectory !== undefined) tmpKeep.push(this.currentTempDirectory);
      if (typeof policyTmpDir === "string" && isUnderTmpRoot(policyTmpDir)) tmpKeep.push(policyTmpDir);
      for (const entry of extraWritablePaths) {
        if (typeof entry === "string" && isUnderTmpRoot(entry)) tmpKeep.push(entry);
      }
    }
    const plan = planLinuxMountConfinement({
      root: this.root,
      // Without the id-map helpers a risky group refuses the command under "required" and runs it watched otherwise
      // (the default with protected paths, "auto", and an unrecognised value all run it watched).
      ...(confineShell === "required" || confineShell === "auto" ? { confineShell } : {}),
      ...(ownFieldOf(this.antiLeak, "forbiddenPaths") !== undefined ? { protectedPaths: ownFieldOf(this.antiLeak, "forbiddenPaths")! } : {}),
      ...(ownFieldOf(this.antiLeak, "readOnlyPaths") !== undefined ? { readOnlyPaths: ownFieldOf(this.antiLeak, "readOnlyPaths")! } : {}),
      hideHomeSecrets: true,
      hostSocketPaths: LINUX_MOUNT_HOST_SOCKET_PATHS,
      // Isolate /tmp behind a private tmpfs whenever the sandbox uses a private temp dir and
      // extraWritablePaths does not name /tmp itself. Operator-configured paths under /tmp
      // (policy.env.TMPDIR and extraWritablePaths entries) are kept and re-censused for sockets;
      // per-command env overrides are never added to tmpKeep.
      ...(!sharesHostTmp
        ? {
            isolateTmp: true,
            tmpKeep,
            socketCensusRoots: LINUX_MOUNT_ISOLATED_SOCKET_CENSUS_ROOTS
          }
        : {
            socketCensusRoots: LINUX_MOUNT_SOCKET_CENSUS_ROOTS
          }),
      // Resolved now, at spawn, from the host's environment and the command's own.
      runtimeSockets: { environments: commandEnvironment === undefined ? [process.env] : [process.env, commandEnvironment], ...(process.getuid === undefined ? {} : { uid: process.getuid() }) },
      // The caller's groups, and whether newuidmap/newgidmap can make a namespace whose command drops them.
      groupIsolation: probeLinuxGroupIsolation()
    });
    const probe = probeLinuxMountConfinement();
    const lists = {
      readOnlyPaths: plan.readOnly, hiddenPaths: plan.hidden, skipped: plan.skipped,
      socketMechanisms: Object.entries(plan.socketMechanisms ?? {}).map(([socket, mechanism]) => ({ path: socket, mechanism })),
      ...(plan.groupIsolation === undefined ? {} : { groupIsolation: plan.groupIsolation })
    };
    if (!probe.ok) return { plan, report: { enforced: false, ...lists, reason: probe.reason } };
    return { plan, tools: probe, report: { enforced: true, ...lists } };
  }

  /**
   * Roots the file tools may READ from. Overridable by subclasses that legitimately widen the read
   * surface (e.g. operator-added read dirs) so the published report keeps matching enforcement.
   */
  protected fileToolReadRoots(): readonly string[] {
    return [this.root];
  }
  /** Whether a command line that could not be checked to its end may start (`starting`, asked once by each `run`) or may be put to a person (`inspectCommand`). No, unless a subclass that asks a person says otherwise. */ protected mayStartUncheckedLine(_starting: boolean): boolean { return false; }
  /**
   * The temp directory commands get now (`tempDirectory`): its path once a command has needed it, a
   * creation failure, why a command got the host's variables (`withheld`), directories `dispose()`
   * could not delete, and the limits, stated: a command that names `/tmp` itself still shares it.
   */
  describeTempDirectory(): SandboxTempDirectoryReport {
    return this.tempDirectory.describe();
  }

  /**
   * Deletes this sandbox's private temp directory. Never throws: a directory it cannot delete is listed
   * in `describeTempDirectory().leftovers`, and the next call tries again, as does process exit. The
   * sandbox stays usable, and its next command gets a new directory. A command still running loses its
   * temp directory, so dispose a sandbox after its commands have finished. Without a call, the
   * directory lasts until the process exits.
   */
  async dispose(): Promise<void> {
    await reapLocalSandboxCommandGroups(this); await this.tempDirectory.release();
    this.currentTempDirectory = undefined;
    // The `egress` proxy closes too; the next command starts it again.
    await this.egressProxy?.close();
  }

  /**
   * A denylisted program this sandbox ASKS about instead of refusing: on `confinedDeletePrograms` AND
   * shell confinement is active. Everything else on the denylist is refused exactly as before.
   */
  private asksInsteadOfRefusing(program: string): boolean {
    return this.shellConfinement.active
      && (ownField(this.policy, "confinedDeletePrograms") ?? []).some((rule) => commandRuleMatches(rule, program));
  }

  /**
   * Runs one command in the root (or `cwd` inside it) after every policy check. The timeout is the
   * smaller of the command's own and the policy's `timeoutMs`, else 30 seconds (0 means none). Only
   * `PATH`, `HOME`, the temp variables, `env` and `secretEnv` reach it unless `inheritEnv` is `true`.
   * The temp variables name the sandbox's own temp directory unless `tempDirectory` is `"shared"`.
   * Under active shell confinement a command with that directory also gets `npm_config_cache`
   * (`<temp directory>/npm-cache`), unless its environment names it or a writable root covers `$HOME/.npm`,
   * and then `npm_config_update_notifier=false`, unless its environment names that variable.
   */
  async run(command: SandboxRunCommand): Promise<SandboxCommandResult> {
    const original = command;
    command = ownRunCommand(original);
    withSpawnObserverOf(original, command);
    const { cwd, env, shell, proxyPort, unfinished } = await this.preflightCommand(command, true); if (unfinished !== undefined && !this.mayStartUncheckedLine(true)) throw new Error(unfinished);
    const timeoutMs = effectiveSandboxTimeout(command.timeoutMs, ownField(this.policy, "timeoutMs"), 30_000), commandLine = [command.command, ...(command.args ?? [])].join(" ");
    const maxOutputBytes = effectiveSandboxMaxOutputBytes(command.maxOutputBytes, ownField(this.policy, "maxOutputBytes"));
    const outputEncoding = effectiveSandboxOutputEncoding(command.outputEncoding, ownField(this.policy, "outputEncoding"));
    // Where no kernel rule holds the read-only paths, they are copied first and put back after the command, once
    // everything it started has ended (`commandToken`).
    const protectedPathSnapshot = await this.snapshotAntiLeakProtectedPaths(readOnlyPathsNeedCopy(shell, ownField(this.policy, "confineShell"), this.root, ownFieldOf(this.antiLeak, "readOnlyPaths")));
    const commandToken = protectedPathSnapshot.some((entry) => entry.copy !== undefined) ? newSandboxCommandToken() : undefined;
    // Wrapped AFTER every policy check, so the denylist/allowlist/approval gates still grade the command the caller actually asked for.
    const confined = withSandboxCommandReaper(this.confineCommand(shell, proxyPort, command.command, command.args ?? [], env), commandToken);
    // `exposed-groups`: watched from before the spawn until the command has ended; a watch that cannot be set up refuses it.
    let watchdog: LinuxMountSocketWatchdog | undefined;
    try {
      watchdog = confined.watchSockets === undefined ? undefined : watchLinuxMountExposedSockets(confined.watchSockets);
    } catch (error) {
      await this.assertAntiLeakProtectedPathsUnchanged(protectedPathSnapshot, commandLine, undefined);
      throw error;
    }
    let result: SandboxCommandResult;
    try {
      result = await runSpawnedCommand(ownCopy<SpawnOptions>({
        command: confined.command,
        args: [...confined.args],
        cwd,
        timeoutMs,
        maxOutputBytes,
        outputEncoding,
        onSpawn: (pid: number, child: ChildProcess) => { notifySandboxSpawn(command, { pid }); child.once("exit", () => notifySandboxSpawn(command, { exited: true })); },
        // A wrapped Linux command starts without the variables that run code before a program starts (see `linuxWrapped`).
        env: ownCopy({ ...(ownField(confined, "env") ?? env), [SANDBOX_REAP_TOKEN_ENV]: getSandboxReapToken(this), ...(commandToken === undefined ? {} : { [SANDBOX_COMMAND_TOKEN_ENV]: commandToken }) }),
        // A Linux network namespace holds nothing past the command; the bridge's channel is this command's alone. Nor do restored read-only paths.
        ...(this.network.mechanism === "linux-network-namespace" || commandToken !== undefined ? { reapGroup: true } : {}), ...sandboxCommandSupervision(confined, commandToken), onSpawned: (pid: number) => trackLocalSandboxCommandGroup(this, pid, command.command, commandLine),
        ...(this.network.egressBridge !== undefined && this.egressProxy !== undefined ? { channel: (stream: Duplex) => this.egressProxy?.serveChannel(stream) } : {}),
        ...(command.stdin !== undefined ? { stdin: command.stdin } : {}),
        ...(command.signal !== undefined ? { signal: command.signal } : {}),
        ...(command.onStdoutChunk !== undefined ? { onStdoutChunk: command.onStdoutChunk } : {}),
        ...(command.onStderrChunk !== undefined ? { onStderrChunk: command.onStderrChunk } : {}),
        ...(watchdog !== undefined ? { watchdog } : {})
      }));
    } catch (error) {
      watchdog?.close();
      await this.assertAntiLeakProtectedPathsUnchanged(protectedPathSnapshot, commandLine, undefined, commandToken);
      throw error;
    }
    watchdog?.close();
    await this.assertAntiLeakProtectedPathsUnchanged(protectedPathSnapshot, commandLine, result, commandToken);
    return confined.unixSocketsBlocked === true ? withUnixSocketsBlockedNote(result) : result;
  }

  /**
   * What `run(command)` would do, without spawning: the refusal it would throw, verbatim, or — for a
   * command it would start — what the shell-line guard could not resolve statically. The same
   * {@link preflightCommand} both paths call, so an approval gate that asks this first can never
   * disagree with the sandbox. Violations found here are not reported to `onViolation`: nothing ran.
   */
  async inspectCommand(command: SandboxRunCommand): Promise<SandboxCommandInspection> {
    try {
      const { unresolved, requiresApproval, unfinished } = await this.preflightCommand(ownRunCommand(command), false); if (unfinished !== undefined && !this.mayStartUncheckedLine(false)) throw new Error(unfinished);
      return { unresolved: unfinished === undefined ? unresolved : [{ factor: "line_not_fully_checked", detail: unfinished }, ...unresolved], ...(requiresApproval !== undefined ? { requiresApproval } : {}) };
    } catch (error) {
      return { refusal: error instanceof Error ? error.message : String(error), unresolved: [] };
    }
  }

  /**
   * Every check `run` makes before it spawns, in order; throws the refusal. `notify` is false only
   * for {@link inspectCommand}. The shell-line guard sees the exact argv, working directory and
   * environment the child will get, so `bash -lc 'echo x && rm f'` is judged by the `rm`, not the
   * `bash`.
   */
  private async preflightCommand(
    command: SandboxRunCommand,
    notify: boolean
  ): Promise<{
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly unresolved: readonly SandboxCommandUnresolved[];
    readonly shell: SandboxShellConfinement;
    readonly proxyPort?: number;
    readonly requiresApproval?: string; readonly unfinished?: string;
  }> {
    const pathDirectories = this.allowlistPathDirectories(command);
    assertSandboxCommandAllowed(this.policy, command.command, (program) => this.asksInsteadOfRefusing(program), pathDirectories);
    const lineGrade = await this.assertCommandApprovalAllowed(command, notify);
    // Fail closed before anything is spawned: `required` means "confine or do not run" (on Linux, Landlock and the mount namespace).
    const unconfined = this.shellConfinement.requested !== "required" ? undefined
      : this.shellConfinement.active ? requiredLinuxMountRefusal(this.shellConfinement) : sandboxShellConfinementUnavailableError(this.shellConfinement);
    if (unconfined !== undefined) throw unconfined;
    // The same for the network: `none` or `egress` never runs with the network on a host that cannot hold it.
    if (this.network.enforcement === "refused") {
      throw sandboxNetworkRefusedError(this.network);
    }
    const cwd = this.resolveInsideRoot(command.cwd ?? ".");
    await this.assertCanonicalPathInsideRoot(command.cwd ?? ".", cwd, true).catch((error: unknown) => throwClosedFolder(error, cwd));
    const env = buildSandboxEnvironment(this.policy, command.env, {
      defaultInheritEnv: false,
      includeMinimalEnv: true
    });
    // Under an allowlist the run's PATH is the one the guard resolved program names against.
    if (pathDirectories !== undefined) env["PATH"] = pathDirectories.join(path.delimiter);
    // Before the guard reads `env`, so a `$TMPDIR` in the line expands to what the child will get.
    const directory = await this.tempDirectory.applyTo(env, this.explicitEnvironmentNames(command));
    const shell = this.shellConfinementFor(directory);
    // A confined command cannot create `$HOME/.npm`, so npm's cache goes in the private temp directory.
    if (shell.active && directory !== undefined) applySandboxNpmCache(env, { tempDirectory: directory, writableRoots: shell.writableRoots });
    this.currentTempDirectory = directory;
    const proxyPort = await this.applyEgressProxy(env);
    const programs: (readonly (string | undefined)[])[] = [];
    const verdict = await this.guardCommandLine(command, cwd, env, (words) => programs.push(words), pathDirectories);
    if (verdict?.denied !== undefined) {
      const via = verdict.denied.via !== undefined ? ` (${verdict.denied.via})` : "";
      throw new Error(`Sandbox command is denied by policy: ${verdict.denied.program}${via}`);
    }
    const programApproval = await this.assertProgramApprovalRules(programs, notify, lineGrade, { command, cwd });
    // The literal token/path scan keeps its own (earlier) verdicts and messages; the guard's
    // expansion-aware verdict covers what that raw-text scan cannot see.
    await this.assertCommandAntiLeakAllowed(command, cwd, notify, verdict);
    if (verdict?.protectedPath !== undefined) {
      this.raiseAntiLeakViolation({
        operation: "exec",
        rule: "forbidden-path",
        requested: [command.command, ...(command.args ?? [])].join(" "),
        matched: verdict.protectedPath.matched,
        message: protectedPathRefusal(verdict.protectedPath.matched, verdict.protectedPath.inWord, verdict.instead)
      }, notify);
    }
    await this.assertPathAntiLeakAllowed("exec", command.cwd ?? ".", cwd, notify);
    await programApproval?.stillApproved?.(); // an approval from the run's gate ends with the gate and covers only the cwd and env it was asked about
    return { cwd, env, unresolved: verdict?.unresolved ?? [], ...(verdict?.unfinished !== undefined ? { unfinished: verdict.unfinished } : {}), shell, ...(proxyPort !== undefined ? { proxyPort } : {}), ...(programApproval?.requiresApproval !== undefined ? { requiresApproval: programApproval.requiresApproval } : {}) };
  }

  /**
   * For `network: "egress"`: starts this sandbox's proxy (once), points every proxy variable at it and
   * removes `NO_PROXY`, and returns its port for the kernel rule. Nothing for any other network.
   */
  private async applyEgressProxy(env: NodeJS.ProcessEnv): Promise<number | undefined> {
    if (this.network.requested !== "egress" || this.network.enforcement !== "enforced") return undefined;
    this.egressProxy ??= new SandboxEgressProxy(parseSandboxEgressAllowlist(this.network.egressAllowlist ?? []), ownField(this.policy, "egressAllowedPorts") !== undefined ? { allowedPorts: ownField(this.policy, "egressAllowedPorts")! } : {});
    // Linux: no listener on the host at all. The bridge in the command's own namespace reaches the proxy over a descriptor
    // `run` hands that command alone (`serveChannel`), so nothing else can name the proxy.
    const port = this.network.egressBridge === undefined ? await this.egressProxy.start() : undefined;
    for (const name of EGRESS_PROXY_BYPASS_VARIABLES) delete env[name];
    Object.assign(env, egressProxyEnvironment(`http://127.0.0.1:${port ?? this.network.egressBridge!.port}`));
    return port;
  }

  /**
   * The command as it is spawned: under one seatbelt profile holding the shell rules and the network
   * rules (macOS), or in a new network namespace (Linux), or unchanged when nothing is enforced. The
   * seatbelt driver as the command is wrapped too, unless it already carries exactly this profile and
   * no network rule applies: a profile of its own never replaces this one, and a nested one fails closed.
   */
  private confineCommand(
    shell: SandboxShellConfinement,
    proxyPort: number | undefined,
    command: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv
  ): { readonly command: string; readonly args: readonly string[]; readonly env?: NodeJS.ProcessEnv; readonly watchSockets?: readonly string[]; readonly unixSocketsBlocked?: boolean } {
    const networkRules = seatbeltNetworkRules(this.network, proxyPort);
    if (shell.active && shell.mechanism === "macos-seatbelt") {
      if (networkRules.length === 0) return applySandboxShellConfinement(shell, command, args);
      return { command: MACOS_SEATBELT_EXECUTABLE, args: ["-p", `${shell.profile!}\n${networkRules.join("\n")}`, command, ...args] };
    }
    if (networkRules.length > 0) {
      return { command: MACOS_SEATBELT_EXECUTABLE, args: ["-p", seatbeltNetworkOnlyProfile(this.network, proxyPort), command, ...args] };
    }
    const landlockWrite = shell.active && shell.mechanism === "linux-landlock";
    const landlockNet = this.network.mechanism === "linux-landlock" && this.network.enforcement === "enforced";
    const namespace = this.network.namespaceCommand, bridge = this.network.egressBridge;
    const mount = this.linuxMount(env);
    const mountPlan = mount?.tools !== undefined && (mount.plan.readOnly.length > 0 || mount.plan.hidden.length > 0 || mount.plan.tmpIsolation !== undefined) ? { plan: mount.plan, tools: mount.tools } : undefined;
    const unixSocketsBlocked = landlockWrite && mountPlan === undefined && blocksUnixSockets(this.policy, mount?.tools !== undefined); const targetCmd = (landlockWrite || landlockNet)
      ? buildLinuxLandlockCommand({
          ...(landlockWrite ? { writableRoots: shell.writableRoots } : {}),
          networkMode: landlockNet ? (this.network.requested === "egress" ? "egress" : "none") : "full",
          ...(landlockNet && proxyPort !== undefined ? { egressProxyPort: proxyPort } : {}),
          // No mount namespace hides the host's Unix sockets (a user service manager, a container daemon): see `blocksUnixSockets`.
          command, args, ...(unixSocketsBlocked ? { denyUnixSockets: true } : {})
        })
      : { command, args };
    if (mount?.tools !== undefined && mount.plan.refusal !== undefined) throw new Error(mount.plan.refusal); if (mount?.tools !== undefined && mount.plan.socketCensusComplete === false) throw new Error(linuxSocketCensusRefusal(mount.plan.skipped));
    if (this.network.mechanism === "linux-network-namespace" && namespace !== undefined) {
      // Nothing but the network namespace to add: exactly the plain namespace command (network `none`, or `egress` never gets here).
      if (bridge === undefined && mountPlan === undefined) return { command: namespace.executable, args: [...namespace.args, targetCmd.command, ...targetCmd.args] };
      if (mountPlan?.plan.groupIsolation === "refused-groups") throw new Error(mountPlan.plan.groupRefusal ?? LINUX_MOUNT_GROUP_REFUSAL);
      return { ...this.linuxWrapped(namespace, mountPlan, bridge, targetCmd.command, targetCmd.args, env), ...groupExposureWatch(mountPlan?.plan) };
    }
    if (mountPlan !== undefined) {
      // No network namespace (network "full"): the command shares the host's abstract Unix sockets, which no mount hides.
      const refusal = hostLinuxAbstractRuntimeSocketRefusal();
      if (refusal !== undefined) throw new Error(refusal);
      // Without the id-map helpers a group of the caller that can write a host socket keeps it reachable once the host re-creates it.
      if (mountPlan.plan.groupIsolation === "refused-groups") throw new Error(mountPlan.plan.groupRefusal ?? LINUX_MOUNT_GROUP_REFUSAL);
      return { ...this.linuxWrapped(undefined, mountPlan, undefined, targetCmd.command, targetCmd.args, env), ...groupExposureWatch(mountPlan?.plan) };
    }
    if (landlockWrite || landlockNet) {
      return unixSocketsBlocked ? { ...targetCmd, unixSocketsBlocked } : targetCmd;
    }
    return applySandboxShellConfinement(shell, command, args);
  }

  /**
   * One wrapper for every Linux command that needs more than the plain network namespace: it makes the mounts, brings the loopback up
   * under exactly CAP_NET_ADMIN (`egress`), drops every capability and sets no-new-privs, then runs the bridge (which runs the command)
   * or the command. Everything that holds a capability before that (`unshare`, `sh`, `mount`, `setpriv`, `ip`) starts with a FIXED
   * minimal environment (PATH of system directories, `LANG=C`: an allowlist, not a scrub of known names); the command gets its own
   * back from a `sh` that runs after the capability drop (and, under the bridge, after fd 3 is closed).
   */
  private linuxWrapped(
    namespace: { readonly executable: string; readonly args: readonly string[] } | undefined,
    mountPlan: { readonly plan: LinuxMountPlan; readonly tools: Required<LinuxMountTools> } | undefined,
    bridge: { readonly ip: string; readonly setpriv: string; readonly port: number } | undefined,
    command: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv
  ): { readonly command: string; readonly args: readonly string[]; readonly env: NodeJS.ProcessEnv } {
    const sandboxEgressBridgeCurrentNode = process.execPath;
    const inner = bridge !== undefined
      ? { command: sandboxEgressBridgeCurrentNode, args: ["-e", LINUX_EGRESS_BRIDGE_SOURCE, "--", String(bridge.port), bridge.setpriv, command, ...args] }
      : { command: "/bin/sh", args: ["-c", LINUX_COMMAND_ENV_RESTORE_SCRIPT, "sh", command, ...args] };
    const plan = mountPlan?.plan ?? { readOnly: [], hidden: [], skipped: [] };
    const tools = mountPlan?.tools ?? { mount: "", setpriv: bridge!.setpriv, shell: "/bin/sh" };
    const wrapped = linuxMountCommand(namespace, plan, tools, inner.command, inner.args, bridge === undefined ? {} : { loopbackIp: bridge.ip });
    // The wrapper's whole environment is the fixed minimal one plus the carrier of the command's own (`linuxWrapperEnvironment`).
    return { ...wrapped, env: linuxWrapperEnvironment(env) };
  }

  /**
   * The variables the caller set on purpose: the policy's `env`, the `secretEnv` names the host sets
   * (only those are copied), and the command's own `env`. The private temp directory never replaces them.
   */
  private explicitEnvironmentNames(command: SandboxRunCommand): string[] {
    return [
      ...Object.keys(ownField(this.policy, "env") ?? {}),
      ...(ownField(this.policy, "secretEnv") ?? []).filter((name) => hostVariable(name) !== undefined),
      ...Object.keys(command.env ?? {})
    ];
  }

  /**
   * Under a `commandAllowlist`, the directories a program name is resolved against, which become the run's
   * PATH (`undefined` with no allowlist: the host PATH is untouched). The policy's own `env.PATH` when it
   * has one (then every entry must be absolute); else the host PATH's absolute entries outside the root.
   */
  private allowlistPathDirectories(command: SandboxRunCommand): readonly string[] | undefined {
    if ((ownField(this.policy, "commandAllowlist") ?? []).length === 0) return undefined;
    const policyPath = ownField(this.policy, "env")?.["PATH"];
    if (policyPath !== undefined) {
      const parsed = policyPathDirectories(policyPath, path);
      if ("refusal" in parsed) throw new Error(`Sandbox command is not in commandAllowlist: ${parsed.refusal}`);
      return parsed.directories;
    }
    return pinnedPathDirectories(hostVariable("PATH"), path.resolve(ownField(this.policy, "root") ?? "."));
  }

  /**
   * The shell-line guard (`shell-line-guard.ts`): every program a command starts — each simple
   * command of a `bash -c` line, and through wrappers such as `env`/`xargs`/`find -exec` — against
   * the denylist and the allowlist, and every word and redirect target, after expansion, against the
   * protected paths. Throws the allowlist refusal. Skipped (undefined) for a sandbox that has neither
   * a denylist, an allowlist, protected paths nor `commandApproval`.
   */
  private async guardCommandLine(
    command: SandboxRunCommand,
    cwd: string,
    env: NodeJS.ProcessEnv,
    onProgram: (words: readonly (string | undefined)[]) => void,
    pathDirectories: readonly string[] | undefined
  ): Promise<ShellLineVerdict | undefined> {
    const denylist = ownField(this.policy, "commandDenylist") ?? [];
    const allowlist = ownField(this.policy, "commandAllowlist") ?? [];
    const trustedCommandLines = ownField(this.policy, "trustedCommandLines") ?? [];
    const forbidden = ownFieldOf(this.antiLeak, "forbiddenPaths") ?? [];
    if (denylist.length === 0 && allowlist.length === 0 && forbidden.length === 0 && this.commandApproval === undefined && forbiddenNamesOf(this.antiLeak).length === 0) {
      return undefined;
    }
    const programs: AllowlistProgram[] = [];
    const asked: string[] = [];
    const constructs: string[] = [];
    // Always computed fresh, including for the `run` right after an `inspectCommand` of the same spawn:
    // the verdict depends on the filesystem (glob matches, realpaths), so a reused one could judge a
    // file or symlink created in between by a stale answer. The second walk is cheap.
    const verdict = await this.computeGuardVerdict(command, cwd, env, denylist, forbidden, (words, wrapped) => {
      programs.push({ words, wrapped });
      onProgram(words);
    }, (program) => asked.push(program), (detail) => constructs.push(detail));
    // A denied program keeps its own refusal; the walk stopped there, so the program list is partial.
    if (verdict.denied === undefined && DOCKER_CLI_RUNNER_SANDBOXES.has(this)) {
      // DockerSandbox's own docker CLI argv: the agent's command inside it was judged before it was wrapped.
      assertRunnerProgramsAllowlisted(allowlist, programs, asked, pathDirectories ?? DEFAULT_PINNED_PATH);
    } else if (verdict.denied === undefined) {
      assertEveryProgramAllowlisted({
        allowlist,
        argv: [command.command, ...(ownField(command, "args") ?? [])],
        env,
        callEnv: ownField(command, "env"),
        policyEnv: ownField(this.policy, "env"),
        programs,
        asked,
        constructs,
        pathDirectories: pathDirectories ?? DEFAULT_PINNED_PATH,
        expectedPath: pathDirectories?.join(path.delimiter),
        trustedCommandLines
      }, dockerCliSandboxExecutables.get(this));
    }
    // Walked only to list the programs for `commandApproval`: report nothing else, as before.
    return denylist.length === 0 && forbidden.length === 0 && forbiddenNamesOf(this.antiLeak).length === 0 ? { ...verdict, unresolved: [], unfinished: undefined } : verdict;
  }

  /**
   * `commandApproval` deny and require-approval rules, against every program the line starts (the
   * whole line was graded first): `sh -c 'git push'` meets a `git push` rule, and so does
   * `env git push`. A word built at run time reads `<unknown>`, so a rule naming it cannot be met by
   * accident. A deny refuses. A require-approval rule goes to `commandApprover`, unless the approver
   * already approved the whole line (without one it refuses, or asks the run's gate once for the line when the policy opted in with `ask: "approveTool"`). `ask` is false only for
   * {@link inspectCommand}, which reports such a line as runnable. The approver gets the whole line and the program.
   */
  private async assertProgramApprovalRules(
    programs: readonly (readonly (string | undefined)[])[],
    ask: boolean,
    lineGrade: { readonly line: string; readonly approved: boolean; readonly pending?: OmegaWorkerCommandApproval } | undefined,
    where: { readonly command: SandboxRunCommand; readonly cwd: string }
  ): Promise<{ readonly stillApproved?: () => Promise<void>; readonly requiresApproval?: string } | undefined> {
    if (this.commandApproval === undefined || lineGrade === undefined) {
      return undefined;
    }
    let held: OmegaWorkerCommandApproval | undefined, heldLine = "";
    const heldAll: { approval: OmegaWorkerCommandApproval; program: string }[] = [], policy = this.commandApproval, budget = new ShellReadBudget(lineGrade.line.length); // one reading budget for every program
    for (const words of programs) {
      if (words === UNFOLLOWED_PROGRAMS) budget.exhaust(); // the walk could not list them all: nothing more is graded as read
      const line = words.map((word) => word ?? "<unknown>").join(" ");
      const approval = withinShellReadBudget(budget, () => gradeSandboxCommandApproval({ command: line, policy }));
      const kind = approval.matchedRule?.kind ?? (approval.riskFactors.includes(TOO_LARGE_TO_GRADE) ? (approval.decision === "denied" ? "deny" : "require_approval") : undefined);
      if (kind === "deny") {
        held = approval; heldLine = line;
        break;
      }
      if (kind === "require_approval") heldAll.push({ approval, program: line });
      if (kind === "require_approval" && held === undefined) {
        held = approval; heldLine = line;
      }
    }
    const stdin = ownField(where.command, "stdin");
    const own = ownField(this.policy, "commandApprover"), linePending = lineGrade.pending ?? (ask ? undefined : requiresApprovalLine(lineGrade.line, this.commandApproval, stdin)); // inspectCommand grades the line without asking
    if (own === undefined && held?.decision !== "denied" && commandApprovalOptsIn(this.policy) && (linePending !== undefined || heldAll.length > 0)) {
      // The opt-in alone picks this branch, not whether the gate is open now (it closes when the tool call ends): then `gate === undefined` refuses. Asks the gate once for the line and every held program.
      const items = [...(linePending !== undefined ? [{ approval: linePending }] : []), ...heldAll];
      const gate = sandboxCommandApprovalGate();
      const merged = mergeCommandApprovals(items);
      if (!ask) return { requiresApproval: `The run's approval gate asks about this command first (risk ${merged.riskLevel}): ${merged.reasons.join("; ")}` };
      const refuse = (outcome: string): Error =>
        new Error(`Sandbox command-approval ${outcome} (risk ${merged.riskLevel}): ${lineGrade.line} — ${merged.reasons.join("; ")}`);
      if (gate === undefined) throw refuse("requires_approval");
      const binding = await commandBinding({ cwd: where.cwd, envNames: commandEnvNames(where.command), ...(stdin !== undefined ? { stdin } : {}) });
      const context: SandboxCommandGateContext = { command: lineGrade.line, programs: heldAll.map((entry) => entry.program), cwd: where.cwd, envNames: binding.envNames, ...(stdin !== undefined ? { stdin } : {}) };
      if ((await gate(merged, context)) !== true) throw refuse("requires_approval, not approved");
      // Between the yes and the spawn: the gate must still be open and the command must still be what was asked about.
      return { stillApproved: async () => {
        if (sandboxCommandApprovalGate() === undefined) throw refuse("requires_approval, not approved (the approval ended before the command ran)");
        const currentStdin = ownField(where.command, "stdin");
        if ((await commandBinding({ cwd: where.cwd, envNames: commandEnvNames(where.command), ...(currentStdin !== undefined ? { stdin: currentStdin } : {}) })).fingerprint !== binding.fingerprint) {
          throw refuse("requires_approval, not approved (the working directory, environment, or stdin changed after approval)");
        }
      } };
    }
    if (held === undefined) {
      return undefined;
    }
    const refuse = (outcome: string): Error =>
      new Error(`Sandbox command-approval ${outcome} (risk ${held.riskLevel}): ${held.command} — ${held.reasons.join("; ")}`);
    if (held.decision === "denied" || own === undefined) {
      throw refuse(held.decision);
    }
    if (lineGrade.approved || !ask) {
      return undefined;
    }
    if ((await Reflect.apply(own, this.policy, [held, ownCopy<OmegaWorkerCommandApproverContext>({ command: lineGrade.line, program: heldLine })])) !== true) {
      throw refuse("requires_approval, not approved");
    }
    return undefined;
  }

  private async computeGuardVerdict(
    command: SandboxRunCommand,
    cwd: string,
    env: NodeJS.ProcessEnv,
    denylist: readonly string[],
    forbidden: readonly string[],
    onProgram: (words: readonly (string | undefined)[], wrapped: boolean) => void,
    onAsked: (program: string) => void,
    onUnresolvableConstruct: (detail: string) => void
  ): Promise<ShellLineVerdict> {
    const protectedTargets: { path: string; matched: string }[] = [];
    for (const entry of forbidden) {
      if (!entry) continue;
      const absolute = path.resolve(this.root, entry);
      const matched = relativeToRoot(this.root, absolute);
      const real = await realpathIfExists(absolute);
      if (real === undefined) continue;
      protectedTargets.push({ path: absolute, matched });
      if (real !== absolute) protectedTargets.push({ path: real, matched });
    }
    const stdin = ownField(command, "stdin");
    return guardShellCommandReading([command.command, ...(command.args ?? [])], ownCopy<ShellLineGuardPolicy>({
      root: this.root,
      cwd,
      env,
      denylist,
      deniedProgram: (program) => denylist.some((rule) => commandRuleMatches(rule, program)),
      askProgram: (program) => {
        const asks = this.asksInsteadOfRefusing(program);
        if (asks) onAsked(program);
        return asks;
      },
      onProgram,
      onUnresolvableConstruct,
      ...(command.signal !== undefined ? { signal: command.signal } : {}),
      ...(stdin !== undefined ? { stdin } : {}),
      ...(forbidden.length > 0 || forbiddenNamesOf(this.antiLeak).length > 0
        ? {
            protectedTargets,
            protectedPaths: listedPaths(this.root, forbidden),
            protectedNames: [...forbiddenNamesInCommands(forbiddenNamesOf(this.antiLeak)), ...forbidden],
            ...(protectsGitRepository(this.root, forbidden) ? { protectedGitDirectory: path.join(this.root, ".git") } : {})
          }
        : {})
    }), ({ realPath }) => (forbidden.length > 0 || forbiddenNamesOf(this.antiLeak).length > 0 ? { protectedPathOf: commandPathMatcher(this.root, forbidden, forbiddenNamesOf(this.antiLeak), realPath) } : {}));
  }

  /** Reads a UTF-8 file inside the root (or an allowed read-only root). Throws for a path outside allowed roots or one `antiLeak` forbids. */
  async readFile(filePath: string): Promise<string> {
    const { resolved, allowedRoot } = this.resolveReadablePath(filePath);
    await this.assertPathAntiLeakAllowed("read", filePath, resolved);
    await this.assertCanonicalPathInsideAllowedRoot(filePath, resolved, allowedRoot, true);
    return (await readFileInside(allowedRoot, resolved, { admit: this.admitAntiLeak("read") })).toString("utf8");
  }

  /**
   * Writes a UTF-8 file inside the root atomically, creating parent directories. Throws for a path
   * outside it, or one `antiLeak` forbids or makes read-only.
   */
  async writeFile(filePath: string, content: string): Promise<void> {
    const resolved = this.resolveInsideRoot(filePath);
    await this.assertPathAntiLeakAllowed("write", filePath, resolved);
    await this.assertCanonicalPathInsideRoot(filePath, resolved, false);
    await mkdirInside(this.root, path.dirname(resolved), { admit: this.admitAntiLeak("write") });
    await this.assertCanonicalPathInsideRoot(filePath, path.dirname(resolved), true);
    await this.writeFileAtomically(resolved, content);
  }

  /** Writes raw bytes inside the root atomically, under exactly the checks of {@link writeFile}. */
  async writeFileBytes(filePath: string, content: Uint8Array): Promise<void> {
    const resolved = this.resolveInsideRoot(filePath);
    await this.assertPathAntiLeakAllowed("write", filePath, resolved);
    await this.assertCanonicalPathInsideRoot(filePath, resolved, false);
    await mkdirInside(this.root, path.dirname(resolved), { admit: this.admitAntiLeak("write") });
    await this.assertCanonicalPathInsideRoot(filePath, path.dirname(resolved), true);
    await this.writeFileAtomically(resolved, content);
  }

  /**
   * Write through a sibling temp file and `rename`, so a crash, a full disk, or a killed process
   * leaves the ORIGINAL file intact instead of a truncated one. A destination that is a symlink to a
   * file inside the root keeps the link: its target is the file replaced. The parent directory is
   * pinned while the temp file is created and renamed, so a path swapped after the checks above
   * cannot redirect the write.
   */
  private async writeFileAtomically(resolved: string, content: string | Uint8Array): Promise<void> {
    await replaceFileInside(this.root, resolved, (handle) => handle.writeFile(content, typeof content === "string" ? "utf8" : undefined), {
      admit: this.admitAntiLeak("write")
    });
  }

  /**
   * The anti-leak guard again, on the real path a confined file operation found for what it opened: a
   * path swapped for a link after the first check is judged by where it leads now, and reported by that
   * real path. None without a policy.
   */
  private admitAntiLeak(operation: SandboxAntiLeakOperation, includeDescendants = false): Admit | undefined {
    if (!this.antiLeak) return undefined;
    return (real) => this.assertPathAntiLeakAllowed(operation, real, real, true, includeDescendants);
  }

  /** Lists the names in a directory inside the root. */
  async listFiles(dirPath: string): Promise<string[]> {
    const resolved = this.resolveInsideRoot(dirPath);
    await this.assertPathAntiLeakAllowed("list", dirPath, resolved);
    await this.assertCanonicalPathInsideRoot(dirPath, resolved, true);
    return readdir(resolved);
  }

  /** Names plus kind/size/mtime, so an agent stops spending a call per entry to learn what it is. */
  async listEntries(
    dirPath: string,
    options?: SandboxListEntriesOptions
  ): Promise<readonly SandboxDirectoryEntry[]> {
    const resolved = this.resolveInsideRoot(dirPath);
    await this.assertPathAntiLeakAllowed("list", dirPath, resolved);
    await this.assertCanonicalPathInsideRoot(dirPath, resolved, true);
    const dirents = await readdir(resolved, { withFileTypes: true });
    const entries: SandboxDirectoryEntry[] = dirents.map(sandboxDirectoryEntry);
    const metadataLimit = options?.maxFileMetadataEntries;
    if (metadataLimit !== undefined && (!Number.isSafeInteger(metadataLimit) || metadataLimit < 0)) {
      throw new Error("Sandbox listEntries maxFileMetadataEntries must be a non-negative safe integer.");
    }
    const metadataDeadlineAtMs = options?.metadataDeadlineAtMs;
    if (metadataDeadlineAtMs !== undefined && !Number.isFinite(metadataDeadlineAtMs)) {
      throw new Error("Sandbox listEntries metadataDeadlineAtMs must be finite.");
    }

    // A directory can contain hundreds of thousands of files. Promise.all over every stat creates
    // an avoidable syscall/promise fan-out before a caller can apply its own traversal limits.
    // Preserve the original result order and metadata contract, but select capped work in the same
    // lexical order used by recursive search and keep in-flight work fixed.
    const fileIndexes = entries
      .flatMap((entry, index) => entry.kind === "file" ? [index] : [])
      .sort((left, right) => entries[left]!.name.localeCompare(entries[right]!.name))
      .slice(0, metadataLimit ?? entries.length);
    let nextFile = 0;
    const workers = Array.from(
      { length: Math.min(LOCAL_SANDBOX_LIST_ENTRY_STAT_CONCURRENCY, fileIndexes.length) },
      async () => {
        for (;;) {
          if (metadataDeadlineAtMs !== undefined && Date.now() >= metadataDeadlineAtMs) return;
          const fileOffset = nextFile;
          nextFile += 1;
          const entryIndex = fileIndexes[fileOffset];
          if (entryIndex === undefined) return;
          const entry = entries[entryIndex];
          if (entry === undefined) return;
          try {
            const info = await stat(path.join(resolved, entry.name));
            entries[entryIndex] = {
              name: entry.name,
              kind: entry.kind,
              size: info.size,
              modifiedAt: info.mtime.toISOString()
            };
          } catch {
            // Preserve the prior best-effort contract when an entry races with listing.
          }
        }
      }
    );
    await Promise.all(workers);
    return entries;
  }

  /**
   * Lists up to `maxEntries` directory entries in name order, stopping at `deadlineAtMs` with a receipt
   * that says the listing is incomplete. Throws when `maxEntries` is not a positive integer.
   */
  async listEntriesBounded(
    dirPath: string,
    options: SandboxBoundedListEntriesOptions
  ): Promise<SandboxBoundedDirectoryListing> {
    if (!Number.isSafeInteger(options.maxEntries) || options.maxEntries <= 0) {
      throw new Error("Sandbox listEntriesBounded maxEntries must be a positive safe integer.");
    }
    if (options.deadlineAtMs !== undefined && !Number.isFinite(options.deadlineAtMs)) {
      throw new Error("Sandbox listEntriesBounded deadlineAtMs must be finite.");
    }
    const resolved = this.resolveInsideRoot(dirPath);
    await this.assertPathAntiLeakAllowed("list", dirPath, resolved);
    await this.assertCanonicalPathInsideRoot(dirPath, resolved, true);
    if (options.deadlineAtMs !== undefined && Date.now() >= options.deadlineAtMs) {
      return {
        entries: [],
        complete: false,
        truncated: true,
        enumeratedEntries: 0,
        stopReason: "deadline"
      };
    }

    const retained: SandboxDirectoryEntry[] = [];
    let enumeratedEntries = 0;
    let complete = true;
    const directory = await opendir(resolved);
    try {
      for await (const dirent of directory) {
        if (options.deadlineAtMs !== undefined && Date.now() >= options.deadlineAtMs) {
          complete = false;
          break;
        }
        enumeratedEntries += 1;
        retainLexicalFirst(retained, sandboxDirectoryEntry(dirent), options.maxEntries);
      }
    } finally {
      await directory.close().catch(() => undefined);
    }
    if (!complete) {
      return {
        entries: [],
        complete: false,
        truncated: true,
        enumeratedEntries,
        stopReason: "deadline"
      };
    }

    const entries = retained.sort(compareSandboxDirectoryEntries);
    const metadataLimit = options.maxFileMetadataEntries;
    if (metadataLimit !== undefined && (!Number.isSafeInteger(metadataLimit) || metadataLimit < 0)) {
      throw new Error("Sandbox listEntries maxFileMetadataEntries must be a non-negative safe integer.");
    }
    const metadataDeadlineAtMs = options.deadlineAtMs === undefined
      ? options.metadataDeadlineAtMs
      : options.metadataDeadlineAtMs === undefined
        ? options.deadlineAtMs
        : Math.min(options.deadlineAtMs, options.metadataDeadlineAtMs);
    if (metadataDeadlineAtMs !== undefined && !Number.isFinite(metadataDeadlineAtMs)) {
      throw new Error("Sandbox listEntries metadataDeadlineAtMs must be finite.");
    }
    const fileIndexes = entries
      .flatMap((entry, index) => entry.kind === "file" ? [index] : [])
      .slice(0, metadataLimit ?? entries.length);
    let nextFile = 0;
    const workers = Array.from(
      { length: Math.min(LOCAL_SANDBOX_LIST_ENTRY_STAT_CONCURRENCY, fileIndexes.length) },
      async () => {
        for (;;) {
          if (metadataDeadlineAtMs !== undefined && Date.now() >= metadataDeadlineAtMs) return;
          const entryIndex = fileIndexes[nextFile];
          nextFile += 1;
          if (entryIndex === undefined) return;
          const entry = entries[entryIndex];
          if (entry === undefined) return;
          try {
            const info = await stat(path.join(resolved, entry.name));
            entries[entryIndex] = {
              name: entry.name,
              kind: entry.kind,
              size: info.size,
              modifiedAt: info.mtime.toISOString()
            };
          } catch {
            // Metadata remains best-effort when an entry races with enumeration.
          }
        }
      }
    );
    await Promise.all(workers);
    const truncated = enumeratedEntries > options.maxEntries;
    return {
      entries,
      complete: true,
      truncated,
      totalEntries: enumeratedEntries,
      enumeratedEntries,
      ...(truncated ? { stopReason: "entry_limit" as const } : {})
    };
  }

  async suggestReadPaths(filePath: string): Promise<readonly string[]> {
    await this.assertPathAntiLeakAllowed("read", filePath, this.resolveInsideRoot(filePath));
    await this.assertCanonicalPathInsideRoot(filePath, this.resolveInsideRoot(filePath), false);
    const parent = path.dirname(filePath), deadlineAtMs = Date.now() + 100;
    const listing = await this.listEntriesBounded(parent, { maxEntries: 64, maxFileMetadataEntries: 0, deadlineAtMs });
    if (!listing.complete) return [];
    const wanted = path.basename(filePath).normalize("NFC");
    const suggestions: string[] = [];
    for (const entry of listing.entries) {
      if (Date.now() >= deadlineAtMs || suggestions.length === 3) break;
      if (entry.kind !== "file") continue;
      const name = entry.name.normalize("NFC");
      let i = 0;
      while (i < name.length && name[i] === wanted[i]) i++;
      if (!(name === wanted || (Math.abs(name.length - wanted.length) <= 1 &&
          (name.slice(i + 1) === wanted.slice(i + 1) || name.slice(i) === wanted.slice(i + 1) || name.slice(i + 1) === wanted.slice(i))))) continue;
      const candidate = path.join(parent, entry.name), target = this.resolveInsideRoot(candidate);
      try {
        await this.assertPathAntiLeakAllowed("read", candidate, target, false);
        await this.assertCanonicalPathInsideRoot(candidate, target, true);
        await access(target, fsConstants.R_OK);
        suggestions.push(candidate);
      } catch { /* Denied or vanished candidates disclose no names. */ }
    }
    return Date.now() < deadlineAtMs ? suggestions : [];
  }

  /** Raw bytes under the same read governance as {@link readFile}, optionally bounded at I/O. */
  async readFileBytes(filePath: string, maxBytes?: number): Promise<Uint8Array> {
    const { resolved, allowedRoot } = this.resolveReadablePath(filePath);
    await this.assertPathAntiLeakAllowed("read", filePath, resolved);
    await this.assertCanonicalPathInsideAllowedRoot(filePath, resolved, allowedRoot, true);
    if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 1)) {
      throw new Error(`Sandbox byte-read maxBytes must be a positive safe integer; received ${maxBytes}.`);
    }
    return readFileInside(allowedRoot, resolved, { maxBytes, admit: this.admitAntiLeak("read") });
  }

  /** Canonical identity, used to serialize concurrent mutations of one underlying file. */
  async realPath(filePath: string): Promise<string> {
    const resolved = this.resolveInsideRoot(filePath);
    await this.assertCanonicalPathInsideRoot(filePath, resolved, true);
    return realpath(resolved);
  }

  /** Rename/move inside the root. BOTH endpoints are confined and anti-leak checked as writes. */
  async moveFile(from: string, to: string, options: SandboxMoveOptions = {}): Promise<void> {
    const source = await this.resolveMutablePair(from, to, options);
    await renameInside(this.root, source.from, source.to, this.admitAntiLeak("write", true));
  }

  /** Copy inside the root, byte-preserving. Same governance as {@link moveFile}. */
  async copyFile(from: string, to: string, options: SandboxMoveOptions = {}): Promise<void> {
    const resolved = await this.resolveMutablePair(from, to, options);
    const info = await lstat(resolved.from);
    if (info.isDirectory()) {
      throw new Error(`Sandbox copy source is a directory: ${from}`);
    }
    await copyFileInside(this.root, resolved.from, resolved.to, this.admitAntiLeak("write", true));
  }

  private async resolveMutablePair(
    from: string,
    to: string,
    options: SandboxMoveOptions
  ): Promise<{ readonly from: string; readonly to: string }> {
    const source = this.resolveInsideRoot(from);
    const destination = this.resolveInsideRoot(to);
    await this.assertPathAntiLeakAllowed("write", from, source);
    await this.assertPathAntiLeakAllowed("write", to, destination);
    await this.assertCanonicalPathInsideRoot(from, source, true);
    await this.assertCanonicalPathInsideRoot(to, destination, false);
    if (source === this.root || destination === this.root) {
      throw new Error("Sandbox refuses to move or copy the sandbox root itself.");
    }
    if (options.overwrite !== true) {
      const occupied = await lstat(destination).then(() => true, () => false);
      if (occupied) throw new Error(`Sandbox destination already exists: ${to} (pass overwrite to replace it)`);
    }
    if ((await stat(source)).isDirectory()) {
      // Include directory symlinks: moving an alias can invalidate protected paths beneath it.
      await this.assertPathAntiLeakAllowed("write", from, source, true, true);
    }
    // A regular file can replace a directory symlink on rename, invalidating its protected aliases.
    await this.assertPathAntiLeakAllowed("write", to, destination, true, true);
    await mkdirInside(this.root, path.dirname(destination), { admit: this.admitAntiLeak("write") });
    await this.assertCanonicalPathInsideRoot(to, path.dirname(destination), true);
    return { from: source, to: destination };
  }

  /**
   * Remove a directory inside the root. `recursive` is required for a non-empty one, and the root
   * itself is always refused. The anti-leak guard checks both the directory and its protected
   * descendants before either recursive or nonrecursive removal.
   */
  async deleteDirectory(dirPath: string, options: SandboxDeleteDirectoryOptions = {}): Promise<void> {
    const resolved = this.resolveInsideRoot(dirPath);
    await this.assertPathAntiLeakAllowed("write", dirPath, resolved);
    await this.assertCanonicalPathInsideRoot(dirPath, resolved, true);
    if (resolved === this.root) {
      throw new Error("Sandbox refuses to delete the sandbox root itself.");
    }
    const info = await lstat(resolved);
    if (!info.isDirectory()) {
      throw new Error(`Sandbox path is not a directory: ${dirPath}`);
    }
    await this.assertPathAntiLeakAllowed("write", dirPath, resolved, true, true);
    await removeDirectoryInside(this.root, resolved, options.recursive === true, this.admitAntiLeak("write", true));
  }

  /**
   * Delete a single file inside the sandbox root, under the same governance as writeFile: the path
   * is resolved inside root (no escape) and the anti-leak guard runs with the "write" operation, so a
   * forbidden path (e.g. `.env`/`.git`) or a read-only path denies the delete. Mirrors `unlink`:
   * throws on a missing path or a directory (callers handle ENOENT/EISDIR as they need).
   */
  async deleteFile(filePath: string): Promise<void> {
    const resolved = this.resolveInsideRoot(filePath);
    await this.assertPathAntiLeakAllowed("write", filePath, resolved);
    await this.assertCanonicalPathInsideRoot(filePath, resolved, true);
    if ((await stat(resolved)).isDirectory()) {
      await this.assertPathAntiLeakAllowed("write", filePath, resolved, true, true);
    }
    await unlinkInside(this.root, resolved, this.admitAntiLeak("write", true));
  }
  /** What a search under `searchPath` must leave out ({@link Sandbox.searchProtection}), from the rules `readFile` is checked against. Throws as `readFile` does when `searchPath` itself is protected. */ async searchProtection(searchPath: string): Promise<SandboxSearchProtection | undefined> { const resolved = this.resolveInsideRoot(searchPath); await this.assertPathAntiLeakAllowed("read", searchPath, resolved); await this.assertCanonicalPathInsideRoot(searchPath, resolved, true); return searchProtectionOf(this.root, resolved, ownFieldOf(this.antiLeak, "forbiddenPaths"), forbiddenNamesOf(this.antiLeak)); }
  private resolveInsideRoot(inputPath: string): string {
    const resolved = path.resolve(this.root, inputPath);
    if (!isPathInsideRoot(this.root, resolved)) {
      throw new Error(`Sandbox path escapes root: ${inputPath}`);
    }
    return resolved;
  }

  private resolveReadablePath(inputPath: string): { readonly resolved: string; readonly allowedRoot: string } {
    const resolved = path.resolve(this.root, inputPath);
    if (isPathInsideRoot(this.root, resolved)) {
      return { resolved, allowedRoot: this.root };
    }
    if (path.isAbsolute(inputPath)) {
      for (const extraRoot of this.extraReadOnlyRoots) {
        if (isPathInsideRoot(extraRoot, resolved)) {
          return { resolved, allowedRoot: extraRoot };
        }
      }
    }
    throw new Error(`Sandbox path escapes root: ${inputPath}`);
  }

  private async assertCanonicalPathInsideRoot(requested: string, resolved: string, mustExist: boolean): Promise<void> {
    await this.assertCanonicalPathInsideAllowedRoot(requested, resolved, this.root, mustExist);
  }

  private async assertCanonicalPathInsideAllowedRoot(
    requested: string,
    resolved: string,
    allowedRoot: string,
    mustExist: boolean
  ): Promise<void> {
    const [canonicalRoot, canonicalTarget] = await Promise.all([
      canonicalizeFromNearestExistingAncestor(allowedRoot, false),
      canonicalizeFromNearestExistingAncestor(resolved, false)
    ]);
    if (!isPathInsideRoot(canonicalRoot, canonicalTarget)) {
      throw new Error(`Sandbox path escapes root through symlink: ${requested}`);
    }
    if (mustExist) await canonicalizeFromNearestExistingAncestor(resolved, true);
  }

  /**
   * Path-resolved anti-leak guard. No-op when no anti-leak policy is set, so
   * unguarded sandbox behavior is byte-identical. When a policy is set, a
   * forbidden path denies every operation, and a read-only path denies writes
   * (and exec working directories). Violations are reported to the collector
   * before the operation throws.
   */
  private async assertPathAntiLeakAllowed(
    operation: SandboxAntiLeakOperation,
    requested: string,
    resolved: string,
    notify = true,
    includeDescendants = false
  ): Promise<void> {
    if (!this.antiLeak) {
      return;
    }
    const forbidden = await matchAntiLeakPath(this.root, resolved, ownFieldOf(this.antiLeak, "forbiddenPaths"), includeDescendants, forbiddenNamesOf(this.antiLeak));
    if (forbidden !== undefined) {
      this.raiseAntiLeakViolation({
        operation,
        rule: "forbidden-path",
        requested,
        matched: forbidden,
        message: `Sandbox anti-leak policy forbids ${operation} of protected path: ${forbidden}`
      }, notify);
    }
    if (operation === "write" || operation === "exec") {
      const readOnly = await matchAntiLeakPath(this.root, resolved, ownFieldOf(this.antiLeak, "readOnlyPaths"), includeDescendants);
      const ignored = readOnly === undefined && ownFieldOf(this.antiLeak, "protectIgnoredPaths") === true
        ? gitIgnoredPath(this.root, resolved)
        : undefined;
      const readOnlyMatch = readOnly ?? ignored;
      if (readOnlyMatch !== undefined) {
        this.raiseAntiLeakViolation({
          operation,
          rule: "read-only-write",
          requested,
          matched: readOnlyMatch,
          message: `Sandbox anti-leak policy forbids ${operation} of read-only path: ${readOnlyMatch}`
        }, notify);
      }
    }
  }

  /**
   * Best-effort command-string scan (defense in depth). Shell strings cannot be
   * statically resolved to paths, so this only catches literal token mentions;
   * pristine-copy grading is the real guarantee. No-op without a policy.
   */
  /**
   * Risk-graded command-approval gate (opt-in). No-op without a `commandApproval` policy, so the
   * default execution path is byte-identical. When set, `denied` is blocked before the command runs
   * and `requires_approval` is put to `commandApprover` (refused when there is none, unless the policy opted in to the run's approval gate with `ask`). `inspect`
   * (from {@link inspectCommand}) does not ask: a line the approver would decide is reported as runnable.
   * Returns the whole line it graded, and whether `commandApprover` approved it; `undefined` without a policy.
   */
  private async assertCommandApprovalAllowed(command: SandboxRunCommand, ask: boolean): Promise<{ readonly line: string; readonly approved: boolean; readonly pending?: OmegaWorkerCommandApproval } | undefined> {
    if (this.commandApproval === undefined) {
      return undefined;
    }
    // Grade the full command line (binary + args) plus any stdin payload, quoted so `bash -lc '<line>'`
    // is read back as one script whose simple commands are graded too.
    const line = formatOmegaShellArgv([command.command, ...(command.args ?? [])]);
    const stdin = ownField(command, "stdin");
    const approval = gradeSandboxCommandApproval({ command: line, ...(stdin !== undefined ? { stdin } : {}), policy: this.commandApproval });
    if (approval.decision === "allowed") {
      return { line, approved: false };
    }
    const refuse = (outcome: string): Error =>
      new Error(`Sandbox command-approval ${outcome} (risk ${approval.riskLevel}): ${line} — ${approval.reasons.join("; ")}`);
    const own = approval.decision === "denied" ? undefined : ownField(this.policy, "commandApprover");
    if (approval.decision === "denied" || (own === undefined && !commandApprovalAsksGate(this.policy))) {
      throw refuse(approval.decision);
    }
    if (!ask) {
      return { line, approved: false };
    }
    if (own === undefined) {
      return { line, approved: false, pending: approval }; // the run's gate is asked once for the line and its programs (assertProgramApprovalRules)
    }
    if ((await Reflect.apply(own, this.policy, [approval, ownCopy<OmegaWorkerCommandApproverContext>({ command: line })])) !== true) {
      throw refuse("requires_approval, not approved");
    }
    return { line, approved: true };
  }

  private async assertCommandAntiLeakAllowed(command: SandboxRunCommand, cwd: string, notify = true, verdict?: ShellLineVerdict): Promise<void> {
    const tokens = ownFieldOf(this.antiLeak, "forbiddenCommandTokens");
    if (!this.antiLeak) {
      return;
    }
    const stdin = ownField(command, "stdin");
    const haystack = [command.command, ...(command.args ?? [])].join(" ");
    const tokenHaystack = stdin !== undefined && stdin.length > 0 ? `${haystack}\n${stdin}` : haystack;
    for (const token of tokens ?? []) {
      if (containsForbiddenCommandToken(tokenHaystack, token)) {
        this.raiseAntiLeakViolation({
          operation: "exec",
          rule: "forbidden-command-token",
          requested: haystack,
          matched: token,
          message: `Sandbox anti-leak policy forbids command referencing protected token: ${token}`
        }, notify);
      }
    }
    const listed = listedPaths(this.root, ownFieldOf(this.antiLeak, "forbiddenPaths") ?? []);
    const unmentioned = withoutSearchText(command, verdict?.unmentioned);
    const read = unmentioned === undefined ? undefined : commandPathTokenCandidates({ ...command, command: unmentioned[0]!, args: unmentioned.slice(1) }, false);
    await checkReadingOnce(async ({ realPath }) => { const protectedPathOf = commandPathMatcher(this.root, ownFieldOf(this.antiLeak, "forbiddenPaths") ?? [], forbiddenNamesOf(this.antiLeak), realPath); for (const [candidate, inWord] of commandPathTokenCandidates(command)) {
      const resolved = this.resolveCommandPathToken(candidate, cwd);
      if (resolved === undefined) continue;
      const forbidden = await protectedPathOf(resolved);
      const onlyMentioned = read?.has(candidate) === false && (inWord || !listed.includes(forbidden ?? ""));
      if (forbidden !== undefined && !onlyMentioned) {
        this.raiseAntiLeakViolation({
          operation: "exec",
          rule: "forbidden-path",
          requested: haystack,
          matched: forbidden,
          message: protectedPathRefusal(forbidden, inWord, verdict?.instead)
        }, notify);
      }
      if (!inWord && ownFieldOf(this.antiLeak, "protectIgnoredPaths") === true) {
        const ignored = gitIgnoredPath(this.root, resolved);
        if (ignored !== undefined) {
          this.raiseAntiLeakViolation({
            operation: "exec",
            rule: "read-only-write",
            requested: haystack,
            matched: ignored,
            message: `Sandbox anti-leak policy forbids command referencing read-only path: ${ignored}`
          }, notify);
        }
      }
    } });
  }

  private resolveCommandPathToken(candidate: string, cwd: string): string | undefined {
    if (!candidate || candidate.startsWith("-") || candidate.includes("*") || candidate.includes("?") || candidate.includes("$")) {
      return undefined;
    }
    const resolved = path.isAbsolute(candidate) ? path.resolve(candidate) : path.resolve(cwd, candidate);
    if (!isPathInsideRoot(this.root, resolved)) {
      return undefined;
    }
    return resolved;
  }

  /**
   * Fingerprints every protected path before a command. With `copyReadOnly` (no kernel rule holds the
   * read-only paths), each read-only path's contents are copied too, within
   * {@link SANDBOX_READ_ONLY_COPY_LIMIT_BYTES} for the command, so a change can be put back.
   */
  private async snapshotAntiLeakProtectedPaths(copyReadOnly = false): Promise<AntiLeakProtectedPathSnapshot[]> {
    if (!this.antiLeak) {
      return [];
    }
    const budget = { remaining: SANDBOX_READ_ONLY_COPY_LIMIT_BYTES };
    const mutationExemptPaths = new Set(
      (ownFieldOf(this.antiLeak, "commandMutationExemptPaths") ?? [])
        .map((entry) => path.resolve(this.root, entry))
        .filter((resolved) => isPathInsideRoot(this.root, resolved))
    );
    const exemptPaths = [...mutationExemptPaths];
    const metadataOnlyPaths = (ownFieldOf(this.antiLeak, "commandMutationMetadataOnlyPaths") ?? [])
      .map((entry) => path.resolve(this.root, entry))
      .filter((resolved) => isPathInsideRoot(this.root, resolved));
    const protectedPaths = [
      ...this.resolveAntiLeakProtectedPaths(ownFieldOf(this.antiLeak, "forbiddenPaths"), "forbidden-path"),
      ...this.resolveAntiLeakProtectedPaths(ownFieldOf(this.antiLeak, "readOnlyPaths"), "read-only-write")
    ].filter((protectedPath) => !isAntiLeakPathExempt(protectedPath.resolved, exemptPaths));
    const snapshots: AntiLeakProtectedPathSnapshot[] = [];
    for (const protectedPath of protectedPaths) {
      const copy = copyReadOnly && protectedPath.rule === "read-only-write"
        ? await copyReadOnlyPath(protectedPath.resolved, budget)
        : undefined;
      snapshots.push({
        ...protectedPath,
        fingerprint: await fingerprintAntiLeakProtectedPath(protectedPath.resolved, metadataOnlyPaths, exemptPaths),
        metadataOnlyPaths,
        exemptPaths,
        ...(copy !== undefined ? { copy } : {})
      });
    }
    return snapshots;
  }

  private resolveAntiLeakProtectedPaths(
    entries: readonly string[] | undefined,
    rule: AntiLeakProtectedPathSnapshot["rule"]
  ): Omit<AntiLeakProtectedPathSnapshot, "fingerprint" | "metadataOnlyPaths">[] {
    if (!entries?.length) {
      return [];
    }
    const resolvedEntries: Omit<AntiLeakProtectedPathSnapshot, "fingerprint" | "metadataOnlyPaths">[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      if (!entry) {
        continue;
      }
      const resolved = path.resolve(this.root, entry);
      if (!isPathInsideRoot(this.root, resolved)) {
        continue;
      }
      const matched = relativeToRoot(this.root, resolved);
      const key = `${rule}:${resolved}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      resolvedEntries.push({
        rule,
        requested: entry,
        matched,
        resolved
      });
    }
    return resolvedEntries;
  }

  /**
   * The after-the-fact check: the command has already RUN when a change is found, so the error says
   * so and carries its result. A read-only path with a copy is put back first ("reverted"); any other
   * change stays, and the error says why.
   */
  private async assertAntiLeakProtectedPathsUnchanged(
    snapshots: readonly AntiLeakProtectedPathSnapshot[],
    commandLine: string,
    result: SandboxCommandResult | undefined, commandToken?: string
  ): Promise<void> {
    await assertCommandEndedAndSnapshotsUnchanged(this.root, snapshots, commandLine, result, this.antiLeak, commandToken);
  }

  private raiseAntiLeakViolation(violation: SandboxAntiLeakViolation, notify = true): never {
    try {
      if (notify) reportAntiLeakViolation(this.antiLeak, violation);
    } catch {
      // The collector is a side channel; never let it mask the guard.
    }
    throw new Error(violation.message);
  }
}

export interface DockerExecutableFileIdentity {
  readonly device: string | number | bigint;
  readonly inode: string | number | bigint;
}

export interface DockerExecutableTrust {
  readonly path: string;
  readonly sha256?: string;
  readonly fileIdentity?: DockerExecutableFileIdentity;
}

export type DockerSandboxPolicy = Required<Pick<SandboxPolicy, "image" | "root">> & LocalSandboxPolicy & {
  // Restated from SandboxPolicy, whose doc comment the options tables print: where an ordinary
  // container mounts the source workspace (an absolute POSIX path, `/workspace` when unset).
  // Executed-verifier snapshots stay mounted at their fixed `/app` target. A doc comment here
  // would be merged with SandboxPolicy's and print the description twice in the
  // DockerSandboxPolicy table.
  readonly containerWorkspaceRoot?: string;
  /** Absolute Docker-compatible CLI path, optionally paired with caller-captured identity and SHA-256 evidence. */
  readonly dockerExecutable?: string | DockerExecutableTrust;
  /** Container runtime choice. `auto` prefers Docker and falls back to Podman when Docker is absent. */
  readonly containerRuntime?: ContainerRuntimePreference;
  /** Memory limit for each container, passed as `docker create --memory` (for example `"512m"`). Unset means no limit. */
  readonly memory?: string;
  /** CPU limit for each container, passed as `docker create --cpus` (for example `1.5`). Unset means no limit. */
  readonly cpus?: number;
  /**
   * `"host"`: on a Docker daemon with user-namespace remapping (`userns-remap`), start each container in the host's
   * user namespace (`--userns=host`) as your own uid:gid, so it can use the owner-only `root`. Without it such a daemon
   * runs the container as a remapped user, and a `root` that user cannot use is refused. Ignored on other daemons.
   */
  readonly userNamespace?: "host";
};

/**
 * Runs commands in a Docker container with the workspace root bind-mounted (at `/workspace` by
 * default), and file operations on the host root with the same confinement as `LocalSandbox`. Needs
 * `image` and `root`.
 *
 * @remarks Security: the container's network is `bridge` unless the policy sets `network: "none"` or
 * an explicit `dockerNetwork`. A named network and host Docker socket are opt-in; the latter requires
 * command approval before a container starts. Host variables reach a command only when `inheritEnv`
 * is `true` or they are listed in `secretEnv`.
 */
export class DockerSandbox implements Sandbox {
  /** Always `docker`. */
  readonly mode = "docker" as const;
  private readonly dockerCliTransport: CapturedDockerCliTransport;
  private readonly dockerExecutable: ValidatedDockerExecutable;
  private readonly containerWorkspaceRoot: string;
  /** Set once a container has shown it sees and can use `root`; until then each command checks before it starts. */
  private workspaceMountVerified = false;
  /** The paths Git ignored when this sandbox was built, or as soon as Git could list them. */
  private ignoredPaths: readonly string[] | undefined;
  /** Share one bounded daemon detection, including an unsuccessful response, across commands. */
  private workspaceUsernsInfo: Promise<SandboxCommandResult> | undefined;

  /** Validates the container workspace root, the Docker executable and the `memory` and `cpus` limits from the policy. */
  constructor(
    private readonly policy: DockerSandboxPolicy,
    private readonly execution: DockerSandboxExecution = DEFAULT_DOCKER_SANDBOX_EXECUTION
  ) {
    const dockerNetwork = ownField(policy, "dockerNetwork");
    if (dockerNetwork !== undefined) {
      resolveDockerNetworkName(dockerNetwork);
      if (ownField(policy, "network") === "none") {
        throw new Error("Docker sandbox dockerNetwork cannot be combined with network 'none'.");
      }
    }
    if (ownField(policy, "network") === "egress") {
      throw new Error(
        "Docker sandbox network 'egress' is refused: Docker cannot enforce an egress allow-list here, and 'egress' must not " +
          "silently mean full network. Use network 'none' for no network or 'full' for unrestricted network."
      );
    }
    const dockerSocket = ownField(policy, "dockerSocket");
    if (dockerSocket !== undefined && dockerSocket !== "host") {
      throw new Error(`Docker sandbox dockerSocket must be \"host\" or unset, not ${JSON.stringify(dockerSocket)}.`);
    }
    if (ownField(policy, "userNamespace") !== undefined && ownField(policy, "userNamespace") !== "host") {
      throw new Error(`Docker sandbox userNamespace must be "host" or unset, not ${JSON.stringify(ownField(policy, "userNamespace"))}.`);
    }
    this.containerWorkspaceRoot = resolveDockerContainerWorkspaceRoot(ownField(policy, "containerWorkspaceRoot"));
    dockerResourceLimitArgs(policy);
    effectiveSandboxMaxOutputBytes(undefined, ownField(policy, "maxOutputBytes"));
    const configuredExecutable = ownField(policy, "dockerExecutable");
    this.dockerExecutable = new ValidatedDockerExecutable(
      configuredExecutable,
      execution === FIRST_USE_DOCKER_SANDBOX_EXECUTION,
      configuredExecutable === undefined ? (ownField(policy, "containerRuntime") ?? containerRuntimePreference()) : containerRuntimeFromExecutable(typeof configuredExecutable === "string" ? configuredExecutable : configuredExecutable.path),
      ownField(policy, "root")
    );
    this.dockerCliTransport = captureDockerCliTransport();
    this.currentAntiLeak();
  }

  /** The policy's `antiLeak` with the paths Git ignores among its read-only paths, and why that list may lack some. */
  private currentAntiLeak(): ReturnType<typeof withIgnoredPathsReadOnly> {
    const current = withIgnoredPathsReadOnly(path.resolve(ownField(this.policy, "root")!), ownField(this.policy, "antiLeak"), this.ignoredPaths);
    if (current.failure === undefined) this.ignoredPaths ??= current.ignored;
    return current;
  }

  /**
   * The read-only mounts of a source command. With `protectIgnoredPaths` they hold those of the paths Git ignored when the
   * sandbox was built that exist now, and each ignored path `command` names; it throws when they cannot, so a command never
   * runs with a part. `runtime` decides the relabel option; a check before the executable was asked for it leaves it out.
   */
  private async readOnlyProtection(command: SandboxRunCommand, report: boolean, runtime: ContainerRuntime = "docker"): Promise<DockerReadOnlyProtection> {
    const root = path.resolve(ownField(this.policy, "root")!), antiLeak = ownField(this.policy, "antiLeak");
    const explicit = ownFieldOf(antiLeak, "readOnlyPaths") ?? [];
    if (antiLeak === undefined || ownFieldOf(antiLeak, "protectIgnoredPaths") !== true) {
      return { ...await dockerReadOnlyPathMounts(root, this.containerWorkspaceRoot, explicit, runtime), ignored: [] };
    }
    const failure = this.ignoredPaths === undefined ? this.currentAntiLeak().failure : undefined;
    if (failure !== undefined) throw ignoredPathsRefusal(failure);
    const always = this.ignoredPaths ?? [];
    assertIgnoredPathsMountable(root, always);
    const ignored = [...always, ...await this.namedIgnoredPaths(command, report)];
    const mounts = await dockerReadOnlyPathMounts(root, this.containerWorkspaceRoot, [...explicit, ...ignored], runtime);
    await assertIgnoredPathsHeld(root, ignored, mounts.mounted);
    if (ignored.length > 0 && mounts.mountArgs.reduce((length, arg) => length + arg.length + 1, 0) > MAX_IGNORED_PATH_MOUNT_CHARACTERS) {
      throw tooManyIgnoredPaths(mounts.mounted.length);
    }
    return { ...mounts, ignored };
  }

  /**
   * The paths `command` names that a rule in `.gitignore` matches, tracked files among them, to mount read-only for this
   * command. It refuses the command when it names one no mount can hold: one that does not exist yet, or a link.
   */
  private async namedIgnoredPaths(command: SandboxRunCommand, report: boolean): Promise<readonly string[]> {
    const antiLeak = ownField(this.policy, "antiLeak");
    const root = path.resolve(ownField(this.policy, "root")!), cwd = path.resolve(root, ownField(command, "cwd") ?? ".");
    const linkTarget = new PathReads(true).lookup((link) => readlink(link), MISSING);
    const named: string[] = [];
    for (const [candidate, inWord] of commandPathTokenCandidates(command)) {
      if (inWord || /^-|[*?$]|^[a-z][a-z0-9+.-]*:\/\//iu.test(candidate)) continue; // an option, a pattern or a URL names no file here
      const asWritten = path.resolve(cwd, candidate);
      const onHost = await containerPathOnHost(asWritten, root, this.containerWorkspaceRoot, linkTarget);
      named.push(asWritten, ...(onHost !== undefined && onHost !== asWritten ? [onHost] : []));
    }
    const { paths, failure } = matchIgnoredPaths(root, named);
    if (failure !== undefined) throw ignoredPathsRefusal(failure);
    let ignored: string | undefined;
    for (const entry of paths) {
      const info = await lstat(path.resolve(root, entry)).catch(() => undefined);
      if (info?.isFile() !== true && info?.isDirectory() !== true) { ignored = entry; break; }
    }
    if (ignored === undefined) return paths;
    const message = `Sandbox anti-leak policy forbids command referencing read-only path: ${ignored}`;
    try {
      if (report) reportAntiLeakViolation(antiLeak, { operation: "exec", rule: "read-only-write", requested: [command.command, ...(ownField(command, "args") ?? [])].join(" "), matched: ignored, message });
    } catch {
      // The collector is a side channel; never let it mask the guard.
    }
    throw new Error(message);
  }

  /** What the executable answered it is. Known from the first check of the executable on. */
  private get containerRuntime(): ContainerRuntime {
    return this.dockerExecutable.runtime;
  }

  /**
   * Runs one command in a container after the allow, deny and `antiLeak` checks. The timeout is the
   * command's own, else the policy's `timeoutMs`, else 60 seconds.
   */
  async run(command: SandboxRunCommand): Promise<SandboxCommandResult> {
    const original = command;
    command = ownRunCommand(original);
    withSpawnObserverOf(original, command);
    return this.withVerifierOperationLease(async () => {
      await this.preflightDockerCommand(command, { ask: true, report: true });
      // A refused Docker executable fails here, before any lease or container exists.
      await this.dockerExecutable.verifyBeforeInvocation();
      const timeoutMs = effectiveSandboxTimeout(command.timeoutMs, ownField(this.policy, "timeoutMs"), 60_000), lifecycleTimeoutMs = dockerCommandLifecycleTimeout(timeoutMs);
      let sourceRun: DockerSandboxSourceRun | undefined;
      let sourceContainers: DockerSandboxSourceContainerState | undefined;
      try {
        if (this.execution.verifierResources === undefined) {
          sourceContainers = await sharedDockerSandboxSourceState(ownField(this.policy, "root")!);
          await sourceContainers.reapUnsafeRuns(this.dockerCliSandbox());
          const acquisition = await sourceContainers.beginRun(ownCopy<DockerSandboxSourceRunAcquisitionOptions>({
            timeoutMs: lifecycleTimeoutMs,
            ...(command.signal !== undefined ? { signal: command.signal } : {})
          }));
          if (acquisition.kind === "stopped") return acquisition.result;
          sourceRun = acquisition.run;
        }
        if (this.execution.verifierResources !== undefined) {
          return await this.runDockerContainer(command, sourceRun, sourceContainers, timeoutMs, lifecycleTimeoutMs, []);
        }
        // Source runs mount each read-only path `:ro`; the copy puts back one the mounts could not cover
        // (a path the command created, or one behind a link), as the local sandbox does without a kernel rule.
        const root = path.resolve(ownField(this.policy, "root")!), antiLeak = ownField(this.policy, "antiLeak");
        const protection = await this.readOnlyProtection(command, true, this.containerRuntime);
        const readOnlySnapshots = [...await snapshotReadOnlyPaths(root, antiLeak), ...await snapshotIgnoredPaths(root, antiLeak, protection.ignored)];
        const commandLine = [command.command, ...(command.args ?? [])].join(" ");
        let result: SandboxCommandResult;
        try {
          result = await this.runDockerContainer(command, sourceRun, sourceContainers, timeoutMs, lifecycleTimeoutMs, protection.mountArgs);
        } catch (error) {
          await assertProtectedPathSnapshotsUnchanged(root, readOnlySnapshots, commandLine, undefined, antiLeak);
          throw error;
        }
        await assertProtectedPathSnapshotsUnchanged(root, readOnlySnapshots, commandLine, result, antiLeak);
        return result;
      } finally {
        await sourceRun?.release();
      }
    });
  }

  /**
   * What `run(command)` would do, without a container: the refusal it would throw before one starts, verbatim, else what the
   * shell-line guard could not resolve statically. The same {@link preflightDockerCommand} `run` calls; a line the
   * `commandApprover` would decide is reported as runnable, not asked, and one `run` would put to the run's approval gate
   * is reported in `requiresApproval`, as LocalSandbox does, without asking the gate. Violations found here are not
   * reported to `onViolation`: nothing ran. Starts no container and does not touch the Docker executable.
   */
  async inspectCommand(command: SandboxRunCommand): Promise<SandboxCommandInspection> {
    try {
      const { unresolved, requiresApproval } = await this.preflightDockerCommand(ownRunCommand(command), { ask: false, report: false });
      return { unresolved, ...(requiresApproval !== undefined ? { requiresApproval } : {}) };
    } catch (error) {
      return { refusal: error instanceof Error ? error.message : String(error), unresolved: [] };
    }
  }

  /**
   * Every check `run` makes before it starts a container, in order; throws the refusal, else returns what the shell-line
   * guard could not resolve (counted only when a denylist or protected path made it walk the line), and why the run's
   * approval gate would be asked first when `ask` is false. `run` passes `{ ask: true, report: true }`; {@link inspectCommand}
   * passes false for both. `ask: false` skips only the `commandApprover` call and the run's gate: a `denied` line, or one
   * with neither an approver nor an open gate under the opt-in, is still refused. `report: false` keeps a violation from
   * `onViolation`.
   */
  private async preflightDockerCommand(
    command: SandboxRunCommand,
    { ask, report }: DockerPreflightOptions
  ): Promise<DockerPreflightResult> {
    const policy = this.policy;
    // The policy's PATH is filtered (a refused one throws) before the program name is matched against the allowlist.
    assertSandboxCommandAllowed(policy, command.command, undefined, dockerAllowlistPathDirectories(policy));
    // The anti-leak token check keeps its earlier verdicts and messages; the denylist guard follows.
    assertSandboxForbiddenCommandTokens(ownField(policy, "antiLeak"), command, report);
    // Before anyone is asked about the command: a set of ignored paths Docker cannot hold, or one the command would create.
    if (ownFieldOf(ownField(policy, "antiLeak"), "protectIgnoredPaths") === true) await this.readOnlyProtection(command, report);
    return assertDockerCommandLineNotDenied(policy, command, { ask, report }, this.execution.workspaceRoot ?? this.containerWorkspaceRoot, this.execution.verifierResources !== undefined ? "/tmp" : dockerContainerHome(policy, ownField(command, "env")));
  }

  private async runDockerContainer(
    command: SandboxRunCommand,
    sourceRun: DockerSandboxSourceRun | undefined,
    sourceContainers: DockerSandboxSourceContainerState | undefined,
    timeoutMs: number,
    lifecycleTimeoutMs: number,
    readOnlyMountArgs: readonly string[]
  ): Promise<SandboxCommandResult> {
    const lifecycleOperation: BoundedDockerOperation = ownCopy<BoundedDockerOperation>({
      deadlineAt: Date.now() + lifecycleTimeoutMs,
      timeoutMessage: "Docker command timed out before container start completed.",
      ...(command.signal !== undefined ? { signal: command.signal } : {})
    });
    const containerWorkspaceRoot = this.execution.workspaceRoot ?? this.containerWorkspaceRoot;
    const containerCwd = dockerWorkspaceCwd(ownField(this.policy, "root")!, command.cwd ?? ".", containerWorkspaceRoot);
    const local = this.dockerCliSandbox();
    const verifierResources = this.execution.verifierResources;
    const verifierContainer = verifierResources?.allocateContainer();
    const verifierPreparation = verifierResources !== undefined && verifierContainer !== undefined
      ? await prepareExecutedVerifierDockerEnvironment({
          docker: local,
          resources: verifierResources,
          container: verifierContainer,
          image: ownField(this.policy, "image")!,
          operation: lifecycleOperation
        })
      : undefined;
    if (verifierPreparation?.kind === "stopped") {
      return verifierPreparation.result;
    }
    const user = await this.dockerUserArgs(local, lifecycleOperation, timeoutMs);
    if ("stopped" in user) return user.stopped;
    const dockerEnvironment = dockerHostValues(verifierPreparation?.kind === "ready"
      ? verifierPreparation.dockerEnvArgs
      : ["--env", "HOME=/tmp", ...dockerEnvArgs(this.policy, command.env)]);
    const dockerSocketEnvironmentArgs = ownField(this.policy, "dockerSocket") === "host"
      ? ["--env", "DOCKER_HOST=unix:///var/run/docker.sock"]
      : [];
    const dockerCreateArgs = [
      "create",
      ...(verifierContainer !== undefined
        ? [
            "--name",
            verifierContainer.name,
            ...dockerContainerLabelArgs(verifierContainer)
          ]
        : sourceRun !== undefined
          ? [
              "--name",
              sourceRun.container.name,
              ...dockerContainerLabelArgs(sourceRun.container)
            ]
        : []),
      "--init",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--pids-limit",
      "256",
      ...dockerResourceLimitArgs(this.policy),
      "--tmpfs",
      "/tmp:rw,nosuid,nodev,size=256m",
      ...(command.stdin !== undefined ? ["--interactive"] : []),
      "--network",
      dockerNetworkMode(ownField(this.policy, "network"), ownField(this.policy, "dockerNetwork")),
      ...user.args,
      ...dockerEnvironment.args,
      ...dockerSocketEnvironmentArgs,
      ...(ownField(this.policy, "dockerSocket") === "host" ? ["-v", "/var/run/docker.sock:/var/run/docker.sock"] : []),
      "-v",
      containerVolumeMount(path.resolve(ownField(this.policy, "root")!), containerWorkspaceRoot, this.containerRuntime),
      ...readOnlyMountArgs,
      ...(this.execution.verifierPolicyMountArgs ?? []),
      "-w",
      containerCwd,
      ownField(this.policy, "image")!,
      command.command,
      ...(command.args ?? [])
    ];

    let createResult: SandboxCommandResult;
    try {
      createResult = await runWithDockerHostValues(local, dockerEnvironment, {
        command: local.executable,
        args: dockerCreateArgs,
        // Not a 5-second resource command: `docker create` pulls a missing image and prepares the first container
        // of a freshly pulled one, so it has the rest of the command's start budget (its timeout, 60 seconds at most).
        ...dockerCreateCommandOptions(lifecycleOperation)
      });
    } catch (createFailure) {
      // A refused Docker executable was never invoked, so no source container can exist to clean up.
      if (verifierContainer === undefined && isDockerExecutableTrustError(createFailure)) throw createFailure;
      const failures: unknown[] = [createFailure];
      try {
        await this.reconcileDockerRunOwnership(
          local,
          verifierResources,
          verifierContainer,
          sourceRun,
          { stableAbsencePolls: DOCKER_AMBIGUOUS_STABILITY_POLLS }
        );
      } catch (cleanupFailure) {
        failures.push(cleanupFailure);
      }
      throwCollectedFailures(failures, "Docker create failed and daemon-side cleanup could not be verified.");
    }

    if (createResult.exitCode !== 0 || createResult.cancelled === true || createResult.timedOut) {
      await this.reconcileDockerRunOwnership(
        local,
        verifierResources,
        verifierContainer,
        sourceRun,
        {
          stableAbsencePolls: createResult.cancelled === true || createResult.timedOut
            ? DOCKER_AMBIGUOUS_STABILITY_POLLS
            : 1
        }
      );
      return { ...createResult, timeoutMs };
    }

    const containerId = parseDockerCreatedContainerId(createResult.stdout);
    if (containerId !== undefined) notifySandboxSpawn(command, { containerId }); if (containerId === undefined) {
      const failures: unknown[] = [new Error("Docker create did not return a full container ID.")];
      try {
        await this.reconcileDockerRunOwnership(
          local,
          verifierResources,
          verifierContainer,
          sourceRun,
          { stableAbsencePolls: DOCKER_AMBIGUOUS_STABILITY_POLLS }
        );
      } catch (cleanupFailure) {
        failures.push(cleanupFailure);
      }
      throwCollectedFailures(failures, "Docker create identity could not be validated or cleaned up.");
    }

    const expectedContainer = verifierContainer ?? sourceRun?.container;
    if (expectedContainer === undefined) {
      throw new Error("Docker create returned an ID without a reserved container identity.");
    }
    try {
      await validateCreatedDockerContainer(local, expectedContainer, containerId, lifecycleOperation);
      if (verifierContainer !== undefined) {
        verifierResources!.recordContainerId(verifierContainer, containerId);
        // Provenance is supplementary to the generic verifier path. Its observation must fail
        // closed for receipt issuance, without changing existing executed-verifier semantics.
        const observed = await observeExecutedVerifierDockerContainer({
          docker: local,
          container: verifierContainer,
          containerId,
          workspaceSource: path.resolve(ownField(this.policy, "root")!),
          workspaceTarget: containerWorkspaceRoot,
          operation: lifecycleOperation
        }).catch(() => undefined);
        if (observed !== undefined) verifierResources!.recordObservedContainer(observed);
      }
    } catch (validationFailure) {
      const failures: unknown[] = [validationFailure];
      try {
        await this.reconcileDockerRunOwnership(
          local,
          verifierResources,
          verifierContainer,
          sourceRun,
          { stableAbsencePolls: DOCKER_AMBIGUOUS_STABILITY_POLLS }
        );
      } catch (cleanupFailure) {
        failures.push(cleanupFailure);
      }
      throwCollectedFailures(failures, "Docker create identity could not be validated or cleaned up.");
    }
    if (command.signal?.aborted) {
      await this.reconcileDockerRunOwnership(
        local,
        verifierResources,
        verifierContainer,
        sourceRun,
        { containerId }
      );
      return {
        exitCode: 130,
        stdout: "",
        stderr: "Command cancelled before container start.",
        timedOut: false,
        timeoutMs,
        cancelled: true
      };
    }
    if (Date.now() >= lifecycleOperation.deadlineAt) {
      await this.reconcileDockerRunOwnership(
        local,
        verifierResources,
        verifierContainer,
        sourceRun,
        { containerId }
      );
      return {
        exitCode: 124,
        stdout: "",
        stderr: lifecycleOperation.timeoutMessage,
        timedOut: true,
        timeoutMs
      };
    }
    if (sourceRun !== undefined && sourceContainers !== undefined && !this.workspaceMountVerified) {
      const stopped = await this.verifyWorkspaceMount(
        local,
        sourceRun,
        sourceContainers,
        containerId,
        containerWorkspaceRoot,
        lifecycleOperation,
        command.signal,
        timeoutMs
      );
      if (stopped !== undefined) return stopped;
    }

    let result: SandboxCommandResult;
    try {
      result = await runAttachedDockerCommand(ownCopy<AttachedDockerCommandOptions>({
        docker: local,
        container: expectedContainer,
        containerId,
        lifecycleOperation,
        runtimeTimeoutMs: timeoutMs,
        maxOutputBytes: effectiveSandboxMaxOutputBytes(command.maxOutputBytes, ownField(this.policy, "maxOutputBytes")),
        ...(command.stdin !== undefined ? { stdin: command.stdin } : {}),
        ...(command.signal !== undefined ? { signal: command.signal } : {}),
        ...(command.onStdoutChunk !== undefined ? { onStdoutChunk: command.onStdoutChunk } : {}),
        ...(command.onStderrChunk !== undefined ? { onStderrChunk: command.onStderrChunk } : {})
      }));
    } catch (startFailure) {
      const failures: unknown[] = [startFailure];
      try {
        await this.reconcileDockerRunOwnership(
          local,
          verifierResources,
          verifierContainer,
          sourceRun,
          { containerId }
        );
      } catch (cleanupFailure) {
        failures.push(cleanupFailure);
      }
      throwCollectedFailures(failures, "Docker start failed and immutable-ID cleanup could not be verified.");
    }
    await this.reconcileDockerRunOwnership(
      local,
      verifierResources,
      verifierContainer,
      sourceRun,
      { containerId }
    );
    return { ...result, timeoutMs };
  }

  /**
   * The container's user, from the daemon's user mode (`docker info`, asked again for every container start and shared with the workspace check after it, so a daemon
   * that changed mode, such as a switch from a rootless to a rootful context, is never judged by an earlier answer):
   * `--user <uid:gid>`; nothing on a rootless daemon, whose container root is the invoking user on the host; and
   * `--userns=host --user <uid:gid>` on a userns-remap daemon when the policy sets `userNamespace: "host"`, which is
   * refused when that user is root (uid 0 in the host's user namespace is host root). An unanswered `docker info` keeps
   * `--user`. Returns `stopped` when the command was cancelled or ran out of its start budget meanwhile; nothing has
   * been created then.
   */
  private async dockerUserArgs(
    docker: DockerCli,
    lifecycleOperation: BoundedDockerOperation,
    timeoutMs: number
  ): Promise<{ readonly args: readonly string[] } | { readonly stopped: SandboxCommandResult }> {
    if (typeof process.getuid !== "function" || typeof process.getgid !== "function") return { args: [] };
    let info: SandboxCommandResult | undefined;
    try {
      // This start's answer replaces the last one; the workspace check after the create reads it, not a second `info`.
      const asked = docker.run({
        command: docker.executable,
        args: this.containerRuntime === "podman"
          ? ["info", "--format", "{{.Host.Security.Rootless}}"]
          : [...DOCKER_DAEMON_SECURITY_OPTIONS_ARGS],
        ...boundedDockerCommandOptions(lifecycleOperation)
      });
      this.workspaceUsernsInfo = asked;
      info = await asked;
    } catch (failure) {
      this.workspaceUsernsInfo = undefined;
      if (!lifecycleOperation.signal?.aborted && Date.now() < lifecycleOperation.deadlineAt) throw failure;
    }
    if (info === undefined || info.cancelled === true || lifecycleOperation.signal?.aborted || Date.now() >= lifecycleOperation.deadlineAt) {
      this.workspaceUsernsInfo = undefined; // A stopped lifecycle may be retried by a later command.
      return {
        stopped: lifecycleOperation.signal?.aborted
          ? { exitCode: 130, stdout: "", stderr: "Command cancelled before container start.", timedOut: false, timeoutMs, cancelled: true }
          : { exitCode: 124, stdout: "", stderr: lifecycleOperation.timeoutMessage, timedOut: true, timeoutMs }
      };
    }
    const mode = info.exitCode === 0 && !info.timedOut
      ? this.containerRuntime === "podman" ? podmanUserModeFromInfo(info.stdout) : dockerDaemonUserModeFromSecurityOptions(info.stdout)
      : "default";
    return { args: containerRuntimeUserArgs(this.containerRuntime, mode, process.getuid(), process.getgid(), ownField(this.policy, "userNamespace")) };
  }

  /**
   * Before the first command starts, checks that the created container sees `root`: a runtime that
   * does not share the folder mounts an empty one of its own. Returns a result when the command was
   * cancelled or timed out meanwhile; throws, after removing the container, when root is not shared
   * or a userns-remapped command user cannot access it.
   */
  private async verifyWorkspaceMount(
    docker: DockerCli,
    sourceRun: DockerSandboxSourceRun,
    sourceContainers: DockerSandboxSourceContainerState,
    containerId: string,
    containerWorkspaceRoot: string,
    lifecycleOperation: BoundedDockerOperation,
    signal: AbortSignal | undefined,
    timeoutMs: number
  ): Promise<SandboxCommandResult | undefined> {
    let outcome: Awaited<ReturnType<typeof probeDockerWorkspaceMount>>;
    try {
      outcome = await probeDockerWorkspaceMount({
        hostRoot: path.resolve(ownField(this.policy, "root")!),
        containerRoot: containerWorkspaceRoot,
        beginFileOperation: () => sourceContainers.beginFileOperation(),
        copyFromContainer: (containerPath) => docker.run({
          command: docker.executable,
          args: ["cp", `${containerId}:${containerPath}`, "-"],
          ...boundedDockerCommandOptions(lifecycleOperation)
        })
      });
      if (outcome.kind !== "stopped") {
        const info = await (this.workspaceUsernsInfo ??= docker.run({
          command: docker.executable,
          args: ["info", "--format", "{{json .SecurityOptions}}"],
          ...boundedDockerCommandOptions(lifecycleOperation)
        }));
        // An info-only timeout stays cached as unsuccessful detection, not a command timeout.
        if (info.cancelled === true || signal?.aborted || Date.now() >= lifecycleOperation.deadlineAt) {
          this.workspaceUsernsInfo = undefined; // A stopped lifecycle may be retried by a later command.
          throwIfBoundedDockerOperationStopped(lifecycleOperation);
          outcome = { kind: "stopped", result: info };
        } else if (!info.timedOut && dockerUsesUserNamespaceRemapping(info) && ownField(this.policy, "userNamespace") !== "host") {
          const stopped = await probeDockerRemappedWorkspace({
            hostRoot: path.resolve(ownField(this.policy, "root")!),
            containerRoot: containerWorkspaceRoot,
            image: ownField(this.policy, "image")!,
            runDocker: (args) => docker.run({
              command: docker.executable, args, ...boundedDockerCommandOptions(lifecycleOperation)
            }),
            // Cleanup must have its own bounded budget, even after the command's deadline or abort.
            removeDocker: (name) => docker.run({
              command: docker.executable, args: ["rm", "-f", name], timeoutMs: DOCKER_RESOURCE_COMMAND_TIMEOUT_MS
            })
          });
          if (stopped !== undefined) outcome = { kind: "stopped", result: stopped };
        }
      }
    } catch (probeFailure) {
      const failures: unknown[] = [probeFailure];
      try {
        await this.reconcileDockerRunOwnership(docker, undefined, undefined, sourceRun, { containerId });
      } catch (cleanupFailure) {
        failures.push(cleanupFailure);
      }
      const plainStop = failures.length === 1 && !(probeFailure instanceof DockerProbeCleanupError);
      if (plainStop && signal?.aborted) {
        return { exitCode: 130, stdout: "", stderr: "Command cancelled before container start.", timedOut: false, timeoutMs, cancelled: true };
      }
      if (plainStop && Date.now() >= lifecycleOperation.deadlineAt) {
        return { exitCode: 124, stdout: "", stderr: lifecycleOperation.timeoutMessage, timedOut: true, timeoutMs };
      }
      throwCollectedFailures(failures, errorMessage(probeFailure));
    }
    if (outcome.kind === "stopped") {
      await this.reconcileDockerRunOwnership(docker, undefined, undefined, sourceRun, { containerId });
      return { ...outcome.result, timeoutMs };
    }
    if (outcome.kind === "visible") this.workspaceMountVerified = true;
    return undefined;
  }

  private async reconcileDockerRunOwnership(
    docker: DockerCli,
    verifierResources: ExecutedVerifierDockerResources | undefined,
    verifierContainer: DockerContainerIdentity | undefined,
    sourceRun: DockerSandboxSourceRun | undefined,
    cleanup: DockerContainerCleanupTarget
  ): Promise<void> {
    if (verifierContainer !== undefined) {
      await verifierResources!.forceRemoveAndVerifyAbsent(docker, verifierContainer, cleanup);
      return;
    }
    if (sourceRun === undefined) return;
    await sourceRun.beginAmbiguousCleanup(cleanup);
    try {
      await cleanupDockerContainer(
        docker,
        sourceRun.container,
        cleanup,
        (containerId) => sourceRun.retainCleanupContainerId(containerId)
      );
      sourceRun.completeAmbiguousCleanup();
    } catch (error) {
      sourceRun.failAmbiguousCleanup(error);
      throw error;
    }
  }

  /** Reads a UTF-8 file in the host workspace root, confined like `LocalSandbox.readFile`. */
  async readFile(filePath: string): Promise<string> {
    return this.withFileOperationLease(() => this.fileSandbox().readFile(filePath));
  }

  /** Writes a UTF-8 file in the host workspace root, confined like `LocalSandbox.writeFile`. */
  async writeFile(filePath: string, content: string): Promise<void> {
    return this.withFileOperationLease(() => this.fileSandbox(true).writeFile(filePath, content));
  }

  /** Writes raw bytes in the host workspace root, confined like `LocalSandbox.writeFileBytes`. */
  async writeFileBytes(filePath: string, content: Uint8Array): Promise<void> {
    return this.withFileOperationLease(() => this.fileSandbox(true).writeFileBytes(filePath, content));
  }

  /** Lists a directory in the host workspace root. */
  async listFiles(dirPath: string): Promise<string[]> {
    return this.withFileOperationLease(() => this.fileSandbox().listFiles(dirPath));
  }

  /** Deletes one file in the host workspace root, governed like `writeFile`. */
  async deleteFile(filePath: string): Promise<void> {
    return this.withFileOperationLease(() => this.fileSandbox(true).deleteFile(filePath));
  }

  // The container's workspace IS the host root, bind-mounted, so the extended file operations are
  // the local ones under the same operation lease. Delegating keeps ONE implementation of the
  // confinement rules rather than a second copy that can drift.
  /** Lists directory entries with their kind and size, in the host workspace root. */
  async listEntries(
    dirPath: string,
    options?: SandboxListEntriesOptions
  ): Promise<readonly SandboxDirectoryEntry[]> {
    return this.withFileOperationLease(() => this.fileSandbox().listEntries(dirPath, options));
  }

  /** Bounded directory listing in the host workspace root; see `LocalSandbox.listEntriesBounded`. */
  async listEntriesBounded(
    dirPath: string,
    options: SandboxBoundedListEntriesOptions
  ): Promise<SandboxBoundedDirectoryListing> {
    return this.withFileOperationLease(() => this.fileSandbox().listEntriesBounded(dirPath, options));
  }

  /** Reads raw bytes (at most `maxBytes` when set) from a file in the host workspace root. */
  async readFileBytes(filePath: string, maxBytes?: number): Promise<Uint8Array> {
    return this.withFileOperationLease(() => this.fileSandbox().readFileBytes(filePath, maxBytes));
  }

  /** Canonical path of a file in the host workspace root. */
  async realPath(filePath: string): Promise<string> {
    return this.withFileOperationLease(() => this.fileSandbox().realPath(filePath));
  }
  /** What a search under `searchPath` must leave out, for the host workspace root the container mounts; see `LocalSandbox.searchProtection`. */ async searchProtection(searchPath: string): Promise<SandboxSearchProtection | undefined> { return this.withFileOperationLease(() => this.fileSandbox().searchProtection(searchPath)); }
  /** Moves a file within the host workspace root, preserving its bytes. */
  async moveFile(from: string, to: string, options?: SandboxMoveOptions): Promise<void> {
    return this.withFileOperationLease(() => this.fileSandbox(true).moveFile(from, to, options));
  }

  /** Copies a file within the host workspace root, preserving its bytes. */
  async copyFile(from: string, to: string, options?: SandboxMoveOptions): Promise<void> {
    return this.withFileOperationLease(() => this.fileSandbox(true).copyFile(from, to, options));
  }

  /**
   * Removes a directory in the host workspace root. A non-empty one needs `recursive`, and the root
   * itself is refused.
   */
  async deleteDirectory(dirPath: string, options?: SandboxDeleteDirectoryOptions): Promise<void> {
    return this.withFileOperationLease(() => this.fileSandbox(true).deleteDirectory(dirPath, options));
  }

  /**
   * Creates a disposable copy of the workspace for an isolated verification run, so checks of untrusted
   * code cannot change the source workspace.
   */
  async beginExecutedVerificationAttempt(
    options: SandboxExecutedVerificationAttemptOptions = {}
  ): Promise<SandboxExecutedVerificationAttempt> {
    // A Docker refusal kept from construction fails the attempt here, before any lease, staging or container.
    await this.dockerExecutable.verifyBeforeInvocation();
    return this.withVerifierOperationLease(() => this.beginExecutedVerificationAttemptInternal(ownOptionCopy(options, EXECUTED_VERIFICATION_ATTEMPT_OPTION_FIELDS)));
  }

  private async beginExecutedVerificationAttemptInternal(
    options: SandboxExecutedVerificationAttemptOptions
  ): Promise<SandboxExecutedVerificationAttempt> {
    if (options.signal?.aborted) throw executedVerificationStagingCancellationError(options.signal);
    const sourceRoot = await realpath(path.resolve(ownField(this.policy, "root")!));
    const attemptRoot = await createExecutedVerifierAttemptRoot(sourceRoot);
    const workspaceRoot = path.join(attemptRoot, "workspace");
    const sourceContainers = await sharedDockerSandboxSourceState(sourceRoot);
    await sourceContainers.reapUnsafeRuns(this.dockerCliSandbox());
    const stagingDeadline = createAbortDeadline(
      options.signal,
      DOCKER_SNAPSHOT_STAGING_TIMEOUT_MS,
      "Executed-verifier snapshot staging timed out."
    );
    let snapshot: DockerSandboxSnapshotLease;
    try {
      snapshot = await sourceContainers.beginSnapshot(stagingDeadline.signal);
    } catch (error) {
      stagingDeadline.dispose();
      const acquisitionFailures: unknown[] = [error];
      try {
        await removeAndVerifyPathAbsent(attemptRoot);
      } catch (cleanupFailure) {
        acquisitionFailures.push(cleanupFailure);
      }
      throwCollectedFailures(acquisitionFailures, "Unable to acquire executed verifier snapshot lease.");
    }
    const restorationCandidates: SourceDockerContainerRestoration[] = [];
    let verifierWorkspacePolicy: ExecutedVerifierWorkspacePolicy | undefined;
    const stagingFailures: unknown[] = [];
    try {
      await pauseSourceDockerContainers(
        this.dockerCliSandbox(),
        sourceContainers,
        restorationCandidates,
        stagingDeadline
      );
      await snapshot.beginCopy(stagingDeadline.signal);
      verifierWorkspacePolicy = await copyExecutedVerificationWorkspace(
        sourceRoot,
        workspaceRoot,
        stagingDeadline.signal,
        path.resolve(ownField(this.policy, "root")!),
        ownField(this.policy, "antiLeak"),
        attemptRoot
      );
    } catch (error) {
      stagingFailures.push(error);
    } finally {
      try {
        await unpauseSourceDockerContainers(
          this.dockerCliSandbox(),
          sourceContainers,
          restorationCandidates,
          {
            deadlineAt: Date.now() + DOCKER_SOURCE_RESTORATION_TIMEOUT_MS,
            timeoutMessage: "Timed out restoring source Docker containers after verifier staging."
          }
        );
      } catch (error) {
        stagingFailures.push(error);
      } finally {
        try {
          await snapshot.release();
        } finally {
          stagingDeadline.dispose();
        }
      }
    }
    if (stagingFailures.length > 0) {
      try {
        await removeAndVerifyPathAbsent(attemptRoot);
      } catch (error) {
        stagingFailures.push(error);
      }
      throwCollectedFailures(stagingFailures, "Unable to stage executed verifier workspace.");
    }
    if (verifierWorkspacePolicy === undefined) {
      throw new Error("Executed verifier workspace policy was not produced after successful staging.");
    }

    let dockerCliConfigRoot: string;
    try {
      dockerCliConfigRoot = await createIsolatedDockerCliConfig(attemptRoot, this.dockerCliTransport);
    } catch (error) {
      const configFailures: unknown[] = [error];
      try {
        await removeAndVerifyPathAbsent(attemptRoot);
      } catch (cleanupFailure) {
        configFailures.push(cleanupFailure);
      }
      throwCollectedFailures(configFailures, "Unable to isolate executed verifier Docker CLI configuration.");
    }

    const verifierResources = new ExecutedVerifierDockerResources();
    const verifierLifecycle = new ExecutedVerifierAttemptLifecycle();
    const dockerCliEnvironment = isolatedDockerCliEnvironment(dockerCliConfigRoot, this.dockerCliTransport, this.dockerExecutable.home);
    const { dockerNetwork: _dockerNetwork, ...sourcePolicy } = heldDockerPolicy(this.policy); // an attempt has no network to join
    const verifierSandbox = new DockerSandbox(
      {
        ...sourcePolicy,
        root: workspaceRoot, network: "none",
        ...(verifierWorkspacePolicy.antiLeak !== undefined
          ? { antiLeak: verifierWorkspacePolicy.antiLeak }
          : {})
      },
      {
        workspaceRoot: "/app",
        verifierResources,
        verifierLifecycle,
        dockerCliRoot: attemptRoot,
        dockerCliEnvironment,
        verifierPolicyMountArgs: verifierWorkspacePolicy.dockerMountArgs
      }
    );
    let disposePromise: Promise<void> | undefined;
    let disposed = false;
    let attempt!: SandboxExecutedVerificationAttempt;
    const dispose = (): Promise<void> => {
      if (disposed) {
        return Promise.resolve();
      }
      if (disposePromise !== undefined) {
        return disposePromise;
      }
      verifierLifecycle.beginDisposal();
      const pending = (async () => {
        await verifierLifecycle.waitForOperations();
        await disposeExecutedVerificationAttempt(
          verifierSandbox.dockerCliSandbox(),
          verifierResources,
          attemptRoot
        );
        verifierLifecycle.completeDisposal();
        const provenance = verifierResources.observedProvenance(Date.now());
        if (provenance !== undefined) observedDockerVerificationAttempts.set(attempt, provenance);
      })();
      disposePromise = pending.then(
        () => {
          disposed = true;
        },
        (error: unknown) => {
          disposePromise = undefined;
          throw error;
        }
      );
      return disposePromise;
    };

    attempt = Object.freeze({ sandbox: verifierSandbox, workspaceRoot: "/app", dispose });
    return attempt;
  }

  private async withVerifierOperationLease<T>(operation: () => Promise<T>): Promise<T> {
    const lease = this.execution.verifierLifecycle?.beginOperation();
    try {
      return await operation();
    } finally {
      lease?.release();
    }
  }

  private async withFileOperationLease<T>(operation: () => Promise<T>): Promise<T> {
    return this.withVerifierOperationLease(async () => {
      if (this.execution.verifierResources !== undefined) return operation();
      const sourceContainers = await sharedDockerSandboxSourceState(ownField(this.policy, "root")!);
      await sourceContainers.reapUnsafeRuns(this.dockerCliSandbox());
      const sourceLease = await sourceContainers.beginFileOperation();
      try {
        return await operation();
      } finally {
        await sourceLease.release();
      }
    });
  }

  /** The host's file operations. Only a write asks Git what it ignores, and it is refused when Git cannot say. */
  private fileSandbox(writes = false): LocalSandbox {
    const held = heldDockerPolicy(this.policy);
    let antiLeak = held.antiLeak;
    if (antiLeak !== undefined && ownFieldOf(antiLeak, "protectIgnoredPaths") === true) {
      const current = writes ? this.currentAntiLeak() : undefined;
      if (current?.failure !== undefined) throw ignoredPathsRefusal(current.failure);
      antiLeak = current?.antiLeak ?? { ...antiLeak, protectIgnoredPaths: false };
    }
    return new LocalSandbox({
      ...held,
      ...(antiLeak !== undefined ? { antiLeak } : {}),
      mode: "local",
      root: ownField(this.policy, "root")!,
    });
  }

  private dockerCliSandbox(): DockerCli {
    const verifier = this.execution.verifierResources !== undefined;
    if (!verifier) {
      return new EphemeralIsolatedDockerCli(
        ownField(this.policy, "root")!,
        this.dockerCliTransport,
        this.dockerExecutable
      );
    }
    return new ConfiguredLocalDockerCli(
      this.dockerExecutable,
      dockerCliRunnerSandbox({
        mode: "local",
        root: this.execution.dockerCliRoot ?? ownField(this.policy, "root")!,
        commandAllowlist: [this.dockerExecutable.path],
        inheritEnv: false,
        env: this.execution.dockerCliEnvironment!
      }, this.dockerExecutable.path)
    );
  }
}

interface DockerSandboxExecution {
  /** Internal verifier override; ordinary source containers use policy.containerWorkspaceRoot. */
  readonly workspaceRoot?: string;
  readonly verifierResources?: ExecutedVerifierDockerResources;
  readonly verifierLifecycle?: ExecutedVerifierAttemptLifecycle;
  readonly dockerCliRoot?: string;
  readonly dockerCliEnvironment?: Readonly<Record<string, string>>;
  readonly verifierPolicyMountArgs?: readonly string[];
}

const DEFAULT_DOCKER_SANDBOX_EXECUTION: DockerSandboxExecution = {};
/**
 * The execution `createSandbox` builds a docker sandbox with: the default Docker executable is looked up at construction,
 * as for a direct `new DockerSandbox(policy)`, but a lookup that finds no trusted `docker` keeps its refusal and throws it
 * at the first command (or executed verification attempt) instead, so a run that executes no command needs no Docker (the
 * container `omega deploy --local-docker` builds has none). The lookup itself, and what it trusts, is the same.
 */
const FIRST_USE_DOCKER_SANDBOX_EXECUTION: DockerSandboxExecution = Object.freeze({});
const EXECUTED_VERIFIER_SAFE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const DOCKER_CLI_TRANSPORT_ENV_KEYS = [
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_TLS",
  "DOCKER_TLS_VERIFY",
  "DOCKER_CERT_PATH",
  "DOCKER_API_VERSION"
] as const;
const DOCKER_EXECUTED_VERIFIER_LABEL = "com.futureagi.omega.executed-verifier";
const DOCKER_EXECUTED_VERIFIER_ATTEMPT_LABEL = "com.futureagi.omega.executed-verifier-attempt";
const DOCKER_EXECUTED_VERIFIER_CONTAINER_LABEL = "com.futureagi.omega.executed-verifier-container";
const DOCKER_SOURCE_SANDBOX_LABEL = "com.futureagi.omega.docker-sandbox";
const DOCKER_SOURCE_RUN_LABEL = "com.futureagi.omega.docker-sandbox-run";

interface DockerCli {
  readonly executable: string; readonly runtime: ContainerRuntime;
  run(command: SandboxRunCommand): Promise<SandboxCommandResult>;
}

class ValidatedDockerExecutable {
  private readonly resolvedPath: string | undefined; private readonly linkTarget: string | undefined; // the file a default executable links to
  private readonly expectedSha256: string | undefined;
  private readonly expectedDevice: string | undefined;
  private readonly expectedInode: string | undefined;
  /** What the executable is: known at once by the name `podman`, else asked after each check of the file. */
  private answer: ContainerRuntimeAnswer | undefined;
  private readonly userHome = containerCliHome(hostVariable("HOME"));
  private lastVerifiedSignature: string | undefined;
  /** The default lookup's refusal at construction, kept to be thrown where the executable is first needed. */
  private readonly deferredRefusal: unknown;

  constructor(configured: string | DockerExecutableTrust | undefined, deferDefaultRefusal = false, runtime: ContainerRuntimePreference = "auto", private readonly root?: string) {
    if (configured === undefined) {
      let resolved: ResolvedDefaultDockerExecutable | undefined;
      try {
        resolved = resolveDefaultDockerExecutable(runtime, root);
      } catch (error) {
        if (!deferDefaultRefusal) throw error;
        this.deferredRefusal = error;
      }
      this.resolvedPath = resolved?.path; this.linkTarget = resolved?.resolvedPath;
      if (resolved?.runtime === "podman") this.answer = { runtime: "podman" };
      this.expectedSha256 = undefined;
      this.expectedDevice = resolved?.device;
      this.expectedInode = resolved?.inode;
      return;
    }
    const configuredPath = typeof configured === "string" ? configured : configured.path;
    if (containerRuntimeFromExecutable(configuredPath) === "podman") this.answer = { runtime: "podman" };
    if (
      configuredPath.includes("\0") ||
      !path.isAbsolute(configuredPath) ||
      path.normalize(configuredPath) !== configuredPath
    ) {
      throw new Error("Docker executable must be a normalized absolute path.");
    }
    const sha256 = typeof configured === "string" ? undefined : ownField(configured, "sha256")?.toLowerCase();
    if (sha256 !== undefined && !/^[a-f0-9]{64}$/.test(sha256)) {
      throw new Error("Docker executable SHA-256 must be 64 hexadecimal characters.");
    }
    const fileIdentity = typeof configured === "string" ? undefined : ownField(configured, "fileIdentity"), pinned = typeof configured !== "string" &&
      (ownField(configured, "sha256") !== undefined || fileIdentity !== undefined);
    const resolvedSymlink = resolveConfiguredDockerExecutableSymlink(configuredPath, pinned);
    if (resolvedSymlink !== undefined) {
      this.resolvedPath = resolvedSymlink.path;
      this.expectedSha256 = undefined;
      this.expectedDevice = resolvedSymlink.device;
      this.expectedInode = resolvedSymlink.inode;
      return;
    }
    this.resolvedPath = configuredPath;
    this.expectedSha256 = sha256;
    this.expectedDevice = fileIdentity === undefined
      ? undefined
      : String(fileIdentity.device);
    this.expectedInode = fileIdentity === undefined
      ? undefined
      : String(fileIdentity.inode);
  }

  /** What the trusted executable is. Only {@link verifyBeforeInvocation} finds out, so nothing can act on a guess before it. */
  get runtime(): ContainerRuntime {
    if (this.answer === undefined) throw new Error("The container runtime was used before its executable was checked.");
    return this.answer.runtime;
  }

  /**
   * The HOME it runs with: the user's own. Podman reads its configuration and its images there (Docker's configuration
   * comes from the private `DOCKER_CONFIG`), so a folder other users can write, such as `/tmp`, will not do; nor will one
   * in the workspace, with which Podman is refused. Undefined when Docker is to use the private folder made for the call:
   * the user has no home, or it is in the workspace.
   */
  get home(): string | undefined {
    const home = this.userHome;
    return this.runtime === "docker" && home !== undefined && insideRoot(this.root, pathsFollowed(home)) ? undefined : home;
  }

  /** The trusted executable's path; throws the default lookup's refusal when construction kept one. */
  get path(): string {
    this.assertResolved();
    return this.resolvedPath!;
  }

  /** Throws the refusal construction kept, if any (the error a direct `new DockerSandbox` throws, raised at first use), or Podman's over its home folder. */
  assertResolved(): void {
    if (this.resolvedPath === undefined) throw this.deferredRefusal;
    if (this.answer !== undefined) refusePodmanHomeInside(this.root, this.userHome, this.answer);
  }

  /** Checks that the executable is still the trusted file, then what it is and that its settings are safe to use. */
  async verifyBeforeInvocation(): Promise<void> {
    await this.verifyFile();
    this.answer = askContainerRuntime(this.path, this.root);
    this.assertResolved();
  }

  private async verifyFile(): Promise<void> {
    let before: BigIntStats;
    // A refusal kept from construction is thrown here, before any check, as the lookup's own error.
    const executable = this.linkTarget ?? this.path; if (this.linkTarget !== undefined && await realpath(this.path).catch((error: unknown) => { throw dockerExecutableRefusal.inaccessible(this.path, error); }) !== this.linkTarget) throw dockerExecutableRefusal.identityChanged(this.path);
    try {
      await access(executable, fsConstants.X_OK);
      before = await lstat(executable, { bigint: true });
    } catch (error) {
      throw dockerExecutableRefusal.inaccessible(this.path, error);
    }
    if (!before.isFile() || before.isSymbolicLink()) {
      throw dockerExecutableRefusal.notRegularFile(this.path);
    }
    if (this.expectedDevice !== undefined &&
        (before.dev.toString() !== this.expectedDevice || before.ino.toString() !== this.expectedInode)) {
      throw dockerExecutableRefusal.identityChanged(this.path);
    }
    const signature = dockerExecutableStatSignature(before);
    if (this.expectedSha256 === undefined || signature === this.lastVerifiedSignature) return;
    const digest = await hashStableDockerExecutable(this.path, before);
    if (digest !== this.expectedSha256) {
      throw dockerExecutableRefusal.digestMismatch(this.path);
    }
    this.lastVerifiedSignature = signature;
  }
}

interface ResolvedDefaultDockerExecutable {
  readonly path: string; readonly resolvedPath: string;
  readonly runtime: ContainerRuntime;
  readonly device: string;
  readonly inode: string;
}

function resolveDefaultDockerExecutable(runtime: ContainerRuntimePreference, root?: string): ResolvedDefaultDockerExecutable {
  const resolved = resolveDefaultContainerRuntimeExecutable({ PATH: hostVariable("PATH"), OMEGA_CONTAINER_RUNTIME: runtime }, root === undefined ? {} : { root });
  return { path: resolved.path, resolvedPath: resolved.resolvedPath, runtime: resolved.runtime, device: resolved.device, inode: resolved.inode };
}

function dockerExecutableStatSignature(metadata: BigIntStats): string {
  return [
    metadata.dev,
    metadata.ino,
    metadata.size,
    metadata.mode,
    metadata.mtimeNs,
    metadata.ctimeNs
  ].join(":");
}

async function hashStableDockerExecutable(executable: string, expected: BigIntStats): Promise<string> {
  const noFollow = process.platform === "win32" ? 0 : fsConstants.O_NOFOLLOW;
  const handle = await open(executable, fsConstants.O_RDONLY | noFollow);
  try {
    const before = await handle.stat({ bigint: true });
    if (!stableWorkspaceMetadataEqual(expected, before)) {
      throw new Error("Trusted Docker executable changed before hashing.");
    }
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(128 * 1024);
    let position = 0;
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    const pathAfter = await lstat(executable, { bigint: true });
    if (!stableWorkspaceMetadataEqual(expected, after) || !stableWorkspaceMetadataEqual(expected, pathAfter)) {
      throw new Error("Trusted Docker executable changed while hashing.");
    }
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

interface CapturedDockerCliTransport {
  readonly environment: Readonly<Record<string, string>>;
  readonly sourceConfigRoot: string | undefined;
  readonly explicitContext: string | undefined;
  readonly dockerHostConfigured: boolean;
}

interface DockerContainerIdentity {
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
}

function randomDockerOwnershipId(): string {
  return randomBytes(16).toString("hex");
}

function dockerContainerLabelArgs(container: DockerContainerIdentity): string[] {
  return Object.entries(container.labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]);
}

function captureDockerCliTransport(): CapturedDockerCliTransport {
  const environment: Record<string, string> = {};
  for (const key of DOCKER_CLI_TRANSPORT_ENV_KEYS) {
    const value = hostVariable(key);
    if (value !== undefined) environment[key] = value;
  }
  return {
    environment,
    sourceConfigRoot: sourceDockerCliConfigRoot(),
    explicitContext: nonEmptyDockerContextName(hostVariable("DOCKER_CONTEXT")),
    dockerHostConfigured: hostVariable("DOCKER_HOST") !== undefined
  };
}

function isolatedDockerCliEnvironment(
  dockerConfigRoot: string,
  transport: CapturedDockerCliTransport,
  home: string | undefined
): Record<string, string> {
  const env: Record<string, string> = {
    HOME: home ?? dockerConfigRoot,
    PATH: CONTAINER_CLI_PATH,
    TMPDIR: "/tmp",
    TMP: "/tmp",
    TEMP: "/tmp",
    DOCKER_CONFIG: dockerConfigRoot
  };
  Object.assign(env, transport.environment);
  return env;
}

async function createIsolatedDockerCliConfig(
  attemptRoot: string,
  transport: CapturedDockerCliTransport
): Promise<string> {
  const isolatedConfigRoot = path.join(attemptRoot, "docker-cli");
  await mkdir(isolatedConfigRoot, { recursive: true, mode: 0o700 });

  const contextName = transport.explicitContext ?? (
    !transport.dockerHostConfigured
      ? await readDockerCurrentContext(transport.sourceConfigRoot)
      : undefined
  );
  if (contextName !== undefined && contextName !== "default") {
    if (transport.sourceConfigRoot === undefined) {
      throw new Error("Unable to preserve the selected Docker context in the isolated verifier CLI config.");
    }
    await copyDockerContextTransport(transport.sourceConfigRoot, isolatedConfigRoot, contextName);
  }

  const minimalConfig = contextName === undefined ? {} : { currentContext: contextName };
  await writeFile(
    path.join(isolatedConfigRoot, "config.json"),
    `${JSON.stringify(minimalConfig)}\n`,
    { encoding: "utf8", mode: 0o600 }
  );
  return isolatedConfigRoot;
}

class EphemeralIsolatedDockerCli implements DockerCli {
  constructor(
    private readonly sourceRoot: string,
    private readonly transport: CapturedDockerCliTransport,
    private readonly trustedExecutable: ValidatedDockerExecutable
  ) {}

  get executable(): string {
    return this.trustedExecutable.path;
  } get runtime(): ContainerRuntime { return this.trustedExecutable.runtime; }

  async run(command: SandboxRunCommand): Promise<SandboxCommandResult> {
    if (command.command !== this.executable) {
      throw new Error("Docker CLI invocation did not use the configured trusted executable.");
    }
    const invocationRoot = await createDockerCliInvocationRoot(this.sourceRoot);
    let result: SandboxCommandResult | undefined;
    let commandFailure: unknown;
    try {
      const configRoot = await createIsolatedDockerCliConfig(invocationRoot, this.transport);
      await this.trustedExecutable.verifyBeforeInvocation();
      const local = dockerCliRunnerSandbox({
        mode: "local",
        root: invocationRoot,
        commandAllowlist: [this.executable],
        inheritEnv: false,
        env: isolatedDockerCliEnvironment(configRoot, this.transport, this.trustedExecutable.home)
      }, this.executable);
      result = await local.run(command);
    } catch (error) {
      commandFailure = error;
    }

    let cleanupFailure: unknown;
    try {
      await removeAndVerifyPathAbsent(invocationRoot);
    } catch (error) {
      cleanupFailure = error;
    }
    if (commandFailure !== undefined && cleanupFailure !== undefined) {
      throw new AggregateError(
        [commandFailure, cleanupFailure],
        "Docker CLI invocation failed and its isolated configuration could not be removed."
      );
    }
    if (commandFailure !== undefined) throw commandFailure;
    if (cleanupFailure !== undefined) throw cleanupFailure;
    return result!;
  }
}

/**
 * The LocalSandbox a {@link DockerCli} runs DockerSandbox's own docker CLI argv through: `commandAllowlist` names the
 * trusted docker executable alone, and the argv is not read by the agent's allowlist guard ({@link DOCKER_CLI_RUNNER_SANDBOXES}).
 */
function dockerCliRunnerSandbox(policy: LocalSandboxPolicy, executable: string): LocalSandbox {
  const sandbox = markDockerCliSandbox(new LocalSandbox(policy), executable);
  DOCKER_CLI_RUNNER_SANDBOXES.add(sandbox);
  return sandbox;
}

class ConfiguredLocalDockerCli implements DockerCli {
  constructor(
    private readonly trustedExecutable: ValidatedDockerExecutable,
    private readonly local: LocalSandbox
  ) {}

  get executable(): string {
    return this.trustedExecutable.path;
  } get runtime(): ContainerRuntime { return this.trustedExecutable.runtime; }

  async run(command: SandboxRunCommand): Promise<SandboxCommandResult> {
    if (command.command !== this.executable) {
      throw new Error("Docker CLI invocation did not use the configured trusted executable.");
    }
    await this.trustedExecutable.verifyBeforeInvocation();
    return this.local.run(command);
  }
}

async function createDockerCliInvocationRoot(sourceRoot: string): Promise<string> {
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(path.resolve(sourceRoot));
  } catch {
    canonicalRoot = path.resolve(sourceRoot);
  }
  const gitRoot = await findContainingGitRoot(canonicalRoot);
  const safeParent = gitRoot !== undefined && path.resolve(gitRoot) !== canonicalRoot
    ? gitRoot
    : path.dirname(canonicalRoot);
  const tempRoot = path.join(safeParent, ".omega", "tmp", "docker-cli");
  await mkdir(tempRoot, { recursive: true });
  return mkdtemp(path.join(tempRoot, "invocation-"));
}

function sourceDockerCliConfigRoot(): string | undefined {
  const configured = hostVariable("DOCKER_CONFIG");
  if (configured !== undefined && configured.trim() !== "") return path.resolve(configured);
  const home = hostVariable("HOME");
  return home === undefined || home.trim() === "" ? undefined : path.join(path.resolve(home), ".docker");
}

function nonEmptyDockerContextName(value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  return value;
}

async function readDockerCurrentContext(configRoot: string | undefined): Promise<string | undefined> {
  if (configRoot === undefined) return undefined;
  let contents: string;
  try {
    contents = await readFile(path.join(configRoot, "config.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents) as unknown;
  } catch {
    throw new Error("Unable to read Docker daemon selection from the host CLI config.");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Unable to read Docker daemon selection from the host CLI config.");
  }
  const currentContext = (parsed as { readonly currentContext?: unknown }).currentContext;
  if (currentContext === undefined || currentContext === "") return undefined;
  if (typeof currentContext !== "string") {
    throw new Error("Unable to read Docker daemon selection from the host CLI config.");
  }
  return currentContext;
}

async function copyDockerContextTransport(
  sourceConfigRoot: string,
  isolatedConfigRoot: string,
  contextName: string
): Promise<void> {
  const contextId = createHash("sha256").update(contextName).digest("hex");
  const sourceMetadataPath = path.join(sourceConfigRoot, "contexts", "meta", contextId, "meta.json");
  const metadataStats = await lstat(sourceMetadataPath);
  if (!metadataStats.isFile()) {
    throw new Error("Selected Docker context metadata is not a regular file.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(sourceMetadataPath, "utf8")) as unknown;
  } catch {
    throw new Error("Selected Docker context metadata is invalid.");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Selected Docker context metadata is invalid.");
  }
  const metadata = parsed as {
    readonly Name?: unknown;
    readonly Endpoints?: unknown;
  };
  if (metadata.Name !== contextName || metadata.Endpoints === null ||
      typeof metadata.Endpoints !== "object" || Array.isArray(metadata.Endpoints)) {
    throw new Error("Selected Docker context metadata is invalid.");
  }
  const dockerEndpoint = (metadata.Endpoints as { readonly docker?: unknown }).docker;
  if (dockerEndpoint === null || typeof dockerEndpoint !== "object" || Array.isArray(dockerEndpoint)) {
    throw new Error("Selected Docker context metadata is invalid.");
  }
  const endpoint = dockerEndpoint as { readonly Host?: unknown; readonly SkipTLSVerify?: unknown };
  if (typeof endpoint.Host !== "string" || endpoint.Host.length === 0 ||
      (endpoint.SkipTLSVerify !== undefined && typeof endpoint.SkipTLSVerify !== "boolean")) {
    throw new Error("Selected Docker context metadata is invalid.");
  }

  const targetMetadataDirectory = path.join(isolatedConfigRoot, "contexts", "meta", contextId);
  await mkdir(targetMetadataDirectory, { recursive: true, mode: 0o700 });
  await writeFile(
    path.join(targetMetadataDirectory, "meta.json"),
    JSON.stringify({
      Name: contextName,
      Metadata: {},
      Endpoints: {
        docker: {
          Host: endpoint.Host,
          SkipTLSVerify: endpoint.SkipTLSVerify ?? false
        }
      }
    }),
    { encoding: "utf8", mode: 0o600 }
  );

  const sourceTlsDirectory = path.join(sourceConfigRoot, "contexts", "tls", contextId, "docker");
  const targetTlsDirectory = path.join(isolatedConfigRoot, "contexts", "tls", contextId, "docker");
  for (const filename of ["ca.pem", "cert.pem", "key.pem"] as const) {
    const source = path.join(sourceTlsDirectory, filename);
    let sourceStats;
    try {
      sourceStats = await lstat(source);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (!sourceStats.isFile()) {
      throw new Error("Selected Docker context TLS material is not a regular file.");
    }
    await mkdir(targetTlsDirectory, { recursive: true, mode: 0o700 });
    const target = path.join(targetTlsDirectory, filename);
    await copyFile(source, target);
    await chmod(target, sourceStats.mode & 0o777);
  }
}

interface DockerSandboxSourceRun {
  readonly container: DockerContainerIdentity;
  beginAmbiguousCleanup(cleanup: DockerContainerCleanupTarget): Promise<void>;
  retainCleanupContainerId(containerId: string): void;
  completeAmbiguousCleanup(): void;
  failAmbiguousCleanup(error: unknown): void;
  release(): Promise<void>;
}

interface DockerSandboxSnapshotLease {
  beginCopy(signal?: AbortSignal): Promise<void>;
  release(): Promise<void>;
}

interface DockerSandboxFileOperationLease {
  release(): Promise<void>;
}

type DockerSandboxSourceRunAcquisition =
  | { readonly kind: "ready"; readonly run: DockerSandboxSourceRun }
  | { readonly kind: "stopped"; readonly result: SandboxCommandResult };

interface DockerSandboxSourceRunAcquisitionOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs: number;
}

type DockerSandboxGateWaitResult = "changed" | "cancelled" | "timed-out";

interface BoundedDockerOperation {
  readonly deadlineAt: number;
  readonly timeoutMessage: string;
  readonly signal?: AbortSignal;
}

interface OwnedAbortDeadline extends BoundedDockerOperation {
  dispose(): void;
}

interface AttachedDockerCommandOptions {
  readonly docker: DockerCli;
  readonly container: DockerContainerIdentity;
  readonly containerId: string;
  readonly lifecycleOperation: BoundedDockerOperation;
  readonly runtimeTimeoutMs: number;
  /** The command's output cap, applied to the attached `docker start` the way a local command's is. */
  readonly maxOutputBytes: number;
  readonly stdin?: string;
  readonly signal?: AbortSignal;
  readonly onStdoutChunk?: (chunk: string) => void | Promise<void>;
  readonly onStderrChunk?: (chunk: string) => void | Promise<void>;
}

type AttachedDockerStartOutcome =
  | { readonly kind: "result"; readonly result: SandboxCommandResult }
  | { readonly kind: "error"; readonly error: unknown };

class AttachedDockerRuntimeControl {
  private runtimeTimer: ReturnType<typeof setTimeout> | undefined;
  private runtimeTimedOut = false;
  private readonly controller = new AbortController();
  private readonly onExternalAbort = (): void => this.controller.abort(this.externalSignal?.reason);

  constructor(private readonly externalSignal: AbortSignal | undefined) {
    if (externalSignal?.aborted) this.onExternalAbort();
    else externalSignal?.addEventListener("abort", this.onExternalAbort, { once: true });
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  startRuntimeDeadline(timeoutMs: number): void {
    if (timeoutMs === 0 || this.controller.signal.aborted) return;
    this.runtimeTimer = setTimeout(() => {
      this.runtimeTimedOut = true;
      this.controller.abort(new Error("Docker command runtime timed out."));
    }, timeoutMs);
  }

  abortForLifecycle(error: unknown): void {
    this.controller.abort(error);
  }

  normalize(result: SandboxCommandResult, timeoutMs: number): SandboxCommandResult {
    if (!this.runtimeTimedOut) return { ...result, timeoutMs };
    return {
      exitCode: 124,
      stdout: result.stdout,
      stderr: "Docker command runtime timed out.",
      timedOut: true,
      timeoutMs
    };
  }

  dispose(): void {
    if (this.runtimeTimer !== undefined) clearTimeout(this.runtimeTimer);
    this.externalSignal?.removeEventListener("abort", this.onExternalAbort);
  }
}

async function runAttachedDockerCommand(
  options: AttachedDockerCommandOptions
): Promise<SandboxCommandResult> {
  const runtime = new AttachedDockerRuntimeControl(options.signal);
  const monitorStop = new AbortController();
  const monitorSignal = combineAbortSignals([options.lifecycleOperation.signal, monitorStop.signal]);
  const monitorOperation: BoundedDockerOperation = {
    ...options.lifecycleOperation,
    signal: monitorSignal.signal
  };
  let startSettled = false;
  const startPromise = options.docker.run({
    command: options.docker.executable,
    args: ["start", "--attach", ...(options.stdin !== undefined ? ["--interactive"] : []), options.containerId],
    timeoutMs: 0,
    maxOutputBytes: options.maxOutputBytes,
    signal: runtime.signal,
    ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
    ...(options.onStdoutChunk !== undefined ? { onStdoutChunk: options.onStdoutChunk } : {}),
    ...(options.onStderrChunk !== undefined ? { onStderrChunk: options.onStderrChunk } : {})
  });
  const startOutcome: Promise<AttachedDockerStartOutcome> = startPromise.then(
    (result): AttachedDockerStartOutcome => {
      startSettled = true;
      monitorStop.abort(new Error("Docker start transition monitor stopped."));
      return { kind: "result", result };
    },
    (error: unknown): AttachedDockerStartOutcome => {
      startSettled = true;
      monitorStop.abort(new Error("Docker start transition monitor stopped."));
      return { kind: "error", error };
    }
  );
  const transitionOutcome = waitForDockerContainerRunning(
    options.docker,
    options.container,
    options.containerId,
    monitorOperation,
    () => startSettled
  ).then(
    () => ({ kind: "running" as const }),
    (error: unknown) => ({ kind: "transition-error" as const, error })
  );

  try {
    const first = await Promise.race([startOutcome, transitionOutcome]);
    if (first.kind === "result") {
      await transitionOutcome;
      return runtime.normalize(first.result, options.runtimeTimeoutMs);
    }
    if (first.kind === "error") {
      await transitionOutcome;
      throw first.error;
    }
    if (first.kind === "transition-error") {
      runtime.abortForLifecycle(first.error);
      const stopped = await startOutcome;
      if (options.signal?.aborted) {
        if (stopped.kind === "error") throw stopped.error;
        return runtime.normalize(stopped.result, options.runtimeTimeoutMs);
      }
      if (Date.now() >= options.lifecycleOperation.deadlineAt ||
          errorMessage(first.error).includes(options.lifecycleOperation.timeoutMessage)) {
        return {
          exitCode: 124,
          stdout: stopped.kind === "result" ? stopped.result.stdout : "",
          stderr: options.lifecycleOperation.timeoutMessage,
          timedOut: true,
          timeoutMs: options.runtimeTimeoutMs
        };
      }
      throw first.error;
    }

    runtime.startRuntimeDeadline(options.runtimeTimeoutMs);
    const completed = await startOutcome;
    if (completed.kind === "error") throw completed.error;
    return runtime.normalize(completed.result, options.runtimeTimeoutMs);
  } finally {
    monitorStop.abort(new Error("Docker start transition monitor stopped."));
    monitorSignal.dispose();
    runtime.dispose();
  }
}

async function waitForDockerContainerRunning(
  docker: DockerCli,
  container: DockerContainerIdentity,
  containerId: string,
  operation: BoundedDockerOperation,
  startSettled: () => boolean
): Promise<void> {
  while (!startSettled()) {
    const observed = await inspectKnownDockerContainer(docker, container, containerId, operation);
    if (startSettled()) return;
    if (observed.kind === "owned" && observed.running === true) return;
    if (observed.kind === "absent") {
      throw new Error(`Docker container ${containerId} disappeared during start transition.`);
    }
    if (observed.kind === "foreign") {
      throw new Error(`Docker container ${containerId} changed ownership during start transition.`);
    }
    await waitForDockerDaemonPoll(operation);
  }
}

function combineAbortSignals(signals: readonly (AbortSignal | undefined)[]): {
  readonly signal: AbortSignal;
  dispose(): void;
} {
  const controller = new AbortController();
  const listeners = new Map<AbortSignal, () => void>();
  for (const signal of signals) {
    if (signal === undefined) continue;
    const onAbort = (): void => controller.abort(signal.reason);
    listeners.set(signal, onAbort);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    dispose: () => {
      for (const [signal, listener] of listeners) signal.removeEventListener("abort", listener);
    }
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function createAbortDeadline(
  signal: AbortSignal | undefined,
  timeoutMs: number,
  timeoutMessage: string
): OwnedAbortDeadline {
  const controller = new AbortController();
  const onAbort = (): void => controller.abort(signal?.reason);
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error(timeoutMessage)), timeoutMs);
  return {
    deadlineAt: Date.now() + timeoutMs,
    timeoutMessage,
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  };
}

function boundedDockerCommandOptions(operation: BoundedDockerOperation): {
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
} {
  if (operation.signal?.aborted) throw executedVerificationStagingCancellationError(operation.signal);
  const remainingMs = operation.deadlineAt - Date.now();
  if (remainingMs <= 0) throw new Error(operation.timeoutMessage);
  return {
    timeoutMs: Math.max(1, Math.min(DOCKER_RESOURCE_COMMAND_TIMEOUT_MS, remainingMs)),
    ...(operation.signal !== undefined ? { signal: operation.signal } : {})
  };
}

/**
 * Like {@link boundedDockerCommandOptions}, for `docker create` alone: the whole remaining start budget, without the
 * 5-second cap of a resource command, because creating a container may first pull its image.
 */
function dockerCreateCommandOptions(operation: BoundedDockerOperation): {
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
} {
  if (operation.signal?.aborted) throw executedVerificationStagingCancellationError(operation.signal);
  const remainingMs = operation.deadlineAt - Date.now();
  if (remainingMs <= 0) throw new Error(operation.timeoutMessage);
  return {
    timeoutMs: Math.max(1, remainingMs),
    ...(operation.signal !== undefined ? { signal: operation.signal } : {})
  };
}

function boundedDockerCommandOptionsAllowAborted(operation: BoundedDockerOperation): {
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
} {
  const remainingMs = operation.deadlineAt - Date.now();
  if (remainingMs <= 0) throw new Error(operation.timeoutMessage);
  return {
    timeoutMs: Math.max(1, Math.min(DOCKER_RESOURCE_COMMAND_TIMEOUT_MS, remainingMs)),
    ...(operation.signal !== undefined ? { signal: operation.signal } : {})
  };
}

function throwIfBoundedDockerOperationStopped(operation: BoundedDockerOperation | undefined): void {
  if (operation === undefined) return;
  if (operation.signal?.aborted) throw executedVerificationStagingCancellationError(operation.signal);
  if (Date.now() >= operation.deadlineAt) throw new Error(operation.timeoutMessage);
}

interface CrossProcessSourceRootLeaseToken {
  release(): Promise<void>;
}

interface CrossProcessSourceRootLeaseOwner {
  readonly canonicalRoot: string;
  readonly pid: number;
  readonly processStartedAtMs: number;
  readonly nonce: string;
}

const dockerSandboxProcessLeaseOwner = {
  pid: process.pid,
  processStartedAtMs: Math.max(0, Math.floor(Date.now() - process.uptime() * 1_000)),
  nonce: randomDockerOwnershipId()
};

class CrossProcessSourceRootLease {
  private readonly rootHash: string;
  private lockPath: string | undefined;
  private lockParents: readonly string[] = [];
  private references = 0;
  private transition: Promise<void> = Promise.resolve();

  constructor(private readonly canonicalRoot: string) {
    this.rootHash = createHash("sha256").update(canonicalRoot).digest("hex");
  }

  acquire(): Promise<CrossProcessSourceRootLeaseToken> {
    return this.serialize(async () => {
      if (this.references === 0) await this.acquirePhysicalLease();
      this.references += 1;
      let released = false;
      return {
        release: async () => {
          if (released) return;
          released = true;
          await this.serialize(async () => {
            if (this.references <= 0) throw new Error("Source-root lease reference count underflow.");
            this.references -= 1;
            if (this.references === 0) await this.releasePhysicalLease();
          });
        }
      };
    });
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.transition.then(operation, operation);
    this.transition = result.then(() => undefined, () => undefined);
    return result;
  }

  private owner(): CrossProcessSourceRootLeaseOwner {
    return {
      canonicalRoot: this.canonicalRoot,
      pid: dockerSandboxProcessLeaseOwner.pid,
      processStartedAtMs: dockerSandboxProcessLeaseOwner.processStartedAtMs,
      nonce: dockerSandboxProcessLeaseOwner.nonce
    };
  }

  private async acquirePhysicalLease(): Promise<void> {
    const prepared = await prepareCrossProcessSourceRootLeasePath(this.rootHash);
    this.lockPath = prepared.lockPath;
    this.lockParents = prepared.parents;
    try {
      const handle = await openSourceRootLeaseFile(prepared);
      try {
        await handle.writeFile(`${JSON.stringify(this.owner())}\n`, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }

    const existing = await this.readOwner(prepared.lockPath);
    if (this.isCurrentProcessOwner(existing)) return;
    const ownerState = isProcessAlive(existing.pid) ? "live" : "stale";
    throw new Error(
      `DockerSandbox source root has a foreign ${ownerState} lease owned by process ${existing.pid}; ` +
      "cross-process sharing or automatic stale-lease reclamation is unsupported."
    );
  }

  private async releasePhysicalLease(): Promise<void> {
    if (this.lockPath === undefined) {
      throw new Error(`DockerSandbox source-root lease path is missing for ${this.canonicalRoot}.`);
    }
    const existing = await this.readOwner(this.lockPath);
    if (!this.isCurrentProcessOwner(existing)) {
      throw new Error(`Refusing to release a foreign DockerSandbox source-root lease for ${this.canonicalRoot}.`);
    }
    await unlink(this.lockPath);
    for (const parent of [...this.lockParents].reverse()) {
      try {
        await rmdir(parent);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
      }
    }
    this.lockPath = undefined;
    this.lockParents = [];
  }

  private async readOwner(lockPath: string): Promise<CrossProcessSourceRootLeaseOwner> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(lockPath, "utf8")) as unknown;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(`DockerSandbox source-root lease disappeared unexpectedly for ${this.canonicalRoot}.`);
      }
      throw new Error(`DockerSandbox source-root lease is unreadable for ${this.canonicalRoot}.`);
    }
    if (
      parsed === null || typeof parsed !== "object" || Array.isArray(parsed) ||
      (parsed as { canonicalRoot?: unknown }).canonicalRoot !== this.canonicalRoot ||
      !Number.isInteger((parsed as { pid?: unknown }).pid) ||
      typeof (parsed as { processStartedAtMs?: unknown }).processStartedAtMs !== "number" ||
      typeof (parsed as { nonce?: unknown }).nonce !== "string"
    ) {
      throw new Error(`DockerSandbox source-root lease is invalid for ${this.canonicalRoot}.`);
    }
    return parsed as CrossProcessSourceRootLeaseOwner;
  }

  private isCurrentProcessOwner(owner: CrossProcessSourceRootLeaseOwner): boolean {
    return owner.pid === dockerSandboxProcessLeaseOwner.pid &&
      owner.processStartedAtMs === dockerSandboxProcessLeaseOwner.processStartedAtMs &&
      owner.nonce === dockerSandboxProcessLeaseOwner.nonce;
  }
}

async function prepareCrossProcessSourceRootLeasePath(rootHash: string): Promise<{
  readonly lockPath: string;
  readonly parents: readonly string[];
}> {
  const canonicalTempRoot = await realpath(tmpdir());
  const userIdentity = typeof process.getuid === "function" ? String(process.getuid()) : "current-user";
  const privateRoot = path.join(canonicalTempRoot, `.omega-${userIdentity}`);
  const leaseRoot = path.join(privateRoot, "source-root-leases");
  const shardRoot = path.join(leaseRoot, rootHash.slice(0, 4));
  const parents = [privateRoot, leaseRoot, shardRoot];
  await ensurePrivateOwnedLeaseParents(parents);
  return { lockPath: path.join(shardRoot, `${rootHash}.json`), parents };
}

async function ensurePrivateOwnedLeaseDirectory(directory: string): Promise<void> {
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const metadata = await lstat(directory);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error(`DockerSandbox source-root lease parent is not a private directory: ${directory}`);
  }
  if (typeof process.getuid === "function" && metadata.uid !== process.getuid()) {
    throw new Error(`DockerSandbox source-root lease parent is owned by another user: ${directory}`);
  }
  if (process.platform !== "win32" && (metadata.mode & 0o077) !== 0) {
    throw new Error(`DockerSandbox source-root lease parent permissions are not private: ${directory}`);
  }
}

function isProcessAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const DOCKER_SOURCE_COORDINATOR_WAIT_TIMEOUT_MS = 60_000;
const MAX_SHARED_DOCKER_SOURCE_COORDINATORS = 128;
const sharedDockerSourceCoordinators = new Map<string, DockerSandboxSourceContainerState>();

async function sharedDockerSandboxSourceState(root: string): Promise<DockerSandboxSourceContainerState> {
  const canonicalRoot = await realpath(path.resolve(root));
  const existing = sharedDockerSourceCoordinators.get(canonicalRoot);
  if (existing !== undefined) {
    sharedDockerSourceCoordinators.delete(canonicalRoot);
    sharedDockerSourceCoordinators.set(canonicalRoot, existing);
    return existing;
  }
  for (const [candidateRoot, state] of sharedDockerSourceCoordinators) {
    if (sharedDockerSourceCoordinators.size < MAX_SHARED_DOCKER_SOURCE_COORDINATORS) break;
    if (state.isIdle()) sharedDockerSourceCoordinators.delete(candidateRoot);
  }
  if (sharedDockerSourceCoordinators.size >= MAX_SHARED_DOCKER_SOURCE_COORDINATORS) {
    throw new Error("Too many active Docker sandbox source-root coordinators.");
  }
  const created = new DockerSandboxSourceContainerState(canonicalRoot);
  sharedDockerSourceCoordinators.set(canonicalRoot, created);
  return created;
}

class DockerSandboxSourceContainerState {
  readonly sandboxId = randomDockerOwnershipId();
  private readonly rootLease: CrossProcessSourceRootLease;
  private readonly sourceRuns = new Map<string, DockerSandboxSourceRunState>();
  private readonly gateWaiters = new Set<() => void>();
  private snapshotActive = false;
  private snapshotCopying = false;
  private pendingSnapshots = 0;
  private pendingSourceOperations = 0;
  private admissionTurn: "snapshot" | "source" = "snapshot";
  private activeFileOperations = 0;
  private unsafeReaper: Promise<void> | undefined;

  constructor(canonicalRoot: string) {
    this.rootLease = new CrossProcessSourceRootLease(canonicalRoot);
  }

  reapUnsafeRuns(docker: DockerCli): Promise<void> {
    if (this.unsafeReaper !== undefined) return this.unsafeReaper;
    const unsafeRuns = [...this.sourceRuns.values()].filter((run) => run.phase === "unsafe");
    if (unsafeRuns.length === 0) return Promise.resolve();
    const reaper = (async () => {
      const failures: unknown[] = [];
      const deadline = Date.now() + DOCKER_SOURCE_COORDINATOR_WAIT_TIMEOUT_MS;
      while (this.snapshotCopying) {
        const gateResult = await this.waitForGateChange(undefined, deadline);
        if (gateResult === "timed-out") {
          throw new Error("Timed out waiting for an active verifier copy before source cleanup recovery.");
        }
      }
      for (const run of unsafeRuns) {
        if (run.cleanup === undefined) {
          failures.push(new Error(`Source cleanup owner ${run.container.name} has no retry target.`));
          continue;
        }
        run.phase = "settling";
        this.notifyGateChange();
        try {
          await cleanupDockerContainer(docker, run.container, run.cleanup);
          run.phase = "settled";
          this.sourceRuns.delete(run.container.name);
          await run.rootOwnership.release();
        } catch (error) {
          run.phase = "unsafe";
          run.cleanupFailure = error;
          failures.push(error);
        } finally {
          this.notifyGateChange();
        }
      }
      if (failures.length > 0) {
        throw new AggregateError(failures, "Unable to reap unresolved DockerSandbox source containers.");
      }
    })();
    this.unsafeReaper = reaper.then(
      () => { this.unsafeReaper = undefined; },
      (error: unknown) => {
        this.unsafeReaper = undefined;
        throw error;
      }
    );
    return this.unsafeReaper;
  }

  async beginRun(options: DockerSandboxSourceRunAcquisitionOptions): Promise<DockerSandboxSourceRunAcquisition> {
    const deadline = Date.now() + options.timeoutMs;
    if (options.signal?.aborted) {
      return { kind: "stopped", result: sourceGateCancelledResult(options.timeoutMs) };
    }
    const rootOwnership = await this.rootLease.acquire();
    let ownershipTransferred = false;
    let admissionPending = true;
    this.pendingSourceOperations += 1;
    this.notifyGateChange();
    const finishAdmission = (): void => {
      if (!admissionPending) return;
      admissionPending = false;
      this.pendingSourceOperations -= 1;
      if (this.pendingSnapshots > 0) this.admissionTurn = "snapshot";
      this.notifyGateChange();
    };
    try {
      while (this.snapshotActive || (this.pendingSnapshots > 0 && this.admissionTurn === "snapshot")) {
        const gateResult = await this.waitForGateChange(options.signal, deadline);
        if (gateResult === "cancelled") {
          finishAdmission();
          await rootOwnership.release();
          return { kind: "stopped", result: sourceGateCancelledResult(options.timeoutMs) };
        }
        if (gateResult === "timed-out") {
          finishAdmission();
          await rootOwnership.release();
          return { kind: "stopped", result: sourceGateTimedOutResult(options.timeoutMs) };
        }
      }
      if (options.signal?.aborted) {
        finishAdmission();
        await rootOwnership.release();
        return { kind: "stopped", result: sourceGateCancelledResult(options.timeoutMs) };
      }
      if (Date.now() >= deadline) {
        finishAdmission();
        await rootOwnership.release();
        return { kind: "stopped", result: sourceGateTimedOutResult(options.timeoutMs) };
      }
      finishAdmission();
      const runId = randomDockerOwnershipId();
      const container: DockerContainerIdentity = {
        name: `omega-docker-sandbox-${runId}`,
        labels: {
          [DOCKER_SOURCE_SANDBOX_LABEL]: this.sandboxId,
          [DOCKER_SOURCE_RUN_LABEL]: runId
        }
      };
      const state: DockerSandboxSourceRunState = { container, phase: "active", rootOwnership };
      this.sourceRuns.set(container.name, state);
      ownershipTransferred = true;
      let released = false;
      const run: DockerSandboxSourceRun = {
        container,
        beginAmbiguousCleanup: async (cleanup) => {
          state.phase = "settling";
          state.cleanup = cleanup;
          this.notifyGateChange();
          const cleanupDeadline = Date.now() + DOCKER_SOURCE_COORDINATOR_WAIT_TIMEOUT_MS;
          while (this.snapshotCopying) {
            const gateResult = await this.waitForGateChange(undefined, cleanupDeadline);
            if (gateResult === "timed-out") {
              throw new Error("Timed out waiting for an active verifier snapshot copy before source container cleanup.");
            }
          }
        },
        retainCleanupContainerId: (containerId) => {
          state.cleanup = { containerId };
          this.notifyGateChange();
        },
        completeAmbiguousCleanup: () => {
          state.phase = "settled";
          this.notifyGateChange();
        },
        failAmbiguousCleanup: (error) => {
          state.phase = "unsafe";
          state.cleanupFailure = error;
          this.notifyGateChange();
        },
        release: async () => {
          if (released) return;
          released = true;
          if (state.phase !== "unsafe") {
            this.sourceRuns.delete(container.name);
            await state.rootOwnership.release();
          }
          this.notifyGateChange();
        }
      };
      return { kind: "ready", run };
    } catch (error) {
      finishAdmission();
      if (!ownershipTransferred) await rootOwnership.release().catch(() => undefined);
      throw error;
    }
  }

  async beginFileOperation(): Promise<DockerSandboxFileOperationLease> {
    const rootOwnership = await this.rootLease.acquire();
    const deadline = Date.now() + DOCKER_SOURCE_COORDINATOR_WAIT_TIMEOUT_MS;
    let admissionPending = true;
    this.pendingSourceOperations += 1;
    this.notifyGateChange();
    const finishAdmission = (): void => {
      if (!admissionPending) return;
      admissionPending = false;
      this.pendingSourceOperations -= 1;
      if (this.pendingSnapshots > 0) this.admissionTurn = "snapshot";
      this.notifyGateChange();
    };
    try {
      while (this.snapshotActive || (this.pendingSnapshots > 0 && this.admissionTurn === "snapshot")) {
        const gateResult = await this.waitForGateChange(undefined, deadline);
        if (gateResult === "timed-out") {
          throw new Error("Timed out waiting for an active executed-verifier snapshot.");
        }
      }
      finishAdmission();
      this.activeFileOperations += 1;
      let released = false;
      return {
        release: async () => {
          if (released) return;
          released = true;
          this.activeFileOperations -= 1;
          this.notifyGateChange();
          await rootOwnership.release();
        }
      };
    } catch (error) {
      finishAdmission();
      await rootOwnership.release().catch(() => undefined);
      throw error;
    }
  }

  async beginSnapshot(signal?: AbortSignal): Promise<DockerSandboxSnapshotLease> {
    if (signal?.aborted) throw executedVerificationStagingCancellationError(signal);
    const rootOwnership = await this.rootLease.acquire();
    this.pendingSnapshots += 1;
    this.notifyGateChange();
    const deadline = Date.now() + DOCKER_SOURCE_COORDINATOR_WAIT_TIMEOUT_MS;
    let snapshotGranted = false;
    try {
      while (
        this.snapshotActive ||
        this.hasSettlingSourceRun() ||
        this.activeFileOperations > 0 ||
        (this.pendingSourceOperations > 0 && this.admissionTurn === "source")
      ) {
        const gateResult = await this.waitForGateChange(signal, deadline);
        if (gateResult === "cancelled") throw executedVerificationStagingCancellationError(signal!);
        if (gateResult === "timed-out") {
          throw new Error("Timed out waiting for source operations before executed-verifier snapshot.");
        }
      }
      const unsafeRun = [...this.sourceRuns.values()].find((run) => run.phase === "unsafe");
      if (unsafeRun !== undefined) {
        throw new AggregateError(
          [unsafeRun.cleanupFailure],
          `Unable to snapshot while source Docker container cleanup is unresolved: ${unsafeRun.container.name}`
        );
      }
      if (signal?.aborted) throw executedVerificationStagingCancellationError(signal);
      this.snapshotActive = true;
      snapshotGranted = true;
      let released = false;
      let copyStarted = false;
      return {
        beginCopy: async (copySignal?: AbortSignal) => {
          if (released) throw new Error("Executed-verifier snapshot lease was already released.");
          if (copyStarted) throw new Error("Executed-verifier snapshot copy was already started.");
          const copyDeadline = Date.now() + DOCKER_SOURCE_COORDINATOR_WAIT_TIMEOUT_MS;
          while (this.hasSettlingSourceRun()) {
            const gateResult = await this.waitForGateChange(copySignal, copyDeadline);
            if (gateResult === "cancelled") throw executedVerificationStagingCancellationError(copySignal!);
            if (gateResult === "timed-out") {
              throw new Error("Timed out waiting for source container cleanup before executed-verifier copy.");
            }
          }
          const unsafeRun = [...this.sourceRuns.values()].find((run) => run.phase === "unsafe");
          if (unsafeRun !== undefined) {
            throw new AggregateError(
              [unsafeRun.cleanupFailure],
              `Unable to copy while source Docker container cleanup is unresolved: ${unsafeRun.container.name}`
            );
          }
          if (copySignal?.aborted) throw executedVerificationStagingCancellationError(copySignal);
          copyStarted = true;
          this.snapshotCopying = true;
          this.notifyGateChange();
        },
        release: async () => {
          if (released) return;
          released = true;
          this.snapshotCopying = false;
          this.snapshotActive = false;
          this.admissionTurn = this.pendingSourceOperations > 0 ? "source" : "snapshot";
          this.notifyGateChange();
          await rootOwnership.release();
        }
      };
    } finally {
      this.pendingSnapshots -= 1;
      this.notifyGateChange();
      if (!snapshotGranted) await rootOwnership.release().catch(() => undefined);
    }
  }

  activeContainers(): DockerContainerIdentity[] {
    return [...this.sourceRuns.values()]
      .filter((run) => run.phase === "active" || run.phase === "settling")
      .map((run) => run.container);
  }

  isContainerSettling(container: DockerContainerIdentity): boolean {
    return this.sourceRuns.get(container.name)?.phase === "settling";
  }

  markContainerUnsafe(
    container: DockerContainerIdentity,
    cleanup: DockerContainerCleanupTarget,
    failure: unknown
  ): void {
    const run = this.sourceRuns.get(container.name);
    if (run === undefined || run.phase === "settled") return;
    run.phase = "unsafe";
    run.cleanup = cleanup;
    run.cleanupFailure = failure;
    this.notifyGateChange();
  }

  private hasSettlingSourceRun(): boolean {
    return [...this.sourceRuns.values()].some((run) => run.phase === "settling");
  }

  isIdle(): boolean {
    return !this.snapshotActive && this.pendingSnapshots === 0 && this.pendingSourceOperations === 0 &&
      this.activeFileOperations === 0 &&
      this.sourceRuns.size === 0 && this.gateWaiters.size === 0;
  }

  private waitForGateChange(signal: AbortSignal | undefined, deadline: number): Promise<DockerSandboxGateWaitResult> {
    if (signal?.aborted) return Promise.resolve("cancelled");
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return Promise.resolve("timed-out");
    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout>;
      const finish = (result: DockerSandboxGateWaitResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.gateWaiters.delete(waiter);
        signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const waiter = (): void => finish("changed");
      const onAbort = (): void => finish("cancelled");
      timer = setTimeout(() => finish("timed-out"), remainingMs);
      this.gateWaiters.add(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }

  private notifyGateChange(): void {
    const waiters = [...this.gateWaiters];
    this.gateWaiters.clear();
    for (const resolve of waiters) resolve();
  }
}

function sourceGateCancelledResult(timeoutMs: number): SandboxCommandResult {
  return {
    exitCode: 130,
    stdout: "",
    stderr: "Command cancelled while waiting for an executed-verifier snapshot.",
    timedOut: false,
    timeoutMs,
    cancelled: true
  };
}

function sourceGateTimedOutResult(timeoutMs: number): SandboxCommandResult {
  return {
    exitCode: 124,
    stdout: "",
    stderr: "Command timed out while waiting for an executed-verifier snapshot.",
    timedOut: true,
    timeoutMs
  };
}

interface DockerSandboxSourceRunState {
  readonly container: DockerContainerIdentity;
  readonly rootOwnership: CrossProcessSourceRootLeaseToken;
  phase: "active" | "settling" | "settled" | "unsafe";
  cleanup?: DockerContainerCleanupTarget;
  cleanupFailure?: unknown;
}

async function pauseSourceDockerContainers(
  docker: DockerCli,
  state: DockerSandboxSourceContainerState,
  restorationCandidates: SourceDockerContainerRestoration[],
  operation: BoundedDockerOperation
): Promise<void> {
  for (const container of state.activeContainers()) {
    const originalState = await waitForSourceDockerContainerState(docker, state, container, operation);
    if (state.isContainerSettling(container)) continue;
    if (originalState.kind === "stopped") continue;
    if (
      originalState.kind === "absent" &&
      !state.activeContainers().some((active) => active.name === container.name)
    ) {
      continue;
    }
    if (originalState.kind === "foreign") {
      throw new Error(`Docker container ownership mismatch for source sandbox container ${container.name}.`);
    }
    if (originalState.kind !== "running") {
      throw new Error(`Unable to determine source Docker sandbox container state for ${container.name}.`);
    }

    const restoration: SourceDockerContainerRestoration = {
      container,
      containerId: originalState.containerId,
      originalPaused: originalState.paused,
      pauseAttempted: false,
      pauseAmbiguous: false
    };
    restorationCandidates.push(restoration);
    if (originalState.paused) continue;

    // Docker can apply pause after its client reports timeout/failure. Register the restoration
    // obligation above and mark the request before invoking Docker.
    restoration.pauseAttempted = true;
    let result: SandboxCommandResult | undefined;
    try {
      result = await docker.run({
        command: docker.executable,
        args: ["pause", originalState.containerId],
        ...boundedDockerCommandOptions(operation)
      });
    } catch (error) {
      restoration.pauseAmbiguous = true;
      if (operation.signal?.aborted) throw error;
    }
    if (operation.signal?.aborted) {
      restoration.pauseAmbiguous = true;
      throw executedVerificationStagingCancellationError(operation.signal);
    }
    if (
      result === undefined ||
      result.cancelled === true ||
      result.timedOut ||
      result.exitCode !== 0
    ) {
      restoration.pauseAmbiguous = true;
      if (state.isContainerSettling(container)) continue;
      if (!state.activeContainers().some((active) => active.name === container.name)) continue;
      const afterFailedPause = await inspectSourceDockerContainerState(docker, container, operation);
      if (afterFailedPause.kind === "absent" || afterFailedPause.kind === "stopped") continue;
      if (afterFailedPause.kind === "foreign") {
        throw new Error(`Docker container ownership mismatch for source sandbox container ${container.name}.`);
      }
      throw new Error(`Docker pause was not acknowledged for source sandbox container ${container.name}.`);
    }
  }
}

async function unpauseSourceDockerContainers(
  docker: DockerCli,
  sourceState: DockerSandboxSourceContainerState,
  restorationCandidates: readonly SourceDockerContainerRestoration[],
  operation: BoundedDockerOperation
): Promise<void> {
  const failures: unknown[] = [];
  for (const restoration of [...restorationCandidates].reverse()) {
    let restored = false;
    let convergenceFailure: unknown;
    try {
      restored = await convergeSourceDockerContainerState(docker, restoration, operation);
    } catch (error) {
      convergenceFailure = error;
    }
    if (restored) continue;

    const restorationFailure = new Error(
      `Unable to restore source Docker sandbox container ${restoration.container.name} to its original pause state.`
    );
    const restoreFailures = convergenceFailure === undefined
      ? [restorationFailure]
      : [restorationFailure, convergenceFailure];
    try {
      await forceRemoveDockerContainerAndVerifyAbsent(docker, restoration.container, {}, operation);
      failures.push(
        restoreFailures.length === 1
          ? restorationFailure
          : new AggregateError(restoreFailures, restorationFailure.message)
      );
    } catch (cleanupFailure) {
      const unresolved = new AggregateError(
        [...restoreFailures, cleanupFailure],
        `Unable to restore or remove source Docker sandbox container ${restoration.container.name}.`
      );
      sourceState.markContainerUnsafe(
        restoration.container,
        { containerId: restoration.containerId },
        unresolved
      );
      failures.push(unresolved);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, "Unable to restore source Docker sandbox containers after verifier snapshot.");
  }
}

interface SourceDockerContainerRestoration {
  readonly container: DockerContainerIdentity;
  readonly containerId: string;
  readonly originalPaused: boolean;
  pauseAttempted: boolean;
  pauseAmbiguous: boolean;
}

type SourceDockerContainerState =
  | { readonly kind: "running"; readonly containerId: string; readonly paused: boolean }
  | { readonly kind: "stopped"; readonly containerId: string }
  | { readonly kind: "absent" }
  | { readonly kind: "foreign" }
  | { readonly kind: "unknown" };

async function waitForSourceDockerContainerState(
  docker: DockerCli,
  sourceState: DockerSandboxSourceContainerState,
  container: DockerContainerIdentity,
  operation: BoundedDockerOperation
): Promise<SourceDockerContainerState> {
  let observed: SourceDockerContainerState = { kind: "unknown" };
  for (let attempt = 0; attempt < DOCKER_DAEMON_POLL_ATTEMPTS; attempt += 1) {
    observed = await inspectSourceDockerContainerState(docker, container, operation);
    if (observed.kind === "running" || observed.kind === "stopped" || observed.kind === "foreign") {
      return observed;
    }
    if (
      observed.kind === "absent" &&
      !sourceState.activeContainers().some((active) => active.name === container.name)
    ) {
      return observed;
    }
    if (attempt + 1 < DOCKER_DAEMON_POLL_ATTEMPTS) await waitForDockerDaemonPoll(operation);
  }
  return observed;
}

async function inspectSourceDockerContainerState(
  docker: DockerCli,
  container: DockerContainerIdentity,
  operation?: BoundedDockerOperation
): Promise<SourceDockerContainerState> {
  const observed = await inspectOwnedDockerContainer(docker, container, operation);
  if (observed.kind !== "owned") return observed;
  if (observed.running === true && typeof observed.paused === "boolean") {
    return { kind: "running", containerId: observed.containerId, paused: observed.paused };
  }
  if (observed.running === false) return { kind: "stopped", containerId: observed.containerId };
  return { kind: "unknown" };
}

async function convergeSourceDockerContainerState(
  docker: DockerCli,
  restoration: SourceDockerContainerRestoration,
  operation: BoundedDockerOperation
): Promise<boolean> {
  if (restoration.pauseAttempted && !restoration.originalPaused) {
    await requestSourceDockerContainerPauseState(docker, restoration.container, false, operation);
  }

  const requiredStableObservations = restoration.pauseAmbiguous
    ? DOCKER_AMBIGUOUS_STABILITY_POLLS
    : 1;
  const maxAttempts = restoration.pauseAmbiguous
    ? DOCKER_DAEMON_POLL_ATTEMPTS + requiredStableObservations
    : DOCKER_DAEMON_POLL_ATTEMPTS;
  const stabilityWindowMs = (requiredStableObservations - 1) * DOCKER_DAEMON_POLL_INTERVAL_MS;
  let stableObservations = 0;
  let stableSince: number | undefined;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const observed = await inspectSourceDockerContainerState(docker, restoration.container, operation);
    if (observed.kind === "absent" || observed.kind === "stopped") return true;
    if (observed.kind === "foreign") return false;
    if (observed.kind === "running" && observed.paused === restoration.originalPaused) {
      const observedAt = performance.now();
      stableSince ??= observedAt;
      stableObservations += 1;
      if (stableObservations >= requiredStableObservations && observedAt - stableSince >= stabilityWindowMs) {
        return true;
      }
      // Inspection work and delayed timer delivery count toward the stability window. Adding a
      // fresh interval after each response compounds that latency across every observation.
      // Keep both the full observation count and elapsed window, on a monotonic cadence.
      if (attempt + 1 < maxAttempts) {
        await waitForDockerDaemonPoll(
          operation,
          stableSince + stableObservations * DOCKER_DAEMON_POLL_INTERVAL_MS - performance.now()
        );
      }
      continue;
    }

    stableObservations = 0;
    stableSince = undefined;
    if (observed.kind === "running") {
      const acknowledged = await requestSourceDockerContainerPauseState(
        docker,
        restoration.container,
        restoration.originalPaused,
        operation
      );
      if (acknowledged) continue;
    }
    if (attempt + 1 < maxAttempts) await waitForDockerDaemonPoll(operation);
  }
  return false;
}

async function requestSourceDockerContainerPauseState(
  docker: DockerCli,
  container: DockerContainerIdentity,
  paused: boolean,
  operation: BoundedDockerOperation
): Promise<boolean> {
  try {
    const observed = await inspectSourceDockerContainerState(docker, container, operation);
    if (observed.kind === "absent" || observed.kind === "stopped") return true;
    if (observed.kind !== "running") return false;
    const result = await docker.run({
      command: docker.executable,
      args: [paused ? "pause" : "unpause", observed.containerId],
      ...boundedDockerCommandOptions(operation)
    });
    return result.exitCode === 0 && result.cancelled !== true && !result.timedOut;
  } catch {
    return false;
  }
}

type DockerOwnedContainerObservation =
  | {
      readonly kind: "owned";
      readonly containerId: string;
      readonly running: boolean | undefined;
      readonly paused: boolean | undefined;
    }
  | { readonly kind: "absent" }
  | { readonly kind: "foreign" }
  | { readonly kind: "unknown" };

const DOCKER_CONTAINER_IDENTITY_INSPECT_FORMAT =
  "[{{json .Id}},{{json .Config.Labels}},{{json .State}}]";

function parseDockerCreatedContainerId(stdout: string): string | undefined {
  const candidate = stdout.trim();
  return /^[a-f0-9]{64}$/.test(candidate) ? candidate : undefined;
}

async function validateCreatedDockerContainer(
  docker: DockerCli,
  container: DockerContainerIdentity,
  containerId: string,
  operation?: BoundedDockerOperation
): Promise<void> {
  const observed = await inspectKnownDockerContainer(docker, container, containerId, operation);
  if (observed.kind !== "owned" || observed.containerId !== containerId) {
    throw new Error(`Docker create returned an unverified container ID for ${container.name}.`);
  }
}

type ObservedDockerExecutedVerificationContainerDraft = Omit<
  ObservedDockerExecutedVerificationAttempt["containers"][number],
  "cleanupIdentity" | "cleanupCompletedAtMs"
>;

const DOCKER_EXECUTED_VERIFIER_PROVENANCE_INSPECT_FORMAT =
  "[{{json .Id}},{{json .Config.Labels}},{{json .Image}},{{json .Mounts}}]";

async function observeExecutedVerifierDockerContainer(input: {
  readonly docker: DockerCli;
  readonly container: DockerContainerIdentity;
  readonly containerId: string;
  readonly workspaceSource: string;
  readonly workspaceTarget: string;
  readonly operation: BoundedDockerOperation;
}): Promise<ObservedDockerExecutedVerificationContainerDraft> {
  const inspection = await input.docker.run({
    command: input.docker.executable,
    args: [
      "container",
      "inspect",
      "--format",
      containerInspectFormat(input.docker, DOCKER_EXECUTED_VERIFIER_PROVENANCE_INSPECT_FORMAT),
      input.containerId
    ],
    ...boundedDockerCommandOptions(input.operation)
  });
  if (inspection.exitCode !== 0 || inspection.cancelled === true || inspection.timedOut) {
    throw new Error("Docker verifier provenance inspection did not complete.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(inspection.stdout.trim()) as unknown;
  } catch {
    throw new Error("Docker verifier provenance inspection was not JSON.");
  }
  if (!Array.isArray(parsed) || parsed.length !== 4) {
    throw new Error("Docker verifier provenance inspection had an unexpected shape.");
  }
  const [observedContainerId, labels, imageId, mounts] = parsed;
  if (typeof observedContainerId !== "string" || observedContainerId !== input.containerId ||
    !/^[a-f0-9]{64}$/.test(observedContainerId)) {
    throw new Error("Docker verifier provenance did not confirm the created container ID.");
  }
  if (!isDockerLabelRecord(labels) || !dockerLabelsMatch(input.container.labels, labels)) {
    throw new Error("Docker verifier provenance did not confirm verifier ownership labels.");
  }
  if (typeof imageId !== "string" || !/^sha256:[a-f0-9]{64}$/.test(imageId)) {
    throw new Error("Docker verifier provenance did not expose an immutable image ID.");
  }
  if (!hasObservedWorkspaceBind(mounts, input.workspaceSource, input.workspaceTarget)) {
    throw new Error("Docker verifier provenance did not confirm the staged workspace bind.");
  }
  const attemptNonce = labels[DOCKER_EXECUTED_VERIFIER_ATTEMPT_LABEL];
  const containerNonce = labels[DOCKER_EXECUTED_VERIFIER_CONTAINER_LABEL];
  if (
    typeof attemptNonce !== "string" || attemptNonce.length === 0 ||
    typeof containerNonce !== "string" || containerNonce.length === 0
  ) {
    throw new Error("Docker verifier provenance did not expose verifier nonces.");
  }
  return Object.freeze({
    containerId: observedContainerId,
    imageId,
    attemptNonce,
    containerNonce,
    // Docker merges image-level OCI metadata into Config.Labels. Preserve only the three
    // container-owned verifier labels that were supplied and validated above; unrelated image
    // labels are not part of the execution identity or the canonical release attestation.
    labels: Object.freeze({ ...input.container.labels }),
    workspaceBindHash: hashObservedWorkspaceBind(input.workspaceSource, input.workspaceTarget)
  });
}

function hasObservedWorkspaceBind(
  value: unknown,
  source: string,
  target: string
): boolean {
  return Array.isArray(value) && value.some((mount) => {
    if (mount === null || typeof mount !== "object" || Array.isArray(mount)) return false;
    const entry = mount as Record<string, unknown>;
    return entry["Type"] === "bind" && entry["Source"] === source &&
      entry["Destination"] === target && entry["RW"] === true;
  });
}

function hashObservedWorkspaceBind(source: string, target: string): string {
  return createHash("sha256")
    .update(JSON.stringify({ source, target, rw: true }), "utf8")
    .digest("hex");
}

async function inspectKnownDockerContainer(
  docker: DockerCli,
  container: DockerContainerIdentity,
  containerId: string,
  operation?: BoundedDockerOperation
): Promise<DockerOwnedContainerObservation> {
  try {
    const inspection = await docker.run({
      command: docker.executable,
      args: [
        "container",
        "inspect",
        "--format",
        containerInspectFormat(docker, DOCKER_CONTAINER_IDENTITY_INSPECT_FORMAT),
        containerId
      ],
      ...(operation !== undefined
        ? boundedDockerCommandOptions(operation)
        : { timeoutMs: DOCKER_RESOURCE_COMMAND_TIMEOUT_MS })
    });
    if (inspection.exitCode === 0 && inspection.cancelled !== true && !inspection.timedOut) {
      return parseDockerContainerInspection(inspection.stdout, container);
    }
    if (dockerInspectionReportsAbsent(inspection)) return { kind: "absent" };
  } catch {
    throwIfBoundedDockerOperationStopped(operation);
    // A transport failure is not proof that the immutable ID is absent.
  }
  return { kind: "unknown" };
}

function parseDockerContainerInspection(
  stdout: string,
  container: DockerContainerIdentity
): DockerOwnedContainerObservation {
  try {
    const parsed = JSON.parse(stdout.trim()) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.length === 3 &&
      typeof parsed[0] === "string" &&
      /^[a-f0-9]{64}$/.test(parsed[0]) &&
      isDockerLabelRecord(parsed[1]) &&
      parsed[2] !== null &&
      typeof parsed[2] === "object" &&
      !Array.isArray(parsed[2])
    ) {
      if (!dockerLabelsMatch(container.labels, parsed[1])) return { kind: "foreign" };
      const state = parsed[2] as { readonly Running?: unknown; readonly Paused?: unknown };
      return {
        kind: "owned",
        containerId: parsed[0],
        running: typeof state.Running === "boolean" ? state.Running : undefined,
        paused: typeof state.Paused === "boolean" ? state.Paused : undefined
      };
    }
  } catch {
    // Malformed inspection output is ambiguous.
  }
  return { kind: "unknown" };
}

function dockerInspectionReportsAbsent(result: SandboxCommandResult): boolean {
  return result.cancelled !== true && !result.timedOut && result.exitCode !== 0 &&
    /no such (?:container|object)/i.test(result.stderr);
}

async function inspectOwnedDockerContainer(
  docker: DockerCli,
  container: DockerContainerIdentity,
  operation?: BoundedDockerOperation
): Promise<DockerOwnedContainerObservation> {
  try {
    const inspection = await docker.run({
      command: docker.executable,
      args: [
        "container",
        "inspect",
        "--format",
        containerInspectFormat(docker, DOCKER_CONTAINER_IDENTITY_INSPECT_FORMAT),
        container.name
      ],
      ...(operation !== undefined
        ? boundedDockerCommandOptions(operation)
        : { timeoutMs: DOCKER_RESOURCE_COMMAND_TIMEOUT_MS })
    });
    if (inspection.exitCode === 0 && inspection.cancelled !== true && !inspection.timedOut) {
      const parsed = parseDockerContainerInspection(inspection.stdout, container);
      if (parsed.kind !== "unknown") return parsed;
    }
  } catch {
    throwIfBoundedDockerOperationStopped(operation);
    // An inspect transport error is ambiguous until exact-name absence is proven.
  }

  try {
    const presence = await docker.run({
      command: docker.executable,
      args: ["container", "ls", "--all", "--quiet", "--filter", `name=^/${container.name}$`],
      ...(operation !== undefined
        ? boundedDockerCommandOptions(operation)
        : { timeoutMs: DOCKER_RESOURCE_COMMAND_TIMEOUT_MS })
    });
    if (presence.exitCode === 0 && presence.cancelled !== true && !presence.timedOut) {
      return presence.stdout.trim() === "" ? { kind: "absent" } : { kind: "unknown" };
    }
  } catch {
    throwIfBoundedDockerOperationStopped(operation);
    // Fall through to unknown.
  }
  return { kind: "unknown" };
}

function isDockerLabelRecord(value: unknown): value is Record<string, string> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.values(value).every((entry) => typeof entry === "string");
}

function dockerLabelsMatch(
  expected: Readonly<Record<string, string>>,
  observed: Readonly<Record<string, string>>
): boolean {
  return Object.entries(expected).every(([key, value]) => observed[key] === value);
}

async function createExecutedVerifierAttemptRoot(sourceRoot: string): Promise<string> {
  const gitRoot = await findContainingGitRoot(sourceRoot);
  const safeParent = gitRoot !== undefined && path.resolve(gitRoot) !== path.resolve(sourceRoot)
    ? gitRoot
    : path.dirname(sourceRoot);
  const tempRoot = path.join(safeParent, ".omega", "tmp", "executed-verifier");
  await mkdir(tempRoot, { recursive: true });
  return mkdtemp(path.join(tempRoot, "attempt-"));
}

async function findContainingGitRoot(start: string): Promise<string | undefined> {
  let current = path.resolve(start);
  while (true) {
    try {
      await lstat(path.join(current, ".git"));
      return current;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function throwCollectedFailures(failures: readonly unknown[], message: string): never {
  if (failures.length === 1) {
    throw failures[0];
  }
  throw new AggregateError(failures, message);
}

interface ExecutedVerifierOperationLease {
  release(): void;
}

class ExecutedVerifierAttemptLifecycle {
  private acceptingOperations = true;
  private activeOperations = 0;
  private disposed = false;
  private readonly idleWaiters = new Set<() => void>();

  beginOperation(): ExecutedVerifierOperationLease {
    if (!this.acceptingOperations) {
      throw new Error(
        this.disposed
          ? "Executed verifier attempt is disposed."
          : "Executed verifier attempt disposal is in progress."
      );
    }
    this.activeOperations += 1;
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.activeOperations -= 1;
        if (this.activeOperations === 0) {
          const waiters = [...this.idleWaiters];
          this.idleWaiters.clear();
          for (const resolve of waiters) resolve();
        }
      }
    };
  }

  beginDisposal(): void {
    this.acceptingOperations = false;
  }

  waitForOperations(): Promise<void> {
    if (this.activeOperations === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.add(resolve));
  }

  completeDisposal(): void {
    this.disposed = true;
  }
}

class ExecutedVerifierDockerResources {
  readonly attemptId = randomDockerOwnershipId();
  private readonly containers = new Map<string, {
    readonly identity: DockerContainerIdentity;
    cleanup: DockerContainerCleanupTarget;
  }>();
  private readonly observedContainers = new Map<string, {
    readonly observation: ObservedDockerExecutedVerificationContainerDraft;
    cleanupCompletedAtMs: number | undefined;
  }>();

  allocateContainer(): DockerContainerIdentity {
    const containerId = randomDockerOwnershipId();
    const container: DockerContainerIdentity = {
      name: `omega-executed-verifier-${containerId}`,
      labels: {
        [DOCKER_EXECUTED_VERIFIER_LABEL]: "true",
        [DOCKER_EXECUTED_VERIFIER_ATTEMPT_LABEL]: this.attemptId,
        [DOCKER_EXECUTED_VERIFIER_CONTAINER_LABEL]: containerId
      }
    };
    this.containers.set(container.name, { identity: container, cleanup: {} });
    return container;
  }

  recordContainerId(container: DockerContainerIdentity, containerId: string): void {
    const managed = this.containers.get(container.name);
    if (managed === undefined) throw new Error(`Unknown executed-verifier container ${container.name}.`);
    managed.cleanup = { containerId };
  }

  recordObservedContainer(observation: ObservedDockerExecutedVerificationContainerDraft): void {
    if (
      !/^[a-f0-9]{64}$/.test(observation.containerId) ||
      observation.attemptNonce !== this.attemptId ||
      observation.labels[DOCKER_EXECUTED_VERIFIER_LABEL] !== "true" ||
      observation.labels[DOCKER_EXECUTED_VERIFIER_ATTEMPT_LABEL] !== this.attemptId ||
      observation.labels[DOCKER_EXECUTED_VERIFIER_CONTAINER_LABEL] !== observation.containerNonce
    ) {
      throw new Error("Observed Docker verifier provenance does not match this attempt.");
    }
    if (this.observedContainers.has(observation.containerId)) {
      throw new Error("Observed Docker verifier provenance reused a container ID.");
    }
    this.observedContainers.set(observation.containerId, {
      observation,
      cleanupCompletedAtMs: undefined
    });
  }

  async forceRemoveAndVerifyAbsent(
    docker: DockerCli,
    container: DockerContainerIdentity,
    cleanup: DockerContainerCleanupTarget = {},
    operation?: BoundedDockerOperation
  ): Promise<void> {
    const managed = this.containers.get(container.name);
    if (managed !== undefined) managed.cleanup = cleanup;
    await cleanupDockerContainer(
      docker,
      container,
      cleanup,
      (containerId) => {
        if (managed !== undefined) managed.cleanup = { containerId };
      },
      operation
    );
    const cleanupIdentity = managed?.cleanup.containerId ?? cleanup.containerId;
    if (cleanupIdentity !== undefined) {
      const observed = this.observedContainers.get(cleanupIdentity);
      if (observed !== undefined) observed.cleanupCompletedAtMs = Date.now();
    }
    this.containers.delete(container.name);
  }

  observedProvenance(completedAtMs: number): ObservedDockerExecutedVerificationAttempt | undefined {
    if (this.observedContainers.size === 0) return undefined;
    const containers = [...this.observedContainers.values()]
      .map(({ observation, cleanupCompletedAtMs }) => {
        if (cleanupCompletedAtMs === undefined || cleanupCompletedAtMs > completedAtMs) return undefined;
        return Object.freeze({
          ...observation,
          labels: Object.freeze({ ...observation.labels }),
          cleanupIdentity: observation.containerId,
          cleanupCompletedAtMs
        });
      })
      .sort((left, right) => {
        if (left === undefined || right === undefined) return 0;
        return left.containerId.localeCompare(right.containerId);
      });
    if (containers.some((container) => container === undefined)) return undefined;
    return Object.freeze({
      implementationId: OMEGA_CORE_DOCKER_EXECUTED_VERIFIER_IMPLEMENTATION,
      attemptNonce: this.attemptId,
      containers: Object.freeze(containers as ObservedDockerExecutedVerificationAttempt["containers"]),
      completedAtMs
    });
  }

  async dispose(docker: DockerCli): Promise<void> {
    const failures: unknown[] = [];
    const cleanupDeadline = createDockerCleanupDeadline();
    try {
      for (const managed of [...this.containers.values()]) {
        try {
          await this.forceRemoveAndVerifyAbsent(
            docker,
            managed.identity,
            managed.cleanup,
            cleanupDeadline
          );
        } catch (error) {
          failures.push(error);
        }
      }
    } finally {
      cleanupDeadline.dispose();
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, "Unable to clean up executed verifier Docker containers.");
    }
  }
}

async function cleanupDockerContainer(
  docker: DockerCli,
  container: DockerContainerIdentity,
  cleanup: DockerContainerCleanupTarget,
  retainContainerId?: (containerId: string) => void,
  operation?: BoundedDockerOperation
): Promise<void> {
  const ownedDeadline = operation === undefined ? createDockerCleanupDeadline() : undefined;
  const cleanupOperation = operation ?? ownedDeadline!;
  try {
    if (cleanup.containerId !== undefined) {
      retainContainerId?.(cleanup.containerId);
      await forceRemoveKnownDockerContainerAndVerifyAbsent(
        docker,
        container,
        cleanup.containerId,
        cleanupOperation
      );
      return;
    }
    await forceRemoveDockerContainerAndVerifyAbsent(
      docker,
      container,
      cleanup,
      cleanupOperation,
      retainContainerId
    );
  } finally {
    ownedDeadline?.dispose();
  }
}

async function forceRemoveKnownDockerContainerAndVerifyAbsent(
  docker: DockerCli,
  container: DockerContainerIdentity,
  containerId: string,
  operation: BoundedDockerOperation
): Promise<void> {
  let lastFailure = "";
  for (let attempt = 0; attempt < DOCKER_KNOWN_ID_REMOVE_ATTEMPTS; attempt += 1) {
    let removal: SandboxCommandResult | undefined;
    try {
      removal = await docker.run({
        command: docker.executable,
        args: ["rm", "-f", "-v", containerId],
        ...boundedDockerCommandOptions(operation)
      });
    } catch (error) {
      lastFailure = error instanceof Error ? error.message : String(error);
      throwIfBoundedDockerOperationStopped(operation);
    }

    const removalConfirmed = removal !== undefined && removal.exitCode === 0 &&
      removal.cancelled !== true && !removal.timedOut;
    if (!removalConfirmed && removal?.stderr) lastFailure = removal.stderr;

    const observed = await inspectKnownDockerContainer(docker, container, containerId, operation);
    if (observed.kind === "absent") return;
    if (observed.kind === "foreign") {
      throw new Error(`Refusing to remove foreign Docker container with immutable ID ${containerId}.`);
    }
    if (attempt + 1 < DOCKER_KNOWN_ID_REMOVE_ATTEMPTS) {
      await waitForDockerKnownIdRemoveRetry(operation);
    }
  }
  throw new Error(
    `Docker container immutable ID ${containerId} remains after retryable forced removal` +
    `${lastFailure ? `: ${lastFailure}` : ""}`
  );
}

async function forceRemoveDockerContainerAndVerifyAbsent(
  docker: DockerCli,
  container: DockerContainerIdentity,
  options: DockerContainerCleanupTarget = {},
  operation?: BoundedDockerOperation,
  retainContainerId?: (containerId: string) => void
): Promise<void> {
  const requiredStableObservations = Math.max(1, options.stableAbsencePolls ?? 1);
  const maxInspectionAttempts = requiredStableObservations === 1
    ? DOCKER_DAEMON_POLL_ATTEMPTS
    : DOCKER_DAEMON_POLL_ATTEMPTS + requiredStableObservations;
  let lastRemoval: SandboxCommandResult | undefined;
  let removalCommandFailed = false;
  const forceRemove = async (containerId: string): Promise<boolean> => {
    try {
      lastRemoval = await docker.run({
        command: docker.executable,
        args: ["rm", "-f", "-v", containerId],
        ...(operation !== undefined
          ? boundedDockerCommandOptions(operation)
          : { timeoutMs: DOCKER_RESOURCE_COMMAND_TIMEOUT_MS })
      });
      return lastRemoval.exitCode === 0 && lastRemoval.cancelled !== true && !lastRemoval.timedOut;
    } catch {
      removalCommandFailed = true;
      return false;
    }
  };

  let stableAbsentObservations = 0;
  for (let attempt = 0; attempt < maxInspectionAttempts; attempt += 1) {
    const observed = await inspectOwnedDockerContainer(docker, container, operation);
    if (observed.kind === "absent") {
      stableAbsentObservations += 1;
      if (stableAbsentObservations >= requiredStableObservations) return;
    } else if (observed.kind === "owned") {
      stableAbsentObservations = 0;
      retainContainerId?.(observed.containerId);
      await forceRemove(observed.containerId);
    } else if (observed.kind === "foreign") {
      throw new Error(`Refusing to remove foreign Docker container with reserved name ${container.name}.`);
    } else {
      throw new Error(`Unable to verify ownership or absence of Docker container ${container.name}.`);
    }
    if (attempt + 1 < maxInspectionAttempts) {
      await waitForDockerDaemonPoll(operation);
    }
  }
  throw new Error(
    `Docker container ${container.name} remains after identity-checked forced removal` +
    `${lastRemoval?.stderr ? `: ${lastRemoval.stderr}` : ""}` +
    `${removalCommandFailed ? "; docker rm command failed" : ""}`
  );
}

interface DockerContainerCleanupTarget {
  readonly containerId?: string;
  readonly stableAbsencePolls?: number;
}

type ExecutedVerifierDockerEnvironmentPreparation =
  | { readonly kind: "ready"; readonly dockerEnvArgs: string[] }
  | { readonly kind: "stopped"; readonly result: SandboxCommandResult };

interface ExecutedVerifierDockerEnvironmentOptions {
  readonly docker: DockerCli;
  readonly resources: ExecutedVerifierDockerResources;
  readonly container: DockerContainerIdentity;
  readonly image: string;
  readonly operation: BoundedDockerOperation;
}

async function prepareExecutedVerifierDockerEnvironment(
  options: ExecutedVerifierDockerEnvironmentOptions
): Promise<ExecutedVerifierDockerEnvironmentPreparation> {
  let inspection: SandboxCommandResult;
  try {
    inspection = await options.docker.run({
      command: options.docker.executable,
      args: ["image", "inspect", "--format", "{{json .Config.Env}}", options.image],
      ...boundedDockerCommandOptionsAllowAborted(options.operation)
    });
  } catch {
    return failExecutedVerifierEnvironmentPreparation(
      options,
      "Unable to inspect executed verifier image environment; verifier execution was refused."
    );
  }

  if (inspection.cancelled === true || inspection.timedOut) {
    await options.resources.forceRemoveAndVerifyAbsent(options.docker, options.container);
    return {
      kind: "stopped",
      result: {
        exitCode: inspection.exitCode,
        stdout: "",
        stderr: inspection.cancelled === true
          ? "Executed verifier image environment inspection cancelled."
          : "Executed verifier image environment inspection timed out.",
        timedOut: inspection.timedOut,
        ...(inspection.timeoutMs !== undefined ? { timeoutMs: inspection.timeoutMs } : {}),
        ...(inspection.cancelled === true ? { cancelled: true } : {})
      }
    };
  }
  if (inspection.exitCode !== 0) {
    return failExecutedVerifierEnvironmentPreparation(
      options,
      "Unable to inspect executed verifier image environment; verifier execution was refused."
    );
  }

  let imageEnvKeys: string[];
  try {
    imageEnvKeys = parseDockerImageEnvironmentKeys(inspection.stdout);
  } catch {
    return failExecutedVerifierEnvironmentPreparation(
      options,
      "Unable to scrub executed verifier image environment; verifier execution was refused."
    );
  }

  return {
    kind: "ready",
    dockerEnvArgs: [
      ...imageEnvKeys.flatMap((key) => ["--env", `${key}=`]),
      "--env",
      `PATH=${EXECUTED_VERIFIER_SAFE_PATH}`,
      "--env",
      "HOME=/tmp"
    ]
  };
}

async function failExecutedVerifierEnvironmentPreparation(
  options: ExecutedVerifierDockerEnvironmentOptions,
  message: string
): Promise<never> {
  const preparationFailure = new Error(message);
  try {
    await options.resources.forceRemoveAndVerifyAbsent(options.docker, options.container);
  } catch (cleanupFailure) {
    throw new AggregateError(
      [preparationFailure, cleanupFailure],
      "Executed verifier preparation failed and Docker cleanup could not be verified."
    );
  }
  throw preparationFailure;
}

function parseDockerImageEnvironmentKeys(stdout: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim()) as unknown;
  } catch {
    throw new Error("Docker image Config.Env was not valid JSON.");
  }
  if (parsed === null) {
    return [];
  }
  if (!Array.isArray(parsed)) {
    throw new Error("Docker image Config.Env was not an array.");
  }

  const keys = new Set<string>();
  for (const entry of parsed) {
    if (typeof entry !== "string") {
      throw new Error("Docker image Config.Env contained a non-string entry.");
    }
    const separator = entry.indexOf("=");
    if (separator <= 0) {
      throw new Error("Docker image Config.Env contained an entry that cannot be scrubbed.");
    }
    const key = entry.slice(0, separator);
    if (key.includes("\0")) {
      throw new Error("Docker image Config.Env contained an entry that cannot be scrubbed.");
    }
    keys.add(key);
  }
  return [...keys].sort();
}

const DOCKER_RESOURCE_COMMAND_TIMEOUT_MS = 5_000;
const DOCKER_DAEMON_POLL_ATTEMPTS = 25;
const DOCKER_DAEMON_POLL_INTERVAL_MS = 100;
const DOCKER_AMBIGUOUS_STABILITY_POLLS = 25;
const DOCKER_KNOWN_ID_REMOVE_ATTEMPTS = 3;
const DOCKER_KNOWN_ID_REMOVE_RETRY_MS = 50;
const DOCKER_CONTAINER_CLEANUP_TIMEOUT_MS = 5_000;
const DOCKER_COMMAND_LIFECYCLE_TIMEOUT_MS = 60_000;
const DOCKER_SNAPSHOT_STAGING_TIMEOUT_MS = 60_000;
const DOCKER_SOURCE_RESTORATION_TIMEOUT_MS = 10_000;

function createDockerCleanupDeadline(): OwnedAbortDeadline {
  return createAbortDeadline(
    undefined,
    DOCKER_CONTAINER_CLEANUP_TIMEOUT_MS,
    "Timed out cleaning up Docker container resources."
  );
}

function waitForDockerDaemonPoll(
  operation?: BoundedDockerOperation,
  pollDelayMs = DOCKER_DAEMON_POLL_INTERVAL_MS
): Promise<void> {
  if (operation === undefined) {
    return new Promise((resolve) => setTimeout(resolve, Math.max(1, pollDelayMs)));
  }
  throwIfBoundedDockerOperationStopped(operation);
  const delayMs = Math.min(pollDelayMs, operation.deadlineAt - Date.now());
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      operation.signal?.removeEventListener("abort", onAbort);
      if (error !== undefined) reject(error);
      else resolve();
    };
    const onAbort = (): void => finish(executedVerificationStagingCancellationError(operation.signal!));
    const timer = setTimeout(() => finish(), Math.max(1, delayMs));
    operation.signal?.addEventListener("abort", onAbort, { once: true });
    if (operation.signal?.aborted) onAbort();
  });
}

function waitForDockerKnownIdRemoveRetry(operation: BoundedDockerOperation): Promise<void> {
  throwIfBoundedDockerOperationStopped(operation);
  const delayMs = Math.min(DOCKER_KNOWN_ID_REMOVE_RETRY_MS, operation.deadlineAt - Date.now());
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      operation.signal?.removeEventListener("abort", onAbort);
      if (error !== undefined) reject(error);
      else resolve();
    };
    const onAbort = (): void => finish(executedVerificationStagingCancellationError(operation.signal!));
    const timer = setTimeout(() => finish(), Math.max(1, delayMs));
    operation.signal?.addEventListener("abort", onAbort, { once: true });
    if (operation.signal?.aborted) onAbort();
  });
}

async function disposeExecutedVerificationAttempt(
  docker: DockerCli,
  resources: ExecutedVerifierDockerResources,
  attemptRoot: string
): Promise<void> {
  try {
    await resources.dispose(docker);
  } catch (error) {
    // Retain the isolated CLI context so a retry can still reach the same daemon safely.
    throw new AggregateError([error], "Unable to dispose executed verifier attempt.");
  }
  try {
    await removeAndVerifyPathAbsent(attemptRoot);
  } catch (error) {
    throw new AggregateError([error], "Unable to dispose executed verifier attempt.");
  }
}

async function removeAndVerifyPathAbsent(target: string): Promise<void> {
  await rm(target, { recursive: true, force: true });
  await assertPathAbsent(target);
}

async function assertPathAbsent(target: string): Promise<void> {
  try {
    await lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }
  throw new Error(`Executed verifier workspace still exists after cleanup: ${target}`);
}

interface ExecutedVerifierWorkspacePolicy {
  readonly antiLeak: SandboxAntiLeakPolicy | undefined;
  readonly dockerMountArgs: readonly string[];
}

interface ExecutedVerifierProtectedPathPlan {
  readonly forbiddenRoots: readonly string[];
  readonly readOnlyRoots: readonly string[];
  readonly forbiddenInodes: ReadonlySet<string>;
}

type StableWorkspaceEntryKind = "directory" | "file" | "symlink";

interface StableWorkspaceMetadata {
  readonly dev: string;
  readonly ino: string;
  readonly mode: string;
  readonly nlink: string;
  readonly uid: string;
  readonly gid: string;
  readonly size: string;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
}

interface StableWorkspaceEntry {
  readonly relativePath: string;
  readonly kind: StableWorkspaceEntryKind;
  readonly metadata: StableWorkspaceMetadata;
  readonly excluded: boolean;
  readonly digest?: string;
  readonly linkTarget?: string;
}

async function copyExecutedVerificationWorkspace(
  sourceRoot: string,
  workspaceRoot: string,
  signal: AbortSignal | undefined,
  configuredPolicyRoot: string,
  antiLeak: SandboxAntiLeakPolicy | undefined,
  attemptRoot: string
): Promise<ExecutedVerifierWorkspacePolicy> {
  throwIfSnapshotCancelled(signal);
  const protection = await prepareExecutedVerifierProtectedPathPlan(
    sourceRoot,
    configuredPolicyRoot,
    antiLeak,
    signal
  );
  try {
    const before = await collectStableWorkspaceManifest(sourceRoot, protection, signal);
    await mkdir(workspaceRoot, { recursive: false, mode: 0o700 });
    await copyStableWorkspaceManifest(sourceRoot, workspaceRoot, before, signal);
    const after = await collectStableWorkspaceManifest(sourceRoot, protection, signal);
    if (stableWorkspaceManifestFingerprint(before) !== stableWorkspaceManifestFingerprint(after)) {
      throw new Error("Executed verifier source changed while its workspace snapshot was being copied.");
    }

    const destination = await collectStableWorkspaceManifest(
      workspaceRoot,
      emptyExecutedVerifierProtectedPathPlan(),
      signal
    );
    if (workspaceContentFingerprint(before) !== workspaceContentFingerprint(destination)) {
      throw new Error("Executed verifier workspace copy did not match the stable source snapshot.");
    }
    return await materializeExecutedVerifierWorkspacePolicy(
      workspaceRoot,
      attemptRoot,
      protection,
      before,
      antiLeak,
      signal
    );
  } catch (error) {
    const failures: unknown[] = [
      signal?.aborted ? executedVerificationStagingCancellationError(signal) : error
    ];
    try {
      await rm(workspaceRoot, { recursive: true, force: true });
    } catch (cleanupFailure) {
      failures.push(cleanupFailure);
    }
    throwCollectedFailures(failures, "Unstable executed-verifier workspace copy could not be removed.");
  }
}

function emptyExecutedVerifierProtectedPathPlan(): ExecutedVerifierProtectedPathPlan {
  return { forbiddenRoots: [], readOnlyRoots: [], forbiddenInodes: new Set<string>() };
}

async function prepareExecutedVerifierProtectedPathPlan(
  sourceRoot: string,
  configuredPolicyRoot: string,
  antiLeak: SandboxAntiLeakPolicy | undefined,
  signal: AbortSignal | undefined
): Promise<ExecutedVerifierProtectedPathPlan> {
  const configuredForbiddenRoots = await normalizeExecutedVerifierPolicyPaths(
    sourceRoot,
    configuredPolicyRoot,
    ownFieldOf(antiLeak, "forbiddenPaths"),
    "forbidden",
    signal
  );
  const readOnlyCandidates = await normalizeExecutedVerifierPolicyPaths(
    sourceRoot,
    configuredPolicyRoot,
    ownFieldOf(antiLeak, "readOnlyPaths"),
    "read-only",
    signal
  );
  const absentReadOnlyRoots: string[] = [];
  for (const candidate of readOnlyCandidates) {
    throwIfSnapshotCancelled(signal);
    try {
      await lstat(path.join(sourceRoot, candidate));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      absentReadOnlyRoots.push(candidate);
    }
  }
  // An absent read-only path must stay absent. Treating it as forbidden preserves
  // LocalSandbox's no-create contract and gives the verifier an empty read-only guard mount.
  const forbiddenRoots = collapseProtectedRelativePaths([
    ...configuredForbiddenRoots,
    ...absentReadOnlyRoots
  ]);
  const readOnlyRoots = collapseProtectedRelativePaths(readOnlyCandidates)
    .filter((candidate) => !forbiddenRoots.some((forbidden) => relativePathContains(forbidden, candidate)));
  const forbiddenInodes = await collectForbiddenWorkspaceInodes(sourceRoot, forbiddenRoots, signal);
  return { forbiddenRoots, readOnlyRoots, forbiddenInodes };
}

async function normalizeExecutedVerifierPolicyPaths(
  sourceRoot: string,
  configuredPolicyRoot: string,
  entries: readonly string[] | undefined,
  kind: "forbidden" | "read-only",
  signal: AbortSignal | undefined
): Promise<string[]> {
  const normalized: string[] = [];
  for (const entry of entries ?? []) {
    throwIfSnapshotCancelled(signal);
    if (entry.length === 0 || entry.includes("\0")) {
      throw new Error(`Executed verifier ${kind} path is empty or invalid; staging was refused.`);
    }
    const configuredAbsolute = path.isAbsolute(entry)
      ? path.resolve(entry)
      : path.resolve(configuredPolicyRoot, entry);
    let relative: string;
    if (isPathInsideRoot(configuredPolicyRoot, configuredAbsolute)) {
      relative = path.relative(configuredPolicyRoot, configuredAbsolute);
    } else if (isPathInsideRoot(sourceRoot, configuredAbsolute)) {
      relative = path.relative(sourceRoot, configuredAbsolute);
    } else {
      throw new Error(`Executed verifier ${kind} path escapes the source root: ${entry}`);
    }
    const absolute = path.resolve(sourceRoot, relative);
    if (!isPathInsideRoot(sourceRoot, absolute) || relative === "") {
      throw new Error(`Executed verifier ${kind} path cannot safely protect the workspace root: ${entry}`);
    }
    await assertExecutedVerifierPolicyPathAncestry(sourceRoot, absolute, kind, signal);
    normalized.push(path.normalize(relative));
    try {
      const canonical = await realpath(absolute);
      if (!isPathInsideRoot(sourceRoot, canonical)) {
        throw new Error(`Executed verifier ${kind} path resolves outside the source root: ${entry}`);
      }
      normalized.push(path.relative(sourceRoot, canonical));
      if (kind === "read-only" && (await lstat(absolute)).isSymbolicLink()) {
        throw new Error(`Executed verifier read-only path cannot itself be a symlink: ${entry}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return collapseProtectedRelativePaths(normalized);
}

async function assertExecutedVerifierPolicyPathAncestry(
  sourceRoot: string,
  absolute: string,
  kind: "forbidden" | "read-only",
  signal: AbortSignal | undefined
): Promise<void> {
  const parts = path.relative(sourceRoot, absolute).split(path.sep).filter(Boolean);
  let current = sourceRoot;
  for (const part of parts.slice(0, -1)) {
    throwIfSnapshotCancelled(signal);
    current = path.join(current, part);
    try {
      const metadata = await lstat(current);
      if (metadata.isSymbolicLink()) {
        throw new Error(`Executed verifier ${kind} path has a symlink ancestor: ${current}`);
      }
      if (!metadata.isDirectory()) {
        throw new Error(`Executed verifier ${kind} path has a non-directory ancestor: ${current}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }
}

function collapseProtectedRelativePaths(entries: readonly string[]): string[] {
  const sorted = [...new Set(entries.map((entry) => path.normalize(entry)))]
    .sort((left, right) => pathDepth(left) - pathDepth(right) || left.localeCompare(right));
  return sorted.filter((candidate, index) =>
    !sorted.slice(0, index).some((parent) => relativePathContains(parent, candidate))
  );
}

function pathDepth(value: string): number {
  return value.split(path.sep).filter(Boolean).length;
}

function relativePathContains(parent: string, candidate: string): boolean {
  return candidate === parent || candidate.startsWith(`${parent}${path.sep}`);
}

async function collectForbiddenWorkspaceInodes(
  sourceRoot: string,
  forbiddenRoots: readonly string[],
  signal: AbortSignal | undefined
): Promise<Set<string>> {
  const inodes = new Set<string>();
  const visitedDirectories = new Set<string>();
  for (const relative of forbiddenRoots) {
    throwIfSnapshotCancelled(signal);
    const lexical = path.join(sourceRoot, relative);
    let target = lexical;
    try {
      const metadata = await lstat(lexical, { bigint: true });
      if (metadata.isSymbolicLink()) target = await realpath(lexical);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    await collectForbiddenWorkspaceInodesAt(target, inodes, visitedDirectories, signal);
  }
  return inodes;
}

async function collectForbiddenWorkspaceInodesAt(
  absolute: string,
  inodes: Set<string>,
  visitedDirectories: Set<string>,
  signal: AbortSignal | undefined
): Promise<void> {
  throwIfSnapshotCancelled(signal);
  const before = await lstat(absolute, { bigint: true });
  if (before.isSymbolicLink()) return;
  inodes.add(workspaceInodeKey(before));
  if (!before.isDirectory()) return;
  const directoryKey = workspaceInodeKey(before);
  if (visitedDirectories.has(directoryKey)) return;
  visitedDirectories.add(directoryKey);
  const names = (await readdir(absolute)).sort();
  for (const name of names) {
    await collectForbiddenWorkspaceInodesAt(path.join(absolute, name), inodes, visitedDirectories, signal);
  }
  const namesAfter = (await readdir(absolute)).sort();
  const after = await lstat(absolute, { bigint: true });
  if (JSON.stringify(names) !== JSON.stringify(namesAfter) || !stableWorkspaceMetadataEqual(before, after)) {
    throw new Error(`Executed verifier protected path changed during exclusion scan: ${absolute}`);
  }
}

async function collectStableWorkspaceManifest(
  root: string,
  protection: ExecutedVerifierProtectedPathPlan,
  signal: AbortSignal | undefined
): Promise<StableWorkspaceEntry[]> {
  const entries: StableWorkspaceEntry[] = [];
  await collectStableWorkspaceEntry(root, root, "", protection, signal, entries);
  return entries.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
}

async function collectStableWorkspaceEntry(
  root: string,
  absolute: string,
  relative: string,
  protection: ExecutedVerifierProtectedPathPlan,
  signal: AbortSignal | undefined,
  entries: StableWorkspaceEntry[]
): Promise<void> {
  throwIfSnapshotCancelled(signal);
  const before = await lstat(absolute, { bigint: true });
  const kind = stableWorkspaceEntryKind(before, absolute);
  let linkTarget: string | undefined;
  if (kind === "symlink") linkTarget = await readlink(absolute);
  const excluded = relative !== "" && await isExecutedVerifierWorkspaceEntryExcluded(
    root,
    absolute,
    relative,
    before,
    linkTarget,
    protection
  );

  let digest: string | undefined;
  if (!excluded && kind === "file") {
    digest = await readStableWorkspaceFile(absolute, before, signal);
  }
  const entry: StableWorkspaceEntry = {
    relativePath: relative,
    kind,
    metadata: stableWorkspaceMetadata(before),
    excluded,
    ...(digest !== undefined ? { digest } : {}),
    ...(linkTarget !== undefined ? { linkTarget } : {})
  };
  entries.push(entry);

  if (!excluded && kind === "directory") {
    const names = (await readdir(absolute)).sort();
    for (const name of names) {
      await collectStableWorkspaceEntry(
        root,
        path.join(absolute, name),
        relative === "" ? name : path.join(relative, name),
        protection,
        signal,
        entries
      );
    }
    const namesAfter = (await readdir(absolute)).sort();
    if (JSON.stringify(names) !== JSON.stringify(namesAfter)) {
      throw new Error(`Executed verifier source directory changed during snapshot: ${absolute}`);
    }
  }
  const after = await lstat(absolute, { bigint: true });
  if (!stableWorkspaceMetadataEqual(before, after)) {
    throw new Error(`Executed verifier source entry changed during snapshot: ${absolute}`);
  }
  if (kind === "symlink" && await readlink(absolute) !== linkTarget) {
    throw new Error(`Executed verifier source symlink changed during snapshot: ${absolute}`);
  }
}

async function isExecutedVerifierWorkspaceEntryExcluded(
  sourceRoot: string,
  absolute: string,
  relative: string,
  metadata: BigIntStats,
  linkTarget: string | undefined,
  protection: ExecutedVerifierProtectedPathPlan
): Promise<boolean> {
  if (protection.forbiddenRoots.some((root) => relativePathContains(root, relative))) return true;
  if (protection.forbiddenInodes.has(workspaceInodeKey(metadata))) return true;
  if (linkTarget === undefined) return false;

  const candidates: string[] = [];
  const lexicalTarget = path.isAbsolute(linkTarget)
    ? path.resolve(linkTarget)
    : path.resolve(path.dirname(absolute), linkTarget);
  if (isPathInsideRoot(sourceRoot, lexicalTarget)) {
    candidates.push(path.relative(sourceRoot, lexicalTarget));
  }
  for (const containerRoot of ["/app", "/workspace"]) {
    if (linkTarget === containerRoot || linkTarget.startsWith(`${containerRoot}/`)) {
      candidates.push(path.normalize(path.posix.relative(containerRoot, path.posix.normalize(linkTarget))));
    }
  }
  try {
    const canonicalTarget = await realpath(absolute);
    if (isPathInsideRoot(sourceRoot, canonicalTarget)) {
      candidates.push(path.relative(sourceRoot, canonicalTarget));
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return candidates.some((candidate) =>
    protection.forbiddenRoots.some((root) => relativePathContains(root, candidate))
  );
}

function stableWorkspaceEntryKind(metadata: BigIntStats, absolute: string): StableWorkspaceEntryKind {
  if (metadata.isDirectory()) return "directory";
  if (metadata.isFile()) return "file";
  if (metadata.isSymbolicLink()) return "symlink";
  throw new Error(`Unsupported file type while staging executed verifier workspace: ${absolute}`);
}

function stableWorkspaceMetadata(metadata: BigIntStats): StableWorkspaceMetadata {
  return {
    dev: metadata.dev.toString(),
    ino: metadata.ino.toString(),
    mode: metadata.mode.toString(),
    nlink: metadata.nlink.toString(),
    uid: metadata.uid.toString(),
    gid: metadata.gid.toString(),
    size: metadata.size.toString(),
    mtimeNs: metadata.mtimeNs.toString(),
    ctimeNs: metadata.ctimeNs.toString()
  };
}

function stableWorkspaceMetadataEqual(left: BigIntStats, right: BigIntStats): boolean {
  return JSON.stringify(stableWorkspaceMetadata(left)) === JSON.stringify(stableWorkspaceMetadata(right));
}

function workspaceInodeKey(metadata: BigIntStats): string {
  return `${metadata.dev}:${metadata.ino}`;
}

async function readStableWorkspaceFile(
  absolute: string,
  expected: BigIntStats,
  signal: AbortSignal | undefined,
  onChunk?: (chunk: Buffer) => Promise<void>
): Promise<string> {
  const noFollow = process.platform === "win32" ? 0 : fsConstants.O_NOFOLLOW;
  const handle = await open(absolute, fsConstants.O_RDONLY | noFollow);
  try {
    const before = await handle.stat({ bigint: true });
    if (!stableWorkspaceMetadataEqual(expected, before) || !before.isFile()) {
      throw new Error(`Executed verifier source file identity changed before copy: ${absolute}`);
    }
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    while (true) {
      throwIfSnapshotCancelled(signal);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      await onChunk?.(chunk);
      position += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    const pathAfter = await lstat(absolute, { bigint: true });
    if (!stableWorkspaceMetadataEqual(expected, after) || !stableWorkspaceMetadataEqual(expected, pathAfter)) {
      throw new Error(`Executed verifier source file changed during copy: ${absolute}`);
    }
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

async function copyStableWorkspaceManifest(
  sourceRoot: string,
  destinationRoot: string,
  entries: readonly StableWorkspaceEntry[],
  signal: AbortSignal | undefined
): Promise<void> {
  const byRelative = new Map(entries.map((entry) => [entry.relativePath, entry]));
  const children = new Map<string, StableWorkspaceEntry[]>();
  for (const entry of entries) {
    if (entry.relativePath === "") continue;
    const parent = path.dirname(entry.relativePath);
    const parentKey = parent === "." ? "" : parent;
    const siblings = children.get(parentKey) ?? [];
    siblings.push(entry);
    children.set(parentKey, siblings);
  }
  for (const siblings of children.values()) {
    siblings.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  }
  const rootEntry = byRelative.get("");
  if (rootEntry === undefined || rootEntry.kind !== "directory") {
    throw new Error("Executed verifier source root was not a stable directory.");
  }
  await copyStableWorkspaceEntry(sourceRoot, destinationRoot, rootEntry, children, signal, true);
}

async function copyStableWorkspaceEntry(
  sourceRoot: string,
  destinationRoot: string,
  entry: StableWorkspaceEntry,
  children: ReadonlyMap<string, readonly StableWorkspaceEntry[]>,
  signal: AbortSignal | undefined,
  destinationExists = false
): Promise<void> {
  throwIfSnapshotCancelled(signal);
  const source = entry.relativePath === "" ? sourceRoot : path.join(sourceRoot, entry.relativePath);
  const destination = entry.relativePath === "" ? destinationRoot : path.join(destinationRoot, entry.relativePath);
  const before = await lstat(source, { bigint: true });
  if (JSON.stringify(stableWorkspaceMetadata(before)) !== JSON.stringify(entry.metadata) ||
      stableWorkspaceEntryKind(before, source) !== entry.kind) {
    throw new Error(`Executed verifier source changed before copy: ${source}`);
  }

  if (entry.kind === "directory") {
    if (!destinationExists) {
      await mkdir(destination, { mode: Number(before.mode & 0o7777n) });
    }
    const expectedChildren = children.get(entry.relativePath) ?? [];
    const names = (await readdir(source)).sort();
    const expectedNames = expectedChildren.map((child) => path.basename(child.relativePath)).sort();
    if (JSON.stringify(names) !== JSON.stringify(expectedNames)) {
      throw new Error(`Executed verifier source directory changed before copy: ${source}`);
    }
    for (const child of expectedChildren) {
      if (!child.excluded) {
        await copyStableWorkspaceEntry(sourceRoot, destinationRoot, child, children, signal);
      }
    }
    const namesAfter = (await readdir(source)).sort();
    const after = await lstat(source, { bigint: true });
    if (JSON.stringify(names) !== JSON.stringify(namesAfter) ||
        JSON.stringify(stableWorkspaceMetadata(after)) !== JSON.stringify(entry.metadata)) {
      throw new Error(`Executed verifier source directory changed during copy: ${source}`);
    }
    await chmod(destination, Number(before.mode & 0o7777n));
    return;
  }

  if (entry.kind === "symlink") {
    const linkTarget = await readlink(source);
    const after = await lstat(source, { bigint: true });
    if (linkTarget !== entry.linkTarget ||
        JSON.stringify(stableWorkspaceMetadata(after)) !== JSON.stringify(entry.metadata)) {
      throw new Error(`Executed verifier source symlink changed during copy: ${source}`);
    }
    let linkType: "file" | "junction" | undefined;
    if (process.platform === "win32") {
      try {
        linkType = (await stat(source)).isDirectory() ? "junction" : "file";
      } catch {
        linkType = undefined;
      }
    }
    await symlink(linkTarget, destination, linkType);
    return;
  }

  const output = await open(
    destination,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
    Number(before.mode & 0o7777n)
  );
  let outputPosition = 0;
  try {
    const digest = await readStableWorkspaceFile(source, before, signal, async (chunk) => {
      let chunkOffset = 0;
      while (chunkOffset < chunk.length) {
        throwIfSnapshotCancelled(signal);
        const { bytesWritten } = await output.write(
          chunk,
          chunkOffset,
          chunk.length - chunkOffset,
          outputPosition
        );
        if (bytesWritten <= 0) throw new Error(`Unable to copy executed verifier file: ${source}`);
        chunkOffset += bytesWritten;
        outputPosition += bytesWritten;
      }
    });
    if (digest !== entry.digest) {
      throw new Error(`Executed verifier source file digest changed during copy: ${source}`);
    }
    await output.chmod(Number(before.mode & 0o7777n));
  } finally {
    await output.close();
  }
}

function stableWorkspaceManifestFingerprint(entries: readonly StableWorkspaceEntry[]): string {
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

function workspaceContentFingerprint(entries: readonly StableWorkspaceEntry[]): string {
  const content = entries
    .filter((entry) => !entry.excluded)
    .map((entry) => ({
      relativePath: entry.relativePath,
      kind: entry.kind,
      mode: entry.kind === "symlink" ? undefined : (BigInt(entry.metadata.mode) & 0o7777n).toString(),
      size: entry.kind === "file" ? entry.metadata.size : undefined,
      digest: entry.digest,
      linkTarget: entry.linkTarget
    }));
  return createHash("sha256").update(JSON.stringify(content)).digest("hex");
}

async function materializeExecutedVerifierWorkspacePolicy(
  workspaceRoot: string,
  attemptRoot: string,
  protection: ExecutedVerifierProtectedPathPlan,
  sourceManifest: readonly StableWorkspaceEntry[],
  antiLeak: SandboxAntiLeakPolicy | undefined,
  signal: AbortSignal | undefined
): Promise<ExecutedVerifierWorkspacePolicy> {
  const forbiddenPaths = collapseProtectedRelativePaths([
    ...protection.forbiddenRoots,
    ...sourceManifest.filter((entry) => entry.excluded).map((entry) => entry.relativePath)
  ].filter(Boolean));
  const readOnlyPaths = protection.readOnlyRoots
    .filter((candidate) => !forbiddenPaths.some((forbidden) => relativePathContains(forbidden, candidate)));
  const dockerMountArgs: string[] = [];
  const guardRoot = path.join(attemptRoot, "policy-guards");
  if (forbiddenPaths.length > 0) await mkdir(guardRoot, { mode: 0o700 });

  for (const [index, relative] of forbiddenPaths.entries()) {
    throwIfSnapshotCancelled(signal);
    const target = path.join(workspaceRoot, relative);
    await ensureNoFollowParentDirectories(workspaceRoot, path.dirname(relative));
    try {
      await lstat(target);
      throw new Error(`Forbidden executed-verifier path unexpectedly survived staging: ${relative}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const guard = path.join(guardRoot, `forbidden-${index}`);
    await mkdir(guard, { mode: 0o555 });
    await mkdir(target, { mode: 0o555 });
    await Promise.all([chmod(guard, 0o555), chmod(target, 0o555)]);
    dockerMountArgs.push(...dockerReadOnlyBindMountArgs(guard, verifierContainerPath(relative)));
  }

  for (const relative of readOnlyPaths) {
    throwIfSnapshotCancelled(signal);
    const source = path.join(workspaceRoot, relative);
    const metadata = await lstat(source);
    if (metadata.isSymbolicLink() || (!metadata.isDirectory() && !metadata.isFile())) {
      throw new Error(`Executed verifier read-only mount is not a regular file or directory: ${relative}`);
    }
    await assertNoSymlinkWorkspacePath(workspaceRoot, relative);
    if (metadata.isDirectory()) {
      await assertReadOnlyWorkspaceSymlinksContained(source, source, relative, signal);
    }
    dockerMountArgs.push(...dockerReadOnlyBindMountArgs(source, verifierContainerPath(relative)));
  }

  return {
    antiLeak: antiLeak === undefined
      ? undefined
      : {
          ...antiLeak,
          forbiddenPaths,
          readOnlyPaths,
          // An attempt works on its own copy, where building may write what Git ignores.
          ...(ownFieldOf(antiLeak, "protectIgnoredPaths") !== undefined ? { protectIgnoredPaths: false } : {})
        },
    dockerMountArgs
  };
}

async function ensureNoFollowParentDirectories(root: string, relativeParent: string): Promise<void> {
  if (relativeParent === "." || relativeParent === "") return;
  let current = root;
  for (const part of relativeParent.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      const metadata = await lstat(current);
      if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
        throw new Error(`Executed verifier policy path has an unsafe staged parent: ${current}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await mkdir(current, { mode: 0o700 });
    }
  }
}

async function assertNoSymlinkWorkspacePath(root: string, relative: string): Promise<void> {
  let current = root;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const metadata = await lstat(current);
    if (metadata.isSymbolicLink()) {
      throw new Error(`Executed verifier read-only mount traverses a staged symlink: ${relative}`);
    }
  }
}

async function assertReadOnlyWorkspaceSymlinksContained(
  readOnlyRoot: string,
  current: string,
  configuredRelative: string,
  signal: AbortSignal | undefined
): Promise<void> {
  throwIfSnapshotCancelled(signal);
  const entries = await readdir(current, { withFileTypes: true });
  for (const entry of entries) {
    throwIfSnapshotCancelled(signal);
    const absolute = path.join(current, entry.name);
    const metadata = await lstat(absolute);
    if (metadata.isSymbolicLink()) {
      const target = await readlink(absolute);
      if (path.isAbsolute(target)) {
        throw new Error(
          `Executed verifier read-only path contains an absolute symlink that cannot be safely enforced: ${configuredRelative}`
        );
      }
      const resolvedTarget = path.resolve(path.dirname(absolute), target);
      if (!isPathInsideRoot(readOnlyRoot, resolvedTarget)) {
        throw new Error(
          `Executed verifier read-only path contains a symlink escaping its read-only mount: ${configuredRelative}`
        );
      }
      continue;
    }
    if (metadata.isDirectory()) {
      await assertReadOnlyWorkspaceSymlinksContained(
        readOnlyRoot,
        absolute,
        configuredRelative,
        signal
      );
    } else if (!metadata.isFile()) {
      throw new Error(`Executed verifier read-only path contains an unsupported file type: ${absolute}`);
    }
  }
}

/**
 * One read-only bind mount per `antiLeak.readOnlyPaths` entry of a source run, over the root's
 * read-write mount: a command's write to it fails (`Read-only file system`), and it cannot be
 * removed or renamed (`Device or resource busy`). Skipped, and left to the copy and restore of
 * {@link snapshotReadOnlyPaths}: an entry outside the root, one that does not exist yet, one that is
 * not a regular file or directory, and one reached through a symbolic link (mounting it would follow
 * the link). An entry inside another needs no mount of its own.
 */
async function dockerReadOnlyPathMounts(
  root: string,
  containerRoot: string,
  readOnlyPaths: readonly string[] | undefined,
  runtime: ContainerRuntime
): Promise<Pick<DockerReadOnlyProtection, "mountArgs" | "mounted">> {
  const mountArgs: string[] = [], mounted: string[] = [];
  const resolvedRoot = path.resolve(root);
  for (const source of outermostPathsInside(resolvedRoot, readOnlyPaths ?? [])) {
    const relative = path.relative(resolvedRoot, source);
    let throughLink = false;
    let current = resolvedRoot;
    let metadata: Stats | undefined;
    for (const part of relative.split(path.sep)) {
      current = path.join(current, part);
      metadata = await lstat(current).catch(() => undefined);
      if (metadata === undefined || metadata.isSymbolicLink()) {
        throughLink = metadata !== undefined;
        break;
      }
    }
    if (throughLink || metadata === undefined || (!metadata.isFile() && !metadata.isDirectory())) continue;
    mounted.push(source);
    mountArgs.push(...dockerReadOnlyBindMountArgs(source, path.posix.join(containerRoot, ...relative.split(path.sep)), runtime));
  }
  return { mountArgs, mounted };
}

/**
 * Fingerprints and copies each read-only path inside `root` before a Docker source run, for
 * {@link assertProtectedPathSnapshotsUnchanged} after it. Empty without read-only paths.
 */
async function snapshotReadOnlyPaths(root: string, antiLeak: SandboxAntiLeakPolicy | undefined): Promise<AntiLeakProtectedPathSnapshot[]> {
  const resolvedRoot = path.resolve(root);
  const exempt = new Set((ownFieldOf(antiLeak, "commandMutationExemptPaths") ?? []).map((entry) => path.resolve(resolvedRoot, entry)));
  const metadataOnlyPaths = (ownFieldOf(antiLeak, "commandMutationMetadataOnlyPaths") ?? [])
    .map((entry) => path.resolve(resolvedRoot, entry))
    .filter((resolved) => isPathInsideRoot(resolvedRoot, resolved));
  const budget = { remaining: SANDBOX_READ_ONLY_COPY_LIMIT_BYTES };
  const snapshots: AntiLeakProtectedPathSnapshot[] = [];
  const seen = new Set<string>();
  for (const entry of ownFieldOf(antiLeak, "readOnlyPaths") ?? []) {
    if (!entry) continue;
    const resolved = path.resolve(resolvedRoot, entry);
    if (!isPathInsideRoot(resolvedRoot, resolved) || exempt.has(resolved) || seen.has(resolved)) continue;
    seen.add(resolved);
    snapshots.push({
      rule: "read-only-write",
      requested: entry,
      matched: relativeToRoot(resolvedRoot, resolved),
      resolved,
      fingerprint: await fingerprintAntiLeakProtectedPath(resolved, metadataOnlyPaths),
      metadataOnlyPaths,
      copy: await copyReadOnlyPath(resolved, budget)
    });
  }
  return snapshots;
}

function verifierContainerPath(relative: string): string {
  return path.posix.join("/app", ...relative.split(path.sep));
}

function dockerReadOnlyBindMountArgs(source: string, target: string, runtime: ContainerRuntime = "docker"): string[] {
  const relabel = containerBindRelabelOption(runtime);
  return [
    "--mount",
    `type=bind,${dockerMountField("src", path.resolve(source))},${dockerMountField("dst", target)},readonly${relabel === undefined ? "" : `,${relabel}`}`
  ];
}

/** One field of a `--mount` value. Docker reads it as CSV, where quotes go around the whole field. */
function dockerMountField(name: string, value: string): string {
  if (value.includes("\0") || value.includes("\n") || value.includes("\r")) {
    throw new Error("Executed verifier policy mount contains an invalid path character.");
  }
  return value.includes(",") || value.includes('"')
    ? `"${name}=${value.replace(/"/g, '""')}"`
    : `${name}=${value}`;
}

function throwIfSnapshotCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw executedVerificationStagingCancellationError(signal);
}

function executedVerificationStagingCancellationError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error("executed verification staging cancelled");
}

function assertSandboxForbiddenCommandTokens(
  antiLeak: SandboxAntiLeakPolicy | undefined,
  command: SandboxRunCommand,
  report: boolean,
): void {
  const stdin = ownField(command, "stdin");
  const haystack = [command.command, ...(command.args ?? [])].join(" ");
  const tokenHaystack = stdin !== undefined && stdin.length > 0 ? `${haystack}\n${stdin}` : haystack;
  for (const token of ownFieldOf(antiLeak, "forbiddenCommandTokens") ?? []) {
    if (!containsForbiddenCommandToken(tokenHaystack, token)) continue;
    const violation: SandboxAntiLeakViolation = {
      operation: "exec",
      rule: "forbidden-command-token",
      requested: haystack,
      matched: token,
      message: `Sandbox anti-leak policy forbids command referencing protected token: ${token}`,
    };
    try {
      if (report) reportAntiLeakViolation(antiLeak, violation);
    } catch {
      // The collector is a side channel; never let it mask the guard.
    }
    throw new Error(violation.message);
  }
}

interface SpawnOptions {
  /** Kill the command's whole process group when it exits, so nothing it started outlives it (Linux network namespace). */
  readonly reapGroup?: boolean; /** Told how the child ended (its signal, or null), at `exit`. */ readonly onExit?: (signal: NodeJS.Signals | null) => void; /** How long after SIGTERM (timeout, cancel) the group gets SIGKILL; 1.5 s by default. */ readonly killGraceMs?: number; /** Gets the child's pid, its process group's id, once it is spawned detached; a function it returns is called when the command settles. */ readonly onSpawned?: (pid: number) => (() => void) | undefined; /** Told the spawned process id (its process group id too), once it exists, and the process. */ readonly onSpawn?: (pid: number, child: ChildProcess) => void;
  /** Linux `egress`: gets the parent's end of the channel the command's bridge reads as fd 3, once the child is spawned. */
  readonly channel?: (stream: Duplex) => void;
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly env: NodeJS.ProcessEnv;
  readonly outputEncoding: SandboxOutputDecoding;
  readonly stdin?: string;
  readonly signal?: AbortSignal;
  readonly onStdoutChunk?: (chunk: string) => void | Promise<void>;
  readonly onStderrChunk?: (chunk: string) => void | Promise<void>;
  /** Bytes kept per stream ({@link effectiveSandboxMaxOutputBytes}); the rest is dropped from the middle. */
  readonly maxOutputBytes: number;
  /** Linux `exposed-groups`: when it trips, the command's whole process group is killed with SIGKILL and the result says why. */
  readonly watchdog?: LinuxMountSocketWatchdog;
}

function effectiveSandboxTimeout(
  commandTimeoutMs: number | undefined,
  policyTimeoutMs: number | undefined,
  fallbackMs: number
): number {
  if (commandTimeoutMs === 0) return 0;
  const commandTimeout = validPositiveTimeout(commandTimeoutMs);
  if (policyTimeoutMs === 0) return commandTimeout ?? 0;
  const policyTimeout = validPositiveTimeout(policyTimeoutMs);
  if (commandTimeout !== undefined && policyTimeout !== undefined) {
    return Math.min(commandTimeout, policyTimeout);
  }
  return commandTimeout ?? policyTimeout ?? fallbackMs;
}

function validPositiveTimeout(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function dockerCommandLifecycleTimeout(runtimeTimeoutMs: number): number {
  return runtimeTimeoutMs === 0
    ? DOCKER_COMMAND_LIFECYCLE_TIMEOUT_MS
    : Math.min(runtimeTimeoutMs, DOCKER_COMMAND_LIFECYCLE_TIMEOUT_MS);
}

/**
 * `exposed-groups` (no id-map helpers, a group of the caller can write a hidden host socket, not `"required"`): the one-time warning,
 * and the sockets whose re-create kills the command. Nothing for any other plan.
 */
function groupExposureWatch(plan: LinuxMountPlan | undefined): { readonly watchSockets?: readonly string[] } {
  if (plan?.groupIsolation !== "exposed-groups") return {};
  warnLinuxMountGroupExposure();
  return { watchSockets: plan.groupExposedSockets ?? [] };
}

/** The fixed line a command killed by the watchdog gets on its standard error (names no path). */
const SANDBOX_CONFINEMENT_KILL_MESSAGE: Readonly<Record<NonNullable<SandboxCommandResult["confinementKill"]>, string>> = Object.freeze({
  "hidden-socket-recreated": "Sandbox killed the command: a host socket this user's groups can reach was re-created while it ran.",
  "socket-watch-failed": "Sandbox killed the command: the watch for a re-created host socket this user's groups can reach stopped holding."
});

const SPAWN_RESOURCE_ERROR_CODES = new Set(["EMFILE", "ENFILE", "EAGAIN"]);
const LOCAL_SPAWN_MAX_CONCURRENCY = 128;

interface SpawnQueueEntry {
  readonly grant: () => void;
}

let activeLocalSpawns = 0;
const pendingLocalSpawns: SpawnQueueEntry[] = [];

function acquireLocalSpawnSlot(signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) {
    return Promise.resolve(false);
  }
  if (activeLocalSpawns < LOCAL_SPAWN_MAX_CONCURRENCY) {
    activeLocalSpawns += 1;
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let done = false;
    const onAbort = () => {
      if (done) return;
      done = true;
      const idx = pendingLocalSpawns.indexOf(entry);
      if (idx >= 0) pendingLocalSpawns.splice(idx, 1);
      resolve(false);
    };
    const entry: SpawnQueueEntry = {
      grant: () => {
        if (done) return;
        done = true;
        signal?.removeEventListener("abort", onAbort);
        activeLocalSpawns += 1;
        resolve(true);
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    pendingLocalSpawns.push(entry);
  });
}

function releaseLocalSpawnSlot(): void {
  activeLocalSpawns = Math.max(0, activeLocalSpawns - 1);
  while (activeLocalSpawns < LOCAL_SPAWN_MAX_CONCURRENCY && pendingLocalSpawns.length > 0) {
    const next = pendingLocalSpawns.shift();
    if (next !== undefined) {
      next.grant();
      return;
    }
  }
}

function isSpawnResourceError(error: unknown): error is NodeJS.ErrnoException {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === "string" && SPAWN_RESOURCE_ERROR_CODES.has(code);
}

function formatSpawnResourceError(error: NodeJS.ErrnoException, command: string): NodeJS.ErrnoException {
  const code = error.code ?? "EMFILE";
  const wrapped = new Error(
    `Failed to spawn "${command}" (${code}): ${error.message}. Raise the open-file or process limit (e.g. ulimit -n) or lower concurrent command execution.`,
    { cause: error }
  ) as NodeJS.ErrnoException;
  wrapped.code = code;
  if (error.errno !== undefined) wrapped.errno = error.errno;
  if (error.syscall !== undefined) wrapped.syscall = error.syscall;
  return wrapped;
}

async function runSpawnedCommand(options: SpawnOptions): Promise<SandboxCommandResult> {
  const acquired = await acquireLocalSpawnSlot(options.signal);
  if (!acquired) {
    return {
      exitCode: 130,
      stdout: "",
      stderr: "Command cancelled before start.",
      timedOut: false,
      timeoutMs: options.timeoutMs,
      cancelled: true
    };
  }
  try {
    return await runSpawnedCommandImmediate(options);
  } finally {
    releaseLocalSpawnSlot();
  }
}

function runSpawnedCommandImmediate(options: SpawnOptions): Promise<SandboxCommandResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      resolve({
        exitCode: 130,
        stdout: "",
        stderr: "Command cancelled before start.",
        timedOut: false,
        timeoutMs: options.timeoutMs,
        cancelled: true
      });
      return;
    }
    const detached = process.platform !== "win32";
    const routed = routeWslProcess(options.command, options.args, options.cwd, options.env);
    let child: ChildProcess;
    try {
      // A Windows host cannot start a Linux command with a `\\wsl$` cwd directly. Route it
      // through the owning distribution, translating the cwd and path arguments first.
      child = spawn(routed?.command ?? options.command, routed === undefined ? options.args : [...routed.args], {
        cwd: routed?.cwd ?? options.cwd,
        env: routed?.env ?? options.env,
        stdio: options.channel === undefined ? ["pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe", "pipe"],
        detached,
        windowsHide: true
      });
    } catch (error) {
      if (isSpawnResourceError(error)) {
        reject(formatSpawnResourceError(error, options.command));
        return;
      }
      resolve({
        exitCode: 1,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
        timedOut: false,
        timeoutMs: options.timeoutMs
      });
      return;
    }

    const stdout = new SandboxOutputCapture("stdout", options.maxOutputBytes, options.outputEncoding);
    const stderr = new SandboxOutputCapture("stderr", options.maxOutputBytes, options.outputEncoding);
    const stdoutObserver = new SandboxOutputObserverDispatcher(options.onStdoutChunk);
    const stderrObserver = new SandboxOutputObserverDispatcher(options.onStderrChunk);
    // Settled results carry the captured text; `truncated` and the byte totals only when bytes were dropped.
    const captured = (): Pick<SandboxCommandResult, "stdout" | "stderr" | "truncated" | "stdoutTotalBytes" | "stderrTotalBytes"> => {
      stdoutObserver.enqueue(stdout.endLive());
      stderrObserver.enqueue(stderr.endLive());
      const out = stdout.finish();
      const err = stderr.finish();
      return {
        stdout: out.text,
        stderr: err.text,
        ...(out.truncated || err.truncated
          ? { truncated: true, stdoutTotalBytes: out.totalBytes, stderrTotalBytes: err.totalBytes }
          : {})
      };
    };
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let terminatingSignal: NodeJS.Signals | undefined;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
    // The wrapper (`unshare`) and its group die at once; `unshare --kill-child` takes the PID namespace, and so everything in it, with it.
    let confinementKill: SandboxCommandResult["confinementKill"];
    const settleWithObservers = (result: SandboxCommandResult): void => {
      void Promise.all([stdoutObserver.close(), stderrObserver.close()]).then(() => resolve(result));
    };
    const rejectWithObservers = (error: unknown): void => {
      void Promise.all([stdoutObserver.close(), stderrObserver.close()]).then(() => reject(error));
    };

    const timer = options.timeoutMs === 0
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          terminatingSignal = "SIGTERM";
          terminateChild(child.pid, detached, "SIGTERM");
          forceKillTimer = setTimeout(() => {
            terminatingSignal = "SIGKILL";
            terminateChild(child.pid, detached, "SIGKILL");
          }, options.killGraceMs ?? 1_500);
        }, options.timeoutMs);
    const onAbort = () => {
      cancelled = true;
      terminatingSignal = "SIGTERM";
      terminateChild(child.pid, detached, "SIGTERM");
      forceKillTimer = setTimeout(() => {
        terminatingSignal = "SIGKILL";
        terminateChild(child.pid, detached, "SIGKILL");
      }, options.killGraceMs ?? 1_500);
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      if (forceKillTimer !== undefined) {
        clearTimeout(forceKillTimer);
      }
      options.signal?.removeEventListener("abort", onAbort);
    };

    // Attach the error listener immediately after spawn so async EMFILE/ENFILE/EAGAIN
    // errors never become uncaught exceptions even when child pipes were not created.
    child.on("error", (error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (!cancelled && isSpawnResourceError(error)) {
        rejectWithObservers(formatSpawnResourceError(error, options.command));
        return;
      }
      const output = captured();
      const result = {
        exitCode: cancelled ? 130 : 1,
        ...output,
        stderr: output.stderr || (cancelled ? "Command cancelled." : error.message),
        timedOut,
        timeoutMs: options.timeoutMs,
        ...(cancelled ? { cancelled: true } : {}),
        ...(confinementKill !== undefined ? { confinementKill } : {})
      };
      settleWithObservers(result);
    });

    options.watchdog?.onTrip((reason) => {
      if (settled) return;
      confinementKill = reason;
      terminateChild(child.pid, detached, "SIGKILL");
    });

    if (options.channel !== undefined && child.stdio[3] !== undefined && child.stdio[3] !== null) {
      options.channel(child.stdio[3] as Duplex);
    }
    const groupSettled = detached && child.pid !== undefined ? options.onSpawned?.(child.pid) : undefined;
    if (child.pid !== undefined) options.onSpawn?.(child.pid, child);
    // The direct child is gone: so is anything it left running (a backgrounded process, a daemon that kept the group).
    // Defence in depth only, and not race-free: by `exit` the leader has been reaped, so if its group is already empty its id may
    // belong to an unrelated process group by the time this signal is sent (a window of microseconds, only with pid reuse). The
    // PID namespace's init (the bridge, or `unshare --kill-child`) ending is what removes the namespace's processes.
    child.once("exit", (_code, signal) => { options.onExit?.(signal); if (options.reapGroup === true) terminateChild(child.pid, detached, "SIGKILL"); });

    const settleWithCode = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      const output = captured();
      // Killed by the watchdog: never a success, whatever the wrapper's status.
      const killed = confinementKill === undefined ? undefined : SANDBOX_CONFINEMENT_KILL_MESSAGE[confinementKill];
      const result = {
        exitCode: cancelled ? 130 : killed !== undefined ? 137 : code ?? 1,
        ...output,
        stderr: cancelled && !output.stderr ? "Command cancelled." : killed !== undefined ? `${output.stderr}${output.stderr === "" || output.stderr.endsWith("\n") ? "" : "\n"}${killed}\n` : output.stderr,
        timedOut,
        timeoutMs: options.timeoutMs,
        ...(signal !== null ? { signal } : terminatingSignal !== undefined ? { signal: terminatingSignal } : {}),
        ...(cancelled ? { cancelled: true } : {}),
        ...(confinementKill !== undefined ? { confinementKill } : {})
      };
      settleWithObservers(result);
    };
    child.on("close", (code, signal) => settleWithCode(code, signal));
    settleOnExitAfterDrain(child, () => settled, (code) => settleWithCode(code, null), groupSettled);

    // When spawn fails with EMFILE/ENFILE/EAGAIN, Node returns a child without pipes
    // and emits "error" on the next tick. Guard stream access so we wait for that error
    // instead of throwing a TypeError before the listener runs.
    if (child.stdout !== null && child.stdout !== undefined) {
      // Raw bytes, so the cap counts what the command wrote; the capture decodes UTF-8 for the observers.
      child.stdout.on("data", (chunk: Buffer) => {
        stdoutObserver.enqueue(stdout.push(chunk));
      });
    }
    if (child.stderr !== null && child.stderr !== undefined) {
      child.stderr.on("data", (chunk: Buffer) => {
        stderrObserver.enqueue(stderr.push(chunk));
      });
    }
    if (child.stdin !== null && child.stdin !== undefined) {
      child.stdin.on("error", () => {
        // The child may exit before consuming stdin; close/error handlers settle the command.
      });
      if (options.stdin !== undefined) {
        child.stdin.write(options.stdin);
      }
      child.stdin.end();
    }
  });
}

const SANDBOX_OUTPUT_OBSERVER_SETTLE_TIMEOUT_MS = 100;
const SANDBOX_OUTPUT_OBSERVER_PENDING_LIMIT_CHARS = 64 * 1024;

class SandboxOutputObserverDispatcher {
  private accepting = true;
  private closed = false;
  private inFlight = false;
  private pending = "";
  private closePromise: Promise<void> | undefined;
  private readonly idleWaiters = new Set<() => void>();

  constructor(private readonly observer: ((chunk: string) => void | Promise<void>) | undefined) {}

  enqueue(chunk: string): void {
    if (this.observer === undefined || !this.accepting || this.closed || chunk.length === 0) return;
    if (!this.inFlight) {
      this.deliver(chunk.slice(0, SANDBOX_OUTPUT_OBSERVER_PENDING_LIMIT_CHARS));
      return;
    }
    const remaining = SANDBOX_OUTPUT_OBSERVER_PENDING_LIMIT_CHARS - this.pending.length;
    if (remaining > 0) {
      // Preserve the earliest pending output deterministically; later overflow is dropped.
      this.pending += chunk.slice(0, remaining);
    }
  }

  close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise;
    this.accepting = false;
    if (this.observer === undefined) {
      this.closed = true;
      this.closePromise = Promise.resolve();
      return this.closePromise;
    }
    if (!this.inFlight && this.pending.length > 0) {
      const pending = this.pending;
      this.pending = "";
      this.deliver(pending);
    }
    if (!this.inFlight) {
      this.closed = true;
      this.closePromise = Promise.resolve();
      return this.closePromise;
    }

    this.closePromise = new Promise<void>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout>;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        this.closed = true;
        this.pending = "";
        this.idleWaiters.delete(finish);
        clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(finish, SANDBOX_OUTPUT_OBSERVER_SETTLE_TIMEOUT_MS);
      this.idleWaiters.add(finish);
      if (!this.inFlight && this.pending.length === 0) finish();
    });
    return this.closePromise;
  }

  private deliver(chunk: string): void {
    if (this.observer === undefined || this.closed || chunk.length === 0) return;
    this.inFlight = true;
    let delivery: Promise<void>;
    try {
      delivery = Promise.resolve(this.observer(chunk));
    } catch {
      this.deliveryFinished();
      return;
    }
    void delivery.then(
      () => this.deliveryFinished(),
      () => this.deliveryFinished()
    );
  }

  private deliveryFinished(): void {
    this.inFlight = false;
    if (!this.closed && this.pending.length > 0) {
      const pending = this.pending;
      this.pending = "";
      this.deliver(pending);
      return;
    }
    const waiters = [...this.idleWaiters];
    this.idleWaiters.clear();
    for (const resolve of waiters) resolve();
  }
}

function terminateChild(pid: number | undefined, detached: boolean, signal: NodeJS.Signals): void {
  if (pid === undefined) {
    return;
  }
  try {
    if (detached) {
      process.kill(-pid, signal);
      return;
    }
    process.kill(pid, signal);
  } catch {
    // The process may already be gone; close/error handlers perform final resolution.
  }
}

/**
 * Builds the sandbox for a policy: `NoopSandbox` for no policy or `none`, `LocalSandbox` for `local`,
 * and `DockerSandbox` for `docker`. Throws `Docker sandbox requires image and root.` when a `docker`
 * policy lacks either. A `remote` policy builds a {@link RemoteSandbox} from the provider registered
 * under `policy.provider` (see `registerRemoteSandboxProvider`) and throws when none is registered. Each field counts only as the policy holds it, itself or through its own class or base object, never one only `Object.prototype` holds.
 *
 * @remarks Security: a `local` sandbox runs commands on the host; its root does not confine what a
 * command reads. See {@link LocalSandbox}.
 */
export function createSandbox(policy?: SandboxPolicy): Sandbox {
  if (!policy || ownField(policy, "mode") === "none") {
    return new NoopSandbox();
  }

  if (ownField(policy, "mode") === "local") {
    return new LocalSandbox(policy);
  }

  if (ownField(policy, "mode") === "docker") {
    if (!ownField(policy, "image") || !ownField(policy, "root")) {
      throw new Error("Docker sandbox requires image and root.");
    }
    return new DockerSandbox(policy as DockerSandboxPolicy, FIRST_USE_DOCKER_SANDBOX_EXECUTION);
  }

  if (ownField(policy, "mode") === "remote") {
    return createRemoteSandbox(policy, assertSandboxCommandAllowed, assertRemoteCommandLinePolicy);
  }

  throw new Error(`Unsupported sandbox mode: ${String(ownField(policy, "mode"))}`);
}

/** The allow and deny list check a `remote` sandbox applies before anything is sent to its machine. */
export const assertRemoteSandboxCommandAllowed = assertSandboxCommandAllowed;

const DEFAULT_DOCKER_CONTAINER_WORKSPACE_ROOT = "/workspace";

function resolveDockerContainerWorkspaceRoot(configured: string | undefined): string {
  if (configured === undefined) return DEFAULT_DOCKER_CONTAINER_WORKSPACE_ROOT;
  if (
    configured === "/" ||
    configured.length === 0 ||
    /[\u0000-\u001f\u007f]/.test(configured) ||
    configured.includes(":") ||
    configured.includes("\\") ||
    !path.posix.isAbsolute(configured) ||
    path.posix.normalize(configured) !== configured ||
    configured.split("/").some((segment) => segment === "..")
  ) {
    throw new Error("Docker container workspace root must be a normalized absolute POSIX path below /.");
  }
  return configured;
}

function dockerWorkspaceCwd(root: string, cwd: string, workspaceRoot = DEFAULT_DOCKER_CONTAINER_WORKSPACE_ROOT): string {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, cwd);
  if (resolved !== resolvedRoot && !resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error(`Sandbox path escapes root: ${cwd}`);
  }
  const relative = path.relative(resolvedRoot, resolved);
  if (!relative) {
    return workspaceRoot;
  }
  return path.posix.join(workspaceRoot, ...relative.split(path.sep));
}

interface SandboxEnvironmentOptions {
  readonly defaultInheritEnv: boolean;
  readonly includeMinimalEnv: boolean;
}

/** How `DockerSandbox`'s pre-spawn checks run: `run` asks and reports; `inspectCommand` does neither. */
interface DockerPreflightOptions {
  /** False skips only the `commandApprover` call and the run's gate; a `denied` line, or one nothing can approve, is still refused. */
  readonly ask: boolean;
  /** False keeps a violation from the policy's `onViolation`. */
  readonly report: boolean;
}

/** What `DockerSandbox`'s pre-spawn checks found for a command they did not refuse. */
interface DockerPreflightResult {
  /** What the shell-line guard could not resolve, counted only when a denylist or protected path made it walk the line. */
  readonly unresolved: readonly SandboxCommandUnresolved[];
  /** Only when `ask` is false: why `run` would ask the run's approval gate first (the `requiresApproval` of an inspection). */
  readonly requiresApproval?: string;
}

/**
 * The shell-line guard for a Docker run: every program the command starts (each simple command of a
 * `sh -c` line, and through wrappers such as `env` or `xargs`) is matched against `commandDenylist`
 * and `commandAllowlist`, as LocalSandbox does. Paths in the line are judged against the host
 * workspace the container mounts. `preflightDockerCommand` and the remote line preflight call it.
 */
async function assertDockerCommandLineNotDenied(
  policy: DockerSandboxPolicy,
  command: SandboxRunCommand,
  { ask, report }: DockerPreflightOptions, containerRoot?: string, containerHome?: string
): Promise<DockerPreflightResult> {
  const denylist = ownField(policy, "commandDenylist") ?? [];
  const allowlist = ownField(policy, "commandAllowlist") ?? [];
  const trustedCommandLines = ownField(policy, "trustedCommandLines") ?? [];
  const forbidden = (ownFieldOf(ownField(policy, "antiLeak"), "forbiddenPaths") ?? []).filter((entry) => entry);
  const approvalPolicy = dockerCommandApproval(policy), names = forbiddenNamesOf(ownField(policy, "antiLeak"));
  if (denylist.length === 0 && allowlist.length === 0 && forbidden.length === 0 && approvalPolicy === undefined && names.length === 0) {
    return { unresolved: [] };
  }
  const root = path.resolve(ownField(policy, "root") ?? ".");
  const programs: AllowlistProgram[] = [];
  const constructs: string[] = [];
  let requiresApproval: string | undefined;
  const stdin = ownField(command, "stdin");
  const verdict = await guardShellCommandReading([command.command, ...(command.args ?? [])], ownCopy<ShellLineGuardPolicy>({
    root,
    cwd: path.resolve(root, command.cwd ?? "."),
    env: Object.assign(childEnvironment(), command.env, containerHome !== undefined ? { HOME: containerHome } : {}),
    denylist,
    deniedProgram: (program) => denylist.some((rule) => commandRuleMatches(rule, program)),
    onProgram: (words, wrapped) => programs.push({ words, wrapped }),
    onUnresolvableConstruct: (detail) => constructs.push(detail),
    ...(forbidden.length > 0 || names.length > 0 ? { protectedTargets: await dockerProtectedTargets(root, forbidden, containerRoot), protectedPaths: listedPaths(root, forbidden), protectedNames: [...forbiddenNamesInCommands(names), ...forbidden] } : {}),
    ...(command.signal !== undefined ? { signal: command.signal } : {}),
    ...(stdin !== undefined ? { stdin } : {})
  }), (reads) => (forbidden.length > 0 || names.length > 0 ? containerPathsOnHost(commandPathMatcher(root, forbidden, names, reads.realPath), root, containerRoot, reads) : {}));
  if (verdict.denied !== undefined) {
    const via = verdict.denied.via !== undefined ? ` (${verdict.denied.via})` : "";
    throw new Error(`Sandbox command is denied by policy: ${verdict.denied.program}${via}`);
  }
  const containerEnv = buildSandboxEnvironment(policy, ownField(command, "env"), { defaultInheritEnv: false, includeMinimalEnv: false });
  assertEveryProgramAllowlisted({
    allowlist,
    argv: [command.command, ...(ownField(command, "args") ?? [])],
    env: containerEnv,
    callEnv: ownField(command, "env"),
    policyEnv: ownField(policy, "env"),
    programs,
    asked: [],
    constructs,
    pathDirectories: dockerAllowlistPathDirectories(policy),
    expectedPath: ownField(policy, "env")?.["PATH"],
    trustedCommandLines
  });
  if (approvalPolicy !== undefined) {
    // Grade the whole line, then every program it starts, as LocalSandbox does. The approver always gets the whole line
    // (`context.command`), and a program's approval also names the program (`context.program`); no context has a prototype.
    const wholeLine = formatOmegaShellArgv([command.command, ...(command.args ?? [])]);
    const graded: (readonly [string, OmegaWorkerCommandApproverContext])[] = [[wholeLine, ownCopy<OmegaWorkerCommandApproverContext>({ command: wholeLine })], ...programs
      .map(({ words }) => words.map((word) => word ?? "<unknown>").join(" ")).map((program) => [program, ownCopy<OmegaWorkerCommandApproverContext>({ command: wholeLine, program })] as const)];
    const own = ownField(policy, "commandApprover");
    const gated: { approval: OmegaWorkerCommandApproval; program?: string }[] = [], budget = new ShellReadBudget(wholeLine.length + (stdin?.length ?? 0)); // one reading budget for the line and every program
    if (programs.some(({ words }) => words === UNFOLLOWED_PROGRAMS)) budget.exhaust(); // the walk could not list them all
    for (const [line, context] of graded) {
      const approval = withinShellReadBudget(budget, () => gradeSandboxCommandApproval({
        command: line,
        ...(context.program === undefined && stdin !== undefined ? { stdin } : {}),
        policy: approvalPolicy
      }));
      if (approval.decision === "allowed") continue;
      const refuse = (outcome: string): Error =>
        new Error(`Sandbox command-approval ${outcome} (risk ${approval.riskLevel}): ${line} — ${approval.reasons.join("; ")}`);
      if (approval.decision === "denied" || (own === undefined && !commandApprovalAsksGate({ commandApproval: approvalPolicy }))) throw refuse(approval.decision);
      if (own === undefined) { gated.push({ approval, ...(context.program !== undefined ? { program: line } : {}) }); continue; } // the run's gate is asked once for the line, below
      if (!ask) continue; // inspectCommand reports a line the approver would decide as runnable, as LocalSandbox does
      if ((await Reflect.apply(own, policy, [approval, context])) !== true) throw refuse("requires_approval, not approved");
    }
    if (gated.length > 0 && !ask) {
      // inspectCommand never asks the run's gate; it says, as LocalSandbox does, that run would ask it first.
      const merged = mergeCommandApprovals(gated);
      requiresApproval = `The run's approval gate asks about this command first (risk ${merged.riskLevel}): ${merged.reasons.join("; ")}`;
    } else if (gated.length > 0) {
      const gate = sandboxCommandApprovalGate()!;
      const merged = mergeCommandApprovals(gated);
      const refuse = (outcome: string): Error =>
        new Error(`Sandbox command-approval ${outcome} (risk ${merged.riskLevel}): ${wholeLine} — ${merged.reasons.join("; ")}`);
      const cwd = path.resolve(root, ownField(command, "cwd") ?? ".");
      const mounts = [`${root}:${ownField(policy, "containerWorkspaceRoot") ?? "/workspace"}`, ...forbidden.map((entry) => `${path.resolve(root, entry)}:ro`)];
      const binding = await commandBinding({ cwd, envNames: commandEnvNames(command), ...(stdin !== undefined ? { stdin } : {}) });
      const context: SandboxCommandGateContext = { command: wholeLine, programs: gated.flatMap((entry) => entry.program === undefined ? [] : [entry.program]), cwd, envNames: binding.envNames, mounts, ...(stdin !== undefined ? { stdin } : {}) };
      if ((await gate(merged, context)) !== true) throw refuse("requires_approval, not approved");
      if (sandboxCommandApprovalGate() === undefined) throw refuse("requires_approval, not approved (the approval ended before the command ran)");
      const currentStdin = ownField(command, "stdin");
      if ((await commandBinding({ cwd, envNames: commandEnvNames(command), ...(currentStdin !== undefined ? { stdin: currentStdin } : {}) })).fingerprint !== binding.fingerprint) throw refuse("requires_approval, not approved (the working directory, environment, or stdin changed after approval)");
    }
  }
  if (verdict.protectedPath !== undefined) {
    const message = protectedPathRefusal(verdict.protectedPath.matched, verdict.protectedPath.inWord, verdict.instead);
    try {
      if (report) reportAntiLeakViolation(ownField(policy, "antiLeak"), { // nothing ran for an inspection: no violation to report
        operation: "exec",
        rule: "forbidden-path",
        requested: [command.command, ...(command.args ?? [])].join(" "),
        matched: verdict.protectedPath.matched,
        message
      });
    } catch {
      // The collector is a side channel; never let it mask the guard.
    }
    throw new Error(message);
  }
  // As LocalSandbox: what the guard could not resolve counts only when a denylist or protected path made it walk the line.
  const unresolved = denylist.length === 0 && forbidden.length === 0 && names.length === 0 ? [] : verdict.unresolved; if (verdict.unfinished !== undefined && (denylist.length > 0 || forbidden.length > 0 || names.length > 0)) throw new Error(verdict.unfinished);
  return { unresolved, ...(requiresApproval !== undefined ? { requiresApproval } : {}) };
}

/** The fixed refusal for a command name that begins with `-`; it never repeats the name. */
const SANDBOX_DASH_COMMAND_REFUSAL = 'Sandbox command is refused: a command name must not begin with "-".';

/**
 * The one gate every platform and every sandbox mode runs first (Local, Docker and Remote). A command name that begins
 * with `-` is refused: a launcher in front of the command (`setpriv`, `env`, `unshare`) would read it as its own option, so
 * the program the denylist and approval graded would not be the program that runs (`--nnp` with args `rm …`).
 */
function assertSandboxCommandAllowed(
  policy: SandboxPolicy,
  command: string,
  asks?: (program: string) => boolean,
  pathDirectories?: readonly string[]
): void {
  if (command.startsWith("-")) throw new Error(SANDBOX_DASH_COMMAND_REFUSAL);
  const denylist = ownField(policy, "commandDenylist") ?? [];
  // A program the policy asks about (a confined delete) is not refused here: the shell-line guard
  // reports it as `confined_file_delete`, and the gates ask before it runs.
  if (asks?.(command) !== true && denylist.some((rule) => commandRuleMatches(rule, command))) {
    throw new Error(`Sandbox command is denied by policy: ${command}`);
  }

  const allowlist = ownField(policy, "commandAllowlist") ?? [];
  // `pathDirectories` (Local and Docker): a command with a directory in its name is not matched by its base name.
  const allowed = pathDirectories === undefined
    ? allowlist.some((rule) => commandRuleMatches(rule, command))
    : programAllowlisted(allowlist, command, pathDirectories);
  if (allowlist.length > 0 && !allowed) {
    throw new Error(`Sandbox command is not in commandAllowlist: ${command}`);
  }
}

/** A program the shell-line guard saw a line start: its words, and whether a wrapper (`env`, `xargs`, `find -exec`) runs it. */
interface AllowlistProgram {
  readonly words: readonly (string | undefined)[];
  readonly wrapped: boolean;
}

interface AllowlistGuardInput {
  readonly allowlist: readonly string[];
  /** The argv exactly as it is spawned: one snapshot, read once by the caller. */
  readonly argv: readonly string[];
  /** The environment the program gets (Docker: only what the policy and the call name). */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly callEnv: Readonly<Record<string, string>> | undefined;
  readonly policyEnv: Readonly<Record<string, string>> | undefined;
  readonly programs: readonly AllowlistProgram[];
  readonly asked: readonly string[];
  readonly constructs: readonly string[];
  /** The directories a program name resolves against (absolute paths in them stand for the bare name). */
  readonly pathDirectories: readonly string[];
  /** The PATH value a call's environment may name: the one the guard set, or undefined for none. */
  readonly expectedPath: string | undefined;
  /** Exact canonical command lines whose unresolved shell constructs the operator explicitly trusts. */
  readonly trustedCommandLines: readonly string[];
}

/** The directories a Docker run's program names resolve against: the policy's `env.PATH`, else the usual container ones. */
function dockerAllowlistPathDirectories(policy: SandboxPolicy): readonly string[] {
  if ((ownField(policy, "commandAllowlist") ?? []).length === 0) return DEFAULT_PINNED_PATH;
  const policyPath = ownField(policy, "env")?.["PATH"];
  if (policyPath === undefined) return DEFAULT_PINNED_PATH;
  // The same filter as Local's: a refused PATH fails closed, never to a default or the working directory.
  const parsed = policyPathDirectories(policyPath);
  if ("refusal" in parsed) throw new Error(`Sandbox command is not in commandAllowlist: ${parsed.refusal}`);
  return parsed.directories;
}

/**
 * Whether `commandAllowlist` lets the program start. An unqualified name is matched by name; it resolves
 * against the PATH the guard fixed. A name with a directory in it is not matched by its base name (a
 * workspace `./bin/git` is not `git`): it needs a rule that names it exactly (or a wildcard rule that
 * matches the whole path), or to sit in a directory of the fixed PATH under a rule for its name.
 */
function programAllowlisted(allowlist: readonly string[], program: string, pathDirectories: readonly string[]): boolean {
  if (!allowlist.some((rule) => commandRuleMatches(rule, program))) return false;
  if (!/[\\/]/.test(program)) return true;
  if (allowlist.some((rule) => rule.trim() === program)) return true;
  if (allowlist.some((rule) => rule.includes("*") && commandRuleMatchesWholePath(rule, program))) return true;
  return path.isAbsolute(program) && pathDirectories.includes(path.dirname(program));
}

function commandRuleMatchesWholePath(rule: string, program: string): boolean {
  return new RegExp(`^${escapeRegExp(rule.trim()).replace(/\\\*/g, ".*")}$`).test(program);
}

/**
 * `commandAllowlist` against every program the shell-line guard saw the command start (each simple
 * command of a `sh -c` line, the program behind `env`, `xargs`, `timeout`, `find -exec`) and every
 * denied program it asked about instead (`asked`). Under an allowlist these are refused too: a line
 * the guard cannot read program by program (any `unresolvable_shell_construct` it met, `constructs`:
 * a program name built at run time, `eval`, `source`, a line that cannot be parsed, wrappers nested
 * past what the walker follows); a line that sets a variable that runs code or moves PATH, HOME or a
 * startup file, or that evaluates an argument as arithmetic or a subscript; a shell the line starts
 * (its script or input is code the guard never reads); a spawned shell that runs a script or its
 * input, or reads a startup file (`-i`, `-l`, `--login`, `--rcfile`, `--init-file`); an environment
 * naming a variable that runs code (`BASH_ENV`, `ENV`, `LD_*`…), or a call's own HOME, ZDOTDIR or a
 * PATH other than the fixed one; a launcher such as `busybox` or `strace` that runs the program its
 * arguments name; and a builtin other than the few free ones, or any builtin name behind a wrapper
 * (an `execvp` lookup), unless it is listed; and `make` with an operand that defines a variable. Nothing with no allowlist.
 */
/** Names a call's environment always holds or sets on its own: judged apart from the code-running ones. */
const FREE_ENVIRONMENT_NAMES: ReadonlySet<string> = new Set(["HOME", "PATH", "ZDOTDIR"]);

function assertEveryProgramAllowlisted(input: AllowlistGuardInput, dockerCliExecutable?: string): void {
  const { allowlist, argv, env, callEnv, policyEnv, programs, asked, constructs, pathDirectories, expectedPath, trustedCommandLines } = input;
  if (allowlist.length === 0) return;
  const refuse = (what: string): Error => new Error(`Sandbox command is not in commandAllowlist: ${what}`);
  const commandLine = formatOmegaShellArgv(argv);
  const trusted = trustedCommandLines.some((line) => line.trim() === commandLine);
  const trustHint = " Add the exact canonical line to trustedCommandLines to allow a deliberately nested command.";
  if (constructs.length > 0 && !trusted) throw refuse(`the line cannot be checked program by program (${constructs[0]}).${trustHint}`);
  const hazard = dockerCliExecutable !== undefined && argv[0] === dockerCliExecutable && allowlist.includes(dockerCliExecutable) ? undefined : allowlistLineHazard(argv.join(" "));
  if (hazard !== undefined && !trusted) throw refuse(`${hazard}.${trustHint}`);
  for (const values of [callEnv, policyEnv]) {
    for (const [name, value] of Object.entries(values ?? {})) {
      const valueHazard = value === undefined ? undefined : (allowlistValueHazard(value) ?? allowlistEnvironmentHazard(name, value));
      if (valueHazard !== undefined) throw refuse(`${name}: ${valueHazard}`);
    }
  }
  for (const values of [callEnv, policyEnv]) {
    const launcher = Object.keys(values ?? {}).find((name) => LAUNCHER_ENVIRONMENT.test(name));
    if (launcher !== undefined) throw refuse(`the environment sets ${launcher}, which makes a program it starts run another program`);
  }
  const codeVariable = Object.keys(env).find((name) => env[name] !== undefined && !FREE_ENVIRONMENT_NAMES.has(name) && CODE_RUNNING_ENVIRONMENT.test(name));
  if (codeVariable !== undefined) throw refuse(`the environment sets ${codeVariable}, which runs code in the programs it starts`);
  const callPath = callEnv?.["PATH"];
  if (callPath !== undefined && callPath !== expectedPath) {
    throw refuse("the call's environment sets PATH, which decides which program a name runs (programs are looked up on the PATH the sandbox fixes)");
  }
  const startsShell = argv[0] !== undefined && isShellProgram(shellProgramName(argv[0]));
  for (const name of ["HOME", "ZDOTDIR"]) {
    if (callEnv?.[name] !== undefined || (startsShell && policyEnv?.[name] !== undefined)) {
      throw refuse(`the environment overrides ${name}, which decides which startup files a shell reads`);
    }
  }
  if (startsShell) {
    const scan = scanShellInvocation(argv, 1);
    const options = argv.slice(1, scan.command ?? argv.length);
    if (scan.command === undefined || options.some((word) => word === "--rcfile" || word === "--init-file" || word === "--login" || /^-[^-]*[il]/.test(word))) {
      throw refuse(`${argv[0]} runs commands the line does not hold or reads startup files (only \`${argv[0]} -c <line>\`, not a login or interactive shell, is checked; the shell tool runs \`-c\` with \`loginShell: false\`)`);
    }
  }
  const started: AllowlistProgram[] = [...programs, ...asked.map((program) => ({ words: [program], wrapped: true }))];
  for (const { words, wrapped } of started) {
    const program = words[0];
    if (program === undefined) throw refuse("a program name decided only when the line runs");
    // Every hop: behind `command`, `builtin`, `time`, `env`, `exec` or `nohup` bash may still run the name as a builtin.
    const builtinHazard = allowlistBuiltinHazard(words, (callback) => programAllowlisted(allowlist, callback, pathDirectories));
    if (builtinHazard !== undefined && !trusted) throw refuse(`${builtinHazard}.${trustHint}`);
    if (!wrapped && ALLOWLIST_FREE_BUILTINS.has(program)) {
      if (!trusted && words.some((word) => word === undefined)) throw refuse(`${program} with an argument decided only when the line runs`);
      continue;
    }
    if (!programAllowlisted(allowlist, program, pathDirectories)) throw refuse(program);
    const argumentHazard = allowlistProgramArgumentHazard(words);
    if (argumentHazard !== undefined && !trusted) throw refuse(`${argumentHazard}.${trustHint}`);
    if (GENERIC_LAUNCHERS.has(shellProgramName(program)) && !trusted) throw refuse(`${program} runs the program its arguments name.${trustHint}`);
    if (isShellProgram(shellProgramName(program)) && !trusted) throw refuse(`${program} started by the line runs commands it does not hold.${trustHint}`);
  }
}

/**
 * `commandAllowlist` for the docker CLI argv DockerSandbox builds itself ({@link DOCKER_CLI_RUNNER_SANDBOXES}): every
 * program the walk saw it start is one the runner's allowlist names. The argv's words are Core's own, so the agent's
 * line, environment and shell checks ({@link assertEveryProgramAllowlisted}) are not applied to them.
 */
function assertRunnerProgramsAllowlisted(
  allowlist: readonly string[],
  programs: readonly AllowlistProgram[],
  asked: readonly string[],
  pathDirectories: readonly string[]
): void {
  if (allowlist.length === 0) return;
  for (const words of [...programs.map((entry) => entry.words), ...asked.map((program) => [program])]) {
    const program = words[0];
    if (program === undefined || !programAllowlisted(allowlist, program, pathDirectories)) {
      throw new Error(`Sandbox command is not in commandAllowlist: ${program ?? "a program name decided only when the line runs"}`);
    }
  }
}

/**
 * macOS and Windows filesystems are case-insensitive by default: `RM notes.txt` executes `/bin/rm`
 * there, so a rule for `rm` must match `RM`. Folding everywhere else too would only over-match.
 */
const COMMAND_NAMES_FOLD_CASE = process.platform === "darwin" || process.platform === "win32";

function commandRuleMatches(rule: string, command: string): boolean {
  const fold = (value: string): string => (COMMAND_NAMES_FOLD_CASE ? value.toLowerCase() : value);
  const trimmed = fold(rule.trim());
  if (!trimmed) {
    return false;
  }
  const folded = fold(command);
  const commandName = path.basename(folded);
  if (trimmed === folded || trimmed === commandName) {
    return true;
  }
  if (!trimmed.includes("*")) {
    return false;
  }
  const pattern = new RegExp(`^${escapeRegExp(trimmed).replace(/\\\*/g, ".*")}$`, "s");
  return pattern.test(folded) || pattern.test(commandName);
}

function buildSandboxEnvironment(
  policy: SandboxPolicy,
  commandEnv: Record<string, string> | undefined,
  options: SandboxEnvironmentOptions
): NodeJS.ProcessEnv {
  const inheritEnv = ownField(policy, "inheritEnv") ?? options.defaultInheritEnv;
  const env: NodeJS.ProcessEnv = inheritEnv
    ? stripProviderCredentialEnv(process.env)
    : options.includeMinimalEnv
      ? minimalProcessEnv(process.env)
      : childEnvironment();

  for (const [key, value] of Object.entries(ownField(policy, "env") ?? {})) {
    env[key] = value;
  }
  for (const key of ownField(policy, "secretEnv") ?? []) {
    const value = hostVariable(key);
    if (value !== undefined) {
      env[key] = value;
    }
  }
  for (const [key, value] of Object.entries(commandEnv ?? {})) {
    env[key] = value;
  }

  return env;
}

function minimalProcessEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = childEnvironment();
  for (const key of ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "SystemRoot", "WINDIR"]) {
    if (Object.hasOwn(source, key) && source[key] !== undefined) {
      env[key] = source[key];
    }
  }
  return env;
}

const DOCKER_NETWORK_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/u;

function resolveDockerNetworkName(value: string): string {
  if (!regExpTest(DOCKER_NETWORK_NAME, value) || value === "host" || value === "none") {
    throw new Error("Docker sandbox dockerNetwork must be a non-empty named network, not host or none.");
  }
  return value;
}

/**
 * The approval policy a Docker command is graded by. With the host's Docker socket, every command no `deny` rule refuses is asked about.
 */
function dockerCommandApproval(policy: DockerSandboxPolicy): OmegaWorkerCommandApprovalPolicy | undefined {
  const configured = ownField(policy, "commandApproval");
  if (ownField(policy, "dockerSocket") !== "host") return configured;
  return {
    ...ownOptionCopy<OmegaWorkerCommandApprovalPolicy, keyof OmegaWorkerCommandApprovalPolicy>(configured ?? {}, ["deny", "requireApprovalFor", "autoApproveMaxRisk"]),
    allow: [], defaultDecision: "requires_approval", ask: "approveTool" // no rule has to match, whatever the command's text
  };
}

function dockerEnvArgs(policy: SandboxPolicy, commandEnv: Record<string, string> | undefined): string[] {
  const explicitEnv = {
    ...(ownField(policy, "env") ?? {}),
    ...(commandEnv ?? {})
  };
  const socketEnabled = ownField(policy, "dockerSocket") === "host";
  const explicitKeys = new Set(Object.keys(explicitEnv));
  const hostEnvKeys = new Set<string>();
  if (ownField(policy, "inheritEnv") === true) {
    for (const key of Object.keys(process.env)) {
      if (!isProviderCredentialEnvName(key)) {
        hostEnvKeys.add(key);
      }
    }
  }
  for (const key of ownField(policy, "secretEnv") ?? []) {
    hostEnvKeys.add(key);
  }

  return [
    ...[...hostEnvKeys]
      .filter((key) => key !== "DOCKER_HOST" || !socketEnabled)
      .filter((key) => !explicitKeys.has(key) && hostVariable(key) !== undefined && dockerHostValueCarried(policy, key))
      .sort()
      .flatMap((key) => ["--env", key]),
    ...Object.entries(explicitEnv)
      .filter(([key]) => key !== "DOCKER_HOST" || !socketEnabled)
      .flatMap(([key, value]) => ["--env", `${key}=${value}`])
  ];
}

function dockerNetworkMode(
  network: SandboxPolicy["network"] | undefined,
  dockerNetwork: SandboxPolicy["dockerNetwork"] | undefined
): string {
  return dockerNetwork ?? (network === "none" ? "none" : "bridge"); // 'egress' never reaches here: the constructor refuses it.
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsForbiddenCommandToken(haystack: string, token: string): boolean {
  if (token === "") {
    return false;
  }
  let offset = haystack.indexOf(token);
  while (offset !== -1) {
    if (!isAllowedForbiddenCommandTokenOccurrence(haystack, token, offset)) {
      return true;
    }
    offset = haystack.indexOf(token, offset + token.length);
  }
  return false;
}

function isAllowedForbiddenCommandTokenOccurrence(haystack: string, token: string, offset: number): boolean {
  if (token !== ".git") {
    return false;
  }
  return isRemoteGitRepositoryUrl(commandWordAt(haystack, offset));
}

function commandWordAt(line: string, offset: number): string {
  let start = offset;
  while (start > 0 && !isShellWordDelimiter(line[start - 1])) {
    start -= 1;
  }
  let end = offset;
  while (end < line.length && !isShellWordDelimiter(line[end])) {
    end += 1;
  }
  return line.slice(start, end).replace(/^["']+|["']+$/g, "");
}

function isShellWordDelimiter(character: string | undefined): boolean {
  return character === undefined || /[\s;&|<>(){}\[\]]/.test(character);
}

function isRemoteGitRepositoryUrl(value: string): boolean {
  if (!value.endsWith(".git")) {
    return false;
  }
  if (/^(?:https?|ssh|git):\/\/[^\s/]+\/[^\s]+\.git$/i.test(value)) {
    return true;
  }
  return /^[^@\s/]+@[^\s:]+:[^\s]+\.git$/.test(value);
}

/**
 * The words of a command that may name a path. `skipCopiedText` leaves out text the line only copies. Pass `false` for a line
 * that already had words blanked: it no longer reads as the line that runs, so nothing more may be left out of it.
 */
function commandPathTokenCandidates(command: SandboxRunCommand, skipCopiedText = true): Map<string, boolean> {
  const argv = [command.command, ...(command.args ?? [])];
  // Only a `-c` line can hold a here-document, and only these shells end it where the lexer does (csh does not).
  const script = skipCopiedText && BASH_READ_SHELLS.has(path.basename(command.command)) ? scanShellInvocation(argv, 1).command : undefined;
  const values = [...argv.map((value, index) => (index === script ? withoutCopiedHeredocBodies(value) : value)), ...Object.values(command.env ?? {})];
  const candidates = new Map<string, boolean>(); // whether the path was found only inside a longer word
  for (const value of values) {
    for (const part of value.split(/[;&|\n]+/)) { const git = readsGitObjects(part.split(/[\s"'`,()[\]{}]+/)); for (const rawToken of part.split(WORD_BREAK)) {
      const token = normalizeCommandPathToken(rawToken);
      if (token !== undefined) {
        candidates.set(token, false);
      }
      for (const piece of quotedPathPieces(rawToken, git)) if (!candidates.has(piece)) candidates.set(piece, true);
    } }
  }
  return candidates;
}

/** `antiLeak.forbiddenPaths` as a refusal names them. */
function listedPaths(root: string, forbidden: readonly string[]): string[] {
  return forbidden.filter((entry) => entry).map((entry) => relativeToRoot(root, path.resolve(root, entry)));
}

/** Programs that only copy a here-document's body to their output. */
const HEREDOC_COPY_PROGRAMS = new Set(["cat", "tee"]);

/**
 * `line` without its here-document bodies when the whole line is one bare `cat` or `tee` copying them, as in
 * `cat > a.test.ts <<'EOF'`: that body is file content, so a `.omega` string in it is not a path the command
 * opens. Any other line is scanned whole: a second command, a function, a program named by a path, any
 * substitution in a word, target or body, a body with a backslash-newline (bash joins it first), a delimiter that is
 * not a plain name, bare, wholly quoted or after one backslash (`<<E$X`: bash and the lexer can end the body at
 * different lines), or anything the lexer cannot read. The shell-line guard still judges every path really named.
 */
function withoutCopiedHeredocBodies(line: string): string {
  if (!line.includes("<<")) return line;
  const { tokens, anomalies } = lexShellLine(line);
  const end = tokens.findIndex((token) => token.kind !== "word" && token.kind !== "redirect");
  const command = tokens.slice(0, end < 0 ? tokens.length : end);
  const first = command.find((token) => token.kind === "word");
  if (
    anomalies.length > 0 ||
    tokens.slice(command.length).some((token) => token.kind !== "op" || token.op !== "\n") ||
    first?.kind !== "word" ||
    !HEREDOC_COPY_PROGRAMS.has(plainText(first) ?? "") ||
    !command.every(onlyCopiesText)
  ) {
    return line;
  }
  const spans = command.flatMap((token) => (token.kind === "redirect" && token.heredocSpan !== undefined ? [token.heredocSpan] : []));
  const unread = line.slice(0, Math.min(...spans.map(([start]) => start))).replace(/(?<!<)<<-?[ \t]*(?:'[\w.-]+'|"[\w.-]+"|\\?[\w.-]+)(?=[ \t\n;&|<>()]|$)/gu, "");
  if (unread.includes("<<") || spans.some(([start, stop]) => line.slice(start, stop).includes("\\\n"))) return line;
  // From the last body to the first, so an earlier span still points at its own text.
  return spans.sort((a, b) => b[0] - a[0]).reduce((text, [start, stop]) => `${text.slice(0, start)}${text.slice(stop)}`, line);
}

/** A word, or a redirect's target and body, made of plain text and `$NAME` only: nothing in it runs a program. */
function onlyCopiesText(token: ShellToken): boolean {
  const parts = token.kind === "word" ? token.parts : token.kind === "redirect" ? [...(token.target?.parts ?? []), ...(token.heredoc ?? [])] : [];
  return parts.every((part) => part.kind === "text" || part.kind === "param");
}

function normalizeCommandPathToken(rawToken: string): string | undefined {
  const trimmed = rawToken.trim().replace(/^["']+|["']+$/g, "");
  if (!trimmed) {
    return undefined;
  }
  const assignmentIndex = trimmed.indexOf("=");
  const token = assignmentIndex > 0 ? trimmed.slice(assignmentIndex + 1).replace(/^["']+|["']+$/g, "") : trimmed;
  if (!token || token === "." || token === "..") {
    return undefined;
  }
  return token;
}

/**
 * Compares every protected path with its snapshot. Each changed read-only path with a copy is put
 * back; then every change is reported to `onViolation`, and {@link SandboxProtectedPathMutationError}
 * is thrown for the first one. Shared by the local and Docker sandboxes, which both check after a command.
 */
async function assertProtectedPathSnapshotsUnchanged(
  root: string,
  snapshots: readonly AntiLeakProtectedPathSnapshot[],
  commandLine: string,
  result: SandboxCommandResult | undefined,
  antiLeak: SandboxAntiLeakPolicy | undefined
): Promise<void> {
  const ran = result !== undefined ? `the command ran and exited ${result.exitCode}` : "the command ran";
  const changes: { readonly snapshot: AntiLeakProtectedPathSnapshot; readonly message: string; readonly reverted: boolean }[] = [];
  for (const snapshot of snapshots) {
    const currentFingerprint = await fingerprintOfSnapshotPath(snapshot);
    if (currentFingerprint === snapshot.fingerprint) continue;
    let outcome = "its changes stay";
    let reverted = false;
    if (snapshot.copy !== undefined) {
      try {
        await restoreReadOnlyPath(root, snapshot.resolved, snapshot.copy);
        // The folder above a mounted path is a new one now; the restore throws when it could not put the path back.
        reverted = snapshot.mountedReadOnly === true || (await fingerprintOfSnapshotPath(snapshot)) === snapshot.fingerprint;
        outcome = reverted ? "reverted to its contents before the command" : "its changes stay: the restored copy does not match";
      } catch (error) {
        outcome = `its changes stay: it could not be restored, ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    changes.push({
      snapshot,
      reverted,
      message: `Sandbox anti-leak policy detected command mutation of protected path: ${snapshot.matched} (${ran}; ${outcome})`
    });
  }
  if (changes.length === 0) return;
  for (const change of changes) {
    try {
      reportAntiLeakViolation(antiLeak, { operation: "exec", rule: change.snapshot.rule, requested: commandLine, matched: change.snapshot.matched, message: change.message });
    } catch {
      // The collector is a side channel; never let it mask the guard.
    }
  }
  const first = changes[0]!;
  const more = changes.length > 1 ? ` (and ${changes.length - 1} more protected path${changes.length > 2 ? "s" : ""}, reported to onViolation)` : "";
  throw new SandboxProtectedPathMutationError(`${first.message}${more}`, first.snapshot.matched, result, first.reverted);
}

function isAntiLeakPathExempt(resolved: string, exemptPaths: readonly string[]): boolean {
  return exemptPaths.some((entry) => resolved === entry || resolved.startsWith(`${entry}${path.sep}`));
}

function directoryHasExemptDescendant(dirResolved: string, exemptPaths: readonly string[]): boolean {
  return exemptPaths.some((entry) => entry === dirResolved || entry.startsWith(`${dirResolved}${path.sep}`));
}

async function fingerprintAntiLeakProtectedPath(
  resolved: string,
  metadataOnlyPaths: readonly string[] = [],
  exemptPaths: readonly string[] = []
): Promise<string> {
  try {
    if (isAntiLeakPathExempt(resolved, exemptPaths)) {
      return "exempt";
    }
    const metadataOnly = metadataOnlyPaths.some((entry) =>
      resolved === entry || resolved.startsWith(`${entry}${path.sep}`)
    );
    if (metadataOnly) {
      return await fingerprintAntiLeakMetadataTree(resolved, exemptPaths);
    }
    const info = await stat(resolved);
    const hash = createHash("sha256");
    hash.update(info.isDirectory() ? "dir:" : info.isFile() ? "file:" : "other:");
    hash.update(String(info.mode));
    hash.update(":");
    if (info.isDirectory()) {
      const entries = (await readdir(resolved, { withFileTypes: true })).sort((left, right) =>
        left.name.localeCompare(right.name)
      );
      for (const entry of entries) {
        const childResolved = path.join(resolved, entry.name);
        if (isAntiLeakPathExempt(childResolved, exemptPaths)) {
          continue;
        }
        hash.update(entry.name);
        hash.update(":");
        hash.update(await fingerprintAntiLeakProtectedPath(childResolved, metadataOnlyPaths, exemptPaths));
        hash.update("|");
      }
    } else if (info.isFile()) {
      hash.update(await readFile(resolved));
    } else {
      hash.update(String(info.size));
    }
    return hash.digest("hex");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return "missing";
    }
    throw error;
  }
}

const ANTI_LEAK_METADATA_FINGERPRINT_CONCURRENCY = 64;

interface AntiLeakMetadataFingerprintCandidate {
  readonly absolute: string;
  readonly relative: string;
}

interface AntiLeakMetadataFingerprintEntry {
  readonly record: string;
  readonly children: readonly AntiLeakMetadataFingerprintCandidate[];
}

/**
 * Fingerprint a metadata-only protected tree without following symlinks or reading file bodies.
 *
 * A recursive one-stat-at-a-time walk made a terminal command wait tens of seconds on a large
 * runtime-state directory. Worse, following a nested `node_modules` symlink could leave the declared
 * protected tree and re-enter the workspace. This flat manifest retains every relative path plus
 * type/mode/size/mtime/ctime (and a symlink's literal target), while a bounded batch keeps traversal
 * fast without creating an unbounded promise fan-out.
 */
async function fingerprintAntiLeakMetadataTree(root: string, exemptPaths: readonly string[] = []): Promise<string> {
  const records: string[] = [];
  await inspectAntiLeakMetadataTree({ absolute: root, relative: "." }, records, exemptPaths);
  // Code-unit order is locale-independent and substantially cheaper than Intl collation for the
  // tens of thousands of paths a mature workspace state tree can hold.
  records.sort(compareCodeUnits);
  const hash = createHash("sha256");
  hash.update("omega-anti-leak-metadata-tree/v1\0");
  for (const record of records) {
    hash.update(record);
    hash.update("\0");
  }
  return hash.digest("hex");
}

async function inspectAntiLeakMetadataTree(
  root: AntiLeakMetadataFingerprintCandidate,
  records: string[],
  exemptPaths: readonly string[] = []
): Promise<void> {
  const pending: Array<AntiLeakMetadataFingerprintCandidate | undefined> = [root];
  let cursor = 0;
  let active = 0;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const pump = (): void => {
      if (settled) return;
      while (active < ANTI_LEAK_METADATA_FINGERPRINT_CONCURRENCY && cursor < pending.length) {
        const index = cursor;
        cursor += 1;
        const candidate = pending[index];
        pending[index] = undefined;
        if (candidate === undefined || isAntiLeakPathExempt(candidate.absolute, exemptPaths)) continue;
        active += 1;
        void inspectAntiLeakMetadataEntry(candidate, exemptPaths).then((entry) => {
          if (settled) return;
          records.push(entry.record);
          // Do not spread a directory's children into push(): a sufficiently wide directory can
          // exceed V8's argument-count ceiling before the bounded worker pool sees any of them.
          for (const child of entry.children) pending.push(child);
        }).catch((error: unknown) => {
          if (settled) return;
          settled = true;
          reject(error);
        }).finally(() => {
          active -= 1;
          if (settled) return;
          if (active === 0 && cursor >= pending.length) {
            settled = true;
            resolve();
            return;
          }
          pump();
        });
      }
    };
    pump();
  });
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

async function inspectAntiLeakMetadataEntry(
  candidate: AntiLeakMetadataFingerprintCandidate,
  exemptPaths: readonly string[] = []
): Promise<AntiLeakMetadataFingerprintEntry> {
  try {
    const info = await lstat(candidate.absolute);
    const kind = info.isDirectory()
      ? "dir"
      : info.isFile()
        ? "file"
        : info.isSymbolicLink()
          ? "symlink"
          : "other";
    let linkTarget = "";
    let children: readonly AntiLeakMetadataFingerprintCandidate[] = [];
    if (kind === "dir") {
      const entries = await readdir(candidate.absolute, { withFileTypes: true });
      children = entries
        .map((entry) => ({
          absolute: path.join(candidate.absolute, entry.name),
          relative: candidate.relative === "." ? entry.name : `${candidate.relative}/${entry.name}`
        }))
        .filter((child) => !isAntiLeakPathExempt(child.absolute, exemptPaths));
    } else if (kind === "symlink") {
      linkTarget = await readlink(candidate.absolute);
    }
    const ignoreDirTimestamps = kind === "dir" && directoryHasExemptDescendant(candidate.absolute, exemptPaths);
    return {
      record: [
        candidate.relative,
        kind,
        String(info.mode),
        ignoreDirTimestamps ? "exempt-dir-size" : String(info.size),
        ignoreDirTimestamps ? "exempt-dir-mtime" : String(info.mtimeMs),
        ignoreDirTimestamps ? "exempt-dir-ctime" : String(info.ctimeMs),
        linkTarget
      ].join("\0"),
      children
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { record: `${candidate.relative}\0missing`, children: [] };
    }
    throw error;
  }
}

async function canonicalizeFromNearestExistingAncestor(resolved: string, mustExist: boolean): Promise<string> {
  let current = path.resolve(resolved);
  const missingSuffix: string[] = [];
  while (true) {
    let currentExists = false;
    try {
      await lstat(current);
      currentExists = true;
      let canonical: string;
      try {
        canonical = await realpath(current);
      } catch (error) {
        throw new Error(`Sandbox path has an unresolved symlink component: ${resolved}`, { cause: error });
      }
      if (mustExist && missingSuffix.length > 0) {
        // Plain not-found — NOT a sandbox/permission failure. The old "Sandbox path does not exist"
        // wording read like the sandbox was misconfigured/blocking, confusing users + the agent when a
        // path was simply mistyped or absent (2026-07-14). Use standard not-found phrasing.
        const error = new Error(`No such file or directory: ${resolved}`);
        if (missingSuffix.length === 1) {
          Object.assign(error, { code: "ENOENT" });
        }
        throw error;
      }
      return path.resolve(canonical, ...missingSuffix);
    } catch (error) {
      if (currentExists || (error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        throw new Error(`Sandbox could not resolve path ancestry: ${resolved}`);
      }
      missingSuffix.unshift(path.basename(current));
      current = parent;
    }
  }
}

function relativeToRoot(root: string, resolved: string): string {
  const relative = path.relative(root, resolved);
  return relative === "" ? "." : relative;
}

/**
 * Returns the matched protected path (relative to root, for reporting) when
 * `resolved` is, or is nested under, any entry in `protectedPaths`. Entries may
 * be relative to root or absolute inside it. Directory mutations also set `includeDescendants`
 * to protect entries below the requested path. Returns undefined when no match.
 */
async function matchAntiLeakPath(
  root: string,
  resolved: string,
  protectedPaths: readonly string[] | undefined,
  includeDescendants = false, names: readonly string[] = []
): Promise<string | undefined> {
  if ((!protectedPaths || protectedPaths.length === 0) && names.length === 0) {
    return undefined;
  }
  const resolvedCandidates = await antiLeakResolvedPathCandidates(root, resolved);
  for (const entry of protectedPaths ?? []) {
    if (!entry) {
      continue;
    }
    const protectedAbsolute = path.resolve(root, entry);
    const protectedCandidates = await antiLeakResolvedPathCandidates(root, protectedAbsolute);
    for (const resolvedCandidate of resolvedCandidates) {
      for (const protectedCandidate of protectedCandidates) {
        if (isPathInsideRoot(protectedCandidate, resolvedCandidate)
          || (includeDescendants && isPathInsideRoot(resolvedCandidate, protectedCandidate))) {
          return relativeToRoot(root, protectedAbsolute);
        }
      }
    }
  }
  return names.length === 0 ? undefined : protectedNameOf(await antiLeakResolvedPathCandidates(root, root), resolvedCandidates, createForbiddenNameTest(names));
}

/**
 * {@link matchAntiLeakPath} for many paths in one guard walk: the protected paths' own candidates are
 * resolved once (not per path), and each path's verdict is remembered. Same answers, same order. `real` reads each path once.
 */
function antiLeakPathMatcher(root: string, protectedPaths: readonly string[], names: readonly string[], real: PathLookup<string>): (resolved: string) => Promise<string | undefined> {
  let protectedCandidates: Promise<Array<{ readonly matched: string; readonly candidates: readonly string[] }>> | undefined;
  const verdicts = new Map<string, Promise<string | undefined>>(); let roots: Promise<string[]> | undefined;
  const forbiddenName = createForbiddenNameTest(names);
  const match = async (resolved: string): Promise<string | undefined> => {
    protectedCandidates ??= Promise.all(protectedPaths.filter((entry) => entry).map(async (entry) => {
      const protectedAbsolute = path.resolve(root, entry);
      return { matched: relativeToRoot(root, protectedAbsolute), candidates: await antiLeakResolvedPathCandidates(root, protectedAbsolute, real) };
    }));
    const resolvedCandidates = await antiLeakResolvedPathCandidates(root, resolved, real);
    for (const entry of await protectedCandidates) {
      for (const resolvedCandidate of resolvedCandidates) {
        for (const protectedCandidate of entry.candidates) {
          if (resolvedCandidate === protectedCandidate || resolvedCandidate.startsWith(`${protectedCandidate}${path.sep}`)) {
            return entry.matched;
          }
        }
      }
    }
    const named = names.length === 0 ? undefined : protectedNameOf(await (roots ??= antiLeakResolvedPathCandidates(root, root, real)), resolvedCandidates, forbiddenName);
    return named ?? ((await cannotBeResolved(resolved, real)) ? UNRESOLVED : undefined);
  };
  return (resolved) => {
    let verdict = verdicts.get(resolved);
    if (verdict === undefined) {
      verdict = match(resolved);
      verdicts.set(resolved, verdict);
    }
    return verdict;
  };
}

async function antiLeakResolvedPathCandidates(root: string, resolved: string, realPath: PathLookup<string> = realpathIfExists): Promise<string[]> {
  const candidates = new Set<string>([resolved]);
  const real = await realPath(resolved);
  if (real !== undefined) {
    candidates.add(real);
  } else {
    const potential = await realpathWithNearestExistingAncestor(root, resolved, realPath);
    if (potential !== undefined) {
      candidates.add(potential);
    }
  }
  return [...candidates];
}

async function realpathWithNearestExistingAncestor(root: string, resolved: string, realPath: PathLookup<string>): Promise<string | undefined> {
  let current = resolved;
  const suffix: string[] = [];
  if (isPathInsideRoot(root, resolved) && resolved.slice(root.length).split(path.sep).length > 16) {
    // Many directories, such as the slashes of an inline script or a file in a very deep folder: start from the first
    // missing one, so that not each of them is read. Reading one costs more the deeper it is.
    const end = await endOfFirstMissingDirectory(root, resolved, realPath);
    // With none missing, only the last name can be: the walk below reads it and its directory.
    if (end !== undefined) {
      current = resolved.slice(0, end);
      suffix.push(resolved.slice(end + 1));
    }
  }
  while (isPathInsideRoot(root, current)) {
    const real = await realPath(current);
    if (real !== undefined) {
      return path.join(real, ...suffix);
    }
    if (current === root) {
      return undefined;
    }
    suffix.unshift(path.basename(current));
    current = path.dirname(current);
  }
  return undefined;
}

async function realpathIfExists(resolved: string): Promise<string | undefined> {
  try {
    return await realpath(resolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    return undefined;
  }
}

/** `--memory` and `--cpus` for `docker create`, from the policy; throws on a value Docker would refuse. */
function dockerResourceLimitArgs(policy: DockerSandboxPolicy): string[] {
  const args: string[] = [], memory = ownField(policy, "memory"), cpus = ownField(policy, "cpus");
  if (memory !== undefined) {
    if (typeof memory !== "string" || !/^(?=.*[1-9])\d+(\.\d+)?[bkmg]?$/i.test(memory)) {
      throw new Error(`Docker sandbox memory must be a positive size such as "512m" or "2g": ${String(memory)}`);
    }
    args.push("--memory", memory);
  }
  if (cpus !== undefined) {
    if (typeof cpus !== "number" || !Number.isFinite(cpus) || cpus <= 0) {
      throw new Error(`Docker sandbox cpus must be a positive number: ${String(cpus)}`);
    }
    args.push("--cpus", String(cpus));
  }
  return args;
}

/** Whether a protected-path list names the root's own `.git` (then a writing `git` command is refused up front). */
function protectsGitRepository(root: string, protectedPaths: readonly string[]): boolean {
  return protectedPaths.some((entry) => entry !== "" && path.resolve(root, entry) === path.join(root, ".git"));
}

/** Hands a violation to `antiLeak.onViolation` as the policy holds it (never `Object.prototype`'s), with the policy as `this`. */
function reportAntiLeakViolation(antiLeak: SandboxAntiLeakPolicy | undefined, violation: SandboxAntiLeakViolation): void {
  const onViolation = ownFieldOf(antiLeak, "onViolation");
  if (onViolation !== undefined && onViolation !== null) Reflect.apply(onViolation, antiLeak, [violation]);
}

/**
 * Every field of {@link SandboxExecutedVerificationAttemptOptions}: `DockerSandbox.beginExecutedVerificationAttempt`
 * copies each as the caller set it, and a field added to the type and not here stops compiling.
 */
const EXECUTED_VERIFICATION_ATTEMPT_OPTION_FIELDS = ["signal"] as const satisfies readonly (keyof SandboxExecutedVerificationAttemptOptions)[];
const executedVerificationAttemptOptionFieldsComplete: EveryField<SandboxExecutedVerificationAttemptOptions, typeof EXECUTED_VERIFICATION_ATTEMPT_OPTION_FIELDS> = true;
void executedVerificationAttemptOptionFieldsComplete;

// PPOLL-SANDBOX: the request, the policy and the host variables are read as their owners hold them (sandbox-request.ts).
// Imports are hoisted; they sit here so the change leaves every earlier line where it was.
import { ownCopy, ownField } from "./own-fields.js";
import { childEnvironment, hostVariable, ownFieldOf, ownOptionCopy, ownRunCommand, withoutSearchText, type EveryField } from "./sandbox-request.js";
import type { FileHandle } from "node:fs/promises";

// Source-root lease parents. Another process that releases its last lease removes the shared parents once they are
// empty (releasePhysicalLease), so a parent can vanish between this process's mkdir and its next use (ENOENT). That is
// not a fault: build the parents again, a bounded number of times. Once this process's lease file exists, the parents
// are not empty and stay. These declarations are hoisted; they sit here so every earlier line stays where it was.
const SOURCE_ROOT_LEASE_PARENT_ATTEMPTS = 8;

async function ensurePrivateOwnedLeaseParents(parents: readonly string[]): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      for (const parent of parents) await ensurePrivateOwnedLeaseDirectory(parent);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || attempt >= SOURCE_ROOT_LEASE_PARENT_ATTEMPTS) throw error;
    }
  }
}

/** Creates the lease file ("wx": an existing one still fails with EEXIST), building its parents again if one vanished. */
async function openSourceRootLeaseFile(prepared: { readonly lockPath: string; readonly parents: readonly string[] }): Promise<FileHandle> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await open(prepared.lockPath, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || attempt >= SOURCE_ROOT_LEASE_PARENT_ATTEMPTS) throw error;
      await ensurePrivateOwnedLeaseParents(prepared.parents);
    }
  }
}

/**
 * Whether a `requires_approval` command with no `commandApprover` goes to the runtime's approval gate: only when the policy
 * opted in (`commandApproval: { ask: "approveTool" }`) AND the gate is open for the tool call this command runs in. Neither
 * (the default, or no gate) refuses, as it always did. After every line the docs cite.
 */
function commandApprovalAsksGate(policy: object): boolean {
  return commandApprovalOptsIn(policy) && sandboxCommandApprovalGate() !== undefined;
}

/** The names of the variables a command sets (never the values). */
function commandEnvNames(command: SandboxRunCommand): string[] {
  return Object.keys(ownField(command, "env") ?? {});
}

/** What an approval is bound to: the real working directory, environment names, and stdin digest; changed before the spawn, it is void. */
async function commandBinding(input: { readonly cwd: string; readonly envNames: readonly string[]; readonly stdin?: string }): Promise<{ readonly fingerprint: string; readonly envNames: readonly string[] }> {
  const envNames = [...input.envNames].sort();
  const real = await realpathIfExists(input.cwd);
  const stdinDigest = sandboxStdinDigest(ownField(input, "stdin"));
  return { fingerprint: JSON.stringify([real ?? input.cwd, envNames, ...(stdinDigest !== undefined ? [stdinDigest] : [])]), envNames };
}
import { mergeCommandApprovals, sandboxCommandApprovalGate, type SandboxCommandGateContext } from "./sandbox-command-approval-gate.js";
import { gradeSandboxCommandApproval, sandboxStdinDigest } from "./sandbox-command-risk.js";
import { ShellReadBudget, TOO_LARGE_TO_GRADE, withinShellReadBudget } from "./worker-command-segments.js";
import { UNFOLLOWED_PROGRAMS } from "./shell-line-programs.js";

/** Whether the policy opted in to the run's approval gate (`commandApproval.ask: "approveTool"`), whether or not a gate is open right now. */
function commandApprovalOptsIn(policy: object): boolean {
  return ownFieldOf(ownField(policy as LocalSandboxPolicy, "commandApproval"), "ask") === "approveTool";
}

/** The line's grade when `commandApproval` holds it for approval (what the line grade returns unasked, for `inspectCommand`), else undefined. */
function requiresApprovalLine(line: string, policy: OmegaWorkerCommandApprovalPolicy, stdin?: string): OmegaWorkerCommandApproval | undefined {
  const approval = gradeSandboxCommandApproval({ command: line, ...(stdin !== undefined ? { stdin } : {}), policy });
  return approval.decision === "requires_approval" ? approval : undefined;
}

/** The text of a remote machine's workspace is not a host folder, so path rules are read against this fixed virtual root. */
const REMOTE_VIRTUAL_ROOT = "/omega-remote-workspace";

/**
 * The line-level checks of a `remote` sandbox, run before any machine exists: Docker's, on the command text. `antiLeak.forbiddenCommandTokens`
 * first, then the shell-line guard with `antiLeak.forbiddenPaths` read as text (relative paths against a fixed virtual workspace, absolute
 * paths as written; no file of the host is read), then `commandApproval` with `commandApprover`. Every program the line starts meets the allow and deny lists.
 * `onViolation` fires as in Docker. The approver is called with a copy of the policy's fields as `this`. `run` passes no `options` (ask and
 * report); `inspectCommand` passes `{ ask: false, report: false }`, as Docker's inspection does: the approver and the run's gate are never
 * asked, a line the gate would be asked about comes back in `requiresApproval`, and `onViolation` is not called. Only an own `false` turns
 * either off.
 */
async function assertRemoteCommandLinePolicy(policy: SandboxPolicy, command: SandboxRunCommand, options?: RemoteSandboxLinePreflightOptions): Promise<RemoteSandboxLinePreflightResult> {
  const ask = options === undefined || ownField(options, "ask") !== false;
  const report = options === undefined || ownField(options, "report") !== false;
  const wide = policy as LocalSandboxPolicy;
  const antiLeak = ownField(wide, "antiLeak");
  const commandApproval = ownField(wide, "commandApproval");
  const commandApprover = ownField(wide, "commandApprover"), programLists = remoteProgramLists(wide);
  if (antiLeak === undefined && commandApproval === undefined && programLists === undefined) return {};
  command = ownRunCommand(command);
  assertSandboxForbiddenCommandTokens(antiLeak, command, report);
  const { requiresApproval } = await assertDockerCommandLineNotDenied({
    mode: "docker", image: "remote", root: REMOTE_VIRTUAL_ROOT, ...programLists,
    ...(antiLeak !== undefined ? { antiLeak } : {}),
    ...(commandApproval !== undefined ? { commandApproval } : {}),
    ...(commandApprover !== undefined ? { commandApprover } : {})
  }, command, { ask, report });
  return requiresApproval !== undefined ? { requiresApproval } : {};
}

// The host Docker CLI receives literal argv, including container env assignments and commands.
// Mark only its internal LocalSandbox instances, and only for their configured executable.
const dockerCliSandboxExecutables = new WeakMap<LocalSandbox, string>();

function markDockerCliSandbox(sandbox: LocalSandbox, executable: string): LocalSandbox {
  dockerCliSandboxExecutables.set(sandbox, executable);
  return sandbox;
}

/** How long the output pipes may stay open after the command's process exits before the call settles with what was read. */
const SANDBOX_PIPE_DRAIN_AFTER_EXIT_MS = 250;

/**
 * Settles a spawned command {@link SANDBOX_PIPE_DRAIN_AFTER_EXIT_MS} after its process exits when `close` has not come by
 * then: a background process the command started (`sleep 300 & echo started`) can hold stdout and stderr open, and
 * `close` waits for it. Output already buffered is read first (one more poll of the event loop), then the call settles
 * with what was read and the exit code of the process that exited, and the parent's ends of the pipes are destroyed, so
 * later output is dropped. The background process keeps running (`dispose()` reaps it), unless read-only paths are put
 * back after the command (it ends with the group). Pipes closed within the bound settle on `close`; `afterSettle` runs either way.
 */
function settleOnExitAfterDrain(child: ChildProcess, settled: () => boolean, settle: (code: number | null) => void, afterSettle?: () => void): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  child.once("exit", (code) => {
    if (settled()) return;
    timer = setTimeout(() => {
      setImmediate(() => {
        if (settled()) return;
        settle(code);
        for (const stream of child.stdio.slice(1)) {
          if (stream === null || stream === undefined) continue;
          stream.removeAllListeners("data");
          stream.on("error", () => undefined);
          stream.destroy();
        }
        afterSettle?.();
      });
    }, SANDBOX_PIPE_DRAIN_AFTER_EXIT_MS);
  });
  child.once("close", () => {
    if (timer !== undefined) clearTimeout(timer);
    afterSettle?.();
  });
}

// Imported last (imports are hoisted) so the line numbers above stay put.
import type { ChildProcess } from "node:child_process";
import { SANDBOX_REAP_TOKEN_ENV, getSandboxReapToken, reapLocalSandboxCommandGroups, trackLocalSandboxCommandGroup } from "./sandbox-orphan-reap.js";

// The spawn observer (background shell jobs and the run-end orphan reap). At the end so that no line above it moves (the docs cite this file by line number).
/** A run command may carry a function under this symbol: the sandbox tells it what it started (the local process id, which is also its process group id, or the Docker container id). Observation only; it changes nothing about the command. */
const SANDBOX_SPAWN_OBSERVER: unique symbol = Symbol.for("omega.sandbox.spawn-observer");
/** What a sandbox started for one command. `exited` comes in a second call, as soon as that local process has ended: what is in its group then is what it left. */
interface SandboxSpawn { readonly pid?: number; readonly containerId?: string; readonly exited?: true }
/** The observer each own copy of a run command carries (the copy drops symbol fields). */
const sandboxSpawnObservers = new WeakMap<object, (spawn: SandboxSpawn) => void>();
function withSpawnObserverOf(original: SandboxRunCommand, copy: SandboxRunCommand): SandboxRunCommand {
  const observer = typeof original === "object" && original !== null && Object.hasOwn(original, SANDBOX_SPAWN_OBSERVER) ? (original as { readonly [SANDBOX_SPAWN_OBSERVER]?: unknown })[SANDBOX_SPAWN_OBSERVER] : undefined;
  if (typeof observer === "function") sandboxSpawnObservers.set(copy, observer as (spawn: SandboxSpawn) => void);
  return copy;
}
function notifySandboxSpawn(command: SandboxRunCommand, spawn: SandboxSpawn): void {
  try { sandboxSpawnObservers.get(command)?.(spawn); } catch { /* an observer cannot change or fail the command */ }
}

// The remote line preflight's program lists. At the end so that no line above it moves (the docs cite this file by line number).
/**
 * `commandDenylist`, `commandAllowlist` and the `env` whose PATH the allowlist resolves against, for the remote line
 * preflight: every program a `sh -c` line starts meets the lists, as in Docker, not only the first word. Undefined when
 * neither list is set.
 */
function remoteProgramLists(policy: LocalSandboxPolicy): Pick<DockerSandboxPolicy, "commandDenylist" | "commandAllowlist" | "env"> | undefined {
  const commandDenylist = ownField(policy, "commandDenylist"), commandAllowlist = ownField(policy, "commandAllowlist"), env = ownField(policy, "env");
  if ((commandDenylist ?? []).length === 0 && (commandAllowlist ?? []).length === 0) return undefined;
  return {
    ...(commandDenylist !== undefined ? { commandDenylist } : {}),
    ...(commandAllowlist !== undefined ? { commandAllowlist } : {}),
    ...(env !== undefined ? { env } : {})
  };
}

// The Docker line guard's container paths. At the end so that no line above it moves (the docs cite this file by line number).
/**
 * A protected-path matcher that also reads a path the container sees: one at or under `containerRoot` (where the container
 * mounts `root`) is matched again at its host place, so `/workspace/secrets/key` meets a `secrets` rule as `secrets/key` does,
 * and so is a workspace path through a link the container follows (`w -> /workspace`: `w/secrets/key`). `directoryOnHost`
 * gives that host place. Each link is read once for the command.
 */
function containerPathsOnHost(
  matcher: (resolved: string) => Promise<string | undefined>,
  root: string,
  containerRoot: string | undefined, reads: PathReads
): Pick<ShellLineGuardPolicy, "protectedPathOf" | "directoryOnHost"> {
  if (containerRoot === undefined) return { protectedPathOf: matcher };
  const linkTarget = reads.lookup((link) => readlink(link), MISSING);
  const directoryOnHost = (directory: string) => containerPathOnHost(directory, root, containerRoot, linkTarget);
  const protectedPathOf = async (resolved: string) => {
    const asWritten = await matcher(resolved);
    if (asWritten !== undefined) return asWritten;
    const onHost = await directoryOnHost(resolved);
    return onHost === undefined ? undefined : matcher(onHost);
  };
  return { protectedPathOf, directoryOnHost };
}

/** What reading a link gives for a path that does not exist; no link's target is empty. */
const MISSING = "";

/**
 * The host place of what the container opens at `resolved` (a container path, or the host spelling of a workspace path),
 * each workspace symlink on the way followed as the container follows it: a relative target from the link's directory,
 * an absolute one (`/workspace/...`, `/proc/self/root/...`) from the container's `/`. Undefined outside the workspace mount.
 */
async function containerPathOnHost(resolved: string, root: string, containerRoot: string, linkTarget: PathLookup<string>): Promise<string | undefined> {
  const mount = path.posix.resolve(containerRoot), inside = mount === "/" ? mount : `${mount}/`;
  const onHost = (containerPath: string): string | undefined => {
    if (containerPath === mount) return path.join(root);
    return containerPath.startsWith(inside) ? path.join(root, containerPath.slice(inside.length)) : undefined;
  };
  // Spelled from the container's `/` with every `..` kept (`wb/..`, `/workspace/..`): the walk reads each where the container does.
  const inRoot = resolved === root || resolved.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
  const pending = (inRoot ? `${containerRoot}/${resolved.slice(root.length)}` : resolved).split(path.sep === "/" ? "/" : /[\\/]/).reverse();
  let current = "/";
  let hops = 0;
  let missing = Infinity; // the length of a directory that does not exist: no link is below it
  while (pending.length > 0) {
    const part = pending.pop()!;
    if (part === "" || part === ".") continue;
    current = part === ".." ? path.posix.dirname(current) : current === "/" ? `/${part}` : `${current}/${part}`;
    if (current.length > LONGEST_PATH) continue;
    if (current.startsWith("/proc/") && regExpTest(/^\/proc\/(?:self|thread-self|\d+)(?:\/task\/\d+)?\/root$/, current)) current = "/";
    if (current.length > missing) continue;
    const host = current === containerRoot || hops >= 40 ? undefined : onHost(current);
    const target = host === undefined ? undefined : await linkTarget(host);
    missing = target === MISSING ? current.length : Infinity;
    if (target === undefined || target === MISSING) continue;
    hops += 1;
    current = target.startsWith("/") ? "/" : path.posix.dirname(current);
    pending.push(...target.split("/").reverse());
  }
  return onHost(current);
}

// The Docker line guard's glob targets. At the end so that no line above it moves (the docs cite this file by line number).
/**
 * The forbidden paths a glob is checked against when it matches no file on the host: each existing one at its host place
 * and real path, as LocalSandbox lists them, and at its place under `containerRoot`, so `/workspace/secrets*` and
 * `cd /workspace && cat secre?/key` meet a `secrets` rule as `secrets*` does.
 */
async function dockerProtectedTargets(
  root: string,
  forbidden: readonly string[],
  containerRoot: string | undefined
): Promise<{ path: string; matched: string }[]> {
  const targets: { path: string; matched: string }[] = [];
  for (const entry of forbidden) {
    const absolute = path.resolve(root, entry);
    const matched = relativeToRoot(root, absolute);
    const real = await realpathIfExists(absolute);
    if (real === undefined) continue;
    targets.push({ path: absolute, matched });
    if (real !== absolute) targets.push({ path: real, matched });
    const relative = path.relative(root, absolute);
    if (containerRoot === undefined || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
    targets.push({ path: path.posix.join(containerRoot, ...relative.split(path.sep)), matched });
  }
  return targets;
}

// Host variable values for `docker create`. At the end so that no line above it moves (the docs cite this file by line number).
/** How `docker create` gets the host values its bare `--env KEY` arguments ask for (see {@link dockerHostValues}). */
interface DockerHostValues {
  /** The `--env` arguments for argv: a name the env file holds is named by no other pair. */
  readonly args: readonly string[];
  /** The Docker CLI environment that answers each remaining bare `--env KEY`. */
  readonly env: Readonly<Record<string, string>>;
  /** The `--env-file` values, written to `directory` (created 0700, removed after the call) only for the call. */
  readonly file?: { readonly directory: string; readonly values: ReadonlyMap<string, string> };
}

/**
 * Where each host value (`secretEnv`, `inheritEnv`) asked for by a bare `--env KEY` travels: never on the `docker create`
 * argv, which any local user can read. Most go in the CLI's own environment. A name that steers the Docker CLI process or
 * its runner (PATH, HOME, the temp directories, `DOCKER_*`, Podman's `CONTAINER_*`, Go runtime and proxy settings, code-running names such as
 * `LD_*`) would change how the CLI runs there, so it goes in an `--env-file`, and every other pair naming it is dropped:
 * docker reads the file before every `--env`, so `--env HOME=/tmp` would otherwise win over the host's HOME.
 */
function dockerHostValues(args: readonly string[]): DockerHostValues {
  const env: Record<string, string> = {};
  const values = new Map<string, string>();
  const pairs: [string, string][] = [];
  for (let index = 0; index + 1 < args.length; index += 2) pairs.push([args[index]!, args[index + 1]!]);
  for (const [flag, key] of pairs) {
    const value = flag === "--env" && !key.includes("=") ? hostVariable(key) : undefined;
    if (value === undefined) continue;
    if (dockerHostValueInEnvFile(key)) values.set(key, value);
    else env[key] = value;
  }
  if (values.size === 0) return { args, env };
  const directory = path.join(tmpdir(), `omega-docker-env-${randomBytes(12).toString("hex")}`);
  const kept = pairs.filter(([, entry]) => !values.has(entry.split("=", 1)[0]!)).flat();
  return { args: ["--env-file", path.join(directory, "env"), ...kept], env, file: { directory, values } };
}
/** Whether a host value goes in the `--env-file` rather than the CLI's environment (see {@link dockerHostValues}). */
function dockerHostValueInEnvFile(key: string): boolean {
  return regExpTest(DOCKER_CLI_STEERING_ENVIRONMENT, key) || regExpTest(PODMAN_STEERING_ENVIRONMENT, key) || regExpTest(CODE_RUNNING_ENVIRONMENT, key);
}

/**
 * Whether a host value can reach the container at all. An env file cannot carry a line break, so an `--env-file` value
 * that holds one and is only inherited (an exported bash function, `BASH_FUNC_name%%`) is left out; one named in
 * `secretEnv` is kept, and the run is then refused naming it (see {@link runWithDockerHostValues}).
 */
function dockerHostValueCarried(policy: SandboxPolicy, key: string): boolean {
  if (!dockerHostValueInEnvFile(key) || (ownField(policy, "secretEnv") ?? []).includes(key)) return true;
  return !regExpTest(/[\r\n]/, hostVariable(key) ?? "");
}
import { PODMAN_STEERING_ENVIRONMENT } from "./container-runtime-trust.js"; // Podman's own names steer it the same way.
const DOCKER_CLI_STEERING_ENVIRONMENT = /^(?:HOME|PATH|TMPDIR|TMP|TEMP|DOCKER_\w*|GO(?:DEBUG|GC|MAXPROCS|MEMLIMIT|TRACEBACK)|(?:HTTPS?|ALL|NO)_PROXY|SSL_CERT_(?:FILE|DIR))$/i;
import { regExpTest } from "./own-fields.js";
import { cannotBeResolved, checkReadingOnce, LONGEST_PATH, PathReads, UNRESOLVED, type PathLookup } from "./path-lookups.js";

/** Run `docker create` with {@link dockerHostValues}: its env file is mode 0600 in a new 0700 directory, gone after the call. */
async function runWithDockerHostValues(docker: DockerCli, hostValues: DockerHostValues, command: SandboxRunCommand): Promise<SandboxCommandResult> {
  const call = Object.keys(hostValues.env).length > 0 ? { ...command, env: { ...hostValues.env } } : command;
  const file = hostValues.file;
  if (file === undefined) return docker.run(call);
  const broken = [...file.values.keys()].find((key) => regExpTest(/[\r\n]/, file.values.get(key)!));
  if (broken !== undefined) throw new Error(`Host variable ${broken} holds a line break, which a Docker env file cannot carry; the container was not created.`);
  await mkdir(file.directory, { mode: 0o700 });
  try {
    const text = [...file.values].map(([key, value]) => `${key}=${value}\n`).join("");
    await writeFile(path.join(file.directory, "env"), text, { encoding: "utf8", mode: 0o600, flag: "wx" });
    return await docker.run(call);
  } finally {
    await rm(file.directory, { recursive: true, force: true });
  }
}

/**
 * The HOME a command in a Docker run sees, so the line guard reads `~` and `$HOME` as the container does: the call's or
 * the policy's `env` HOME, else the host's when `inheritEnv` or `secretEnv` passes it, else the `/tmp` `docker create` sets.
 */
function dockerContainerHome(policy: SandboxPolicy, commandEnv: Readonly<Record<string, string>> | undefined): string {
  const explicit = ownFieldOf(commandEnv, "HOME") ?? ownFieldOf(ownField(policy, "env"), "HOME");
  if (explicit !== undefined) return explicit;
  const passed = ownField(policy, "inheritEnv") === true || (ownField(policy, "secretEnv") ?? []).includes("HOME");
  return (passed ? hostVariable("HOME") : undefined) ?? "/tmp";
}

// Read-only paths and `confineShell: "required"` on Linux. At the end so that no line above it moves (the docs cite this file by line number).
import { SANDBOX_COMMAND_TOKEN_ENV, endSandboxCommandProcesses, newSandboxCommandToken, sandboxCommandSupervision, withSandboxCommandReaper } from "./sandbox-orphan-reap.js";

/**
 * Whether the read-only paths are copied before a command and put back after it: whenever no kernel rule holds them. An active
 * seatbelt profile names them. Landlock confines writes to the writable roots and cannot make a path inside them read-only; on
 * Linux only the mount namespace does, when it runs, and only for a path it can bind (one that exists and does not hold the workspace).
 */
function readOnlyPathsNeedCopy(shell: SandboxShellConfinement, confineShell: unknown, root: string, readOnlyPaths: readonly string[] | undefined): boolean {
  if (shell.active && shell.mechanism === "macos-seatbelt") return false;
  if (process.platform !== "linux" || !linuxMountGate(confineShell, true).active || !probeLinuxMountConfinement().ok) return true;
  const realRoot = realpathOrUndefined(root) ?? path.resolve(root);
  return (readOnlyPaths ?? []).some((entry) => {
    if (entry === "") return false;
    const real = realpathOrUndefined(path.resolve(root, entry));
    return real === undefined || isPathInsideRoot(real, realRoot);
  });
}

function realpathOrUndefined(target: string): string | undefined {
  try {
    return realpathSync(target);
  } catch {
    return undefined;
  }
}

/**
 * `confineShell: "required"` with Landlock active: refused when the host cannot make the mount namespace, since Landlock alone
 * leaves the read-only paths, the home credential stores and the host's Unix sockets (a user service manager or a container
 * daemon reached through one runs work outside the sandbox) open.
 */
function requiredLinuxMountRefusal(shell: SandboxShellConfinement): Error | undefined {
  if (shell.mechanism !== "linux-landlock") return undefined;
  const probe = probeLinuxMountConfinement();
  if (probe.ok) return undefined;
  return sandboxShellConfinementUnavailableError({ ...shell, inactiveReason: `Landlock is active, but the Linux mount namespace it needs is unavailable (${probe.reason}). A program that set confineShell: "required" itself can set confineShell: "auto" instead; OMEGA_SHELL_CONFINEMENT does not change that option.` });
}

/**
 * After a command whose read-only paths are put back: ends what it left ({@link endSandboxCommandProcesses}), compares and
 * restores the protected paths, then raises a protected-path violation when it cannot be confirmed that nothing the command
 * started is still running (its supervisor was killed before it could say so), since such a process can write a read-only
 * path after the restore.
 */
async function assertCommandEndedAndSnapshotsUnchanged(
  root: string,
  snapshots: readonly AntiLeakProtectedPathSnapshot[],
  commandLine: string,
  result: SandboxCommandResult | undefined,
  antiLeak: SandboxAntiLeakPolicy | undefined,
  commandToken: string | undefined
): Promise<void> {
  const ended = commandToken === undefined || await endSandboxCommandProcesses(commandToken);
  await assertProtectedPathSnapshotsUnchanged(root, snapshots, commandLine, result, antiLeak);
  const restored = snapshots.find((snapshot) => snapshot.copy !== undefined);
  if (ended || restored === undefined) return;
  const message = `Sandbox anti-leak policy cannot confirm that every process the command started has ended, so one may still write protected path ${restored.matched} after its restore (${result !== undefined ? `the command ran and exited ${result.exitCode}` : "the command ran"})`;
  try {
    reportAntiLeakViolation(antiLeak, { operation: "exec", rule: restored.rule, requested: commandLine, matched: restored.matched, message });
  } catch {
    // The collector is a side channel; never let it mask the guard.
  }
  throw new SandboxProtectedPathMutationError(message, restored.matched, result, false);
}

// Declared last (imports are hoisted) so the line numbers cited above stay where they are.
import { quotedPathPieces, readsGitObjects, WORD_BREAK } from "./shell-line-paths.js";
import type { SandboxProtectedSearchPath, SandboxSearchProtection } from "./types.js";
import { createForbiddenNameTest, forbiddenNamesInCommands } from "./forbidden-names.js";

/**
 * {@link LocalSandbox.searchProtection}: the forbidden paths below `searchRoot`, and the read rule for any path a search
 * prints. Both come from {@link antiLeakPathMatcher} and {@link antiLeakResolvedPathCandidates}, which decide `readFile`.
 */
async function searchProtectionOf(root: string, searchRoot: string, forbiddenPaths: readonly string[] | undefined, names: readonly string[]): Promise<SandboxSearchProtection | undefined> {
  const entries = (forbiddenPaths ?? []).filter((entry) => entry);
  if (entries.length === 0 && names.length === 0) return undefined;
  const matches = antiLeakPathMatcher(root, entries, names, realpathIfExists); // files may change while the caller keeps this
  const searchRoots = await antiLeakResolvedPathCandidates(root, searchRoot);
  const excluded = new Map<string, SandboxProtectedSearchPath>();
  await Promise.all(entries.map(async (entry) => {
    const absolute = path.resolve(root, entry);
    const present = await lstat(absolute).then(() => true, () => false);
    if (!present) return;
    // As written and as it is on disk: a link's target, and the stored case on a case-insensitive disk.
    for (const candidate of await antiLeakResolvedPathCandidates(root, absolute)) {
      for (const base of searchRoots) {
        if (candidate === base || !isPathInsideRoot(base, candidate)) continue;
        const fromSearch = path.relative(base, candidate).split(path.sep).join("/");
        const fromRoot = path.relative(root, path.join(searchRoot, fromSearch)).split(path.sep).join("/");
        excluded.set(fromSearch, { name: relativeToRoot(root, absolute), fromSearch, fromRoot });
      }
    }
  }));
  if (names.length > 0) {
    // What is directly in the folder searched is named, so the result can say it was left out.
    const forbidden = createForbiddenNameTest(names);
    for (const name of await readdir(searchRoot).catch((): string[] => [])) {
      const fromRoot = path.relative(root, path.join(searchRoot, name)).split(path.sep).join("/");
      if (forbidden(name) && !excluded.has(name)) excluded.set(name, { name: fromRoot, fromSearch: name, fromRoot });
    }
  }
  return { excluded: [...excluded.values()], ...(names.length > 0 ? { excludedNames: names } : {}), protectedPathOf: (found) => matches(path.resolve(root, found)) };
}

/** `antiLeak.forbiddenNames`, checked. */
function forbiddenNamesOf(antiLeak: SandboxAntiLeakPolicy | undefined): readonly string[] {
  const names = ownFieldOf(antiLeak, "forbiddenNames") ?? [];
  createForbiddenNameTest(names);
  return names;
}

/** The outermost part of a path below the root that has a forbidden name, relative to the root. `roots` and `candidates` are both as written and with links resolved. */
function protectedNameOf(roots: readonly string[], candidates: readonly string[], forbidden: (name: string) => boolean): string | undefined {
  for (const candidate of candidates) {
    for (const root of roots) {
      if (!isPathInsideRoot(root, candidate)) continue;
      const parts = path.relative(root, candidate).split(path.sep);
      const at = parts.findIndex(forbidden);
      if (at !== -1) return parts.slice(0, at + 1).join(path.sep);
    }
  }
  return undefined;
}

/** The refusal of a command that names a protected path. `inWord`: the path was read out of a longer word (`HEAD:.env`), so the message says why. */
function protectedPathRefusal(matched: string, inWord = false, instead?: string): string {
  return `Sandbox anti-leak policy forbids command referencing protected path: ${matched}${inWord ? " (a name inside a longer word of the command looks like this protected path)" : ""}${instead !== undefined ? `. ${instead}` : ""}`;
}

/**
 * {@link antiLeakPathMatcher} for the words of a command: a forbidden name counts when the folder it would be in exists, since
 * the end of a URL or the middle of a sed script is not a path.
 */
function commandPathMatcher(root: string, protectedPaths: readonly string[], names: readonly string[], real: PathLookup<string>): (resolved: string) => Promise<string | undefined> {
  const listed = antiLeakPathMatcher(root, protectedPaths, [], real);
  if (names.length === 0) return listed;
  const any = antiLeakPathMatcher(root, protectedPaths, forbiddenNamesInCommands(names), real);
  return async (resolved) => {
    const matched = await any(resolved);
    if (matched === undefined) return undefined; // almost every word, after one look at the disk
    return await listed(resolved) ?? (await real(path.dirname(path.join(root, matched))) !== undefined ? matched : undefined);
  };
}

import { containerCliHome, insideRoot, pathsFollowed, refusePodmanHomeInside } from "./container-runtime-trust.js";
import { askContainerRuntime, CONTAINER_CLI_PATH, type ContainerRuntimeAnswer } from "./container-runtime-answer.js";

/**
 * An inspect template in the runtime's own terms: Podman's has `.ID` where Docker's has `.Id`, and Podman gives an image's
 * ID without the `sha256:` Docker puts before it.
 */
function containerInspectFormat(docker: DockerCli, format: string): string {
  if (docker.runtime !== "podman") return format;
  return format.replace("{{json .Id}}", "{{json .ID}}").replace("{{json .Image}}", '"sha256:{{.Image}}"');
}

/** Every field of {@link DockerSandboxPolicy}: a field added to the type and not here stops compiling. */
const DOCKER_SANDBOX_POLICY_FIELDS = [
  "mode", "provider", "egressAllowlist", "image", "containerWorkspaceRoot", "root", "network", "dockerNetwork", "dockerSocket", "timeoutMs", "env",
  "inheritEnv", "secretEnv", "commandAllowlist", "trustedCommandLines", "commandDenylist", "maxOutputBytes", "outputEncoding",
  "antiLeak", "commandApproval", "commandApprover", "confineShell", "egressAllowedPorts", "extraWritablePaths", "extraReadOnlyPaths",
  "unattended", "kernelReadableProtectedPaths", "confinedDeletePrograms", "tempDirectory", "dockerExecutable", "containerRuntime", "memory", "cpus", "userNamespace"
] as const satisfies readonly (keyof DockerSandboxPolicy)[];
const dockerSandboxPolicyFieldsComplete: EveryField<DockerSandboxPolicy, typeof DOCKER_SANDBOX_POLICY_FIELDS> = true;
void dockerSandboxPolicyFieldsComplete;

/** `{ ...policy }` with the fields the policy's class or base object holds too, which a plain spread drops. */
function heldDockerPolicy(policy: DockerSandboxPolicy): DockerSandboxPolicy {
  return { ...policy, ...ownOptionCopy(policy, DOCKER_SANDBOX_POLICY_FIELDS) };
}

/**
 * Where the first missing directory above `resolved` ends in it, or undefined when none is missing. The first few are read
 * one by one, since a script's words mostly go missing there; then the steps double, and the last one is halved. Below a
 * missing directory every path is missing, so this finds the first.
 */
async function endOfFirstMissingDirectory(root: string, resolved: string, realPath: PathLookup<string>): Promise<number | undefined> {
  const ends: number[] = [];
  for (let end = resolved.indexOf(path.sep, root.length + 1); end > 0; end = resolved.indexOf(path.sep, end + 1)) ends.push(end);
  const isThere = async (index: number) => (await realPath(resolved.slice(0, ends[index]))) !== undefined;
  let there = -1, step = 1;
  while (there + step < ends.length && await isThere(there + step)) {
    there += step;
    if (there >= 8) step *= 2;
  }
  let missing = Math.min(there + step, ends.length); // past the end: none is known to be missing
  while (missing - there > 1) {
    const middle = (there + missing) >> 1;
    if (await isThere(middle)) there = middle;
    else missing = middle;
  }
  return ends[missing];
}

// `protectIgnoredPaths` in the Docker sandbox. At the end so that no line above it moves.
import type { SpawnSyncReturns } from "node:child_process";

/** What holds a Docker source command's read-only paths. */
interface DockerReadOnlyProtection {
  /** The `--mount` arguments of the container. */
  readonly mountArgs: readonly string[];
  /** The host paths those mounts hold. */
  readonly mounted: readonly string[];
  /** The paths Git ignores, relative to the root; empty without `protectIgnoredPaths`. */
  readonly ignored: readonly string[];
}

/** Docker starts 2,000 mounts in under a second; their arguments stay well inside every system's limit for a command line. */
const MAX_IGNORED_PATH_MOUNTS = 2_000;
const MAX_IGNORED_PATH_MOUNT_CHARACTERS = process.platform === "win32" ? 20_000 : 500_000;

/** The error for a protection Docker cannot give in full. It names no path of the host. */
function ignoredPathsRefusal(why: string): Error {
  return new Error(`Docker sandbox antiLeak.protectIgnoredPaths cannot protect every path Git ignores: ${why}. Nothing was run or written.`);
}

function tooManyIgnoredPaths(count: number): Error {
  return ignoredPathsRefusal(`there are ${count} separate paths, more than one Docker command can mount; ignore whole folders in .gitignore, or list what matters in antiLeak.readOnlyPaths and turn protectIgnoredPaths off`);
}

function assertIgnoredPathsMountable(root: string, ignored: readonly string[]): void {
  if (ignored.some((entry) => path.resolve(root, entry) === root)) throw ignoredPathsRefusal("Git ignores the whole workspace folder");
  if (ignored.some((entry) => /[\r\n]/u.test(entry))) throw ignoredPathsRefusal("the name of an ignored path has a line break");
  const count = outermostPathsInside(root, ignored).length;
  if (count > MAX_IGNORED_PATH_MOUNTS) throw tooManyIgnoredPaths(count);
}

/** The entries below `root` as absolute paths, each once and without those inside another. */
function outermostPathsInside(root: string, entries: readonly string[]): string[] {
  const inside = new Set(entries.filter((entry) => entry).map((entry) => path.resolve(root, entry)).filter((entry) => entry !== root && isPathInsideRoot(root, entry)));
  return [...inside].filter((entry) => !isAtOrBelowOneOf(inside, path.dirname(entry), root));
}

/** Whether `resolved`, or a folder above it below `root`, is one of `paths`. */
function isAtOrBelowOneOf(paths: ReadonlySet<string>, resolved: string, root: string): boolean {
  for (let current = resolved; current !== root && current !== path.dirname(current); current = path.dirname(current)) {
    if (paths.has(current)) return true;
  }
  return false;
}

/** Throws when an ignored path that exists is in none of the `mounted` ones: the folder above it has become a link. */
async function assertIgnoredPathsHeld(root: string, ignored: readonly string[], mounted: readonly string[]): Promise<void> {
  const held = new Set(mounted);
  for (const resolved of outermostPathsInside(root, ignored)) {
    if (isAtOrBelowOneOf(held, resolved, root)) continue;
    const info = await lstat(resolved).catch(() => undefined), above = path.dirname(resolved);
    if (info === undefined) continue;
    // A link cannot be mounted; the snapshot puts it back after the command.
    if (info.isSymbolicLink() && await realpath(above) === path.join(await realpath(root), path.relative(root, above))) continue;
    throw ignoredPathsRefusal(`${relativeToRoot(root, resolved)} is below a link, or neither a file nor a folder`);
  }
}

/** The largest ignored file whose contents are kept during a Docker command, to put them back. */
const MAX_IGNORED_FILE_COPY_BYTES = 1024 * 1024;

/**
 * Notes where each ignored path is, for {@link assertProtectedPathSnapshotsUnchanged} after the run: a command can still move
 * one with the folder above it, or replace a link. A link and a single small file are put back.
 */
async function snapshotIgnoredPaths(root: string, antiLeak: SandboxAntiLeakPolicy | undefined, ignored: readonly string[]): Promise<AntiLeakProtectedPathSnapshot[]> {
  // The explicit read-only paths have a snapshot with their contents already.
  const skipped = new Set([...(ownFieldOf(antiLeak, "commandMutationExemptPaths") ?? []), ...(ownFieldOf(antiLeak, "readOnlyPaths") ?? [])].filter((entry) => entry).map((entry) => path.resolve(root, entry)));
  const budget = { remaining: SANDBOX_READ_ONLY_COPY_LIMIT_BYTES };
  const snapshots: AntiLeakProtectedPathSnapshot[] = [];
  for (const resolved of outermostPathsInside(root, ignored)) {
    const info = await lstat(resolved).catch(() => undefined);
    if (info === undefined || isAtOrBelowOneOf(skipped, resolved, root)) continue;
    const kept = info.isSymbolicLink() || (info.isFile() && info.size <= MAX_IGNORED_FILE_COPY_BYTES) ? await copyReadOnlyPath(resolved, budget) : undefined;
    const copy = kept?.kind === "copied" ? kept : undefined;
    const matched = relativeToRoot(root, resolved), fingerprint = await ignoredPathState(resolved);
    snapshots.push({ rule: "read-only-write", requested: matched, matched, resolved, fingerprint, metadataOnlyPaths: [], mountedReadOnly: true, ...(copy !== undefined ? { copy } : {}) });
  }
  return snapshots;
}

/**
 * Which folder holds `resolved`, where that folder really is, and where a link at `resolved` leads. The file or folder there
 * is not compared, because the host may change it meanwhile, such as a log that grows.
 */
async function ignoredPathState(resolved: string): Promise<string> {
  const above = path.dirname(resolved);
  try {
    const folder = await stat(above, { bigint: true });
    return [await realpath(above), folder.dev, folder.ino, await readlink(resolved).catch(() => "")].join("\0");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    throw error;
  }
}

function fingerprintOfSnapshotPath(snapshot: AntiLeakProtectedPathSnapshot): Promise<string> {
  return snapshot.mountedReadOnly === true
    ? ignoredPathState(snapshot.resolved)
    : fingerprintAntiLeakProtectedPath(snapshot.resolved, snapshot.metadataOnlyPaths, snapshot.exemptPaths);
}

/** Whether a confined command without a mount plan gets no Unix socket: nobody approves it (`unattended`), it runs under `"required"`, or the mount namespace works. */
function blocksUnixSockets(policy: LocalSandboxPolicy, mountWorks: boolean): boolean {
  return mountWorks || ownField(policy, "confineShell") === "required" || ownField(policy, "unattended") === true;
}

/** Who answers for the commands of a `LocalSandbox`. */
export interface SandboxAttendancePolicy {
  /**
   * `true` when nobody approves this sandbox's commands one by one. A local sandbox reads it on Linux under `confineShell: "auto"`
   * where the host cannot make the mount namespace that hides its Unix sockets: a confined command then cannot open a Unix socket,
   * and one that fails on it says so on stderr. Without it, it can. @default false
   */
  readonly unattended?: boolean;
}
