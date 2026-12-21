// A flat team of N all-work seats (SocietyConfig.seats), through createHarnessAgent and runSocietyTask:
//   - seats N gives the team a roster of N seats, harness:member-01 to harness:member-NN, each able to do every kind of
//     work (societySeatRoster), handed to core as the team's candidates;
//   - at width K with K seats, K given parts run on K distinct seated members, one part each, and forming the team makes
//     no model call (one all-work role per seat, seat i in role i, by core's capability scorer);
//   - a given part's owner resolves against the seat ids, and the named seat runs it, beyond the third seat too;
//   - a seats value that is not a whole number from 1 to 20 fails the task with a RangeError before the society plans or
//     calls a model, and seats together with a passed roster (candidates or members) fails with a TypeError;
//   - without seats the roster is the default three, as before.
// Core's real society engine, the real file tools and real sandboxes run; only the model is scripted. Every folder is under
// a temporary root of this test's own, removed after each test. Every name is made up.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import type { AgentTaskResult } from "./contract.js";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile, societyProfile, type HarnessProfile, type SocietyConfig } from "./profiles.js";
import { DEFAULT_SOCIETY_CANDIDATES, runSocietyTask, societySeatId, societySeatRoster } from "./society.js";

const SOCIETY_PLANNER = "You are the planner for a society of agents";
const SEAT_CAPABILITIES = "Reads the task, writes files, runs commands and checks its own work. Every member can do every kind of work; a member's role is a point of view, not a limit.";
const seatIds = (n: number) => Array.from({ length: n }, (_, index) => `harness:member-${String(index + 1).padStart(2, "0")}`);
const partsOf = (n: number) => Array.from({ length: n }, (_, index) => ({ goal: `Write notes/note_${index + 1}.txt with note ${index + 1}` }));
const partIds = (n: number) => Array.from({ length: n }, (_, index) => `part-${index + 1}`);

const textOf = (message: ModelRequest["messages"][number]): string =>
  typeof message.content === "string" ? message.content : JSON.stringify(message.content);

/**
 * The scripted model of a team. Asked to plan, it plans two parts of its own; asked to score candidates for a role (core's
 * model bidder), it gives every listed candidate the same fit; the society's other own calls (no tools) get "ok"; every
 * member run answers at once with no tool call, after a short wait so that members at the same time overlap. `seen`
 * counts every call, the planner's, the bidder's, the other calls with no tools, and the member runs' (`toolCalls`).
 */
function teamModel() {
  const plan = JSON.stringify({ mode: "society", rationale: "two parts of the planner's own",
    subtasks: ["planned-1", "planned-2"].map((id) => ({ id, objective: `Do ${id} of the work`, role: "implement", dependsOn: [], successCriterion: `${id} done` })) });
  const seen = { calls: 0, plannerCalls: 0, bidCalls: 0, plainCalls: 0, toolCalls: 0 };
  const provider = functionModel({
    id: "society-seats",
    respond: async (request: ModelRequest) => {
      seen.calls += 1;
      const text = request.messages.map(textOf).join("\n");
      if (text.includes(SOCIETY_PLANNER)) {
        seen.plannerCalls += 1;
        return plan;
      }
      if (text.includes('{"scores":[')) {
        seen.bidCalls += 1;
        const ids = [...text.matchAll(/^- id=(\S+) \|/gmu)].map((match) => match[1]);
        return JSON.stringify({ scores: ids.map((id) => ({ id, fitScore: 80, rationale: "any seat can do it" })) });
      }
      if ((request.tools ?? []).length === 0) {
        seen.plainCalls += 1;
        return "ok";
      }
      seen.toolCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 50));
      return "The part is written.";
    }
  });
  return { provider, seen };
}

/** A society profile whose components make no model calls of their own (the lean set). */
const teamProfile = (society: SocietyConfig): HarnessProfile =>
  societyProfile({ organs: leanProfile().organs, webSearch: false, society });

