import { describe, expect, it } from "vitest";
import { oneKeyGatewayFailure, type OneKeyGatewayEvidence } from "./one-key-gateway-evidence.js";

describe("freeze masked gateway cause", () => {
  it("attaches a frozen plain-data masked copy as error.cause so later mutation of reason.message does not leak", () => {
    const reason = new Error("initial failure");
    const evidence: OneKeyGatewayEvidence = {
      dispatched: true,
      final: true,
      status: 502,
      replayForbidden: true
    } as unknown as OneKeyGatewayEvidence;
    const wrapped = oneKeyGatewayFailure(reason, evidence) as Error & { cause?: { message?: string } };
    expect(wrapped).toBeInstanceOf(Error);
    expect(wrapped.cause).toBeDefined();
    expect(Object.isFrozen(wrapped.cause)).toBe(true);
    expect(wrapped.cause?.message).toBe("initial failure");

    // Mutate the original reason after error creation
    reason.message = "MUTATED_SECRET_sk-live-99999999999999999999";
    expect(wrapped.cause?.message).toBe("initial failure");
    expect(wrapped.cause?.message).not.toContain("MUTATED_SECRET");
  });
});
