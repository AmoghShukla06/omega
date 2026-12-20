import { describe, expect, it } from "vitest";
import type { SandboxNetworkNoneHostInput } from "@omega/core";
import {
  checkFirstRunPrerequisites,
  formatFirstRunPrerequisites,
} from "./first-run-prerequisites.js";

const localSandbox: SandboxNetworkNoneHostInput = {
  platform: "linux",
  probeNamespace: () => ({
    ok: true,
    executable: "/usr/bin/unshare",
    args: ["--user", "--map-current-user", "--net", "--"],
  }),
  probeDocker: () => {
    throw new Error("Docker must not be checked when user namespaces work");
  },
};

const refusedSandbox: SandboxNetworkNoneHostInput = {
  platform: "linux",
  probeNamespace: () => ({ ok: false, reason: "unshare: Operation not permitted" }),
  probeDocker: () => ({ usable: false, reason: "no docker executable on PATH" }),
};

describe("first-run prerequisite preflight", () => {
  it("checks source, Python, and the local sandbox before declaring the machine ready", () => {
    const result = checkFirstRunPrerequisites({
      source: true,
      python: true,
      nodeVersion: "22.18.0",
      platform: "linux",
      sandboxNetworkHost: localSandbox,
      runCommand: (command) =>
        command === "pnpm"
          ? { status: 0, stdout: "10.12.1\n", stderr: "" }
          : { status: 0, stdout: "3.12.4\n", stderr: "" },
    });

    expect(result.ok).toBe(true);
    expect(result.checks.map((check) => check.status)).toEqual([
      "ready",
      "ready",
      "ready",
      "ready",
    ]);
    expect(result.checks[1]?.detail).toBe("pnpm 10.12.1");
    expect(result.checks[2]?.detail).toBe("Python 3.12.4 with venv and pip");
  });

  it("names an actionable fix for each missing prerequisite", () => {
    const result = checkFirstRunPrerequisites({
      source: true,
      python: true,
      nodeVersion: "20.18.0",
      platform: "linux",
      sandboxNetworkHost: refusedSandbox,
      runCommand: () => ({ status: 1, stdout: "", stderr: "not found" }),
    });

    expect(result.ok).toBe(false);
    expect(result.checks.map((check) => check.status)).toEqual([
      "blocked",
      "blocked",
      "blocked",
      "blocked",
    ]);
    expect(result.checks[0]?.fix).toContain("Node.js 22.18.0");
    expect(result.checks[1]?.fix).toContain("corepack enable");
    expect(result.checks[2]?.fix).toContain("python3-venv python3-pip");
    expect(result.checks[3]?.fix).toMatch(/Docker|omega doctor sandbox/);
    expect(formatFirstRunPrerequisites(result)).toContain("Resolve the blocked prerequisites");
  });

  it("does not make optional source or Python checks block a release tarball", () => {
    const result = checkFirstRunPrerequisites({
      nodeVersion: "22.18.0",
      platform: "darwin",
      runCommand: () => ({ status: 1, stdout: "", stderr: "not called" }),
    });

    expect(result.ok).toBe(true);
    expect(result.checks.map((check) => check.status)).toEqual([
      "ready",
      "skipped",
      "skipped",
      "skipped",
    ]);
  });
});
