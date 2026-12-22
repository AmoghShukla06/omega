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

  it("uses a supported SHELL when no Omega override is set", () => {
    expect(
      resolveShell({
        env: { SHELL: "/usr/local/bin/bash" },
        hasExecutable: installed("/usr/local/bin/bash"),
      }),
    ).toEqual({
      name: "bash",
      executable: "/usr/local/bin/bash",
      source: "SHELL",
    });
  });

  it("falls back to bash for a login shell outside this POSIX slice", () => {
    expect(
      resolveShell({ env: { SHELL: "/usr/bin/fish" }, hasExecutable: installed("bash") }),
    ).toEqual({
      name: "bash",
      executable: "bash",
      source: "default",
    });
  });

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
    expect(shell).toEqual({ name: "zsh", executable: "/usr/bin/zsh", source: "SHELL" });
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
      resolveShell({ env: { SHELL: "/usr/bin/zsh" }, hasExecutable: installed("bash") });
      throw new Error("expected shell resolution to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(ShellResolutionError);
      expect((error as ShellResolutionError).code).toBe("missing");
      expect((error as Error).message).toContain(
        'Shell "/usr/bin/zsh" from SHELL was not found or is not executable',
      );
      expect((error as Error).message).toContain("Install zsh");
    }
  });
});
