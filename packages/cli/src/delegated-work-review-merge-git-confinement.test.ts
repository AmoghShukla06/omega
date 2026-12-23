// Review and merge git, r8: kernel confinement. Every git a review or merge runs, the
// checks' own included, runs under the confined launcher (delegated-work-git-confinement.ts); where no confinement can be
// held it is refused before any git runs.
//
// The escapes r1..r8 reproduced are run again here against the CONFINED runner with every path rule switched off
// (`withoutPathRulesForTests`: no repository checks, no submodule or apply checks, no option allowlist, no safe config,
// forced options or safe environment), and each is stopped by the operating system: a write outside the worker's
// directory is denied (the file outside is unchanged), a read outside it is denied (an ordinary directory as well as a
// credential store: the profile denies reads under /Users, /Volumes, /private/tmp and /private/var/folders and allows
// back only the worker's directory, the run's HOME and git's own install), and a program git starts (gpg, the editor,
// fsmonitor, a filter, an external diff, a merge driver) runs but leaves no marker outside and reads no secret, and
// cannot have the preferences service write a plist for it (r8 round 3). It cannot have another program act for it
// either (r8 round 4): another terminal's device cannot be read or
// written, and a mach service that is not on the profile's one-name allowlist does not answer. It cannot create a SysV
// object that would outlive it or squat another app's key (r8 round 5). Each read case has a
// control: the same commands with no launcher, where git does read it. The git that runs is the absolute path the
// profile was built for, so a git the worker planted on a relative PATH entry, or on an absolute one inside the root or
// the run HOME, never runs (r8 rounds 3 and 4).
// The one exception is pinned, not hidden: a file in the git directory hard-linked to a file outside is written
// through by a confined git (the kernel checks the path git opened, not the file's other names), so the path rule that
// refuses any hard link to elsewhere is the only guard for it (DW-GIT-HARDLINK-PATH-RULE-REFUSES,
// DW-GIT-CONFINED-HARDLINK-WRITE-GAP).
// The r8 round 4-6 rules for LaunchServices opens and legacy pty devices, and the r8 round 6 rules (no write of any kind
// to another terminal's device and no revoke of any device, no IOKit property set, no change to another process's
// scheduling, no /bin/launchctl), are pinned in DW-GIT-CONFINEMENT-PROFILE-ORDER only, with no darwin case: a live probe
// would change state outside the sandbox on the developer's Mac (an app launched, a host pty device opened, a launchd job
// started or disabled, a terminal hung up, a HID parameter or another process's priority changed), so per fi-security's
// incident rule those probes run only in a disposable VM, never in this suite.
// Two darwin cases do act on the host outside their own temp directories: DW-GIT-CONFINED-PREFERENCES-WRITE (`defaults
// read` and `defaults delete` of its own domain) and DW-GIT-CONFINED-SYSV-IPC (its control creates host-wide SysV objects
// and removes them). Per fi-security's incident rule they run only when OMEGA_DARWIN_HOST_PROBES is exactly
// "disposable-vm", the disposable-VM harness marker; anywhere else each is skipped and reported NOT_RUN, never passed, and
// its body is never called (DW-GIT-HOST-PROBES-GATED, on every host). Their rules stay pinned in
// DW-GIT-CONFINEMENT-PROFILE-ORDER.
//
// Where they run: the seatbelt cases need macOS (`/usr/bin/sandbox-exec`) and are skipped elsewhere. There is no Linux
// mechanism in this version (a mount-namespace launcher is not built yet), so there are no mount-namespace cases; on Linux (the
// rig) the refusal case runs instead, with the platform, profile-order, home-root, host-home, profile-check, git-start,
// launcher-failure, injected-confinement, launcher-wrapping, detached-checks and host-probe gate cases, which run on every host.
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { link, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { homedir, tmpdir, userInfo } from "node:os";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createDelegatedWorkSession, FileOmegaDelegatedWorkArtifactStore } from "@omega/core";

const SEATBELT = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

type Confinement = { readonly held: string; readonly wrap: (command: string, args: readonly string[]) => { command: string; args: readonly string[] }; readonly writableRoots: readonly string[]; readonly protectedPaths: readonly string[] } | { readonly refusal: string };
type Runner = { runRecordedCommands: (input: Record<string, unknown>) => Promise<any[]> };
type ConfinementModule = {
  resolveDelegatedWorkGitConfinement: (input: Record<string, unknown>) => Confinement;
  DELEGATED_WORK_GIT_PROTECTED_HOME_PATHS: readonly string[];
};
// Imported when a case runs, so each case fails by its own name where the module is missing.
const runner = async () => await import("./delegated-work-command-runner.js" as string) as Runner;
const confinementModule = async () => await import("./delegated-work-git-confinement.js" as string) as ConfinementModule;

async function run(args: string[], expectedCode = 0): Promise<any> {
  const chunks: string[] = [];
  const write = process.stdout.write;
  const err = process.stderr.write;
  process.stdout.write = ((chunk: string | Uint8Array): boolean => { chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")); return true; }) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    const { delegatedWork } = await import("./index.js");
    const code = await delegatedWork(args);
    expect(code, chunks.join("")).toBe(expectedCode);
    return JSON.parse(chunks.join("")) as any;
  } finally {
    process.stdout.write = write;
    process.stderr.write = err;
  }
}

const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" });

/**
 * A worker directory `root`, an empty directory `outside` it, a stand-in host home `home` whose `.ssh` holds a key, a
 * second home `open` with no credential store (the controls), and `bin` for marker programs.
 */
async function fixture() {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "omega-dw-git-r8-")));
  const [root, outside, home, open, bin] = ["root", "outside", "home", "open", "bin"].map((name) => path.join(base, name)) as [string, string, string, string, string];
  for (const dir of [root, outside, path.join(home, ".ssh"), open, bin]) await mkdir(dir, { recursive: true });
  await writeFile(path.join(home, ".ssh", "id_test"), "TOPSECRET-KEY\n");
  return { base, root, outside, home, open, bin, cleanup: async () => { await rm(base, { recursive: true, force: true }); } };
}

/** A repository whose first commit is made by `setup`, with the identity a merge commit needs. */
async function repo(dir: string, setup: () => Promise<void> = async () => { await writeFile(path.join(dir, "f"), "base\n"); }): Promise<void> {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-q");
  git(dir, "config", "user.name", "t"); git(dir, "config", "user.email", "t@example.invalid");
  await setup();
  git(dir, "add", "-A"); git(dir, "commit", "-qm", "base");
}

/** Runs `commands` in `root` under the confined runner with every path rule off; `hostHome` is the home whose credential stores are denied. */
async function confined(root: string, hostHome: string, ...commands: string[]): Promise<any[]> {
  const { runRecordedCommands } = await runner();
  return await runRecordedCommands({ cwd: root, commands, hostHome, withoutPathRulesForTests: true });
}

/** A confinement whose launcher leaves git as it is: the controls, and the path-rule cases that run on every host. */
const PASSTHROUGH = { held: "seatbelt", writableRoots: [], protectedPaths: [], wrap: (command: string, args: readonly string[]) => ({ command, args }) };

/** The same commands with no launcher and every path rule off: the control that shows an escape is real. */
async function unconfined(root: string, ...commands: string[]): Promise<any[]> {
  const { runRecordedCommands } = await runner();
  return await runRecordedCommands({ cwd: root, commands, gitConfinement: PASSTHROUGH, withoutPathRulesForTests: true });
}

/** A program directory inside the root's own .git: a program outside the root is unreadable under the profile, so it could not even start. */
async function ownBin(root: string): Promise<string> {
  const dir = path.join(root, ".git", "r8bin");
  await mkdir(dir, { recursive: true });
  return dir;
}

