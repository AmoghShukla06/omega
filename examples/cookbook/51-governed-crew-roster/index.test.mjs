// Keyless test for cookbook 51. Run: node --test examples/cookbook/51-governed-crew-roster/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { before, test } from "node:test";
import { defineHarness } from "@future-agi/omega-core";
import { tempDir } from "../_shared/fixtures.mjs";
import { CREW, runCrew } from "./index.mjs";

// No model is involved, but keep the convention: keyless even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

let run;
before(async () => {
  run = await runCrew();
});

test("boot 1: members are real processes, and rebalance moves the excess with one receipt per move", () => {
  const { one } = run;
  assert.deepEqual(one.pinned.map((item) => item.workItemId), ["release-crew-work-1", "release-crew-work-2", "release-crew-work-3"]);
  assert.equal(new Set(one.pinned.map((item) => item.assigneeId)).size, 1, "all three were pinned on one member");
  assert.match(one.pinned[0].assigneeId, /^agent_process_/);

  // assign() accepted 3 items on a capacity-1 member; rebalance() then spread them.
  assert.deepEqual(one.loadBefore, { researcher: 0, implementer: 3, critic: 0 });
  assert.deepEqual(one.moves, [
    { workItem: "release-crew-work-1", from: "implementer", to: "researcher" },
    { workItem: "release-crew-work-2", from: "implementer", to: "critic" }
  ]);
  assert.deepEqual(one.loadAfter, { researcher: 1, implementer: 1, critic: 1 });
  for (const receipt of one.receipts) {
    assert.equal(receipt.protocol, "omega-handoff-receipt/v0");
    assert.equal(receipt.reason, "rebalance reassignment");
  }
});

test("boot 1: complete() refuses to skip a state, and completion carries the evidence refs", () => {
  const { one } = run;
  assert.deepEqual(one.illegal, {
    name: "SocietySchedulerError",
    code: "ILLEGAL_ASSIGNMENT_TRANSITION",
    message: "SocietyScheduler: illegal assignment transition assigned -> completed for release-crew-work-1."
  });
  const completion = run.ledgerOnDisk.find((event) => event.scheduleAction === "complete");
  assert.equal(completion.payload.workItemId, "release-crew-work-1");
  assert.equal(completion.commitment.protocol, "omega-commitment-receipt/v0");
  assert.deepEqual(completion.payload.evidenceRefs, ["sha256:9f2c", "ci:run/4812"]);
  assert.equal(completion.payload.fulfilled, true);
  assert.equal(completion.commitment.workItem, "release-crew-work-1");
  // The start move is its own ledger event, before the completion.
  const start = run.ledgerOnDisk.find((event) => event.scheduleAction === "start");
  assert.ok(start.seq < completion.seq);
});

test("boot 1: a past-due commitment is breached and recorded as dissent", () => {
  const { one } = run;
  assert.equal(one.hotfix.workItemId, "release-crew-work-4");
  assert.equal(one.breaches.length, 1);
  assert.equal(one.breaches[0].receipt.workItem, "release-crew-work-4");
  assert.equal(one.breaches[0].status, "breached");
  const dissent = run.ledgerOnDisk.find((event) => event.kind === "dissent" && event.payload?.breach === true);
  assert.match(dissent.summary, /release-crew-work-4 BREACHED \(due 2026-09-24T12:00:00\.000Z, as of 2026-09-24T13:00:00\.000Z\)/);
});

