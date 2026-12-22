// How each package's tests load workspace dist (scripts/lib/vitest-workspace-deps.mjs): which test files keep
// Vitest's loader, and the projects a config becomes.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { mergeConfig } from "vitest/config";
import {
  globToRegExp,
  reachesIntoDist,
  withWorkspaceDist,
  WORKSPACE_DIST_EXTERNAL,
} from "../../../scripts/lib/vitest-workspace-deps.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

describe("reachesIntoDist", () => {
  it.each([
    ['vi.mock("@omega/core", () => ({}));', "a module mock"],
    ['await vi.doMock("./x.js");', "a late module mock"],
    ['vi.unmock("node:fs");', "an unmock"],
    ['vi.resetModules();\nawait import("@omega/core");', "a module reset"],
    ['import fs from "node:fs";\nvi.spyOn(fs, "readFileSync");', "a spy on a default import"],
    [
      'import * as fs from "fs";\nvi.spyOn(fs.promises, "readFile");',
      "a spy on a namespace's member object",
    ],
    [
      'import { promises as fsp } from "node:fs";\nvi.spyOn(fsp, "readFile");',
      "a spy on a renamed named import",
    ],
    [
      'import os from "node:os";\nos.homedir = () => "/x";',
      "an assignment to a built-in module's function",
    ],
    [
      'import cp from "node:child_process";\nObject.defineProperty(cp, "spawn", { value: 1 });',
      "defineProperty on a built-in",
    ],
    [
      'import { readFile } from "node:fs/promises";\nvi.replaceProperty(readFile, "x", 1);',
      "replaceProperty",
    ],
    [
      'import * as core from "@omega/core";\nvi.spyOn(core, "createOmega");',
      "a spy on a workspace namespace",
    ],
    [
      'const core = await import("@omega/core");\nvi.spyOn(core, "setDefault");',
      "a spy on a dynamically imported workspace namespace",
    ],
    [
      'const auth = `import { f } from ${JSON.stringify(new URL("./auth/f.js", import.meta.url).href)};`;',
      "a written module that imports the package's source by URL",
    ],
    [
      'import * as $core from "@omega/core";\nvi.spyOn($core, "createOmega");',
      "a spy on a namespace named with a regex metacharacter",
    ],
    [
      'import $ from "node:fs";\n$.readFileSync = () => "";',
      "an assignment through a built-in named only by a regex metacharacter",
    ],
    [
      'import $ from "node:fs";\nvi.spyOn($, "readFileSync");',
      "a spy on a built-in named only by a regex metacharacter",
    ],
    [
      'import $ from "node:fs";\nObject.defineProperty($, "readFileSync", { value: 1 });',
      "defineProperty on a built-in named only by a regex metacharacter",
    ],
  ])("is true for %s (%s)", (text) => {
    expect(reachesIntoDist(text)).toBe(true);
  });

  it.each([
    ['import { readFileSync } from "node:fs";\nreadFileSync("x");', "a plain call"],
    [
      'import type { Stats } from "node:fs";\nconst s: Stats | undefined = undefined;',
      "a type import",
    ],
    ['import path from "node:path";\nconst same = path.sep == "/";', "a comparison"],
    ['const store = { save() {} };\nvi.spyOn(store, "save");', "a spy on a local object"],
    ['import { createOmega } from "@omega/core";\ncreateOmega();', "a named workspace import"],
    [
      'const fixture = fileURLToPath(new URL("./fixtures/a.js", import.meta.url));',
      "a source URL the test reads itself",
    ],
    [
      'import $ from "node:fs";\n$.readFileSync("x");',
      "a plain call through a built-in named only by a regex metacharacter",
    ],
  ])("is false for %s (%s)", (text) => {
    expect(reachesIntoDist(text)).toBe(false);
  });

  it("keeps the cli's guard check on Node's loader, where it proves the guards see dist code", () => {
    const canary = readFileSync(
      path.join(REPO, "packages/cli/src/workspace-dist-guards.test.ts"),
      "utf8",
    );
    expect(reachesIntoDist(canary)).toBe(false);
  });
});

describe("globToRegExp", () => {
  it("matches the way vitest's include and exclude patterns do", () => {
    const include = globToRegExp("**/*.{test,spec}.?(c|m)[jt]s?(x)");
    expect(
      ["src/a.test.ts", "a.spec.mjs", "e2e/b/c.test.tsx"].every((file) => include.test(file)),
    ).toBe(true);
    expect(include.test("src/a.ts")).toBe(false);
    expect(globToRegExp("src/**/*.test.ts").test("src/x/y.test.ts")).toBe(true);
    expect(globToRegExp("src/**/*.test.ts").test("e2e/y.test.ts")).toBe(false);
    expect(globToRegExp("**/*.live.test.ts").test("src/a.live.test.ts")).toBe(true);
    expect(globToRegExp("src/chat/App.test.tsx").test("src/chat/AppXtest.tsx")).toBe(false);
  });
});

