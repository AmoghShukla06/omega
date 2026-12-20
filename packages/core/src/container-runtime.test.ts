import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  containerRuntimePreference,
  containerVolumeMount,
  resolveDefaultContainerRuntimeExecutable,
} from "./container-runtime.js";
import { containerRuntimeUserArgs, podmanUserModeFromInfo } from "./docker-daemon-user-mode.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("container runtime selection", () => {
  it("prefers Docker but falls back to Podman when Docker is unavailable", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-runtime-"));
    dirs.push(dir);
    const podman = path.join(dir, "podman");
    writeFileSync(podman, "#!/bin/sh\n");
    chmodSync(podman, 0o755);
    expect(resolveDefaultContainerRuntimeExecutable({ PATH: dir })).toMatchObject({
      path: podman,
      runtime: "podman",
    });
    expect(containerRuntimePreference({ OMEGA_CONTAINER_RUNTIME: "podman" })).toBe("podman");
    expect(() => containerRuntimePreference({ OMEGA_CONTAINER_RUNTIME: "kubernetes" })).toThrow(
      /OMEGA_CONTAINER_RUNTIME/u,
    );
  });

  it("keeps rootless Podman workspace files owned by the host user", () => {
    expect(podmanUserModeFromInfo("true\n")).toBe("rootless");
    expect(containerRuntimeUserArgs("podman", "rootless", 1000, 1000, undefined)).toEqual([
      "--userns=keep-id",
    ]);
    expect(containerVolumeMount("/repo", "/workspace", "podman")).toMatch(
      /^\/repo:\/workspace(?::Z)?$/u,
    );
  });
});
