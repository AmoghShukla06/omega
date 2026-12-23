// Installing into a global npm prefix through a staging directory, on real directories in a temp folder. npm is a
// function that writes the files npm would; the omega it installs is a shell script, so every start check really runs.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir, hostname, tmpdir } from "node:os";
import path from "node:path";
import { writeNpmInstall } from "./npm-install.test-helper.js";
import {
  chatStartProblem,
  installStagedNpm,
  lowSpaceReason,
  npmCacheDir,
  npmPackageDir,
  npmRetiredPath,
  type StagedInstallSeams,
} from "./staged-install.js";

const PACKAGE = "@future-agi/omega";
const MB = 1024 * 1024;
const roots: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-staged-install-")));
  roots.push(root);
  return root;
}

function installed(): { root: string; prefix: string; scope: string; bin: string } {
  const root = scratch();
  const prefix = path.join(root, "prefix");
  writeNpmInstall(prefix, "1.0.0");
  return {
    root,
    prefix,
    scope: path.dirname(npmPackageDir(prefix, PACKAGE)),
    bin: path.join(prefix, "bin", "omega"),
  };
}

const roomy: StagedInstallSeams = {
  freeBytes: () => 10_000 * MB,
  publishedSize: async () => undefined,
};

function install(
  prefix: string,
  npm: (stagingPrefix: string, env: NodeJS.ProcessEnv) => string | undefined | void,
  seams: StagedInstallSeams = {},
  env: NodeJS.ProcessEnv = process.env,
  options: { readonly acceptMissing?: boolean } = {},
): ReturnType<typeof installStagedNpm> {
  return installStagedNpm({
    ...options,
    prefix,
    packageName: PACKAGE,
    env,
    runNpm: (staging, npmEnv) => npm(staging, npmEnv) ?? undefined,
    seams: { ...roomy, ...seams },
  });
}

const run = (bin: string, ...args: string[]): string =>
  spawnSync(bin, args, { encoding: "utf8" }).stdout.trim();

/** The old command runs and the scope directory holds nothing but the package. */
function expectOldCopy(at: ReturnType<typeof installed>): void {
  expect(run(at.bin, "--version")).toBe("1.0.0");
  expect(readdirSync(at.scope)).toEqual(["omega"]);
}

