// `omega update` and `omega update rollback` for a registry (npm) install, with a fake npm on PATH that logs its
// argv and a temp prefix; no real npm install ever runs. The fake npm's directory is the ONLY PATH entry the CLI
// sees, so if it cannot run, the spawn fails instead of falling through to a real npm.
import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { autoUpdateLockPath } from "./auto-update.js";
import { runUpdateCommand, type InstallMethod } from "./update-command.js";
import { npmRollbackLine } from "./registry-rollback.js";
import type { PackageManagerSeams } from "./package-manager-update.js";

const PACKAGE = "futureagi-omega";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Fixture {
  readonly home: string;
  readonly prefix: string;
  readonly packageRoot: string;
  readonly log: string;
  readonly env: NodeJS.ProcessEnv;
}

/** A global-install layout (<prefix>/lib/node_modules/<package>), an OMEGA_HOME, and a fake npm first on PATH. */
function fixture(prefixName = "prefix"): Fixture {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "registry-rollback-")));
  roots.push(root);
  const home = path.join(root, "home");
  const prefix = path.join(root, prefixName);
  const packageRoot = path.join(prefix, "lib", "node_modules", PACKAGE);
  mkdirSync(home, { recursive: true });
  mkdirSync(packageRoot, { recursive: true });
  const bin = path.join(root, "fakebin");
  mkdirSync(bin, { recursive: true });
  const log = path.join(root, "npm-argv.log");
  const npm = path.join(bin, "npm");
  writeFileSync(
    npm,
    [
      "#!/bin/sh",
      // Its own tools only (mkdir, chmod); the CLI's PATH holds nothing but this directory.
      "PATH=/usr/bin:/bin; export PATH",
      'printf "%s\\n" "$@" > "$FAKE_NPM_LOG"',
      'if [ -n "$FAKE_NPM_FAIL" ]; then echo "npm error code EACCES" >&2; echo "npm error path /usr/lib" >&2; exit 243; fi',
      // An error line carrying a terminal escape (OSC set-title, ended by BEL).
      "if [ -n \"$FAKE_NPM_FAIL_ESC\" ]; then printf 'npm error \\033]0;title\\007 code EACCES\\n' >&2; exit 243; fi",
      'while [ "$#" -gt 0 ]; do if [ "$1" = "--prefix" ]; then PREFIX="$2"; fi; LAST="$1"; shift; done',
      // The restored bin reports FAKE_OMEGA_VERSION when set, otherwise the version npm was asked for.
      'VERSION="${FAKE_OMEGA_VERSION:-${LAST##*@}}"',
      'ASKED="${LAST##*@}"; [ "$ASKED" = latest ] && ASKED="$VERSION"',
      'NAME="${LAST%@*}"; PACKAGE="$PREFIX/lib/node_modules/$NAME"',
      'mkdir -p "$PREFIX/bin" "$PACKAGE"',
      'printf \'{"name":"%s","version":"%s"%s}\' "$NAME" "$ASKED" "$FAKE_MANIFEST_MORE" > "$PACKAGE/package.json"',
      'printf "#!/bin/sh\\necho %s\\n" "$VERSION" > "$PACKAGE/omega.sh"',
      'chmod +x "$PACKAGE/omega.sh"',
      'ln -sf "../lib/node_modules/$NAME/omega.sh" "$PREFIX/bin/omega"',
      ""
    ].join("\n")
  );
  chmodSync(npm, 0o755);
  const env: NodeJS.ProcessEnv = { OMEGA_HOME: home, PATH: bin, FAKE_NPM_LOG: log };
  return { home, prefix, packageRoot, log, env };
}

/** Replace the history file with entries written by hand (as a tampered or hostile file would be). */
function writeHistory(f: Fixture, entries: readonly { packageName: string; version: string; prefix: string }[]): void {
  writeFileSync(path.join(f.home, "registry-install-history.json"), `${JSON.stringify({ entries: entries.map((entry) => ({ ...entry, recordedAt: 1 })) })}\n`);
}

const method = (version: string, prefix?: string): InstallMethod => ({ kind: "npm-registry", packageName: PACKAGE, version, ...(prefix !== undefined ? { prefix } : {}) });

