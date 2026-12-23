import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  keepAppleToolLookups,
  resetAppleToolLookupsForTests,
  type AppleToolLookupHost,
} from "./sandbox-apple-tool-lookup.js";
import { LocalSandbox } from "./index.js";

const XCODE = "/Applications/Xcode_26.app/Contents/Developer";

function host(
  platform: NodeJS.Platform,
  directory: string | undefined,
  start?: () => void,
  installed: readonly string[] = [`${XCODE}/usr/bin/git`, `${XCODE}/usr/bin/python3`],
): AppleToolLookupHost & { readonly started: string[] } {
  const started: string[] = [];
  return {
    platform,
    started,
    developerDirectory: () => directory,
    exists: (file) => installed.includes(file),
    start: (program, args) => {
      started.push([program, ...args].join(" "));
      start?.();
    },
  };
}
const nextTurn = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(() => setImmediate(resolve));
  });

beforeEach(() => resetAppleToolLookupsForTests());
afterEach(() => resetAppleToolLookupsForTests());

describe("keeping Apple's tool lookups", () => {
  it("with Xcode, asks for git and python3 once per process, and only after the caller has gone on", async () => {
    const mac = host("darwin", XCODE);
    keepAppleToolLookups(mac);
    keepAppleToolLookups(mac);
    expect(mac.started, "nothing starts in the caller's turn").toEqual([]);
    await nextTurn();
    expect(mac.started).toEqual(["/usr/bin/git --version", "/usr/bin/python3 --version"]);
    keepAppleToolLookups(mac);
    await nextTurn();
    expect(mac.started).toHaveLength(2);
  });

  it("starts nothing without Xcode, where a launcher needs no lookup or would open Apple's install dialog, or off macOS", async () => {
    for (const other of [
      host("darwin", undefined),
      host("darwin", "/Library/Developer/CommandLineTools"),
      host("linux", XCODE),
    ]) {
      resetAppleToolLookupsForTests();
      keepAppleToolLookups(other);
      await nextTurn();
      expect(other.started).toEqual([]);
    }
  });

  it("starts only the launchers whose program is there: a deleted Xcode leaves its link behind, and Apple's dialog would open", async () => {
    const deleted = host("darwin", XCODE, undefined, []);
    keepAppleToolLookups(deleted);
    await nextTurn();
    expect(deleted.started).toEqual([]);
    resetAppleToolLookupsForTests();
    const noPython = host("darwin", XCODE, undefined, [`${XCODE}/usr/bin/git`]);
    keepAppleToolLookups(noPython);
    await nextTurn();
    expect(noPython.started).toEqual(["/usr/bin/git --version"]);
  });

  it("a program that cannot start is ignored", async () => {
    keepAppleToolLookups(
      host("darwin", XCODE, () => {
        throw new Error("EAGAIN");
      }),
    );
    await nextTurn();
  });
});

describe.runIf(process.platform === "darwin")(
  "the file that keeps the lookups (macOS seatbelt)",
  () => {
    it("cannot be written by a confined command: programs outside the sandbox trust it", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "omega-apple-lookup-"));
      const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "required" });
      try {
        const line = `d=$(getconf DARWIN_USER_TEMP_DIR) && test -d "$d" && { echo x > "$d/xcrun_db-omega-test"; }`;
        const result = await sandbox.run({ command: "bash", args: ["-lc", line] });
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr).toMatch(/Operation not permitted/);
      } finally {
        await sandbox.dispose();
        await rm(root, { recursive: true, force: true });
      }
    });
  },
);
