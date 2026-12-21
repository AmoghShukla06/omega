// The test sign-in guard (scripts/lib/no-sign-in-guard.mjs), checked where it runs: inside vitest,
// through the same `import { spawn } from "node:child_process"` bindings product code uses.
// vitest.setup.ts installs it for every package; these tests prove a spawn that would open a browser,
// prompt for the Keychain, or start a real codex/claude is refused and recorded, while a stand-in in a
// temp directory still runs.
import { execSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  SIGN_IN_GUARD_REPORT_ENV,
  SignInBlockedError,
  classifyCommand,
  classifyShell,
  describeSignInViolations,
  signInGuardInstalled,
  signInGuardNodeOption,
  takeSignInViolations
} from "../../../scripts/lib/no-sign-in-guard.mjs";

/** A directory holding an executable `name` that prints a marker; returns the directory. */
function binDir(name: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-sign-in-guard-")));
  writeFileSync(path.join(dir, name), "#!/bin/sh\necho stand-in-ran\n");
  chmodSync(path.join(dir, name), 0o755);
  return dir;
}

/**
 * A directory with stand-in `open` and `xdg-open` that exit 3 and say so. Put first on PATH in the
 * tests that trigger an opener on purpose: if the guard ever stopped refusing, the stand-in would run
 * (and the test fail on its marker) instead of a real browser window opening.
 */
function standInOpeners(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-sign-in-guard-openers-")));
  for (const name of ["open", "xdg-open"]) {
    writeFileSync(path.join(dir, name), "#!/bin/sh\necho \"stand-in $(basename \"$0\") ran\" >&2\nexit 3\n");
    chmodSync(path.join(dir, name), 0o755);
  }
  return dir;
}

/** A Node child that opens a browser, swallows the refusal and carries on, like a best-effort opener. */
const NODE_CHILD_OPENS =
  "try { require('node:child_process').spawn('open', ['https://claude.ai/oauth/authorize?state=child'], { stdio: 'ignore' }); } catch {} console.log('child carried on');";

// Each test below triggers refusals on purpose; clear them so the setup's own afterEach stays green.
afterEach(() => {
  takeSignInViolations();
});

