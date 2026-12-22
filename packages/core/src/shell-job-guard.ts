/**
 * shell-job-guard.ts — stops a session's background shell jobs when the host process dies without cleaning up
 * (`kill -9`, an out-of-memory kill). A session job outlives the model run that started it, so no run is left to reap it.
 *
 * While a session job runs, one idle `/bin/sh` child holds the read end of a pipe from the host and the ids of the
 * jobs' process groups. The pipe closes when the host is gone, whatever ended it; the shell then sends SIGTERM to each
 * group still listed, SIGKILL a second later, and exits. It ends as soon as no job is listed. A host that ends normally
 * stops its jobs itself first. Containers are not process groups and are not covered; Windows has no guard.
 */
import { spawn, type ChildProcess } from "node:child_process";

/** Reads `+ <group>` and `- <group>` lines until the pipe closes, then stops the groups still listed. */
const GUARD_SCRIPT = `trap '' HUP INT TERM
live=' '
while read -r change group; do
  case "$change" in
    +) live="$live$group " ;;
    -) live="\${live%% $group *} \${live#* $group }" ;;
  esac
done
[ "$live" = ' ' ] && exit 0
for group in $live; do kill -TERM "-$group" 2>/dev/null; done
sleep 1
for group in $live; do kill -KILL "-$group" 2>/dev/null; done
exit 0`;

/** The process groups to stop if this process dies. */
export class ShellJobGuard {
  private readonly groups = new Set<number>();
  private child: ChildProcess | undefined;

  add(group: number): void {
    if (
      process.platform === "win32" ||
      !Number.isInteger(group) ||
      group <= 1 ||
      this.groups.has(group)
    )
      return;
    this.groups.add(group);
    if (this.child === undefined) this.start();
    else this.send(`+ ${group}\n`);
  }

  remove(group: number): void {
    if (!this.groups.delete(group)) return;
    if (this.groups.size > 0) {
      this.send(`- ${group}\n`);
      return;
    }
    const child = this.child;
    this.child = undefined;
    child?.stdin?.end(`- ${group}\n`);
  }

  private start(): void {
    try {
      const child = spawn("/bin/sh", ["-c", GUARD_SCRIPT], {
        cwd: "/",
        detached: true,
        env: { PATH: "/usr/bin:/bin" },
        stdio: ["pipe", "ignore", "ignore"],
      });
      // The guard is a second line of defence: without it the jobs still end with the session and with the process's own exit.
      const gone = (): void => {
        if (this.child === child) this.child = undefined;
      };
      child.once("error", gone);
      child.once("exit", gone);
      child.stdin.on("error", gone);
      child.unref();
      (child.stdin as unknown as { unref?: () => void }).unref?.();
      this.child = child;
      this.send([...this.groups].map((group) => `+ ${group}\n`).join(""));
    } catch {
      this.child = undefined;
    }
  }

  private send(lines: string): void {
    this.child?.stdin?.write(lines);
  }
}
