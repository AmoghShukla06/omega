import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadGatewayAuth } from "./gateway-auth-store.js";
import { FUTURE_AGI_SUBSCRIBE_URL, FUTURE_AGI_TOPUP_URL } from "./auth/plans.js";
import { MULTI_PROVIDER_PROFILES } from "./auth/oauth.js";

describe("Pricing V2 plan defaults", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("falls back to the Developer plan, not the retired Pro plan, when the stored org has no plan", () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "omega-plan-default-"));
    dirs.push(home);
    writeFileSync(
      path.join(home, "auth.json"),
      JSON.stringify({ version: 1, gatewayUrl: "https://gateway.futureagi.com", accessToken: "tok_test", org: { id: "o1" } })
    );
    const auth = loadGatewayAuth({ OMEGA_HOME: home });
    expect(auth?.org.plan).toBe("developer");
  });

  it("uses the live dashboard routes for subscription and credit actions", () => {
    expect(FUTURE_AGI_SUBSCRIBE_URL).toBe("https://app.futureagi.com/dashboard/settings/pricing");
    expect(FUTURE_AGI_TOPUP_URL).toBe("https://app.futureagi.com/dashboard/settings/billing");
  });

  it("does not advertise per-seat pricing in the Future AGI provider note", () => {
    const notes = Object.values(MULTI_PROVIDER_PROFILES).map((profile) => profile.docsNote ?? "");
    for (const note of notes) expect(note).not.toMatch(/\/seat/);
  });
});
