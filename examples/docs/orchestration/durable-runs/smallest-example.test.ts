// submit writes a queued record and calls no model; the worker claims it, runs the agent once, and
// stops at its first empty poll. The record in the file ends succeeded, with the worker's id.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { TRIAGE_REPLY, triageExchanges } from "./replies.ts";
import { main } from "./smallest-example.ts";
import { readStoreJsonSync } from "../../../../scripts/lib/store-text.mjs";

test("a submitted run is drained by a worker", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-durable-"));
  try {
    const storePath = join(dir, "runs.json");
    const { result, requests } = await withReplay({ exchanges: triageExchanges }, () => main(storePath));
    assert.equal(result.queued.status, "queued");
    assert.equal(requests.length, 1);
    assert.equal(result.result.dispatched, 1);
    assert.equal(result.result.stoppedReason, "idle");
    const [record] = readStoreJsonSync(storePath) as { status: string; metadata: { assignedWorkerId: string }; output: { content: string } }[];
    assert.equal(record!.status, "succeeded");
    assert.equal(record!.metadata.assignedWorkerId, "worker-1");
    assert.equal(record!.output.content, TRIAGE_REPLY);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failed durable runs print run.error instead of failed: undefined", async (t) => {
  const logged: string[] = [];
  t.mock.method(console, "log", (...args: unknown[]) => { logged.push(args.map(String).join(" ")); });
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-durable-err-"));
  const prevKey = process.env.OPENAI_API_KEY;
  const prevModel = process.env.OMEGA_MODEL;
  delete process.env.OPENAI_API_KEY;
  delete process.env.OMEGA_MODEL;
  try {
    const storePath = join(dir, "runs.json");
    const { result } = await main(storePath);
    assert.equal(result.runs.length, 1);
    assert.equal(result.runs[0]!.status, "failed");
    const failedLine = logged.find((line) => line.startsWith("failed:"));
    assert.ok(failedLine !== undefined, `expected failed: line, got ${JSON.stringify(logged)}`);
    assert.ok(!failedLine.includes("undefined"), `must surface run.error, got: ${failedLine}`);
  } finally {
    if (prevKey !== undefined) process.env.OPENAI_API_KEY = prevKey;
    if (prevModel !== undefined) process.env.OMEGA_MODEL = prevModel;
    rmSync(dir, { recursive: true, force: true });
  }
});
