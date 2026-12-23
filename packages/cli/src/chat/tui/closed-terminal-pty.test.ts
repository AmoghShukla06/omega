// The built full-screen chat on a real terminal whose other end is closed, as closing the window does: the kernel sends
// SIGHUP and every later write fails with EIO. The chat must finish its shutdown and exit 129, not die of that write.
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";

const execute = promisify(execFile);
const bin = fileURLToPath(new URL("../../../dist/index.js", import.meta.url));
const scratch = mkdtempSync(path.join(tmpdir(), "omega-closed-terminal-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

// A closed terminal cannot show a stack trace, so an uncaught exception is written to a file.
const monitor = path.join(scratch, "monitor.mjs");
writeFileSync(
  monitor,
  'import { appendFileSync } from "node:fs";\nprocess.on("uncaughtExceptionMonitor", (error) => { appendFileSync(process.env.OMEGA_TEST_UNCAUGHT_LOG, `${error?.message}\\n`); });\n',
);

// The chat leads its own session on the terminal, as a window's program does.
const driver = String.raw`
import fcntl, json, os, pty, select, signal, struct, sys, termios, time
root, command = sys.argv[1], sys.argv[2:]
pid, fd = pty.fork()
if pid == 0:
  os.chdir(root)
  os.execv(command[0], command)
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 24, 80, 0, 0))
seen, started, entered = b'', time.monotonic(), None
while time.monotonic() - started < 60 and (entered is None or time.monotonic() - entered < 3):
  if select.select([fd], [], [], 0.05)[0]:
    try: seen += os.read(fd, 65536)
    except OSError: break
  if entered is None and b'\x1b[?1049h' in seen: entered = time.monotonic()
os.close(fd)
closed, status = time.monotonic(), None
while time.monotonic() - closed < 20:
  done, status = os.waitpid(pid, os.WNOHANG)
  if done: break
  time.sleep(0.02)
else:
  os.kill(pid, signal.SIGKILL); os.waitpid(pid, 0); status = None
print(json.dumps({
  'entered': entered is not None,
  'code': os.WEXITSTATUS(status) if status is not None and os.WIFEXITED(status) else None,
  'signal': os.WTERMSIG(status) if status is not None and os.WIFSIGNALED(status) else None,
  'seen': seen[-2000:].decode('utf-8', 'replace'),
}))
`;

describe.runIf(process.platform !== "win32")("the chat's terminal is closed", () => {
  // Without a preload index.ts offers `chat` to cli-fast-dispatch.ts first, which has its own stream error handlers.
  it.each([
    ["with an exception monitor", ["--import", pathToFileURL(monitor).href]],
    ["on the fast start", []],
  ] as const)(
    "%s: it exits 129 after its shutdown, and no exception goes uncaught",
    async (name, preload) => {
      const root = mkdtempSync(path.join(scratch, "run-"));
      const log = path.join(root, "uncaught.log");
      const { stdout } = await execute(
        "python3",
        [
          "-I",
          "-c",
          driver,
          root,
          process.execPath,
          ...preload,
          bin,
          "chat",
          "--demo",
          "--fullscreen",
          "--no-onboarding",
        ],
        {
          timeout: 100_000,
          maxBuffer: 8 * 1024 * 1024,
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            LANG: "C.UTF-8",
            TERM: "xterm-256color",
            NO_COLOR: "1",
            HOME: root,
            OMEGA_HOME: path.join(root, "omega"),
            OMEGA_BRAIN_DIR: path.join(root, "brain"),
            OMEGA_NO_UPDATE_CHECK: "1",
            OMEGA_MODELS_DEV_REFRESH: "0",
            OMEGA_TELEMETRY: "0",
            DO_NOT_TRACK: "1",
            OMEGA_TEST_UNCAUGHT_LOG: log,
          },
        },
      );
      const result = JSON.parse(stdout) as {
        entered: boolean;
        code: number | null;
        signal: number | null;
        seen: string;
      };
      expect(result.entered, result.seen).toBe(true);
      expect(existsSync(log) ? readFileSync(log, "utf8") : "", name).toBe("");
      expect([result.code, result.signal]).toEqual([129, null]);
    },
    120_000,
  );
});
