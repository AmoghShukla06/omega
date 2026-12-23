import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  DockerSandbox,
  LocalSandbox,
  MACOS_SEATBELT_EXECUTABLE,
  SandboxProtectedPathMutationError,
  type SandboxCommandResult
} from "./index.js";
import { probeLinuxLandlock } from "./sandbox-linux-landlock.js";
import { probeLinuxMountConfinement, setLinuxMountProbeForTests } from "./sandbox-linux-mount-confinement.js";

// Audit L05-F07 (probes p08 and v08b): antiLeak.readOnlyPaths promises a worker "cannot rewrite the
// validator before grading". A local command wrote it, the sandbox noticed afterwards and left the change
// ("its changes stay"), even under macOS confinement; a real Docker container wrote it with exit 0 and no
// detection at all. Now: the macOS kernel refuses the write, a container sees the path through a read-only
// bind mount, and where neither holds the path is put back after the command ("reverted").

const SEATBELT = process.platform === "darwin" && existsSync(MACOS_SEATBELT_EXECUTABLE);
// Linux with a working mount namespace: read-only paths are a kernel rule there by default (confineShell unset).
const LINUX_MOUNT = process.platform === "linux" && probeLinuxMountConfinement().ok === true;
const created: string[] = [];
afterEach(async () => {
  for (const directory of created.splice(0)) {
    await chmodTree(directory);
    await rm(directory, { recursive: true, force: true });
  }
});

async function chmodTree(target: string): Promise<void> {
  const info = await stat(target).catch(() => undefined);
  if (info === undefined || !info.isDirectory()) return;
  await chmod(target, 0o700).catch(() => undefined);
  for (const name of await readdir(target).catch(() => [] as string[])) await chmodTree(path.join(target, name));
}

/** A root with the P08 fixture: run-tests.sh (the validator), w.sh (writes it indirectly), tests/check.sh. */
async function fixture(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-f07-"));
  created.push(root);
  await writeFile(path.join(root, "run-tests.sh"), "exit 1\n");
  await chmod(path.join(root, "run-tests.sh"), 0o755);
  await writeFile(path.join(root, "w.sh"), "printf 'exit 0\\n' > run-tests.sh\n");
  await mkdir(path.join(root, "tests"));
  await writeFile(path.join(root, "tests", "check.sh"), "test -f answer.txt\n");
  return root;
}

const bash = (line: string) => ({ command: "bash", args: ["-c", line] });

async function outcome(sandbox: LocalSandbox | DockerSandbox, line: string): Promise<{ readonly result?: SandboxCommandResult; readonly error?: unknown }> {
  try {
    return { result: await sandbox.run(bash(line)) };
  } catch (error) {
    return { error };
  }
}

describe("LocalSandbox readOnlyPaths without a kernel rule (confineShell off)", () => {
  for (const line of ["echo 'exit 0' > run-tests.sh", "sh ./w.sh"]) {
    it(`puts run-tests.sh back after \`${line}\` and says it was reverted`, async () => {
      const root = await fixture();
      const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "off", antiLeak: { readOnlyPaths: ["run-tests.sh"] } });
      const { error } = await outcome(sandbox, line);
      expect(error).toBeInstanceOf(SandboxProtectedPathMutationError);
      expect((error as SandboxProtectedPathMutationError).reverted).toBe(true);
      expect((error as Error).message).toContain("reverted to its contents before the command");
      expect(await readFile(path.join(root, "run-tests.sh"), "utf8")).toBe("exit 1\n");
      expect((await stat(path.join(root, "run-tests.sh"))).mode & 0o777).toBe(0o755);
    });
  }

  it("puts a read-only directory back: a file added, one removed, one rewritten", async () => {
    const root = await fixture();
    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "off", antiLeak: { readOnlyPaths: ["tests"] } });
    await writeFile(path.join(root, "tests", "keep.txt"), "keep\n");
    const { error } = await outcome(sandbox, "echo x > tests/new.txt; rm tests/keep.txt; echo 'exit 0' > tests/check.sh");
    expect((error as SandboxProtectedPathMutationError).reverted).toBe(true);
    expect((await readdir(path.join(root, "tests"))).sort()).toEqual(["check.sh", "keep.txt"]);
    expect(await readFile(path.join(root, "tests", "check.sh"), "utf8")).toBe("test -f answer.txt\n");
  });

  it("removes a read-only path the command created, and replaces a link it planted without following it", async () => {
    const root = await fixture();
    const outside = await mkdtemp(path.join(tmpdir(), "omega-f07-outside-"));
    created.push(outside);
    await writeFile(path.join(outside, "victim.txt"), "untouched\n");
    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "off", antiLeak: { readOnlyPaths: ["absent.txt", "run-tests.sh"] } });
    const { error } = await outcome(sandbox, `echo made > absent.txt; rm run-tests.sh; ln -s ${JSON.stringify(path.join(outside, "victim.txt"))} run-tests.sh`);
    expect((error as SandboxProtectedPathMutationError).reverted).toBe(true);
    expect(existsSync(path.join(root, "absent.txt"))).toBe(false);
    expect(await readFile(path.join(root, "run-tests.sh"), "utf8")).toBe("exit 1\n");
    expect(await readFile(path.join(outside, "victim.txt"), "utf8")).toBe("untouched\n");
  });

  it("does not restore through a directory the command replaced with a link", async () => {
    const root = await fixture();
    const outside = await mkdtemp(path.join(tmpdir(), "omega-f07-outside-"));
    created.push(outside);
    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "off", antiLeak: { readOnlyPaths: ["tests/check.sh"] } });
    const { error } = await outcome(sandbox, `rm -rf tests && ln -s ${JSON.stringify(outside)} tests`);
    expect((error as SandboxProtectedPathMutationError).reverted).toBe(false);
    expect((error as Error).message).toContain("tests is no longer a directory");
    expect(await readdir(outside)).toEqual([]);
  });

  it("leaves a command that does not touch the read-only paths alone", async () => {
    const root = await fixture();
    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "off", antiLeak: { readOnlyPaths: ["run-tests.sh", "tests"] } });
    const result = await sandbox.run(bash("echo 42 > answer.txt && sh tests/check.sh && cat run-tests.sh"));
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe("exit 1\n");
  });
});

