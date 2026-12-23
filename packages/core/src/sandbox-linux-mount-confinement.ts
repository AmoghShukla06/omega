/**
 * Linux mount-namespace confinement for a `LocalSandbox` command, with no native module.
 *
 * The command runs in a user namespace (root inside it, the caller's uid on disk) and a mount namespace of
 * its own. Before the command starts, a fixed shell script (`LINUX_MOUNT_SETUP_SCRIPT`) makes every mount
 * private, binds each protected path onto itself READ-ONLY (a write fails before it lands) and covers each
 * home credential store with an empty read-only tmpfs (a directory) or `/dev/null` (a file), binds `/dev/null` over every host
 * Unix socket it found (no read-only remount: what sits there is a device, which that would not protect) or an empty read-only tmpfs
 * over a dedicated socket directory (`/run/dbus`, `/run/user/<uid>/gnupg`), mounts a fresh `/proc`
 * for the command's PID namespace, checks from inside that no planned socket can still be connected to, then drops every
 * capability and sets no-new-privs, so the command cannot unmount or remount what was set up (see the capability note at
 * {@link LINUX_MOUNT_SETUP_SCRIPT}). The command is the first process of its PID namespace: when it returns, the kernel kills
 * everything it left behind.
 *
 * Scope: mount confinement hides filesystem sockets only. With network "full" the command shares the host network namespace and
 * can reach abstract unix sockets; network "none" and "egress" add a network namespace.
 *
 * Fail closed: when the namespaces or the tools cannot be had, {@link probeLinuxMountConfinement} says why and
 * the sandbox runs as it did, reporting that nothing here is enforced (the protected paths are still put back
 * after the command). Nothing here is claimed unless the probe made a real mount namespace.
 */
import { spawnSync } from "node:child_process";
import { accessSync, constants as fsConstants, lstatSync, readFileSync, readdirSync, realpathSync, statSync, watch, type Dirent } from "node:fs";
import { homedir, userInfo } from "node:os";
import path from "node:path";
import { SANDBOX_DEFAULT_HOME_SECRET_PATHS } from "./sandbox-shell-confinement.js"; import { isNotThere, linuxClosedFolderRefusal, LinuxPathUnsettledError, linuxStorePaths, lookUntilSettled, lookUpLinuxPath, mayBeLinuxSocket, movableFoldersAbove } from "./sandbox-linux-hidden-folders.js";

/**
 * The home directory's credential stores, relative to it: the full shared list
 * (`SANDBOX_DEFAULT_HOME_SECRET_PATHS`, covering all 17 classic home credential stores plus
 * Omega's own `.omega` vault and peer credential stores).
 */
export const LINUX_MOUNT_HOME_SECRET_PATHS: readonly string[] = SANDBOX_DEFAULT_HOME_SECRET_PATHS;

/** What the plan binds read-only and hides, as real paths, and what it left out and why. */
export interface LinuxMountPlan {
  readonly readOnly: readonly string[];
  readonly hidden: readonly string[];
  /**
   * The entries of `hidden` that were Unix sockets when planned. The script covers each with `/dev/null` (no read-only remount),
   * checks it is `/dev/null`'s character device, and `connect()`-probes all of them before the command runs. A `hidden` entry that
   * is a socket when the command is built is treated as one even when this list leaves it out.
   */
  readonly sockets?: readonly string[];
  /** `false` when the socket census stopped at its entry limit or could not list a reachable directory: a sandbox refuses the command (fail closed). Absent with no census. */
  readonly socketCensusComplete?: boolean;
  readonly skipped: readonly { readonly path: string; readonly reason: string }[];
  /**
   * Each planned path's `device:inode` as the planner saw it (the real path's own, symlinks already followed). The script
   * refuses (125) a path that is another inode by the time it is mounted. Absent: the script records it just before the bind.
   */
  readonly identities?: Readonly<Record<string, string>>;
  /**
   * The dedicated socket directories ({@link LINUX_MOUNT_DEDICATED_SOCKET_PARENTS}) the script covers with an empty read-only tmpfs,
   * as real paths. A socket in one of them gets no `/dev/null` bind: a socket the host re-creates there while the command runs is
   * looked up through the tmpfs, so it stays hidden (a bind over the socket is dropped when the host unlinks it).
   */
  readonly socketParents?: readonly string[];
  /** How each entry of `sockets` is hidden: `tmpfs-parent`, `bind`, or `refused` (a group of the caller can reach it; see `groupIsolation`). */
  readonly socketMechanisms?: Readonly<Record<string, LinuxMountSocketMechanism>>;
  /** How the caller's supplementary groups are kept from host sockets; absent when the plan was asked for no group check. */
  readonly groupIsolation?: LinuxMountGroupIsolation;
  /** {@link LINUX_MOUNT_GROUP_REFUSAL} when `groupIsolation` is `refused-groups`: a sandbox refuses the command (value-free). */
  readonly groupRefusal?: string;
  /** {@link LINUX_MOUNT_GROUP_EXPOSURE_WARNING} when `groupIsolation` is `exposed-groups` (value-free). */
  readonly groupExposure?: string; /** Why a sandbox refuses the command: a path that must be hidden cannot be. */ readonly refusal?: string; /** The folders above the hidden paths that the caller could rename or remove, outermost first: the script binds each onto itself, still writable. */ readonly heldFolders?: readonly string[];
  /** Private writable tmpfs mounted over `root` (normally `/tmp`) with only `keep` subdirectories bound back in. */
  readonly tmpIsolation?: {
    readonly root: string;
    readonly keep: readonly string[];
  };
  /**
   * With `exposed-groups`: the hidden sockets a group of the caller can write. A sandbox watches each one's parent directory for the
   * life of the command ({@link watchLinuxMountExposedSockets}) and kills the command when one is re-created.
   */
  readonly groupExposedSockets?: readonly string[];
}

/** How a planned host socket is hidden. */
export type LinuxMountSocketMechanism = "tmpfs-parent" | "bind" | "refused";
/**
 * `helpers`: the user namespace is made through `newuidmap`/`newgidmap` (setgroups stays allowed) and the command runs under
 * `setpriv --clear-groups`; `refused-groups`: no helpers, `confineShell` is `"required"`, and a group of the caller can write a planned
 * or census-found host socket, so the command is refused; `exposed-groups`: the same, under `"auto"` or the default, so the command
 * runs while a watchdog kills it if one of those sockets is re-created ({@link watchLinuxMountExposedSockets}); `no-risky-groups`: no
 * helpers, and no such socket.
 */
export type LinuxMountGroupIsolation = "helpers" | "refused-groups" | "exposed-groups" | "no-risky-groups";

/**
 * Host Unix sockets that reach more than the sandbox: docker.sock is root-equivalent, the others are the name-service and bus
 * sockets a command could use to resolve names around the egress proxy (DNS exfiltration) or talk to host daemons. A
 * socket is a file, so `/dev/null` bound over it makes `connect()` fail. Only the ones that exist are planned.
 */
export const LINUX_MOUNT_HOST_SOCKET_PATHS: readonly string[] = Object.freeze([
  "/run/docker.sock", "/var/run/docker.sock",
  "/run/systemd/resolve/io.systemd.Resolve", "/var/run/nscd/socket",
  "/run/dbus/system_bus_socket", "/var/run/dbus/system_bus_socket"
]);

/**
 * Where the census looks for host Unix sockets: every `S_ISSOCK` path under these directories (recursively, symlinks not
 * followed into directories) is planned for hiding, whatever its name. `/var/run` is normally a link to `/run`: the roots are
 * realpath'd and a directory reached twice is walked once.
 */
export const LINUX_MOUNT_SOCKET_CENSUS_ROOTS: readonly string[] = Object.freeze(["/run", "/var/run", "/tmp"]);
/** Default census roots when `/tmp` is isolated behind a fresh private tmpfs (`isolateTmp: true`). */
export const LINUX_MOUNT_ISOLATED_SOCKET_CENSUS_ROOTS: readonly string[] = Object.freeze(["/run", "/var/run"]);
/** The most directory entries the census reads before it stops (the rest is reported in `skipped`, and a sandbox refuses the command). */
export const LINUX_MOUNT_SOCKET_CENSUS_MAX_ENTRIES = 100_000;
/** The refusal when the socket census is incomplete: a socket it did not reach would be neither hidden nor probed. {@link linuxSocketCensusRefusal} adds the cause. */
export const LINUX_MOUNT_SOCKET_CENSUS_INCOMPLETE_REFUSAL =
  "Sandbox command is refused: the Linux mount namespace's socket census of /run, /var/run and /tmp could not be completed, so a host socket could be left reachable.";
/**
 * The dedicated parents whose socket may be hidden by an empty read-only tmpfs over the whole directory, when binding
 * `/dev/null` over a socket planned for the bind fails (a socket in a directory of {@link LINUX_MOUNT_DEDICATED_SOCKET_PARENTS} that
 * passes its checks gets that tmpfs from the start). Exactly `/run/dbus`: a shared directory (`/`, `/run`, `/var/run`, `/tmp`, `/dev`, `/home`,
 * `/run/user/*`) is never covered, since that would hide far more than the socket.
 */
export const LINUX_MOUNT_SOCKET_TMPFS_PARENTS: readonly string[] = Object.freeze(["/run/dbus"]);

/**
 * The dedicated per-daemon directories whose sockets are hidden by an empty read-only tmpfs over the whole directory instead of a
 * `/dev/null` bind over each socket, exactly these, `<uid>` being the numeric uid that owns the socket. The directory must also be
 * owned by the socket's owner, have no symlink at it or above it, and not be the owner's home ({@link isLinuxMountDedicatedSocketParent}).
 */
export const LINUX_MOUNT_DEDICATED_SOCKET_PARENTS: readonly string[] = Object.freeze(["/run/dbus", "/run/user/<uid>/gnupg"]);
/** Directories never covered by a tmpfs, whatever the allowlist or the test seam say: they hold far more than one daemon's sockets. */
const LINUX_MOUNT_NEVER_TMPFS_PARENTS: readonly string[] = Object.freeze(["/", "/run", "/var/run", "/tmp", "/dev", "/home", "/run/user"]);
let dedicatedParentsForTests: readonly string[] = [];

/** Test seam (a test import only; no variable, flag or setting reaches it): directories treated as dedicated too. `undefined` clears it. */
export function setLinuxMountDedicatedSocketParentsForTests(directories: readonly string[] | undefined): void {
  dedicatedParentsForTests = Object.freeze([...(directories ?? [])].map((entry) => path.resolve(entry)));
}

/** What {@link isLinuxMountDedicatedSocketParent} needs to know about a directory, read from the filesystem by {@link linuxMountSocketParentFacts}. */
export interface LinuxMountSocketParentFacts {
  /** The directory's owner (`lstat`), `undefined` when it cannot be read. */
  readonly parentUid?: number;
  /** The directory, or any directory above it, is a symlink. */
  readonly symlinked: boolean;
  /** The socket owner's home directories. */
  readonly ownerHomes: readonly string[];
}

/**
 * Whether `parent` may be covered by a tmpfs to hide a socket owned by `socketUid`: it is `/run/dbus` or `/run/user/<socketUid>/gnupg`
 * (or a directory the test seam names), it is owned by `socketUid`, neither it nor any directory above it is a symlink, it is not the
 * owner's home, and it is never `/`, `/run`, `/var/run`, `/tmp`, `/dev`, `/home` or `/run/user/<uid>`.
 */
export function isLinuxMountDedicatedSocketParent(parent: string, socketUid: number, facts: LinuxMountSocketParentFacts): boolean {
  if (!path.isAbsolute(parent) || path.normalize(parent) !== parent || (parent.length > 1 && parent.endsWith("/"))) return false;
  if (LINUX_MOUNT_NEVER_TMPFS_PARENTS.includes(parent) || /^\/run\/user\/[^/]+$/u.test(parent)) return false;
  const allowed = LINUX_MOUNT_DEDICATED_SOCKET_PARENTS.map((entry) => entry.replace("<uid>", String(socketUid)));
  if (!allowed.includes(parent) && !dedicatedParentsForTests.includes(parent)) return false;
  if (facts.parentUid === undefined || facts.parentUid !== socketUid || facts.symlinked) return false;
  return !facts.ownerHomes.some((home) => path.resolve(home) === parent);
}

/** The filesystem facts about a socket's directory for {@link isLinuxMountDedicatedSocketParent}; `uid` is the socket's owner. */
export function linuxMountSocketParentFacts(parent: string, uid: number): LinuxMountSocketParentFacts {
  let parentUid: number | undefined;
  try { parentUid = lstatSync(parent).uid; } catch { /* unreadable: not dedicated */ }
  let symlinked = false;
  for (let at = parent; ; at = path.dirname(at)) {
    try { if (lstatSync(at).isSymbolicLink()) symlinked = true; } catch { symlinked = true; }
    if (at === path.dirname(at)) break;
  }
  return { ...(parentUid === undefined ? {} : { parentUid }), symlinked, ownerHomes: homesOf(uid) };
}

/** The home directories of `uid`: its passwd entry's, and `$HOME` and the account's own when it is this process's uid. */
function homesOf(uid: number): string[] {
  const homes = new Set<string>();
  try {
    for (const line of readFileSync("/etc/passwd", "utf8").split("\n")) {
      const fields = line.split(":");
      if (fields.length >= 7 && fields[2] === String(uid) && fields[5] !== undefined && fields[5] !== "") homes.add(fields[5]);
    }
  } catch { /* no passwd file */ }
  if (process.getuid !== undefined && process.getuid() === uid) {
    try { homes.add(homedir()); } catch { /* no $HOME */ }
    try { homes.add(userInfo().homedir); } catch { /* no passwd entry */ }
  }
  return [...homes].filter((home) => path.isAbsolute(home));
}

