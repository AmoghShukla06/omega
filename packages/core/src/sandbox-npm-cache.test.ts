import { accessSync, constants as fsConstants, existsSync, readdirSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { LocalSandbox, MACOS_SEATBELT_EXECUTABLE, type LocalSandboxPolicy } from "./index.js";

// Learn-repeat curve, cart family (LR-N4): in the chat's confined shell, `npm run build && npm test`
// printed "# pass 4 # fail 0" and then exited 255 with "npm ERR! code EPERM ... mkdir <HOME>/.npm" and the
// advice to run `sudo chown -R` on it. A confined command may write the root and the sandbox's own temp
// directory only, and npm keeps its cache and logs in $HOME/.npm. npm 9 fails the run when its update check
// cannot cache the registry's answer there; npm 10 and 11 drop their debug log without a word and still ask
// the registry. Each npm run here gets a fresh HOME outside every writable root, and a stand-in registry on
// 127.0.0.1 that records what reaches it: no request leaves this machine. The HOME lives in this package's
// git-ignored node_modules/.cache, not under the OS temp directory, which a confined command could write
// before each sandbox had a temp directory of its own (the curve's HOME was not under it either).

const SEATBELT = process.platform === "darwin" && existsSync(MACOS_SEATBELT_EXECUTABLE);
const NPM_ON_PATH = (process.env["PATH"] ?? "").split(path.delimiter).some((directory) => {
  if (directory === "") return false;
  try {
    accessSync(path.join(directory, "npm"), fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
});

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const HOME_PARENT = path.join(PACKAGE_DIR, "node_modules", ".cache");
const created: string[] = [];
const sandboxes: LocalSandbox[] = [];
const registryRequests: string[] = [];
let registry: Server;
let registryUrl = "";

beforeAll(async () => {
  // Answers every package with one version, as a registry would, so an npm that asks caches the answer.
  registry = createServer((request, response) => {
    registryRequests.push(`${request.method} ${request.url}`);
    const name = decodeURIComponent((request.url ?? "/").slice(1).split("/")[0] ?? "");
    const version = { name, version: "1.0.0", dist: { tarball: `${registryUrl}${name}/-/${name}-1.0.0.tgz` } };
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ name, "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": version } }));
  });
  await new Promise<void>((resolve) => registry.listen(0, "127.0.0.1", resolve));
  registryUrl = `http://127.0.0.1:${(registry.address() as { port: number }).port}/`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => registry.close(() => resolve()));
});

afterEach(async () => {
  for (const sandbox of sandboxes.splice(0)) await sandbox.dispose?.();
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
  registryRequests.splice(0);
});

async function directory(label: string): Promise<string> {
  const made = await mkdtemp(path.join(tmpdir(), `omega-npm-${label}-`));
  created.push(made);
  return made;
}

/** A fresh HOME that no writable root covers. */
async function freshHome(): Promise<string> {
  await mkdir(HOME_PARENT, { recursive: true });
  const made = await mkdtemp(path.join(HOME_PARENT, "omega-npm-home-"));
  created.push(made);
  return made;
}

/** A package whose `npm test` runs node's test runner on one test file. */
async function fixturePackage(passes: boolean): Promise<string> {
  const root = await directory("root");
  await mkdir(path.join(root, "test"));
  await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "npm-cache-fixture", version: "1.0.0", private: true, scripts: { test: "node --test" } }));
  await writeFile(
    path.join(root, "test", "cart.test.mjs"),
    `import test from "node:test";\nimport assert from "node:assert/strict";\ntest("a plain cart is taxed", () => { assert.equal(1 + 1, ${passes ? 2 : 3}); });\n`
  );
  return root;
}

function sandbox(root: string, home: string, extra: Partial<LocalSandboxPolicy> = {}): LocalSandbox {
  const { env, ...rest } = extra;
  const made = new LocalSandbox({
    mode: "local",
    root,
    inheritEnv: false,
    confineShell: "auto",
    ...rest,
    env: { HOME: home, npm_config_registry: registryUrl, ...env }
  });
  sandboxes.push(made);
  return made;
}

