// `omega deploy --local-docker --run-store postgres` with managed revisions (the CLI default): every revision, bootstrap or
// candidate, shares the deployment's ONE Postgres container, volume and password. Scripted docker only (stateful: containers,
// volumes, networks, scripted control endpoint); not a live Docker or Postgres proof.
import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerCallOptions, DockerResult, DockerRunner } from "./docker-runner.js";
import { DEFAULT_RUNTIME_IMAGE, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL, STORE_IN_IMAGE, PROJECT_DIR_IN_IMAGE, CONTAINER_GRACE_MS } from "./dockerfile.js";
import { deployLocalDocker } from "./local-docker.js";
import { teardownLocalDocker } from "./local-docker-ops.js";
import { LABELS, localNames, readControlCredential, readLocalRecord, recordDirectory, tokenFileOf, writeControlCredential } from "./local-record.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { loopbackGateFake } from "./testing/loopback-gate-fake.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const PREFIX = "sdpg";
const NAME = "fixture";
const NAMES = localNames(PREFIX, NAME);
const PG_CONTAINER = `${PREFIX}-${NAME}-pg`;
const PG_VOLUME = `${PREFIX}-${NAME}-pgdata`;
const NETWORK = `${PREFIX}-${NAME}-net`;
// The pin CI already uses for its Postgres service (.github/workflows/ci.yml).
const PG_IMAGE = "postgres:16.15-bookworm@sha256:0ea6700a3b4f0ae6ce746519073558aed4d88a79d8d07622a9a644946c7319c4";
const URL_ENV = "OMEGA_STUDIO_RUN_STORE_URL";
const IMAGE_URI = `registry.example.com/team/agent@sha256:${"b".repeat(64)}`;
const MANAGED_REFUSAL = /managed revisions need a SQLite run store|--unmanaged/i;
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
type Labels = Record<string, string>;
interface Item { labels: Labels; running: boolean; id: string; args: readonly string[]; env: Readonly<Record<string, string>> }

const labelsFrom = (args: readonly string[]): Labels => Object.fromEntries(args.flatMap((arg, index) => {
  if (arg !== "--label") return [];
  const text = args[index + 1]!, at = text.indexOf("=");
  return [[text.slice(0, at), text.slice(at + 1)]];
}));
const valueOf = (args: readonly string[], flag: string) => args[args.indexOf(flag) + 1];
const valuesOf = (args: readonly string[], flag: string) => args.flatMap((arg, index) => arg === flag ? [args[index + 1]!] : []);

