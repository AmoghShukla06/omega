import { describe, expect, it, vi } from "vitest";
import {
  parseWslDistributionList,
  parseWorkspaceRuntimeValue,
  resolveWorkspaceRuntimeValue,
  windowsPathToWsl,
  workspaceRuntimeCommand,
  workspaceRuntimeDisplayValue,
  workspaceRuntimeMetadata,
} from "./workspace-runtime.js";

describe("workspace runtime selection", () => {
  it("parses native and WSL values", () => {
    expect(parseWorkspaceRuntimeValue("native")).toEqual({ kind: "native" });
    expect(parseWorkspaceRuntimeValue("wsl:Ubuntu")).toEqual({ kind: "wsl", distro: "Ubuntu" });
    expect(() => parseWorkspaceRuntimeValue("wsl:")).toThrow("native or wsl:<distribution>");
  });

  it("normalizes the output of wsl.exe -l -q", () => {
    expect(parseWslDistributionList("Ubuntu\r\nDebian\nUbuntu\0")).toEqual(["Ubuntu", "Debian"]);
  });

  it("validates the selected distribution case-insensitively", async () => {
    const list = vi.fn(async () => ["Ubuntu 24.04", "Debian"]);
    await expect(
      resolveWorkspaceRuntimeValue("wsl:ubuntu 24.04", {
        platform: "win32",
        listDistributions: list,
      }),
    ).resolves.toEqual({ kind: "wsl", distro: "Ubuntu 24.04" });
    await expect(
      resolveWorkspaceRuntimeValue("wsl:Fedora", {
        platform: "win32",
        listDistributions: list,
      }),
    ).rejects.toThrow("Available distributions: Ubuntu 24.04, Debian");
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("rejects WSL on non-Windows hosts", async () => {
    await expect(
      resolveWorkspaceRuntimeValue("wsl:Ubuntu", { platform: "darwin" }),
    ).rejects.toThrow("only on Windows");
  });

  it("wraps commands in the selected distro and converts the working directory", () => {
    expect(windowsPathToWsl("C:\\Users\\me\\repo")).toBe("/mnt/c/Users/me/repo");
    expect(
      workspaceRuntimeCommand(
        { command: "git", args: ["status"], cwd: "." },
        { kind: "wsl", distro: "Ubuntu" },
        "C:\\Users\\me\\repo",
        "win32",
      ),
    ).toEqual({
      command: "wsl.exe",
      args: ["--distribution", "Ubuntu", "--cd", "/mnt/c/Users/me/repo", "--", "git", "status"],
      cwd: "C:\\Users\\me\\repo",
    });
  });

  it("makes the saved value stable and user-readable", () => {
    const runtime = { kind: "wsl", distro: "Debian" } as const;
    expect(workspaceRuntimeMetadata(runtime)).toEqual({
      protocol: "omega-chat-workspace-runtime/v1",
      kind: "wsl",
      distro: "Debian",
    });
    expect(workspaceRuntimeDisplayValue(runtime)).toBe("wsl:Debian");
  });
});
