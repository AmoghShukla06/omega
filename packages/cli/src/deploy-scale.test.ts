// `omega deploy scale` and `omega deploy sizes` against a loopback stand-in for an EE control plane (no Docker, model or
// network): every argument refusal comes before any request; a range change is ONE PUT /scaling fenced on the generation
// it read; a size change is ONE POST on the live revision's /size; each change carries an Idempotency-Key; a conflict is
// reported, never retried; the token is never printed.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";
import { OPTION_SOURCES } from "./help-option-sources-data.js";
import { COMPLETION_SPEC } from "./completions-templates.js";

const TOKEN = "test-scale-management-token";
const ID = "dep-0123456789abcdef";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const directories: string[] = [];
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
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function capture() {
  const out: string[] = [],
    err: string[] = [];
  return {
    out,
    err,
    io: {
      print: (line: string) => {
        out.push(line);
      },
      printError: (line: string) => {
        err.push(line);
      },
      env: {} as NodeJS.ProcessEnv,
    },
  };
}

interface Seen {
  readonly method: string;
  readonly url: string;
  readonly key: string | undefined;
  readonly authorization: string | undefined;
  readonly body: unknown;
}
type Reply = { status: number; body: unknown };

const deployment = (extra: Record<string, unknown> = {}) => ({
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
  revisions: [],
  history: [],
  ...extra,
});

const EVENTS = {
  deploymentId: ID,
  events: [
    {
      at: "2026-11-18T10:05:00.000Z",
      kind: "stop",
      index: 2,
      outcome: "applied",
      reason: {
        trigger: "load_low",
        inFlightPerReplica: 0.25,
        target: 4,
        min: 1,
        max: 4,
        clamped: null,
      },
    },
    {
      at: "2026-11-18T10:00:00.000Z",
      kind: "start",
      index: 2,
      outcome: "retrying",
      reason: {
        trigger: "load_high",
        inFlightPerReplica: 6.5,
        target: 4,
        min: 1,
        max: 4,
        clamped: "max",
      },
    },
  ],
};

const SIZES = {
  schemaVersion: "omega-workspace-deployments/v1",
  sizes: [
    { id: "small", cpus: "0.5", memoryMiB: 512, available: true },
    { id: "medium", cpus: "1", memoryMiB: 1024, available: true },
    { id: "large", cpus: "2", memoryMiB: 4096, available: false },
  ],
};

