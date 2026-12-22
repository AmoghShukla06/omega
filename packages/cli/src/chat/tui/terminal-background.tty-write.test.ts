import { describe, expect, it, vi } from "vitest";

const ttyWrites = vi.hoisted(() => [] as string[]);
vi.mock("node:tty", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:tty")>()),
  isatty: () => true,
}));
vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  writeSync: (_fd: number, data: string) => {
    ttyWrites.push(data);
    return data.length;
  },
}));

const { DA1_QUERY, nodeTerminalBackgroundIo, OSC11_QUERY } = await import(
  "./terminal-background.js"
);

describe("the background query on a real terminal", () => {
  it("goes to the TTY whole, past a stdout wrapper that holds back a trailing letter", () => {
    // The output mask holds back a trailing alphanumeric run until the next write: through it, the DA1
    // `c` stayed queued and the next direct TTY write (the input modes) landed inside `\x1b[` … `c`.
    const streamWrites: string[] = [];
    const stdout = {
      isTTY: true,
      fd: 1,
      write: (value: string) => {
        streamWrites.push(value.replace(/[A-Za-z0-9]+$/u, ""));
        return true;
      },
    };
    const stdin = { isTTY: true, isRaw: true } as unknown as NodeJS.ReadStream;
    nodeTerminalBackgroundIo(stdin, stdout as unknown as NodeJS.WriteStream).write(
      OSC11_QUERY + DA1_QUERY,
    );
    expect(ttyWrites).toEqual(["\x1b]11;?\x07\x1b[c"]);
    expect(streamWrites).toEqual([]);
  });
});
