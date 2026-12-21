// The Skills page's option examples: what each option changes in the loaded pack, the install
// plan, the prompt, the verification verdict and the admission.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  composeSkillSetPreActionAuthorizer,
  createCapabilityPackInstallPlan,
  createCapabilityPackProvenanceAttestation,
  createDefaultDenyPreActionAuthorizer,
  createHmacSkillVerifier,
  readCapabilityPackFromDirectory,
  verifyCapabilityPackProvenanceAttestation,
  type CapabilityPackCommandReport
} from "@omega/core";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../../../../_shared/models.ts";
import { main as harnessSkill } from "./harness-skill.ts";
import { HELD_OUT_GAIN, HELD_OUT_NO_GAIN } from "../replies.ts";
import { main as heldOutEval } from "./held-out-eval.ts";
import { main as heldOutEvalOutput } from "./held-out-eval-output.ts";
import { main as installPolicy } from "./install-policy.ts";
import { main as provenance } from "./provenance.ts";
import { main as reports } from "./reports.ts";
import { main as readPack } from "./read-pack.ts";
import { main as signedArtifact } from "./signed-artifact.ts";
import { main as skillManifest } from "./skill-manifest.ts";

const PACK = fileURLToPath(new URL("../skill-pack", import.meta.url));

test("source, sourceVersion, maxFiles, maxInstructionBytes and maxDepth", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const pack = await readPack(PACK);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "pack operator-skills-pack.skill-pack 2026.09.1: operator-skills-pack.escalations",
    'instructions: "# Escalations\\n\\nHand the conversation to a person when the cu"',
    "truncated: true",
    "maxDepth 0: No capability-pack skill files found"
  ]);
  assert.equal(pack.source.repository, "https://git.example.com/acme/support-skills");
  assert.deepEqual(pack.source.provenance, { commit: "4f1c2ab" });
  assert.equal(pack.source.trustedLocal, false);
});

test("the default policy blocks; evidence or a relaxed policy makes the plan ready", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { reviewed } = await installPolicy(PACK);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "default policy: blocked (discover_review_only); failing: provenance_verified_or_trusted_local, permission_diff_reviewed, memory_seed_diff_reviewed, doctor_passed, eval_passed, rollback_ref_recorded",
    "with evidence: ready (installable)",
    "relaxed policy: ready"
  ]);
  assert.equal(reviewed.rollbackRef, "skills@2026.09.0");
});

test("doctorReport and evalReport: a report passes only when labelled, passed, bound to the pack fingerprint, and every command exited 0", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const checked = await reports(PACK);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "doctor_passed=true, eval_passed=false",
    "plan: blocked"
  ]);
  assert.equal(checked.evidence.doctorReport?.results[0]?.command, "node --version");
  // A report passes only when it is labelled for its gate, says passed, and lists commands that
  // all exited 0.
  const pack = await readCapabilityPackFromDirectory({ root: PACK, sourceVersion: "1" });
  const doctorGate = (doctorReport: CapabilityPackCommandReport) =>
    createCapabilityPackInstallPlan(pack, { doctorReport }).gates.find((gate) => gate.name === "doctor_passed")?.passed;
  const ok = { label: "doctor" as const, command: "true", cwd: ".", exitCode: 0, signal: null, durationMs: 1, stdout: "", stderr: "", outputTruncated: false };
  const fingerprint = pack.integrity.fingerprint;
  assert.equal(doctorGate({ label: "doctor", passed: true, results: [ok], fingerprint }), true);
  assert.equal(doctorGate({ label: "doctor", passed: true, results: [ok] }), false, "unbound: no pack fingerprint");
  assert.equal(doctorGate({ label: "doctor", passed: true, results: [ok], fingerprint: "0".repeat(64) }), false, "another pack's fingerprint");
  assert.equal(doctorGate({ label: "doctor", passed: true, results: [], fingerprint }), false, "no commands");
  assert.equal(doctorGate({ label: "doctor", passed: false, results: [ok], fingerprint }), false, "passed: false");
  assert.equal(doctorGate({ label: "eval", passed: true, results: [ok], fingerprint }), false, "wrong label");
  assert.equal(doctorGate({ label: "doctor", passed: true, results: [{ ...ok, exitCode: 2 }], fingerprint }), false, "a failing command");
});

test("only a skill's instructions reach the model: its tools are not offered", async () => {
  const exchange = replyExchange(MODELS.openai, { id: "01", text: "After 30 days I can offer store credit." });
  const { requests } = await withReplay({ exchanges: [exchange] }, skillManifest);
  assert.equal(requests[0]!.view.system, "Answer customers in one sentence.\n\nRefund within 30 days of delivery; then offer store credit.");
  assert.deepEqual(requests[0]!.view.tools, []);
});