test("boot 2: the roster reattaches (no duplicates), open work survives, and work ids continue", () => {
  const { one, two } = run;
  // Same three members with the same process ids as boot 1 (F-061: no duplicate roster).
  assert.deepEqual(two.roster.map((member) => [member.role, member.capacity, member.status]), [
    ["researcher", 2, "active"],
    ["implementer", 1, "active"],
    ["critic", 4, "active"]
  ]);
  const boot1Ids = one.receipts.flatMap((receipt) => [receipt.from.id, receipt.to.id]);
  for (const id of boot1Ids) assert.ok(two.roster.some((member) => member.process.id === id), `boot-1 process ${id} reattached`);
  // Three items were left open in boot 1; they are still open.
  assert.deepEqual([...two.openWork].sort(), ["release-crew-work-2", "release-crew-work-3", "release-crew-work-4"]);
  // F-060: the next generated id continues past the rehydrated ones instead of restarting at -work-1.
  assert.equal(two.next.workItemId, "release-crew-work-5");
  // The ledger kept boot 1's history and kept growing.
  assert.equal(two.ledgerBeforeDescale, one.ledgerLength + 1);
});

test("boot 2: descale reassigns open work, then refuses when no member is left to take it", () => {
  const { two } = run;
  assert.deepEqual(two.removed.map((removal) => [removal.role, removal.disposition, removal.reassigned.map((r) => r.workItem)]), [
    ["implementer", "reassigned", ["release-crew-work-3"]],
    ["researcher", "reassigned", ["release-crew-work-4", "release-crew-work-5"]]
  ]);
  assert.deepEqual(two.survivor, ["critic"]);
  // Reassignment goes only to members with room: the critic (capacity 4) now holds four open items.
  assert.deepEqual(two.loadAfterDescale, { critic: 4 });
  assert.equal(two.refused.code, "DESCALE_REFUSED");
  assert.match(two.refused.message, /has 4 open assignment\(s\) and no reassignment target would remain\. Nothing was removed\. Pass force:true to drop the work\./);
});

test("the ledger is append-only on disk: monotonic seq, one protocol, same length as the live ledger", () => {
  const { two, ledgerOnDisk } = run;
  assert.equal(ledgerOnDisk.length, two.ledger.length);
  assert.ok(ledgerOnDisk.every((event) => event.protocol === "omega-society-event/v0" && event.societyId === CREW.name));
  assert.ok(ledgerOnDisk.every((event, index) => index === 0 || event.seq > ledgerOnDisk[index - 1].seq));
  // Boot 1 spawned and admitted three members; boot 2 reattached them and admitted nobody new.
  assert.equal(ledgerOnDisk.filter((event) => event.scheduleAction === "admit").length, 3);
  assert.equal(ledgerOnDisk.filter((event) => event.scheduleAction === "scale_down").length, 2);
  // The snapshot next to the ledger is what the next boot rehydrates from: one member left.
  assert.deepEqual(run.snapshot.members.map((member) => member.role), ["critic"]);
});

test("defineSociety validates its input, and a stopped harness refuses every call", async () => {
  const harness = await defineHarness({ name: "validation", rootDir: tempDir("omega-cookbook-51-v-"), sandbox: "local" }).start();
  assert.throws(() => harness.defineSociety({ name: "", members: [{ name: "a" }] }), { name: "HarnessSdkError", code: "invalid_member" });
  assert.throws(() => harness.defineSociety({ name: "empty", members: [] }), { code: "invalid_member" });
  const crew = harness.defineSociety(CREW);
  assert.throws(() => crew.assign({ description: "   " }), { code: "invalid_member" });
  await harness.stop();
  assert.throws(() => crew.roster(), { name: "HarnessSdkError", code: "stopped" });
});

test("node examples/cookbook/51-governed-crew-roster/index.mjs prints both boots", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /^ {2}handoff release-crew-work-1: implementer -> researcher$/m);
  assert.match(child.stdout, /^ {2}complete before start: ILLEGAL_ASSIGNMENT_TRANSITION$/m);
  assert.match(child.stdout, /^ {2}next work id: release-crew-work-5$/m);
  assert.match(child.stdout, /^ {2}descale\(1\) with no one left to take the work: DESCALE_REFUSED$/m);
  assert.match(child.stdout, /^ {2}ledger: 21 events \(21 lines on disk\)$/m);
});
