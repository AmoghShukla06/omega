// Omega Agent Harness OS - SDK defineSkill tests (Phase 8A.5, signed + held-out admission).
//
// Proves the supply-chain gate + the held-out eval. Unsigned local-dev (no `signature`) admits; a
// configured signature verifies with the HMAC key from the environment; a configured signature with NO
// key available fails closed (`skill_unverified`, grant refused). A held-out eval runs through the SAME
// governed ledger path as tools: a genuine gain promotes and admits the skill, a zero-gain eval is
// refused (ledger-recorded) and the skill stays un-graduatable.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { defineHarness, HarnessSdkError, isHarnessSdkError } from "./harness-os-sdk.js";
import type { HarnessHandle, ToolProbeEnv } from "./harness-os-sdk.js";
import type { SkillManifest } from "./types.js";

const tmpDirs: string[] = [];
function scratchDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-sdk-skill-"));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

const SIGN_ENV = "OMEGA_TEST_SKILL_KEY";
afterEach(() => {
  delete process.env[SIGN_ENV];
});

function manifest(name: string): SkillManifest {
  return { name, version: "1.0.0", description: `the ${name} skill` };
}
function fixedEnv(withoutCode: number, withCode: number): ToolProbeEnv {
  return {
    executeWithout: async () => ({ exitCode: withoutCode, stdout: "", stderr: "", timedOut: false }),
    executeWith: async () => ({ exitCode: withCode, stdout: "", stderr: "", timedOut: false })
  };
}
const heldOutProbe = { id: "skill-outcome", script: "#!/usr/bin/env sh\nexit 0\n" };

async function startHarness(name: string): Promise<HarnessHandle> {
  return defineHarness({ name, rootDir: scratchDir(), sandbox: "local" }).start();
}

describe("defineSkill - signature gate", () => {
  it("admits an unsigned skill on the local-dev path (no signature configured), idempotently", async () => {
    const h = await startHarness("skill-unsigned");
    const skill = h.defineSkill({ manifest: manifest("writer") });
    const res = await skill.admit();
    expect(res.admitted).toBe(true);
    expect(skill.verified).toBe(true);
    expect(skill.toGrant()).toBe("writer");
    // Re-admitting is idempotent (does not throw on duplicate registry registration).
    const again = await skill.admit();
    expect(again.admitted).toBe(true);
    await h.stop();
  });

  it("verifies a configured signature against the HMAC key in the environment", async () => {
    process.env[SIGN_ENV] = "s3cret-signing-key";
    const h = await startHarness("skill-signed");
    const skill = h.defineSkill({ manifest: manifest("verified-writer"), signature: { keyEnv: SIGN_ENV } });
    const res = await skill.admit();
    expect(res.admitted).toBe(true);
    expect(skill.verified).toBe(true);
    expect(res.verification.ok).toBe(true);
    expect(skill.toGrant()).toBe("verified-writer");
    await h.stop();
  });

  it("fails closed (skill_unverified path) when a signature is required but no key is available", async () => {
    const h = await startHarness("skill-nokey");
    const skill = h.defineSkill({ manifest: manifest("unsignable"), signature: { keyEnv: SIGN_ENV } });
    const res = await skill.admit();
    expect(res.admitted).toBe(false);
    expect(skill.verified).toBe(false);
    expect(res.verification.ok).toBe(false);
    expect(() => skill.toGrant()).toThrow(HarnessSdkError);
    try {
      skill.toGrant();
    } catch (error) {
      expect(isHarnessSdkError(error, "skill_not_admitted")).toBe(true);
    }
    await h.stop();
  });
});

// W-049: an unsigned skill was admitted with reason "admitted: signature verified", although no
// signature was configured or checked. The reason now says which gate actually ran.
describe("defineSkill - the admission reason names the gate that ran", () => {
  it("says 'no signature required' for an unsigned skill and 'signature verified' only for a signed one", async () => {
    const h = await startHarness("skill-reasons");
    const unsigned = await h.defineSkill({ manifest: manifest("plain") }).admit();
    expect(unsigned).toMatchObject({ admitted: true, reason: "admitted: no signature required" });

    process.env[SIGN_ENV] = "s3cret-signing-key";
    const signed = await h.defineSkill({ manifest: manifest("signed"), signature: { keyEnv: SIGN_ENV } }).admit();
    expect(signed).toMatchObject({ admitted: true, reason: "admitted: signature verified" });

    const heldOutUnsigned = await h
      .defineSkill({ manifest: manifest("plain-proven"), heldOutEval: [heldOutProbe], heldOutProbeEnv: fixedEnv(1, 0) })
      .admit();
    expect(heldOutUnsigned).toMatchObject({ admitted: true, reason: "admitted: no signature required + held-out eval promoted" });

    const heldOutSigned = await h
      .defineSkill({
        manifest: manifest("signed-proven"),
        signature: { keyEnv: SIGN_ENV },
        heldOutEval: [heldOutProbe],
        heldOutProbeEnv: fixedEnv(1, 0)
      })
      .admit();
    expect(heldOutSigned).toMatchObject({ admitted: true, reason: "admitted: signature verified + held-out eval promoted" });
    await h.stop();
  });
});

describe("defineSkill - held-out eval (governed through the one ledger)", () => {
  it("admits on a genuine gain and records the promote in the ledger", async () => {
    const h = await startHarness("skill-heldout-pass");
    const skill = h.defineSkill({
      manifest: manifest("prover"),
      heldOutEval: [heldOutProbe],
      heldOutProbeEnv: fixedEnv(1, 0)
    });
    const before = h.os.promotion.ledger.size();
    const res = await skill.admit();
    expect(res.admitted).toBe(true);
    expect(res.decision?.decision).toBe("promote");
    expect(h.os.promotion.ledger.size()).toBe(before + 1);
    expect(skill.toGrant()).toBe("prover");
    await h.stop();
  });

  it("refuses a zero-gain held-out eval and stays un-graduatable", async () => {
    const h = await startHarness("skill-heldout-fail");
    const skill = h.defineSkill({
      manifest: manifest("pretender"),
      heldOutEval: [heldOutProbe],
      heldOutProbeEnv: fixedEnv(0, 0)
    });
    const before = h.os.promotion.ledger.size();
    const res = await skill.admit();
    expect(res.admitted).toBe(false);
    expect(res.decision?.decision).not.toBe("promote");
    expect(h.os.promotion.ledger.size()).toBe(before + 1); // refusal recorded
    expect(() => skill.toGrant()).toThrow(HarnessSdkError);
    await h.stop();
  });
});

describe("defineSkill - validation", () => {
  it("rejects a manifest with no version and a held-out eval with no probe environment", async () => {
    const h = await startHarness("skill-invalid");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(() => h.defineSkill({ manifest: { name: "x", description: "d" } as any })).toThrow(HarnessSdkError);
    try {
      h.defineSkill({ manifest: manifest("z"), heldOutEval: [heldOutProbe] });
      throw new Error("should have thrown");
    } catch (error) {
      expect(isHarnessSdkError(error, "invalid_skill")).toBe(true);
    }
    await h.stop();
  });
});
