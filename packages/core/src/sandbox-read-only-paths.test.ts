import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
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

describe("DockerSandbox readOnlyPaths", () => {
  const original = LocalSandbox.prototype.run;
  const originalPath = process.env["PATH"];
  let fixtureBin = "";
  let dockerExecutable = "";

  beforeAll(async () => {
    fixtureBin = await mkdtemp(path.join(tmpdir(), "omega-f07-docker-bin-"));
    await writeFile(path.join(fixtureBin, "docker"), "#!/bin/sh\nexit 99\n");
    await chmod(path.join(fixtureBin, "docker"), 0o755);
    dockerExecutable = await realpath(path.join(fixtureBin, "docker"));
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

    it("asks Git again before every command, and keeps a path that is ignored no more", async () => {
      const root = await repository();
      const sandbox = protecting(root);
      const docker = fakeDocker(async () => undefined);
      await writeFile(path.join(root, ".gitignore"), "modules/\nw.sh\n");
      await sandbox.run(bash("true"));
      expect(mounted(docker.createArgs())).toEqual([".env", "modules", "w.sh"]);
      await writeFile(path.join(root, ".gitignore"), "");
      await sandbox.run(bash("true"));
      expect(mounted(docker.createArgs())).toEqual([".env", "modules", "w.sh"]);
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
      const before = protecting(root);
      const docker = fakeDocker(async () => undefined);
      await change(root);
      for (const sandbox of [before, protecting(root)]) {
        expect((await sandbox.inspectCommand(bash("true"))).refusal).toMatch(message);
        const refused = await failureOf(sandbox.run(bash("true")));
        expect(refused.message).toMatch(message);
        expect(refused.message).not.toContain(root);
      }
      expect(docker.createArgs()).toEqual([]);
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

    it("reports an ignored path moved with the folder above it, and puts an ignored link back", async () => {
      const root = await repository();
      await writeFile(path.join(root, "tests", "kept.log"), "kept\n");
      await symlink("tests", path.join(root, "link.log"));
      const sandbox = protecting(root);
      fakeDocker(() => rename(path.join(root, "tests"), path.join(root, "moved")));
      const moved = await failureOf(sandbox.run(bash("mv tests moved")));
      expect(moved).toBeInstanceOf(SandboxProtectedPathMutationError);
      expect(moved).toMatchObject({ protectedPath: path.join("tests", "kept.log"), reverted: false });
      fakeDocker(async () => { await rm(path.join(root, "link.log")); await writeFile(path.join(root, "link.log"), "x"); });
      const replaced = await failureOf(sandbox.run(bash("sh ./w.sh")));
      expect(replaced).toMatchObject({ protectedPath: "link.log", reverted: true });
      expect(await readlink(path.join(root, "link.log"))).toBe("tests");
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
      expect(existsSync(path.join(root, "ran.txt"))).toBe(false);
      expect((await sandbox.inspectCommand(bash("true"))).refusal).toContain("Sandbox shell confinement is required but unavailable");
    } finally {
      await sandbox.dispose();
    }
  });
});
