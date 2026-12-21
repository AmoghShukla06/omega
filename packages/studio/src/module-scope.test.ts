// module-scope.ts: the published CLI's one resolver. Every case below is one of the ways an installed omega
// was, or could be, talked into running code from the user's directories: a walk up to a planted workspace,
// a path that leaves the package, a symlink out of it, a held package's file, a bare name resolved from
// where omega is installed.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkoutCommand, checkoutNodeCommand, hubNodeCommand, currentProcessCommand, execOwnShellScript, firstOwnFile, keptPackageCommand, keptPackageDir, ModuleScopeError, omegaCheckoutRoot,
  ownCliCommand, ownFile, ownNodeCommand, ownPackage, ownPackageFile, refuseHeldPath, resolveProjectDependency, runKeptPackageSync, spawnUserShellCommand, userModuleUrl,
  userNodeCommand
} from "./module-scope.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function write(file: string, text: string): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

/**
 * An installed omega (`<project>/node_modules/@futureagi/omega`) inside a stranger's tree: above it, an
 * "Omega workspace" (pnpm-workspace.yaml, packages/cli and packages/core manifests, a .pnpmfile.cjs) and
 * held packages; beside it, a planted `tsx`. Returns the package root and a chunk's URL inside it.
 */
function installedLayout(): { root: string; pkg: string; chunk: string; project: string } {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-module-scope-")));
  roots.push(root);
  write(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
  write(path.join(root, "packages", "cli", "package.json"), JSON.stringify({ name: "@omega/cli" }));
  write(path.join(root, "packages", "core", "package.json"), JSON.stringify({ name: "@omega/core" }));
  write(path.join(root, "packages", "agent-server", "package.json"), JSON.stringify({ name: "@omega/agent-server" }));
  write(path.join(root, ".pnpmfile.cjs"), "throw new Error('planted');\n");
  const project = path.join(root, "app");
  write(path.join(project, "package.json"), JSON.stringify({ name: "app", devDependencies: { tsx: "^4" } }));
  write(path.join(project, "node_modules", "tsx", "package.json"), JSON.stringify({ name: "tsx", main: "index.js" }));
  write(path.join(project, "node_modules", "tsx", "index.js"), "module.exports = {};\n");
  write(path.join(project, "node_modules", "@omega", "core", "package.json"), JSON.stringify({ name: "@omega/core", main: "index.js" }));
  write(path.join(project, "node_modules", "@omega", "core", "index.js"), "module.exports = {};\n");
  const pkg = path.join(project, "node_modules", "@futureagi", "omega");
  write(path.join(pkg, "package.json"), JSON.stringify({ name: "@futureagi/omega", version: "0.0.1", bin: { omega: "./omega-launch.cjs" }, files: ["omega-launch.cjs", "chunks"] }));
  write(path.join(pkg, "omega-launch.cjs"), "");
  write(path.join(pkg, "studio-worker.mjs"), "");
  write(path.join(pkg, "chunks", "x.mjs"), "");
  return { root, pkg, chunk: pathToFileURL(path.join(pkg, "chunks", "x.mjs")).href, project };
}

describe("omega's own package", () => {
  it("is the nearest package.json above the calling module, a few levels at most, symlinks resolved", () => {
    const { pkg, chunk } = installedLayout();
    expect(ownPackage(chunk).root).toBe(pkg);
    expect(ownPackage(chunk).manifest["name"]).toBe("@futureagi/omega");
    const deep = path.join(pkg, "a", "b", "c", "d", "e", "f", "x.mjs");
    write(deep, "");
    rmSync(path.join(pkg, "package.json"));
    expect(() => ownPackage(pathToFileURL(deep).href)).toThrow(ModuleScopeError);
  });

  it("gives files inside it and refuses one that leaves it, by path or by symlink", () => {
    const { root, pkg, chunk } = installedLayout();
    expect(ownFile(chunk, "../studio-worker.mjs")).toBe(path.join(pkg, "studio-worker.mjs"));
    expect(ownPackageFile(chunk, "omega-launch.cjs")).toBe(path.join(pkg, "omega-launch.cjs"));
    expect(() => ownFile(chunk, "../../../../../.pnpmfile.cjs")).toThrow(/outside omega's package/);
    expect(() => ownPackageFile(chunk, "../../../../.pnpmfile.cjs")).toThrow(/outside omega's package/);
    expect(() => ownFile(chunk, "/etc/passwd")).toThrow(/not a path relative/);
    symlinkSync(path.join(root, ".pnpmfile.cjs"), path.join(pkg, "linked.cjs"));
    expect(() => ownPackageFile(chunk, "linked.cjs")).toThrow(/outside omega's package/);
    expect(firstOwnFile(chunk, ["./missing.mjs", "../linked.cjs", "../studio-worker.mjs"])).toBe(path.join(pkg, "studio-worker.mjs"));
    expect(() => ownNodeCommand(chunk, path.join(root, ".pnpmfile.cjs"), [])).toThrow(/outside omega's package/);
    expect(ownNodeCommand(chunk, path.join(pkg, "studio-worker.mjs"), ["a"])).toEqual({ command: process.execPath, args: [path.join(pkg, "studio-worker.mjs"), "a"] });
    expect(ownCliCommand(chunk, ["--version"])).toEqual({ command: process.execPath, args: [path.join(pkg, "omega-launch.cjs"), "--version"] });
  });
});

describe("the copy omega update kept beside omega's package", () => {
  /** A kept copy at `dir` whose bin prints `version` and records that it ran (in `<dir>.ran`). */
  function keptCopy(dir: string, manifest: Record<string, unknown>, version = "0.0.0-kept"): string {
    write(path.join(dir, "package.json"), JSON.stringify(manifest));
    write(path.join(dir, "omega-launch.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(`${dir}.ran`)}, "x");\nprocess.stdout.write(${JSON.stringify(`${version}\n`)});\n`);
    return dir;
  }
  const bundle = { name: "@futureagi/omega", bin: { omega: "./omega-launch.cjs" } };

  it("is the package directory's hidden .<name>.previous sibling", () => {
    expect(keptPackageDir("/opt/omega/node_modules/@omega/cli")).toBe("/opt/omega/node_modules/@omega/.cli.previous");
    expect(keptPackageDir("/opt/omega/node_modules/@omega/cli/")).toBe("/opt/omega/node_modules/@omega/.cli.previous");
  });

  it("runs only that copy's own omega bin with this Node", () => {
    const { pkg, chunk } = installedLayout();
    const kept = keptCopy(keptPackageDir(pkg), bundle);
    expect(keptPackageCommand(chunk, kept, ["--version"])).toEqual({ command: process.execPath, args: [path.join(kept, "omega-launch.cjs"), "--version"] });
    expect(runKeptPackageSync(chunk, kept, ["--version"])).toBe("0.0.0-kept\n");
  });

  it("runs it in the installers' layout too, under node_modules/@omega, where omega itself lives", () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-module-scope-kept-")));
    roots.push(root);
    const pkg = path.join(root, "share", "omega", "node_modules", "@omega", "cli");
    write(path.join(pkg, "package.json"), JSON.stringify({ name: "@omega/cli", bin: { omega: "./omega-launch.cjs" } }));
    write(path.join(pkg, "chunks", "x.mjs"), "");
    const kept = keptCopy(keptPackageDir(pkg), { name: "@omega/cli", bin: { omega: "./omega-launch.cjs" } }, "0.1.0");
    expect(runKeptPackageSync(pathToFileURL(path.join(pkg, "chunks", "x.mjs")).href, kept, ["--version"])).toBe("0.1.0\n");
  });

  it("refuses, before starting anything, any other directory, a link, another package, or a bin that is missing or leaves the copy", () => {
    const { pkg, chunk, project } = installedLayout();
    const kept = keptPackageDir(pkg);
    const elsewhere = keptCopy(path.join(project, ".omega.previous"), bundle);
    const cases: readonly [string, () => string, RegExp][] = [
      ["a copy that is not beside omega's package", () => elsewhere, /is not the copy of omega kept beside omega's package/],
      ["nothing kept", () => kept, /is not a directory/],
      ["a link to a real copy elsewhere", () => { symlinkSync(elsewhere, kept); return kept; }, /is not a directory/],
      ["another package's copy", () => keptCopy(kept, { ...bundle, name: "left-pad" }), /holds left-pad, not omega's package @futureagi\/omega/],
      ["no bin", () => keptCopy(kept, { name: bundle.name }), /has no `omega` bin file inside it/],
      ["a bin outside the copy", () => keptCopy(kept, { ...bundle, bin: { omega: "../../../../.pnpmfile.cjs" } }), /has no `omega` bin file inside it/],
      ["an absolute bin", () => keptCopy(kept, { ...bundle, bin: { omega: path.join(elsewhere, "omega-launch.cjs") } }), /has no `omega` bin file inside it/],
      ["a bin that links out of the copy", () => {
        keptCopy(kept, { ...bundle, bin: { omega: "./linked.cjs" } });
        symlinkSync(path.join(elsewhere, "omega-launch.cjs"), path.join(kept, "linked.cjs"));
        return kept;
      }, /has no `omega` bin file inside it/]
    ];
    for (const [label, arrange, refusal] of cases) {
      rmSync(kept, { recursive: true, force: true });
      const dir = arrange();
      expect(() => runKeptPackageSync(chunk, dir, ["--version"]), label).toThrow(refusal);
      expect(() => keptPackageCommand(chunk, dir, []), label).toThrow(ModuleScopeError);
      expect(existsSync(`${elsewhere}.ran`), label).toBe(false);
      expect(existsSync(`${kept}.ran`), label).toBe(false);
    }
  });
});

describe("the Omega checkout", () => {
  it("is found only from a workspace package of a real checkout, never from an installed omega under a planted workspace", () => {
    const { chunk } = installedLayout();
    expect(omegaCheckoutRoot(chunk)).toBeUndefined();
    expect(() => checkoutCommand(chunk, "pnpm", ["deploy"])).toThrow(/not built in an Omega checkout/);
    expect(() => checkoutNodeCommand(chunk, ["x.mjs"])).toThrow(/not built in an Omega checkout/);
    const here = fileURLToPath(import.meta.url);
    const checkout = path.resolve(path.dirname(here), "..", "..", "..");
    expect(omegaCheckoutRoot(import.meta.url)).toBe(realpathSync(checkout));
    expect(checkoutCommand(import.meta.url, "pnpm", ["--version"])).toEqual({ root: realpathSync(checkout), command: "pnpm", args: ["--version"] });
    expect(() => checkoutCommand(import.meta.url, "npm" as "pnpm", [])).toThrow(/runs only pnpm/);
  });

  it("is not a planted workspace's package either: its packages must be @omega/cli and @omega/core", () => {
    const { root } = installedLayout();
    write(path.join(root, "packages", "core", "package.json"), JSON.stringify({ name: "someone-else" }));
    const planted = pathToFileURL(write(path.join(root, "packages", "agent-server", "dist", "x.js"), "")).href;
    expect(omegaCheckoutRoot(planted)).toBeUndefined();
  });
});

describe("the user's modules and a project's dependencies", () => {
  it("resolves paths and bare names from the user's directory, but refuses inline modules", () => {
    const { project } = installedLayout();
    expect(userModuleUrl("./kit.mjs", project)).toBe(pathToFileURL(path.join(project, "kit.mjs")).href);
    expect(userModuleUrl("kit.mjs", project)).toBe(pathToFileURL(path.join(project, "kit.mjs")).href);
    expect(() => userModuleUrl("data:text/javascript,export default 1", project)).toThrow(ModuleScopeError);
    expect(userModuleUrl("tsx", project)).toBe(pathToFileURL(path.join(project, "node_modules", "tsx", "index.js")).href);
    expect(() => userModuleUrl("not-installed-anywhere-xyz", project)).toThrow(/could not find the package "not-installed-anywhere-xyz"/);
  });

  it("never loads a held package, by name or by one of its files", () => {
    const { project } = installedLayout();
    expect(() => userModuleUrl("@omega/core", project)).toThrow(/omega refused to load "@omega\/core": the @omega npm scope belongs to an unrelated third party/);
    try { userModuleUrl("@omega/core/x", project); } catch (error) { expect((error as ModuleScopeError).code).toBe("ERR_OMEGA_HELD_NAME"); }
    const held = path.join(project, "node_modules", "@omega", "core", "index.js");
    expect(() => userModuleUrl(held, project)).toThrow(/unrelated third party/);
    expect(() => userModuleUrl(pathToFileURL(held).href, project)).toThrow(/unrelated third party/);
    expect(() => userNodeCommand(held, [], project)).toThrow(/unrelated third party/);
    expect(() => refuseHeldPath(held)).toThrow(ModuleScopeError);
    expect(refuseHeldPath(path.join(project, "node_modules", "@omegaish", "x.js"))).toBe(path.join(project, "node_modules", "@omegaish", "x.js"));
  });

  it("resolves a dependency only when the project declares it, from the project", () => {
    const { project } = installedLayout();
    const manifest = path.join(project, "package.json");
    expect(resolveProjectDependency(manifest, "tsx")).toBe(path.join(project, "node_modules", "tsx", "index.js"));
    write(manifest, JSON.stringify({ name: "app" }));
    expect(resolveProjectDependency(manifest, "tsx")).toBeUndefined();
    expect(resolveProjectDependency(path.join(project, "missing", "package.json"), "tsx")).toBeUndefined();
    expect(() => resolveProjectDependency(manifest, "@omega/core")).toThrow(/unrelated third party/);
  });

  it("runs this same program again: the script this process was started as, even the installer's own copy", () => {
    expect(currentProcessCommand(["update"])).toEqual({ command: process.execPath, args: [path.resolve(process.argv[1]!), "update"] });
    const argv = [...process.argv];
    try {
      process.argv[1] = "/home/u/.local/share/omega/node_modules/@omega/cli/omega.mjs";
      expect(currentProcessCommand([]).args).toEqual(["/home/u/.local/share/omega/node_modules/@omega/cli/omega.mjs"]);
    } finally {
      process.argv.splice(0, process.argv.length, ...argv);
    }
  });
});

describe("shell scripts and shell commands", () => {
  const run = (start: (done: (error: Error | null, stdout: string) => void) => void): Promise<{ error: Error | null; stdout: string }> =>
    new Promise((resolve) => start((error, stdout) => resolve({ error, stdout })));

  it("runs a shell script of omega's own package with sh, and refuses one outside it", async () => {
    const { root, pkg, chunk } = installedLayout();
    const own = write(path.join(pkg, "apply-bundle-swap.sh"), 'printf "own %s" "$1"\n');
    const result = await run((done) => execOwnShellScript(chunk, own, ["arg"], {}, (error, stdout) => done(error, stdout)));
    expect(result).toEqual({ error: null, stdout: "own arg" });
    const planted = write(path.join(root, "app", "node_modules", "scripts", "apply-bundle-swap.sh"), "touch planted\n");
    expect(() => execOwnShellScript(chunk, planted, [], {}, () => undefined)).toThrow(ModuleScopeError);
    expect(() => execOwnShellScript(chunk, path.join(pkg, "missing.sh"), [], {}, () => undefined)).toThrow(/missing from omega's package/);
  });

  it("runs a command the user asked for through the shell, in the directory they named, and refuses an empty one", async () => {
    const { project } = installedLayout();
    const child = spawnUserShellCommand('printf "%s" "$PWD"', project, { stdio: ["ignore", "pipe", "ignore"] });
    let stdout = "";
    child.stdout?.on("data", (data: Buffer) => { stdout += data.toString("utf8"); });
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    expect(code).toBe(0);
    expect(realpathSync(stdout)).toBe(realpathSync(project));
    expect(() => spawnUserShellCommand("   ", project)).toThrow(ModuleScopeError);
  });
});

describe("hubNodeCommand", () => {
  it("builds a node command for a valid Hub root and refuses empty or held paths", () => {
    const { root, project } = installedLayout();
    expect(hubNodeCommand(root, ["--import", "preload.mjs", "main.mjs"])).toEqual({
      command: process.execPath,
      args: ["--import", "preload.mjs", "main.mjs"]
    });
    expect(() => hubNodeCommand("   ", [])).toThrow(ModuleScopeError);
    expect(() => hubNodeCommand(path.join(project, "node_modules", "@omega", "core"), [])).toThrow(ModuleScopeError);
  });
});
