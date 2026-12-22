// 1d (RL): a redeploy keeps the record's stop, so the new revision comes up stopped. The deploy says so, in text and in --json:
// who stopped it, when and why, that new runs are refused, and the start that clears it. Mocked local Docker (deploy-local-environments
// harness); the mocked deploy leaves the record as the real one does when it carries a stop over (the new revision live, the stop kept).
import { mkdirSync, writeFileSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readLocalRecord, type LocalDeploymentRecord } from "@omega/agent-server";
import { deployCommand, type DeployCommandIo } from "./deploy-command.js";

const docker = vi.hoisted(() => ({ deploy: vi.fn(), status: vi.fn() }));
vi.mock("./deploy-watch.js", () => ({ watchLocalDeploy: vi.fn() }));
vi.mock("@omega/agent-server", async (original) => ({ ...await original<typeof import("@omega/agent-server")>(),
  deployLocalDocker: docker.deploy, localDockerStatus: docker.status }));
const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const NAME = "serve-fixture", PREFIX = "omega-deploy";
const STOP = { at: "2026-11-19T10:00:00.000Z", by: "token", reason: "incident 42", cancelInFlight: true };
let root: string;

const revision = (n: number, status: "live" | "replaced") => ({ revision: n, container: `${PREFIX}-${NAME}-r${n}`, image: `${PREFIX}-${NAME}:r${n}`, status,
  environment: { env: {}, secrets: [] }, bundleSha256: "ab".repeat(32), contentSha256: "cd".repeat(32), createdAt: `2026-11-0${n}T00:00:00.000Z` });
const record = (current: number, revisions: ReturnType<typeof revision>[], stopped?: typeof STOP): LocalDeploymentRecord => ({
  schema: "omega-local-deployment/1", name: NAME, prefix: PREFIX, port: 18710, volume: `${PREFIX}-${NAME}-data`, studio: false, current,
  revisions, ...(stopped === undefined ? {} : { stopped })
} as unknown as LocalDeploymentRecord);
const deployed = (n: number, previous: number | null) => ({ name: NAME, url: "http://127.0.0.1:18710", revision: n, previousRevision: previous, entries: [],
  studioUrl: null, tokenFile: path.join(root, "token"), container: `${PREFIX}-${NAME}-r${n}`, image: `${PREFIX}-${NAME}:r${n}`, volume: `${PREFIX}-${NAME}-data` });

beforeEach(async () => {
  vi.resetAllMocks();
  root = await mkdtemp(path.join(tmpdir(), "omega-cli-redeploy-stopped-"));
  await cp(FIXTURE, root, { recursive: true });
  docker.status.mockImplementation(({ projectRoot, name }) => {
    const item = readLocalRecord(projectRoot, name);
    return item === undefined ? undefined : { record: item, state: "running", health: { status: 200, body: {} }, url: `http://127.0.0.1:${item.port}` };
  });
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected fetch"); }));
});
afterEach(async () => { vi.unstubAllGlobals(); await rm(root, { recursive: true, force: true }); });

async function run(args: readonly string[]) {
  const out: string[] = [], err: string[] = [];
  const io: DeployCommandIo = { print: (line) => out.push(line), printError: (line) => err.push(line), env: {} };
  const code = await deployCommand([...args, "--local-docker", "--project", root], io);
  return { code, out: out.join("\n"), err: err.join("\n") };
}
/** The deploy as the real one writes it: the new revision live, the record's stop carried over. */
function redeployKeeping(stop: typeof STOP | undefined, previous: number | null) {
  docker.deploy.mockImplementation(async () => {
    const directory = path.join(root, ".omega", "deploy", "local", NAME);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, "deployment.json"), JSON.stringify(record(2, previous === null ? [revision(2, "live")] : [revision(1, "replaced"), revision(2, "live")], stop)));
    return deployed(2, previous);
  });
}
const START = () => `omega deploy start --local-docker --project ${root} --name ${NAME}`;

it("REDEPLOY-STOPPED-TEXT: a redeploy that replaced a revision says it came back stopped, by whom, and the start that clears it", async () => {
  redeployKeeping(STOP, 1);
  const result = await run([]);
  expect(result.code, result.err).toBe(0);
  expect(result.out).toContain(`Deployed ${NAME} revision 2 to local Docker (replaced revision 1)`);
  expect(result.out).toContain("It came back stopped: stopped at 2026-11-19T10:00:00.000Z by the deployment token (Studio or the API): incident 42. New runs are refused.");
  expect(result.out).toContain(`Start it with: ${START()} --yes (it asks for --yes: that was an emergency stop)`);
});

it("REDEPLOY-STOPPED-FIRST: the full first-deploy block says it too", async () => {
  redeployKeeping(STOP, null);
  const result = await run([]);
  expect(result.code, result.err).toBe(0);
  expect(result.out).toContain("It came back stopped: stopped at 2026-11-19T10:00:00.000Z by the deployment token (Studio or the API): incident 42. New runs are refused.");
});

it("REDEPLOY-STOPPED-JSON: --json carries the stop: when, who (recorded and named), why, emergency, and the start command", async () => {
  redeployKeeping(STOP, 1);
  const result = await run(["--json"]);
  expect(result.code, result.err).toBe(0);
  const json = JSON.parse(result.out) as Record<string, unknown>;
  expect(json).toMatchObject({ name: NAME, revision: 2, stopped: { at: STOP.at, by: "token", actorDisplayName: "the deployment token (Studio or the API)",
    reason: "incident 42", emergency: true, start: `${START()} --yes` } });
});

it("REDEPLOY-NOT-STOPPED: a redeploy of a running deployment says nothing about a stop, in text or JSON", async () => {
  redeployKeeping(undefined, 1);
  const text = await run([]);
  expect(text.code, text.err).toBe(0);
  expect(text.out).not.toContain("came back stopped");
  redeployKeeping(undefined, 1);
  const json = JSON.parse((await run(["--json"])).out) as Record<string, unknown>;
  expect(Object.hasOwn(json, "stopped")).toBe(false);
});

it("REDEPLOY-STOPPED-OWN: the CLI's own plain stop needs no --yes, and the start line says so", async () => {
  redeployKeeping({ at: STOP.at, by: "omega deploy", reason: "maintenance", cancelInFlight: false }, 1);
  const result = await run([]);
  expect(result.code, result.err).toBe(0);
  expect(result.out).toContain("It came back stopped: stopped at 2026-11-19T10:00:00.000Z by omega deploy (the command line): maintenance. New runs are refused.");
  expect(result.out).toContain(`Start it with: ${START()}`);
  expect(result.out).not.toContain(`${START()} --yes`);
});
