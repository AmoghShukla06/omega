import { describe, expect, it } from "vitest";
import { ContentEncoder } from "./futureagi-content.js";
import { toOpenTelemetryGenAISpans, traceEvent } from "./index.js";
import { JSON_TEXT_REDACTION_MAX_CHARS, redactSecretsInJsonText, UNWALKABLE_JSON_MARKER } from "./json-text-redaction.js";

// JSON returned as TEXT (a tool result, a failed run's error) reaches the two off-machine
// callers of the free-text redactor — Future AGI trace content (futureagi-content.ts) and the OTel failed-run status
// (otel-genai-spans.ts). Text that parses as JSON now gets the key-based rule structured content already gets;
// anything else is byte-identical.

describe("JSON sent as text is redacted by key before it leaves the machine", () => {
  it("Future AGI content: a value under a secret-named key in JSON text is masked, whatever its shape", () => {
    const content = new ContentEncoder({ captureContent: true });
    expect(content.text('{"password":"correct horse battery staple","user":"ada"}')).toBe('{"password":"[redacted]","user":"ada"}');
    const io = content.io("output", '{"db":{"password":"opensesame","host":"db.internal"}}', "text");
    expect(io["output.value"]).toBe('{"db":{"password":"[redacted]","host":"db.internal"}}');
  });

  it("the OTel failed-run status: an error that is JSON text is masked by key", () => {
    const events = [
      traceEvent("trace_json", "run_json", "run.started", { agentId: "a" }),
      traceEvent("trace_json", "run_json", "run.failed", { error: '{"error":"auth failed","password":"correct horse"}' })
    ];
    const root = toOpenTelemetryGenAISpans(events).find((span) => span.name === "invoke_agent a");
    expect(root?.status).toEqual({ code: "ERROR", message: '{"error":"auth failed","password":"[redacted]"}' });
  });

  it("text that is not JSON, and JSON with no secret-named key, are byte-identical", () => {
    const content = new ContentEncoder({});
    for (const text of [
      "the build passed on the second try",
      "{ not json at all",
      '{ "user" : "ada",   "n": 1 }',
      '[\n  {"name": "a"},\n  {"name": "b"}\n]',
      '{"secretRef":"vault://prod/db"}'
    ]) {
      expect(content.text(text), text).toBe(text);
    }
  });

  it("keeps the line layout of pretty-printed JSON when it masks", () => {
    const content = new ContentEncoder({});
    expect(content.text('{\n  "password": "correct horse",\n  "user": "ada"\n}')).toBe('{\n  "password": "[redacted]",\n  "user": "ada"\n}');
  });

  it("masks a document over the size cap member by member, withholds one too deep to walk, and stays fast", () => {
    const huge = '{"password":"' + "x".repeat(JSON_TEXT_REDACTION_MAX_CHARS) + '"}';
    const deep = "[".repeat(100_000) + "]".repeat(100_000);
    const wide = JSON.stringify(Array.from({ length: 8_000 }, (_, index) => ({ id: index, name: `n${String(index)}` })));
    for (const [text, expected] of [[huge, '{"password":"[redacted]"}'], [deep, UNWALKABLE_JSON_MARKER], [wide, wide]]) {
      const started = performance.now();
      expect(redactSecretsInJsonText(text!)).toBe(expected);
      expect(performance.now() - started, `${String(text!.length)} chars`).toBeLessThan(2_000);
    }
  });
});

describe("JSON text redaction never undoes the exact-value pass, and stays linear", () => {
  it("text that contains a known secret value is left to the exact-value pass, which masks the value whole, as at the seal", () => {
    const known = '{"token_type":"opaque","value":"correct horse battery staple"}';
    expect(new ContentEncoder({ secretValues: [known] }).text(known)).toBe("[redacted]");
    const number = "1234567890123456789012";
    expect(new ContentEncoder({ secretValues: [number] }).text(`{"account":${number},"password":"p"}`)).not.toContain("12345678901234");
  });

  it("deeply nested JSON is re-serialized compactly, so the output stays proportional to the input", () => {
    const depth = 1_024;
    const text = "\n" + '{"x":'.repeat(depth) + '{"password":"opensesame"}' + "}".repeat(depth);
    const started = performance.now();
    const out = redactSecretsInJsonText(text);
    expect(out).not.toContain("opensesame");
    expect(out.length).toBeLessThan(text.length * 2);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe("the key-based pass runs LAST, on the free-text redactor's output, so it can only add masking", () => {
  it("a credential the free-text rules mask in the raw text stays masked whole, whatever JSON escapes it holds", () => {
    // Go's encoding/json writes & < > as \u0026 \u003c \u003e; decoding BEFORE the free-text rules let password= stop at "&".
    const text = '{"access_token":"tok-1","dsn":"host=db user=ada password=Pa\\u0026ssw0rd9 dbname=app"}';
    const masked = '{"access_token":"[redacted]","dsn":"host=db user=ada password=[redacted] dbname=app"}';
    expect(new ContentEncoder({}).text(text)).toBe(masked);
    const events = [
      traceEvent("trace_go", "run_go", "run.started", { agentId: "a" }),
      traceEvent("trace_go", "run_go", "run.failed", { error: text })
    ];
    const root = toOpenTelemetryGenAISpans(events).find((span) => span.name === "invoke_agent a");
    expect(root?.status).toEqual({ code: "ERROR", message: masked });
  });

  it("a value the free-text rules mask is never re-formatted out of its mask", () => {
    expect(new ContentEncoder({}).text('{"password":"x","pwd":1.23456789e+20}')).not.toContain("123456789");
  });
});
