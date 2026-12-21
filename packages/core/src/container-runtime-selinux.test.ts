import { describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: ((file: unknown, ...rest: unknown[]) =>
      file === "/sys/fs/selinux/enforce"
        ? "1\n"
        : (actual.readFileSync as (...args: unknown[]) => unknown)(
            file,
            ...rest,
          )) as typeof actual.readFileSync,
  };
});

const { containerBindRelabelOption, containerVolumeMount } = await import("./container-runtime.js");

describe("Podman workspace mounts on an SELinux-enforcing host", () => {
  it("uses the shared relabel, so every command and service container can use the workspace at once", () => {
    expect(containerVolumeMount("/repo", "/workspace", "podman")).toBe("/repo:/workspace:z");
    expect(containerBindRelabelOption("podman")).toBe("relabel=shared");
  });

  it("leaves Docker mounts unlabelled", () => {
    expect(containerVolumeMount("/repo", "/workspace", "docker")).toBe("/repo:/workspace");
    expect(containerBindRelabelOption("docker")).toBeUndefined();
  });
});