/** The fixed refusal when a group of the caller can reach a host socket and the id-map helpers are not there. Names no gid, group or path. */
export const LINUX_MOUNT_GROUP_REFUSAL =
  "Sandbox command is refused: this user's groups can reach a host socket that a restart would expose; run the agent as a user without that group, or install newuidmap/newgidmap with /etc/subuid and /etc/subgid entries.";

/**
 * The fixed, one-time process warning (and the plan's `groupExposure`) when a command runs with `exposed-groups`. Names no gid, group
 * or path.
 */
export const LINUX_MOUNT_GROUP_EXPOSURE_WARNING =
  "Sandbox: this user's groups can reach a host socket that a restart would expose, and newuidmap/newgidmap are not usable, so a confined command could reach that socket if the host re-creates it while the command runs; a watchdog kills the command when it sees that. Set confineShell to \"required\" to refuse such commands instead.";
/** The `process.emitWarning` code of {@link LINUX_MOUNT_GROUP_EXPOSURE_WARNING}. */
export const LINUX_MOUNT_GROUP_EXPOSURE_WARNING_CODE = "OMEGA_SANDBOX_LINUX_GROUPS_EXPOSED";
let warnedGroupExposure = false;

/** Emits {@link LINUX_MOUNT_GROUP_EXPOSURE_WARNING} once per process. */
export function warnLinuxMountGroupExposure(): void {
  if (warnedGroupExposure) return;
  warnedGroupExposure = true;
  process.emitWarning(LINUX_MOUNT_GROUP_EXPOSURE_WARNING, { code: LINUX_MOUNT_GROUP_EXPOSURE_WARNING_CODE });
}

let groupReachableForTests: readonly string[] = [];
/**
 * Test seam (a test import only; no variable, flag or setting reaches it): sockets treated as writable through a group of the caller,
 * since a test cannot make a socket another uid owns. `undefined` clears it.
 */
export function setLinuxMountGroupReachableSocketsForTests(sockets: readonly string[] | undefined): void {
  groupReachableForTests = Object.freeze([...(sockets ?? [])].map((entry) => realpathOrUndefined(entry) ?? path.resolve(entry)));
}

/** The caller's groups and whether the setuid id-map helpers can make its user namespace. */
export interface LinuxGroupIsolationProbe {
  /** `newuidmap`/`newgidmap` usable ({@link linuxGroupHelpersPresent}), and a namespace made through them cleared the groups. */
  readonly helpers: boolean;
  /** The primary gid, the effective gid and every supplementary gid. */
  readonly gids: readonly number[];
  /** The caller's uid: a socket it owns is checked against its owner bits, never its group bits. */
  readonly uid: number;
}

/**
 * The sockets under the caller's runtime directory (`$XDG_RUNTIME_DIR`, `/run/user/<uid>`), relative to it, that reach more than the
 * sandbox: `systemd/private` (`systemd-run --user` starts a process outside the network namespace), the session bus, rootless
 * docker and podman (root-equivalent for that user), and the gpg agent's sockets (`gnupg/S.*`, found by listing). Other sockets there
 * (pulse, wayland, the keyring) are not hidden: the documentation names them as open.
 */
export const LINUX_MOUNT_RUNTIME_SOCKET_NAMES: readonly string[] = Object.freeze([
  "systemd/private", "bus", "docker.sock", "podman/podman.sock"
]);
/** The directory under the runtime directory whose `S.*` sockets (the gpg agent, its ssh and browser sockets, dirmngr) are hidden. */
export const LINUX_MOUNT_RUNTIME_GNUPG_DIRECTORY = "gnupg";

/** Where the runtime sockets are looked up: the variables of each environment given, resolved when the command is spawned. */
export interface LinuxMountRuntimeSockets {
  /** The caller's environments (the host's and the command's): each one's `XDG_RUNTIME_DIR` and `SSH_AUTH_SOCK` are read. */
  readonly environments: readonly NodeJS.ProcessEnv[];
  /** The account's uid: `/run/user/<uid>` is used when no environment names `XDG_RUNTIME_DIR`. */
  readonly uid?: number;
}

export interface LinuxMountPlanInput {
  readonly root: string;
  /** `antiLeak.forbiddenPaths`: relative to the root (or absolute inside it). */
  readonly protectedPaths?: readonly string[];
  /** `antiLeak.readOnlyPaths`. */
  readonly readOnlyPaths?: readonly string[];
  /** Hide the home credential stores (set when shell confinement is on). */
  readonly hideHomeSecrets?: boolean;
  /** Test seam: the home directories whose stores are hidden. Defaults to `$HOME` and the account's own. */
  readonly homeDirectories?: readonly string[];
  /** The host Unix sockets to hide when they exist; a sandbox passes {@link LINUX_MOUNT_HOST_SOCKET_PATHS}. None when absent. */
  readonly hostSocketPaths?: readonly string[];
  /** The sockets under the runtime directory and the one `SSH_AUTH_SOCK` names, hidden when they exist; absent ones are reported in `skipped`. */
  readonly runtimeSockets?: LinuxMountRuntimeSockets;
  /**
   * The census roots: every Unix socket under them is hidden; a sandbox passes {@link LINUX_MOUNT_SOCKET_CENSUS_ROOTS}. Sockets
   * inside the workspace are left out. None when absent.
   */
  readonly socketCensusRoots?: readonly string[];
  /** The caller's groups and whether the id-map helpers are usable ({@link probeLinuxGroupIsolation}); no group check when absent. */
  readonly groupIsolation?: LinuxGroupIsolationProbe;
  /**
   * The sandbox's `confineShell`. Without the helpers, a risky group gives `refused-groups` under `"required"` and `exposed-groups`
   * otherwise (`"auto"`, or unset).
   */
  readonly confineShell?: "off" | "auto" | "required";
  /** Mount a fresh private tmpfs over `tmpRoot` (defaults to `/tmp`) and bind back only `tmpKeep` plus `root` (when under `tmpRoot`). */
  readonly isolateTmp?: boolean;
  /** Temp root directory isolated by `isolateTmp` (defaults to `/tmp`). */
  readonly tmpRoot?: string;
  /** Additional directories under `tmpRoot` to bind-mount into the private tmpfs. */
  readonly tmpKeep?: readonly string[];
}

function realpathOrUndefined(target: string): string | undefined {
  try {
    return realpathSync(target);
  } catch {
    return undefined;
  }
}

/** `device:inode` of a path, following no symlink beyond the one `realpath` already resolved. */
function identityOf(target: string): string | undefined {
  // Looked up until the answer is settled. Only what is not there, or is below a closed
  // folder, has none; the setup script then compares nothing and covers what sits at the
  // planned real path.
  const found = lookUntilSettled(target, () => lstatSync(target, { bigint: true })).value;
  if (found === undefined) return undefined;
  return `${found.dev}:${found.ino}`;
}

