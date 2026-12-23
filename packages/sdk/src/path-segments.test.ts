import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { connect, createFleetClient, remoteGraph } from "./index.js";

// A URL parser drops a "." or ".." path segment, so an id with that value would send the request to a parent route.
// Every id a method puts in its path is refused when it is "", "." or "..", and no request is sent.

/** A method, a call of it whose ids are `id-1`, `id-2`, ..., and the first request that call sends. */
type Row = readonly [method: string, args: readonly unknown[], request: string];

const remoteRows: readonly Row[] = [
  ["graph", ["id-1"], "GET /studio/v1/entries/id-1/graph"],
  ["schemas", ["id-1"], "GET /studio/v1/entries/id-1/schemas"],
  ["assistants.list", ["id-1"], "GET /studio/v1/entries/id-1/presets"],
  ["assistants.get", ["id-1"], "GET /studio/v1/presets/id-1"],
  ["assistants.getGraph", ["id-1"], "GET /studio/v1/presets/id-1"],
  ["assistants.getSchemas", ["id-1"], "GET /studio/v1/presets/id-1"],
  ["assistants.getSubgraphs", ["id-1"], "GET /studio/v1/presets/id-1"],
  ["assistants.create", ["id-1"], "POST /studio/v1/entries/id-1/presets"],
  ["assistants.createVersion", ["id-1", {}], "POST /studio/v1/presets/id-1/versions"],
  ["assistants.update", ["id-1", {}], "POST /studio/v1/presets/id-1/versions"],
  ["assistants.activate", ["id-1"], "POST /studio/v1/presets/id-1/activate"],
  ["assistants.setLatest", ["id-1"], "POST /studio/v1/presets/id-1/activate"],
  ["assistants.getVersions", ["id-1"], "GET /studio/v1/presets/id-1"],
  ["assistants.diff", ["id-1"], "GET /studio/v1/presets/id-1/diff"],
  ["assistants.setDefault", ["id-1"], "POST /studio/v1/entries/id-1/presets/default"],
  ["assistants.delete", ["id-1"], "DELETE /studio/v1/presets/id-1"],
  ["evaluators.get", ["id-1"], "GET /studio/v1/evaluators/id-1"],
  ["evaluators.delete", ["id-1"], "DELETE /studio/v1/evaluators/id-1"],
  ["experiments.get", ["id-1"], "GET /studio/v1/experiments/id-1"],
  ["experiments.compare", ["id-1", "x"], "GET /studio/v1/experiments/id-1/compare"],
  ["experiments.wait", ["id-1"], "GET /studio/v1/experiments/id-1"],
  ["datasets.get", ["id-1"], "GET /studio/v1/datasets/id-1"],
  ["datasets.delete", ["id-1"], "DELETE /studio/v1/datasets/id-1"],
  ["datasets.deleteRow", ["id-1", "id-2"], "DELETE /studio/v1/datasets/id-1/rows/id-2"],
  ["prompts.get", ["id-1"], "GET /studio/v1/prompts/id-1/versions"],
  ["prompts.pull", ["id-1"], "GET /studio/v1/prompts/id-1/versions"],
  ["prompts.push", ["id-1", "x"], "GET /studio/v1/prompts/id-1/versions"],
  ["prompts.create", ["id-1", "x"], "GET /studio/v1/prompts/id-1/versions"],
  ["prompts.versions", ["id-1"], "GET /studio/v1/prompts/id-1/versions"],
  ["prompts.tags", ["id-1"], "GET /studio/v1/prompts/id-1/tags"],
  ["prompts.tag", ["id-1", "id-2", "x"], "PUT /studio/v1/prompts/id-1/tags/id-2"],
  ["prompts.untag", ["id-1", "id-2"], "DELETE /studio/v1/prompts/id-1/tags/id-2"],
  ["threads.get", ["id-1"], "GET /studio/v1/threads/id-1"],
  ["threads.update", ["id-1"], "PATCH /studio/v1/threads/id-1"],
  ["threads.delete", ["id-1"], "DELETE /studio/v1/threads/id-1"],
  ["threads.chat.get", ["id-1"], "GET /studio/v1/threads/id-1/chat"],
  ["threads.chat.send", ["id-1", "x"], "POST /studio/v1/threads/id-1/chat/messages"],
  ["threads.chat.edit", ["id-1", "id-2", "x"], "POST /studio/v1/threads/id-1/chat/turns/id-2/edit"],
  ["threads.chat.retry", ["id-1", "id-2"], "POST /studio/v1/threads/id-1/chat/replies/id-2/retry"],
  ["threads.state", ["id-1"], "GET /studio/v1/threads/id-1/state"],
  ["threads.getState", ["id-1"], "GET /studio/v1/threads/id-1/state"],
  ["threads.history", ["id-1"], "GET /studio/v1/threads/id-1/history"],
  ["threads.getHistory", ["id-1"], "GET /studio/v1/threads/id-1/history"],
  ["threads.copy", ["id-1"], "POST /studio/v1/threads/id-1/copy"],
  ["threads.updateState", ["id-1", {}], "POST /studio/v1/threads/id-1/state"],
  ["threads.patchState", ["id-1", {}], "GET /studio/v1/threads/id-1"],
  ["threads.stream", ["id-1"], "GET /studio/v1/threads/id-1/stream"],
  ["runs.get", ["id-1"], "GET /studio/v1/runs/id-1"],
  ["runs.delete", ["id-1"], "DELETE /studio/v1/runs/id-1"],
  ["runs.evaluate", ["id-1", {}], "POST /studio/v1/runs/id-1/evaluations"],
  ["runs.evaluations", ["id-1"], "GET /studio/v1/runs/id-1/evaluations"],
  ["runs.feedback.list", ["id-1"], "GET /studio/v1/runs/id-1/feedback"],
  ["runs.feedback.delete", ["id-1", "id-2"], "DELETE /studio/v1/runs/id-1/feedback/id-2"],
  ["runs.list", ["id-1"], "GET /studio/v1/threads/id-1/runs"],
  ["runs.join", ["id-1"], "GET /studio/v1/runs/id-1/join"],
  ["runs.pause", ["id-1"], "POST /studio/v1/runs/id-1/pause"],
  ["runs.cancel", ["id-1"], "POST /studio/v1/runs/id-1/cancel"],
  ["runs.state", ["id-1"], "GET /studio/v1/runs/id-1/state"],
  ["runs.getMemory", ["id-1"], "GET /studio/v1/runs/id-1/memory"],
  ["runs.deleteMemory", ["id-1", "id-2"], "DELETE /studio/v1/runs/id-1/memory/id-2"],
  ["runs.drift", ["id-1"], "GET /studio/v1/runs/id-1/drift"],
  ["runs.getBreakpoints", ["id-1"], "GET /studio/v1/runs/id-1/breakpoints"],
  ["runs.setBreakpoints", ["id-1", {}], "PUT /studio/v1/runs/id-1/breakpoints"],
  ["runs.rerun", ["id-1"], "POST /studio/v1/runs/id-1/rerun"],
  ["runs.continue", ["id-1"], "POST /studio/v1/runs/id-1/continue"],
  ["runs.resume", ["id-1"], "POST /studio/v1/runs/id-1/resume"],
  ["runs.checkpoints", ["id-1"], "GET /studio/v1/runs/id-1/checkpoints"],
  ["runs.checkpoint", ["id-1", "id-2"], "GET /studio/v1/runs/id-1/checkpoints/id-2"],
  ["runs.previewFork", ["id-1"], "POST /studio/v1/runs/id-1/fork"],
  ["runs.fork", ["id-1"], "POST /studio/v1/runs/id-1/fork"],
  ["interrupts.get", ["id-1"], "GET /studio/v1/interrupts/id-1"],
  ["interrupts.resolve", ["id-1"], "POST /studio/v1/interrupts/id-1/resolve"],
  ["crons.createForThread", ["id-1"], "POST /studio/v1/threads/id-1/crons"],
  ["crons.get", ["id-1"], "GET /studio/v1/crons/id-1"],
  ["crons.run", ["id-1"], "POST /studio/v1/crons/id-1/run"],
  ["crons.pause", ["id-1"], "PATCH /studio/v1/crons/id-1"],
  ["crons.resume", ["id-1"], "PATCH /studio/v1/crons/id-1"],
  ["crons.delete", ["id-1"], "DELETE /studio/v1/crons/id-1"],
  ["memory.rollbackDream", ["id-1"], "POST /os/memory/dream/id-1/rollback"],
  [
    "runs.create",
    [{ entry: "support", input: "hi" }, { threadId: "id-1" }],
    "POST /studio/v1/threads/id-1/runs",
  ],
  [
    "runs.wait",
    [{ entry: "support", input: "hi" }, { threadId: "id-1" }],
    "POST /studio/v1/threads/id-1/runs",
  ],
  [
    "runs.stream",
    [{ entry: "support", input: "hi" }, { threadId: "id-1" }],
    "POST /studio/v1/threads/id-1/runs",
  ],
  ["runs.joinStream", ["id-1"], "GET /studio/v1/runs/id-1/stream"],
  ["runs.control", ["id-1", { action: "pause" }], "POST /studio/v1/runs/id-1/pause"],
  ["runs.testRow", ["id-1", { nodeId: "n" }], "GET /studio/v1/runs/id-1/test-row"],
  ["runs.createMemory", ["id-1", { content: "c" }], "POST /studio/v1/runs/id-1/memory"],
  ["runs.feedback.create", ["id-1", { key: "k", score: 1 }], "POST /studio/v1/runs/id-1/feedback"],
  ["evaluators.getVersion", ["id-1", 1], "GET /studio/v1/evaluators/id-1/versions/1"],
  ["datasets.addRow", ["id-1", { input: { a: 1 } }], "POST /studio/v1/datasets/id-1/rows"],
  [
    "datasets.updateRow",
    ["id-1", "id-2", { input: { a: 1 } }],
    "PATCH /studio/v1/datasets/id-1/rows/id-2",
  ],
  ["datasets.addRows", ["id-1", [{ input: { a: 1 } }]], "POST /studio/v1/datasets/id-1/rows:bulk"],
  ["crons.update", ["id-1", { paused: true }], "PATCH /studio/v1/crons/id-1"],
];

