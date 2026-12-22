import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_DEPLOYMENT_SIZE_OPTIONS,
  DEPLOYMENT_GPU_SIZES,
  DEPLOYMENT_SIZES,
  DeploymentClient,
  DeploymentClientError,
  isGpuDeploymentSize,
  listDeploymentSizesWithFallback,
} from "./client.js";

// The scaling and size calls of the deployments client (EE changeWorkspaceDeploymentScaling, listWorkspaceDeploymentScalingEvents,
// listWorkspaceDeploymentSizes and changeWorkspaceDeploymentSize). Deterministic fixtures only: a fake fetch, and one loopback
// server for the wire shape. No network.
const BASE = "https://cp.example/omega";
const COLLECTION = `${BASE}/workspace/deployments`;
const TOKEN = "test-token-for-the-control-plane";
const ID = "dep-0123456789abcdef";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

interface Call {
  readonly url: string;
  readonly init: RequestInit;
}

function recorder(answer: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return answer(url, init);
  };
  return { calls, client: new DeploymentClient({ baseUrl: BASE, token: TOKEN, fetch }) };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function header(call: Call | undefined, name: string): string | null {
  return new Headers(call?.init.headers).get(name);
}

async function failure(promise: Promise<unknown>): Promise<DeploymentClientError> {
  const caught = await promise.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(caught).toBeInstanceOf(DeploymentClientError);
  return caught as DeploymentClientError;
}

const DEPLOYMENT = {
  schemaVersion: "omega-workspace-deployments/v1",
  id: ID,
  name: "sample",
  revision: 3,
  status: "live",
  url: "https://served.example",
  studioUrl: null,
  message: null,
  urlReach: "network",
  urlNote: null,
  kind: "project",
  liveRevision: 3,
  revisionCount: 3,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-02T00:00:00.000Z",
  observe: null,
  deletion: null,
  operation: null,
  size: "small",
  scale: { min: 1, max: 4, generation: 7 },
  revisions: [
    {
      revision: 3,
      status: "live",
      message: null,
      changeMessage: null,
      createdAt: "2026-11-01T00:00:00.000Z",
      bundle: { sha256: "a".repeat(64), contentSha256: "b".repeat(64), size: 10, files: 2 },
      build: null,
      env: { SETTING: "plain-setting-value" },
      secretRefs: ["SECRET_NAME_ONLY"],
      studio: true,
      image: null,
      checks: null,
    },
  ],
  history: [],
  accessToken: "Q".repeat(43),
};

const EVENT = {
  at: "2026-11-18T10:00:00.000Z",
  kind: "start",
  index: 1,
  outcome: "applied",
  reason: {
    trigger: "load_high",
    inFlightPerReplica: 5.5,
    target: 4,
    min: 1,
    max: 4,
    clamped: null,
  },
};

const SIZES = {
  schemaVersion: "omega-workspace-deployments/v1",
  sizes: [
    { id: "small", cpus: "0.5", memoryMiB: 512, available: true },
    { id: "medium", cpus: "1", memoryMiB: 1024, available: true },
    { id: "large", cpus: "2", memoryMiB: 4096, available: false },
  ],
};

describe("DeploymentClient: scale and size on the deployment", () => {
  it("reads the deployment's scale range, its generation and its size when the control plane reports them", async () => {
    const detail = await recorder(() => json(DEPLOYMENT)).client.get(ID);
    expect(detail.scale).toEqual({ min: 1, max: 4, generation: 7 });
    expect(detail.size).toBe("small");
    const bare = await recorder(() =>
      json({ ...DEPLOYMENT, scale: undefined, size: undefined }),
    ).client.get(ID);
    expect(Object.hasOwn(bare, "scale")).toBe(false);
    expect(Object.hasOwn(bare, "size")).toBe(false);
  });

  it("refuses a scale range the contract does not allow, with a fixed message", async () => {
    for (const scale of [
      { min: 5, max: 4, generation: 1 },
      { min: 0, max: 17, generation: 1 },
      { min: 1, max: 4, generation: -1 },
      { min: "1", max: 4, generation: 0 },
    ]) {
      const error = await failure(recorder(() => json({ ...DEPLOYMENT, scale })).client.get(ID));
      expect(error.code).toBe("invalid_response");
    }
  });
});

