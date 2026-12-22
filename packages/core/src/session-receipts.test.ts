import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  signOmegaSessionReceipt,
  verifyOmegaSessionReceipt,
  type OmegaSessionReceiptInput,
} from "./session-receipts.js";

const input: OmegaSessionReceiptInput = {
  subject: [{ name: "src/index.ts", digest: { sha256: "a".repeat(64) } }],
  predicate: {
    sessionId: "session-1",
    generatedAt: "2026-12-20T00:00:00.000Z",
    commands: [{ command: "omega chat", sandboxMode: "local", profile: "default" }],
    egressDecisions: [{ host: "api.example.com", port: 443, allowed: true }],
    approvalDecisions: [{ id: "approval-1", decision: "allow", action: "read" }],
    models: ["model-1"],
    mcpServers: [{ name: "filesystem", sha256: "b".repeat(64) }],
    skills: [{ name: "review", sha256: "c".repeat(64) }],
    managedSettingsSha256: "d".repeat(64),
  },
};

describe("signed session receipts", () => {
  it("signs an in-toto statement and verifies with only its embedded public key", () => {
    const pair = generateKeyPairSync("ed25519");
    const receipt = signOmegaSessionReceipt(input, pair.privateKey);

    expect(receipt._type).toBe("https://in-toto.io/Statement/v1");
    expect(receipt.predicateType).toBe("https://omega.dev/receipts/session/v1");
    expect(receipt.signature.algorithm).toBe("ed25519");
    expect(verifyOmegaSessionReceipt(receipt)).toMatchObject({ ok: true });
  });

  it("rejects a changed subject or predicate", () => {
    const pair = generateKeyPairSync("ed25519");
    const receipt = signOmegaSessionReceipt(input, pair.privateKey);

    expect(
      verifyOmegaSessionReceipt({
        ...receipt,
        predicate: { ...receipt.predicate, models: ["different-model"] },
      }),
    ).toMatchObject({ ok: false });
    expect(
      verifyOmegaSessionReceipt({
        ...receipt,
        subject: [{ ...receipt.subject[0]!, digest: { sha256: "e".repeat(64) } }],
      }),
    ).toMatchObject({ ok: false });
  });
});
