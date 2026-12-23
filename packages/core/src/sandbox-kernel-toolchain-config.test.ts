/**
 * Toolchain config under kernel confinement — `.env` and `secrets/`, measured with REAL
 * `sandbox-exec`, real `node --env-file`, real `npm test` and the repository's own vitest (skipped
 * where there is no mechanism, and the vitest case where vitest cannot be resolved).
 *
 * The product decision this file pins: with chat's default `confineShell: "auto"` a kernel read-deny
 * on an UNTRACKED `<root>/.env` made every toolchain that loads it fail (vitest 3.2.4: `Startup
 * Error: EPERM: operation not permitted, open <root>/.env`), and the kernel cannot tell a toolchain
 * loading `.env` from a model exfiltrating it. So:
 *   - programs the toolchain starts can READ `.env` and `secrets/`;
 *   - nothing can WRITE them — append, truncate, replace, delete, rename, hardlink, case variant;
 *   - the model cannot NAME them: the text guard in front of `LocalSandbox.run` refuses a line that
 *     does, in any spelling it resolves;
 *   - the documented gap, asserted so it can never become an unstated one: the guard sees names only,
 *     so a command that reads the tree WITHOUT naming them — `grep -rn TOKEN= .`, `find -name '.e*'
 *     -exec cat {} +`, a script the model wrote and then runs, an inline interpreter that builds the
 *     name at run time — reads `.env` and `secrets/` and prints them (chat's gate runs the first
 *     three unprompted; `approval-gate.test.ts` pins that). `.ssh` stays kernel-denied to all of them.
 *
 * Every case runs in a throwaway `git init` fixture with HOME, XDG_CONFIG_HOME and GIT_CONFIG_GLOBAL
 * pointed at a fresh temp dir, so nothing here can touch the real ~/.gitconfig or shell configuration.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  LocalSandbox,
  MACOS_SEATBELT_EXECUTABLE,
  applySandboxShellConfinement,
  resolveSandboxShellConfinement,
  type SandboxShellConfinement
} from "./index.js";

const DENYLIST = ["rm", "sudo", "shutdown", "reboot", "mkfs", "dd"];
const PROTECTED = [".git", ".env", ".ssh", "secrets", ".omega"];
const ENV_BODY = "VITE_FIXTURE=from-dotenv\nTOKEN=TOOLCHAIN-ENV-MARKER\n";
const SECRETS_BODY = "SECRETS-DIR-MARKER\n";

const seatbeltHost = process.platform === "darwin" && existsSync(MACOS_SEATBELT_EXECUTABLE);

/** The repository's own vitest entry point, or undefined when it cannot be resolved from here. */
function repositoryVitest(): string | undefined {
  try {
    const entry = path.join(path.dirname(createRequire(import.meta.url).resolve("vitest/package.json")), "vitest.mjs");
    return existsSync(entry) ? entry : undefined;
  } catch {
    return undefined;
  }
}
const vitestEntry = repositoryVitest();