const NPM_VARIABLES = ["npm_config_cache", "npm_config_update_notifier", "NPM_CONFIG_CACHE"];
const printNpmVariables = {
  command: process.execPath,
  args: ["-e", `const out = {}; for (const name of ${JSON.stringify(NPM_VARIABLES)}) out[name] = process.env[name] ?? null; process.stdout.write(JSON.stringify(out));`]
};

async function npmVariables(made: LocalSandbox): Promise<Record<string, string | null>> {
  const result = await made.run(printNpmVariables);
  expect(result.exitCode, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as Record<string, string | null>;
}

/** The debug logs npm left under a cache directory (`<cache>/_logs/*-debug-*.log`). */
function npmLogs(cache: string): string[] {
  const logs = path.join(cache, "_logs");
  return existsSync(logs) ? readdirSync(logs).filter((name) => name.endsWith(".log") && statSync(path.join(logs, name)).size > 0) : [];
}

describe.runIf(SEATBELT && NPM_ON_PATH)("npm in a confined LocalSandbox with a fresh HOME (macOS seatbelt)", () => {
  it("a package whose test script passes exits 0 with no EPERM text, its cache in the sandbox's temp directory", async () => {
    const home = await freshHome();
    const made = sandbox(await fixturePackage(true), home);
    const result = await made.run({ command: "bash", args: ["-lc", "npm test"], timeoutMs: 120_000 });
    const output = `${result.stdout}\n${result.stderr}`;
    expect(made.describeConfinement().shell.writeConfinement).toBe("enforced");
    expect(result.exitCode, output).toBe(0);
    expect(output).toMatch(/^(?:#|ℹ) pass 1$/mu);
    expect(output).toMatch(/^(?:#|ℹ) fail 0$/mu);
    expect(output).not.toMatch(/EPERM|sudo chown/);
    // npm could keep its log, and asked no registry whether a newer npm exists.
    const temp = made.describeTempDirectory().path!;
    expect(npmLogs(path.join(temp, "npm-cache")).length, `no npm log under ${temp}/npm-cache`).toBeGreaterThan(0);
    expect(registryRequests).toEqual([]);
    expect(await readdir(home)).toEqual([]);
  }, 150_000);

  it("a failing test script returns the runner's own exit code, with no EPERM text", async () => {
    const made = sandbox(await fixturePackage(false), await freshHome());
    const result = await made.run({ command: "bash", args: ["-lc", "npm test"], timeoutMs: 120_000 });
    const output = `${result.stdout}\n${result.stderr}`;
    // `node --test` exits 1 when a test fails; npm passes that on.
    expect(result.exitCode, output).toBe(1);
    expect(output).toMatch(/^(?:#|ℹ) fail 1$/mu);
    expect(output).not.toMatch(/EPERM|sudo chown/);
    expect(npmLogs(path.join(made.describeTempDirectory().path!, "npm-cache")).length).toBeGreaterThan(0);
    expect(registryRequests).toEqual([]);
  }, 150_000);

  it("points npm_config_cache into the temp directory and turns the update check off, admitting no new write path", async () => {
    const root = await fixturePackage(true);
    const home = await freshHome();
    const made = sandbox(root, home);
    const variables = await npmVariables(made);
    const temp = made.describeTempDirectory().path!;
    expect(variables).toEqual({ npm_config_cache: path.join(temp, "npm-cache"), npm_config_update_notifier: "false", NPM_CONFIG_CACHE: null });
    const roots = made.describeConfinement().shell.writableRoots;
    expect([...roots].sort()).toEqual([await realpath(root), await realpath(temp)].sort());
    const blocked = await made.run({ command: "mkdir", args: [path.join(home, ".npm")] });
    expect(blocked.exitCode).not.toBe(0);
    expect(blocked.stderr).toMatch(/Operation not permitted/);
  });

  it("leaves an operator-set npm_config_cache alone, from the policy's env or, in any letter case, the command's env", async () => {
    const root = await fixturePackage(true);
    const operatorCache = path.join(root, ".npm-operator-cache");
    const made = sandbox(root, await freshHome(), { env: { npm_config_cache: operatorCache } });
    expect(await npmVariables(made)).toEqual({ npm_config_cache: operatorCache, npm_config_update_notifier: null, NPM_CONFIG_CACHE: null });
    const result = await made.run({ command: "npm", args: ["test"], timeoutMs: 120_000 });
    expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(npmLogs(operatorCache).length).toBeGreaterThan(0);
    expect(existsSync(path.join(made.describeTempDirectory().path!, "npm-cache"))).toBe(false);

    const upper = sandbox(root, await freshHome());
    const result2 = await upper.run({ ...printNpmVariables, env: { NPM_CONFIG_CACHE: operatorCache } });
    expect(JSON.parse(result2.stdout)).toEqual({ npm_config_cache: null, npm_config_update_notifier: null, NPM_CONFIG_CACHE: operatorCache });
  }, 150_000);

  it("keeps an npm_config_update_notifier the environment names, in any letter case, and still moves the cache", async () => {
    const root = await fixturePackage(true);
    const kept = sandbox(root, await freshHome(), { env: { npm_config_update_notifier: "true" } });
    const variables = await npmVariables(kept);
    expect(variables).toEqual({ npm_config_cache: path.join(kept.describeTempDirectory().path!, "npm-cache"), npm_config_update_notifier: "true", NPM_CONFIG_CACHE: null });

    const upper = sandbox(root, await freshHome());
    const printed = await upper.run({
      command: process.execPath,
      args: ["-e", "const e = process.env; process.stdout.write(JSON.stringify({ cache: e.npm_config_cache ?? null, lower: e.npm_config_update_notifier ?? null, upper: e.NPM_CONFIG_UPDATE_NOTIFIER ?? null }));"],
      env: { NPM_CONFIG_UPDATE_NOTIFIER: "true" }
    });
    expect(printed.exitCode, printed.stderr).toBe(0);
    expect(JSON.parse(printed.stdout)).toEqual({ cache: path.join(upper.describeTempDirectory().path!, "npm-cache"), lower: null, upper: "true" });
  });

  it("sets nothing when a writable root admits $HOME/.npm: extraWritablePaths, or a HOME inside the root", async () => {
    const root = await fixturePackage(true);
    const home = await freshHome();
    await mkdir(path.join(home, ".npm"));
    const admitted = sandbox(root, home, { extraWritablePaths: [path.join(home, ".npm")] });
    expect(await npmVariables(admitted)).toEqual({ npm_config_cache: null, npm_config_update_notifier: null, NPM_CONFIG_CACHE: null });
    const result = await admitted.run({ command: "npm", args: ["test"], timeoutMs: 120_000 });
    expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(npmLogs(path.join(home, ".npm")).length).toBeGreaterThan(0);

    const inside = sandbox(root, path.join(root, "home"));
    expect(await npmVariables(inside)).toEqual({ npm_config_cache: null, npm_config_update_notifier: null, NPM_CONFIG_CACHE: null });
  }, 150_000);

  it("sets nothing with tempDirectory \"shared\": there is no temp directory of the sandbox's own", async () => {
    const made = sandbox(await fixturePackage(true), await freshHome(), { tempDirectory: "shared" });
    expect(await npmVariables(made)).toEqual({ npm_config_cache: null, npm_config_update_notifier: null, NPM_CONFIG_CACHE: null });
  });
});

describe("npm variables without active shell confinement (every host)", () => {
  it("sets nothing with confineShell \"off\", or \"auto\" on a host with no mechanism", async () => {
    const off = sandbox(await fixturePackage(true), await freshHome(), { confineShell: "off" });
    expect(await npmVariables(off)).toEqual({ npm_config_cache: null, npm_config_update_notifier: null, NPM_CONFIG_CACHE: null });
    if (!SEATBELT) {
      const auto = sandbox(await fixturePackage(true), await freshHome());
      if (auto.describeConfinement().shell.writeConfinement === "unenforced") {
        expect(await npmVariables(auto)).toEqual({ npm_config_cache: null, npm_config_update_notifier: null, NPM_CONFIG_CACHE: null });
      }
    }
  });
});
