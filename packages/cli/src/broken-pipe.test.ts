import { describe, expect, it } from "vitest";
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
});
