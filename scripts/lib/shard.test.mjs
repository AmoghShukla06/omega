import assert from "node:assert/strict";
import { test } from "node:test";
import { parseShard, shardOf } from "./shard.mjs";

test("the parts of one count hold every item exactly once, for any list and count", () => {
  for (const size of [0, 1, 4, 5, 6, 133]) {
    const items = Array.from({ length: size }, (_, index) => `page-${index}`);
    for (const count of [1, 2, 5, 7]) {
      const parts = Array.from({ length: count }, (_, index) =>
        shardOf(items, { index: index + 1, count }),
      );
      assert.deepEqual(parts.flat().sort(), [...items].sort(), `${size} items in ${count} parts`);
      assert.ok(
        Math.max(...parts.map((part) => part.length)) -
          Math.min(...parts.map((part) => part.length)) <=
          1,
      );
    }
  }
  assert.deepEqual(shardOf(["a", "b"], undefined), ["a", "b"]);
});

test("parseShard takes index/count and refuses anything else", () => {
  assert.deepEqual(parseShard("2/5"), { index: 2, count: 5 });
  assert.deepEqual(parseShard("1/1"), { index: 1, count: 1 });
  for (const value of [
    undefined,
    "",
    "5",
    "0/5",
    "6/5",
    "1/0",
    "-1/5",
    "1/5x",
    "1.5/5",
    "1/5,2/5",
    " 1/5",
  ]) {
    assert.throws(() => parseShard(value), /--shard needs <index>\/<count>/, String(value));
  }
});
