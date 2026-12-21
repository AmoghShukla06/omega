// Managed resume reads the runtime's stop (GET /studio/v1/deployment/stop, with the deployment's bearer) only after the same
// gate status uses: the managed boot running and proven, a local Docker endpoint (unix:/// or npipe), and `docker port` mapping
// exactly 127.0.0.1:<revisionServePort>. Behind a front that is the live revision's own port, not record.port. Any gate failure
// reports the runtime stop unreadable and sends nothing (the token is never read).
// Synthetic Docker and fetch: no daemon, no network.
import { createHash } from "node:crypto";
import { realpathSync, writeFileSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { SERVE_CONTAINER_PORT } from "./dockerfile.js";
import { resumeLocalDocker } from "./local-docker.js";
import { LABELS, localNames, tokenFileOf, writeControlCredential, writeLocalRecord, type LocalDeploymentRecord } from "./local-record.js";

const credential = `revision-control-${"c".repeat(43)}`;
const TOKEN = `synthetic-deploy-token-${"t".repeat(20)}`;
const NAME = "resume-gate-fixture", PREFIX = "resumegate", PORT = 18151, REVISION_PORT = 18152, OTHER_PORT = 18153;
const STUDIO_STOP = { at: "2026-11-25T10:00:00.000Z", by: "studio:alice", reason: "incident 7", cancelInFlight: true };
const request = { by: "omega deploy" };
const cleanups: string[] = [];
afterEach(async () => { for (const directory of cleanups.splice(0)) await rm(directory, { recursive: true, force: true }); });
const hex = (seed: string) => createHash("sha256").update(seed).digest("hex");
const ID = hex("resume-gate-boot"), FRONT_ID = hex("resume-gate-front");

class Refused extends Error {}

/** A fresh clone of the fixture project with a settled managed record (front-less, or behind a front) and the token file. */
async function managedProject(front: boolean) {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-resume-gate-"));
  cleanups.push(directory);
  const root = path.join(directory, "project");
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), root, { recursive: true });
  const runtime = { deploymentId: NAME, revision: 1, runtimeId: "runtime-one", incarnation: "boot-one" };
  const record: LocalDeploymentRecord = {
    schema: "omega-local-deployment/1", name: NAME, prefix: PREFIX, port: PORT, volume: `${PREFIX}-data`, studio: true, current: 1, stopped: null,
    revisions: [{ revision: 1, container: `${PREFIX}-r1`, image: `${PREFIX}:r1`, status: "live", createdAt: STUDIO_STOP.at, bundleSha256: "bundle",
      contentSha256: "content", ...(front ? { port: REVISION_PORT } : {}) }],
    managed: { containerId: ID, controlUrl: "http://127.0.0.1:8792",
      receipt: { runtime, phase: "active", operationId: `bootstrap-${runtime.incarnation}`, committedAdmissionGeneration: 3 } },
    ...(front ? { front: { containerId: FRONT_ID, network: localNames(PREFIX, NAME).network, generation: 1, targetRevision: 1 } } : {})
  };
  writeLocalRecord(root, record, 0);
  writeControlCredential(root, NAME, 1, credential);
  writeFileSync(tokenFileOf(root, NAME), `${TOKEN}\n`, { mode: 0o600 });
  const owner = createHash("sha256").update(realpathSync(root)).digest("hex");
  return { root, record, owner };
}

