// The local Docker summary's "Details:" line names where the rest of the summary is documented. An installed omega (a
// release or the installer bundle) ships no docs folder, so it names the public docs page; a checkout names the page in
// the repository (deploy-init-summary.test.ts). Synthetic origins and a synthetic deployer: nothing here talks to Docker.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectCliOrigin, type CliOrigin } from "./cli-origin.js";
import { deployCommand } from "./deploy-command.js";
import { initCommand } from "./init-command.js";

vi.mock("./cli-origin.js", () => ({ detectCliOrigin: vi.fn() }));
const seam = vi.hoisted(() => ({ deploy: vi.fn(), proven: vi.fn() }));
vi.mock("@omega/agent-server", async () => ({
  ...await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server"),
  deployLocalDocker: seam.deploy, revisionNamesProvenHere: seam.proven
}));

const RELEASE: CliOrigin = { kind: "release", identity: { name: "@synthetic/omega", corePackage: "@synthetic/omega-core", version: "1.2.3" } };
const BUNDLE: CliOrigin = { kind: "bundle", version: "1.2.3", manifestDir: "/synthetic/bundle" };
const PUBLIC_PAGE = "https://docs.futureagi.com/docs/omega/reference/cli/deploy#the-local-docker-summary";
const NAME = "demo";
const URL = "http://127.0.0.1:32995";

let base = "";
let cwd = "";
beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-deploy-installed-docs-")));
  cwd = process.cwd();
  process.chdir(base);
  for (const fn of Object.values(seam)) fn.mockReset();
  seam.proven.mockResolvedValue(true);
  vi.stubEnv("OMEGA_HOME", path.join(base, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_INIT_CORE_DEPENDENCY", "");
});
afterEach(() => {
  process.chdir(cwd);
  vi.unstubAllEnvs(); vi.clearAllMocks();
  rmSync(base, { recursive: true, force: true });
});

async function initDemo(): Promise<string> {
  let stderr = "";
  const code = await initCommand([NAME], {
    stdout: { write: () => undefined }, stderr: { write: (chunk: string) => void (stderr += chunk) },
    sandboxNetworkHost: { platform: "darwin", hasExecutable: () => true }, pnpmVersion: () => "10.12.1"
  } as Parameters<typeof initCommand>[1]);
  expect(code, stderr).toBe(0);
  const dir = path.join(base, NAME);
  const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const packages: Record<string, unknown> = {
    "": { name: NAME, dependencies: pkg.dependencies ?? {}, devDependencies: pkg.devDependencies ?? {} }
  };
  for (const [dep, ver] of Object.entries({ ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) })) {
    packages[`node_modules/${dep}`] = { version: ver.replace(/^[~^]/, "") };
  }
  writeFileSync(path.join(dir, "package-lock.json"), JSON.stringify({ name: NAME, lockfileVersion: 3, packages }) + "\n");
  return dir;
}

async function deploy(dir: string): Promise<{ code: number; out: string[]; err: string[] }> {
  const tokenFile = path.join(dir, ".omega", "deploy", "local", NAME, "token");
  mkdirSync(path.dirname(tokenFile), { recursive: true });
  writeFileSync(tokenFile, `Tk3_-${"q".repeat(38)}\n`, { mode: 0o600 });
  seam.deploy.mockResolvedValue({ name: NAME, revision: 1, previousRevision: null, url: URL, tokenFile, studioUrl: `${URL}/`,
    container: "omega-deploy-demo-r1", image: "omega-deploy-demo:r1", volume: "omega-deploy-demo-data",
    entries: [{ id: "agent", status: "ready", error: null }],
    bundle: { files: 6, sha256: "6a343f0e60be".padEnd(64, "0"), excluded: [{ path: ".omega/", reason: "local state" }] } });
  const out: string[] = [], err: string[] = [];
  const code = await deployCommand(["--local-docker", "--project", dir, "--name", NAME],
    { print: (line: string) => { out.push(...line.split("\n")); }, printError: (line: string) => { err.push(line); }, env: {} });
  return { code, out, err };
}

describe("the local Docker summary from an installed omega", () => {
  for (const [label, origin] of [["a release CLI", RELEASE], ["the installer bundle", BUNDLE]] as const) {
    it(`${label}: the Details line names the public docs page and no line names the docs folder`, async () => {
      vi.mocked(detectCliOrigin).mockReturnValue(origin);
      const dir = await initDemo();
      const { code, out, err } = await deploy(dir);
      expect(code, err.join("\n")).toBe(0);
      expect(out).toContain(`Deployed ${NAME} revision 1 to local Docker`);
      expect(out.at(-1)).toBe(`  Details: ${PUBLIC_PAGE}`);
      expect(out.filter((line) => line.includes("docs/public-docs/"))).toEqual([]);
    });
  }
});
