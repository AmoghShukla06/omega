// Live Python OTLP SDK integration test through startBridgeProcess.
// TRACE_RELAY_PYTHON names the pinned SDK venv; absence is NOT_RUN, never a skipped pass.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
const FIXTURE = fileURLToPath(new URL("../fixtures/trace-relay/emit_spans.py", import.meta.url));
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

describe("real Python OTLP SDK through startBridgeProcess", () => {
  it.each(["success", "failure", "hang"])(
    "real SDK emits valid protobuf and agent finishes with collector %s",
    async (mode) => {
      await starter();
      const python = process.env.TRACE_RELAY_PYTHON;
      expect(
        Boolean(python),
        "cloud prerequisite TRACE_RELAY_PYTHON must name pinned SDK venv; absence is NOT_RUN, never a skipped pass",
      ).toBe(true);
      if (!python) throw new Error("missing cloud Python SDK prerequisite");
      const peer = await collector(({ response }) => {
        if (mode === "hang") return;
        if (mode === "failure") {
          response.writeHead(503);
          response.end("collector-private-error");
        } else response.end();
      });
      const dir = root();
      const named = [
        "OTEL_EXPORTER_OTLP_ENDPOINT",
        "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
        "OTEL_EXPORTER_OTLP_HEADERS",
        "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
        "OTEL_EXPORTER_OTLP_PROTOCOL",
        "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL",
      ];
      const { started, output } = await bridge(
        dir,
        [
          python,
          "-I",
          FIXTURE,
          "--proof-dir",
          dir,
          ...(mode === "success" ? ["--hold-for-proof"] : []),
        ],
        {
          ...configured(peer.base),
          OMEGA_SERVE_TOKEN: "synthetic-platform-secret",
          OTEL_EXPORTER_OTLP_ENDPOINT: `${peer.base}/child-choice`,
          OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${peer.base}/child-choice`,
          OTEL_EXPORTER_OTLP_HEADERS: "child=only",
          OTEL_EXPORTER_OTLP_TRACES_HEADERS: "child=only",
          OTEL_EXPORTER_OTLP_PROTOCOL: "grpc",
          OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "grpc",
        },
        named,
      );
      expect(typeof started.traceStats).toBe("function");
      // This deadline starts at collector receipt, excluding interpreter startup/import cost.
      await until(() => peer.received.length === 1 || started.exit() !== undefined, 10_000);
      expect(peer.received).toHaveLength(1);
      if (mode === "success") {
        // Proof-only barrier prevents child-exit cleanup racing the successful-forward assertion.
        await until(() => started.traceStats!().forwarded === 1);
        writeFileSync(path.join(dir, "release-proof"), "release");
      }
      expect((await bounded(started.exited, 1_500)).code).toBe(0);
      if (mode === "hang") expect(peer.received[0]!.response.writableEnded).toBe(false);
      const proof = JSON.parse(readFileSync(path.join(dir, "proof.json"), "utf8")) as Record<
        string,
        unknown
      >;
      expect(proof).toEqual({
        isolated: true,
        fi_absent: true,
        omega_platform_absent: true,
        bootstrap_controls_only: true,
        loopback_config: true,
        capability_only: true,
        sdk_versions_pinned: true,
        actual_sdk_export: true,
        protobuf_known_span: true,
        agent_work_done: true,
        flush_ok: true,
      });
      expect(existsSync(path.join(dir, "sdk-export.bin"))).toBe(true);
      expect(peer.received[0]!.bytes.equals(readFileSync(path.join(dir, "sdk-export.bin")))).toBe(
        true,
      );
      expect(peer.received[0]!.url).toBe("/prefix/tracer/v1/traces");
      expect(peer.received[0]!.headers["content-type"]).toBe("application/x-protobuf");
      expect(
        peer.received[0]!.headers["x-api-key"] === API &&
          peer.received[0]!.headers["x-secret-key"] === SECRET,
      ).toBe(true);
      expect(started.traceStats!().accepted).toBe(1);
      if (mode === "success") await until(() => started.traceStats!().forwarded === 1);
      else await until(() => started.traceStats!().dropped === 1);
      expect(peer.received).toHaveLength(1);
      expect(output.join("").trim()).toBe('{"fixture_ok":true}');
    },
    20_000,
  );
});