function contains(outer: string, inner: string): boolean {
  const relative = path.relative(outer, inner);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Resolve every path through `realpath` (symlinks followed once, here, so the binds name the real inode's
 * path and never a link a command could swap), keep only those that exist, and leave out any that would
 * cover the workspace itself (a read-only or hidden workspace is no workspace) or the filesystem root.
 */
export function planLinuxMountConfinement(input: LinuxMountPlanInput): LinuxMountPlan { try { return planFromLookups(input); } catch (error) { if (error instanceof LinuxPathUnsettledError) return { readOnly: [], hidden: [], skipped: [], refusal: error.message }; throw error; } } function planFromLookups(input: LinuxMountPlanInput): LinuxMountPlan {
  const root = lookUpLinuxPath(path.resolve(input.root)).real ?? path.resolve(input.root);
  const readOnly = new Set<string>(), hidden = new Set<string>(), sockets = new Set<string>();
  const identities: Record<string, string> = {};
  const skipped: { path: string; reason: string }[] = [];
  const censusFound = new Set<string>();
  let refusal: string | undefined; const add = (target: Set<string>, requested: string, absolute: string, what: string): void => {
    const at = lookUpLinuxPath(absolute), real = at.real ?? (at.closed?.own === true ? at.closed.folder : undefined); // a closed folder of the caller's own is bound as a whole
    if (real === undefined) {
      skipped.push({ path: requested, reason: at.closed !== undefined ? `${what} is below a closed folder of another user, so the command cannot reach it either` : `${what} does not exist yet, so nothing can be bound over it (it is put back after the command instead)` });
    } else if (real === path.parse(real).root || contains(real, root)) { if (at.closed !== undefined) refusal ??= linuxClosedFolderRefusal(real);
      skipped.push({ path: requested, reason: `${what} holds the workspace itself, and binding it would change the workspace` });
    } else {
      target.add(real);
      const identity = identityOf(real);
      if (identity !== undefined) identities[real] = identity;
    }
  }; const hideClosed = (requested: string, folder: string, what: string): void => { if (contains(folder, root) || (input.socketCensusRoots ?? []).some((entry) => contains(realpathOrUndefined(entry) ?? entry, folder))) refusal ??= linuxClosedFolderRefusal(folder); else add(hidden, requested, folder, what); }; // the closed folder as a whole
  for (const entry of [...(input.protectedPaths ?? []), ...(input.readOnlyPaths ?? [])]) {
    if (entry === "") continue;
    add(readOnly, entry, path.resolve(input.root, entry), "the protected path");
  }
  if (input.hideHomeSecrets === true) {
    let homes = input.homeDirectories;
    if (homes === undefined) {
      const found: string[] = [];
      try { found.push(homedir()); } catch { /* no $HOME; the account's own may answer */ }
      try { found.push(userInfo().homedir); } catch { /* no passwd entry */ }
      homes = found;
    }
    for (const home of new Set(homes.filter((entry) => path.isAbsolute(entry)))) {
      for (const store of LINUX_MOUNT_HOME_SECRET_PATHS) {
        const absolute = path.join(home, store), found = linuxStorePaths(absolute); // none for a store the user never made
        refusal ??= found.refusal;
        for (const place of found.paths) add(hidden, absolute, place, "the credential store");
      }
    }
    if (input.homeDirectories === undefined && Object.hasOwn(process.env, "OMEGA_HOME")) {
      const omegaHome = process.env.OMEGA_HOME?.trim();
      if (omegaHome !== undefined && omegaHome.length > 0) {
        const absolute = path.resolve(omegaHome), found = linuxStorePaths(absolute);
        refusal ??= found.refusal;
        for (const place of found.paths) add(hidden, absolute, place, "the credential store");
        // The store itself, or the closed folder it is below.
      }
    }
    // Hidden credential stores take precedence over read-only protected paths so they are never left readable.
    for (const entry of hidden) {
      readOnly.delete(entry);
    }
  }
  // Every socket candidate is realpath'd (so `/var/run/x` and `/run/x` are one mount point) and planned once per real path; its
  // device and inode are recorded so the script refuses one that is another inode, or under a symlink, by the time it is mounted.
  const addSocket = (requested: string, what: string, census = false): void => {
    const at = lookUpLinuxPath(requested), real = at.real; if (at.closed?.own === true && !(census && contains(root, at.closed.folder))) hideClosed(requested, at.closed.folder, what);
    if (real === undefined) return;
    if (census && contains(root, real)) return; // a socket the census found in the workspace is the workspace's own
    add(hidden, requested, requested, what);
    if (hidden.has(real) && mayBeLinuxSocket(real)) sockets.add(real);
  };
  if (input.hostSocketPaths !== undefined) {
    for (const socket of input.hostSocketPaths) {
      // a socket this host does not have needs no hiding
      addSocket(socket, "the host socket");
    }
  }
  if (input.runtimeSockets !== undefined) {
    for (const socket of runtimeSocketCandidates(input.runtimeSockets, skipped, hideClosed)) {
      const at = lookUpLinuxPath(socket), real = at.real;
      if (at.closed?.own === true) { hideClosed(socket, at.closed.folder, "the runtime socket"); } else if (real === undefined) {
        skipped.push({ path: socket, reason: "the runtime socket does not exist on this host, so nothing is hidden" });
      } else if (!mayBeLinuxSocket(real)) {
        skipped.push({ path: socket, reason: "the runtime path is not a socket, so nothing is hidden" });
      } else {
        addSocket(socket, "the runtime socket");
      }
    }
  }
  let tmpIsolation: { readonly root: string; readonly keep: readonly string[] } | undefined;
  if (input.isolateTmp === true) {
    const rawTmpRoot = input.tmpRoot ?? "/tmp";
    const resolvedTmpRoot = realpathOrUndefined(rawTmpRoot);
    if (resolvedTmpRoot !== undefined && resolvedTmpRoot !== path.parse(resolvedTmpRoot).root) {
      const candidates: string[] = [];
      if (root !== resolvedTmpRoot && contains(resolvedTmpRoot, root)) {
        candidates.push(root);
      }
      for (const extra of input.tmpKeep ?? []) {
        if (typeof extra !== "string" || extra.length === 0) continue;
        const resolvedExtra = realpathOrUndefined(extra);
        if (resolvedExtra !== undefined && resolvedExtra !== resolvedTmpRoot && contains(resolvedTmpRoot, resolvedExtra)) {
          try {
            if (statSync(resolvedExtra).isDirectory()) candidates.push(resolvedExtra);
          } catch {
            /* skip unreadable or absent keep dir */
          }
        }
      }
      const uniqueSorted = [...new Set(candidates)].sort((a, b) => a.length - b.length || a.localeCompare(b));
      const kept: string[] = [];
      for (const cand of uniqueSorted) {
        if (!kept.some((parent) => contains(parent, cand))) {
          kept.push(cand);
        }
      }
      const rootIdent = identityOf(resolvedTmpRoot);
      if (rootIdent !== undefined) identities[resolvedTmpRoot] = rootIdent;
      for (const kp of kept) {
        const kpIdent = identityOf(kp);
        if (kpIdent !== undefined) identities[kp] = kpIdent;
      }
      tmpIsolation = { root: resolvedTmpRoot, keep: kept };
    }
  }

  let socketCensusComplete: boolean | undefined;
  if (input.socketCensusRoots !== undefined) {
    const censusRoots = tmpIsolation === undefined
      ? input.socketCensusRoots
      : [
          ...input.socketCensusRoots.filter((candidate) => {
            const resolved = realpathOrUndefined(candidate);
            return resolved === undefined || !contains(tmpIsolation.root, resolved);
          }),
          ...tmpIsolation.keep.filter((kp) => kp !== root && !contains(root, kp))
        ];
    const census = socketCensus(censusRoots, root, skipped);
    socketCensusComplete = census.complete;
    for (const socket of census.found) {
      const real = lookUpLinuxPath(socket).real;
      if (real !== undefined) censusFound.add(real);
      addSocket(socket, "the host socket", true);
    }
  }
  // Not above a socket the census finds by itself wherever it is, and not in a private `/tmp`, which holds only what is bound back.
  const heldFolders = movableFoldersAbove([...hidden].filter((entry) => !censusFound.has(entry))).filter((folder) => tmpIsolation === undefined || !contains(tmpIsolation.root, folder) || tmpIsolation.keep.some((kept) => contains(kept, folder)));
  for (const folder of heldFolders) { const identity = identityOf(folder); if (identity !== undefined) identities[folder] = identity; }
  // Per socket: an empty read-only tmpfs over its dedicated directory, else today's `/dev/null` bind over the socket.
  const socketParents = new Set<string>();
  const socketMechanisms: Record<string, LinuxMountSocketMechanism> = {};
  for (const socket of sockets) {
    const parent = path.dirname(socket);
    let owner: number | undefined;
    try { owner = lstatSync(socket).uid; } catch { /* gone: keep the bind, the script skips what is gone */ }
    if (owner !== undefined && parent !== root && !contains(parent, root) && isLinuxMountDedicatedSocketParent(parent, owner, linuxMountSocketParentFacts(parent, owner))) {
      socketMechanisms[socket] = "tmpfs-parent";
      socketParents.add(parent);
      const identity = identityOf(parent);
      if (identity !== undefined) identities[parent] = identity;
    } else {
      socketMechanisms[socket] = "bind";
    }
  }
  // A socket in a directory the tmpfs covers for another socket is hidden by that tmpfs too (the script finds nothing there to bind).
  for (const socket of sockets) if (socketParents.has(path.dirname(socket))) socketMechanisms[socket] = "tmpfs-parent";
  let groupIsolation: LinuxMountGroupIsolation | undefined;
  let groupExposedSockets: string[] | undefined;
  if (input.groupIsolation !== undefined) {
    if (input.groupIsolation.helpers) {
      groupIsolation = "helpers";
    } else {
      const risky = [...new Set([...sockets, ...censusFound])].filter((socket) => groupCanWrite(socket, input.groupIsolation!));
      if (risky.length === 0) {
        groupIsolation = "no-risky-groups";
      } else if (input.confineShell === "required") {
        groupIsolation = "refused-groups";
        for (const socket of risky) if (socket in socketMechanisms) socketMechanisms[socket] = "refused";
      } else {
        groupIsolation = "exposed-groups";
        // The hidden ones: a re-create of one of them is what the watchdog kills the command for.
        groupExposedSockets = risky.filter((socket) => sockets.has(socket)).sort();
      }
    }
  }
  return {
    readOnly: [...readOnly].sort(), hidden: [...hidden].sort(), sockets: [...sockets].sort(), skipped, identities,
    socketParents: [...socketParents].sort(), socketMechanisms,
    ...(socketCensusComplete === undefined ? {} : { socketCensusComplete }),
    ...(groupIsolation === undefined ? {} : { groupIsolation }),
    ...(groupIsolation === "refused-groups" ? { groupRefusal: LINUX_MOUNT_GROUP_REFUSAL } : {}), ...(refusal === undefined ? {} : { refusal }), ...(heldFolders.length === 0 ? {} : { heldFolders }),
    ...(groupIsolation === "exposed-groups" ? { groupExposure: LINUX_MOUNT_GROUP_EXPOSURE_WARNING, groupExposedSockets: groupExposedSockets ?? [] } : {}),
    ...(tmpIsolation === undefined ? {} : { tmpIsolation })
  };
}

/**
 * Whether a group of the caller, and not its uid, grants it `connect()` to the socket: the mode grants group write, the socket's gid is
 * one of the caller's, and the caller does not own it (for its owner the kernel checks the owner bits and never the group bits).
 */
function groupCanWrite(socket: string, caller: LinuxGroupIsolationProbe): boolean {
  if (groupReachableForTests.includes(socket)) return true;
  try {
    const found = lstatSync(socket);
    return (found.mode & 0o020) !== 0 && found.uid !== caller.uid && caller.gids.includes(found.gid);
  } catch {
    return false;
  }
}

/**
 * Every Unix socket under the roots, by name: directories are walked through `lstat` types (a symlinked directory is not entered;
 * a directory reached twice, as `/var/run` and `/run` are, is walked once), a symlink is kept when it resolves to a socket (its
 * target is planned), and the workspace is left out. A directory this user cannot list is reported in `skipped` (by path only):
 * its sockets cannot be found here.
 */
const SOCKET_CENSUS_CACHE_TTL_MS = 5_000;
const SOCKET_CENSUS_CACHE_MAX_ROOTS = 64;
// Inode times move in coarse kernel ticks, so a change made in the same tick as a stamp leaves mtime and ctime as they were:
// a directory changed this close to the moment it was stamped is never reused from the cache.
const SOCKET_CENSUS_RACY_STAMP_MARGIN_NS = 100_000_000n;
// A filesystem that keeps whole-second times (ext4 with 128-byte inodes; FAT keeps two-second ones) cuts a change to the
// second it falls in, so a time with no sub-second part takes a margin wider than that tick.
const SOCKET_CENSUS_RACY_COARSE_STAMP_MARGIN_NS = 2_000_000_000n;
const NS_PER_SECOND = 1_000_000_000n;
const PROC_NET_UNIX_HEADER = /^Num\s+RefCount\s+Protocol\s+Flags\s+Type\s+St\s+Inode\s+Path\s*$/u;
const PROC_NET_UNIX_ROW = /^\s*[0-9a-fA-F]+:\s+[0-9a-fA-F]+\s+[0-9a-fA-F]+\s+[0-9a-fA-F]+\s+[0-9a-fA-F]+\s+[0-9a-fA-F]+\s+\d+(?:\s+(.*))?$/u;

interface DirStatStamp {
  readonly dir: string;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly nlink: bigint;
  readonly size: bigint;
  readonly racy: boolean;
}

interface LinuxProcNetUnixSockets {
  readonly ok: boolean;
  readonly paths: readonly string[];
  readonly relativePaths: readonly string[];
}

interface CachedChildSubtree {
  readonly childDir: string;
  readonly childStamp: DirStatStamp;
  readonly nestedDirStamps: readonly DirStatStamp[];
  readonly nonSocketSymlinks: readonly string[];
  readonly found: readonly string[];
  readonly skipped: readonly { readonly path: string; readonly reason: string }[];
  readonly entryCount: number;
  readonly complete: boolean;
  readonly usedProcFallback: boolean;
  readonly scannedAt: number;
}

interface CachedSocketCensusRoot {
  readonly rootStamp: DirStatStamp;
  readonly rootIdentity: string;
  readonly rootSockets: readonly string[];
  readonly rootNonSocketSymlinks: readonly string[];
  readonly rootSkipped: readonly { readonly path: string; readonly reason: string }[];
  readonly rootEntryCount: number;
  readonly children: Map<string, CachedChildSubtree>;
  readonly complete: boolean;
  readonly usedProcFallback: boolean;
  readonly scannedAt: number;
  readonly procPathsAtScan: ReadonlySet<string>;
  dirty: boolean;
  watcher?: ReturnType<typeof watch> | undefined;
}

const socketCensusCache = new Map<string, CachedSocketCensusRoot>();

function clearSocketCensusCache(): void {
  for (const entry of socketCensusCache.values()) {
    try { entry.watcher?.close(); } catch { /* already closed */ }
  }
  socketCensusCache.clear();
}

const SOCKET_CENSUS_UNLISTABLE_DIR_REASON =
  "the directory cannot be listed by this user, so a socket in it is not found by the census";

interface DirStatWithIdentity {
  readonly identity: string;
  readonly uid: number;
  readonly mode: number;
  readonly stamp: DirStatStamp;
}

type DirStatResult =
  | { readonly status: "ok"; readonly info: DirStatWithIdentity }
  | { readonly status: "missing" }
  | { readonly status: "error"; readonly code: string | undefined };

function errnoCode(error: unknown): string | undefined {
  if (error !== null && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string") {
    return (error as { code: string }).code;
  }
  return undefined;
}

function uncachedRacyStamp(dir: string): DirStatStamp {
  return { dir, mtimeNs: 0n, ctimeNs: 0n, nlink: 0n, size: 0n, racy: true };
}

let socketCensusDirOwnerOverridesForTests: ReadonlyMap<string, number> | undefined;

/** Test seam: override the observed owner uid of specific directories during the Linux socket census (`undefined` restores real `lstat` uids). */
export function setLinuxSocketCensusDirOwnerOverrideForTests(overrides: Readonly<Record<string, number>> | undefined): void {
  if (overrides === undefined) {
    socketCensusDirOwnerOverridesForTests = undefined;
  } else {
    const map = new Map<string, number>();
    for (const [dir, uid] of Object.entries(overrides)) {
      map.set(realpathOrUndefined(dir) ?? path.resolve(dir), uid);
    }
    socketCensusDirOwnerOverridesForTests = map;
  }
  clearSocketCensusCache();
}

function readDirStatResult(dir: string): DirStatResult {
  try {
    const nowNs = BigInt(Date.now()) * 1_000_000n;
    const st = lstatSync(dir, { bigint: true });
    const wholeSecond = st.mtimeNs % NS_PER_SECOND === 0n || st.ctimeNs % NS_PER_SECOND === 0n;
    const recentNs = nowNs - (wholeSecond ? SOCKET_CENSUS_RACY_COARSE_STAMP_MARGIN_NS : SOCKET_CENSUS_RACY_STAMP_MARGIN_NS);
    const racy = st.mtimeNs > recentNs || st.ctimeNs > recentNs;
    const overrideUid = socketCensusDirOwnerOverridesForTests?.get(dir);
    return {
      status: "ok",
      info: {
        identity: `${st.dev}:${st.ino}`,
        uid: overrideUid ?? Number(st.uid),
        mode: Number(st.mode),
        stamp: { dir, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, nlink: st.nlink, size: st.size, racy }
      }
    };
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { status: "missing" };
    }
    return { status: "error", code };
  }
}

function readDirStatWithIdentity(dir: string): DirStatWithIdentity | undefined {
  const result = readDirStatResult(dir);
  return result.status === "ok" ? result.info : undefined;
}

function procSocketsUnder(rootProcPaths: ReadonlySet<string>, directory: string): string[] {
  const prefix = directory.endsWith("/") ? directory : `${directory}/`;
  const matches: string[] = [];
  for (const sock of rootProcPaths) {
    if (sock === directory || sock.startsWith(prefix)) matches.push(sock);
  }
  return matches;
}

type UnreadableChildDirOutcome =
  | { readonly kind: "ignore" }
  | { readonly kind: "fail-closed" }
  | { readonly kind: "proc-covered"; readonly procSockets: readonly string[] };

/**
 * Classify an unlistable child directory under a reachable census root:
 *
 * - Neither traversable (`X_OK` denied by kernel DAC) nor owned by the caller (e.g. root-owned
 *   `0700` `/run/cryptsetup`, `/run/lvm`, `/tmp/systemd-private-*`): unreachable by the confined
 *   command, so skip without failing closed.
 * - Traversable (`X_OK`) and not owned by the caller (e.g. root-owned `0711` `/run/containerd`,
 *   `/run/sudo`): the confined user cannot `chmod` it, and any bound host Unix domain sockets
 *   under it are enumerated by `/proc/net/unix`. When `/proc/net/unix` was read cleanly
 *   (`procOk`), hide every `/proc/net/unix` socket under that directory and keep the census
 *   complete; when `/proc/net/unix` could not be read, fail closed.
 * - Caller-owned (`0000` or `0111`): fail closed (except the verified empty `systemd --user`
 *   placeholder `/run/user/<uid>/systemd/inaccessible/dir`), because the confined user could
 *   `chmod` it or reach sockets inside it.
 */
