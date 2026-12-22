// walk-lead's Agents QC, step 8: "`omega deploy --local-docker` on a default `omega init` project prints dense wrapped output
// and a sandbox warning." The summary of a first local deploy of an `omega init` project leads with what is live (name,
// revision, URL), then the one line that calls the agent, then three next commands and the docs page for the rest; a default
// init project gets no Sandbox row. A Sandbox row is one short line, printed only when the project's tools can run a command
// and the docker sandbox it asks for cannot run in the container. --json keeps every field. The deployer is a synthetic seam;
// nothing here talks to Docker.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";
import { initCommand } from "./init-command.js";

const seam = vi.hoisted(() => ({ deploy: vi.fn(), proven: vi.fn() }));
vi.mock("@omega/agent-server", async () => ({
  ...await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server"),
  deployLocalDocker: seam.deploy, revisionNamesProvenHere: seam.proven
}));

const NAME = "demo";
const URL = "http://127.0.0.1:32995";
/** The sandbox `omega init` writes on a host where a local sandbox cannot hold network "none" (Docker installed). */
const DOCKER_SANDBOX = { mode: "docker", image: "node:22-bookworm", root: ".omega/workspace", network: "none", timeoutMs: 60000, inheritEnv: false, commandAllowlist: ["node", "python3"] };
let base = "";

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-deploy-init-summary-")));
  for (const fn of Object.values(seam)) fn.mockReset();
  seam.proven.mockResolvedValue(true);
  vi.stubEnv("OMEGA_HOME", path.join(base, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs(); vi.restoreAllMocks();
  rmSync(base, { recursive: true, force: true });
});

/** A default `omega init` project, its omega.agent.json asking for the docker sandbox as this host's init writes it. */
async function initProject(): Promise<string> {
  const dir = path.join(base, NAME);
  expect(await initCommand([dir, "--model", "echo", "--json"], {
    stdout: { write: () => undefined }, stderr: { write: () => undefined },
    sandboxNetworkHost: { platform: "darwin", hasExecutable: () => true }, pnpmVersion: () => "10.12.1"
  })).toBe(0);
  const specFile = path.join(dir, "omega.agent.json");
  writeFileSync(specFile, JSON.stringify({ ...JSON.parse(readFileSync(specFile, "utf8")) as object, sandbox: DOCKER_SANDBOX }, null, 2));
  return dir;
}

async function deploy(dir: string, extra: string[] = []): Promise<{ code: number; out: string[]; err: string[]; tokenFile: string }> {
  const tokenFile = path.join(dir, ".omega", "deploy", "local", NAME, "token");
  mkdirSync(path.dirname(tokenFile), { recursive: true });
  writeFileSync(tokenFile, `Tk3_-${"q".repeat(38)}\n`, { mode: 0o600 });
  seam.deploy.mockResolvedValue({ name: NAME, revision: 1, previousRevision: null, url: URL, tokenFile, studioUrl: `${URL}/`,
    container: "omega-deploy-demo-r1", image: "omega-deploy-demo:r1", volume: "omega-deploy-demo-data",
    entries: [{ id: "workflow", status: "ready", error: null }, { id: "agent", status: "ready", error: null }],
    bundle: { files: 18, sha256: "6a343f0e60be".padEnd(64, "0"), excluded: [{ path: ".npmrc", reason: "registry credentials" }, { path: ".omega/", reason: "local state" }, { path: "node_modules/", reason: "dependencies" }] } });
  const out: string[] = [], err: string[] = [];
  const code = await deployCommand(["--local-docker", "--project", dir, "--name", NAME, ...extra],
    { print: (line: string) => { out.push(...line.split("\n")); }, printError: (line: string) => { err.push(line); }, env: {} });
  return { code, out, err, tokenFile };
}

describe("the first local deploy of a default omega init project", () => {
  it("prints what is live, the call line and three next commands, with no Sandbox row", async () => {
    const dir = await initProject();
    const { code, out, tokenFile } = await deploy(dir);
    expect(code).toBe(0);
    const summary = out.slice(out.indexOf(`Deployed ${NAME} revision 1 to local Docker`));
    expect(summary).toEqual([
      `Deployed ${NAME} revision 1 to local Docker`,
      `  URL             ${URL}`,
      "  Call it",
      `    omega runs create --entry agent --input '"Hello"' --wait --server ${URL} --token-file ${tokenFile}`,
      "  Next steps",
      `    omega runs list --server ${URL} --token-file ${tokenFile}`,
      `    omega deploy logs --local-docker --project ${dir} --name ${NAME}`,
      `    omega deploy teardown --local-docker --project ${dir} --name ${NAME}`,
      "  Details: https://docs.futureagi.com/docs/omega/reference/cli/deploy#the-local-docker-summary"
    ]);
    expect(out.some((line) => line.startsWith("  Sandbox"))).toBe(false);
    expect(out.join("\n")).not.toMatch(/tool commands are refused/u);
  });

  it("keeps every field in --json", async () => {
    const dir = await initProject();
    const { code, out, tokenFile } = await deploy(dir, ["--json"]);
    expect(code).toBe(0);
    const value = JSON.parse(out.join("\n")) as Record<string, unknown>;
    expect(value).toMatchObject({ name: NAME, revision: 1, url: URL, tokenFile, studioUrl: `${URL}/`, container: "omega-deploy-demo-r1" });
  });

  it("prints one short Sandbox row when the project's tools run a command the docker sandbox cannot run in the container", async () => {
    const dir = await initProject();
    const tools = path.join(dir, "tools.ts");
    writeFileSync(tools, `${readFileSync(tools, "utf8")}\n// runs a command: await context.sandbox.run({ command: "node", args: ["--version"] });\n`);
    const { code, out } = await deploy(dir);
    expect(code).toBe(0);
    const rows = out.filter((line) => line.startsWith("  Sandbox"));
    expect(rows).toEqual(["  Sandbox         docker cannot run in this container: tool commands are refused"]);
    expect(rows[0]!.length).toBeLessThanOrEqual(80);
    expect(out.indexOf(rows[0]!)).toBeLessThan(out.indexOf("  Call it"));
  });
});
