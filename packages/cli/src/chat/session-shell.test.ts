import { describe, expect, it } from "vitest";
import type { Sandbox, SandboxCommandResult, SandboxRunCommand } from "@omega/core";
import { createChatShellSession } from "./session-shell.js";

function fakeSandbox(commands: SandboxRunCommand[]): Sandbox {
  return {
    run: async (command) => {
      commands.push(command);
      const line = command.args?.[1] as string;
      const marker = /(__OMEGA_SESSION_[a-z0-9]+)_BEGIN/u.exec(line)?.[1] ?? "__OMEGA_SESSION_TEST";
      const afterCd =
        command.cwd === "sub" || line.includes("cd sub") ? "/workspace/sub" : "/workspace";
      const env = line.includes("cd sub") ? 'declare -x FOO="bar"\n' : "";
      const result: SandboxCommandResult = {
        exitCode: 0,
        stdout: `${marker}_BEGIN\n${afterCd}\n${env}${marker}_END\n`,
        stderr: "",
        timedOut: false,
      };
      return result;
    },
  } as Sandbox;
}

describe("chat shell session", () => {
  it("carries cwd and exported variables between model and operator calls", async () => {
    const commands: SandboxRunCommand[] = [];
    const shell = createChatShellSession({ loginShell: false });
    const sandbox = fakeSandbox(commands);

    const first = await shell.run("cd sub && export FOO=bar && printf x", sandbox);
    const second = await shell.run('printf \'%s %s\' "$FOO" "$PWD"', sandbox);

    expect(first.session?.cwd).toBe("sub");
    expect(second.session?.cwd).toBe("sub");
    expect(commands.at(-1)?.cwd).toBe("sub");
    expect(commands.at(-1)?.env).toMatchObject({ FOO: "bar" });
    shell.close();
  });
});
