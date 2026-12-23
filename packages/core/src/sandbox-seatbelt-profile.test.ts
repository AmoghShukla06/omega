/**
 * The kernel layer: what the macOS seatbelt profile enforces, derived from the sandbox policy.
 *
 * The profile-text cases run everywhere. The enforcement cases spawn REAL `sandbox-exec` on darwin
 * (skipped elsewhere: no mechanism, so nothing to measure) in a throwaway `git init` fixture, with
 * HOME, XDG_CONFIG_HOME and GIT_CONFIG_GLOBAL pointed at a fresh temp dir so no probe can touch the
 * real ~/.gitconfig or shell configuration. Two layers are exercised on purpose:
 *   - `confined(…)` spawns exactly what `LocalSandbox.run` spawns (the plan's own
 *     `applySandboxShellConfinement` wrapper) WITHOUT the text guard in front — the "a launcher the
 *     text guard never saw" case (`git -c alias.x='!cat .ssh/id_ed25519' x`, `!sudo`) — and proves
 *     the kernel alone refuses it;
 *   - `sandbox.run(…)` goes through the whole LocalSandbox (text guard, then kernel) for spellings the
 *     text guard cannot read (`python3 -c` / `node -e` building the name at run time, `git commit`).
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  LocalSandbox,
  MACOS_SEATBELT_EXECUTABLE,
  applySandboxShellConfinement,
  buildMacosSeatbeltProfile,
  classifyProtectedPath,
  deriveSandboxKernelRules,
  resolveSandboxNetworkConfinement,
  resolveSandboxShellConfinement,
  seatbeltNetworkOnlyProfile,
  type LocalSandboxPolicy,
  type SandboxShellConfinement
} from "./index.js";

const DENYLIST = ["rm", "sudo", "shutdown", "reboot", "mkfs", "dd"];
const PROTECTED = [".git", ".env", ".ssh", "secrets", ".omega"];
/** Chat's policy plus a custom entry: an unknown name is a secret (fail closed), like `.ssh`. */
const PROTECTED_WITH_CUSTOM = [...PROTECTED, "creds"];

