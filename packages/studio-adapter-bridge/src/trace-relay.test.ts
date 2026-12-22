// Tests-first contract. All network peers are synthetic, real loopback HTTP servers.
// Raw protobuf below proves opaque transport only; the Python cases use the actual SDK.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startBridgeProcess, type BridgeProcess } from "./process.js";

type Counts = { accepted: number; forwarded: number; dropped: number };
type Relay = {
  environment: Record<string, string>;
  hidden: readonly string[];
  stats(): Counts;
  close(): void;
};
type StartRelay = (env: Readonly<Record<string, string | undefined>>) => Promise<Relay | undefined>;
type TracedProcess = BridgeProcess & { traceStats?: () => Counts };
type Captured = {
  url: string | undefined;
  headers: IncomingHttpHeaders;
  bytes: Buffer;
  response: ServerResponse;
};
const API = "synthetic-relay-api";
const SECRET = "synthetic-relay-secret";
const CAP = "x-bridge-trace-token";
const BODY = Buffer.from('{"resourceSpans":[]}');
const cleanups: Array<() => void | Promise<void>> = [];
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function bounded<T>(promise: Promise<T>, ms = 5_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("bounded fixture deadline")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function until(predicate: () => boolean, ms = 3_500): Promise<void> {
  const end = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() >= end) throw new Error("bounded fixture condition not reached");
    await delay(15);
  }
}
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function starter(): Promise<StartRelay> {
  // Missing functionality is a named assertion failure, not an import/collection failure.
  const module = (await import("./traces.js")) as Record<string, unknown>;
  expect(
    typeof module.startBridgeTraceRelay,
    "actual traces module exports startBridgeTraceRelay",
  ).toBe("function");
  return module.startBridgeTraceRelay as StartRelay;
}
async function collector(
  handle: (received: Captured) => void = (r) => {
    r.response.end();
  },
) {
  const received: Captured[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("error", () => undefined);
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const item = {
        url: req.url,
        headers: req.headers,
        bytes: Buffer.concat(chunks),
        response: res,
      };
      received.push(item);
      handle(item);
    });
  });
  await bounded(
    new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    }),
  );
  cleanups.push(() =>
    bounded(
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
    ),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("loopback collector did not bind");
  return { received, base: `http://127.0.0.1:${address.port}` };
}
function configured(base: string): Record<string, string> {
  return {
    FI_API_KEY: API,
    FI_SECRET_KEY: SECRET,
    FI_BASE_URL: `${base}/prefix`,
    OMEGA_FI_CAPTURE_CONTENT: "true",
  };
}
async function enabled(base: string): Promise<Relay> {
  const relay = await (await starter())(configured(base));
  expect(relay, "configured two-key tracing starts a relay").toBeDefined();
  if (!relay) throw new Error("configured relay unavailable");
  cleanups.push(() => relay.close());
  return relay;
}
function token(relay: Relay): string {
  const value = relay.environment.OTEL_EXPORTER_OTLP_TRACES_HEADERS;
  expect(value).toMatch(/^x-bridge-trace-token=[a-f0-9]{64}$/);
  return value!.slice(CAP.length + 1);
}
function sendTo(endpoint: string, headers: string[], body = BODY, method = "POST", route?: string) {
  const url = new URL(endpoint);
  return bounded(
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request(
        {
          hostname: url.hostname,
          port: url.port,
          method,
          path: route ?? url.pathname,
          headers: ["Host", url.host, "Connection", "close", ...headers],
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("error", reject);
          res.on("end", () =>
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
          );
        },
      );
      req.on("error", reject);
      req.setTimeout(4_000, () => req.destroy(new Error("local fixture HTTP deadline")));
      req.end(body);
    }),
  );
}
function send(relay: Relay, body = BODY, type = "application/json") {
  return sendTo(
    relay.environment.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT!,
    [CAP, token(relay), "Content-Type", type],
    body,
  );
}
function valueFree(response: { body: string }, relay: Relay) {
  for (const forbidden of [
    API,
    SECRET,
    token(relay),
    "collector-private-error",
    "synthetic-child-cookie",
  ]) {
    expect(response.body.includes(forbidden)).toBe(false);
  }
  expect(response.body.length).toBeLessThan(1_024);
  expect(Object.keys(relay.stats()).sort()).toEqual(["accepted", "dropped", "forwarded"]);
  for (const count of Object.values(relay.stats()))
    expect(Number.isInteger(count) && count >= 0).toBe(true);
}
function root(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "trace-relay-proof-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function bridge(
  dir: string,
  argv: string[],
  environment: Record<string, string>,
  named: string[] = [],
) {
  const output: string[] = [];
  const started: TracedProcess = await startBridgeProcess({
    root: dir,
    dataDir: path.join(dir, "data"),
    command: { argv, cwd: dir, env: named },
    environment,
    output: (text) => {
      output.push(text);
    },
  });
  cleanups.push(async () => {
    started.stop();
    await bounded(started.exited);
  });
  return { started, output };
}

