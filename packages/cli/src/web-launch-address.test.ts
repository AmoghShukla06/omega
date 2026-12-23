import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { webCommand } from "./web-command.js";
import { onTerminalLine, type TerminalLines } from "./web-launch-address.js";

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

describe("onTerminalLine", () => {
  let lines: TerminalLines | undefined;
  afterEach(() => lines?.close());

  it("reads the terminal only while the process is in its foreground", async () => {
    let foreground = false;
    let count = 0;
    const stdin = new PassThrough();
    const before = process.listeners("SIGCONT");
    lines = onTerminalLine(
      () => {
        count += 1;
      },
      stdin,
      () => foreground,
    );
    const jobMoved = (): void => {
      for (const listener of process.listeners("SIGCONT").filter((one) => !before.includes(one)))
        (listener as () => void)();
    };
    expect(lines.listening()).toBe(false);
    expect(stdin.readableFlowing, "a background job must not read").not.toBe(true);
    foreground = true;
    jobMoved();
    expect(lines.listening()).toBe(true);
    stdin.write("\n");
    await tick();
    expect(count).toBe(1);
    foreground = false;
    jobMoved();
    expect(stdin.isPaused()).toBe(true);
    stdin.write("\n");
    await tick();
    expect(count).toBe(1);
    lines.close();
    expect(process.listeners("SIGCONT")).toEqual(before);
  });
});

it("a --token-file that cannot be written leaves nothing that keeps omega web running", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-web-token-"));
  const before = process.listeners("SIGUSR2");
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    writeFileSync(path.join(dir, "file"), "");
    expect(
      await webCommand([
        "--backend",
        "echo",
        "--port",
        "0",
        "--token-file",
        path.join(dir, "file", "token"),
      ]),
    ).toBe(1);
    expect(process.listeners("SIGUSR2")).toEqual(before);
  } finally {
    stderr.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});
