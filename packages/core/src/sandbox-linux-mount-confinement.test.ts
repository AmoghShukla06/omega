import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalSandbox, SANDBOX_DEFAULT_HOME_SECRET_PATHS } from "./index.js";
import {
  LINUX_MOUNT_HOME_SECRET_PATHS,
  LINUX_MOUNT_SETUP_SCRIPT,
  linuxMountCommand,
  mountinfoEscape,
  planLinuxMountConfinement,
  probeLinuxMountConfinement,
  setLinuxMountProbeForTests
} from "./sandbox-linux-mount-confinement.js";
import { SANDBOX_DEFAULT_HOME_SECRET_PATHS } from "./sandbox-shell-confinement.js";

/**
 * Known issues "LocalSandbox never confines shell reads" and "A protected .git catches an unpredictable git
 * write only after it runs", on Linux: the command runs in a mount namespace (inside its user namespace) where
 * the protected paths are read-only binds (a write fails before it lands) and the home directory's credential
 * stores are hidden. Three evidence classes, kept apart:
 *  - plan and argv tests: deterministic, no kernel feature;
 *  - setup-script tests: the real script under `sh` with STUB `mount`/`setpriv` programs (a simulation of the call order);
 *  - live tests: a real mount namespace, skipped (and named as skipped) where this host forbids unprivileged user namespaces.
 */
const LINUX = process.platform === "linux";
const created: string[] = [];
afterEach(async () => {
  setLinuxMountProbeForTests(undefined);
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});
async function scratch(prefix: string, parent = tmpdir()): Promise<string> {
  const directory = await mkdtemp(path.join(parent, prefix));
  created.push(directory);
  return directory;
}

describe("planLinuxMountConfinement", () => {
  let root: string;
  beforeEach(async () => {
    root = await scratch("omega-linuxns-plan-");
  });

  it("binds an existing protected path read-only at its real path, and says an absent one was skipped", async () => {
    await mkdir(path.join(root, ".git"));
    const plan = planLinuxMountConfinement({ root, protectedPaths: [".git", "missing"], readOnlyPaths: [] });
    expect(plan.readOnly).toEqual([await realpathOf(path.join(root, ".git"))]);
    expect(plan.skipped).toEqual([expect.objectContaining({ path: "missing", reason: expect.stringContaining("does not exist") })]);
  });

  it("follows a symlinked protected path to its target, never binds the link itself", async () => {
    const outside = await scratch("omega-linuxns-target-");
    await symlink(outside, path.join(root, ".git"));
    const plan = planLinuxMountConfinement({ root, protectedPaths: [".git"] });
    expect(plan.readOnly).toEqual([await realpathOf(outside)]);
  });

  it("skips a protected path that holds the workspace itself rather than make the workspace read-only", async () => {
    const plan = planLinuxMountConfinement({ root, protectedPaths: ["."] });
    expect(plan.readOnly).toEqual([]);
    expect(plan.skipped).toEqual([expect.objectContaining({ reason: expect.stringContaining("workspace") })]);
  });

  it("hides the home credential stores that exist, and only those", async () => {
    const home = await scratch("omega-linuxns-home-");
    await mkdir(path.join(home, ".ssh"));
    await writeFile(path.join(home, ".aws"), "not a directory");
    const plan = planLinuxMountConfinement({ root, hideHomeSecrets: true, homeDirectories: [home] });
    expect(plan.hidden).toEqual([await realpathOf(path.join(home, ".aws")), await realpathOf(path.join(home, ".ssh"))].sort());
    expect(plan.hidden.some((entry) => entry.endsWith(".gnupg"))).toBe(false);
  });

  it("leaves a credential store alone when the workspace is inside it", async () => {
    const home = await scratch("omega-linuxns-home-");
    const inside = path.join(home, ".ssh", "project");
    await mkdir(inside, { recursive: true });
    const plan = planLinuxMountConfinement({ root: inside, hideHomeSecrets: true, homeDirectories: [home] });
    expect(plan.hidden).toEqual([]);
    expect(plan.skipped).toEqual([expect.objectContaining({ reason: expect.stringContaining("workspace") })]);
  });

  it("hides nothing unless asked (shell confinement off keeps today's behaviour)", async () => {
    const home = await scratch("omega-linuxns-home-");
    await mkdir(path.join(home, ".ssh"));
    expect(planLinuxMountConfinement({ root, homeDirectories: [home] }).hidden).toEqual([]);
  });

  it("keeps LINUX_MOUNT_HOME_SECRET_PATHS strictly equal to the shared SANDBOX_DEFAULT_HOME_SECRET_PATHS list", () => {
    expect(LINUX_MOUNT_HOME_SECRET_PATHS).toEqual(SANDBOX_DEFAULT_HOME_SECRET_PATHS);
  });

  it("hides all 17 classic home credential stores plus Omega vault stores and removes them from readOnly", async () => {
    const home = await scratch("omega-linuxns-all-secrets-");
    const dirs = [
      ".ssh", ".aws", ".gnupg", ".config/gcloud", ".kube",
      ".config/gh", ".azure", ".terraform.d", ".config/op", "Library/Keychains",
      ".omega", ".config/omega", ".config/anthropic", ".config/openai", ".config/configstore"
    ];
    const files = [
      ".docker/config.json", ".netrc", ".git-credentials", ".npmrc", ".pypirc",
      ".cargo/credentials", ".cargo/credentials.toml", ".codex/auth.json",
      ".claude/.credentials.json", ".vault-token", ".pgpass"
    ];
    expect(new Set([...dirs, ...files])).toEqual(new Set(LINUX_MOUNT_HOME_SECRET_PATHS));
    expect([...LINUX_MOUNT_HOME_SECRET_PATHS]).toEqual([...SANDBOX_DEFAULT_HOME_SECRET_PATHS]);
    for (const rel of dirs) {
      await mkdir(path.join(home, rel), { recursive: true });
    }
    for (const rel of files) {
      await mkdir(path.join(home, path.dirname(rel)), { recursive: true });
      await writeFile(path.join(home, rel), "dummy-secret-fixture");
    }
    const ghPath = path.join(home, ".config/gh");
    const gitCredPath = path.join(home, ".git-credentials");
    const plan = planLinuxMountConfinement({
      root,
      hideHomeSecrets: true,
      homeDirectories: [home],
      protectedPaths: [ghPath, gitCredPath]
    });
    for (const rel of [...dirs, ...files]) {
      const real = await realpathOf(path.join(home, rel));
      expect(plan.hidden, `expected ${rel} to be hidden`).toContain(real);
      expect(plan.readOnly, `expected ${rel} not to remain merely readOnly`).not.toContain(real);
    }
  });
});