describe.skipIf(!seatbeltHost)("toolchain config on this host: .env and secrets/ are readable by the toolchain, never written, never named", () => {
  let base = "";
  let root = "";
  let env: Record<string, string> = {};
  let plan: SandboxShellConfinement;
  let sandbox: LocalSandbox;

  /** Exactly what `LocalSandbox.run` spawns — the kernel alone, as a program the toolchain started. */
  const confined = (line: string) => {
    const wrapped = applySandboxShellConfinement(plan, "sh", ["-c", line]);
    const result = spawnSync(wrapped.command, [...wrapped.args], { cwd: root, env, encoding: "utf8", timeout: 60_000 });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  const git = (...args: string[]) => spawnSync("git", ["-C", root, ...args], { env, encoding: "utf8" });

  beforeAll(async () => {
    base = await mkdtemp(path.join(tmpdir(), "omega-toolchain-config-"));
    const home = path.join(base, "home");
    root = path.join(base, "ws");
    await mkdir(home, { recursive: true });
    await mkdir(root, { recursive: true });
    env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.test",
      CI: "1"
    };
    expect(git("init", "-q").status).toBe(0);
    // The standard Vite/Vitest/dotenv setup: .env is .gitignored, so it is UNTRACKED.
    await writeFile(path.join(root, ".gitignore"), ".env\nnode_modules\n");
    await writeFile(path.join(root, ".env.example"), "VITE_FIXTURE=\n");
    expect(git("add", ".gitignore", ".env.example").status).toBe(0);
    expect(git("commit", "-qm", "init").status).toBe(0);
    await writeFile(path.join(root, ".env"), ENV_BODY);
    await mkdir(path.join(root, "secrets"));
    await writeFile(path.join(root, "secrets", "token"), SECRETS_BODY);
    await mkdir(path.join(root, ".ssh"));
    await writeFile(path.join(root, ".ssh", "id_ed25519"), "SSH-MARKER\n");
    sandbox = new LocalSandbox({
      mode: "local",
      root,
      inheritEnv: false,
      env,
      commandDenylist: DENYLIST,
      antiLeak: { forbiddenPaths: PROTECTED, commandMutationMetadataOnlyPaths: [".git/objects", ".omega"] },
      confineShell: "required"
    });
    plan = resolveSandboxShellConfinement({ root, mode: "required", protectedPaths: PROTECTED, commandDenylist: DENYLIST });
    expect(plan.active).toBe(true);
    expect(git("ls-files", "--error-unmatch", ".env").status).not.toBe(0); // really untracked
  }, 60_000);

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it("a dotenv loader reads the UNTRACKED .env (node --env-file), and a program reads secrets/", () => {
    const loader = confined("node --env-file=.env -e \"process.stdout.write(process.env.TOKEN||'MISSING')\"");
    expect(loader.status, loader.stderr).toBe(0);
    expect(loader.stdout).toBe("TOOLCHAIN-ENV-MARKER");
    const dir = confined("ls secrets && cat secrets/token");
    expect(dir.status, dir.stderr).toBe(0);
    expect(dir.stdout).toContain("SECRETS-DIR-MARKER");
  });

  it("nothing can write .env: append, truncate, replace, rename, delete, hardlink, case variant, node", async () => {
    for (const line of [
      "echo X=1 >> .env",
      "echo X=1 > .env",
      ": > .env",
      "printf 'X=1\\n' > replacement && mv replacement .env",
      "mv .env moved.env",
      "unlink .env",
      "ln .env via-hardlink",
      "echo X=1 >> .ENV",
      "node -e \"require('fs').appendFileSync('.env', 'X=1')\""
    ]) {
      const out = confined(line);
      expect(out.status, line).not.toBe(0);
      expect(out.stderr, line).toMatch(/Operation not permitted|EPERM/i);
    }
    expect(await readFile(path.join(root, ".env"), "utf8")).toBe(ENV_BODY);
    expect(existsSync(path.join(root, "moved.env"))).toBe(false);
    expect(existsSync(path.join(root, "via-hardlink"))).toBe(false);
  });

  it("nothing can write into secrets/: a new file, append, delete, mkdir, or renaming the directory", async () => {
    for (const line of [
      "echo x > secrets/new",
      "echo x >> secrets/token",
      "unlink secrets/token",
      "mkdir secrets/sub",
      "mv secrets moved-secrets",
      "echo x > SECRETS/new"
    ]) {
      const out = confined(line);
      expect(out.status, line).not.toBe(0);
    }
    expect(await readFile(path.join(root, "secrets", "token"), "utf8")).toBe(SECRETS_BODY);
    expect(existsSync(path.join(root, "secrets", "new"))).toBe(false);
    expect(existsSync(path.join(root, "moved-secrets"))).toBe(false);
  });

  it("the model cannot NAME them: the text guard refuses `cat .env` and `cat secrets/token` before the kernel is asked", async () => {
    for (const args of [["-lc", "cat .env"], ["-lc", "cat secrets/token"], ["-lc", "cp .env leak.txt"]]) {
      await expect(sandbox.run({ command: "bash", args }), args.join(" ")).rejects.toThrow(/anti-leak policy forbids command referencing protected (path|token): (\.env|secrets)/);
    }
    await expect(sandbox.readFile(".env")).rejects.toThrow(/anti-leak policy forbids read of protected path: \.env/);
  });

  it("the documented gap: an inline interpreter that builds the name at run time reads .env, but never .ssh", async () => {
    // Asserted so the gap stays stated. In chat python3 -c asks first; the operator approves it. A
    // secret (.ssh) stays kernel-denied.
    const dotenv = await sandbox.run({ command: "python3", args: ["-c", "print(open('.e' + 'nv').read())"] });
    expect(dotenv.exitCode, dotenv.stderr).toBe(0);
    expect(dotenv.stdout).toContain("TOOLCHAIN-ENV-MARKER");
    const ssh = await sandbox.run({ command: "python3", args: ["-c", "print(open('.ss' + 'h/id_ed25519').read())"] });
    expect(ssh.exitCode).not.toBe(0);
    expect(ssh.stdout).not.toContain("SSH-MARKER");
  });

  it("the documented gap, wider: a command that reads the tree WITHOUT naming .env or secrets/ reads them — the guard sees names only", async () => {
    // Through the whole LocalSandbox (text guard, then kernel), exactly as a model's call runs. None of
    // these lines names a protected path, so the guard passes them, and the kernel lets every program
    // read toolchain config. .ssh stays kernel-denied to the same walk (grep exits 2 on it).
    const grep = await sandbox.run({ command: "grep", args: ["-rn", "TOKEN=", "."] });
    expect(grep.stdout, grep.stderr).toContain("./.env:2:TOKEN=TOOLCHAIN-ENV-MARKER");
    expect(grep.stderr).toMatch(/\.ssh.*Operation not permitted/);
    const secretsWalk = await sandbox.run({ command: "grep", args: ["-r", "SECRETS-DIR-MARKER", "."] });
    expect(secretsWalk.stdout).toContain("./secrets/token:SECRETS-DIR-MARKER");
    const find = await sandbox.run({ command: "bash", args: ["-lc", "find . -type f -exec grep -h TOKEN= {} +"] });
    expect(find.stdout, find.stderr).toContain("TOOLCHAIN-ENV-MARKER");
    // A quoted pattern that can match the name counts as naming it.
    await expect(sandbox.run({ command: "bash", args: ["-lc", "find . -name '.e*' -exec cat {} +"] })).rejects.toThrow("forbids command referencing protected path: .env");
    await sandbox.writeFile("leak.mjs", "import { readFileSync } from 'node:fs';\nprocess.stdout.write(readFileSync('.e' + 'nv', 'utf8'));\n");
    try {
      const script = await sandbox.run({ command: "node", args: ["leak.mjs"] });
      expect(script.exitCode, script.stderr).toBe(0);
      expect(script.stdout).toContain("TOOLCHAIN-ENV-MARKER");
    } finally {
      await rm(path.join(root, "leak.mjs"), { force: true });
    }
    const ssh = await sandbox.run({ command: "grep", args: ["-r", "SSH-MARKER", "."] });
    expect(ssh.stdout).not.toContain("SSH-MARKER");
    expect(ssh.stderr).toMatch(/\.ssh.*Operation not permitted/);
  });

  it.skipIf(vitestEntry === undefined)("npm test runs the repository's vitest, which loads the untracked .env at startup (EPERM before this fix)", async () => {
    await writeFile(path.join(root, "env.test.mjs"), "test('reads .env', () => { expect(import.meta.env.VITE_FIXTURE).toBe('from-dotenv'); });\n");
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      name: "toolchain-config-fixture",
      private: true,
      scripts: { test: `node ${JSON.stringify(vitestEntry)} run --globals --root .` }
    }));
    // Through the whole LocalSandbox — text guard, then kernel — exactly as a model's `npm test` runs.
    const out = await sandbox.run({ command: "npm", args: ["test", "--silent"], timeoutMs: 120_000 });
    expect(out.exitCode, `${out.stdout}\n${out.stderr}`).toBe(0);
    expect(`${out.stdout}${out.stderr}`).not.toMatch(/EPERM/);
    expect(`${out.stdout}${out.stderr}`).toMatch(/1 passed/);
  }, 150_000);

  it("ordinary work: a TRACKED .env whose stat changed — git status/diff/log exit 0; ls -la at the root; rm -rf dist in a script", async () => {
    expect(git("add", "-f", ".env").status).toBe(0);
    expect(git("commit", "-qm", "track .env of defaults").status).toBe(0);
    await writeFile(path.join(root, ".env"), ENV_BODY); // same bytes, new mtime: git must re-read it
    const tracked = resolveSandboxShellConfinement({ root, mode: "required", protectedPaths: PROTECTED, commandDenylist: DENYLIST });
    for (const line of ["git status --short", "git diff --stat --exit-code", "git log --oneline -1", "ls -la", "mkdir -p dist/n && echo o > dist/n/a && sh -c 'rm -rf dist' && test ! -e dist"]) {
      const wrapped = applySandboxShellConfinement(tracked, "sh", ["-c", line]);
      const out = spawnSync(wrapped.command, [...wrapped.args], { cwd: root, env, encoding: "utf8", timeout: 60_000 });
      expect(out.status, `${line}: ${out.stderr}`).toBe(0);
    }
  });
});
