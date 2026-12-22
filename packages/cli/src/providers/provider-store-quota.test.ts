import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaProviderStore } from "./provider-store.js";
import { availableQuotaAccounts } from "./quota-failover.js";

describe("OmegaProviderStore quota cooldowns", () => {
  it("persists an account cooldown without changing its secret", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "omega-quota-"));
    try {
      const store = new OmegaProviderStore({ dir });
      const created = await store.addAccount({
        providerId: "openrouter",
        label: "primary",
        authMethod: "api-key",
        material: { kind: "api-key", secret: new RedactedSecret("sk-stays-private", "test") },
      });
      expect(await store.markQuotaExhausted(created.id, 123_456)).toBe(true);
      const view = await store.list();
      expect(view.accounts[0]).toMatchObject({ id: created.id, quotaExhaustedUntil: 123_456 });
      expect(await (await store.resolveSecret(created.id))?.kind).toBe("api-key");
      expect(
        (await store.resolveSecret(created.id))?.kind === "api-key" &&
          (
            (await store.resolveSecret(created.id)) as { kind: "api-key"; secret: RedactedSecret }
          ).secret.reveal(),
      ).toBe("sk-stays-private");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("ends the cooldown when the API key changes, and keeps it for the same key or refreshed sign-in tokens", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "omega-quota-"));
    try {
      const store = new OmegaProviderStore({ dir });
      const apiKey = (value: string) => ({
        kind: "api-key" as const,
        secret: new RedactedSecret(value, "test"),
      });
      const tokens = (value: string) => ({
        kind: "oauth" as const,
        access: new RedactedSecret(value, "test"),
      });
      const until = Date.now() + 3_600_000;
      const key = await store.addAccount({
        providerId: "groq",
        label: "key",
        authMethod: "api-key",
        material: apiKey("fixture-spent-key"),
      });
      const plan = await store.addAccount({
        providerId: "xai",
        label: "plan",
        authMethod: "oauth",
        material: tokens("fixture-access-1"),
      });
      for (const account of [key, plan]) await store.markQuotaExhausted(account.id, until);
      const cooldown = async (id: string) => (await store.account(id))?.quotaExhaustedUntil;

      await store.replaceSecret(key.id, apiKey("fixture-spent-key"));
      await store.replaceSecret(plan.id, tokens("fixture-access-2"));
      expect([await cooldown(key.id), await cooldown(plan.id)]).toEqual([until, until]);

      const updated = await store.replaceSecret(key.id, apiKey("fixture-funded-key"));
      expect(updated).toBeDefined();
      expect(updated).not.toHaveProperty("quotaExhaustedUntil");
      expect(await cooldown(key.id)).toBeUndefined();
      expect(
        availableQuotaAccounts(await store.accountsFor("groq")).map((account) => account.id),
      ).toEqual([key.id]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
