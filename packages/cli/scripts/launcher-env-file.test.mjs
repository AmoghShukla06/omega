import { execFile, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { renderOmegaLauncher } from "./launcher-env-file.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const cliDir = path.resolve(here, "..");
const bundleDir = path.join(cliDir, "dist-bundle");
const workspaceBin = path.join(cliDir, "bin", "omega.mjs");

function runCmd(command, args, { cwd, env }) {
  return spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: 60_000,
  });
}

describe("omega-launch.cjs --env-file and --env-file-if-exists handling", () => {
  let workDir;
  let stubDir;
  let stubLauncher;

  beforeAll(() => {
    workDir = mkdtempSync(path.join(tmpdir(), "omega-launcher-env-test-"));
    stubDir = path.join(workDir, "stub-bundle");
    mkdirSync(stubDir, { recursive: true });
    stubLauncher = path.join(stubDir, "omega-launch.cjs");
    const source = existsSync(path.join(bundleDir, "omega-launch.cjs"))
      ? readFileSync(path.join(bundleDir, "omega-launch.cjs"), "utf8")
      : renderOmegaLauncher({ minNodeMajor: 22, minNodeMinor: 18, minNodeVersion: "22.18" });
    writeFileSync(stubLauncher, source, "utf8");
    chmodSync(stubLauncher, 0o755);
    writeFileSync(
      path.join(stubDir, "omega.mjs"),
      [
        'const keys = ["OMEGA_TEST_A", "OMEGA_TEST_B", "OMEGA_TEST_C", "OMEGA_TEST_EXISTING", "OMEGA_TEST_EMPTY", "OMEGA_TEST_QUOTED", "OMEGA_TEST_SINGLE", "OMEGA_TEST_EXPORT"];',
        "const env = {};",
        "for (const k of keys) if (Object.hasOwn(process.env, k)) env[k] = process.env[k];",
        'process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), execArgv: process.execArgv, env }) + "\\n");',
      ].join("\n"),
      "utf8",
    );
  });

  afterAll(() => {
    if (workDir) {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  function baseEnv(extra = {}) {
    return { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: workDir, TMPDIR: workDir, ...extra };
  }

  it("keeps #!/usr/bin/env node as line 1 for Windows cmd-shim and Alpine portability", () => {
    const source = readFileSync(stubLauncher, "utf8");
    const firstLine = source.split(/\r?\n/, 1)[0] ?? "";
    expect(source.startsWith("#!/usr/bin/env node\n")).toBe(true);
    // npm cmd-shim 9.0.2 and @zkochan/cmd-shim 9.0.8 must both resolve prog="node". Their shebang
    // patterns, matched against this one line with whitespace spelled [ \t] so that no two adjacent
    // parts can match the same character.
    const npmCmdShim =
      /^#![ \t]*(?:\/usr\/bin\/env[ \t]+(?:-S[ \t]+)?((?:[^ \t=]+=[^ \t=]+[ \t]+)*))?([^ \t]+)(.*)$/;
    const pnpmCmdShim = /^#![ \t]*(?:\/usr\/bin\/env(?:[ \t]+-S)?)?[ \t]*([^ \t]+)(.*)$/;
    expect(firstLine.match(npmCmdShim)?.[2]).toBe("node");
    expect(firstLine.match(pnpmCmdShim)?.[1]).toBe("node");
  });

  it("loads leading --env-file <path> and --env-file=<path> with exact Node precedence without clobbering process.env", () => {
    const envA = path.join(workDir, "a.env");
    const envB = path.join(workDir, "b.env");
    writeFileSync(
      envA,
      [
        "# comment line",
        "OMEGA_TEST_A=from-a",
        "OMEGA_TEST_B=from-a",
        "OMEGA_TEST_EXISTING=from-a",
        "OMEGA_TEST_EMPTY=from-a",
        'OMEGA_TEST_QUOTED="line1\\nline2"',
        "OMEGA_TEST_SINGLE='literal=val'",
        "export OMEGA_TEST_EXPORT=exported-val # trailing comment",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(envB, "OMEGA_TEST_B=from-b\nOMEGA_TEST_C=from-b\n", "utf8");

    const res = runCmd(
      stubLauncher,
      ["--env-file", envA, `--env-file=${envB}`, "status", "--json"],
      {
        cwd: workDir,
        env: baseEnv({ OMEGA_TEST_EXISTING: "already-set", OMEGA_TEST_EMPTY: "" }),
      },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toBe("");
    const payload = JSON.parse(res.stdout);
    expect(payload.argv).toEqual(["status", "--json"]);
    expect(payload.execArgv).toEqual([]);
    expect(payload.env).toEqual({
      OMEGA_TEST_A: "from-a",
      OMEGA_TEST_B: "from-b",
      OMEGA_TEST_C: "from-b",
      OMEGA_TEST_EXISTING: "already-set",
      OMEGA_TEST_EMPTY: "",
      OMEGA_TEST_QUOTED: "line1\nline2",
      OMEGA_TEST_SINGLE: "literal=val",
      OMEGA_TEST_EXPORT: "exported-val",
    });
  });

  it("supports leading --env-file-if-exists for both existing and missing files", () => {
    const existing = path.join(workDir, "opt.env");
    const missing = path.join(workDir, "opt-missing.env");
    writeFileSync(existing, "OMEGA_TEST_A=from-opt\n", "utf8");

    const res = runCmd(
      process.execPath,
      [
        "--",
        stubLauncher,
        "--env-file-if-exists",
        missing,
        `--env-file-if-exists=${existing}`,
        "--version",
      ],
      { cwd: workDir, env: baseEnv() },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toBe("");
    const payload = JSON.parse(res.stdout);
    expect(payload.argv).toEqual(["--version"]);
    expect(payload.env).toEqual({ OMEGA_TEST_A: "from-opt" });
  });

  it("stops leading env-file parsing at bare -- and does not treat trailing args as flags", () => {
    const existing = path.join(workDir, "before-dash.env");
    const missing = path.join(workDir, "after-dash-missing.env");
    writeFileSync(existing, "OMEGA_TEST_A=before\n", "utf8");

    const res = runCmd(
      process.execPath,
      ["--", stubLauncher, "--env-file", existing, "--", "--env-file", missing],
      { cwd: workDir, env: baseEnv() },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toBe("");
    const payload = JSON.parse(res.stdout);
    expect(payload.argv).toEqual(["--", "--env-file", missing]);
    expect(payload.env).toEqual({ OMEGA_TEST_A: "before" });
  });

  it("preserves subcommand-scoped --env-file arguments without stripping or preloading host env", () => {
    const subEnv = path.join(workDir, "subcommand.env");
    writeFileSync(subEnv, "OMEGA_TEST_A=from-sub\n", "utf8");

    const res = runCmd(stubLauncher, ["deploy", "--local-docker", "--env-file", subEnv], {
      cwd: workDir,
      env: baseEnv(),
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toBe("");
    const payload = JSON.parse(res.stdout);
    expect(payload.argv).toEqual(["deploy", "--local-docker", "--env-file", subEnv]);
    expect(payload.env).toEqual({});
  });

  it("fails cleanly with exit 1 on missing required --env-file, empty path, or directory target", () => {
    const missing = path.join(workDir, "nope.env");
    const dirTarget = path.join(workDir, "env-dir");
    mkdirSync(dirTarget, { recursive: true });

    const cases = [
      {
        args: ["--", stubLauncher, "--env-file", missing, "--version"],
        expected: `omega: --env-file ${missing}: file not found`,
      },
      {
        args: ["--", stubLauncher, `--env-file=${missing}`, "--version"],
        expected: `omega: --env-file ${missing}: file not found`,
      },
      {
        args: ["--", stubLauncher, "deploy", "--env-file", missing],
        expected: `omega: --env-file ${missing}: file not found`,
      },
      {
        args: ["--", stubLauncher, "--env-file"],
        expected: "omega: --env-file requires a file path",
      },
      {
        args: ["--", stubLauncher, "--env-file="],
        expected: "omega: --env-file requires a file path",
      },
      {
        args: ["--", stubLauncher, "--env-file-if-exists"],
        expected: "omega: --env-file-if-exists requires a file path",
      },
      {
        args: ["--", stubLauncher, "--env-file-if-exists="],
        expected: "omega: --env-file-if-exists requires a file path",
      },
      {
        args: ["--", stubLauncher, "--env-file", dirTarget, "--version"],
        expected: `omega: --env-file ${dirTarget}:`,
      },
      {
        args: ["--", stubLauncher, "--env-file-if-exists", dirTarget, "--version"],
        expected: `omega: --env-file-if-exists ${dirTarget}:`,
      },
    ];

    for (const { args, expected } of cases) {
      const res = runCmd(process.execPath, args, { cwd: workDir, env: baseEnv() });
      expect(res.status, `args=${JSON.stringify(args)} stderr=${res.stderr}`).toBe(1);
      expect(res.stdout).toBe("");
      expect(res.stderr).toContain(expected);
    }
  });

  it("supports leading --env-file and --env-file-if-exists in the workspace bin (bin/omega.mjs)", () => {
    const envFile = path.join(workDir, "workspace.env");
    const missing = path.join(workDir, "workspace-missing.env");
    writeFileSync(envFile, "OMEGA_WORKSPACE_TEST=1\n", "utf8");

    const ok = runCmd(workspaceBin, ["--env-file", envFile, "--version"], {
      cwd: workDir,
      env: baseEnv(),
    });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);

    const opt = runCmd(
      process.execPath,
      ["--", workspaceBin, "--env-file-if-exists", missing, `--env-file=${envFile}`, "--version"],
      { cwd: workDir, env: baseEnv() },
    );
    expect(opt.status, opt.stderr).toBe(0);
    expect(opt.stdout.trim()).toBe(ok.stdout.trim());

    const fail = runCmd(
      process.execPath,
      ["--", workspaceBin, "--env-file", missing, "--version"],
      { cwd: workDir, env: baseEnv() },
    );
    expect(fail.status).toBe(1);
    expect(fail.stdout).toBe("");
    expect(fail.stderr).toContain(`omega: --env-file ${missing}: file not found`);
  });
});

describe("packed global npm install E2E with --env-file", () => {
  let e2eDir;
  let installedBin;

  beforeAll(() => {
    e2eDir = mkdtempSync(path.join(tmpdir(), "omega-npm-global-env-e2e-"));
    const packDir = path.join(e2eDir, "pack");
    const prefixDir = path.join(e2eDir, "prefix");
    const npmCache = path.join(e2eDir, "npm-cache");
    mkdirSync(packDir, { recursive: true });
    mkdirSync(prefixDir, { recursive: true });
    mkdirSync(npmCache, { recursive: true });

    let packSourceDir = bundleDir;
    if (!existsSync(path.join(bundleDir, "package.json"))) {
      // Fallback for workspace-only test runs before bundle.mjs has built dist-bundle/.
      packSourceDir = path.join(e2eDir, "thin-pkg");
      mkdirSync(packSourceDir, { recursive: true });
      const launcher = renderOmegaLauncher({
        minNodeMajor: 22,
        minNodeMinor: 18,
        minNodeVersion: "22.18",
      });
      writeFileSync(path.join(packSourceDir, "omega-launch.cjs"), launcher, "utf8");
      chmodSync(path.join(packSourceDir, "omega-launch.cjs"), 0o755);
      const distEntryUrl = pathToFileURL(path.join(cliDir, "dist", "index.js")).href;
      writeFileSync(
        path.join(packSourceDir, "omega.mjs"),
        `process.argv[1] = ${JSON.stringify(path.join(cliDir, "dist", "index.js"))};\nawait import(${JSON.stringify(distEntryUrl)});\n`,
        "utf8",
      );
      writeFileSync(
        path.join(packSourceDir, "package.json"),
        `${JSON.stringify({ name: "@future-agi/omega", version: "1.6.0", type: "module", bin: { omega: "./omega-launch.cjs" }, files: ["omega-launch.cjs", "omega.mjs"] }, null, 2)}\n`,
        "utf8",
      );
    }

    const npmEnv = {
      ...process.env,
      HOME: e2eDir,
      XDG_CONFIG_HOME: path.join(e2eDir, ".config"),
      NPM_CONFIG_CACHE: npmCache,
    };

    const packRes = runCmd(
      "npm",
      ["pack", "--json", "--ignore-scripts", "--pack-destination", packDir],
      { cwd: packSourceDir, env: npmEnv },
    );
    expect(packRes.status, packRes.stderr).toBe(0);
    const [{ filename }] = JSON.parse(packRes.stdout);
    const tarball = path.join(packDir, filename);

    const installRes = runCmd(
      "npm",
      [
        "install",
        "-g",
        "--offline",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--prefix",
        prefixDir,
        tarball,
      ],
      { cwd: e2eDir, env: npmEnv },
    );
    expect(installRes.status, installRes.stderr).toBe(0);
    installedBin =
      process.platform === "win32"
        ? path.join(prefixDir, "omega.cmd")
        : path.join(prefixDir, "bin", "omega");
  }, 120_000);

  afterAll(() => {
    if (e2eDir) {
      rmSync(e2eDir, { recursive: true, force: true });
    }
  });

  it("runs installed global bin with --env-file, --env-file=, and --env-file-if-exists", () => {
    const envFile1 = path.join(e2eDir, "one.env");
    const envFile2 = path.join(e2eDir, "two.env");
    const missingRequired = path.join(e2eDir, "required-missing.env");
    const missingOptional = path.join(e2eDir, "optional-missing.env");
    const customConfigDir = path.join(e2eDir, "from-env-config");
    writeFileSync(envFile1, `XDG_CONFIG_HOME=${customConfigDir}\nOMEGA_E2E_KEY=from-one\n`, "utf8");
    writeFileSync(envFile2, "OMEGA_E2E_KEY=from-two\n", "utf8");

    const baseEnv = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: e2eDir,
      TMPDIR: e2eDir,
      NO_COLOR: "1",
    };

    const v1 = runCmd(installedBin, ["--env-file", envFile1, "--version"], {
      cwd: e2eDir,
      env: baseEnv,
    });
    expect(v1.status, v1.stderr).toBe(0);
    expect(v1.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);

    if (process.platform !== "win32") {
      // Homebrew and install.sh run `node -- <launcher>`, so the launcher sees a missing env file
      // first. Through the bare `#!/usr/bin/env node` bin, Node reads --env-file before any script runs.
      const missing = runCmd(
        process.execPath,
        ["--", realpathSync(installedBin), "--env-file", missingRequired, "--version"],
        { cwd: e2eDir, env: baseEnv },
      );
      expect(missing.status).toBe(1);
      expect(missing.stdout).toBe("");
      expect(missing.stderr).toContain(`omega: --env-file ${missingRequired}: file not found`);
    }

    const v2 = runCmd(
      installedBin,
      [`--env-file=${envFile1}`, `--env-file=${envFile2}`, "--version"],
      {
        cwd: e2eDir,
        env: baseEnv,
      },
    );
    expect(v2.status, v2.stderr).toBe(0);
    expect(v2.stdout.trim()).toBe(v1.stdout.trim());

    const v3 = runCmd(installedBin, ["--env-file-if-exists", missingOptional, "--version"], {
      cwd: e2eDir,
      env: baseEnv,
    });
    expect(v3.status, v3.stderr).toBe(0);
    expect(v3.stdout.trim()).toBe(v1.stdout.trim());

    const authRes = runCmd(installedBin, ["--env-file", envFile1, "auth", "status", "--json"], {
      cwd: e2eDir,
      env: baseEnv,
    });
    expect(authRes.status, authRes.stderr).toBe(0);
    const authPayload = JSON.parse(authRes.stdout);
    expect(typeof authPayload).toBe("object");
    expect(authPayload).not.toBeNull();
  }, 60_000);
});

describe("omega-launch.cjs session markers behind a proxy", () => {
  it("empties a marker that a killed process with the same pid left, and touches no other session's", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-launcher-marker-"));
    try {
      const launcher = path.join(dir, "omega-launch.cjs");
      writeFileSync(
        launcher,
        renderOmegaLauncher({ minNodeMajor: 22, minNodeMinor: 18, minNodeVersion: "22.18" }),
      );
      writeFileSync(
        path.join(dir, "omega.mjs"),
        [
          'import { readdirSync, readFileSync } from "node:fs";',
          'const markers = new URL("./.omega-sessions/", import.meta.url);',
          "const all = Object.fromEntries(readdirSync(markers).map((pid) => [pid, readFileSync(new URL(pid, markers), 'utf8')]));",
          "process.stdout.write(JSON.stringify({ pid: process.pid, all }));",
        ].join("\n"),
      );
      // Two live processes' markers: a launcher that waits (a number) and a running Omega (empty).
      const sessions = path.join(dir, ".omega-sessions");
      mkdirSync(sessions);
      const waiting = String(process.pid);
      const running = String(process.ppid);
      writeFileSync(path.join(sessions, waiting), "4242");
      writeFileSync(path.join(sessions, running), "");
      const { HTTP_PROXY: _a, http_proxy: _b, https_proxy: _c, HTTPS_PROXY: _d, ...env } =
        process.env;
      // `exec` keeps the shell's pid, so the launcher starts on a pid that already has a marker.
      const result = runCmd(
        "/bin/sh",
        ["-c", 'printf 999999 > "$1/$$"; exec "$2" "$3"', "sh", sessions, process.execPath, launcher],
        { cwd: dir, env },
      );
      expect(result.status, result.stderr).toBe(0);
      const { pid, all } = JSON.parse(result.stdout);
      expect(all).toEqual({ [pid]: "", [waiting]: "4242", [running]: "" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it.each([
    ["see", 0o755],
    ["see and add", 0o775],
  ])("lets the other accounts of a shared install %s markers when they may do so in the package", (_, mode) => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-launcher-marker-"));
    try {
      const launcher = path.join(dir, "omega-launch.cjs");
      writeFileSync(
        launcher,
        renderOmegaLauncher({ minNodeMajor: 22, minNodeMinor: 18, minNodeVersion: "22.18" }),
      );
      writeFileSync(
        path.join(dir, "omega.mjs"),
        [
          'import { statSync } from "node:fs";',
          "process.stdout.write((statSync(new URL('./.omega-sessions', import.meta.url)).mode & 0o777).toString(8));",
        ].join("\n"),
      );
      chmodSync(dir, mode);
      const { HTTP_PROXY: _a, http_proxy: _b, https_proxy: _c, HTTPS_PROXY: _d, ...env } =
        process.env;
      const result = runCmd("/bin/sh", ["-c", 'umask 022; exec "$1" "$2"', "sh", process.execPath, launcher], {
        cwd: dir,
        env,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe(mode.toString(8));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("names its folder in the process title when it may leave no marker there", (test) => {
    if (process.getuid?.() === 0) test.skip(); // root may write everywhere
    const dir = mkdtempSync(path.join(realpathSync(tmpdir()), "omega-launcher-marker-"));
    try {
      const launcher = path.join(dir, "omega-launch.cjs");
      writeFileSync(
        launcher,
        renderOmegaLauncher({ minNodeMajor: 22, minNodeMinor: 18, minNodeVersion: "22.18" }),
      );
      writeFileSync(path.join(dir, "omega.mjs"), "process.stdout.write(process.title);");
      const { HTTP_PROXY: _a, http_proxy: _b, https_proxy: _c, HTTPS_PROXY: _d, ...env } =
        process.env;
      const title = () => {
        const result = runCmd(process.execPath, [launcher], { cwd: dir, env });
        expect(result.status, result.stderr).toBe(0);
        return result.stdout;
      };
      expect(title()).toBe("omega");
      chmodSync(path.join(dir, ".omega-sessions"), 0o555); // made by another account
      expect(title()).toBe(`omega ${dir}`);
      rmSync(path.join(dir, ".omega-sessions"), { recursive: true });
      chmodSync(dir, 0o555); // the package of another account
      expect(title()).toBe(`omega ${dir}`);
    } finally {
      chmodSync(dir, 0o755);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("keeps a title that names the launcher's folder when the CLI starts, and only that one", async () => {
    // Side by side and without blocking the test worker: each start loads the whole CLI from its source.
    const start = (title) =>
      promisify(execFile)(
        process.execPath,
        [
          `--title=${title}`,
          "--import",
          "tsx",
          "--import",
          "data:text/javascript,process.on('exit',()=>console.error('title='+process.title))",
          path.join(import.meta.dirname, "../src/index.ts"),
          "--version",
        ],
        { cwd: path.join(import.meta.dirname, ".."), env: process.env },
      );
    const [named, plain] = await Promise.all([start("omega /opt/omega"), start("node")]);
    expect(named.stderr).toContain("title=omega /opt/omega\n");
    expect(plain.stderr).toContain("title=omega\n");
  }, 60_000);
  it("run by root, gives its marker folder to the owner of the package", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-launcher-marker-"));
    try {
      const launcher = path.join(dir, "omega-launch.cjs");
      writeFileSync(
        launcher,
        renderOmegaLauncher({ minNodeMajor: 22, minNodeMinor: 18, minNodeVersion: "22.18" }),
      );
      writeFileSync(path.join(dir, "omega.mjs"), "");
      // The launcher believes it is root, and the change of owner is written down instead of done.
      writeFileSync(
        path.join(dir, "as-root.cjs"),
        [
          'const fs = require("node:fs");',
          'const own = fs.statSync(__dirname);',
          "process.getuid = () => Number(process.env.AS_UID);",
          "fs.lchownSync = (file, uid, gid) =>",
          '  process.stdout.write(JSON.stringify([require("node:path").relative(__dirname, file), uid === own.uid, gid === own.gid]));',
        ].join("\n"),
      );
      const { HTTP_PROXY: _a, http_proxy: _b, https_proxy: _c, HTTPS_PROXY: _d, ...env } =
        process.env;
      const start = (uid) => {
        rmSync(path.join(dir, ".omega-sessions"), { recursive: true, force: true });
        const result = runCmd(process.execPath, ["--require", path.join(dir, "as-root.cjs"), launcher], {
          cwd: dir,
          env: { ...env, AS_UID: String(uid) },
        });
        expect(result.status, result.stderr).toBe(0);
        return result.stdout;
      };
      expect(start(0)).toBe('[".omega-sessions",true,true]');
      expect(start(1000)).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("replaces a link at its marker path and leaves the file it points to alone, with and without a proxy", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-launcher-marker-"));
    try {
      const launcher = path.join(dir, "omega-launch.cjs");
      writeFileSync(
        launcher,
        renderOmegaLauncher({ minNodeMajor: 22, minNodeMinor: 18, minNodeVersion: "22.18" }),
      );
      writeFileSync(
        path.join(dir, "omega.mjs"),
        [
          'import { lstatSync, readFileSync } from "node:fs";',
          "const pid = Number(process.env.LAUNCHED_PID);",
          "const marker = new URL(`./.omega-sessions/${pid}`, import.meta.url);",
          "await new Promise((resolve) => setTimeout(resolve, 200));",
          "process.stdout.write(JSON.stringify({ file: lstatSync(marker).isFile(), text: readFileSync(marker, 'utf8') }));",
        ].join("\n"),
      );
      const sessions = path.join(dir, ".omega-sessions");
      mkdirSync(sessions);
      const target = path.join(dir, "keep.txt");
      writeFileSync(target, "keep me");
      const { HTTP_PROXY: _a, http_proxy: _b, https_proxy: _c, HTTPS_PROXY: _d, NODE_USE_ENV_PROXY: _e, ...env } =
        process.env;
      for (const [proxy, text] of [
        [{}, ""],
        [{ HTTPS_PROXY: "http://127.0.0.1:9" }, String(process.pid)],
      ]) {
        const result = runCmd(
          "/bin/sh",
          [
            "-c",
            'ln -s "$4" "$1/$$" && LAUNCHED_PID=$$ exec "$2" "$3"',
            "sh",
            sessions,
            process.execPath,
            launcher,
            target,
          ],
          { cwd: dir, env: { ...env, ...proxy } },
        );
        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({ file: true, text });
        expect(readFileSync(target, "utf8")).toBe("keep me");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("the launcher that only waits names the process that started it; the Omega below it has an empty marker", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-launcher-marker-"));
    try {
      const launcher = path.join(dir, "omega-launch.cjs");
      writeFileSync(
        launcher,
        renderOmegaLauncher({ minNodeMajor: 22, minNodeMinor: 18, minNodeVersion: "22.18" }),
      );
      writeFileSync(
        path.join(dir, "omega.mjs"),
        [
          'import { readFileSync } from "node:fs";',
          'const marker = (pid) => readFileSync(new URL(`./.omega-sessions/${pid}`, import.meta.url), "utf8");',
          "await new Promise((resolve) => setTimeout(resolve, 200));",
          "process.stdout.write(JSON.stringify({ own: marker(process.pid), parent: marker(process.ppid) }));",
        ].join("\n"),
      );
      const { HTTP_PROXY: _a, http_proxy: _b, https_proxy: _c, NODE_USE_ENV_PROXY: _d, ...env } =
        process.env;
      const result = runCmd(process.execPath, [launcher], {
        cwd: dir,
        env: { ...env, HTTPS_PROXY: "http://127.0.0.1:9" },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ own: "", parent: String(process.pid) });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
