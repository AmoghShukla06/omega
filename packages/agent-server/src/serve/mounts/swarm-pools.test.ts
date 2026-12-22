/**
 * A `command:<script>` worker pool against a real hub over HTTP: the pool reconciler reads the hub's
 * demand route, an operator-style provisioner script starts ten worker processes, and they lease and
 * finish every item through the swarm routes. Draining the queue scales the pool back to zero.
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  createSwarmPoolReconciler,
  createSwarmWorkerPool,
  parseSwarmPools,
  resolveSwarmPoolDriver,
  type SwarmPressure,
  type SwarmWorkerPool,
} from "@omega/core";
import type { ServeMountContext } from "./types.js";
import { createSwarmMount } from "./swarm.js";

const WORKERS = 10;
const ITEMS = 40;
const TOKEN = "swarm-pool-smoke-token";

const dir = mkdtempSync(path.join(os.tmpdir(), "omega-swarm-pools-"));
const goFile = path.join(dir, "go");
const provisionLog = path.join(dir, "provisioned.jsonl");

// Each worker leases, holds its item until the test opens the barrier, completes, and leases again.
// It dies on its own once the hub is gone (fetch rejects), so a failed run leaves no process behind.
const workerScript = path.join(dir, "worker.mjs");
writeFileSync(
  workerScript,
  `import fs from "node:fs";
const [workerId, labelText] = process.argv.slice(2);
const labels = Object.fromEntries(labelText.split(",").filter(Boolean).map((pair) => pair.split("=")));
const headers = { "content-type": "application/json", authorization: "Bearer " + process.env.OMEGA_SWARM_TOKEN };
const post = async (route, body) => {
  const response = await fetch(process.env.OMEGA_SWARM_URL + route, {
    method: "POST",
    headers,
    body: JSON.stringify({ swarmId: process.env.OMEGA_SWARM_ID, ...body }),
  });
  return response.json();
};
for (;;) {
  const { lease } = await post("/swarm/v1/lease", { workerId, labels, waitMs: 500 });
  if (!lease) continue;
  while (!fs.existsSync(${JSON.stringify(goFile)})) await new Promise((resolve) => setTimeout(resolve, 20));
  await post("/swarm/v1/complete", { leaseId: lease.leaseId, fence: lease.fence, result: { workerId } });
}
`,
);

// An operator's provisioner: one JSON request on stdin, one JSON answer on stdout.
const provisioner = path.join(dir, "provision.mjs");
writeFileSync(
  provisioner,
  `#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
const P = "omega-machine-provisioner/v1";
const request = JSON.parse(fs.readFileSync(0, "utf8"));
const out = (o) => process.stdout.write(JSON.stringify({ protocol: P, ok: true, ...o }) + "\\n");
if (request.verb === "provision") {
  fs.appendFileSync(${JSON.stringify(provisionLog)}, JSON.stringify({
    machineId: request.machineId,
    labels: request.spec.labels,
    hasToken: Boolean(process.env.OMEGA_SWARM_TOKEN),
    command: process.env.OMEGA_SWARM_WORKER_COMMAND,
  }) + "\\n");
  const labels = Object.entries(request.spec.labels ?? {}).map(([key, value]) => key + "=" + value).join(",");
  const child = spawn(process.execPath, [${JSON.stringify(workerScript)}, request.machineId, labels], {
    detached: true,
    stdio: "ignore",
    env: {
      PATH: process.env.PATH,
      OMEGA_SWARM_URL: process.env.OMEGA_SWARM_URL,
      OMEGA_SWARM_ID: process.env.OMEGA_SWARM_ID,
      OMEGA_SWARM_TOKEN: process.env.OMEGA_SWARM_TOKEN,
    },
  });
  child.unref();
  out({ handle: { machineId: request.machineId, providerRef: String(child.pid), running: true } });
} else if (request.verb === "terminate") {
  try { process.kill(Number(request.handle.providerRef)); } catch {}
  out({});
} else out({ handles: [] });
`,
);
chmodSync(provisioner, 0o755);

const swarm = createSwarmMount({ ownerId: "pool-smoke", shardCount: 1 });
const server: Server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const reply = (
    status: number,
    value: unknown,
    headers: Readonly<Record<string, string>> = {},
  ): void => {
    res.writeHead(status, { ...headers, "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };
  const context = {
    method: req.method ?? "GET",
    pathname: url.pathname,
    search: url.search,
    studioPage: false,
    req,
    res,
    cors: {},
    tokenAccepted: false,
    sendJson: (
      status: number,
      value: unknown,
      _pretty?: boolean,
      headers?: Readonly<Record<string, string>>,
    ) => reply(status, value, headers),
    sendError: (
      status: number,
      code: string,
      message: string,
      headers?: Readonly<Record<string, string>>,
    ) => reply(status, { error: { code, message } }, headers),
  } as unknown as ServeMountContext;
  void swarm.mount.handle(context);
});
let pool: SwarmWorkerPool | undefined;
const previousToken = process.env.OMEGA_SWARM_TOKEN;

afterAll(async () => {
  await pool?.shutdown();
  await new Promise((resolve) => server.close(resolve));
  swarm.close();
  if (previousToken === undefined) delete process.env.OMEGA_SWARM_TOKEN;
  else process.env.OMEGA_SWARM_TOKEN = previousToken;
  rmSync(dir, { recursive: true, force: true });
});

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe.skipIf(process.platform === "win32")(
  "swarm worker pool through a command:<script> provisioner",
  () => {
    it("starts ten workers that join the hub, finish every item, and are removed as the queue drains", async () => {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("no listen address");
      const hubUrl = `http://127.0.0.1:${address.port}`;
      swarm.hub.createSwarm("smoke", TOKEN);
      for (let index = 0; index < ITEMS; index += 1) {
        swarm.hub.enqueue({
          swarmId: "smoke",
          nodeId: `node-${index % 4}`,
          subtaskId: `task-${index}`,
          kind: "member",
          payload: { index },
        });
      }

      process.env.OMEGA_SWARM_TOKEN = TOKEN;
      const [spec] = parseSwarmPools({
        pools: [{ id: "vm", driver: `command:${provisioner}`, min: 0, max: WORKERS }],
      });
      pool = createSwarmWorkerPool({
        pool: spec!,
        driver: resolveSwarmPoolDriver(spec!, { swarmUrl: hubUrl, swarmId: "smoke" }),
      });
      const demand = async (): Promise<SwarmPressure> => {
        const response = await fetch(`${hubUrl}/swarm/v1/swarms/smoke/demand`, {
          headers: { authorization: `Bearer ${TOKEN}` },
        });
        expect(response.status).toBe(200);
        return (await response.json()) as SwarmPressure;
      };
      const reconciler = createSwarmPoolReconciler({ pools: [pool], demand });

      const scaledUp = await reconciler.reconcile();
      expect(scaledUp.pools[0]).toMatchObject({
        queued: ITEMS,
        desired: WORKERS,
        current: WORKERS,
      });

      // All ten hold a lease at once before any item finishes: ten distinct workers joined.
      const leased = async (): Promise<number> =>
        (await demand()).demand.reduce((sum, entry) => sum + entry.leased, 0);
      await until(async () => (await leased()) === WORKERS, "ten concurrent leases");
      // Every worker is busy, under the id the pool gave it: the pool would keep all ten.
      expect([...(await demand()).busyWorkers].sort()).toEqual(
        pool
          .workers()
          .map((worker) => worker.workerId)
          .sort(),
      );
      writeFileSync(goFile, "");
      await until(
        () =>
          swarm.hub.results("smoke").filter((result) => result.status === "done").length === ITEMS,
        "every item",
      );

      const finishers = new Set(
        swarm.hub.results("smoke").map((result) => result.result?.workerId),
      );
      expect(finishers.size).toBe(WORKERS);
      const drained = await reconciler.reconcile();
      expect(drained.pools[0]).toMatchObject({ queued: 0, leased: 0, desired: 0, current: 0 });
      expect(
        drained.pools[0]!.actions.filter(
          (action) => action.action === "terminate" && action.outcome === "ok",
        ),
      ).toHaveLength(WORKERS);

      const provisioned = readFileSync(provisionLog, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(provisioned).toHaveLength(WORKERS);
      for (const entry of provisioned) {
        expect(entry).toMatchObject({ hasToken: true, labels: { pool: "vm" } });
        expect(entry.command).toContain(`--swarm-id 'smoke'`);
        expect(entry.command).toContain(`--worker-id '${String(entry.machineId)}'`);
        expect(entry.command).not.toContain(TOKEN);
      }
      expect(existsSync(goFile)).toBe(true);
    }, 60_000);
  },
);
