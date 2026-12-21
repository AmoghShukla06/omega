// bearer gate: the deployment's serve token is sent as a bearer to http://127.0.0.1:<port>. Before this change only
// gatedRuntimeStop (local-docker-ops.ts) checks that the port belongs to this deployment's container on a local Docker daemon.
// Every other token-bearing loopback read sends the token to whatever answers on the port: a squatter on that port, or a port
// published by a remote daemon's container, receives it.
//
// Expected behaviour (the fix):
// - One shared exported helper in local-docker-ops.ts (for example loopbackBearerGate(docker, containerId, port) -> boolean)
//   holds the gate gatedRuntimeStop uses today: the container running (inspected when the caller has no state), Docker's
//   effective endpoint local (`docker context inspect --format '{{(index .Endpoints "docker").Host}}'` starts with unix:///
//   or npipe:////./pipe/), and `docker port <container> SERVE_CONTAINER_PORT/tcp` exactly 127.0.0.1:<port>.
//   gatedRuntimeStop uses it with equal behaviour. The window between `docker port` and the fetch is a documented limit.
// - Every token-bearing loopback read goes through it. When the gate fails the token is not sent (the token file need not be
//   read) and the read reports unavailable with text that holds no secret:
//   * run-history (local-docker-runs.ts): a new optional `docker?: DockerRunner` option (default spawnDocker()). Managed: the
//     live boot's containerId, proven with managedBootProven, and revisionServePort, as gatedRuntimeStop does. Unmanaged: the
//     container the record holds for the live revision, else fail closed. A failed gate throws a LocalDeployError saying the
//     run index is unavailable because the port cannot be verified as this deployment's container on a local Docker daemon.
//   * deploy-time entries checks (entriesOf, assertEntriesLoaded and their callers), restorePreviousBoot and rotate-token: the
//     token is not sent; a failed gate fails the check as the existing not-ready path does, or reports no entries.
// Gate failures modelled here: a remote endpoint (tcp://10.0.0.5:2376), the serve port published on another host port
// (127.0.0.1:<port + 1>, so whatever answers on <port> is not this container), and the serve port published on 0.0.0.0.
// Synthetic Docker and fetch: no daemon, no network.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import {
  DEFAULT_RUNTIME_IMAGE,
  RUNTIME_CONTRACT,
  RUNTIME_CONTRACT_LABEL,
  RUNTIME_IMAGE_LABEL,
  SERVE_CONTAINER_PORT,
} from "./dockerfile.js";
import { waitForHealth } from "./health-wait.js";
import {
  deployLocalDocker,
  restartManagedBoot,
  type LocalDockerDeployOptions,
} from "./local-docker.js";
import { localDockerRunHistory } from "./local-docker-runs.js";
import { rotateLocalDockerToken } from "./local-docker-rotate-token.js";
import {
  DEFAULT_RESOURCE_PREFIX,
  LABELS,
  LocalDeployError,
  readLocalRecord,
  tokenFileOf,
  writeControlCredential,
  writeLocalRecord,
  type LocalDeploymentRecord,
} from "./local-record.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn() }));
type Gate = "local" | "remote" | "other-port" | "any-host";
const FAILING: readonly (readonly [string, Gate])[] = [
  ["a remote Docker endpoint", "remote"],
  ["the serve port published on another host port", "other-port"],
  ["the serve port published on 0.0.0.0", "any-host"],
];

// ---------------------------------------------------------------------------------------------------------------------------
// run-history (local-docker-runs.ts): a small record fixture, no deploy.
// ---------------------------------------------------------------------------------------------------------------------------
const RH_TOKEN = `synthetic-runs-token-${"r".repeat(22)}`;
const RH_NAME = "ref905-runs-fixture",
  RH_PREFIX = "ome905runs",
  RH_PORT = 18151;
const RH_ID = createHash("sha256").update("ref905-runs-boot").digest("hex");
const RH_CONTAINER = `${RH_PREFIX}-r1`;
const RUNS_PAGE = {
  runs: [
    {
      id: "run-1",
      status: "succeeded",
      createdAt: "2026-11-27T10:00:00Z",
      updatedAt: "2026-11-27T10:05:00Z",
      threadId: null,
    },
  ],
  nextOffset: null,
};
const rhCleanups: string[] = [];

