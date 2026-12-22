import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SocietyTreeStreamEvent } from "@omega/core";
import { SocietyBoardModel, type SocietyBoardEvent } from "@omega/studio-protocol";
import type { ServeMountContext } from "./types.js";
import { createSwarmHub, createSwarmMount } from "./swarm.js";
import {
  createSwarmBoardStore,
  foldSwarmBoardFrame,
  type SwarmBoardFrame,
  type SwarmBoardStore,
} from "./swarm-board-stream.js";

const clock = () => Date.now();
const freshModel = () => new SocietyBoardModel({ clock, watchdogClock: "events" });

function emit(
  store: SwarmBoardStore,
  log: SocietyTreeStreamEvent[],
  kind: SocietyTreeStreamEvent["kind"],
  member: string,
  metadata: Record<string, string | number | boolean> = {},
): SocietyTreeStreamEvent {
  const event = store.createEvent({
    swarmId: "alpha",
    runId: "run-1",
    kind,
    nodeId: `squad-${Number(member.split("-")[1]) % 8}`,
    metadata: { memberId: member, ...metadata },
  });
  expect(store.append("alpha", event)).toBe(true);
  log.push(event);
  return event;
}

function fold(events: readonly SocietyTreeStreamEvent[]): SocietyBoardModel {
  const model = freshModel();
  for (const event of events) model.apply(event as SocietyBoardEvent);
  return model;
}

/** What a summary viewer must agree on with the hub; coalesced deltas may drop progress lines, never state. */
function boardState(model: SocietyBoardModel) {
  const view = model.view();
  return {
    rows: view.rows.map((row) => ({
      id: row.id,
      nodeId: row.nodeId,
      status: row.status,
      spend: row.spend,
      lastEventAt: row.lastEventAt,
    })),
    totals: view.totals,
    needsYou: view.needsYou,
  };
}

const plain = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;

afterEach(() => {
  vi.useRealTimers();
});