function classifyUnreadableChildDir(
  directory: string,
  info: DirStatWithIdentity,
  code: string | undefined,
  procOk: boolean,
  rootProcPaths: ReadonlySet<string>
): UnreadableChildDirOutcome {
  if (code !== "EACCES" && code !== "EPERM") return { kind: "fail-closed" };
  const callerUid = process.getuid?.();
  if (callerUid === undefined) return { kind: "fail-closed" };

  let traversable = false;
  try {
    accessSync(directory, fsConstants.X_OK);
    traversable = true;
  } catch (error) {
    const accessCode = errnoCode(error);
    if (accessCode === "ENOENT" || accessCode === "ENOTDIR") return { kind: "ignore" };
    if (accessCode !== "EACCES" && accessCode !== "EPERM") return { kind: "fail-closed" };
  }

  const ownedByCaller = info.uid === callerUid;
  if (!traversable && !ownedByCaller) {
    return { kind: "ignore" };
  }

  if (
    !traversable
    && ownedByCaller
    && directory === `/run/user/${callerUid}/systemd/inaccessible/dir`
    && (info.mode & 0o7777) === 0
    && info.stamp.nlink === 2n
    && info.stamp.size <= 40n
    && procSocketsUnder(rootProcPaths, directory).length === 0
  ) {
    return { kind: "ignore" };
  }

  if (traversable && !ownedByCaller) {
    if (!procOk) return { kind: "fail-closed" };
    return { kind: "proc-covered", procSockets: procSocketsUnder(rootProcPaths, directory) };
  }

  return { kind: "fail-closed" };
}

function sameDirStatStamp(expected: DirStatStamp): boolean {
  if (expected.racy) return false;
  const current = readDirStatWithIdentity(expected.dir);
  return current !== undefined
    && current.stamp.mtimeNs === expected.mtimeNs
    && current.stamp.ctimeNs === expected.ctimeNs
    && current.stamp.nlink === expected.nlink
    && current.stamp.size === expected.size;
}

function readLinuxFilesystemUnixSockets(): LinuxProcNetUnixSockets {
  if (process.platform !== "linux") return { ok: false, paths: [], relativePaths: [] };
  let text: string;
  try {
    text = readFileSync(procNetUnixPath, "utf8");
  } catch {
    return { ok: false, paths: [], relativePaths: [] };
  }
  const lines = text.split(/\r?\n/u).filter((line) => line.trim().length > 0);
  if (lines.length < 1 || !PROC_NET_UNIX_HEADER.test(lines[0]!)) {
    return { ok: false, paths: [], relativePaths: [] };
  }
  const paths = new Set<string>();
  const relativePaths = new Set<string>();
  for (let index = 1; index < lines.length; index += 1) {
    const match = PROC_NET_UNIX_ROW.exec(lines[index]!);
    if (match === null) {
      return { ok: false, paths: [], relativePaths: [] };
    }
    const raw = match[1]?.trim() ?? "";
    if (raw.length === 0 || raw.startsWith("@")) continue;
    if (raw.startsWith("/")) {
      paths.add(raw);
      const real = realpathOrUndefined(raw);
      if (real !== undefined) {
        paths.add(real);
      }
    } else {
      relativePaths.add(raw);
    }
  }
  return { ok: true, paths: [...paths], relativePaths: [...relativePaths] };
}

function walkChildSubtree(
  childDir: string,
  workspace: string,
  rootIdentity: string,
  budgetLimit: number,
  now: number,
  procOk: boolean,
  rootProcPaths: ReadonlySet<string>
): CachedChildSubtree | undefined {
  if (contains(workspace, childDir)) return undefined;
  const rootStat = readDirStatResult(childDir);
  if (rootStat.status === "missing") return undefined;
  if (rootStat.status === "error") {
    return {
      childDir,
      childStamp: uncachedRacyStamp(childDir),
      nestedDirStamps: [],
      nonSocketSymlinks: [],
      found: [],
      skipped: [{ path: childDir, reason: SOCKET_CENSUS_BLOCKING_DIR_REASON }],
      entryCount: 0,
      complete: false,
      usedProcFallback: false,
      scannedAt: now
    };
  }
  const rootInfo = rootStat.info;
  if (rootInfo.identity === rootIdentity) {
    return undefined;
  }
  const found: string[] = [];
  const skipped: { path: string; reason: string }[] = [];
  const walked = new Set<string>([rootIdentity]);
  const pending: string[] = [childDir];
  const nestedDirStamps: DirStatStamp[] = [];
  const nonSocketSymlinks: string[] = [];
  let entryCount = 0;
  let budget = budgetLimit;
  let complete = true;
  let usedProcFallback = false;

  while (pending.length > 0) {
    const directory = pending.shift()!;
    if (contains(workspace, directory)) continue;
    let info: DirStatWithIdentity;
    if (directory === childDir) {
      info = rootInfo;
    } else {
      const dirStat = readDirStatResult(directory);
      if (dirStat.status === "missing") continue;
      if (dirStat.status === "error") {
        skipped.push({ path: directory, reason: SOCKET_CENSUS_BLOCKING_DIR_REASON });
        complete = false;
        continue;
      }
      info = dirStat.info;
    }
    if (walked.has(info.identity)) continue;
    walked.add(info.identity);
    if (directory !== childDir) {
      nestedDirStamps.push(info.stamp);
    }
    let entries: Dirent[];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      const code = errnoCode(error);
      if (code === "ENOENT") continue;
      if (code === "ENOTDIR") {
        if (isSocket(directory) || resolvesToSocket(directory)) found.push(directory);
        continue;
      }
      const outcome = classifyUnreadableChildDir(directory, info, code, procOk, rootProcPaths);
      skipped.push({ path: directory, reason: outcome.kind === "fail-closed" ? SOCKET_CENSUS_BLOCKING_DIR_REASON : SOCKET_CENSUS_UNLISTABLE_DIR_REASON });
      if (outcome.kind === "fail-closed") {
        complete = false;
      } else if (outcome.kind === "proc-covered") {
        usedProcFallback = true;
        for (const sock of outcome.procSockets) {
          found.push(sock);
        }
      }
      continue;
    }
    for (const entry of entries) {
      if (budget-- <= 0) {
        skipped.push({ path: directory, reason: SOCKET_CENSUS_LIMIT_REASON });
        return {
          childDir,
          childStamp: rootInfo.stamp,
          nestedDirStamps,
          nonSocketSymlinks,
          found,
          skipped,
          entryCount,
          complete: false,
          usedProcFallback,
          scannedAt: now
        };
      }
      entryCount += 1;
      const child = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!contains(workspace, child)) pending.push(child);
      } else if (entry.isSocket()) {
        found.push(child);
      } else if (entry.isSymbolicLink()) {
        if (resolvesToSocket(child)) {
          found.push(child);
        } else {
          nonSocketSymlinks.push(child);
        }
      }
    }
  }

  return {
    childDir,
    childStamp: rootInfo.stamp,
    nestedDirStamps,
    nonSocketSymlinks,
    found,
    skipped,
    entryCount,
    complete,
    usedProcFallback,
    scannedAt: now
  };
}

function childSubtreeFresh(child: CachedChildSubtree, now: number): boolean {
  if (!child.complete || (now - child.scannedAt) >= SOCKET_CENSUS_CACHE_TTL_MS) {
    return false;
  }
  if (!sameDirStatStamp(child.childStamp)) {
    return false;
  }
  for (const nested of child.nestedDirStamps) {
    if (!sameDirStatStamp(nested)) return false;
  }
  for (const link of child.nonSocketSymlinks) {
    if (resolvesToSocket(link)) return false;
  }
  return true;
}

function flattenCachedRoot(record: CachedSocketCensusRoot): {
  readonly found: string[];
  readonly skipped: { path: string; reason: string }[];
  readonly complete: boolean;
} {
  const found: string[] = [...record.rootSockets];
  const skipped: { path: string; reason: string }[] = record.rootSkipped.map((item) => ({ ...item }));
  let complete = record.complete;
  for (const child of record.children.values()) {
    if (!child.complete) complete = false;
    for (const sock of child.found) found.push(sock);
    for (const item of child.skipped) skipped.push({ ...item });
  }
  return { found, skipped, complete };
}

function socketCensusCacheKey(realRoot: string, workspace: string): string {
  return contains(realRoot, workspace) ? `${realRoot}\0${workspace}` : `${realRoot}\0`;
}

function storeSocketCensusRoot(cacheKey: string, realRoot: string, record: CachedSocketCensusRoot): void {
  const existing = socketCensusCache.get(cacheKey);
  if (existing !== undefined) {
    try { existing.watcher?.close(); } catch { /* already closed */ }
    socketCensusCache.delete(cacheKey);
  }
  if (!record.complete) return;
  try {
    const watcher = watch(realRoot, { persistent: false }, () => { record.dirty = true; });
    watcher.on("error", () => { record.dirty = true; });
    record.watcher = watcher;
  } catch {
    // Non-fatal: stat stamps + TTL still enforce freshness.
  }
  if (socketCensusCache.size >= SOCKET_CENSUS_CACHE_MAX_ROOTS) {
    const oldestKey = socketCensusCache.keys().next().value;
    if (oldestKey !== undefined) {
      const oldest = socketCensusCache.get(oldestKey);
      try { oldest?.watcher?.close(); } catch { /* already closed */ }
      socketCensusCache.delete(oldestKey);
    }
  }
  socketCensusCache.set(cacheKey, record);
}

function scanRootIncremental(
  realRoot: string,
  workspace: string,
  previous: CachedSocketCensusRoot | undefined,
  procOk: boolean,
  rootProcPaths: ReadonlySet<string>,
  rescanProcFallback: boolean,
  forceFull: boolean,
  now: number
): CachedSocketCensusRoot | undefined {
  const rootStat = readDirStatResult(realRoot);
  if (rootStat.status === "missing") return undefined;
  if (rootStat.status === "error") {
    return {
      rootStamp: uncachedRacyStamp(realRoot),
      rootIdentity: "",
      rootSockets: [],
      rootNonSocketSymlinks: [],
      rootSkipped: [{ path: realRoot, reason: SOCKET_CENSUS_BLOCKING_DIR_REASON }],
      rootEntryCount: 0,
      children: new Map(),
      complete: false,
      usedProcFallback: false,
      scannedAt: now,
      procPathsAtScan: rootProcPaths,
      dirty: false
    };
  }
  const rootInfo = rootStat.info;
  let entries: Dirent[];
  try {
    entries = readdirSync(realRoot, { withFileTypes: true });
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    return {
      rootStamp: rootInfo.stamp,
      rootIdentity: rootInfo.identity,
      rootSockets: [],
      rootNonSocketSymlinks: [],
      rootSkipped: [{ path: realRoot, reason: SOCKET_CENSUS_BLOCKING_DIR_REASON }],
      rootEntryCount: 0,
      children: new Map(),
      complete: false,
      usedProcFallback: false,
      scannedAt: now,
      procPathsAtScan: rootProcPaths,
      dirty: false
    };
  }

  let budget = LINUX_MOUNT_SOCKET_CENSUS_MAX_ENTRIES;
  const rootSockets: string[] = [];
  const rootNonSocketSymlinks: string[] = [];
  const rootSkipped: { path: string; reason: string }[] = [];
  const childDirs: string[] = [];
  let rootEntryCount = 0;

  for (const entry of entries) {
    if (budget-- <= 0) {
      rootSkipped.push({ path: realRoot, reason: SOCKET_CENSUS_LIMIT_REASON });
      return {
        rootStamp: rootInfo.stamp,
        rootIdentity: rootInfo.identity,
        rootSockets,
        rootNonSocketSymlinks,
        rootSkipped,
        rootEntryCount,
        children: new Map(),
        complete: false,
        usedProcFallback: false,
        scannedAt: now,
        procPathsAtScan: rootProcPaths,
        dirty: false
      };
    }
    rootEntryCount += 1;
    const childPath = path.join(realRoot, entry.name);
    if (entry.isDirectory()) {
      if (!contains(workspace, childPath) && !leftOutForTests(realRoot, entry.name)) childDirs.push(childPath);
    } else if (entry.isSocket()) {
      rootSockets.push(childPath);
    } else if (entry.isSymbolicLink()) {
      if (resolvesToSocket(childPath)) {
        rootSockets.push(childPath);
      } else {
        rootNonSocketSymlinks.push(childPath);
      }
    }
  }

  const children = new Map<string, CachedChildSubtree>();
  let complete = true;
  let usedProcFallback = false;
  for (const childDir of childDirs) {
    const prevChild = !forceFull ? previous?.children.get(childDir) : undefined;
    if (
      prevChild !== undefined
      && (!prevChild.usedProcFallback || (procOk && !rescanProcFallback))
      && prevChild.entryCount <= budget
      && childSubtreeFresh(prevChild, now)
    ) {
      budget -= prevChild.entryCount;
      if (prevChild.usedProcFallback) usedProcFallback = true;
      children.set(childDir, prevChild);
      continue;
    }
    const scanned = walkChildSubtree(childDir, workspace, rootInfo.identity, budget, now, procOk, rootProcPaths);
    if (scanned === undefined) continue;
    budget -= scanned.entryCount;
    if (scanned.usedProcFallback) usedProcFallback = true;
    children.set(childDir, scanned);
    if (!scanned.complete) {
      complete = false;
      break;
    }
  }

  return {
    rootStamp: rootInfo.stamp,
    rootIdentity: rootInfo.identity,
    rootSockets,
    rootNonSocketSymlinks,
    rootSkipped,
    rootEntryCount,
    children,
    complete,
    usedProcFallback,
    scannedAt: now,
    procPathsAtScan: rootProcPaths,
    dirty: false
  };
}