const roots: string[] = [];
function scratch(): { root: string; workdir: string } {
  const root = mkdtempSync(join(tmpdir(), "harness-society-seats-"));
  roots.push(root);
  const workdir = join(root, "given");
  mkdirSync(workdir);
  return { root, workdir };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Where core took the team's roles from (`SocietyRunResult.formation.source`): "fixed", "goal" or "caller". */
const formationSource = (result: AgentTaskResult): unknown =>
  (result.transcriptRef as { readonly society?: { readonly formation?: { readonly source?: unknown } } } | undefined)?.society?.formation?.source;

const partRuns = (result: AgentTaskResult, n: number) =>
  (result.societyMemberRuns ?? []).filter((row) => partIds(n).includes(row.subtaskId));

async function runTeam(society: SocietyConfig) {
  const { root, workdir } = scratch();
  const model = teamModel();
  const outcome = await createHarnessAgent({ profile: teamProfile(society), provider: model.provider, workdirRoot: root, sandboxKind: "local" })
    .runTask({ taskId: "seats", goal: "Write the notes", workdir })
    .then((result) => ({ result }), (error: unknown) => ({ error }));
  return { ...outcome, model };
}

describe("societySeatRoster", () => {
  it("gives N seats, harness:member-01 to -NN, each able to do every kind of work", () => {
    expect(societySeatRoster(3)).toStrictEqual([
      { id: "harness:member-01", name: "Member 1", capabilities: SEAT_CAPABILITIES },
      { id: "harness:member-02", name: "Member 2", capabilities: SEAT_CAPABILITIES },
      { id: "harness:member-03", name: "Member 3", capabilities: SEAT_CAPABILITIES }
    ]);
    expect(societySeatRoster(20).map((seat) => seat.id)).toStrictEqual(seatIds(20));
    expect(societySeatRoster(1).map((seat) => seat.id)).toStrictEqual(["harness:member-01"]);
  });

  it.each([0, 21, 2.5, -1, Number.NaN, Number.POSITIVE_INFINITY])("refuses %s with a RangeError", (n) => {
    expect(() => societySeatRoster(n)).toThrow(RangeError);
  });
});

describe("societySeatId", () => {
  it("is harness:member- and the seat's number from 1, two digits", () => {
    expect([1, 2, 9, 10, 20].map(societySeatId)).toStrictEqual(
      ["harness:member-01", "harness:member-02", "harness:member-09", "harness:member-10", "harness:member-20"]);
    expect(societySeatRoster(12).map((seat) => seat.id)).toStrictEqual(Array.from({ length: 12 }, (_, index) => societySeatId(index + 1)));
  });

  it.each([0, 21, 1.5, -1, Number.NaN])("refuses %s with a RangeError", (i) => {
    expect(() => societySeatId(i)).toThrow(RangeError);
  });
});

describe("createHarnessAgent: SocietyConfig.seats gives a flat team N all-work seats", () => {
  it("seats N are the team's members: an owner outside them is refused, naming exactly the N seat ids", async () => {
    const { error, model } = await runTeam({ seats: 5, maxConcurrentSubtasks: 5, parts: [{ goal: "Write a.md", owner: "harness:critic" }] });
    expect(error).toBeInstanceOf(RangeError);
    expect((error as Error).message)
      .toBe(`Part 1 of parts names the owner harness:critic, who is not a member of the team (${seatIds(5).join(", ")}).`);
    expect(model.seen.calls).toBe(0);
  });

  it("at width K with K seats, K given parts run on K distinct seated members, one part each", async () => {
    const { result, model } = await runTeam({ seats: 5, maxConcurrentSubtasks: 5, parts: partsOf(5) });
    expect(result?.status).toBe("completed");
    expect(model.seen.plannerCalls).toBe(0);
    const runs = partRuns(result!, 5);
    expect(runs.map((row) => row.subtaskId).sort()).toStrictEqual(partIds(5).sort());
    for (const row of runs) expect(seatIds(5)).toContain(row.memberId);
    expect(new Set(runs.map((row) => row.memberId)).size).toBe(5);
    expect(result?.societyWidth).toStrictEqual({ asked: 5, ran: 5 });
    expect(formationSource(result!)).toBe("caller");
  }, 180_000);

  it("forming a team of seats makes no model call: only the K member runs call the model, and maxModelCalls K is enough", async () => {
    const { result, model } = await runTeam({ seats: 5, maxConcurrentSubtasks: 5, maxModelCalls: 5, parts: partsOf(5) });
    expect(result?.status).toBe("completed");
    expect({ bids: model.seen.bidCalls, plain: model.seen.plainCalls, planner: model.seen.plannerCalls, members: model.seen.toolCalls, all: model.seen.calls })
      .toStrictEqual({ bids: 0, plain: 0, planner: 0, members: 5, all: 5 });
    expect(new Set(partRuns(result!, 5).map((row) => row.memberId)).size).toBe(5);
  }, 180_000);

  it("an owner on a seat beyond the third runs that part", async () => {
    const parts = [{ goal: "Write notes/a.txt", owner: "harness:member-05" }, { goal: "Write notes/b.txt", owner: "harness:member-04" },
      { goal: "Write notes/c.txt" }, { goal: "Write notes/d.txt" }, { goal: "Write notes/e.txt" }];
    const { result } = await runTeam({ seats: 5, maxConcurrentSubtasks: 5, parts });
    expect(result?.status).toBe("completed");
    const owners = Object.fromEntries(partRuns(result!, 5).map((row) => [row.subtaskId, row.memberId]));
    expect({ first: owners["part-1"], second: owners["part-2"] }).toStrictEqual({ first: "harness:member-05", second: "harness:member-04" });
    expect(new Set(Object.values(owners)).size).toBe(5);
  }, 180_000);

  it("an owner naming a seat outside N is refused before the society plans, not dropped", async () => {
    const { error, model } = await runTeam({ seats: 5, maxConcurrentSubtasks: 5, parts: [{ goal: "Write a.md", owner: "harness:member-06" }] });
    expect(error).toBeInstanceOf(RangeError);
    expect((error as Error).message)
      .toBe(`Part 1 of parts names the owner harness:member-06, who is not a member of the team (${seatIds(5).join(", ")}).`);
    expect(model.seen.calls).toBe(0);
  });

  it("a given part's owner names a seat, and that seat runs the part", async () => {
    const parts = [{ goal: "Write notes/a.txt", owner: "harness:member-03" }, { goal: "Write notes/b.txt", owner: "harness:member-01" },
      { goal: "Write notes/c.txt", owner: "harness:member-02" }];
    const { result, model } = await runTeam({ seats: 3, maxConcurrentSubtasks: 3, parts });
    expect(result?.status).toBe("completed");
    expect(model.seen.plannerCalls).toBe(0);
    expect(Object.fromEntries(partRuns(result!, 3).map((row) => [row.subtaskId, row.memberId])))
      .toStrictEqual({ "part-1": "harness:member-03", "part-2": "harness:member-01", "part-3": "harness:member-02" });
  }, 180_000);

  it.each([0, 21, 2.5, -3, "3", null, Number.NaN])("seats %s fails the task with a RangeError before the society plans", async (seats) => {
    const { error, model } = await runTeam({ seats, maxConcurrentSubtasks: 3, parts: partsOf(3) } as unknown as SocietyConfig);
    expect(error).toBeInstanceOf(RangeError);
    expect((error as Error).message).toMatch(/^seats must be a whole number from 1 to 20, got /u);
    expect(model.seen.calls).toBe(0);
  });

  it("without seats the roster is the default three, as before", async () => {
    const refused = await runTeam({ maxConcurrentSubtasks: 3, parts: [{ goal: "Write a.md", owner: "harness:member-01" }] });
    expect((refused.error as Error).message).toBe(
      `Part 1 of parts names the owner harness:member-01, who is not a member of the team (${DEFAULT_SOCIETY_CANDIDATES.map((c) => c.id).join(", ")}).`);
    const { result } = await runTeam({ maxConcurrentSubtasks: 2, parts: [{ goal: "Write notes/a.txt", owner: "harness:critic" }, { goal: "Write notes/b.txt" }] });
    expect(result?.status).toBe("completed");
    expect(partRuns(result!, 2).find((row) => row.subtaskId === "part-1")?.memberId).toBe("harness:critic");
    expect(formationSource(result!)).toBe("fixed");
  }, 180_000);
});

describe("runSocietyTask: seats and a passed roster", () => {
  const runner = async () => { throw new Error("no member runs"); };
  it.each([
    ["candidates", { candidates: societySeatRoster(2) }],
    ["members", { members: DEFAULT_SOCIETY_CANDIDATES }]
  ] as const)("seats with %s fails with a TypeError before the society plans", async (_label, roster) => {
    const { workdir } = scratch();
    const model = teamModel();
    const error = await runSocietyTask({ taskId: "both", goal: "Write the notes", workdir },
      { provider: model.provider, runner, config: { seats: 2, maxConcurrentSubtasks: 2 }, ...roster })
      .then(() => undefined, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe("Use seats or a roster (candidates or members), not both.");
    expect(model.seen.calls).toBe(0);
  });
});