/** `omega update` (and rollback) for the fixture's global install; the registry says 2.0.0 is the latest. */
async function run(args: readonly string[], f: Fixture, version: string, extraEnv: NodeJS.ProcessEnv = {}, seams: PackageManagerSeams = {}): Promise<{ code: number; text: string }> {
  let text = "";
  const code = await runUpdateCommand(
    args,
    { env: { ...f.env, ...(args[0] === "rollback" ? {} : { FAKE_OMEGA_VERSION: "2.0.0" }), ...extraEnv }, stdout: { write: (value: string) => { text += value; return true; } } },
    method(version, f.prefix),
    { registryPackageRoot: f.packageRoot, fetchLatestVersion: async () => "2.0.0", packageManager: { publishedSize: async () => undefined, ...seams } }
  );
  return { code, text };
}

/** npm's logged argv, with the staging directory it was given as `<staging>`; it must sit beside the package. */
const npmArgv = (f: Fixture): string[] =>
  readFileSync(f.log, "utf8").trimEnd().split("\n").map((arg) => arg.replace(/^(.*)\/\.omega-update-\d+-\w{6}$/u, (_, dir: string) => (dir === path.dirname(f.packageRoot) ? "<staging>" : arg)));
const historyFiles = (f: Fixture): string[] => {
  const dir = f.home;
  return ["registry-install-history.json"].map((name) => path.join(dir, name)).filter((file) => existsSync(file));
};
const history = (f: Fixture): { entries: { packageName: string; version: string; prefix: string }[] } => JSON.parse(readFileSync(historyFiles(f)[0]!, "utf8"));

describe("registry install: omega update records what it will replace", () => {
  it("records the package, version and npm prefix, prints the npm command, runs it for that prefix and confirms the new version", async () => {
    const f = fixture();
    const { code, text } = await run([], f, "1.0.0");
    expect(code, text).toBe(0);
    expect(npmArgv(f)).toEqual(["i", "-g", "--prefix", "<staging>", `${PACKAGE}@latest`]);
    expect(text).toContain(`$ npm ${readFileSync(f.log, "utf8").trimEnd().split("\n").join(" ")}\n`);
    expect(text).toContain("updated omega 1.0.0 → 2.0.0");
    expect(text).toContain("`omega update rollback --yes` puts 1.0.0 back");
    expect(history(f).entries).toEqual([expect.objectContaining({ packageName: PACKAGE, version: "1.0.0", prefix: f.prefix })]);
  });

  it("keeps the last five versions and does not repeat the newest", async () => {
    const f = fixture();
    for (const version of ["1.0.0", "1.0.0", "1.1.0", "1.2.0", "1.3.0", "1.4.0", "1.5.0"]) await run([], f, version);
    expect(history(f).entries.map((entry) => entry.version)).toEqual(["1.1.0", "1.2.0", "1.3.0", "1.4.0", "1.5.0"]);
  });
});

