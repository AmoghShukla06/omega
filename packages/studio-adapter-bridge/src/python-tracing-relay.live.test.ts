// Combined tracing proof: Future AGI keys in the worker -> the trusted-parent relay (traces.ts) -> the Pydantic AI
// auto-instrumentation in the installed child (omega_bridge/_tracing.py). Real Pydantic AI FunctionModel, real traceAI
// instrumentor and OTLP exporter, and only loopback peers. Two provisioned interpreters are cloud prerequisites; a
// missing one is an explicit failure (NOT_RUN), never a skipped pass.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import { startBridge, type BridgeStart } from "./kind.js";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const LAUNCHER = fileURLToPath(new URL("../dist/runtimes.js", import.meta.url));
const scratch = path.join(ROOT, ".omega/proof/combined-tracing/scratch");
const API = "synthetic-combined-api-key";
const SECRET = "synthetic-combined-secret-key";
const PARENT_TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const PARENT_SPAN = "00f067aa0ba902b7";
const PROMPT = "SYNTHETIC_COMBINED_PROMPT";
const ARG = "SYNTHETIC_COMBINED_TOOL_ARG";
const RESULT = "SYNTHETIC_COMBINED_TOOL_RESULT";
const MISSING_LINE =
  "tracing endpoint set but traceai-pydantic-ai is not installed; add it to your requirements";
const AGENT = `import json, os
from pydantic_ai import Agent, models
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import FunctionModel
models.ALLOW_MODEL_REQUESTS = False
async def answer(messages, info):
    if not any(isinstance(p, ToolReturnPart) for m in messages for p in m.parts):
        return ModelResponse(parts=[ToolCallPart("lookup", {"value": "${ARG}"}, tool_call_id="lookup-1")])
    names = sorted(os.environ)
    return ModelResponse(parts=[TextPart(json.dumps({
        "fi": [n for n in names if n.upper().startswith("FI_")],
        "omega": [n for n in names if n.upper().startswith("OMEGA_")],
        "loopbackEndpoint": os.environ.get("OTEL_EXPORTER_OTLP_ENDPOINT", "").startswith("http://127.0.0.1:"),
        "platformValuesPresent": any(v in ("${API}", "${SECRET}") for v in os.environ.values()),
    }))])
agent = Agent(FunctionModel(answer))
@agent.tool_plain
async def lookup(value: str) -> str:
    return "${RESULT}"
`;
const DECODE = `import json, sys
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest
spans = []
for raw in json.load(sys.stdin):
    request = ExportTraceServiceRequest.FromString(bytes.fromhex(raw))
    for resource in request.resource_spans:
        attributes = {a.key: a.value.string_value for a in resource.resource.attributes}
        for scope in resource.scope_spans:
            for span in scope.spans:
                spans.append({"name": span.name, "trace": span.trace_id.hex(), "span": span.span_id.hex(),
                              "parent": span.parent_span_id.hex(), "service": attributes.get("service.name")})
print(json.dumps(spans))
`;

type Received = { url: string | undefined; headers: IncomingHttpHeaders; bytes: Buffer };
type Started = Extract<BridgeStart, { ok: true }>;
type Stats = { accepted: number; forwarded: number; dropped: number };
type Span = { name: string; trace: string; span: string; parent: string; service: string | null };
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until(predicate: () => boolean, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() >= end) throw new Error(`bounded fixture condition not reached: ${what}`);
    await delay(25);
  }
}

function venv(variable: "TRACE_PYDANTIC_VENV" | "TRACE_PYDANTIC_NOTRACE_VENV"): string {
  const value = process.env[variable];
  expect(
    Boolean(value),
    `cloud prerequisite ${variable} must name a provisioned venv; absence is NOT_RUN, never a skipped pass`,
  ).toBe(true);
  expect(
    existsSync(path.join(value!, "bin/python")),
    `${variable} holds a Python interpreter`,
  ).toBe(true);
  return value!;
}

