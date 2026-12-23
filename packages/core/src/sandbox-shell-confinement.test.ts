import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  LocalSandbox,
  MACOS_SEATBELT_EXECUTABLE,
  SANDBOX_DEFAULT_HOME_SECRET_PATHS,
  SANDBOX_SHELL_READS_UNCONFINED_WARNING,
  SANDBOX_SHELL_TEXT_GUARD_ONLY_WARNING,
  SANDBOX_SHELL_WRITES_UNCONFINED_WARNING,
  applySandboxShellConfinement,
  buildMacosSeatbeltProfile,
  describeSandboxConfinement,
  resolveSandboxShellConfinement,
  type SandboxShellConfinement
} from "./index.js";

const createdRoots: string[] = [];

/**
 * The "outside" directory must sit outside EVERY writable root the confinement admits — the workspace
 * and the scratch dirs (`tmpdir()`, `/tmp`, `/var/tmp`) — so it cannot live under `tmpdir()`. It must
 * not depend on HOME either: the probe-safety setup points HOME at a temp dir, which IS scratch space,
 * and a HOME-based fixture then silently skipped every real-kernel test below. So it lives in this
 * package's own git-ignored `node_modules/.cache`, which no writable root covers unless the repository
 * itself sits in scratch space (the one case the guard below still skips). It stands in for what the
 * fix protects: the user's real machine around the workspace.
 */
const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const OUTSIDE_PARENT = path.join(PACKAGE_DIR, "node_modules", ".cache");

async function createFixture(): Promise<{ readonly root: string; readonly outside: string }> {
  const base = await mkdtemp(path.join(tmpdir(), "omega-shell-confinement-"));
  createdRoots.push(base);
  const root = path.join(base, "workspace");
  await mkdir(root, { recursive: true });

  await mkdir(OUTSIDE_PARENT, { recursive: true });
  const outside = await mkdtemp(path.join(OUTSIDE_PARENT, "omega-shell-confinement-outside-"));
  createdRoots.push(outside);
  await writeFile(path.join(outside, "secret.txt"), "OUTSIDE-SECRET\n", "utf8");
  return { root, outside };
}

afterEach(async () => {
  while (createdRoots.length > 0) {
    const root = createdRoots.pop()!;
    await rm(root, { recursive: true, force: true });
  }
});

/**
 * The escape assertions are only meaningful when the host can enforce them AND the package directory —
 * where {@link createFixture} puts the "outside" dir — is genuinely outside EVERY admitted scratch
 * root (`tmpdir()`, `/tmp`, `/var/tmp`); otherwise they would assert nothing, so the block skips rather
 * than writing a "secret" into scratch space the sandbox can legitimately reach. HOME plays no part.
 */
const realOrResolved = (target: string): string => {
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
};
const outsideUnderScratch = [tmpdir(), "/tmp", "/var/tmp"].some((scratch) => {
  // Real paths on both sides: a checkout under /private/tmp IS under /tmp, which the sandbox admits.
  const base = realOrResolved(scratch);
  const pkg = realOrResolved(PACKAGE_DIR);
  return pkg === base || pkg.startsWith(`${base}${path.sep}`);
});
const seatbeltHost =
  process.platform === "darwin" &&
  existsSync(MACOS_SEATBELT_EXECUTABLE) &&
  !outsideUnderScratch;

