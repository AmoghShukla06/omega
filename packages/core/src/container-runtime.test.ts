import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

  it.skipIf(process.platform === "win32").each(["docker", "podman"] as const)(
    "takes no %s from the workspace, a link into it or a relative PATH entry",
    (runtime) => {
      const outer = mkdtempSync(path.join(tmpdir(), "omega-runtime-trust-"));
      dirs.push(outer);
      const root = path.join(outer, "workspace");
      const [inside, linked, trusted] = [
        path.join(root, "bin"),
        path.join(outer, "links"),
        path.join(outer, "bin"),
      ];
      for (const dir of [inside, linked, trusted]) mkdirSync(dir, { recursive: true });
      for (const dir of [inside, trusted])
        writeFileSync(path.join(dir, runtime), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      symlinkSync(path.join(inside, runtime), path.join(linked, runtime));
      const find = (...entries: string[]) =>
        resolveDefaultContainerRuntimeExecutable(
          { PATH: entries.join(path.delimiter), OMEGA_CONTAINER_RUNTIME: runtime },
          { root },
        ).path;
      const relative = path.relative(process.cwd(), trusted);
      for (const refused of [inside, linked, relative, ""])
        expect(() => find(refused || path.delimiter)).toThrow(`trusted ${runtime} executable`);
      expect(find(inside, linked, relative, trusted)).toBe(path.join(trusted, runtime));
      // Auto does not settle for the other runtime inside the workspace either.
      expect(() => resolveDefaultContainerRuntimeExecutable({ PATH: inside }, { root })).toThrow(
        "Docker or Podman",
      );
    },
  );

  it("keeps rootless Podman workspace files owned by the host user", () => {
    expect(podmanUserModeFromInfo("true\n")).toBe("rootless");
    expect(containerRuntimeUserArgs("podman", "rootless", 1000, 1000, undefined)).toEqual([
      "--userns=keep-id",
    ]);
    expect(containerVolumeMount("/repo", "/workspace", "podman")).toMatch(
      /^\/repo:\/workspace(?::z)?$/u,
    );
  });
});
