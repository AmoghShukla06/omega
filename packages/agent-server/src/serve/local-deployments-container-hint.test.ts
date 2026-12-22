// walk depui3 step 8: the local deployments mount reads a live record's container through `runtimeContainer` when its
// running server did not answer a stop read: an unmanaged record (no running server to ask) and a managed one whose stop read was
// unreadable. A gone container reads unknown with `container: "gone"`; an unreadable, late or failed read reads unknown with no
// key; a running one leaves the record live. A managed record whose stop read answered, a held stop and a record that is not live
// get no container read. The mount is called directly with stand-in reads and a captured answer; no Docker is run.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeLocalRecord, type LocalDeploymentRecord, type LocalRevision } from "../deploy/local-record.js";
import { createLocalDeploymentsMount, type LocalDeploymentsMountOptions } from "./local-deployments.js";

type Read = "running" | "gone" | "unreadable" | undefined;
type Row = Record<string, unknown> & { readonly name: string; readonly status: string };
type Shape = "live" | "managed" | "stopped" | "none";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function project(records: Readonly<Record<string, Shape>>): string {
  const root = mkdtempSync(path.join(tmpdir(), "local-deployments-container-hint-")); roots.push(root);
  for (const [name, shape] of Object.entries(records)) {
    const revision = { revision: 1, image: `omega-deploy-${name}:r1`, container: `omega-deploy-${name}-r1`, createdAt: "2026-11-29T09:00:00.000Z",
      status: shape === "none" ? "replaced" : "live", bundleSha256: "a".repeat(64), contentSha256: "c".repeat(64) } as LocalRevision;
    const runtime = { deploymentId: name, revision: 1, runtimeId: "runtime-one", incarnation: "boot-one" };
    writeLocalRecord(root, { schema: "omega-local-deployment/1", name, prefix: "omega-deploy", port: 18761, volume: `omega-deploy-${name}-data`, studio: true,
      current: shape === "none" ? null : 1, revisions: [revision],
      ...(shape === "stopped" ? { stopped: { at: "2026-11-29T10:00:00.000Z", by: "omega deploy", cancelInFlight: false } } : {}),
      ...(shape === "managed" ? { managed: { containerId: "b".repeat(64), controlUrl: "http://127.0.0.1:8793",
        receipt: { runtime, phase: "active", operationId: "bootstrap-boot-one", committedAdmissionGeneration: 1 } } } : {}) } as LocalDeploymentRecord, 0);
  }
  return root;
}

async function get(options: LocalDeploymentsMountOptions, pathname = "/studio/v1/deployments"): Promise<{ status: number; body: unknown }> {
  let sent: { status: number; body: unknown } | undefined;
  await createLocalDeploymentsMount(options).handle({ pathname, search: "", method: "GET", cors: {},
    sendJson: (status: number, body: unknown) => { sent = { status, body }; }, sendError: (status: number) => { sent = { status, body: null }; } } as never);
  return sent!;
}
const rows = async (options: LocalDeploymentsMountOptions) => (await get(options)).body as Row[];
const one = async (options: LocalDeploymentsMountOptions, name: string) => (await get(options, `/studio/v1/deployments/${name}`)).body as Row;

/** Stand-in reads that record each name they were asked for. */
function reads(container: (name: string) => Promise<Read> | Read, stop: (name: string) => Promise<unknown> | unknown = () => undefined, count = 5) {
  const asked = { container: [] as string[], stop: [] as string[], runs: [] as string[] };
  return {
    asked,
    options: (root: string, extra: Partial<LocalDeploymentsMountOptions> = {}): LocalDeploymentsMountOptions => ({
      projectRoot: root, project: () => "p",
      runtimeStop: (async (name: string) => { asked.stop.push(name); return await stop(name); }) as never,
      runtimeRuns: async (name: string) => { asked.runs.push(name); return count; },
      runtimeContainer: async (name: string, record: LocalDeploymentRecord) => {
        expect(record.name).toBe(name);
        asked.container.push(name);
        return await container(name);
      },
      ...extra
    } as LocalDeploymentsMountOptions)
  };
}