/** Docker answering by shape: identity inspect, state inspect, context endpoint, `port <id> <serve port>/tcp`, and the control execs. */
function managedDocker(owner: string, receipt: unknown, gate: { endpoint: string; binding: string; state?: string }) {
  const calls: string[][] = [];
  const runner: DockerRunner = async (args): Promise<DockerResult> => {
    calls.push([...args]);
    if (args[0] === "container" && args[1] === "inspect" && args[3] === "{{.State.Status}}") {
      return args[4] === ID ? { code: 0, stdout: `${gate.state ?? "running"}\n`, stderr: "" } : { code: 1, stdout: "", stderr: "No such container" };
    }
    if (args[0] === "container" && args[1] === "inspect") {
      return { code: 0, stdout: JSON.stringify({ id: ID, labels: { [LABELS.managed]: "local-docker", [LABELS.prefix]: PREFIX, [LABELS.name]: NAME,
        [LABELS.owner]: owner, [LABELS.revision]: "1" } }), stderr: "" };
    }
    if (args[0] === "context" && args[1] === "inspect") return { code: 0, stdout: `${gate.endpoint}\n`, stderr: "" };
    if (args[0] === "port") return args[1] === ID && args[2] === `${SERVE_CONTAINER_PORT}/tcp` ? { code: 0, stdout: `${gate.binding}\n`, stderr: "" } : { code: 1, stdout: "", stderr: "no binding" };
    if (args[0] === "exec") {
      const verb = args.at(-2);
      // this scripted boot has no GET /revision/stop-state (an older boot), so the stop is the serve read these tests script.
      if (verb === "stop-state") return { code: 0, stdout: JSON.stringify({ status: 404, body: { error: "not_found" } }), stderr: "" };
      if (verb === "state") return { code: 0, stdout: JSON.stringify({ status: 200, body: receipt }), stderr: "" };
      return { code: 0, stdout: JSON.stringify({ status: 200, body: { stopped: null } }), stderr: "" };
    }
    return { code: 1, stdout: "", stderr: `unscripted: ${args.join(" ")}` };
  };
  return { runner, calls };
}
const execs = (calls: readonly string[][]) => calls.filter((args) => args[0] === "exec").map((args) => args.at(-2)!);

/** A fetch answering per port: a reply, or an Error thrown as a refused connection. Unlisted ports refuse too. */
function portFetch(replies: Record<number, { status: number; body: unknown } | Error>) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(url), init });
    const reply = replies[Number(new URL(String(url)).port)] ?? new Error("connect ECONNREFUSED");
    if (reply instanceof Error) throw reply;
    return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
  };
  return { fetch: fetch as typeof globalThis.fetch, calls };
}

/** Records every (stop, readable) and refuses as given; the resume's outcome is captured, not asserted first. */
async function resume(root: string, docker: DockerRunner, fetch: typeof globalThis.fetch, refuse: (stop: unknown, readable: boolean) => boolean) {
  const seen: { stop: unknown; readable: boolean }[] = [];
  const outcome = await resumeLocalDocker({ projectRoot: root, name: NAME, docker, request, retries: 0, fetch,
    confirmResume: (stop: unknown, readable: boolean) => { seen.push({ stop, readable }); if (refuse(stop, readable)) throw new Refused("refused"); }
  } as Parameters<typeof resumeLocalDocker>[0]).then((value) => value, (error: unknown) => error);
  return { seen, outcome };
}
const squatter = { status: 200, body: { stopped: null } };

