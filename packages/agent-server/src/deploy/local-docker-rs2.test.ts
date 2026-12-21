// RS-2: a managed `omega deploy start --local-docker` reads the runtime's stop (GET /studio/v1/deployment/stop through
// gatedRuntimeStop) and hands it to confirmResume. A Studio emergency stop (POST /studio/v1/deployment/stop) does not take the
// CLI's lifecycle lock, so it can land after that read and before the fenced "resume" exec is dispatched.
//
// Expected behaviour (the fix in local-docker.ts controlLocalLocked):
// - With a confirmResume function, the runtime's stop is read a second time, through the same gate with a fresh
//   `container inspect --format {{.State.Status}}`, after the "state" exec and prepareDeploymentFanout and before the two
//   writeLocalRecord calls. One small local helper does the inspect and the gatedRuntimeStop read for both reads.
// - The second read is compared with the first by identity: at and by (or no stop), and the readable flag. When they differ
//   (a stop appeared, a different stop, or the read became unreadable), confirmResume is called again with the second
//   read's stop and readable flag, so the CLI names it and refuses without --yes.
// - A throw from that second call refuses the start: no "resume" exec is dispatched, resumeLocalDocker rejects with the
//   caller's error, and the record is left as it was (no pendingDelivery written).
// - When both reads agree, confirmResume is called once, as before this change.
// - The window between the second read and the runtime applying the resume (the record writes and the exec spawn) is a
//   documented limit of this fix.
// Synthetic Docker and fetch: no daemon, no network.
import { createHash } from "node:crypto";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { StopState } from "../serve/revision-control.js";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { SERVE_CONTAINER_PORT } from "./dockerfile.js";
import { resumeLocalDocker } from "./local-docker.js";
import {
  LABELS,
  readLocalRecord,
  recordDirectory,
  tokenFileOf,
  writeControlCredential,
  writeLocalRecord,
  type LocalDeploymentRecord,
} from "./local-record.js";

const credential = `revision-control-${"c".repeat(43)}`;
const TOKEN = `synthetic-deploy-token-${"t".repeat(20)}`;
const NAME = "ref905-rs2-fixture",
  PREFIX = "ome905rs2",
  PORT = 18141;
const STUDIO_STOP = {
  at: "2026-11-27T10:00:00.000Z",
  by: "studio:alice",
  reason: "incident 9: leaking traces",
  cancelInFlight: true,
};
const PLAIN_RUNTIME_STOP = {
  at: "2026-11-27T09:00:00.000Z",
  by: "revision-control:omega deploy",
  cancelInFlight: false,
};
const request = { by: "omega deploy" };
const cleanups: string[] = [];
afterEach(async () => {
  for (const directory of cleanups.splice(0)) await rm(directory, { recursive: true, force: true });
});
const ID = createHash("sha256").update("ref905-rs2-boot").digest("hex");

class Refused extends Error {}
interface Seen {
  readonly stop: unknown;
  readonly readable: boolean;
  readonly locked: boolean;
  readonly execsBefore: readonly string[];
}

/** A fresh clone of the fixture project with a settled managed record (stopped as given) and the deployment's token file. */
async function managedProject(stopped: StopState) {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-ref905-rs2-"));
  cleanups.push(directory);
  const root = path.join(directory, "project");
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), root, {
    recursive: true,
  });
  const runtime = {
    deploymentId: NAME,
    revision: 1,
    runtimeId: "runtime-one",
    incarnation: "boot-one",
  };
  const record: LocalDeploymentRecord = {
    schema: "omega-local-deployment/1",
    name: NAME,
    prefix: PREFIX,
    port: PORT,
    volume: `${PREFIX}-data`,
    studio: true,
    current: 1,
    stopped,
    revisions: [
      {
        revision: 1,
        container: `${PREFIX}-r1`,
        image: `${PREFIX}:r1`,
        status: "live",
        createdAt: STUDIO_STOP.at,
        bundleSha256: "bundle",
        contentSha256: "content",
      },
    ],
    managed: {
      containerId: ID,
      controlUrl: "http://127.0.0.1:8792",
      receipt: {
        runtime,
        phase: "active",
        operationId: `bootstrap-${runtime.incarnation}`,
        committedAdmissionGeneration: 3,
      },
    },
  };
  writeLocalRecord(root, record, 0);
  writeControlCredential(root, NAME, 1, credential);
  writeFileSync(tokenFileOf(root, NAME), `${TOKEN}\n`, { mode: 0o600 });
  const owner = createHash("sha256").update(realpathSync(root)).digest("hex");
  return { root, record, owner };
}