const fleetRows: readonly (readonly [mode: "console" | "workspace" | "studio", ...Row])[] = [
  ["console", "triggers.get", ["id-1"], "GET /workspace/triggers/id-1"],
  ["console", "triggers.receipts", ["id-1"], "GET /workspace/triggers/id-1/receipts"],
  ["console", "triggers.rotate", ["id-1"], "POST /workspace/triggers/id-1/rotate"],
  [
    "console",
    "triggers.deletePreviousSecret",
    ["id-1"],
    "DELETE /workspace/triggers/id-1/previous-secret",
  ],
  ["console", "triggers.delete", ["id-1"], "DELETE /workspace/triggers/id-1"],
  ["console", "schedules.get", ["id-1"], "GET /workspace/schedules/id-1"],
  ["console", "schedules.update", ["id-1"], "PATCH /workspace/schedules/id-1"],
  ["console", "schedules.runNow", ["id-1"], "POST /workspace/schedules/id-1/run"],
  ["console", "schedules.delete", ["id-1"], "DELETE /workspace/schedules/id-1"],
  ["console", "get", ["id-1"], "GET /os/agents/id-1"],
  ["console", "deploy", ["id-1"], "POST /os/agents/id-1/deploy"],
  ["console", "invoke", ["id-1"], "POST /os/agents/id-1/runs"],
  ["console", "stream", ["id-1"], "POST /os/agents/id-1/runs"],
  ["console", "runs", ["id-1"], "GET /os/agents/id-1/runs"],
  ["console", "getRun", ["id-1", "id-2"], "GET /os/agents/id-2/runs/id-1"],
  ["console", "logs", ["id-1"], "GET /os/processes/id-1/events"],
  ["console", "fork", ["id-1"], "POST /workspace/conversations/id-1/fork"],
  ["console", "approve", ["id-1"], "POST /workspace/approvals/id-1"],
  ["console", "reject", ["id-1", { reason: "r" }], "POST /workspace/approvals/id-1"],
  ["console", "pause", ["id-1"], "POST /os/agents/id-1/pause"],
  ["console", "resume", ["id-1"], "POST /os/agents/id-1/resume"],
  ["console", "delete", ["id-1"], "DELETE /os/agents/id-1"],
  [
    "console",
    "triggers.fire",
    ["id-1", {}, { secret: "s" }],
    "POST /workspace/triggers/id-1/events",
  ],
  ["workspace", "get", ["id-1"], "GET /workspace/workforce/agents/id-1"],
  ["workspace", "deploy", ["id-1"], "POST /workspace/workforce/agents/id-1/control"],
  ["workspace", "runs", ["id-1"], "GET /workspace/workforce/agents/id-1/runs"],
  ["workspace", "getRun", ["id-1"], "GET /workspace/conversations/id-1"],
  ["workspace", "logs", ["id-1"], "GET /workspace/conversations/id-1/observations"],
  ["workspace", "pause", ["id-1"], "POST /workspace/workforce/agents/id-1/control"],
  ["workspace", "resume", ["id-1"], "POST /workspace/workforce/agents/id-1/control"],
  ["workspace", "delete", ["id-1"], "DELETE /workspace/workforce/agents/id-1"],
  ["studio", "schedules.get", ["id-1"], "GET /studio/v1/crons/id-1"],
  ["studio", "schedules.update", ["id-1"], "PATCH /studio/v1/crons/id-1"],
  ["studio", "schedules.runNow", ["id-1"], "POST /studio/v1/crons/id-1/run"],
  ["studio", "schedules.delete", ["id-1"], "DELETE /studio/v1/crons/id-1"],
  ["studio", "get", ["id-1"], "GET /studio/v1/assistants/id-1"],
  ["studio", "deploy", ["id-1"], "GET /studio/v1/assistants/id-1"],
  ["studio", "getRun", ["id-1"], "GET /studio/v1/runs/id-1"],
  ["studio", "logs", ["id-1"], "GET /studio/v1/runs/id-1"],
  ["studio", "fork", ["id-1"], "POST /studio/v1/runs/id-1/fork"],
  ["studio", "approve", ["id-1"], "POST /studio/v1/approvals/id-1/decide"],
  ["studio", "reject", ["id-1", { reason: "r" }], "POST /studio/v1/approvals/id-1/decide"],
  ["studio", "pause", ["id-1"], "POST /studio/v1/runs/id-1/pause"],
  ["studio", "resume", ["id-1"], "POST /studio/v1/runs/id-1/resume"],
  ["studio", "delete", ["id-1"], "DELETE /studio/v1/assistants/id-1"],
];

