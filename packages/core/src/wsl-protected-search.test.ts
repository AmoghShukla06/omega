/** A search leaves out the Windows mounts below it together with the protected paths, whichever engine runs it. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import { LocalSandbox } from "./sandbox.js";
import type { JsonObject } from "./types.js";

vi.setConfig({ testTimeout: 60_000 });
const mounted = vi.hoisted(() => ({ paths: [] as string[] }));
// Only the mount table is replaced: a real /mnt/c cannot be made in a test.
vi.mock("./wsl-mounts.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./wsl-mounts.js")>()),
  inspectWslSearch: () => ({ active: true, mounts: mounted.paths, skippedMounts: mounted.paths }),
}));

const dirs: string[] = [];
afterEach(() => {
  mounted.paths = [];
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function which(program: string): string | undefined {
  try {
    return execFileSync("which", [program], { encoding: "utf8" }).trim() || undefined;
  } catch {
    return undefined;
  }
}
function setup(engine: "ripgrep" | "find", forbiddenPaths: string[]) {
  const [root, bin] = ["ws", "bin"].map((name) => {
    const dir = mkdtempSync(path.join(tmpdir(), `omega-wsl-search-${name}-`));
    dirs.push(dir);
    return dir;
  }) as [string, string];
  const programs = ["bash", "sh", "find", "xargs", "grep", "head", "cat"];
  for (const program of engine === "ripgrep" ? [...programs, "rg"] : programs)
    symlinkSync(which(program)!, path.join(bin, program));
  for (const file of [
    "a.txt",
    "src/mnt/b.txt",
    "mnt/c/win.txt",
    "mnt/linux.txt",
    "secrets/key.txt",
  ]) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), "NEEDLE\n");
  }
  mounted.paths = [path.join(root, "mnt/c")];
  const sandbox = new LocalSandbox({
    mode: "local",
    root,
    env: { PATH: bin },
    ...(forbiddenPaths.length > 0 ? { antiLeak: { forbiddenPaths } } : {}),
  });
  const run = async (name: "grep" | "find_files", input: JsonObject) => {
    const tool = createBaselineBashTools({ loginShell: false }).find((each) => each.name === name)!;
    return (await tool.execute(input, { sandbox } as never)) as Record<string, unknown>;
  };
  return { root, run };
}

for (const engine of ["ripgrep", "find"] as const) {
  describe.skipIf(engine === "ripgrep" && which("rg") === undefined)(
    `search below a Windows mount (${engine})`,
    () => {
      it.each([[["secrets"]], [[]]])(
        "leaves out the mount and protected paths %j",
        async (forbidden) => {
          const { root, run } = setup(engine, forbidden);
          const shown = ["a.txt", "mnt/linux.txt", "src/mnt/b.txt"];
          if (forbidden.length === 0) shown.splice(2, 0, "secrets/key.txt");
          const plain = (file: string) => path.relative(root, path.resolve(root, file));

          const files = await run("find_files", { name: "*.txt" });
          expect((files["paths"] as string[]).map(plain).sort()).toEqual(shown);
          const grep = await run("grep", { pattern: "NEEDLE", mode: "files" });
          expect(String(grep["matches"]).trim().split("\n").map(plain).sort()).toEqual(shown);
          const content = await run("grep", { pattern: "NEEDLE" });
          expect(content).toMatchObject({ exitCode: 0, matchCount: shown.length });

          for (const result of [files, grep, content]) {
            expect(result["skippedMounts"]).toEqual(mounted.paths);
            // The mount is never reported as a protected path.
            expect(result["protectedPathsSkipped"]).toEqual(
              forbidden.length > 0 ? forbidden : undefined,
            );
          }
          const below = await run("find_files", { name: "*.txt", path: "mnt" });
          expect((below["paths"] as string[]).map(plain)).toEqual(["mnt/linux.txt"]);
        },
      );
    },
  );
}