describe("DeploymentClient: changeScaling", () => {
  it("sends one PUT to /scaling with min, max and the generation it read as the fence, and a fresh Idempotency-Key", async () => {
    const { calls, client } = recorder(() =>
      json({ ...DEPLOYMENT, scale: { min: 2, max: 6, generation: 8 } }),
    );
    const changed = await client.changeScaling(ID, { min: 2, max: 6, expectedGeneration: 7 });
    expect(changed.scale).toEqual({ min: 2, max: 6, generation: 8 });
    expect(changed.deployment).toMatchObject({ id: ID, name: "sample", liveRevision: 3 });
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect([call.init.method, call.url]).toEqual(["PUT", `${COLLECTION}/${ID}/scaling`]);
    expect(JSON.parse(String(call.init.body))).toEqual({ min: 2, max: 6, expectedGeneration: 7 });
    expect(header(call, "idempotency-key")).toMatch(/^omega-scale-[0-9a-f-]{36}$/);
    expect(header(call, "content-type")).toBe("application/json");
    expect(header(call, "authorization")).toBe(`Bearer ${TOKEN}`);
    expect(call.init.redirect).toBe("error");
    await client.changeScaling(ID, { min: 2, max: 6, expectedGeneration: 7 });
    expect(header(calls[1], "idempotency-key")).not.toBe(header(call, "idempotency-key"));
    await client.changeScaling(ID, {
      min: 0,
      max: 1,
      expectedGeneration: 0,
      idempotencyKey: "retry-scale-1",
    });
    expect(header(calls[2], "idempotency-key")).toBe("retry-scale-1");
    expect(JSON.stringify(changed)).not.toContain("Q".repeat(43));
  });

  it("refuses bounds the schema does not allow, and a bad key, before any request", async () => {
    const { calls, client } = recorder(() => json(DEPLOYMENT));
    for (const options of [
      { min: 5, max: 4, expectedGeneration: 0 },
      { min: -1, max: 4, expectedGeneration: 0 },
      { min: 0, max: 0, expectedGeneration: 0 },
      { min: 0, max: 17, expectedGeneration: 0 },
      { min: 17, max: 17, expectedGeneration: 0 },
      { min: 1.5, max: 4, expectedGeneration: 0 },
      { min: 1, max: 4, expectedGeneration: -1 },
      { min: 1, max: 4, expectedGeneration: 0.5 },
      { min: 1, max: 4, expectedGeneration: 0, idempotencyKey: " padded " },
    ]) {
      expect(await failure(client.changeScaling(ID, options))).toMatchObject({
        code: "invalid_request",
      });
    }
    expect(calls).toHaveLength(0);
  });

  it("reports a stale generation as a typed scale_conflict, never with the body's text", async () => {
    const body = { error: { code: "scale_conflict", message: `generation is 9; ${TOKEN}` } };
    const { calls, client } = recorder(() => json(body, 409));
    const error = await failure(
      client.changeScaling(ID, { min: 1, max: 2, expectedGeneration: 7 }),
    );
    expect(error).toMatchObject({ code: "conflict", status: 409, serverCode: "scale_conflict" });
    expect(error.message).toContain("HTTP 409, scale_conflict");
    expect(error.message).toContain("scale changed");
    expect(error.message).not.toContain(TOKEN);
    expect(calls).toHaveLength(1);
  });

  it("refuses an answer for another deployment", async () => {
    const error = await failure(
      recorder(() => json({ ...DEPLOYMENT, id: "dep-1111111111111111" })).client.changeScaling(ID, {
        min: 1,
        max: 2,
        expectedGeneration: 7,
      }),
    );
    expect(error.code).toBe("invalid_response");
  });

  it("reaches a loopback control plane as one PUT with its JSON body and headers", async () => {
    const seen: {
      method: string;
      url: string;
      key: string | undefined;
      type: string | undefined;
      body: unknown;
    }[] = [];
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        seen.push({
          method: req.method ?? "",
          url: req.url ?? "",
          key: req.headers["idempotency-key"] as string | undefined,
          type: req.headers["content-type"],
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ...DEPLOYMENT, scale: { min: 0, max: 3, generation: 8 } }));
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const client = new DeploymentClient({
      baseUrl: `http://127.0.0.1:${port}/omega`,
      token: TOKEN,
    });
    const changed = await client.changeScaling(ID, {
      min: 0,
      max: 3,
      expectedGeneration: 7,
      idempotencyKey: "loopback-key",
    });
    expect(changed.scale).toEqual({ min: 0, max: 3, generation: 8 });
    expect(seen).toEqual([
      {
        method: "PUT",
        url: `/omega/workspace/deployments/${ID}/scaling`,
        key: "loopback-key",
        type: "application/json",
        body: { min: 0, max: 3, expectedGeneration: 7 },
      },
    ]);
  });
});

