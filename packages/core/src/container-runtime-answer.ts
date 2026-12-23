/** Asks a container CLI whether it is Docker or Podman. The package index exports `usableContainerRuntime` alone. */
import { spawnSync } from "node:child_process";
import { accessSync, constants as fsConstants, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  containerCliHome,
  insideRoot,
  pathsFollowed,
  podmanHomeInside,
  refusePodmanHomeInside,
} from "./container-runtime-trust.js";
import { containerRuntimeFromExecutable, type ContainerRuntime } from "./container-runtime.js";
import { ownField } from "./own-fields.js";
import { hostVariable } from "./sandbox-request.js";

/** Where a container CLI Omega starts finds other programs: system folders alone, never the host's own PATH. */
export const CONTAINER_CLI_PATH =
  process.platform === "win32"
    ? "C:\\Windows\\System32;C:\\Program Files\\Docker\\Docker\\resources\\bin"
    : "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/Applications/Docker.app/Contents/Resources/bin";

/** What a container CLI said it is. */
export interface ContainerRuntimeAnswer {
  /** How to talk to it. When `unsure` is set this is what its name says. */
  readonly runtime: ContainerRuntime;
  /** Why it could not be told whether it is Docker or Podman. What is refused with Podman is then refused with it too. */
  readonly unsure?: string;
}

const ASK_TIMEOUT_MS = 5_000;
const ASK_MAX_OUTPUT_BYTES = 64 * 1024;
/** How long a CLI that did not answer is not asked again: asking waits for it. */
const ASK_AGAIN_MS = 60_000;
/** Answers by file, the file's identity and the HOME it was asked with. */
const answers = new Map<
  string,
  { readonly answer: ContainerRuntimeAnswer; readonly until: number }
>();

/**
 * Whether `executable`, a path or a name on PATH, is Docker or Podman. A `podman` is taken at its name; anything else is
 * asked, once for each version of the file, because a `docker` can be a script that starts Podman or Podman under
 * another name. The caller has checked the file already: asking runs it. `root` is the folder sandboxed commands can
 * write; the CLI gets no HOME there, and none of the variables that steer Podman or Docker.
 */
export function askContainerRuntime(executable: string, root?: string): ContainerRuntimeAnswer {
  const file = path.isAbsolute(executable) ? executable : fileOnPath(executable);
  if (containerRuntimeFromExecutable(file ?? executable) === "podman") return { runtime: "podman" };
  const identity = file === undefined ? undefined : fileIdentity(file);
  if (file === undefined || identity === undefined) return { runtime: "docker" }; // Nothing there that could run.
  const home = homeOutside(root);
  const key = JSON.stringify([file, identity, home]);
  const known = answers.get(key);
  if (known !== undefined && Date.now() < known.until) return known.answer;
  const { again, ...answer } = ask(file, home, root);
  answers.set(key, { answer, until: again ? Date.now() + ASK_AGAIN_MS : Infinity });
  return answer;
}

/**
 * Which runtime the container CLI `executable` is, for a caller that is about to start it with the user's HOME. The
 * caller has checked the file already: a CLI not named `podman` is asked for its version, once for each version of the
 * file.
 *
 * @throws Error when it is Podman, or may be, and the settings and images Podman reads from the home folder are inside
 * `root`, the folder sandboxed commands can write, or reached through a link there.
 */
export function usableContainerRuntime(
  executable: string,
  options: { readonly root?: string } = {},
): ContainerRuntime {
  const root = ownField(options, "root");
  const answer = askContainerRuntime(executable, root);
  refusePodmanHomeInside(root, containerCliHome(hostVariable("HOME")), answer);
  return answer.runtime;
}

/** The user's home folder when Podman may run with it. It is not known yet whether this is Podman. */
function homeOutside(root: string | undefined): string | undefined {
  const home = containerCliHome(hostVariable("HOME"));
  try {
    return podmanHomeInside(root, home) ? undefined : home;
  } catch {
    return undefined; // Podman's folders cannot be read or followed.
  }
}

/** `again` marks an answer that says nothing about the file, such as one that came too late: it is kept for a minute only. */
function ask(
  file: string,
  home: string | undefined,
  root: string | undefined,
): ContainerRuntimeAnswer & { readonly again: boolean } {
  const unsure = (why: string, again = false) => ({
    runtime: "docker" as const,
    unsure: why,
    again,
  });
  // Neither CLI writes for `--version`, so the root folder will do as a HOME that no sandboxed command can change.
  const version = output(file, "--version", home ?? path.parse(file).root);
  if (version instanceof Error) return unsure(notAnswered("--version", version), true);
  if (/\bpodman\b/iu.test(version)) return { runtime: "podman", again: false };
  if (/^Docker version \S+, build \S+/mu.test(version)) return { runtime: "docker", again: false };
  // Podman under the name `docker` answers "docker version 4.9.3" there. `version` names the engine, but makes folders in HOME.
  let made: string | undefined;
  try {
    if (home === undefined) {
      if (insideRoot(root, pathsFollowed(tmpdir())))
        return unsure("the temporary folder is inside the workspace too");
      made = mkdtempSync(path.join(tmpdir(), "omega-container-cli-"));
    }
    const engine = output(file, "version", home ?? made!);
    if (engine instanceof Error) return unsure(notAnswered("version", engine), true);
    if (/\bpodman\b/iu.test(engine)) return { runtime: "podman", again: false };
    return unsure("its version names neither");
  } catch (error) {
    return unsure(
      `it could not be asked (${(error as NodeJS.ErrnoException).code ?? "error"})`,
      true,
    );
  } finally {
    if (made !== undefined) rmSync(made, { recursive: true, force: true });
  }
}

/** What the CLI printed; an error when it did not start or did not end in time. Its exit code does not matter. */
function output(file: string, question: string, home: string): string | Error {
  const result = spawnSync(file, [question], {
    cwd: path.parse(file).root,
    env: { HOME: home, PATH: CONTAINER_CLI_PATH },
    stdio: ["ignore", "pipe", "ignore"],
    encoding: "utf8",
    timeout: ASK_TIMEOUT_MS,
    killSignal: "SIGKILL",
    maxBuffer: ASK_MAX_OUTPUT_BYTES,
    windowsHide: true,
  });
  return result.error ?? result.stdout;
}

function notAnswered(question: string, error: Error): string {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ETIMEDOUT"
    ? `it did not answer \`${question}\` within ${ASK_TIMEOUT_MS / 1000} seconds`
    : `it could not be asked for its version (${code ?? "error"})`;
}

/** The file a bare name starts, as the system looks it up on PATH. */
function fileOnPath(name: string): string | undefined {
  for (const entry of (hostVariable("PATH") ?? "").split(path.delimiter)) {
    const candidate = path.resolve(entry, name);
    try {
      accessSync(candidate, fsConstants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // not in this folder
    }
  }
  return undefined;
}

function fileIdentity(file: string): string | undefined {
  try {
    const found = statSync(file, { bigint: true });
    if (!found.isFile()) return undefined;
    return [found.dev, found.ino, found.size, found.mode, found.mtimeNs, found.ctimeNs].join(":");
  } catch {
    return undefined;
  }
}