describe("registry install: omega update rollback", () => {
  async function updated(): Promise<Fixture> {
    const f = fixture();
    await run([], f, "1.0.0"); // recorded while 1.0.0 was installed; npm then installed 2.0.0
    rmSync(f.log, { force: true }); // the update's own npm run; each test below reads only the rollback's
    return f;
  }

  it("without --yes prints the exact npm command, runs nothing and exits 0", async () => {
    const f = await updated();
    const { code, text } = await run(["rollback"], f, "2.0.0");
    expect(code).toBe(0);
    // The sample in docs/public-docs/help/upgrading.md.
    expect(text.replace(f.prefix, "/usr/local")).toBe(
      [
        "omega update rollback — roll back to 1.0.0.",
        "  will run: npm i -g --prefix /usr/local futureagi-omega@1.0.0",
        "  npm fills a new copy beside the installed one, which it replaces once it starts.",
        "  dry run: add --yes to run it.",
        ""
      ].join("\n")
    );
    expect(existsSync(f.log)).toBe(false);
  });

  it("with --yes runs that argv without a shell and checks omega --version", async () => {
    const f = await updated();
    const { code, text } = await run(["rollback", "--yes"], f, "2.0.0");
    expect(code).toBe(0);
    expect(npmArgv(f)).toEqual(["i", "-g", "--prefix", "<staging>", `${PACKAGE}@1.0.0`]);
    expect(text).toContain("1.0.0");
    // The background npm update must not put back the version the user just left.
    expect(JSON.parse(readFileSync(path.join(f.home, "update-check.json"), "utf8"))).toMatchObject({ skippedVersion: "2.0.0", installedBy: "npm" });
  });

  it("names an omega that is still open after it put the earlier version back, and one it cannot see", async () => {
    for (const [others, line] of [
      [[4242], "  ! another omega process runs from this install. Restart it afterwards.\n"],
      [undefined, "  ! omega cannot tell whether another omega runs from this install. If it does, restart it afterwards.\n"],
      [[], ""]
    ] as const) {
      const f = await updated();
      const sessions = { otherInstallProcesses: () => others };
      expect((await run(["rollback"], f, "2.0.0", {}, sessions)).text).not.toContain("another omega");
      expect((await run(["rollback", "--yes"], f, "2.0.0", { FAKE_NPM_FAIL: "1" }, sessions)).text).not.toContain("another omega");
      const { code, text } = await run(["rollback", "--yes"], f, "2.0.0", {}, sessions);
      expect(code, text).toBe(0);
      expect(text.endsWith(`(omega --version confirms it).\n${line}`), text).toBe(true);
    }
  });

  it("refuses when the recorded prefix is not the prefix that owns this install", async () => {
    const f = await updated();
    const other = fixture("other-prefix");
    let text = "";
    const code = await runUpdateCommand(
      ["rollback", "--yes"],
      { env: { ...f.env }, stdout: { write: (value: string) => { text += value; return true; } } },
      method("2.0.0"),
      { registryPackageRoot: other.packageRoot }
    );
    expect(code).toBe(1);
    expect(text).toMatch(/prefix/u);
    expect(existsSync(f.log)).toBe(false);
  });

  it("exits 1 with npm's own error line and the manual command when npm fails", async () => {
    const f = await updated();
    const { code, text } = await run(["rollback", "--yes"], f, "2.0.0", { FAKE_NPM_FAIL: "1" });
    expect(code).toBe(1);
    expect(text).toContain("npm error code EACCES");
    expect(text).toContain(`npm i -g --prefix ${f.prefix} ${PACKAGE}@1.0.0`);
  });

  it("without room for the earlier version runs no npm and leaves the installed one", async () => {
    const f = await updated();
    writeFileSync(path.join(f.packageRoot, "chunk"), "x".repeat(1024 * 1024));
    const { code, text } = await run(["rollback", "--yes"], f, "2.0.0", {}, { freeBytes: () => 1024 * 1024 });
    expect(code).toBe(1);
    expect(text).toMatch(/not rolled back to 1\.0\.0: it needs about \d+ MB free on the disk that holds .*, and 1 MB is free\.\n {2}the installed version is unchanged\.\n/u);
    expect(existsSync(f.log)).toBe(false);
    expect(readFileSync(path.join(f.packageRoot, "package.json"), "utf8")).toContain("2.0.0");
  });
  it("goes back without an optional package npm leaves out, and says what does not work and how to put it back", async () => {
    const f = await updated();
    mkdirSync(path.join(f.packageRoot, "node_modules", "playwright"), { recursive: true });
    writeFileSync(path.join(f.packageRoot, "node_modules", "playwright", "package.json"), "{}");
    const { code, text } = await run(["rollback", "--yes"], f, "2.0.0", { FAKE_MANIFEST_MORE: ',"optionalDependencies":{"playwright":"1.0.0"}' });
    expect(text).toBe(
      "omega update rollback — rolled back to 1.0.0 (omega --version confirms it).\n" +
        "  ! npm left out playwright, so the browser tools do not work. When npm can install it again, this puts it back:\n" +
        `    npm i -g --prefix ${f.prefix} ${PACKAGE}@1.0.0\n`
    );
    expect(code).toBe(0);
  });

  it("goes back when this account may not write the package folder, and names the command that deletes the old copy", async (test) => {
    if (process.getuid?.() === 0) test.skip(); // root may write it
    const f = await updated();
    chmodSync(f.packageRoot, 0o555);
    const { code, text } = await run(["rollback", "--yes"], f, "2.0.0");
    const [left] = readdirSync(path.dirname(f.packageRoot)).filter((name) => name !== "omega");
    chmodSync(path.join(path.dirname(f.packageRoot), left!), 0o755);
    expect(text).toContain("rolled back to 1.0.0");
    expect(text).toContain(`this deletes it:\n    sudo rm -rf ${path.join(path.dirname(f.packageRoot), left!)}\n`);
    expect(code).toBe(0);
  });

  it("says which version it found when another one was installed while it ran", async () => {
    for (const [meanwhile, found] of [
      ["2.1.0", "omega 2.1.0 is installed now"],
      [undefined, "no complete omega is installed at this moment, as while an npm runs; check with `omega --version`"],
    ] as const) {
      const f = await updated();
      const manifest = path.join(f.packageRoot, "package.json");
      const publishedSize = async (): Promise<undefined> => {
        if (meanwhile === undefined) rmSync(manifest);
        else writeFileSync(manifest, JSON.stringify({ name: PACKAGE, version: meanwhile }));
        return undefined;
      };
      const { code, text } = await run(["rollback", "--yes"], f, "2.0.0", {}, { publishedSize });
      expect(text.endsWith(` while this ran.\n  ${found}.\n`), text).toBe(true);
      expect(text).not.toContain("unchanged");
      expect(code).toBe(1);
    }
  });

  it("waits its turn: while an update holds the lock it runs no npm, and it holds the lock itself while npm runs", async () => {
    const f = await updated();
    const lock = autoUpdateLockPath(f.env);
    mkdirSync(lock, { recursive: true });
    writeFileSync(path.join(lock, "owner.json"), JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    const refused = await run(["rollback", "--yes"], f, "2.0.0");
    expect(refused.code).toBe(1);
    expect(refused.text).toBe(
      `omega update rollback — not rolled back to 1.0.0: another omega update is running (${lock}).\n  the installed version is unchanged.\n`
    );
    expect(existsSync(f.log)).toBe(false);
    rmSync(lock, { recursive: true });
    const held: boolean[] = [];
    const publishedSize = async (): Promise<undefined> => { held.push(existsSync(lock)); return undefined; };
    expect((await run(["rollback", "--yes"], f, "2.0.0", {}, { publishedSize })).code).toBe(0);
    expect(held).toEqual([true]);
    expect(existsSync(lock)).toBe(false);
  });

  it("says plainly when update has recorded nothing to go back to", async () => {
    const f = fixture();
    const { code, text } = await run(["rollback", "--yes"], f, "2.0.0");
    expect(code).toBe(1);
    expect(text).toContain("recorded");
    expect(existsSync(f.log)).toBe(false);
  });

  it("with --yes and nothing recorded exits 1 even when the shipped release proof pack names a prior version", async () => {
    const f = fixture();
    // A release proof pack beside a stand-in entry script, found the way the running CLI finds its own.
    const entryDir = path.join(path.dirname(f.home), "entry", "bin");
    mkdirSync(entryDir, { recursive: true });
    writeFileSync(path.join(entryDir, "release-proof.json"), JSON.stringify({ receipts: { groundTruth: [{ kind: "release-meta", priorVersion: "0.9.0" }] } }));
    const savedEntry = process.argv[1];
    process.argv[1] = path.join(entryDir, "omega.js");
    try {
      const { code, text } = await run(["rollback", "--yes"], f, "2.0.0");
      expect(text).toContain("0.9.0");
      expect(code).toBe(1);
      expect(existsSync(f.log)).toBe(false);
    } finally {
      process.argv[1] = savedEntry as string;
    }
  });

  it("quotes a prefix holding a space and $ in the printed command, and hands it to npm as one argument", async () => {
    const f = fixture("pre fix$HOME");
    await run([], f, "1.0.0");
    rmSync(f.log, { force: true }); // the update's own npm run
    const dry = await run(["rollback"], f, "2.0.0");
    expect(dry.code).toBe(0);
    expect(dry.text).toContain(`will run: npm i -g --prefix '${f.prefix}' ${PACKAGE}@1.0.0`);
    expect(existsSync(f.log)).toBe(false);
    const done = await run(["rollback", "--yes"], f, "2.0.0");
    expect(done.code).toBe(0);
    expect(npmArgv(f)).toEqual(["i", "-g", "--prefix", "<staging>", `${PACKAGE}@1.0.0`]);
  });

  it("prints npm's error line with control characters escaped, never raw", async () => {
    const f = await updated();
    const { code, text } = await run(["rollback", "--yes"], f, "2.0.0", { FAKE_NPM_FAIL_ESC: "1" });
    expect(code).toBe(1);
    expect(text).toContain("\\x1b]0;title\\x07");
    expect(text.replaceAll("\n", "")).not.toMatch(/\p{Cc}/u);
  });

  it("takes only the exact recorded version from omega --version as confirmation, not a longer one containing it", async () => {
    const f = await updated();
    const { code, text } = await run(["rollback", "--yes"], f, "2.0.0", { FAKE_OMEGA_VERSION: "11.0.0" });
    expect(code).toBe(1);
    expect(text).toContain("reported 11.0.0");
  });
});

describe("registry install: a history entry omega did not write is refused when it is read", () => {
  // Every crafted value holds "evil", so the output can be checked for any trace of it.
  const crafted: readonly { readonly name: string; readonly packageName?: string; readonly version?: string; readonly prefix?: string }[] = [
    { name: "a URL spec", version: "https://evil.example/omega.tgz" },
    { name: "a git spec", version: "git+ssh://git@evil.example/omega.git" },
    { name: "a file: path", version: "file:../evil" },
    { name: "a tag", version: "evil-tag" },
    { name: "an npm: alias", version: "npm:evil@1.0.0" },
    { name: "a version starting with -", version: "--registry=https://evil.example" },
    { name: "shell text in the version", version: "1.0.0; echo evil" },
    { name: "terminal escapes in the version", version: "1.0.0\u001b]0;evil\u0007" },
    { name: "a relative prefix", prefix: "evil/prefix" },
    { name: "another package's name", packageName: "evil-omega" }
  ];
  const cases = crafted.flatMap((entry) => [false, true].map((yes) => ({ ...entry, yes })));

  it.each(cases)("refuses $name (--yes: $yes): exit 1, no npm, no command printed", async (entry) => {
    const f = fixture();
    writeHistory(f, [{ packageName: entry.packageName ?? PACKAGE, version: entry.version ?? "1.0.0", prefix: entry.prefix ?? f.prefix }]);
    const { code, text } = await run(entry.yes ? ["rollback", "--yes"] : ["rollback"], f, "2.0.0");
    expect(text).toContain("will not use");
    expect(text).toContain("nothing was run");
    expect(text).toContain("registry-install-history.json");
    expect(text).not.toMatch(/npm i(nstall)? /u);
    expect(text).not.toContain("evil");
    expect(code).toBe(1);
    expect(existsSync(f.log)).toBe(false);
  });

  it("refuses the whole record when any entry is bad, even an older one behind a good newest entry", async () => {
    const f = fixture();
    writeHistory(f, [
      { packageName: PACKAGE, version: "https://evil.example/omega.tgz", prefix: f.prefix },
      { packageName: PACKAGE, version: "1.0.0", prefix: f.prefix }
    ]);
    const { code, text } = await run(["rollback", "--yes"], f, "2.0.0");
    expect(text).toContain("will not use");
    expect(text).not.toMatch(/npm i(nstall)? /u);
    expect(text).not.toContain("evil");
    expect(code).toBe(1);
    expect(existsSync(f.log)).toBe(false);
  });
});

describe("npmRollbackLine on Windows", () => {
  it("leaves a plain Windows prefix bare and never single-quotes (cmd.exe has no single quotes)", () => {
    const entry = { packageName: "@omega/cli", version: "1.2.3", prefix: "C:\\Users\\dev\\AppData\\Roaming\\npm", recordedAt: 0 };
    expect(npmRollbackLine(entry, "win32")).toBe("npm i -g --prefix C:\\Users\\dev\\AppData\\Roaming\\npm @omega/cli@1.2.3");
    expect(npmRollbackLine({ ...entry, prefix: "C:\\Program Files\\npm" }, "win32")).toBe('npm i -g --prefix "C:\\Program Files\\npm" @omega/cli@1.2.3');
  });
});
