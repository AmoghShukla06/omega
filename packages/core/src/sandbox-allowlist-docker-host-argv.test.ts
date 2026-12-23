import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DockerSandbox, LocalSandbox } from "./sandbox.js";

const scratch: string[] = [];
const assignmentRefusal = "Sandbox command is not in commandAllowlist: the line sets a variable that runs code or changes which program or startup file runs (LD_*, BASH_ENV, ENV, PS4, HOME, ZDOTDIR, PATH…). Add the exact canonical line to trustedCommandLines to allow a deliberately nested command.";
const containerCommand = { command: "sh", args: ["-c", "HOME=/tmp true"] };

async function newRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-allowlist-docker-host-argv-"));
  scratch.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("Docker host CLI argv and command allowlisting", () => {
  it.skipIf(process.platform === "win32").each(["source", "executed verifier"])(
    "passes container env and command arguments to the %s Docker CLI runner",
    async (mode) => {
      const docker = path.join(await newRoot(), "docker");
      // Spawn a stand-in CLI so the real LocalSandbox guard runs, without needing a Docker daemon.
      await writeFile(docker, `#!/bin/sh
case "$1:$2" in
  info:*|image:inspect) printf '[]\\n' ;;
  create:*) printf '%s\\n' "$@"; exit 17 ;;
  container:inspect) printf 'No such container\\n' >&2; exit 1 ;;
  container:ls) exit 0 ;;
  *) exit 99 ;;
esac
`, { mode: 0o755 });
      const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root: await newRoot(), dockerExecutable: docker });
      const attempt = mode === "executed verifier" ? await sandbox.beginExecutedVerificationAttempt() : undefined;
      try {
        const result = await (attempt?.sandbox ?? sandbox).run(containerCommand);
        expect(result).toMatchObject({ exitCode: 17, timedOut: false });
        expect(result.stdout).toContain("\n--env\nHOME=/tmp\n");
        expect(result.stdout).toMatch(/\nunused:test\nsh\n-c\nHOME=\/tmp true\n$/);
      } finally {
        await attempt?.dispose();
      }
    }
  );

  it.each([
    { command: "/usr/bin/docker", args: ["create", "--env", "HOME=/tmp", "unused:test"] },
    { command: "/usr/bin/rbash", args: containerCommand.args }
  ])("still refuses a caller's allowlisted $command with an assignment in argv", async (command) => {
    const sandbox = new LocalSandbox({ mode: "local", root: await newRoot(), commandAllowlist: [command.command] });
    expect((await sandbox.inspectCommand(command)).refusal).toBe(assignmentRefusal);
  });

  it.skipIf(process.platform === "win32")("still checks the container command against its own allowlist", async () => {
    const sandbox = new DockerSandbox({
      mode: "docker", image: "unused:test", root: await newRoot(), dockerExecutable: "/usr/bin/docker", commandAllowlist: ["sh"]
    });
    expect((await sandbox.inspectCommand(containerCommand)).refusal).toBe(assignmentRefusal);
  });
});