describe("installing a new version beside the installed one", () => {
  it("swaps the new copy in once it starts and its chat loads, and leaves nothing behind", async () => {
    const at = installed();
    let stagedWhileOldRan = "";
    const result = await install(at.prefix, (staging) => {
      writeNpmInstall(staging, "1.1.0");
      stagedWhileOldRan = run(at.bin, "--version");
    });
    expect(result).toEqual({ ok: true, version: "1.1.0", replaced: true });
    expect(stagedWhileOldRan).toBe("1.0.0"); // npm never worked on the installed copy
    expect(run(at.bin, "--version")).toBe("1.1.0");
    expect(readdirSync(at.scope)).toEqual(["omega"]);
    expect(readdirSync(path.join(at.prefix, "bin"))).toEqual(["omega"]);
  });

  it("follows the package when it renames the file its omega command runs", async () => {
    const at = installed();
    const result = await install(at.prefix, (staging) =>
      writeNpmInstall(staging, "1.1.0", { bin: "start.cjs" }),
    );
    expect(result.ok).toBe(true);
    expect(readlinkSync(at.bin)).toBe(`../lib/node_modules/${PACKAGE}/start.cjs`);
    expect(run(at.bin, "--version")).toBe("1.1.0");
  });

  it("changes nothing when npm fails, or installs the version that is already there", async () => {
    const failed = installed();
    expect(
      await install(failed.prefix, (staging) => {
        mkdirSync(path.join(staging, "lib", "half"), { recursive: true });
        return "npm failed (exit 228)";
      }),
    ).toEqual({ ok: false, reason: "npm failed (exit 228)", oldCopyKept: true, npmFailed: true });
    expectOldCopy(failed);
    const same = installed();
    expect(await install(same.prefix, (staging) => writeNpmInstall(staging, "1.0.0"))).toEqual({
      ok: true,
      version: "1.0.0",
      replaced: false,
    });
    expectOldCopy(same);
  });

  it("keeps the installed copy when the new one reports its version but its chat does not load", async () => {
    const at = installed();
    const result = await install(at.prefix, (staging) =>
      writeNpmInstall(staging, "1.1.0", {
        chat: "echo 'TypeError: resolveFlag is not a function' >&2; exit 1",
      }),
    );
    expect(result).toEqual({
      ok: false,
      oldCopyKept: true,
      npmFailed: false,
      reason:
        "the new copy starts, but its chat does not start (TypeError: resolveFlag is not a function)",
    });
    expectOldCopy(at);
  });

  it("keeps the installed copy when the new one's chat exits 0 without a word, as a file cut short does", async () => {
    const at = installed();
    const result = await install(at.prefix, (staging) =>
      writeNpmInstall(staging, "1.1.0", { chat: "exit 0" }),
    );
    expect(result.ok ? "" : result.reason).toBe("the new copy starts, but its chat prints nothing");
    expectOldCopy(at);
  });

  it("keeps the installed copy when the new one does not start or is another version", async () => {
    for (const [versionLine, reason] of [
      ["exit 1", "the new copy does not start"],
      ["echo 11.1.0", "the new copy reported 11.1.0, not 1.1.0"],
    ] as const) {
      const at = installed();
      const result = await install(at.prefix, (staging) =>
        writeNpmInstall(staging, "1.1.0", { versionLine }),
      );
      expect(result).toEqual({ ok: false, reason, oldCopyKept: true, npmFailed: false });
      expectOldCopy(at);
    }
  });

  it("keeps the installed copy when npm exits 0 with fewer bytes than the registry published", async () => {
    const at = installed();
    const result = await install(at.prefix, (staging) => writeNpmInstall(staging, "1.1.0"), {
      publishedSize: async (name, version) => {
        expect([name, version]).toEqual([PACKAGE, "1.1.0"]);
        return { files: 3, bytes: 5000 };
      },
    });
    expect(result.ok ? "" : result.reason).toMatch(
      /^npm wrote an incomplete copy \(2 of 3 files, \d+ of 5000 bytes\)/u,
    );
    expectOldCopy(at);
  });

  it("keeps the installed copy when npm left out an optional package that it has, unless a person asked for the version", async () => {
    const at = installed();
    writeNpmInstall(at.prefix, "1.0.0", { optional: ["browsers"] });
    const npm =
      (...installs: string[]) =>
      (staging: string): void =>
        writeNpmInstall(staging, "1.1.0", { optional: ["browsers", "other"], installs });
    expect(await install(at.prefix, npm())).toEqual({
      ok: false,
      reason: "npm left out browsers, which the installed copy has",
      oldCopyKept: true,
      npmFailed: false,
      missing: "browsers",
    });
    expectOldCopy(at);
    const asked = await install(at.prefix, npm(), {}, process.env, { acceptMissing: true });
    expect(asked).toEqual({ ok: true, version: "1.1.0", replaced: true, missing: "browsers" });
    // Without it installed there is nothing left to lose, so nobody has to ask again.
    const next = await install(at.prefix, (staging) =>
      writeNpmInstall(staging, "1.2.0", { optional: ["browsers"], installs: [] }),
    );
    expect(next).toEqual({ ok: true, version: "1.2.0", replaced: true });
  });

  it("asks the registry for the published size of a scoped package at one address", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      asked.push(url);
      return Response.json({ dist: { fileCount: 3, unpackedSize: 5000 } });
    });
    const at = installed();
    const result = await installStagedNpm({
      prefix: at.prefix,
      packageName: PACKAGE,
      env: process.env,
      runNpm: (staging) => void writeNpmInstall(staging, "1.1.0"),
      seams: { freeBytes: () => 10_000 * MB },
    });
    expect(asked).toEqual(["https://registry.npmjs.org/%40future-agi%2Fomega/1.1.0"]);
    expect(result.ok ? "" : result.reason).toContain("npm wrote an incomplete copy");
    expectOldCopy(at);
  });

  it.each([".", ".."])(
    "keeps the installed copy, and asks for no size, when the new one's version is %j",
    async (version) => {
      const fetched = vi.fn();
      vi.stubGlobal("fetch", fetched);
      const at = installed();
      const result = await installStagedNpm({
        prefix: at.prefix,
        packageName: PACKAGE,
        env: process.env,
        runNpm: (staging) => void writeNpmInstall(staging, version, { versionLine: "echo 1.1.0" }),
        seams: { freeBytes: () => 10_000 * MB },
      });
      expect(fetched).not.toHaveBeenCalled();
      expect(result).toEqual({
        ok: false,
        reason: `the new copy reported 1.1.0, not ${version}`,
        oldCopyKept: true,
        npmFailed: false,
      });
      expectOldCopy(at);
    },
  );

  it("puts the old copy back when the new one starts in staging but not from its place", async () => {
    const at = installed();
    const live = npmPackageDir(at.prefix, PACKAGE);
    const result = await install(at.prefix, (staging) =>
      writeNpmInstall(staging, "1.1.0", {
        bin: "start.cjs",
        versionLine: `case "$0" in ${at.prefix}/bin/*) exit 1;; esac; echo 1.1.0`,
      }),
    );
    expect(result.ok ? "" : result.reason).toContain("did not start from its place");
    expect(readlinkSync(at.bin)).toBe(`../lib/node_modules/${PACKAGE}/omega-launch.cjs`);
    expect(readFileSync(path.join(live, "package.json"), "utf8")).toContain("1.0.0");
    expectOldCopy(at);
  });

  it("keeps the old copy and says where it is when it cannot be put back", async () => {
    const at = installed();
    // Started from its place, the new copy fails and makes the scope directory read-only.
    const result = await install(at.prefix, (staging) =>
      writeNpmInstall(staging, "1.1.0", {
        versionLine: `case "$0" in ${at.prefix}/bin/*) chmod 555 ${at.scope}; exit 1;; esac; echo 1.1.0`,
      }),
    );
    chmodSync(at.scope, 0o755);
    expect(result).toMatchObject({ ok: false, oldCopyKept: false });
    const kept = /It is in (\S+); move it to (\S+)$/u.exec(result.ok ? "" : result.reason);
    expect(kept?.[2]).toBe(npmPackageDir(at.prefix, PACKAGE));
    rmSync(kept![2]!, { recursive: true, force: true });
    renameSync(kept![1]!, kept![2]!);
    expect(run(at.bin, "--version")).toBe("1.0.0");
  });

  it("asks once more when the new copy is ready, and keeps the old one when the answer is no", async () => {
    const at = installed();
    const asked: string[] = [];
    const attempt = (answer: string | undefined): ReturnType<typeof installStagedNpm> =>
      installStagedNpm({
        prefix: at.prefix,
        packageName: PACKAGE,
        env: process.env,
        runNpm: (staging) => {
          asked.push("npm");
          writeNpmInstall(staging, "1.1.0");
          return undefined;
        },
        beforeSwap: () => {
          asked.push(run(at.bin, "--version"));
          return answer;
        },
        seams: roomy,
      });
    expect(await attempt("a chat is open")).toEqual({
      ok: false,
      reason: "a chat is open",
      oldCopyKept: true,
      npmFailed: false,
    });
    expectOldCopy(at);
    expect((await attempt(undefined)).ok).toBe(true);
    expect(asked).toEqual(["npm", "1.0.0", "npm", "1.0.0"]);
  });

  it("replaces a copy that holds a folder of another account, and deletes all of the old one that it may", async (test) => {
    if (process.getuid?.() === 0) test.skip(); // root may read and delete everything
    const at = installed();
    const live = npmPackageDir(at.prefix, PACKAGE);
    // As two accounts on one prefix make it: each launcher keeps its process id in a folder of its own account.
    const closed = (name: string, ...files: string[]): void => {
      mkdirSync(path.join(live, name));
      for (const file of files) writeFileSync(path.join(live, name, file), "");
      chmodSync(path.join(live, name), 0);
    };
    closed("a-empty");
    closed("m-sessions", "4242");
    const result = await install(at.prefix, (staging) => writeNpmInstall(staging, "1.1.0"));
    expect(result).toMatchObject({ ok: true, version: "1.1.0", replaced: true });
    expect(run(at.bin, "--version")).toBe("1.1.0");
    const [left] = readdirSync(at.scope).filter((name) => name !== "omega");
    const kept = path.join(at.scope, left!, "previous");
    expect(readdirSync(path.join(at.scope, left!)).sort()).toEqual(["owner", "previous"]);
    expect(readdirSync(kept)).toEqual(["m-sessions"]);
    chmodSync(path.join(kept, "m-sessions"), 0o755); // for the clean-up after this test
  });

  it("replaces a copy whose folder this account may not write, and says where the old one still is", async (test) => {
    if (process.getuid?.() === 0) test.skip(); // root may write it
    const at = installed();
    const live = npmPackageDir(at.prefix, PACKAGE);
    chmodSync(live, 0o555); // as root's `npm i -g` leaves it for everyone else
    // The new copy does not start from its place: the old one comes back, just as it was.
    const failed = await install(at.prefix, (staging) =>
      writeNpmInstall(staging, "1.1.0", {
        versionLine: `case "$0" in ${at.prefix}/bin/*) exit 1;; esac; echo 1.1.0`,
      }),
    );
    expect(failed).toMatchObject({ ok: false, oldCopyKept: true });
    expectOldCopy(at);
    expect(statSync(live).mode & 0o777).toBe(0o555);

    const result = await install(at.prefix, (staging) => writeNpmInstall(staging, "1.1.0"));
    expect(result).toMatchObject({ ok: true, version: "1.1.0", replaced: true });
    expect(run(at.bin, "--version")).toBe("1.1.0");
    const left = result.ok ? result.leftover! : "";
    expect(readdirSync(at.scope).sort()).toEqual([path.basename(left), "omega"]);
    expect(readFileSync(path.join(left, "package.json"), "utf8")).toContain("1.0.0");
    // The new copy is the user's own, so the next update moves it and deletes it.
    const next = await install(at.prefix, (staging) => writeNpmInstall(staging, "1.2.0"));
    expect(next).toEqual({ ok: true, version: "1.2.0", replaced: true });
    chmodSync(left, 0o755);
  });

  it("keeps a version that was installed while it ran, newer or older than its own", async () => {
    for (const meanwhile of ["1.2.0", "0.9.0"]) {
      const at = installed();
      const result = await install(at.prefix, (staging) => writeNpmInstall(staging, "1.1.0"), {
        // Asked for after npm has finished: the last moment before the new copy is checked.
        publishedSize: async () => void writeNpmInstall(at.prefix, meanwhile),
      });
      expect(result).toEqual({
        ok: false,
        reason: `omega ${meanwhile} was installed while this ran`,
        oldCopyKept: true,
        npmFailed: false,
      });
      expect(run(at.bin, "--version")).toBe(meanwhile);
      expect(readdirSync(at.scope)).toEqual(["omega"]);
    }
    const at = installed();
    const live = npmPackageDir(at.prefix, PACKAGE);
    const half = await install(at.prefix, (staging) => writeNpmInstall(staging, "1.1.0"), {
      publishedSize: async () => void rmSync(path.join(live, "package.json")), // an npm is replacing it now
    });
    expect(half).toMatchObject({ ok: false, reason: `${live} was changed while this ran` });
    expect(existsSync(path.join(live, "omega-launch.cjs"))).toBe(true);
    // An older version than the installed one is fine when nothing changed: that is what a rollback installs.
    const back = installed();
    expect(
      await install(back.prefix, (staging) => writeNpmInstall(staging, "0.9.0")),
    ).toMatchObject({ ok: true, version: "0.9.0" });
  });

  it("does not replace an omega command that npm did not make", async () => {
    const at = installed();
    rmSync(at.bin);
    writeFileSync(at.bin, "#!/bin/sh\necho mine\n", { mode: 0o755 });
    const result = await install(at.prefix, (staging) => writeNpmInstall(staging, "1.1.0"));
    expect(result.ok ? "" : result.reason).toContain("is not the link npm made");
    expect(run(at.bin)).toBe("mine");
    expect(readdirSync(at.scope)).toEqual(["omega"]);
  });

  it("keeps npm on the prefix's own etc/npmrc, unless the user names another", async () => {
    const at = installed();
    const seen: (string | undefined)[] = [];
    const npm = (staging: string, env: NodeJS.ProcessEnv): void => {
      seen.push(env["npm_config_globalconfig"]);
      writeNpmInstall(staging, "1.0.0");
    };
    // `npx vitest` exports npm's own settings; a shell does not.
    const { npm_config_globalconfig: _, ...env } = process.env;
    await install(at.prefix, npm, {}, env);
    mkdirSync(path.join(at.prefix, "etc"));
    writeFileSync(path.join(at.prefix, "etc", "npmrc"), "registry=http://127.0.0.1:9/\n");
    await install(at.prefix, npm, {}, env);
    await install(at.prefix, npm, {}, { ...env, npm_config_globalconfig: "/theirs" });
    expect(seen).toEqual([undefined, path.join(at.prefix, "etc", "npmrc"), "/theirs"]);
  });
});

