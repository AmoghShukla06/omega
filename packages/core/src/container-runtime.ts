/** Shared runtime selection and bind-mount compatibility for Docker-compatible OCI CLIs. */
import {
  accessSync,
  constants as fsConstants,
  lstatSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import path from "node:path";

/** The environment variable that picks the container runtime: `auto` (the default), `docker` or `podman`. */
export const CONTAINER_RUNTIME_ENV = "OMEGA_CONTAINER_RUNTIME" as const;
/** A Docker-compatible container CLI Omega can run sandboxes with. */
export type ContainerRuntime = "docker" | "podman";
/** One runtime, or `auto`: Docker first, Podman when Docker is not installed. */
export type ContainerRuntimePreference = ContainerRuntime | "auto";

/** A runtime executable found on PATH, with the device and inode it had when it was checked. */
export interface ResolvedContainerRuntimeExecutable {
  readonly path: string;
  readonly runtime: ContainerRuntime;
  readonly device: string;
  readonly inode: string;
}

/** Read the one user-facing runtime setting. Docker remains the default when both runtimes are installed. */
export function containerRuntimePreference(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ContainerRuntimePreference {
  const raw = env[CONTAINER_RUNTIME_ENV]?.trim().toLowerCase() ?? "auto";
  if (raw === "" || raw === "auto") return "auto";
  if (raw === "docker" || raw === "podman") return raw;
  throw new Error(
    `${CONTAINER_RUNTIME_ENV} must be "auto", "docker", or "podman", not ${JSON.stringify(env[CONTAINER_RUNTIME_ENV])}.`,
  );
}

/**
 * Resolve a trusted runtime executable from PATH, preferring Docker unless the setting selects Podman. A PATH entry that
 * is not absolute names the working directory and is skipped, and so is a candidate inside `root`, the folder sandboxed
 * commands can write.
 */
export function resolveDefaultContainerRuntimeExecutable(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: { readonly root?: string } = {},
): ResolvedContainerRuntimeExecutable {
  const preference = containerRuntimePreference(env);
  const searchPath = env.PATH;
  if (searchPath === undefined || searchPath.trim() === "") {
    throw new Error(
      `Unable to resolve a trusted container runtime executable: PATH is empty (set ${CONTAINER_RUNTIME_ENV} or PATH).`,
    );
  }
  const runtimes: readonly ContainerRuntime[] =
    preference === "auto" ? ["docker", "podman"] : [preference];
  for (const runtime of runtimes) {
    for (const entry of searchPath.split(path.delimiter)) {
      if (!path.isAbsolute(entry)) continue;
      const directory = path.resolve(entry);
      for (const executable of runtimeExecutableNames(
        runtime,
        env.PATHEXT ?? process.env.PATHEXT,
      )) {
        const candidate = path.join(directory, executable);
        try {
          accessSync(candidate, fsConstants.X_OK);
          const canonical = path.normalize(realpathSync(candidate));
          if (!path.isAbsolute(canonical)) continue;
          if (insideRoot(options.root, [directory, canonical])) continue;
          const metadata = lstatSync(canonical, { bigint: true });
          if (!metadata.isFile() || metadata.isSymbolicLink()) continue;
          return {
            path: canonical,
            runtime,
            device: metadata.dev.toString(),
            inode: metadata.ino.toString(),
          };
        } catch {
          // Keep searching deterministic PATH candidates; never invoke a shell or `which`.
        }
      }
    }
  }
  throw new Error(
    `Unable to resolve a trusted ${preference === "auto" ? "Docker or Podman" : preference} executable from PATH.`,
  );
}

/** Whether one of `candidates` lies inside `root`, as written or through links. */
function insideRoot(root: string | undefined, candidates: readonly string[]): boolean {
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

/** The file names a runtime may have on PATH; on Windows also each PATHEXT extension. */
function runtimeExecutableNames(
  runtime: ContainerRuntime,
  pathExt: string | undefined,
): readonly string[] {
  if (process.platform !== "win32") return [runtime];
  const extensions = (pathExt ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((extension) => extension.trim())
    .filter(Boolean)
    .map((extension) => (extension.startsWith(".") ? extension : `.${extension}`));
  return [runtime, ...extensions.map((extension) => `${runtime}${extension.toLowerCase()}`)];
}

/** Infer the runtime for an explicitly configured executable. */
export function containerRuntimeFromExecutable(executable: string): ContainerRuntime {
  return path
    .basename(executable)
    .replace(/\.(?:exe|cmd|bat)$/iu, "")
    .toLowerCase() === "podman"
    ? "podman"
    : "docker";
}

/** Whether the host kernel asks Podman to relabel bind mounts. */
export function selinuxIsEnforcing(): boolean {
  try {
    return readFileSync("/sys/fs/selinux/enforce", "utf8").trim() === "1";
  } catch {
    return false;
  }
}

/**
 * Add Podman's shared SELinux relabel to a workspace volume when SELinux is enforcing. Shared (`:z`),
 * not private (`:Z`): every command and service container mounts the same workspace, and a private
 * label would take it away from the containers still running while relabelling the whole tree again.
 */
export function containerVolumeMount(
  source: string,
  target: string,
  runtime: ContainerRuntime,
): string {
  return `${source}:${target}${runtime === "podman" && selinuxIsEnforcing() ? ":z" : ""}`;
}

/** `--mount`'s Podman equivalent of the shared `:z` volume suffix. */
export function containerBindRelabelOption(runtime: ContainerRuntime): string | undefined {
  return runtime === "podman" && selinuxIsEnforcing() ? "relabel=shared" : undefined;
}