function cachedDirectorySocketCensus(
  realRoot: string,
  workspace: string,
  proc: LinuxProcNetUnixSockets
): { readonly found: string[]; readonly skipped: { path: string; reason: string }[]; readonly complete: boolean } {
  const now = Date.now();
  const cacheKey = socketCensusCacheKey(realRoot, workspace);
  const existing = socketCensusCache.get(cacheKey);
  const rootPrefix = realRoot.endsWith("/") ? realRoot : `${realRoot}/`;
  const rootProcPaths = new Set<string>();
  if (proc.ok) {
    for (const sock of proc.paths) {
      if ((sock === realRoot || sock.startsWith(rootPrefix)) && !contains(workspace, sock)) {
        rootProcPaths.add(sock);
      }
    }
  }

  let procPathsChanged = false;
  let newProcSocket = false;
  if (proc.ok && existing !== undefined) {
    for (const sock of rootProcPaths) {
      if (!existing.procPathsAtScan.has(sock)) {
        newProcSocket = true;
        procPathsChanged = true;
        break;
      }
    }
    if (!procPathsChanged && rootProcPaths.size !== existing.procPathsAtScan.size) {
      procPathsChanged = true;
    }
  }

  if (
    existing !== undefined
    && existing.complete
    && !existing.dirty
    && (now - existing.scannedAt) < SOCKET_CENSUS_CACHE_TTL_MS
    && sameDirStatStamp(existing.rootStamp)
    && !existing.rootNonSocketSymlinks.some(resolvesToSocket)
    && (!existing.usedProcFallback || (proc.ok && !procPathsChanged))
  ) {
    let allChildrenFresh = true;
    for (const child of existing.children.values()) {
      if (!childSubtreeFresh(child, now)) {
        allChildrenFresh = false;
        break;
      }
    }
    if (allChildrenFresh && !newProcSocket) {
      return flattenCachedRoot(existing);
    }
  }

  const forceFull = existing === undefined || (now - existing.scannedAt) >= SOCKET_CENSUS_CACHE_TTL_MS;
  const rescanProcFallback = !proc.ok || procPathsChanged;
  const scanned = scanRootIncremental(realRoot, workspace, existing, proc.ok, rootProcPaths, rescanProcFallback, forceFull, now);
  if (scanned === undefined) {
    if (existing !== undefined) {
      try { existing.watcher?.close(); } catch { /* already closed */ }
      socketCensusCache.delete(cacheKey);
    }
    return { found: [], skipped: [], complete: true };
  }
  storeSocketCensusRoot(cacheKey, realRoot, scanned);
  return flattenCachedRoot(scanned);
}

/**
 * Find every Unix domain socket reachable under `roots` (skipping the workspace, which is kept writable).
 * Uses an incremental per-child directory-stat-verified filesystem census cache so every directory at every depth
 * is verified on each plan (catching hard links, symlinks, stale sockets, relative-bound sockets, and cross-netns
 * sockets with zero bypass window) while avoiding redundant recursive `readdirSync` walks of unchanged subtrees.
 * Stops at `LINUX_MOUNT_SOCKET_CENSUS_MAX_ENTRIES` entries per root and reports `complete: false` so a sandbox
 * fails closed rather than missing a socket beyond the limit.
 */
function socketCensus(
  roots: readonly string[],
  workspace: string,
  skipped: { path: string; reason: string }[]
): { readonly found: readonly string[]; readonly complete: boolean } {
  const found = new Set<string>();
  const seenRoots = new Set<string>();
  const proc = readLinuxFilesystemUnixSockets();
  let complete = true;

  for (const root of roots) {
    let real: string;
    try {
      real = realpathSync(root);
    } catch (error) {
      const code = errnoCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      skipped.push({ path: root, reason: SOCKET_CENSUS_BLOCKING_DIR_REASON });
      complete = false;
      continue;
    }
    if (seenRoots.has(real) || contains(workspace, real)) continue;
    seenRoots.add(real);
    const result = cachedDirectorySocketCensus(real, workspace, proc);
    for (const sock of result.found) found.add(sock);
    for (const item of result.skipped) skipped.push(item);
    if (!result.complete) complete = false;
  }
  return { found: [...found], complete };
}

function resolvesToSocket(target: string): boolean {
  try {
    return statSync(target).isSocket();
  } catch (error) {
    return !isNotThere(error); // it may be one: the plan looks at it again
  }
}

function isSocket(target: string): boolean {
  try {
    return lstatSync(target).isSocket();
  } catch {
    return false;
  }
}

/**
 * The paths to look up, absolute, each once: the fixed names under every distinct runtime directory, the `S.*` entries of its
 * `gnupg` directory, and each environment's `SSH_AUTH_SOCK`. A `SSH_AUTH_SOCK` that is not absolute is reported and left out.
 */
function runtimeSocketCandidates(input: LinuxMountRuntimeSockets, skipped: { path: string; reason: string }[], hideClosed: (requested: string, folder: string, what: string) => void): string[] {
  const found = new Set<string>();
  const runtimeDirectories = new Set<string>();
  for (const environment of input.environments) {
    const directory = environment.XDG_RUNTIME_DIR;
    if (directory !== undefined && path.isAbsolute(directory)) runtimeDirectories.add(path.resolve(directory));
  }
  if (runtimeDirectories.size === 0 && input.uid !== undefined) runtimeDirectories.add(`/run/user/${input.uid}`);
  for (const directory of runtimeDirectories) {
    for (const name of LINUX_MOUNT_RUNTIME_SOCKET_NAMES) found.add(path.join(directory, name));
    const gnupg = path.join(directory, LINUX_MOUNT_RUNTIME_GNUPG_DIRECTORY);
    const listed = lookUntilSettled(path.join(gnupg, "S.gpg-agent"), () => readdirSync(gnupg)), entries = (listed.value ?? []).filter((entry) => entry.startsWith("S."));
    if (listed.closed?.own === true) { hideClosed(gnupg, listed.closed.folder, "the gpg agent's directory"); continue; } // else no gnupg directory, or another user's
    if (entries.length === 0) skipped.push({ path: path.join(gnupg, "S.*"), reason: "the runtime socket does not exist on this host (no gnupg/S.* sockets), so nothing is hidden" });
    for (const entry of entries) {
      const candidate = path.join(gnupg, entry);
      if (mayBeLinuxSocket(candidate)) found.add(candidate);
    }
  }
  for (const environment of input.environments) {
    const agent = environment.SSH_AUTH_SOCK;
    if (agent === undefined || agent === "") continue;
    if (path.isAbsolute(agent)) found.add(agent);
    else skipped.push({ path: agent, reason: "SSH_AUTH_SOCK is not an absolute path, so nothing can be hidden" });
  }
  return [...found];
}

/**
 * Run as the last check before the command, by `node` under `setpriv` with no capability (as the command will run): connects to
 * each planned socket in turn, from its directory (`node -e <this> -- <nsock> (<path> <escaped> <device:inode>)…`), and exits 1,
 * naming the path only, when one still answers. Only a connect that is refused or finds nothing (`ECONNREFUSED`, `ENOENT`,
 * `ENOTDIR`, `EACCES`, `ENOTSOCK`: `/dev/null` or an empty tmpfs is there) is hidden; any other error (a socket of another type,
 * a full backlog, no file descriptor left) or no answer in 2 s counts as reachable.
 */
export const LINUX_MOUNT_SOCKET_PROBE_SOURCE = [
  'const net = require("node:net");',
  'const path = require("node:path");',
  "const count = Number(process.argv[1]);",
  "const paths = [];",
  "for (let i = 0; i < count; i += 1) paths.push(process.argv[2 + 3 * i]);",
  // Only these mean nothing answers there; any other error (EMFILE, EPROTOTYPE, EAGAIN …) counts as reachable.
  'const HIDDEN = new Set(["ECONNREFUSED", "ENOENT", "ENOTDIR", "EACCES", "ENOTSOCK"]);',
  "const reached = [];",
  "const finish = () => { for (const p of reached) process.stderr.write(`omega sandbox mount namespace: host socket still reachable: ${p}\\n`); process.exit(reached.length === 0 ? 0 : 1); };",
  // One at a time, from the socket's own directory: a path past sun_path's 108 bytes is not cut short to a name that is not there.
  "const next = (i) => {",
  "  if (i >= paths.length) { finish(); return; }",
  "  const p = paths[i];",
  "  try { process.chdir(path.dirname(p)); } catch (error) { if (!HIDDEN.has(error.code)) reached.push(p); next(i + 1); return; }",
  '  const name = "./" + path.basename(p);',
  "  if (Buffer.byteLength(name) > 100) { reached.push(p); next(i + 1); return; }",
  "  let settled = false;",
  "  const socket = net.connect(name);",
  "  const settle = (reachable) => { if (settled) return; settled = true; socket.destroy(); if (reachable) reached.push(p); next(i + 1); };",
  "  socket.setTimeout(2000, () => settle(true));",
  '  socket.on("connect", () => settle(true));',
  "  socket.on(\"error\", (error) => settle(!HIDDEN.has(error.code)));",
  "};",
  "next(0);"
].join("\n");

/**
 * The script every namespace command starts with: `sh -c <this> sh <mount> <setpriv> <stat> <mountinfo> <ip> <node> <probe>
 * <pidns> <cg> <nPar> <nRo> <nHide> <nSp> <nSock> (<path> <mountinfo-escaped path> <device:inode>)… <command> <args…>`, the read-only
 * paths first, then the hidden directories and files, then the dedicated socket directories (mounted after the read-only binds, so a
 * protected path that is or holds one cannot cover its tmpfs), then the hidden sockets (the <nSp> sockets in a dedicated directory first). Constant text: paths and the command arrive as arguments, never
 * as script text. A mount that fails, a path that is a symlink or another inode now, or a mount that is not read-only afterwards (`is_ro` reads it), exits 125 before the command runs. With no path no mount tool is used.
 * `rdonly` names the path once, so `mount` keeps the flags the kernel refuses to drop (`nosuid`, `noexec` …), and twice only when that fails: an older busybox finds no path with a space. With one path `mount` would look it up in `/etc/fstab` first, hence `LIBMOUNT_FSTAB`.
 *
 * Dedicated socket directories ({@link LinuxMountPlan.socketParents}): each gets an empty read-only tmpfs, after the same symlink and
 * device/inode checks (a directory that is gone, a symlink, or another inode now exits 125), and the sockets in it get no bind. One that a folder on the way does not let this script enter (`barred`: for a sandbox started by root, another user's private `/run/user/<uid>`) is left out: the probe below still tries each socket in it, with the rights and groups of the command. A
 * socket the host unlinks and re-creates there while the command runs stays hidden, since the lookup goes through the tmpfs; a
 * `/dev/null` bind over a socket is only a point-in-time hide (the kernel drops it when the host unlinks the socket).
 *
 * Sockets: `/dev/null` is bound over each one and NOT remounted read-only (a read-only mount does not stop writes to a device, and
 * `/dev/null` keeps nothing); `lstat` must then show `/dev/null`'s character device. When the
 * bind fails, a socket whose parent is one of {@link LINUX_MOUNT_SOCKET_TMPFS_PARENTS} is hidden by an empty read-only tmpfs over
 * that parent; any other is left to the probe. A socket path, or any parent of it, that is a symlink now exits 125; one that is
 * gone, or is no socket any more, is skipped, and one re-created since the plan is covered as found. With a PID namespace (`<pidns>` non-empty) a fresh `/proc` is mounted, so `/proc/<pid>/root` of a host process
 * cannot lead back to the host's mounts. Then {@link LINUX_MOUNT_SOCKET_PROBE_SOURCE} connects to every planned socket, with no
 * capability: one that still answers exits 125.
 *
 * Capabilities: the command is uid 0 of its own user namespace, which owns this mount namespace, so these mounts are not
 * MNT_LOCKED for it; what stops it undoing them is that it holds no capability. The last line execs the command through
 * `setpriv --no-new-privs --inh-caps=-all --bounding-set=-all --`: the bounding and inheritable sets are emptied (and with the
 * inheritable set, the ambient set), so at the `execve` of the command, uid 0 gains permitted = inheritable | bounding = nothing,
 * and its effective and permitted sets hold no CAP_SYS_ADMIN (nor any other capability); no-new-privs stops a set-uid or
 * file-capability program from adding one back. `umount` and `mount -o remount` then fail with EPERM, `unshare -m` cannot make a
 * mount namespace, and a nested user namespace (`unshare -rm`) gets copies of these mounts that are locked to it. A non-empty
 * `<ip>` is brought up as the namespace's loopback by one `setpriv` that holds exactly CAP_NET_ADMIN (inheritable and bounding)
 * for that call; the command (or the bridge) is then exec'd with every capability dropped, behind `--`, so a command word is
 * never read as a `setpriv` option. A non-empty `<cg>` (the namespace was made through `newuidmap`/`newgidmap`, so setgroups is
 * allowed) adds `--clear-groups` to the probe's and the command's `setpriv`: the caller's supplementary groups, which the kernel
 * still checks against host files, are gone.
 */
