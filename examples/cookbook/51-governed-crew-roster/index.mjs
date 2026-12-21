/**
 * Cookbook 51: a governed release crew. A declared roster of three members, driven by your code.
 *
 * `harness.defineSociety` spawns one agent process per member and admits it to a scheduler. You
 * assign the work; the scheduler keeps an append-only audit ledger of every move. This recipe runs
 * a crew across two boots of the same durable `rootDir`:
 *
 *   boot 1  the lead overloads the implementer, `rebalance()` moves the excess with handoff
 *           receipts, the researcher completes its item with evidence, and an item with a due
 *           time is breached. Then the harness stops with work still open.
 *   boot 2  the same code defines the crew again. It reattaches the three recorded members, the
 *           ledger and the open work survive, new work ids continue where boot 1 stopped, and
 *           `descale()` removes members only while their open work has somewhere to go.
 *
 * No model is involved: a roster is coordination state, not an agent loop. Nothing here runs a
 * member; your code (or an agent you build) does the work and reports it.
 *
 *     node examples/cookbook/51-governed-crew-roster/index.mjs
 */
import { readFileSync } from "node:fs";
import { defineHarness, societyFiles } from "@future-agi/omega-core";
import { isMain, readJsonLines, tempDir } from "../_shared/fixtures.mjs";

// 1. The crew. `capacity` is how many open assignments a member may hold (default 1); `assign` refuses
//    a full member unless told to over-subscribe. The member `name` becomes the roster `role`.
export const CREW = {
  name: "release-crew",
  members: [
    { name: "researcher", duty: "gather evidence for each fix", capacity: 2 },
    { name: "implementer", duty: "make the change" },
    { name: "critic", duty: "try to break it", capacity: 4 }
  ]
};

export async function openCrew(rootDir) {
  const harness = await defineHarness({ name: "release-desk", rootDir, sandbox: "local" }).start();
  const crew = harness.defineSociety(CREW);
  // The scheduler behind the handle: it has the lifecycle moves the handle does not expose.
  const scheduler = harness.os.society(CREW.name);
  return { harness, crew, scheduler };
}

const OPEN = new Set(["assigned", "accepted", "in_progress"]);

/** Open assignments per role, e.g. { researcher: 1, implementer: 1, critic: 1 }. */
export function loadByRole(crew, scheduler) {
  const roster = crew.roster();
  return Object.fromEntries(
    roster.map((member) => [
      member.role,
      scheduler.listAssignments().filter((a) => a.memberId === member.process.id && OPEN.has(a.status)).length
    ])
  );
}

// 2. Boot 1: assign, rebalance, move work through its lifecycle, breach a due time.
export async function bootOne(rootDir) {
  const { harness, crew, scheduler } = await openCrew(rootDir);
  const roleOf = (processId) => crew.roster().find((member) => member.process.id === processId)?.role;
  const implementer = crew.roster().find((member) => member.role === "implementer").process.id;

  // The lead explicitly over-subscribes the implementer to demonstrate rebalancing.
  const pinned = ["fix login timeout", "fix CSV export", "fix flaky upload test"].map((description) =>
    crew.assign({ description }, { memberId: implementer, withinCapacity: false })
  );
  const loadBefore = loadByRole(crew, scheduler);

  // rebalance() moves one assignment at a time off the most over-capacity member, onto the
  // least-loaded member that is still under its own capacity, and returns one receipt per move.
  const receipts = crew.rebalance();
  const moves = receipts.map((receipt) => ({ workItem: receipt.workItem, from: roleOf(receipt.from.id), to: roleOf(receipt.to.id) }));
  const loadAfter = loadByRole(crew, scheduler);

  // complete() only performs in_progress -> completed. Straight after assign it throws.
  const researcherItem = moves.find((move) => move.to === "researcher").workItem;
  let illegal;
  try {
    crew.complete(researcherItem);
  } catch (error) {
    illegal = { name: error.name, code: error.code, message: error.message };
  }
  scheduler.startAssignment(researcherItem);
  crew.complete(researcherItem, { evidenceRefs: ["sha256:9f2c", "ci:run/4812"] });

  // A due time becomes a commitment deadline. detectBreaches() records a `dissent` event for each
  // open commitment that is past due as of `asOf`.
  const hotfix = crew.assign({ description: "ship the hotfix build" }, { dueBy: "2026-09-24T12:00:00.000Z" });
  const breaches = scheduler.detectBreaches({ asOf: "2026-09-24T13:00:00.000Z" });

  const ledgerLength = crew.ledger().length;
  await harness.stop();
  return { pinned, loadBefore, receipts, moves, loadAfter, illegal, researcherItem, hotfix, breaches, ledgerLength };
}