describe("swarm board stream", () => {
  it("keeps a summary viewer of 2,000 busy members at 20 frames a second and converges on the fresh fold", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const store = createSwarmBoardStore({ now: clock });
    const events: SocietyTreeStreamEvent[] = [];
    const members = Array.from({ length: 2_000 }, (_, index) => `member-${index}`);
    for (const member of members) emit(store, events, "agent.task.delegated", member);
    const viewer = freshModel();
    const sentAt: number[] = [];
    const frames: string[] = [];
    const subscription = store.subscribe("alpha", { kind: "summary" });
    let open = true;
    const reading = (async () => {
      while (open) {
        const frame = await subscription.next();
        if (frame === undefined) return;
        sentAt.push(Date.now());
        frames.push(frame.event);
        foldSwarmBoardFrame(viewer, plain(frame) as SwarmBoardFrame);
      }
    })();
    // Ten seconds of every member reporting once a second, spread over 50 ms ticks.
    for (let tick = 0; tick < 200; tick += 1) {
      for (let index = (tick % 20) * 100; index < (tick % 20) * 100 + 100; index += 1)
        emit(store, events, "agent.task.progress", members[index]!, {
          text: `tick ${tick}`,
          tokensDelta: 3,
          usdDelta: 0.001,
        });
      await vi.advanceTimersByTimeAsync(50);
    }
    for (const member of members)
      emit(store, events, "agent.task.completed", member, { ok: member !== "member-7" });
    await vi.advanceTimersByTimeAsync(30_000);
    open = false;
    subscription.close();
    await vi.advanceTimersByTimeAsync(2_000);
    await reading;
    store.close();

    expect(sentAt.length).toBeGreaterThan(20);
    for (let index = 20; index < sentAt.length; index += 1)
      expect(sentAt[index]! - sentAt[index - 20]!).toBeGreaterThanOrEqual(1_000);
    expect(frames).toContain("resync");
    expect(frames.filter((frame) => frame === "snapshot").length).toBeLessThanOrEqual(45);
    expect(boardState(viewer)).toEqual(boardState(fold(events)));
    expect(viewer.view().totals).toMatchObject({ done: 1_999, failed: 1, tokens: 60_000 });
  });

  it("resyncs a stalled viewer with a snapshot that folds to exactly the fresh model", async () => {
    const store = createSwarmBoardStore({ now: clock, queueSize: 16 });
    const events: SocietyTreeStreamEvent[] = [];
    emit(store, events, "agent.task.delegated", "member-0");
    const subscription = store.subscribe("alpha", { kind: "squad", id: "squad-0" });
    const viewer = freshModel();
    const opening = await subscription.next();
    expect(opening?.event).toBe("snapshot");
    foldSwarmBoardFrame(viewer, plain(opening) as SwarmBoardFrame);
    // The viewer stops reading while its squad keeps working.
    for (let step = 0; step < 40; step += 1) {
      emit(store, events, "agent.task.delegated", `member-${step * 8}`);
      emit(store, events, "agent.task.progress", `member-${step * 8}`, {
        text: `step ${step}`,
        tokensDelta: 5,
      });
    }
    const marker = await subscription.next();
    const snapshot = await subscription.next();
    expect(marker?.event).toBe("resync");
    expect(snapshot?.event).toBe("snapshot");
    expect(snapshot?.id).toBe(`run-1:${events.at(-1)!.sequence}`);
    foldSwarmBoardFrame(viewer, plain(snapshot) as SwarmBoardFrame);
    // The stream continues after the snapshot without a gap.
    const later = emit(store, events, "agent.task.completed", "member-8", { ok: true });
    const next = await subscription.next();
    expect(next?.id).toBe(`run-1:${later.sequence}`);
    foldSwarmBoardFrame(viewer, plain(next) as SwarmBoardFrame);
    subscription.close();
    store.close();
    expect(plain(viewer.snapshot())).toEqual(plain(fold(events).snapshot()));
  });

  it("scopes a member resync snapshot to the requested member", async () => {
    const store = createSwarmBoardStore();
    const events: SocietyTreeStreamEvent[] = [];
    emit(store, events, "agent.task.delegated", "member-1");
    emit(store, events, "agent.task.delegated", "member-2");

    const subscription = store.subscribe("alpha", { kind: "member", id: "member-1" }, "missing");
    expect((await subscription.next())?.event).toBe("resync");
    const snapshot = await subscription.next();
    expect(snapshot?.event).toBe("snapshot");
    const model = freshModel();
    foldSwarmBoardFrame(model, plain(snapshot) as SwarmBoardFrame);
    expect(model.view().rows.map((row) => row.id)).toEqual(["member-1"]);
    subscription.close();
    store.close();
  });

  it("resumes a member view after Last-Event-ID over SSE with no gap", async () => {
    const { hub, mount, close } = createSwarmMount({ ownerId: "server-a" });
    hub.createSwarm("alpha", "swarm-token");
    const subscription = hub.subscribeEvents("alpha", { kind: "member", id: "member-1" });
    await subscription.next();
    const mine: SocietyTreeStreamEvent[] = [];
    const progress = (member: string, text: string) => {
      const event = hub.createEvent({
        swarmId: "alpha",
        runId: "run-1",
        kind: "agent.task.progress",
        nodeId: "squad-1",
        metadata: { memberId: member, text },
      });
      hub.appendEvent("alpha", event);
      if (member === "member-1") mine.push(event);
    };
    for (let step = 0; step < 6; step += 1) {
      progress("member-1", `mine ${step}`);
      progress("member-2", `other ${step}`);
    }
    const first = await subscription.next();
    expect(first?.id).toBe(`run-1:${mine[0]!.sequence}`);
    subscription.close();

    const response = sseResponse();
    const serving = mount.handle(
      getContext(
        "/swarm/v1/swarms/alpha/events",
        "view=member:member-1",
        { authorization: "Bearer swarm-token", "last-event-id": first!.id! },
        response,
      ),
    );
    await until(() => response.frames().length >= 5);
    progress("member-1", "after reconnect");
    await until(() => response.frames().length >= 6);
    response.emit("close");
    await serving;
    expect(response.status).toBe(200);
    expect(response.frames().map((frame) => frame.id)).toEqual(
      mine.slice(1).map((event) => `run-1:${event.sequence}`),
    );
    expect(response.frames().map((frame) => frame.data)).toEqual(plain(mine.slice(1)));
    close();
  });

  it("resumes a summary viewer that coalesced deltas from a snapshot, so no spend goes missing", async () => {
    const { hub, mount, close } = createSwarmMount({ ownerId: "server-a" });
    hub.createSwarm("alpha", "swarm-token");
    const events: SocietyTreeStreamEvent[] = [];
    const progress = (member: string, tokensDelta: number) => {
      const event = hub.createEvent({
        swarmId: "alpha",
        runId: "run-1",
        kind: "agent.task.progress",
        nodeId: "squad-1",
        metadata: { memberId: member, text: `${member} +${tokensDelta}`, tokensDelta },
      });
      hub.appendEvent("alpha", event);
      events.push(event);
    };
    const viewer = freshModel();
    const subscription = hub.subscribeEvents("alpha", { kind: "summary" });
    foldSwarmBoardFrame(viewer, plain(await subscription.next()) as SwarmBoardFrame);
    progress("member-1", 7);
    progress("member-2", 1);
    progress("member-3", 1);
    progress("member-1", 5);
    // member-1's first delta now rides in its newer frame at the tail, so the first frame is member-2's.
    const first = await subscription.next();
    expect(first?.id).toBe("run-1:1");
    foldSwarmBoardFrame(viewer, plain(first) as SwarmBoardFrame);
    subscription.close();

    const response = sseResponse();
    const serving = mount.handle(
      getContext(
        "/swarm/v1/swarms/alpha/events",
        "view=summary",
        { authorization: "Bearer swarm-token", "last-event-id": first!.id! },
        response,
      ),
    );
    await until(() => response.frames().length >= 2);
    response.emit("close");
    await serving;
    expect(response.frames().map((frame) => frame.event)).toEqual(["resync", "snapshot"]);
    for (const frame of response.frames()) foldSwarmBoardFrame(viewer, frame);
    expect(plain(viewer.snapshot())).toEqual(plain(fold(events).snapshot()));
    expect(viewer.view().totals.tokens).toBe(14);
    close();
  });

  it("keeps every field and all spend when a live summary viewer coalesces deltas", async () => {
    vi.useFakeTimers({ now: 2_000_000 });
    const store = createSwarmBoardStore({ now: clock });
    const events: SocietyTreeStreamEvent[] = [];
    const subscription = store.subscribe("alpha", { kind: "summary" });
    const viewer = freshModel();
    foldSwarmBoardFrame(viewer, plain(await subscription.next()) as SwarmBoardFrame);
    const members = Array.from({ length: 60 }, (_, index) => `member-${index}`);
    for (const member of members) emit(store, events, "agent.task.delegated", member);
    for (let round = 0; round < 5; round += 1)
      for (const member of members)
        emit(store, events, "agent.task.progress", member, {
          text: `round ${round}`,
          tokensDelta: 2,
          usdDelta: 0.5,
          ...(round === 0 ? { placement: "docker", attempt: 1 } : {}),
        });
    const frames: string[] = [];
    const reading = (async () => {
      for (let count = 0; count < 120; count += 1) {
        const frame = (await subscription.next())!;
        frames.push(frame.event);
        foldSwarmBoardFrame(viewer, plain(frame) as SwarmBoardFrame);
      }
    })();
    await vi.advanceTimersByTimeAsync(10_000);
    await reading;
    subscription.close();
    store.close();
    expect(frames).not.toContain("resync");
    expect(frames.filter((frame) => frame === "agent.task.progress")).toHaveLength(60);
    const rows = (model: SocietyBoardModel) =>
      model.view().rows.map(({ lines: _lines, ...row }) => row);
    expect(rows(viewer)).toEqual(rows(fold(events)));
    expect(viewer.view().rows[0]).toMatchObject({
      placement: "docker",
      attempt: 1,
      spend: { tokens: 10, usd: 2.5 },
    });
    expect(viewer.view().totals).toEqual(fold(events).view().totals);
  });

  it("starts from a fresh snapshot when Last-Event-ID has left the ring", async () => {
    const store = createSwarmBoardStore({ now: clock, ringSize: 128 });
    const events: SocietyTreeStreamEvent[] = [];
    for (let index = 0; index < 300; index += 1)
      emit(store, events, "agent.task.delegated", `member-${index}`);
    const subscription = store.subscribe("alpha", { kind: "summary" }, "run-1:3");
    expect((await subscription.next())?.event).toBe("resync");
    const snapshot = await subscription.next();
    expect(snapshot?.event).toBe("snapshot");
    const viewer = freshModel();
    foldSwarmBoardFrame(viewer, plain(snapshot) as SwarmBoardFrame);
    expect(plain(viewer.snapshot())).toEqual(plain(fold(events).snapshot()));
    subscription.close();
    store.close();
  });

  it("pages members by status, squad, and text, and rejects an oversized page", async () => {
    const { hub, mount, close } = createSwarmMount({ ownerId: "server-a" });
    hub.createSwarm("alpha", "swarm-token");
    for (let index = 0; index < 5; index += 1)
      hub.enqueue({
        swarmId: "alpha",
        nodeId: index < 3 ? "squad-a" : "squad-b",
        subtaskId: `member-${index}`,
        kind: "check",
        payload: { index },
      });
    const query = async (search: string) => {
      const request = getContext("/swarm/v1/swarms/alpha/members", search, {
        authorization: "Bearer swarm-token",
      });
      await mount.handle(request);
      return request.answer as {
        readonly members?: readonly { readonly id: string }[];
        readonly nextCursor?: string | null;
        readonly total?: number;
        readonly error?: { readonly code: string };
      };
    };
    const first = await query("squad=squad-a&status=running&limit=2");
    expect(first.members?.map((member) => member.id)).toEqual([
      "squad-a/member-0",
      "squad-a/member-1",
    ]);
    expect(first).toMatchObject({ total: 3, nextCursor: "2" });
    const second = await query("squad=squad-a&status=running&limit=2&cursor=2");
    expect(second).toMatchObject({
      members: [{ id: "squad-a/member-2" }],
      total: 3,
      nextCursor: null,
    });
    expect((await query("q=member-4")).members?.map((member) => member.id)).toEqual([
      "squad-b/member-4",
    ]);
    expect((await query("limit=500")).error?.code).toBe("invalid_request");
    expect((await query("status=bogus")).error?.code).toBe("invalid_request");
    const denied = getContext("/swarm/v1/swarms/alpha/members", "", {
      authorization: "Bearer wrong",
    });
    await mount.handle(denied);
    expect((denied.answer as { readonly error: { readonly code: string } }).error.code).toBe(
      "unauthorized",
    );
    close();
  });

  it("shows queue transitions and paced worker progress on the board", async () => {
    let now = 1_000;
    const hub = createSwarmHub({ ownerId: "server-a", shardCount: 1, now: () => now });
    hub.createSwarm("alpha", "swarm-token");
    for (const id of ["task-a", "task-b"])
      hub.enqueue({
        swarmId: "alpha",
        nodeId: "squad-a",
        subtaskId: id,
        kind: "check",
        maxAttempts: 2,
        payload: { id },
      });
    const status = (id: string) =>
      hub.queryMembers("alpha", { q: id }).members.find((member) => member.id === `squad-a/${id}`);
    const a = (await hub.lease({ swarmId: "alpha", workerId: "worker-1", waitMs: 0 }))!;
    expect(status("task-a")).toMatchObject({ status: "running", placement: "remote" });
    expect(
      hub.progress({ swarmId: "alpha", leaseId: a.leaseId, lastLine: "x", tokens: 10 }),
    ).toEqual({
      accepted: true,
    });
    now += 200;
    expect(
      hub.progress({ swarmId: "alpha", leaseId: a.leaseId, lastLine: "y", tokens: 25 }),
    ).toEqual({
      accepted: false,
    });
    now += 1_000;
    expect(
      hub.progress({ swarmId: "alpha", leaseId: a.leaseId, lastLine: "z", tokens: 40 }),
    ).toEqual({
      accepted: true,
    });
    expect(status("task-a")?.spend.tokens).toBe(40);
    hub.complete({ swarmId: "alpha", leaseId: a.leaseId, fence: a.fence, result: { big: "x" } });
    expect(status("task-a")?.status).toBe("ok");

    const b = (await hub.lease({ swarmId: "alpha", workerId: "worker-2", waitMs: 0 }))!;
    hub.fail({
      swarmId: "alpha",
      leaseId: b.leaseId,
      fence: b.fence,
      error: "worker_lost",
      retryable: true,
    });
    expect(status("task-b")?.status).toBe("running");
    now += 60_000;
    const retry = (await hub.lease({ swarmId: "alpha", workerId: "worker-3", waitMs: 0 }))!;
    hub.fail({ swarmId: "alpha", leaseId: retry.leaseId, fence: retry.fence, error: "bad input" });
    expect(status("task-b")).toMatchObject({ status: "failed", needsYouReasons: ["failed"] });
    const opening = await hub.subscribeEvents("alpha", { kind: "summary" }).next();
    expect(JSON.stringify(opening?.data)).not.toContain('"big"');
    hub.close();
  });

  it("replays the board from the hub database after a restart and keeps numbering events", async () => {
    const directory = await mkdtemp(join(tmpdir(), "omega-swarm-board-"));
    const databasePath = join(directory, "hub.sqlite");
    try {
      const first = createSwarmHub({ ownerId: "server-a", databasePath });
      first.createSwarm("alpha", "swarm-token");
      first.enqueue({
        swarmId: "alpha",
        nodeId: "squad-a",
        subtaskId: "task-a",
        kind: "check",
        payload: {},
      });
      const before = first.subscribeEvents("alpha", { kind: "summary" });
      const beforeSnapshot = (await before.next())?.data as { readonly snapshot: unknown };
      before.close();
      first.close();

      const second = createSwarmHub({ ownerId: "server-a", databasePath });
      try {
        const after = second.subscribeEvents("alpha", { kind: "summary" });
        const afterSnapshot = (await after.next())?.data as { readonly snapshot: unknown };
        after.close();
        expect(plain(afterSnapshot.snapshot)).toEqual(plain(beforeSnapshot.snapshot));
        const next = second.createEvent({
          swarmId: "alpha",
          kind: "agent.task.progress",
          nodeId: "squad-a",
          metadata: { memberId: "task-a", text: "after restart" },
        });
        expect(next.sequence).toBe(1);
        expect(second.appendEvent("alpha", next)).toBe(true);
      } finally {
        second.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

interface SseResponse extends EventEmitter {
  status?: number;
  frames(): { readonly id?: string; readonly event: string; readonly data: unknown }[];
}

function sseResponse(): SseResponse {
  const response = new EventEmitter() as SseResponse & {
    headersSent: boolean;
    destroyed: boolean;
    writableEnded: boolean;
    writeHead(status: number): void;
    write(chunk: string): boolean;
    end(): void;
  };
  let body = "";
  response.headersSent = false;
  response.destroyed = false;
  response.writableEnded = false;
  response.writeHead = (status) => {
    response.status = status;
    response.headersSent = true;
  };
  response.write = (chunk) => {
    body += chunk;
    return true;
  };
  response.end = () => {
    response.writableEnded = true;
  };
  response.frames = () =>
    body
      .split("\n\n")
      .filter((block) => block.includes("data: "))
      .map((block) => {
        const lines = block.split("\n");
        const field = (name: string) =>
          lines.find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2);
        const id = field("id");
        return {
          ...(id === undefined ? {} : { id }),
          event: field("event") ?? "message",
          data: JSON.parse(field("data")!) as unknown,
        };
      });
  return response;
}

function getContext(
  pathname: string,
  search: string,
  headers: Record<string, string>,
  response: EventEmitter = sseResponse(),
): ServeMountContext & { readonly answer?: unknown } {
  const req = Object.assign(Readable.from([]), { headers }) as unknown as ServeMountContext["req"];
  let answer: unknown;
  const result = {
    method: "GET",
    pathname,
    search,
    studioPage: false,
    req,
    res: response as unknown as ServeMountContext["res"],
    cors: {},
    tokenAccepted: false,
    principal: undefined,
    upstream: { host: "127.0.0.1", port: 1, token: "test" },
    authorize: async () => undefined,
    authorizeAction: async () => undefined,
    draining: () => false,
    health: () => ({ status: 200, body: {} as never }),
    sendJson: (_status: number, value: unknown) => {
      answer = value;
    },
    sendError: (status: number, code: string, message: string) => {
      answer = { status, error: { code, message } };
    },
  } as unknown as ServeMountContext & { readonly answer?: unknown };
  Object.defineProperty(result, "answer", { get: () => answer });
  return result;
}

async function until(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 500 && !check(); attempt += 1)
    await new Promise((resolve) => setTimeout(resolve, 2));
  expect(check()).toBe(true);
}
