/**
 * @module sandbox-shell-confinement
 *
 * OS-level confinement for the child processes {@link LocalSandbox} spawns — and, when the host
 * cannot provide it, an HONEST machine-readable report that the child is NOT confined.
 *
 * ## Why this module exists
 *
 * `LocalSandbox` enforces its root on the FILE tools (`readFile`/`writeFile`/`listFiles`/
 * `deleteFile`) in-process, through `resolveInsideRoot` plus a realpath check. `run()` had no
 * equivalent: the spawned child is an ordinary OS process with the caller's full filesystem view,
 * so `bash -lc 'cat ../secret'` READ and `cp x ../` WROTE outside the advertised root while
 * `file_read`/`file_write` refused the very same path. The product advertised a containment
 * boundary that shell did not honour.
 *
 * ## What is actually enforceable, and what is not
 *
 * - **Writes: yes.** A deny-by-default write policy scoped to the sandbox roots plus scratch and
 *   tty devices is enforced by the host kernel, and it leaves real toolchains working — compilers,
 *   interpreters and package managers READ from outside the workspace constantly but WRITE outside
 *   it rarely.
 * - **Reads: no — not without making the agent useless.** Every interpreter, compiler, and CLI the
 *   agent exists to drive lives outside the workspace (`/usr`, `/opt/homebrew`, `~/.nvm`,
 *   `~/.pyenv`, system trust stores). Confining reads to the workspace leaves an agent that cannot
 *   run `python3`. Reads are therefore deliberately NOT confined to the workspace — and every report
 *   this module produces says so out loud instead of letting a UI imply otherwise.
 * - **The policy's own protected paths and system-control programs: yes, by name.** The secret
 *   protected paths (`.ssh`, any custom entry) cannot be read or written; `.env`, `secrets`, `.git`
 *   and `.omega` cannot be written; the workspace root cannot be moved out from under those rules;
 *   `sudo`/`shutdown`/`reboot`/`mkfs*` cannot be exec'd — whatever program asks
 *   (`sandbox-kernel-rules.ts` decides, `sandbox-seatbelt-profile.ts` emits). Where no mechanism is
 *   active only the text guard checks these (`policyEnforcement: "text-guard-only"`).
 *
 * That asymmetry is the contract: **shell writes are contained; the secret protected paths are
 * unreadable; `.env` and `secrets/` — nothing can write them, any program can read them, and the text
 * guard refuses only a line that NAMES them (`grep -r .`, `tar`, a script the model wrote read them
 * unnamed); other shell reads are not confined.** Callers must render {@link SandboxConfinementReport}
 * rather than restating a root as "the sandbox".
 *
 * ## Mechanisms
 *
 * - `macos-seatbelt` — `/usr/bin/sandbox-exec -p <profile>`, kernel-enforced, on macOS.
 * - `linux-landlock` — Landlock (Linux 5.13+, `sandbox-linux-landlock.ts`), kernel-enforced writes. No
 *   other platform is claimed: an unverified path that failed open would recreate the bug fixed here.
 * - `none` — no mechanism. `mode:"auto"` still runs the command, and the report says
 *   `writeConfinement:"unenforced"`; `mode:"required"` refuses to run at all (fail closed).
 */
