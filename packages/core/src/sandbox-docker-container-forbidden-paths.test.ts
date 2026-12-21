/**
 * The Docker line guard reads a path as the container sees it: a forbidden path named through the container's workspace
 * root (`/workspace/secrets/key`, `cd /workspace/secrets && cat key`, or a glob such as `/workspace/secrets*`) is refused
 * as `secrets/key` is. The Docker executable is a path that is never created and `inspectCommand` never touches it, so no
 * container is involved.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DockerSandbox } from "./sandbox.js";

const REFUSAL = "Sandbox anti-leak policy forbids command referencing protected path: secrets";
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function sandbox(extra: Record<string, unknown> = {}): Promise<DockerSandbox> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-docker-forbidden-"));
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
    ])("refuses %s", async (line) => {
      expect((await (await sandbox()).inspectCommand(sh(line))).refusal).toBe(REFUSAL);
    });

    it.each([
      "cat notes.txt",
      "cat /workspace/notes.txt",
      "cat /etc/hostname",
      "cat /workspace/*.txt",
      "cat /workspace/note?.txt",
    ])("still allows %s", async (line) => {
      expect((await (await sandbox()).inspectCommand(sh(line))).refusal).toBeUndefined();
    });

    it("follows a configured containerWorkspaceRoot", async () => {
      const docker = await sandbox({ containerWorkspaceRoot: "/src" });
      expect((await docker.inspectCommand(sh("cat /src/secrets/key"))).refusal).toBe(REFUSAL);
      expect((await docker.inspectCommand(sh("cat /src/notes.txt"))).refusal).toBeUndefined();
      expect((await docker.inspectCommand(sh("cat /src/secret*/key"))).refusal).toBe(REFUSAL);
    });

    it("refuses the run itself before any container starts", async () => {
      await expect((await sandbox()).run(sh("cat /workspace/secrets/key"))).rejects.toThrow(
        REFUSAL,
      );
    });
  },
);