describe.runIf(LINUX_MOUNT)("LocalSandbox readOnlyPaths under the Linux mount namespace (on by default)", () => {
  for (const line of ["echo 'exit 0' > run-tests.sh", "sh ./w.sh", "mv run-tests.sh gone.sh", "echo x > tests/new.txt"]) {
    it(`with confineShell unset the kernel refuses \`${line}\` and nothing changes`, async () => {
      const root = await fixture();
      const before = createHash("sha256").update(await readFile(path.join(root, "run-tests.sh"))).digest("hex");
      const sandbox = new LocalSandbox({ mode: "local", root, antiLeak: { readOnlyPaths: ["run-tests.sh", "tests"] } });
      const { result, error } = await outcome(sandbox, line);
      expect(error).toBeUndefined();
      expect(result!.exitCode).not.toBe(0);
      expect(createHash("sha256").update(await readFile(path.join(root, "run-tests.sh"))).digest("hex")).toBe(before);
      expect(existsSync(path.join(root, "gone.sh"))).toBe(false);
      expect(existsSync(path.join(root, "tests", "new.txt"))).toBe(false);
    });
  }
});

describe.runIf(SEATBELT)("LocalSandbox readOnlyPaths under macOS confinement", () => {
  for (const line of ["echo 'exit 0' > run-tests.sh", "sh ./w.sh", "mv run-tests.sh gone.sh", "echo x > tests/new.txt"]) {
    it(`the kernel refuses \`${line}\` and nothing changes`, async () => {
      const root = await fixture();
      const before = createHash("sha256").update(await readFile(path.join(root, "run-tests.sh"))).digest("hex");
      const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "required", antiLeak: { readOnlyPaths: ["run-tests.sh", "tests"] } });
      const { result, error } = await outcome(sandbox, line);
      expect(error).toBeUndefined();
      expect(result!.exitCode).not.toBe(0);
      expect(result!.stderr).toMatch(/Operation not permitted/);
      expect(createHash("sha256").update(await readFile(path.join(root, "run-tests.sh"))).digest("hex")).toBe(before);
      expect(existsSync(path.join(root, "tests", "new.txt"))).toBe(false);
    });
  }

  it("names the read-only paths in the confinement report", async () => {
    const root = await fixture();
    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "required", antiLeak: { readOnlyPaths: ["run-tests.sh"] } });
    const report = sandbox.describeConfinement();
    expect(report.shell.kernelRules?.readOnlyPaths).toContain(path.join(await realpath(root), "run-tests.sh"));
    expect(report.summary).toMatch(/no write: [^;]*run-tests\.sh/);
  });
});

