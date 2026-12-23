/**
 * @module sandbox-apple-tool-lookup
 *
 * On a Mac with Xcode, `/usr/bin/git` and `/usr/bin/python3` are Apple's launchers: each asks `xcrun`
 * where the real program is, which takes up to about a second, and `xcrun` keeps the answer in the
 * per-user temp directory (`_CS_DARWIN_USER_TEMP_DIR`). The seatbelt profile refuses that write, and
 * must: programs outside the sandbox trust the file to say what `git` is, so a command that could
 * write it could make them run a program of its choice. Without a kept answer, though, every confined
 * `git` looks it up again. So Omega asks once itself, outside the sandbox and in the background.
 */
import { spawn } from "node:child_process";
import { existsSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/** Apple's launchers that a coding session runs most; each starts the program of the same name in the developer directory. */
const LAUNCHERS = ["git", "python3"] as const;
/** A launcher that takes longer than this is stopped. */
const LAUNCHER_LIMIT_MS = 30_000;

/** The machine as the lookup sees it; a test gives its own. */
export interface AppleToolLookupHost {
  readonly platform: NodeJS.Platform;
  /** The developer directory `xcode-select` has chosen, or `undefined` when there is none. */
  developerDirectory(): string | undefined;
  /** Whether there is a file at `path`. */
  exists(path: string): boolean;
  /** Starts a program that nothing waits for. */
  start(program: string, args: readonly string[]): void;
}

const thisHost: AppleToolLookupHost = {
  platform: process.platform,
  developerDirectory() {
    try {
      return readlinkSync("/var/db/xcode_select_link");
    } catch {
      return "/Applications/Xcode.app/Contents/Developer";
    }
  },
  exists: existsSync,
  start(program, args) {
    // The environment a confined command gets by default, so the answer is kept for the same question. The working
    // directory is no project's: nothing there can change what runs.
    const child = spawn(program, [...args], {
      cwd: "/",
      env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: homedir() },
      stdio: "ignore",
      detached: true,
    });
    child.once("error", () => {}); // only a slower first command
    child.unref();
    const limit = setTimeout(() => child.kill("SIGKILL"), LAUNCHER_LIMIT_MS);
    limit.unref();
    child.once("exit", () => clearTimeout(limit));
  },
};

let started = false;

/**
 * Has `xcrun` keep its answers for {@link LAUNCHERS}, once per process. It returns at once: the programs start on a
 * later turn of the event loop and nothing waits for them. It does nothing without Xcode: the Command Line Tools need no
 * lookup, and with neither installed a launcher would open Apple's install dialog. The chosen directory may be gone (a
 * deleted Xcode leaves its link behind), so a launcher starts only when its program is really there.
 */
export function keepAppleToolLookups(host: AppleToolLookupHost = thisHost): void {
  if (started || host.platform !== "darwin") return;
  started = true;
  setImmediate(() => {
    try {
      const directory = host.developerDirectory();
      if (directory === undefined || !/\.app\/Contents\/Developer\/?$/.test(directory)) return;
      for (const name of LAUNCHERS) {
        if (host.exists(path.join(directory, "usr/bin", name)))
          host.start(`/usr/bin/${name}`, ["--version"]);
      }
    } catch {
      // Only a slower first command.
    }
  }).unref();
}

/** Test seam: the next call looks again. */
export function resetAppleToolLookupsForTests(): void {
  started = false;
}