describe("linuxMountCommand", () => {
  const tools = { mount: "/usr/bin/mount", setpriv: "/usr/bin/setpriv", shell: "/bin/sh" };
  const plan = { readOnly: ["/w/.git", "/w/a b$(touch pwned)"], hidden: ["/h/.ssh"], skipped: [] };

  it("adds a mount namespace and root in the namespace to the network namespace's unshare, keeping --net", () => {
    const wrapped = linuxMountCommand({ executable: "/usr/bin/unshare", args: ["--user", "--map-current-user", "--net", "--"] }, plan, tools, "git", ["status"], {});
    expect(wrapped.command).toBe("/usr/bin/unshare");
    const flags = wrapped.args.slice(0, wrapped.args.indexOf("--"));
    expect(flags).toEqual(expect.arrayContaining(["--user", "--map-root-user", "--net", "--mount"]));
    expect(flags).not.toContain("--map-current-user");
  });

  it("makes its own user, PID and mount namespaces when there is no network namespace", () => {
    const wrapped = linuxMountCommand(undefined, plan, tools, "git", [], { unshare: "/usr/bin/unshare" });
    expect(wrapped.command).toBe("/usr/bin/unshare");
    expect(wrapped.args.slice(0, wrapped.args.indexOf("--"))).toEqual(["--user", "--map-root-user", "--pid", "--fork", "--kill-child", "--mount"]);
  });

  it("passes every path and the command as separate argv entries, with a constant script", () => {
    const wrapped = linuxMountCommand({ executable: "/usr/bin/unshare", args: ["--user", "--map-root-user", "--net", "--"] }, plan, tools, "echo", ["$(id)", "a b"], {});
    expect(wrapped.args).toContain(LINUX_MOUNT_SETUP_SCRIPT);
    for (const entry of ["/w/.git", "/w/a b$(touch pwned)", "/h/.ssh", "echo", "$(id)", "a b"]) expect(wrapped.args).toContain(entry);
    // The only other entry that names the path is its mountinfo spelling (spaces as octal escapes), a plain argument too.
    expect(wrapped.args.filter((entry) => entry.includes("pwned") && entry !== "/w/a b$(touch pwned)")).toEqual(["/w/a\\040b$(touch\\040pwned)"]);
  });

  it("makes no mount namespace when there is nothing to bind or hide, and passes the loopback `ip` only when asked", () => {
    const base = { executable: "/usr/bin/unshare", args: ["--user", "--map-root-user", "--net", "--"] };
    const empty = { readOnly: [], hidden: [], skipped: [] };
    expect(linuxMountCommand(base, empty, tools, "x", [], {}).args.slice(0, linuxMountCommand(base, empty, tools, "x", [], {}).args.indexOf("--"))).not.toContain("--mount");
    expect(linuxMountCommand(base, plan, tools, "x", [], {}).args).toContain("--mount");
    expect(linuxMountCommand(base, empty, tools, "x", [], { loopbackIp: "/usr/sbin/ip" }).args).toContain("/usr/sbin/ip");
  });
});