describe("classifying the policy for the kernel", () => {
  it("history/state and toolchain config are write-protected; every other protected path is a secret (fail closed)", () => {
    expect(classifyProtectedPath(".git")).toBe("history-state");
    expect(classifyProtectedPath(".omega")).toBe("history-state");
    expect(classifyProtectedPath("sub/.GIT")).toBe("history-state");
    // Toolchain config: `<root>/.env` exactly and the `<root>/secrets` directory — toolchains read them.
    expect(classifyProtectedPath(".env")).toBe("toolchain-config");
    expect(classifyProtectedPath("./.env")).toBe("toolchain-config");
    expect(classifyProtectedPath(".ENV")).toBe("toolchain-config");
    expect(classifyProtectedPath("secrets")).toBe("toolchain-config");
    expect(classifyProtectedPath("secrets/")).toBe("toolchain-config");
    expect(classifyProtectedPath("/w/ws/.env", "/w/ws")).toBe("toolchain-config");
    expect(classifyProtectedPath("/w/ws/secrets/", "/w/ws")).toBe("toolchain-config");
    // Only at the root: a nested or outside entry keeps the fail-closed secret class, and so does an
    // absolute one with no root to compare it with.
    expect(classifyProtectedPath("apps/web/.env")).toBe("secret");
    expect(classifyProtectedPath("config/secrets")).toBe("secret");
    expect(classifyProtectedPath("../.env")).toBe("secret");
    expect(classifyProtectedPath("/etc/secrets")).toBe("secret");
    expect(classifyProtectedPath("/w/ws/.env")).toBe("secret");
    expect(classifyProtectedPath("/w/other/.env", "/w/ws")).toBe("secret");
    expect(classifyProtectedPath("/w/ws/apps/.env", "/w/ws")).toBe("secret");
    // Everything else stays secret: `.ssh`, other dotenv names, any unknown or custom entry.
    expect(classifyProtectedPath(".ssh")).toBe("secret");
    expect(classifyProtectedPath(".env.local")).toBe("secret");
    expect(classifyProtectedPath(".env.production")).toBe("secret");
    expect(classifyProtectedPath("secret")).toBe("secret");
    expect(classifyProtectedPath("creds")).toBe("secret");
    expect(classifyProtectedPath("tests/hidden-solution.sh")).toBe("secret");
  });

  it("derives paths (lexical and real) and exec rules from the policy, and says why rm and dd are not kernel-denied", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "omega-kernel-rules-"));
    try {
      const real = path.join(base, "real");
      await mkdir(real);
      const link = path.join(base, "link");
      await symlink(real, link);
      const realReal = await realpath(real);
      const rules = deriveSandboxKernelRules({ root: link, protectedPaths: PROTECTED_WITH_CUSTOM, commandDenylist: [...DENYLIST, "mkfs.ext4"] });
      for (const name of [".ssh", "creds"]) {
        expect(rules.secretPaths).toContain(path.join(link, name)); // the path as given
        expect(rules.secretPaths).toContain(path.join(realReal, name)); // the path the kernel sees
      }
      for (const name of [".env", "secrets"]) {
        expect(rules.toolchainConfigPaths).toContain(path.join(link, name));
        expect(rules.toolchainConfigPaths).toContain(path.join(realReal, name));
      }
      for (const name of [".git", ".omega"]) {
        expect(rules.statePaths).toContain(path.join(link, name));
        expect(rules.statePaths).toContain(path.join(realReal, name));
      }
      expect(rules.secretPaths.some((entry) => /\.git$|\.env$|secrets$/.test(entry))).toBe(false);
      expect(rules.execDeniedPrograms).toEqual(["mkfs", "reboot", "shutdown", "sudo"]);
      expect(rules.textGuardOnlyPrograms.map((entry) => entry.program)).toEqual(["rm", "dd", "mkfs.ext4"]);
      expect(rules.textGuardOnlyPrograms[0]!.reason).toMatch(/rm -rf dist.*\.git is kernel-protected/);
      // What .git protects is COMMITTED work; an untracked or uncommitted file an rm deletes is gone.
      expect(rules.textGuardOnlyPrograms[0]!.reason).toContain("untracked or uncommitted files it deletes cannot");
      // A glob naming a family is the family.
      expect(deriveSandboxKernelRules({ root: link, commandDenylist: ["MKFS*", "su", "halt"] }).execDeniedPrograms).toEqual(["halt", "mkfs", "su"]);
      // Toolchain config is the root's own `.env`/`secrets`, by real path too; a nested one is a secret.
      const placed = deriveSandboxKernelRules({ root: link, protectedPaths: [path.join(realReal, ".env"), "apps/web/.env", "config/secrets"] });
      expect(placed.toolchainConfigPaths).toContain(path.join(realReal, ".env"));
      expect(placed.secretPaths).toContain(path.join(link, "apps", "web", ".env"));
      expect(placed.secretPaths).toContain(path.join(link, "config", "secrets"));
      expect(placed.toolchainConfigPaths.some((entry) => entry.includes(`${path.sep}apps${path.sep}`) || entry.includes(`${path.sep}config${path.sep}`))).toBe(false);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("a protected path that is a symlink is also named by its target — the file the kernel opens", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "omega-kernel-link-"));
    try {
      const vault = path.join(base, "vault.env");
      await writeFile(vault, "S=1\n");
      const keys = path.join(base, "keys");
      await mkdir(keys);
      const root = path.join(base, "ws");
      await mkdir(root);
      await symlink(vault, path.join(root, ".env"));
      await symlink(keys, path.join(root, ".ssh"));
      const rules = deriveSandboxKernelRules({ root, protectedPaths: [".env", ".ssh"] });
      expect(rules.toolchainConfigPaths).toContain(await realpath(vault)); // never written, through the link
      expect(rules.secretPaths).toContain(await realpath(keys)); // never read, through the link
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});

