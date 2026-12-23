// Studio's society controls end to end in one process: the real client, the real server route, the real registry and
// core's real society tree. The ids come from the frames the run sent, folded by the board model the Society screen
// uses, so a button that sends the wrong id fails here. Members are scripted and gated (deterministic).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockDecompositionProvider, type RunSocietyTreeOptions } from "@omega/core";
import {
  SOCIETY_BOARD_EVENT_PROTOCOL,
  SocietyBoardModel,
  STUDIO_SOCIETY_ENTRY_KIND,
  StudioClient,
  defineStudioEntry,
  studioSocietyFrameOfFrame,
  type SocietyBoardMember,
  type StudioModeFrame,
  type StudioSocietyEntryDefinition,
  type StudioSocietyFrame,
} from "@omega/studio-protocol";
import { listReceipts } from "@omega/studio-protocol/client";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { societyEntryKind } from "./kind.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const CANDIDATES = [
  { id: "researcher", name: "Researcher", capabilities: "research inspect" },
  { id: "implementer", name: "Implementer", capabilities: "implement" },
  { id: "critic", name: "Critic", capabilities: "review" },
];
const part = (id: string, role: string, dependsOn: string[]) => ({
  id,
  objective: `Do the ${id} part`,
  role,
  dependsOn,
  successCriterion: `The ${id} part is done`,
});

/** Members that start when the society gives them a task and end when the test lets them (`finish`), steers taken then. */
function gatedMembers() {
  const started: string[] = [];
  const ended: string[] = [];
  const steers: string[] = [];
  const open = new Set<string>();
  const wake = new Map<string, () => void>();
  const options = (society: string, secondRole: string): RunSocietyTreeOptions => ({
    maxWallClockMs: 60_000,
    runtimeOptions: {
      roleSource: "fixed",
      decompositionProvider: createMockDecompositionProvider([
        part("first", "researcher", []),
        part("second", secondRole, ["first"]),
      ]),
      workerExecutor: async (input) => {
        const key = `${society}/${input.subtaskId}`;
        started.push(key);
        await new Promise<void>((resolve, reject) => {
          if (open.has(key)) {
            resolve();
            return;
          }
          wake.set(key, resolve);
          input.signal?.addEventListener(
            "abort",
            () => reject(Object.assign(new Error("stopped"), { name: "AbortError" })),
            { once: true },
          );
        });
        steers.push(...(input.context.takeSteers?.(2) ?? []).map((note) => `${key}: ${note}`));
        ended.push(key);
        return `${key} done`;
      },
    },
  });
  const finish = (key: string): void => {
    open.add(key);
    wake.get(key)?.();
  };
  return { started, ended, steers, options, finish };
}

async function startRun(run: StudioSocietyEntryDefinition["run"]) {
  const definition = defineStudioEntry({ kind: STUDIO_SOCIETY_ENTRY_KIND, name: "Gated", run });
  const body = societyEntryKind.load(definition, {
    module: { gated: definition },
    where: "./entries/gated.ts#gated",
  });
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-society-control-"));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({
    devStore,
    project: {
      name: "society-control",
      root: dir,
      source: "manifest",
      secretValues: [],
      entries: [
        {
          id: "gated",
          kind: "society",
          label: "Gated",
          source: { module: "./entries/gated.ts", export: "gated" },
          body,
        },
      ],
    },
  });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  cleanups.push(async () => {
    await server.close();
    devStore.close();
    await rm(dir, { recursive: true, force: true });
  });
  const { id: runId } = await client.run({ entry: "gated", input: {} }, { background: true });
  const frames: StudioSocietyFrame[] = [];
  void client
    .streamRunModes(runId, ["custom"], {
      lastEventId: "0",
      onFrame: (frame) => {
        const parsed =
          frame.event === "custom"
            ? studioSocietyFrameOfFrame(JSON.parse(frame.data) as StudioModeFrame)
            : undefined;
        if (parsed !== undefined) frames.push(parsed);
      },
    })
    .done.catch(() => undefined);
  /** The member as the Society screen's board has it now: of the one society, or of the one a caller names. */
  const member = (id: string, society?: string): SocietyBoardMember | undefined => {
    const board = new SocietyBoardModel({ watchdogClock: "events" });
    for (const frame of frames) {
      if (frame.type !== "event" || (society !== undefined && frame.society !== society)) continue;
      board.apply({
        protocol: SOCIETY_BOARD_EVENT_PROTOCOL,
        runId: frame.runId,
        sequence: frame.sequence,
        timestamp: frame.timestamp,
        kind: frame.kind,
        nodeId: frame.nodeId,
        metadata: frame.metadata,
      });
    }
    return board.members.get(id);
  };
  const controls = (society?: string): unknown[] =>
    frames.flatMap((frame) =>
      frame.type === "event" &&
      frame.kind === "agent.control" &&
      (society === undefined || frame.society === society)
        ? [frame.metadata?.action]
        : [],
    );
  /** The society whose root goal is `goal`, as its frames name it. */
  const societyOf = (goal: string): string | undefined =>
    frames.find((frame) => frame.type === "start" && frame.goal === goal)?.society;
  return { client, runId, member, controls, societyOf };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
