import assert from "node:assert/strict";
import test from "node:test";
import {
  buildRunReport,
  classifyCapture,
  classifyLeg,
} from "./onboarding-first-run-drive-classifier.mjs";

test("classifies matching and mismatching captures", () => {
  assert.equal(
    classifyCapture({
      name: "welcome",
      view: "how do you want to start?",
      expect: /how do you want to start\?/i,
    }).status,
    "pass",
  );
  assert.equal(
    classifyCapture({
      name: "wrong",
      view: "different screen",
      expect: /how do you want to start\?/i,
    }).status,
    "fail",
  );
});

test("requires an expectation or an explicit exploratory reason", () => {
  assert.throws(
    () => classifyCapture({ name: "unchecked", view: "anything" }),
    /requires a RegExp expectation or an exploratory reason/u,
  );
  assert.equal(
    classifyCapture({
      name: "observation",
      view: "anything",
      exploratory: "backend response is not deterministic keyless",
    }).status,
    "exploratory",
  );
});

test("leg and run reports preserve per-leg statuses and fail on any failed leg", () => {
  const exploratory = classifyLeg({
    leg: "satask",
    captures: [],
    exploratory: "service-account path was not supplied",
  });
  const failed = classifyLeg({
    leg: "vertex",
    captures: [{ name: "vertex", status: "fail", reason: "wrong screen" }],
  });
  assert.equal(exploratory.status, "exploratory");
  assert.equal(failed.status, "fail");
  assert.equal(buildRunReport({ output: "/tmp/out", legs: [exploratory, failed] }).status, "fail");
  assert.equal(buildRunReport({ output: "/tmp/out", legs: [exploratory, failed] }).exitCode, 1);
  assert.equal(buildRunReport({ output: "/tmp/out", legs: [exploratory] }).status, "pass");
  assert.equal(buildRunReport({ output: "/tmp/out", legs: [exploratory] }).exitCode, 0);
});