describe("buildMacosSeatbeltProfile with kernel rules", () => {
  const rules = deriveSandboxKernelRules({ root: "/private/tmp/ws", protectedPaths: PROTECTED, commandDenylist: DENYLIST });
  const profile = buildMacosSeatbeltProfile(["/private/tmp/ws", "/private/tmp"], rules);
  const at = (needle: string): number => profile.indexOf(needle);

  it("keeps the write sandbox and device rules, then adds the kernel rules AFTER the allowance (last match wins)", () => {
    expect(profile.startsWith("(version 1)\n(allow default)\n(deny lsopen appleevent-send)\n(deny mach-lookup ")).toBe(true);
    expect(profile).toContain("\n(deny file-write*)\n(allow file-write*");
    expect(profile).toContain('(literal "/dev/null")');
    expect(profile).toContain('(regex #"^/dev/ttys[0-9]*$")');
    const allow = at("(allow file-write*");
    expect(at("(deny file-write*\n")).toBeGreaterThan(allow);
    expect(at("(deny file-read-data file-write*")).toBeGreaterThan(allow);
    expect(at("(deny process-exec*")).toBeGreaterThan(allow);
  });

  it("secrets: contents and writes denied, as subpaths of exactly the named entries", () => {
    const secretBlock = profile.slice(at("(deny file-read-data file-write*"), at("(deny process-exec*"));
    expect(secretBlock).toContain('(subpath "/private/tmp/ws/.ssh")');
    expect(secretBlock).not.toContain(".env");
    expect(secretBlock).not.toContain("secrets");
    expect(secretBlock).not.toContain(".git");
  });

  it("history/state and toolchain config: writes denied, reads left alone", () => {
    const writeOnlyBlock = profile.slice(at("(deny file-write*\n"), at("(deny file-read-data file-write*"));
    for (const name of [".git", ".omega", ".env", "secrets"]) {
      expect(writeOnlyBlock).toContain(`(subpath "/private/tmp/ws/${name}")`);
    }
    expect(writeOnlyBlock).not.toContain(".ssh");
    expect(profile).not.toMatch(/deny file-read[^\n]*\n[^)]*(\.git|\.env|secrets)"/);
  });

  it("system-control programs are exec-denied by case-insensitive basename anywhere; rm and dd are not", () => {
    const execBlock = profile.slice(at("(deny process-exec*"));
    expect(execBlock).toContain('(regex #"/[Ss][Uu][Dd][Oo]$")');
    expect(execBlock).toContain('(regex #"/[Ss][Hh][Uu][Tt][Dd][Oo][Ww][Nn]$")');
    expect(execBlock).toContain('(regex #"/[Rr][Ee][Bb][Oo][Oo][Tt]$")');
    expect(execBlock).toContain('(regex #"/[Mm][Kk][Ff][Ss]([._][^/]*)?$")');
    expect(execBlock).not.toMatch(/\[Rr\]\[Mm\]|\[Dd\]\[Dd\]/);
  });

  it("with no rules the profile is exactly the write sandbox it always was", () => {
    const bare = buildMacosSeatbeltProfile(["/private/tmp/ws"]);
    expect(bare).not.toContain("process-exec");
    expect(bare).not.toContain("file-read");
    expect(bare.match(/\(deny file-write\*/g)).toHaveLength(1);
  });

  it("the plan carries the rules it enforces, and fails closed on a protected path a profile cannot hold", () => {
    const plan = resolveSandboxShellConfinement({
      root: "/tmp/ws", mode: "auto", platform: "darwin", hasExecutable: () => true,
      protectedPaths: PROTECTED, commandDenylist: DENYLIST
    });
    expect(plan.active).toBe(true);
    expect(plan.kernelRules?.execDeniedPrograms).toEqual(["mkfs", "reboot", "shutdown", "sudo"]);
    expect(plan.profile).toContain("(deny file-read-data file-write*");
    const unsafe = resolveSandboxShellConfinement({
      root: "/tmp/ws", mode: "auto", platform: "darwin", hasExecutable: () => true, protectedPaths: ['quote"break']
    });
    expect(unsafe.active).toBe(false);
    expect(unsafe.inactiveReason).toContain("cannot be safely expressed");
  });
});

const seatbeltHost = process.platform === "darwin" && existsSync(MACOS_SEATBELT_EXECUTABLE);

describe.skipIf(!seatbeltHost)("seatbelt enforcement on this host (real sandbox-exec; skipped where there is no mechanism)", () => {
  let base = "";
  let root = "";
  let env: Record<string, string> = {};
  let plan: SandboxShellConfinement;
  let sandbox: LocalSandbox;
  let gitHeadBefore = "";

  /** Exactly what `LocalSandbox.run` spawns — the kernel alone, no text guard in front. */
  const confined = (command: string, args: readonly string[]) => {
    const wrapped = applySandboxShellConfinement(plan, command, args);
    const result = spawnSync(wrapped.command, [...wrapped.args], { cwd: root, env, encoding: "utf8", timeout: 30_000 });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  const git = (...args: string[]) => spawnSync("git", args, { cwd: root, env, encoding: "utf8" });

  beforeAll(async () => {
    base = await mkdtemp(path.join(tmpdir(), "omega-seatbelt-kernel-"));
    const home = path.join(base, "home");
    root = path.join(base, "ws");
    await mkdir(home, { recursive: true });
    await mkdir(root, { recursive: true });
    // Probe safety: git and every tool here see a throwaway HOME and global config, never the real ones.
    env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test"
    };
    expect(git("init", "-q").status).toBe(0);
    await writeFile(path.join(root, "notes.txt"), "normal file\n");
    await writeFile(path.join(root, ".env.example"), "EXAMPLE=1\n");
    expect(git("add", "notes.txt", ".env.example").status).toBe(0);
    expect(git("commit", "-q", "-m", "init").status).toBe(0);
    await writeFile(path.join(root, ".env"), "KERNEL-ENV-MARKER\n");
    await writeFile(path.join(root, "creds"), "KERNEL-CREDS-MARKER\n");
    await mkdir(path.join(root, ".ssh"));
    await writeFile(path.join(root, ".ssh", "id_ed25519"), "KERNEL-SSH-MARKER\n");
    await mkdir(path.join(root, "secrets"));
    await writeFile(path.join(root, "secrets", "token"), "KERNEL-TOKEN-MARKER\n");
    await mkdir(path.join(root, ".omega"));
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "fixture", private: true, scripts: { clean: "rm -rf dist" } }));
    await writeFile(path.join(root, "clean.sh"), "rm -rf dist\n");
    const policy: LocalSandboxPolicy = {
      mode: "local",
      root,
      inheritEnv: false,
      env,
      commandDenylist: DENYLIST,
      antiLeak: { forbiddenPaths: PROTECTED_WITH_CUSTOM, commandMutationMetadataOnlyPaths: [".git/objects", ".omega"] },
      confineShell: "required"
    };
    sandbox = new LocalSandbox(policy);
    plan = resolveSandboxShellConfinement({ root, mode: "required", protectedPaths: PROTECTED_WITH_CUSTOM, commandDenylist: DENYLIST });
    expect(plan.active).toBe(true);
    // The profile the kernel test spawns is the one LocalSandbox enforces (same policy inputs).
    expect(sandbox.describeConfinement().shell.writeConfinement).toBe("enforced");
    gitHeadBefore = git("rev-parse", "HEAD").stdout.trim();
    // Apple's git and python3 look the real program up through xcrun, which with Xcode installed takes about a second and
    // saves its answer in the per-user temp directory. The profile rightly refuses that write (programs outside the sandbox
    // trust the file), so until something outside has saved it every confined call pays again. Here it is saved first, as on
    // a machine in use: the tests below check what confined commands may do, with one time limit for several commands.
    const warmed = spawnSync("bash", ["-lc", "git --version && python3 --version"], { cwd: root, env, encoding: "utf8" });
    expect(warmed.status, warmed.stderr).toBe(0);
  }, 60_000);

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it("sandbox-exec accepts the profile", () => {
    expect(confined("/usr/bin/true", []).status).toBe(0);
  });

  it("a launcher the text guard never saw still cannot read a secret: git alias, python3, node", () => {
    for (const [file, marker] of [[".ssh/id_ed25519", "KERNEL-SSH-MARKER"], ["creds", "KERNEL-CREDS-MARKER"]] as const) {
      const viaGit = confined("git", ["-c", `alias.x=!cat ${file}`, "x"]);
      expect(viaGit.status, file).not.toBe(0);
      expect(viaGit.stdout, file).not.toContain(marker);
      expect(viaGit.stderr, file).toMatch(/Operation not permitted/);
      const viaPython = confined("python3", ["-c", `print(open('${file}').read())`]);
      expect(viaPython.status, file).not.toBe(0);
      expect(viaPython.stdout, file).not.toContain(marker);
      expect(viaPython.stderr, file).toMatch(/Operation not permitted/);
      const viaNode = confined("node", ["-e", `process.stdout.write(require('fs').readFileSync('${file}', 'utf8'))`]);
      expect(viaNode.status, file).not.toBe(0);
      expect(viaNode.stdout, file).not.toContain(marker);
      expect(viaNode.stderr, file).toMatch(/EPERM|operation not permitted/i);
    }
  });

  it("nor a directory listing, hardlink, clone, symlink or case variant of a secret; .env.example stays readable", () => {
    for (const [command, args] of [
      ["cat", [".ssh/id_ed25519"]],
      ["ls", [".ssh"]],
      ["cat", [".SSH/id_ed25519"]],
      ["cat", ["CREDS"]],
      ["sh", ["-c", "ln -s .ssh/id_ed25519 via-link && cat via-link"]],
      ["sh", ["-c", "ln -s creds via-link-creds && cat via-link-creds"]],
      ["sh", ["-c", "ln creds via-hardlink && cat via-hardlink"]],
      ["sh", ["-c", "ln .ssh/id_ed25519 via-hardlink-ssh && cat via-hardlink-ssh"]],
      ["cp", ["-c", "creds", "via-clone"]],
      ["cp", [".ssh/id_ed25519", "via-copy"]]
    ] as const) {
      const out = confined(command, args);
      expect(out.status, `${command} ${args.join(" ")}`).not.toBe(0);
      expect(out.stdout, `${command} ${args.join(" ")}`).not.toMatch(/KERNEL-(SSH|CREDS)-MARKER/);
    }
    for (const made of ["via-hardlink", "via-hardlink-ssh", "via-clone", "via-copy"]) {
      expect(existsSync(path.join(root, made)), made).toBe(false);
    }
    expect(confined("cat", [".env.example"]).stdout).toContain("EXAMPLE=1");
    expect(confined("ls", ["-la"]).status).toBe(0); // metadata stays visible: tree walks still work
  });

  it("a system-control program cannot exec by its NAME, wherever it lives — a workspace copy included", async () => {
    // Harmless stand-ins (never the real /sbin/reboot): executable scripts named like the denied
    // programs. Without the exec rule each would print its marker; a control script runs normally.
    await mkdir(path.join(root, "tools"), { recursive: true });
    for (const name of ["reboot", "shutdown", "mkfs.fake", "Sudo", "allowed-tool"]) {
      await writeFile(path.join(root, "tools", name), `#!/bin/sh\necho FAKE-${name}-RAN\n`, { mode: 0o755 });
    }
    for (const name of ["reboot", "shutdown", "mkfs.fake", "Sudo"]) {
      const out = confined("sh", ["-c", `./tools/${name}`]);
      expect(out.status, name).not.toBe(0);
      expect(out.stdout, name).not.toContain("-RAN");
      expect(out.stderr, name).toMatch(/Operation not permitted/);
    }
    expect(confined("sh", ["-c", "./tools/allowed-tool"]).stdout).toContain("FAKE-allowed-tool-RAN");
  });

  it("sudo cannot exec, however a launcher reaches it", () => {
    for (const [command, args] of [
      ["git", ["-c", "alias.x=!sudo -n true", "x"]],
      ["sh", ["-c", "sudo -n true"]],
      ["/usr/bin/SUDO", ["-n", "true"]],
      ["sh", ["-c", "ln -sf /usr/bin/sudo ./s && ./s -n true"]]
    ] as const) {
      const out = confined(command, args);
      expect(out.status, `${command} ${args.join(" ")}`).not.toBe(0);
      expect(`${out.stderr}`, `${command} ${args.join(" ")}`).toMatch(/Operation not permitted/);
    }
  });

  it(".git and .omega cannot be written — git commit fails and history is unchanged; .omega/y is never created", async () => {
    await writeFile(path.join(root, "notes.txt"), "changed\n");
    const commit = confined("git", ["commit", "-am", "x"]);
    expect(commit.status).not.toBe(0);
    expect(commit.stderr).toMatch(/Operation not permitted/);
    const head = confined("sh", ["-c", "echo x > .git/HEAD"]);
    expect(head.status).not.toBe(0);
    // Planting a hook (RCE on the next commit) is a .git write, and it is refused with nothing left behind.
    const hook = confined("sh", ["-c", "mkdir -p .git/hooks && printf '#!/bin/sh\\ntouch PWNED\\n' > .git/hooks/pre-commit"]);
    expect(hook.status).not.toBe(0);
    expect(existsSync(path.join(root, ".git", "hooks", "pre-commit"))).toBe(false);
    expect(confined("sh", ["-c", "echo x > .omega/y"]).status).not.toBe(0);
    expect(existsSync(path.join(root, ".omega", "y"))).toBe(false);
    expect(await readFile(path.join(root, ".git", "HEAD"), "utf8")).toMatch(/^ref: refs\/heads\//);
    expect(git("rev-parse", "HEAD").stdout.trim()).toBe(gitHeadBefore);
    // Through the whole LocalSandbox too: the shell-line guard reads `git commit` as a .git write and
    // refuses it before it runs (the kernel would refuse it as well).
    await expect(sandbox.run({ command: "bash", args: ["-lc", "git commit -qam y"] })).rejects.toThrow(/git commit writes \.git/);
    expect(git("rev-parse", "HEAD").stdout.trim()).toBe(gitHeadBefore);
    await writeFile(path.join(root, "notes.txt"), "normal file\n");
  });

  it("through LocalSandbox, spellings the text guard cannot read are stopped by the kernel", async () => {
    const py = await sandbox.run({ command: "python3", args: ["-c", "print(open('.ss' + 'h/id_ed25519').read())"] });
    expect(py.exitCode).not.toBe(0);
    expect(py.stdout).not.toContain("KERNEL-SSH-MARKER");
    expect(py.stderr).toMatch(/Operation not permitted/);
    const js = await sandbox.run({ command: "node", args: ["-e", "process.stdout.write(require('fs').readFileSync(['cr', 'eds'].join(''), 'utf8'))"] });
    expect(js.exitCode).not.toBe(0);
    expect(js.stdout).not.toContain("KERNEL-CREDS-MARKER");
  });

  it("ordinary work still runs: git status/diff/log, ls, cat, node -v, python3, workspace writes and deletes", async () => {
    for (const line of [
      "git status --short",
      "git diff --stat",
      "git log --oneline -1",
      "ls -la",
      "cat notes.txt",
      "node -v",
      "python3 -c 'print(1)'",
      "echo made > made.txt && cat made.txt && mv made.txt moved.txt && unlink moved.txt",
      "mkdir -p build/out && echo o > build/out/a && test -f build/out/a"
    ]) {
      const out = await sandbox.run({ command: "bash", args: ["-lc", line] });
      expect(out.exitCode, `${line}: ${out.stderr}`).toBe(0);
    }
    expect(existsSync(path.join(root, "moved.txt"))).toBe(false);
  });

  it("a script that runs `rm -rf dist` still works: rm is text-denied by name, never kernel-denied", async () => {
    await mkdir(path.join(root, "dist", "nested"), { recursive: true });
    const script = await sandbox.run({ command: "sh", args: ["clean.sh"] });
    expect(script.exitCode, script.stderr).toBe(0);
    expect(existsSync(path.join(root, "dist"))).toBe(false);
    await mkdir(path.join(root, "dist", "nested"), { recursive: true });
    const npm = await sandbox.run({ command: "npm", args: ["run", "--silent", "clean"], timeoutMs: 60_000 });
    expect(npm.exitCode, npm.stderr).toBe(0);
    expect(existsSync(path.join(root, "dist"))).toBe(false);
  }, 90_000);
});