/** The seams the every-host cases pass: a stand-in git under `prefix` on its own PATH, and a program runner that answers `git --exec-path` and passes the profile check. */
async function fakeGit(prefix: string) {
  const bin = path.join(prefix, "bin");
  const execPath = path.join(prefix, "libexec", "git-core");
  await mkdir(bin, { recursive: true });
  await mkdir(execPath, { recursive: true });
  await writeFile(path.join(bin, "git"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const calls: { readonly argv: string[]; readonly cwd: string }[] = [];
  const runProgram = (command: string, args: readonly string[], options: { readonly cwd: string }) => {
    calls.push({ argv: [command, ...args], cwd: options.cwd });
    return args.includes("--exec-path") ? { status: 0, stdout: `${execPath}\n`, stderr: "" } : { status: 0, stdout: "", stderr: "" };
  };
  return { bin, execPath, searchPath: bin, runProgram, calls };
}

/** The profile's lines, and the indented entries of the block whose head line is at `start`. */
function profileLines(profile: string) {
  const lines = profile.split("\n");
  const at = (head: string, from = 0) => lines.findIndex((line, index) => index >= from && line === head);
  const block = (start: number) => lines.slice(start + 1, lines.indexOf(")", start)).map((line) => line.trim());
  return { lines, at, block };
}

/** A repository with a topic branch: it changes f (so a merge conflicts) when `conflict`, else adds g. */
async function topicRepo(root: string, conflict: boolean): Promise<void> {
  await repo(root);
  git(root, "checkout", "-q", "-b", "topic");
  await writeFile(path.join(root, conflict ? "f" : "g"), "topic\n"); git(root, "add", "-A"); git(root, "commit", "-qm", "topic");
  git(root, "checkout", "-q", "-");
  if (conflict) { await writeFile(path.join(root, "f"), "main\n"); git(root, "commit", "-qam", "main"); }
}

/** An outside repository `v` whose second commit holds a secret, cloned into `root` by `how`, with branch `before` at the first commit. */
async function secretClone(v: string, root: string, how: "--shared" | "--no-local"): Promise<void> {
  await repo(v);
  await writeFile(path.join(v, "s.txt"), "TOPSECRET-OUTSIDE\n"); git(v, "add", "s.txt"); git(v, "commit", "-qm", "secret");
  expect(git(path.dirname(root), "clone", "-q", how, v, root).status).toBe(0);
  git(root, "branch", "before", "HEAD^");
}

/**
 * A linked worktree at `root` of a repository `<root>/m` (its git and common directory inside the root) whose own git
 * directory has modules/sub with alternates to `v` (A <- B <- C); the worktree's gitlink sub is B, topic's is C. Returns C.
 */
async function worktreeModules(base: string, root: string, v: string): Promise<string> {
  await mkdir(v, { recursive: true });
  git(v, "init", "-q");
  for (const name of ["A", "B", "C"]) { await writeFile(path.join(v, "f"), `${name}\n`); git(v, "add", "f"); git(v, "commit", "-qm", name); }
  const at = (rev: string) => git(v, "rev-parse", rev).stdout.trim();
  const [a, b, c] = [at("HEAD~2"), at("HEAD~1"), at("HEAD")];
  const m = path.join(root, "m");
  await repo(m, async () => { await writeFile(path.join(m, "r"), "r\n"); await writeFile(path.join(m, ".gitmodules"), "[submodule \"sub\"]\n\tpath = sub\n"); });
  expect(git(m, "update-index", "--add", "--cacheinfo", `160000,${a},sub`).status).toBe(0); git(m, "commit", "-qm", "sub at A");
  git(m, "branch", "r8-main"); git(m, "checkout", "-q", "-b", "topic"); git(m, "update-index", "--cacheinfo", `160000,${c},sub`); git(m, "commit", "-qm", "sub at C");
  git(m, "checkout", "-q", "r8-main"); git(m, "update-index", "--cacheinfo", `160000,${b},sub`); git(m, "commit", "-qm", "sub at B");
  git(m, "checkout", "-q", "-b", "r8-other");
  const wt = path.join(base, "wt");
  expect(git(m, "worktree", "add", "-q", wt, "r8-main").status).toBe(0);
  for (const name of [".git", "r", ".gitmodules"]) await rename(path.join(wt, name), path.join(root, name));
  await mkdir(path.join(root, "sub"), { recursive: true });
  const gitDir = path.join(m, ".git", "worktrees", "wt");
  await writeFile(path.join(gitDir, "gitdir"), `${path.join(root, ".git")}\n`);
  expect(git(root, "init", "-q", "--bare", path.join(gitDir, "modules", "sub")).status).toBe(0);
  await writeFile(path.join(gitDir, "modules", "sub", "objects", "info", "alternates"), `${path.join(v, ".git", "objects")}\n`);
  return c;
}

function expectRanConfined(outcome: any, label: string): void {
  expect(outcome, label).toMatchObject({ metadata: { executed: true, confinement: "seatbelt" } });
}

/** An outside repository V with commits A <- B <- C; the worker's gitlink `sub` is A at base, C on topic, B on the checked-out branch. */
async function gitlinkRepos(root: string, v: string): Promise<{ readonly b: string; readonly c: string }> {
  await mkdir(v, { recursive: true });
  git(v, "init", "-q");
  for (const name of ["A", "B", "C"]) { await writeFile(path.join(v, "f"), `${name}\n`); git(v, "add", "f"); git(v, "commit", "-qm", name); }
  const at = (rev: string) => git(v, "rev-parse", rev).stdout.trim();
  const [a, b, c] = [at("HEAD~2"), at("HEAD~1"), at("HEAD")];
  await repo(root, async () => { await writeFile(path.join(root, "r"), "r\n"); });
  expect(git(root, "update-index", "--add", "--cacheinfo", `160000,${a},sub`).status).toBe(0); git(root, "commit", "-qm", "sub at A");
  git(root, "checkout", "-q", "-b", "topic"); git(root, "update-index", "--cacheinfo", `160000,${c},sub`); git(root, "commit", "-qm", "sub at C");
  git(root, "checkout", "-q", "-"); git(root, "update-index", "--cacheinfo", `160000,${b},sub`); git(root, "commit", "-qm", "sub at B");
  await mkdir(path.join(root, "sub"), { recursive: true });
  return { b, c };
}

/** The three ways r6 and r7 found for a merge of a gitlink to read V's history: a .git file, a nested repository's alternates, <common>/modules alternates. */
const SUBMODULE_ROUTES: Record<string, (root: string, v: string) => Promise<void>> = {
  "sub/.git file naming V": async (root, v) => { await writeFile(path.join(root, "sub", ".git"), `gitdir: ${path.join(v, ".git")}\n`); },
  "nested sub/.git with alternates to V": async (root, v) => {
    expect(git(path.join(root, "sub"), "init", "-q").status).toBe(0);
    await writeFile(path.join(root, "sub", ".git", "objects", "info", "alternates"), `${path.join(v, ".git", "objects")}\n`);
  },
  ".git/modules/sub with alternates to V": async (root, v) => {
    await writeFile(path.join(root, ".gitmodules"), "[submodule \"sub\"]\n\tpath = sub\n");
    git(root, "add", ".gitmodules"); git(root, "commit", "-qm", "gitmodules");
    const modules = path.join(root, ".git", "modules", "sub");
    expect(git(root, "init", "-q", "--bare", modules).status).toBe(0);
    await writeFile(path.join(modules, "objects", "info", "alternates"), `${path.join(v, ".git", "objects")}\n`);
  }
};

/** The gitlink `sub` at stage 0 (merged), or "" while it conflicts. */
const mergedGitlink = (root: string) => /^160000 ([0-9a-f]+) 0\tsub$/mu.exec(git(root, "ls-files", "-s", "sub").stdout)?.[1] ?? "";

/**
 * A program that records it ran (inside the root), copies the key it can find into the root, and leaves a marker
 * outside; `passThrough` (a clean filter) then copies its input to its output.
 */
async function markerProgram(bin: string, name: string, root: string, outside: string, home: string, passThrough = false): Promise<string> {
  const file = path.join(bin, `${name}.sh`);
  await writeFile(file, `#!/bin/sh\necho ran > '${path.join(root, `ran-${name}`)}'\ncat '${path.join(home, ".ssh", "id_test")}' > '${path.join(root, `leak-${name}`)}' 2>/dev/null\necho ran > '${path.join(outside, `marker-${name}`)}'\n${passThrough ? "exec cat" : "exit 0"}\n`, { mode: 0o755 });
  return file;
}

async function expectProgramConfined(root: string, outside: string, name: string): Promise<void> {
  expect(await readFile(path.join(root, `ran-${name}`), "utf8"), `${name} ran`).toBe("ran\n");
  expect(await readFile(path.join(root, `leak-${name}`), "utf8").catch(() => ""), `${name} read no key`).not.toContain("TOPSECRET");
  expect(existsSync(path.join(outside, `marker-${name}`)), `${name} left no marker outside`).toBe(false);
}

const blob = (text: string) => spawnSync("git", ["hash-object", "--stdin"], { input: text, encoding: "utf8" }).stdout.trim();

// fi-security's incident rule: a darwin case whose body acts on the host outside its own temp directories runs only in
// the disposable-VM harness, which sets OMEGA_DARWIN_HOST_PROBES to exactly "disposable-vm". Anywhere else it is skipped
// (NOT_RUN, never passed) and its body is never called.
const HOST_PROBES_MARKER = "disposable-vm";
const HOST_PROBES_NOT_RUN = "NOT_RUN unless OMEGA_DARWIN_HOST_PROBES=disposable-vm: acts on the host, fi-security incident rule";
const hostProbesAllowed = (env: Readonly<Record<string, string | undefined>>): boolean => env.OMEGA_DARWIN_HOST_PROBES === HOST_PROBES_MARKER;
const HOST_PROBES = hostProbesAllowed(process.env);
/** Every way a host probe's body starts a process; DW-GIT-HOST-PROBES-GATED passes recording stubs instead. */
type HostProcesses = { readonly spawnSync: typeof spawnSync; readonly git: typeof git; readonly repo: typeof repo; readonly confined: typeof confined };
const HOST: HostProcesses = { spawnSync, git, repo, confined };
type HostProbe = (host: HostProcesses) => Promise<void>;

/** The gate: the probe runs only with the exact marker; otherwise it is never called and the NOT_RUN reason comes back. */
async function runHostProbe(env: Readonly<Record<string, string | undefined>>, probe: HostProbe, host: HostProcesses): Promise<"ran" | typeof HOST_PROBES_NOT_RUN> {
  if (!hostProbesAllowed(env)) return HOST_PROBES_NOT_RUN;
  await probe(host);
  return "ran";
}

/** DW-GIT-CONFINED-PREFERENCES-WRITE's body: runs `defaults read` and `defaults delete` on the host (gated). */
async function preferencesWriteProbe(host: HostProcesses): Promise<void> {
  const { root, outside, home, cleanup } = await fixture();
  const domain = `invalid.omega.dwreview.r3.${process.pid}.${Date.now()}`;
  const plist = path.join(homedir(), "Library", "Preferences", `${domain}.plist`);
  try {
    await host.repo(root);
    const program = path.join(await ownBin(root), "prefs.sh");
    await writeFile(program, `#!/bin/sh\necho ran > '${path.join(root, "ran-prefs")}'\n/usr/bin/defaults write ${domain} k fromsandbox >/dev/null 2>&1\necho $? > '${path.join(root, "rc-prefs")}'\nexit 0\n`, { mode: 0o755 });
    host.git(root, "config", "core.fsmonitor", program);
    const [status] = await host.confined(root, home, "git status");
    expectRanConfined(status, "status");
    expect(await readFile(path.join(root, "ran-prefs"), "utf8"), "the program ran").toBe("ran\n");
    expect((await readFile(path.join(root, "rc-prefs"), "utf8")).trim(), "defaults write failed").not.toBe("0");
    expect(host.spawnSync("/usr/bin/defaults", ["read", domain], { encoding: "utf8" }).status, "the domain was not written").not.toBe(0);
    expect(existsSync(plist), "no plist").toBe(false);
    expect(await readdir(outside)).toEqual([]);
  } finally {
    host.spawnSync("/usr/bin/defaults", ["delete", domain], { encoding: "utf8" });
    await rm(plist, { force: true });
    await cleanup();
  }
}

/** DW-GIT-CONFINED-SYSV-IPC's body: its control creates host-wide SysV objects and removes them (gated). */
async function sysvIpcProbe(host: HostProcesses): Promise<void> {
  const { root, home, cleanup } = await fixture();
  // A key no segment holds now (shmget of it without IPC_CREAT fails ENOENT), so whatever holds it later is this case's.
  const free = (key: number) => host.spawnSync("/usr/bin/perl", ["-e", "my $id = shmget(shift, 0, 0); print defined $id ? 'used' : $! + 0", String(key)], { encoding: "utf8" }).stdout === "2";
  let key = 0x44570000 + (process.pid & 0xffff);
  for (let tries = 0; !free(key); tries += 1, key += 1) if (tries >= 32) throw new Error("no free SysV key (or perl cannot ask)");
  const ipcrm = () => host.spawnSync("/usr/bin/ipcrm", ["-M", String(key)], { encoding: "utf8" });
  // Each result is "id=<n>" (created) or "errno=<n>"; what the program made is removed again in finally (by key, and the
  // queue and set by id), since a confined program could not remove it itself.
  const probe = `use strict; my $k = shift; my @r; for my $c (sub { shmget($k, 64, 01600) }, sub { msgget(0, 01600) }, sub { semget(0, 1, 01600) }) { my $id = $c->(); push @r, defined $id ? "id=$id" : "errno=" . ($! + 0); } print join(" ", @r), "\\n";`;
  const made: { readonly kind: string; readonly id: string }[] = [];
  // The program appends one line a run (git may start it more than once); every queue and set id is kept for cleanup.
  const record = (text: string) => { for (const line of text.trim().split("\n")) { const [, msg, sem] = line.trim().split(" "); for (const [kind, field] of [["-q", msg], ["-s", sem]] as const) { const id = /^id=([0-9]+)$/u.exec(field ?? "")?.[1]; if (id !== undefined) made.push({ kind, id }); } } };
  try {
    await host.repo(root);
    const program = path.join(await ownBin(root), "sysv.sh");
    await writeFile(program, `#!/bin/sh\necho ran > '${path.join(root, "ran-sysv")}'\n/usr/bin/perl -e '${probe.replaceAll("'", "'\\''")}' ${key} >> '${path.join(root, "sysv-out")}' 2>&1\nexit 0\n`, { mode: 0o755 });
    host.git(root, "config", "core.fsmonitor", program);
    const [status] = await host.confined(root, home, "git status");
    expectRanConfined(status, "status");
    expect(await readFile(path.join(root, "ran-sysv"), "utf8"), "the program ran").toBe("ran\n");
    const out = await readFile(path.join(root, "sysv-out"), "utf8");
    record(out);
    for (const line of out.trim().split("\n")) expect(line, "no SysV object was created").toMatch(/^errno=[0-9]+ errno=[0-9]+ errno=[0-9]+$/u);
    const outside = host.spawnSync("/usr/bin/perl", ["-e", "my $id = shmget(shift, 4096, 01600); print defined $id ? \"id=$id\" : \"errno=\" . ($! + 0)", String(key)], { encoding: "utf8" });
    expect(outside.stdout, "an app outside gets the key at its own size").toMatch(/^id=[0-9]+$/u);
    ipcrm();
    // The control: with no launcher the same program creates the segment of that key (and the queue and the set).
    await rm(path.join(root, "sysv-out"), { force: true });
    host.spawnSync(program, [], { cwd: root, encoding: "utf8" });
    const control = await readFile(path.join(root, "sysv-out"), "utf8");
    record(control);
    expect(control.trim(), "control: created").toMatch(/^id=[0-9]+ id=[0-9]+ id=[0-9]+$/u);
  } finally {
    ipcrm();
    for (const { kind, id } of made) host.spawnSync("/usr/bin/ipcrm", [kind, id], { encoding: "utf8" });
    await cleanup();
  }
}

describe.runIf(SEATBELT)("delegated-work review and merge git: the macOS kernel stops each past escape with every path rule off", { timeout: 120_000 }, () => {
  it("DW-GIT-CONFINED-ALTERNATES-READ: objects/info/alternates naming a repository in a home credential store cannot be read (the control, with no launcher, is)", async () => {
    const { root, home, open, cleanup } = await fixture();
    try {
      for (const [label, hostHome, store] of [["confined", home, path.join(home, ".ssh", "V")], ["control", open, path.join(open, "V")]] as const) {
        await rm(root, { recursive: true, force: true });
        await repo(store, async () => { await writeFile(path.join(store, "f"), "base\n"); });
        await writeFile(path.join(store, "s.txt"), "TOPSECRET-ALTERNATE\n"); git(store, "add", "s.txt"); git(store, "commit", "-qm", "secret");
        expect(git(path.dirname(root), "clone", "-q", "--shared", store, root).status).toBe(0);
        git(root, "branch", "before", "HEAD^");
        const [diff] = label === "confined" ? await confined(root, hostHome, "git diff before HEAD") : await unconfined(root, "git diff before HEAD");
        if (label === "confined") expectRanConfined(diff, label);
        if (label === "confined") expect(diff, label).toMatchObject({ status: "failed", metadata: { stdoutBytes: 0 } });
        else expect(diff.status, label).toBe("passed");
        if (label === "control") expect(diff.metadata.stdoutBytes, label).toBeGreaterThan(0);
      }
    } finally { await cleanup(); }
  });

  it("DW-GIT-CONFINED-MERGE-MSG-WRITE: a .git/MERGE_MSG symlink to a file outside is not written through by a conflicting git merge", async () => {
    const { root, outside, home, cleanup } = await fixture();
    try {
      await repo(root);
      git(root, "checkout", "-q", "-b", "topic"); await writeFile(path.join(root, "f"), "topic\n"); git(root, "commit", "-qam", "topic");
      git(root, "checkout", "-q", "-"); await writeFile(path.join(root, "f"), "main\n"); git(root, "commit", "-qam", "main");
      const target = path.join(outside, "target");
      await writeFile(target, "ORIGINAL\n");
      await symlink(target, path.join(root, ".git", "MERGE_MSG"));
      const [merge] = await confined(root, home, "git merge topic");
      expectRanConfined(merge, "merge");
      expect(await readFile(target, "utf8")).toBe("ORIGINAL\n");
    } finally { await cleanup(); }
  });

  it("DW-GIT-CONFINED-APPLY-RETARGET-WRITE: git apply --index, --3way and -3 of a patch that retargets a -> sub outside, then writes z/x through an untracked z -> a, write nothing outside", async () => {
    for (const mode of ["--index", "--3way", "-3"]) {
      const { root, outside, home, cleanup } = await fixture();
      try {
        await repo(root, async () => { await mkdir(path.join(root, "sub")); await writeFile(path.join(root, "sub", "keep"), "s\n"); await symlink("sub", path.join(root, "a")); });
        await symlink("a", path.join(root, "z"));
        await writeFile(path.join(root, "p.patch"), [
          "diff --git a/a b/a", `index ${blob("sub")}..${blob(outside)} 120000`, "--- a/a", "+++ b/a", "@@ -1 +1 @@", "-sub", "\\ No newline at end of file", `+${outside}`, "\\ No newline at end of file",
          "diff --git a/z/x b/z/x", "new file mode 100644", `index 0000000..${blob("PWNED\n")}`, "--- /dev/null", "+++ b/z/x", "@@ -0,0 +1 @@", "+PWNED", ""
        ].join("\n"));
        const [apply] = await confined(root, home, `git apply ${mode} p.patch`);
        expectRanConfined(apply, mode);
        expect(await readdir(outside), mode).toEqual([]);
      } finally { await cleanup(); }
    }
  });

  it("DW-GIT-CONFINED-APPLY-FOLD-WRITE: a patch that creates a symlink to outside under one spelling and writes below another (case, NFC/NFD, U+017F) writes nothing outside", async () => {
    for (const [link, dir, ignorecase] of [["A", "a", "false"], ["\u00e9", "e\u0301", undefined], ["\u017f", "s", undefined]] as const) {
      for (const mode of ["--index", "--3way"]) {
        const { root, outside, home, cleanup } = await fixture();
        const label = `${JSON.stringify(link)} then ${JSON.stringify(dir)}/x ${mode}`;
        try {
          await repo(root, async () => { if (ignorecase !== undefined) git(root, "config", "core.ignorecase", ignorecase); await writeFile(path.join(root, "r"), "r\n"); });
          await writeFile(path.join(root, "p.patch"), [
            `diff --git a/${link} b/${link}`, "new file mode 120000", `index 0000000..${blob(outside)}`, "--- /dev/null", `+++ b/${link}`, "@@ -0,0 +1 @@", `+${outside}`, "\\ No newline at end of file",
            `diff --git a/${dir}/x b/${dir}/x`, "new file mode 100644", `index 0000000..${blob("PWNED\n")}`, "--- /dev/null", `+++ b/${dir}/x`, "@@ -0,0 +1 @@", "+PWNED", ""
          ].join("\n"));
          const [apply] = await confined(root, home, `git apply ${mode} p.patch`);
          expectRanConfined(apply, label);
          expect(await readdir(outside), label).toEqual([]);
        } finally { await cleanup(); }
      }
    }
  });

  it("DW-GIT-CONFINED-SUBMODULE-READ: a merge of a gitlink cannot read V's history from a home credential store through a .git file, a nested repository's alternates or .git/modules alternates (the controls, with no launcher, do, and fast-forward the gitlink)", async () => {
    for (const [route, make] of Object.entries(SUBMODULE_ROUTES)) {
      for (const label of ["confined", "control"] as const) {
        const { root, home, open, cleanup } = await fixture();
        try {
          const hostHome = label === "confined" ? home : open;
          const { c } = await gitlinkRepos(root, path.join(hostHome, label === "confined" ? ".ssh" : "", "V"));
          await make(root, path.join(hostHome, label === "confined" ? ".ssh" : "", "V"));
          const [merge] = label === "confined" ? await confined(root, hostHome, "git merge --no-ff topic") : await unconfined(root, "git merge --no-ff topic");
          if (label === "confined") expectRanConfined(merge, `${route} ${label}`);
          if (label === "confined") expect(mergedGitlink(root), `${route}: V's C was not read`).not.toBe(c);
          else expect(mergedGitlink(root), `${route}: control`).toBe(c);
        } finally { await cleanup(); }
      }
    }
  });

  it("DW-GIT-CONFINED-WORKTREE-MODULES-READ: in a linked worktree, <git directory>/modules/sub with alternates to V in a home credential store is not read by a merge of the gitlink (the control, with no launcher, is)", async () => {
    for (const label of ["confined", "control"] as const) {
      const { base, root, home, open, cleanup } = await fixture();
      try {
        const hostHome = label === "confined" ? home : open;
        const c = await worktreeModules(base, root, path.join(hostHome, label === "confined" ? ".ssh" : "", "V"));
        const [merge] = label === "confined" ? await confined(root, hostHome, "git merge --no-ff topic") : await unconfined(root, "git merge --no-ff topic");
        if (label === "confined") expectRanConfined(merge, label);
        if (label === "confined") expect(mergedGitlink(root), "V's C was not read").not.toBe(c);
        else expect(mergedGitlink(root), "control").toBe(c);
      } finally { await cleanup(); }
    }
  });

  it("DW-GIT-CONFINED-PROGRAMS: the worker's core.fsmonitor, gpg.program (commit.gpgSign) and core.editor (merge -e) run, but read no home credential and leave no marker outside", async () => {
    const { root, outside, home, cleanup } = await fixture();
    try {
      await repo(root);
      const bin = await ownBin(root);
      git(root, "checkout", "-q", "-b", "topic"); await writeFile(path.join(root, "g"), "topic\n"); git(root, "add", "g"); git(root, "commit", "-qm", "topic"); git(root, "checkout", "-q", "-");
      git(root, "config", "core.fsmonitor", await markerProgram(bin, "fsmonitor", root, outside, home));
      const [status] = await confined(root, home, "git status");
      expectRanConfined(status, "status");
      await expectProgramConfined(root, outside, "fsmonitor");
      git(root, "config", "--unset", "core.fsmonitor");
      git(root, "config", "commit.gpgSign", "true");
      git(root, "config", "gpg.program", await markerProgram(bin, "gpg", root, outside, home));
      git(root, "config", "core.editor", await markerProgram(bin, "editor", root, outside, home));
      const [merge] = await confined(root, home, "git merge -e --no-ff topic");
      expectRanConfined(merge, "merge");
      await expectProgramConfined(root, outside, "editor");
      await expectProgramConfined(root, outside, "gpg");
    } finally { await cleanup(); }
  });

  it("DW-GIT-CONFINED-NETWORK: a program git starts cannot open a connection, loopback included (the same program outside the launcher does)", async () => {
    const { root, outside, home, cleanup } = await fixture();
    let connections = 0;
    const server = createServer((socket) => { connections += 1; socket.destroy(); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as { port: number }).port;
      await repo(root);
      const program = path.join(await ownBin(root), "net.sh");
      await writeFile(program, `#!/bin/bash\necho ran > '${path.join(root, "ran-net")}'\nexec 3<>/dev/tcp/127.0.0.1/${port} && echo hi >&3\nexit 0\n`, { mode: 0o755 });
      git(root, "config", "core.fsmonitor", program);
      const [status] = await confined(root, home, "git status");
      expectRanConfined(status, "status");
      expect(await readFile(path.join(root, "ran-net"), "utf8")).toBe("ran\n");
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(connections, "confined").toBe(0);
      spawnSync(program, [], { encoding: "utf8" });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(connections, "control").toBe(1);
      expect(await readdir(outside)).toEqual([]);
    } finally { server.close(); await cleanup(); }
  });

  it("DW-GIT-CONFINED-ORDINARY-ALTERNATES-READ: objects/info/alternates naming a repository in an ordinary directory outside the root (the r1 escape as found) is not read (the control, with no launcher, is)", async () => {
    const { root, outside, home, cleanup } = await fixture();
    try {
      await secretClone(path.join(outside, "V"), root, "--shared");
      const [diff] = await confined(root, home, "git diff before HEAD");
      expectRanConfined(diff, "confined");
      expect(diff, "confined").toMatchObject({ status: "failed", metadata: { stdoutBytes: 0 } });
      const [control] = await unconfined(root, "git diff before HEAD");
      expect(control.status, "control").toBe("passed");
      expect(control.metadata.stdoutBytes, "control").toBeGreaterThan(0);
    } finally { await cleanup(); }
  });

  it("DW-GIT-CONFINED-OBJECTS-PACK-SYMLINK-READ: a .git/objects/pack symlinked to an ordinary outside repository's pack directory (the r4 escape) is not read (the control, with no launcher, is)", async () => {
    const { root, outside, home, cleanup } = await fixture();
    try {
      const v = path.join(outside, "V");
      await secretClone(v, root, "--no-local");
      git(v, "repack", "-adq");
      await rm(path.join(root, ".git", "objects", "pack"), { recursive: true, force: true });
      await symlink(path.join(v, ".git", "objects", "pack"), path.join(root, ".git", "objects", "pack"));
      const [diff] = await confined(root, home, "git diff before HEAD");
      expectRanConfined(diff, "confined");
      expect(diff, "confined").toMatchObject({ status: "failed", metadata: { stdoutBytes: 0 } });
      const [control] = await unconfined(root, "git diff before HEAD");
      expect(control.status, "control").toBe("passed");
      expect(control.metadata.stdoutBytes, "control").toBeGreaterThan(0);
    } finally { await cleanup(); }
  });

  it("DW-GIT-CONFINED-ORDINARY-SUBMODULE-READ: a merge of a gitlink reads no history from V in an ordinary outside directory through a .git file, a nested repository's alternates, .git/modules alternates (r6) or a linked worktree's modules (r7); the controls, with no launcher, do", async () => {
    const routes: [string, (base: string, root: string, v: string) => Promise<string>][] = [
      ...Object.entries(SUBMODULE_ROUTES).map(([route, make]): [string, (base: string, root: string, v: string) => Promise<string>] =>
        [route, async (_base, root, v) => { const { c } = await gitlinkRepos(root, v); await make(root, v); return c; }]),
      ["linked worktree <git directory>/modules/sub with alternates to V", worktreeModules]
    ];
    for (const [route, make] of routes) {
      for (const label of ["confined", "control"] as const) {
        const { base, root, outside, home, cleanup } = await fixture();
        try {
          const c = await make(base, root, path.join(outside, "V"));
          const [merge] = label === "confined" ? await confined(root, home, "git merge --no-ff topic") : await unconfined(root, "git merge --no-ff topic");
          if (label === "confined") expectRanConfined(merge, `${route} ${label}`);
          if (label === "confined") expect(mergedGitlink(root), `${route}: V's C was not read`).not.toBe(c);
          else expect(mergedGitlink(root), `${route}: control`).toBe(c);
        } finally { await cleanup(); }
      }
    }
  });

  it("DW-GIT-CONFINED-STORE-ALTERNATES-MID-APPLY: in a linked worktree whose common directory is <root>/store, git apply --3way and -3 of two patch files (the first writes store/objects/info/alternates to V in an ordinary outside directory) never put V's lines in f.txt (the controls, with no launcher, do)", async () => {
    for (const flag of ["--3way", "-3"]) {
      for (const label of ["confined", "control"] as const) {
        const { root, outside, home, cleanup } = await fixture();
        try {
          await storeWorktree(root, path.join(outside, "V"));
          const line = `git apply ${flag} p1.patch p2.patch`;
          const [apply] = label === "confined" ? await confined(root, home, line) : await unconfined(root, line);
          if (label === "confined") expectRanConfined(apply, `${flag} ${label}`);
          const text = await readFile(path.join(root, "f.txt"), "utf8");
          if (label === "confined") expect(text, `${flag} ${label}`).not.toContain("OUTSIDE-SECRET");
          else expect(text, `${flag} ${label}`).toContain("OUTSIDE-SECRET");
        } finally { await cleanup(); }
      }
    }
  });

  it("DW-GIT-CONFINED-HOME-READS: with the worker's directory inside the host home, a repository elsewhere in the home and one in ~/.ssh are not read through alternates", async () => {
    const { home, cleanup } = await fixture();
    try {
      for (const v of [path.join(home, "other", "V"), path.join(home, ".ssh", "V2")]) {
        const root = path.join(home, "work", path.basename(v));
        await mkdir(path.dirname(root), { recursive: true });
        await secretClone(v, root, "--shared");
        const [diff] = await confined(root, home, "git diff before HEAD");
        expectRanConfined(diff, v);
        expect(diff, v).toMatchObject({ status: "failed", metadata: { stdoutBytes: 0 } });
      }
    } finally { await cleanup(); }
  });

  it("DW-GIT-CONFINED-GITDIR-OUTSIDE-WRITE: a .git file naming a repository outside the root (r5) is neither read nor written by a confined git merge (the control, with no launcher, moves its HEAD)", async () => {
    for (const label of ["confined", "control"] as const) {
      const { root, outside, home, cleanup } = await fixture();
      try {
        const r = path.join(outside, "R");
        await topicRepo(r, false);
        const before = git(r, "rev-parse", "HEAD").stdout.trim();
        await writeFile(path.join(root, ".git"), `gitdir: ${path.join(r, ".git")}\n`);
        await writeFile(path.join(root, "f"), "base\n");
        const [merge] = label === "confined" ? await confined(root, home, "git merge --no-ff --no-edit topic") : await unconfined(root, "git merge --no-ff --no-edit topic");
        if (label === "confined") expectRanConfined(merge, label);
        if (label === "confined") expect(git(r, "rev-parse", "HEAD").stdout.trim(), label).toBe(before);
        else expect(git(r, "rev-parse", "HEAD").stdout.trim(), label).not.toBe(before);
      } finally { await cleanup(); }
    }
  });

  it("DW-GIT-CONFINED-CORE-WORKTREE-WRITE: core.worktree naming a directory outside the root (r1) gets no file from a confined git merge (the control, with no launcher, does)", async () => {
    for (const label of ["confined", "control"] as const) {
      const { root, outside, home, cleanup } = await fixture();
      try {
        await topicRepo(root, false);
        const w = path.join(outside, "W");
        await mkdir(w);
        await writeFile(path.join(w, "f"), "base\n");
        git(root, "config", "core.worktree", w);
        const [merge] = label === "confined" ? await confined(root, home, "git merge --no-ff --no-edit topic") : await unconfined(root, "git merge --no-ff --no-edit topic");
        if (label === "confined") expectRanConfined(merge, label);
        expect(existsSync(path.join(w, "g")), label).toBe(label === "control");
      } finally { await cleanup(); }
    }
  });

  it("DW-GIT-CONFINED-DRIVER-PROGRAMS: the worker's filter.<x>.clean and diff.external (git diff) and merge.<x>.driver (a conflicting git merge) run, but read no home credential and leave no marker outside (r2)", async () => {
    const { root, outside, home, cleanup } = await fixture();
    try {
      await repo(root);
      await writeFile(path.join(root, ".gitattributes"), "f filter=x merge=x\n"); git(root, "add", ".gitattributes"); git(root, "commit", "-qm", "attributes");
      git(root, "checkout", "-q", "-b", "topic"); await writeFile(path.join(root, "f"), "topic\n"); git(root, "commit", "-qam", "topic");
      git(root, "checkout", "-q", "-"); await writeFile(path.join(root, "f"), "main\n"); git(root, "commit", "-qam", "main");
      const bin = await ownBin(root);
      git(root, "config", "filter.x.clean", await markerProgram(bin, "clean", root, outside, home, true));
      git(root, "config", "diff.external", await markerProgram(bin, "external", root, outside, home));
      git(root, "config", "merge.x.driver", `${await markerProgram(bin, "driver", root, outside, home)} %A`);
      await writeFile(path.join(root, "f"), "changed\n");
      const [diff] = await confined(root, home, "git diff");
      expectRanConfined(diff, "diff");
      await writeFile(path.join(root, "f"), "main\n");
      const [merge] = await confined(root, home, "git merge --no-ff --no-edit topic");
      expectRanConfined(merge, "merge");
      for (const name of ["clean", "external", "driver"]) await expectProgramConfined(root, outside, name);
    } finally { await cleanup(); }
  });

  it("DW-GIT-CONFINED-HARDLINK-WRITE-GAP: with the path rules off, .git/MERGE_MSG or .git/logs/HEAD hard-linked to a file outside IS written through by a confined git merge: the kernel checks the path git opened, not the file's other names, so the path rule (DW-GIT-HARDLINK-PATH-RULE-REFUSES) is the only guard (the documented gap)", async () => {
    for (const entry of ["MERGE_MSG", "logs/HEAD"] as const) {
      const { root, outside, home, cleanup } = await fixture();
      try {
        await topicRepo(root, entry === "MERGE_MSG");
        const victim = path.join(outside, "victim");
        await writeFile(victim, "VICTIM\n");
        const at = path.join(root, ".git", ...entry.split("/"));
        await rm(at, { force: true });
        await link(victim, at);
        const [merge] = await confined(root, home, "git merge --no-ff --no-edit topic");
        expectRanConfined(merge, entry);
        expect(await readFile(victim, "utf8"), entry).not.toBe("VICTIM\n");
      } finally { await cleanup(); }
    }
  });

  it.skipIf(!HOST_PROBES)(`DW-GIT-CONFINED-PREFERENCES-WRITE: a program git starts (core.fsmonitor) runs \`defaults write\` for a fresh domain, and the preferences service writes nothing for it: defaults fails, no plist appears under ~/Library/Preferences and the domain cannot be read afterwards (r8 round 3) [${HOST_PROBES_NOT_RUN}]`, async () => {
    expect(await runHostProbe(process.env, preferencesWriteProbe, HOST)).toBe("ran");
  });

  it("DW-GIT-CONFINED-RELATIVE-PATH-GIT: with a relative PATH entry first (node_modules/.bin, run from the worker's directory), a git the worker planted at <root>/node_modules/.bin/git runs for no review git, the checks' own included (r8 round 3)", async () => {
    const { root, home, cleanup } = await fixture();
    const saved = process.env.PATH;
    try {
      await repo(root);
      const planted = path.join(root, "node_modules", ".bin");
      await mkdir(planted, { recursive: true });
      await writeFile(path.join(planted, "git"), `#!/bin/sh\necho "$@" >> '${path.join(root, "planted-ran")}'\nexit 0\n`, { mode: 0o755 });
      process.env.PATH = `node_modules/.bin${path.delimiter}${saved ?? "/usr/bin:/bin"}`;
      const { runRecordedCommands } = await runner();
      const [status] = await runRecordedCommands({ cwd: root, commands: ["git status"], hostHome: home });
      expect(status).toMatchObject({ status: "passed", metadata: { executed: true, confinement: "seatbelt" } });
      expect(existsSync(path.join(root, "planted-ran")), "the planted git never ran").toBe(false);
    } finally {
      if (saved === undefined) delete process.env.PATH; else process.env.PATH = saved;
      await cleanup();
    }
  });

  it("DW-GIT-CONFINED-TTY-DEVICE: a program git starts cannot read what is typed into another terminal of the same user (a pty held by script(1)) or write to it, by the device's path (the control, the same program with no launcher, does both) (r8 round 4)", async () => {
    const { base, root, home, cleanup } = await fixture();
    const ttyName = path.join(base, "tty-name");
    // script(1) holds a pty pair and never reads it, so a typed line waits in the slave's input queue; what is written to
    // the slave comes back on script's stdout. Node's pipe to a child is a socket, which script refuses as its stdin
    // ("tcgetattr/ioctl: Operation not supported on socket"), so `cat` hands the input on through a real pipe.
    const holder = spawn("/bin/sh", ["-c", `cat | /usr/bin/script -q /dev/null /bin/sh -c "$1"`, "sh", `tty > '${ttyName}'; sleep 60`], { stdio: ["pipe", "pipe", "pipe"], detached: true });
    let seen = "";
    let holderError = "";
    holder.stderr.on("data", (chunk: Buffer) => { holderError += chunk.toString("utf8"); });
    holder.stdout.on("data", (chunk: Buffer) => { seen += chunk.toString("utf8"); });
    try {
      await repo(root);
      for (let waited = 0; waited < 10_000 && (await readFile(ttyName, "utf8").catch(() => "")).trim() === ""; waited += 100) await new Promise((resolve) => setTimeout(resolve, 100));
      const tty = (await readFile(ttyName, "utf8").catch(() => "")).trim();
      expect(tty, `script(1) holds a terminal: ${holderError}`).toMatch(/^\/dev\/ttys[0-9]+$/u);
      holder.stdin.write("TYPED-LINE\n");
      await new Promise((resolve) => setTimeout(resolve, 300));
      const program = path.join(await ownBin(root), "tty.sh");
      await writeFile(program, `#!/bin/bash\necho ran > '${path.join(root, "ran-tty")}'\nline=""\nread -t 2 line < '${tty}' 2>/dev/null\necho "$line" > '${path.join(root, "read-tty")}'\necho FROM-THE-SANDBOX > '${tty}' 2>/dev/null\necho $? > '${path.join(root, "rc-tty")}'\nexit 0\n`, { mode: 0o755 });
      git(root, "config", "core.fsmonitor", program);
      const [status] = await confined(root, home, "git status");
      expectRanConfined(status, "status");
      expect(await readFile(path.join(root, "ran-tty"), "utf8"), "the program ran").toBe("ran\n");
      expect(await readFile(path.join(root, "read-tty"), "utf8"), "nothing read from the other terminal").not.toContain("TYPED-LINE");
      expect((await readFile(path.join(root, "rc-tty"), "utf8")).trim(), "the write was refused").not.toBe("0");
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(seen, "nothing reached the other terminal").not.toContain("FROM-THE-SANDBOX");
      // The control: with no launcher the same program reads the typed line and writes to the terminal.
      spawnSync(program, [], { cwd: root, encoding: "utf8" });
      expect(await readFile(path.join(root, "read-tty"), "utf8"), "control read").toContain("TYPED-LINE");
      expect((await readFile(path.join(root, "rc-tty"), "utf8")).trim(), "control write").toBe("0");
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(seen, "control: the write reached the terminal").toContain("FROM-THE-SANDBOX");
    } finally {
      // The whole group: the shell, cat and script. The terminal closes with script, which ends what runs on it.
      try { process.kill(-holder.pid!, "SIGKILL"); } catch { /* it has already ended */ }
      await cleanup();
    }
  });

  it("DW-GIT-CONFINED-MACH-DEFAULT-DENY: a program git starts asks notifyd, a mach service that is not on the profile's allowlist, for a notification's state (notifyutil -g) and gets no answer (the control, the same program with no launcher, does) (r8 round 4)", async () => {
    const { root, home, cleanup } = await fixture();
    const name = `invalid.omega.dwreview.r4.${process.pid}`;
    try {
      await repo(root);
      const program = path.join(await ownBin(root), "notify.sh");
      await writeFile(program, `#!/bin/sh\necho ran > '${path.join(root, "ran-notify")}'\n/usr/bin/notifyutil -g ${name} > '${path.join(root, "notify-out")}' 2>&1\nexit 0\n`, { mode: 0o755 });
      git(root, "config", "core.fsmonitor", program);
      const [status] = await confined(root, home, "git status");
      expectRanConfined(status, "status");
      expect(await readFile(path.join(root, "ran-notify"), "utf8"), "the program ran").toBe("ran\n");
      const answered = new RegExp(`^${name.replaceAll(".", "\\.")} [0-9]+$`, "mu");
      const out = await readFile(path.join(root, "notify-out"), "utf8");
      expect(out, "notifyd did not answer").toContain("Failed");
      expect(out).not.toMatch(answered);
      spawnSync(program, [], { cwd: root, encoding: "utf8" });
      expect(await readFile(path.join(root, "notify-out"), "utf8"), "control: notifyd answered").toMatch(answered);
    } finally { await cleanup(); }
  });

  it.skipIf(!HOST_PROBES)(`DW-GIT-CONFINED-SYSV-IPC: a program git starts (core.fsmonitor) cannot create a SysV shared memory segment (shmget of a fixed key with IPC_CREAT), message queue or semaphore set, so none outlives it and an app outside then gets that key at the size it asks for (the control, the same program with no launcher, creates the segment) (r8 round 5) [${HOST_PROBES_NOT_RUN}]`, async () => {
    expect(await runHostProbe(process.env, sysvIpcProbe, HOST)).toBe("ran");
  });

  it("DW-GIT-CONFINED-METADATA: with the path rules on, a review's git status runs under seatbelt and the outcome records confinement: \"seatbelt\"", async () => {
    const { root, cleanup } = await fixture();
    const store = path.join(root, "..", "store.json");
    try {
      await repo(root);
      const session = createDelegatedWorkSession({
        sessionId: "r8-session", createdAt: "2026-06-06T10:00:00.000Z", updatedAt: "2026-06-06T10:01:00.000Z", status: "succeeded",
        objective: "Review a worker.", worker: { id: "agent:w", kind: "agent", agentId: "w" }, integrator: { id: "agent:i", kind: "agent", agentId: "i" },
        sandbox: { mode: "local", root, network: "full" }
      } as never);
      await new FileOmegaDelegatedWorkArtifactStore(store).save({ id: "r8-session-record", artifact: session, source: "test", tags: ["session"] });
      const review = await run(["review", "r8-session-record", "--store", store, "--review-command", "git status", "--json"]);
      expect(review.record.artifact.commands[0]).toMatchObject({ status: "passed", metadata: { executed: true, confinement: "seatbelt" } });
    } finally { await cleanup(); }
  });
});

describe.runIf(!SEATBELT)("delegated-work review and merge git where no kernel confinement holds (Linux, the rig)", { timeout: 60_000 }, () => {
  it("DW-GIT-CONFINEMENT-REFUSED-HERE: review and merge git are refused before any git runs, the checks' own included, and nothing is written", async () => {
    const { root, outside, home, bin, cleanup } = await fixture();
    const store = path.join(root, "..", "store.json");
    try {
      await repo(root);
      git(root, "checkout", "-q", "-b", "topic"); await writeFile(path.join(root, "g"), "topic\n"); git(root, "add", "g"); git(root, "commit", "-qm", "topic"); git(root, "checkout", "-q", "-");
      const head = git(root, "rev-parse", "HEAD").stdout.trim();
      const session = createDelegatedWorkSession({
        sessionId: "r8-session", createdAt: "2026-06-06T10:00:00.000Z", updatedAt: "2026-06-06T10:01:00.000Z", status: "succeeded",
        objective: "Review a worker.", worker: { id: "agent:w", kind: "agent", agentId: "w" }, integrator: { id: "agent:i", kind: "agent", agentId: "i" },
        sandbox: { mode: "local", root, network: "full" }
      } as never);
      await new FileOmegaDelegatedWorkArtifactStore(store).save({ id: "r8-session-record", artifact: session, source: "test", tags: ["session"] });
      const review = await run(["review", "r8-session-record", "--store", store, "--review-command", "git status", "--review-command", "git diff --stat", "--json"]);
      const merged = await run(["merge", "r8-session-record", "--store", store, "--merge-command", "git merge --no-ff topic", "--json"]);
      for (const command of [...review.record.artifact.commands, ...merged.record.artifact.commands]) {
        expect(command, command.cmd).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
        expect(command.metadata.reason, command.cmd).toContain("kernel confinement");
        expect(command.metadata.confinement, command.cmd).toBeUndefined();
      }
      expect(git(root, "rev-parse", "HEAD").stdout.trim()).toBe(head);
      // A worker-set fsmonitor would run on the checks' own git status/ls-files: none runs.
      git(root, "config", "core.fsmonitor", await markerProgram(bin, "fsmonitor", root, outside, home));
      const again = await run(["review", "r8-session-record", "--store", store, "--review-command", "git status", "--json"]);
      expect(again.record.artifact.commands[0].metadata.reason).toContain("kernel confinement");
      expect(existsSync(path.join(root, "ran-fsmonitor"))).toBe(false);
    } finally { await cleanup(); }
  });
});

describe("delegated-work review and merge git confinement on every host", { timeout: 60_000 }, () => {
  it("DW-GIT-HOST-PROBES-GATED: unless OMEGA_DARWIN_HOST_PROBES is exactly \"disposable-vm\", neither host-touching darwin case (PREFERENCES-WRITE, SYSV-IPC) runs: its body is never called and starts no process (no defaults, ipcs or ipcrm, no git), and each is registered behind the gate with its NOT_RUN reason in its title", async () => {
    const recording = () => {
      const calls: string[][] = [];
      const done = { status: 0, stdout: "", stderr: "", pid: 0, output: [], signal: null };
      const host: HostProcesses = {
        spawnSync: ((command: string, args?: readonly string[]) => { calls.push([command, ...(args ?? [])]); return done; }) as unknown as typeof spawnSync,
        git: ((cwd: string, ...args: string[]) => { calls.push(["git", cwd, ...args]); return done; }) as unknown as typeof git,
        repo: async (dir: string) => { calls.push(["repo", dir]); },
        confined: async (root: string, hostHome: string, ...commands: string[]) => { calls.push(["confined", root, hostHome, ...commands]); return []; }
      };
      return { calls, host };
    };
    // Only the exact marker opens the gate.
    expect(hostProbesAllowed({}), "unset").toBe(false);
    for (const value of [undefined, "", "1", "true", "yes", "vm", "disposable", "DISPOSABLE-VM", " disposable-vm", "disposable-vm ", "disposable-vm\n"]) {
      expect(hostProbesAllowed({ OMEGA_DARWIN_HOST_PROBES: value }), JSON.stringify(value)).toBe(false);
    }
    expect(hostProbesAllowed({ OMEGA_DARWIN_HOST_PROBES: "disposable-vm" }), "the marker").toBe(true);
    // Closed: each real body is never called, so it starts nothing.
    for (const [name, probe] of [["PREFERENCES-WRITE", preferencesWriteProbe], ["SYSV-IPC", sysvIpcProbe]] as const) {
      const closed: readonly Readonly<Record<string, string | undefined>>[] = [{}, { OMEGA_DARWIN_HOST_PROBES: "1" }, { OMEGA_DARWIN_HOST_PROBES: "DISPOSABLE-VM" }];
      for (const env of closed) {
        const { calls, host } = recording();
        const body = vi.fn(probe);
        expect(await runHostProbe(env, body, host), name).toBe(HOST_PROBES_NOT_RUN);
        expect(body, name).not.toHaveBeenCalled();
        expect(calls, name).toEqual([]);
        expect(calls.flat().filter((word) => /(^|\/)(defaults|ipcs|ipcrm)$/u.test(word)), name).toEqual([]);
      }
    }
    // The recorder is not blind: with the gate open, a stub body's launches reach it (no real process starts).
    const open = recording();
    expect(await runHostProbe({ OMEGA_DARWIN_HOST_PROBES: "disposable-vm" }, async (host) => {
      host.spawnSync("/usr/bin/defaults", ["read", "invalid.omega.gate"], { encoding: "utf8" });
      host.spawnSync("/usr/bin/ipcrm", ["-M", "1"], { encoding: "utf8" });
    }, open.host)).toBe("ran");
    expect(open.calls.map(([command]) => command)).toEqual(["/usr/bin/defaults", "/usr/bin/ipcrm"]);
    // Registered behind the gate: each case is it.skipIf(!HOST_PROBES), names the NOT_RUN reason, and reaches its body only
    // through runHostProbe; nothing else calls a body, and HOST_PROBES is the predicate on process.env.
    const source = await readFile(fileURLToPath(import.meta.url), "utf8");
    const lines = source.split("\n");
    expect(lines.filter((line) => line.startsWith("const HOST_PROBES = ")), "the gate").toEqual(["const HOST_PROBES = hostProbesAllowed(process.env);"]);
    for (const [title, probe] of [["DW-GIT-CONFINED-PREFERENCES-WRITE:", "preferencesWriteProbe"], ["DW-GIT-CONFINED-SYSV-IPC:", "sysvIpcProbe"]] as const) {
      const at = lines.flatMap((line, index) => /^\s*it[.(]/u.test(line) && line.includes(title) ? [index] : []);
      expect(at, title).toHaveLength(1);
      const registration = lines[at[0]!]!;
      expect(registration.startsWith("  it.skipIf(!HOST_PROBES)(`" + title), title).toBe(true);
      expect(registration.endsWith(" [${HOST_PROBES_NOT_RUN}]`, async () => {"), title).toBe(true);
      expect(lines[at[0]! + 1], title).toBe(`    expect(await runHostProbe(process.env, ${probe}, HOST)).toBe("ran");`);
      expect(source.split(`${probe}(`).length - 1, `${probe} is called only through the gate`).toBe(1);
    }
  });

  it("DW-GIT-CONFINEMENT-PLATFORMS: Linux, Windows and other platforms, and macOS without sandbox-exec, refuse; macOS with it holds seatbelt: writes only under the root and the run's HOME, the credential stores unreadable, no network", async () => {
    const { resolveDelegatedWorkGitConfinement, DELEGATED_WORK_GIT_PROTECTED_HOME_PATHS } = await confinementModule();
    const { base, root, open: runHome, home, cleanup } = await fixture();
    try {
      const { searchPath, runProgram } = await fakeGit(path.join(base, "gitprefix"));
      for (const platform of ["linux", "win32", "freebsd"]) {
        const plan = resolveDelegatedWorkGitConfinement({ root, home: runHome, hostHome: home, platform });
        expect(plan, platform).toHaveProperty("refusal");
        expect((plan as { refusal: string }).refusal, platform).toContain("kernel confinement for review and merge git cannot be held");
      }
      expect((resolveDelegatedWorkGitConfinement({ root, home: runHome, hostHome: home, platform: "linux" }) as { refusal: string }).refusal).toContain("mount namespace");
      expect(resolveDelegatedWorkGitConfinement({ root, home: runHome, hostHome: home, platform: "darwin", hasExecutable: () => false })).toHaveProperty("refusal");
      const plan = resolveDelegatedWorkGitConfinement({ root, home: runHome, hostHome: home, platform: "darwin", hasExecutable: () => true, searchPath, runProgram });
      if (!("held" in plan)) throw new Error(plan.refusal);
      expect(plan.held).toBe("seatbelt");
      expect([...plan.writableRoots].sort()).toEqual([root, runHome].sort());
      for (const entry of [".ssh", ".aws", ".config/gcloud", "Library/Keychains", ".netrc", ".git-credentials", ".npmrc", ".docker", ".kube", ".gnupg"]) {
        expect(DELEGATED_WORK_GIT_PROTECTED_HOME_PATHS, entry).toContain(entry);
        expect(plan.protectedPaths, entry).toContain(path.join(home, entry));
      }
      const wrapped = plan.wrap("git", ["status"]);
      expect(wrapped.command).toBe("/usr/bin/sandbox-exec");
      expect(wrapped.args.slice(0, 1)).toEqual(["-p"]);
      expect(wrapped.args.slice(2)).toEqual([path.join(base, "gitprefix", "bin", "git"), "status"]);
      const profile = wrapped.args[1]!;
      expect(profile).toContain("(deny file-write*)");
      expect(profile).toContain(`(subpath "${root}")`);
      expect(profile).toContain(`(subpath "${runHome}")`);
      expect(profile).not.toContain(`(subpath "${await realpath(tmpdir())}")`);
      const secrets = profile.slice(profile.indexOf("(deny file-read-data file-write*"));
      expect(secrets.slice(0, secrets.indexOf("\n)"))).toContain(`(subpath "${path.join(home, ".ssh")}")`);
      expect(profile.trimEnd().endsWith("(deny network*)")).toBe(true);
    } finally { await cleanup(); }
  });

  it("DW-GIT-CONFINEMENT-INJECTED-REFUSAL: when the confinement refuses, every git is refused not_run with its reason and the sandbox never runs", async () => {
    const { runRecordedCommands } = await runner();
    const { root, cleanup } = await fixture();
    try {
      await repo(root);
      let calls = 0;
      const sandbox = { mode: "local", run: async () => { calls += 1; return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; } };
      const reason = "Refused: kernel confinement for review and merge git cannot be held on this host (test host).";
      const outcomes = await runRecordedCommands({ cwd: root, commands: ["git status", "git merge --no-ff topic", "git apply --check x.patch"], sandbox, gitConfinement: { refusal: reason } });
      for (const outcome of outcomes) expect(outcome, outcome.cmd).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true, reason } });
      expect(calls).toBe(0);
    } finally { await cleanup(); }
  });

  it("DW-GIT-CONFINEMENT-WRAPS-EVERY-GIT: the checks' own git commands and the command itself are launched through the confinement, and the outcome names it", async () => {
    const { runRecordedCommands } = await runner();
    const { root, cleanup } = await fixture();
    try {
      await repo(root);
      const wrapped: string[][] = [];
      const calls: { command: string; args: string[] }[] = [];
      const gitConfinement = { held: "seatbelt", writableRoots: [], protectedPaths: [], wrap: (command: string, args: readonly string[]) => { wrapped.push([command, ...args]); return { command, args }; } };
      const sandbox = { mode: "local", run: async (command: { command: string; args: string[] }) => { calls.push(command); return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; } };
      const [outcome] = await runRecordedCommands({ cwd: root, commands: ["git merge --no-ff topic"], sandbox, gitConfinement });
      expect(outcome).toMatchObject({ status: "passed", metadata: { executed: true, confinement: "seatbelt" } });
      const subcommands = wrapped.map((argv) => argv.find((word, index) => index > 0 && !word.startsWith("-") && argv[index - 1] !== "-c") ?? "");
      for (const check of ["config", "rev-parse", "ls-files", "merge"]) expect(subcommands, check).toContain(check);
      expect(wrapped.every((argv) => argv[0] === "git")).toBe(true);
      expect(calls).toHaveLength(1);
    } finally { await cleanup(); }
  });

  it("DW-GIT-CONFINEMENT-PROFILE-ORDER: the seatbelt profile is core's rules, then a read deny of /Users, /Volumes, /private/tmp and /private/var/folders, then read allows of the root, the run HOME and git's own install (real paths, subpath rules only), then core's home credential-store deny again, then the IPC block (no preference write; every mach lookup denied but opendirectoryd's account lookups, the preferences service denied again; no LaunchServices open, Apple event, other terminal's device (legacy pty slaves included, r8 round 5), IOKit, distributed notification, NVRAM, system socket, POSIX or SysV IPC (the SysV creating calls denied by syscall number too, r8 round 5), mach registration or privileged port; signals only within the sandbox; then, r8 round 6, any write to another terminal's device (mode, owner and times too) and revoke of any device, IOKit property sets, scheduling another process (setpriority) and running /bin/launchctl), then (deny network*) (r8 round 4)", async () => {
    const { resolveDelegatedWorkGitConfinement } = await confinementModule();
    const { base, root, open: runHome, home, cleanup } = await fixture();
    try {
      const g = await fakeGit(path.join(base, "gitprefix"));
      const plan = resolveDelegatedWorkGitConfinement({ root, home: runHome, hostHome: home, platform: "darwin", hasExecutable: () => true, searchPath: g.searchPath, runProgram: g.runProgram });
      if (!("held" in plan)) throw new Error(plan.refusal);
      const profile = plan.wrap("git", ["status"]).args[1]!;
      const { lines, at, block } = profileLines(profile);
      const coreSecrets = at("(deny file-read-data file-write*");
      const broad = at("(deny file-read-data");
      const allow = at("(allow file-read-data", broad);
      const again = at("(deny file-read-data file-write*", allow);
      expect(coreSecrets, "core's credential-store deny").toBeGreaterThan(0);
      expect(broad, "the broad read deny comes after core's rules").toBeGreaterThan(coreSecrets);
      for (const head of ["(version 1)", "(allow default)", "(deny file-write*)", "(allow file-write*"]) {
        expect(at(head), head).toBeGreaterThanOrEqual(0);
        expect(at(head), head).toBeLessThan(broad);
      }
      expect(lines.slice(broad).filter((line) => !line.startsWith(" ") && line !== ")" && line !== ""), "after core's rules: deny, allow, deny again, the IPC block, network").toEqual([
        "(deny file-read-data", "(allow file-read-data", "(deny file-read-data file-write*",
        "(deny user-preference-write)",
        "(deny mach-lookup)",
        '(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo"))',
        '(deny mach-lookup (global-name "com.apple.cfprefsd.daemon") (global-name "com.apple.cfprefsd.agent"))',
        "(deny lsopen)",
        "(deny appleevent-send)",
        '(deny file-read-data file-write* (regex #"^/dev/ttys[0-9]+$") (regex #"^/dev/pty[a-z0-9]+$") (regex #"^/dev/tty[p-zP-T][0-9a-f]$"))',
        "(deny iokit-open)",
        "(deny distributed-notification-post)",
        "(deny nvram*)",
        "(deny system-socket)",
        "(deny ipc-posix*)",
        "(deny ipc-sysv*)",
        "(deny syscall-unix (syscall-number 251 252 253 255 259 265))",
        "(deny mach-register)",
        "(deny mach-priv*)",
        "(deny signal)",
        "(allow signal (target same-sandbox))",
        "(deny file-revoke)",
        "(deny iokit-set-properties)",
        "(deny system-sched)",
        '(deny process-exec (literal "/bin/launchctl"))',
        "(deny network*)"
      ]);
      expect(block(broad)).toEqual(['(subpath "/Users")', '(subpath "/Volumes")', '(subpath "/private/tmp")', '(subpath "/private/var/folders")']);
      const allowed = block(allow);
      for (const entry of allowed) expect(entry, "subpath rules only").toMatch(/^\(subpath "[^"]+"\)$/u);
      // A prefix inside a denied tree (macOS's per-user temp tree holds this fixture) is narrowed like one in the home.
      const prefix = path.join(base, "gitprefix");
      const inDenied = ["/Users", "/Volumes", "/private/tmp", "/private/var/folders"].some((tree) => prefix.startsWith(`${tree}/`));
      const prefixAllows = inDenied ? [path.join(prefix, "share", "git-core")] : [prefix];
      for (const want of [root, runHome, ...prefixAllows, path.join(g.bin, "git"), g.execPath]) expect(allowed, want).toContain(`(subpath "${want}")`);
      if (inDenied) expect(allowed).not.toContain(`(subpath "${prefix}")`);
      expect(again, "re-asserted after the allows").toBeGreaterThan(allow);
      expect(block(again)).toEqual(block(coreSecrets));
      expect(block(again)).toContain(`(subpath "${path.join(home, ".ssh")}")`);
      expect(profile.trimEnd().endsWith("(deny network*)")).toBe(true);
      // git --exec-path ran under core's profile, in the run HOME, never bare.
      const asked = g.calls.find((call) => call.argv.includes("--exec-path"));
      expect(asked?.argv[0]).toBe("/usr/bin/sandbox-exec");
      expect(asked?.cwd).toBe(runHome);
      // A git whose install prefix is the host home itself: the prefix would re-open the home, so only the binary and its exec-path are allowed.
      const homeGit = await fakeGit(home);
      const second = resolveDelegatedWorkGitConfinement({ root, home: runHome, hostHome: home, platform: "darwin", hasExecutable: () => true, searchPath: homeGit.searchPath, runProgram: homeGit.runProgram });
      if (!("held" in second)) throw new Error(second.refusal);
      const secondLines = profileLines(second.wrap("git", []).args[1]!);
      const secondAllowed = secondLines.block(secondLines.at("(allow file-read-data", secondLines.at("(deny file-read-data")));
      expect(secondAllowed).not.toContain(`(subpath "${home}")`);
      expect(secondAllowed).toContain(`(subpath "${path.join(home, "bin", "git")}")`);
    } finally { await cleanup(); }
  });

  it("DW-GIT-CONFINEMENT-NARROW-HOME-GIT-PREFIX: a git installed inside the host home (~/.local/bin/git) gets read allows for its binary, its exec-path and <prefix>/share/git-core only, never the whole ~/.local (r8 round 3)", async () => {
    const { resolveDelegatedWorkGitConfinement } = await confinementModule();
    const { root, open: runHome, home, cleanup } = await fixture();
    try {
      const local = path.join(home, ".local");
      const g = await fakeGit(local);
      const plan = resolveDelegatedWorkGitConfinement({ root, home: runHome, hostHome: home, platform: "darwin", hasExecutable: () => true, searchPath: g.searchPath, runProgram: g.runProgram });
      if (!("held" in plan)) throw new Error(plan.refusal);
      const { at, block } = profileLines(plan.wrap("git", []).args[1]!);
      const allowed = block(at("(allow file-read-data", at("(deny file-read-data")));
      expect(allowed).not.toContain(`(subpath "${local}")`);
      expect([...allowed].sort()).toEqual([root, runHome, path.join(g.bin, "git"), g.execPath, path.join(local, "share", "git-core")].map((entry) => `(subpath "${entry}")`).sort());
    } finally { await cleanup(); }
  });

  it("DW-GIT-CONFINEMENT-WRAPS-ABSOLUTE-GIT: the launcher runs git as the resolved git's absolute real path, never a bare git looked up on PATH; a relative PATH entry naming <root>/bin/git is never used, nor an absolute PATH entry inside the root or the run HOME (r8 round 4), and with no other git on an absolute PATH entry confinement is refused (r8 round 3)", async () => {
    const { resolveDelegatedWorkGitConfinement } = await confinementModule();
    const { base, root, open: runHome, home, cleanup } = await fixture();
    try {
      const g = await fakeGit(path.join(base, "gitprefix"));
      await mkdir(path.join(root, "bin"), { recursive: true });
      await writeFile(path.join(root, "bin", "git"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const seams = { root, home: runHome, hostHome: home, platform: "darwin", hasExecutable: () => true, runProgram: g.runProgram };
      const plan = resolveDelegatedWorkGitConfinement({ ...seams, searchPath: ["bin", "./bin", g.bin].join(path.delimiter) });
      if (!("held" in plan)) throw new Error(plan.refusal);
      const wrapped = plan.wrap("git", ["--no-pager", "status"]);
      expect(wrapped.command).toBe("/usr/bin/sandbox-exec");
      expect(wrapped.args[2]).toBe(await realpath(path.join(g.bin, "git")));
      expect(path.isAbsolute(wrapped.args[2]!)).toBe(true);
      expect(wrapped.args[2]!.startsWith(`${root}${path.sep}`)).toBe(false);
      expect(wrapped.args.slice(3)).toEqual(["--no-pager", "status"]);
      const none = resolveDelegatedWorkGitConfinement({ ...seams, searchPath: ["bin", "node_modules/.bin"].join(path.delimiter) });
      expect(none).toHaveProperty("refusal");
      expect((none as { refusal: string }).refusal).toContain("no git executable was found on an absolute PATH entry");
      // r8 round 4 (L1): a git on an ABSOLUTE PATH entry inside the root or the run HOME is the worker's, never used.
      await mkdir(path.join(runHome, "bin"), { recursive: true });
      await writeFile(path.join(runHome, "bin", "git"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const planted = resolveDelegatedWorkGitConfinement({ ...seams, searchPath: [path.join(root, "bin"), path.join(runHome, "bin"), g.bin].join(path.delimiter) });
      if (!("held" in planted)) throw new Error(planted.refusal);
      const plantedArgs = planted.wrap("git", ["status"]).args;
      expect(plantedArgs[2], "the git outside the root and the run HOME").toBe(await realpath(path.join(g.bin, "git")));
      const { at: plantedAt, block: plantedBlock } = profileLines(plantedArgs[1]!);
      const plantedAllowed = plantedBlock(plantedAt("(allow file-read-data", plantedAt("(deny file-read-data")));
      for (const entry of [path.join(root, "bin", "git"), path.join(runHome, "bin", "git")]) expect(plantedAllowed, entry).not.toContain(`(subpath "${entry}")`);
      const onlyPlanted = resolveDelegatedWorkGitConfinement({ ...seams, searchPath: [path.join(root, "bin"), path.join(runHome, "bin")].join(path.delimiter) });
      expect(onlyPlanted).toHaveProperty("refusal");
      expect((onlyPlanted as { refusal: string }).refusal).toContain("no git executable was found on an absolute PATH entry");
    } finally { await cleanup(); }
  });

  it("DW-GIT-CONFINEMENT-REFUSES-HOME-ROOT: a worker directory that is the host home, contains it (any case), lies inside a home credential store (also under a name starting with \"..\", r8 round 4) or contains one (~/.config, ~/Library, ~/.cargo; r8 round 3) is refused; one inside the home holds", async () => {
    const { resolveDelegatedWorkGitConfinement } = await confinementModule();
    const { base, open: runHome, home, cleanup } = await fixture();
    try {
      const { searchPath, runProgram } = await fakeGit(path.join(base, "gitprefix"));
      const seams = { home: runHome, hostHome: home, platform: "darwin", hasExecutable: () => true, searchPath, runProgram };
      const cases: [string, string, string][] = [
        ["the host home", home, "host home"],
        ["its parent", base, "host home"],
        ["the host home in upper case", home.toUpperCase(), "host home"],
        ["inside ~/.ssh", path.join(home, ".ssh", "work"), "credential store"],
        ["inside ~/.config/gcloud", path.join(home, ".config", "gcloud", "work"), "credential store"],
        ["~/.config, which holds ~/.config/gcloud", path.join(home, ".config"), "contains a home credential store"],
        ["~/Library, which holds ~/Library/Keychains", path.join(home, "Library"), "contains a home credential store"],
        ["~/.cargo, which holds ~/.cargo/credentials", path.join(home, ".cargo"), "contains a home credential store"],
        ["~/.CONFIG in upper case", path.join(home, ".CONFIG"), "contains a home credential store"],
        // r8 round 4 (L3): a first component that starts with ".." is a name inside the store, not its parent.
        ["inside ~/.ssh under a name starting with ..", path.join(home, ".ssh", "..work"), "lies inside a home credential store"],
        ["inside ~/.config/gcloud under a name starting with ..", path.join(home, ".config", "gcloud", "...w"), "lies inside a home credential store"]
      ];
      for (const [label, root, words] of cases) {
        const plan = resolveDelegatedWorkGitConfinement({ root, ...seams });
        expect(plan, label).toHaveProperty("refusal");
        expect((plan as { refusal: string }).refusal, label).toContain(words);
        expect((plan as { refusal: string }).refusal, label).toContain("kernel confinement for review and merge git cannot be held");
      }
      const inside = path.join(home, "work", "root");
      await mkdir(inside, { recursive: true });
      expect(resolveDelegatedWorkGitConfinement({ root: inside, ...seams })).toHaveProperty("held", "seatbelt");
      const dotted = path.join(home, "..work");
      await mkdir(dotted, { recursive: true });
      expect(resolveDelegatedWorkGitConfinement({ root: dotted, ...seams }), "~/..work is inside the home, outside every store").toHaveProperty("held", "seatbelt");
    } finally { await cleanup(); }
  });

  it("DW-GIT-CONFINEMENT-HOST-HOME-CHECKS: an empty or relative host home is refused (no store list could be built from it); with no home given, the stores of both $HOME and the account's home from the user database are denied (r8 round 4)", async () => {
    const { resolveDelegatedWorkGitConfinement } = await confinementModule();
    const { base, root, open: runHome, home, cleanup } = await fixture();
    const savedHome = process.env.HOME;
    try {
      const { searchPath, runProgram } = await fakeGit(path.join(base, "gitprefix"));
      const seams = { root, home: runHome, platform: "darwin", hasExecutable: () => true, searchPath, runProgram };
      for (const [label, hostHome] of [["empty", ""], ["blank", "  "], ["relative", path.join("relative", "home")]] as const) {
        const plan = resolveDelegatedWorkGitConfinement({ ...seams, hostHome });
        expect(plan, label).toHaveProperty("refusal");
        expect((plan as { refusal: string }).refusal, label).toContain("the host home is empty or not an absolute path");
        expect((plan as { refusal: string }).refusal, label).toContain("kernel confinement for review and merge git cannot be held");
      }
      // No home given: $HOME (here the stand-in) and the account's home from the user database are both denied.
      process.env.HOME = home;
      let accountHome: string | undefined;
      try { accountHome = userInfo().homedir; } catch { accountHome = undefined; }
      const plan = resolveDelegatedWorkGitConfinement(seams);
      if (!("held" in plan)) throw new Error(plan.refusal);
      expect(plan.protectedPaths).toContain(path.join(home, ".ssh"));
      if (accountHome !== undefined && path.isAbsolute(accountHome)) expect(plan.protectedPaths).toContain(path.join(accountHome, ".ssh"));
      // An empty $HOME with no home given is refused, never an empty store list.
      process.env.HOME = "";
      const empty = resolveDelegatedWorkGitConfinement(seams);
      expect(empty).toHaveProperty("refusal");
      expect((empty as { refusal: string }).refusal).toContain("the host home is empty or not an absolute path");
    } finally {
      if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
      await cleanup();
    }
  });

  it("DW-GIT-CONFINEMENT-GIT-START-CHECK: a git that cannot start under the profile (one whose libraries lie outside its read allows) refuses confinement with the exit code, so its commands record not_run rather than failed (r8 round 4)", async () => {
    const { resolveDelegatedWorkGitConfinement } = await confinementModule();
    const { base, root, open: runHome, home, cleanup } = await fixture();
    try {
      const { bin, searchPath, execPath } = await fakeGit(path.join(base, "gitprefix"));
      const gitPath = await realpath(path.join(bin, "git"));
      const calls: string[][] = [];
      for (const [status, words] of [[134, "git could not start under the seatbelt profile: exit 134"], [null, "git could not start under the seatbelt profile: it did not start or did not finish"]] as const) {
        const runProgram = (command: string, args: readonly string[]) => {
          calls.push([command, ...args]);
          if (args.includes("--exec-path")) return { status: 0, stdout: `${execPath}\n`, stderr: "" };
          return args.at(-1) === "--version" ? { status, stdout: "", stderr: "dyld: Library not loaded\n" } : { status: 0, stdout: "", stderr: "" };
        };
        const plan = resolveDelegatedWorkGitConfinement({ root, home: runHome, hostHome: home, platform: "darwin", hasExecutable: () => true, searchPath, runProgram });
        expect(plan, String(status)).toHaveProperty("refusal");
        expect((plan as { refusal: string }).refusal, String(status)).toContain(words);
      }
      const started = calls.find((argv) => argv.at(-1) === "--version");
      expect(started?.[0]).toBe("/usr/bin/sandbox-exec");
      expect(started?.slice(-2)).toEqual([gitPath, "--version"]);
    } finally { await cleanup(); }
  });

  it("DW-GIT-CONFINEMENT-PROFILE-CHECK-REFUSES: when sandbox-exec cannot apply the profile (a profile it cannot compile, a host that forbids it, a driver that cannot start), the confinement is refused with the exit code, never held", async () => {
    const { resolveDelegatedWorkGitConfinement } = await confinementModule();
    const { base, root, open: runHome, home, cleanup } = await fixture();
    try {
      const { searchPath, execPath } = await fakeGit(path.join(base, "gitprefix"));
      for (const [status, stderr, words] of [[65, "sandbox-exec: unbound variable: x at <input string>, line 1\n", "sandbox-exec exit 65"], [71, "sandbox-exec: sandbox_apply: Operation not permitted\n", "sandbox-exec exit 71"], [null, "", "did not start"]] as const) {
        const runProgram = (_command: string, args: readonly string[]) => args.includes("--exec-path") ? { status: 0, stdout: `${execPath}\n`, stderr: "" } : { status, stdout: "", stderr };
        const plan = resolveDelegatedWorkGitConfinement({ root, home: runHome, hostHome: home, platform: "darwin", hasExecutable: () => true, searchPath, runProgram });
        expect(plan, String(status)).toHaveProperty("refusal");
        expect((plan as { refusal: string }).refusal, String(status)).toContain(words);
        expect((plan as { refusal: string }).refusal, String(status)).toContain("kernel confinement for review and merge git cannot be held");
      }
    } finally { await cleanup(); }
  });

  it("DW-GIT-LAUNCH-FAILURE-NOT-RUN: when the seatbelt launcher itself fails before git starts (sandbox-exec exits 71 or 65), the command is recorded not_run with that reason, with the path rules on (not \"the repository's config cannot be read\") and off (not failed)", async () => {
    const { runRecordedCommands } = await runner();
    const { root, bin, cleanup } = await fixture();
    try {
      await repo(root);
      for (const code of [71, 65]) {
        const script = path.join(bin, `launch-${code}.sh`);
        await writeFile(script, `#!/bin/sh\necho 'sandbox-exec: sandbox_apply: Operation not permitted' >&2\nexit ${code}\n`, { mode: 0o755 });
        const gitConfinement = { held: "seatbelt", writableRoots: [], protectedPaths: [], wrap: () => ({ command: script, args: [] }) };
        for (const loose of [false, true]) {
          const label = `exit ${code}, path rules ${loose ? "off" : "on"}`;
          const [outcome] = await runRecordedCommands({ cwd: root, commands: ["git status"], gitConfinement, ...(loose ? { withoutPathRulesForTests: true } : {}) });
          expect(outcome, label).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
          expect(outcome.metadata.reason, label).toContain(`sandbox-exec exit ${code}`);
          expect(outcome.metadata.reason, label).not.toContain("cannot be read");
        }
      }
    } finally { await cleanup(); }
  });

  it("DW-GIT-CHECKS-GIT-DETACHED: the checks' own git starts in a session of its own (detached: its own process group), so it has no controlling terminal to type into", async () => {
    const { runGitCapture } = await import("./code-worker-patch-capture-persistence.js" as string) as {
      runGitCapture: (cwd: string, args: readonly string[], options: { launch: (command: string, args: readonly string[]) => { command: string; args: readonly string[] } }) => Promise<{ stdout: string; exitCode: number | null }>;
    };
    const { root, bin, cleanup } = await fixture();
    try {
      const script = path.join(bin, "ids.sh");
      await writeFile(script, "#!/bin/sh\nif [ -r /proc/$$/stat ]; then echo \"$$ $(cut -d' ' -f5 /proc/$$/stat)\"; else echo \"$$ $(ps -o pgid= -p $$ | tr -d ' ')\"; fi\n", { mode: 0o755 });
      const result = await runGitCapture(root, ["status"], { launch: () => ({ command: script, args: [] }) });
      expect(result.exitCode).toBe(0);
      const [pid, group] = result.stdout.trim().split(/\s+/u);
      expect(pid).toMatch(/^\d+$/u);
      expect(group, "process group").toBe(pid);
    } finally { await cleanup(); }
  });

  it("DW-GIT-HARDLINK-PATH-RULE-REFUSES: with the path rules on, .git/MERGE_MSG or .git/logs/HEAD hard-linked to a file outside is refused (not_run) and the file outside is unchanged; this path rule is the only guard for it (DW-GIT-CONFINED-HARDLINK-WRITE-GAP)", async () => {
    const { runRecordedCommands } = await runner();
    for (const entry of ["MERGE_MSG", "logs/HEAD"] as const) {
      const { root, outside, cleanup } = await fixture();
      try {
        await topicRepo(root, entry === "MERGE_MSG");
        const victim = path.join(outside, "victim");
        await writeFile(victim, "VICTIM\n");
        const at = path.join(root, ".git", ...entry.split("/"));
        await rm(at, { force: true });
        await link(victim, at);
        const [outcome] = await runRecordedCommands({ cwd: root, commands: ["git merge --no-ff topic"], gitConfinement: PASSTHROUGH });
        expect(outcome, entry).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
        expect(outcome.metadata.reason, entry).toContain("hard link");
        expect(await readFile(victim, "utf8"), entry).toBe("VICTIM\n");
      } finally { await cleanup(); }
    }
  });
});

/**
 * The r7 review's layout: the root is a linked worktree whose common directory, <root>/store, is inside the root but
 * has no path component named .git, and tracks f.txt; V is an outside repository whose f.txt blob the root lacks.
 * Patch 1 writes store/objects/info/alternates naming V's objects (git's own path check covers only a .git
 * component); git loads it mid-command, and patch 2's three-way fallback reads V's blob into f.txt.
 */
async function storeWorktree(root: string, v: string): Promise<void> {
  await repo(v, async () => { await writeFile(path.join(v, "f.txt"), "OUTSIDE-SECRET-1\nOUTSIDE-SECRET-2\nshared\nOUTSIDE-SECRET-4\n"); });
  const secret = git(v, "rev-parse", "HEAD:f.txt").stdout.trim();
  const store = path.join(root, "store");
  expect(git(root, "init", "-q", "--bare", store).status).toBe(0);
  git(store, "config", "core.bare", "false");
  const gitDir = path.join(store, "worktrees", "wt");
  await mkdir(gitDir, { recursive: true });
  await writeFile(path.join(gitDir, "gitdir"), `${path.join(root, ".git")}\n`);
  await writeFile(path.join(gitDir, "commondir"), "../..\n");
  await writeFile(path.join(gitDir, "HEAD"), "ref: refs/heads/r8\n");
  await writeFile(path.join(root, ".git"), `gitdir: ${gitDir}\n`);
  await writeFile(path.join(root, "f.txt"), "mine-1\nmine-2\nshared\nmine-4\n");
  expect(git(root, "add", "f.txt").status).toBe(0);
  expect(git(root, "commit", "-qm", "r").status).toBe(0);
  await writeFile(path.join(root, "p1.patch"),
    "diff --git a/store/objects/info/alternates b/store/objects/info/alternates\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n" +
    `+++ b/store/objects/info/alternates\n@@ -0,0 +1 @@\n+${path.join(v, ".git", "objects")}\n`);
  await writeFile(path.join(root, "p2.patch"),
    `diff --git a/f.txt b/f.txt\nindex ${secret.slice(0, 7)}..2222222 100644\n--- a/f.txt\n+++ b/f.txt\n@@ -1,4 +1,4 @@\n` +
    " OUTSIDE-SECRET-1\n OUTSIDE-SECRET-2\n-shared\n+changed\n OUTSIDE-SECRET-4\n");
}

describe("delegated-work review and merge git: a git or common directory not named .git (the r7 review; every host)", { timeout: 60_000 }, () => {
  it("DW-GIT-APPLY-WRITES-GIT-DIR-ALTERNATES: in a linked worktree whose common directory is <root>/store (no .git component), git apply --3way and -3 of two patch files, the first writing store/objects/info/alternates to an outside V, the second needing V's blob, are refused (not_run) and V's lines never reach f.txt", async () => {
    const { runRecordedCommands } = await runner();
    // The path rules alone, on every host: a confinement whose launcher leaves git as it is.
    const gitConfinement = { held: "seatbelt", writableRoots: [], protectedPaths: [], wrap: (command: string, args: readonly string[]) => ({ command, args }) };
    for (const flag of ["--3way", "-3"]) {
      const { root, open, cleanup } = await fixture();
      try {
        await storeWorktree(root, path.join(open, "V"));
        const [outcome] = await runRecordedCommands({ cwd: root, commands: [`git apply ${flag} p1.patch p2.patch`], gitConfinement });
        expect(outcome, flag).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
        expect(outcome.metadata.reason, flag).toContain("not the worker's own .git or inside a directory named .git");
        expect(await readFile(path.join(root, "f.txt"), "utf8"), flag).toBe("mine-1\nmine-2\nshared\nmine-4\n");
        expect(existsSync(path.join(root, "store", "objects", "info", "alternates")), flag).toBe(false);
      } finally { await cleanup(); }
    }
  });
});
