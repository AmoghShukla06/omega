import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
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
import { probeLinuxMountConfinement } from "./sandbox-linux-mount-confinement.js";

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

// With confineShell "auto" the host decides what holds the read-only paths: a seatbelt profile, a mount namespace, or nothing
// (Landlock leaves the workspace writable, and Ubuntu's default AppArmor rule refuses the mount namespace). Either way, no
// write survives the command, including a path the command creates.
describe("LocalSandbox readOnlyPaths under the default confinement (confineShell auto)", () => {
  const lines = [
    "echo 'exit 0' >> run-tests.sh", "mv run-tests.sh gone.sh", "cp /dev/null run-tests.sh", "sed -i d run-tests.sh",
    "truncate -s 0 run-tests.sh", "ln -sf /dev/null run-tests.sh", "rm -f run-tests.sh", "echo x > absent.txt"
  ];
  for (const line of lines) {
    it(`no change from \`${line}\` survives the command`, async () => {
      const root = await fixture();
      const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "auto", antiLeak: { readOnlyPaths: ["run-tests.sh", "absent.txt"] } });
      await outcome(sandbox, line);
      await sandbox.dispose();
      expect((await lstat(path.join(root, "run-tests.sh"))).isSymbolicLink()).toBe(false);
      expect(await readFile(path.join(root, "run-tests.sh"), "utf8")).toBe("exit 1\n");
      expect(existsSync(path.join(root, "absent.txt"))).toBe(false);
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
});
