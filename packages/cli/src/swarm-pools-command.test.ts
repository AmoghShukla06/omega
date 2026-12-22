import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SwarmPoolDriver } from "@omega/core";

import { swarmCommand } from "./swarm-pools-command.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function specFile(spec: unknown): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "omega-swarm-cli-"));
  dirs.push(dir);
  const file = path.join(dir, "swarm.json");
  writeFileSync(file, JSON.stringify(spec));
  return file;
}

function fakeDriver(): { readonly driver: SwarmPoolDriver; readonly started: string[] } {
  const started: string[] = [];
  return {
    started,
    driver: {
      kind: "fake",
      async provision(workerId) {
        started.push(workerId);
        return { workerId, providerRef: workerId, startedAtMs: started.length };
      },
      async terminate() {},
    },
  };
}

describe("omega swarm pools", () => {
  it("sizes each pool from the hub's demand and prints the byo worker line", async () => {
    const out: string[] = [];
    const requests: { readonly url: string; readonly authorization: string | null }[] = [];
    const fake = fakeDriver();
    const file = specFile({
      swarm: "https://hub.example.com/",
      swarmId: "swarm-a",
      pools: [
        { id: "vms", driver: "command:/opt/omega/provision-gcp", min: 0, max: 4, slots: 2 },
        { id: "laptops", driver: "byo", min: 0, max: 50, labels: { gpu: "m3" } },
      ],
    });
    const code = await swarmCommand(["pools", file, "--once"], {
      env: { OMEGA_SWARM_TOKEN: "hub-token" },
      drivers: { vms: fake.driver },
      write: (text) => out.push(text),
      fetch: (async (url: string, init?: RequestInit) => {
        requests.push({ url, authorization: new Headers(init?.headers).get("authorization") });
        return new Response(
          JSON.stringify({
            demand: [
              { requires: {}, queued: 5, leased: 0 },
              { requires: { gpu: "m3" }, queued: 3, leased: 1 },
              { requires: { gpu: "h100" }, queued: 2, leased: 0 },
            ],
            busyWorkers: [],
          }),
        );
      }) as typeof fetch,
    });

    expect(code).toBe(0);
    expect(requests).toEqual([
      {
        url: "https://hub.example.com/swarm/v1/swarms/swarm-a/demand",
        authorization: "Bearer hub-token",
      },
    ]);
    expect(fake.started).toEqual(["vms-w1", "vms-w2", "vms-w3"]);
    const printed = out.join("");
    expect(printed).toContain(
      `--join-token "$OMEGA_SWARM_TOKEN" --watch --slots 1 --labels 'gpu=m3' --labels 'pool=laptops'`,
    );
    expect(printed).toContain(
      "vms (command:/opt/omega/provision-gcp): 5 queued, 0 leased, 3/3 workers",
    );
    expect(printed).toContain("laptops (byo): 3 queued, 1 leased, 0/4 workers");
    expect(printed).toContain("unplaced: 2 queued and 0 leased items match no pool's labels");
    expect(printed).not.toContain("hub-token");
  });

  it("refuses a hosted pool before anything starts", async () => {
    const out: string[] = [];
    const file = specFile({ pools: [{ driver: "e2b", min: 0, max: 10 }] });
    const code = await swarmCommand(
      ["pools", file, "--swarm", "https://hub.example.com", "--swarm-id", "swarm-a", "--once"],
      {
        env: { OMEGA_SWARM_TOKEN: "hub-token" },
        write: (text) => out.push(text),
        fetch: (async () => {
          throw new Error("no demand read expected");
        }) as typeof fetch,
      },
    );
    expect(code).toBe(1);
    expect(out.join("")).toMatch(/e2b is not registered|single-use tokens/u);
  });

  it("needs a hub, a swarm id and a token", async () => {
    const out: string[] = [];
    const file = specFile({ pools: [{ driver: "byo", min: 0, max: 1 }] });
    expect(
      await swarmCommand(["pools", file, "--once"], {
        env: { OMEGA_SWARM_TOKEN: "t" },
        write: (text) => out.push(text),
      }),
    ).toBe(2);
    expect(
      await swarmCommand(["pools", file, "--swarm", "https://hub.example.com", "--swarm-id", "a"], {
        env: {},
        write: (text) => out.push(text),
      }),
    ).toBe(2);
    expect(out.join("")).toContain("Set OMEGA_SWARM_TOKEN");
    expect(await swarmCommand([], { write: (text) => out.push(text) })).toBe(2);
  });

  it("keeps reconciling until stopped, then removes the workers it started", async () => {
    const out: string[] = [];
    const fake = fakeDriver();
    const terminated: string[] = [];
    const driver: SwarmPoolDriver = {
      ...fake.driver,
      terminate: async (worker) => void terminated.push(worker.workerId),
    };
    let stop!: () => void;
    const stopped = new Promise<void>((resolve) => {
      stop = resolve;
    });
    let reads = 0;
    const file = specFile({
      swarm: "https://hub.example.com",
      swarmId: "a",
      pools: [{ id: "vms", driver: "docker", min: 1, max: 3 }],
    });
    const run = swarmCommand(["pools", file, "--interval-ms", "100"], {
      env: { OMEGA_SWARM_TOKEN: "t" },
      drivers: { vms: driver },
      stopped,
      write: (text) => out.push(text),
      fetch: (async () => {
        reads += 1;
        if (reads === 2) stop();
        return new Response(
          JSON.stringify({ demand: [{ requires: {}, queued: 2, leased: 0 }], busyWorkers: [] }),
        );
      }) as typeof fetch,
    });
    expect(await run).toBe(0);
    expect(fake.started).toEqual(["vms-w1", "vms-w2"]);
    expect(terminated).toEqual(["vms-w2", "vms-w1"]);
  });
});