/** Docker holding this deployment's own proven live boot, the runtime-stop gate passing (running, local unix endpoint, the serve
 * port on 127.0.0.1:PORT), and the fenced control exec. `onState` runs inside the "state" exec, before it answers; `status` is
 * what `container inspect --format {{.State.Status}}` answers at the time of the call. */
function managedDocker(owner: string, receipt: unknown, hooks: { onState?: () => void } = {}) {
  const calls: string[][] = [];
  const box = { status: "running" };
  const runner: DockerRunner = async (args): Promise<DockerResult> => {
    calls.push([...args]);
    if (
      args[0] === "container" &&
      args[1] === "inspect" &&
      args[3] === "{{.State.Status}}" &&
      args[4] === ID
    )
      return { code: 0, stdout: `${box.status}\n`, stderr: "" };
    if (args[0] === "context" && args[1] === "inspect")
      return { code: 0, stdout: "unix:///var/run/docker.sock\n", stderr: "" };
    if (args[0] === "port" && args[1] === ID && args[2] === `${SERVE_CONTAINER_PORT}/tcp`)
      return { code: 0, stdout: `127.0.0.1:${PORT}\n`, stderr: "" };
    if (args[0] === "container" && args[1] === "inspect") {
      return {
        code: 0,
        stdout: JSON.stringify({
          id: ID,
          labels: {
            [LABELS.managed]: "local-docker",
            [LABELS.prefix]: PREFIX,
            [LABELS.name]: NAME,
            [LABELS.owner]: owner,
            [LABELS.revision]: "1",
          },
        }),
        stderr: "",
      };
    }
    if (args[0] === "exec") {
      const verb = args.at(-2);
      // this scripted boot has no GET /revision/stop-state (an older boot), so gatedRuntimeStop falls back to the serve read
      // these tests script through studioFetch.
      if (verb === "stop-state")
        return {
          code: 0,
          stdout: JSON.stringify({ status: 404, body: { error: "not_found" } }),
          stderr: "",
        };
      if (verb === "state") {
        hooks.onState?.();
        return { code: 0, stdout: JSON.stringify({ status: 200, body: receipt }), stderr: "" };
      }
      return {
        code: 0,
        stdout: JSON.stringify({ status: 200, body: { stopped: null } }),
        stderr: "",
      };
    }
    throw new Error(`Unexpected scripted Docker operation: ${args.join(" ")}`);
  };
  return { runner, calls, box };
}
const execs = (calls: readonly string[][]) =>
  calls.filter((args) => args[0] === "exec").map((args) => args.at(-2)!);

type Reply = { status: number; body: unknown } | Error;
/** A fetch standing in for the deployment's runtime: GET /studio/v1/deployment/stop answers `box.reply` at the time of the call
 * (or throws it when an Error). A test changes `box.reply` to land a Studio stop between reads. */
function studioFetch(first: Reply) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const box: { reply: Reply } = { reply: first };
  const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(url), init });
    const reply = box.reply;
    if (reply instanceof Error) throw reply;
    return new Response(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body), {
      status: reply.status,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetch: fetch as typeof globalThis.fetch, calls, box };
}

/** A confirmResume that records what it was given (and whether the lifecycle lock was held then), and refuses when `refuse`. */
function confirmer(
  root: string,
  calls: () => readonly string[][],
  refuse: (stop: unknown, readable: boolean) => boolean,
) {
  const seen: Seen[] = [];
  const confirmResume = (stop: unknown, readable: boolean) => {
    seen.push({
      stop,
      readable,
      locked: existsSync(path.join(recordDirectory(root, NAME), "lifecycle-lock.json")),
      execsBefore: execs(calls()),
    });
    if (refuse(stop, readable)) throw new Refused("refused by the caller");
  };
  return { seen, confirmResume };
}
const named = (stop: unknown) => stop !== undefined && stop !== null;
const emergency = (stop: unknown) =>
  typeof stop === "object" &&
  stop !== null &&
  (stop as { cancelInFlight?: unknown }).cancelInFlight === true;
type ResumeOptions = Parameters<typeof resumeLocalDocker>[0];