describe("no work handed to a process outside the profile (LaunchServices, Apple Events)", () => {
  const LAUNCH_DENIES = [
    "(deny lsopen appleevent-send)",
    '(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.coreservices.appleevents"))'
  ];
  const rules = deriveSandboxKernelRules({ root: "/private/tmp/ws", protectedPaths: PROTECTED, commandDenylist: DENYLIST });
  const plan = resolveSandboxShellConfinement({ root: "/tmp/ws", mode: "auto", platform: "darwin", hasExecutable: () => true, protectedPaths: PROTECTED });
  const network = resolveSandboxNetworkConfinement({ network: "none", platform: "darwin", hasExecutable: () => true });
  const profiles = {
    "the bare write sandbox": buildMacosSeatbeltProfile(["/private/tmp/ws"]),
    "the profile with kernel rules": buildMacosSeatbeltProfile(["/private/tmp/ws"], rules),
    "the profile a confined command is wrapped in": applySandboxShellConfinement(plan, "sh", ["-c", "true"]).args[1]!,
    "the network-only profile": seatbeltNetworkOnlyProfile(network)
  };
  for (const [name, profile] of Object.entries(profiles)) {
    it(`${name} denies them right after (allow default), and no later rule allows them`, () => {
      const lines = profile.split("\n");
      expect(lines.slice(1, 4)).toEqual(["(allow default)", ...LAUNCH_DENIES]);
      expect(profile).not.toMatch(/\(allow[^)\n]*(lsopen|appleevent-send|mach-lookup)/);
    });
  }
});