import { accessSync, constants as fsConstants, lstatSync, readdirSync, realpathSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import path from "node:path";
import { describeKernelRules } from "./sandbox-kernel-receipt.js";
import {
  canonicalizeForPolicy,
  deriveSandboxKernelRules,
  isPolicySafePath,
  kernelRulePaths,
  type SandboxKernelRules
} from "./sandbox-kernel-rules.js";
import { buildMacosSeatbeltProfile } from "./sandbox-seatbelt-profile.js";
import type { SandboxNetworkReport } from "./sandbox-network-confinement.js";
import { buildLinuxLandlockCommand, linuxLandlockRecoveryHint, probeLinuxLandlock } from "./sandbox-linux-landlock.js";

/**
 * How hard a {@link LocalSandbox} asks for OS-level confinement of the commands it spawns.
 *
 * - `off` (default) — no OS confinement is attempted. Reports state plainly that shell is
 *   unconfined, so the absence of enforcement is visible rather than assumed.
 * - `auto` — confine when the host offers a mechanism; otherwise run and report `unenforced`.
 * - `required` — confine or refuse. `run()` throws when no mechanism is available.
 */
export type SandboxShellConfinementMode = "off" | "auto" | "required";

/** The OS primitive enforcing confinement, or `none` when nothing is enforcing it. */
export type SandboxShellConfinementMechanism = "macos-seatbelt" | "linux-landlock" | "none";

/** Absolute path to the macOS seatbelt driver used by the `macos-seatbelt` mechanism. */
export const MACOS_SEATBELT_EXECUTABLE = "/usr/bin/sandbox-exec";

/** Stable identity of the confinement report shape, so consumers can version-check it. */
export const SANDBOX_CONFINEMENT_PROTOCOL = "omega-sandbox-confinement/v1" as const;

/**
 * Reads are never confined by this tier. Stated as a constant so every surface repeats the same
 * sentence and no caller has to invent a softer phrasing.
 */
export const SANDBOX_SHELL_READS_UNCONFINED_WARNING =
  "Shell reads are NOT confined to the workspace: a spawned command can read any file this OS user " +
  "can read, except the secret protected paths and the home directory's credential stores the kernel " +
  "denies when shell confinement is enforced. " +
  "Interpreters and toolchains live outside the workspace, so read confinement would break them.";

/**
 * Stated whenever no kernel mechanism is active: the protected paths and the command denylist are
 * then only a check of the command LINE, which a program that starts another program can pass.
 */
export const SANDBOX_SHELL_TEXT_GUARD_ONLY_WARNING =
  "Protected paths and denied programs are checked by the text guard only: it reads the command " +
  "line, so a program that starts another program (git, make, npm scripts, python -c, node -e) can " +
  "reach what the line never names. Kernel enforcement needs shell confinement on a supported host " +
  "(macOS seatbelt today).";

/**
 * The home directory's credential stores (relative to the home directory): the SSH, cloud, container,
 * package-registry and keychain stores. Under shell confinement the kernel denies every command reads
 * and writes of them, whatever the policy names, as it does a secret protected path;
 * `kernelReadableProtectedPaths` restores reads of one, by its absolute path (a toolchain that must read
 * one, such as `npm` reading `~/.npmrc`, needs that). A single file (`~/.netrc`) is denied as a file, a
 * directory with everything under it. The deny covers a store at its path: a hardlink or a copy made
 * before the run, outside that path, is not covered, and it denies the contents only, so a file's name
 * and size stay visible.
 */
export const SANDBOX_DEFAULT_HOME_SECRET_PATHS: readonly string[] = Object.freeze([
  ".ssh", ".aws", ".gnupg", ".config/gcloud",
  ".kube", ".docker/config.json", ".netrc", ".git-credentials", ".config/gh",
  ".npmrc", ".pypirc", ".cargo/credentials", ".cargo/credentials.toml",
  ".azure", ".terraform.d", ".config/op", "Library/Keychains",
  ".omega", ".config/omega", ".codex/auth.json", ".claude/.credentials.json",
  ".config/anthropic", ".config/openai", ".vault-token", ".pgpass", ".config/configstore"
]);

/** The stores of {@link SANDBOX_DEFAULT_HOME_SECRET_PATHS} that are single files, not directories. */
const SANDBOX_HOME_SECRET_FILES: ReadonlySet<string> = new Set([
  ".docker/config.json", ".netrc", ".git-credentials", ".npmrc", ".pypirc", ".cargo/credentials", ".cargo/credentials.toml",
  ".codex/auth.json", ".claude/.credentials.json", ".vault-token", ".pgpass"
]);

/**
 * Resolve Omega's own credential/state vault directories (`~/.omega` and `$OMEGA_HOME` when set),
 * excluding any path that contains `workspaceRoot` so a workspace inside the vault is never locked out.
 */
export function resolveOmegaVaultSecretPaths(options: {
  readonly workspaceRoot?: string;
  readonly homeDirectory?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
} = {}): readonly string[] {
  const env = ownField(options, "env") ?? process.env;
  const workspaceRoot = ownField(options, "workspaceRoot");
  const resolvedRoot = workspaceRoot !== undefined ? path.resolve(workspaceRoot) : undefined;
  const result = new Set<string>();
  const add = (candidate: string): void => {
    const resolved = path.resolve(candidate);
    if (
      resolvedRoot !== undefined &&
      (resolvedRoot === resolved || resolvedRoot.startsWith(`${resolved}${path.sep}`))
    ) {
      return;
    }
    result.add(resolved);
  };
  const explicitHome = ownField(options, "homeDirectory");
  if (explicitHome !== undefined && explicitHome.trim() !== "") {
    add(path.join(explicitHome, ".omega"));
    add(path.join(explicitHome, ".config", "omega"));
  } else {
    try {
      const h = homedir();
      if (h.trim() !== "") {
        add(path.join(h, ".omega"));
        add(path.join(h, ".config", "omega"));
      }
    } catch {
      // No home from the environment.
    }
    try {
      const u = userInfo().homedir;
      if (u.trim() !== "") {
        add(path.join(u, ".omega"));
        add(path.join(u, ".config", "omega"));
      }
    } catch {
      // No passwd entry.
    }
  }
  const omegaHome = ownField(env, "OMEGA_HOME")?.trim();
  if (omegaHome !== undefined && omegaHome.length > 0) {
    add(omegaHome);
  }
  const xdgConfigHome = ownField(env, "XDG_CONFIG_HOME")?.trim();
  if (xdgConfigHome !== undefined && xdgConfigHome.length > 0) {
    add(path.join(xdgConfigHome, "omega"));
  }
  return [...result];
}

/**
 * Stated whenever no kernel mechanism is active: nothing keeps a command from the home directory's
 * credentials, and the text guard only checks the protected paths the policy names.
 */
export const SANDBOX_SHELL_HOME_SECRETS_READABLE_WARNING =
  "The kernel confines no read on this host: a command can read every file this OS user can, your home directory's credentials " +
  `(${SANDBOX_DEFAULT_HOME_SECRET_PATHS.map((entry) => `~/${entry}`).join(", ")}) included. ` +
  "The text guard checks only the protected paths the policy names; these stores are not among them unless the policy lists them " +
  "(chat does), so a command line that names one is not refused by default, and a program that starts another program can reach any of them. " +
  "Only macOS shell confinement denies those reads in the kernel today.";

/**
 * The home credential store (as listed in {@link SANDBOX_DEFAULT_HOME_SECRET_PATHS}, such as `.aws`) that `candidate`
 * is at or inside, under either home (`$HOME` and the account's own), or `undefined`. Compared on canonical paths
 * (after realpath where the path exists), so a symlink into a store is caught; used to refuse a sandbox root, temp
 * directory or writable path that a spec names inside a store.
 */
export function homeCredentialStoreHolding(candidate: string, baseDir?: string): string | undefined {
  const homes: string[] = [];
  try {
    homes.push(homedir());
  } catch {
    // No home from the environment.
  }
  try {
    homes.push(userInfo().homedir);
  } catch {
    // No passwd entry.
  }
  const resolved = baseDir !== undefined ? path.resolve(baseDir, candidate) : path.resolve(candidate);
  const targets = [resolved, canonicalizeForPolicy(resolved)];
  const omegaHome = ownField(process.env, "OMEGA_HOME")?.trim();
  if (omegaHome !== undefined && omegaHome.length > 0) {
    const absOmegaHome = path.resolve(omegaHome);
    const stores = [absOmegaHome, canonicalizeForPolicy(absOmegaHome)];
    if (stores.some((store) => targets.some((target) => target === store || target.startsWith(`${store}${path.sep}`)))) return ".omega";
  }
  for (const home of homes) {
    if (home.trim() === "" || !path.isAbsolute(home)) continue;
    for (const entry of SANDBOX_DEFAULT_HOME_SECRET_PATHS) {
      const stores = [path.join(home, entry), canonicalizeForPolicy(path.join(home, entry))];
      if (stores.some((store) => targets.some((target) => target === store || target.startsWith(`${store}${path.sep}`)))) return entry;
    }
  }
  return undefined;
}

/** Why a home credential store is not kernel-denied although confinement is on. */
export type SandboxUnconfinedHomeStoreReason =
  | "holds-workspace"
  | "holds-workspace-unlisted"
  | "unresolved-symlink"
  | "unsafe-path";

/** A home credential store the kernel does not deny: its kind (`.ssh`) and why — never a path's contents. */
export interface SandboxUnconfinedHomeStore {
  readonly store: string;
  readonly reason: SandboxUnconfinedHomeStoreReason;
}

/** What a report says of a home store the kernel does not deny whole, by reason. */
const HOME_STORE_REASON_TEXT: Readonly<Record<SandboxUnconfinedHomeStoreReason, string>> = {
  "holds-workspace":
    "it holds the workspace, so only its other children are denied, planned again before every command; the directory itself is not",
  "holds-workspace-unlisted":
    "it holds the workspace and its children could not all be listed (too many, an unreadable directory, or a name the profile cannot express), so reads inside it are not confined",
  "unresolved-symlink":
    "it holds a symlink the kernel cannot cover: the link's target could not be resolved, holds the workspace, or the store was too big to scan, so a read through that link is not denied",
  "unsafe-path": "it is at a path the kernel rule cannot safely cover (a symlink, not a directory, or not expressible)"
};

/** Stated whenever writes are not enforced either — the loud case. */
export const SANDBOX_SHELL_WRITES_UNCONFINED_WARNING =
  "Shell writes are NOT confined: a spawned command can create, modify, or delete files anywhere " +
  "this OS user can write, including outside the advertised roots.";

export interface SandboxShellConfinementInput {
  /** The sandbox root. Writes are confined to its canonical path when confinement is active. */
  readonly root: string;
  /** Requested strength. Defaults to `off`. */
  readonly mode?: SandboxShellConfinementMode;
  /**
   * Extra absolute paths a spawned command may write to on top of the root and scratch dirs — for
   * a toolchain cache (`~/.npm`, a pnpm store) an operator has deliberately admitted. Every entry
   * appears in {@link SandboxShellConfinement.writableRoots}, so admitting one widens the
   * advertised claim instead of hiding under it.
   */
  readonly extraWritablePaths?: readonly string[];
  /** Scratch directory the child will use (`policy.env.TMPDIR`), when it differs from the host's. */
  readonly tempDir?: string;
  /**
   * The scratch directories a confined command may write, in place of the host's shared temp
   * directories (`os.tmpdir()`, `/tmp`, `/var/tmp`, plus `tempDir`). A `LocalSandbox` with a private
   * temp directory passes that directory (and `env.TMPDIR` when the policy sets one), so a command
   * cannot write into another sandbox's root or temp files under the shared temp tree. Unset: the
   * shared directories.
   */
  readonly scratchDirectories?: readonly string[];
  /** The policy's `antiLeak.readOnlyPaths`: when confinement is active the kernel denies every write to them. */
  readonly readOnlyPaths?: readonly string[];
  /**
   * The policy's protected paths (`antiLeak.forbiddenPaths`). When confinement is active the kernel
   * denies writes to every one and reads of the secret ones (`sandbox-kernel-rules.ts` classifies).
   */
  readonly protectedPaths?: readonly string[];
  /** The policy's `commandDenylist`: its system-control programs are kernel-denied to exec. */
  readonly commandDenylist?: readonly string[];
  /** Secret protected paths the operator downgraded to write-only (reads restored). */
  readonly kernelReadableProtectedPaths?: readonly string[];
  /**
   * The home directory whose credential stores ({@link SANDBOX_DEFAULT_HOME_SECRET_PATHS}) the kernel
   * denies; `os.homedir()` when unset. A store whose path the profile cannot express is left out
   * rather than turning confinement off.
   */
  readonly homeDirectory?: string;
  /**
   * Optional explicit `$OMEGA_HOME` vault directory to kernel-deny alongside `SANDBOX_DEFAULT_HOME_SECRET_PATHS`.
   * When both `homeDirectory` and `omegaHome` are omitted, `process.env.OMEGA_HOME` is read automatically.
   */
  readonly omegaHome?: string;
  /** Test seam: host platform. Defaults to `process.platform`. Never set in production. */
  readonly platform?: NodeJS.Platform;
  /** Test seam: predicate for "this executable exists and is runnable". Never set in production. */
  readonly hasExecutable?: (candidate: string) => boolean;
}

/** The resolved confinement plan for one {@link LocalSandbox}. */
export interface SandboxShellConfinement {
  readonly requested: SandboxShellConfinementMode;
  readonly mechanism: SandboxShellConfinementMechanism;
  /** True only when the host kernel is enforcing the write policy for spawned commands. */
  readonly active: boolean;
  /** Canonical absolute paths a spawned command may write to. Empty when inactive. */
  readonly writableRoots: readonly string[];
  /**
   * Always `false`. Carried as a literal so a consumer cannot destructure a confinement plan and
   * conclude that "active" covers reads.
   */
  readonly readsConfined: false;
  /** Why confinement is not active. Present exactly when `active` is false. */
  readonly inactiveReason?: string;
  /** The mechanism's policy text, kept for receipts and debugging. Present exactly when active. */
  readonly profile?: string;
  /**
   * What the kernel enforces beyond the write roots, derived from the policy (no read or write of the
   * secret paths, no write of the toolchain-config and state paths, no exec). Present exactly when active.
   */
  readonly kernelRules?: SandboxKernelRules;
  /**
   * The home credential stores the kernel does NOT deny although confinement is active, one per kind:
   * a store that holds the workspace (only its other children that exist now are denied) or sits at an unsafe path
   * (a symlink, not a directory, or not expressible in the profile). Present exactly when non-empty.
   */
  readonly unconfinedHomeStores?: readonly SandboxUnconfinedHomeStore[];
  /**
   * True when a home credential store holds the workspace: that store's other children are denied as they
   * exist when the plan is made, so a {@link LocalSandbox} plans again before every command. Present only when true.
   */
  readonly replanEachCommand?: true;
}

/** What a whole sandbox enforces, split by surface, with the gaps named. */
export interface SandboxConfinementReport {
  readonly protocol: typeof SANDBOX_CONFINEMENT_PROTOCOL;
  readonly sandboxMode: "none" | "local" | "docker";
  readonly root: string;
  /** In-process path confinement applied to readFile/writeFile/listFiles/deleteFile. */
  readonly fileTools: {
    readonly pathConfinement: "enforced";
    readonly writableRoots: readonly string[];
    readonly readRoots: readonly string[];
  };
  /** OS-level confinement applied to spawned commands. */
  readonly shell: {
    readonly requested: SandboxShellConfinementMode;
    readonly mechanism: SandboxShellConfinementMechanism;
    readonly writeConfinement: "enforced" | "unenforced";
    readonly writableRoots: readonly string[];
    /**
     * Always `unenforced`: reads are not confined to the workspace — see {@link
     * SANDBOX_SHELL_READS_UNCONFINED_WARNING}. The secret paths the kernel does deny are listed in
     * `kernelRules.secretPaths`.
     */
    readonly readConfinement: "unenforced";
    /**
     * Which layer checks the protected paths and the command denylist for a spawned command:
     * the kernel (with the text guard in front), or the text guard alone.
     */
    readonly policyEnforcement: "kernel-and-text-guard" | "text-guard-only";
    /**
     * What the kernel refuses a spawned command whatever program asks — secret paths it cannot read
     * or write, toolchain-config and state paths it cannot write, programs it cannot exec — and the
     * denylisted programs it leaves to the text guard, with why. Present exactly when writes are enforced.
     */
    readonly kernelRules?: SandboxKernelRules;
    /** The home credential stores the kernel does not deny while writes are enforced, with why. Present exactly when non-empty. */
    readonly unconfinedHomeStores?: readonly SandboxUnconfinedHomeStore[];
    /** Linux, when shell confinement was asked for: the mount namespace's state (see {@link SandboxMountNamespaceReport}). */
    readonly mountNamespace?: SandboxMountNamespaceReport; /** Present beside a `mountNamespace` that is not enforced: whether a command can open a Unix socket, the host's included. */ readonly unixSockets?: "open" | "blocked";
    readonly reason?: string;
    readonly warnings: readonly string[];
  };
  /**
   * What `SandboxPolicy.network` gets for a spawned command (`sandbox-network-confinement.ts`).
   * Present for a local sandbox.
   */
  readonly network?: SandboxNetworkReport;
  /** One line a terminal or console can print verbatim without softening it. */
  readonly summary: string;
}

function defaultHasExecutable(candidate: string): boolean {
  try {
    accessSync(candidate, fsConstants.X_OK);
    return lstatSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * Scratch directories a spawned command must be able to write to or nothing works: compilers write
 * object files, `git` writes lock/temp files, test runners write fixtures. These are already
 * shared, world-writable scratch space on the host — admitting them costs nothing the OS was
 * protecting, and they are listed in `writableRoots` so the claim stays exact.
 */
function scratchWritablePaths(tempDir: string | undefined, scratchDirectories: readonly string[] | undefined): string[] {
  const candidates = scratchDirectories ?? [tempDir, tmpdir(), "/tmp", "/var/tmp"];
  const resolved: string[] = [];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate.trim() === "") continue;
    resolved.push(canonicalizeForPolicy(candidate));
  }
  return resolved;
}

function dedupeSorted(entries: readonly string[]): string[] {
  return [...new Set(entries)].sort();
}

/**
 * Resolve what confinement this host will actually give a {@link LocalSandbox}. Pure apart from the
 * executable probe and realpath resolution, so callers can render the answer before running
 * anything — the point being that the claim is computed from the same facts that enforce it.
 */
export function resolveSandboxShellConfinement(
  input: SandboxShellConfinementInput
): SandboxShellConfinement {
  input = ownOptionCopy(input, SANDBOX_SHELL_CONFINEMENT_INPUT_FIELDS); const requested = input.mode ?? "off";
  if (requested === "off") {
    return {
      requested,
      mechanism: "none",
      active: false,
      writableRoots: [],
      readsConfined: false,
      inactiveReason:
        "OS-level shell confinement is not enabled for this sandbox (policy confineShell:\"off\"). " +
        "Path confinement applies to the file tools only."
    };
  }

  const platform = input.platform ?? process.platform;
  const hasExecutable = input.hasExecutable ?? defaultHasExecutable;
  if (platform === "linux") {
    const landlock = input.hasExecutable !== undefined
      ? probeLinuxLandlock(hasExecutable)
      : probeLinuxLandlock();
    if (!landlock.ok) {
      return {
        requested,
        mechanism: "none",
        active: false,
        writableRoots: [],
        readsConfined: false,
        inactiveReason: `Linux kernel shell confinement (Landlock) is unavailable: ${landlock.reason}. ${linuxLandlockRecoveryHint()}`
      };
    }
    const linuxWritableRoots = dedupeSorted([
      canonicalizeForPolicy(input.root),
      ...(input.extraWritablePaths ?? []).map((entry) => canonicalizeForPolicy(entry)),
      ...scratchWritablePaths(input.tempDir, input.scratchDirectories)
    ]);
    const unexpressibleLinux = linuxWritableRoots.find((entry) => /[\0\r\n"]/u.test(entry));
    if (unexpressibleLinux !== undefined) {
      return {
        requested,
        mechanism: "none",
        active: false,
        writableRoots: [],
        readsConfined: false,
        inactiveReason: "a writable root contains characters the kernel confinement policy cannot safely express"
      };
    }
    return {
      requested,
      mechanism: "linux-landlock",
      active: true,
      writableRoots: linuxWritableRoots,
      readsConfined: false
    };
  }
  if (platform !== "darwin") {
    return {
      requested,
      mechanism: "none",
      active: false,
      writableRoots: [],
      readsConfined: false,
      inactiveReason:
        `No supported OS confinement mechanism on platform "${platform}". ` +
        "Omega enforces kernel-level shell write confinement on macOS (seatbelt) and Linux (Landlock). " +
        "Fix: use a Docker sandbox (`--sandbox docker`) or set `OMEGA_SHELL_CONFINEMENT=off` to allow unconfined execution."
    };
  }
  if (!hasExecutable(MACOS_SEATBELT_EXECUTABLE)) {
    return {
      requested,
      mechanism: "none",
      active: false,
      writableRoots: [],
      readsConfined: false,
      inactiveReason: `macOS seatbelt driver ${MACOS_SEATBELT_EXECUTABLE} is missing or not executable.`
    };
  }

  const writableRoots = dedupeSorted([
    canonicalizeForPolicy(input.root),
    ...(input.extraWritablePaths ?? []).map((entry) => canonicalizeForPolicy(entry)),
    ...scratchWritablePaths(input.tempDir, input.scratchDirectories)
  ]);
  const { paths: defaultSecretPaths, unconfined: unconfinedHomeStores, holdsWorkspace } = homeSecretPaths(input, writableRoots);
  const unlistedStores = unconfinedHomeStores.filter((entry) => entry.reason === "holds-workspace-unlisted").map((entry) => `~/${entry.store}`);
  if (unlistedStores.length > 0 && requested === "required") {
    return {
      requested,
      mechanism: "none",
      active: false,
      writableRoots: [],
      readsConfined: false,
      inactiveReason:
        `Refusing to run a confined command: ${unlistedStores.join(", ")} holds the workspace and its contents cannot all be listed for denial ` +
        "(too many entries, a directory that cannot be listed, or a name the kernel profile cannot express), so reads inside it would not be confined."
    };
  }
  for (const store of unlistedStores) warnStoreUnlisted(store, input.root);
  const derivationInput = {
    root: input.root,
    ...(input.protectedPaths !== undefined ? { protectedPaths: input.protectedPaths } : {}),
    ...(defaultSecretPaths.length > 0 ? { defaultSecretPaths } : {}),
    ...(input.commandDenylist !== undefined ? { commandDenylist: input.commandDenylist } : {}),
    ...(input.kernelReadableProtectedPaths !== undefined ? { kernelReadableProtectedPaths: input.kernelReadableProtectedPaths } : {}),
    ...(input.readOnlyPaths !== undefined ? { readOnlyPaths: input.readOnlyPaths } : {}),
    writableRoots
  };
  // The tracked-secret probe runs `git`, which honours the workspace's own `.git/config` (a launcher:
  // `core.fsmonitor` execs on index read). Derive the BASE rules first — without the probe — build
  // their profile, and run the probe under it, so the probe is kernel-confined like every other spawn
  // (its env/arg hardening is unconditional). The base profile only needs `.git` readable, which it is.
  const baseRules = deriveSandboxKernelRules({ ...derivationInput, skipTrackedSecretProbe: true });
  const baseProfile = buildMacosSeatbeltProfile(writableRoots, baseRules);
  const baseUnsafe = [...writableRoots, ...kernelRulePaths(baseRules)].filter((entry) => !isPolicySafePath(entry));
  const kernelRules = deriveSandboxKernelRules({
    ...derivationInput,
    // Only confine the probe when the base profile is itself expressible; otherwise the outer
    // unsafe-path check below fails closed and this plan is reported inactive anyway.
    // When it is not, the probe does not run at all: it never runs unprofiled.
    ...(baseUnsafe.length === 0
      ? { gitConfine: (command: string, args: readonly string[]) => ({ command: MACOS_SEATBELT_EXECUTABLE, args: ["-p", baseProfile, command, ...args] }) }
      : { skipTrackedSecretProbe: true })
  });
  const unsafe = [...writableRoots, ...kernelRulePaths(kernelRules)].filter((entry) => !isPolicySafePath(entry));
  if (unsafe.length > 0) {
    return {
      requested,
      mechanism: "none",
      active: false,
      writableRoots: [],
      readsConfined: false,
      inactiveReason:
        "Refusing to build a confinement policy for paths that cannot be safely expressed in it: " +
        `${unsafe.join(", ")}.`
    };
  }

  return {
    requested,
    mechanism: "macos-seatbelt",
    active: true,
    writableRoots,
    readsConfined: false,
    profile: buildMacosSeatbeltProfile(writableRoots, kernelRules),
    kernelRules,
    ...(unconfinedHomeStores.length > 0 ? { unconfinedHomeStores } : {}),
    ...(holdsWorkspace ? { replanEachCommand: true as const } : {})
  };
}

/**
 * The home directory's credential stores the policy does not already protect, as absolute paths the
 * profile can express. Both homes count when unset: `os.homedir()` (`$HOME`) and the account's own
 * (`os.userInfo().homedir`), so overriding `HOME` cannot leave the real stores readable. A store that
 * holds a writable root (a workspace inside `~/.ssh`) is left out: denying it would deny the
 * workspace itself while the report called it writable.
 */
function homeSecretPaths(
  input: SandboxShellConfinementInput,
  writableRoots: readonly string[]
): { readonly paths: string[]; readonly unconfined: SandboxUnconfinedHomeStore[]; readonly holdsWorkspace: boolean } {
  const homes: string[] = [];
  if (input.homeDirectory !== undefined) homes.push(input.homeDirectory);
  else {
    try {
      homes.push(homedir());
    } catch {
      // No home from the environment; the account's own may still answer.
    }
    try {
      homes.push(userInfo().homedir);
    } catch {
      // No passwd entry (a container's arbitrary uid).
    }
  }
  const named = new Set((input.protectedPaths ?? []).map((entry) => path.resolve(input.root, entry)));
  const inside = (child: string, parent: string): boolean => child === parent || child.startsWith(`${parent}${path.sep}`);
  const stores = homes
    .filter((home) => home.trim() !== "" && path.isAbsolute(home))
    .flatMap((home) => SANDBOX_DEFAULT_HOME_SECRET_PATHS.map((entry) => ({ entry, candidate: path.join(home, entry) })));
  const explicitOmegaHome = input.omegaHome?.trim();
  const envOmegaHome = input.homeDirectory === undefined && explicitOmegaHome === undefined
    ? ownField(process.env, "OMEGA_HOME")?.trim()
    : undefined;
  const omegaHomeCandidate = explicitOmegaHome && explicitOmegaHome.length > 0
    ? path.resolve(explicitOmegaHome)
    : envOmegaHome && envOmegaHome.length > 0
      ? path.resolve(envOmegaHome)
      : undefined;
  if (omegaHomeCandidate !== undefined && !stores.some((s) => path.resolve(s.candidate) === omegaHomeCandidate)) {
    stores.push({ entry: ".omega", candidate: omegaHomeCandidate });
  }
  const paths: string[] = [];
  const unconfined = new Map<string, SandboxUnconfinedHomeStore>();
  let holdsWorkspace = false;
  const report = (entry: string, reason: SandboxUnconfinedHomeStoreReason): void => {
    if (!unconfined.has(`${entry}|${reason}`)) unconfined.set(`${entry}|${reason}`, { store: entry, reason });
  };
  for (const { entry, candidate } of stores) {
    if (paths.includes(candidate)) continue;
    if (named.has(candidate)) {
      paths.push(candidate); // the policy already protects it; handed over as a default store too, so no index reopens it
      continue;
    }
    const canonical = canonicalizeForPolicy(candidate);
    if (!isPolicySafePath(candidate) || !isPolicySafePath(canonical)) {
      report(entry, "unsafe-path"); // not expressible in the profile: not denied, and said so
      continue;
    }
    const holds = writableRoots.some((root) => inside(root, candidate) || inside(root, canonical));
    if (holds) {
      // A deny on the whole store would deny the workspace itself, so deny every other child on the way down to
      // it instead. That list is a snapshot, so the sandbox plans again before every command; where the store
      // cannot be listed in full, the plan says so (and `required` refuses) rather than leave it quietly open.
      holdsWorkspace = true;
      report(entry, "holds-workspace");
    }
    const info = lstatOrUndefined(candidate);
    if (!holds) {
      // A symlink, or a plain file where a directory store belongs: the kernel matches the resolved target, so a
      // deny on this path would not cover it. Keep the deny (never weaker) and say it does not hold.
      if (info !== undefined && (SANDBOX_HOME_SECRET_FILES.has(entry) ? info.isSymbolicLink() : !info.isDirectory())) report(entry, "unsafe-path");
    }
    if (info !== undefined && !SANDBOX_HOME_SECRET_FILES.has(entry) && (info.isDirectory() || info.isSymbolicLink())) {
      const scan = scanStore(canonical, writableRoots, holds);
      paths.push(...scan.denied);
      if (!scan.listed) report(entry, "holds-workspace-unlisted");
      if (!scan.linksResolved) report(entry, "unresolved-symlink");
    }
    if (!holds) paths.push(candidate);
  }
  return { paths, unconfined: [...unconfined.values()], holdsWorkspace };
}

const warnedUnlisted = new Set<string>();
/** One loud, value-free warning per store and workspace: reads inside a store that holds the workspace are not confined. */
function warnStoreUnlisted(store: string, root: string): void {
  const key = `${store}|${root}`;
  if (warnedUnlisted.has(key)) return;
  warnedUnlisted.add(key);
  process.emitWarning(
    `Sandbox: ${store} holds the workspace and its contents could not all be listed for denial, so reads inside it are not confined.`,
    { code: "OMEGA_SANDBOX_STORE_UNLISTED" }
  );
}

/** The most children denied under one store whose workspace lies inside it; past it the store is reported unlisted. */
const MAX_STORE_CHILDREN_DENIED = 512;
/** The most directory entries looked at while scanning one store; past it the symlinks are reported unchecked. */
const MAX_STORE_ENTRIES_SCANNED = 4096;

function lstatOrUndefined(target: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(target);
  } catch {
    return undefined;
  }
}

interface StoreScan {
  /** Absolute paths to deny on top of the store's own deny: its other children (a store that holds the workspace) and every symlink target. */
  readonly denied: string[];
  /** False when the children of a store that holds the workspace could not all be listed for denial. */
  readonly listed: boolean;
  /** False when a symlink in the store could not be resolved, or its target cannot be denied, or the store was too big to scan. */
  readonly linksResolved: boolean;
}

/**
 * Scans one directory store (`store` is canonical):
 * - a symlink anywhere in it is read through the link by the kernel's resolved-path match, so its canonical
 *   target is denied too — unless the target cannot be resolved or holds a writable root;
 * - when the store holds the workspace (`holds`), every descendant that neither is a writable root nor holds one
 *   is denied one level at a time (the children as they exist now), since denying the store itself would deny
 *   the workspace. A directory that cannot be listed, more than {@link MAX_STORE_CHILDREN_DENIED} children, or a
 *   name the profile cannot express leaves the store unlisted. Nothing is denied when the store IS a writable root.
 */
function scanStore(store: string, writableRoots: readonly string[], holds: boolean): StoreScan {
  const inside = (child: string, parent: string): boolean => child.startsWith(`${parent}${path.sep}`);
  const roots = writableRoots.filter((root) => root === store || inside(root, store));
  const denied: string[] = [];
  let listed = true;
  let linksResolved = true;
  let scanned = 0;
  const denyTarget = (link: string): void => {
    let target: string;
    try {
      target = realpathSync(link);
    } catch {
      linksResolved = false;
      return;
    }
    if (target === store || inside(target, store)) return; // already under the store's own deny
    if (writableRoots.some((root) => root === target || inside(root, target)) || !isPolicySafePath(target)) {
      linksResolved = false;
      return;
    }
    denied.push(target);
  };
  const list = (directory: string): import("node:fs").Dirent[] | undefined => {
    try {
      return readdirSync(directory, { withFileTypes: true });
    } catch {
      return undefined;
    }
  };
  const walkLinks = (directory: string): void => {
    const entries = list(directory);
    if (entries === undefined) {
      linksResolved = false;
      return;
    }
    for (const entry of entries) {
      scanned += 1;
      if (scanned > MAX_STORE_ENTRIES_SCANNED) {
        linksResolved = false;
        return;
      }
      const child = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) denyTarget(child);
      else if (entry.isDirectory()) walkLinks(child);
    }
  };
  const walkWay = (directory: string): void => {
    const entries = list(directory);
    if (entries === undefined) {
      listed = false;
      return;
    }
    for (const entry of entries) {
      const child = path.join(directory, entry.name);
      if (roots.includes(child)) continue;
      if (roots.some((root) => inside(root, child))) {
        walkWay(child);
        continue;
      }
      if (!isPolicySafePath(child)) {
        listed = false; // a name the profile cannot express: left out, and said so
        continue;
      }
      denied.push(child);
      if (denied.length > MAX_STORE_CHILDREN_DENIED) {
        listed = false;
        return;
      }
      if (entry.isSymbolicLink()) denyTarget(child);
      else if (entry.isDirectory()) walkLinks(child);
    }
  };
  if (!holds) walkLinks(store);
  else if (!roots.includes(store)) walkWay(store);
  return { denied, listed, linksResolved };
}

/**
 * Wrap a command in the resolved mechanism. A no-op when confinement is inactive. A command that is
 * already the seatbelt driver with exactly this plan's profile, then the command, is left as it is;
 * any other driver line (another profile, or more options after it) is wrapped like every command, so the
 * caller's profile never replaces this one. An active plan this function cannot apply throws.
 */
export function applySandboxShellConfinement(
  confinement: SandboxShellConfinement,
  command: string,
  args: readonly string[]
): { readonly command: string; readonly args: readonly string[] } {
  if (!confinement.active) {
    return { command, args };
  }
  if (confinement.mechanism === "linux-landlock") {
    return buildLinuxLandlockCommand({
      writableRoots: confinement.writableRoots,
      networkMode: "full",
      command,
      args
    });
  }
  const profile = confinement.mechanism === "macos-seatbelt" ? confinement.profile : undefined;
  if (profile === undefined) {
    throw new Error(`Sandbox shell confinement ${String(confinement.mechanism)} is active but cannot be applied, so the command was refused.`);
  }
  if (command === MACOS_SEATBELT_EXECUTABLE && args[0] === "-p" && args[1] === profile && args[2] !== undefined && !args[2].startsWith("-")) {
    return { command, args };
  }
  return { command: MACOS_SEATBELT_EXECUTABLE, args: ["-p", profile, command, ...args] };
}

/**
 * The error `mode:"required"` raises instead of running an unconfined command. Named so callers can
 * distinguish "the host cannot confine this" from "the command failed".
 */
export function sandboxShellConfinementUnavailableError(
  confinement: SandboxShellConfinement
): Error {
  const recovery =
    process.platform === "linux"
      ? " Recovery: enable unprivileged user namespaces (e.g. `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`), run inside a container with CAP_SYS_ADMIN, or set OMEGA_SHELL_CONFINEMENT=auto to run with interactive approval prompts."
      : " Recovery: set OMEGA_SHELL_CONFINEMENT=auto to run with interactive approval prompts.";
  return new Error(
    "Sandbox shell confinement is required but unavailable, so the command was refused: " +
      `${confinement.inactiveReason ?? "no mechanism available."}${recovery}`
  );
}

export interface SandboxConfinementReportInput {
  readonly sandboxMode: "none" | "local" | "docker";
  readonly root: string;
  /** Roots the file tools allow writes into. */
  readonly fileToolWritableRoots: readonly string[];
  /** Roots the file tools allow reads from (the writable roots plus any operator-added read dirs). */
  readonly fileToolReadRoots: readonly string[];
  readonly shell: SandboxShellConfinement;
  /** The network line; its summary is appended to the report's. */
  readonly network?: SandboxNetworkReport;
  /** Linux only, when shell confinement was asked for: what the mount namespace enforces, or why it cannot. */
  readonly mountNamespace?: SandboxMountNamespaceReport; /** Read where `mountNamespace` is not enforced: whether a command can open a Unix socket. */ readonly unixSockets?: "open" | "blocked";
}

/**
 * The Linux mount namespace a command runs in (`sandbox-linux-mount-confinement.ts`): the protected paths bound
 * read-only (a write fails before it lands) and the home credential stores hidden. `enforced` is true only when a
 * real mount namespace was made at the probe; otherwise `reason` says why and nothing here is claimed.
 */
export interface SandboxMountNamespaceReport {
  readonly enforced: boolean;
  readonly readOnlyPaths: readonly string[];
  readonly hiddenPaths: readonly string[];
  readonly skipped: readonly { readonly path: string; readonly reason: string }[];
  readonly reason?: string;
  /**
   * How each planned host socket is hidden, by path: `tmpfs-parent` (an empty read-only tmpfs over its dedicated directory, so a
   * socket the host re-creates there stays hidden), `bind` (`/dev/null` over the socket, a point-in-time hide), or `refused` (a group of
   * the caller can reach it and the command is refused).
   */
  readonly socketMechanisms?: readonly { readonly path: string; readonly mechanism: "tmpfs-parent" | "bind" | "refused" }[];
  /**
   * How the caller's supplementary groups are kept from host sockets: `helpers` (the namespace is made through newuidmap/newgidmap
   * and the command runs with no supplementary group), `refused-groups` (no helpers, and a group of the caller can write a host
   * socket, under `confineShell: "required"`: every command is refused), `exposed-groups` (the same under `"auto"`: commands run,
   * and one is killed if such a socket is re-created while it runs) or `no-risky-groups`. Names no gid, group or path.
   */
  readonly groupIsolation?: "helpers" | "refused-groups" | "exposed-groups" | "no-risky-groups";
}

/** Stated when the mount namespace was wanted and cannot be made: the report must not read as if it held. */
export const SANDBOX_MOUNT_NAMESPACE_UNAVAILABLE_WARNING =
  "The Linux mount namespace is unavailable here, so protected paths (such as .git) are put back after a command " +
  "has run, not made read-only before it, and the home directory's credential stores stay readable.";

/** Stated whenever the Linux mount namespace is enforced: what it does not hide. */
export const SANDBOX_MOUNT_NAMESPACE_SOCKET_SCOPE_NOTE =
  'Mount confinement hides filesystem sockets only. With network "full" the command shares the host network namespace and can reach abstract unix sockets; network "none" and "egress" add a network namespace.';

/** Turn a resolved plan into the report a UI, receipt, or audit line should render verbatim. */
export function describeSandboxConfinement(
  input: SandboxConfinementReportInput
): SandboxConfinementReport {
  const writeEnforced = input.shell.active;
  const kernelRules = writeEnforced ? input.shell.kernelRules : undefined;
  const unconfinedHomeStores = writeEnforced ? input.shell.unconfinedHomeStores ?? [] : [];
  const mountNamespace = ownField(input, "mountNamespace"), unixSockets = mountNamespace?.enforced === false ? ownField(input, "unixSockets") : undefined;
  const warnings = [
    ...(writeEnforced ? [] : [SANDBOX_SHELL_WRITES_UNCONFINED_WARNING, SANDBOX_SHELL_TEXT_GUARD_ONLY_WARNING]),
    ...(kernelRules !== undefined ? [] : [SANDBOX_SHELL_HOME_SECRETS_READABLE_WARNING]),
    ...unconfinedHomeStores.map((entry) => `~/${entry.store} is NOT kernel-denied: ${HOME_STORE_REASON_TEXT[entry.reason]}.`),
    SANDBOX_SHELL_READS_UNCONFINED_WARNING,
    ...(mountNamespace !== undefined && !mountNamespace.enforced
      ? [`${SANDBOX_MOUNT_NAMESPACE_UNAVAILABLE_WARNING}${mountNamespace.reason === undefined ? "" : ` (${mountNamespace.reason})`}`, ...(unixSockets === undefined ? [] : [unixSockets === "open" ? SANDBOX_UNIX_SOCKETS_OPEN_WARNING : "A command cannot open a Unix socket here: nobody approves this sandbox's commands one by one."])]
      : []),
    ...(mountNamespace !== undefined && mountNamespace.enforced ? [SANDBOX_MOUNT_NAMESPACE_SOCKET_SCOPE_NOTE] : [])
  ];
  const fileToolClaim = `file tools: confined to ${input.fileToolWritableRoots.join(", ")}`;
  const kernelClaim = kernelRules === undefined ? "" : describeKernelRules(kernelRules, input.root);
  const summary = writeEnforced
    ? `${fileToolClaim} · ` +
      `shell writes: confined by ${input.shell.mechanism} to ${input.shell.writableRoots.join(", ")} · ` +
      (kernelClaim === "" ? "" : `kernel-enforced: ${kernelClaim} · `) +
      (unconfinedHomeStores.length === 0 ? "" : `home stores: ${unconfinedHomeStores.map((entry) => `~/${entry.store}`).join(", ")} NOT kernel-denied · `) +
      "shell reads: NOT confined" + (kernelClaim === "" ? "" : " beyond those")
    : `${fileToolClaim} · ` +
      "shell: NOT confined — a command can read AND write outside these roots" +
      `${input.shell.inactiveReason === undefined ? "" : ` (${input.shell.inactiveReason})`} · ` +
      "protected paths and denied programs: text guard only";
  // The report's own `network`, never one `Object.prototype` holds.
  const network = ownField(input, "network");
  const mountClaim = mountNamespace === undefined || !mountNamespace.enforced
    ? ""
    : ` · mount namespace: ${mountNamespace.readOnlyPaths.length} protected path(s) read-only, ${mountNamespace.hiddenPaths.length} credential store(s) hidden`;
  const withNetwork = network === undefined ? `${summary}${mountClaim}` : `${summary}${mountClaim} · ${network.summary}`;
  return {
    protocol: SANDBOX_CONFINEMENT_PROTOCOL,
    sandboxMode: input.sandboxMode,
    root: input.root,
    fileTools: {
      pathConfinement: "enforced",
      writableRoots: [...input.fileToolWritableRoots],
      readRoots: [...input.fileToolReadRoots]
    },
    shell: {
      requested: input.shell.requested,
      mechanism: input.shell.mechanism,
      writeConfinement: writeEnforced ? "enforced" : "unenforced",
      writableRoots: [...input.shell.writableRoots],
      readConfinement: "unenforced",
      policyEnforcement: writeEnforced ? "kernel-and-text-guard" : "text-guard-only",
      ...(kernelRules === undefined ? {} : { kernelRules }),
      ...(unconfinedHomeStores.length === 0 ? {} : { unconfinedHomeStores: unconfinedHomeStores.map((entry) => ({ ...entry })) }),
      ...(mountNamespace === undefined ? {} : { mountNamespace }), ...(unixSockets === undefined ? {} : { unixSockets }),
      ...(input.shell.inactiveReason === undefined ? {} : { reason: input.shell.inactiveReason }),
      warnings
    },
    ...(network === undefined ? {} : { network }),
    summary: withNetwork
  };
}

/**
 * Every field of {@link SandboxShellConfinementInput}. The plan reads each as the sandbox set it, never one only
 * `Object.prototype` holds (PPOLL-SANDBOX: an inherited `extraWritablePaths` would widen a confined command's writes).
 */
const SANDBOX_SHELL_CONFINEMENT_INPUT_FIELDS = [
  "root", "mode", "extraWritablePaths", "tempDir", "scratchDirectories", "readOnlyPaths", "protectedPaths", "commandDenylist",
  "kernelReadableProtectedPaths", "homeDirectory", "omegaHome", "platform", "hasExecutable"
] as const satisfies readonly (keyof SandboxShellConfinementInput)[];
const shellConfinementInputFieldsComplete: EveryField<SandboxShellConfinementInput, typeof SANDBOX_SHELL_CONFINEMENT_INPUT_FIELDS> = true;
void shellConfinementInputFieldsComplete;

// PPOLL-SANDBOX: imports are hoisted; they sit here so the change leaves every earlier line where it was.
import { ownOptionCopy, type EveryField } from "./sandbox-request.js";
import { ownField } from "./own-fields.js";
/** Stated where no mount namespace hides the host's Unix sockets and a command may open them. */
export const SANDBOX_UNIX_SOCKETS_OPEN_WARNING =
  "The host's Unix sockets (docker's, the ssh agent's, the user service manager's) are open to a command, and work it hands them runs outside the sandbox.";