function fakeDocker() {
  const calls: { args: string[]; env: Record<string, string> }[] = [];
  const containers = new Map<string, Item>();
  const volumes = new Map<string, { labels: Labels; createdAt: string }>();
  const networks = new Map<string, { labels: Labels; id: string }>();
  const images = new Set<string>();
  const overrides: Array<(args: readonly string[]) => void> = [];
  let serial = 0, revision = 1;
  const id = () => String(++serial).padStart(64, "0");
  const matches = (name: string, labels: Labels, args: readonly string[]) => args.every((arg, index) => {
    if (arg !== "--filter") return true;
    const filter = args[index + 1]!;
    if (filter.startsWith("name=")) return name.includes(filter.slice(5).replace(/^\^|\$$/g, ""));
    if (!filter.startsWith("label=")) return true;
    const at = filter.indexOf("=", 6);
    return labels[filter.slice(6, at)] === filter.slice(at + 1);
  });
  const servingImage = { Id: "sha256:caller", RepoTags: [], Config: { Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: RUNTIME_CONTRACT },
    Entrypoint: ["omega"], Cmd: ["serve", "--project", PROJECT_DIR_IN_IMAGE, "--host", "0.0.0.0", "--port", "8080", "--store", STORE_IN_IMAGE, "--grace-ms", String(CONTAINER_GRACE_MS), "--studio"] } };
  const docker: DockerRunner = async (args: readonly string[], options: DockerCallOptions = {}) => {
    calls.push({ args: [...args], env: { ...(options.env ?? {}) } });
    for (const override of overrides) override(args);
    const out = (stdout: string): DockerResult => ({ ...OK, stdout });
    const missing = (what: string): DockerResult => ({ code: 1, stdout: "", stderr: `Error: No such ${what}` });
    const format = valueOf(args, "--format") ?? "";
    if (args[0] === "image" && args[1] === "inspect") {
      if (args.at(-1) === IMAGE_URI) return out(JSON.stringify([servingImage]));
      if (args.at(-1) === DEFAULT_RUNTIME_IMAGE) return out(JSON.stringify([{ Id: "sha256:runtime", Config: { Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: RUNTIME_CONTRACT }, Env: ["NODE_VERSION=22.23.3"] } }]));
      const tag = [...images].find((item) => item === args.at(-1) || `sha256:${createHash("sha256").update(item).digest("hex")}` === args.at(-1));
      return tag === undefined ? missing("image") : out(JSON.stringify({ id: `sha256:${createHash("sha256").update(tag).digest("hex")}`, labels: { [LABELS.prefix]: PREFIX, [LABELS.name]: NAME }, tags: [tag] }));
    }
    if (args[0] === "image" && args[1] === "ls") return out([...images].map((image) => format === "{{.ID}}" ? `sha256:${createHash("sha256").update(image).digest("hex")}` : format === "{{.Tag}}" ? image.split(":")[1]! : image).join("\n"));
    if (args[0] === "image" && args[1] === "rm") { for (const ref of args.slice(2)) for (const tag of images) if (tag === ref || `sha256:${createHash("sha256").update(tag).digest("hex")}` === ref) images.delete(tag); return OK; }
    if (args[0] === "build") { images.add(valueOf(args, "--tag")!); return OK; }
    if (args[0] === "run" && args.includes("--rm") && args.includes("cat")) return out(JSON.stringify({ format: "omega-sbom/1", node: "22.23.3", runtime: [{ name: "@omega/cli", version: "0.0.1", license: null }], project: [] }));
    if (args[0] === "network" && args[1] === "ls") return out([...networks].filter(([name, item]) => matches(name, item.labels, args)).map(([name]) => name).join("\n"));
    if (args[0] === "network" && args[1] === "create") { const name = args.at(-1)!; if (!networks.has(name)) networks.set(name, { labels: labelsFrom(args), id: id() }); return out(name); }
    if (args[0] === "network" && args[1] === "inspect") { const item = networks.get(args.at(-1)!); return item === undefined ? missing("network") : out(JSON.stringify(format === "{{json .Labels}}" ? item.labels : { id: item.id, labels: item.labels })); }
    if (args[0] === "network" && args[1] === "rm") { for (const ref of args.slice(2)) for (const [name, item] of networks) if (name === ref || item.id === ref) networks.delete(name); return OK; }
    if (args[0] === "volume" && args[1] === "ls") return out([...volumes].filter(([name, item]) => matches(name, item.labels, args)).map(([name]) => name).join("\n"));
    if (args[0] === "volume" && args[1] === "create") { const name = args.at(-1)!; if (!volumes.has(name)) volumes.set(name, { labels: labelsFrom(args), createdAt: `created-${++serial}` }); return out(name); }
    if (args[0] === "volume" && args[1] === "inspect") { const item = volumes.get(args.at(-1)!); return item === undefined ? missing("volume") : out(JSON.stringify(format === "{{json .Labels}}" ? item.labels : { createdAt: item.createdAt, labels: item.labels })); }
    if (args[0] === "volume" && args[1] === "rm") { for (const ref of args.slice(2).filter((arg) => !arg.startsWith("-"))) volumes.delete(ref); return OK; }
    if (args[0] === "container" && args[1] === "ls") return out([...containers].filter(([name, item]) => matches(name, item.labels, args)).map(([name]) => name).join("\n"));
    if ((args[0] === "container" && args[1] === "inspect") || args[0] === "inspect") {
      const ref = args.at(-1)!;
      const item = containers.get(ref) ?? [...containers.values()].find((value) => value.id === ref);
      if (item === undefined) return missing("container");
      if (format.includes("Health")) return out(`${item.running ? "healthy" : "unhealthy"}\n`);
      if (format.includes(".Id")) return out(JSON.stringify({ id: item.id, labels: item.labels }));
      if (format.includes("Labels")) return out(JSON.stringify(item.labels));
      return out(format.includes("RestartCount") ? `${item.running} 0\n` : `${item.running}\n`);
    }
    if ((args[0] === "run" && args.includes("--detach")) || args[0] === "create") {
      const labels = labelsFrom(args), name = valueOf(args, "--name")!, created = id();
      if (containers.has(name)) return { code: 125, stdout: "", stderr: `Conflict. The container name "/${name}" is already in use` };
      containers.set(name, { labels, running: args[0] === "run", id: created, args: [...args], env: { ...(options.env ?? {}) } });
      if (labels[LABELS.revision] !== undefined) revision = Number(labels[LABELS.revision]);
      return out(created);
    }
    if (args[0] === "stop" || args[0] === "start") { const item = containers.get(args.at(-1)!) ?? [...containers.values()].find((value) => value.id === args.at(-1)); if (item !== undefined) item.running = args[0] === "start"; return OK; }
    if (args[0] === "rm") { for (const ref of args.slice(1).filter((arg) => !arg.startsWith("-"))) for (const [name, item] of containers) if (name === ref || item.id === ref) containers.delete(name); return OK; }
    if (args[0] === "run" && args.includes("--rm") && args.at(-1) === "/data") return OK;
    if (args[0] === "update") return OK;
    if (args[0] === "rename") { const item = containers.get(args[1]!); if (item !== undefined) { containers.delete(args[1]!); containers.set(args[2]!, item); } return OK; }
    if (args[0] === "logs" || args[0] === "pull" || (args[0] === "image" && args[1] === "prune")) return OK;
    throw new Error(`Unexpected Docker call: ${args.join(" ")}`);
  };
  return { docker: loopbackGateFake(controlExecFake().wrap(docker)), overrides, calls, containers, volumes, networks, images, revision: () => revision };
}

