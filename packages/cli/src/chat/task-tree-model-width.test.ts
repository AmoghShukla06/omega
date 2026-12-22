/**
 * A model sets how many elastic members it wants, not how many call a model at once: its `maxConcurrent` is capped at
 * the host's width (`OMEGA_SOCIETY_FAN_OUT_CONCURRENCY` when set, else 6, the bound before), on every route that
 * takes one (run, drive, advance and elastic all read it through `modelElasticConcurrency`).
 */
import { describe, expect, it } from "vitest";
import {
  modelElasticConcurrency,
  TASK_TREE_MODEL_MAX_CONCURRENT,
} from "./task-tree-elastic/input.js";

describe("a model's elastic width", () => {
  it("a model asking for 10000 at once gets the host's width: 6 unless the host raised it", () => {
    expect(TASK_TREE_MODEL_MAX_CONCURRENT).toBe(6);
    expect(modelElasticConcurrency(10_000, {})).toBe(6);
    expect(modelElasticConcurrency(10_000, { OMEGA_SOCIETY_FAN_OUT_CONCURRENCY: "16" })).toBe(16);
    expect(modelElasticConcurrency(10_000, { OMEGA_SOCIETY_FAN_OUT_CONCURRENCY: "2" })).toBe(2);
    expect(modelElasticConcurrency(Number.POSITIVE_INFINITY, {})).toBe(3); // not a number it can ask for: the default
  });

  it("keeps a smaller request and the default of 3, as before", () => {
    expect(modelElasticConcurrency(undefined, {})).toBe(3);
    expect(modelElasticConcurrency(5, {})).toBe(5);
    expect(modelElasticConcurrency(0, {})).toBe(1);
    expect(modelElasticConcurrency(undefined, { OMEGA_SOCIETY_FAN_OUT_CONCURRENCY: "2" })).toBe(2);
  });

  it("takes any whole host width, 33 included, and ignores a value that is not one: the variable never makes a call throw", () => {
    expect(modelElasticConcurrency(10_000, { OMEGA_SOCIETY_FAN_OUT_CONCURRENCY: "33" })).toBe(33);
    for (const bad of ["lots", "0", "-2", "1.5", "4x"])
      expect(modelElasticConcurrency(4, { OMEGA_SOCIETY_FAN_OUT_CONCURRENCY: bad })).toBe(4);
    expect(modelElasticConcurrency(10_000, { OMEGA_SOCIETY_FAN_OUT_CONCURRENCY: "lots" })).toBe(
      TASK_TREE_MODEL_MAX_CONCURRENT,
    );
  });
});
