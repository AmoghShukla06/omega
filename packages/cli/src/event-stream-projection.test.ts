import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { JsonObject, TraceEvent } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEventStream } from "./event-stream.js";

function capture(start = true) {
  const records: Array<{ type: string; text?: string }> = [];
  const stream = createEventStream(line => records.push(JSON.parse(line)));
  function trace(kind: TraceEvent["kind"], data: JsonObject = {}, runId = "run-1") {
    stream.trace({ id: kind, kind, traceId: "trace-1", runId, timestamp: "2026-01-01T00:00:00Z", data });
  }
  if (start) trace("run.started");
  return {
    stream, trace, records,
    push: (content: string) => stream.model({ kind: "model.stream.delta", content }),
    text: () => records.filter(row => row.type === "model.delta").map(row => row.text).join("")
  };
}

describe("event stream projection", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-projection-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("OMEGA_HOME", path.join(home, ".omega"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it.each([true, false])("flushes unfinished text before a failure terminal (failure traced: %s)", traced => {
    const { stream, trace, push, records, text } = capture();
    push("Partial answer: ");
    push("unfinished");
    if (traced) trace("run.failed");
    stream.finish("failed", undefined, "provider stopped");
    expect(text()).toBe("Partial answer: unfinished");
    expect(records.at(-1)).toMatchObject({ type: "run.finished", status: "failed" });
  });

  it.each(["basic", "secret", "token"])("streams ordinary prose after the word %s before completion", word => {
    const { stream, push, text } = capture();
    const prose = `This is a ${word} example. `;
    push(prose);
    push("The explanation continues. ");
    try {
      expect(text()).toContain(`${prose}The explanation`);
    } finally {
      stream.close();
    }
  });

  it("screens an HTTP Basic credential in a terminal error string", () => {
    const credential = Buffer.from("fixture:fictional-password").toString("base64");
    const { stream, records } = capture();
    stream.finish("failed", undefined, `Request failed using Basic ${credential}`);
    expect(records.at(-1)).toMatchObject({ type: "run.finished", error: expect.stringContaining("Request failed") });
    expect(JSON.stringify(records)).not.toContain(credential);
  });

  it.each([
    { label: "known environment value", parts: ["fixtureCobalt", "Lantern0099"], fromEnv: true },
    { label: "synthetic sk-shaped value", parts: ["s", "k-synthetic-", "CobaltLantern0099"], fromEnv: false }
  ])("screens a split $label even when the run fails mid-word", ({ parts, fromEnv }) => {
    if (fromEnv) vi.stubEnv("OPENAI_API_KEY", parts.join(""));
    const { stream, trace, push, text } = capture();
    push("Probe: ");
    for (const part of parts) push(part);
    trace("run.failed");
    stream.finish("failed");
    expect(text()).toMatch(/^Probe: .*redacted/i);
    expect(text()).not.toMatch(/Cobalt|Lantern/);
  });

  it.each([true, false])("waits for held release, including generate-only completion (streaming: %s)", streaming => {
    const { stream, push, trace, records } = capture();
    trace("model.responded");
    expect(records.map(r => r.type)).toEqual(["run.started"]);
    if (streaming) push("accepted");
    stream.model({ kind: "model.stream.completed", response: { content: "accepted" } });
    trace("run.finished");
    stream.finish("completed");
    expect(records.map(r => r.type)).toEqual(["run.started", ...(streaming ? ["model.delta"] : []), "model.completed", "run.finished"]);
  });

  it("closes an early interrupt without inventing a runtime ID", () => {
    const { stream, records } = capture(false);
    stream.close(); stream.finish("interrupted"); stream.finish("interrupted");
    expect(records.map(r => r.type)).toEqual(["run.started", "run.finished"]);
    expect(records[0]).not.toHaveProperty("run_id");
    expect(records[1]).toMatchObject({
      status: "interrupted",
      result: {
        protocol: "omega-headless-result/v1",
        scope: "run",
        status: "interrupted",
        exitCode: 1,
        toolCalls: [],
        toolResults: [],
        changedFiles: []
      }
    });
  });

  it("only an explicit retry can bind a new root after settlement", () => {
    const { stream, trace, records } = capture();
    trace("run.failed");
    trace("run.started", {}, "late-child"); trace("tool.started", {}, "late-child");
    stream.beginAttempt(2);
    trace("run.started", {}, "retry"); trace("tool.started", {}, "retry");
    stream.finish("completed");
    expect(records.map(r => r.type)).toEqual(["run.started", "run.retry", "tool.started", "run.finished"]);
    expect(records[1]).toMatchObject({ attempt: 2 });
  });

  it("preserves only the known truncation fields from the root", () => {
    const { stream, trace, records } = capture();
    trace("run.finished", { outputTruncation: { reason: "byte_limit", limitBytes: 8, keptBytes: 7, originalBytes: 9, raw: "private" } });
    stream.close(); stream.finish("completed", "partial");
    expect(records.at(-1)).toHaveProperty("outputTruncation", { reason: "byte_limit", limitBytes: 8, keptBytes: 7, originalBytes: 9 });
  });

  it("puts the complete final result in run.finished", () => {
    const { stream, trace, records } = capture();
    trace("tool.started", { callId: "call-1", name: "file_write" });
    trace("tool.finished", { callId: "call-1", name: "file_write", ok: true, result: { path: "src/a.ts" } });
    stream.turn({ inputTokens: 4, outputTokens: 2, totalTokens: 6 }, 0.002);
    stream.finish("completed", "done");
    expect(records.at(-1)).toMatchObject({
      result: {
        protocol: "omega-headless-result/v1", scope: "run", status: "completed", exitCode: 0,
        content: "done", changedFiles: ["src/a.ts"], usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 }, costUsd: 0.002,
        toolCalls: [{ id: "call-1", name: "file_write" }],
        toolResults: [{ id: "call-1", name: "file_write", ok: true }]
      }
    });
  });

  it("preserves numeric usage and cost on turn.completed", () => {
    const { stream, records } = capture();
    const usage = { inputTokens: 8, outputTokens: 3, reasoningTokens: 0, totalTokens: 11 };
    stream.turn(usage, 0.001);
    stream.finish("completed");
    expect(records.find(row => row.type === "turn.completed")).toMatchObject({ usage, cost_usd: 0.001 });
  });
});
