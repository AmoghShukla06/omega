// walk depui3 step 8: omega serve asks Docker whether a live local deployment's recorded container runs, with one
// `docker container inspect --format {{.State.Status}} <container>` call bounded by LIVE_CONTAINER_READ_TIMEOUT_MS. Docker's
// answer reads running, gone (no such container, or one that exited, was created and not started, or is dead) or unreadable
// (any other answer, exit or failure). Gone comes only from an answer Docker gave, not from a timeout or a spawn failure. A
// record with no container it can name safely gets no Docker call. Stand-in Docker runners; no Docker is run.
import { describe, expect, it } from "vitest";
import type { DockerCallOptions, DockerResult, DockerRunner } from "../deploy/docker-runner.js";
import type { LocalDeploymentRecord, LocalRevision } from "../deploy/local-record.js";
import { LIVE_CONTAINER_READ_TIMEOUT_MS, readLiveContainer, recordedLiveContainer } from "./local-deployments-container.js";

const ID = "b".repeat(64);
const revision = (n: number, container: string): LocalRevision => ({ revision: n, image: `omega-deploy-walk:r${n}`, container, createdAt: "2026-11-29T09:00:00.000Z",
  status: "live", bundleSha256: "1".repeat(64), contentSha256: "c".repeat(64) } as LocalRevision);

function record(fields: { current?: number | null; container?: string; managed?: { containerId: string; revision: number } } = {}): LocalDeploymentRecord {
  const current = fields.current === undefined ? 2 : fields.current;
  const runtime = fields.managed === undefined ? undefined : { deploymentId: "walk", revision: fields.managed.revision, runtimeId: "runtime-one", incarnation: "boot-one" };
  return { schema: "omega-local-deployment/1", name: "walk", prefix: "omega-deploy", port: 18_763, volume: "omega-deploy-walk-data", studio: true, current,
    revisions: [revision(1, "omega-deploy-walk-r1"), revision(2, fields.container ?? "omega-deploy-walk-r2")],
    ...(fields.managed === undefined ? {} : { managed: { containerId: fields.managed.containerId, controlUrl: "http://127.0.0.1:8793",
      receipt: { runtime, phase: "active", operationId: "bootstrap-boot-one", committedAdmissionGeneration: 1 } } }) } as LocalDeploymentRecord;
}

interface Call { readonly args: readonly string[]; readonly options?: DockerCallOptions }
function docker(answer: DockerResult | (() => Promise<DockerResult>)): { readonly run: DockerRunner; readonly calls: Call[] } {
  const calls: Call[] = [];
  const run: DockerRunner = async (args, options) => {
    calls.push({ args: [...args], ...(options === undefined ? {} : { options }) });
    return typeof answer === "function" ? await answer() : answer;
  };
  return { run, calls };
}
const said = (code: number, stdout: string, stderr = ""): DockerResult => ({ code, stdout, stderr });

describe("the container a live record names", () => {
  it("is the managed boot's id when the managed receipt is the current revision's, else the current revision's container", () => {
    expect(recordedLiveContainer(record({ managed: { containerId: ID, revision: 2 } }))).toBe(ID);
    expect(recordedLiveContainer(record({ managed: { containerId: ID, revision: 1 } }))).toBe("omega-deploy-walk-r2");
    expect(recordedLiveContainer(record({ managed: { containerId: "not-an-id", revision: 2 } }))).toBe("omega-deploy-walk-r2");
    expect(recordedLiveContainer(record())).toBe("omega-deploy-walk-r2");
    expect(recordedLiveContainer(record({ container: "c".repeat(64) }))).toBe("c".repeat(64));
  });

  it("is none for a record with no current revision, or a container that is not a plain name", () => {
    expect(recordedLiveContainer(record({ current: null }))).toBeUndefined();
    expect(recordedLiveContainer(record({ current: 9 }))).toBeUndefined();
    for (const container of ["-rf", "--help", "", "walk r2", "walk/r2", `a${"b".repeat(255)}`, "_walk"]) {
      expect(recordedLiveContainer(record({ container })), container).toBeUndefined();
    }
  });

  it("reads only the record's own fields, not ones its prototype holds", () => {
    const planted = Object.create({ managed: { containerId: ID, controlUrl: "http://127.0.0.1:8793",
      receipt: { runtime: { deploymentId: "walk", revision: 2, runtimeId: "r", incarnation: "i" }, phase: "active", operationId: "o", committedAdmissionGeneration: 1 } } }) as Record<string, unknown>;
    Object.assign(planted, record());
    expect(recordedLiveContainer(planted as unknown as LocalDeploymentRecord)).toBe("omega-deploy-walk-r2");
  });
});