test("a signed artifact verifies; a tampered or unsigned one is blocked; the authorizer leases allowedTools", async () => {
  const { signed, tampered, unsigned, artifact, authorizer, refused } = signedArtifact("demo-signing-key");
  assert.deepEqual(signed, { ok: true });
  assert.equal(artifact.provenance?.keyFingerprint, "support-2026");
  assert.match(artifact.provenance?.signature ?? "", /^[0-9a-f]{64}$/);
  assert.deepEqual(tampered, { ok: false, blockedReason: "skill artifact signature verification failed (untrusted key or tampered content)" });
  assert.deepEqual(unsigned, { ok: false, blockedReason: "unsigned skill artifact (a signature is required for shared installs)" });
  const decide = (toolName: string) => authorizer.authorize({ toolName } as never);
  assert.equal((await decide("lookup_order")).allowed, true);
  assert.equal((await decide("refund_order")).allowed, false);
  // An authorizer built from an artifact that fails verification denies every tool.
  const denied = await refused.authorize({ toolName: "lookup_order" } as never);
  assert.equal(denied.allowed, false);
  assert.match(String(denied.reason), /^skill 'refunds' is not installed: skill artifact signature verification failed/);
  // A set of skills leases the union of their tools; `base` must also allow a tool (AND).
  const verifyOptions = { requireSignature: true, verifySignature: createHmacSkillVerifier({ key: "demo-signing-key" }) };
  const setOnly = composeSkillSetPreActionAuthorizer([artifact], verifyOptions);
  assert.equal((await setOnly.authorize({ toolName: "lookup_order" } as never)).allowed, true);
  const narrowed = composeSkillSetPreActionAuthorizer([artifact], {
    ...verifyOptions,
    base: createDefaultDenyPreActionAuthorizer({ trustedTools: ["search_orders"] })
  });
  assert.equal((await narrowed.authorize({ toolName: "lookup_order" } as never)).allowed, false,
    "allowed by the skill but not by base: denied");
  const widened = composeSkillSetPreActionAuthorizer([artifact], {
    ...verifyOptions,
    base: createDefaultDenyPreActionAuthorizer({ trustedTools: ["lookup_order", "refund_order"] })
  });
  assert.equal((await widened.authorize({ toolName: "lookup_order" } as never)).allowed, true);
  assert.equal((await widened.authorize({ toolName: "refund_order" } as never)).allowed, false,
    "allowed by base but not by the skill: denied");
  // One artifact that fails verification blocks the whole set.
  const changed = { ...artifact, permissions: { ...artifact.permissions, allowedTools: ["refund_order"] } };
  const blockedSet = composeSkillSetPreActionAuthorizer([artifact, changed], verifyOptions);
  assert.equal((await blockedSet.authorize({ toolName: "lookup_order" } as never)).allowed, false);
});

test("a skill is not granted before admit(); admit() fails without the key and passes with it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omega-harness-skill-"));
  try {
    delete process.env.SUPPORT_SKILL_KEY;
    const refused = await harnessSkill(join(dir, "a"));
    assert.match(refused.early, /is not admitted/);
    assert.equal(refused.admission.admitted, false);
    assert.equal(refused.admission.reason, "refused: signature required but no key in env[SUPPORT_SKILL_KEY] (unsigned artifact, blocked)");

    process.env.SUPPORT_SKILL_KEY = "demo-signing-key";
    const admitted = await harnessSkill(join(dir, "b"));
    assert.equal(admitted.admission.admitted, true);
    assert.equal(admitted.admission.reason, "admitted: signature verified");
    assert.equal(admitted.admitted, true);
  } finally {
    delete process.env.SUPPORT_SKILL_KEY;
    await rm(dir, { recursive: true, force: true });
  }
});

