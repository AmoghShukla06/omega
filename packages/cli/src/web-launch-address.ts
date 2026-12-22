import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { maskCaughtErrorText } from "./environment-variable-name.js";

/**
 * Whether this process may read its terminal now. A background job (`omega web &`) that reads it is stopped by
 * the system, so it must not try.
 */
function ownsTerminal(): boolean {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) return false;
  if (process.platform === "win32") return true;
  const groups = spawnSync("ps", ["-o", "pgid=,tpgid=", "-p", String(process.pid)], {
    encoding: "utf8",
    timeout: 2_000,
  });
  const [own, foreground] = (groups.stdout ?? "").trim().split(/\s+/);
  return groups.status === 0 && own !== undefined && own !== "" && own === foreground;
}

export interface TerminalLines {
  /** Whether a line typed now would be read. */
  readonly listening: () => boolean;
  close(): void;
}

/** Call `onLine` for each line typed in the terminal, while this process is in its foreground. */
export function onTerminalLine(
  onLine: () => void,
  stdin: NodeJS.ReadableStream & { unref?(): unknown } = process.stdin,
  inForeground: () => boolean = ownsTerminal,
): TerminalLines {
  let listening = false;
  const ignore = (): void => undefined; // a terminal that went away
  const update = (): void => {
    const wanted = inForeground();
    if (wanted === listening) return;
    listening = wanted;
    if (wanted) stdin.on("data", onLine).on("error", ignore).resume();
    else stdin.off("data", onLine).pause();
  };
  update();
  // Sent when the job is moved between the foreground and the background (Ctrl-Z, `bg`, `fg`).
  if (process.platform !== "win32") process.on("SIGCONT", update);
  return {
    listening: () => listening,
    close() {
      process.off("SIGCONT", update);
      if (listening) stdin.off("data", onLine).pause();
      listening = false;
      stdin.unref?.();
    },
  };
}

/** Write the one-time token of `launchUrl` to `file`, readable by its owner only. */
export function writeLaunchToken(file: string, launchUrl: string): void {
  mkdirSync(path.dirname(path.resolve(file)), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${new URL(launchUrl).searchParams.get("token") ?? ""}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  chmodSync(file, 0o600);
}

/**
 * Let whoever runs `omega web` get a new address from it: Enter in its terminal, or SIGUSR2, prints one and writes its
 * token to the `--token-file`. Nothing a browser sends can ask for one.
 */
export function offerNewAddress(
  newLaunchUrl: () => string,
  tokenFile: string | undefined,
): TerminalLines {
  const renew = (): void => {
    const terminal = process.stdout.isTTY === true;
    if (!terminal && tokenFile === undefined) {
      process.stderr.write(
        "omega web: there is no terminal and no --token-file to give a new address to.\n",
      );
      return;
    }
    const launchUrl = newLaunchUrl();
    if (terminal)
      process.stdout.write(`New address, good for one login within 10 minutes: ${launchUrl}\n`);
    if (tokenFile === undefined) return;
    try {
      writeLaunchToken(tokenFile, launchUrl);
      process.stderr.write(`omega web: a new launch token was written to ${tokenFile}\n`);
    } catch (error) {
      process.stderr.write(
        `omega web: could not write --token-file: ${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}\n`,
      );
    }
  };
  const signals = process.platform !== "win32"; // Windows has no SIGUSR2
  if (signals) process.on("SIGUSR2", renew);
  const lines = onTerminalLine(renew);
  return {
    listening: lines.listening,
    close() {
      if (signals) process.off("SIGUSR2", renew);
      lines.close();
    },
  };
}
