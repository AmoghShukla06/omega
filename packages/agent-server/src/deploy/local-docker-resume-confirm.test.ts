// `omega deploy start --local-docker` clears a stop, and the stop may not be in the record: a Studio emergency stop
// (POST /studio/v1/deployment/stop on the running deployment) changes only the RUNTIME's stop state, which the managed
// fenced resume then clears. So resumeLocalDocker hands the caller's confirmResume the stop it is about to clear INSIDE the
// lifecycle lock, after the record read and the boot proof and before anything is resumed or started: the record's stop
// (when it holds one), then (managed) always the runtime's own as well, read with GET /studio/v1/deployment/stop and the
// deployment's token, since a Studio emergency stop made before our own plain stop is held only there (the record keeps our
// stop). A runtime stop that cannot be read is reported unreadable (the caller fails closed). The callback throws to refuse;
// nothing is resumed then.
// Synthetic Docker and fetch: no daemon, no network.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { StopState } from "../serve/revision-control.js";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { SERVE_CONTAINER_PORT } from "./dockerfile.js";
import { resumeLocalDocker, stopLocalDocker } from "./local-docker.js";
import { LABELS, LOCAL_RECORD_SCHEMA, localNames, readLocalRecord, recordDirectory, tokenFileOf, writeControlCredential, writeLocalRecord,
  type LocalDeploymentRecord } from "./local-record.js";

const credential = `revision-control-${"c".repeat(43)}`;
const TOKEN = `synthetic-deploy-token-${"t".repeat(20)}`;
const NAME = "resume-confirm-fixture", PREFIX = "resumeconfirm", PORT = 18131;
const STUDIO_STOP = { at: "2026-11-25T10:00:00.000Z", by: "studio:alice", reason: "incident 7: leaking traces", cancelInFlight: true };
const OWN_STOP = { at: "2026-11-25T09:00:00.000Z", by: "operator", reason: "maintenance", cancelInFlight: false };
const request = { by: "omega deploy" };
const cleanups: string[] = [];
afterEach(async () => { for (const directory of cleanups.splice(0)) await rm(directory, { recursive: true, force: true }); });
const hex = (seed: string) => createHash("sha256").update(seed).digest("hex");
const ID = hex("resume-confirm-boot");

class Refused extends Error {}
interface Seen { readonly stop: unknown; readonly readable: boolean; readonly locked: boolean; readonly execsBefore: readonly string[] }

/** A fresh clone of the fixture project with a settled managed record (stopped as given) and the deployment's token file. */
async function managedProject(stopped: StopState, token = true) {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-resume-confirm-"));
  cleanups.push(directory);
  const root = path.join(directory, "project");
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), root, { recursive: true });
  const runtime = { deploymentId: NAME, revision: 1, runtimeId: "runtime-one", incarnation: "boot-one" };
  const record: LocalDeploymentRecord = {
    schema: "omega-local-deployment/1", name: NAME, prefix: PREFIX, port: PORT, volume: `${PREFIX}-data`, studio: true, current: 1, stopped,
    revisions: [{ revision: 1, container: `${PREFIX}-r1`, image: `${PREFIX}:r1`, status: "live", createdAt: OWN_STOP.at, bundleSha256: "bundle", contentSha256: "content" }],
    managed: { containerId: ID, controlUrl: "http://127.0.0.1:8792",
      receipt: { runtime, phase: "active", operationId: `bootstrap-${runtime.incarnation}`, committedAdmissionGeneration: 3 } }
  };
  writeLocalRecord(root, record, 0);
  writeControlCredential(root, NAME, 1, credential);
  if (token) writeFileSync(tokenFileOf(root, NAME), `${TOKEN}\n`, { mode: 0o600 });
  const owner = createHash("sha256").update(realpathSync(root)).digest("hex");
  return { root, record, owner };
}

