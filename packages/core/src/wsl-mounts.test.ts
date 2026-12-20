import { describe, expect, it, vi } from "vitest";
import type { Sandbox } from "./types.js";
import {
  inspectWslSearch,
  parseWslMountInfo,
  readFileBytesWithCancellation,
  takeWslWorkspaceNotice,
  WSL_WORKSPACE_NOTICE,
} from "./wsl-mounts.js";

const mountInfo = [
  "24 21 0:22 / / rw,relatime - ext4 /dev/sda rw",
  "25 24 0:45 / /mnt/c rw,relatime - 9p C: rw,aname=drvfs;path=C:\\;uid=1000",
  "26 24 0:46 / /mnt/d rw,relatime - 9p D: rw,aname=drvfs;path=D:\\;uid=1000",
].join("\n");

function sandbox(readFileBytes: Sandbox["readFileBytes"]): Sandbox {
  return {
    mode: "local",
    root: "/home/user/project",
    run: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
    readFile: async () => "",
    writeFile: async () => undefined,
    listFiles: async () => [],
    readFileBytes,
  };
}

describe("WSL Windows-mount safeguards", () => {
  it("recognizes drvfs/9p drive mounts and skips them outside the workspace", () => {
    expect(parseWslMountInfo(mountInfo)).toEqual(["/mnt/c", "/mnt/d"]);
    const status = inspectWslSearch({
      env: { WSL_DISTRO_NAME: "Ubuntu" },
      workspaceRoot: "/home/user/project",
      searchPath: "/",
      mountInfo,
    });
    expect(status.skippedMounts).toEqual(["/mnt/c", "/mnt/d"]);
    expect(status.workspaceMount).toBeUndefined();
  });

  it("does not skip recursive searches when the workspace is on the Windows mount", () => {
    const status = inspectWslSearch({
      env: { WSL_INTEROP: "/run/WSL/123_interop" },
      workspaceRoot: "/mnt/c/src/repo",
      searchPath: ".",
      mountInfo,
    });
    expect(status.workspaceMount).toBe("/mnt/c");
    expect(status.searchMount).toBe("/mnt/c");
    expect(status.skippedMounts).toEqual([]);
  });

  it("makes the workspace warning available once per sandbox", () => {
    const instance = sandbox(async () => new Uint8Array());
    const status = inspectWslSearch({
      env: { WSL_DISTRO_NAME: "Ubuntu" },
      workspaceRoot: "/mnt/c/src/repo",
      searchPath: ".",
      mountInfo,
    });
    expect(takeWslWorkspaceNotice(instance, status)).toBe(WSL_WORKSPACE_NOTICE);
    expect(takeWslWorkspaceNotice(instance, status)).toBeUndefined();
  });

  it("returns promptly with the abort reason when a mounted read never resolves", async () => {
    const controller = new AbortController();
    const pending = vi.fn(() => new Promise<Uint8Array>(() => undefined));
    const operation = readFileBytesWithCancellation(
      sandbox(pending),
      "slow.txt",
      10,
      controller.signal,
    );
    controller.abort();
    await expect(operation).rejects.toMatchObject({ name: "AbortError" });
    expect(pending).toHaveBeenCalledWith("slow.txt", 10);
  });
});