describe("withWorkspaceDist", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  const packageWith = (files: Record<string, string>): string => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-workspace-deps-"));
    const pkg = path.join(dir, "pkg");
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(pkg, file)), { recursive: true });
      writeFileSync(path.join(pkg, file), text);
    }
    writeFileSync(path.join(pkg, "vitest.config.ts"), "");
    return pathToFileURL(path.join(pkg, "vitest.config.ts")).href;
  };
  const external = { deps: { external: [...WORKSPACE_DIST_EXTERNAL] } };

  it("keeps a config's shape when no file reaches into dist", () => {
    const url = packageWith({ "src/a.test.ts": "it('a', () => {});" });
    const config = withWorkspaceDist(url, {
      test: { include: ["src/**/*.test.ts"], setupFiles: ["./s.ts"] },
    });
    expect(config.test).toEqual({
      include: ["src/**/*.test.ts"],
      setupFiles: ["./s.ts"],
      server: external,
    });
    expect(config.plugins).toHaveLength(1);
  });

  it("leaves a config that runs its files in one process on Vitest's loader", () => {
    const url = packageWith({ "src/a.test.ts": 'vi.mock("x");', "src/b.test.ts": "" });
    const test = { include: ["src/**/*.test.ts"], poolOptions: { forks: { singleFork: true } } };
    const config = withWorkspaceDist(url, { test });
    expect(config.test).toEqual(test);
    expect(config.plugins).toHaveLength(1);
  });

  it("puts the files that reach into dist in an inline project, within the config's include and exclude", () => {
    const url = packageWith({
      "src/a.test.ts": "it('a', () => {});",
      "src/b.test.ts": 'vi.mock("x");',
      "src/c.live.test.ts": 'vi.mock("x");',
      "e2e/d.test.ts": 'vi.mock("x");',
    });
    const config = withWorkspaceDist(url, {
      test: { include: ["src/**/*.test.ts"], exclude: ["**/*.live.test.ts"] },
    });
    expect(config.test?.include).toBeUndefined();
    expect(config.test?.projects).toEqual([
      {
        extends: true,
        test: {
          include: ["src/**/*.test.ts"],
          name: "pkg",
          exclude: ["**/*.live.test.ts", "src/b.test.ts"],
          server: external,
        },
      },
      { extends: true, test: { include: ["src/b.test.ts"], name: "pkg-inline" } },
    ]);
  });

  it("places a test file by the shared test modules it imports as well as by its own text", () => {
    const url = packageWith({
      "src/a.test.ts": 'import { useGuard } from "./a.test-helper.js";\nuseGuard();',
      "src/a.test-helper.ts":
        'import fs from "node:fs";\nexport const useGuard = () => vi.spyOn(fs, "mkdirSync");',
      "src/b.test.ts": 'import { cli } from "./b.fixture.js";\ncli();',
      "src/b.fixture.ts": "export const cli = () => 1;",
    });
    const projects = withWorkspaceDist(url, { test: { include: ["src/**/*.test.ts"] } }).test
      ?.projects;
    expect(projects?.[1]).toEqual({
      extends: true,
      test: { include: ["src/a.test.ts"], name: "pkg-inline" },
    });
  });

  it("runs every test file in exactly one project once each project extends the root", () => {
    const url = packageWith({
      "src/a.test.ts": "it('a', () => {});",
      "src/b.test.ts": 'vi.mock("x");',
      "src/c.live.test.ts": "it('c', () => {});",
    });
    const config = withWorkspaceDist(url, {
      test: { include: ["src/**/*.test.ts"], exclude: ["**/*.live.test.ts"] },
    });
    const { projects, ...rootTest } = config.test ?? {};
    const matches = (patterns: string[] | undefined, file: string) =>
      (patterns ?? []).some((glob) => globToRegExp(glob).test(file));
    const runs = (file: string) =>
      (projects as { test: object }[]).filter((project) => {
        // Vitest merges a project that extends the root the way mergeConfig does: arrays are appended.
        const merged = mergeConfig({ test: rootTest }, { test: project.test }).test;
        return matches(merged.include, file) && !matches(merged.exclude, file);
      }).length;
    expect(["src/a.test.ts", "src/b.test.ts", "src/c.live.test.ts"].map(runs)).toEqual([1, 1, 0]);
  });

  it("splits each project that gives every file its own process and leaves one-process projects on Vitest's loader", () => {
    const url = packageWith({
      "src/a.test.ts": 'vi.mock("x");',
      "src/s.test.ts": 'vi.mock("x");',
      "src/m.test.ts": "",
    });
    const serial = {
      extends: true,
      test: {
        name: "serial",
        include: ["src/s.test.ts"],
        poolOptions: { forks: { singleFork: true } },
      },
    };
    const config = withWorkspaceDist(
      url,
      {
        test: {
          projects: [{ extends: true, test: { name: "main", exclude: ["src/s.test.ts"] } }, serial],
        },
      },
      { inline: ["src/m.test.ts"] },
    );
    expect(config.test?.projects).toEqual([
      {
        extends: true,
        test: {
          name: "main",
          exclude: ["src/s.test.ts", "src/a.test.ts", "src/m.test.ts"],
          server: external,
        },
      },
      {
        extends: true,
        test: {
          name: "main-inline",
          exclude: ["src/s.test.ts"],
          include: ["src/a.test.ts", "src/m.test.ts"],
        },
      },
      serial,
    ]);
  });
});
