// What `omega deploy --local-docker` prints and returns holds no token. The deploy ran
// the real deployer here (a scripted docker, a fake served project on 127.0.0.1, a fixed fake token): its lines and
// its --json carry no token bytes and no `#t=`, the Open in Studio link is the bare page, and the token file's path is
// still printed (its contents never are). Also, through main() and the complete
// reference, `omega deploy status|teardown -h` (and --help) print the deploy help page and run nothing.

import { cp, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as server from "@omega/agent-server";
import { main } from "./cli-main.js";
import { resolveSubcommandHelp } from "./cli-subcommand-help.js";
import { deployCommand, deployHelp, type DeployCommandIo } from "./deploy-command.js";

vi.mock("@omega/agent-server", async (original) => ({
  ...await original<typeof import("@omega/agent-server")>(), deployLocalDocker: vi.fn()
}));

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
/** A fixed fake deployment token in the Studio token form (43 base64url characters). Never a real credential. */
const FAKE_TOKEN = "cli18-fake-deploy-token-for-tests-only-0000";
const OK: server.DockerResult = { code: 0, stdout: "", stderr: "" };
const SBOM = { format: "omega-sbom/1", node: "22.23.3", runtime: [{ name: "@omega/cli", version: "0.0.1", license: null }], project: [] };

/** A docker that answers what a first deploy asks: the runtime image is current, the container runs, the SBOM reads. */
function scriptedDocker(): server.DockerRunner {
  const runtime = [{ Id: "sha256:runtime", RepoTags: [], Config: { Env: [], Labels: { [server.RUNTIME_IMAGE_LABEL]: "serve", [server.RUNTIME_CONTRACT_LABEL]: server.RUNTIME_CONTRACT } } }];
  return async (args: readonly string[]) => {
    if (args[0] === "image" && args[1] === "inspect" && args.length === 3 && args[2] === server.DEFAULT_RUNTIME_IMAGE) return { ...OK, stdout: `${JSON.stringify(runtime)}\n` };
    if (args[0] === "container" && args[1] === "inspect") return { ...OK, stdout: "true 0\n" };
    if (args[0] === "run" && args.includes("--rm") && args.includes("cat")) return { ...OK, stdout: `${JSON.stringify(SBOM)}\n` };
    return OK;
  };
}

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (s: string) => { out.push(s); }, printError: (s: string) => { err.push(s); }, env: {} } };
}

/** What `run` writes to stdout (main() and the deploy command write through process.stdout). */
async function stdoutOf(run: () => Promise<unknown>): Promise<string> {
  let out = "";
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => ((out += chunk.toString()), true));
  try { await run(); } finally { write.mockRestore(); }
  return out;
}

let tmp: string;
let project: string;
let fake: Server;
let port: number;

beforeEach(async () => {
  tmp = await realpath(await mkdtemp(path.join(tmpdir(), "omega-cli18-cli-")));
  project = path.join(tmp, "project");
  await cp(FIXTURE, project, { recursive: true });
  fake = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(req.url === "/health" ? JSON.stringify({ status: "ok", worker: "ready", deployment: { name: "sample", revision: 1 } }) : JSON.stringify({ entries: [] }));
  });
  await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
  port = (fake.address() as AddressInfo).port;
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  vi.mocked(server.deployLocalDocker).mockImplementation((options) => actual.deployLocalDocker({ ...options, docker: scriptedDocker() }));
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  await new Promise((resolve) => fake.close(resolve));
  await rm(tmp, { recursive: true, force: true });
});

describe("omega deploy --local-docker prints no token (CLI-18)", () => {
  it.each([false, true])("lines and --json hold no token bytes and no #t=, and the token file's path is printed (json=%s)", async (json) => {
    const tokenFile = server.tokenFileOf(project, "sample");
    // writeServeTokenFile refuses anything but the Studio token form, so the fake is a well-formed token.
    server.writeServeTokenFile(tokenFile, FAKE_TOKEN);
    const c = capture();
    const events: Array<Parameters<NonNullable<DeployCommandIo["onDeploy"]>>[0]> = [];
    const io = { ...c.io, onDeploy: (event: Parameters<NonNullable<DeployCommandIo["onDeploy"]>>[0]) => { events.push(event); } };
    // The scripted docker answers the stop-then-start deployer only, so this pins its output under the --unmanaged opt-out.
    expect(await deployCommand(["--local-docker", "--unmanaged", "--project", project, "--name", "sample", "--port", String(port), ...(json ? ["--json"] : [])], io)).toBe(0);
    expect(events).toEqual([
      { phase: "bundling" }, { phase: "building" }, { phase: "starting" }, { phase: "health" }, { url: `http://127.0.0.1:${port}` }
    ]);
    expect(JSON.stringify(events)).not.toContain(FAKE_TOKEN);
    expect(JSON.stringify(events)).not.toContain(tokenFile);
    const everything = [...c.out, ...c.err].join("\n");
    expect(everything).not.toContain(FAKE_TOKEN);
    expect(everything).not.toContain("#t=");
    expect(c.err).toEqual([]);
    const page = `http://127.0.0.1:${port}/`;
    if (json) {
      expect(c.out).toHaveLength(1);
      const value = JSON.parse(c.out[0]!) as server.LocalDeployment;
      expect(value.studioUrl).toBe(page);
      expect(value.url).toBe(`http://127.0.0.1:${port}`);
      expect(value.tokenFile).toBe(tokenFile);
    } else {
      expect(c.out).toContain(`  Open in Studio  ${page}`);
      expect(c.out).toContain(`  Token file      ${tokenFile} (send its contents as Authorization: Bearer)`);
    }
    // The token file is untouched by the output change: still owner-only.
    expect((await stat(tokenFile)).mode & 0o777).toBe(0o600);
  });
});

describe("omega deploy status|teardown -h through main() (CLI-02)", () => {
  it.each([["status", "-h"], ["teardown", "-h"], ["status", "--help"], ["teardown", "--help"]])(
    "omega deploy %s %s prints the deploy help page, as the complete reference routes it", async (action, flag) => {
      const complete = await stdoutOf(() => main(["help", "--internal"]));
      expect(complete).toContain(`omega deploy ${action} --local-docker`);
      // The shared help layer leaves deploy's sub-commands to deploy's own help (cli-subcommand-help.ts FAMILIES_WITH_OWN_SUBCOMMAND_HELP).
      expect(resolveSubcommandHelp(["deploy", action, flag], complete)).toBeUndefined();
      const out = await stdoutOf(() => main(["deploy", action, flag]));
      // Round 7 (S15): teardown's --help is its own page (deploy-command-help.ts); status keeps the deploy help page.
      expect(out).toBe(`${action === "teardown" ? (await import("./deploy-command-help.js")).teardownHelp() : deployHelp()}\n`);
      expect(server.deployLocalDocker).not.toHaveBeenCalled();
    });
});