describe("reading a live record's container", () => {
  it("makes one container inspect call for the State.Status of the recorded container, bounded by the read timeout", async () => {
    expect(LIVE_CONTAINER_READ_TIMEOUT_MS).toBe(5_000);
    const managed = docker(said(0, "running\n"));
    expect(await readLiveContainer(managed.run, record({ managed: { containerId: ID, revision: 2 } }))).toBe("running");
    expect(managed.calls).toEqual([{ args: ["container", "inspect", "--format", "{{.State.Status}}", ID], options: { timeoutMs: LIVE_CONTAINER_READ_TIMEOUT_MS } }]);
    const plain = docker(said(0, "running\n"));
    expect(await readLiveContainer(plain.run, record())).toBe("running");
    expect(plain.calls).toEqual([{ args: ["container", "inspect", "--format", "{{.State.Status}}", "omega-deploy-walk-r2"], options: { timeoutMs: 5_000 } }]);
  });

  it("reads gone for a container that exited, was created and not started, or is dead", async () => {
    for (const state of ["exited", "created", "dead", "exited\n", " dead "]) {
      expect(await readLiveContainer(docker(said(0, state)).run, record()), state).toBe("gone");
    }
  });

  it("reads gone when Docker says there is no such container or object (exit 1)", async () => {
    for (const stderr of ["Error: No such container: omega-deploy-walk-r2\n", "Error response from daemon: No such object: omega-deploy-walk-r2", "error: no such container"]) {
      expect(await readLiveContainer(docker(said(1, "", stderr)).run, record()), stderr).toBe("gone");
    }
  });

  it("reads unreadable for any other answer: another state, another exit, a daemon error, the timeout's kill or a throw", async () => {
    for (const state of ["paused", "restarting", "removing", "", "running exited"]) {
      expect(await readLiveContainer(docker(said(0, state)).run, record()), state).toBe("unreadable");
    }
    expect(await readLiveContainer(docker(said(1, "", "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?")).run, record())).toBe("unreadable");
    expect(await readLiveContainer(docker(said(1, "", "")).run, record())).toBe("unreadable");
    expect(await readLiveContainer(docker(said(2, "", "No such container: omega-deploy-walk-r2")).run, record())).toBe("unreadable");
    expect(await readLiveContainer(docker(said(125, "", "No such object")).run, record())).toBe("unreadable");
    // The timeout kills docker with SIGKILL: the runner answers 128 or 137, not an answer that reads gone.
    for (const code of [128, 137]) expect(await readLiveContainer(docker(said(code, "", "")).run, record()), String(code)).toBe("unreadable");
    expect(await readLiveContainer(docker(async () => { throw new Error("Could not run docker: spawn docker ENOENT. Is Docker installed and running?"); }).run, record())).toBe("unreadable");
  });

  it("makes no Docker call for a record with no container it can name, or one that starts with a dash", async () => {
    for (const given of [record({ current: null }), record({ current: 9 }), record({ container: "-rf" }), record({ container: "--format" })]) {
      const runner = docker(said(0, "running"));
      expect(await readLiveContainer(runner.run, given)).toBe("unreadable");
      expect(runner.calls).toEqual([]);
    }
  });
});