/** A project with a settled record for RH_NAME (managed by RH_ID, or unmanaged) and its token file. No `stopped` field. */
async function runsProject(managed: boolean) {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-ref905-runs-"));
  rhCleanups.push(directory);
  const root = path.join(directory, "project");
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), root, {
    recursive: true,
  });
  const runtime = {
    deploymentId: RH_NAME,
    revision: 1,
    runtimeId: "runtime-one",
    incarnation: "boot-one",
  };
  const record = {
    schema: "omega-local-deployment/1",
    name: RH_NAME,
    prefix: RH_PREFIX,
    port: RH_PORT,
    volume: `${RH_PREFIX}-data`,
    studio: true,
    current: 1,
    revisions: [
      {
        revision: 1,
        container: RH_CONTAINER,
        image: `${RH_PREFIX}:r1`,
        status: "live",
        createdAt: "2026-11-27T09:00:00.000Z",
        bundleSha256: "1".repeat(64),
        contentSha256: "c".repeat(64),
      },
    ],
    ...(managed
      ? {
          managed: {
            containerId: RH_ID,
            controlUrl: "http://127.0.0.1:8792",
            receipt: {
              runtime,
              phase: "active",
              operationId: `bootstrap-${runtime.incarnation}`,
              committedAdmissionGeneration: 3,
            },
          },
        }
      : {}),
  } as LocalDeploymentRecord;
  writeLocalRecord(root, record, 0);
  if (managed) writeControlCredential(root, RH_NAME, 1, `revision-control-${"c".repeat(43)}`);
  writeFileSync(tokenFileOf(root, RH_NAME), `${RH_TOKEN}\n`, { mode: 0o600 });
  const owner = createHash("sha256").update(realpathSync(root)).digest("hex");
  return { root, owner };
}

/** Docker holding the deployment's own live container (RH_ID, named RH_CONTAINER), running and carrying this deployment's
 * labels; the endpoint and the port binding answer as `gate` says. Unknown calls fail (code 1). */
function runsDocker(owner: string, gate: Gate) {
  const calls: string[][] = [];
  const runner: DockerRunner = async (args): Promise<DockerResult> => {
    calls.push([...args]);
    const own = (ref: string | undefined) => ref === RH_ID || ref === RH_CONTAINER;
    if (
      args[0] === "container" &&
      args[1] === "inspect" &&
      args.includes("{{.State.Status}}") &&
      own(args.at(-1))
    )
      return { code: 0, stdout: "running\n", stderr: "" };
    if (args[0] === "context" && args[1] === "inspect")
      return {
        code: 0,
        stdout: gate === "remote" ? "tcp://10.0.0.5:2376\n" : "unix:///var/run/docker.sock\n",
        stderr: "",
      };
    if (args[0] === "port" && own(args[1]) && args[2] === `${SERVE_CONTAINER_PORT}/tcp`) {
      const host =
        gate === "any-host"
          ? `0.0.0.0:${RH_PORT}`
          : gate === "other-port"
            ? `127.0.0.1:${RH_PORT + 1}`
            : `127.0.0.1:${RH_PORT}`;
      return { code: 0, stdout: `${host}\n`, stderr: "" };
    }
    if (args[0] === "container" && args[1] === "inspect" && own(args.at(-1))) {
      return {
        code: 0,
        stdout: JSON.stringify({
          id: RH_ID,
          image: "sha256:runs",
          labels: {
            [LABELS.managed]: "local-docker",
            [LABELS.prefix]: RH_PREFIX,
            [LABELS.name]: RH_NAME,
            [LABELS.owner]: owner,
            [LABELS.revision]: "1",
          },
          state: { Status: "running", Running: true },
        }),
        stderr: "",
      };
    }
    return { code: 1, stdout: "", stderr: `Error: scripted Docker has no answer for ${args[0]}` };
  };
  return { runner, calls };
}

