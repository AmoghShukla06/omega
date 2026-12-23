import { describe, expect, it, vi } from "vitest";
import { installBrokenPipeHandlers, type ErrorEventStream } from "./broken-pipe.js";

class FakeStream implements ErrorEventStream {
  private listener: ((error: NodeJS.ErrnoException) => void) | undefined;

  on(event: "error", listener: (error: NodeJS.ErrnoException) => void): void {
    expect(event).toBe("error");
    this.listener = listener;
  }

  emit(error: NodeJS.ErrnoException): void {
    this.listener?.(error);
  }
}

describe("broken pipe handlers", () => {
  it.each(["EPIPE", "EIO"] as const)("quietly exits for %s on stdout and stderr", (code) => {
    const stdout = new FakeStream();
    const stderr = new FakeStream();
    const exits: number[] = [];
    const previousExitCode = process.exitCode;
    try {
      process.exitCode = 7;
      installBrokenPipeHandlers([stdout, stderr], (exitCode) => exits.push(exitCode));
      const error = Object.assign(new Error(code), { code });
      stdout.emit(error);
      stderr.emit(error);
      expect(exits).toEqual([7, 7]);
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it("re-throws unrelated stream errors", () => {
    const stream = new FakeStream();
    const error = Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
    installBrokenPipeHandlers([stream], () => undefined);
    expect(() => stream.emit(error)).toThrow(error);
  });

  it("a closed terminal ends as a hang-up where one is handled, so the reply so far is saved", () => {
    const stream = new FakeStream();
    const exits: number[] = [];
    const hangup = vi.fn();
    installBrokenPipeHandlers([stream], (exitCode) => exits.push(exitCode));
    process.once("SIGHUP", hangup);
    try {
      stream.emit(Object.assign(new Error("EPIPE"), { code: "EPIPE" })); // a closed pipe is no hang-up
      expect(hangup).not.toHaveBeenCalled();
      expect(exits).toHaveLength(1);
      stream.emit(Object.assign(new Error("EIO"), { code: "EIO" }));
      expect(hangup).toHaveBeenCalledTimes(1);
      expect(exits).toHaveLength(1);
    } finally {
      process.off("SIGHUP", hangup);
    }
  });
});