/** Docker holding this deployment's own proven live boot: identity inspect, the runtime-stop gate as a healthy local deployment
 * (the boot running, a local unix endpoint, the serve port published on 127.0.0.1:PORT), and the fenced control exec (state, stop, resume). */
function managedDocker(owner: string, receipt: unknown, hooks: { onStop?: () => Promise<void> } = {}) {
  const calls: string[][] = [];
  const runner: DockerRunner = async (args): Promise<DockerResult> => {
    calls.push([...args]);
    if (args[0] === "container" && args[1] === "inspect" && args[3] === "{{.State.Status}}" && args[4] === ID) return { code: 0, stdout: "running\n", stderr: "" };
    if (args[0] === "context" && args[1] === "inspect") return { code: 0, stdout: "unix:///var/run/docker.sock\n", stderr: "" };
    if (args[0] === "port" && args[1] === ID && args[2] === `${SERVE_CONTAINER_PORT}/tcp`) return { code: 0, stdout: `127.0.0.1:${PORT}\n`, stderr: "" };
    if (args[0] === "container" && args[1] === "inspect") {
      return { code: 0, stdout: JSON.stringify({ id: ID, labels: { [LABELS.managed]: "local-docker", [LABELS.prefix]: PREFIX, [LABELS.name]: NAME,
        [LABELS.owner]: owner, [LABELS.revision]: "1" } }), stderr: "" };
    }
    if (args[0] === "exec") {
      const verb = args.at(-2);
      // this scripted boot has no GET /revision/stop-state (an older boot), so the stop is the serve read these tests script.
      if (verb === "stop-state") return { code: 0, stdout: JSON.stringify({ status: 404, body: { error: "not_found" } }), stderr: "" };
      if (verb === "state") return { code: 0, stdout: JSON.stringify({ status: 200, body: receipt }), stderr: "" };
      if (verb === "stop") await hooks.onStop?.();
      return { code: 0, stdout: JSON.stringify({ status: 200, body: { stopped: verb === "stop" ? OWN_STOP : null } }), stderr: "" };
    }
    throw new Error(`Unexpected scripted Docker operation: ${args.join(" ")}`);
  };
  return { runner, calls };
}
const execs = (calls: readonly string[][]) => calls.filter((args) => args[0] === "exec").map((args) => args.at(-2)!);

/** A fetch standing in for the deployment's front: GET /studio/v1/deployment/stop answers `reply` (or throws it when an Error). */
function studioFetch(reply: { status: number; body: unknown } | Error) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(url), init });
    if (reply instanceof Error) throw reply;
    return new Response(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
  };
  return { fetch: fetch as typeof globalThis.fetch, calls };
}

/** A confirmResume that records what it was given (and whether the lifecycle lock was held then), and refuses when `refuse`. */
function confirmer(root: string, calls: () => readonly string[][], refuse: (stop: unknown, readable: boolean) => boolean) {
  const seen: Seen[] = [];
  const confirmResume = (stop: unknown, readable: boolean) => {
    seen.push({ stop, readable, locked: existsSync(path.join(recordDirectory(root, NAME), "lifecycle-lock.json")), execsBefore: execs(calls()) });
    if (refuse(stop, readable)) throw new Refused("refused by the caller");
  };
  return { seen, confirmResume };
}

