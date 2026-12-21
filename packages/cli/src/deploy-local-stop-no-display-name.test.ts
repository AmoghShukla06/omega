// Privacy contract: a stop is named from its recorded principal id at read time; a display-name field planted in
// a stop (a record or a runtime reply) is never printed. Pure display seam; no Docker.
import { expect, it } from "vitest";
import { createDeployOutputRedactor } from "./deploy-connection-output.js";
import { describedStop } from "./deploy-local-management.js";

it("STOP-ID-NOT-DISPLAY-NAME: a signed-in user's stop reads 'by dana (signed in, via Studio or the API)'; a planted byName is never shown", () => {
  const stop = describedStop({ at: "2026-11-19T10:00:00.000Z", by: "user:dana", byName: "Mallory Planted", reason: "incident 42", cancelInFlight: true }, createDeployOutputRedactor());
  expect(stop?.description).toBe("stopped at 2026-11-19T10:00:00.000Z by dana (signed in, via Studio or the API): incident 42");
  expect(JSON.stringify(stop)).not.toContain("Mallory");
});
