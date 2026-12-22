// walk depui3 step 8: through the real front server (startAgentServer), omega serve asks Docker whether an unmanaged live
// local deployment's container runs. A container Docker says is gone (no such container) or not running (exited) reads unknown
// with `container: "gone"`; a Docker daemon that does not answer reads unknown with no key; a running one reads live.
//
// Evidence class: the real serve wiring against a FAKE docker at the process boundary (OMEGA_DOCKER_BIN, a node script that logs
// its argv and answers `container inspect` by container name). No real Docker, no network, no token read.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { writeLocalRecord, type LocalDeploymentRecord, type LocalRevision } from "../deploy/local-record.js";
import { startAgentServer } from "./agent-server.js";

const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SERVE_TOKEN = "synthetic-container-wiring-serve-token-0000000";
const NAMES = ["dark", "exited", "gone", "up"] as const;
let dir: string, log: string, serve: Awaited<ReturnType<typeof startAgentServer>>;
let before: string | undefined;

/** A fake docker: logs argv; `container inspect` answers by the container's name (omega-deploy-<name>-r1). */
function fakeDocker(at: string): string {
  // .cjs: this package is an ES module package, so a script under it with no extension would load as an ES module.
  const binary = path.join(at, "docker.cjs");
  writeFileSync(binary, `#!${process.execPath}
const fs = require("node:fs");
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv }) + "\\n");
if (argv[0] === "container" && argv[1] === "inspect") {
  const ref = argv[argv.length - 1];
  if (ref === "omega-deploy-up-r1") { process.stdout.write("running\\n"); process.exit(0); }
  if (ref === "omega-deploy-exited-r1") { process.stdout.write("exited\\n"); process.exit(0); }
  if (ref === "omega-deploy-dark-r1") { process.stderr.write("Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\\n"); process.exit(1); }
  process.stderr.write("Error: No such container: " + ref + "\\n"); process.exit(1);
}
process.stderr.write("unexpected docker call\\n");
process.exit(2);
`, { mode: 0o755 });
  return binary;
}

function record(name: string): LocalDeploymentRecord {
  const revision = { revision: 1, image: `omega-deploy-${name}:r1`, container: `omega-deploy-${name}-r1`, createdAt: "2026-11-29T09:00:00.000Z", status: "live",
    bundleSha256: "1".repeat(64), contentSha256: "c".repeat(64) } as LocalRevision;
  return { schema: "omega-local-deployment/1", name, prefix: "omega-deploy", port: 18_795, volume: `omega-deploy-${name}-data`, studio: true, current: 1, revisions: [revision] } as LocalDeploymentRecord;
}

beforeAll(async () => {
  await mkdir(SCRATCH, { recursive: true });
  dir = await mkdtemp(path.join(SCRATCH, "local-deployments-container-wiring-"));
  log = path.join(dir, "docker.log");
  const root = path.join(dir, "project");
  await cp(FIXTURE, root, { recursive: true });
  for (const name of NAMES) writeLocalRecord(root, record(name), 0);
  before = process.env.OMEGA_DOCKER_BIN;
  // spawnDocker reads OMEGA_DOCKER_BIN from this process's environment when each read runs.
  process.env.OMEGA_DOCKER_BIN = fakeDocker(dir);
  serve = await startAgentServer({ projectPath: root, port: 0, token: SERVE_TOKEN, storePath: path.join(dir, "serve.sqlite"), graceMs: 100,
    env: { ...process.env, OMEGA_RUN_SOURCE: "check", OMEGA_DEPLOYMENT_STOPPED: "" } });
}, 120_000);

afterAll(async () => {
  await serve?.close();
  if (before === undefined) delete process.env.OMEGA_DOCKER_BIN; else process.env.OMEGA_DOCKER_BIN = before;
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
});

async function get(pathname: string): Promise<Record<string, unknown> | Array<Record<string, unknown>>> {
  const response = await fetch(`${serve.url}${pathname}`, { headers: { authorization: `Bearer ${SERVE_TOKEN}` } });
  expect(response.status, pathname).toBe(200);
  return await response.json() as Record<string, unknown>;
}
const calls = (): string[][] => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((line) => line !== "").map((line) => (JSON.parse(line) as { argv: string[] }).argv) : [];

it("CONTAINER-WIRING: gone and exited read unknown with container gone, a daemon error unknown with no key, a running container live", { timeout: 60_000 }, async () => {
  const list = await get("/studio/v1/deployments") as Array<Record<string, unknown>>;
  expect(list.map((row) => [row.name, row.status, row.container])).toEqual([["dark", "unknown", undefined], ["exited", "unknown", "gone"], ["gone", "unknown", "gone"], ["up", "live", undefined]]);
  expect(Object.hasOwn(list[0]!, "container")).toBe(false);
  expect(Object.hasOwn(list[3]!, "container")).toBe(false);
  for (const name of NAMES) {
    const detail = await get(`/studio/v1/deployments/${name}`) as Record<string, unknown>;
    expect(detail, name).toMatchObject({ name, status: name === "up" ? "live" : "unknown" });
    expect(Object.hasOwn(detail, "container"), name).toBe(name === "gone" || name === "exited");
  }
  const argv = calls();
  expect(argv.length).toBe(NAMES.length * 2);
  for (const call of argv) expect(call.slice(0, 4)).toEqual(["container", "inspect", "--format", "{{.State.Status}}"]);
  expect([...new Set(argv.map((call) => call[4]))].sort()).toEqual(NAMES.map((name) => `omega-deploy-${name}-r1`));
});
