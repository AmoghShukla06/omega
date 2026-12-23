import { describe, expect, it, onTestFinished, vi } from "vitest";
import { tryRunFastCommand } from "./cli-fast-dispatch.js";

type ErrorListener = (error: NodeJS.ErrnoException) => void;

const failure = (code: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`write ${code}`), { code });

// A preload makes the fast path stand down, so a child process cannot report what it threw. This calls the fast path in
// this process and hands the listeners it registered the errors that a closed pipe and a closed terminal raise.
describe("fast commands when the reader goes away", () => {
  it("ends quietly on EPIPE and EIO from stdout, keeps going on stderr, and still throws other errors", async () => {
    const before = {
      stdout: process.stdout.listeners("error"),
      stderr: process.stderr.listeners("error"),
    };
    const added = (name: "stdout" | "stderr"): ErrorListener[] =>
      process[name]
        .listeners("error")
        .filter((listener) => !before[name].includes(listener)) as ErrorListener[];
    onTestFinished(() => {
      for (const name of ["stdout", "stderr"] as const)
        for (const listener of added(name)) process[name].off("error", listener);
      vi.restoreAllMocks();
    });
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

    expect(await tryRunFastCommand(["not-a-fast-command"])).toBe(false);
    const [stdout, ...otherStdout] = added("stdout");
    const [stderr, ...otherStderr] = added("stderr");
    expect([otherStdout, otherStderr]).toEqual([[], []]);

    for (const code of ["EPIPE", "EIO"]) {
      stderr!(failure(code));
      expect(exit, `stderr ${code}`).not.toHaveBeenCalled();
      stdout!(failure(code));
      expect(exit, `stdout ${code}`).toHaveBeenCalledTimes(1);
      exit.mockClear();
    }
    expect(() => stdout!(failure("ENOSPC"))).toThrow("write ENOSPC");
    expect(() => stderr!(failure("ENOSPC"))).toThrow("write ENOSPC");
  });
});