let temporary: string, project: string, fake: ReturnType<typeof fakeDocker>, logs: string[];
const deploy = (extra: Record<string, unknown> = {}) => deployLocalDocker({ projectPath: project, name: NAME, prefix: PREFIX, port: 43123, healthTimeoutMs: 1, docker: fake.docker, log: (line: string) => logs.push(line), ...extra } as never);
const teardown = (keepData = false) => teardownLocalDocker({ projectRoot: project, name: NAME, prefix: PREFIX, keepData, docker: fake.docker });
const passwordFile = () => path.join(path.dirname(tokenFileOf(project, NAME)), "postgres-password");
const runs = (name: string) => fake.calls.filter((call) => call.args[0] === "run" && valueOf(call.args, "--name") === name);
const serveRun = (revision: number) => fake.calls.filter((call) => (call.args[0] === "run" || call.args[0] === "create") && valueOf(call.args, "--name") === NAMES.container(revision)).at(-1)!;

beforeEach(async () => {
  temporary = await mkdtemp(path.join(tmpdir(), "omega-run-store-"));
  project = path.join(temporary, "project");
  await cp(FIXTURE, project, { recursive: true });
  fake = fakeDocker();
  logs = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(String(url).endsWith("/health")
    ? { status: "ok", worker: "ready", deployment: { name: NAME, revision: fake.revision() } }
    : { entries: [{ id: "greet", status: "ready", loadError: null }] })));
});
afterEach(async () => { vi.unstubAllGlobals(); await rm(temporary, { recursive: true, force: true }); });