/** `args` with the id `from` (or every id) replaced by `to`. */
const withId = (args: readonly unknown[], from: RegExp, to: string): readonly unknown[] =>
  JSON.parse(JSON.stringify(args).replace(from, JSON.stringify(to))) as unknown[];
const EVERY_ID = /"id-\d"/g;
const doubled = (request: string): string => request.replace(/id-\d/g, "%252e%252e");

interface Outcome {
  readonly sent: readonly string[];
  readonly error: unknown;
}

function wire(): { readonly sent: string[]; readonly fetch: typeof globalThis.fetch } {
  const sent: string[] = [];
  return {
    sent,
    fetch: (async (url: string | URL, init?: RequestInit) => {
      sent.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
      return Response.json({ error: { code: "not_found", message: "x" } }, { status: 404 });
    }) as typeof globalThis.fetch,
  };
}

async function call(
  client: unknown,
  method: string,
  args: readonly unknown[],
  sent: readonly string[],
): Promise<Outcome> {
  const names = method.split(".");
  const owner = names
    .slice(0, -1)
    .reduce((value, name) => (value as Record<string, unknown>)[name], client) as Record<
    string,
    (...input: readonly unknown[]) => unknown
  >;
  try {
    const result = owner[names.at(-1)!]!(...args) as PromiseLike<unknown> &
      Partial<AsyncIterable<unknown>>;
    const value = typeof result.then === "function" ? await result : result;
    if (typeof (value as Partial<AsyncIterable<unknown>>)[Symbol.asyncIterator] === "function") {
      for await (const _part of value as AsyncIterable<unknown>) break;
    }
  } catch (error) {
    return { sent, error };
  }
  return { sent, error: undefined };
}

