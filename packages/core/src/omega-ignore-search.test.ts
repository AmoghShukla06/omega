import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import { filterPathsByGlob, ripgrepFileListArgs } from "./file-glob.js";
import { buildGrepArgs } from "./file-grep-args.js";
import { LocalSandbox } from "./sandbox.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("additional ignore rules for search tools", () => {
  it("passes ignore files and globs to ripgrep", () => {
    expect(
      ripgrepFileListArgs("**/*.ts", ".", {
        ignoreFiles: ["/workspace/.omegaignore"],
        ignoreGlobs: ["**/customer-data/**"],
      }),
    ).toEqual([
      "--files",
      "--glob",
      "**/*.ts",
      "--glob",
      "!**/customer-data/**",
      "--ignore-file",
      "/workspace/.omegaignore",
      "--",
      ".",
    ]);
    expect(
      buildGrepArgs({
        pattern: "SECRET",
        path: ".",
        ignoreFiles: ["/workspace/.omegaignore"],
        ignoreGlobs: ["**/*.generated"],
      }).ripgrep,
    ).toContain("--ignore-file");
    expect(
      buildGrepArgs({
        pattern: "SECRET",
        path: ".",
        ignoreFiles: ["/workspace/.omegaignore"],
        ignoreGlobs: ["**/*.generated"],
      }).ripgrep,
    ).toContain("!**/*.generated");
  });

  it("drops every file under an ignored directory from a fallback listing, however the listing starts", () => {
    const globs = ["**/customer-data", "build/out"];
    expect(
      filterPathsByGlob(["./customer-data/a.json", "./src/a.ts"], "*", ".", { ignoreGlobs: globs }),
    ).toEqual(["./src/a.ts"]);
    expect(
      filterPathsByGlob(["build/out/x.js", "build/keep.js"], "*", "build", { ignoreGlobs: globs }),
    ).toEqual(["build/keep.js"]);
    expect(
      filterPathsByGlob(["/w/build/out/x.js", "/w/src/a.ts"], "*", "/w", { ignoreGlobs: globs }),
    ).toEqual(["/w/src/a.ts"]);
  });
});

// The globs `omega chat` derives from the `.omegaignore` lines `customer-data/`, `private.env`, `*.pem` and `/build/out`.
const IGNORE_GLOBS = ["**/customer-data", "**/private.env", "**/*.pem", "build/out"];

/** A workspace with ignored files holding LEAK, and a sandbox whose PATH has no ripgrep. */
function noRipgrepWorkspace(): { readonly root: string; readonly sandbox: LocalSandbox } {
  const root = mkdtempSync(path.join(tmpdir(), "omega-ignore-norg-"));
  const bin = mkdtempSync(path.join(tmpdir(), "omega-ignore-norg-bin-"));
  dirs.push(root, bin);
  for (const name of ["bash", "sh", "find", "head", "grep"]) {
    symlinkSync(execFileSync("which", [name], { encoding: "utf8" }).trim(), path.join(bin, name));
  }
  for (const dir of ["customer-data", "keys", "build/out", "src"])
    mkdirSync(path.join(root, dir), { recursive: true });
  writeFileSync(
    path.join(root, ".omegaignore"),
    "customer-data/\nprivate.env\n*.pem\n/build/out\n",
  );
  writeFileSync(path.join(root, "customer-data", "account.json"), "LEAK customer\n");
  writeFileSync(path.join(root, "private.env"), "LEAK env\n");
  writeFileSync(path.join(root, "keys", "server.pem"), "LEAK pem\n");
  writeFileSync(path.join(root, "build", "out", "bundle.js"), "LEAK build\n");
  writeFileSync(path.join(root, "build", "keep.js"), "safe build\n");
  writeFileSync(path.join(root, "src", "app.ts"), "safe app\n");
  return {
    root,
    sandbox: new LocalSandbox({ mode: "local", root, confineShell: "off", env: { PATH: bin } }),
  };
}

describe("ignore rules without ripgrep", () => {
  const context = (sandbox: LocalSandbox) =>
    ({ sandbox, runId: "r", agentId: "a", turn: 1 }) as never;
  const tools = (root: string) =>
    createBaselineBashTools({
      ignoreFiles: [path.join(root, ".omegaignore")],
      ignoreGlobs: IGNORE_GLOBS,
      loginShell: false,
    });

  it("find_files lists no ignored file from any search path", async () => {
    const { root, sandbox } = noRipgrepWorkspace();
    const findFiles = tools(root).find((tool) => tool.name === "find_files")!;
    for (const searchPath of [".", "build", "customer-data", "keys", root]) {
      for (const flags of [
        {},
        { includeIgnored: true },
        { includeHidden: true },
        { includeIgnored: true, includeHidden: true },
      ]) {
        const label = `${searchPath} ${JSON.stringify(flags)}`;
        const out = (await findFiles.execute(
          { name: "*", path: searchPath, ...flags },
          context(sandbox),
        )) as { engine: string; paths: string[] };
        expect(out.engine, label).toBe("find");
        expect(
          out.paths.filter((listed) =>
            /customer-data|private\.env|\.pem$|build\/out/u.test(listed),
          ),
          label,
        ).toEqual([]);
        if (searchPath === "." || searchPath === root)
          expect(
            out.paths.some((listed) => listed.endsWith("src/app.ts")),
            label,
          ).toBe(true);
      }
    }
  });

  it("grep refuses rather than search with POSIX grep, which cannot apply the rules", async () => {
    const { root, sandbox } = noRipgrepWorkspace();
    const grep = tools(root).find((tool) => tool.name === "grep")!;
    for (const input of [
      {},
      { mode: "files" },
      { mode: "count" },
      { context: 2 },
      { path: "customer-data" },
      { path: root, includeIgnored: true },
    ]) {
      await expect(
        grep.execute({ pattern: "LEAK", ...input }, context(sandbox)),
        JSON.stringify(input),
      ).rejects.toThrow(/needs ripgrep/u);
    }
  });

  it("grep still falls back to POSIX grep when no ignore rules are set", async () => {
    const { sandbox } = noRipgrepWorkspace();
    const grep = createBaselineBashTools({ loginShell: false }).find(
      (tool) => tool.name === "grep",
    )!;
    const out = (await grep.execute({ pattern: "safe app" }, context(sandbox))) as {
      engine: string;
      matches: string;
    };
    expect(out.engine).toBe("grep");
    expect(out.matches).toContain("src/app.ts");
  });
});
