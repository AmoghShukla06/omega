import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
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

  it("selects a grant only for the directly resolved executable and exposes no secret values", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-program-grant-inspect-"));
    roots.push(root);
    const sandbox = new LocalSandbox({
      mode: "local",
      root,
      programCapabilityGrants: [
        {
          program: path.basename(process.execPath),
          credentialPaths: [path.join(process.env.HOME ?? "/home/unknown", ".config", "gh")],
          socketPaths: ["/var/run/docker.sock"],
          envVars: ["OMEGA_TEST_PROGRAM_TOKEN"],
        },
      ],
    });
    const direct = await sandbox.inspectCommand({ command: process.execPath, args: ["-e", ""] });
    expect(direct.capabilityGrant).toMatchObject({
      program: path.basename(process.execPath),
      credentialPaths: [path.join(process.env.HOME ?? "/home/unknown", ".config", "gh")],
      socketPaths: ["/var/run/docker.sock"],
    });
    const wrapped = await sandbox.inspectCommand({
      command: "sh",
      args: ["-c", `${process.execPath} -e ''`],
    });
    expect(wrapped.capabilityGrant).toBeUndefined();
  });
});