const remote = (method: string, args: readonly unknown[]): Promise<Outcome> => {
  const { sent, fetch } = wire();
  return call(
    connect("https://agent.example.test", { token: "test-token", fetch }),
    method,
    args,
    sent,
  );
};
const fleet = (
  mode: "console" | "workspace" | "studio",
  method: string,
  args: readonly unknown[],
): Promise<Outcome> => {
  const { sent, fetch } = wire();
  return call(
    createFleetClient({
      baseUrl: "https://fleet.example.test",
      apiKey: "test-key",
      mode,
      fetch,
    } as never),
    method,
    args,
    sent,
  );
};

async function expectRefusals(
  args: readonly unknown[],
  send: (args: readonly unknown[]) => Promise<Outcome>,
): Promise<void> {
  for (const [id] of JSON.stringify(args).matchAll(EVERY_ID)) {
    for (const bad of ["", ".", ".."]) {
      const { sent, error } = await send(withId(args, new RegExp(id), bad));
      expect(error, `${id} = ${JSON.stringify(bad)}`).toMatchObject({ code: "invalid_request" });
      expect(sent).toEqual([]);
    }
  }
}

describe("ids in connect() request paths", () => {
  it.each(remoteRows)("%s %j sends %s", async (method, args, request) => {
    expect((await remote(method, args)).sent[0]).toBe(request);
  });

  it.each(remoteRows)('%s refuses an id that is empty, "." or ".."', async (method, args) => {
    await expectRefusals(args, (input) => remote(method, input));
  });

  // A prompt tag is a word: "%2e%2e" is refused too.
  it.each(remoteRows.filter(([method]) => method !== "prompts.tag" && method !== "prompts.untag"))(
    "%s encodes an id that is already percent-encoded again",
    async (method, args, request) => {
      expect((await remote(method, withId(args, EVERY_ID, "%2e%2e"))).sent[0]).toBe(
        doubled(request),
      );
    },
  );
});