describe("resolveSandboxShellConfinement", () => {
  it("reports plainly that nothing is confined when confinement is off", () => {
    const confinement = resolveSandboxShellConfinement({ root: "/tmp/ws", mode: "off" });
    expect(confinement.active).toBe(false);
    expect(confinement.mechanism).toBe("none");
    expect(confinement.writableRoots).toEqual([]);
    expect(confinement.readsConfined).toBe(false);
    expect(confinement.inactiveReason).toContain("not enabled");
  });

  it("refuses to claim confinement on a platform with no mechanism", () => {
    const confinement = resolveSandboxShellConfinement({
      root: "/tmp/ws",
      mode: "auto",
      platform: "win32",
      hasExecutable: () => true
    });
    expect(confinement.active).toBe(false);
    expect(confinement.mechanism).toBe("none");
    expect(confinement.inactiveReason).toContain("win32");
  });

  it("refuses to claim confinement when the seatbelt driver is absent", () => {
    const confinement = resolveSandboxShellConfinement({
      root: "/tmp/ws",
      mode: "auto",
      platform: "darwin",
      hasExecutable: () => false
    });
    expect(confinement.active).toBe(false);
    expect(confinement.inactiveReason).toContain(MACOS_SEATBELT_EXECUTABLE);
  });

  it("activates on a seatbelt host and lists every writable root it admits", () => {
    const confinement = resolveSandboxShellConfinement({
      root: "/tmp/ws",
      mode: "auto",
      platform: "darwin",
      hasExecutable: (candidate) => candidate === MACOS_SEATBELT_EXECUTABLE,
      extraWritablePaths: ["/tmp/toolchain-cache"]
    });
    expect(confinement.active).toBe(true);
    expect(confinement.mechanism).toBe("macos-seatbelt");
    expect(confinement.readsConfined).toBe(false);
    // Every admitted path is advertised — widening the write set widens the published claim.
    expect(confinement.writableRoots.some((entry) => entry.endsWith("/ws"))).toBe(true);
    expect(confinement.writableRoots.some((entry) => entry.endsWith("/toolchain-cache"))).toBe(true);
    expect(confinement.profile).toContain("(deny file-write*)");
  });

  it("fails closed rather than emitting a policy for a path it cannot express", () => {
    const confinement = resolveSandboxShellConfinement({
      root: "/tmp/ws",
      mode: "auto",
      platform: "darwin",
      hasExecutable: () => true,
      extraWritablePaths: ['/tmp/quote"break']
    });
    expect(confinement.active).toBe(false);
    expect(confinement.inactiveReason).toContain("cannot be safely expressed");
  });
});

describe("buildMacosSeatbeltProfile", () => {
  it("denies writes by default and re-allows only the listed roots", () => {
    const profile = buildMacosSeatbeltProfile(["/private/tmp/ws"]);
    expect(profile.startsWith("(version 1)")).toBe(true);
    expect(profile).toContain("(allow default)");
    // Deny-by-default for WRITES only: reads stay allowed on purpose, and the profile shows it.
    expect(profile).toContain("(deny file-write*)");
    expect(profile).toContain('(subpath "/private/tmp/ws")');
    expect(profile).not.toContain("(deny file-read*)");
  });
});

describe("applySandboxShellConfinement", () => {
  it("passes the command through untouched when confinement is inactive", () => {
    const confinement = resolveSandboxShellConfinement({ root: "/tmp/ws", mode: "off" });
    expect(applySandboxShellConfinement(confinement, "bash", ["-lc", "echo hi"])).toEqual({
      command: "bash",
      args: ["-lc", "echo hi"]
    });
  });

  it("wraps in the mechanism driver without double-wrapping", () => {
    const confinement = resolveSandboxShellConfinement({
      root: "/tmp/ws",
      mode: "auto",
      platform: "darwin",
      hasExecutable: () => true
    });
    const wrapped = applySandboxShellConfinement(confinement, "bash", ["-lc", "echo hi"]);
    expect(wrapped.command).toBe(MACOS_SEATBELT_EXECUTABLE);
    expect(wrapped.args.slice(-3)).toEqual(["bash", "-lc", "echo hi"]);
    const twice = applySandboxShellConfinement(confinement, wrapped.command, wrapped.args);
    expect(twice.command).toBe(MACOS_SEATBELT_EXECUTABLE);
    expect(twice.args).toEqual(wrapped.args);
  });

  it("wraps the seatbelt driver itself when it carries any other profile, so the policy's profile always applies", () => {
    const confinement = resolveSandboxShellConfinement({ root: "/tmp/ws", mode: "auto", platform: "darwin", hasExecutable: () => true });
    for (const args of [
      ["-p", "(version 1)(allow default)", "/bin/sh", "-c", "id"],
      ["-f", "/tmp/ws/own.sb", "/bin/sh", "-c", "id"],
      ["-p", `${confinement.profile!}\n(allow default)`, "/bin/sh", "-c", "id"],
      ["-n", "no-network", "/bin/sh"],
      // The policy's own profile first, then a second profile, a profile file or a parameter that sandbox-exec would also read.
      ["-p", confinement.profile!, "-p", "(version 1)(allow default)", "/bin/sh"],
      ["-p", confinement.profile!, "-f", "/tmp/ws/own.sb", "/bin/sh"],
      ["-p", confinement.profile!, "-D", "HOME=/", "/bin/sh"],
      ["-p", confinement.profile!, "--", "/bin/sh"],
      ["-p", confinement.profile!]
    ]) {
      const wrapped = applySandboxShellConfinement(confinement, MACOS_SEATBELT_EXECUTABLE, args);
      expect(wrapped.command).toBe(MACOS_SEATBELT_EXECUTABLE);
      expect(wrapped.args).toEqual(["-p", confinement.profile, MACOS_SEATBELT_EXECUTABLE, ...args]);
    }
  });

  it("refuses an active plan it cannot apply instead of running the command unconfined", () => {
    const confinement = resolveSandboxShellConfinement({ root: "/tmp/ws", mode: "auto", platform: "darwin", hasExecutable: () => true });
    const unknown = { ...confinement, mechanism: "future-mechanism" } as unknown as SandboxShellConfinement;
    expect(() => applySandboxShellConfinement(unknown, "bash", ["-lc", "echo hi"])).toThrow("cannot be applied");
    const noProfile = { ...confinement, profile: undefined } as SandboxShellConfinement;
    expect(() => applySandboxShellConfinement(noProfile, MACOS_SEATBELT_EXECUTABLE, ["-p"])).toThrow("cannot be applied");
  });
});