const disabled = [
  { name: "both keys absent", values: {} },
  { name: "API key absent", values: { FI_SECRET_KEY: SECRET } },
  { name: "secret key absent", values: { FI_API_KEY: API } },
  {
    name: "tracing off",
    values: { FI_API_KEY: API, FI_SECRET_KEY: SECRET, OMEGA_FI_TRACING: "off" },
  },
  { name: "capture default off", values: { FI_API_KEY: API, FI_SECRET_KEY: SECRET } },
  {
    name: "capture off",
    values: { FI_API_KEY: API, FI_SECRET_KEY: SECRET, OMEGA_FI_CAPTURE_CONTENT: "off" },
  },
];

describe("trusted-parent trace relay", () => {
  it.each(disabled)(
    "does not expose an active relay or contact a collector when $name",
    async ({ name, values }) => {
      const peer = await collector();
      const relay = await (await starter())({ ...values, FI_BASE_URL: peer.base });
      if (relay) {
        cleanups.push(() => relay.close());
        expect(relay.environment.OTEL_EXPORTER_OTLP_ENDPOINT ?? "").toBe("");
        expect(relay.environment.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ?? "").toBe("");
      }
      if (name.includes("absent")) expect(relay).toBeUndefined();
      await delay(40);
      expect(peer.received).toHaveLength(0);
    },
  );

  it("injects only loopback standard OTEL settings and a fresh hidden capability", async () => {
    const peer = await collector();
    const first = await enabled(peer.base);
    const second = await enabled(peer.base);
    const env = first.environment;
    expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT).toBe(
      `${env.OTEL_EXPORTER_OTLP_ENDPOINT}/v1/traces`,
    );
    expect(env.OTEL_EXPORTER_OTLP_HEADERS).toBe(env.OTEL_EXPORTER_OTLP_TRACES_HEADERS);
    expect(env.OTEL_EXPORTER_OTLP_PROTOCOL).toBe("http/protobuf");
    expect(env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL).toBe("http/protobuf");
    expect(Object.keys(env).every((name) => name.startsWith("OTEL_"))).toBe(true);
    expect(first.hidden.includes(token(first))).toBe(true);
    expect(token(first) === token(second)).toBe(false);
    for (const value of Object.values(env)) {
      expect(value.includes(API) || value.includes(SECRET) || value.includes("/prefix")).toBe(
        false,
      );
    }
    expect(first.stats()).toEqual({ accepted: 0, forwarded: 0, dropped: 0 });
  });

  it.each([
    { name: "JSON", type: "application/json", bytes: BODY },
    { name: "protobuf", type: "application/x-protobuf", bytes: Buffer.from([0x0a, 0x00]) },
  ])(
    "preserves $name bytes and parent prefix with both trusted auth headers",
    async ({ type, bytes }) => {
      const peer = await collector();
      const relay = await enabled(peer.base);
      expect((await send(relay, bytes, type)).status).toBe(202);
      await until(() => relay.stats().forwarded === 1);
      expect(peer.received).toHaveLength(1);
      expect(peer.received[0]!.url).toBe("/prefix/tracer/v1/traces");
      expect(peer.received[0]!.bytes.equals(bytes)).toBe(true);
      expect(peer.received[0]!.headers["content-type"]).toBe(type);
      expect(peer.received[0]!.headers["x-api-key"] === API).toBe(true);
      expect(peer.received[0]!.headers["x-secret-key"] === SECRET).toBe(true);
      expect(relay.stats()).toEqual({ accepted: 1, forwarded: 1, dropped: 0 });
    },
  );

  it("does not forward child auth, cookies, capability or arbitrary headers", async () => {
    const peer = await collector();
    const relay = await enabled(peer.base);
    await sendTo(relay.environment.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT!, [
      CAP,
      token(relay),
      "Content-Type",
      "application/json",
      "Content-Encoding",
      "identity",
      "Authorization",
      "Bearer child-only",
      "Cookie",
      "synthetic-child-cookie",
      "X-Api-Key",
      "child-api",
      "X-Secret-Key",
      "child-secret",
      "X-Forwarded-Host",
      "child.invalid",
      "X-Child-Extra",
      "child-extra",
    ]);
    await until(() => relay.stats().forwarded === 1);
    const headers = peer.received[0]!.headers;
    expect(headers["x-api-key"] === API && headers["x-secret-key"] === SECRET).toBe(true);
    for (const name of [
      "authorization",
      "cookie",
      CAP,
      "x-forwarded-host",
      "x-child-extra",
      "content-encoding",
    ]) {
      expect(headers[name]).toBeUndefined();
    }
    expect(headers.host).toBe(new URL(peer.base).host);
  });

  it.each(["missing", "wrong", "malformed", "duplicate", "duplicate mixed case"])(
    "rejects %s capability without collector contact",
    async (kind) => {
      const peer = await collector();
      const relay = await enabled(peer.base);
      const cap = token(relay);
      const auth =
        kind === "missing"
          ? []
          : kind === "wrong"
            ? [CAP, "0".repeat(64)]
            : kind === "malformed"
              ? [CAP, `${cap},other`]
              : [CAP, cap, kind === "duplicate" ? CAP : "X-Bridge-Trace-Token", cap];
      const response = await sendTo(relay.environment.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT!, [
        "Content-Type",
        "application/json",
        ...auth,
      ]);
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(relay.stats().accepted).toBe(0);
      expect(peer.received).toHaveLength(0);
      valueFree(response, relay);
    },
  );

  it.each([
    {
      name: "GET",
      method: "GET",
      route: "/v1/traces",
      type: "application/json",
      encoding: "identity",
    },
    {
      name: "wrong route",
      method: "POST",
      route: "/other",
      type: "application/json",
      encoding: "identity",
    },
    {
      name: "query",
      method: "POST",
      route: "/v1/traces?extra=1",
      type: "application/json",
      encoding: "identity",
    },
    {
      name: "absolute form",
      method: "POST",
      route: "http://127.0.0.1/v1/traces",
      type: "application/json",
      encoding: "identity",
    },
    {
      name: "unsupported content type",
      method: "POST",
      route: "/v1/traces",
      type: "text/plain",
      encoding: "identity",
    },
    {
      name: "gzip",
      method: "POST",
      route: "/v1/traces",
      type: "application/json",
      encoding: "gzip",
    },
  ])("rejects $name without accepting a batch", async ({ method, route, type, encoding }) => {
    const peer = await collector();
    const relay = await enabled(peer.base);
    const response = await sendTo(
      relay.environment.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT!,
      [CAP, token(relay), "Content-Type", type, "Content-Encoding", encoding],
      BODY,
      method,
      route,
    );
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(relay.stats().accepted).toBe(0);
    expect(peer.received).toHaveLength(0);
    valueFree(response, relay);
  });

  it("rejects a missing content type without accepting a batch", async () => {
    const peer = await collector();
    const relay = await enabled(peer.base);
    const response = await sendTo(relay.environment.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT!, [
      CAP,
      token(relay),
    ]);
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(relay.stats().accepted).toBe(0);
    expect(peer.received).toHaveLength(0);
    valueFree(response, relay);
  });

  it("counts an upstream connection reset without reflecting an exception", async () => {
    const peer = await collector(({ response }) => response.destroy());
    const relay = await enabled(peer.base);
    const response = await send(relay);
    expect(response.status).toBe(202);
    await until(() => relay.stats().dropped === 1);
    expect(relay.stats()).toEqual({ accepted: 1, forwarded: 0, dropped: 1 });
    expect(peer.received).toHaveLength(1);
    valueFree(response, relay);
  });

  it("never follows a redirect with parent credentials and exposes no collector error body", async () => {
    const destination = await collector();
    const peer = await collector(({ response }) => {
      response.writeHead(307, { Location: `${destination.base}/never` });
      response.end(`collector-private-error ${API} ${SECRET}`);
    });
    const relay = await enabled(peer.base);
    const response = await send(relay);
    expect(response.status).toBe(202);
    await until(() => relay.stats().dropped === 1);
    expect(destination.received).toHaveLength(0);
    expect(peer.received).toHaveLength(1);
    expect(relay.stats()).toEqual({ accepted: 1, forwarded: 0, dropped: 1 });
    valueFree(response, relay);
  });

  it("counts non-2xx once without retries or reflecting upstream details", async () => {
    const peer = await collector(({ response }) => {
      response.writeHead(503);
      response.end(`collector-private-error ${SECRET}`);
    });
    const relay = await enabled(peer.base);
    const response = await send(relay);
    await until(() => relay.stats().dropped === 1);
    await delay(100);
    expect(peer.received).toHaveLength(1);
    expect(relay.stats()).toEqual({ accepted: 1, forwarded: 0, dropped: 1 });
    valueFree(response, relay);
  });

  it("accepts exactly one MiB but drops an oversized body without forwarding it", async () => {
    const peer = await collector();
    const relay = await enabled(peer.base);
    expect((await send(relay, Buffer.alloc(1_048_576), "application/x-protobuf")).status).toBe(202);
    await until(() => relay.stats().forwarded === 1);
    const response = await send(relay, Buffer.alloc(1_048_577), "application/x-protobuf");
    await until(() => relay.stats().dropped >= 1);
    expect(relay.stats().accepted).toBe(1);
    expect(peer.received).toHaveLength(1);
    valueFree(response, relay);
  });

  it("responds 202 before collector acknowledgement then counts a hanging forward as a drop", async () => {
    const peer = await collector(() => undefined);
    const relay = await enabled(peer.base);
    const response = await bounded(send(relay), 1_500);
    expect(response.status).toBe(202);
    await until(() => peer.received.length === 1);
    expect(peer.received[0]!.response.writableEnded).toBe(false);
    expect(relay.stats()).toEqual({ accepted: 1, forwarded: 0, dropped: 0 });
    await until(() => relay.stats().dropped === 1);
    expect(relay.stats().forwarded).toBe(0);
    valueFree(response, relay);
  });

  it("caps receiving plus forwarding slots at four and never queues a fifth batch", async () => {
    const peer = await collector(() => undefined);
    const relay = await enabled(peer.base);
    for (let n = 0; n < 4; n++) expect((await send(relay)).status).toBe(202);
    await until(() => peer.received.length === 4);
    const response = await send(relay);
    expect(relay.stats().accepted).toBe(4);
    expect(relay.stats().dropped).toBeGreaterThanOrEqual(1);
    valueFree(response, relay);
    await until(() => relay.stats().dropped === 5);
    expect(peer.received).toHaveLength(4);
    expect(relay.stats().forwarded).toBe(0);
  });

  it("times out incomplete receive bodies and releases their four slots", async () => {
    const peer = await collector();
    const relay = await enabled(peer.base);
    const url = new URL(relay.environment.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT!);
    let connected = 0;
    for (let n = 0; n < 4; n++) {
      const req = request(url, {
        method: "POST",
        headers: {
          [CAP]: token(relay),
          "Content-Type": "application/json",
          "Content-Length": "100",
        },
      });
      cleanups.push(() => {
        req.destroy();
      });
      req.on("error", () => undefined);
      req.on("response", (res) => res.resume());
      req.on("socket", (socket) =>
        socket.once("connect", () => {
          connected++;
        }),
      );
      req.write("{"); // Deliberately never end; bounded by relay's receive deadline.
    }
    await until(() => connected === 4);
    await delay(40);
    const overflow = await send(relay);
    expect(relay.stats().accepted).toBe(0);
    valueFree(overflow, relay);
    await until(() => relay.stats().dropped >= 5);
    expect(peer.received).toHaveLength(0);
    expect((await send(relay)).status).toBe(202);
    await until(() => relay.stats().forwarded === 1);
  });

  it("close is synchronous, aborts held forwarding and revokes the old capability", async () => {
    let aborted = false;
    const peer = await collector(({ response }) => {
      response.on("close", () => {
        aborted = true;
      });
    });
    const relay = await enabled(peer.base);
    await send(relay);
    await until(() => peer.received.length === 1);
    expect(relay.close()).toBeUndefined();
    relay.close();
    await until(() => aborted, 1_000);
    await expect(send(relay)).rejects.toBeDefined();
  });

  it.each(["userinfo", "query", "fragment", "non-loopback HTTP"])(
    "invalid %s destination never contacts a collector or creates an alternate exporter",
    async (kind) => {
      const peer = await collector();
      const invalid =
        kind === "userinfo"
          ? peer.base.replace("http://", "http://user:pass@")
          : kind === "query"
            ? `${peer.base}/?x=1`
            : kind === "fragment"
              ? `${peer.base}/#fragment`
              : "http://localhost:1";
      const relay = await (await starter())({ ...configured(peer.base), FI_BASE_URL: invalid });
      if (relay) {
        cleanups.push(() => relay.close());
        expect(relay.environment.OTEL_EXPORTER_OTLP_ENDPOINT ?? "").toBe("");
        expect(relay.environment.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ?? "").toBe("");
      }
      expect(peer.received).toHaveLength(0);
    },
  );
});

