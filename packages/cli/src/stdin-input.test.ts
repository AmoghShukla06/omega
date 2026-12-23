import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_STDIN_MAX_BYTES,
  STDIN_MAX_BYTES_ENV,
  StdinInputTooLargeError,
  readStdinBounded,
  readStdinLinesBounded,
  resolveStdinMaxBytes,
} from "./stdin-input.js";

async function* chunks(...values: (Buffer | string)[]): AsyncIterable<Buffer | string> {
  yield* values;
}

describe("bounded stdin input", () => {
  it.each([
    [2_000, 1_000, "2,000 bytes, limit 1,000 bytes"],
    [1_600_000, 1_500_000, "1,600,000 bytes, limit 1,500,000 bytes"],
    [33 * 1024 * 1024, 32 * 1024 * 1024, "33 MB, limit 32 MB"],
    [32 * 1024 * 1024 + 1, 32 * 1024 * 1024, "33 MB, limit 32 MB"],
  ])("names the size and the limit so that they differ (%i over %i)", (bytes, limit, shown) => {
    expect(new StdinInputTooLargeError(bytes, limit).message).toContain(
      `input too large (${shown})`,
    );
  });

  it("reads input at the limit and rejects the next byte with a useful error", async () => {
    await expect(readStdinBounded(chunks("abc"), 3)).resolves.toBe("abc");

    const failure = readStdinBounded(chunks("abcd"), 3);
    await expect(failure).rejects.toBeInstanceOf(StdinInputTooLargeError);
    await expect(failure).rejects.toMatchObject({ bytes: 4, limit: 3 });
    await expect(failure).rejects.toThrow("input too large");
  });

  it("caps each piped line without limiting the whole line stream", async () => {
    const lines: string[] = [];
    for await (const line of readStdinLinesBounded(chunks("one\ntwo\n"), 3)) {
      lines.push(line);
    }
    expect(lines).toEqual(["one", "two"]);

    await expect(
      (async () => {
        for await (const _line of readStdinLinesBounded(chunks("toolong"), 3)) {
          // Consume the source to exercise the limit.
        }
      })(),
    ).rejects.toBeInstanceOf(StdinInputTooLargeError);
  });

  it("uses the default and an explicit environment override", () => {
    expect(resolveStdinMaxBytes({})).toBe(DEFAULT_STDIN_MAX_BYTES);
    expect(resolveStdinMaxBytes({ [STDIN_MAX_BYTES_ENV]: "4096" })).toBe(4096);
    expect(() => resolveStdinMaxBytes({ [STDIN_MAX_BYTES_ENV]: "nope" })).toThrow(
      STDIN_MAX_BYTES_ENV,
    );
  });

  it("does not retain a chunk after the limit is crossed", async () => {
    const destroy = vi.fn();
    const listeners = new Map<string, (...args: any[]) => void>();
    const input = {
      setEncoding: vi.fn(),
      resume: vi.fn(),
      on: (event: string, listener: (...args: any[]) => void) => {
        listeners.set(event, listener);
      },
      once: (event: string, listener: (...args: any[]) => void) => {
        listeners.set(event, listener);
      },
      destroy,
    };
    const result = readStdinBounded(input, 3);
    listeners.get("data")!("abcd");
    await expect(result).rejects.toBeInstanceOf(StdinInputTooLargeError);
    expect(destroy).toHaveBeenCalledOnce();
  });
});