describe("managed resume confirms the runtime's own stop (Studio's included) under the lifecycle lock", () => {
  it("RESUME-CONFIRM-STUDIO-STOP: record.stopped is null but the runtime reports a Studio stop: the callback gets it in the lock and its refusal resumes nothing", async () => {
    const f = await managedProject(null);
    const fake = managedDocker(f.owner, f.record.managed!.receipt);
    const studio = studioFetch({ status: 200, body: { stopped: STUDIO_STOP } });
    const confirm = confirmer(f.root, () => fake.calls, () => true);
    const before = readLocalRecord(f.root, NAME);
    await expect(resumeLocalDocker({ projectRoot: f.root, name: NAME, docker: fake.runner, request, retries: 0, fetch: studio.fetch,
      confirmResume: confirm.confirmResume } as Parameters<typeof resumeLocalDocker>[0])).rejects.toBeInstanceOf(Refused);
    expect(confirm.seen).toHaveLength(1);
    expect(confirm.seen[0]).toMatchObject({ stop: { at: STUDIO_STOP.at, by: "studio:alice", reason: STUDIO_STOP.reason }, readable: true, locked: true });
    expect(execs(fake.calls)).not.toContain("resume");
    expect(readLocalRecord(f.root, NAME)).toEqual(before);
    // The runtime's stop is read from the deployment's own port with its token.
    expect(studio.calls).toHaveLength(1);
    expect(studio.calls[0]!.url).toBe(`http://127.0.0.1:${PORT}/studio/v1/deployment/stop`);
    expect(new Headers(studio.calls[0]!.init?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(studio.calls[0]!.init?.method ?? "GET").toBe("GET");
  });

  it("RESUME-CONFIRM-STUDIO-STOP-YES: a callback that accepts the Studio stop lets the fenced resume clear it", async () => {
    const f = await managedProject(null);
    const fake = managedDocker(f.owner, f.record.managed!.receipt);
    const studio = studioFetch({ status: 200, body: { stopped: STUDIO_STOP } });
    const confirm = confirmer(f.root, () => fake.calls, () => false);
    const result = await resumeLocalDocker({ projectRoot: f.root, name: NAME, docker: fake.runner, request, retries: 0, fetch: studio.fetch,
      confirmResume: confirm.confirmResume } as Parameters<typeof resumeLocalDocker>[0]);
    expect(result).toMatchObject({ complete: true, replicas: [{ outcome: "resumed" }] });
    expect(confirm.seen).toHaveLength(1);
    expect(confirm.seen[0]!.execsBefore).not.toContain("resume");
    expect(execs(fake.calls)).toContain("resume");
  });

  it("RESUME-CONFIRM-NOT-STOPPED: a runtime that reports no stop gives the callback no stop, readable", async () => {
    const f = await managedProject(null);
    const fake = managedDocker(f.owner, f.record.managed!.receipt);
    const confirm = confirmer(f.root, () => fake.calls, (stop) => stop !== undefined);
    await resumeLocalDocker({ projectRoot: f.root, name: NAME, docker: fake.runner, request, retries: 0,
      fetch: studioFetch({ status: 200, body: { stopped: null } }).fetch, confirmResume: confirm.confirmResume } as Parameters<typeof resumeLocalDocker>[0]);
    expect(confirm.seen).toEqual([expect.objectContaining({ stop: undefined, readable: true, locked: true })]);
  });

  it("RESUME-CONFIRM-RECORDED-IN-LOCK: a stop recorded after the caller's pre-check is the one the callback gets, read inside the lock", async () => {
    const f = await managedProject(null);
    // The caller's pre-check saw no stop...
    expect(readLocalRecord(f.root, NAME)!.stopped).toBeNull();
    // ...then a stop is recorded before the resume takes the lock.
    writeLocalRecord(f.root, { ...readLocalRecord(f.root, NAME)!, stopped: OWN_STOP }, 1);
    const fake = managedDocker(f.owner, f.record.managed!.receipt);
    const confirm = confirmer(f.root, () => fake.calls, (stop) => stop !== undefined);
    await expect(resumeLocalDocker({ projectRoot: f.root, name: NAME, docker: fake.runner, request, retries: 0,
      fetch: studioFetch({ status: 200, body: { stopped: null } }).fetch, confirmResume: confirm.confirmResume } as Parameters<typeof resumeLocalDocker>[0]))
      .rejects.toBeInstanceOf(Refused);
    expect(confirm.seen).toEqual([expect.objectContaining({ stop: expect.objectContaining({ by: "operator", reason: "maintenance" }), readable: true, locked: true })]);
    expect(execs(fake.calls)).not.toContain("resume");
    expect(readLocalRecord(f.root, NAME)!.stopped).toEqual(OWN_STOP);
  });

  it("RESUME-CONFIRM-RACING-STOP: a stop that holds the lock while the resume waits for it is the stop the resume confirms", async () => {
    const f = await managedProject(null);
    let entered!: () => void, release!: () => void;
    const inStop = new Promise<void>((resolve) => { entered = resolve; }), released = new Promise<void>((resolve) => { release = resolve; });
    const fake = managedDocker(f.owner, f.record.managed!.receipt, { onStop: async () => { entered(); await released; } });
    const stopping = stopLocalDocker({ projectRoot: f.root, name: NAME, docker: fake.runner, request: { by: "operator", reason: "maintenance" }, retries: 0 });
    await inStop;
    // The resume's caller saw no stop: the record still holds none.
    const confirm = confirmer(f.root, () => fake.calls, (stop) => stop !== undefined);
    const resuming = resumeLocalDocker({ projectRoot: f.root, name: NAME, docker: fake.runner, request, retries: 0,
      fetch: studioFetch({ status: 200, body: { stopped: null } }).fetch, confirmResume: confirm.confirmResume } as Parameters<typeof resumeLocalDocker>[0])
      .then(() => undefined, (error: unknown) => error);
    release();
    expect((await stopping).complete).toBe(true);
    expect(await resuming).toBeInstanceOf(Refused);
    expect(confirm.seen).toEqual([expect.objectContaining({ stop: expect.objectContaining({ by: "operator", reason: "maintenance" }), locked: true })]);
    expect(execs(fake.calls)).not.toContain("resume");
    expect(readLocalRecord(f.root, NAME)!.stopped).toMatchObject({ by: "operator", reason: "maintenance" });
  });

  const SAME_ACTOR_STOP = { at: "2026-11-25T11:00:00.000Z", by: "omega deploy", cancelInFlight: false };
  const emergency = (stop: unknown) => typeof stop === "object" && stop !== null && (stop as { cancelInFlight?: unknown }).cancelInFlight === true;

  it("RESUME-CONFIRM-RECORD-THEN-RUNTIME: with an own plain record stop, the callback gets the record's stop and then the runtime's, read in the lock", async () => {
    const f = await managedProject(SAME_ACTOR_STOP);
    const fake = managedDocker(f.owner, f.record.managed!.receipt);
    const studio = studioFetch({ status: 200, body: { stopped: { ...SAME_ACTOR_STOP, by: "revision-control:omega deploy" } } });
    const confirm = confirmer(f.root, () => fake.calls, () => false);
    expect(await resumeLocalDocker({ projectRoot: f.root, name: NAME, docker: fake.runner, request, retries: 0, fetch: studio.fetch,
      confirmResume: confirm.confirmResume } as Parameters<typeof resumeLocalDocker>[0])).toMatchObject({ complete: true });
    expect(confirm.seen).toEqual([
      expect.objectContaining({ stop: expect.objectContaining({ by: "omega deploy" }), readable: true, locked: true }),
      expect.objectContaining({ stop: expect.objectContaining({ by: "revision-control:omega deploy" }), readable: true, locked: true })]);
    expect(confirm.seen.every((seen) => !seen.execsBefore.includes("resume"))).toBe(true);
    // RS-2: the runtime's stop is read a second time before dispatch; an equal read is not confirmed again.
    expect(studio.calls).toHaveLength(2);
    for (const call of studio.calls) expect(call.url).toBe(`http://127.0.0.1:${PORT}/studio/v1/deployment/stop`);
    expect(execs(fake.calls)).toContain("resume");
  });

  it("RESUME-CONFIRM-STUDIO-UNDER-OWN-STOP: a Studio emergency stop layered under the record's own plain stop reaches the callback; its refusal resumes nothing", async () => {
    const f = await managedProject(SAME_ACTOR_STOP);
    const fake = managedDocker(f.owner, f.record.managed!.receipt);
    const studio = studioFetch({ status: 200, body: { stopped: STUDIO_STOP } });
    const confirm = confirmer(f.root, () => fake.calls, (stop) => emergency(stop));
    const before = readLocalRecord(f.root, NAME);
    await expect(resumeLocalDocker({ projectRoot: f.root, name: NAME, docker: fake.runner, request, retries: 0, fetch: studio.fetch,
      confirmResume: confirm.confirmResume } as Parameters<typeof resumeLocalDocker>[0])).rejects.toBeInstanceOf(Refused);
    expect(confirm.seen).toEqual([
      expect.objectContaining({ stop: expect.objectContaining({ by: "omega deploy" }), readable: true, locked: true }),
      expect.objectContaining({ stop: expect.objectContaining({ by: "studio:alice", cancelInFlight: true }), readable: true, locked: true })]);
    expect(execs(fake.calls)).not.toContain("resume");
    expect(readLocalRecord(f.root, NAME)).toEqual(before);
  });

  it("RESUME-CONFIRM-OWN-STOP-UNREADABLE-RUNTIME: with an own plain record stop and no token, the runtime's stop is reported unreadable after the record's", async () => {
    const f = await managedProject(SAME_ACTOR_STOP, false);
    const fake = managedDocker(f.owner, f.record.managed!.receipt);
    const studio = studioFetch({ status: 200, body: { stopped: null } });
    const confirm = confirmer(f.root, () => fake.calls, (_stop, readable) => !readable);
    await expect(resumeLocalDocker({ projectRoot: f.root, name: NAME, docker: fake.runner, request, retries: 0, fetch: studio.fetch,
      confirmResume: confirm.confirmResume } as Parameters<typeof resumeLocalDocker>[0])).rejects.toBeInstanceOf(Refused);
    expect(confirm.seen).toEqual([expect.objectContaining({ readable: true, stop: expect.objectContaining({ by: "omega deploy" }) }),
      expect.objectContaining({ stop: undefined, readable: false })]);
    expect(studio.calls).toEqual([]);
    expect(execs(fake.calls)).not.toContain("resume");
  });

  const unreadable: [string, ReturnType<typeof studioFetch>][] = [
    ["a network failure", studioFetch(new Error("connect ECONNREFUSED"))],
    ["a 401", studioFetch({ status: 401, body: { error: { code: "unauthorized" } } })],
    ["a 404", studioFetch({ status: 404, body: { error: { code: "not_found", message: "route not found" } } })],
    ["an unparsable body", studioFetch({ status: 200, body: "not json {" })],
    ["a body without stopped", studioFetch({ status: 200, body: { state: "running" } })],
    ["a stopped that is not an object", studioFetch({ status: 200, body: { stopped: "yes" } })],
    ["an array body", studioFetch({ status: 200, body: [{ stopped: null }] })]
  ];
  it.each(unreadable)("RESUME-CONFIRM-UNREADABLE: %s reports the runtime's stop unreadable; refused, nothing resumes; accepted, it resumes", async (_title, studio) => {
    const f = await managedProject(null);
    const fake = managedDocker(f.owner, f.record.managed!.receipt);
    const refuse = confirmer(f.root, () => fake.calls, (_stop, readable) => !readable);
    await expect(resumeLocalDocker({ projectRoot: f.root, name: NAME, docker: fake.runner, request, retries: 0, fetch: studio.fetch,
      confirmResume: refuse.confirmResume } as Parameters<typeof resumeLocalDocker>[0])).rejects.toBeInstanceOf(Refused);
    expect(refuse.seen).toEqual([expect.objectContaining({ stop: undefined, readable: false, locked: true })]);
    expect(execs(fake.calls)).not.toContain("resume");
    const accept = confirmer(f.root, () => fake.calls, () => false);
    expect(await resumeLocalDocker({ projectRoot: f.root, name: NAME, docker: fake.runner, request, retries: 0, fetch: studio.fetch,
      confirmResume: accept.confirmResume } as Parameters<typeof resumeLocalDocker>[0])).toMatchObject({ complete: true });
    expect(execs(fake.calls)).toContain("resume");
  });

  it("RESUME-CONFIRM-NO-TOKEN: a deployment whose token file is gone cannot have its runtime stop read: unreadable, and nothing is fetched", async () => {
    const f = await managedProject(null, false);
    const fake = managedDocker(f.owner, f.record.managed!.receipt);
    const studio = studioFetch({ status: 200, body: { stopped: null } });
    const confirm = confirmer(f.root, () => fake.calls, (_stop, readable) => !readable);
    await expect(resumeLocalDocker({ projectRoot: f.root, name: NAME, docker: fake.runner, request, retries: 0, fetch: studio.fetch,
      confirmResume: confirm.confirmResume } as Parameters<typeof resumeLocalDocker>[0])).rejects.toBeInstanceOf(Refused);
    expect(confirm.seen).toEqual([expect.objectContaining({ readable: false })]);
    expect(studio.calls).toEqual([]);
    expect(execs(fake.calls)).not.toContain("resume");
  });
});

describe("unmanaged start confirms the recorded stop under the lifecycle lock", () => {
  const UNMANAGED = "resume-confirm-unmanaged", UID = "f".repeat(64);
  async function unmanagedProject(stopped: StopState) {
    const root = realpathSync(await mkdtemp(path.join(tmpdir(), "omega-resume-confirm-unmanaged-")));
    cleanups.push(root);
    mkdirSync(root, { recursive: true });
    const names = localNames(PREFIX, UNMANAGED);
    writeLocalRecord(root, { schema: LOCAL_RECORD_SCHEMA, name: UNMANAGED, prefix: PREFIX, port: PORT, volume: names.volume, studio: true, current: 1, stopped,
      revisions: [{ revision: 1, image: names.image(1), container: names.container(1), createdAt: OWN_STOP.at, status: "live", bundleSha256: "1".repeat(64),
        contentSha256: "c".repeat(64) }] } as LocalDeploymentRecord, 0);
    const owner = createHash("sha256").update(root).digest("hex");
    const calls: string[][] = [];
    const docker: DockerRunner = async (args) => {
      calls.push([...args]);
      if (args[0] === "container" && args[1] === "inspect") {
        return { code: 0, stdout: JSON.stringify({ id: UID, labels: { [LABELS.owner]: owner, [LABELS.name]: UNMANAGED, [LABELS.prefix]: PREFIX,
          [LABELS.managed]: "local-docker", [LABELS.revision]: "1" }, cmd: null }), stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    return { root, docker, calls };
  }

  it("RESUME-CONFIRM-UNMANAGED: the recorded stop reaches the callback before docker start, and its refusal starts nothing", async () => {
    const u = await unmanagedProject(OWN_STOP);
    const seen: { stop: unknown; readable: boolean; started: boolean }[] = [];
    const studio = studioFetch({ status: 200, body: { stopped: null } });
    await expect(resumeLocalDocker({ projectRoot: u.root, name: UNMANAGED, docker: u.docker, request, healthTimeoutMs: 300, fetch: studio.fetch,
      confirmResume: (stop: unknown, readable: boolean) => { seen.push({ stop, readable, started: u.calls.some((args) => args[0] === "start") }); throw new Refused("no"); }
    } as Parameters<typeof resumeLocalDocker>[0])).rejects.toBeInstanceOf(Refused);
    expect(seen).toEqual([{ stop: expect.objectContaining({ by: "operator", reason: "maintenance" }), readable: true, started: false }]);
    expect(u.calls.some((args) => args[0] === "start")).toBe(false);
    expect(readLocalRecord(u.root, UNMANAGED)!.stopped).toEqual(OWN_STOP);
  });
});