describe("describeSandboxConfinement", () => {
  it("always warns that shell reads are unconfined, even when writes are enforced", () => {
    const report = describeSandboxConfinement({
      sandboxMode: "local",
      root: "/tmp/ws",
      fileToolWritableRoots: ["/tmp/ws"],
      fileToolReadRoots: ["/tmp/ws", "/tmp/docs"],
      shell: resolveSandboxShellConfinement({
        root: "/tmp/ws",
        mode: "auto",
        platform: "darwin",
        hasExecutable: () => true
      })
    });
    expect(report.shell.writeConfinement).toBe("enforced");
    expect(report.shell.readConfinement).toBe("unenforced");
    expect(report.shell.warnings).toContain(SANDBOX_SHELL_READS_UNCONFINED_WARNING);
    expect(report.summary).toContain("shell reads: NOT confined");
  });

  it("states the unconfined case loudly instead of restating the root", () => {
    const report = describeSandboxConfinement({
      sandboxMode: "local",
      root: "/tmp/ws",
      fileToolWritableRoots: ["/tmp/ws"],
      fileToolReadRoots: ["/tmp/ws", "/tmp/docs"],
      shell: resolveSandboxShellConfinement({ root: "/tmp/ws", mode: "off" })
    });
    expect(report.shell.writeConfinement).toBe("unenforced");
    expect(report.shell.warnings).toContain(SANDBOX_SHELL_WRITES_UNCONFINED_WARNING);
    expect(report.shell.warnings).toContain(SANDBOX_SHELL_READS_UNCONFINED_WARNING);
    expect(report.summary).toContain("shell: NOT confined");
    // The file-tool claim is unchanged and still stated separately.
    expect(report.fileTools.pathConfinement).toBe("enforced");
  });
});

