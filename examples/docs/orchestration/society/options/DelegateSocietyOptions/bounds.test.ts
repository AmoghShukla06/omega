// Bad bounds throw when the tool is built; the metadata the model sees carries the bounds; a
// termination guard ends a slow delegation with executionSucceeded false.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./bounds.ts";

test("defaultDepth, maxConcurrentSubtasks and termination", async () => {
  const result = await main();
  assert.equal(result.tooDeep, "defaultDepth must be an integer from 0 to 3");
  assert.equal(result.noRoles, "defaultRoles must contain 1-8 bounded role names");
  assert.equal(result.noWidth, "maxConcurrentSubtasks must be a whole number of at least 1");
  assert.deepEqual(result.advertised, { maxDepth: 3, maxRoles: 8, maxConcurrentSubtasks: 4 });
  assert.deepEqual(result.timedOut, { ok: false, terminationReason: "terminated: maxWallClockMs:50" });
});