const WAIT = { timeout: 10_000, interval: 10 };

describe("Studio society controls through the real route", () => {
  it("pauses, resumes, steers and stops a member by its board task id, and never by its member id", async () => {
    const members = gatedMembers();
    // One member holds both parts, so a pause taken during the first keeps the second waiting.
    const { client, runId, member, controls } = await startRun((_input, { runSociety }) =>
      runSociety(
        {
          goal: "Do both parts",
          successCriteria: ["done"],
          budget: { steps: 3, depthRemaining: 0 },
          authorityScope: ["inspect"],
        },
        CANDIDATES,
        { societyId: "one" },
        members.options("one", "researcher"),
      ),
    );
    await vi.waitFor(() => expect(member("researcher")?.taskId).toEqual(expect.any(String)), WAIT);
    const taskId = member("researcher")!.taskId!;
    expect(taskId).not.toBe("researcher");
    for (const action of ["pause", "resume", "stop", "steer"] as const) {
      expect(
        await client.societyMemberControl(runId, "researcher", {
          action,
          ...(action === "steer" ? { note: "look here" } : {}),
        }),
      ).toMatchObject({ status: "not_running" });
    }

    expect(
      await client.societyMemberControl(runId, taskId, {
        action: "steer",
        note: "Read the tests first.",
      }),
    ).toMatchObject({ status: "queued" });
    expect(
      await client.societyMemberControl(runId, taskId, { action: "pause", note: "wait" }),
    ).toMatchObject({ status: "delivered" });
    await vi.waitFor(() => expect(member("researcher")?.status).toBe("paused"), WAIT);
    members.finish("one/first");
    await vi.waitFor(() => expect(members.ended).toEqual(["one/first"]), WAIT);
    expect(members.steers.join("\n")).toContain("Read the tests first.");
    await settle();
    expect(members.started).toEqual(["one/first"]);

    expect(await client.societyMemberControl(runId, taskId, { action: "resume" })).toMatchObject({
      status: "delivered",
    });
    await vi.waitFor(() => expect(members.started).toEqual(["one/first", "one/second"]), WAIT);
    await vi.waitFor(() => expect(member("researcher")!.taskId).not.toBe(taskId), WAIT);

    expect(
      await client.societyMemberControl(runId, member("researcher")!.taskId!, {
        action: "stop",
        note: "enough",
      }),
    ).toMatchObject({ status: "delivered" });
    await vi.waitFor(
      async () => expect((await client.getRun(runId)).status).not.toBe("running"),
      WAIT,
    );
    expect(members.ended).toEqual(["one/first"]);
    expect(controls()).toEqual(
      expect.arrayContaining(["paused", "steered", "resumed", "stopping", "stopped"]),
    );
  }, 30_000);

  it("a hold covers every society of the run, those started later too, until a release", async () => {
    const members = gatedMembers();
    let startThird!: () => void;
    const third = new Promise<void>((resolve) => {
      startThird = resolve;
    });
    const { client, runId } = await startRun(async (_input, { runSociety }) => {
      const society = (name: string) =>
        runSociety(
          {
            goal: `Do ${name}`,
            successCriteria: ["done"],
            budget: { steps: 3, depthRemaining: 0 },
            authorityScope: ["inspect"],
          },
          CANDIDATES,
          { societyId: name },
          members.options(name, "implementer"),
        );
      const [first] = await Promise.all([
        society("a"),
        society("b"),
        third.then(() => society("c")),
      ]);
      return first;
    });
    await vi.waitFor(
      () => expect([...members.started].sort()).toEqual(["a/first", "b/first"]),
      WAIT,
    );
    expect(
      await client.societyControl(runId, { action: "hold", note: "review first" }),
    ).toMatchObject({ status: "delivered" });
    startThird();
    for (const name of ["a", "b", "c"])
      for (const id of ["first", "second"]) members.finish(`${name}/${id}`);
    await vi.waitFor(() => expect([...members.ended].sort()).toEqual(["a/first", "b/first"]), WAIT);
    await settle();
    expect([...members.started].sort()).toEqual(["a/first", "b/first"]);

    expect(await client.societyControl(runId, { action: "release" })).toMatchObject({
      status: "delivered",
    });
    await vi.waitFor(
      async () => expect((await client.getRun(runId)).status).toBe("succeeded"),
      WAIT,
    );
    expect([...members.ended].sort()).toEqual([
      "a/first",
      "a/second",
      "b/first",
      "b/second",
      "c/first",
      "c/second",
    ]);
  }, 30_000);

  it("a hold set while one society ends still holds the next one, and the release reaches it", async () => {
    const members = gatedMembers();
    const { client, runId } = await startRun(async (_input, { runSociety }) => {
      const charter = {
        goal: "Do it",
        successCriteria: ["done"],
        budget: { steps: 3, depthRemaining: 0 },
        authorityScope: ["inspect"],
      };
      await runSociety(
        charter,
        CANDIDATES,
        { societyId: "a" },
        { ...members.options("a", "researcher"), maxWallClockMs: 400 },
      ).catch(() => undefined);
      return runSociety(
        charter,
        CANDIDATES,
        { societyId: "b" },
        members.options("b", "researcher"),
      );
    });
    await vi.waitFor(() => expect(members.started).toEqual(["a/first"]), WAIT);
    await client.societyControl(runId, { action: "hold" });
    for (const key of ["a/first", "b/first", "b/second"]) members.finish(key);
    // Society a ends at its deadline while held; b starts under the same hold.
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(members.started).toEqual(["a/first"]);
    expect(await client.societyControl(runId, { action: "release" })).toMatchObject({
      status: "delivered",
    });
    await vi.waitFor(() => expect(members.ended).toEqual(["a/first", "b/first", "b/second"]), WAIT);
  }, 30_000);
});

