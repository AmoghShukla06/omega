import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  planTerminalExecCommand,
  resolveShell,
  resolveShellForTarget,
  shellExecutableForSandbox,
  shellResolutionDescription,
  ShellResolutionError,
  terminalExecSpawnArgv,
} from "./index.js";

describe("resolveShell", () => {
  const installed =
    (...executables: string[]) =>
    (executable: string): boolean =>
      executables.includes(executable);

  it("prefers OMEGA_SHELL over SHELL and preserves the selected executable", () => {
    const shell = resolveShell({
      env: { OMEGA_SHELL: "/opt/bin/zsh", SHELL: "/bin/bash" },
      hasExecutable: installed("/opt/bin/zsh", "/bin/bash"),
    });

    expect(shell).toEqual({ name: "zsh", executable: "/opt/bin/zsh", source: "OMEGA_SHELL" });
    expect(shellResolutionDescription(shell)).toBe("zsh (/opt/bin/zsh, from OMEGA_SHELL)");
    expect(
      terminalExecSpawnArgv(
        planTerminalExecCommand("echo selected && true", [], "darwin"),
        shell.executable,
      ),
    ).toEqual(["/opt/bin/zsh", "-lc", "echo selected && true"]);
  });

  it.each(["/bin/zsh", "/usr/local/bin/bash", "/usr/bin/fish", ""])(
    "uses bash when no Omega override is set, whatever the login shell is (SHELL=%s)",
    (loginShell) => {
      expect(resolveShell({ env: { SHELL: loginShell }, hasExecutable: () => true })).toEqual({
        name: "bash",
        executable: "bash",
        source: "default",
      });
    },
  );

  it("rejects an explicit unsupported override with a migration path", () => {
    expect(() =>
      resolveShell({ env: { OMEGA_SHELL: "/usr/bin/fish" }, hasExecutable: installed("bash") }),
    ).toThrow('Unsupported shell "/usr/bin/fish" from OMEGA_SHELL. Omega supports bash and zsh');
  });

  it("keeps non-local shell resolution independent of the host executable", () => {
    const shell = resolveShellForTarget(
      {
        env: { SHELL: "/usr/bin/zsh" },
        hasExecutable: () => false,
      },
      "sandbox",
    );
    expect(shell).toEqual({ name: "bash", executable: "bash", source: "default" });
    expect(shellExecutableForSandbox(shell, "sandbox")).toBe("bash");
  });

  it("keeps an explicit Omega shell portable across sandbox targets", () => {
    const shell = resolveShellForTarget(
      {
        env: { OMEGA_SHELL: "/opt/bin/zsh", SHELL: "/bin/bash" },
        hasExecutable: () => false,
      },
      "sandbox",
    );
    expect(shellExecutableForSandbox(shell, "sandbox")).toBe("zsh");
  });

  it("does not treat an executable directory as a shell", () => {
    const root = mkdtempSync(join(tmpdir(), "omega-shell-resolution-"));
    const directory = join(root, "bash");
    mkdirSync(directory);
    try {
      expect(() => resolveShell({ env: { OMEGA_SHELL: directory, PATH: "" } })).toThrow(
        `Shell ${JSON.stringify(directory)} from OMEGA_SHELL was not found or is not executable`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports a supported but missing shell as an actionable error", () => {
    try {
      resolveShell({ env: { OMEGA_SHELL: "/usr/bin/zsh" }, hasExecutable: installed("bash") });
      throw new Error("expected shell resolution to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(ShellResolutionError);
      expect((error as ShellResolutionError).code).toBe("missing");
      expect((error as Error).message).toContain(
        'Shell "/usr/bin/zsh" from OMEGA_SHELL was not found or is not executable',
      );
      expect((error as Error).message).toContain("Install zsh");
    }
  });

  it("says how to go on when bash is not installed", () => {
    expect(() =>
      resolveShell({ env: { SHELL: "/bin/zsh" }, hasExecutable: installed("/bin/zsh") }),
    ).toThrow(
      "Omega runs command lines with bash, and bash was not found. Install bash, or set OMEGA_SHELL to another bash or zsh, such as OMEGA_SHELL=/bin/zsh.",
    );
  });
});