export const LINUX_MOUNT_SETUP_SCRIPT = [
  'mnt=$1; spv=$2; st=$3; mi=$4; ip=$5; np=$6; pj=$7; pidns=$8; cg=$9; troot=${10}; twant=${11}; nkeep=${12}; shift 12',
  'fail() { echo "omega sandbox mount namespace: $1" >&2; exit 125; }',
  'ident() { "$st" -c "%d:%i" -- "$1" 2>/dev/null; }; rdonly() { LIBMOUNT_FSTAB=/dev/null "$mnt" -o remount,bind,ro -- "$1" 2>/dev/null || "$mnt" -o remount,bind,ro -- "$1" "$1"; }',
  // The last mountinfo line for the mount point decides; its options must hold `ro`.
  'is_ro() { found=; while read -r _ _ _ _ mp opts _; do [ "$mp" = "$1" ] && found=$opts; done < "$mi"; case ",$found," in *,ro,*) return 0;; esac; return 1; }',
  // The plan names real paths: a symlink at the path or at any parent of it now means the tree changed under the plan. `barred`: the nearest folder above the path that can be seen cannot be entered. `cd` asks the kernel; the words of `stat` differ by system, and busybox's `test -x` says yes to uid 0.
  'nolink() { q=$1; while [ -n "$q" ]; do [ -L "$q" ] && return 1; q=${q%/*}; done; return 0; }; barred() { q=${1%/*}; until (cd -- "${q:-/}") 2>/dev/null; do [ -d "${q:-/}" ] && return 0; q=${q%/*}; done; return 1; }',
  'if [ -n "$troot" ]; then "$mnt" --make-rprivate / || fail "cannot make mounts private"; fi',
  'if [ -n "$troot" ]; then',
  '  nolink "$troot" || fail "temp root is, or is under, a symlink now: $troot"',
  '  [ -d "$troot" ] || fail "temp root is gone: $troot"',
  '  [ -z "$twant" ] || [ "$(ident "$troot")" = "$twant" ] || fail "temp root is not the one that was planned: $troot"',
  '  if [ "$nkeep" -gt 0 ]; then',
  '    stage=',
  '    for cand in /mnt /srv /media /opt /var/tmp /dev/shm; do',
  '      case "$troot" in "$cand"|"$cand"/*) continue;; esac',
  '      case "$cand" in "$troot"|"$troot"/*) continue;; esac',
  '      if [ -d "$cand" ] && [ ! -L "$cand" ]; then stage=$cand; break; fi',
  '    done',
  '    [ -n "$stage" ] || fail "no staging directory available for private tmpfs"',
  '    "$mnt" -n -t tmpfs -o nosuid,nodev,mode=1777 tmpfs "$stage" || fail "cannot stage private tmpfs for $troot"',
  '    i=0; while [ "$i" -lt "$nkeep" ]; do kp=$1; kr=$2; kw=$3; shift 3; i=$((i+1))',
  '      nolink "$kp" || fail "kept temp path is, or is under, a symlink now: $kp"',
  '      [ -d "$kp" ] || fail "kept temp path is gone: $kp"',
  '      [ -z "$kw" ] || [ "$(ident "$kp")" = "$kw" ] || fail "kept temp path is not the one that was planned: $kp"',
  '      if [ "$mi" = "/proc/self/mountinfo" ] || [ -w "$stage" ]; then',
  '        mkdir -p -- "$stage/$kr" || fail "cannot prepare kept temp mount point: $kp"',
  '        "$mnt" -n --bind -- "$kp" "$stage/$kr" || fail "cannot bind kept temp path: $kp"',
  '        [ -z "$kw" ] || [ "$(ident "$stage/$kr")" = "$kw" ] || fail "kept temp path changed under the bind: $kp"',
  '      else',
  '        "$mnt" -n --bind -- "$kp" "$stage/$kr" || fail "cannot bind kept temp path: $kp"',
  '      fi',
  '    done',
  '    "$mnt" -n --move "$stage" "$troot" || fail "cannot move private tmpfs onto $troot"',
  '    cwd=$(pwd -P 2>/dev/null || true); if [ -n "$cwd" ] && [ -d "$cwd" ]; then cd -- "$cwd" || fail "cannot re-enter working directory after tmpfs mount"; unset OLDPWD; fi',
  '  else',
  '    "$mnt" -n -t tmpfs -o nosuid,nodev,mode=1777 tmpfs "$troot" || fail "cannot mount private tmpfs on $troot"',
  '  fi',
  'fi',
  // The folders above the hidden paths, each bound onto itself and still writable, so that they stay in place. The working directory is entered again through these mounts.
  'nheld=$1; shift; if [ "$nheld" -gt 0 ] && [ -z "$troot" ]; then "$mnt" --make-rprivate / || fail "cannot make mounts private"; fi',
  'i=0; while [ "$i" -lt "$nheld" ]; do p=$1; want=$2; shift 2; i=$((i+1)); [ -d "$p" ] || continue',
  '  nolink "$p" || fail "a folder above a hidden path is, or is under, a symlink now: $p"',
  '  [ -z "$want" ] || [ "$(ident "$p")" = "$want" ] || fail "a folder above a hidden path is not the one that was planned: $p"',
  '  "$mnt" --rbind -- "$p" "$p" || fail "cannot hold $p in place"',
  'done; if [ "$nheld" -gt 0 ]; then { cwd=$(pwd -P) && cd -- "$cwd"; } || fail "cannot enter the working directory again"; unset OLDPWD; fi',
  'npar=$1; nro=$2; nhide=$3; nsp=$4; nsock=$5; shift 5',
  'if [ -z "$troot" ] && { [ "$npar" -gt 0 ] || [ "$nro" -gt 0 ] || [ "$nhide" -gt 0 ] || [ "$nsock" -gt 0 ]; }; then "$mnt" --make-rprivate / || fail "cannot make mounts private"; fi',
  'i=0; while [ "$i" -lt "$nro" ]; do p=$1; e=$2; want=$3; shift 3; i=$((i+1))',
  '  [ -L "$p" ] && fail "protected path is a symlink now: $p"',
  '  [ -e "$p" ] || continue',
  '  before=$(ident "$p"); [ -n "$before" ] || fail "cannot stat $p"',
  '  [ -n "$want" ] || want=$before',
  '  [ "$before" = "$want" ] || fail "protected path is not the one that was planned: $p"',
  '  "$mnt" --bind -- "$p" "$p" || fail "cannot bind $p"',
  '  rdonly "$p" || fail "cannot make $p read-only"',
  '  [ "$(ident "$p")" = "$want" ] || fail "protected path changed under the bind: $p"',
  '  is_ro "$e" || fail "$p is not read-only after the remount"',
  "done",
  'i=0; while [ "$i" -lt "$nhide" ]; do p=$1; e=$2; want=$3; shift 3; i=$((i+1))',
  '  [ -L "$p" ] && fail "credential store is a symlink now: $p"',
  '  if [ -d "$p" ]; then',
  '    [ -z "$want" ] || [ "$(ident "$p")" = "$want" ] || fail "credential store is not the one that was planned: $p"',
  '    "$mnt" -t tmpfs -o ro,nosuid,nodev,noexec,mode=0555,size=4k tmpfs "$p" || fail "cannot hide $p"',
  '    is_ro "$e" || fail "$p is not hidden read-only"',
  '  elif [ -e "$p" ]; then',
  '    [ -z "$want" ] || [ "$(ident "$p")" = "$want" ] || fail "hidden path is not the one that was planned: $p"',
  '    "$mnt" --bind -- /dev/null "$p" || fail "cannot hide $p"',
  '    rdonly "$p" || fail "cannot hide $p"',
  '    is_ro "$e" || fail "$p is not hidden read-only"',
  // Below a closed folder of the caller's own, which should have been planned as a whole.
  '  elif barred "$p" && [ -O "$q" ]; then fail "the folder $q is closed, so what is below it cannot be hidden; open it again with chmod u+rwx"',
  "  fi",
  "done",
  // After the read-only binds (a non-recursive bind of a parent would cover it, and a protected path that is this directory must be
  // checked before it), a dedicated socket directory: an empty read-only tmpfs over it, so a socket the host re-creates in it is looked up through the tmpfs.
  'i=0; while [ "$i" -lt "$npar" ]; do p=$1; e=$2; want=$3; shift 3; i=$((i+1))',
  '  nolink "$p" || fail "socket directory is, or is under, a symlink now: $p"',
  '  [ -d "$p" ] || { barred "$p" && continue; fail "socket directory is gone: $p"; }',
  '  [ -z "$want" ] || [ "$(ident "$p")" = "$want" ] || fail "socket directory is not the one that was planned: $p"',
  '  "$mnt" -t tmpfs -o ro,nosuid,nodev,noexec,mode=0555,size=4k tmpfs "$p" || fail "cannot hide $p"',
  '  is_ro "$e" || fail "$p is not hidden read-only"',
  "done",
  // Sockets are walked without shifting: the probe below gets the same list.
  'n3=$((nsock * 3)); nul=; if [ "$nsock" -gt 0 ]; then nul=$("$st" -L -c "%F %t:%T" -- /dev/null) || fail "cannot stat /dev/null"; fi',
  'k=0; j=0; for a in "$@"; do [ "$k" -lt "$n3" ] || break; k=$((k+1))',
  '  case $((k % 3)) in 1) p=$a; continue;; 2) continue;; esac; want=$a; j=$((j+1))',
  '  nolink "$p" || fail "host socket path is, or is under, a symlink now: $p"',
  // The first <nsp> sockets sit in a directory the tmpfs above covers: no bind (the probe below still connects to each).
  '  [ "$j" -le "$nsp" ] && continue',
  // Gone, or no socket any more: nothing to hide. A socket that was re-created since the plan (another inode) is still covered: it
  // sits at the planned real path with no symlink on the way, and refusing it would let any user who owns a socket here stop every command.
  '  [ -S "$p" ] || continue',
  '  if "$mnt" --bind -- /dev/null "$p"; then',
  '    [ "$("$st" -c "%F %t:%T" -- "$p" 2>/dev/null)" = "$nul" ] || fail "host socket is not /dev/null after the bind: $p"',
  "  else",
  '    par=${p%/*}',
  `    case "$par" in ${LINUX_MOUNT_SOCKET_TMPFS_PARENTS.join("|")}) "$mnt" -t tmpfs -o ro,nosuid,nodev,noexec,mode=0555,size=4k tmpfs "$par" && { is_ro "$par" || fail "$par is not hidden read-only"; };; esac`,
  "  fi",
  "done",
  'if [ -n "$pidns" ]; then "$mnt" -t proc -o nosuid,nodev,noexec proc /proc || fail "cannot mount a fresh /proc for the PID namespace"; fi',
  // With the id-map helpers (`<cg>` non-empty) setgroups is allowed in this namespace: the probe and the command run with no supplementary group.
  'if [ "$nsock" -gt 0 ]; then if [ -n "$cg" ]; then "$spv" --clear-groups --no-new-privs --inh-caps=-all --bounding-set=-all -- "$np" -e "$pj" -- "$nsock" "$@"; else "$spv" --no-new-privs --inh-caps=-all --bounding-set=-all -- "$np" -e "$pj" -- "$nsock" "$@"; fi || fail "a host socket is still reachable after the hides"; fi',
  'shift "$n3"',
  'if [ -n "$ip" ]; then "$spv" --no-new-privs --inh-caps=-all,+net_admin --bounding-set=-all,+net_admin -- "$ip" link set lo up || fail "cannot bring the loopback up"; fi',
  'if [ -n "$cg" ]; then exec "$spv" --clear-groups --no-new-privs --inh-caps=-all --bounding-set=-all -- "$@"; fi',
  'exec "$spv" --no-new-privs --inh-caps=-all --bounding-set=-all -- "$@"'
].join("\n");

/** The variable that carries the command's own environment to the step that runs after every capability is dropped. */
export const LINUX_COMMAND_ENV_NAME = "OMEGA_SANDBOX_COMMAND_ENV";
/**
 * The whole environment the capability-holding wrapper steps (`unshare`, `sh`, `mount`, `setpriv`, `ip`, and under `egress` the
 * bridge) start with, besides {@link LINUX_COMMAND_ENV_NAME}: a PATH of fixed system directories and `LANG=C`. Kept because util-linux
 * programs and `sh` look their helpers up through PATH and read LANG for messages; nothing else, so no variable the caller sets (a loader
 * or interpreter option such as `LD_PRELOAD` or `NODE_OPTIONS`, `BASH_ENV`, `IFS`, a locale or timezone path) can make a program that
 * holds a capability run code or read a file of the caller's choosing.
 */
