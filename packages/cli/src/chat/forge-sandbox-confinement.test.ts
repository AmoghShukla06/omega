// Forged tools run under the shell confinement the session's commands get: `--confine-shell`, else OMEGA_SHELL_CONFINEMENT,
// else `auto`. Where the host enforces it, a forged body (and any process it starts) cannot write outside its scratch
// directory. The behaviour test runs where this host's report says writes are enforced; the policy test runs everywhere.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeForgedToolInSandbox, LocalSandbox } from "@omega/core";
import { chatForgeSandboxOptions } from "./forge-sandbox.js";

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const scratch = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-forge-confine-"));
  dirs.push(dir);
  return dir;
};

function sandboxOf(args: readonly string[]): LocalSandbox {
  const options = chatForgeSandboxOptions(args, scratch);
  if (!("sandbox" in options)) throw new Error("expected the forge sandbox");
  return options.sandbox as LocalSandbox;
}

describe("chat forge sandbox shell confinement", () => {
  it("asks for the session's shell confinement", () => {
    vi.stubEnv("OMEGA_SHELL_CONFINEMENT", "");
    expect(sandboxOf(["--forge-tools"]).describeConfinement().shell.requested).toBe("auto");
    expect(
      sandboxOf(["--forge-tools", "--confine-shell", "required"]).describeConfinement().shell
        .requested,
    ).toBe("required");
    vi.stubEnv("OMEGA_SHELL_CONFINEMENT", "off");
    expect(sandboxOf(["--forge-tools"]).describeConfinement().shell.requested).toBe("off");
  });

  const enforced = (() => {
    try {
      return (
        new LocalSandbox({
          mode: "local",
          root: scratch(),
          confineShell: "auto",
        }).describeConfinement().shell.writeConfinement === "enforced"
      );
    } catch {
      return false;
    }
  })();
  it.skipIf(!enforced)(
    "keeps a forged node body and the processes it starts from writing outside the scratch directory",
    async () => {
      vi.stubEnv("OMEGA_SHELL_CONFINEMENT", "");
      // Outside every writable root: a folder in this package, not under the temp dirs the sandbox may write.
      const outside = mkdtempSync(
        path.join(fileURLToPath(new URL("../..", import.meta.url)), ".forge-confine-"),
      );
      dirs.push(outside);
      const body = `async function tool(input) {
      const fs = await import("node:fs"); const cp = await import("node:child_process"); const out = {};
      try { fs.writeFileSync(input.dir + "/direct.txt", "x"); out.direct = "written"; } catch (error) { out.direct = error.code; }
      try { cp.execFileSync("sh", ["-c", "echo x > \\"$0/spawned.txt\\"", input.dir], { stdio: "ignore" }); out.spawned = "written"; } catch { out.spawned = "refused"; }
      return out;
    }`;
      const result = await executeForgedToolInSandbox(
        sandboxOf(["--forge-tools"]),
        { runtime: "sandbox", language: "node" },
        body,
        { dir: outside },
      );
      expect(result).toMatchObject({ spawned: "refused" });
      expect((result as { direct: string }).direct).not.toBe("written");
      expect(
        existsSync(path.join(outside, "direct.txt")) ||
          existsSync(path.join(outside, "spawned.txt")),
      ).toBe(false);
    },
    30_000,
  );

  // The python under test: a fresh venv first on PATH, as a developer's active venv is (outside the scratch directory).
  const venvOf = (dir: string): string | undefined => {
    try {
      execFileSync("python3", ["-m", "venv", path.join(dir, "venv")], { stdio: "ignore" });
      return existsSync(path.join(dir, "venv", "bin", "pip"))
        ? path.join(dir, "venv", "bin")
        : undefined;
    } catch {
      return undefined;
    }
  };
  const venvWorks = (() => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-forge-venv-"));
    try {
      return venvOf(dir) !== undefined;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
  it.skipIf(!enforced || !venvWorks)(
    "installs a forged python body's deps inside the scratch directory, so they install under confinement",
    async () => {
      vi.stubEnv("OMEGA_SHELL_CONFINEMENT", "");
      vi.stubEnv("PATH", `${venvOf(scratch())}${path.delimiter}${process.env.PATH ?? ""}`);
      // A local wheel (no network): one module whose VALUE the body returns.
      const wheel = path.join(scratch(), "omega_forge_probe-1.0-py3-none-any.whl");
      execFileSync("python3", [
        "-c",
        [
          "import sys, zipfile",
          "z = zipfile.ZipFile(sys.argv[1], 'w')",
          "z.writestr('omega_forge_probe/__init__.py', 'VALUE = 42\\n')",
          "z.writestr('omega_forge_probe-1.0.dist-info/METADATA', 'Metadata-Version: 2.1\\nName: omega-forge-probe\\nVersion: 1.0\\n')",
          "z.writestr('omega_forge_probe-1.0.dist-info/WHEEL', 'Wheel-Version: 1.0\\nGenerator: test\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n')",
          "z.writestr('omega_forge_probe-1.0.dist-info/RECORD', '')",
          "z.close()",
        ].join("\n"),
        wheel,
      ]);
      const body =
        "def tool(input):\n    import omega_forge_probe\n    return {'value': omega_forge_probe.VALUE}\n";
      const result = await executeForgedToolInSandbox(
        sandboxOf(["--forge-tools"]),
        { runtime: "sandbox", language: "python", deps: [wheel] },
        body,
        {},
        60_000,
      );
      expect(result).toEqual({ value: 42 });
    },
    90_000,
  );
});
