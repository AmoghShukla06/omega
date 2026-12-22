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
        steers.push(...(input.context.takeSteers?.(2) ?? []));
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
  /** The member as the Society screen's board has it now. */
  const member = (id: string): SocietyBoardMember | undefined => {
    const board = new SocietyBoardModel({ watchdogClock: "events" });
    for (const frame of frames) {
      if (frame.type !== "event") continue;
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
  const controls = (): unknown[] =>
    frames.flatMap((frame) =>
      frame.type === "event" && frame.kind === "agent.control" ? [frame.metadata?.action] : [],
    );
  return { client, runId, member, controls };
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