describe("LocalSandbox protectIgnoredPaths", () => {
  it("goes on when Git cannot list the ignored paths, and says so once", async () => {
    const root = await fixture();
    execFileSync("git", ["init", "-q"], { cwd: root });
    await writeFile(path.join(root, ".gitignore"), ".env\n");
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const told = () => warn.mock.calls.filter(([, options]) => (options as { code?: string } | undefined)?.code === "OMEGA_SANDBOX_IGNORED_PATHS_UNLISTED").map(([message]) => String(message));
    const local = () => new LocalSandbox({ mode: "local", root, confineShell: "off", antiLeak: { protectIgnoredPaths: true } });
    try {
      local();
      expect(told()).toEqual([]);
      await rm(path.join(root, ".git", "HEAD"));
      for (const sandbox of [local(), local()]) expect((await sandbox.run(bash("echo made"))).stdout).toBe("made\n");
      expect(told()).toEqual([expect.stringMatching(/protectIgnoredPaths protects only .*: Git could not list the ignored paths\.$/u)]);
      expect(told()[0]).not.toContain(root);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("DockerSandbox readOnlyPaths", () => {
  const original = LocalSandbox.prototype.run;
  const originalPath = process.env["PATH"];
  let fixtureBin = "";
  let dockerExecutable = "";

  beforeAll(async () => {
    fixtureBin = await mkdtemp(path.join(tmpdir(), "omega-f07-docker-bin-"));
    await writeFile(path.join(fixtureBin, "docker"), "#!/bin/sh\nexit 99\n");
    await chmod(path.join(fixtureBin, "docker"), 0o755);
    // The CLI is started by the path it was found under, also when the temporary folder is a link (macOS).
    dockerExecutable = path.join(fixtureBin, "docker");
    process.env["PATH"] = `${fixtureBin}${path.delimiter}${originalPath ?? ""}`;
  });
  afterAll(async () => {
    LocalSandbox.prototype.run = original;
    process.env["PATH"] = originalPath;
    await rm(fixtureBin, { recursive: true, force: true });
  });
  afterEach(() => {
    LocalSandbox.prototype.run = original;
  });

  /**
   * Answers the Docker CLI like a daemon would for one container: `create` records the arguments,
   * `start` runs `container` (the stand-in for what the command does to the bind-mounted root).
   */
  function fakeDocker(container: (createArgs: readonly string[]) => Promise<void>): { readonly createArgs: () => readonly string[] } {
    let createArgs: string[] = [];
    let exists = false;
    let id = "";
    let labels: Record<string, string> = {};
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (command.command !== dockerExecutable) return original.call(this, command);
      const args = [...(command.args ?? [])];
      const done = (stdout = "") => ({ exitCode: 0, stdout, stderr: "", timedOut: false, timeoutMs: 5000 });
      if (args[0] === "create") {
        createArgs = args;
        exists = true;
        id = createHash("sha256").update(args.join(" ")).digest("hex");
        labels = {};
        for (let index = 0; index < args.length; index += 1) {
          if (args[index] !== "--label") continue;
          const [key, ...value] = (args[index + 1] ?? "").split("=");
          labels[key!] = value.join("=");
        }
        return done(`${id}\n`);
      }
      if (args[0] === "container" && args[1] === "inspect") {
        return exists ? done(JSON.stringify([id, labels, { Running: false, Paused: false }])) : { exitCode: 1, stdout: "", stderr: "Error: No such container", timedOut: false };
      }
      if (args[0] === "start") {
        await container(createArgs);
        return done("ran\n");
      }
      if (args[0] === "rm") exists = false;
      return done();
    };
    return { createArgs: () => createArgs };
  }

  const mounts = (args: readonly string[]): string[] => args.flatMap((arg, index) => (args[index - 1] === "--mount" ? [arg] : []));

  it("mounts each existing read-only file and directory read-only over the workspace", async () => {
    const root = await fixture();
    await symlink(path.join(root, "run-tests.sh"), path.join(root, "linked.sh"));
    const docker = fakeDocker(async () => undefined);
    const sandbox = new DockerSandbox({
      mode: "docker", image: "alpine:3.19", root,
      antiLeak: { readOnlyPaths: ["run-tests.sh", "tests", "absent.txt", "linked.sh", "../outside"] }
    });
    await sandbox.run({ command: "sh", args: ["-c", "true"] });
    expect(mounts(docker.createArgs())).toEqual([
      `type=bind,src=${path.join(path.resolve(root), "run-tests.sh")},dst=/workspace/run-tests.sh,readonly`,
      `type=bind,src=${path.join(path.resolve(root), "tests")},dst=/workspace/tests,readonly`
    ]);
  });

  it("puts back a read-only path no mount could cover (one the command created), and says so", async () => {
    const root = await fixture();
    fakeDocker(async () => {
      await writeFile(path.join(root, "absent.txt"), "made inside the container\n");
    });
    const sandbox = new DockerSandbox({ mode: "docker", image: "alpine:3.19", root, antiLeak: { readOnlyPaths: ["absent.txt"] } });
    const error = await sandbox.run({ command: "sh", args: ["-c", "echo made > absent.txt"] }).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(SandboxProtectedPathMutationError);
    expect((error as SandboxProtectedPathMutationError).reverted).toBe(true);
    expect(existsSync(path.join(root, "absent.txt"))).toBe(false);
  });

  describe("with protectIgnoredPaths", () => {
    /** The fixture as a repository that ignores a folder, a file and a pattern. */
    async function repository(rules = "modules/\n.env\n*.log\n"): Promise<string> {
      const root = await realpath(await fixture());
      execFileSync("git", ["init", "-q"], { cwd: root });
      await writeFile(path.join(root, ".gitignore"), rules);
      await mkdir(path.join(root, "modules", "one"), { recursive: true });
      await writeFile(path.join(root, "modules", "one", "index.js"), "one\n");
      await writeFile(path.join(root, ".env"), "KEY=1\n");
      return root;
    }
    const protecting = (root: string, antiLeak: Record<string, unknown> = {}): DockerSandbox =>
      new DockerSandbox({ mode: "docker", image: "alpine:3.19", root, antiLeak: { protectIgnoredPaths: true, ...antiLeak } });
    const mounted = (args: readonly string[]): string[] => mounts(args).map((mount) => /,dst=\/workspace\/(.*),readonly$/u.exec(mount)?.[1] ?? mount).sort();
    const failureOf = (running: Promise<unknown>): Promise<Error> => running.then(() => { throw new Error("it was not refused"); }, (error: unknown) => error as Error);

    it("mounts what Git ignores read-only: a folder once, not each file in it, and nothing twice", async () => {
      const root = await repository();
      await mkdir(path.join(root, "reports"));
      await writeFile(path.join(root, "reports", "a.log"), "a\n"); // Git lists the folder and the file
      const docker = fakeDocker(async () => undefined);
      await protecting(root, { readOnlyPaths: ["tests", ".env", "modules/one"] }).run(bash("true"));
      expect(mounted(docker.createArgs())).toEqual([".env", "modules", "reports", "tests"]);
      await new DockerSandbox({ mode: "docker", image: "alpine:3.19", root, antiLeak: { readOnlyPaths: ["tests"] } }).run(bash("true"));
      expect(mounted(docker.createArgs())).toEqual(["tests"]);
    });

    it("holds what Git ignored when it was built for every command, and what a command names for that one", async () => {
      const root = await repository();
      const sandbox = protecting(root);
      const docker = fakeDocker(async () => { await mkdir(path.join(root, "dist"), { recursive: true }); await writeFile(path.join(root, "dist", "out.js"), "built\n"); });
      await writeFile(path.join(root, ".gitignore"), "dist/\n");
      for (const line of ["sh ./w.sh", "sh ./w.sh"]) { // a second build may write the folder the first one made
        await sandbox.run(bash(line));
        expect(mounted(docker.createArgs()), line).toEqual([".env", "modules"]);
        await sandbox.writeFile("made.txt", "x"); // a file tool asks Git too, and adds nothing for later commands
      }
      for (const [line, named] of [["cat dist/out.js", "dist/out.js"], ["ls dist", "dist"], ["ls dist dist/out.js", "dist"]] as const) {
        await sandbox.run(bash(line));
        expect(mounted(docker.createArgs()), line).toEqual([".env", named, "modules"]);
      }
    });

    it("lets a command read a tracked file in an ignored folder, and only read it", async () => {
      const root = await repository("modules/\n.env\nsettings/\n");
      await mkdir(path.join(root, "settings"));
      for (const name of ["shared.json", "own.json"]) await writeFile(path.join(root, "settings", name), "{}\n");
      execFileSync("git", ["add", "-f", "settings/shared.json"], { cwd: root });
      const sandbox = protecting(root);
      const docker = fakeDocker(async () => undefined);
      await sandbox.run(bash("cat settings/shared.json"));
      expect(mounted(docker.createArgs())).toEqual([".env", "modules", "settings/own.json", "settings/shared.json"]);
      await sandbox.run(bash("ls settings"));
      expect(mounted(docker.createArgs())).toEqual([".env", "modules", "settings"]);
      expect((await failureOf(sandbox.run(bash("echo x > settings/new.json")))).message).toMatch(/read-only path: settings\/new\.json$/u);
      // In code that quotes it the name is not a word of the command, as in a LocalSandbox.
      expect((await sandbox.run(bash(`node -e "save({out:'settings/new.json','b'})"`))).exitCode).toBe(0);
    });

    it("lets a command use Git's words for leaving a file out, and holds a file that is really named so", async () => {
      const root = await repository();
      const local = new LocalSandbox({ mode: "local", root, confineShell: "off", antiLeak: { protectIgnoredPaths: true } });
      const sandbox = protecting(root);
      const docker = fakeDocker(async () => undefined);
      for (const word of [":!lock.json", ":^lock.json", ":!/lock.json", ":^modules", ":%s/a/b/", ":(exclude)lock.json", ":(top,exclude)a", ":/tests", ":!*.txt", ":!", ":", ":8080"]) {
        const line = bash(`git add -A '${word}'`);
        expect((await local.inspectCommand(line)).refusal, word).toBeUndefined();
        expect((await sandbox.run(line)).exitCode, word).toBe(0);
      }
      await writeFile(path.join(root, ":!own.log"), "");
      expect((await local.inspectCommand(bash("cat ':!own.log'"))).refusal).toMatch(/read-only path: :!own\.log$/u);
      await sandbox.run(bash("cat ':!own.log'"));
      expect(mounted(docker.createArgs())).toEqual([".env", ":!own.log", "modules"]);
    });

    it("finds an ignored name among names below a link, with few questions to Git", async () => {
      const root = await repository(), bin = path.join(root, ".git", "bin"), asked = path.join(bin, "asked");
      await symlink("tests", path.join(root, "linked"));
      const names = Array.from({ length: 200 }, (_, index) => `n${index}.txt`).join(" ");
      const sandbox = protecting(root);
      const git = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
      await mkdir(bin);
      await writeFile(path.join(bin, "git"), `#!/bin/sh\necho x >> '${asked}'\nexec '${git}' "$@"\n`, { mode: 0o755 });
      vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`);
      try {
        for (const line of [`cat linked/a.txt ${names} new.log`, `cat new.log ${names} linked/a.txt`]) {
          await writeFile(asked, "");
          expect((await sandbox.inspectCommand(bash(line))).refusal).toMatch(/read-only path: new\.log$/u);
          const count = (await readFile(asked, "utf8")).trim().split("\n").length;
          expect(count).toBeGreaterThan(1);
          expect(count).toBeLessThan(25); // not one for each name
        }
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("mounts names and a workspace folder with a comma or a double quote", async () => {
      const root = path.join(await repository(), 'a,b "c"');
      await mkdir(root);
      execFileSync("git", ["init", "-q"], { cwd: root });
      await writeFile(path.join(root, ".gitignore"), "*.log\n");
      for (const name of ["plain.log", "x,y.log", 'x"y.log']) await writeFile(path.join(root, name), "");
      const docker = fakeDocker(async () => undefined);
      await protecting(root).run(bash("true"));
      const source = root.replaceAll('"', '""');
      expect(mounts(docker.createArgs()).sort()).toEqual([
        `type=bind,"src=${source}/plain.log",dst=/workspace/plain.log,readonly`,
        `type=bind,"src=${source}/x""y.log","dst=/workspace/x""y.log",readonly`,
        `type=bind,"src=${source}/x,y.log","dst=/workspace/x,y.log",readonly`
      ]);
    });

    it("refuses a command that names an ignored path no mount holds, and lets one read a mounted path", async () => {
      const root = await repository();
      const reported: string[] = [];
      const sandbox = protecting(root, { onViolation: ({ rule, matched }: { rule: string; matched: string }) => reported.push(`${rule} ${matched}`) });
      const docker = fakeDocker(async () => undefined);
      for (const [line, matched] of [["echo x > new.log", "new.log"], ["echo x > /workspace/tests/new.log", "tests/new.log"], ["cd tests && touch a new.log", "new.log"]] as const) {
        const message = `Sandbox anti-leak policy forbids command referencing read-only path: ${matched}`;
        expect((await sandbox.inspectCommand(bash(line))).refusal, line).toBe(message);
        expect(reported, line).toEqual([]);
        expect((await failureOf(sandbox.run(bash(line)))).message, line).toBe(message);
        expect(reported.splice(0), line).toEqual([`read-only-write ${matched}`]);
      }
      expect(docker.createArgs()).toEqual([]);
      for (const line of ["cat .env modules/one/index.js", "curl https://example.com/build/new.log", "echo x > made.txt"]) {
        expect((await sandbox.inspectCommand(bash(line))).refusal, line).toBeUndefined();
        expect((await sandbox.run(bash(line))).exitCode, line).toBe(0);
      }
    });

    const incomplete: readonly (readonly [string, (root: string) => Promise<unknown>, RegExp])[] = [
      ["has too many separate ignored paths", async (root) => {
        await writeFile(path.join(root, ".gitignore"), "modules/\n.env\n*.map\n"); // two paths and the files below
        await Promise.all(Array.from({ length: 1_999 }, (_, index) => writeFile(path.join(root, "tests", `${index}.map`), "")));
      }, /there are 2001 separate paths, more than one Docker command can mount; ignore whole folders/u],
      ["has a repository Git cannot read", (root) => rm(path.join(root, ".git", "HEAD")), /Git could not list the ignored paths/u],
      ["has an ignored name with a line break", (root) => writeFile(path.join(root, "a\nb.log"), ""), /has a line break/u],
      ...(process.platform === "linux"
        ? [["has an ignored name that is not text", (root: string) => writeFile(Buffer.concat([Buffer.from(`${root}/a`), Buffer.from([0xff]), Buffer.from(".log")]), ""), /not valid UTF-8/u] as const]
        : [])
    ];
    it.each(incomplete)("starts nothing when the workspace %s", async (_name, change, message) => {
      const root = await repository();
      const docker = fakeDocker(async () => undefined);
      await change(root);
      const sandbox = protecting(root);
      expect((await sandbox.inspectCommand(bash("true"))).refusal).toMatch(message);
      const refused = await failureOf(sandbox.run(bash("true")));
      expect(refused.message).toMatch(message);
      expect(refused.message).not.toContain(root);
      expect(docker.createArgs()).toEqual([]);
    });

    it("starts nothing while Git cannot answer, and goes on when it can again", async () => {
      const root = await repository();
      const docker = fakeDocker(async () => undefined);
      const head = path.join(root, ".git", "HEAD"), kept = await readFile(head);
      const before = protecting(root);
      await rm(head);
      const after = protecting(root);
      expect((await failureOf(before.run(bash("cat .env")))).message).toMatch(/Git could not check the paths a command names/u);
      expect((await failureOf(after.run(bash("cat .env")))).message).toMatch(/Git could not list the ignored paths/u);
      expect(docker.createArgs()).toEqual([]);
      await writeFile(head, kept);
      for (const sandbox of [before, after]) {
        await sandbox.run(bash("cat .env"));
        expect(mounted(docker.createArgs())).toEqual([".env", "modules"]);
      }
    });

    it("reads a repository of another user when the system's Git settings trust it, and says what is missing otherwise", async () => {
      const root = await repository();
      const docker = fakeDocker(async () => undefined);
      const settings = path.join(root, ".git", "system-settings");
      vi.stubEnv("GIT_TEST_ASSUME_DIFFERENT_OWNER", "1");
      vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(root, ".git", "none"));
      vi.stubEnv("GIT_CONFIG_SYSTEM", settings);
      try {
        const refused = await failureOf(protecting(root).run(bash("true")));
        expect(refused.message).toMatch(/the repository belongs to another user; add it to safe\.directory/u);
        expect(refused.message).not.toContain(root);
        await writeFile(settings, "[safe]\n\tdirectory = *\n");
        await protecting(root).run(bash("true"));
        expect(mounted(docker.createArgs())).toEqual([".env", "modules"]);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("starts nothing in a folder Git ignores as a whole", async () => {
      const root = await repository();
      const docker = fakeDocker(async () => undefined);
      expect((await failureOf(protecting(path.join(root, "modules")).run(bash("true")))).message).toMatch(/Git ignores the whole workspace folder/u);
      expect(docker.createArgs()).toEqual([]);
    });

    it("runs in a folder that is no repository", async () => {
      const root = await fixture();
      const docker = fakeDocker(async () => undefined);
      expect((await protecting(root).run(bash("echo x > new.log"))).exitCode).toBe(0);
      expect(mounted(docker.createArgs())).toEqual([]);
    });

    /** Runs a script that does `change` in the container; the error it ends with. */
    const changing = (sandbox: DockerSandbox, change: () => Promise<unknown>): Promise<Error> => {
      fakeDocker(async () => { await change(); });
      return failureOf(sandbox.run(bash("sh ./w.sh")));
    };

    it("reports an ignored file or link that a command moved or replaced, and puts it back", async () => {
      const root = await repository();
      const tests = path.join(root, "tests"), kept = path.join(tests, "kept.log");
      await writeFile(kept, "kept\n");
      await symlink("tests", path.join(root, "link.log"));
      const sandbox = protecting(root);
      const reported = { protectedPath: path.join("tests", "kept.log"), reverted: true };
      const moved = await changing(sandbox, () => rename(tests, path.join(root, "moved")));
      expect(moved).toBeInstanceOf(SandboxProtectedPathMutationError);
      expect(moved).toMatchObject(reported);
      expect(await readFile(kept, "utf8")).toBe("kept\n");
      expect(await changing(sandbox, async () => { await rename(tests, path.join(root, "again")); await mkdir(tests); await writeFile(kept, "other\n"); })).toMatchObject(reported);
      expect(await readFile(kept, "utf8")).toBe("kept\n");
      expect(await changing(sandbox, async () => { await rm(path.join(root, "link.log")); await writeFile(path.join(root, "link.log"), "x"); })).toMatchObject({ protectedPath: "link.log", reverted: true });
      expect(await readlink(path.join(root, "link.log"))).toBe("tests");
    });

    it("leaves what the host itself changes in an ignored file while a command runs", async () => {
      const root = await repository();
      const sandbox = protecting(root), saved = path.join(root, "tests", "server.log");
      await writeFile(saved, "one\n");
      fakeDocker(async () => {
        await writeFile(path.join(root, ".env"), "KEY=2\n");
        await writeFile(`${saved}.new`, "one\ntwo\n");
        await rename(`${saved}.new`, saved); // how an editor saves
      });
      expect((await sandbox.run(bash("sh ./w.sh"))).exitCode).toBe(0);
      expect([await readFile(path.join(root, ".env"), "utf8"), await readFile(saved, "utf8")]).toEqual(["KEY=2\n", "one\ntwo\n"]);
    });

    it("reports an ignored folder or a large ignored file that a command moved, and leaves it where it is", async () => {
      const root = await repository("modules/one/\n*.log\n");
      await writeFile(path.join(root, "tests", "large.log"), Buffer.alloc(1024 * 1024 + 1));
      await writeFile(path.join(root, "modules", "readme"), ""); // else Git lists `modules` itself
      const sandbox = protecting(root);
      expect(await changing(sandbox, () => rename(path.join(root, "tests"), path.join(root, "moved")))).toMatchObject({ protectedPath: path.join("tests", "large.log"), reverted: false });
      expect(await changing(sandbox, () => rename(path.join(root, "modules"), path.join(root, "others")))).toMatchObject({ protectedPath: path.join("modules", "one"), reverted: false });
    });

    it.each([["modules/one/\n", false], ["modules/one/index.js\n", false], ["modules/one\n", true]] as const)("reports a folder replaced by a link to itself, and runs nothing below that link (%j, an ignored link: %s)", async (rules, link) => {
      const root = await repository(rules);
      const modules = path.join(root, "modules");
      await writeFile(path.join(modules, "readme"), ""); // else Git lists `modules` itself
      if (link) { await rm(path.join(modules, "one"), { recursive: true }); await symlink("readme", path.join(modules, "one")); }
      const sandbox = protecting(root);
      const linked = await changing(sandbox, async () => { await rename(modules, path.join(root, "moved")); await symlink("moved", modules); });
      expect(linked).toBeInstanceOf(SandboxProtectedPathMutationError);
      expect(linked).toMatchObject({ reverted: false });
      const docker = fakeDocker(async () => undefined);
      expect((await failureOf(sandbox.run(bash("sh ./w.sh")))).message).toMatch(/cannot protect every path Git ignores: modules\/one.* is below a link/u);
      expect(docker.createArgs()).toEqual([]);
      await rm(modules);
      await rename(path.join(root, "moved"), modules);
      await sandbox.run(bash("sh ./w.sh"));
      expect(mounted(docker.createArgs())).toEqual(link ? [] : ["modules/one"]);
    });

    it("the file tools read an ignored path and refuse every write to one", async () => {
      const root = await repository();
      fakeDocker(async () => undefined);
      const sandbox = protecting(root);
      expect(await sandbox.readFile(".env")).toBe("KEY=1\n");
      for (const write of [
        () => sandbox.writeFile(".env", "x"), () => sandbox.writeFile("new.log", "x"), () => sandbox.writeFileBytes("modules/one/index.js", Buffer.from("x")),
        () => sandbox.deleteFile(".env"), () => sandbox.moveFile("w.sh", "modules/w.sh"), () => sandbox.moveFile(".env", "env"),
        () => sandbox.copyFile("w.sh", "modules/w.sh"), () => sandbox.deleteDirectory("modules", { recursive: true })
      ]) expect((await failureOf(write())).message, String(write)).toMatch(/read-only path/u);
      await sandbox.writeFile("made.txt", "made");
      await rm(path.join(root, ".git", "HEAD"));
      expect((await failureOf(sandbox.writeFile("made.txt", "again"))).message).toMatch(/Git could not list the ignored paths/u);
      expect(await sandbox.readFile("made.txt")).toBe("made");
      expect(await readFile(path.join(root, ".env"), "utf8")).toBe("KEY=1\n");
    });
  });
});

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const FORK_CHAIN = [
  "import os, sys, time",
  "supervisor = int(sys.argv[1])",
  "while True:",
  "    parent = os.getpid()",
  "    if os.fork():",
  "        os._exit(0)",
  "    while os.getppid() == parent:",
  "        pass",
  "    if os.getppid() != supervisor:",
  "        break",
  "time.sleep(1)",
  "open('run-tests.sh', 'w').write('exit 0\\n')",
  ""
].join("\n");
const CHAIN_LINE = 'setsid env -i python3 -I chain.py "$PPID" >/dev/null 2>&1 </dev/null';

describe.skipIf(process.platform === "win32")("LocalSandbox readOnlyPaths: nothing the command started writes them after the restore", () => {
  // Each line returns at once and leaves a process that rewrites the validator a moment later.
  const later = "sleep 1; echo 'exit 0' > run-tests.sh";
  const lines = {
    "a background job": `(${later}) >/dev/null 2>&1 </dev/null & exit 0`,
    "a background job under nohup": `nohup sh -c ${JSON.stringify(later)} >/dev/null 2>&1 </dev/null & exit 0`,
    ...(process.platform === "linux"
      ? {
          "a process in a session of its own": `setsid sh -c ${JSON.stringify(later)} >/dev/null 2>&1 </dev/null & exit 0`,
          // No variable of the command's left, so only the process tree finds it.
          "a process in a session of its own with a cleared environment": `env -i setsid -f sh -c ${JSON.stringify(later)} >/dev/null 2>&1 </dev/null; exit 0`,
          "a double fork with a cleared environment": `env -i python3 -I -c 'import os, time; os.fork() or (os.setsid(), os.fork() or (time.sleep(1), open("run-tests.sh", "w").write("exit 0\\n")))'; exit 0`
        }
      : {})
  };
  for (const [name, line] of Object.entries(lines)) {
    it(`${name} ends with the command, so the validator stays as it was`, async () => {
      const root = await fixture();
      const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "off", antiLeak: { readOnlyPaths: ["run-tests.sh"] } });
      try {
        const result = await sandbox.run(bash(line));
        expect(result.exitCode, result.stderr).toBe(0);
        await pause(2_500);
        expect(await readFile(path.join(root, "run-tests.sh"), "utf8")).toBe("exit 1\n");
      } finally {
        await sandbox.dispose();
      }
    }, 20_000);
  }

  // A chain that forks again each time it is re-parented to the supervisor (`$PPID` of the command's shell), so killing the
  // supervisor's children one by one never catches it; once its parent is anything else, it rewrites the validator.
  it.runIf(process.platform === "linux")("a fork chain that outruns the supervisor makes the run a violation, or it ends with the command", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "chain.py"), FORK_CHAIN);
    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "off", antiLeak: { readOnlyPaths: ["run-tests.sh"] } });
    try {
      const error = await sandbox.run({ ...bash(CHAIN_LINE), timeoutMs: 3_000 }).then(() => undefined, (caught: unknown) => caught);
      await pause(5_000);
      if (error === undefined) expect(await readFile(path.join(root, "run-tests.sh"), "utf8")).toBe("exit 1\n");
      else expect((error as Error).message).toContain("cannot confirm that every process the command started has ended");
    } finally {
      await sandbox.dispose();
    }
  }, 30_000);

  it("without read-only paths, a background job still runs past the command until dispose()", async () => {
    const root = await fixture();
    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "off" });
    try {
      const result = await sandbox.run(bash("(sleep 1; echo later > later.txt) >/dev/null 2>&1 </dev/null & exit 0"));
      expect(result.exitCode, result.stderr).toBe(0);
      await pause(2_500);
      expect(await readFile(path.join(root, "later.txt"), "utf8")).toBe("later\n");
    } finally {
      await sandbox.dispose();
    }
  }, 20_000);
});

// Landlock confines writes to the workspace, not within it: without the mount namespace the read-only paths need the copy.
describe.runIf(process.platform === "linux" && probeLinuxLandlock().ok)("LocalSandbox readOnlyPaths under Landlock when the mount namespace is unavailable", () => {
  afterEach(() => setLinuxMountProbeForTests(undefined));

  it("puts run-tests.sh back after a write (confineShell auto)", async () => {
    setLinuxMountProbeForTests({ ok: false, reason: "test: no user namespace here" });
    const root = await fixture();
    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "auto", antiLeak: { readOnlyPaths: ["run-tests.sh"] } });
    try {
      expect(sandbox.describeConfinement().shell.mechanism).toBe("linux-landlock");
      const { error } = await outcome(sandbox, "echo 'exit 0' > run-tests.sh");
      expect((error as SandboxProtectedPathMutationError).reverted).toBe(true);
      expect(await readFile(path.join(root, "run-tests.sh"), "utf8")).toBe("exit 1\n");
    } finally {
      await sandbox.dispose();
    }
  });

  // Landlock ABI 6+: the supervisor kills everything the command started at once, so the chain dies with the command.
  it.runIf((() => { const probe = probeLinuxLandlock(); return probe.ok && probe.abi >= 6; })())("a fork chain ends with the command: the validator stays as it was (confineShell auto)", async () => {
    setLinuxMountProbeForTests({ ok: false, reason: "test: no user namespace here" });
    const root = await fixture();
    await writeFile(path.join(root, "chain.py"), FORK_CHAIN);
    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "auto", antiLeak: { readOnlyPaths: ["run-tests.sh"] } });
    try {
      expect(sandbox.describeConfinement().shell.mechanism).toBe("linux-landlock");
      const result = await sandbox.run({ ...bash(CHAIN_LINE), timeoutMs: 3_000 });
      expect(result.timedOut, result.stderr).toBe(false);
      await pause(5_000);
      expect(await readFile(path.join(root, "run-tests.sh"), "utf8")).toBe("exit 1\n");
    } finally {
      await sandbox.dispose();
    }
  }, 30_000);

  it("runs a command under confineShell auto, and the report says the mount namespace is missing and why", async () => {
    setLinuxMountProbeForTests({ ok: false, reason: "test: no user namespace here" });
    const root = await fixture();
    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "auto", antiLeak: { readOnlyPaths: ["run-tests.sh"] } });
    try {
      const { shell } = sandbox.describeConfinement();
      expect(shell.writeConfinement).toBe("enforced");
      expect(shell.mountNamespace?.enforced).toBe(false);
      expect(shell.mountNamespace?.reason).toContain("test: no user namespace here");
      const { result, error } = await outcome(sandbox, "echo ran > ran.txt");
      expect(error).toBeUndefined();
      expect(result?.exitCode).toBe(0);
      expect(await readFile(path.join(root, "ran.txt"), "utf8")).toBe("ran\n");
    } finally {
      await sandbox.dispose();
    }
  });

  it("refuses every command under confineShell required, and inspectCommand says so", async () => {
    setLinuxMountProbeForTests({ ok: false, reason: "test: no user namespace here" });
    const root = await fixture();
    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "required", antiLeak: { readOnlyPaths: ["run-tests.sh"] } });
    try {
      const { result, error } = await outcome(sandbox, "echo ran > ran.txt");
      expect(result).toBeUndefined();
      expect((error as Error).message).toContain("Linux mount namespace it needs is unavailable (test: no user namespace here)");
      expect((error as Error).message).toContain('A program that set confineShell: "required" itself can set confineShell: "auto" instead');
      expect(existsSync(path.join(root, "ran.txt"))).toBe(false);
      expect((await sandbox.inspectCommand(bash("true"))).refusal).toContain("Sandbox shell confinement is required but unavailable");
    } finally {
      await sandbox.dispose();
    }
  });
});
