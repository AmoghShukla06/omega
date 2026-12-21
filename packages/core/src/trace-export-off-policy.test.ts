import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import * as fi from "./futureagi-tracing.js";
import * as defaults from "./default-trace-sink.js";

const variables = ["OMEGA_TRACE_EXPORT_MODE", "FI_API_KEY", "FI_SECRET_KEY", "FI_BASE_URL", "FI_TRACES_URL", "FI_PROJECT_NAME", "OMEGA_FI_TRACING", "OMEGA_FI_CAPTURE_CONTENT", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "OTEL_EXPORTER_OTLP_ENDPOINT", "OMEGA_TRACE_FILE"] as const;
const destinations = ["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "OTEL_EXPORTER_OTLP_ENDPOINT", "OMEGA_TRACE_FILE"] as const;
let directory: string;
let server: Server | undefined;
let requests: string[];
let modelCalls: number;

beforeEach(async () => {
  for (const name of variables) vi.stubEnv(name, undefined);
  directory = await mkdtemp(path.join(tmpdir(), "omega-trace-off-policy-"));
  vi.stubEnv("OMEGA_HOME", directory);
  requests = [];
  modelCalls = 0;
});
afterEach(async () => {
  try { await defaults.closeDefaultTraceEgress(); }
  finally {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
      server = undefined;
    }
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});
async function collector(): Promise<string> {
  server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      requests.push(request.url ?? "");
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
    });
  });
  await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
function setupRuntime(trace?: core.TraceSink): { runtime: core.OmegaRuntime; spec: core.AgentSpec } {
  const model: core.ModelProvider = { id: "trace-off-test-model", supports: ["text"], async generate() { modelCalls++; return { content: "synthetic-complete" }; } };
  return {
    runtime: new core.OmegaRuntime({ providers: new core.ProviderRegistry().register(model), ...(trace === undefined ? {} : { trace }) }),
    spec: { id: "trace-off-test", name: "Trace off test", model: model.id, instructions: "Answer once.", tools: [], skills: [], handoffs: [], memory: false }
  };
}
function refusal(action: () => unknown, variable: string): void {
  let caught: unknown;
  try { action(); } catch (error) { caught = error; }
  expect(caught).toMatchObject({ code: "invalid_trace_export_policy", message: variable === "OMEGA_TRACE_EXPORT_MODE" ? "invalid_trace_export_policy: OMEGA_TRACE_EXPORT_MODE must be unset or exactly off (lowercase, no surrounding whitespace)." : `invalid_trace_export_policy: ${variable} is set while OMEGA_TRACE_EXPORT_MODE=off; unset it to run with automatic trace export off.`, variable });
}