describe("ids in fleet request paths", () => {
  it.each(fleetRows)("%s %s %j sends %s", async (mode, method, args, request) => {
    expect((await fleet(mode, method, args)).sent[0]).toBe(request);
  });

  it.each(fleetRows)(
    '%s %s refuses an id that is empty, "." or ".."',
    async (mode, method, args) => {
      await expectRefusals(args, (input) => fleet(mode, method, input));
    },
  );

  it.each(fleetRows)(
    "%s %s encodes an id that is already percent-encoded again",
    async (mode, method, args, request) => {
      expect((await fleet(mode, method, withId(args, EVERY_ID, "%2e%2e"))).sent[0]).toBe(
        doubled(request),
      );
    },
  );
});

describe("ids in remoteGraph request paths", () => {
  const graphs: readonly (readonly [
    name: string,
    request: string,
    run: (id: string, fetch: typeof globalThis.fetch) => unknown,
  ])[] = [
    [
      "graphId",
      "GET /studio/v1/presets/id-1",
      (id, fetch) =>
        remoteGraph(connect("https://agent.example.test", { token: "test-token", fetch }), {
          graphId: id,
        }).invoke({}),
    ],
    [
      "assistant (invoke)",
      "GET /studio/v1/presets/id-1",
      (id, fetch) =>
        remoteGraph(connect("https://agent.example.test", { token: "test-token", fetch }), {
          assistant: id,
        }).invoke({}),
    ],
    [
      "assistant (getGraph)",
      "GET /studio/v1/presets/id-1",
      (id, fetch) =>
        remoteGraph(connect("https://agent.example.test", { token: "test-token", fetch }), {
          assistant: id,
        }).getGraph(),
    ],
    [
      "thread_id",
      "GET /studio/v1/threads/id-1/history",
      (id, fetch) =>
        remoteGraph(connect("https://agent.example.test", { token: "test-token", fetch }), {
          entry: "support",
        }).getStateHistory({ configurable: { thread_id: id } }),
    ],
  ];

  it.each(graphs)("%s", async (_name, request, run) => {
    const good = wire();
    await Promise.resolve(run("id-1", good.fetch)).catch(() => undefined);
    expect(good.sent[0]).toBe(request);
    for (const bad of ["", ".", ".."]) {
      const { sent, fetch } = wire();
      await expect((async () => run(bad, fetch))(), JSON.stringify(bad)).rejects.toMatchObject({
        code: "invalid_request",
      });
      expect(sent).toEqual([]);
    }
  });
});

