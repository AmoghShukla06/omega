import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DockerSandbox } from "./index.js";

// No Docker daemon is needed: every refusal here happens before a container is started, and the
// "docker" executable is node itself, which is never asked to run a container.
describe("DockerSandbox commandDenylist", () => {
  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  async function sandbox(commandDenylist: readonly string[] = ["rm", "curl"]): Promise<DockerSandbox> {
    const root = await mkdtemp(path.join(tmpdir(), "omega-docker-denylist-"));
    roots.push(root);
    return new DockerSandbox({
      mode: "docker",
      image: "unused:test",
      root,
      dockerExecutable: process.execPath,
      commandDenylist
    });
  }

  it("refuses a denied program that a shell line runs", async () => {
    const docker = await sandbox();
    await expect(docker.run({ command: "sh", args: ["-c", "rm -rf notes"] }))
      .rejects.toThrow("Sandbox command is denied by policy: rm");
    await expect(docker.run({ command: "bash", args: ["-lc", "echo ok && curl https://example.com"] }))
      .rejects.toThrow("Sandbox command is denied by policy: curl");
  });

  it("refuses a denied program behind a wrapper such as env", async () => {
    const docker = await sandbox();
    await expect(docker.run({ command: "env", args: ["rm", "notes"] }))
      .rejects.toThrow("Sandbox command is denied by policy: rm");
  });

  it("a * in a rule covers a folder name that holds a line break", async () => {
    const docker = await sandbox(["/opt/*/tool"]);
    for (const lineBreak of ["\n", "\r", "\u2028", "\u2029"]) {
      await expect(docker.run({ command: `/opt/a${lineBreak}b/tool` }), JSON.stringify(lineBreak)).rejects.toThrow("Sandbox command is denied by policy");
    }
  });

  it("still refuses the denied program itself", async () => {
    const docker = await sandbox();
    await expect(docker.run({ command: "rm", args: ["notes"] }))
      .rejects.toThrow("Sandbox command is denied by policy: rm");
  });
});

// Red-team finding F2: DockerSandbox accepted antiLeak.forbiddenPaths and commandApproval but
// only enforced them in LocalSandbox, so `bash -c 'cat .env'` printed the secret in Docker.
describe("DockerSandbox antiLeak and commandApproval on shell lines", () => {
  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  async function sandbox(extra: Record<string, unknown>): Promise<DockerSandbox> {
    const root = await mkdtemp(path.join(tmpdir(), "omega-docker-antileak-"));
    roots.push(root);
    await writeFile(path.join(root, ".env"), "SECRET=1\n");
    return new DockerSandbox({
      mode: "docker",
      image: "unused:test",
      root,
      dockerExecutable: process.execPath,
      ...extra
    } as ConstructorParameters<typeof DockerSandbox>[0]);
  }

  it("refuses a shell line that names a forbidden path", async () => {
    const docker = await sandbox({ antiLeak: { forbiddenPaths: [".env"] } });
    for (const line of ["cat .env", "cat ./.e\"\"nv", "cp .env x && cat x"]) {
      await expect(docker.run({ command: "bash", args: ["-c", line] }), line)
        .rejects.toThrow("protected path");
    }
  });

  it("refuses a line that commandApproval denies", async () => {
    const docker = await sandbox({ commandApproval: {} });
    await expect(docker.run({ command: "bash", args: ["-c", "sudo rm -rf /"] }))
      .rejects.toThrow(/command-approval/);
  });
});