/** An EE control plane on loopback: list, get, scaling, scaling-events, sizes and size, answering only TOKEN. */
async function controlPlane(answer?: (seen: Seen) => Reply | undefined) {
  const seen: Seen[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const request: Seen = {
        method: req.method ?? "",
        url: req.url ?? "",
        key: req.headers["idempotency-key"] as string | undefined,
        authorization: req.headers.authorization,
        body: text === "" ? undefined : JSON.parse(text),
      };
      seen.push(request);
      const reply = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const custom = answer?.(request);
      if (custom !== undefined) {
        reply(custom.status, custom.body);
        return;
      }
      if (request.authorization !== `Bearer ${TOKEN}`) {
        reply(401, { error: { code: "unauthorized" } });
        return;
      }
      const route = `${request.method} ${request.url}`;
      if (route === "GET /workspace/deployments") reply(200, { deployments: [deployment()] });
      else if (route === `GET /workspace/deployments/${ID}`) reply(200, deployment());
      else if (route === `PUT /workspace/deployments/${ID}/scaling`) {
        const body = request.body as { min: number; max: number; expectedGeneration: number };
        reply(
          200,
          deployment({
            scale: { min: body.min, max: body.max, generation: body.expectedGeneration + 1 },
          }),
        );
      } else if (route === `GET /workspace/deployments/${ID}/scaling-events`) reply(200, EVENTS);
      else if (
        route === "GET /workspace/deployments/sizes" ||
        route === "GET /workspace/deployments/sizes?includeGpu=1"
      )
        reply(200, SIZES);
      else if (route === `POST /workspace/deployments/${ID}/revisions/3/size`)
        reply(202, deployment({ revision: 4, status: "queued" }));
      else reply(404, { error: { code: "not_found" } });
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const dir = await mkdtemp(path.join(tmpdir(), "omega-deploy-scale-"));
  directories.push(dir);
  const tokenFile = path.join(dir, "token");
  await writeFile(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
  const target = ["--control-plane", url, "--token-file", tokenFile];
  return { seen, url, target, named: [...target, "--name", "sample"] };
}

const changes = (seen: readonly Seen[]) => seen.filter((item) => item.method !== "GET");

describe("omega deploy scale: arguments are refused before any request (exit 2)", () => {
  it.each([
    [[], "--min, --max, --size or --events"],
    [["--min", "abc", "--yes"], "--min"],
    [["--min", "-1", "--yes"], "--min"],
    [["--min", "17", "--yes"], "--min"],
    [["--min", "1.5", "--yes"], "--min"],
    [["--max", "0", "--yes"], "--max"],
    [["--max", "17", "--yes"], "--max"],
    [["--min", "5", "--max", "2", "--yes"], "--min"],
    [["--size", "huge", "--yes"], "--size"],
    [["--size", "large", "--min", "1", "--yes"], "--size"],
    [["--events", "--min", "1"], "--events"],
    [["--events", "--yes"], "--events"],
    [["--events", "--idempotency-key", "k"], "--events"],
    [["--min", "1", "--yes", "--idempotency-key", " padded"], "--idempotency-key"],
  ])("scale %j", async (extra, phrase) => {
    const cp = await controlPlane();
    const run = capture();
    expect(await deployCommand(["scale", ...cp.named, ...extra], run.io)).toBe(2);
    expect(run.err.join("\n")).toContain(phrase);
    expect(cp.seen).toEqual([]);
    expect(run.out).toEqual([]);
  });

  it("keeps the scale options to omega deploy scale", () => {
    const remote = [
      "--control-plane",
      "https://cp.example/omega",
      "--token-file",
      "/fixed/token",
      "--name",
      "sample",
    ];
    for (const flag of [
      ["--min", "1"],
      ["--max", "2"],
      ["--size", "large"],
      ["--events"],
      ["--idempotency-key", "k"],
    ]) {
      expect(() => parseDeployArgs(["status", ...remote, ...flag]), flag[0]).toThrow(
        `${flag[0]} is for omega deploy scale`,
      );
    }
    expect(
      parseDeployArgs(["scale", ...remote, "--min", "0", "--max", "16", "--yes"]),
    ).toMatchObject({ action: "scale", scaleMin: 0, scaleMax: 16, yes: true });
    expect(
      parseDeployArgs([
        "scale",
        ...remote,
        "--size",
        "medium",
        "--yes",
        "--idempotency-key",
        "k-1",
      ]),
    ).toMatchObject({ action: "scale", size: "medium", idempotencyKey: "k-1" });
    expect(parseDeployArgs(["scale", ...remote, "--events"])).toMatchObject({
      action: "scale",
      events: true,
    });
    expect(() =>
      parseDeployArgs([
        "scale",
        "--control-plane",
        "https://cp.example/omega",
        "--token-file",
        "/fixed/token",
        "--min",
        "1",
      ]),
    ).toThrow("--name <name>");
    // Replaced (L5): scale --local-docker is a local verb now; --min/--max stay the control plane's replica range.
    expect(() =>
      parseDeployArgs(["scale", "--local-docker", "--name", "sample", "--min", "1"]),
    ).toThrow(
      "--min is a control plane's replica range; with --local-docker use --replicas, --memory and --cpus",
    );
  });

  it("needs --yes for a change, before the token is read or any request is made (exit 2, like restart and env)", async () => {
    const cp = await controlPlane();
    for (const extra of [
      ["--min", "1", "--max", "2"],
      ["--size", "large"],
    ]) {
      const run = capture();
      expect(await deployCommand(["scale", ...cp.named, ...extra], run.io)).toBe(2);
      expect(run.err.join("\n")).toContain("--yes");
    }
    expect(cp.seen).toEqual([]);
  });
});

describe("omega deploy scale --min/--max: one PUT /scaling", () => {
  it("reads the deployment, then sends ONE PUT with min, max, the generation it read and a fresh UUID Idempotency-Key", async () => {
    const cp = await controlPlane();
    const run = capture();
    expect(
      await deployCommand(["scale", ...cp.named, "--min", "2", "--max", "6", "--yes"], run.io),
    ).toBe(0);
    expect(cp.seen.map((item) => `${item.method} ${item.url}`)).toEqual([
      "GET /workspace/deployments",
      `GET /workspace/deployments/${ID}`,
      `PUT /workspace/deployments/${ID}/scaling`,
    ]);
    const put = changes(cp.seen);
    expect(put).toHaveLength(1);
    expect(put[0]!.body).toEqual({ min: 2, max: 6, expectedGeneration: 7 });
    expect(put[0]!.key).toMatch(UUID);
    expect(run.out.join("\n")).toContain("Scaled sample: min 2, max 6 (was min 1, max 4)");
    expect(run.err).toEqual([]);
    const again = capture();
    expect(
      await deployCommand(["scale", ...cp.named, "--min", "2", "--max", "6", "--yes"], again.io),
    ).toBe(0);
    expect(changes(cp.seen)[1]!.key).not.toBe(put[0]!.key);
  });

  it("sends --idempotency-key as it is, and fills the bound not given from the scale it read", async () => {
    const cp = await controlPlane();
    const run = capture();
    expect(
      await deployCommand(
        ["scale", ...cp.named, "--max", "9", "--yes", "--idempotency-key", "retry-scale-1"],
        run.io,
      ),
    ).toBe(0);
    expect(changes(cp.seen)).toMatchObject([
      { key: "retry-scale-1", body: { min: 1, max: 9, expectedGeneration: 7 } },
    ]);
    const low = capture();
    expect(await deployCommand(["scale", ...cp.named, "--min", "0", "--yes"], low.io)).toBe(0);
    expect(changes(cp.seen)[1]!.body).toEqual({ min: 0, max: 4, expectedGeneration: 7 });
  });

  it("refuses a bound that would cross the one it read, and a first range given by half, without a PUT", async () => {
    const cp = await controlPlane();
    const crossed = capture();
    expect(await deployCommand(["scale", ...cp.named, "--min", "6", "--yes"], crossed.io)).toBe(2);
    expect(crossed.err.join("\n")).toContain("--min");
    const fresh = await controlPlane((seen) =>
      seen.method === "GET" && seen.url === `/workspace/deployments/${ID}`
        ? { status: 200, body: deployment({ scale: undefined }) }
        : undefined,
    );
    const half = capture();
    expect(await deployCommand(["scale", ...fresh.named, "--max", "3", "--yes"], half.io)).toBe(2);
    expect(half.err.join("\n")).toContain("both --min and --max");
    expect(changes(cp.seen)).toEqual([]);
    expect(changes(fresh.seen)).toEqual([]);
    const both = capture();
    expect(
      await deployCommand(["scale", ...fresh.named, "--min", "1", "--max", "3", "--yes"], both.io),
    ).toBe(0);
    expect(changes(fresh.seen)).toMatchObject([
      { body: { min: 1, max: 3, expectedGeneration: 0 } },
    ]);
  });

  it("reports a stale generation (scale_conflict) and exits 1 without retrying", async () => {
    const cp = await controlPlane((seen) =>
      seen.method === "PUT"
        ? { status: 409, body: { error: { code: "scale_conflict", message: `stale ${TOKEN}` } } }
        : undefined,
    );
    const run = capture();
    expect(
      await deployCommand(["scale", ...cp.named, "--min", "2", "--max", "3", "--yes"], run.io),
    ).toBe(1);
    expect(changes(cp.seen)).toHaveLength(1);
    expect(run.err.join("\n")).toContain("changed while this command ran");
    expect(`${run.out.join("\n")}${run.err.join("\n")}`).not.toContain(TOKEN);
  });

  it("names the key to retry with when the change may or may not have happened", async () => {
    const cp = await controlPlane((seen) =>
      seen.method === "PUT"
        ? { status: 503, body: { error: { code: "deployments_unavailable" } } }
        : undefined,
    );
    const run = capture();
    expect(
      await deployCommand(["scale", ...cp.named, "--min", "2", "--max", "3", "--yes"], run.io),
    ).toBe(1);
    const key = changes(cp.seen)[0]!.key!;
    expect(run.err.join("\n")).toContain(`--idempotency-key ${key}`);
  });

  it("says scaling is off because the operator set the replica cap to 0 or the control plane is older", async () => {
    const cp = await controlPlane((seen) =>
      seen.method === "PUT" ? { status: 404, body: { error: { code: "scaling_off" } } } : undefined,
    );
    const run = capture();
    expect(
      await deployCommand(["scale", ...cp.named, "--min", "2", "--max", "3", "--yes"], run.io),
    ).toBe(1);
    expect(run.err.join("\n")).toContain(
      "Scaling is off on this control plane: its operator set OMEGA_WORKSPACE_DEPLOY_MAX_REPLICAS to 0, or it predates EE 6fb08253 and has no replica cap set.",
    );
    expect(run.err.join("\n")).not.toContain("is not configured");
  });

  it("prints the change as one JSON object with --json, token redacted", async () => {
    const cp = await controlPlane();
    const run = capture();
    expect(
      await deployCommand(
        ["scale", ...cp.named, "--min", "2", "--max", "6", "--yes", "--json"],
        run.io,
      ),
    ).toBe(0);
    const value = JSON.parse(run.out.join("\n")) as {
      scale: unknown;
      previous: unknown;
      idempotencyKey: string;
      deployment: { id: string };
    };
    expect(value.scale).toEqual({ min: 2, max: 6, generation: 8 });
    expect(value.previous).toEqual({ min: 1, max: 4, generation: 7 });
    expect(value.idempotencyKey).toBe(changes(cp.seen)[0]!.key);
    expect(value.deployment.id).toBe(ID);
    expect(run.out.join("\n")).not.toContain(TOKEN);
  });

  it("adds the token advice to a refused token, and never prints the token", async () => {
    const cp = await controlPlane((seen) =>
      seen.method === "PUT"
        ? { status: 403, body: { error: { code: "forbidden", message: TOKEN } } }
        : undefined,
    );
    const run = capture();
    expect(
      await deployCommand(["scale", ...cp.named, "--min", "2", "--max", "3", "--yes"], run.io),
    ).toBe(1);
    expect(run.err.join("\n")).toContain("HTTP 403");
    expect(run.err.join("\n")).toMatch(/token-file|OMEGA_CONTROL_PLANE_TOKEN/);
    expect(run.err.join("\n")).not.toContain(TOKEN);
  });
});

describe("omega deploy scale --size: one POST on the live revision", () => {
  it("reads the live revision, then sends ONE POST to its /size with the size and a UUID Idempotency-Key", async () => {
    const cp = await controlPlane();
    const run = capture();
    expect(await deployCommand(["scale", ...cp.named, "--size", "large", "--yes"], run.io)).toBe(0);
    expect(cp.seen.map((item) => `${item.method} ${item.url}`)).toEqual([
      "GET /workspace/deployments",
      `GET /workspace/deployments/${ID}`,
      `POST /workspace/deployments/${ID}/revisions/3/size`,
    ]);
    const post = changes(cp.seen)[0]!;
    expect(post.body).toEqual({ size: "large" });
    expect(post.key).toMatch(UUID);
    const text = run.out.join("\n");
    expect(text).toContain("large");
    expect(text).toContain("revision 4");
    expect(text).toContain("live revision 3");
  });

  it("prints the live revision on a fence refusal and exits 1 without retrying", async () => {
    const cp = await controlPlane((seen) =>
      seen.method === "POST"
        ? {
            status: 409,
            body: { error: { code: "revision_conflict", detail: { liveRevision: 5 } } },
          }
        : undefined,
    );
    const run = capture();
    expect(await deployCommand(["scale", ...cp.named, "--size", "large", "--yes"], run.io)).toBe(1);
    expect(changes(cp.seen)).toHaveLength(1);
    expect(run.err.join("\n")).toContain("revision 5 is live");
    const busy = await controlPlane((seen) =>
      seen.method === "POST"
        ? { status: 409, body: { error: { code: "deployment_busy" } } }
        : undefined,
    );
    const second = capture();
    expect(
      await deployCommand(["scale", ...busy.named, "--size", "large", "--yes"], second.io),
    ).toBe(1);
    expect(changes(busy.seen)).toHaveLength(1);
    expect(second.err.join("\n")).toContain("live revision 3");
  });

  it("sends nothing when no revision is live, or the deployment already has that size", async () => {
    const none = await controlPlane((seen) =>
      seen.method === "GET" && seen.url === `/workspace/deployments/${ID}`
        ? { status: 200, body: deployment({ liveRevision: null }) }
        : undefined,
    );
    const run = capture();
    expect(await deployCommand(["scale", ...none.named, "--size", "large", "--yes"], run.io)).toBe(
      1,
    );
    expect(run.err.join("\n")).toContain("no live revision");
    expect(changes(none.seen)).toEqual([]);
    const same = await controlPlane();
    const already = capture();
    expect(
      await deployCommand(["scale", ...same.named, "--size", "small", "--yes"], already.io),
    ).toBe(0);
    expect(already.out.join("\n")).toContain("already small");
    expect(changes(same.seen)).toEqual([]);
  });

  it("resizes when the reported size belongs to a newer revision that is not live (review finding)", async () => {
    const cp = await controlPlane((seen) =>
      seen.method === "GET" && seen.url === `/workspace/deployments/${ID}`
        ? { status: 200, body: deployment({ revision: 4, liveRevision: 3, size: "large" }) }
        : undefined,
    );
    const run = capture();
    expect(
      await deployCommand(["scale", ...cp.named, "--size", "large", "--yes", "--json"], run.io),
    ).toBe(0);
    expect(changes(cp.seen).map((item) => `${item.method} ${item.url}`)).toEqual([
      `POST /workspace/deployments/${ID}/revisions/3/size`,
    ]);
    expect(JSON.parse(run.out.join("\n"))).toMatchObject({
      size: { requested: "large", previous: null, fromRevision: 3 },
    });
  });

  it("says why a 409 that is not a fence refused the resize, and names a reused key (review finding)", async () => {
    const busy = await controlPlane((seen) =>
      seen.method === "POST"
        ? { status: 409, body: { error: { code: "deployment_busy" } } }
        : undefined,
    );
    const first = capture();
    expect(
      await deployCommand(["scale", ...busy.named, "--size", "large", "--yes"], first.io),
    ).toBe(1);
    expect(first.err.join("\n")).toContain("Another change to this deployment is running");
    const reused = await controlPlane((seen) =>
      seen.method !== "GET"
        ? { status: 409, body: { error: { code: "idempotency_conflict" } } }
        : undefined,
    );
    for (const extra of [
      ["--size", "large"],
      ["--min", "1", "--max", "2"],
    ]) {
      const run = capture();
      expect(
        await deployCommand(
          ["scale", ...reused.named, ...extra, "--yes", "--idempotency-key", "old-key"],
          run.io,
        ),
      ).toBe(1);
      expect(run.err.join("\n")).toContain(
        "Idempotency-Key was already used for a different request",
      );
    }
    expect(changes(reused.seen)).toHaveLength(2);
  });

  it("prints the size change as JSON with --json", async () => {
    const cp = await controlPlane();
    const run = capture();
    expect(
      await deployCommand(
        [
          "scale",
          ...cp.named,
          "--size",
          "medium",
          "--yes",
          "--json",
          "--idempotency-key",
          "size-key",
        ],
        run.io,
      ),
    ).toBe(0);
    expect(changes(cp.seen)[0]!.key).toBe("size-key");
    expect(JSON.parse(run.out.join("\n"))).toMatchObject({
      size: { requested: "medium", previous: "small", fromRevision: 3, revision: 4 },
      idempotencyKey: "size-key",
    });
  });
});

describe("omega deploy scale --events", () => {
  it("prints the scaling history as a table, newest first", async () => {
    const cp = await controlPlane();
    const run = capture();
    expect(await deployCommand(["scale", ...cp.named, "--events"], run.io)).toBe(0);
    expect(cp.seen.map((item) => `${item.method} ${item.url}`)).toEqual([
      "GET /workspace/deployments",
      `GET /workspace/deployments/${ID}/scaling-events`,
    ]);
    const [title, head, first, second] = run.out;
    expect(title).toContain("sample: 2 scaling events, newest first");
    for (const column of [
      "at",
      "action",
      "replica",
      "outcome",
      "trigger",
      "in-flight",
      "target",
      "range",
      "clamped",
    ])
      expect(head).toContain(column);
    expect(first).toMatch(
      /2026-11-18T10:05:00\.000Z\s+stop\s+2\s+applied\s+load_low\s+0\.25\s+4\s+1-4\s+-/,
    );
    expect(second).toMatch(/start\s+2\s+retrying\s+load_high\s+6\.50\s+4\s+1-4\s+max/);
  });

  it("prints the events as JSON, an empty history in words, and autoscale_off as an explanation", async () => {
    const cp = await controlPlane();
    const json = capture();
    expect(await deployCommand(["scale", ...cp.named, "--events", "--json"], json.io)).toBe(0);
    expect(JSON.parse(json.out.join("\n"))).toEqual({
      deployment: { id: ID, name: "sample" },
      events: EVENTS.events,
    });
    const empty = await controlPlane((seen) =>
      seen.url.endsWith("/scaling-events")
        ? { status: 200, body: { deploymentId: ID, events: [] } }
        : undefined,
    );
    const none = capture();
    expect(await deployCommand(["scale", ...empty.named, "--events"], none.io)).toBe(0);
    expect(none.out).toEqual(["No scaling events recorded for sample."]);
    const off = await controlPlane((seen) =>
      seen.url.endsWith("/scaling-events")
        ? { status: 404, body: { error: { code: "autoscale_off" } } }
        : undefined,
    );
    const run = capture();
    expect(await deployCommand(["scale", ...off.named, "--events"], run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("Autoscaling is off for sample");
  });
});

describe("omega deploy sizes", () => {
  it("prints the available sizes as a table, needing no --name", async () => {
    const cp = await controlPlane();
    const run = capture();
    expect(await deployCommand(["sizes", ...cp.target], run.io)).toBe(0);
    expect(cp.seen.map((item) => `${item.method} ${item.url}`)).toEqual([
      "GET /workspace/deployments/sizes?includeGpu=1",
    ]);
    expect(run.out[0]).toMatch(/size\s+cpus\s+memory\s+available/);
    expect(run.out[1]).toMatch(/small\s+0\.5\s+512 MiB\s+yes/);
    expect(run.out[3]).toMatch(/large\s+2\s+4096 MiB\s+no/);
  });

  it("prints JSON with --json, sizes_off as an explanation, and refuses scale options", async () => {
    const cp = await controlPlane();
    const json = capture();
    expect(await deployCommand(["sizes", ...cp.target, "--json"], json.io)).toBe(0);
    expect(JSON.parse(json.out.join("\n"))).toEqual({ sizes: SIZES.sizes });
    const off = await controlPlane(() => ({ status: 404, body: { error: { code: "sizes_off" } } }));
    const run = capture();
    expect(await deployCommand(["sizes", ...off.target], run.io)).toBe(1);
    expect(run.err.join("\n")).toContain(
      "Sizes are off on this control plane. They are on by default at EE 6fb08253 or later; ask its operator.",
    );
    expect(run.err.join("\n")).not.toContain("pool capacity is not set");
    const wrong = capture();
    expect(await deployCommand(["sizes", ...cp.target, "--size", "large"], wrong.io)).toBe(2);
    expect(wrong.err.join("\n")).toContain("--size is for omega deploy scale");
  });

  it("strips terminal controls from what the control plane sends", async () => {
    const cp = await controlPlane(() => ({
      status: 200,
      body: { sizes: [{ id: "small", cpus: "0.5\u001b[31m", memoryMiB: 512, available: true }] },
    }));
    const run = capture();
    expect(await deployCommand(["sizes", ...cp.target], run.io)).toBe(0);
    expect(run.out.join("\n")).not.toContain("\u001b");
  });
});

describe("omega deploy scale and sizes: help, usage, completions and option sources", () => {
  it("documents both verbs in the deploy help and the full reference", () => {
    const help = deployHelp();
    expect(help).toContain(
      "omega deploy scale --control-plane <url> --token-file <path> --name <name> [--min <n>] [--max <n>] [--size <name>] --yes [--idempotency-key <key>] [--json]",
    );
    expect(help).toContain(
      "omega deploy scale --control-plane <url> --token-file <path> --name <name> --events [--json]",
    );
    expect(help).toContain("omega deploy sizes --control-plane <url> --token-file <path> [--json]");
    for (const flag of ["--min", "--max", "--size", "--events", "--idempotency-key"])
      expect(help).toMatch(new RegExp(`^  ${flag}\\b`, "mu"));
    const reference = readFileSync(new URL("./cli-main.ts", import.meta.url), "utf8");
    expect(reference).toContain(
      "  omega deploy scale --control-plane <url> --token-file <path> --name <name> [--min <n>] [--max <n>] [--size <name>] --yes",
    );
    expect(reference).toContain(
      "  omega deploy sizes --control-plane <url> --token-file <path> [--json]",
    );
  });

  it("lists scale and sizes in the deploy completions", () => {
    const deploy = COMPLETION_SPEC.commands.find((command) => command.name === "deploy");
    expect(deploy?.subcommands?.map((sub) => sub.name)).toEqual(
      expect.arrayContaining(["scale", "sizes"]),
    );
  });

  it("records where each new deploy option's input comes from, in one contiguous block after the deploy rows", () => {
    const deployRows = OPTION_SOURCES.map((source, index) => ({ source, index })).filter(
      ({ source }) => source.families?.length === 1 && source.families[0] === "deploy",
    );
    for (const option of ["--min", "--size", "--idempotency-key"]) {
      expect(
        deployRows.filter(({ source }) => source.options.includes(option)),
        option,
      ).toHaveLength(1);
    }
    const added = deployRows.filter(({ source }) =>
      ["--min", "--size", "--idempotency-key"].some((option) => source.options.includes(option)),
    );
    // One contiguous block among the deploy rows; later deploy commands add their own blocks after it.
    const first = added[0]!.index;
    expect(added.map(({ index }) => index)).toEqual([first, first + 1, first + 2]);
    expect(deployRows.findIndex(({ index }) => index === first)).toBeGreaterThan(0);
    expect(
      deployRows.find(({ source }) => source.options.includes("--max"))?.source.authored,
    ).toMatch(/scale/);
  });
});

import { fetchAvailableSizes, OFFLINE_DEPLOYMENT_SIZES } from "./deploy-scale.js";

describe("GPU deployment sizes: parsing, GET sizes?includeGpu, deploy --size, and gpu_unsupported refusals", () => {
  const GPU_SIZES = {
    schemaVersion: "omega-workspace-deployments/v1",
    sizes: [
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
        unavailableReason: "size gpu-l4 requires GPU model L4",
      },
      {
        id: "gpu-a10g",
        cpus: "8",
        memoryMiB: 32768,
        available: false,
        gpu: { count: 1, model: "A10G", tier: "a10g", vramMiB: 24576 },
        unavailableReason: "size gpu-a10g requires GPU model A10G",
      },
      {
        id: "gpu-a100",
        cpus: "12",
        memoryMiB: 65536,
        available: false,
        gpu: { count: 1, model: "A100", tier: "a100_80gb", vramMiB: 81920 },
        unavailableReason: "size gpu-a100 requires GPU model A100",
      },
    ],
  };

  it("accepts all GPU size presets on both omega deploy and omega deploy scale, and refuses --size on --local-docker", () => {
    const remote = ["--control-plane", "https://cp.example/omega", "--token-file", "/fixed/token"];
    for (const gpuSize of ["gpu-t4", "gpu-l4", "gpu-a10g", "gpu-a100"] as const) {
      expect(parseDeployArgs([...remote, "--name", "sample", "--size", gpuSize])).toMatchObject({
        action: "deploy",
        size: gpuSize,
      });
      expect(
        parseDeployArgs(["scale", ...remote, "--name", "sample", "--size", gpuSize, "--yes"]),
      ).toMatchObject({ action: "scale", size: gpuSize });
    }
    expect(() =>
      parseDeployArgs(["--local-docker", "--name", "sample", "--size", "gpu-t4"]),
    ).toThrow("--size is for a control plane deploy");
  });

  it("reads GPU sizes from GET /workspace/deployments/sizes?includeGpu=1 and displays GPU details", async () => {
    const cp = await controlPlane((seen) =>
      seen.url === "/workspace/deployments/sizes?includeGpu=1"
        ? { status: 200, body: GPU_SIZES }
        : undefined,
    );
    const run = capture();
    expect(await deployCommand(["sizes", ...cp.target], run.io)).toBe(0);
    expect(cp.seen.map((item) => `${item.method} ${item.url}`)).toEqual([
      "GET /workspace/deployments/sizes?includeGpu=1",
    ]);
    const output = run.out.join("\n");
    expect(output).toContain("gpu-t4");
    expect(output).toContain("1x T4 (16 GiB)");
    expect(output).toContain("gpu-a100");
    expect(output).toContain("size gpu-l4 requires GPU model L4");
  });

  it("resizes to a GPU size on a GPU host and surfaces gpu_unsupported clearly on a CPU-only host", async () => {
    const gpuHost = await controlPlane((seen) =>
      seen.method === "POST" && seen.url === `/workspace/deployments/${ID}/revisions/3/size`
        ? { status: 202, body: deployment({ revision: 4, status: "queued", size: "gpu-t4" }) }
        : undefined,
    );
    const ok = capture();
    expect(
      await deployCommand(["scale", ...gpuHost.named, "--size", "gpu-t4", "--yes"], ok.io),
    ).toBe(0);
    expect(changes(gpuHost.seen)[0]?.body).toEqual({ size: "gpu-t4" });
    expect(ok.out.join("\n")).toContain("Resizing sample to gpu-t4");

    const cpuHost = await controlPlane((seen) =>
      seen.method === "POST" && seen.url === `/workspace/deployments/${ID}/revisions/3/size`
        ? { status: 400, body: { error: { code: "gpu_unsupported", message: "no gpu on host" } } }
        : undefined,
    );
    const refused = capture();
    expect(
      await deployCommand(["scale", ...cpuHost.named, "--size", "gpu-t4", "--yes"], refused.io),
    ).toBe(1);
    const errText = refused.err.join("\n");
    expect(errText).toContain("gpu_unsupported");
    expect(errText).toContain("gpu-t4");
    expect(errText).toContain("never fall back to CPU");
  });

  it("sends size on omega deploy --size gpu-t4 and surfaces gpu_unsupported refusal to both CLI stderr and wizard onDeploy callback", async () => {
    const project = await mkdtemp(path.join(tmpdir(), "omega-deploy-gpu-proj-"));
    directories.push(project);
    await writeFile(
      path.join(project, "package.json"),
      JSON.stringify({ name: "gpu-demo", version: "1.0.0" }),
    );
    await writeFile(path.join(project, "agent.mjs"), "export default { run: () => 'ok' };\n");
    await writeFile(
      path.join(project, "omega.config.json"),
      JSON.stringify({ entry: "./agent.mjs" }),
    );

    const okCp = await controlPlane((seen) =>
      seen.method === "POST" && seen.url === "/workspace/deployments"
        ? { status: 201, body: deployment({ revision: 1, status: "live", size: "gpu-t4" }) }
        : undefined,
    );
    const ok = capture();
    expect(
      await deployCommand(
        ["--project", project, ...okCp.target, "--name", "sample", "--size", "gpu-t4"],
        ok.io,
      ),
    ).toBe(0);
    const post = changes(okCp.seen)[0];
    expect((post?.body as Record<string, unknown>)?.size).toBe("gpu-t4");

    const cpuCp = await controlPlane((seen) =>
      seen.method === "POST" && seen.url === "/workspace/deployments"
        ? { status: 400, body: { error: { code: "gpu_unsupported", message: "CPU-only host" } } }
        : undefined,
    );
    const refused = capture();
    const events: unknown[] = [];
    const code = await deployCommand(
      ["--project", project, ...cpuCp.target, "--name", "sample", "--size", "gpu-t4"],
      {
        ...refused.io,
        onDeploy: (event) => {
          events.push(event);
        },
      },
    );
    expect(code).toBe(1);
    expect(refused.err.join("\n")).toContain("gpu_unsupported");
    expect(refused.err.join("\n")).toContain("gpu-t4");
    expect(refused.err.join("\n")).toContain("never fall back to CPU");
    expect(events).toContainEqual({ refusal: { reason: "gpu_unsupported", size: "gpu-t4" } });
  });

  it("reads live sizes via fetchAvailableSizes and falls back to OFFLINE_DEPLOYMENT_SIZES when offline", async () => {
    const live = await fetchAvailableSizes({
      sizes: async (opts) => {
        expect(opts).toEqual({ includeGpu: true });
        return GPU_SIZES.sizes;
      },
    });
    expect(live.source).toBe("live");
    expect(live.sizes.map((item) => item.id)).toContain("gpu-t4");

    const offline = await fetchAvailableSizes({
      sizes: async () => {
        throw new Error("network unreachable");
      },
    });
    expect(offline.source).toBe("fallback");
    expect(offline.sizes).toEqual(OFFLINE_DEPLOYMENT_SIZES);
    expect(offline.sizes.map((item) => item.id)).toEqual([
      "small",
      "medium",
      "large",
      "gpu-t4",
      "gpu-l4",
      "gpu-a10g",
      "gpu-a100",
    ]);
  });
});