describe("managed resume reads the runtime stop only through the status gate", () => {
  it.each(["tcp://10.0.0.5:2376", "ssh://deploy@10.0.0.5"])("RESUME-GATE-REMOTE-ENDPOINT: a remote Docker endpoint (%s) leaves the runtime stop unreadable and fetches nothing", async (endpoint) => {
    const f = await managedProject(false);
    const fake = managedDocker(f.owner, f.record.managed!.receipt, { endpoint, binding: `127.0.0.1:${PORT}` });
    const studio = portFetch({ [PORT]: squatter });
    const r = await resume(f.root, fake.runner, studio.fetch, (_stop, readable) => !readable);
    expect(r.seen).toEqual([{ stop: undefined, readable: false }]);
    expect(studio.calls).toEqual([]);
    expect(r.outcome).toBeInstanceOf(Refused);
    expect(execs(fake.calls)).not.toContain("resume");
  });

  // gate order (Studio, L4h H2): the revision-control stop read (a root exec carrying the control credential) runs only after
  // the same gate the serve read passes; a remote endpoint or another port mapping sends no "stop-state" exec at all.
  it.each([
    ["tcp://10.0.0.5:2376", `127.0.0.1:${PORT}`], ["ssh://deploy@10.0.0.5", `127.0.0.1:${PORT}`], ["unix:///var/run/docker.sock", `127.0.0.1:${OTHER_PORT}`]
  ])("RESUME-GATE-CONTROL-READ-BEHIND-GATE: endpoint %s with binding %s runs no stop-state exec and reads the stop unreadable", async (endpoint, binding) => {
    const f = await managedProject(false);
    const fake = managedDocker(f.owner, f.record.managed!.receipt, { endpoint, binding });
    const studio = portFetch({ [PORT]: squatter });
    const r = await resume(f.root, fake.runner, studio.fetch, (_stop, readable) => !readable);
    expect(execs(fake.calls)).not.toContain("stop-state");
    expect(r.seen).toEqual([{ stop: undefined, readable: false }]);
  });

  it("RESUME-GATE-PORT-MISMATCH: `docker port` mapping another port than the recorded one leaves the runtime stop unreadable and fetches nothing", async () => {
    const f = await managedProject(false);
    const fake = managedDocker(f.owner, f.record.managed!.receipt, { endpoint: "unix:///var/run/docker.sock", binding: `127.0.0.1:${OTHER_PORT}` });
    const studio = portFetch({ [PORT]: squatter });
    const r = await resume(f.root, fake.runner, studio.fetch, (_stop, readable) => !readable);
    expect(r.seen).toEqual([{ stop: undefined, readable: false }]);
    expect(studio.calls).toEqual([]);
    expect(r.outcome).toBeInstanceOf(Refused);
    expect(execs(fake.calls)).not.toContain("resume");
  });

  it("RESUME-GATE-NOT-RUNNING: a managed boot that is not running leaves the runtime stop unreadable and fetches nothing", async () => {
    const f = await managedProject(false);
    const fake = managedDocker(f.owner, f.record.managed!.receipt, { endpoint: "unix:///var/run/docker.sock", binding: `127.0.0.1:${PORT}`, state: "exited" });
    const studio = portFetch({ [PORT]: squatter });
    const r = await resume(f.root, fake.runner, studio.fetch, (_stop, readable) => !readable);
    expect(r.seen).toEqual([{ stop: undefined, readable: false }]);
    expect(studio.calls).toEqual([]);
    expect(r.outcome).toBeInstanceOf(Refused);
    expect(execs(fake.calls)).not.toContain("resume");
  });

  it("RESUME-GATE-FRONT-DOWN: behind a front that is down, the stop is read from the live revision's own port", async () => {
    const f = await managedProject(true);
    const fake = managedDocker(f.owner, f.record.managed!.receipt, { endpoint: "unix:///var/run/docker.sock", binding: `127.0.0.1:${REVISION_PORT}` });
    const studio = portFetch({ [PORT]: new Error("connect ECONNREFUSED 127.0.0.1"), [REVISION_PORT]: { status: 200, body: { stopped: STUDIO_STOP } } });
    const r = await resume(f.root, fake.runner, studio.fetch, () => true);
    expect(r.seen).toEqual([{ stop: { at: STUDIO_STOP.at, by: STUDIO_STOP.by, reason: STUDIO_STOP.reason, cancelInFlight: true }, readable: true }]);
    expect(studio.calls.map((call) => call.url)).toEqual([`http://127.0.0.1:${REVISION_PORT}/studio/v1/deployment/stop`]);
    expect(new Headers(studio.calls[0]!.init?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(r.outcome).toBeInstanceOf(Refused);
    expect(execs(fake.calls)).not.toContain("resume");
  });

  it.each([["a Studio stop", { stopped: STUDIO_STOP }], ["no stop", { stopped: null }]])("RESUME-GATE-CONTROL: a healthy local front-less deployment reporting %s resumes as before", async (_title, body) => {
    const f = await managedProject(false);
    const fake = managedDocker(f.owner, f.record.managed!.receipt, { endpoint: "unix:///var/run/docker.sock", binding: `127.0.0.1:${PORT}` });
    const studio = portFetch({ [PORT]: { status: 200, body } });
    const r = await resume(f.root, fake.runner, studio.fetch, () => false);
    expect(r.seen).toEqual([{ stop: body.stopped === null ? undefined : { at: STUDIO_STOP.at, by: STUDIO_STOP.by, reason: STUDIO_STOP.reason, cancelInFlight: true },
      readable: true }]);
    // RS-2: the runtime's stop is read a second time through the same gate before dispatch; an equal read is confirmed once.
    expect(studio.calls.map((call) => call.url)).toEqual([`http://127.0.0.1:${PORT}/studio/v1/deployment/stop`, `http://127.0.0.1:${PORT}/studio/v1/deployment/stop`]);
    expect(r.outcome).toMatchObject({ complete: true, replicas: [{ outcome: "resumed" }] });
    expect(execs(fake.calls)).toContain("resume");
  });
});
