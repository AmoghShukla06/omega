// A run list the LangGraph mount filters itself (status=error|interrupted, limit=0) reads its listed runs in order and only
// until the page is full: the pure page helper, and the real mount on a thread with more listed runs than one read round.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import {
  langgraphFilteredRunPage,
  RUN_PAGE_READ_CHUNK,
  type LangGraphPostFilter,
} from "./mounts/langgraph/translate.js";

type Json = Record<string, unknown>;

/**
 * A hand copy of the mount's `paged()` (a closure inside the mount, not exported) over a page read all at once, as the run list
 * answered before it read rows lazily: the reference the helper must agree with.
 */
async function readAllThenPage<R>(
  rows: readonly R[],
  filter: LangGraphPostFilter,
  read: (row: R) => Promise<Json>,
): Promise<readonly Json[]> {
  const items = await Promise.all(rows.map(read));
  const status = Object.hasOwn(filter, "status") ? filter.status : undefined;
  return items
    .filter(
      (item) => status === undefined || (Object.hasOwn(item, "status") && item.status === status),
    )
    .slice(filter.offset, filter.offset + filter.limit);
}

/** Rows `0..n-1` whose read answers the status `statusOf(i)`, and the number of reads made. */
function rowsOf(n: number, statusOf: (index: number) => string) {
  const rows = Array.from({ length: n }, (_, index) => ({ id: `run-${index}`, index }));
  let reads = 0;
  const read = async (row: { id: string; index: number }): Promise<Json> => {
    reads += 1;
    await Promise.resolve();
    return { run_id: row.id, status: statusOf(row.index) };
  };
  return { rows, read, reads: () => reads };
}

