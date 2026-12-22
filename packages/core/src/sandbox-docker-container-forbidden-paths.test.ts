/**
 * The Docker line guard reads a path as the container sees it: a forbidden path named through the container's workspace
 * root (`/workspace/secrets/key`, `cd /workspace/secrets && cat key`, or a glob such as `/workspace/secrets*`), through a
 * process's `/proc` root or cwd link, or from the container's HOME (`~/../workspace/secrets/key`) is refused as
 * `secrets/key` is, and so is one reached through `..` after a workspace link, from the parent the container sees
 * (`wb -> /workspace/a/b`: `wb/../secrets/key`). The Docker executable is a path that is never created and
 * `inspectCommand` never touches it, so no container is involved.
 */
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DockerSandbox } from "./sandbox.js";

const REFUSAL = "Sandbox anti-leak policy forbids command referencing protected path: secrets";
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => rm(path.dirname(dir), { recursive: true, force: true })),
  );
});

async function sandbox(extra: Record<string, unknown> = {}): Promise<DockerSandbox> {
  // In a folder of its own: `../secre*` lists the parent, and a crowded temp folder is more than the guard reads.
  const root = path.join(await mkdtemp(path.join(tmpdir(), "omega-docker-forbidden-")), "ws");
  await mkdir(root);
  dirs.push(root);
  await mkdir(path.join(root, "secrets"));
  await writeFile(path.join(root, "secrets", "key"), "fixture\n");
  await writeFile(path.join(root, "notes.txt"), "notes\n");
  return new DockerSandbox({
    mode: "docker",
    image: "unused:test",
    root,
    dockerExecutable: path.join(root, "..", "never-created-docker"),
    antiLeak: { forbiddenPaths: ["secrets"] },
    ...extra,
  } as never);
}

const sh = (line: string) => ({ command: "sh", args: ["-c", line] });