describe("the chat start check", () => {
  it("runs a real chat away from the user's omega home, settings and working directory", () => {
    const root = scratch();
    const bin = path.join(root, "omega");
    writeFileSync(bin, `#!/bin/sh\n{ echo "$@"; pwd; env; } > ${root}/seen; echo ready\n`, {
      mode: 0o755,
    });
    const env = {
      ...process.env,
      OMEGA_HOME: "/theirs",
      OMEGA_MODEL: "theirs",
      OMEGA_SESSION_STORE: "/theirs/sessions",
    };
    expect(chatStartProblem(bin, env)).toBeUndefined();
    const seen = readFileSync(path.join(root, "seen"), "utf8").split("\n");
    expect(seen[0]).toBe("chat --backend echo");
    expect(seen.join("\n")).not.toContain("theirs");
    expect(
      seen
        .filter((line) => /^OMEGA_|^DO_NOT/u.test(line))
        .map((line) => line.split("=")[0])
        .sort(),
    ).toEqual([
      "DO_NOT_TRACK",
      "OMEGA_HOME",
      "OMEGA_NO_AUTO_UPDATE",
      "OMEGA_NO_UPDATE_CHECK",
      "OMEGA_TELEMETRY",
    ]);
    expect(existsSync(seen[1]!)).toBe(false); // its scratch directory is gone
  });
});