// The deployer as `omega deploy` calls it by default: a managed revision, expecting the admission generation the record committed.
const managed = (extra: Record<string, unknown> = {}) => ({ managedRevision: { expectedAdmissionGeneration: readLocalRecord(project, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0 }, ...extra });
const pgLifecycle = (from: number) => fake.calls.slice(from).filter((call) => (["stop", "start", "rm", "kill", "update"].includes(call.args[0]!) && call.args.includes(PG_CONTAINER)) ||
  (call.args[0] === "run" && valueOf(call.args, "--name") === PG_CONTAINER) || (call.args[0] === "volume" && ["create", "rm"].includes(call.args[1]!) && call.args.includes(PG_VOLUME)));
const urlOf = async () => `postgres://omega:${(await readFile(passwordFile(), "utf8")).trim()}@${PG_CONTAINER}:5432/omega?sslmode=disable`;

describe("managed deployLocalDocker with runStore postgres", () => {
  it("a managed deploy starts the Postgres container and the bootstrap revision with the run store URL in docker's environment", async () => {
    await deploy(managed({ runStore: { kind: "postgres" }, port: 43211 }));
    expect(runs(PG_CONTAINER)).toHaveLength(1);
    expect(fake.containers.get(PG_CONTAINER)!.args.at(-1)).toBe(PG_IMAGE);
    const serve = serveRun(1);
    expect(serve.env[URL_ENV]).toBe(await urlOf());
    expect(valuesOf(serve.args, "--env")).toContain(URL_ENV);
    expect(valueOf(serve.args, "--network")).toBe(NETWORK);
    expect(serve.args.some((arg) => arg.includes("postgres://"))).toBe(false);
    expect(readLocalRecord(project, NAME)).toMatchObject({ current: 1, runStore: "postgres", postgresContainer: PG_CONTAINER, managed: { receipt: { committedAdmissionGeneration: 1 } } });
    expect(JSON.stringify(readLocalRecord(project, NAME))).not.toContain("postgres://");
  });

  it("a managed redeploy cuts over in parallel with the same Postgres container, volume and password, and gives the candidate the same URL", async () => {
    await deploy(managed({ runStore: { kind: "postgres" }, port: 43221 }));
    const password = await readFile(passwordFile(), "utf8");
    const pgId = fake.containers.get(PG_CONTAINER)!.id;
    const volume = fake.volumes.get(PG_VOLUME)!.createdAt;
    const before = fake.calls.length;
    await deploy(managed({ port: 43222 }));
    expect(readLocalRecord(project, NAME)).toMatchObject({ current: 2, runStore: "postgres", postgresContainer: PG_CONTAINER });
    expect(runs(PG_CONTAINER)).toHaveLength(1);
    expect(pgLifecycle(before)).toEqual([]);
    expect(fake.containers.get(PG_CONTAINER)!.id).toBe(pgId);
    expect(fake.volumes.get(PG_VOLUME)!.createdAt).toBe(volume);
    expect(await readFile(passwordFile(), "utf8")).toBe(password);
    expect(serveRun(2).env[URL_ENV]).toBe(serveRun(1).env[URL_ENV]);
    expect(valueOf(serveRun(2).args, "--network")).toBe(NETWORK);
    expect([...fake.containers.keys()].filter((name) => name.endsWith("-pg"))).toEqual([PG_CONTAINER]);
  });

  it("a managed redeploy of a recorded-postgres deployment is not refused, with or without restating the run store", async () => {
    await deploy(managed({ runStore: { kind: "postgres" }, port: 43231 }));
    expect(readLocalRecord(project, NAME)).toMatchObject({ runStore: "postgres" });
    await expect(deploy(managed({ port: 43232 }))).resolves.toMatchObject({ revision: 2 });
    await expect(deploy(managed({ port: 43233, runStore: { kind: "postgres" } }))).resolves.toMatchObject({ revision: 3 });
    expect(readLocalRecord(project, NAME)).toMatchObject({ current: 3, runStore: "postgres", postgresContainer: PG_CONTAINER });
    expect(serveRun(3).env[URL_ENV]).toBe(await urlOf());
  });

  it("an unmanaged postgres deployment redeployed managed adopts it, leaving the Postgres store untouched", async () => {
    await deploy({ runStore: { kind: "postgres" }, port: 43241 });
    const password = await readFile(passwordFile(), "utf8");
    const pgId = fake.containers.get(PG_CONTAINER)!.id;
    const before = fake.calls.length;
    await deploy(managed({ port: 43242 }));
    expect(readLocalRecord(project, NAME)).toMatchObject({ current: 2, runStore: "postgres", postgresContainer: PG_CONTAINER, managed: { receipt: { committedAdmissionGeneration: 1 } } });
    expect(pgLifecycle(before)).toEqual([]);
    expect(fake.containers.get(PG_CONTAINER)).toMatchObject({ id: pgId, running: true });
    expect(await readFile(passwordFile(), "utf8")).toBe(password);
    // No copy of the SQLite store volume: a removed-on-exit helper run with the run-store volume mounted.
    expect(fake.calls.slice(before).filter((call) => call.args[0] === "run" && call.args.includes("--rm") && valuesOf(call.args, "--volume").some((item) => item.startsWith(`${NAMES.volume}:`) && !item.endsWith(":ro")))).toEqual([]);
    expect(serveRun(2).env[URL_ENV]).toBe(await urlOf());
    expect(fake.containers.get(NAMES.container(2))?.running).toBe(true);
  });

  it("a deployer that died after the cutover commit and before docker update converges on the next deploy to one serving revision, Postgres untouched", async () => {
    await deploy(managed({ runStore: { kind: "postgres" }, port: 43251 }));
    const file = path.join(recordDirectory(project, NAME), "deployment.json");
    let killed: { record: string; credential: string; old: Item } | undefined;
    fake.overrides.push((args) => {
      if (args[0] === "update" && killed === undefined) killed = { record: readFileSync(file, "utf8"), credential: readControlCredential(project, NAME, 1)!, old: { ...fake.containers.get(NAMES.container(1))! } };
    });
    await deploy(managed({ port: 43252 }));
    fake.overrides.length = 0;
    expect(killed).toBeDefined();
    // Put back exactly what the kill leaves: revision 2 committed, revision 1 never stopped or removed.
    writeFileSync(file, killed!.record);
    writeControlCredential(project, NAME, 1, killed!.credential);
    fake.containers.set(NAMES.container(1), killed!.old);
    const pgId = fake.containers.get(PG_CONTAINER)!.id;
    expect(readLocalRecord(project, NAME)).toMatchObject({ current: 2, runStore: "postgres" });
    const before = fake.calls.length;
    await deploy(managed({ port: 43253 }));
    expect(readLocalRecord(project, NAME)).toMatchObject({ current: 3, runStore: "postgres", postgresContainer: PG_CONTAINER });
    expect(fake.containers.has(NAMES.container(1))).toBe(false);
    const serving = [...fake.containers].filter(([name, item]) => name !== PG_CONTAINER && item.running);
    expect(serving.map(([name]) => name)).toEqual([NAMES.container(3)]);
    expect(pgLifecycle(before)).toEqual([]);
    expect(fake.containers.get(PG_CONTAINER)).toMatchObject({ id: pgId, running: true });
    expect(runs(PG_CONTAINER)).toHaveLength(1);
  });
});
