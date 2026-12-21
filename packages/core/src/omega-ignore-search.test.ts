import { describe, expect, it } from "vitest";
import { ripgrepFileListArgs } from "./file-glob.js";
import { buildGrepArgs } from "./file-grep-args.js";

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
});