describe("process trace export OFF admission", () => {
  it.each(["off", undefined, ""] as const)("real OmegaRuntime run: mode %s keeps local events and changes only FI export", async mode => {
    const baseUrl = await collector();
    const apiKey = `synthetic-api-${randomUUID()}`;
    const secretKey = `synthetic-secret-${randomUUID()}`;
    vi.stubEnv("FI_API_KEY", apiKey); vi.stubEnv("FI_SECRET_KEY", secretKey); vi.stubEnv("FI_BASE_URL", baseUrl);
    vi.stubEnv("OMEGA_TRACE_EXPORT_MODE", mode);
    const local = new core.InMemoryTraceSink();
    const { runtime, spec } = setupRuntime(local);
    const result = await runtime.run(spec, { input: "synthetic input" });
    await defaults.closeDefaultTraceEgress();
    expect(result.content).toBe("synthetic-complete");
    expect(modelCalls).toBe(1);
    expect(local.events.some(event => event.kind === "run.started")).toBe(true);
    expect(local.events.some(event => event.kind === "run.finished")).toBe(true);
    expect(process.env.FI_API_KEY === apiKey).toBe(true); expect(process.env.FI_SECRET_KEY === secretKey).toBe(true);
    if (mode === "off") {
      expect(requests).toEqual([]);
      expect(fi.resolveFutureAgiTracingConfig() === undefined).toBe(true);
      expect(fi.resolveFutureAgiTraceSink() === undefined).toBe(true);
    } else {
      expect(requests).toEqual(["/tracer/v1/traces"]);
      const config = fi.resolveFutureAgiTracingConfig(); expect(config?.apiKey === apiKey && config?.secretKey === secretKey).toBe(true);
    }
  });

  it("process OFF wins over an alternate environment that omits MODE", async () => {
    const baseUrl = await collector();
    const env = Object.freeze({ FI_API_KEY: `synthetic-${randomUUID()}`, FI_SECRET_KEY: `synthetic-${randomUUID()}`, FI_BASE_URL: baseUrl });
    vi.stubEnv("OMEGA_TRACE_EXPORT_MODE", "off");
    expect(fi.resolveFutureAgiTracingConfig(env) === undefined).toBe(true);
    expect(fi.createFutureAgiTraceSinkFromEnv(env) === undefined).toBe(true);
    expect(fi.resolveFutureAgiTraceSink(env) === undefined).toBe(true);
    expect(requests).toEqual([]);
  });

  for (const destination of destinations) {
    it.each(["blank", "supplied"])(`refuses ${destination} (%s) before runtime work without echoing its value`, async form => {
      const baseUrl = await collector();
      const file = path.join(directory, "must-not-exist.json");
      const value = form === "blank" ? "" : destination === "OMEGA_TRACE_FILE" ? file : `${baseUrl}/private?synthetic=${randomUUID()}`;
      vi.stubEnv("OMEGA_TRACE_EXPORT_MODE", "off"); vi.stubEnv(destination, value);
      refusal(() => setupRuntime(), destination);
      refusal(() => setupRuntime(new core.InMemoryTraceSink()), destination);
      refusal(() => defaults.teeWithDefaultTraceEgress(new core.InMemoryTraceSink()), destination);
      refusal(() => fi.resolveFutureAgiTracingConfig({}), destination);
      expect(modelCalls).toBe(0); expect(requests).toEqual([]);
      await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    });
    it(`refuses ${destination} supplied in a resolver environment under process OFF`, () => {
      vi.stubEnv("OMEGA_TRACE_EXPORT_MODE", "off");
      const env = Object.freeze({ [destination]: "" });
      refusal(() => defaults.resolveDefaultTraceSinkDetail(env), destination);
      refusal(() => fi.resolveFutureAgiTracingConfig(env), destination);
    });
  }

  it.each([" ", "OFF", " off ", "on", "synthetic-invalid-mode"])("refuses malformed MODE without echoing it: case %#", value => {
    vi.stubEnv("OMEGA_TRACE_EXPORT_MODE", value);
    refusal(() => defaults.resolveDefaultTraceSinkDetail(), "OMEGA_TRACE_EXPORT_MODE");
    refusal(() => fi.resolveFutureAgiTracingConfig(), "OMEGA_TRACE_EXPORT_MODE");
    refusal(() => setupRuntime(new core.InMemoryTraceSink()), "OMEGA_TRACE_EXPORT_MODE");
    expect(modelCalls).toBe(0);
  });

  it("unset mode positive control really writes the configured trace file", async () => {
    const file = path.join(directory, "positive-trace.json");
    vi.stubEnv("OMEGA_TRACE_FILE", file);
    const local = new core.InMemoryTraceSink();
    const { runtime, spec } = setupRuntime(defaults.teeWithDefaultTraceEgress(local));
    await runtime.run(spec, { input: "synthetic file control" });
    await defaults.closeDefaultTraceEgress();
    expect((await readFile(file, "utf8"))).toContain("run.finished");
    expect(local.events.some(event => event.kind === "run.finished")).toBe(true);
  });

  it("OFF with no destination keeps the exact supplied local sink", async () => {
    vi.stubEnv("OMEGA_TRACE_EXPORT_MODE", "off");
    const local = new core.InMemoryTraceSink();
    expect(defaults.teeWithDefaultTraceEgress(local)).toBe(local);
    expect(fi.attachFutureAgiTracing(local)).toBe(local);
    const detail = defaults.resolveDefaultTraceSinkDetail();
    expect(detail).toMatchObject({ otlp: false, file: undefined, egress: undefined });
    expect(detail.sink).toBeInstanceOf(core.InMemoryTraceSink);
    const { runtime, spec } = setupRuntime(local);
    await runtime.run(spec, { input: "synthetic local control" });
    expect(local.events.length).toBeGreaterThan(0);
  });
});
