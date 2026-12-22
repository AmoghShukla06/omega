// A stop's actor is shown by a name a person can read: the deployment token's "token" actor (Studio's emergency stop, or an API caller
// holding the token) is named as the deployment token; every other actor is shown as recorded. Pure display seam; no Docker.
import { expect, it } from "vitest";
import { createDeployOutputRedactor } from "./deploy-connection-output.js";
import { describedStop, stopActorName } from "./deploy-local-management.js";

it("STOP-ACTOR-NAME: the deployment token is named in plain words; this CLI and other actors keep their recorded names", () => {
  expect(stopActorName("token")).toBe("the deployment token (Studio or the API)");
  expect(stopActorName("revision-control:token")).toBe("the deployment token (Studio or the API)");
  expect(stopActorName("omega deploy")).toBe("omega deploy (the command line)");
  expect(stopActorName("alice@example.test")).toBe("alice@example.test");
  expect(stopActorName(undefined)).toBeUndefined();
});

it("STOP-ACTOR-DESCRIBED: an emergency stop by the token reads 'by the deployment token (Studio or the API)', never 'by token'", () => {
  const stop = describedStop({ at: "2026-11-19T10:00:00.000Z", by: "token", reason: "incident 42", cancelInFlight: true }, createDeployOutputRedactor());
  expect(stop?.description).toBe("stopped at 2026-11-19T10:00:00.000Z by the deployment token (Studio or the API): incident 42");
  expect(stop?.description).not.toContain("by token");
  expect(stop).toMatchObject({ emergency: true, sameActor: false, who: "the deployment token (Studio or the API)" });
});

// Who stopped a deployment, by kind. A signed-in user's stop is recorded as "user:<id>" (the serve front's verified id,
// Studio receipt-actor.ts); the token stands for the deployment token only when no user is known.
const KINDS: ReadonlyArray<readonly [string, string]> = [
  ["token", "the deployment token (Studio or the API)"],
  ["user:dana", "dana (signed in, via Studio or the API)"],
  ["user", "a signed-in user (via Studio or the API)"],
  ["service", "the platform service"],
  ["dispatch:nightly-job", "the dispatch credential nightly-job"]
];

it("STOP-ACTOR-KINDS: each recorded kind of actor, and its revision-control copy, is named in plain words", () => {
  for (const [actor, name] of KINDS) {
    expect(stopActorName(actor), actor).toBe(name);
    expect(stopActorName(`revision-control:${actor}`), `revision-control:${actor}`).toBe(name);
  }
  for (const kept of ["local", "deployment", "studio-operator"]) expect(stopActorName(kept)).toBe(kept);
  expect(stopActorName("revision-control:omega deploy")).toBe("omega deploy (the command line)");
});

it("STOP-ACTOR-USER: a signed-in user's emergency stop names that user, never the token", () => {
  const stop = describedStop({ at: "2026-11-19T10:00:00.000Z", by: "user:dana", reason: "incident 42", cancelInFlight: true }, createDeployOutputRedactor());
  expect(stop?.description).toBe("stopped at 2026-11-19T10:00:00.000Z by dana (signed in, via Studio or the API): incident 42");
  expect(stop?.description).not.toMatch(/by user:|deployment token/);
  expect(stop).toMatchObject({ emergency: true, sameActor: false });
});

// One helper, one string: status and start name an actor exactly as the events page and the read API do
// (agent-server local-docker-events.ts localActorName): the same kind strings, "omega deploy (the command line)", and a long name cut to 80.
it("STOP-ACTOR-ONE-HELPER: the CLI's stop actor name is the events page's, byte for byte, including the 80-character cut", async () => {
  const { localActorName } = await import("@omega/agent-server");
  for (const actor of ["token", "user", "user:dana", "service", "dispatch:nightly-job", "omega deploy", "revision-control:token", "local", "studio-operator", "x".repeat(120)]) {
    expect(stopActorName(actor), actor).toBe(localActorName(actor));
  }
  expect([...stopActorName("x".repeat(120))!].length).toBe(80);
});
