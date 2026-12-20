import { describe, expect, it } from "vitest";
import {
  mcpStdioSpawnPlan,
  resolveWindowsCommand,
  type McpStdioSpawnHost,
} from "./mcp-stdio-spawn.js";

function windowsHost(files: readonly string[]): McpStdioSpawnHost {
  return {
    platform: "win32",
    env: {
      Path: "C:\\Program Files\\nodejs;C:\\Windows\\System32",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
    },
    isFile: (candidate) => files.some((file) => file.toLowerCase() === candidate.toLowerCase()),
  };
}

describe("mcpStdioSpawnPlan", () => {
  it("spawns directly off Windows, with arguments unchanged", () => {
    const host: McpStdioSpawnHost = { platform: "linux", env: {}, isFile: () => false };
    expect(mcpStdioSpawnPlan("npx", ["-y", "a b&c"], host)).toEqual({
      command: "npx",
      args: ["-y", "a b&c"],
    });
  });

  it("spawns a Windows .exe directly even when its path has spaces", () => {
    const host = windowsHost(["C:\\Program Files\\nodejs\\node.exe"]);
    expect(
      mcpStdioSpawnPlan(
        "C:\\Program Files\\nodejs\\node.exe",
        ["server.js", "D:\\My Projects"],
        host,
      ),
    ).toEqual({
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: ["server.js", "D:\\My Projects"],
    });
    expect(resolveWindowsCommand("node", host)).toBe("C:\\Program Files\\nodejs\\node.EXE");
  });

  it("runs a .cmd shim through cmd.exe with a quoted path and literal spaces and &", () => {
    const host = windowsHost(["C:\\Program Files\\nodejs\\npx.cmd"]);
    const plan = mcpStdioSpawnPlan(
      "npx",
      ["-y", "@scope/server", "D:\\My Projects\\notes", "https://x.example/?a=1&b=2"],
      host,
    );
    expect(plan).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: [
        "/d",
        "/s",
        "/c",
        '"C:\\Program^ Files\\nodejs\\npx.CMD ^"-y^" ^"@scope/server^" ^"D:\\My^ Projects\\notes^" ^"https://x.example/^?a=1^&b=2^""',
      ],
      windowsVerbatimArguments: true,
    });
  });
});