describe("test sign-in guard", () => {
  it("is installed by the shared vitest setup", () => {
    expect(signInGuardInstalled()).toBe(true);
  });

  it("refuses a browser opener through the ESM spawn binding, and records it even when caught", () => {
    let caught: unknown;
    try {
      // The shape of a best-effort opener: product code catches and carries on.
      spawn("open", ["https://claude.ai/oauth/authorize?state=x"], { stdio: "ignore", detached: true });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SignInBlockedError);
    const violations = takeSignInViolations();
    expect(violations).toEqual(["opens a browser (open https://claude.ai/oauth/authorize?state=x)"]);
    expect(describeSignInViolations(violations)).toMatch(/Inject the seam instead \(openBrowser/);
  });

  it("refuses xdg-open, cmd /c start and a Keychain read", () => {
    expect(() => spawnSync("xdg-open", ["https://auth.openai.com/"])).toThrow(SignInBlockedError);
    expect(() => spawnSync("cmd", ["/c", "start", "", "https://x"])).toThrow(SignInBlockedError);
    expect(() => spawnSync("security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"])).toThrow(
      /reads the macOS Keychain/
    );
    expect(takeSignInViolations()).toHaveLength(3);
  });

  it("lets a stand-in codex in a temp directory run, first on PATH", () => {
    const dir = binDir("codex");
    const result = spawnSync("codex", ["login"], { env: { PATH: `${dir}${path.delimiter}/usr/bin:/bin` }, encoding: "utf8" });
    expect(result.stdout.trim()).toBe("stand-in-ran");
    expect(takeSignInViolations()).toEqual([]);
  });

  it("names a codex or claude outside the stand-in roots as the real CLI, by PATH or by path", () => {
    const dir = binDir("claude");
    const notStandIn = { pathValue: dir, standInRoots: ["/nowhere-else"] };
    expect(classifyCommand("claude", ["setup-token"], notStandIn)).toBe(
      `starts the real claude CLI (${path.join(dir, "claude")}), which can open its sign-in`
    );
    expect(classifyCommand(path.join(dir, "claude"), [], notStandIn)).toMatch(/^starts the real claude CLI/);
    expect(classifyShell("cd /x && FOO=1 claude setup-token", notStandIn)).toMatch(/^starts the real claude CLI/);
    expect(classifyCommand("sh", ["-c", "claude -p hi"], notStandIn)).toMatch(/^starts the real claude CLI/);
    // Not installed at all: nothing to refuse; the spawn fails with ENOENT by itself.
    expect(classifyCommand("codex", ["login"], { pathValue: "/nowhere-else", standInRoots: [] })).toBeUndefined();
    // Ordinary commands pass.
    expect(classifyCommand("git", ["status"], notStandIn)).toBeUndefined();
    expect(classifyCommand("security", ["list-keychains"], notStandIn)).toBeUndefined();
  });

  it("treats a codex or claude installed under node_modules as the real CLI, even inside a stand-in root", () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-sign-in-guard-")));
    const bin = path.join(root, "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, "codex"), "#!/bin/sh\nexit 0\n");
    chmodSync(path.join(bin, "codex"), 0o755);
    const inRoot = { pathValue: bin, standInRoots: [root] };
    expect(classifyCommand("codex", ["login"], inRoot)).toBe(
      `starts the real codex CLI (${path.join(bin, "codex")}), which can open its sign-in`
    );
    // The same file outside node_modules is a stand-in.
    expect(classifyCommand("codex", ["login"], { pathValue: binDir("codex"), standInRoots: [tmpdir(), realpathSync(tmpdir())] })).toBeUndefined();
  });

  it("judges a symlink by the file it points to: a temp-folder link to an installed codex is the real CLI", () => {
    const installed = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-sign-in-guard-")));
    const bin = path.join(installed, "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, "codex"), "#!/bin/sh\necho real-codex-ran\nexit 0\n");
    chmodSync(path.join(bin, "codex"), 0o755);
    const links = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-sign-in-guard-link-")));
    symlinkSync(path.join(bin, "codex"), path.join(links, "codex"));
    const roots = { pathValue: links, standInRoots: [installed, links, tmpdir(), realpathSync(tmpdir())] };
    expect(classifyCommand("codex", ["login"], roots)).toBe(
      `starts the real codex CLI (${path.join(links, "codex")}), which can open its sign-in`
    );
    expect(classifyCommand(path.join(links, "codex"), ["login"], roots)).toMatch(/^starts the real codex CLI/);
    // Through the installed guard too: the spawn is refused, so the linked binary never runs.
    let result: ReturnType<typeof spawnSync> | undefined;
    expect(() => {
      result = spawnSync("codex", ["login"], { env: { PATH: `${links}${path.delimiter}/usr/bin:/bin` }, encoding: "utf8" });
    }).toThrow(SignInBlockedError);
    expect(result).toBeUndefined();
    expect(takeSignInViolations()).toEqual([`starts the real codex CLI (${path.join(links, "codex")}), which can open its sign-in`]);
    // A link in a temp folder to a stand-in that is itself in a temp folder is still a stand-in.
    const standIn = binDir("claude");
    symlinkSync(path.join(standIn, "claude"), path.join(links, "claude"));
    expect(classifyCommand("claude", ["-p", "hi"], roots)).toBeUndefined();
  });

  it("does not mistake other languages in a shell string for a browser opener", () => {
    expect(classifyShell(`python3 -c "print(open('/etc/hosts').read())"`)).toBeUndefined();
    expect(classifyShell("bash -lc 'cat <<EOF\nwith open(path) as f: pass\nEOF'")).toBeUndefined();
    expect(classifyShell("open https://claude.ai/login")).toBe("opens a browser (open https://claude.ai/login)");
  });

  it("refuses a shell string that opens a browser, through execSync", () => {
    expect(() => execSync("true && open https://claude.ai/login")).toThrow(SignInBlockedError);
    expect(takeSignInViolations()).toEqual(["opens a browser (open https://claude.ai/login)"]);
  });
});

describe("test sign-in guard sees through launchers", () => {
  const dir = binDir("codex");
  const real = { pathValue: dir, standInRoots: ["/nowhere-else"] };

  it("looks through env, /usr/bin/env, sudo, time, nice, nohup, exec and timeout", () => {
    expect(classifyCommand("env", ["codex", "login"], real)).toMatch(/^starts the real codex CLI/);
    expect(classifyCommand("/usr/bin/env", ["-i", "HOME=/x", "open", "https://claude.ai/"], real)).toBe("opens a browser (open https://claude.ai/)");
    expect(classifyCommand("sudo", ["-u", "me", "open", "https://claude.ai/"], real)).toBe("opens a browser (open https://claude.ai/)");
    expect(classifyShell("time open https://claude.ai/login", real)).toBe("opens a browser (open https://claude.ai/login)");
    expect(classifyShell("nice -n 5 nohup codex login", real)).toMatch(/^starts the real codex CLI/);
    expect(classifyShell("exec codex login", real)).toMatch(/^starts the real codex CLI/);
    expect(classifyCommand("timeout", ["-s", "KILL", "30", "codex", "login"], real)).toMatch(/^starts the real codex CLI/);
    // A lookup is not a run, and an opener in a shell string still needs a URL.
    expect(classifyShell("command -v codex && echo found", real)).toBeUndefined();
    expect(classifyShell("env FOO=1 open README.md", real)).toBeUndefined();
    expect(classifyCommand("env", [], real)).toBeUndefined();
  });

  it("treats codex and claude run through a package runner as the real CLI", () => {
    expect(classifyCommand("npx", ["@openai/codex", "login"], real)).toBe(
      "starts the real codex CLI (npx @openai/codex login), which can open its sign-in"
    );
    expect(classifyCommand("npx", ["-y", "@anthropic-ai/claude-code@latest", "setup-token"], real)).toMatch(/^starts the real claude CLI \(npx -y/);
    expect(classifyCommand("npx", ["--package=@openai/codex", "codex", "login"], real)).toMatch(/^starts the real codex CLI/);
    expect(classifyCommand("pnpm", ["exec", "codex", "login"], real)).toMatch(/^starts the real codex CLI \(pnpm exec codex login\)/);
    expect(classifyCommand("pnpm", ["dlx", "@openai/codex"], real)).toMatch(/^starts the real codex CLI/);
    expect(classifyShell("npm exec -- @anthropic-ai/claude-code", real)).toMatch(/^starts the real claude CLI/);
    expect(classifyShell("npm exe -- @anthropic-ai/claude-code", real)).toMatch(/^starts the real claude CLI/);
    expect(classifyCommand("npx", ["-c", "open https://claude.ai/"], real)).toBe("opens a browser (open https://claude.ai/)");
    // Ordinary package runs pass.
    expect(classifyCommand("npx", ["tsx", "script.ts"], real)).toBeUndefined();
    expect(classifyCommand("pnpm", ["exec", "vitest", "run"], real)).toBeUndefined();
    expect(classifyCommand("pnpm", ["install"], real)).toBeUndefined();
  });

  it("flags osascript open location and python -m webbrowser", () => {
    expect(classifyCommand("osascript", ["-e", 'open location "https://claude.ai/"'], real)).toMatch(/^opens a browser \(osascript/);
    expect(classifyCommand("python3", ["-m", "webbrowser", "https://claude.ai/"], real)).toMatch(/^opens a browser \(python3/);
    expect(classifyCommand("osascript", ["-e", 'display notification "done"'], real)).toBeUndefined();
    expect(classifyCommand("python3", ["-m", "http.server"], real)).toBeUndefined();
  });
});

describe("test sign-in guard reaches Node child processes", () => {
  it("puts the guard on NODE_OPTIONS and a report file in the environment", () => {
    expect((process.env.NODE_OPTIONS ?? "").split(/\s+/)).toContain(signInGuardNodeOption());
    expect(process.env[SIGN_IN_GUARD_REPORT_ENV]).toMatch(/omega-sign-in-guard-.*\.log$/);
  });

  it("refuses a Node child's browser opener, and the refusal reaches this test though the child's status is ignored", () => {
    const openers = standInOpeners();
    const child = spawnSync(process.execPath, ["-e", NODE_CHILD_OPENS], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${openers}${path.delimiter}${process.env.PATH ?? ""}` }
    });
    expect(child.stdout.trim()).toBe("child carried on");
    expect(child.stderr).not.toMatch(/stand-in .* ran/);
    expect(child.stderr).toMatch(/opens a browser \(open https:\/\/claude\.ai\/oauth\/authorize\?state=child\)/);
    expect(child.status).toBe(1);
    // The setup's afterEach would throw on exactly this; take it here so this test stays green.
    expect(takeSignInViolations()).toEqual([
      `in child process ${child.pid}: opens a browser (open https://claude.ai/oauth/authorize?state=child)`
    ]);
  });

  it("fails a vitest test whose Node child opens a browser, even when the test ignores the child", () => {
    // A fresh vitest run with this package's setup, outside this run's guard (as `pnpm test` starts it).
    const vitestEntry = path.join(path.dirname(createRequire(import.meta.url).resolve("vitest/package.json")), "vitest.mjs");
    const setup = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "vitest.setup.ts");
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-sign-in-guard-vitest-")));
    writeFileSync(
      path.join(root, "vitest.config.mjs"),
      // The setup lives outside this root; vite loads files outside the root only with fs.strict off.
      `export default { server: { fs: { strict: false } }, test: { globals: true, include: ["*.test.mjs"], setupFiles: [${JSON.stringify(setup)}] } };\n`
    );
    writeFileSync(
      path.join(root, "cli.test.mjs"),
      [
        'import { spawnSync } from "node:child_process";',
        `test("runs a CLI that opens a browser in its own child", () => { spawnSync(process.execPath, ["-e", ${JSON.stringify(NODE_CHILD_OPENS)}]); });`,
        'test("a clean test", () => {});'
      ].join("\n")
    );
    const env: NodeJS.ProcessEnv = {};
    for (const [name, value] of Object.entries(process.env)) if (!name.startsWith("VITEST") && value !== undefined) env[name] = value;
    delete env[SIGN_IN_GUARD_REPORT_ENV];
    env.NODE_OPTIONS = (process.env.NODE_OPTIONS ?? "").split(/\s+/).filter((option) => option !== signInGuardNodeOption()).join(" ");
    env.PATH = `${standInOpeners()}${path.delimiter}${process.env.PATH ?? ""}`;
    env.NO_COLOR = "1";
    delete env.FORCE_COLOR;
    const run = spawnSync(process.execPath, [vitestEntry, "run", "--root", root, "--config", path.join(root, "vitest.config.mjs")], {
      cwd: root,
      encoding: "utf8",
      env,
      timeout: 110_000
    });
    // eslint-disable-next-line no-control-regex
    const output = `${run.stdout}${run.stderr}`.replace(/\u001b\[[0-9;]*m/g, "");
    expect(output).not.toMatch(/stand-in .* ran/);
    expect(output).toMatch(/Tests must not reach a real sign-in/);
    expect(output).toMatch(/in child process \d+: opens a browser \(open https:\/\/claude\.ai\/oauth\/authorize\?state=child\)/);
    expect(output).toMatch(/1 failed \| 1 passed/);
    expect(run.status).toBe(1);
  }, 120_000);
});

describe("test sign-in guard keeps child_process behaviour", () => {
  it("util.promisify(execFile) still resolves to { stdout, stderr }, and is guarded", async () => {
    const { promisify } = await import("node:util");
    const { execFile } = await import("node:child_process");
    const run = promisify(execFile);
    const { stdout } = await run(process.execPath, ["-e", "process.stdout.write('ok')"]);
    expect(stdout).toBe("ok");
    expect(() => run("open", ["https://claude.ai/"])).toThrow(SignInBlockedError);
    expect(takeSignInViolations()).toEqual(["opens a browser (open https://claude.ai/)"]);
  });
});

describe("every vitest package runs under the sign-in guard", () => {
  it("each packages/* whose test script runs vitest has a vitest config that loads core's setup", () => {
    const packagesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
    const missing: string[] = [];
    let checked = 0;
    for (const name of readdirSync(packagesDir)) {
      const manifestFile = path.join(packagesDir, name, "package.json");
      if (!existsSync(manifestFile)) continue;
      const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as { scripts?: Record<string, string> };
      const usesVitest = Object.values(manifest.scripts ?? {}).some((script) => /\bvitest\b/.test(script));
      if (!usesVitest) continue;
      checked += 1;
      const config = ["vitest.config.ts", "vitest.config.mts", "vitest.config.js", "vitest.config.mjs"]
        .map((file) => path.join(packagesDir, name, file))
        .find((file) => existsSync(file));
      const setup = name === "core" ? "./vitest.setup.ts" : "../core/vitest.setup.ts";
      if (config === undefined || !readFileSync(config, "utf8").includes(`"${setup}"`)) missing.push(name);
    }
    expect(checked).toBeGreaterThan(10);
    expect(missing).toEqual([]);
  });
});
