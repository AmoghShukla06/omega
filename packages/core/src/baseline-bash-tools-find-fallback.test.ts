import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";
import { createBaselineBashTools } from "./baseline-bash-tools.js";

const dirs: string[] = [];

function makeNoRgBinDir(): string {
  const binDir = mkdtempSync(path.join(tmpdir(), "omega-ref1581-norg-bin-"));
  dirs.push(binDir);
  for (const bin of ["bash", "sh", "find", "head", "sort"]) {
    try {
      const resolved = execFileSync("which", [bin], { encoding: "utf8" }).trim();
      if (resolved) symlinkSync(resolved, path.join(binDir, bin));
    } catch {
      // optional helper binary absent
    }
  }
  return binDir;
}

function makeGitRepo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-ref1581-"));
  dirs.push(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  mkdirSync(path.join(dir, "src"), { recursive: true });
  writeFileSync(path.join(dir, "src", "one.ts"), "export const one = 1;\n", "utf8");
  writeFileSync(path.join(dir, ".hidden.txt"), "secret-ish\n", "utf8");
  writeFileSync(path.join(dir, ".gitignore"), "ignored.log\n", "utf8");
  writeFileSync(path.join(dir, "ignored.log"), "ignored\n", "utf8");
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const hasRg = (() => {
  try {
    execFileSync("rg", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe("find_files excludes .git unconditionally in real LocalSandbox with and without rg", () => {
  it("never trips anti-leak .git rules or returns .git metadata across all search modes without rg (engine==='find')", async () => {
    const repo = makeGitRepo();
    // Build an isolated PATH with only bash/sh/find/head/sort (never rg, even when /usr/bin/rg is installed).
    const noRgPath = makeNoRgBinDir();
    const sandbox = new LocalSandbox({
      mode: "local",
      root: repo,
      confineShell: "off",
      env: { PATH: noRgPath },
      antiLeak: { forbiddenPaths: [".git", ".env", ".ssh", "secrets", ".omega"] }
    });
    const tools = createBaselineBashTools();
    const findFiles = tools.find((tool) => tool.name === "find_files");
    expect(findFiles).toBeDefined();

    const modes = [
      { label: "default", input: { name: "**/*", path: "." }, expectHidden: false },
      { label: "includeHidden", input: { name: "**/*", path: ".", includeHidden: true }, expectHidden: true },
      { label: "includeIgnored", input: { name: "**/*", path: ".", includeIgnored: true }, expectHidden: false },
      { label: "includeHidden+includeIgnored", input: { name: "**/*", path: ".", includeHidden: true, includeIgnored: true }, expectHidden: true }
    ] as const;

    for (const mode of modes) {
      const out = (await findFiles!.execute(mode.input, {
        sandbox,
        runId: "r",
        agentId: "a",
        turn: 1
      } as never)) as { count: number; paths: string[]; engine: string };
      expect(out.engine, `${mode.label} must use find fallback when rg is absent`).toBe("find");
      expect(out.paths.some((p) => p.includes("src/one.ts")), mode.label).toBe(true);
      expect(out.paths.some((p) => p.endsWith(".hidden.txt")), `${mode.label} hidden file expectation`).toBe(mode.expectHidden);
      expect(out.paths.some((p) => /(?:^|\/)\.git(?:\/|$)/.test(p)), `${mode.label} leaked .git`).toBe(false);
    }
  });

  it.skipIf(!hasRg)("excludes .git across default, includeHidden, includeIgnored, and includeHidden+includeIgnored with rg (engine==='ripgrep')", async () => {
    const repo = makeGitRepo();
    const sandbox = new LocalSandbox({
      mode: "local",
      root: repo,
      confineShell: "off",
      antiLeak: { forbiddenPaths: [".git", ".env", ".ssh", "secrets", ".omega"] }
    });
    const tools = createBaselineBashTools();
    const findFiles = tools.find((tool) => tool.name === "find_files")!;

    const modes = [
      { label: "default", input: { name: "**/*", path: "." }, expectHidden: false, expectIgnored: false },
      { label: "includeHidden", input: { name: "**/*", path: ".", includeHidden: true }, expectHidden: true, expectIgnored: false },
      { label: "includeIgnored", input: { name: "**/*", path: ".", includeIgnored: true }, expectHidden: false, expectIgnored: true },
      { label: "includeHidden+includeIgnored", input: { name: "**/*", path: ".", includeHidden: true, includeIgnored: true }, expectHidden: true, expectIgnored: true }
    ] as const;

    for (const mode of modes) {
      const out = (await findFiles.execute(mode.input, {
        sandbox,
        runId: "r",
        agentId: "a",
        turn: 1
      } as never)) as { count: number; paths: string[]; engine: string };
      expect(out.engine, `${mode.label} must run on ripgrep when rg is available`).toBe("ripgrep");
      expect(out.paths.some((p) => p.endsWith("src/one.ts")), mode.label).toBe(true);
      expect(out.paths.some((p) => p.endsWith(".hidden.txt")), `${mode.label} hidden file expectation`).toBe(mode.expectHidden);
      if (mode.expectIgnored) {
        expect(out.paths.some((p) => p.endsWith("ignored.log")), `${mode.label} ignored file expectation`).toBe(true);
      }
      expect(out.paths.some((p) => /(?:^|\/)\.git(?:\/|$)/.test(p)), `${mode.label} leaked .git`).toBe(false);
    }
  });
});