describe("the free space check", () => {
  it("refuses before npm runs, and says how much is needed and free", async () => {
    const at = installed();
    writeFileSync(path.join(npmPackageDir(at.prefix, PACKAGE), "big"), Buffer.alloc(10 * MB, 1));
    let ran = false;
    const env = { ...process.env, npm_config_cache: path.join(at.root, "not", "made", "yet") };
    const npm = (staging: string): void => {
      ran = true;
      writeNpmInstall(staging, "1.1.0");
    };
    const refused = await install(at.prefix, npm, { freeBytes: () => 19.5 * MB }, env);
    expect(refused).toEqual({
      ok: false,
      oldCopyKept: true,
      npmFailed: false,
      reason: `it needs about 21 MB free on the disk that holds ${at.scope}, and 19 MB is free`,
    });
    expect(ran).toBe(false);
    expectOldCopy(at);
    expect((await install(at.prefix, npm, { freeBytes: () => 21 * MB }, env)).ok).toBe(true);
  });

  it("looks at the disk npm really caches on: its environment, the user's npmrc, the prefix's, its default", () => {
    const root = scratch();
    const userconfig = path.join(root, "npmrc");
    const env = { npm_config_userconfig: userconfig, DISK: "/big" };
    const found = [npmCacheDir(env, root)];
    mkdirSync(path.join(root, "etc"));
    writeFileSync(path.join(root, "etc", "npmrc"), 'cache = "/of/the prefix"\n');
    found.push(npmCacheDir(env, root));
    writeFileSync(userconfig, "cache-min=5\ncache=/first\ncache=${DISK}/npm\r\n;cache=/comment\n");
    found.push(npmCacheDir(env, root));
    found.push(npmCacheDir({ ...env, npm_config_cache: "/env" }, root));
    writeFileSync(userconfig, "cache=~/npm-cache\n");
    found.push(npmCacheDir(env, root));
    writeFileSync(userconfig, "cache=${NOT_SET}/npm\n");
    found.push(npmCacheDir(env, root));
    expect(found).toEqual([
      path.join(homedir(), ".npm"),
      "/of/the prefix",
      "/big/npm",
      "/env",
      path.join(homedir(), "npm-cache"),
      "/of/the prefix",
    ]);
  });

  it("does not refuse when the free space or the installed size cannot be read", () => {
    const at = installed();
    expect(lowSpaceReason(at.scope, at.root, () => undefined)).toBeUndefined();
    expect(lowSpaceReason(path.join(at.scope, "absent"), at.root, () => 0)).toBeUndefined();
  });
});

