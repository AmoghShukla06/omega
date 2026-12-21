import { appendFileSync, closeSync, fsyncSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createGroundTruthReceipt, createMemoryScopeRef } from "./harness-os-contracts.js";
import { createHarnessOs } from "./harness-os-runtime.js";
import { defineHarness } from "./harness-os-sdk.js";
import { readPromotionRollbackMarker } from "./harness-os-promotion-kernel.js";
import { readEffectivePromotionStatus } from "./harness-os/runtime/promotion-rollback.js";
import { runWithPersistenceSyncIoForTest } from "./harness-os/runtime/persistence.js";

// Consumer anchors independently inspected at the pinned r2 base:
// harness-os/sdk/define-tool.ts:239-259 (restoreAdmission), :139-141 (cached admission).
// harness-os/runtime/promotion-rollback.ts:89-109,146-174 (marker/effectiveness).
// harness-os/runtime/create-harness-os.ts:468-477 (memory resolver wiring).
// packages/memory/src/event-log/event-log.ts:284-297,336-358,376-382 (tier/admission).
// These tests do not alter or claim closure of memory's separately owned ACL JSONL helper.

const AT = "2026-10-01T00:00:00.000Z";
const now = (): number => Date.parse(AT);
const rollbackOptions = { actor: "fixture-reviewer", reason: "fixture withdrawal" };
const scope = createMemoryScopeRef({ id: "scope-jsonl", scope: "session", sessionId: "session-jsonl", agentId: "agent-jsonl" });
const producer = { id: "agent-jsonl", source: "runtime" as const, agentId: "agent-jsonl" };