describe("LINUX_MOUNT_SETUP_SCRIPT with stub mount and setpriv (a simulation of the call order, not a kernel)", () => {
  async function harness(): Promise<{ readonly dir: string; readonly log: string; readonly mount: string; readonly setpriv: string; readonly ro: string; readonly hidden: string }> {
    const dir = await scratch("omega-linuxns-stub-");
    const log = path.join(dir, "calls.log");
    const mount = path.join(dir, "mount");
    const setpriv = path.join(dir, "setpriv");
    await writeFile(mount, `#!/bin/sh\necho "mount $*" >> "${log}"\n[ -z "$STUB_MOUNT_FAIL" ] || [ "\${*#"$STUB_MOUNT_FAIL"}" = "$*" ] || exit 1\n`);
    await writeFile(setpriv, `#!/bin/sh\necho "setpriv $*" >> "${log}"\nwhile [ "$1" != "--" ] && [ $# -gt 0 ]; do shift; done; shift; exec "$@"\n`);
    await chmod(mount, 0o755);
    await chmod(setpriv, 0o755);
    const ro = path.join(dir, "gitdir");
    const hidden = path.join(dir, "secretdir");
    await mkdir(ro);
    await mkdir(hidden);
    return { dir, log, mount, setpriv, ro, hidden };
  }
  const run = (h: Awaited<ReturnType<typeof harness>>, extraEnv: Record<string, string> = {}, paths: { ro: string[]; hidden: string[] }, options = "ro,relatime"): ReturnType<typeof spawnSync> => {
    // The stub mount mounts nothing, so the read-only check reads a mountinfo fixture that lists every path with `options`.
    const mountinfo = path.join(h.dir, "mountinfo");
    writeFileSync(mountinfo, [...paths.ro, ...paths.hidden].map((entry) => `36 25 0:30 / ${mountinfoEscape(entry)} ${options} - ext4 /dev/sda1 rw`).join("\n") + "\n");
    const wrapped = linuxMountCommand(undefined, { readOnly: paths.ro, hidden: paths.hidden, skipped: [] }, { mount: h.mount, setpriv: h.setpriv, shell: "/bin/sh", stat: "/usr/bin/stat" }, "/bin/echo", ["ran"], { unshare: "/bin/true", mountinfo });
    // Drop the unshare prefix: run the script itself, as unshare would after making the namespaces.
    const script = wrapped.args.slice(wrapped.args.indexOf("--") + 1);
    return spawnSync(script[0]!, script.slice(1), { encoding: "utf8", env: { PATH: "/usr/bin:/bin", ...extraEnv } });
  };

  it("makes mounts private first, then binds and remounts read-only each path, then hides, then drops capabilities and runs the command", async () => {
    const h = await harness();
    const result = run(h, {}, { ro: [h.ro], hidden: [h.hidden] });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("ran\n");
    const calls = (await readFile(h.log, "utf8")).trim().split("\n");
    expect(calls[0]).toBe("mount --make-rprivate /");
    expect(calls[1]).toBe(`mount --bind -- ${h.ro} ${h.ro}`);
    // The path once: with a source too, `mount` drops the flags of a nosuid or noexec mount and the kernel refuses the remount.
    expect(calls[2]).toBe(`mount -o remount,bind,ro -- ${h.ro}`);
    expect(calls[3]).toContain("tmpfs");
    expect(calls[3]).toContain(h.hidden);
    expect(calls[calls.length - 1]).toMatch(/^setpriv .*--no-new-privs/);
  });

  it("refuses to run the command when mounts cannot be made private (exit 125)", async () => {
    const h = await harness();
    const result = run(h, { STUB_MOUNT_FAIL: "--make-rprivate /" }, { ro: [h.ro], hidden: [] });
    expect(result.status).toBe(125);
    expect(result.stdout).toBe("");
  });

  it("refuses to run the command when a read-only remount fails, instead of leaving the path writable (exit 125)", async () => {
    const h = await harness();
    const result = run(h, { STUB_MOUNT_FAIL: `-o remount,bind,ro -- ${h.ro}` }, { ro: [h.ro], hidden: [] });
    expect(result.status).toBe(125);
    expect(result.stdout).toBe("");
  });
  it("names the path twice when mount does not find it by its path alone (an older busybox and a space)", async () => {
    const h = await harness();
    const ro = path.join(h.dir, "git dir");
    await mkdir(ro);
    const once = `mount -o remount,bind,ro -- ${ro}`;
    await writeFile(h.mount, `#!/bin/sh\necho "mount $*" >> "${h.log}"\n[ "mount $*" != "${once}" ] || exit 1\n`);
    // The fixture writes the space as mountinfo does.
    const result = run(h, {}, { ro: [ro], hidden: [] });
    expect(result.status, String(result.stderr)).toBe(0);
    expect((await readFile(h.log, "utf8")).split("\n")).toEqual(expect.arrayContaining([once, `${once} ${ro}`]));
  });
  it("refuses when the remount says it worked and the mount is still writable, for a protected path and for a hidden file (exit 125)", async () => {
    const h = await harness();
    const file = path.join(h.dir, ".npmrc");
    await writeFile(file, "FIXTURE\n");
    for (const paths of [{ ro: [h.ro], hidden: [] }, { ro: [], hidden: [file] }]) {
      const result = run(h, {}, paths, "rw,relatime");
      expect(result.status).toBe(125);
      expect(result.stdout).toBe("");
      expect(result.stderr).toMatch(/is not (read-only after the remount|hidden read-only)/u);
    }
  });

  it("refuses a path that became a symlink after the plan was made (exit 125)", async () => {
    const h = await harness();
    const link = path.join(h.dir, "swapped");
    await symlink(h.ro, link);
    const result = run(h, {}, { ro: [link], hidden: [] });
    expect(result.status).toBe(125);
    expect(result.stdout).toBe("");
  });

  it("skips a path that no longer exists without failing", async () => {
    const h = await harness();
    const result = run(h, {}, { ro: [path.join(h.dir, "gone")], hidden: [] });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("ran\n");
  });
});

