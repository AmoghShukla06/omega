// name labels the handle and is recorded as the promotion producer; now sets process and receipt
// timestamps and the instant receipt age is judged at; newId names receipts. Process ids and
// promotion decisions keep their own ids, and a decision's decidedAt is the wall clock.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { defineHarness } from "@omega/core";
import { main } from "./identity-and-clock.ts";

test("now and newId shape timestamps and receipt ids", async () => {
  const result = await main();
  rmSync(result.root, { recursive: true, force: true });
  assert.equal(result.handle, "nightly-desk");
  assert.equal(result.createdAt, "2026-09-25T02:00:00.000Z");
  assert.equal(result.receiptId, "gtr_1");
  assert.equal(result.receiptAt, "2026-09-25T02:00:04.000Z");
  assert.match(result.processId, /^agent_process_[0-9a-f-]{36}$/);
});

test("an empty name fails defineHarness with invalid_config", () => {
  assert.throws(() => defineHarness({ name: " ", sandbox: "local" }), { code: "invalid_config" });
});