describe("request paths in the source", () => {
  /** Lines that may call `encodeURIComponent`: the segment helpers, query strings, and text that is never a URL. A new request path uses a helper. */
  const ENCODERS: Readonly<Record<string, readonly string[]>> = {
    "fleet.ts": ["return encodeURIComponent(value);", "set.add(encodeURIComponent(s));"],
    "remote/as-tool.ts": [
      'const key = [name, runId, call].map((part) => encodeURIComponent(part)).join(":");',
    ],
    "remote/client.ts": [
      "const parts = [...(checkpointId === undefined ? [] : [`checkpointId=${encodeURIComponent(checkpointId)}`]),",
      '...(namespace === undefined ? [] : [`checkpointNs=${encodeURIComponent(namespace)}`]), ...(subgraphs === true ? ["subgraphs=true"] : [])];',
      'try { encodeURIComponent(id); } catch { throw invalid("threads.prune requires well-formed Unicode ids."); }',
      "try { encodeURIComponent(value); } catch { throw invalid(`${name} requires ${field} to be well-formed Unicode.`); }",
      "const enc = (value: string): string => encodeURIComponent(value);",
      "return get(`${path}/versions/${enc(String(version))}`, options.signal);",
    ],
    "remote/datasets-bulk.ts": [
      "&& observation.location === `/studio/v1/datasets/${encodeURIComponent(dataset)}`);",
    ],
    "remote/memory.ts": ["return encodeURIComponent(id);"],
    "remote/prompts.ts": [
      "return encodeURIComponent(value);",
      'const page: RemotePromptVersionList = await transport.get(`${path}/versions?limit=200${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`, signal);',
    ],
    "remote/run-feedback.ts": [
      "try { return encodeURIComponent(value); } catch { throw invalid(`${name} must be well-formed Unicode.`); }",
      'if (given("key") !== undefined) query.push(`key=${encodeURIComponent(key(given("key")))}`);',
      "query.push(`cursor=${encodeURIComponent(cursor)}`);",
    ],
  };
  /** Names that may follow a "/" in a template without a helper: route words the callers pass as literals, and helper results. */
  const PLAIN: Readonly<Record<string, readonly string[]>> = {
    "fleet.ts": ["action", "path"],
    "remote/client.ts": ["record", "route", "segment"],
    "remote/memory.ts": ["segment"],
  };

  function unguarded(file: string, source: string): string[] {
    const found: string[] = [];
    for (const line of source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split("\n")
      .map((text) => text.trim())) {
      if (line.startsWith("//") || ENCODERS[file]?.includes(line)) continue;
      if (line.includes("encodeURIComponent")) found.push(`${file}: ${line}`);
      for (const [, value] of line.matchAll(/\/\$\{([^}]*)\}/g)) {
        if (
          /^(?:seg|idSegment|datasetSegment|tagSegment|segment)\(/.test(value!) ||
          PLAIN[file]?.includes(value!)
        )
          continue;
        found.push(`${file}: ${line}`);
      }
    }
    return found;
  }

  it("puts every value in a path through a segment helper", () => {
    const directory = fileURLToPath(new URL(".", import.meta.url));
    const files = readdirSync(directory, { recursive: true, encoding: "utf8" })
      .map((file) => file.replaceAll("\\", "/"))
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"));
    expect(files).toContain("remote/client.ts");
    expect(
      files.flatMap((file) => unguarded(file, readFileSync(`${directory}/${file}`, "utf8"))),
    ).toEqual([]);
  });

  it("reports a path built without one", () => {
    for (const line of [
      "get(`/studio/v1/things/${encodeURIComponent(id)}`)",
      "get(`/studio/v1/things/${enc(id)}`)",
      "get(`/studio/v1/things/${id}`)",
    ]) {
      expect(unguarded("remote/new.ts", line).length, line).toBeGreaterThan(0);
    }
    expect(unguarded("remote/new.ts", 'get(`/studio/v1/things/${idSegment(id, "id")}`)')).toEqual(
      [],
    );
  });
});