async function collector() {
  const received: Received[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      received.push({ url: req.url, headers: req.headers, bytes: Buffer.concat(chunks) });
      res.writeHead(200, { "content-type": "application/x-protobuf", "content-length": 0 });
      res.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("loopback collector did not bind");
  return { received, base: `http://127.0.0.1:${address.port}` };
}

async function start(environment: string, base: string, output: string[]): Promise<Started> {
  expect(existsSync(LAUNCHER), "installed package contains the bridge launcher").toBe(true);
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(path.join(scratch, "combined-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, "tracing_agent.py"), AGENT);
  // The launcher prefers the project's .venv interpreter, as a deployed project's image does.
  symlinkSync(environment, path.join(root, ".venv"), "dir");
  // No bridge.env names: the relay alone must hand the child its loopback OTLP settings.
  const started = await startBridge({
    source: {
      id: "bridge",
      module: "./omega.studio.json#bridge",
      argv: [process.execPath, LAUNCHER],
      cwd: root,
      env: [],
    },
    root,
    dataRoot: path.join(root, ".omega/bridge"),
    timeoutMs: 30_000,
    environment: {
      PATH: process.env.PATH ?? "/usr/bin",
      HOME: root,
      FI_API_KEY: API,
      FI_SECRET_KEY: SECRET,
      FI_BASE_URL: base,
    },
    output: (text) => {
      output.push(text);
    },
  });
  expect(started.ok, "the installed launcher describes the native Pydantic AI agent").toBe(true);
  if (!started.ok) throw new Error("bridge start failed");
  cleanups.push(async () => {
    started.process.stop();
    await started.process.exited;
  });
  return started;
}

async function run(started: Started) {
  const frames = [];
  for await (const frame of new BridgeClient(started.process.connection).run(
    {
      runId: "run-1",
      entryId: "tracing_agent.agent",
      threadId: "thread-1",
      input: PROMPT,
      previous: null,
      history: [],
      resume: null,
      traceparent: `00-${PARENT_TRACE}-${PARENT_SPAN}-01`,
      contentLane: true,
    },
    undefined,
  ))
    frames.push(frame);
  const last = frames.at(-1) as { kind: string; output?: unknown } | undefined;
  expect(last?.kind, "the native run succeeds").toBe("final");
  expect(typeof last?.output).toBe("string");
  return JSON.parse(last!.output as string) as {
    fi: string[];
    omega: string[];
    loopbackEndpoint: boolean;
    platformValuesPresent: boolean;
  };
}

function stats(started: Started): Stats {
  const read = (started.process as { traceStats?: () => Stats }).traceStats;
  expect(typeof read, "the bridge process reports relay counters").toBe("function");
  return read!();
}

function decode(python: string, received: readonly Received[]): Span[] {
  const result = spawnSync(python, ["-I", "-B", "-c", DECODE], {
    input: JSON.stringify(received.map((item) => item.bytes.toString("hex"))),
    encoding: "utf8",
    timeout: 20_000,
  });
  expect(result.status, `protobuf decode failed: ${result.stderr}`).toBe(0);
  return JSON.parse(result.stdout) as Span[];
}

describe("Future AGI keys activate Pydantic AI auto-instrumentation through the bridge relay", () => {
  it("exports real native spans under the incoming parent with parent-added platform auth and no FI_* in the child", async () => {
    const environment = venv("TRACE_PYDANTIC_VENV");
    const peer = await collector();
    const output: string[] = [];
    const started = await start(environment, peer.base, output);
    const child = await run(started);
    expect(child).toEqual({
      fi: [],
      omega: ["OMEGA_BRIDGE_DATA"],
      loopbackEndpoint: true,
      platformValuesPresent: false,
    });

    await until(
      () => {
        const s = stats(started);
        return s.accepted > 0 && s.forwarded + s.dropped === s.accepted;
      },
      10_000,
      "relay forwarded every accepted batch",
    );
    expect(stats(started).dropped).toBe(0);
    expect(peer.received.length).toBe(stats(started).forwarded);
    for (const item of peer.received) {
      expect(item.url).toBe("/tracer/v1/traces");
      expect(item.headers["x-api-key"]).toBe(API);
      expect(item.headers["x-secret-key"]).toBe(SECRET);
      expect(item.headers["content-type"]).toBe("application/x-protobuf");
      expect(item.headers["x-bridge-trace-token"]).toBeUndefined();
      for (const value of [PROMPT, ARG, RESULT, API, SECRET])
        expect(item.bytes.includes(value), `${value} absent from exported bytes`).toBe(false);
    }

    const spans = decode(path.join(environment, "bin/python"), peer.received);
    const agents = spans.filter((span) => span.name === "pydantic_ai.agent.run");
    expect(agents, "one native agent span").toHaveLength(1);
    const agent = agents[0]!;
    expect({ trace: agent.trace, parent: agent.parent, service: agent.service }).toEqual({
      trace: PARENT_TRACE,
      parent: PARENT_SPAN,
      service: "omega-bridge-pydantic-ai",
    });
    const children = spans.filter(
      (span) => span.trace === PARENT_TRACE && span.parent === agent.span,
    );
    expect(
      children.some((span) => span.name === "pydantic_ai.model.request"),
      "native model span is a child of the agent",
    ).toBe(true);
    expect(
      children.some((span) => span.name.includes("tool")),
      "native tool span is a child of the agent",
    ).toBe(true);

    const text = output.join("");
    expect(text).not.toContain(MISSING_LINE);
    for (const value of [API, SECRET]) expect(text).not.toContain(value);
  }, 90_000);

  it("logs one startup line and runs untraced when the instrumentor package is absent", async () => {
    const environment = venv("TRACE_PYDANTIC_NOTRACE_VENV");
    const peer = await collector();
    const output: string[] = [];
    const started = await start(environment, peer.base, output);
    const count = () =>
      output
        .join("")
        .split("\n")
        .filter((line) => line.trim() === MISSING_LINE).length;
    await until(() => count() > 0, 10_000, "startup line before any run");
    expect(count()).toBe(1);

    const child = await run(started);
    expect(child).toEqual({
      fi: [],
      omega: ["OMEGA_BRIDGE_DATA"],
      loopbackEndpoint: true,
      platformValuesPresent: false,
    });
    await delay(1_000);
    expect(count(), "the startup line is not repeated per run").toBe(1);
    expect(stats(started).accepted).toBe(0);
    expect(peer.received).toEqual([]);
    for (const value of [API, SECRET]) expect(output.join("")).not.toContain(value);
  }, 90_000);
});