describe("RS-2: a Studio stop that lands after the first runtime-stop read is confirmed again before the resume is dispatched", () => {
  it("RS2-STOP-ON-SECOND-READ: the first read sees no stop, the second sees a Studio stop: it is named, refused, and nothing resumes", async () => {
    const f = await managedProject(null);
    const fake = managedDocker(f.owner, f.record.managed!.receipt);
    const studio = studioFetch({ status: 200, body: { stopped: null } });
    const confirm = confirmer(
      f.root,
      () => fake.calls,
      (stop) => {
        // The Studio stop lands right after the caller accepted the first read.
        studio.box.reply = { status: 200, body: { stopped: STUDIO_STOP } };
        return named(stop);
      },
    );
    const before = readLocalRecord(f.root, NAME);
    await expect(
      resumeLocalDocker({
        projectRoot: f.root,
        name: NAME,
        docker: fake.runner,
        request,
        retries: 0,
        fetch: studio.fetch,
        confirmResume: confirm.confirmResume,
      } as ResumeOptions),
    ).rejects.toBeInstanceOf(Refused);
    expect(confirm.seen).toEqual([
      expect.objectContaining({ stop: undefined, readable: true, locked: true }),
      expect.objectContaining({
        stop: expect.objectContaining({
          at: STUDIO_STOP.at,
          by: "studio:alice",
          reason: STUDIO_STOP.reason,
        }),
        readable: true,
        locked: true,
      }),
    ]);
    expect(execs(fake.calls)).not.toContain("resume");
    // A refusal at the second read leaves the record as it was: no pendingDelivery, no stop cleared.
    expect(readLocalRecord(f.root, NAME)).toEqual(before);
    expect(studio.calls).toHaveLength(2);
    for (const call of studio.calls) {
      expect(call.url).toBe(`http://127.0.0.1:${PORT}/studio/v1/deployment/stop`);
      expect(new Headers(call.init?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    }
  });

  it('RS2-STOP-DURING-STATE-EXEC: a Studio stop landing during the "state" exec is read after it and refused; no resume exec', async () => {
    const f = await managedProject(null);
    const studio = studioFetch({ status: 200, body: { stopped: null } });
    const fake = managedDocker(f.owner, f.record.managed!.receipt, {
      onState: () => {
        studio.box.reply = { status: 200, body: { stopped: STUDIO_STOP } };
      },
    });
    const confirm = confirmer(
      f.root,
      () => fake.calls,
      (stop) => named(stop),
    );
    const before = readLocalRecord(f.root, NAME);
    await expect(
      resumeLocalDocker({
        projectRoot: f.root,
        name: NAME,
        docker: fake.runner,
        request,
        retries: 0,
        fetch: studio.fetch,
        confirmResume: confirm.confirmResume,
      } as ResumeOptions),
    ).rejects.toBeInstanceOf(Refused);
    expect(confirm.seen).toHaveLength(2);
    expect(confirm.seen[1]).toMatchObject({
      stop: { at: STUDIO_STOP.at, by: "studio:alice", cancelInFlight: true },
      readable: true,
      locked: true,
    });
    // The second read comes after the "state" exec and before any "resume" exec.
    expect(confirm.seen[1]!.execsBefore).toContain("state");
    expect(confirm.seen[1]!.execsBefore).not.toContain("resume");
    expect(execs(fake.calls)).not.toContain("resume");
    expect(readLocalRecord(f.root, NAME)).toEqual(before);
  });

  it("RS2-DIFFERENT-STOP: a plain runtime stop accepted at the first read, replaced by a Studio emergency stop, is confirmed again and refused", async () => {
    const f = await managedProject(null);
    const studio = studioFetch({ status: 200, body: { stopped: PLAIN_RUNTIME_STOP } });
    const fake = managedDocker(f.owner, f.record.managed!.receipt, {
      onState: () => {
        studio.box.reply = { status: 200, body: { stopped: STUDIO_STOP } };
      },
    });
    const confirm = confirmer(
      f.root,
      () => fake.calls,
      (stop) => emergency(stop),
    );
    const before = readLocalRecord(f.root, NAME);
    await expect(
      resumeLocalDocker({
        projectRoot: f.root,
        name: NAME,
        docker: fake.runner,
        request,
        retries: 0,
        fetch: studio.fetch,
        confirmResume: confirm.confirmResume,
      } as ResumeOptions),
    ).rejects.toBeInstanceOf(Refused);
    expect(confirm.seen).toEqual([
      expect.objectContaining({
        stop: expect.objectContaining({ by: "revision-control:omega deploy" }),
        readable: true,
      }),
      expect.objectContaining({
        stop: expect.objectContaining({ by: "studio:alice", cancelInFlight: true }),
        readable: true,
      }),
    ]);
    expect(execs(fake.calls)).not.toContain("resume");
    expect(readLocalRecord(f.root, NAME)).toEqual(before);
  });

  it("RS2-UNREADABLE-ON-SECOND-READ: a runtime stop that cannot be read the second time (network failure) is reported unreadable and refused", async () => {
    const f = await managedProject(null);
    const studio = studioFetch({ status: 200, body: { stopped: null } });
    const fake = managedDocker(f.owner, f.record.managed!.receipt, {
      onState: () => {
        studio.box.reply = new Error("connect ECONNREFUSED");
      },
    });
    const confirm = confirmer(
      f.root,
      () => fake.calls,
      (_stop, readable) => !readable,
    );
    await expect(
      resumeLocalDocker({
        projectRoot: f.root,
        name: NAME,
        docker: fake.runner,
        request,
        retries: 0,
        fetch: studio.fetch,
        confirmResume: confirm.confirmResume,
      } as ResumeOptions),
    ).rejects.toBeInstanceOf(Refused);
    expect(confirm.seen).toEqual([
      expect.objectContaining({ stop: undefined, readable: true }),
      expect.objectContaining({ stop: undefined, readable: false }),
    ]);
    expect(execs(fake.calls)).not.toContain("resume");
  });

  it("RS2-FRESH-INSPECT: the boot stops running after the first read: the second read inspects it again, finds it unreadable, and refuses", async () => {
    const f = await managedProject(null);
    const studio = studioFetch({ status: 200, body: { stopped: null } });
    const fake: ReturnType<typeof managedDocker> = managedDocker(
      f.owner,
      f.record.managed!.receipt,
      {
        onState: () => {
          fake.box.status = "exited";
        },
      },
    );
    const confirm = confirmer(
      f.root,
      () => fake.calls,
      (_stop, readable) => !readable,
    );
    await expect(
      resumeLocalDocker({
        projectRoot: f.root,
        name: NAME,
        docker: fake.runner,
        request,
        retries: 0,
        fetch: studio.fetch,
        confirmResume: confirm.confirmResume,
      } as ResumeOptions),
    ).rejects.toBeInstanceOf(Refused);
    expect(confirm.seen).toEqual([
      expect.objectContaining({ stop: undefined, readable: true }),
      expect.objectContaining({ stop: undefined, readable: false }),
    ]);
    // The gate fails on the fresh inspect: the second read sends nothing.
    expect(studio.calls).toHaveLength(1);
    expect(execs(fake.calls)).not.toContain("resume");
  });

  it("RS2-ACCEPTED-SECOND-CONFIRM: a caller that accepts the Studio stop at the second confirmation lets the resume clear it", async () => {
    const f = await managedProject(null);
    const studio = studioFetch({ status: 200, body: { stopped: null } });
    const fake = managedDocker(f.owner, f.record.managed!.receipt, {
      onState: () => {
        studio.box.reply = { status: 200, body: { stopped: STUDIO_STOP } };
      },
    });
    const confirm = confirmer(
      f.root,
      () => fake.calls,
      () => false,
    );
    expect(
      await resumeLocalDocker({
        projectRoot: f.root,
        name: NAME,
        docker: fake.runner,
        request,
        retries: 0,
        fetch: studio.fetch,
        confirmResume: confirm.confirmResume,
      } as ResumeOptions),
    ).toMatchObject({ complete: true, replicas: [{ outcome: "resumed" }] });
    expect(confirm.seen).toHaveLength(2);
    expect(confirm.seen[1]).toMatchObject({ stop: { by: "studio:alice" }, readable: true });
    expect(confirm.seen[1]!.execsBefore).not.toContain("resume");
    expect(execs(fake.calls)).toContain("resume");
  });

  it("RS2-SAME-STOP-READ-TWICE: the runtime's stop is read again before dispatch; an equal stop is confirmed once and the resume proceeds", async () => {
    const f = await managedProject(null);
    const fake = managedDocker(f.owner, f.record.managed!.receipt);
    const studio = studioFetch({ status: 200, body: { stopped: PLAIN_RUNTIME_STOP } });
    const confirm = confirmer(
      f.root,
      () => fake.calls,
      () => false,
    );
    expect(
      await resumeLocalDocker({
        projectRoot: f.root,
        name: NAME,
        docker: fake.runner,
        request,
        retries: 0,
        fetch: studio.fetch,
        confirmResume: confirm.confirmResume,
      } as ResumeOptions),
    ).toMatchObject({ complete: true });
    expect(studio.calls).toHaveLength(2);
    expect(confirm.seen).toHaveLength(1);
    expect(execs(fake.calls)).toContain("resume");
  });

  it("RS2-GUARD-NO-CONFIRM: without a confirmResume function the runtime's stop is not read at all", async () => {
    const f = await managedProject(null);
    const fake = managedDocker(f.owner, f.record.managed!.receipt);
    const studio = studioFetch({ status: 200, body: { stopped: STUDIO_STOP } });
    expect(
      await resumeLocalDocker({
        projectRoot: f.root,
        name: NAME,
        docker: fake.runner,
        request,
        retries: 0,
        fetch: studio.fetch,
      } as ResumeOptions),
    ).toMatchObject({ complete: true });
    expect(studio.calls).toEqual([]);
  });
});
