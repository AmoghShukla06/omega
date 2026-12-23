/** What the container runtime lookup trusts, and the variables that steer Podman. Internal: no package index exports it. */
import { lstatSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";
import type { ContainerRuntimeAnswer } from "./container-runtime-answer.js";

/** The names Podman 3.4 to 5.6 reads, from its source. `_CONTAINERS_*` are the ones it sets for its own child processes. */
const PODMAN_NAMES = [
  "CONTAINER_(?:HOST|CONNECTION|SSHKEY|PASSPHRASE|PROXY)",
  "CONTAINERS_(?:CONF|STORAGE_CONF|REGISTRIES_CONF|POLICY_JSON)(?:_OVERRIDE)?",
  "CONTAINERS_(?:SSH_CONF|HELPER_BINARY_DIR|MACHINE_PROVIDER)",
  "_CONTAINERS_\\w*",
  "PODMAN_(?:BINARY|CONNECTIONS_CONF|COMPOSE_PROVIDER|SOCKET|SQLITE_BUSY_TIMEOUT|SYSTEMD_UNIT|USERNS)",
  "STORAGE_(?:DRIVER|OPTS)",
  "REGISTRIES_CONFIG_PATH|REGISTRY_AUTH_FILE",
  "XDG_(?:RUNTIME_DIR|(?:CONFIG|DATA|CACHE)_HOME)",
];

/**
 * Variables that choose Podman's engine, storage, configuration, credentials or programs, as `DOCKER_HOST` and
 * `DOCKER_CONFIG` do for Docker. One list for every place that keeps such a name away from the runtime. Any other name
 * is the caller's own, also one such as `CONTAINER_REGISTRY_TOKEN`.
 */
export const PODMAN_STEERING_ENVIRONMENT = new RegExp(`^(?:${PODMAN_NAMES.join("|")})$`, "i");

/** The lookup saw a runtime on PATH and skipped it, unlike a host that has none. */
export class UntrustedContainerRuntimeError extends Error {
  override readonly name = "UntrustedContainerRuntimeError";
}

/** Linux's own limit on the links in one path. */
const MAX_LINKS = 40;

/**
 * Every path the system passes through to open `file`: each folder, each link in it and the file at the end. Running a
 * file by the name it was found under follows all of them, so each has to be one a sandboxed command cannot change. From
 * the first part that does not exist, the rest is taken as written: a command could still make it.
 */
export function pathsFollowed(file: string): readonly string[] {
  if (process.platform === "win32") return [file, existingRealPath(file) ?? file];
  let current: string = path.sep;
  const followed: string[] = [];
  const pending = file.split(path.sep).filter(Boolean);
  for (let links = 0; pending.length > 0; ) {
    const next = path.join(current, pending.shift()!);
    followed.push(next);
    const entry = lstatSync(next, { throwIfNoEntry: false });
    if (entry === undefined) return [...followed, path.join(next, ...pending)];
    if (!entry.isSymbolicLink()) {
      current = next;
      continue;
    }
    links += 1;
    if (links > MAX_LINKS) throw new Error("Too many links.");
    const target = readlinkSync(next);
    if (path.isAbsolute(target)) current = path.sep;
    pending.unshift(...target.split(path.sep).filter(Boolean));
  }
  return followed;
}

function existingRealPath(file: string): string | undefined {
  try {
    return realpathSync(file);
  } catch {
    return undefined;
  }
}

/** Whether one of `candidates` lies inside `root`, as written or through links. */
export function insideRoot(root: string | undefined, candidates: readonly string[]): boolean {
  if (root === undefined) return false;
  const roots = new Set([path.resolve(root)]);
  try {
    roots.add(realpathSync(path.resolve(root)));
  } catch {
    // A root that does not exist yet is matched as written.
  }
  return [...roots].some((base) =>
    candidates.some((candidate) => {
      const relative = path.relative(base, candidate);
      return (
        relative === "" ||
        (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
      );
    }),
  );
}

/** The user's home folder: `home`, the value of HOME, else the account's own. Undefined when there is none. */
export function containerCliHome(home: string | undefined): string | undefined {
  if (home !== undefined && path.isAbsolute(home)) return home;
  try {
    return userInfo().homedir || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a file Podman takes its settings, its programs or its images from is one a sandboxed command can write: the
 * command could name a program there, and Podman would start it outside the container. That is so when the home folder,
 * or Podman's own folders below it, lie inside `root` or are reached through a link there.
 */
export function podmanHomeInside(root: string | undefined, home: string | undefined): boolean {
  if (root === undefined || home === undefined) return false;
  const config = path.join(home, ".config", "containers");
  const settings = entriesOf(config);
  const more = settings.filter((entry) => entry.endsWith(".d")).flatMap(entriesOf);
  const images = path.join(home, ".local", "share", "containers");
  const read = [config, images, ...settings, ...more, ...entriesOf(images)];
  return insideRoot(root, [home, ...read, ...read.flatMap(pathsFollowed)]);
}

/** Refuses Podman, and a runtime that may be Podman, when {@link podmanHomeInside} holds. */
export function refusePodmanHomeInside(
  root: string | undefined,
  home: string | undefined,
  { runtime, unsure }: ContainerRuntimeAnswer,
): void {
  if ((runtime === "docker" && unsure === undefined) || !podmanHomeInside(root, home)) return;
  const refused =
    unsure === undefined
      ? "Podman is refused: it reads"
      : `The container runtime is refused: it may be Podman, as ${unsure}, and Podman reads`;
  throw new UntrustedContainerRuntimeError(
    `${refused} its settings and images from the home folder, and they are inside the workspace or reached through a link there, ` +
      "where sandboxed commands can change them. Use a workspace that does not hold them, set HOME to another folder, or use Docker.",
  );
}

function entriesOf(folder: string): readonly string[] {
  try {
    return readdirSync(folder).map((name) => path.join(folder, name));
  } catch {
    return []; // no such folder
  }
}
