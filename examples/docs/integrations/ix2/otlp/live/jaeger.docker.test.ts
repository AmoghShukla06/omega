// Live: the OTLP page's example, connect-a-collector.ts, sends its run straight to a real Jaeger, and
// the test reads the trace back through Jaeger's query API. The model replies are recorded; Jaeger
// is real. Jaeger takes OTLP over HTTP with a JSON body on port 4318, so no Collector is needed.
//
//   docker run -d --name omega-jaeger -m 512m -p 127.0.0.1:62318:4318 -p 127.0.0.1:62686:16686 jaegertracing/jaeger:2.11.0
//   OMEGA_TEST_JAEGER_REQUIRED=1 node --import tsx --import ./examples/docs/_shared/preload.ts --test examples/docs/integrations/ix2/otlp/live/jaeger.docker.test.ts
//   docker rm -f omega-jaeger
//
// OMEGA_TEST_JAEGER_OTLP and OMEGA_TEST_JAEGER_QUERY override the two URLs. Without Jaeger the live
// test is skipped (and fails with OMEGA_TEST_JAEGER_REQUIRED=1); the other test needs no service.
import assert from "node:assert/strict";
import { createServer, type AddressInfo } from "node:net";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { RECORDED } from "../connect-a-collector-output.ts";
import { main } from "../connect-a-collector.ts";
import { liveGate, matchCaptured, poll, spanTree, type LiveSpan } from "./live-backends.ts";

const OTLP = process.env.OMEGA_TEST_JAEGER_OTLP ?? "http://127.0.0.1:62318";
const QUERY = process.env.OMEGA_TEST_JAEGER_QUERY ?? "http://127.0.0.1:62686";
const CAPTURED = new URL("./captured/jaeger.txt", import.meta.url);
const skip = await liveGate("Jaeger", `${QUERY}/api/services`, "OMEGA_TEST_JAEGER_REQUIRED");

interface JaegerTag {
  key: string;
  value: string | number | boolean;
}
interface JaegerSpan {
  traceID: string;
  spanID: string;
  operationName: string;
  startTime: number;
  duration: number;
  references: { refType: string; spanID: string }[];
  tags: JaegerTag[];
  processID: string;
}
interface JaegerTrace {
  spans: JaegerSpan[];
  processes: Record<string, { serviceName: string; tags: JaegerTag[] }>;
}

/** The tags the tree shows for each span, in this order, when the span has them. */
const SHOWN = ["span.kind", "gen_ai.response.model", "gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens", "gen_ai.tool.name"];

function toLiveSpan(span: JaegerSpan): LiveSpan {
  const tags = new Map(span.tags.map((tag) => [tag.key, tag.value]));
  return {
    name: span.operationName,
    spanId: span.spanID,
    parentId: span.references.find((ref) => ref.refType === "CHILD_OF")?.spanID,
    traceId: span.traceID,
    start: span.startTime,
    end: span.startTime + span.duration,
    details: SHOWN.filter((key) => tags.has(key)).map((key) => `${key}=${String(tags.get(key))}`)
  };
}

test("Jaeger stores the run as one trace and serves it back as a span tree", { skip }, async (t) => {
  t.mock.method(console, "log", () => {});
  const env = { OTEL_EXPORTER_OTLP_ENDPOINT: OTLP, OTEL_SERVICE_NAME: "order-desk" };
  const { result: { result, stats } } = await withReplay({ exchanges: RECORDED }, () => main(env));
  assert.equal(stats.exported, 6);
  assert.equal(stats.failedPosts, 0);

  // Jaeger indexes the spans a moment after it accepts them; find this run by its omega.run.id tag.
  const tags = encodeURIComponent(JSON.stringify({ "omega.run.id": result.id }));
  const trace = await poll(async () => {
    const response = await fetch(`${QUERY}/api/traces?service=order-desk&tags=${tags}&limit=1`);
    const body = (await response.json()) as { data: JaegerTrace[] | null };
    const found = body.data?.[0];
    return found !== undefined && found.spans.length === 6 ? found : undefined;
  }, 20_000);

  const process = Object.values(trace.processes)[0]!;
  const resource = process.tags.map((tag) => `${tag.key}=${String(tag.value)}`).sort();
  const lines = [
    `jaeger: GET /api/traces?service=order-desk found the run`,
    `service: ${process.serviceName} (${resource.join(", ")})`,
    ...spanTree(trace.spans.map(toLiveSpan))
  ];
  assert.equal(process.serviceName, "order-desk");
  assert.ok(lines.some((line) => line.includes("└─ execute_tool lookup_order")), lines.join("\n"));
  matchCaptured(CAPTURED, lines);
});

/** A loopback port that was free a moment ago and has nothing listening now. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("with no backend listening, the run still answers and the exporter counts the failed post", async (t) => {
  t.mock.method(console, "log", () => {});
  // A port nothing listens on, on loopback: the connection is refused at once.
  const env = { OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${await closedPort()}`, OTEL_SERVICE_NAME: "order-desk" };
  const { result: { result, stats } } = await withReplay({ exchanges: RECORDED }, () => main(env));
  assert.equal(result.content, "Order A-1042 has shipped.");
  assert.equal(stats.exported, 0);
  assert.equal(stats.failedPosts, 5, "five attempts with backoff under env defaults");
});
