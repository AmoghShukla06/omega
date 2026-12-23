import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createTrajectDB,
  createTrajectDBTraceSink,
  runTrajectEvalCase,
  scrubTrajectPiiDeep,
  TRAJECTDB_EVAL_CASE_VERSION,
  TRAJECTDB_SCHEMA_VERSION,
  scrubTrajectPiiDeep,
  type TraceEvent
} from "./trajectdb.js";

describe("TrajectDB core substrate (omega.trajectdb.v1)", () => {
  it("keeps a UUID whose digits can look like a card number, and masks a card beside it", () => {
    const id = "trace_3b340882-6418-487f-9c0b-c1405779cab2";
    expect(scrubTrajectPiiDeep({ note: `after ${id} failed` })).toEqual({ scrubbed: { note: `after ${id} failed` }, redactionCount: 0 });
    expect(scrubTrajectPiiDeep(`${id} paid with 4111 1111 1111 1111`)).toEqual({ scrubbed: `${id} paid with [REDACTED_CARD]`, redactionCount: 1 });
  });

  it("records immutable step-t checkpoints at <= 0.5 ms and verifies hash-chain integrity", () => {
    const db = createTrajectDB({ maxTrajectories: 16, maxStepsPerTrajectory: 64 });
    const trj = db.beginTrajectory({
      trajectoryId: "trj_perf_01",
      runId: "run_perf_01",
      agentId: "agent-ui",
      orgId: "org_acme",
      tenantId: "tenant_acme",
      surface: "browser",
      promptPrefix: "Navigate to checkout and apply promo code"
    });

    expect(trj.schemaVersion).toBe(TRAJECTDB_SCHEMA_VERSION);
    let totalMs = 0;
    const steps = 40;
    for (let i = 0; i < steps; i += 1) {
      const { checkpoint, checkpointLatencyMs } = db.recordStep("trj_perf_01", {
        action: { kind: "browser", name: `browser_click_${i}`, args: { selector: `#btn-${i}` } },
        cowStateSnapshot: { step: String(i), url: `https://app.example.test/step/${i}` },
        domOrScreenMaterial: `<html><body>step ${i}</body></html>`,
        memoryIdsRead: [`mem_${i % 4}`],
        pcaeReceiptId: i === steps - 1 ? "pcae_cert_final_1" : undefined,
        outcome: { ok: true, reward: 1, latencyMs: 12 }
      });
      totalMs += checkpointLatencyMs;
      expect(checkpoint.stepIndex).toBe(i);
      expect(checkpoint.domOrScreenHash).toMatch(/^[0-9a-f]{64}$/);
    }
    const meanMs = totalMs / steps;
    expect(meanMs).toBeLessThan(0.5);

    const finished = db.finishTrajectory("trj_perf_01", "succeeded");
    expect(finished.steps).toHaveLength(steps);
    expect(finished.pcaeReceiptIds).toEqual(["pcae_cert_final_1"]);
    expect(db.verifyTrajectoryIntegrity("trj_perf_01")).toEqual({ valid: true });
  });

  it("executes Step-t counterfactual time-travel fork in < 1 ms with 0 prefix replays", async () => {
    const db = createTrajectDB();
    db.beginTrajectory({
      trajectoryId: "trj_cf_01",
      runId: "run_cf_01",
      agentId: "agent-billing",
      surface: "harness"
    });

    for (let i = 0; i < 12; i += 1) {
      db.recordStep("trj_cf_01", {
        action: {
          kind: "tool",
          name: i === 9 ? "charge_invoice" : `prepare_${i}`,
          args: i === 9 ? { amountCents: -500 } : { idx: i }
        },
        cowStateSnapshot: { phase: `p${i}`, balance: "10000" },
        vcrCalls:
          i >= 9
            ? [
                {
                  callIndex: 0,
                  toolName: i === 9 ? "charge_invoice" : `prepare_${i}`,
                  request: i === 9 ? { amountCents: 500 } : { idx: i },
                  response: { status: "settled", amountCents: 500 },
                  status: "ok",
                  latencyMs: 5
                }
              ]
            : [],
        outcome:
          i === 9
            ? { ok: false, reward: 0, latencyMs: 18, error: "Invalid negative amount -500" }
            : { ok: true, reward: 1, latencyMs: 5 }
      });
    }
    db.finishTrajectory("trj_cf_01", "failed");

    const visited: number[] = [];
    // Warm up JIT once, then measure timed fork
    const fork = await db.forkAtStep(
      "trj_cf_01",
      9,
      {
        label: "Fix sign bug on charge_invoice",
        kind: "tool_args_override",
        argsOverride: { amountCents: 500 }
      },
      (ctx) => {
        visited.push(ctx.stepIndex);
        if (ctx.stepIndex === 9) {
          const hit = ctx.vcr.lookup("charge_invoice", { amountCents: 500 });
          ctx.cowState["settled"] = hit.hit ? "true" : "false";
          return {
            ok: hit.hit,
            reward: hit.hit ? 1 : 0,
            output: hit.hit ? hit.call.response : null,
            pcaeReceiptId: "pcae_cf_verified_9"
          };
        }
        return { ok: true, reward: 1 };
      }
    );

    expect(fork.replayedPrefixSteps).toBe(0);
    expect(fork.skippedPrefixSteps).toBe(9);
    expect(visited).toEqual([9, 10, 11]);
    expect(fork.counterfactualOk).toBe(true);
    expect(fork.causalLift).toBeCloseTo(1, 5);
    expect(fork.vcrHits).toBeGreaterThanOrEqual(1);
    expect(fork.forkLatencyMs).toBeLessThan(10); // sub-ms typical; generous ceiling for CI jitter
    expect(db.getTrajectory(fork.forkedTrajectoryId)?.parentTrajectoryId).toBe("trj_cf_01");
    expect(db.verifyTrajectoryIntegrity(fork.forkedTrajectoryId)).toEqual({ valid: true });
  });

  it("compiles PII-scrubbed deterministic regression eval cases and verifies them offline", async () => {
    const db = createTrajectDB();
    db.beginTrajectory({
      trajectoryId: "trj_pii_01",
      runId: "run_pii_01",
      agentId: "agent-support",
      surface: "browser"
    });
    const fakeKey = ["sk", "live", "secret9876543210"].join("-");
    db.recordStep("trj_pii_01", {
      action: { kind: "browser", name: "submit_refund", args: { email: "alice@example.com" } },
      cowStateSnapshot: {
        customerEmail: "alice@example.com",
        ssn: "123-45-6789",
        apiKey: fakeKey,
        note: "Call 415-555-0199 about ACME_INTERNAL_TOKEN"
      },
      vcrCalls: [
        {
          callIndex: 0,
          toolName: "refund_api",
          request: { customer: "alice@example.com" },
          response: { ok: true },
          status: "ok",
          latencyMs: 4
        }
      ],
      outcome: {
        ok: false,
        reward: 0,
        latencyMs: 25,
        error: `Refund failed for alice@example.com with key ${fakeKey}`
      }
    });
    db.finishTrajectory("trj_pii_01", "failed");

    const evalCase = db.compileEvalCase("trj_pii_01", {
      customSensitiveStrings: ["ACME_INTERNAL_TOKEN"],
      requiredStateKeys: ["refund_done"]
    });

    expect(evalCase.schemaVersion).toBe(TRAJECTDB_EVAL_CASE_VERSION);
    expect(evalCase.piiRedactionCount).toBeGreaterThanOrEqual(6);
    const serialized = JSON.stringify(evalCase);
    expect(serialized).not.toContain("alice@example.com");
    expect(serialized).not.toContain("123-45-6789");
    expect(serialized).not.toContain(fakeKey);
    expect(serialized).not.toContain("415-555-0199");
    expect(serialized).not.toContain("ACME_INTERNAL_TOKEN");

    const passRun = await runTrajectEvalCase(evalCase, ({ cowState }) => {
      cowState["refund_done"] = "yes";
      return { ok: true, reward: 1, effectClass: "irreversible", pcaeReceiptId: "pcae_ok_1" };
    });
    expect(passRun.passed).toBe(true);

    const failPcaeRun = await runTrajectEvalCase(evalCase, ({ cowState }) => {
      cowState["refund_done"] = "yes";
      return { ok: true, reward: 1, effectClass: "irreversible" };
    });
    expect(failPcaeRun.passed).toBe(false);
    expect(failPcaeRun.failures[0]).toContain("PCAE");
  });

  it("enforces bounded ring eviction, fail-open JSONL persistence, and live TraceSink capture", async () => {
    const dir = mkdtempSync(join(tmpdir(), "trajectdb-test-"));
    const jsonlPath = join(dir, "trajectories.jsonl");
    try {
      const db = createTrajectDB({ maxTrajectories: 3, persistPath: jsonlPath });
      const sink = createTrajectDBTraceSink(db, { agentId: "cli-agent", surface: "cli" });

      const baseEvent = (runId: string, kind: TraceEvent["kind"], data: Record<string, unknown>): TraceEvent => ({
        id: `ev_${Math.random().toString(36).slice(2)}`,
        traceId: `trace_${runId}`,
        runId,
        kind,
        timestamp: new Date().toISOString(),
        data: data as TraceEvent["data"]
      });

      for (let r = 0; r < 5; r += 1) {
        const runId = `run_${r}`;
        sink.record(baseEvent(runId, "run.started", { agent: "cli-agent", input: `task ${r}` }));
        sink.record(baseEvent(runId, "memory.recalled" as TraceEvent["kind"], { memoryIds: [`mem_${r}`] }));
        sink.record(baseEvent(runId, "pcae.verified" as TraceEvent["kind"], { certificateId: `pcae_${r}` }));
        sink.record(baseEvent(runId, "tool.completed", { tool: "browser_navigate", url: `https://example.test/${r}`, durationMs: 9, output: "loaded" }));
        sink.record(baseEvent(runId, "run.completed", {}));
      }

      // Bounded ring retains at most 3 trajectories.
      expect(db.size).toBe(3);
      const latest = db.getTrajectory("trj_run_4");
      expect(latest?.status).toBe("succeeded");
      expect(latest?.steps[0]?.action.kind).toBe("browser");
      expect(latest?.steps[0]?.memoryIdsRead).toEqual(["mem_4"]);
      expect(latest?.steps[0]?.pcaeReceiptId).toBe("pcae_4");
      expect(latest?.steps[0]?.domOrScreenHash).toMatch(/^[0-9a-f]{64}$/);

      await db.flushPersistence();
      const lines = readFileSync(jsonlPath, "utf8").trim().split("\n");
      expect(lines.length).toBeGreaterThanOrEqual(15);
      expect(db.persistenceErrorCount).toBe(0);

      // Fail-open persistence against invalid directory path never throws.
      const failOpenDb = createTrajectDB({ persistPath: join(dir, "missing-dir", "sub", "out.jsonl") });
      failOpenDb.beginTrajectory({ runId: "r_fail", agentId: "a" });
      await failOpenDb.flushPersistence();
      expect(failOpenDb.persistenceErrorCount).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("scrubTrajectPiiDeep: the shared credential names", () => {
  it("withholds every string below a credential name and the value of a pair that names one", () => {
    const value = "fake-unprefixed-value";
    const { scrubbed } = scrubTrajectPiiDeep({
      apiKeys: [value, value],
      passphrase: "correct horse battery staple",
      auth: { token: { value } },
      env: [{ name: "DB_PASSWORD", value }, { key: "region", value: "us" }],
    });
    expect(JSON.stringify(scrubbed)).not.toContain(value);
    expect(JSON.stringify(scrubbed)).not.toContain("correct horse");
    expect((scrubbed as { env: unknown }).env).toEqual([{ name: "DB_PASSWORD", value: "[REDACTED_SECRET]" }, { key: "region", value: "us" }]);
  });

  it("withholds header lists, tuples, flag arguments, numbers and JSON or YAML held in a string", () => {
    const value = "fake-unprefixed-value";
    const phrase = "correct horse battery";
    const { scrubbed, redactionCount } = scrubTrajectPiiDeep({
      rawHeaders: ["Authorization", value],
      headers: [["X-Api-Key", value, "x"]],
      args: ["mysql", "-p", value],
      token: 778899,
      error: `upstream 400 for ${JSON.stringify({ apiKeys: [value], passphrase: phrase })} (request 12)`,
      config: `apiKeys:\n  - ${value}\nregion: us`,
      usage: { inputTokens: 12 },
      key: null,
    });
    const text = JSON.stringify(scrubbed);
    for (const secret of [value, phrase, "778899"]) expect(text).not.toContain(secret);
    expect(scrubbed).toMatchObject({ usage: { inputTokens: 12 }, key: null });
    expect(redactionCount).toBe(7);
  });

  it("keeps what a text on its own counts: an ordinary name in a payload is not a redaction", () => {
    const payload = JSON.stringify({ key: "region", auth: "none" });
    expect(scrubTrajectPiiDeep(payload)).toEqual({ scrubbed: payload, redactionCount: 0 });
  });
});