describe("actual bridge process tracing lifecycle", () => {
  it.each(["natural exit", "stop"])(
    "closes its trace listener on %s and hides the capability",
    async (kind) => {
      await starter();
      const peer = await collector();
      const dir = root();
      const code =
        "process.stdout.write(process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || 'missing');" +
        (kind === "stop" ? "process.stdin.resume();" : "");
      const { started, output } = await bridge(
        dir,
        [process.execPath, "-e", code],
        configured(peer.base),
      );
      expect(typeof started.traceStats).toBe("function");
      await until(() => output.join("").length > 0);
      const endpoint = output.join("");
      expect(endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1\/traces$/);
      const capability = started
        .hidden()
        .find((value) => /^[a-f0-9]{64}$/.test(value) && value !== started.connection.token);
      expect(capability !== undefined).toBe(true);
      if (kind === "stop") started.stop();
      await bounded(started.exited);
      await expect(
        sendTo(endpoint, [CAP, capability!, "Content-Type", "application/json"]),
      ).rejects.toBeDefined();
    },
  );

  it("settles a spawn error with value-free relay diagnostics", async () => {
    await starter();
    const peer = await collector();
    const dir = root();
    const { started } = await bridge(
      dir,
      [path.join(dir, "missing-executable")],
      configured(peer.base),
    );
    await bounded(started.exited);
    expect(typeof started.traceStats).toBe("function");
    expect(started.traceStats!()).toEqual({ accepted: 0, forwarded: 0, dropped: 0 });
    expect(peer.received).toHaveLength(0);
  });

  it("invalid configured destination disables named child exporter overrides without failing the agent", async () => {
    await starter();
    const peer = await collector();
    const dir = root();
    const code =
      "const e=process.env; const ok=!e.OTEL_EXPORTER_OTLP_ENDPOINT && !e.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT && !e.OTEL_EXPORTER_OTLP_HEADERS && !e.OTEL_EXPORTER_OTLP_TRACES_HEADERS; process.stdout.write(JSON.stringify({disabled:ok})); process.exitCode=ok?0:1;";
    const named = [
      "OTEL_EXPORTER_OTLP_ENDPOINT",
      "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
      "OTEL_EXPORTER_OTLP_HEADERS",
      "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
    ];
    const { started, output } = await bridge(
      dir,
      [process.execPath, "-e", code],
      {
        ...configured(peer.base),
        FI_BASE_URL: `${peer.base}/?bad=1`,
        OTEL_EXPORTER_OTLP_ENDPOINT: `${peer.base}/child-choice`,
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${peer.base}/child-choice`,
        OTEL_EXPORTER_OTLP_HEADERS: "child=only",
        OTEL_EXPORTER_OTLP_TRACES_HEADERS: "child=only",
      },
      named,
    );
    expect((await bounded(started.exited)).code).toBe(0);
    expect(JSON.parse(output.join(""))).toEqual({ disabled: true });
    expect(peer.received).toHaveLength(0);
  });
});

describe("relay opt-out and immediate revocation", () => {
  it.each(["FI tracing off", "core export-policy conflict"])(
    "disables automatic named exporters without failing the child for %s",
    async (mode) => {
      await starter();
      const peer = await collector();
      const dir = root();
      const named = [
        "OTEL_EXPORTER_OTLP_ENDPOINT",
        "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
        "OTEL_EXPORTER_OTLP_HEADERS",
        "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
      ];
      const code =
        "const e=process.env;const disabled=!e.OTEL_EXPORTER_OTLP_ENDPOINT&&!e.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT&&!e.OTEL_EXPORTER_OTLP_HEADERS&&!e.OTEL_EXPORTER_OTLP_TRACES_HEADERS;process.stdout.write(JSON.stringify({disabled}));process.exitCode=disabled?0:1;";
      const { started, output } = await bridge(
        dir,
        [process.execPath, "-e", code],
        {
          ...configured(peer.base),
          ...(mode === "FI tracing off"
            ? { OMEGA_FI_TRACING: "off" }
            : { OMEGA_TRACE_EXPORT_MODE: "off" }),
          OTEL_EXPORTER_OTLP_ENDPOINT: peer.base,
          OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${peer.base}/alternate`,
          OTEL_EXPORTER_OTLP_HEADERS: "child=only",
          OTEL_EXPORTER_OTLP_TRACES_HEADERS: "child=only",
        },
        named,
      );
      expect((await bounded(started.exited)).code).toBe(0);
      expect(JSON.parse(output.join(""))).toEqual({ disabled: true });
      expect(peer.received).toHaveLength(0);
    },
  );

  it("preserves explicitly named application exporter settings without FI credentials", async () => {
    await starter();
    const peer = await collector();
    const dir = root();
    const code =
      "const e=process.env;process.stdout.write(JSON.stringify({endpoint:e.OTEL_EXPORTER_OTLP_ENDPOINT,headers:e.OTEL_EXPORTER_OTLP_HEADERS}));";
    const { started, output } = await bridge(
      dir,
      [process.execPath, "-e", code],
      {
        OTEL_EXPORTER_OTLP_ENDPOINT: peer.base,
        OTEL_EXPORTER_OTLP_HEADERS: "application=owned",
      },
      ["OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_HEADERS"],
    );
    expect((await bounded(started.exited)).code).toBe(0);
    expect(JSON.parse(output.join(""))).toEqual({
      endpoint: peer.base,
      headers: "application=owned",
    });
    expect(peer.received).toHaveLength(0);
  });

  it("revokes the listener on child exit while a descendant retains output pipes", async () => {
    await starter();
    const peer = await collector();
    const dir = root();
    const code =
      "const {spawn}=require('node:child_process');spawn(process.execPath,['-e','setTimeout(()=>{},2000)'],{stdio:['ignore',1,2]});process.stdout.write(JSON.stringify({pid:process.pid,endpoint:process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT}));process.exit(0);";
    const { started, output } = await bridge(
      dir,
      [process.execPath, "-e", code],
      configured(peer.base),
    );
    await until(() => output.join("").includes("}"));
    const { pid, endpoint } = JSON.parse(output.join("")) as { pid: number; endpoint: string };
    await until(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });
    const capability = started
      .hidden()
      .find((value) => /^[a-f0-9]{64}$/.test(value) && value !== started.connection.token);
    expect(capability).toBeDefined();
    await expect(
      sendTo(endpoint, [CAP, capability!, "Content-Type", "application/json"]),
    ).rejects.toBeDefined();
    expect(peer.received).toHaveLength(0);
    await bounded(started.exited);
  });
});
