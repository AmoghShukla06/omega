export const CAPTURE_STATUSES = ["pass", "fail", "exploratory"];

/**
 * Classify one capture without touching the filesystem or process state. An unchecked capture is not
 * evidence: callers must provide either a real screen assertion or an explicit exploratory reason.
 */
export function classifyCapture({ name, view, expect, exploratory }) {
  const hasExpectation = expect instanceof RegExp;
  const reason = typeof exploratory === "string" ? exploratory.trim() : "";
  if (hasExpectation && reason.length > 0) {
    throw new Error(`capture ${name} cannot be both asserted and exploratory`);
  }
  if (!hasExpectation && reason.length === 0) {
    throw new Error(`capture ${name} requires a RegExp expectation or an exploratory reason`);
  }
  if (reason.length > 0) {
    return { name, status: "exploratory", reason };
  }

  expect.lastIndex = 0;
  const matched = expect.test(view);
  return {
    name,
    status: matched ? "pass" : "fail",
    expected: String(expect),
    ...(matched ? {} : { reason: "captured screen did not match the expected marker" }),
  };
}

/** Classify a leg from its captures and an optional execution error. */
export function classifyLeg({ leg, captures, exploratory, error }) {
  if (error !== undefined) {
    return { leg, status: "fail", captures, reason: String(error) };
  }
  const failed = captures.find((capture) => capture.status === "fail");
  if (failed !== undefined) {
    return {
      leg,
      status: "fail",
      captures,
      reason: `${failed.name}: ${failed.reason ?? failed.expected}`,
    };
  }
  if (captures.some((capture) => capture.status === "pass")) {
    return { leg, status: "pass", captures };
  }
  const reason = typeof exploratory === "string" ? exploratory.trim() : "";
  if (reason.length > 0) {
    return { leg, status: "exploratory", captures, reason };
  }
  return {
    leg,
    status: "fail",
    captures,
    reason: "leg produced no asserted or exploratory captures",
  };
}

export function buildRunReport({ output, legs }) {
  const status = legs.some((leg) => leg.status === "fail") ? "fail" : "pass";
  return {
    protocol: "omega-tui-onboarding-drive/v1",
    status,
    exitCode: status === "fail" ? 1 : 0,
    output,
    legs,
  };
}