describe.skipIf(process.platform === "win32")(
  "Docker forbidden paths named through the container's workspace",
  () => {
    it.each([
      "cat secrets/key",
      "cat /workspace/secrets/key",
      "cat /workspace/./secrets/../secrets/key",
      "cd /workspace/secrets && cat key",
      "cd /workspace && cat secrets/key",
      "cat /workspace/secrets*/key",
      "cat /workspace/secret?/key",
      "cat /workspace/[s]ecrets/key",
      "cd /workspace && cat secrets*/key",
      "cat secrets/not-yet*",
      "cat /proc/self/root/workspace/secrets/key",
      "cat /proc/thread-self/root/workspace/secrets/key",
      "cat /proc/1/root/workspace/secrets/key",
      "cat /proc/self/task/1/root/workspace/secrets/key",
      "cat /proc/self/root/proc/1/root/workspace/secrets/key",
      "cat /proc/self/root/../workspace/secrets/key",
      `cat ${"/proc/self/root".repeat(6)}/../workspace/secrets/key`,
      `cat ${"/proc/1/root".repeat(6)}/../workspace/s*/key`,
      "cat /proc//self/./root/workspace/secrets/key",
      "cat /proc/self/root/workspace/s*/key",
      "cat /proc/*/root/workspace/secrets/key",
      "cat /proc/sel?/ro*t/workspace/secrets/key",
      "cd /proc/self/root/workspace && cat secrets/key",
      "cd /proc/self/root && cat workspace/s*/key",
      "cd / && cat proc/self/root/workspace/secrets/key",
      "cat /proc/self/cwd/secrets/key",
      "cat /proc/1/cwd/s*/key",
      "cat ~/../workspace/secrets/key",
      "cat $HOME/../workspace/secrets/key",
      "cat ${HOME}/../workspace/s*/key",
      "cd && cat ../workspace/secrets/key",
      "cd ~ && cat ../workspace/secrets/key",
      "cat $PWD/secrets/key",
      "cat ~+/secrets/key",
    ])("refuses %s", async (line) => {
      expect((await (await sandbox()).inspectCommand(sh(line))).refusal).toBe(REFUSAL);
    });

    it.each([
      "cat notes.txt",
      "cat /workspace/notes.txt",
      "cat /etc/hostname",
      "cat /workspace/*.txt",
      "cat /workspace/note?.txt",
      "cat /proc/self/root/workspace/notes.txt",
      "cat /proc/self/cwd/notes.txt",
      "cat ~/notes.txt",
      "cat /proc/self/status",
    ])("still allows %s", async (line) => {
      expect((await (await sandbox()).inspectCommand(sh(line))).refusal).toBeUndefined();
    });

    it("follows a configured containerWorkspaceRoot", async () => {
      const docker = await sandbox({ containerWorkspaceRoot: "/src" });
      expect((await docker.inspectCommand(sh("cat /src/secrets/key"))).refusal).toBe(REFUSAL);
      expect((await docker.inspectCommand(sh("cat /src/notes.txt"))).refusal).toBeUndefined();
      expect((await docker.inspectCommand(sh("cat /src/secret*/key"))).refusal).toBe(REFUSAL);
    });

    it("reads ~ as the HOME the container gets", async () => {
      const docker = await sandbox({ env: { HOME: "/srv/agent/deep" } });
      expect(
        (await docker.inspectCommand(sh("cat ~/../../../workspace/secrets/key"))).refusal,
      ).toBe(REFUSAL);
      expect(
        (await docker.inspectCommand(sh("cat ~/../workspace/secrets/key"))).refusal,
      ).toBeUndefined();
      const call = await docker.inspectCommand({
        ...sh("cat ~/../workspace/secrets/key"),
        env: { HOME: "/tmp" },
      });
      expect(call.refusal).toBe(REFUSAL);
    });

    it.each([
      "cat w/secrets/key",
      "cat w/s*/key",
      "cat [w]/secrets/key",
      "cd w && cat secrets/key",
      "cat proc-link/key",
      "cat up/workspace/secrets/key",
    ])("refuses %s through a workspace link the container follows", async (line) => {
      const docker = await sandbox();
      const root = dirs[dirs.length - 1]!;
      await symlink("/workspace", path.join(root, "w"));
      await symlink("/proc/self/root/workspace/secrets", path.join(root, "proc-link"));
      await symlink("..", path.join(root, "up"));
      expect((await docker.inspectCommand(sh(line))).refusal).toBe(REFUSAL);
      expect((await docker.inspectCommand(sh("cat w/notes.txt"))).refusal).toBeUndefined();
    });

    const NESTED_REFUSAL =
      "Sandbox anti-leak policy forbids command referencing protected path: a/secrets";
    async function nestedSandbox(): Promise<DockerSandbox> {
      const docker = await sandbox({ antiLeak: { forbiddenPaths: ["a/secrets"] } });
      const root = dirs[dirs.length - 1]!;
      await mkdir(path.join(root, "a", "secrets"), { recursive: true });
      await mkdir(path.join(root, "a", "b"));
      await writeFile(path.join(root, "a", "secrets", "key"), "fixture\n");
      await writeFile(path.join(root, "a", "notes.txt"), "notes\n");
      await symlink("/workspace/a/b", path.join(root, "wb"));
      await symlink("/proc/self/root/workspace/a/b", path.join(root, "pb"));
      await symlink("wb", path.join(root, "wc"));
      await symlink("/etc/ssl", path.join(root, "out"));
      return docker;
    }

    it.each(
      ["wb", "pb", "wc"]
        .flatMap((link) => [
          `cat ${link}/../secrets/key`,
          `cd ${link} && cat ../secrets/key`,
          `cat /workspace/${link}/../secrets/key`,
          `cat /proc/self/root/workspace/${link}/../secrets/key`,
          `cat ${link}/../../a/secrets/key`,
          `cat ${link}/../secre*/key`,
          `cat ${link.slice(0, -1)}[${link.slice(-1)}]/../secrets/key`,
          `cd ${link} && cat ../secre*/key`,
          `cd ${link} && cat /proc/self/cwd/../secrets/key`,
          `cd -P ${link}/.. && cat secrets/key`,
          `for f in ${link}/../secre*; do cat "$f/key"; done`,
          `cd ${link} && for f in ../secre*; do cat "$f/key"; done`,
          `cat < ${link}/../secrets/key`,
          `cat ${link}/./../secrets/key`,
          `cat ${link}//..//secrets/key`,
        ])
        .concat([
          "cat ../workspace/a/secrets/key",
          "cat out/../../workspace/a/secrets/key",
          "cat wb/../../../workspace/a/secrets/key",
        ]),
    )(
      "refuses %s: a `..` after a workspace link leaves the parent the container sees",
      async (line) => {
        const docker = await nestedSandbox();
        const call = await docker.inspectCommand(sh(line));
        expect(call.refusal).toBe(NESTED_REFUSAL);
      },
    );

    it("refuses a `..` from a linked cwd", async () => {
      const docker = await nestedSandbox();
      const call = await docker.inspectCommand({ ...sh("cat ../secrets/key"), cwd: "wb" });
      expect(call.refusal).toBe(NESTED_REFUSAL);
    });

    it.each(["wb", "pb", "wc"])(
      "asks about $PWD/.. after cd %s (bash sets PWD when the line runs)",
      async (link) => {
        const call = await (await nestedSandbox()).inspectCommand(
          sh(`cd ${link} && cat $PWD/../secrets/key`),
        );
        expect(call.unresolved.map((entry) => entry.factor)).toContain("unresolvable_path_shape");
      },
    );

    it.each(["cat wb/../notes.txt", "cd wb && cat ../notes.txt", "cat pb/../notes.txt"])(
      "still allows %s",
      async (line) => {
        const call = await (await nestedSandbox()).inspectCommand(sh(line));
        expect(call.refusal).toBeUndefined();
      },
    );

    it("refuses the run itself before any container starts", async () => {
      await expect((await sandbox()).run(sh("cat /workspace/secrets/key"))).rejects.toThrow(
        REFUSAL,
      );
    });
  },
);
