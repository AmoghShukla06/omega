// An oracle from HarnessConfig.oracles is registered next to the command oracle, decides a
// verification whose contract allows its kind, and is named on the receipt with its tier, version
// and independence; an oracle without a run function is refused at defineHarness time.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { defineHarness, type RealityOracleInput } from "@omega/core";
import { main } from "./oracles.ts";

test("the custom oracle is registered and decides static-analysis contracts", async () => {
  const result = await main();
  rmSync(result.root, { recursive: true, force: true });
  assert.deepEqual(result.registered, [
    "harness-os-command-oracle (execution, verifier)",
    "changelog-lint (static_analysis, verifier)"
  ]);
  assert.equal(result.good, "passed");
  assert.equal(result.bad, "failed");
  assert.deepEqual(result.verifier, {
    id: "changelog-lint",
    kind: "static_analysis",
    trustTier: "medium",
    independent: true,
    version: "1.2.0"
  });
});

test("an oracle with no run function fails defineHarness with invalid_config", () => {
  const broken = { id: "broken", kind: "custom", trustTier: "weak" } as unknown as RealityOracleInput;
  assert.throws(() => defineHarness({ name: "desk", oracles: [broken], sandbox: "local" }), { code: "invalid_config" });
});
