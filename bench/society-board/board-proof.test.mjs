import { test } from "node:test";
import assert from "node:assert/strict";
import { runBoardProof } from "./run-bench.mjs";

test("5,000-member society board replay stays incremental and viewport-bounded", async () => {
  const result = await runBoardProof();
  assert.equal(result.synthetic.members, 5_000);
  assert.equal(result.synthetic.totalEvents, 300_000);
  assert.equal(result.synthetic.apply.at5000.events, 300_000);
  assert.ok(result.synthetic.apply.perEventRatio <= 5);
  assert.ok(result.ink.renderedRows <= result.synthetic.viewportRows);
});