export const LINUX_WRAPPER_FIXED_ENVIRONMENT: Readonly<Record<"PATH" | "LANG", string>> = Object.freeze({ PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" });
/** The most bytes of the command's environment that fit in {@link LINUX_COMMAND_ENV_NAME} (one environment string is limited to 128 KiB by the kernel). */
export const LINUX_COMMAND_ENV_MAX_BYTES = 96 * 1024;
/**
 * The constant script that is the last step before the command: a `sh`, started by `setpriv` with no capabilities and no-new-privs,
 * restores the command's environment exactly (quoted data evaluated as `export NAME='value'` lines, names already checked), forgets
 * the carrier variable and the fixed `PATH`, `LANG` and `PWD` it added, and execs the command. The values never appear in an argument.
 */
export const LINUX_COMMAND_ENV_RESTORE_SCRIPT = `unset PATH LANG PWD; eval "$${LINUX_COMMAND_ENV_NAME}"; unset ${LINUX_COMMAND_ENV_NAME}; exec "$@"`;

/**
 * The environment a Linux wrapper starts with for a command whose own environment is `commandEnvironment`: the fixed minimal one,
 * plus {@link LINUX_COMMAND_ENV_NAME} holding every variable of the command's as `export` lines for {@link LINUX_COMMAND_ENV_RESTORE_SCRIPT}.
 * Throws a fixed message, naming no value, for a variable name a shell cannot hold or an environment that does not fit.
 */
export function linuxWrapperEnvironment(commandEnvironment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const lines: string[] = [];
  for (const [name, value] of Object.entries(commandEnvironment)) {
    if (value === undefined || name === LINUX_COMMAND_ENV_NAME) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) throw new Error("Sandbox command is refused: an environment variable name is not a valid shell name, so it cannot be passed through the Linux confinement wrapper.");
    lines.push(`export ${name}='${value.replace(/'/gu, "'\\''")}'`);
  }
  const block = lines.join("\n");
  if (Buffer.byteLength(block) > LINUX_COMMAND_ENV_MAX_BYTES) throw new Error("Sandbox command is refused: the command's environment variables are too large to pass through the Linux confinement wrapper.");
  return { ...LINUX_WRAPPER_FIXED_ENVIRONMENT, ...(lines.length === 0 ? {} : { [LINUX_COMMAND_ENV_NAME]: block }) };
}

/** The mount point as `/proc/self/mountinfo` writes it: backslash, space, tab and newline are octal escapes. */
export function mountinfoEscape(mountPoint: string): string {
  return mountPoint.replace(/[\\ \t\n]/gu, (character) => `\\${character.charCodeAt(0).toString(8).padStart(3, "0")}`);
}

/** The tools a mount-namespace command needs, at fixed absolute paths. */
export interface LinuxMountTools {
  readonly mount: string;
  readonly setpriv: string;
  readonly shell: string;
  /** `stat` (coreutils), for the device/inode checks; unused when there is no path to mount. */
  readonly stat?: string;
  readonly unshare?: string;
}

export type LinuxMountProbe =
  | ({ readonly ok: true } & Required<LinuxMountTools>)
  | { readonly ok: false; readonly reason: string };

const CANDIDATES = {
  unshare: ["/usr/bin/unshare", "/bin/unshare"],
  mount: ["/usr/bin/mount", "/bin/mount"],
  setpriv: ["/usr/bin/setpriv", "/bin/setpriv"],
  shell: ["/bin/sh", "/usr/bin/sh"],
  stat: ["/usr/bin/stat", "/bin/stat"],
  id: ["/usr/bin/id", "/bin/id"]
} as const;
let cached: LinuxMountProbe | undefined;

function firstExecutable(candidates: readonly string[]): string | undefined {
  return candidates.find((candidate) => {
    try { accessSync(candidate, fsConstants.X_OK); return true; } catch { return false; }
  });
}

/**
 * Makes a real user + mount namespace once per process, with one read-only bind and the capability drop the
 * command would get, and remembers the answer. Never throws; a failure carries the reason a report can print.
 */
export function probeLinuxMountConfinement(): LinuxMountProbe {
  if (cached !== undefined) return cached;
  if (process.platform !== "linux") return (cached = { ok: false, reason: `Linux mount namespaces do not exist on platform "${process.platform}"` });
  const found = {
    unshare: firstExecutable(CANDIDATES.unshare), mount: firstExecutable(CANDIDATES.mount),
    setpriv: firstExecutable(CANDIDATES.setpriv), shell: firstExecutable(CANDIDATES.shell), stat: firstExecutable(CANDIDATES.stat)
  };
  const missing = (Object.keys(found) as (keyof typeof found)[]).filter((name) => found[name] === undefined);
  if (missing.length > 0) {
    return (cached = { ok: false, reason: `missing ${missing.join(", ")} (util-linux ${missing.join(", ")} at ${missing.map((name) => CANDIDATES[name][0]).join(", ")})` });
  }
  const tools = { ...found } as Required<LinuxMountTools>;
  const sandboxMountProbeCurrentNode = process.execPath;
  const probePath = path.dirname(sandboxMountProbeCurrentNode);
  const wrapped = linuxMountCommand(undefined, { readOnly: [probePath], hidden: [], skipped: [] }, tools, "/bin/true", [], { unshare: tools.unshare });
  const result = spawnSync(wrapped.command, [...wrapped.args], { encoding: "utf8", timeout: 5_000, env: { PATH: "/usr/bin:/bin" } });
  if (result.status === 0) return (cached = { ok: true, ...tools });
  const said = `${result.stderr ?? ""}`.trim() || (result.error?.message ?? `exit ${String(result.status)}`);
  const restriction = readSysctl("/proc/sys/kernel/apparmor_restrict_unprivileged_userns");
  return (cached = {
    ok: false,
    reason: `a user and mount namespace could not be made (${said})` +
      (restriction === "1" ? "; this host sets kernel.apparmor_restrict_unprivileged_userns=1, which restricts unprivileged user namespaces" : "")
  });
}

function readSysctl(file: string): string | undefined {
  const result = spawnSync("/bin/cat", [file], { encoding: "utf8", timeout: 2_000 });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

/** Test seam: the probe a sandbox uses after this call (`undefined` restores the real one). */
export function setLinuxMountProbeForTests(probe: LinuxMountProbe | undefined): void {
  cached = probe;
}

/** What {@link linuxGroupHelpersPresent} reads: the helpers found, whether `unshare` has `--map-auto`, and the subordinate-id files. */
export interface LinuxGroupHelpersInput {
  readonly user?: string;
  readonly uid: number;
  readonly newuidmap: boolean;
  readonly newgidmap: boolean;
  readonly mapAuto: boolean;
  /** The text of `/etc/subuid` and `/etc/subgid`; `undefined` when unreadable. */
  readonly subuid?: string | undefined;
  readonly subgid?: string | undefined;
}

/**
 * The setuid helpers exist: `newuidmap` and `newgidmap` are on the wrapper's PATH, `unshare` has `--map-auto`, and `/etc/subuid` and
 * `/etc/subgid` each have an entry (with a non-zero count) for the user, by name or by uid.
 */
export function linuxGroupHelpersPresent(input: LinuxGroupHelpersInput): boolean {
  if (!input.newuidmap || !input.newgidmap || !input.mapAuto) return false;
  const names = new Set([String(input.uid), ...(input.user === undefined || input.user === "" ? [] : [input.user])]);
  const hasEntry = (text: string | undefined): boolean => text !== undefined && text.split("\n").some((line) => {
    const [name, start, count] = line.trim().split(":");
    return name !== undefined && names.has(name) && /^\d+$/u.test(start ?? "") && /^\d+$/u.test(count ?? "") && Number(count) > 0;
  });
  return hasEntry(input.subuid) && hasEntry(input.subgid);
}

let groupProbe: LinuxGroupIsolationProbe | undefined;

/**
 * Whether the helpers trial really cleared the groups: it exited 0 AND `id -G` inside printed only the mapped primary (`0` under
 * `--map-root-user`). An exit status alone proves the mapping ran, not that the groups are gone: a host that denies or ignores
 * setgroups would otherwise run commands "isolated" with their groups still attached.
 */
export function linuxGroupTrialCleared(result: { readonly status: number | null; readonly stdout?: string | null }): boolean {
  if (result.status !== 0) return false;
  const groups = `${result.stdout ?? ""}`.trim().split(/\s+/u).filter((entry) => entry !== "");
  return groups.length === 1 && groups[0] === "0";
}

/**
 * The caller's uid and groups, and whether the id-map helpers are usable: {@link linuxGroupHelpersPresent}, and then a namespace made
 * through them (`unshare --user --map-auto --map-root-user`) in which, after `setpriv --clear-groups`, `id -G` shows only the mapped
 * primary ({@link linuxGroupTrialCleared}). Anything else falls back to the paths without helpers. Once per process; never throws.
 */
export function probeLinuxGroupIsolation(): LinuxGroupIsolationProbe {
  if (groupProbe !== undefined) return groupProbe;
  const uid = process.getuid?.() ?? -1;
  const gids = [...new Set([process.getgid?.(), process.getegid?.(), ...(process.getgroups?.() ?? [])].filter((gid): gid is number => gid !== undefined))];
  let helpers = false;
  if (process.platform === "linux") {
    const onPath = (name: string): boolean => firstExecutable(LINUX_WRAPPER_FIXED_ENVIRONMENT.PATH.split(":").map((directory) => path.join(directory, name))) !== undefined;
    const read = (file: string): string | undefined => { try { return readFileSync(file, "utf8"); } catch { return undefined; } };
    const unshare = firstExecutable(CANDIDATES.unshare), setpriv = firstExecutable(CANDIDATES.setpriv), id = firstExecutable(CANDIDATES.id);
    const help = unshare === undefined ? undefined : spawnSync(unshare, ["--help"], { encoding: "utf8", timeout: 2_000, env: { ...LINUX_WRAPPER_FIXED_ENVIRONMENT } });
    let user: string | undefined;
    try { user = userInfo().username; } catch { /* no passwd entry: the uid alone is matched */ }
    if (unshare !== undefined && setpriv !== undefined && id !== undefined && linuxGroupHelpersPresent({
      ...(user === undefined ? {} : { user }), uid, newuidmap: onPath("newuidmap"), newgidmap: onPath("newgidmap"),
      mapAuto: `${help?.stdout ?? ""}`.includes("--map-auto"), subuid: read("/etc/subuid"), subgid: read("/etc/subgid")
    })) {
      const tried = spawnSync(unshare, ["--user", "--map-auto", "--map-root-user", "--", setpriv, "--clear-groups", "--", id, "-G"], { encoding: "utf8", timeout: 5_000, env: { ...LINUX_WRAPPER_FIXED_ENVIRONMENT } });
      helpers = linuxGroupTrialCleared(tried);
    }
  }
  return (groupProbe = { helpers, gids, uid });
}

/** Test seam: the group probe a sandbox uses after this call (`undefined` restores the real one). */
export function setLinuxGroupIsolationProbeForTests(probe: LinuxGroupIsolationProbe | undefined): void {
  groupProbe = probe;
}

/** Why the watchdog killed a command: a watched hidden socket was created, moved in or changed, or a watch stopped holding. */
export type LinuxMountWatchdogTrip = "hidden-socket-recreated" | "socket-watch-failed";
/** A directory event as `fs.watch` reports it on Linux: `rename` or `change`, and the entry's name (`null` when the kernel gave none). */
export type LinuxMountSocketWatchListener = (event: string, filename: string | null) => void;
/** Opens one watch on `directory`; `onError` is called when it fails after it was set up. Throws when it cannot be set up. */
export type LinuxMountSocketWatcherFactory = (
  directory: string,
  listener: LinuxMountSocketWatchListener,
  onError: (error: unknown) => void
) => { close(): void };

/**
 * `fs.watch` on Linux is one inotify watch on the directory with IN_ATTRIB, IN_CREATE, IN_MODIFY, IN_DELETE, IN_DELETE_SELF,
 * IN_MOVE_SELF, IN_MOVED_FROM and IN_MOVED_TO (libuv): it reports IN_ATTRIB and IN_MODIFY as `change` and the others as `rename`,
 * each with the entry's name.
 */
const defaultSocketWatcherFactory: LinuxMountSocketWatcherFactory = (directory, listener, onError) => {
  const watcher = watch(directory, { persistent: false, encoding: "utf8" }, (event, filename) => listener(event, filename ?? null));
  watcher.on("error", onError);
  return { close: () => watcher.close() };
};
let socketWatcherFactory: LinuxMountSocketWatcherFactory = defaultSocketWatcherFactory;

/** Test seam (a test import only; no variable, flag or setting reaches it): the watcher factory the watchdog uses. `undefined` restores `fs.watch`. */
export function setLinuxMountSocketWatcherFactoryForTests(factory: LinuxMountSocketWatcherFactory | undefined): void {
  socketWatcherFactory = factory ?? defaultSocketWatcherFactory;
}

/** The fixed refusal when a watch the watchdog needs cannot be set up. Names no gid, group or path. */
export const LINUX_MOUNT_SOCKET_WATCH_REFUSAL =
  "Sandbox command is refused: the host could not watch for a re-created host socket that this user's groups can reach, so the command would not be stopped if one appeared.";

/** A running watchdog: `tripped` once it fired; `onTrip` listeners are called once (at once when it already fired); `close` ends every watch. */
export interface LinuxMountSocketWatchdog {
  readonly tripped: LinuxMountWatchdogTrip | undefined;
  onTrip(listener: (reason: LinuxMountWatchdogTrip) => void): void;
  close(): void;
}

/**
 * Watches the parent directory of each socket (the plan's `groupExposedSockets`) for the life of a command. Any event naming one of
 * the sockets trips it with `hidden-socket-recreated`: `change` (IN_ATTRIB, IN_MODIFY) and `rename` (IN_CREATE, IN_MOVED_TO, and
 * IN_DELETE, IN_MOVED_FROM, which `fs.watch` does not tell apart from them; an unlink drops a bind over the socket anyway). An event
 * for any other name does nothing.
 * The directory being another inode or gone at an event (IN_DELETE_SELF, IN_MOVE_SELF), an event with no name, or a watch error trips
 * it with `socket-watch-failed`. A watch that cannot be set up closes the others and throws {@link LINUX_MOUNT_SOCKET_WATCH_REFUSAL}.
 */
export function watchLinuxMountExposedSockets(sockets: readonly string[]): LinuxMountSocketWatchdog {
  const byDirectory = new Map<string, Set<string>>();
  for (const socket of sockets) {
    const directory = path.dirname(socket);
    const names = byDirectory.get(directory) ?? new Set<string>();
    names.add(path.basename(socket));
    byDirectory.set(directory, names);
  }
  const watchers: { close(): void }[] = [];
  const listeners: ((reason: LinuxMountWatchdogTrip) => void)[] = [];
  let tripped: LinuxMountWatchdogTrip | undefined;
  let closed = false;
  const trip = (reason: LinuxMountWatchdogTrip): void => {
    if (closed || tripped !== undefined) return;
    tripped = reason;
    for (const listener of listeners.splice(0)) listener(reason);
  };
  const closeAll = (): void => {
    for (const watcher of watchers.splice(0)) {
      try { watcher.close(); } catch { /* already closed */ }
    }
  };
  try {
    for (const [directory, names] of byDirectory) {
      const identity = identityOf(directory);
      if (identity === undefined) throw new Error("socket directory is gone");
      watchers.push(socketWatcherFactory(directory, (event, filename) => {
        if (identityOf(directory) !== identity || filename === null) { trip("socket-watch-failed"); return; }
        // Any event on the name: `rename` cannot tell a create from an unlink (and an unlink already drops a bind over the socket),
        // and checking the name now would miss a socket made and removed again before this callback ran.
        if (names.has(filename)) trip("hidden-socket-recreated");
      }, () => trip("socket-watch-failed")));
    }
  } catch {
    closeAll();
    throw new Error(LINUX_MOUNT_SOCKET_WATCH_REFUSAL);
  }
  return {
    get tripped() { return tripped; },
    onTrip(listener) {
      if (tripped !== undefined) listener(tripped);
      else if (!closed) listeners.push(listener);
    },
    close() {
      closed = true;
      listeners.length = 0;
      closeAll();
    }
  };
}

/** `unshare`'s PID namespace flags: the command is the namespace's first process, and `unshare` dying kills it. */
const LINUX_PID_NAMESPACE_FLAGS = ["--pid", "--fork", "--kill-child"] as const;

/**
 * The command that runs `command args` in its namespaces. With a network namespace's `unshare` (`none`, `egress`) its flags are
 * kept (`--net`, `--pid` …) and `--map-current-user` becomes `--map-root-user`, which a mount (and the loopback) needs; without
 * one the command gets its own user and mount namespaces. A plan with nothing to bind or hide makes no mount namespace (a Linux
 * `egress` command with shell confinement off). `loopbackIp` is the `ip` that brings the namespace's loopback up under exactly
 * CAP_NET_ADMIN, once, before everything is dropped (see {@link LINUX_MOUNT_SETUP_SCRIPT}). `mountinfo` is a test seam for the
 * file the read-only check reads.
 */
export function linuxMountCommand(
  network: { readonly executable: string; readonly args: readonly string[] } | undefined,
  plan: LinuxMountPlan,
  tools: LinuxMountTools,
  command: string,
  args: readonly string[],
  options: { readonly unshare?: string; readonly loopbackIp?: string; readonly mountinfo?: string }
): { readonly command: string; readonly args: readonly string[] } {
  const executable = network?.executable ?? options.unshare ?? tools.unshare ?? "/usr/bin/unshare";
  const flags = (network?.args ?? ["--user", "--map-root-user", "--"]).filter((flag) => flag !== "--" && flag !== "--map-current-user" && flag !== "--map-root-user" && flag !== "--user" && flag !== "--map-auto");
  const tmpIso = plan.tmpIsolation;
  const mounts = plan.readOnly.length > 0 || plan.hidden.length > 0 || tmpIso !== undefined;
  // Through newuidmap/newgidmap the namespace keeps setgroups allowed, so `setpriv --clear-groups` can drop the caller's groups.
  const helpers = plan.groupIsolation === "helpers";
  const parents = plan.socketParents ?? [];
  // A mount namespace always comes with a PID namespace whose first process is the command: when it returns, the kernel kills
  // whatever it started, and the fresh `/proc` the script mounts shows only this namespace's processes.
  if (mounts) for (const flag of LINUX_PID_NAMESPACE_FLAGS) if (!flags.includes(flag)) flags.push(flag);
  const planned = new Set(plan.sockets ?? []);
  const underTmpfs = (target: string): boolean => plan.socketMechanisms?.[target] === "tmpfs-parent" && parents.includes(path.dirname(target));
  const found = plan.hidden.filter((target) => planned.has(target) || isSocket(target));
  // The sockets a dedicated directory's tmpfs covers come first: the script binds nothing over the first <nsp>.
  const sockets = [...found.filter(underTmpfs), ...found.filter((target) => !underTmpfs(target))];
  const nsp = found.filter(underTmpfs).length;
  const others = plan.hidden.filter((target) => !found.includes(target));
  const entry = (target: string): string[] => [target, mountinfoEscape(target), plan.identities?.[target] ?? ""];
  const keepEntries = tmpIso === undefined
    ? []
    : tmpIso.keep.flatMap((kp) => [kp, path.relative(tmpIso.root, kp), plan.identities?.[kp] ?? ""]);
  const sandboxSocketProbeCurrentNode = process.execPath;
  return {
    command: executable,
    args: [
      "--user", ...(helpers ? ["--map-auto"] : []), "--map-root-user", ...flags, ...(mounts ? ["--mount"] : []), "--",
      tools.shell, "-c", LINUX_MOUNT_SETUP_SCRIPT, "sh",
      tools.mount, tools.setpriv, tools.stat ?? "", options.mountinfo ?? "/proc/self/mountinfo", options.loopbackIp ?? "",
      // The socket probe is always this process's own Node with the constant probe source (`-e`, fixed by the script).
      sandboxSocketProbeCurrentNode, LINUX_MOUNT_SOCKET_PROBE_SOURCE, mounts ? "1" : "", helpers ? "1" : "",
      tmpIso?.root ?? "", tmpIso !== undefined ? (plan.identities?.[tmpIso.root] ?? "") : "", String(tmpIso?.keep.length ?? 0),
      ...keepEntries, String(plan.heldFolders?.length ?? 0), ...(plan.heldFolders ?? []).flatMap((folder) => [folder, plan.identities?.[folder] ?? ""]),
      String(mounts ? parents.length : 0), String(plan.readOnly.length), String(others.length), String(mounts ? nsp : 0), String(sockets.length),
      ...plan.readOnly.flatMap(entry), ...others.flatMap(entry), ...(mounts ? parents.flatMap(entry) : []), ...sockets.flatMap(entry),
      command, ...args
    ]
  };
}

/** Abstract socket names that belong to a container runtime: reaching one is reaching the runtime (root-equivalent). */
export const LINUX_ABSTRACT_RUNTIME_SOCKET_PATTERN = /docker|containerd|podman|buildkit|crio/iu;
/** The fixed refusal for a network "full" command under mount confinement when a container runtime is in the host's abstract namespace. Names no socket. */
export const LINUX_ABSTRACT_RUNTIME_REFUSAL =
  'Sandbox command is refused: a container runtime listens on an abstract Unix socket in the host network namespace, which a command with network "full" shares and mount confinement cannot hide. Use network "none" or "egress".';
const PROC_NET_UNIX = "/proc/net/unix";
let procNetUnixPath = PROC_NET_UNIX;

/** Test seam: the file read in place of `/proc/net/unix` (`undefined` restores it). */
export function setLinuxProcNetUnixPathForTests(file: string | undefined): void {
  procNetUnixPath = file ?? PROC_NET_UNIX;
  clearSocketCensusCache();
}

/** The abstract names (`@…`) in a `/proc/net/unix` text, each once, in order. Names only: nothing else of the table is kept. */
export function linuxAbstractSocketNames(text: string): string[] {
  const names = new Set<string>();
  for (const line of text.split("\n")) {
    const match = /^\s*\S+:\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+ (.+)$/u.exec(line);
    if (match !== null && match[1]!.startsWith("@")) names.add(match[1]!);
  }
  return [...names];
}

/**
 * The startup check for a network "full" command under mount confinement: {@link LINUX_ABSTRACT_RUNTIME_REFUSAL} when an
 * abstract name in `text` (a `/proc/net/unix` table) matches {@link LINUX_ABSTRACT_RUNTIME_SOCKET_PATTERN}, else `undefined`. The
 * systemd, logind, networkd, multipathd and iscsiadm names are not refused: those daemons see the caller's own uid
 * (`SO_PEERCRED`), not root.
 */
export function linuxAbstractRuntimeSocketRefusal(text: string): string | undefined {
  return linuxAbstractSocketNames(text).some((name) => LINUX_ABSTRACT_RUNTIME_SOCKET_PATTERN.test(name)) ? LINUX_ABSTRACT_RUNTIME_REFUSAL : undefined;
}

/** {@link linuxAbstractRuntimeSocketRefusal} for this host's network namespace. An unreadable table refuses too (fail closed). */
export function hostLinuxAbstractRuntimeSocketRefusal(): string | undefined {
  let text: string;
  try {
    text = readFileSync(procNetUnixPath, "utf8");
  } catch {
    return 'Sandbox command is refused: the host\'s Unix socket table cannot be read, so a container runtime\'s abstract socket cannot be ruled out for network "full". Use network "none" or "egress".';
  }
  return linuxAbstractRuntimeSocketRefusal(text);
}

/**
 * Whether the mount namespace is on for a policy. ON when `confineShell` is unset and a protected or read-only path is set, and
 * for an explicit `"auto"` or `"required"` (the credential stores and host sockets); OFF only for the exact string `"off"`. Any
 * other value is not a kill switch: it stays ON (`unrecognised`, so one value-free line is logged). This is not `defaultOnSwitch`,
 * which treats an unknown value as off: a protection that a misspelt value would silently disable is worse than one that stays on.
 */
export function linuxMountGate(confineShell: unknown, hasProtectedPaths: boolean): { readonly active: boolean; readonly unrecognised: boolean } {
  if (confineShell === "off") return { active: false, unrecognised: false };
  if (confineShell === "auto" || confineShell === "required") return { active: true, unrecognised: false };
  if (confineShell === undefined) return { active: hasProtectedPaths, unrecognised: false };
  return { active: true, unrecognised: true };
}

let warnedUnrecognisedGate = false;
/** One line per process for an unrecognised `confineShell`; it names the setting and never its value. */
export function warnUnrecognisedLinuxMountGate(): void {
  if (warnedUnrecognisedGate) return;
  warnedUnrecognisedGate = true;
  process.emitWarning(
    'Omega sandbox: policy.confineShell holds a value other than "off", "auto" or "required"; the Linux mount confinement stays on (only the exact value "off" turns it off).',
    { code: "OMEGA_SANDBOX_CONFINE_SHELL_UNRECOGNISED" }
  );
}

/** Test seam: let the next unrecognised value log again. */
export function resetLinuxMountGateWarningForTests(): void {
  warnedUnrecognisedGate = false;
}

/** Why the census is incomplete, as `skipped` says it: it stopped at its limit, or it met a directory it cannot list and cannot rule out. */
const SOCKET_CENSUS_LIMIT_REASON =
  `the socket census stopped after ${LINUX_MOUNT_SOCKET_CENSUS_MAX_ENTRIES} entries, so a socket beyond them is not hidden`;
const SOCKET_CENSUS_BLOCKING_DIR_REASON =
  "the directory cannot be listed by this user, and a command could still reach a socket in it";

/** {@link LINUX_MOUNT_SOCKET_CENSUS_INCOMPLETE_REFUSAL} with the directory that stopped the census, and why. */
export function linuxSocketCensusRefusal(skipped: readonly { readonly path: string; readonly reason: string }[]): string {
  const cause = skipped.find(({ reason }) => reason === SOCKET_CENSUS_BLOCKING_DIR_REASON || reason === SOCKET_CENSUS_LIMIT_REASON);
  if (cause === undefined) return LINUX_MOUNT_SOCKET_CENSUS_INCOMPLETE_REFUSAL;
  // Anyone on the host can name a directory in /tmp, and this text reaches a terminal and a model, where somebody may copy
  // the name into a shell: one line, bounded, and nothing that a shell runs or expands inside double quotes.
  const name = cause.path.replace(/[\p{C}\p{Zl}\p{Zp}$`\\"]/gu, "?").slice(0, 300);
  const changed = name === cause.path ? "" : " (not the exact name: cut at 300 characters, or ? stands for a character left out)";
  // Both crash report scrubbers (core's oss-telemetry/scrub.ts, the CLI's telemetry/crash-scrub.ts) cut from " Cause: " on.
  return `${LINUX_MOUNT_SOCKET_CENSUS_INCOMPLETE_REFUSAL} Cause: "${name}"${changed}: ${cause.reason}.`;
}

let socketCensusTmpPrefixForTests: string | undefined;
/** Test seam: of the directories in `/tmp`, search only those whose name starts with `prefix`, so that a test does not depend on what other programs keep there (`undefined` searches all). */
export function setLinuxSocketCensusTmpPrefixForTests(prefix: string | undefined): void {
  socketCensusTmpPrefixForTests = prefix;
  clearSocketCensusCache();
}
function leftOutForTests(realRoot: string, name: string): boolean {
  return socketCensusTmpPrefixForTests !== undefined && realRoot === "/tmp" && !name.startsWith(socketCensusTmpPrefixForTests);
}