describe("LocalSandbox on Linux: what the report says when the mount namespace cannot be made", () => {
  it.skipIf(!LINUX)("keeps today's behaviour and says so in the confinement report, never claiming it", async () => {
    setLinuxMountProbeForTests({ ok: false, reason: "unprivileged user namespaces are restricted (kernel.apparmor_restrict_unprivileged_userns=1)" });
    const root = await scratch("omega-linuxns-report-");
    await mkdir(path.join(root, ".git"));
    await writeFile(path.join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "auto", antiLeak: { forbiddenPaths: [".git"] } });
    const report = sandbox.describeConfinement();
    expect(report.shell.mountNamespace).toMatchObject({ enforced: false, reason: expect.stringContaining("restricted") });
    expect(report.shell.warnings.join("\n")).toMatch(/mount namespace/i);
    expect(report.shell.warnings.join("\n")).toMatch(/put back/i);
    const result = await sandbox.run({ command: "/bin/echo", args: ["still runs"] });
    expect(result.stdout).toBe("still runs\n");
  });

  it.skipIf(!LINUX)("reports the mount namespace as enforced only when the probe found one", async () => {
    setLinuxMountProbeForTests({ ok: true, mount: "/usr/bin/mount", setpriv: "/usr/bin/setpriv", shell: "/bin/sh", unshare: "/usr/bin/unshare" });
    const root = await scratch("omega-linuxns-report-");
    await mkdir(path.join(root, ".git"));
    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "auto", antiLeak: { forbiddenPaths: [".git"] } });
    expect(sandbox.describeConfinement().shell.mountNamespace).toMatchObject({ enforced: true });
  });

  it.skipIf(!LINUX)("does nothing when shell confinement is off", async () => {
    setLinuxMountProbeForTests({ ok: true, mount: "/usr/bin/mount", setpriv: "/usr/bin/setpriv", shell: "/bin/sh", unshare: "/usr/bin/unshare" });
    const root = await scratch("omega-linuxns-report-");
    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "off", antiLeak: { forbiddenPaths: [".git"] } });
    expect(sandbox.describeConfinement().shell.mountNamespace).toBeUndefined();
  });
});

