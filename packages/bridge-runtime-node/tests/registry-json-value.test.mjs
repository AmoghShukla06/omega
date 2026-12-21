import assert from "node:assert/strict";
import { test } from "node:test";
import { jsonValue } from "../src/registry.mjs";

// jsonValue is the guard every adapter entry and frame passes through before it
// is compared, cached or serialized. It must accept exactly JSON-shaped data and
// reject everything that could smuggle a cycle, a hidden symbol key or a value
// that JSON would silently coerce.

test("accepts JSON primitives and finite numbers", () => {
  for (const value of [null, "x", true, false, 0, -1.5, 42]) {
    assert.equal(jsonValue(value), value);
  }
});

test("rejects NaN and Infinity", () => {
  for (const value of [NaN, Infinity, -Infinity]) {
    assert.throws(() => jsonValue(value), TypeError);
  }
});

test("rejects a cycle but allows a shared reference", () => {
  const node = { name: "a" };
  node.self = node;
  assert.throws(() => jsonValue(node), TypeError);

  // A diamond is not a cycle: the same object may appear twice.
  const shared = { name: "b" };
  assert.doesNotThrow(() => jsonValue({ left: shared, right: shared }));
});

test("rejects symbol keys and non-plain objects", () => {
  assert.throws(() => jsonValue({ [Symbol("hidden")]: 1 }), TypeError);
  assert.throws(() => jsonValue(new Date()), TypeError);
  assert.throws(() => jsonValue(new Map([["a", 1]])), TypeError);
});

test("rejects sparse arrays and undefined entries", () => {
  const sparse = [];
  sparse.length = 2; // two holes
  assert.throws(() => jsonValue(sparse), TypeError);
  assert.throws(() => jsonValue([1, undefined]), TypeError);
});

test("accepts nested plain objects and arrays", () => {
  const value = { a: [1, { b: null }], c: "x" };
  assert.equal(jsonValue(value), value);
});

test("accepts a null-prototype object and rejects invalid values nested inside it", () => {
  const bare = Object.create(null);
  bare.ok = 1;
  assert.doesNotThrow(() => jsonValue(bare));

  const nested = Object.create(null);
  nested.bad = undefined;
  assert.throws(() => jsonValue(nested), TypeError);
});

test("rejects undefined, BigInt, functions and a circular array", () => {
  assert.throws(() => jsonValue(undefined), TypeError);
  assert.throws(() => jsonValue({ a: undefined }), TypeError);
  assert.throws(() => jsonValue(1n), TypeError);
  assert.throws(() => jsonValue(() => 1), TypeError);
  const arr = [];
  arr.push(arr);
  assert.throws(() => jsonValue(arr), TypeError);
});