/** A runtime on the recorded port that answers its run index to any bearer, recording every Authorization header. */
function runsFetch() {
  const sent: { url: string; authorization: string | null }[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    sent.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization") });
    return new Response(JSON.stringify(RUNS_PAGE), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetch: fetch as typeof globalThis.fetch, sent };
}
type RunHistoryOptions = Parameters<typeof localDockerRunHistory>[0];
const settle = <T>(promise: Promise<T>): Promise<T | Error> =>
  promise.then(
    (value) => value,
    (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
  );

describe("bearer gate: run-history sends the token only to this deployment's own container on a local daemon", () => {
  afterEach(async () => {
    for (const directory of rhCleanups.splice(0))
      await rm(directory, { recursive: true, force: true });
  });

  it.each(FAILING)(
    "BEARER-RUNHISTORY-MANAGED: %s: the token is not sent and the run index is reported unavailable",
    async (_title, gate) => {
      const f = await runsProject(true);
      const docker = runsDocker(f.owner, gate),
        runtime = runsFetch();
      const outcome = await settle(
        localDockerRunHistory({
          projectRoot: f.root,
          name: RH_NAME,
          fetch: runtime.fetch,
          docker: docker.runner,
        } as RunHistoryOptions),
      );
      expect(runtime.sent.filter((call) => call.authorization !== null)).toEqual([]);
      expect(outcome).toBeInstanceOf(LocalDeployError);
      expect((outcome as Error).message).toMatch(/unavailable/iu);
      expect((outcome as Error).message).not.toContain(RH_TOKEN);
    },
  );

  it.each(FAILING)(
    "BEARER-RUNHISTORY-UNMANAGED: %s: an unmanaged deployment's token is not sent either",
    async (_title, gate) => {
      const f = await runsProject(false);
      const docker = runsDocker(f.owner, gate),
        runtime = runsFetch();
      const outcome = await settle(
        localDockerRunHistory({
          projectRoot: f.root,
          name: RH_NAME,
          fetch: runtime.fetch,
          docker: docker.runner,
        } as RunHistoryOptions),
      );
      expect(runtime.sent.filter((call) => call.authorization !== null)).toEqual([]);
      expect(outcome).toBeInstanceOf(LocalDeployError);
      expect((outcome as Error).message).toMatch(/unavailable/iu);
      expect((outcome as Error).message).not.toContain(RH_TOKEN);
    },
  );

  it("BEARER-RUNHISTORY-GUARD-LOCAL: with the gate passing (managed boot, local socket, 127.0.0.1:<port>) the page is read with the token", async () => {
    const f = await runsProject(true);
    const docker = runsDocker(f.owner, "local"),
      runtime = runsFetch();
    const page = await localDockerRunHistory({
      projectRoot: f.root,
      name: RH_NAME,
      fetch: runtime.fetch,
      docker: docker.runner,
    } as RunHistoryOptions);
    expect(page).toMatchObject({
      runs: [{ runId: "run-1", status: "succeeded" }],
      nextCursor: null,
    });
    expect(runtime.sent).toHaveLength(1);
    expect(runtime.sent[0]!.url).toMatch(
      new RegExp(`^http://127\\.0\\.0\\.1:${RH_PORT}/studio/v1/runs\\?`, "u"),
    );
    expect(runtime.sent[0]!.authorization).toBe(`Bearer ${RH_TOKEN}`);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// Deploy-time entries checks, restorePreviousBoot and rotate-token: the real deploy orchestration on a stateful Docker double.
// ---------------------------------------------------------------------------------------------------------------------------
const NAME = "serve-fixture";
const PREFIX = DEFAULT_RESOURCE_PREFIX;
const PORT = 18197;
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
const SBOM = {
  format: "omega-sbom/1",
  node: "22.23.3",
  runtime: [{ name: "@omega/cli", version: "0.0.1", license: null }],
  project: [],
};
const IMAGE_ENV = ["PATH=/usr/local/bin:/usr/bin:/bin", "NODE_VERSION=22.23.3"];
type Labels = Record<string, string>;

function labelsFrom(args: readonly string[]): Labels {
  const labels: Labels = {};
  args.forEach((arg, index) => {
    if (arg !== "--label") return;
    const text = args[index + 1]!;
    const at = text.indexOf("=");
    labels[text.slice(0, at)] = text.slice(at + 1);
  });
  return labels;
}

/** The stateful Docker double of local-docker-rotate-token.test.ts (copied, so this file stands alone), with the loopback gate's
 * two reads added: `docker context inspect` answers a local unix socket or, with gate "remote", a TCP endpoint; `docker port
 * <container> SERVE_CONTAINER_PORT/tcp` answers 127.0.0.1:<its published port>, or with gate "other-port" a port one above it,
 * or with gate "any-host" 0.0.0.0:<its port>. `{{.State.Status}}` is answered for a container looked up by name or by id. */
function fakeDocker(runtimeContract = RUNTIME_CONTRACT) {
  let gate: Gate = "local";
  const calls: string[][] = [];
  const sent: { url: string; authorization: string | null }[] = [];
  const containers = new Map<
    string,
    {
      labels: Labels;
      running: boolean;
      port: number;
      id?: string;
      image?: string | undefined;
      env?: Record<string, string>;
    }
  >();
  const volumes = new Map<string, { labels: Labels; runs: string[]; createdAt?: string }>();
  const images = new Set<string>();
  // A built image's labels, read from the Dockerfile's LABEL instruction as Docker would.
  const imageLabels = new Map<string, Labels>();
  const imageIds = new Map<string, string>();
  let identity = 0;
  const imageId = (tag: string) => {
    if (!imageIds.has(tag)) imageIds.set(tag, `sha256:${String(++identity).padStart(64, "0")}`);
    return imageIds.get(tag)!;
  };
  let failedRevision: number | undefined;
  let failureMode: "health" | "run" = "health";
  let rollbackHealthy = true;
  let portRefusals = 0;
  let portRefusal = "";
  let refusedPort: number | undefined;
  const publishedPort = (args: readonly string[]) =>
    args[0] === "start"
      ? containers.get(args.at(-1)!)?.port
      : Number(args[args.indexOf("--publish") + 1]!.split(":")[1]);
  const matches = (name: string, labels: Labels, args: readonly string[]) =>
    args.every((arg, index) => {
      if (arg !== "--filter") return true;
      const filter = args[index + 1]!;
      if (filter.startsWith("name=")) return name.includes(filter.slice(5));
      if (!filter.startsWith("label=")) return true;
      const at = filter.indexOf("=", 6);
      return labels[filter.slice(6, at)] === filter.slice(at + 1);
    });
  const docker: DockerRunner = async (args, options) => {
    calls.push([...args]);
    if (args[0] === "context" && args[1] === "inspect") {
      return {
        code: 0,
        stdout: gate === "remote" ? "tcp://10.0.0.5:2376\n" : "unix:///var/run/docker.sock\n",
        stderr: "",
      };
    }
    if (args[0] === "port") {
      const item =
        containers.get(args[1]!) ?? [...containers.values()].find((value) => value.id === args[1]);
      if (item === undefined || args[2] !== `${SERVE_CONTAINER_PORT}/tcp`)
        return { code: 1, stdout: "", stderr: `Error: No such container: ${args[1]}` };
      const host =
        gate === "any-host"
          ? `0.0.0.0:${item.port}`
          : gate === "other-port"
            ? `127.0.0.1:${item.port + 1}`
            : `127.0.0.1:${item.port}`;
      return { code: 0, stdout: `${host}\n`, stderr: "" };
    }
    if (args[0] === "rename") {
      const entry = [...containers].find(([name, item]) => name === args[1] || item.id === args[1]);
      if (entry === undefined || containers.has(args[2]!))
        return { code: 1, stdout: "", stderr: `Error: cannot rename ${args[1]}` };
      containers.delete(entry[0]);
      containers.set(args[2]!, entry[1]);
      return OK;
    }
    const result = (stdout: string): DockerResult => ({ ...OK, stdout });
    if (args[0] === "network" && args[1] === "ls") return OK;
    if (args[0] === "image" && args[1] === "inspect") {
      if (args.at(-1) === DEFAULT_RUNTIME_IMAGE) {
        return result(
          JSON.stringify([
            {
              Id: "sha256:runtime",
              Config: {
                Labels: {
                  [RUNTIME_IMAGE_LABEL]: "serve",
                  [RUNTIME_CONTRACT_LABEL]: runtimeContract,
                },
                Env: ["NODE_VERSION=22.23.3"],
              },
            },
          ]),
        );
      }
      const tag = [...images].find((item) => imageId(item) === args.at(-1) || item === args.at(-1));
      if (tag === undefined)
        return { code: 1, stdout: "", stderr: `Error: No such image: ${args.at(-1)}` };
      if (args.includes("{{json .Config.Labels}}"))
        return result(JSON.stringify(imageLabels.get(tag) ?? {}));
      if (args.includes("{{json .Config.Env}}")) return result(JSON.stringify(IMAGE_ENV));
      // The built image's own labels (owner among them), as revisionNamesProvenHere reads them.
      return result(
        JSON.stringify({
          id: imageId(tag),
          labels: { ...imageLabels.get(tag), [LABELS.prefix]: PREFIX, [LABELS.name]: NAME },
          tags: tag.endsWith(":<none>") ? [] : [tag],
        }),
      );
    }
    if (args[0] === "image" && args[1] === "ls") {
      const format = args[args.indexOf("--format") + 1];
      return result(
        [...images]
          .map((image) =>
            format === "{{.Tag}}"
              ? image.split(":")[1]!
              : format === "{{.ID}}"
                ? imageId(image)
                : image,
          )
          .join("\n"),
      );
    }
    if (args[0] === "build") {
      const tag = args[args.indexOf("--tag") + 1]!;
      images.add(tag);
      const line =
        readFileSync(path.join(args.at(-1)!, "Dockerfile"), "utf8")
          .split("\n")
          .find((item) => item.startsWith("LABEL ")) ?? "";
      imageLabels.set(
        tag,
        Object.fromEntries(
          [...line.matchAll(/([a-z0-9.-]+)=("(?:[^"\\]|\\.)*")/g)].map((match) => [
            match[1]!,
            JSON.parse(match[2]!) as string,
          ]),
        ),
      );
      return OK;
    }
    if (args[0] === "container" && args[1] === "ls") {
      const publish = args.find((arg) => arg.startsWith("publish="));
      if (publish !== undefined)
        return result(
          [...containers]
            .filter(([, item]) => item.running && item.port === Number(publish.slice(8)))
            .map(([name]) => name)
            .join("\n"),
        );
      return result(
        [...containers]
          .filter(([name, item]) => matches(name, item.labels, args))
          .map(([name]) => name)
          .join("\n"),
      );
    }
    if (args[0] === "volume" && args[1] === "ls") {
      return result(
        [...volumes]
          .filter(([name, item]) => matches(name, item.labels, args))
          .map(([name]) => name)
          .join("\n"),
      );
    }
    if ((args[0] === "container" || args[0] === "volume") && args[1] === "inspect") {
      const name = args.at(-1)!;
      const item =
        args[0] === "container"
          ? (containers.get(name) ?? [...containers.values()].find((value) => value.id === name))
          : volumes.get(name);
      if (item === undefined) return { code: 1, stdout: "", stderr: `No such ${args[0]}: ${name}` };
      const format = args[args.indexOf("--format") + 1]!;
      // A container's env as Docker reports it: the image's own ENV, then what docker run was given.
      if (format === "{{json .Config.Env}}" && "running" in item) {
        return result(
          JSON.stringify([
            ...IMAGE_ENV,
            ...Object.entries(item.env ?? {}).map(([key, value]) => `${key}=${value}`),
          ]),
        );
      }
      if (format === "{{json .State}}" && "running" in item) {
        return result(
          JSON.stringify(
            item.running
              ? {
                  Running: true,
                  Status: "running",
                  ExitCode: 0,
                  FinishedAt: "0001-01-01T00:00:00Z",
                }
              : {
                  Running: false,
                  Status: "exited",
                  ExitCode: 0,
                  FinishedAt: "2026-11-20T00:00:00Z",
                },
          ),
        );
      }
      if (format.includes(".Id") && "running" in item) {
        item.id ??= String(++identity).padStart(64, "0");
        return result(JSON.stringify({ id: item.id, image: item.image, labels: item.labels }));
      }
      if (format.includes(".CreatedAt") && "runs" in item) {
        item.createdAt ??= `created-${++identity}`;
        return result(JSON.stringify({ createdAt: item.createdAt, labels: item.labels }));
      }
      if (format.includes("Labels")) return result(JSON.stringify(item.labels));
      const running = "running" in item && item.running === true;
      if (format.includes(".State.Status")) return result(running ? "running" : "exited");
      return result(format.includes("RestartCount") ? `${running} 0` : String(running));
    }
    if (args[0] === "volume" && args[1] === "create") {
      const name = args.at(-1)!;
      // Docker does not relabel an existing volume on `volume create`.
      if (!volumes.has(name)) volumes.set(name, { labels: labelsFrom(args), runs: [] });
      return result(name);
    }
    if (args[0] === "run" && args.includes("--rm") && args.includes("cat"))
      return result(JSON.stringify(SBOM));
    // Docker's own refusal while the host port is taken, for a run or the restart of a stopped revision.
    if (
      ((args[0] === "run" && args.includes("--detach")) || args[0] === "start") &&
      portRefusals > 0 &&
      (refusedPort === undefined || publishedPort(args) === refusedPort)
    ) {
      portRefusals -= 1;
      return { code: 125, stdout: "", stderr: portRefusal };
    }
    if (args[0] === "run" && args.includes("--detach")) {
      const labels = labelsFrom(args);
      const revision = Number(labels[LABELS.revision]);
      if (revision === failedRevision && failureMode === "run")
        return { code: 1, stdout: "", stderr: "scripted docker run failure" };
      const id = String(++identity).padStart(64, "0");
      // Only the variables named on argv reach the container, with their values from docker's own environment.
      const env = Object.fromEntries(
        args.flatMap((arg, index) => {
          if (arg !== "--env") return [];
          const value = args[index + 1]!,
            at = value.indexOf("=");
          if (at >= 0) return [[value.slice(0, at), value.slice(at + 1)]];
          const given = options?.env?.[value];
          return given === undefined ? [] : [[value, given]];
        }),
      );
      containers.set(args[args.indexOf("--name") + 1]!, {
        labels,
        running: revision !== failedRevision,
        id,
        env,
        // The id of the image it was run from, as Docker reports it in .Image.
        image: (() => {
          const tag = args.find((arg) => images.has(arg));
          return tag === undefined ? undefined : imageId(tag);
        })(),
        port: Number(args[args.indexOf("--publish") + 1]!.split(":")[1]),
      });
      return result(id);
    }
    if (args[0] === "stop" || args[0] === "start") {
      const item =
        containers.get(args.at(-1)!) ??
        [...containers.values()].find((value) => value.id === args.at(-1));
      if (item !== undefined) item.running = args[0] === "start";
      return OK;
    }
    if (args[0] === "rm") {
      for (const ref of args.slice(1)) {
        for (const [name, item] of containers)
          if (name === ref || item.id === ref) containers.delete(name);
      }
      return OK;
    }
    if (args[0] === "volume" && args[1] === "rm") {
      for (const name of args.slice(2)) volumes.delete(name);
      return OK;
    }
    if (args[0] === "image" && args[1] === "rm") {
      for (const ref of args.slice(2)) {
        for (const tag of images) if (tag === ref || imageId(tag) === ref) images.delete(tag);
      }
      return OK;
    }
    if (args[0] === "image" && args[1] === "prune") return OK;
    if (args[0] === "logs") return OK;
    throw new Error(`Unexpected Docker call: ${args.join(" ")}`);
  };
  // A managed boot reports its env like any container (the control fake alone answers []): the managed restore path and
  // the rotation read it there, so a seeded platform digest is what they see and what the restored boot gets.
  const control = controlExecFake().wrap(docker);
  const scripted: DockerRunner = async (args, options) =>
    args[0] === "container" && args[1] === "inspect" && args.includes("{{json .Config.Env}}")
      ? docker(args, options)
      : control(args, options);
  return {
    docker: scripted,
    calls,
    containers,
    images,
    imageLabels,
    setGate(next: Gate) {
      gate = next;
    },
    fail(revision: number, mode: "health" | "run" = "health") {
      failedRevision = revision;
      failureMode = mode;
    },
    unhealthyRollback() {
      rollbackHealthy = false;
    },
    refusePort(times: number, stderr: string, port?: number) {
      portRefusals = times;
      portRefusal = stderr;
      refusedPort = port;
    },
    /** Whatever listens on the port answers, whatever bearer it gets: a squatter would. Every request is recorded with its
     * Authorization header, so a test can see where the token went. */
    fetch(url: string, init?: RequestInit) {
      sent.push({ url, authorization: new Headers(init?.headers).get("authorization") });
      const port = Number(new URL(url).port);
      const live = [...containers.values()].find((item) => item.running && item.port === port);
      if (live === undefined || (!rollbackHealthy && Number(live.labels[LABELS.revision]) === 1)) {
        return new Response(JSON.stringify({ status: "unhealthy" }), { status: 503 });
      }
      return new Response(
        JSON.stringify(
          url.endsWith("/health")
            ? {
                status: "ok",
                worker: "ready",
                deployment: { name: NAME, revision: Number(live.labels[LABELS.revision]) },
              }
            : { entries: [{ id: "greet", status: "ready", loadError: null }] },
        ),
        { status: 200 },
      );
    },
    sent,
  };
}

let temporary: string;
let root: string;
let fake: ReturnType<typeof fakeDocker>;
beforeEach(async () => {
  temporary = await mkdtemp(path.join(tmpdir(), "omega-ref905-bearer-"));
  root = path.join(temporary, "project");
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), root, {
    recursive: true,
  });
  fake = fakeDocker();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => fake.fetch(url, init)),
  );
  vi.mocked(waitForHealth).mockReset();
  vi.mocked(waitForHealth).mockImplementation(async (base, options = {}) => {
    const response = await fetch(`${base}/health`);
    const body = await response.json();
    if (
      response.status !== 200 ||
      (options.revision !== undefined && body.deployment?.revision !== options.revision)
    ) {
      throw new Error("scripted revision is not healthy at requested endpoint");
    }
    return body;
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(temporary, { recursive: true, force: true });
});

const deploy = (extra: Partial<LocalDockerDeployOptions> = {}) =>
  deployLocalDocker({
    projectPath: root,
    docker: fake.docker,
    healthTimeoutMs: 1,
    port: PORT,
    ...extra,
  });
const managed = (port: number) => ({
  port,
  managedRevision: {
    expectedAdmissionGeneration:
      readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0,
  },
});
const token = () => readFileSync(tokenFileOf(root, NAME), "utf8").trim();
/** The requests that carried a bearer, from `mark` on. */
const bearers = (mark = 0) => fake.sent.slice(mark).filter((call) => call.authorization !== null);
const rotate = () =>
  rotateLocalDockerToken({
    projectPath: root,
    name: NAME,
    docker: fake.docker,
    healthTimeoutMs: 1,
    portReleaseMs: 1,
  });
/** A settled outcome holds no token: neither in an error's message nor anywhere in a result. */
const holdsNoToken = (outcome: unknown, ...values: string[]) => {
  const text = outcome instanceof Error ? outcome.message : JSON.stringify(outcome);
  for (const value of values) expect(text).not.toContain(value);
};
/** A deploy whose gate failed reports no entries it read: it fails, or it reports none. */
const reportsNoEntries = (outcome: unknown) => {
  if (outcome instanceof Error) return;
  expect((outcome as { entries?: unknown }).entries ?? []).toEqual([]);
};

describe("bearer gate: deploy-time entries checks send the token only through the gate", () => {
  it.each(FAILING)(
    "BEARER-ENTRIES-DEPLOY-UNMANAGED: %s: a first unmanaged deploy sends no token to /studio/v1/entries",
    async (_title, gate) => {
      fake.setGate(gate);
      const outcome = await settle(deploy());
      expect(bearers()).toEqual([]);
      reportsNoEntries(outcome);
      holdsNoToken(outcome, token());
    },
  );

  it.each(FAILING)(
    "BEARER-ENTRIES-DEPLOY-MANAGED: %s: a first managed deploy sends no token to /studio/v1/entries",
    async (_title, gate) => {
      fake.setGate(gate);
      const outcome = await settle(deploy(managed(PORT)));
      expect(bearers()).toEqual([]);
      reportsNoEntries(outcome);
      holdsNoToken(outcome, token());
    },
  );

  it.each(FAILING)(
    "BEARER-ENTRIES-MANAGED-REDEPLOY: %s: a managed replacement (candidate checks) sends no token",
    async (_title, gate) => {
      await deploy(managed(PORT));
      fake.setGate(gate);
      const mark = fake.sent.length;
      const outcome = await settle(deploy({ ...managed(PORT), env: { OME905_CHANGE: "1" } }));
      expect(bearers(mark)).toEqual([]);
      reportsNoEntries(outcome);
      holdsNoToken(outcome, token());
    },
  );

  it.each(FAILING)(
    "BEARER-ENTRIES-REDEPLOY: %s: a second unmanaged deploy (a replacement) sends no token",
    async (_title, gate) => {
      await deploy();
      fake.setGate(gate);
      const mark = fake.sent.length;
      const outcome = await settle(deploy({ env: { OME905_CHANGE: "1" } }));
      expect(bearers(mark)).toEqual([]);
      reportsNoEntries(outcome);
      holdsNoToken(outcome, token());
    },
  );

  it("BEARER-ENTRIES-GUARD-PATHS: with the gate passing, a changed unmanaged deploy replaces revision 1, reading entries with the token", async () => {
    await deploy();
    let mark = fake.sent.length;
    expect(await deploy({ env: { OME905_CHANGE: "1" } })).toMatchObject({
      revision: 2,
      previousRevision: 1,
      entries: [expect.objectContaining({ id: "greet" })],
    });
    expect(bearers(mark).length).toBeGreaterThan(0);
    expect(readLocalRecord(root, NAME)!.managed).toBeUndefined();
  });

  it("BEARER-ENTRIES-GUARD-MANAGED-PATHS: with the gate passing, a managed change cuts over to revision 2, reading entries with the token", async () => {
    await deploy(managed(PORT));
    expect(readLocalRecord(root, NAME)!.managed).toBeDefined();
    const mark = fake.sent.length;
    expect(await deploy({ ...managed(PORT), env: { OME905_CHANGE: "1" } })).toMatchObject({
      revision: 2,
      entries: [expect.objectContaining({ id: "greet" })],
    });
    expect(readLocalRecord(root, NAME)!.managed!.receipt.runtime.revision).toBe(2);
    expect(bearers(mark).length).toBeGreaterThan(0);
  });

  it("BEARER-ENTRIES-GUARD-LOCAL: with the gate passing, deploys read entries with the token as before", async () => {
    const first = await deploy();
    expect(first.entries).toEqual([expect.objectContaining({ id: "greet", status: "ready" })]);
    expect(bearers().length).toBeGreaterThan(0);
    expect(
      bearers().every(
        (call) =>
          call.authorization === `Bearer ${token()}` &&
          call.url.startsWith(`http://127.0.0.1:${PORT}/`),
      ),
    ).toBe(true);
  });
});

describe("bearer gate: restorePreviousBoot sends the token only through the gate", () => {
  it.each(FAILING)(
    "BEARER-RESTORE: %s: a managed restart (restorePreviousBoot) sends no token to the restored boot's port",
    async (_title, gate) => {
      await deploy(managed(PORT));
      const record = readLocalRecord(root, NAME)!;
      fake.setGate(gate);
      const mark = fake.sent.length;
      const outcome = await settle(
        restartManagedBoot({
          docker: fake.docker,
          root,
          name: NAME,
          oldId: record.managed!.containerId,
          owner: createHash("sha256").update(realpathSync(root)).digest("hex"),
          drainTimeoutS: 1,
          releaseMs: 1,
          timeoutMs: 1,
        }),
      );
      expect(bearers(mark)).toEqual([]);
      holdsNoToken(outcome, token());
    },
  );

  it("BEARER-RESTORE-GUARD-LOCAL: with the gate passing, a managed restart reads the restored boot's entries with the token", async () => {
    await deploy(managed(PORT));
    const record = readLocalRecord(root, NAME)!;
    const mark = fake.sent.length;
    await restartManagedBoot({
      docker: fake.docker,
      root,
      name: NAME,
      oldId: record.managed!.containerId,
      owner: createHash("sha256").update(realpathSync(root)).digest("hex"),
      drainTimeoutS: 1,
      releaseMs: 1,
      timeoutMs: 1,
    });
    expect(bearers(mark).length).toBeGreaterThan(0);
  });
});

describe("bearer gate: rotate-token sends neither token through a failed gate", () => {
  it.each(FAILING)(
    "BEARER-ROTATE-MANAGED: %s: a managed rotation sends neither the old nor the new token",
    async (_title, gate) => {
      await deploy(managed(PORT));
      const old = token();
      fake.setGate(gate);
      const mark = fake.sent.length;
      const outcome = await settle(rotate());
      expect(bearers(mark)).toEqual([]);
      holdsNoToken(outcome, old, token());
    },
  );

  it.each(FAILING)(
    "BEARER-ROTATE-UNMANAGED: %s: an unmanaged rotation sends neither the old nor the new token",
    async (_title, gate) => {
      await deploy();
      const old = token();
      fake.setGate(gate);
      const mark = fake.sent.length;
      const outcome = await settle(rotate());
      expect(bearers(mark)).toEqual([]);
      holdsNoToken(outcome, old, token());
    },
  );

  it("BEARER-ROTATE-GUARD-LOCAL: with the gate passing, a managed rotation checks the new boot's entries with the new token", async () => {
    await deploy(managed(PORT));
    const mark = fake.sent.length;
    expect(await rotate()).toMatchObject({ managed: true });
    expect(bearers(mark).some((call) => call.authorization === `Bearer ${token()}`)).toBe(true);
  });
});
