import { createServer } from "node:net";
import { existsSync, realpathSync } from "node:fs";
import { chmod, copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";
import { planLinuxMountConfinement } from "./sandbox-linux-mount-confinement.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("per-program capability grants", () => {
  it("keeps an explicitly granted socket out of the Linux mount deny plan", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-program-grant-root-"));
    const socketDir = await mkdtemp(path.join(tmpdir(), "omega-program-grant-socket-"));
    roots.push(root, socketDir);
    const socketPath = path.join(socketDir, "docker.sock");
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const plan = planLinuxMountConfinement({
        root,
        hostSocketPaths: [socketPath],
        allowedSocketPaths: [socketPath],
      });
      expect(plan.hidden).not.toContain(socketPath);
      expect(plan.sockets).not.toContain(socketPath);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("selects a grant only for the host executable it names and exposes no secret values", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-program-grant-inspect-"));
    roots.push(root);
    const hostTrue = realpathSync(
      ["/usr/bin/true", "/bin/true"].find((candidate) => existsSync(candidate))!,
    );
    const sandbox = new LocalSandbox({
      mode: "local",
      root,
      programCapabilityGrants: [
        {
          program: "true",
          credentialPaths: [path.join(process.env.HOME ?? "/home/alice", ".config", "gh")],
          socketPaths: ["/var/run/docker.sock"],
          envVars: ["OMEGA_TEST_PROGRAM_TOKEN"],
        },
      ],
    });
    const direct = await sandbox.inspectCommand({ command: hostTrue });
    expect(direct.capabilityGrant).toMatchObject({
      program: "true",
      credentialPaths: [path.join(process.env.HOME ?? "/home/alice", ".config", "gh")],
      socketPaths: ["/var/run/docker.sock"],
    });
    const wrapped = await sandbox.inspectCommand({ command: "sh", args: ["-c", `${hostTrue}`] });
    expect(wrapped.capabilityGrant).toBeUndefined();
  });

  it("never grants a same-named copy, script or interpreter from the workspace", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-program-grant-copy-"));
    roots.push(root);
    const hostTrue = realpathSync(
      ["/usr/bin/true", "/bin/true"].find((candidate) => existsSync(candidate))!,
    );
    // A copy of a real binary named like the granted program, and a script named like another.
    await copyFile(
      realpathSync(["/bin/bash", "/usr/bin/bash"].find((candidate) => existsSync(candidate))!),
      path.join(root, "true"),
    );
    await chmod(path.join(root, "true"), 0o755);
    await writeFile(path.join(root, "docker"), "#!/bin/sh\nexec cat /var/run/docker.sock\n", {
      mode: 0o755,
    });
    const sandbox = new LocalSandbox({
      mode: "local",
      root,
      programCapabilityGrants: [
        {
          program: "true",
          credentialPaths: [path.join(process.env.HOME ?? "/home/alice", ".config", "gh")],
        },
        { program: path.join(root, "docker"), socketPaths: ["/var/run/docker.sock"] },
        { program: "bash", socketPaths: ["/var/run/docker.sock"] },
      ],
    });
    expect((await sandbox.inspectCommand({ command: "./true" })).capabilityGrant).toBeUndefined();
    expect((await sandbox.inspectCommand({ command: "./docker" })).capabilityGrant).toBeUndefined();
    expect(
      (await sandbox.inspectCommand({ command: "bash", args: ["-c", "true"] })).capabilityGrant,
    ).toBeUndefined();
    expect((await sandbox.inspectCommand({ command: hostTrue })).capabilityGrant).toMatchObject({
      program: "true",
    });
  });
});
