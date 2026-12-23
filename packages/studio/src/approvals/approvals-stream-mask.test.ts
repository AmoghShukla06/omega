// The shared (run store URL) interrupt stream with a masked run among its rows, driven with stubs so it runs without
// Postgres: the approvals stream skips a row whose run the mask check refuses and carries on, and the interrupts stream
// ends on that row with one error event.
import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { StudioProtocolError } from "@omega/studio-protocol";
import { interruptRoutes } from "../interrupts/routes.js";
import { publicInterrupt, type StudioInterruptRow } from "../interrupts/interrupt-store.js";
import type { StoredInterruptEvent } from "../runs/postgres-interrupts.js";
import type { StudioRouteContext } from "../routes/route.js";
import { StudioOpenStreams } from "../stream/sse-writer.js";
import { approvalRoutes } from "./routes.js";

const MASKED = "run-masked", OPEN = "run-open";

const row = (id: string, runId: string): StudioInterruptRow => ({
  id, runId, workflowId: "wf", kind: "wait", nodeId: "ask", label: "Ask", key: `key-${id}`, checkpointId: `cp-${id}`, reason: "needs an answer",
  input: null, answerSchema: null, breakpoint: null, expiresAt: null, since: "2026-11-29T10:00:00.000Z", status: "pending", claimId: null,
  createdAt: "2026-11-29T10:00:00.000Z", updatedAt: "2026-11-29T10:00:00.000Z", resolution: null
});
const stored = (seq: number, id: string, runId: string): StoredInterruptEvent =>
  ({ seq, kind: "interrupt.created", at: "2026-11-29T10:00:00.000Z", row: row(id, runId) });

/** A response that records what is written to it; the writer only needs these members. */
function fakeResponse() {
  const res = Object.assign(new EventEmitter(), {
    chunks: [] as string[], destroyed: false, writableEnded: false, writableLength: 0,
    writeHead() { return res; }, flushHeaders() { /* nothing to flush */ },
    write(chunk: string) { res.chunks.push(String(chunk)); return true; },
    end() { res.writableEnded = true; res.emit("close"); }
  });
  return res;
}

const streams: StudioOpenStreams[] = [];
afterEach(() => { for (const open of streams.splice(0)) open.closeAll(); });

function setup(rows: StoredInterruptEvent[]) {
  const res = fakeResponse(), open = new StudioOpenStreams(); streams.push(open);
  const refused: string[] = [];
  const context = {
    req: { headers: {} } as unknown as IncomingMessage, res, url: new URL("http://localhost/studio/v1/stream"), params: {},
    reply: { stream: () => res },
    state: {
      heartbeatMs: 0, streams: open,
      devStore: {
        runStoreExternal: true, clock: () => new Date("2026-11-29T10:10:00.000Z"),
        runStore: { index: { get: async () => undefined } },
        records: { threads: { linkOf: async () => undefined, get: async () => undefined } }
      },
      controls: {
        watch: () => () => undefined, decisions: { actorDisplayOf: () => undefined },
        interrupts: { view: (row: StoredInterruptEvent["row"], link: (runId: string) => { threadId: string | null; entryId: string | null } | undefined) => publicInterrupt(row, link), toolReviewNotes: () => [], external: { eventsAfter: async (after: number) => rows.filter((item) => item.seq > after) } }
      },
      masks: {
        checkRun: async (runId: string) => {
          if (runId !== MASKED) return;
          refused.push(runId);
          throw new StudioProtocolError("storage_unavailable", "This run was executed under another mask scope.", 409, { runId });
        }
      },
      reads: { runs: { get: async () => undefined }, registry: { active: new Map() } }, calls: { contentLane: "off" }
    }
  } as unknown as StudioRouteContext;
  const text = () => res.chunks.join("");
  return { res, context, rows, refused, text };
}

const route = (routes: typeof approvalRoutes, path: string) => routes.find((item) => item.path === path)!;
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const ids = (text: string) => [...text.matchAll(/^id: (\d+)$/gm)].map((match) => match[1]);
const kinds = (text: string) => [...text.matchAll(/^event: (.+)$/gm)].map((match) => match[1]);

describe("the approvals stream on a run store URL skips a masked run", () => {
  it("sends the open run's approval event and studio.replayed, nothing of the masked run, and no error", async () => {
    const t = setup([stored(1, "int-masked", MASKED), stored(2, "int-open", OPEN)]);
    await route(approvalRoutes, "/studio/v1/approvals/stream").handle(t.context);
    expect(t.refused, "the mask check refused the masked run").toEqual([MASKED]);
    const text = t.text();
    expect(text).not.toContain("int-masked");
    expect(text).not.toContain(MASKED);
    expect(kinds(text)).not.toContain("error");
    expect(kinds(text).filter((kind) => kind.startsWith("approval."))).toHaveLength(1);
    expect(text).toContain("int-open");
    expect(text).toContain("event: studio.replayed");
    expect(text).toMatch(/"lastEventId":"2"/);
    expect(t.res.writableEnded, "the stream stays open").toBe(false);
  });

  it("moves the cursor past a masked row and keeps reading: a later open row still arrives", async () => {
    const t = setup([stored(1, "int-masked", MASKED)]);
    await route(approvalRoutes, "/studio/v1/approvals/stream").handle(t.context);
    expect(kinds(t.text())).toEqual(["studio.replayed"]);
    expect(t.text()).toMatch(/"lastEventId":"1"/);
    t.rows.push(stored(2, "int-masked-2", MASKED), stored(3, "int-late", OPEN));
    // The stream reads again at INTERRUPT_STREAM_POLL_MS; wait for the late row, bounded at 10 s.
    for (let waited = 0; waited < 10_000 && !t.text().includes("int-late"); waited += 50) await pause(50);
    const text = t.text();
    expect(text).not.toContain("int-masked");
    expect(kinds(text)).not.toContain("error");
    expect(ids(text)).toEqual(["3"]);
    expect(text).toContain("int-late");
    expect(t.res.writableEnded, "the stream stays open").toBe(false);
  });

  it("still ends the stream on any other error from the mask check", async () => {
    const t = setup([stored(1, "int-open", OPEN)]);
    (t.context.state.masks as unknown as { checkRun: () => Promise<void> }).checkRun = async () => { throw new Error("disk gone"); };
    await expect(Promise.resolve(route(approvalRoutes, "/studio/v1/approvals/stream").handle(t.context))).rejects.toThrow("disk gone");
    expect(t.text()).not.toContain("int-open");
  });
});

describe("the interrupts stream on a run store URL ends on a masked run", () => {
  it("sends one error event for the masked row, sends nothing of it, and ends", async () => {
    const t = setup([stored(1, "int-open-first", OPEN), stored(2, "int-masked", MASKED), stored(3, "int-after", OPEN)]);
    await route(interruptRoutes, "/studio/v1/interrupts/stream").handle(t.context);
    const text = t.text();
    expect(kinds(text)).toEqual(["error"]);
    expect(text).toContain("storage_unavailable");
    expect(text).not.toContain("int-masked");
    expect(text).not.toContain("int-after");
    expect(text).not.toContain("studio.replayed");
    expect(t.res.writableEnded, "the stream ended").toBe(true);
  });
});