// 3. Boot 2: the same definition, the same rootDir. The roster, open work and ledger come back.
export async function bootTwo(rootDir) {
  const { harness, crew, scheduler } = await openCrew(rootDir);
  const roster = crew.roster();
  const openWork = scheduler.listAssignments().filter((a) => OPEN.has(a.status)).map((a) => a.workItem.id);
  const next = crew.assign({ description: "write the release notes" });
  const ledgerBeforeDescale = crew.ledger().length;

  // descale(n) removes paused members first, then the least-loaded; a removed member's open work is
  // reassigned, with a handoff receipt, to members with room. When the work has nowhere to go, it refuses.
  const roleOf = new Map(roster.map((member) => [member.process.id, member.role]));
  const removed = crew.descale(2).map((removal) => ({ ...removal, role: roleOf.get(removal.processId) }));
  const survivor = crew.roster().map((member) => member.role);
  const loadAfterDescale = loadByRole(crew, scheduler);
  let refused;
  try {
    crew.descale(1);
  } catch (error) {
    refused = { name: error.name, code: error.code, message: error.message };
  }
  const ledger = crew.ledger();
  await harness.stop();
  return { roster, openWork, next, ledgerBeforeDescale, removed, survivor, loadAfterDescale, refused, ledger };
}

// 4. Both boots, plus what they left on disk: the ledger is a JSONL file under rootDir.
export async function runCrew({ rootDir = tempDir("omega-cookbook-51-") } = {}) {
  const one = await bootOne(rootDir);
  const two = await bootTwo(rootDir);
  const { ledgerPath: ledgerFile, snapshotPath } = societyFiles(rootDir, CREW.name);
  return { rootDir, one, two, ledgerFile, ledgerOnDisk: readJsonLines(ledgerFile), snapshot: JSON.parse(readFileSync(snapshotPath, "utf8")) };
}

if (isMain(import.meta.url)) {
  const { one, two, ledgerOnDisk } = await runCrew();
  console.log("boot 1");
  console.log("  load before rebalance:", JSON.stringify(one.loadBefore));
  for (const move of one.moves) console.log(`  handoff ${move.workItem}: ${move.from} -> ${move.to}`);
  console.log("  load after rebalance: ", JSON.stringify(one.loadAfter));
  console.log(`  complete before start: ${one.illegal.code}`);
  console.log(`  completed ${one.researcherItem} with evidence`);
  console.log(`  breached: ${one.breaches.map((breach) => `${breach.receipt.workItem} (due ${breach.receipt.dueBy})`).join(", ")}`);
  console.log(`  ledger: ${one.ledgerLength} events`);
  console.log("boot 2");
  console.log("  roster:", two.roster.map((member) => `${member.role}(cap ${member.capacity})`).join(", "));
  console.log("  open work carried over:", two.openWork.join(", "));
  console.log("  next work id:", two.next.workItemId);
  for (const removal of two.removed) {
    console.log(`  descale removed ${removal.role}: ${removal.disposition} ${removal.reassigned.map((receipt) => receipt.workItem).join(", ")}`);
  }
  console.log("  roster after descale(2):", two.survivor.join(", "));
  console.log(`  descale(1) with no one left to take the work: ${two.refused.code}`);
  console.log(`  ledger: ${two.ledger.length} events (${ledgerOnDisk.length} lines on disk)`);
}
