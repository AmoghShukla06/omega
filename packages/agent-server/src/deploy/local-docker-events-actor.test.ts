// Local deployment audit events name who made a stop: the record's stop `by` is kept on its event and shown by name on the page.
// Real record writer (CAS, lock, rename) on a temp project; no Docker.
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { localActorName, localEventsPage, nextRecordEvents } from "./local-docker-events.js";
import { localDockerEvents } from "./local-docker-ops.js";
import { DEFAULT_RESOURCE_PREFIX, localNames, readLocalRecord, writeLocalRecord, type LocalDeploymentRecord, type LocalRevision } from "./local-record.js";

const NAME = "fixture";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const root = () => { const dir = mkdtempSync(path.join(tmpdir(), "local-events-actor-")); roots.push(dir); return dir; };
const revision = (n: number, status: LocalRevision["status"]): LocalRevision => ({
  revision: n, image: `img:${n}`, container: `c-${n}`, bundleSha256: "ab".repeat(32), contentSha256: "cd".repeat(32), createdAt: `2026-11-0${n}T00:00:00.000Z`, status
});
const base = (revisions: LocalRevision[], current: number | null): LocalDeploymentRecord => ({
  schema: "omega-local-deployment/1", name: NAME, prefix: DEFAULT_RESOURCE_PREFIX, port: 18700, volume: localNames(DEFAULT_RESOURCE_PREFIX, NAME).volume,
  studio: true, current, revisions
});
const stoppedBy = (by: unknown) => ({ at: "2026-11-09T00:00:00.000Z", by, reason: "incident 42", cancelInFlight: true });

it("EVENTS-ACTOR-ESTOP: an emergency stop made with the deployment token is recorded with its actor and shown by name", () => {
  const dir = root();
  writeLocalRecord(dir, base([revision(1, "live")], 1));
  writeLocalRecord(dir, { ...readLocalRecord(dir, NAME)!, stopped: stoppedBy("token") as never });
  const stop = readLocalRecord(dir, NAME)!.events!.at(-1)!;
  expect(stop).toMatchObject({ action: "deployment.stopped", actor: "token" });
  const event = localDockerEvents({ projectRoot: dir, name: NAME })!.events.at(-1)!;
  expect(event).toMatchObject({ action: "deployment.stopped", actor: "token", actorDisplayName: "the deployment token (Studio or the API)" });
});

it("EVENTS-ACTOR-CLI: a stop by this CLI, as itself or as its revision-control copy, is named as the command line", () => {
  expect(localActorName("omega deploy")).toBe("omega deploy (the command line)");
  expect(localActorName("revision-control:omega deploy")).toBe("omega deploy (the command line)");
  expect(localActorName("revision-control:token")).toBe("the deployment token (Studio or the API)");
  expect(localActorName("alice@example.test")).toBe("alice@example.test");
  expect(localActorName("x".repeat(200))).toHaveLength(80);
});

it("EVENTS-ACTOR-NONE: a stop that names no one (absent, blank, not a string, too long) records no actor, and the page says local", () => {
  for (const by of [undefined, "", "   ", 7, "y".repeat(257)]) {
    const events = nextRecordEvents(base([revision(1, "live")], 1), { ...base([revision(1, "live")], 1), stopped: stoppedBy(by) as never }, "2026-11-09T00:00:00.000Z");
    expect(Object.hasOwn(events.at(-1)!, "actor")).toBe(false);
  }
  const dir = root();
  writeLocalRecord(dir, base([revision(1, "live")], 1));
  writeLocalRecord(dir, { ...readLocalRecord(dir, NAME)!, stopped: { at: "2026-11-09T00:00:00.000Z" } as never });
  expect(localDockerEvents({ projectRoot: dir, name: NAME })!.events.at(-1)).toMatchObject({ actor: "local", actorDisplayName: null });
});

it("EVENTS-ACTOR-CHAIN: events from before actors were kept hash exactly as before, and an actor is part of its event's hash", () => {
  const record = { ...base([revision(1, "live")], 1), events: [
    { seq: 1, at: "2026-11-01T00:00:00.000Z", action: "deployment.revision_live", outcome: "succeeded" as const, operation: "deploy" as const, revision: 1, previousRevision: null },
    { seq: 2, at: "2026-11-09T00:00:00.000Z", action: "deployment.stopped", outcome: "succeeded" as const, operation: "stop" as const, revision: 1, previousRevision: null, actor: "token" }
  ] };
  const page = localEventsPage(record);
  const first = createHash("sha256").update(JSON.stringify([null, 1, "2026-11-01T00:00:00.000Z", "deployment.revision_live", "succeeded", "deploy", 1, null])).digest("hex");
  expect(page.events[0]!.hash).toBe(first);
  const second = createHash("sha256").update(JSON.stringify([first, 2, "2026-11-09T00:00:00.000Z", "deployment.stopped", "succeeded", "stop", 1, null, "token"])).digest("hex");
  expect(page.events[1]!.hash).toBe(second);
  expect(page.integrity).toMatchObject({ count: 2, headHash: second, verified: true });
});

// follow-up (RL): the events page names each kind of actor as status does (cli deploy-local-stop-actor-name.test.ts KINDS).
it("EVENTS-ACTOR-KINDS: a signed-in user, a bare user, the platform service and a dispatch credential are named in plain words", () => {
  const kinds: ReadonlyArray<readonly [string, string]> = [
    ["token", "the deployment token (Studio or the API)"],
    ["user:dana", "dana (signed in, via Studio or the API)"],
    ["user", "a signed-in user (via Studio or the API)"],
    ["service", "the platform service"],
    ["dispatch:nightly-job", "the dispatch credential nightly-job"]
  ];
  for (const [actor, name] of kinds) {
    expect(localActorName(actor), actor).toBe(name);
    expect(localActorName(`revision-control:${actor}`), `revision-control:${actor}`).toBe(name);
  }
  const dir = root();
  writeLocalRecord(dir, base([revision(1, "live")], 1));
  writeLocalRecord(dir, { ...readLocalRecord(dir, NAME)!, stopped: stoppedBy("user:dana") as never });
  expect(localDockerEvents({ projectRoot: dir, name: NAME })!.events.at(-1)).toMatchObject({ action: "deployment.stopped", actor: "user:dana",
    actorDisplayName: "dana (signed in, via Studio or the API)" });
});