type Tail = "clean" | "torn" | "complete-without-newline";
function changeFixtureTail(file: string, tail: Tail): void {
  if (tail === "torn") appendFileSync(file, '{"v":2,');
  if (tail === "complete-without-newline") {
    const original = readFileSync(file, "utf8");
    expect(original.endsWith("\n"), "the fixture starts from a complete acknowledged ledger").toBe(true);
    writeFileSync(file, original.slice(0, -1));
  }
}
function capture(run: () => unknown): unknown {
  try { run(); return undefined; } catch (error) { return error; }
}
function codeIs(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

for (const tail of ["clean", "torn", "complete-without-newline"] as const) {
  describe(`JHC ${tail}`, () => {
    it("tool restoreAdmission cannot revive a rollback; genuine repeated refusal remains non-promoting", async () => {
      const root = mkdtempSync(join(tmpdir(), "omega-jsonl-tool-history-"));
      let withCode = 0;
      let measurements = 0;
      const definition = {
        name: "jsonl-fixture-tool", description: "fixture capability", source: "module.exports = () => 1;",
        probes: [{ id: "jsonl-probe", script: "fixture-only probe" }],
        probeEnv: {
          executeWithout: async () => { measurements += 1; return { exitCode: 1, stdout: "", stderr: "", timedOut: false }; },
          executeWith: async () => { measurements += 1; return { exitCode: withCode, stdout: "", stderr: "", timedOut: false }; }
        }
      };
      const start = () => defineHarness({ name: "jsonl-tool-history", rootDir: root, now, sandbox: "local" }).start();
      try {
        const first = await start();
        let promotedId = "";
        try {
          const admitted = await first.defineTool(definition).admit();
          expect(admitted.admitted && admitted.decision.decision === "promote", "the clean control admits an actual measured capability gain").toBe(true);
          promotedId = admitted.decision.id;
        } finally { await first.stop(); }
        changeFixtureTail(join(root, "promotion", "decisions.jsonl"), tail);
        const second = await start();
        let rollbackId = "";
        try {
          expect(second.defineTool(definition).admitted, "the original matching admission remains effective before withdrawal").toBe(true);
          rollbackId = second.os.promotion.rollback(promotedId, rollbackOptions).id;
        } finally { await second.stop(); }
        const third = await start();
        try {
          const ledger = third.os.promotion.ledger;
          const status = readEffectivePromotionStatus(ledger.list(), promotedId);
          const marker = ledger.list().find((entry) => entry.decision.id === rollbackId)?.decision;
          expect(status?.rolledBack === true && status.rolledBackByDecisionId === rollbackId, "the acknowledged rollback is still effective after fresh reopen").toBe(true);
          expect(marker !== undefined && readPromotionRollbackMarker(marker)?.rolledBackDecisionId === promotedId, "the typed rollback marker survives replay").toBe(true);
          expect(codeIs(capture(() => third.os.promotion.rollback(promotedId, rollbackOptions)), "already_rolled_back"), "a repeated rollback is refused from durable history").toBe(true);
          const restored = third.defineTool(definition);
          expect(!restored.admitted && restored.decision === undefined, "restoreAdmission does not resurrect a rolled-back promotion").toBe(true);
          expect(codeIs(capture(() => restored.toGrant()), "tool_not_admitted"), "a withdrawn tool cannot become a grant").toBe(true);
          // Same function source/fingerprint, but the measured gain is now genuinely absent.
          withCode = 1;
          const beforeMeasurements = measurements;
          const refusal = await restored.admit();
          const repeated = await restored.admit();
          expect(!refusal.admitted && !repeated.admitted && refusal.decision.decision !== "promote" && repeated.decision.decision !== "promote", "a real zero-gain refusal and its retry both remain non-promoting").toBe(true);
          expect(measurements > beforeMeasurements && !restored.admitted, "withdrawn admission remeasures instead of returning an older cached success").toBe(true);
          expect(ledger.verifyChain().valid, "the promotion chain remains consistent through rollback and repeated refusal").toBe(true);
        } finally { await third.stop(); }
        const fourth = await start();
        try { expect(!fourth.defineTool(definition).admitted, "the later refusals also survive fresh tool restoration").toBe(true); }
        finally { await fourth.stop(); }
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it("createHarnessOs memory effectiveness cannot revive a rolled-back promotion after reopen", () => {
      const root = mkdtempSync(join(tmpdir(), "omega-jsonl-memory-history-"));
      try {
        const first = createHarnessOs({ rootDir: root, now });
        let eventId = "";
        let promotedId = "";
        try {
          const observed = first.memory.append({ kind: "observe", scope, producer, content: { text: "nonsecret fixture observation" } });
          eventId = observed.id;
          const subject = { kind: "memory", id: eventId };
          const receipt = createGroundTruthReceipt({ subject, generatedAt: AT, verifier: { id: "independent-fixture-verifier", kind: "execution", trustTier: "strong", independent: true }, checks: [{ id: "fixture-check", status: "passed", assertions: ["fixture observation corroborated"] }] });
          const decision = first.promotion.decide({ subject, producer: { id: "fixture-producer" }, receipts: [receipt] });
          expect(decision.decision === "promote", "the clean control supplies an effective kernel promotion").toBe(true);
          promotedId = decision.id;
          first.memory.append({ kind: "promote", scope, producer, targetEventId: eventId, promotionDecision: decision });
          expect(first.memory.effectiveTier(eventId) === "durable", "memory starts with a genuinely effective governing promotion").toBe(true);
        } finally { first.close(); }
        changeFixtureTail(join(root, "promotion", "decisions.jsonl"), tail);
        const second = createHarnessOs({ rootDir: root, now });
        let rollbackId = "";
        try {
          expect(second.memory.effectiveTier(eventId) === "durable", "the clean memory promotion rehydrates before withdrawal").toBe(true);
          rollbackId = second.promotion.rollback(promotedId, rollbackOptions).id;
          expect(second.memory.effectiveTier(eventId) === "unverified", "the governing rollback demotes memory immediately").toBe(true);
        } finally { second.close(); }
        const third = createHarnessOs({ rootDir: root, now });
        try {
          const ledger = third.promotion.ledger;
          const status = readEffectivePromotionStatus(ledger.list(), promotedId);
          const original = ledger.list().find((entry) => entry.decision.id === promotedId)?.decision;
          expect(status?.rolledBack === true && status.rolledBackByDecisionId === rollbackId, "the rollback marker remains visible to the runtime memory resolver").toBe(true);
          expect(third.memory.effectiveTier(eventId) === "unverified" && third.memory.getEvent(eventId) !== undefined, "retained memory content cannot recover its rolled-back durable tier").toBe(true);
          expect(original !== undefined, "the original promotion is retained rather than deleted").toBe(true);
          if (original === undefined) throw new Error("fixture promotion missing");
          const before = third.memory.list().length;
          const failure = capture(() => third.memory.append({ kind: "promote", scope, producer, targetEventId: eventId, promotionDecision: original }));
          expect(codeIs(failure, "MEV_DECISION_NOT_EFFECTIVE") && third.memory.list().length === before, "a new memory promotion using the withdrawn decision is refused without append").toBe(true);
          expect(codeIs(capture(() => third.promotion.rollback(promotedId, rollbackOptions)), "already_rolled_back"), "the same marker prevents duplicate rollback after restart").toBe(true);
          expect(ledger.verifyChain().valid, "the reopened memory authority ledger has a consistent hash chain").toBe(true);
        } finally { third.close(); }
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
  });
}

it("JHC at-least-once rollback: a complete unacknowledged marker becomes effective only on fresh reconstruction", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-jsonl-rollback-sync-"));
  try {
    const first = createHarnessOs({ rootDir: root, now });
    let promotedId = "";
    try {
      const subject = { kind: "release", id: "sync-fixture" };
      const receipt = createGroundTruthReceipt({ subject, generatedAt: AT, verifier: { id: "fixture-verifier", kind: "execution", trustTier: "strong", independent: true }, checks: [{ id: "fixture-check", status: "passed", assertions: ["fixture only"] }] });
      const promotion = first.promotion.decide({ subject, producer: { id: "fixture-producer" }, receipts: [receipt] });
      expect(promotion.decision === "promote", "the sync-failure fixture starts with an effective promotion").toBe(true);
      promotedId = promotion.id;
      let original: unknown;
      const failure = runWithPersistenceSyncIoForTest({ fsyncSync(fd) { closeSync(fd); try { fsyncSync(fd); } catch (error) { original = error; throw error; } } }, () => capture(() => first.promotion.rollback(promotedId, rollbackOptions)));
      expect(codeIs(original, "EBADF") && failure === original, "the real sync error propagates unchanged from the rollback append").toBe(true);
      expect(first.promotion.ledger.size() === 1, "an unacknowledged rollback is not published into the live authority cache").toBe(true);
      const file = join(root, "promotion", "decisions.jsonl");
      const beforeRetry = readFileSync(file);
      const retry = capture(() => first.promotion.rollback(promotedId, rollbackOptions));
      expect(retry instanceof Error && retry.message === "JSONL_STORE_INDETERMINATE", "retry is fenced instead of appending another sequence or marker").toBe(true);
      expect(readFileSync(file).equals(beforeRetry), "fenced rollback retry leaves the complete unacknowledged evidence unchanged").toBe(true);
    } finally { first.close(); }
    const reopened = createHarnessOs({ rootDir: root, now });
    try {
      expect(readEffectivePromotionStatus(reopened.promotion.ledger.list(), promotedId)?.rolledBack === true, "fresh reconstruction applies the complete unacknowledged rollback exactly once").toBe(true);
      expect(reopened.promotion.ledger.size() === 2 && reopened.promotion.ledger.verifyChain().valid, "the at-least-once recovery has no duplicate sequence or hash predecessor").toBe(true);
    } finally { reopened.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
