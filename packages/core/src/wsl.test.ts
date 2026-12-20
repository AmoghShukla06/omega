import { describe, expect, it } from "vitest";
import { parseWslUncPath, routeWslProcess, toWslPath, wslWorkspaceForPath } from "./wsl.js";

describe("Windows/WSL process routing", () => {
  const unc = "\\\\wsl.localhost\\Ubuntu-22.04\\home\\me\\project";

  it("parses both WSL UNC spellings and normalizes separators", () => {
    expect(parseWslUncPath(unc)).toEqual({ distro: "Ubuntu-22.04", linuxPath: "/home/me/project" });
    expect(parseWslUncPath("\\\\wsl$\\Ubuntu-22.04")).toEqual({
      distro: "Ubuntu-22.04",
      linuxPath: "/",
    });
  });

  it("routes a command through the workspace distribution", () => {
    const workspace = wslWorkspaceForPath(unc, "win32");
    expect(workspace).toEqual({
      distro: "Ubuntu-22.04",
      windowsRoot: unc,
      linuxRoot: "/home/me/project",
    });
    expect(toWslPath("C:\\Users\\me\\file.txt", workspace!)).toBe("/mnt/c/Users/me/file.txt");
    expect(
      routeWslProcess(
        "git",
        ["-C", unc, "status", "--", "C:\\Users\\me\\file.txt"],
        unc,
        {
          PATH: "C:\\Windows\\System32",
          GIT_TERMINAL_PROMPT: "0",
        },
        { platform: "win32", hostCwd: "C:\\Windows" },
      ),
    ).toEqual({
      command: "wsl.exe",
      args: [
        "-d",
        "Ubuntu-22.04",
        "--cd",
        "/home/me/project",
        "--exec",
        "git",
        "-C",
        "/home/me/project",
        "status",
        "--",
        "/mnt/c/Users/me/file.txt",
      ],
      cwd: "C:\\Windows",
      env: { PATH: "C:\\Windows\\System32", GIT_TERMINAL_PROMPT: "0" },
    });
  });

  it("does not route non-WSL or non-Windows workspaces", () => {
    expect(wslWorkspaceForPath(unc, "linux")).toBeUndefined();
    expect(
      routeWslProcess(
        "git",
        ["status"],
        "C:\\repo",
        { PATH: "x" },
        { platform: "win32", hostCwd: "C:\\Windows" },
      ),
    ).toBeUndefined();
  });
});
