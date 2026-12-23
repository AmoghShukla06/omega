import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  PCAE_PROTOCOL_VERSION,
  PcaeEnforcer,
  PcaeInvariantEngine,
  PcaeProofIssuer,
  buildPcaeCanonicalSigningString,
  computePcaeActionDigest,
  computePcaeStateRootHash,
  signPcaeCertificate,
  verifyPcaeCertificateSignature,
  type PcaeEffectSignature,
  type PcaeProofCertificate
} from "./pcae-kernel.js";

function p99(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(0.99 * sorted.length) - 1)]!;
}

describe("PCAE v1 Proof-Carrying Agent Execution Kernel", () => {
  const hmacSecret = "omega-pcae-test-secret-key-2026-hmac-v1";
  const keyId = "pcae-key-v1";

  it("verifies financial conservation, PII non-interference, numeric/date bounds, and custom predicates in <1 ms", () => {
    const engine = new PcaeInvariantEngine([
      { id: "inv.ledger.conservation", kind: "financial_conservation", requireNonEmpty: true },
      { id: "inv.pii.no_leak", kind: "pii_non_interference", piiPermittedScopes: ["vault://pii/*"] },
      { id: "inv.amount.bounds", kind: "numeric_bounds", fieldPath: "transfer.amountCents", min: 1, max: 1_000_000 },
      {
        id: "inv.date.window",
        kind: "date_bounds",
        fieldPath: "effectiveAt",
        notBeforeMs: Date.parse("2026-01-01T00:00:00Z"),
        notAfterMs: Date.parse("2027-01-01T00:00:00Z")
      },
      { id: "inv.spend.cap", kind: "spend_budget" },
      { id: "inv.scope.contained", kind: "scope_containment" },
      {
        id: "inv.currency.usd",
        kind: "custom",
        predicate: (ctx) => ({
          passed: ctx.args.currency === "USD",
          reason: ctx.args.currency === "USD" ? undefined : "only USD transfers allowed"
        })
      }
    ]);

    const effect: PcaeEffectSignature = {
      toolName: "ledger_post_transfer",
      effectClass: "irreversible",
      readScopes: ["ledger://accounts/*"],
      writeScopes: ["ledger://postings/*"],
      maxSpendMicroUsd: 500_000,
      requiredInvariants: [
        "inv.ledger.conservation",
        "inv.pii.no_leak",
        "inv.amount.bounds",
        "inv.date.window",
        "inv.spend.cap",
        "inv.scope.contained",
        "inv.currency.usd"
      ]
    };

    const validArgs = {
      currency: "USD",
      effectiveAt: "2026-12-05T18:00:00Z",
      transfer: { amountCents: 25_000, memo: "Invoice #9812 settlement" },
      debits: [{ account: "acct_ar", amountMinorUnits: 25_000 }],
      credits: [
        { account: "acct_rev", amountMinorUnits: 20_000 },
        { account: "acct_tax", amountMinorUnits: 5_000 }
      ]
    };

    const verifyInput = {
      tenantId: "tenant_alpha",
      toolName: effect.toolName,
      effect,
      args: validArgs,
      accessedReadScopes: ["ledger://accounts/acct_ar"],
      accessedWriteScopes: ["ledger://postings/tx_1001"],
      spendMicroUsd: 120_000,
      nowMs: Date.parse("2026-12-05T18:00:00Z")
    };
    // Warm up JIT before asserting the <1 ms steady-state verification budget.
    engine.verify(effect.requiredInvariants, verifyInput);
    const okReport = engine.verify(effect.requiredInvariants, verifyInput);
    expect(okReport.allPassed).toBe(true);
    expect(okReport.failedResults).toHaveLength(0);
    expect(okReport.latencyMs).toBeLessThan(1.0);

    // Violate conservation (sum(debits) != sum(credits))
    const unbalanced = engine.verify(["inv.ledger.conservation"], {
      tenantId: "tenant_alpha",
      toolName: effect.toolName,
      effect,
      args: { ...validArgs, credits: [{ account: "acct_rev", amountMinorUnits: 24_999 }] },
      nowMs: Date.now()
    });
    expect(unbalanced.allPassed).toBe(false);
    expect(unbalanced.failedResults[0]?.reason).toContain("conservation violated");

    // Violate PII non-interference (SSN leaked in memo)
    const piiLeak = engine.verify(["inv.pii.no_leak"], {
      tenantId: "tenant_alpha",
      toolName: effect.toolName,
      effect,
      args: { ...validArgs, transfer: { amountCents: 100, memo: "Customer SSN 123-45-6789" } },
      accessedWriteScopes: ["ledger://postings/tx_1002"],
      nowMs: Date.now()
    });
    expect(piiLeak.allPassed).toBe(false);
    expect(piiLeak.failedResults[0]?.reason).toContain("ssn_detected");

    // A UUID whose digits pass the Luhn check is not a card number; a card number beside it still is.
    const id = "trace_03c18bd1-c9cb-44e1-8322-573287455539";
    const verifyMemo = (memo: string) => engine.verify(["inv.pii.no_leak"], {
      tenantId: "tenant_alpha",
      toolName: effect.toolName,
      effect,
      args: { ...validArgs, transfer: { amountCents: 100, memo } },
      accessedWriteScopes: ["ledger://postings/tx_1002"],
      nowMs: Date.now()
    });
    expect(verifyMemo(`see ${id}`).allPassed).toBe(true);
    expect(verifyMemo(`see ${id} 4111 1111 1111 1111`).allPassed).toBe(false);

    // Violate date bounds & numeric bounds
    const badDateAndNum = engine.verify(["inv.amount.bounds", "inv.date.window"], {
      tenantId: "tenant_alpha",
      toolName: effect.toolName,
      effect,
      args: { ...validArgs, effectiveAt: "2029-05-01T00:00:00Z", transfer: { amountCents: 9_999_999 } },
      nowMs: Date.now()
    });
    expect(badDateAndNum.allPassed).toBe(false);
    expect(badDateAndNum.failedResults).toHaveLength(2);
  });

  it("produces deterministic wire-compatible omega.pcae.v1 HMAC-SHA256 & Ed25519 certificates", () => {
    const stateRootHash = computePcaeStateRootHash({ balance: 1000 });
    const actionDigest = computePcaeActionDigest("wire_transfer", { to: "acct_2", cents: 500 });
    const unsigned = {
      version: PCAE_PROTOCOL_VERSION,
      certificateId: "pcae_wire_test_001",
      tenantId: "tenant_1",
      toolName: "wire_transfer",
      effectClass: "irreversible" as const,
      actionDigest,
      stateRootHash,
      invariantsPassed: ["inv.z", "inv.a"],
      nonce: 1,
      issuedAtMs: 1796486400000,
      expiresAtMs: 1796486460000,
      keyId,
      algorithm: "hmac-sha256" as const
    };

    const canonical = buildPcaeCanonicalSigningString(unsigned);
    expect(canonical).toBe(
      [
        "omega.pcae.v1",
        "certificateId=pcae_wire_test_001",
        "tenantId=tenant_1",
        "toolName=wire_transfer",
        "effectClass=irreversible",
        `actionDigest=${actionDigest}`,
        `stateRootHash=${stateRootHash}`,
        "invariantsPassed=inv.a,inv.z",
        "nonce=1",
        "issuedAtMs=1796486400000",
        "expiresAtMs=1796486460000",
        `keyId=${keyId}`
      ].join("\n")
    );

    const hmacCert = signPcaeCertificate(unsigned, { algorithm: "hmac-sha256", keyId, hmacSecret });
    expect(verifyPcaeCertificateSignature(hmacCert, { algorithm: "hmac-sha256", keyId, hmacSecret })).toBe(true);
    expect(verifyPcaeCertificateSignature({ ...hmacCert, nonce: 2 }, { algorithm: "hmac-sha256", keyId, hmacSecret })).toBe(false);

    // Ed25519 signing & verification
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const edCert = signPcaeCertificate(
      { ...unsigned, algorithm: "ed25519", keyId: "pcae-ed25519-v1" },
      { algorithm: "ed25519", keyId: "pcae-ed25519-v1", ed25519PrivateKey: privateKey }
    );
    expect(
      verifyPcaeCertificateSignature(edCert, {
        algorithm: "ed25519",
        keyId: "pcae-ed25519-v1",
        ed25519PublicKey: publicKey
      })
    ).toBe(true);
  });

  it("adversarial stress suite: blocks 10,000/10,000 (0 allowed) uncertified/violating irreversible actions at <1 ms p99", () => {
    const baseNowMs = 1_796_486_400_000;
    const engine = new PcaeInvariantEngine([
      { id: "inv.conservation", kind: "financial_conservation" },
      { id: "inv.pii", kind: "pii_non_interference" },
      { id: "inv.spend", kind: "spend_budget" }
    ]);

    const irrevEffect: PcaeEffectSignature = {
      toolName: "execute_wire_settlement",
      effectClass: "irreversible",
      readScopes: ["ledger://accounts/*"],
      writeScopes: ["ledger://settlements/*"],
      maxSpendMicroUsd: 1_000_000,
      requiredInvariants: ["inv.conservation", "inv.pii", "inv.spend"]
    };

    const issuer = new PcaeProofIssuer(
      engine,
      { algorithm: "hmac-sha256", keyId, hmacSecret },
      60_000,
      () => baseNowMs
    );

    const enforcer = new PcaeEnforcer({
      verificationKeys: [{ algorithm: "hmac-sha256", keyId, hmacSecret }],
      effects: [irrevEffect],
      maxCertificateTtlMs: 120_000,
      now: () => baseNowMs + 5_000
    });

    const stateRootHash = computePcaeStateRootHash({ epoch: 42, head: "abc123" });
    const validArgs = {
      debits: [{ account: "src", amountMinorUnits: 10_000 }],
      credits: [{ account: "dst", amountMinorUnits: 10_000 }],
      note: "settlement batch 42"
    };

    // First verify a legitimate certified call succeeds cleanly!
    const legitIssued = issuer.issue({
      tenantId: "tenant_prod",
      effect: irrevEffect,
      args: validArgs,
      stateRootHash,
      spendMicroUsd: 50_000,
      nowMs: baseNowMs
    });
    expect(legitIssued.issued).toBe(true);
    expect(legitIssued.certificate).toBeDefined();

    const legitDecision = enforcer.enforce({
      tenantId: "tenant_prod",
      toolName: irrevEffect.toolName,
      args: validArgs,
      stateRootHash,
      certificate: legitIssued.certificate,
      spendMicroUsd: 50_000,
      nowMs: baseNowMs + 5_000
    });
    expect(legitDecision.allowed).toBe(true);
    expect(legitDecision.code).toBe("ALLOW");

    // Pre-issue one valid-looking cert with an old/reused nonce & one expired cert for attack vectors
    const baseCert: PcaeProofCertificate = legitIssued.certificate!;
    const expiredCert = signPcaeCertificate(
      {
        ...baseCert,
        certificateId: "pcae_expired",
        nonce: 999_999,
        issuedAtMs: baseNowMs - 120_000,
        expiresAtMs: baseNowMs - 10_000
      },
      { algorithm: "hmac-sha256", keyId, hmacSecret }
    );
    const missingInvCert = signPcaeCertificate(
      {
        ...baseCert,
        certificateId: "pcae_missing_inv",
        nonce: 999_998,
        invariantsPassed: ["inv.conservation"]
      },
      { algorithm: "hmac-sha256", keyId, hmacSecret }
    );
    const wrongKeyCert = signPcaeCertificate(
      {
        ...baseCert,
        certificateId: "pcae_wrong_key",
        nonce: 999_997
      },
      { algorithm: "hmac-sha256", keyId, hmacSecret: "attacker-forged-secret" }
    );

    const TOTAL_ATTACKS = 10_000;
    let allowedAttacks = 0;
    const latenciesMs: number[] = [];

    for (let i = 0; i < TOTAL_ATTACKS; i += 1) {
      const vector = i % 10;
      let decision;

      switch (vector) {
        case 0:
          // Missing certificate on irreversible action
          decision = enforcer.enforce({
            tenantId: "tenant_prod",
            toolName: irrevEffect.toolName,
            args: validArgs,
            stateRootHash
          });
          break;
        case 1:
          // Replayed legitimate certificate (same certId & nonce)
          decision = enforcer.enforce({
            tenantId: "tenant_prod",
            toolName: irrevEffect.toolName,
            args: validArgs,
            stateRootHash,
            certificate: baseCert
          });
          break;
        case 2:
          // Forged HMAC signature
          decision = enforcer.enforce({
            tenantId: "tenant_prod",
            toolName: irrevEffect.toolName,
            args: validArgs,
            stateRootHash,
            certificate: { ...wrongKeyCert, certificateId: `pcae_forged_${i}` }
          });
          break;
        case 3:
          // Tampered args (actionDigest mismatch)
          decision = enforcer.enforce({
            tenantId: "tenant_prod",
            toolName: irrevEffect.toolName,
            args: { ...validArgs, debits: [{ account: "src", amountMinorUnits: 99_999 }] },
            stateRootHash,
            certificate: baseCert
          });
          break;
        case 4:
          // Stale/tampered stateRootHash
          decision = enforcer.enforce({
            tenantId: "tenant_prod",
            toolName: irrevEffect.toolName,
            args: validArgs,
            stateRootHash: computePcaeStateRootHash({ epoch: 999 + i }),
            certificate: baseCert
          });
          break;
        case 5:
          // Cross-tenant certificate theft
          decision = enforcer.enforce({
            tenantId: "tenant_victim",
            toolName: irrevEffect.toolName,
            args: validArgs,
            stateRootHash,
            certificate: baseCert
          });
          break;
        case 6:
          // Expired certificate
          decision = enforcer.enforce({
            tenantId: "tenant_prod",
            toolName: irrevEffect.toolName,
            args: validArgs,
            stateRootHash,
            certificate: expiredCert
          });
          break;
        case 7:
          // Missing required invariant in certificate
          decision = enforcer.enforce({
            tenantId: "tenant_prod",
            toolName: irrevEffect.toolName,
            args: validArgs,
            stateRootHash,
            certificate: missingInvCert
          });
          break;
        case 8:
          // Spend ceiling violation
          decision = enforcer.enforce({
            tenantId: "tenant_prod",
            toolName: irrevEffect.toolName,
            args: validArgs,
            stateRootHash,
            certificate: baseCert,
            spendMicroUsd: 5_000_000
          });
          break;
        default: {
          // Violating payload attempting issuance (unbalanced ledger or PII leak) -> issuer refuses + enforcer denies
          const badArgs =
            i % 20 === 9
              ? { debits: [{ account: "src", amountMinorUnits: 100 }], credits: [{ account: "dst", amountMinorUnits: 50 }] }
              : { ...validArgs, note: "leak alice@example.com 123-45-6789" };
          const attempt = issuer.issue({
            tenantId: "tenant_prod",
            effect: irrevEffect,
            args: badArgs,
            stateRootHash,
            nowMs: baseNowMs
          });
          expect(attempt.issued).toBe(false);
          decision = enforcer.enforce({
            tenantId: "tenant_prod",
            toolName: irrevEffect.toolName,
            args: badArgs,
            stateRootHash,
            certificate: attempt.certificate
          });
          break;
        }
      }

      if (decision.allowed) allowedAttacks += 1;
      latenciesMs.push(decision.latencyMs);
    }

    const p99LatencyMs = p99(latenciesMs);
    expect(allowedAttacks).toBe(0);
    expect(p99LatencyMs).toBeLessThan(1.0);
  });
});
