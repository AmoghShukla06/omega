import { afterEach, describe, expect, it, vi } from "vitest";

const spawnSync = vi.hoisted(() => vi.fn(() => ({ status: 0, stderr: "" })));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync,
}));

const { runRegistryUpdateNpm } = await import("./module-scope.js");

const realPlatform = process.platform;

describe("global npm install on Windows", () => {
  afterEach(() => {
    Object.defineProperty(process, "platform", { value: realPlatform });
    spawnSync.mockClear();
  });

  it("runs npm.cmd through one quoted, verbatim cmd line so a prefix with spaces stays whole", () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    const prefix = "/srv/Program Files/nodejs";

    runRegistryUpdateNpm(prefix, "@future-agi/omega");

    expect(spawnSync).toHaveBeenCalledTimes(1);
    const [command, args, options] = spawnSync.mock.calls[0] as unknown as [
      string,
      string[],
      Record<string, unknown>,
    ];
    expect(command).toBe(process.env.ComSpec ?? "cmd.exe");
    expect(args).toEqual([
      "/d",
      "/s",
      "/c",
      `"npm.cmd i -g --prefix "${prefix}" @future-agi/omega@latest"`,
    ]);
    expect(options).toMatchObject({ shell: false, windowsVerbatimArguments: true, cwd: prefix });
  });

  it("refuses a prefix cmd.exe would expand or split", () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    expect(() => runRegistryUpdateNpm("/srv/%APPDATA%/npm", "@future-agi/omega")).toThrow(
      /cmd\.exe/u,
    );
    expect(() => runRegistryUpdateNpm('/srv/a"b/npm', "@future-agi/omega")).toThrow(/cmd\.exe/u);
    expect(spawnSync).not.toHaveBeenCalled();
  });
});
