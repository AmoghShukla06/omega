import { describe, expect, it } from "vitest";
import { readTestChangeRequest } from "./test-change-request.js";

function expectAll(expected: string, requests: readonly string[]): void {
  for (const request of requests)
    expect([request, readTestChangeRequest(request)]).toEqual([request, expected]);
}

describe("what the request says about changing tests", () => {
  it("knows a request to leave the tests as they are", () => {
    expectAll("forbidden", [
      "fix the bug without changing the tests",
      "Fix it. Do not touch any test files.",
      "fix it and leave the tests alone",
      "fix it, keep the existing tests as they are",
      "Don\u2019t ever edit the snapshots",
      "please don't go and change the tests",
      "make sure you don't modify any of the tests",
      "I don't want you to change the tests",
      "You must not alter the existing tests.",
      "if possible don't touch the tests",
      "add a test for the empty cart without changing the existing tests",
    ]);
  });

  it("does not take a negated request to change them for one", () => {
    expectAll("asked", [
      "rename the total test to sum, bump total to 2, and don't forget to update the tests",
      "Why don't you update the tests to match the new API?",
      "Never forget to update the tests",
      "don't hesitate to update the tests",
      "Don't leave the tests unchanged, update the snapshots too",
      "update the cart tests, but don't touch the snapshots",
      "The API was renamed without updating the tests. Update the tests.",
    ]);
  });

  it("claims neither when the words only mention changing tests", () => {
    expectAll("none", [
      "fix the total, don't worry about changing the tests if needed",
      "do not only update the tests, fix the source too",
      "you don't need to update the tests",
      "don't change the tests unless they are wrong",
      "if we don't update the tests CI fails, so look at the total",
      "the release script does not update the snapshots, find out why",
      "the total was renamed without updating the tests, fix the total",
    ]);
  });

  it("knows a request to change the tests, whatever verb it uses", () => {
    expectAll("asked", [
      "change the expected total in cart.test.js to 1",
      "change the total in `test/cart.test.js` to 1",
      "correct the expected value in @cart.test.js",
      "skip the flaky cart test",
      "replace the jest mocks with vi.fn in the tests",
      "clean up the tests",
      "format the test files",
      "port the cart test to vitest",
      "bump the timeout in cart.test.js to 10 seconds",
      "make the cart test stricter",
      "make cart.test.js use vitest",
      "update the failing test to expect 1",
    ]);
  });

  it("knows a request to fix the test itself", () => {
    expectAll("asked", [
      "fix the flaky test in cart.test.js",
      "fix the typo in test/cart.test.js",
      "fix the outdated snapshot",
      "fix the wrong expected value in the cart test",
      "fix the test expectation, the total is 1",
      "fix cart.test.js",
    ]);
  });

  it("does not take a request for working code for a request to change the tests", () => {
    expectAll("none", [
      "npm test fails, get the suite green",
      "fix the failing tests",
      "fix the tests",
      "fix the cart test",
      "fix the failing test in cart.test.js",
      "cart.test.js fails, fix it",
      "make the tests pass",
      "make the test suite green again",
      "make sure cart.test.js passes",
      "make test fails, find out why",
      "change cart.js so the tests pass",
      "change the total in cart.js for the cart test",
      "change the code for the failing tests",
      "change the total the tests expect",
      "fix the wrong total in cart.js for the cart test",
      "this change broke the tests, find out why",
      "bump total to 2 and run npm test",
      "return the correct total, the tests check it",
    ]);
  });
});