test("a held-out eval needs heldOutProbeEnv", async () => {
  const { defineHarness } = await import("@omega/sdk");
  const dir = await mkdtemp(join(tmpdir(), "omega-harness-skill-"));
  const harness = await defineHarness({ name: "support", rootDir: dir, sandbox: "local" }).start();
  try {
    assert.throws(
      () => harness.defineSkill({ manifest: { name: "x", version: "1", description: "x" }, heldOutEval: [{ id: "p", script: "" }] as never }),
      /A held-out eval needs a `heldOutProbeEnv`/
    );
  } finally {
    await harness.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("heldOutEval, heldOutProbeEnv and forgedBy: the skill is admitted only when the probe gains", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omega-held-out-test-"));
  try {
    const gain = await withReplay({ exchanges: HELD_OUT_GAIN }, () => heldOutEval(join(dir, "gain")));
    // The probe ran without the skill first, then with it: only the second system prompt holds it.
    const skillText = "After 30 days, offer store credit instead of a refund.";
    assert.deepEqual(gain.requests.map((request) => request.view.system.includes(skillText)), [false, true]);
    assert.equal(gain.result.admission.admitted, true);
    assert.equal(gain.result.admitted, true);
    assert.equal(gain.result.admission.reason, "admitted: no signature required + held-out eval promoted");
    assert.equal(gain.result.admission.decision?.decision, "promote");
    assert.equal(gain.result.admission.decision?.subject.processRef?.agentId, "skill-author");

    const noGain = await withReplay({ exchanges: HELD_OUT_NO_GAIN }, () => heldOutEval(join(dir, "no-gain")));
    assert.equal(noGain.requests.length, 2, "both runs happen even when the skill gains nothing");
    assert.equal(noGain.result.admission.admitted, false);
    assert.equal(noGain.result.admitted, false);
    assert.match(noGain.result.admission.reason, /^refused: held-out eval - /);
    assert.equal(noGain.result.admission.decision?.decision, "reject");
    assert.equal(noGain.result.admission.decision?.subject.processRef?.agentId, "skill-author");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the held-out eval output block: the probe's verdict, the decision and its producer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await heldOutEvalOutput();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).filter((line) => !line.startsWith("  reason")), [
    "with a gain: admitted=true",
    "  probe: gained: unreachable at baseline, reliably reached with the tool",
    "  decision: promote (producer skill-author)",
    "with no gain: admitted=false",
    "  probe: preserved: reachable at baseline and with the tool",
    "  decision: reject (producer skill-author)"
  ]);
});

test("a verified provenance attestation passes the provenance gate; sourceVersionPinned passes the pin gate", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { attestation, unsigned, lenient, pinned } = await provenance(PACK, "demo-publisher-key");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "publisher's key: ready (issues: none)",
    "another key: blocked (issues: signature_mismatch)",
    "unsigned: ok=true, signatureVerified=false, plan blocked",
    "unversioned pack, sourceVersionPinned: ready"
  ]);
  assert.equal(attestation.signature?.keyId, "acme-2026");
  assert.equal(attestation.issuer, "acme-skills-ci");
  // No signingKey: no signature. requireSignature defaults to false, so the verification is ok,
  // but the provenance gate needs a verified signature.
  assert.equal(unsigned.signature, undefined);
  assert.deepEqual(lenient.issues, []);
  const pack = await readCapabilityPackFromDirectory({ root: PACK, sourceVersion: "2026.09.1" });
  const withRequire = verifyCapabilityPackProvenanceAttestation(pack, unsigned, { requireSignature: true });
  assert.deepEqual(withRequire.issues.map((issue) => issue.code), ["signature_required"]);
  // keyId defaults to "default"; a single signingKey is used whatever the keyId.
  const plain = createCapabilityPackProvenanceAttestation(pack, {
    issuer: "acme-skills-ci",
    signingKey: "k1",
    issuedAt: "2026-09-20T00:00:00.000Z",
    statement: "Built from tag 2026.09.1",
    metadata: { builder: "ci" }
  });
  assert.equal(plain.signature?.keyId, "default");
  assert.equal(plain.issuedAt, "2026-09-20T00:00:00.000Z");
  assert.equal(plain.statement, "Built from tag 2026.09.1");
  assert.deepEqual(plain.metadata, { builder: "ci" });
  const single = verifyCapabilityPackProvenanceAttestation(pack, plain, { signingKey: "k1", signingKeys: { default: "other" } });
  assert.equal(single.signatureVerified, true, "signingKey wins over signingKeys");
  const missing = verifyCapabilityPackProvenanceAttestation(pack, plain, { signingKeys: { "acme-2026": "k1" } });
  assert.deepEqual(missing.issues.map((issue) => issue.code), ["signature_key_missing"]);
  assert.equal(pinned.gates.find((gate) => gate.name === "source_version_pinned")?.passed, true);
  // Without the flag the same unversioned pack fails the pin gate.
  const unversioned = await readCapabilityPackFromDirectory({ root: PACK });
  const bare = createCapabilityPackInstallPlan(unversioned, { provenanceVerified: true });
  assert.equal(bare.gates.find((gate) => gate.name === "source_version_pinned")?.passed, false);
});

test("an agent that names a skill the registry does not hold fails before any model call", async () => {
  const { runAgent, SkillRegistry } = await import("@omega/core");
  const { requests } = await withReplay({ exchanges: [] }, () =>
    assert.rejects(
      runAgent({ name: "Support desk", instructions: "Answer.", model: MODELS.openai, skills: ["local.refund"] }, "Hi", {
        skills: new SkillRegistry()
      }),
      { message: "Agent contract blocked:\n$.skills[0]: No skill is registered for 'local.refund'." }
    )
  );
  assert.equal(requests.length, 0);
});
