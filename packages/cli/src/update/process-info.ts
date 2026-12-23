/** When a process started and what it is called, to tell the owner of a lock from a process that got its number later. */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

export interface ProcessInfo {
  /** Milliseconds since 1970, exact to about a second. */
  readonly startedAt: number;
  readonly command: string;
}

/** Undefined when the system does not tell: no such process, a hidden one, or neither Linux nor macOS. */
export function processInfo(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): ProcessInfo | undefined {
  try {
    if (platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // proc(5): field 22, counted from field 3 behind the name, in hundredths of a second since the system started.
      const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
      const booted = Number(/^btime (\d+)$/mu.exec(readFileSync("/proc/stat", "utf8"))?.[1]);
      const command = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim();
      return known({ startedAt: booted * 1000 + ticks * 10, command });
    }
    if (platform === "darwin") {
      const ps = spawnSync("/bin/ps", ["-o", "lstart=,command=", "-p", String(pid)], {
        encoding: "utf8",
        env: { LC_ALL: "C", TZ: "UTC" },
        timeout: 10_000,
      });
      const line = /^\s*(\w+ +\w+ +\d+ +[\d:]+ +\d+) +(.*)$/mu.exec(ps.stdout);
      return known({
        startedAt: Date.parse(`${line?.[1] ?? ""} UTC`),
        command: line?.[2]?.trim() ?? "",
      });
    }
  } catch {
    // it ended meanwhile, or belongs to an account the system hides
  }
  return undefined;
}

const known = (info: ProcessInfo): ProcessInfo | undefined =>
  Number.isFinite(info.startedAt) ? info : undefined;