describe("DeploymentClient: scalingEvents", () => {
  it("reads the scaling events with a read-only request and keeps only typed fields", async () => {
    const { calls, client } = recorder(() =>
      json({
        deploymentId: ID,
        events: [
          EVENT,
          {
            ...EVENT,
            kind: "stop",
            index: 3,
            outcome: "retrying",
            reason: { ...EVENT.reason, trigger: "idle", clamped: "min", secret: TOKEN },
          },
        ],
      }),
    );
    const result = await client.scalingEvents(ID);
    expect(calls.map((call) => [call.init.method, call.url])).toEqual([
      ["GET", `${COLLECTION}/${ID}/scaling-events`],
    ]);
    expect(header(calls[0], "idempotency-key")).toBeNull();
    expect(result.deploymentId).toBe(ID);
    expect(result.events).toEqual([
      {
        at: EVENT.at,
        kind: "start",
        index: 1,
        outcome: "applied",
        reason: {
          trigger: "load_high",
          inFlightPerReplica: 5.5,
          target: 4,
          min: 1,
          max: 4,
          clamped: null,
        },
      },
      {
        at: EVENT.at,
        kind: "stop",
        index: 3,
        outcome: "retrying",
        reason: {
          trigger: "idle",
          inFlightPerReplica: 5.5,
          target: 4,
          min: 1,
          max: 4,
          clamped: "min",
        },
      },
    ]);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it("refuses events for another deployment or a malformed event", async () => {
    expect(
      await failure(
        recorder(() =>
          json({ deploymentId: "dep-1111111111111111", events: [] }),
        ).client.scalingEvents(ID),
      ),
    ).toMatchObject({ code: "invalid_response" });
    expect(
      await failure(
        recorder(() =>
          json({ deploymentId: ID, events: [{ ...EVENT, index: -1 }] }),
        ).client.scalingEvents(ID),
      ),
    ).toMatchObject({ code: "invalid_response" });
    expect(
      await failure(
        recorder(() => json({ deploymentId: ID, events: "none" })).client.scalingEvents(ID),
      ),
    ).toMatchObject({ code: "invalid_response" });
  });

  it("refuses more events than the contract allows, or an event time that is not a bounded date-time (review finding)", async () => {
    const many = Array.from({ length: 51 }, () => EVENT);
    expect(
      await failure(
        recorder(() => json({ deploymentId: ID, events: many })).client.scalingEvents(ID),
      ),
    ).toMatchObject({ code: "invalid_response" });
    for (const at of [
      "x",
      "2026-11-18 10:00:00Z",
      `2026-11-18T10:00:00.${"0".repeat(900)}Z`,
      "2026-13-45T99:99:99Z",
    ]) {
      expect(
        await failure(
          recorder(() =>
            json({ deploymentId: ID, events: [{ ...EVENT, at }] }),
          ).client.scalingEvents(ID),
        ),
        at.length > 40 ? "long" : at,
      ).toMatchObject({ code: "invalid_response" });
    }
  });

  it("reports autoscale_off as a typed not_found", async () => {
    const error = await failure(
      recorder(() =>
        json({ error: { code: "autoscale_off", message: "off" } }, 404),
      ).client.scalingEvents(ID),
    );
    expect(error).toMatchObject({ code: "not_found", serverCode: "autoscale_off" });
  });
});

describe("DeploymentClient: sizes", () => {
  it("lists the sizes from the collection's sizes route", async () => {
    const { calls, client } = recorder(() => json(SIZES));
    const sizes = await client.sizes();
    expect(calls.map((call) => [call.init.method, call.url])).toEqual([
      ["GET", `${COLLECTION}/sizes`],
    ]);
    expect(header(calls[0], "idempotency-key")).toBeNull();
    expect(sizes).toEqual(SIZES.sizes);
  });

  it("refuses a malformed size list", async () => {
    for (const sizes of [
      "none",
      [{ id: "small", cpus: 1, memoryMiB: 512, available: true }],
      [{ id: "small", cpus: "1", memoryMiB: 0, available: true }],
      [{ id: "Small Size", cpus: "1", memoryMiB: 512, available: true }],
      [{ id: "small", cpus: "1", memoryMiB: 512, available: "yes" }],
    ]) {
      expect(await failure(recorder(() => json({ sizes })).client.sizes())).toMatchObject({
        code: "invalid_response",
      });
    }
  });

  it("refuses more sizes than the contract's three classes (review finding)", async () => {
    expect(
      await failure(
        recorder(() => json({ sizes: [...SIZES.sizes, SIZES.sizes[0]] })).client.sizes(),
      ),
    ).toMatchObject({ code: "invalid_response" });
  });

  it("reports sizes_off as a typed not_found", async () => {
    expect(
      await failure(recorder(() => json({ error: { code: "sizes_off" } }, 404)).client.sizes()),
    ).toMatchObject({ code: "not_found", serverCode: "sizes_off" });
  });
});

describe("DeploymentClient: changeSize", () => {
  it("sends one POST to the live revision's size route with the size alone, and a fresh Idempotency-Key", async () => {
    const { calls, client } = recorder(() =>
      json({ ...DEPLOYMENT, revision: 4, status: "queued", size: "small" }, 202),
    );
    const changed = await client.changeSize(ID, 3, { size: "large" });
    expect(changed.deployment).toMatchObject({
      id: ID,
      revision: 4,
      status: "queued",
      liveRevision: 3,
    });
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect([call.init.method, call.url]).toEqual(["POST", `${COLLECTION}/${ID}/revisions/3/size`]);
    expect(JSON.parse(String(call.init.body))).toEqual({ size: "large" });
    expect(header(call, "idempotency-key")).toMatch(/^omega-size-[0-9a-f-]{36}$/);
    await client.changeSize(ID, 3, { size: "medium", idempotencyKey: "retry-size-1" });
    expect(header(calls[1], "idempotency-key")).toBe("retry-size-1");
  });

  it("refuses a size or revision the contract does not allow, before any request", async () => {
    const { calls, client } = recorder(() => json(DEPLOYMENT));
    expect(await failure(client.changeSize(ID, 3, { size: "huge" as "large" }))).toMatchObject({
      code: "invalid_request",
    });
    expect(await failure(client.changeSize(ID, 0, { size: "large" }))).toMatchObject({
      code: "invalid_request",
    });
    expect(await failure(client.changeSize(ID, 1.5, { size: "large" }))).toMatchObject({
      code: "invalid_request",
    });
    expect(await failure(client.changeSize("../x", 3, { size: "large" }))).toMatchObject({
      code: "invalid_request",
    });
    expect(calls).toHaveLength(0);
  });

  it("reports a fence refusal as a typed conflict with the live revision", async () => {
    const { calls, client } = recorder(() =>
      json(
        { error: { code: "revision_conflict", message: "no", detail: { liveRevision: 5 } } },
        409,
      ),
    );
    const error = await failure(client.changeSize(ID, 3, { size: "large" }));
    expect(error).toMatchObject({
      code: "conflict",
      serverCode: "revision_conflict",
      liveRevision: 5,
    });
    expect(calls).toHaveLength(1);
  });
});

describe("DeploymentClient: GPU sizes and gpu_unsupported handling", () => {
  const ALL_SIZES = [
    ...SIZES.sizes,
    {
      id: "gpu-t4",
      cpus: "4",
      memoryMiB: 16384,
      available: true,
      gpu: { count: 1, model: "T4", tier: "t4", vramMiB: 16384 },
    },
    {
      id: "gpu-l4",
      cpus: "4",
      memoryMiB: 16384,
      available: false,
      gpu: { count: 1, model: "L4", tier: "l4", vramMiB: 24576 },
      unavailableReason: "no L4 GPU",
    },
    {
      id: "gpu-a10g",
      cpus: "8",
      memoryMiB: 32768,
      available: false,
      gpu: { count: 1, model: "A10G", tier: "a10g", vramMiB: 24576 },
    },
    {
      id: "gpu-a100",
      cpus: "12",
      memoryMiB: 65536,
      available: false,
      gpu: { count: 1, model: "A100", tier: "a100_80gb", vramMiB: 81920 },
    },
  ];

  it("includes all GPU presets in DEPLOYMENT_SIZES and accepts hyphenated GPU size ids", async () => {
    expect(DEPLOYMENT_SIZES).toEqual([
      "small",
      "medium",
      "large",
      "gpu-t4",
      "gpu-l4",
      "gpu-a10g",
      "gpu-a100",
    ]);
    expect(DEPLOYMENT_GPU_SIZES).toEqual(["gpu-t4", "gpu-l4", "gpu-a10g", "gpu-a100"]);
    expect(isGpuDeploymentSize("gpu-t4")).toBe(true);
    expect(isGpuDeploymentSize("large")).toBe(false);

    const detail = await recorder(() => json({ ...DEPLOYMENT, size: "gpu-t4" })).client.get(ID);
    expect(detail.size).toBe("gpu-t4");
  });

  it("requests GET /sizes?includeGpu=1 when includeGpu is set and refuses more than DEPLOYMENT_SIZES.length entries", async () => {
    const { calls, client } = recorder(() => json({ sizes: ALL_SIZES }));
    const sizes = await client.sizes({ includeGpu: true });
    expect(calls.map((call) => [call.init.method, call.url])).toEqual([
      ["GET", `${COLLECTION}/sizes?includeGpu=1`],
    ]);
    expect(sizes).toEqual(ALL_SIZES);

    const tooMany = [
      ...ALL_SIZES,
      { id: "gpu-extra", cpus: "16", memoryMiB: 65536, available: false },
    ];
    expect(
      await failure(recorder(() => json({ sizes: tooMany })).client.sizes({ includeGpu: true })),
    ).toMatchObject({ code: "invalid_response" });
  });

  it("sends GPU sizes on changeSize and reports 400 gpu_unsupported clearly", async () => {
    const { calls, client } = recorder(() =>
      json({ ...DEPLOYMENT, revision: 4, status: "queued", size: "gpu-t4" }, 202),
    );
    await client.changeSize(ID, 3, { size: "gpu-t4" });
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ size: "gpu-t4" });

    const refused = await failure(
      recorder(() =>
        json({ error: { code: "gpu_unsupported", message: "no gpu" } }, 400),
      ).client.changeSize(ID, 3, { size: "gpu-t4" }),
    );
    expect(refused).toMatchObject({ code: "bad_request", serverCode: "gpu_unsupported" });
    expect(refused.message).toContain("gpu_unsupported");
    expect(refused.message).toContain("never fall back to CPU");
  });

  it("falls back cleanly to DEFAULT_DEPLOYMENT_SIZE_OPTIONS when the control plane is offline", async () => {
    const live = await listDeploymentSizesWithFallback(
      recorder(() => json({ sizes: ALL_SIZES })).client,
      { includeGpu: true },
    );
    expect(live).toEqual({ sizes: ALL_SIZES, source: "live" });

    const offline = await listDeploymentSizesWithFallback(undefined, { includeGpu: true });
    expect(offline).toEqual({ sizes: DEFAULT_DEPLOYMENT_SIZE_OPTIONS, source: "fallback" });

    const cpuOnlyFallback = await listDeploymentSizesWithFallback(undefined, { includeGpu: false });
    expect(cpuOnlyFallback.source).toBe("fallback");
    expect(cpuOnlyFallback.sizes.map((s) => s.id)).toEqual(["small", "medium", "large"]);
  });
});