describe("langgraphFilteredRunPage", () => {
  it("fills a 10-run page from the first read round instead of reading all 200 rows", async () => {
    const { rows, read, reads } = rowsOf(200, () => "interrupted");
    const page = await langgraphFilteredRunPage(
      rows,
      { status: "interrupted", offset: 0, limit: 10 },
      read,
    );
    expect(page.map((item) => item.run_id)).toEqual(rows.slice(0, 10).map((row) => row.id));
    expect(reads()).toBe(RUN_PAGE_READ_CHUNK);
  });

  it("still reads every row when no row has the status (the unchanged worst case)", async () => {
    const { rows, read, reads } = rowsOf(200, () => "interrupted");
    expect(
      await langgraphFilteredRunPage(rows, { status: "error", offset: 0, limit: 10 }, read),
    ).toEqual([]);
    expect(reads()).toBe(200);
  });

  it("reads no row for a page with limit 0, with or without a status", async () => {
    for (const filter of [
      { status: "interrupted", offset: 0, limit: 0 },
      { offset: 0, limit: 0 },
      { status: "error", offset: 5, limit: 0 },
      { offset: 200, limit: 0 },
    ]) {
      const { rows, read, reads } = rowsOf(200, () => "interrupted");
      expect(await langgraphFilteredRunPage(rows, filter, read)).toEqual([]);
      expect(reads()).toBe(0);
    }
  });

  it("pages by offset over the matching rows, in row order", async () => {
    const statusOf = (index: number) => (index % 3 === 0 ? "error" : "interrupted");
    const { rows, read } = rowsOf(60, statusOf);
    const page = await langgraphFilteredRunPage(
      rows,
      { status: "interrupted", offset: 5, limit: 3 },
      read,
    );
    const matching = rows
      .filter((row) => statusOf(row.index) === "interrupted")
      .map((row) => row.id);
    expect(page.map((item) => item.run_id)).toEqual(matching.slice(5, 8));
  });

  it("classifies each row by its own read: a restart-cancelled run (error) is kept under error and skipped under interrupted", async () => {
    const statusOf = (index: number) => (index === 2 ? "error" : "interrupted");
    const error = rowsOf(5, statusOf);
    expect(
      (
        await langgraphFilteredRunPage(
          error.rows,
          { status: "error", offset: 0, limit: 10 },
          error.read,
        )
      ).map((item) => item.run_id),
    ).toEqual(["run-2"]);
    const interrupted = rowsOf(5, statusOf);
    expect(
      (
        await langgraphFilteredRunPage(
          interrupted.rows,
          { status: "interrupted", offset: 0, limit: 10 },
          interrupted.read,
        )
      ).map((item) => item.run_id),
    ).toEqual(["run-0", "run-1", "run-3", "run-4"]);
  });

  it("reads a second round when the first does not fill the page: what the page needs first, then every row left", async () => {
    // Every 2nd row matches: the first round reads what the page needs (40 rows) and gives 20 matches, so a page of 40 needs
    // the second round, which reads the other 160 rows at once.
    const statusOf = (index: number) => (index % 2 === 0 ? "interrupted" : "error");
    const { rows, read, reads } = rowsOf(200, statusOf);
    const page = await langgraphFilteredRunPage(
      rows,
      { status: "interrupted", offset: 0, limit: 40 },
      read,
    );
    expect(page.length).toBe(40);
    expect(page.at(-1)?.run_id).toBe("run-78");
    expect(reads()).toBe(200);
  });

  /** The size of each round of reads (reads in flight together) a page of 10 `error` rows makes over `n` rows that never match. */
  async function roundsOf(n: number): Promise<number[]> {
    const rows = Array.from({ length: n }, (_, index) => index);
    const rounds: number[] = [];
    let inFlight = 0;
    const read = async (row: number): Promise<Json> => {
      if (inFlight === 0) rounds.push(0);
      inFlight += 1;
      rounds[rounds.length - 1] = (rounds.at(-1) ?? 0) + 1;
      await new Promise((resolve) => setTimeout(resolve, 0));
      inFlight -= 1;
      return { run_id: `run-${row}`, status: "interrupted" };
    };
    expect(
      await langgraphFilteredRunPage(rows, { status: "error", offset: 0, limit: 10 }, read),
    ).toEqual([]);
    return rounds;
  }

  it("reads a status no row has in at most 2 rounds (25, then the rest), not 8 rounds of 25", async () => {
    expect(await roundsOf(200)).toEqual([RUN_PAGE_READ_CHUNK, 200 - RUN_PAGE_READ_CHUNK]);
  });

  it("reads a list no more than twice the first round in 1 round, as when every row is read at once", async () => {
    expect(await roundsOf(20)).toEqual([20]);
    expect(await roundsOf(40)).toEqual([40]);
    expect(await roundsOf(2 * RUN_PAGE_READ_CHUNK)).toEqual([2 * RUN_PAGE_READ_CHUNK]);
    expect(await roundsOf(2 * RUN_PAGE_READ_CHUNK + 1)).toEqual([
      RUN_PAGE_READ_CHUNK,
      RUN_PAGE_READ_CHUNK + 1,
    ]);
  });

  it("a short list is read in its one round even when fewer rows would fill the page", async () => {
    const { rows, read, reads } = rowsOf(40, () => "interrupted");
    const page = await langgraphFilteredRunPage(
      rows,
      { status: "interrupted", offset: 0, limit: 10 },
      read,
    );
    expect(page.map((item) => item.run_id)).toEqual(rows.slice(0, 10).map((row) => row.id));
    expect(reads()).toBe(40);
  });

  it("a filter with no status keeps every row read, as paged() does", async () => {
    const { rows, read, reads } = rowsOf(200, () => "success");
    const page = await langgraphFilteredRunPage(rows, { offset: 3, limit: 4 }, read);
    expect(page.map((item) => item.run_id)).toEqual(["run-3", "run-4", "run-5", "run-6"]);
    expect(reads()).toBe(RUN_PAGE_READ_CHUNK);
  });

  it("refuses a sorted filter (a thread search's), which a run list never has", async () => {
    const { rows, read, reads } = rowsOf(3, () => "interrupted");
    await expect(
      langgraphFilteredRunPage(
        rows,
        { status: "interrupted", offset: 0, limit: 1, sort: { by: "status", order: "asc" } },
        read,
      ),
    ).rejects.toThrow(TypeError);
    expect(reads()).toBe(0);
  });

  it("a read that fails fails the page, as when every row is read at once", async () => {
    const rows = [{ id: "a" }, { id: "b" }];
    await expect(
      langgraphFilteredRunPage(
        rows,
        { status: "interrupted", offset: 0, limit: 5 },
        async (row) => {
          if (row.id === "b") throw new Error("read failed");
          return { run_id: row.id, status: "interrupted" };
        },
      ),
    ).rejects.toThrow("read failed");
  });

  it("answers the same page as reading every row first, for seeded mixes of statuses, offsets and limits", async () => {
    let seed = 0x5eed;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const statuses = ["interrupted", "error", "success", "pending"];
    for (let trial = 0; trial < 300; trial++) {
      const n = Math.floor(random() * 201);
      const mix = Array.from(
        { length: n },
        () => statuses[Math.floor(random() * (1 + Math.floor(random() * statuses.length)))]!,
      );
      const filter: LangGraphPostFilter =
        random() < 0.1
          ? { offset: Math.floor(random() * 201), limit: 0 }
          : {
              status: random() < 0.5 ? "interrupted" : "error",
              offset: Math.floor(random() * 201),
              limit: Math.floor(random() * 201),
            };
      const lazy = rowsOf(n, (index) => mix[index]!);
      const eager = rowsOf(n, (index) => mix[index]!);
      const expected = await readAllThenPage(eager.rows, filter, eager.read);
      expect({
        trial,
        filter,
        page: await langgraphFilteredRunPage(lazy.rows, filter, lazy.read),
      }).toEqual({ trial, filter, page: expected });
      expect(lazy.reads()).toBeLessThanOrEqual(eager.reads());
    }
  });
});

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-langgraph-list-reads-token-000000000000";
const KEY = "list-reads-key";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function serve(dir: string) {
  const server = await startAgentServer({
    projectPath: dir,
    port: 0,
    token: TOKEN,
    storePath: path.join(dir, "runs.sqlite"),
    env: { ...process.env, OMEGA_RUN_SOURCE: "check" },
  });
  const call = async (
    method: string,
    route: string,
    body?: unknown,
    headers: Record<string, string> = { "x-api-key": TOKEN },
  ) => {
    const response = await fetch(server.url + route, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await response.text();
    return { status: response.status, json: text === "" ? undefined : JSON.parse(text) };
  };
  return { server, call };
}

describe("GET /threads/{id}/runs through the mount reads listed runs only until the page is full", () => {
  it("60 cancelled runs: a 2-run page reads one round, limit=0 reads none, a status no page fills reads all", {
    timeout: 120_000,
  }, async () => {
    await mkdir(SCRATCH, { recursive: true });
    const dir = await mkdtemp(path.join(SCRATCH, "langgraph-list-reads-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await cp(FIXTURE, dir, { recursive: true });
    const first = await serve(dir);
    cleanups.push(() => first.server.close());
    expect((await first.call("POST", "/threads", { thread_id: "many" })).status).toBe(200);
    const created: string[] = [];
    // More than twice the first read round (25), so a page that fills early skips the rest of the list.
    for (let index = 0; index < 60; index++) {
      const run = await first.call("POST", "/threads/many/runs/wait", {
        assistant_id: "greet",
        input: { name: `n${index}` },
      });
      expect(run.status).toBe(200);
      const listed = await first.call("GET", "/threads/many/runs?limit=1");
      created.push(listed.json[0].run_id);
    }
    await first.server.close();
    // Every run cancelled: by the user (no reason: interrupted) or, for every 7th, by a restart (error), as P2-b residual seeds it.
    const restarted = new Set(created.filter((_, index) => index % 7 === 3));
    const db = new DatabaseSync(path.join(dir, "runs.sqlite"));
    for (const id of created) {
      db.prepare("UPDATE studio_runs SET status = 'cancelled' WHERE id = ?").run(id);
      if (restarted.has(id))
        db.prepare(
          "UPDATE studio_run_policies SET policy_json = json_set(policy_json, '$.cancellationReason', 'studio_restart_queued') WHERE run_id = ?",
        ).run(id);
    }
    db.close();
    // The same project, now with an auth hook that counts the per-run reads (each is its own getRun decision).
    await writeFile(
      path.join(dir, "auth.mjs"),
      `export const auth = {
  authenticate: ({ headers }) => headers["x-api-key"] === "${KEY}" ? { kind: "user", id: "lister" } : undefined,
  auth: { "*": request => { if (request.operationId === "getRun") globalThis.__langgraphListReads = (globalThis.__langgraphListReads ?? 0) + 1; return { allow: true }; } }
};
`,
    );
    await writeFile(
      path.join(dir, "omega.studio.json"),
      JSON.stringify({
        entries: [
          { id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" },
        ],
        auth: { path: "./auth.mjs:auth" },
      }),
    );
    const { server, call } = await serve(dir);
    cleanups.push(() => server.close());
    const counter = globalThis as { __langgraphListReads?: number };
    const list = async (query: string) => {
      counter.__langgraphListReads = 0;
      const answer = await call("GET", `/threads/many/runs?${query}`, undefined, {
        "x-api-key": KEY,
      });
      expect({ query, status: answer.status }).toEqual({ query, status: 200 });
      return {
        ids: (answer.json as Json[]).map((run) => run.run_id as string),
        statuses: (answer.json as Json[]).map((run) => run.status),
        reads: counter.__langgraphListReads,
      };
    };

    // The unfiltered list (Studio's page, every row read) is newest first and agrees with each run's own status.
    const all = await list("limit=200");
    expect(all.ids).toEqual([...created].reverse());
    expect(all.reads).toBe(60);
    const interruptedIds = all.ids.filter((id) => !restarted.has(id));
    const errorIds = all.ids.filter((id) => restarted.has(id));
    expect(all.statuses).toEqual(
      all.ids.map((id) => (restarted.has(id) ? "error" : "interrupted")),
    );

    // Positive control: no page of 10 fills from 9 restart-cancelled runs, so every listed run is read (the counter fires).
    expect(errorIds.length).toBe(9);
    const error = await list("status=error&limit=10");
    expect(error.ids).toEqual(errorIds);
    expect(error.reads).toBe(60);

    // Rows 1-2 of the matching runs, newest first, from one read round (25 of the 60 listed runs).
    const page = await list("status=interrupted&limit=2&offset=1");
    expect(page.ids).toEqual(interruptedIds.slice(1, 3));
    expect(page.reads).toBe(RUN_PAGE_READ_CHUNK);
    expect(page.reads).toBeLessThan(60);

    // limit=0 is an empty page and reads no run, with or without a status.
    expect(await list("limit=0&status=interrupted")).toEqual({ ids: [], statuses: [], reads: 0 });
    expect(await list("limit=0")).toEqual({ ids: [], statuses: [], reads: 0 });

    // Each page agrees with the unfiltered list filtered and paged by the status.
    for (const [status, offset, limit] of [
      ["interrupted", 0, 10],
      ["interrupted", 20, 10],
      ["interrupted", 25, 200],
      ["error", 1, 2],
      ["error", 0, 200],
    ] as const) {
      const expected = (status === "error" ? errorIds : interruptedIds).slice(
        offset,
        offset + limit,
      );
      expect({
        status,
        offset,
        limit,
        ids: (await list(`status=${status}&offset=${offset}&limit=${limit}`)).ids,
      }).toEqual({ status, offset, limit, ids: expected });
    }
  });
});
