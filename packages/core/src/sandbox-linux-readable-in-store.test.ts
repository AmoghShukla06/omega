import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deriveSandboxKernelRules } from "./sandbox-kernel-rules.js";
import {
  linuxMountCommand,
  planLinuxMountConfinement,
  probeLinuxMountConfinement,
} from "./sandbox-linux-mount-confinement.js";
import { buildMacosSeatbeltProfile } from "./sandbox-seatbelt-profile.js";
import {
  applySandboxShellConfinement,
  MACOS_SEATBELT_EXECUTABLE,
  resolveSandboxShellConfinement,
} from "./sandbox-shell-confinement.js";

// Not under /tmp, which the sandbox replaces.
const base = process.platform === "linux" ? "/var/tmp" : "/private/tmp";
let home: string;
let work: string;
const at = (...parts: string[]): string => path.join(home, ...parts);
function put(...parts: string[]): string {
  const file = at(...parts);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, parts.join("/"));
  return file;
}
beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(base, "omega readable-")));
  work = at("work");
  mkdirSync(work);
  put(".omega", "connect.json");
  put(".omega", "tools", "mine", "server.mjs");
  put(".omega", "tools", "other", "key");
  put(".aws", "credentials");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));
const plan = (readablePaths: readonly string[], extra: object = {}) =>
  planLinuxMountConfinement({
    root: work,
    hideHomeSecrets: true,
    homeDirectories: [home],
    readablePaths,
    ...extra,
  });

/** A program that prints which of `reads` it can read and which of `writes` it can write. */
const tryAll = (reads: readonly string[], writes: readonly string[]): string =>
  `const fs = require("node:fs"); const tries = (run) => { try { run(); return true; } catch { return false; } };
      console.log(JSON.stringify({ read: ${JSON.stringify(reads)}.map((file) => tries(() => fs.readFileSync(file))),
        wrote: ${JSON.stringify(writes)}.map((file) => tries(() => fs.writeFileSync(file, ""))) }));`;
describe("a readable directory inside a hidden store", () => {
  it("is planned with the store that holds it, once, and the store stays hidden", () => {
    const mine = at(".omega", "tools", "mine");
    put(".omega", "tools", "mine", "sub", "file");
    const planned = plan([mine, path.join(mine, "sub"), mine]);
    expect(planned.readableInHidden).toEqual([{ store: at(".omega"), paths: [mine] }]);
    expect(planned.hidden).toEqual([at(".aws"), at(".omega")]);
  });
  it("is nothing for a store itself, a file, a relative path, a path outside every store or a store under a replaced temp directory", () => {
    symlinkSync(work, at(".omega", "out"));
    const asked = [
      at(".omega"),
      at(".omega", "connect.json"),
      ".omega/tools",
      work,
      at(".omega", "out"),
      at(".omega", "gone"),
    ];
    expect(plan(asked).readableInHidden).toBeUndefined();
    expect(
      plan([at(".omega", "tools")], { isolateTmp: true, tmpRoot: home }).readableInHidden,
    ).toBeUndefined();
  });
  it("on macOS reopens the reads of that directory only, and not when it holds another store", () => {
    const mine = at(".omega", "tools", "mine");
    const reads = (kernelReadableProtectedPaths: readonly string[], more: readonly string[] = []) =>
      buildMacosSeatbeltProfile(
        [work],
        deriveSandboxKernelRules({
          root: work,
          defaultSecretPaths: [at(".omega"), ...more],
          kernelReadableProtectedPaths,
          skipTrackedSecretProbe: true,
        }),
      )
        .split("(allow file-read-data")[1]
        ?.split("\n)")[0]
        ?.trim();
    expect(reads([mine])).toBe(`(subpath "${mine}")`);
    expect(reads([work, ".omega/tools/mine"])).toBeUndefined();
    expect(reads([at(".omega", "tools")], [mine])).toBeUndefined();
  });
  it.skipIf(process.platform !== "darwin" || !existsSync(MACOS_SEATBELT_EXECUTABLE))(
    "is all a command can read of the store on macOS, and it cannot write there",
    () => {
      const mine = at(".omega", "tools", "mine");
      const run = (kernelReadableProtectedPaths: readonly string[]) => {
        const confinement = resolveSandboxShellConfinement({
          root: work,
          mode: "required",
          homeDirectory: home,
          kernelReadableProtectedPaths,
        });
        expect(confinement.active, confinement.inactiveReason).toBe(true);
        const script = tryAll(
          [
            path.join(mine, "server.mjs"),
            at(".omega", "connect.json"),
            at(".omega", "tools", "other", "key"),
            at(".aws", "credentials"),
          ],
          [
            path.join(mine, "new"),
            at(".omega", "new"),
            at(".omega", "tools", "new"),
            path.join(work, "new"),
          ],
        );
        const wrapped = applySandboxShellConfinement(confinement, process.execPath, ["-e", script]);
        const ran = spawnSync(wrapped.command, wrapped.args, {
          cwd: work,
          encoding: "utf8",
          timeout: 15_000,
        });
        expect(ran.status, ran.stderr).toBe(0);
        return JSON.parse(ran.stdout);
      };
      const wrote = [false, false, false, true];
      expect(run([])).toEqual({ read: [false, false, false, false], wrote });
      expect(run([mine])).toEqual({ read: [true, false, false, false], wrote });
    },
  );
  it.skipIf(process.platform !== "linux")(
    "is all a command can read of the store, and it cannot write there",
    (test) => {
      const probe = probeLinuxMountConfinement();
      if (!probe.ok) return test.skip(probe.reason);
      const mine = at(".omega", "tools", "mine");
      const nested = put(".omega", "tools", "mine", ".omega", "nested");
      const planned = plan([mine, at(".omega", "tools", "third")], {
        homeDirectories: [home, mine],
      });
      const paths = [
        path.join(mine, "server.mjs"),
        at(".omega", "connect.json"),
        at(".omega", "tools", "other", "key"),
        at(".aws", "credentials"),
        nested,
      ];
      const script = tryAll(paths, [
        path.join(mine, "new"),
        at(".omega", "new"),
        at(".omega", "tools", "new"),
        path.join(work, "new"),
      ]);
      const wrapped = linuxMountCommand(
        undefined,
        planned,
        probe,
        process.execPath,
        ["-e", script],
        { unshare: probe.unshare },
      );
      const ran = spawnSync(wrapped.command, wrapped.args, { encoding: "utf8", timeout: 15_000 });
      expect(ran.status, ran.stderr).toBe(0);
      expect(JSON.parse(ran.stdout)).toEqual({
        read: [true, false, false, false, false],
        wrote: [false, false, false, true],
      });
      expect(existsSync(at(".omega", "connect.json"))).toBe(true);
    },
  );
  it.skipIf(process.platform !== "linux")(
    "refuses the command when the directory is another one by then",
    (test) => {
      const probe = probeLinuxMountConfinement();
      if (!probe.ok) return test.skip(probe.reason);
      const mine = at(".omega", "tools", "mine");
      const planned = plan([mine]);
      rmSync(mine, { recursive: true });
      symlinkSync(at(".aws"), mine);
      const wrapped = linuxMountCommand(undefined, planned, probe, "/bin/echo", ["ran"], {
        unshare: probe.unshare,
      });
      const ran = spawnSync(wrapped.command, wrapped.args, { encoding: "utf8", timeout: 15_000 });
      expect(ran).toMatchObject({ status: 125, stdout: "" });
      expect(ran.stderr).toContain("readable path is, or is under, a symlink now");
    },
  );
});