describe("Studio society controls when two societies of a run declare one id", () => {
  type Side = "left" | "right";
  const other = (side: Side): Side => (side === "left" ? "right" : "left");

  /** Two societies at once with one declared id and the same candidates; each has one member with two parts to do. */
  async function startPair() {
    const members = gatedMembers();
    const run = await startRun(async (_input, { runSociety }) => {
      const [first] = await Promise.all(
        (["left", "right"] as const).map((side) =>
          runSociety(
            {
              goal: `Do ${side}`,
              successCriteria: ["done"],
              budget: { steps: 3, depthRemaining: 0 },
              authorityScope: ["inspect"],
            },
            CANDIDATES,
            { societyId: "same" },
            members.options(side, "researcher"),
          ),
        ),
      );
      return first!;
    });
    const society = (side: Side): string => run.societyOf(`Do ${side}`)!;
    const on = (side: Side) => run.member("researcher", society(side));
    await vi.waitFor(() => {
      for (const side of ["left", "right"] as const)
        expect(on(side)?.taskId).toEqual(expect.any(String));
      expect([...members.started].sort()).toEqual(["left/first", "right/first"]);
    }, WAIT);
    const taskId = on("left")!.taskId!;
    // The shared id is what these tests are about: without it they would prove nothing.
    expect(on("right")!.taskId).toBe(taskId);
    expect(society("left")).not.toBe(society("right"));
    const send = (action: "pause" | "resume" | "stop" | "steer", side?: Side) =>
      run.client.societyMemberControl(run.runId, taskId, {
        action,
        ...(action === "steer" ? { note: "Read the tests first." } : {}),
        ...(side === undefined ? {} : { society: society(side) }),
      });
    const settled = () =>
      vi.waitFor(
        async () => expect((await run.client.getRun(run.runId)).status).not.toBe("running"),
        WAIT,
      );
    const receipts = async () =>
      (await listReceipts(run.client, { runId: run.runId })).receipts.filter(
        (receipt) => receipt.action === "society.control",
      );
    const refused = (action: "pause" | "resume" | "stop" | "steer") =>
      expect(send(action)).rejects.toMatchObject({
        status: 409,
        code: "run_not_steerable",
        message: expect.stringContaining("belongs to 2 running societies"),
        details: { taskId, societies: [society("left"), society("right")] },
      });
    return { ...run, members, society, taskId, send, settled, receipts, refused };
  }
  const ALL = ["left/first", "left/second", "right/first", "right/second"];

  it.each(["pause", "resume", "stop", "steer"] as const)(
    "refuses a %s that names no society, and changes neither one",
    async (action) => {
      const { members, controls, refused, receipts, settled } = await startPair();
      await refused(action);
      expect(await receipts()).toEqual([]);
      for (const key of ALL) members.finish(key);
      await settled();
      expect([...members.ended].sort()).toEqual(ALL);
      expect(members.steers).toEqual([]);
      expect(controls()).toEqual([]);
    },
    30_000,
  );

  it.each(["left", "right"] as const)(
    "Stop stops the %s society's member only",
    async (side) => {
      const { members, controls, society, send, settled, receipts } = await startPair();
      expect(await send("stop", side)).toMatchObject({ status: "delivered" });
      for (const key of ALL) if (key !== `${side}/first`) members.finish(key);
      await vi.waitFor(() => expect(members.ended).toContain(`${other(side)}/second`), WAIT);
      await settled();
      expect([...members.ended].sort()).toEqual([`${other(side)}/first`, `${other(side)}/second`]);
      expect(controls(society(side))).toEqual(expect.arrayContaining(["stopping", "stopped"]));
      expect(controls(society(other(side)))).toEqual([]);
      expect((await receipts()).map((receipt) => receipt.detail.society)).toEqual([society(side)]);
    },
    30_000,
  );

  it.each(["left", "right"] as const)(
    "Steer reaches the %s society's member only",
    async (side) => {
      const { members, send, settled } = await startPair();
      expect(await send("steer", side)).toMatchObject({ status: "queued" });
      for (const key of ALL) members.finish(key);
      await settled();
      expect(members.steers).toHaveLength(1);
      expect(members.steers[0]).toMatch(new RegExp(`^${side}/first: .*Read the tests first`, "su"));
    },
    30_000,
  );

  it.each(["left", "right"] as const)(
    "Pause and Resume act on the %s society's member only",
    async (side) => {
      const { members, controls, society, send, settled } = await startPair();
      expect(await send("pause", side)).toMatchObject({ status: "delivered" });
      for (const key of ALL) members.finish(key);
      const going = `${other(side)}/second`;
      await vi.waitFor(() => expect(members.ended).toContain(going), WAIT);
      await settle();
      expect(members.started).not.toContain(`${side}/second`);
      expect(controls(society(other(side)))).toEqual([]);
      expect(await send("resume", side)).toMatchObject({ status: "delivered" });
      await settled();
      expect([...members.ended].sort()).toEqual(ALL);
    },
    30_000,
  );

  it("Resume releases one of two paused members, and one that names no society releases neither", async () => {
    const { members, send, refused, settled } = await startPair();
    for (const side of ["left", "right"] as const) await send("pause", side);
    for (const key of ALL) members.finish(key);
    await vi.waitFor(() => expect(members.ended).toHaveLength(2), WAIT);
    await refused("resume");
    await settle();
    expect(members.started).toHaveLength(2);
    expect(await send("resume", "right")).toMatchObject({ status: "delivered" });
    await vi.waitFor(() => expect(members.ended).toContain("right/second"), WAIT);
    await settle();
    expect(members.started).not.toContain("left/second");
    expect(await send("resume", "left")).toMatchObject({ status: "delivered" });
    await settled();
    expect([...members.ended].sort()).toEqual(ALL);
  }, 30_000);

  it("a society that is not live is not running, and its name never falls through to the other one", async () => {
    const { client, runId, members, taskId, society, send, settled } = await startPair();
    expect(
      await client.societyMemberControl(runId, taskId, { action: "stop", society: "other" }),
    ).toMatchObject({ status: "not_running" });
    for (const id of ["first", "second"]) members.finish(`left/${id}`);
    await vi.waitFor(async () => {
      expect(await send("pause", "left")).toMatchObject({ status: "not_running" });
    }, WAIT);
    expect(society("left")).toEqual(expect.any(String));
    // Only the right society is left, so the id is its own again and needs no name.
    expect(await send("stop")).toMatchObject({ status: "delivered" });
    await settled();
    expect([...members.ended].sort()).toEqual(["left/first", "left/second"]);
  }, 30_000);
});