describe("leftovers of updates that were stopped", () => {
  const DEAD_PID = 2 ** 22 + 1; // above every platform's highest pid
  const mark = `omega update staging directory on ${hostname()}\n`;

  function staging(scope: string, pid: number, owner: string | undefined): string {
    const dir = path.join(scope, `.omega-update-${pid}-abc123`);
    mkdirSync(path.join(dir, "lib"), { recursive: true });
    if (owner !== undefined) writeFileSync(path.join(dir, "owner"), owner);
    return path.basename(dir);
  }

  it("removes its own staging directories once their process is gone, and nothing it cannot prove is its own", async () => {
    const at = installed();
    const gone = staging(at.scope, DEAD_PID, mark);
    const kept = [
      staging(at.scope, process.ppid, mark), // still running
      staging(at.scope, DEAD_PID + 1, undefined), // no marker
      staging(at.scope, DEAD_PID + 2, "omega update staging directory on another-machine\n"),
      ".omega-AAAAAAAA", // named like npm's, but not the name npm gives this package
    ];
    mkdirSync(path.join(at.scope, ".omega-AAAAAAAA"));
    const linked = `.omega-update-${DEAD_PID + 3}-abc123`;
    symlinkSync(path.join(at.scope, kept[0]!), path.join(at.scope, linked));
    await install(at.prefix, () => "npm failed (exit 1)");
    expect(readdirSync(at.scope).sort()).toEqual([...kept, linked, "omega"].sort());
    expect(existsSync(path.join(at.scope, gone))).toBe(false);
  });

  it("still knows its own directory after a clean-up that was stopped half way, and removes the rest", async () => {
    const at = installed();
    // One entry of each directory cannot be deleted. Its name and age decide how far a plain recursive delete gets.
    const stopped = Array.from({ length: 12 }, (_, i) => {
      const dir = path.join(at.scope, `.omega-update-${DEAD_PID + i}-abc123`);
      mkdirSync(dir);
      if (i % 2 === 0) writeFileSync(path.join(dir, "owner"), mark);
      const locked = path.join(dir, `${String.fromCharCode(97 + i * 2)}-previous`);
      mkdirSync(locked);
      writeFileSync(path.join(locked, "file"), "x");
      if (i % 2 === 1) writeFileSync(path.join(dir, "owner"), mark);
      chmodSync(locked, 0o555);
      return { dir, locked };
    });
    await install(at.prefix, () => "npm failed (exit 1)");
    expect(stopped.map(({ dir }) => readFileSync(path.join(dir, "owner"), "utf8"))).toEqual(
      stopped.map(() => mark),
    );
    for (const { locked } of stopped) chmodSync(locked, 0o755);
    await install(at.prefix, () => "npm failed (exit 1)");
    expectOldCopy(at);
  });

  it("names npm's moved-aside copy as npm does", () => {
    // What retire-path.js of npm 10.9.9 returns for this path.
    expect(npmRetiredPath("/usr/local/lib/node_modules/@future-agi/omega")).toBe(
      "/usr/local/lib/node_modules/@future-agi/.omega-cEhiL2N2",
    );
  });

  it("removes npm's moved-aside copy and link only when they are old and belong to this package", async () => {
    const at = installed();
    const copy = npmRetiredPath(npmPackageDir(at.prefix, PACKAGE));
    const link = npmRetiredPath(at.bin);
    const make = (name: string, target: string): void => {
      rmSync(copy, { recursive: true, force: true });
      rmSync(link, { force: true });
      mkdirSync(copy);
      writeFileSync(path.join(copy, "package.json"), JSON.stringify({ name }));
      symlinkSync(target, link);
    };
    const there = (): boolean[] =>
      [copy, link].map((file) => {
        try {
          return readlinkSync(file).length > 0;
        } catch {
          return existsSync(file);
        }
      });
    const attempt = async (hoursLater: number): Promise<boolean[]> => {
      const now = Date.now;
      Date.now = () => now() + hoursLater * 60 * 60 * 1000;
      try {
        await install(at.prefix, () => "npm failed (exit 1)");
      } finally {
        Date.now = now;
      }
      return there();
    };
    const ours = `../lib/node_modules/${PACKAGE}/omega-launch.cjs`;
    make(PACKAGE, ours);
    utimesSync(copy, 1, 1); // an old mtime proves nothing: npm's rename keeps it
    expect(await attempt(0)).toEqual([true, true]); // an npm may be using them now
    expect(await attempt(2)).toEqual([false, false]);
    make("another-omega", "../lib/node_modules/another-omega/omega.js");
    expect(await attempt(2)).toEqual([true, true]);
    // A copy an update moved aside itself: the same rules, and not while that update runs.
    const beside = (pid: number, name: string): string => {
      const dir = path.join(at.scope, `.omega-update-${pid}-abc123.previous`);
      mkdirSync(dir);
      writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name }));
      return dir;
    };
    const gone = beside(DEAD_PID, PACKAGE);
    const kept = [beside(process.ppid, PACKAGE), beside(DEAD_PID + 1, "another-omega")];
    await attempt(0);
    expect([gone, ...kept].map((dir) => existsSync(dir))).toEqual([true, true, true]);
    // Another account's, even where this one may delete it.
    const { getuid } = process;
    if (getuid === undefined) return; // Windows
    process.getuid = () => getuid() + 1;
    await attempt(2);
    process.getuid = getuid;
    expect([gone, ...kept].map((dir) => existsSync(dir))).toEqual([true, true, true]);
    await attempt(2);
    expect([gone, ...kept].map((dir) => existsSync(dir))).toEqual([false, true, true]);
  });
});
