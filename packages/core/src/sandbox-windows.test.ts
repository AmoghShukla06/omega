import type { SpawnOptions } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({
  options: undefined as SpawnOptions | undefined,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: vi.fn((command: string, args: readonly string[], options: SpawnOptions) => {
      runtime.options = options;
      return actual.spawn(command, args, options);
    }),
  };
});

describe("sandbox process options", () => {
  it("hides console windows for local command spawns", async () => {
    const { LocalSandbox } = await import("./sandbox.js");
    const sandbox = new LocalSandbox({
      mode: "local",
      root: tmpdir(),
      commandAllowlist: [path.basename(process.execPath)],
    });

    const result = await sandbox.run({ command: process.execPath, args: ["-e", ""] });

    expect(result.exitCode).toBe(0);
    expect(runtime.options).toMatchObject({ windowsHide: true });
  }, 30_000); // the first import of sandbox.js takes seconds on a loaded runner
});