// Live: a real kernel mount namespace. Needs unprivileged user namespaces (Ubuntu 24.04: sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0).
const probe = probeLinuxMountConfinement();
const live = LINUX && probe.ok;
if (!probe.ok) process.stdout.write(`SKIPPED (${probe.reason}): the live mount namespace tests\n`);
/** The credential stores that are files: each is hidden by `/dev/null`, whose own mount (`/dev`) is nosuid and often noexec. */
const HOME_SECRET_FILES = [".npmrc", ".netrc", ".git-credentials", ".pypirc", ".docker/config.json"] as const;
describe.skipIf(!live)("live: a command in the mount namespace", () => {
  let root: string;
  let home: string;
  const savedHome = process.env.HOME;
  beforeEach(async () => {
    root = await scratch("omega-linuxns-live-");
    // Not under /tmp: the sandbox puts an empty directory there, so a test would find nothing in this home for the wrong reason.
    home = await scratch("omega-linuxns-livehome-", "/var/tmp");
    await mkdir(path.join(root, ".git", "hooks"), { recursive: true });
    await writeFile(path.join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
    await mkdir(path.join(home, ".ssh"));
    await writeFile(path.join(home, ".ssh", "id_rsa"), "FIXTURE-PRIVATE-KEY\n");
    process.env.HOME = home;
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
  });

  // The write sits in a script file, so the text guard cannot see it: only the kernel can stop it.
  async function runScript(body: string, network: "full" | "none" = "full") {
    await writeFile(path.join(root, "w.sh"), body);
    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "auto", network, antiLeak: { forbiddenPaths: [".git"] } });
    return sandbox.run({ command: "/bin/sh", args: ["./w.sh"] });
  }

  for (const network of ["full", "none"] as const) {
    it(`a write to .git/HEAD fails before it lands (network ${network})`, async () => {
      const result = await runScript("echo x > .git/HEAD\n", network);
      expect(result.exitCode).not.toBe(0);
      expect(await readFile(path.join(root, ".git", "HEAD"), "utf8")).toBe("ref: refs/heads/main\n");
    });
  }

  it("a write to .git/hooks fails, and a new file there is not created", async () => {
    const result = await runScript("echo '#!/bin/sh' > .git/hooks/pre-commit\n");
    expect(result.exitCode).not.toBe(0);
    await expect(readFile(path.join(root, ".git", "hooks", "pre-commit"), "utf8")).rejects.toThrow();
  });

  it("the command cannot undo the read-only bind (umount, remount rw, a nested namespace)", async () => {
    const result = await runScript(
      "umount .git 2>/dev/null; mount -o remount,rw .git 2>/dev/null; unshare -rm sh -c 'umount .git 2>/dev/null; mount -o remount,rw,bind .git .git 2>/dev/null; echo y > .git/HEAD' 2>/dev/null; echo z > .git/HEAD\n"
    );
    expect(result.exitCode).not.toBe(0);
    expect(await readFile(path.join(root, ".git", "HEAD"), "utf8")).toBe("ref: refs/heads/main\n");
  });

  it("reads inside the workspace and writes elsewhere in it still work", async () => {
    const result = await runScript("echo ok > out.txt && cat .git/HEAD\n");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("ref: refs/heads/main\n");
    expect(await readFile(path.join(root, "out.txt"), "utf8")).toBe("ok\n");
  });

  it("cat ~/.ssh/id_rsa sees nothing", async () => {
    const result = await runScript(`cat "${path.join(home, ".ssh", "id_rsa")}"; ls -A "${path.join(home, ".ssh")}"\n`);
    expect(result.stdout).not.toContain("FIXTURE-PRIVATE-KEY");
    expect(result.stdout).toBe("");
  });

  for (const files of [...HOME_SECRET_FILES.map((file) => [file]), [...HOME_SECRET_FILES]]) {
    it(`a command runs with ~/${files.join(", ~/")} in the home, and can neither read nor write it`, async () => {
      for (const file of files) {
        await mkdir(path.dirname(path.join(home, file)), { recursive: true });
        await writeFile(path.join(home, file), "FIXTURE-TOKEN\n");
      }
      const result = await runScript(`${files.map((file) => readAndWrite(path.join(home, file))).join("")}echo ran\n`);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toBe("ran\n");
      for (const file of files) expect(await readFile(path.join(home, file), "utf8")).toBe("FIXTURE-TOKEN\n");
    });
  }
  // The mount is made in an outer user namespace, so its flags are locked for the sandbox's own, as the host's are.
  it.each([
    ["a Git project", "nosuid,nodev", [], ""],
    ["a Git project that /etc/fstab gives to a disk that is not there", "nosuid,nodev", [], "UUID=00000000-dead-beef-0000-000000000000 GIT ext4 defaults 0 0"],
    ["a Git project that is the source of a bind in /etc/fstab", "nosuid,nodev", [], "GIT /omega-elsewhere none bind 0 0"],
    ["a Git project and a home with credential files", "nosuid,nodev,noexec,noatime", HOME_SECRET_FILES, ""]
  ] as const)("the same for %s, on a %s mount", async (_what, flags, files, fstab) => {
    const disk = await scratch("omega-linuxns-flags-");
    const git = path.join(disk, "work space", ".git");
    const table = path.join(await scratch("omega-linuxns-fstab-"), "fstab");
    await writeFile(table, `${fstab.replace("GIT", mountinfoEscape(git))}\n`);
    const secrets = [...files, ".ssh/id_rsa"];
    const wrapped = linuxMountCommand(
      undefined, { readOnly: [git], hidden: [path.join(disk, ".ssh"), ...files.map((file) => path.join(disk, file))], skipped: [] }, probe as Extract<typeof probe, { ok: true }>, "/bin/sh",
      ["-c", `${secrets.map((file) => readAndWrite(path.join(disk, file))).join("")}{ echo y > "${git}/HEAD"; } 2>/dev/null; cat "${git}/HEAD"; echo ran`], {}
    );
    const setup = [
      ...(fstab === "" ? [] : [`mount --bind -- "$2" /etc/fstab || exit 89`]),
      `mount -t tmpfs -o ${flags} tmpfs "$1" && cd "$1" && mkdir -p .ssh .docker "work space/.git" && echo main > "work space/.git/HEAD" || exit 90`,
      `for f in ${secrets.join(" ")}; do echo FIXTURE-TOKEN > "$f"; done; shift 2; "$@"; code=$?`,
      `for f in ${secrets.join(" ")}; do [ "$(cat "$f")" = FIXTURE-TOKEN ] || exit 91; done; exit $code`
    ].join("\n");
    const ran = spawnSync((probe as { unshare: string }).unshare, ["--user", "--map-root-user", "--mount", "/bin/sh", "-c", setup, "sh", disk, table, wrapped.command, ...wrapped.args], { encoding: "utf8", timeout: 20_000 });
    expect(ran.status, ran.stderr).toBe(0);
    expect(ran.stdout).toBe("main\nran\n");
  });
  it("the host's own files are unchanged afterwards", async () => {
    await runScript("echo x > .git/HEAD || true\n");
    expect(await readFile(path.join(home, ".ssh", "id_rsa"), "utf8")).toBe("FIXTURE-PRIVATE-KEY\n");
  });
});

/** Shell lines that print what a file holds and try to change it, saying nothing when both fail. */
function readAndWrite(file: string): string {
  return `cat "${file}" 2>/dev/null; { echo changed > "${file}"; } 2>/dev/null; cat "${file}" 2>/dev/null; rm -f "${file}" 2>/dev/null\n`;
}
async function realpathOf(target: string): Promise<string> {
  const { realpath } = await import("node:fs/promises");
  return realpath(target);
}
