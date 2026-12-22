import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { hubCommand } from "./hub-command.js";
import {
  findBundledHubResolve,
  keylessEnv,
  runnerArgv,
  spawnCapture,
  withPreload,
} from "./hub-runner.js";
import { REPO_ROOT, captureIo, tarGz } from "./hub-test-support.js";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((fn) => fn()));

const RUNNER_PRELOAD_RELS = [
  "scripts/hub/preload.mjs",
  "scripts/hub/live-preload.mjs",
  "scripts/hub/resolve.mjs",
  "scripts/lib/no-sign-in-preload.mjs",
  "scripts/lib/no-sign-in-guard.mjs",
  "scripts/lib/no-sign-in-classify.mjs",
  "scripts/lib/internal-packages.mjs",
  "examples/docs/_shared/workspace-resolve.mjs",
];

function createIsolatedGlobalInstall(): {
  readonly root: string;
  readonly pkgDir: string;
  readonly emptyCwd: string;
  readonly resolveHook: string;
} {
  const root = mkdtempSync(path.join(tmpdir(), "omega-hub-global-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const pkgDir = path.join(root, "global-prefix", "lib", "node_modules", "@future-agi", "omega");
  const chunksDir = path.join(pkgDir, "chunks");
  const runtimeDir = path.join(pkgDir, "hub-runtime");
  const emptyCwd = path.join(root, "empty-workspace");
  mkdirSync(chunksDir, { recursive: true });
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(emptyCwd, { recursive: true });

  writeFileSync(path.join(pkgDir, "omega.mjs"), "// stub cli entry\n");
  writeFileSync(path.join(chunksDir, "hub-chunk.mjs"), "// stub split chunk\n");

  const resolveSrc = path.join(REPO_ROOT, "packages", "cli", "scripts", "hub-resolve.mjs");
  const resolveHook = path.join(pkgDir, "hub-resolve.mjs");
  writeFileSync(resolveHook, readFileSync(resolveSrc, "utf8"));

  // Re-export the built workspace modules from the isolated global install's hub-runtime/ directory,
  // mirroring the esbuild split entrypoints shipped by packages/cli/scripts/bundle.mjs.
  const coreEntry = pathToFileURL(
    path.join(REPO_ROOT, "packages", "core", "dist", "index.js"),
  ).href;
  const testingEntry = pathToFileURL(
    path.join(REPO_ROOT, "packages", "core", "dist", "testing.js"),
  ).href;
  const gatewayEntry = pathToFileURL(
    path.join(REPO_ROOT, "packages", "gateway", "dist", "index.js"),
  ).href;
  const memoryEntry = pathToFileURL(
    path.join(REPO_ROOT, "packages", "memory", "dist", "index.js"),
  ).href;
  writeFileSync(path.join(pkgDir, "hub-core.mjs"), `export * from ${JSON.stringify(coreEntry)};\n`);
  writeFileSync(
    path.join(pkgDir, "hub-core-testing.mjs"),
    `export * from ${JSON.stringify(testingEntry)};\n`,
  );
  writeFileSync(
    path.join(pkgDir, "hub-gateway.mjs"),
    `export * from ${JSON.stringify(gatewayEntry)};\n`,
  );
  writeFileSync(
    path.join(pkgDir, "hub-memory.mjs"),
    `export * from ${JSON.stringify(memoryEntry)};\n`,
  );

  return { root, pkgDir, emptyCwd, resolveHook };
}

function writeTarballRunnerFiles(targetRoot: string): void {
  for (const rel of RUNNER_PRELOAD_RELS) {
    const dest = path.join(targetRoot, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(path.join(REPO_ROOT, rel), "utf8"));
  }
}

describe("omega hub run from a globally installed CLI in an isolated empty directory", () => {
  it("discovers hub-resolve.mjs from the CLI entry or split chunks, and returns undefined in a source checkout", () => {
    const install = createIsolatedGlobalInstall();
    expect(findBundledHubResolve(pathToFileURL(path.join(install.pkgDir, "omega.mjs")))).toBe(
      install.resolveHook,
    );
    expect(
      findBundledHubResolve(pathToFileURL(path.join(install.pkgDir, "chunks", "hub-chunk.mjs"))),
    ).toBe(install.resolveHook);
    expect(
      findBundledHubResolve(
        pathToFileURL(path.join(REPO_ROOT, "packages", "cli", "src", "hub", "hub-runner.ts")),
      ),
    ).toBeUndefined();
  });

  it("prepends runtimeResolve before preload in runnerArgv and NODE_OPTIONS (withPreload / keylessEnv)", () => {
    const install = createIsolatedGlobalInstall();
    const preload = path.join(install.root, "preload.mjs");
    const livePreload = path.join(install.root, "live-preload.mjs");
    const checkout = {
      repoRoot: install.root,
      hubDir: path.join(install.root, "hub"),
      preload,
      livePreload,
      runtimeResolve: install.resolveHook,
    };

    const argv = runnerArgv(["node", "--import", "tsx", "main.ts"], checkout, "keyless");
    const resolveHref = pathToFileURL(install.resolveHook).href;
    const preloadHref = pathToFileURL(preload).href;
    expect(argv.slice(0, 4)).toEqual(["--import", resolveHref, "--import", preloadHref]);

    const envWithPreload = withPreload({}, preload, install.resolveHook);
    expect(envWithPreload.NODE_OPTIONS).toBe(`--import ${resolveHref} --import ${preloadHref}`);

    const envKeyless = keylessEnv({}, {}, checkout);
    expect(envKeyless.NODE_OPTIONS).toBe(`--import ${resolveHref} --import ${preloadHref}`);
  });

  it("resolves @omega/core, @omega/core/testing, @future-agi/omega-core, and @future-agi/omega-core/testing in an empty folder with no node_modules or NODE_PATH", async () => {
    const install = createIsolatedGlobalInstall();
    const extracted = path.join(install.root, "extracted-github-tarball");
    writeTarballRunnerFiles(extracted);
    const entryDir = path.join(extracted, "hub", "isolated-probe");
    mkdirSync(entryDir, { recursive: true });
    writeFileSync(
      path.join(entryDir, "main.ts"),
      [
        'import { runAgent } from "@omega/core";',
        'import { scriptedModel } from "@omega/core/testing";',
        'import { agent } from "@future-agi/omega-core";',
        'import { isLive } from "@future-agi/omega-core/testing";',
        'import { spawnSync } from "node:child_process";',
        'const spec = agent({ id: "probe", name: "Probe", instructions: "Reply concisely.", model: "probe-model" });',
        'const out = await runAgent(spec, "hi", { providers: [scriptedModel({ id: "probe-model", turns: ["GLOBAL_INSTALL_OK"] })] });',
        'const child = spawnSync(process.execPath, ["-e", \'import("@future-agi/omega-core/testing").then((m) => process.stdout.write("CHILD_" + typeof m.scriptedModel))\'], { cwd: process.cwd(), env: process.env, encoding: "utf8" });',
        "if (child.status !== 0) { console.error(child.stderr); process.exit(child.status ?? 1); }",
        'console.log(out.content, "live=" + String(isLive()), child.stdout);',
      ].join("\n"),
    );

    const preload = path.join(extracted, "scripts", "hub", "preload.mjs");
    const livePreload = path.join(extracted, "scripts", "hub", "live-preload.mjs");
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: install.emptyCwd,
      NODE_NO_WARNINGS: "1",
    };

    // Control: without runtimeResolve in an empty folder (no NODE_PATH, no node_modules), resolution fails with ERR_MODULE_NOT_FOUND.
    const withoutResolve = await spawnCapture(
      runnerArgv(
        ["node", "main.ts"],
        { repoRoot: extracted, hubDir: path.join(extracted, "hub"), preload, livePreload },
        "keyless",
      ),
      {
        cwd: entryDir,
        env: keylessEnv(
          baseEnv,
          {},
          { repoRoot: extracted, hubDir: path.join(extracted, "hub"), preload, livePreload },
        ),
        timeoutMs: 30_000,
        hubRoot: extracted,
      },
    );
    expect(withoutResolve.code).not.toBe(0);
    expect(withoutResolve.output).toMatch(/ERR_MODULE_NOT_FOUND|Cannot find package/i);

    // With runtimeResolve pointing at the globally installed CLI's hub-resolve.mjs, both parent and child Node processes resolve cleanly.
    const checkoutWithResolve = {
      repoRoot: extracted,
      hubDir: path.join(extracted, "hub"),
      preload,
      livePreload,
      runtimeResolve: install.resolveHook,
    };
    const withResolve = await spawnCapture(
      runnerArgv(["node", "main.ts"], checkoutWithResolve, "keyless"),
      {
        cwd: entryDir,
        env: keylessEnv(baseEnv, {}, checkoutWithResolve),
        timeoutMs: 30_000,
        hubRoot: extracted,
      },
    );
    expect(withResolve.code, withResolve.output).toBe(0);
    expect(withResolve.output).toContain("GLOBAL_INSTALL_OK live=false CHILD_function");
  }, 60_000);

  it.skipIf(!existsSync(path.join(REPO_ROOT, "hub", "first-agent")))(
    "runs hubCommand(['run', 'first-agent', '--from', ...]) with bundled resolve hook when cwd and process.argv[1] have no node_modules",
    async () => {
      const install = createIsolatedGlobalInstall();
      const entry = "first-agent";
      const entryDir = path.join(REPO_ROOT, "hub", entry);
      const entryMembers = readdirSync(entryDir, { withFileTypes: true })
        .filter((dirent) => dirent.isFile())
        .map((dirent) => ({
          path: `omega-1.0.1/hub/${entry}/${dirent.name}`,
          content: readFileSync(path.join(entryDir, dirent.name), "utf8"),
        }));
      const runnerMembers = RUNNER_PRELOAD_RELS.map((rel) => ({
        path: `omega-1.0.1/${rel}`,
        content: readFileSync(path.join(REPO_ROOT, rel), "utf8"),
      }));
      const tarball = tarGz([...entryMembers, ...runnerMembers], "c".repeat(40));
      const mockFetch = (async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url !== "https://codeload.github.com/future-agi/omega/tar.gz/v1.0.1")
          return new Response("", { status: 404 });
        return new Response(new Uint8Array(tarball), { status: 200 });
      }) as typeof fetch;

      const prevArgv1 = process.argv[1];
      process.argv[1] = path.join(install.pkgDir, "omega.mjs");
      try {
        const run = captureIo({
          cwd: install.emptyCwd,
          repoRoot: install.emptyCwd,
          env: { PATH: process.env.PATH, HOME: install.emptyCwd, NODE_NO_WARNINGS: "1" },
          fetch: mockFetch,
          spawn: async (args, options) => {
            const result = await spawnCapture(args, {
              ...options,
              hubRoot: path.dirname(options.cwd),
              timeoutMs: 60_000,
            });
            run.io.stdout?.(result.output);
            return result.code ?? 1;
          },
        });
        expect(
          await hubCommand(
            ["run", entry, "--from", "github:future-agi/omega@v1.0.1", "--yes"],
            run.io,
          ),
        ).toBe(0);
        expect(run.text()).toContain("In Lisbon today: sunny, 24 degrees.");
      } finally {
        if (prevArgv1 === undefined) process.argv.splice(1, 1);
        else process.argv[1] = prevArgv1;
      }
    },
    60_000,
  );

  it("prefers local node_modules over bundled hub-runtime and still rejects unknown specifiers", async () => {
    const install = createIsolatedGlobalInstall();
    const projectDir = path.join(install.root, "user-project");
    const customCoreDir = path.join(projectDir, "node_modules", "@future-agi", "omega-core");
    mkdirSync(customCoreDir, { recursive: true });
    writeFileSync(
      path.join(customCoreDir, "package.json"),
      JSON.stringify({
        name: "@future-agi/omega-core",
        type: "module",
        exports: { ".": "./index.mjs" },
      }),
    );
    writeFileSync(
      path.join(customCoreDir, "index.mjs"),
      'export const SOURCE = "LOCAL_NODE_MODULES";\n',
    );
    writeFileSync(
      path.join(projectDir, "check.mjs"),
      [
        'import { SOURCE } from "@future-agi/omega-core";',
        'let missingCode = "";',
        'try { await import("@future-agi/omega-nonexistent-pkg"); } catch (e) { missingCode = String(e?.code ?? ""); }',
        "console.log(SOURCE, missingCode);",
      ].join("\n"),
    );

    const result = await spawnCapture(
      ["--import", pathToFileURL(install.resolveHook).href, path.join(projectDir, "check.mjs")],
      {
        cwd: projectDir,
        env: { PATH: process.env.PATH, NODE_NO_WARNINGS: "1" },
        timeoutMs: 30_000,
        hubRoot: projectDir,
      },
    );
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain("LOCAL_NODE_MODULES ERR_MODULE_NOT_FOUND");
  }, 30_000);
});