describe("an unmanaged live record's container", () => {
  it("gone reads unknown with container gone and no run count, on the list and the detail", async () => {
    const root = project({ walk: "live" });
    const stand = reads(() => "gone");
    const [item] = await rows(stand.options(root));
    expect(item).toEqual({ name: "walk", source: "local-docker", status: "unknown", url: "http://127.0.0.1:18761", currentRevision: 1,
      updatedAt: expect.any(String) as unknown, project: "p", container: "gone" });
    expect(await one(stand.options(root), "walk")).toMatchObject({ name: "walk", status: "unknown", container: "gone" });
    expect(Object.hasOwn(await one(stand.options(root), "walk"), "runCount")).toBe(false);
    expect(stand.asked.container).toEqual(["walk", "walk", "walk"]);
    expect(stand.asked.runs).toEqual([]);
  });

  it("unreadable reads unknown with no container key and no run count", async () => {
    const root = project({ walk: "live" });
    const stand = reads(() => "unreadable");
    for (const answer of [(await rows(stand.options(root)))[0]!, await one(stand.options(root), "walk")]) {
      expect(answer).toMatchObject({ name: "walk", status: "unknown" });
      expect(Object.hasOwn(answer, "container")).toBe(false);
      expect(Object.hasOwn(answer, "runCount")).toBe(false);
    }
    expect(stand.asked.runs).toEqual([]);
  });

  it("running leaves it live, with its run count", async () => {
    const root = project({ walk: "live" });
    const stand = reads(() => "running");
    const [item] = await rows(stand.options(root));
    expect(item).toMatchObject({ name: "walk", status: "live", runCount: 5 });
    expect(Object.hasOwn(item!, "container")).toBe(false);
    expect(await one(stand.options(root), "walk")).toMatchObject({ status: "live", runCount: 5 });
    expect(stand.asked.container).toEqual(["walk", "walk"]);
  });

  it("a late read or one that throws reads unknown with no container key; a throw is told to onReadError", async () => {
    const root = project({ late: "live", thrown: "live" });
    const told: string[] = [];
    const stand = reads((name) => name === "late" ? new Promise<never>(() => {}) : Promise.reject(new Error("docker failed")));
    const answer = await rows(stand.options(root, { runtimeReadTimeoutMs: 50, onReadError: (name) => { told.push(name); } }));
    expect(answer.map((row) => [row.name, row.status, Object.hasOwn(row, "container")])).toEqual([["late", "unknown", false], ["thrown", "unknown", false]]);
    expect(told).toEqual(["thrown"]);
    expect(stand.asked.runs).toEqual([]);
  });
});

describe("a managed live record's container", () => {
  it("is read when its stop read is unreadable: gone reads unknown with container gone, unreadable unknown with no key", async () => {
    const root = project({ boot: "managed" });
    for (const [read, key] of [["gone", true], ["unreadable", false]] as const) {
      const stand = reads(() => read, () => ({ readable: false }));
      for (const answer of [(await rows(stand.options(root)))[0]!, await one(stand.options(root), "boot")]) {
        expect(answer, read).toMatchObject({ name: "boot", status: "unknown" });
        expect(answer.container, read).toBe(key ? "gone" : undefined);
        expect(Object.hasOwn(answer, "container"), read).toBe(key);
        expect(Object.hasOwn(answer, "runCount"), read).toBe(false);
      }
      expect(stand.asked.container).toEqual(["boot", "boot"]);
      expect(stand.asked.runs).toEqual([]);
    }
  });

  it("is not read when its stop read answered with no stop held: the record reads live with its run count", async () => {
    const root = project({ boot: "managed" });
    const stand = reads(() => "gone", () => ({ readable: true, stop: undefined }));
    expect((await rows(stand.options(root)))[0]).toMatchObject({ name: "boot", status: "live", runCount: 5 });
    expect(await one(stand.options(root), "boot")).toMatchObject({ name: "boot", status: "live", runCount: 5 });
    expect(stand.asked.stop).toEqual(["boot", "boot"]);
    expect(stand.asked.container).toEqual([]);
  });
});

describe("records that get no container read", () => {
  it("a held stop reads stopped, and a record that is not live keeps its state, with no container read", async () => {
    const root = project({ held: "managed", parked: "stopped", idle: "none" });
    const stand = reads(() => "gone", (name) => name === "held" ? { readable: true, stop: { at: "2026-11-29T12:00:00.000Z", by: "token" } } : undefined);
    const answer = await rows(stand.options(root));
    expect(answer.map((row) => [row.name, row.status, Object.hasOwn(row, "container")])).toEqual([["held", "stopped", false], ["idle", "none", false], ["parked", "stopped", false]]);
    expect(stand.asked.container).toEqual([]);
  });

  it("no runtimeContainer option: an unmanaged live record reads live with no container read", async () => {
    const root = project({ walk: "live" });
    const stand = reads(() => "gone");
    const { runtimeContainer: _unused, ...options } = stand.options(root) as LocalDeploymentsMountOptions & { runtimeContainer?: unknown };
    expect((await rows(options as LocalDeploymentsMountOptions))[0]).toMatchObject({ name: "walk", status: "live", runCount: 5 });
    expect(stand.asked.container).toEqual([]);
  });
});

it("at most four container reads run at once over nine live records", async () => {
  const names = ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8", "a9"];
  const root = project(Object.fromEntries(names.map((name) => [name, "live" as const])));
  let running = 0, most = 0;
  const stand = reads(async (name) => {
    running += 1; most = Math.max(most, running);
    await new Promise((resolve) => setTimeout(resolve, 20));
    running -= 1;
    return name === "a5" ? "gone" : "running";
  });
  const answer = await rows(stand.options(root));
  expect(answer.map((row) => [row.name, row.status])).toEqual(names.map((name) => [name, name === "a5" ? "unknown" : "live"]));
  expect(answer.find((row) => row.name === "a5")).toMatchObject({ container: "gone" });
  expect([...stand.asked.container].sort()).toEqual(names);
  expect(most).toBeLessThanOrEqual(4);
  expect(most).toBeGreaterThan(1);
});