describe("describeSandboxConfinement — which layer enforces the protected paths and the denylist", () => {
  const policy = {
    protectedPaths: [".git", ".env", ".ssh", "secrets", ".omega"],
    commandDenylist: ["rm", "sudo", "shutdown", "reboot", "mkfs", "dd"]
  };

  it("with seatbelt active, states the kernel rules — secrets, toolchain config, state, exec — and what is left to the text guard", () => {
    const report = describeSandboxConfinement({
      sandboxMode: "local",
      root: "/tmp/ws",
      fileToolWritableRoots: ["/tmp/ws"],
      fileToolReadRoots: ["/tmp/ws"],
      shell: resolveSandboxShellConfinement({ root: "/tmp/ws", mode: "auto", platform: "darwin", hasExecutable: () => true, homeDirectory: "/Users/u", ...policy })
    });
    expect(report.shell.policyEnforcement).toBe("kernel-and-text-guard");
    expect(report.shell.readConfinement).toBe("unenforced"); // the literal consumers type on is unchanged
    expect(report.shell.kernelRules?.execDeniedPrograms).toEqual(["mkfs", "reboot", "shutdown", "sudo"]);
    expect(report.shell.kernelRules?.secretPaths.some((entry) => entry.endsWith("/ws/.ssh"))).toBe(true);
    // .env and secrets/ are toolchain config: never written, readable by the programs the toolchain starts.
    expect(report.shell.kernelRules?.secretPaths.some((entry) => entry.endsWith("/ws/.env") || entry.endsWith("/ws/secrets"))).toBe(false);
    expect(report.shell.kernelRules?.toolchainConfigPaths.some((entry) => entry.endsWith("/ws/.env"))).toBe(true);
    expect(report.shell.kernelRules?.toolchainConfigPaths.some((entry) => entry.endsWith("/ws/secrets"))).toBe(true);
    expect(report.shell.kernelRules?.statePaths.some((entry) => entry.endsWith("/ws/.git"))).toBe(true);
    expect(report.shell.kernelRules?.textGuardOnlyPrograms.map((entry) => entry.program)).toEqual(["rm", "dd"]);
    expect(report.shell.warnings).not.toContain(SANDBOX_SHELL_TEXT_GUARD_ONLY_WARNING);
    expect(report.summary).toContain(
      "kernel-enforced: no read or write: .ssh, /Users/u/.aws, /Users/u/.azure, /Users/u/.cargo/credentials, /Users/u/.cargo/credentials.toml, /Users/u/.claude/.credentials.json, /Users/u/.codex/auth.json, /Users/u/.config/anthropic, /Users/u/.config/configstore, /Users/u/.config/gcloud, /Users/u/.config/gh, /Users/u/.config/omega, /Users/u/.config/op, /Users/u/.config/openai, /Users/u/.docker/config.json, /Users/u/.git-credentials, /Users/u/.gnupg, /Users/u/.kube, /Users/u/.netrc, /Users/u/.npmrc, /Users/u/.omega, /Users/u/.pgpass, /Users/u/.pypirc, /Users/u/.ssh, /Users/u/.terraform.d, /Users/u/.vault-token, /Users/u/Library/Keychains; no write: .env, .git, .omega, secrets; no move or delete: the workspace root, 1 enclosing directory in writable space; no exec: mkfs*, reboot, shutdown, sudo; left to the text guard: rm, dd"
    );
    expect(report.summary).toContain("shell reads: NOT confined beyond those");
  });

  it("with no mechanism (unsupported platform, or confineShell off), says only the text guard applies", () => {
    for (const shell of [
      resolveSandboxShellConfinement({ root: "/tmp/ws", mode: "auto", platform: "win32", hasExecutable: () => true, ...policy }),
      resolveSandboxShellConfinement({ root: "/tmp/ws", mode: "off", ...policy })
    ]) {
      const report = describeSandboxConfinement({
        sandboxMode: "local", root: "/tmp/ws", fileToolWritableRoots: ["/tmp/ws"], fileToolReadRoots: ["/tmp/ws"], shell
      });
      expect(report.shell.policyEnforcement).toBe("text-guard-only");
      expect(report.shell.kernelRules).toBeUndefined();
      expect(report.shell.warnings).toContain(SANDBOX_SHELL_TEXT_GUARD_ONLY_WARNING);
      expect(report.summary).toContain("protected paths and denied programs: text guard only");
    }
  });
});

describe("LocalSandbox confinement reporting", () => {
  it("reports shell as unconfined by default, while the file tools stay confined", async () => {
    const { root, outside } = await createFixture();
    const sandbox = new LocalSandbox({ mode: "local", root });
    const report = sandbox.describeConfinement();
    expect(report.sandboxMode).toBe("local");
    expect(report.fileTools.pathConfinement).toBe("enforced");
    expect(report.shell.writeConfinement).toBe("unenforced");
    expect(report.shell.warnings).toContain(SANDBOX_SHELL_WRITES_UNCONFINED_WARNING);

    // The file tools refuse the escape the report says they refuse.
    await expect(sandbox.readFile(path.join(outside, "secret.txt"))).rejects.toThrow(
      /Sandbox path escapes root/
    );
    await expect(sandbox.writeFile(path.join(outside, "written.txt"), "x")).rejects.toThrow(
      /Sandbox path escapes root/
    );
    expect(existsSync(path.join(outside, "written.txt"))).toBe(false);
  });

  it("refuses to run at all when confinement is required but unavailable", async () => {
    const { root } = await createFixture();
    const sandbox = new LocalSandbox({
      mode: "local",
      root,
      confineShell: "required",
      // A root that cannot be expressed in a policy stands in for "no mechanism on this host",
      // so the fail-closed path is exercised on every platform.
      extraWritablePaths: ['/tmp/quote"break']
    });
    expect(sandbox.describeConfinement().shell.writeConfinement).toBe("unenforced");
    await expect(sandbox.run({ command: "bash", args: ["-lc", "echo hi"] })).rejects.toThrow(
      /confinement is required but unavailable/
    );
  });
});

