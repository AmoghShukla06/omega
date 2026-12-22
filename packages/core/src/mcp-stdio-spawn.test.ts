import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import {
  mcpStdioSpawnPlan,
  resolveWindowsCommand,
  terminateMcpStdioChild,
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

  it("runs a .cmd shim under Program Files through cmd.exe with the path and each argument quoted", () => {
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
        "/e:on",
        "/v:off",
        "/s",
        "/c",
        '""C:\\Program Files\\nodejs\\npx.CMD" "-y" "@scope/server" "D:\\My Projects\\notes" "https://x.example/?a=1&b=2""',
      ],
      windowsVerbatimArguments: true,
    });
    // No caret anywhere: cmd.exe would still split a caret-escaped `Program^ Files` at the space.
    expect(plan.args.join(" ")).not.toContain("^");
  });

  it("keeps quotes balanced, so a batch file's second parse never sees a metacharacter outside quotes", () => {
    const host = windowsHost(["C:\\Program Files\\nodejs\\npx.cmd"]);
    const line = (arg: string) => mcpStdioSpawnPlan("npx", [arg], host).args.at(-1);
    // A quote is doubled (never \" plus carets): `"&calc.exe` stays one literal argument.
    expect(line('a"&calc.exe')).toBe('""C:\\Program Files\\nodejs\\npx.CMD" "a""&calc.exe""');
    // Backslashes double only before a quote or the closing quote.
    expect(line('C:\\dir\\"x')).toBe('""C:\\Program Files\\nodejs\\npx.CMD" "C:\\dir\\\\""x""');
    expect(line("C:\\dir\\")).toBe('""C:\\Program Files\\nodejs\\npx.CMD" "C:\\dir\\\\""');
    expect(line("")).toBe('""C:\\Program Files\\nodejs\\npx.CMD" """');
    for (const arg of ['a"&calc.exe', 'x" | whoami & "', "^&|<>()!,;="]) {
      const quotes = (line(arg)!.match(/"/g) ?? []).length;
      expect(quotes % 2).toBe(0);
    }
  });

  it("neutralises %VAR% expansion in the shim path and in arguments", () => {
    const host = windowsHost(["C:\\Tools 100%\\npx.cmd"]);
    const plan = mcpStdioSpawnPlan("C:\\Tools 100%\\npx.cmd", ["%PATH%", "50%"], host);
    expect(plan.args.at(-1)).toBe(
      '""C:\\Tools 100%%cd:~,%\\npx.cmd" "%%cd:~,%PATH%%cd:~,%" "50%%cd:~,%""',
    );
  });

  it("refuses a CR or LF in an argument run through cmd.exe, since cmd.exe cannot escape it", () => {
    const host = windowsHost(["C:\\Program Files\\nodejs\\npx.cmd"]);
    expect(() => mcpStdioSpawnPlan("npx", ["-y", "pkg\r\ncalc.exe"], host)).toThrow(/line breaks/);
    expect(() => mcpStdioSpawnPlan("npx", ["a\nb"], host)).toThrow(/line breaks/);
    // A direct .exe spawn has no cmd.exe parse, so its arguments pass unchanged.
    const exe = windowsHost(["C:\\Program Files\\nodejs\\node.exe"]);
    expect(mcpStdioSpawnPlan("node", ["a\nb"], exe).args).toEqual(["a\nb"]);
  });

  it("finds a quoted shim name, since cmd.exe ignores quotes in command names", () => {
    const host = windowsHost(["C:\\Program Files\\nodejs\\npx.cmd"]);
    expect(mcpStdioSpawnPlan('"npx"', ["-y"], host).args.at(-1)).toBe(
      '""C:\\Program Files\\nodejs\\npx.CMD" "-y""',
    );
  });

  it("finds a relative command path in the server's working directory, where it runs", () => {
    const host = { ...windowsHost(["D:\\repo\\tools\\server.cmd"]), cwd: "D:\\repo" };
    const plan = mcpStdioSpawnPlan(".\\tools\\server", ["--stdio"], host);
    expect(plan.command).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(plan.args.at(-1)).toBe('""D:\\repo\\tools\\server.CMD" "--stdio""');
  });

  it("reads a shim name with trailing dots and spaces as Windows does, and still runs it through cmd.exe", () => {
    const host: McpStdioSpawnHost = {
      platform: "win32",
      env: { PATHEXT: ".CMD" },
      isFile: (candidate) => candidate === "C:\\tools\\npx.cmd. \t",
    };
    expect(mcpStdioSpawnPlan("C:\\tools\\npx.cmd. \t", ["-y"], host).command).toBe("cmd.exe");
  });

  it("decides a long run of dots and whitespace in the command in linear time", () => {
    // `/[.\s]+$/` restarted its scan at every one of these: quadratic, tens of seconds on a run this long.
    const command = `C:\\tools\\a${". \t".repeat(100_000)}b.exe`;
    const host: McpStdioSpawnHost = {
      platform: "win32",
      env: { PATHEXT: ".CMD" },
      isFile: (candidate) => candidate === command,
    };
    const started = performance.now();
    expect(mcpStdioSpawnPlan(command, [], host)).toEqual({ command, args: [] });
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe.skipIf(process.platform === "win32")("terminateMcpStdioChild", () => {
  it.each([
    ["kills a server that ignores SIGTERM and the end of its input", "", [null, "SIGKILL"]],
    [
      "lets a server that ignores SIGTERM save when its input ends",
      'process.stdin.resume().on("end", () => setTimeout(() => process.exit(7), 200));',
      [7, null],
    ],
    [
      "lets a server take 2.5 seconds to save after SIGTERM",
      'process.on("SIGTERM", () => setTimeout(() => process.exit(7), 2_500));',
      [7, null],
    ],
  ])("%s", { timeout: 30_000 }, async (_name, saves, exit) => {
    const script = `process.on("SIGTERM", () => {}); setInterval(() => {}, 60_000); ${saves} console.log("up");`;
    const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "ignore"] });
    await once(child.stdout, "data");
    terminateMcpStdioChild(child);
    expect(await once(child, "exit")).toEqual(exit);
  });
});