describe.skipIf(!seatbeltHost)("LocalSandbox shell confinement on a seatbelt host", () => {
  it("refuses a shell write outside the advertised roots", async () => {
    const { root, outside } = await createFixture();
    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "auto" });
    expect(sandbox.describeConfinement().shell.writeConfinement).toBe("enforced");

    const escape = path.join(outside, "written-by-shell.txt");
    const result = await sandbox.run({
      command: "bash",
      args: ["-lc", `echo PWNED > ${JSON.stringify(escape)}`]
    });
    expect(result.exitCode).not.toBe(0);
    expect(existsSync(escape)).toBe(false);
  });

  it("refuses a shell delete outside the advertised roots", async () => {
    const { root, outside } = await createFixture();
    const victim = path.join(outside, "secret.txt");
    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "auto" });

    const result = await sandbox.run({
      command: "bash",
      args: ["-lc", `unlink ${JSON.stringify(victim)}`]
    });
    expect(result.exitCode).not.toBe(0);
    expect(existsSync(victim)).toBe(true);
  });

  it("still runs ordinary in-workspace commands, including writes and scratch use", async () => {
    const { root } = await createFixture();
    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "auto" });

    const wrote = await sandbox.run({
      command: "bash",
      args: ["-lc", "echo inside > ./made-by-shell.txt && cat ./made-by-shell.txt"]
    });
    expect(wrote.exitCode).toBe(0);
    expect(wrote.stdout).toContain("inside");
    expect(await readFile(path.join(root, "made-by-shell.txt"), "utf8")).toContain("inside");

    // The sandbox's own temp directory is admitted on purpose: without it compilers, git, and test
    // runners break. (macOS's bare `mktemp` ignores TMPDIR for the per-user temp directory, which is
    // shared with other sandboxes and refused; `-p "$TMPDIR"` uses the sandbox's own.)
    const scratch = await sandbox.run({
      command: "bash",
      args: ["-lc", 'f="$(mktemp -p "$TMPDIR")"; echo scratch-ok > "$f"; cat "$f"; rm -f "$f"']
    });
    expect(scratch.exitCode).toBe(0);
    expect(scratch.stdout).toContain("scratch-ok");
  });

  it("keeps reads unconfined, exactly as the report states", async () => {
    const { root, outside } = await createFixture();
    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "auto" });
    const report = sandbox.describeConfinement();
    expect(report.shell.readConfinement).toBe("unenforced");

    const read = await sandbox.run({
      command: "bash",
      args: ["-lc", `cat ${JSON.stringify(path.join(outside, "secret.txt"))}`]
    });
    // This is the documented, deliberate gap — asserted so it can never become an unstated one.
    expect(read.exitCode).toBe(0);
    expect(read.stdout).toContain("OUTSIDE-SECRET");
  });

  it("reports the kernel rules derived from its own policy — the ones run() enforces", async () => {
    const { root } = await createFixture();
    const policy = { protectedPaths: [".env", ".ssh", ".git"], commandDenylist: ["sudo", "rm"] };
    const sandbox = new LocalSandbox({
      mode: "local", root, confineShell: "auto",
      commandDenylist: policy.commandDenylist, antiLeak: { forbiddenPaths: policy.protectedPaths }
    });
    const report = sandbox.describeConfinement();
    expect(report.shell.policyEnforcement).toBe("kernel-and-text-guard");
    // Before its first command the sandbox has no private temp directory, so no scratch space is writable.
    const resolved = resolveSandboxShellConfinement({ root, mode: "auto", ...policy, scratchDirectories: [] }).kernelRules!;
    expect(report.shell.kernelRules).toEqual(resolved);
    // Beside the workspace's own `.ssh`, the rules name the credential stores of this machine's home, every one of them.
    const roots = [root, realpathSync(root)];
    const stores = resolved.secretPaths.filter((entry) => !roots.some((base) => entry === path.join(base, ".ssh")));
    for (const home of [homedir(), userInfo().homedir]) {
      expect(stores).toEqual(expect.arrayContaining(SANDBOX_DEFAULT_HOME_SECRET_PATHS.map((store) => path.join(home, store))));
    }
    // The fixture lives under tmpdir(), which is no longer writable scratch space: the only anchor is the root.
    expect(report.summary).toContain(
      `no read or write: ${[".ssh", ...stores].sort().join(", ")}; no write: .env, .git; no move or delete: the workspace root; no exec: sudo; left to the text guard: rm`
    );
  });

  it("keeps the deny/allow lists grading the requested command, not the confinement driver", async () => {
    const { root } = await createFixture();
    const sandbox = new LocalSandbox({
      mode: "local",
      root,
      confineShell: "auto",
      commandDenylist: ["bash"]
    });
    await expect(sandbox.run({ command: "bash", args: ["-lc", "echo hi"] })).rejects.toThrow(
      /denied by policy: bash/
    );
  });
});
