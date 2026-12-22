import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { StudioClient, StudioClientError } from "./client.js";
import { isRequestPath } from "./request-path.js";
import { StudioStreamRefused, type StudioEventStream } from "./sse.js";

// An id of "", "." or ".." cannot be sent as one URL path segment (the URL parser drops it), so it is refused before any request.
const BAD = ["", ".", ".."];

/** Each method, its arguments and the request they make; "id-1" and "id-2" stand for the caller's ids. */
const ROWS: ReadonlyArray<readonly [string, readonly unknown[], string]> = [
  ["entry", ["id-1"], "GET /studio/v1/entries/id-1"],
  ["entryGraph", ["id-1"], "GET /studio/v1/entries/id-1/graph"],
  ["entrySchemas", ["id-1"], "GET /studio/v1/entries/id-1/schemas"],
  ["entrySubgraphs", ["id-1"], "GET /studio/v1/entries/id-1/subgraphs"],
  ["entryHandoffs", ["id-1"], "GET /studio/v1/entries/id-1/handoffs"],
  ["getThread", ["id-1"], "GET /studio/v1/threads/id-1"],
  ["updateThread", ["id-1"], "PATCH /studio/v1/threads/id-1"],
  ["eraseDeploymentData", ["id-1"], "DELETE /studio/v1/deployments/id-1/data"],
  ["deleteThread", ["id-1"], "DELETE /studio/v1/threads/id-1"],
  ["threadRuns", ["id-1"], "GET /studio/v1/threads/id-1/runs"],
  ["threadState", ["id-1"], "GET /studio/v1/threads/id-1/state"],
  ["threadHistory", ["id-1"], "GET /studio/v1/threads/id-1/history"],
  ["queryThreadHistory", ["id-1"], "POST /studio/v1/threads/id-1/history"],
  ["runOnThread", ["id-1"], "POST /studio/v1/threads/id-1/runs"],
  ["addRunFeedback", ["id-1", { key: "k", score: 1 }], "POST /studio/v1/runs/id-1/feedback"],
  ["listRunFeedback", ["id-1"], "GET /studio/v1/runs/id-1/feedback"],
  ["deleteRunFeedback", ["id-1", "id-2"], "DELETE /studio/v1/runs/id-1/feedback/id-2"],
  ["listPromptVersions", ["id-1"], "GET /studio/v1/prompts/id-1/versions"],
  ["getPromptVersion", ["id-1", "id-2"], "GET /studio/v1/prompts/id-1/versions/id-2"],
  ["listPromptTags", ["id-1"], "GET /studio/v1/prompts/id-1/tags"],
  ["getPromptTag", ["id-1", "id-2"], "GET /studio/v1/prompts/id-1/tags/id-2"],
  ["setPromptTag", ["id-1", "id-2", "x"], "PUT /studio/v1/prompts/id-1/tags/id-2"],
  ["deletePromptTag", ["id-1", "id-2"], "DELETE /studio/v1/prompts/id-1/tags/id-2"],
  ["getProject", ["id-1"], "GET /studio/v1/projects/id-1"],
  ["deleteProject", ["id-1"], "DELETE /studio/v1/projects/id-1"],
  ["restoreProject", ["id-1"], "POST /studio/v1/projects/id-1/restore"],
  ["getRun", ["id-1"], "GET /studio/v1/runs/id-1"],
  ["getRunFile", ["id-1", 0], "GET /studio/v1/runs/id-1/files/0"],
  ["getRunRequest", ["id-1"], "GET /studio/v1/runs/id-1"],
  ["deleteRun", ["id-1"], "DELETE /studio/v1/runs/id-1"],
  ["getRunMemory", ["id-1"], "GET /studio/v1/runs/id-1/memory"],
  ["createRunMemory", ["id-1"], "POST /studio/v1/runs/id-1/memory"],
  ["updateRunMemory", ["id-1", "id-2"], "PATCH /studio/v1/runs/id-1/memory/id-2"],
  ["deleteRunMemory", ["id-1", "id-2"], "DELETE /studio/v1/runs/id-1/memory/id-2"],
  ["listRunStoreNamespaces", ["id-1"], "GET /studio/v1/runs/id-1/memory/store/namespaces"],
  ["searchRunStore", ["id-1"], "GET /studio/v1/runs/id-1/memory/store/items"],
  ["getRunStoreItem", ["id-1", ["a"], "k"], "GET /studio/v1/runs/id-1/memory/store/item"],
  ["putRunStoreItem", ["id-1"], "PUT /studio/v1/runs/id-1/memory/store/item"],
  ["deleteRunStoreItem", ["id-1", ["a"], "k"], "DELETE /studio/v1/runs/id-1/memory/store/item"],
  ["join", ["id-1"], "GET /studio/v1/runs/id-1/join"],
  ["cancel", ["id-1"], "POST /studio/v1/runs/id-1/cancel"],
  ["pauseRun", ["id-1"], "POST /studio/v1/runs/id-1/pause"],
  ["resumePaused", ["id-1"], "POST /studio/v1/runs/id-1/resume"],
  ["steer", ["id-1"], "POST /studio/v1/runs/id-1/steer"],
  ["rerun", ["id-1"], "POST /studio/v1/runs/id-1/rerun"],
  ["continueRun", ["id-1"], "POST /studio/v1/runs/id-1/continue"],
  ["resume", ["id-1"], "POST /studio/v1/runs/id-1/resume"],
  ["runState", ["id-1"], "GET /studio/v1/runs/id-1/state"],
  ["checkpoints", ["id-1"], "GET /studio/v1/runs/id-1/checkpoints"],
  ["checkpoint", ["id-1", "id-2"], "GET /studio/v1/runs/id-1/checkpoints/id-2"],
  [
    "listThreadSubgraphCheckpoints",
    ["id-1", "id-2"],
    "GET /studio/v1/threads/id-1/checkpoints/id-2/subgraphs",
  ],
  ["previewFork", ["id-1"], "POST /studio/v1/runs/id-1/fork"],
  ["fork", ["id-1"], "POST /studio/v1/runs/id-1/fork"],
  ["updateThreadState", ["id-1"], "POST /studio/v1/threads/id-1/state"],
  ["seedThread", ["id-1"], "POST /studio/v1/threads/id-1/seed"],
  ["copyThread", ["id-1"], "POST /studio/v1/threads/id-1/copy"],
  ["nodeSource", ["id-1", "id-2"], "GET /studio/v1/entries/id-1/nodes/id-2/source"],
  ["saveNodeSource", ["id-1", "id-2"], "PUT /studio/v1/entries/id-1/nodes/id-2/source"],
  ["undoNodeSource", ["id-1", "id-2"], "POST /studio/v1/entries/id-1/nodes/id-2/source/undo"],
  ["runDrift", ["id-1"], "GET /studio/v1/runs/id-1/drift"],
  ["chat", ["id-1"], "GET /studio/v1/threads/id-1/chat"],
  ["sendChatMessage", ["id-1"], "POST /studio/v1/threads/id-1/chat/messages"],
  ["editChatMessage", ["id-1", "id-2"], "POST /studio/v1/threads/id-1/chat/turns/id-2/edit"],
  ["retryChatReply", ["id-1", "id-2"], "POST /studio/v1/threads/id-1/chat/replies/id-2/retry"],
  ["presets", ["id-1"], "GET /studio/v1/entries/id-1/presets"],
  ["createPreset", ["id-1"], "POST /studio/v1/entries/id-1/presets"],
  ["setDefaultPreset", ["id-1"], "POST /studio/v1/entries/id-1/presets/default"],
  ["addTeamMember", ["id-1"], "POST /studio/v1/entries/id-1/team"],
  ["preset", ["id-1"], "GET /studio/v1/presets/id-1"],
  ["deletePreset", ["id-1"], "DELETE /studio/v1/presets/id-1"],
  ["createPresetVersion", ["id-1"], "POST /studio/v1/presets/id-1/versions"],
  ["updatePreset", ["id-1"], "PATCH /studio/v1/presets/id-1"],
  ["activatePresetVersion", ["id-1"], "POST /studio/v1/presets/id-1/activate"],
  ["presetDiff", ["id-1"], "GET /studio/v1/presets/id-1/diff"],
  ["dataset", ["id-1"], "GET /studio/v1/datasets/id-1"],
  ["datasetVersions", ["id-1"], "GET /studio/v1/datasets/id-1/versions"],
  ["datasetVersion", ["id-1", "id-2"], "GET /studio/v1/datasets/id-1/versions/id-2"],
  ["deleteDataset", ["id-1"], "DELETE /studio/v1/datasets/id-1"],
  ["addDatasetRow", ["id-1"], "POST /studio/v1/datasets/id-1/rows"],
  ["addDatasetRows", ["id-1"], "POST /studio/v1/datasets/id-1/rows:bulk"],
  ["deleteDatasetRow", ["id-1", "id-2"], "DELETE /studio/v1/datasets/id-1/rows/id-2"],
  ["updateDatasetRow", ["id-1", "id-2"], "PATCH /studio/v1/datasets/id-1/rows/id-2"],
  ["previewDatasetRow", ["id-1", { nodeId: "n" }], "GET /studio/v1/runs/id-1/test-row"],
  ["experiment", ["id-1"], "GET /studio/v1/experiments/id-1"],
  ["compareExperiments", ["id-1", "b"], "GET /studio/v1/experiments/id-1/compare"],
  ["cancelExperiment", ["id-1"], "POST /studio/v1/experiments/id-1/cancel"],
  ["deleteExperiment", ["id-1"], "DELETE /studio/v1/experiments/id-1"],
  ["getLocalDeployment", ["id-1"], "GET /studio/v1/deployments/id-1"],
  ["listLocalDeploymentEvents", ["id-1"], "GET /studio/v1/deployments/id-1/events"],
  ["getScriptRun", ["id-1"], "GET /studio/v1/script-runs/id-1"],
  ["listScriptRunEvents", ["id-1"], "GET /studio/v1/script-runs/id-1/events"],
  ["getApproval", ["id-1"], "GET /studio/v1/approvals/id-1"],
  ["decideApproval", ["id-1"], "POST /studio/v1/approvals/id-1/decide"],
  ["runs.listEvaluations", ["id-1"], "GET /studio/v1/runs/id-1/evaluations"],
  ["shares.create", ["id-1"], "POST /studio/v1/runs/id-1/share"],
  ["shares.status", ["id-1"], "GET /studio/v1/runs/id-1/share"],
  ["shares.list", ["id-1"], "GET /studio/v1/runs/id-1/shares"],
  ["shares.revoke", ["id-1"], "DELETE /studio/v1/runs/id-1/share"],
  ["annotationQueues.get", ["id-1"], "GET /studio/v1/annotation-queues/id-1"],
  ["annotationQueues.delete", ["id-1"], "DELETE /studio/v1/annotation-queues/id-1"],
  ["annotationQueues.addRuns", ["id-1", ["r"]], "POST /studio/v1/annotation-queues/id-1/items"],
  ["annotationQueues.listItems", ["id-1"], "GET /studio/v1/annotation-queues/id-1/items"],
  ["annotationQueues.claim", ["id-1"], "POST /studio/v1/annotation-queues/id-1/next"],
  [
    "annotationQueues.removeItem",
    ["id-1", "id-2"],
    "DELETE /studio/v1/annotation-queues/id-1/items/id-2",
  ],
  ["evaluators.get", ["id-1"], "GET /studio/v1/evaluators/id-1"],
  ["evaluators.getVersion", ["id-1", 1], "GET /studio/v1/evaluators/id-1/versions/1"],
  ["evaluators.remove", ["id-1"], "DELETE /studio/v1/evaluators/id-1"],
];

type Methods = Record<string, (...args: readonly unknown[]) => Promise<unknown>>;

function client() {
  const sent: string[] = [];
  const fetch = async (input: unknown, init?: RequestInit) => {
    sent.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`);
    return Response.json({});
  };
  return {
    sent,
    client: new StudioClient({
      baseUrl: "http://studio.example.test/base",
      token: "test-token",
      fetch,
    }),
  };
}

/** The answers are empty, so a method may still fail on them; only what it sent matters here. */
async function send(
  method: string,
  args: readonly unknown[],
): Promise<{ sent: string[]; error: unknown }> {
  const { sent, client: api } = client();
  const [group, name] = method.includes(".") ? method.split(".") : [undefined, method];
  const target = (
    group === undefined ? api : (api as unknown as Record<string, unknown>)[group]
  ) as Methods;
  let error: unknown;
  try {
    await target[name!]!(...args);
  } catch (caught) {
    error = caught;
  }
  return { sent, error };
}
const withId = (args: readonly unknown[], from: string, to: string) =>
  args.map((arg) => (arg === from ? to : arg));

describe("ids in Studio request paths", () => {
  it.each(ROWS)("%s", async (method, args, request) => {
    const usual = request.replace(" ", " /base");
    expect((await send(method, args)).sent).toEqual([usual]);
    for (const id of ["id-1", "id-2"].filter((name) => request.includes(name))) {
      expect((await send(method, withId(args, id, "%2e%2e"))).sent).toEqual([
        usual.replace(id, "%252e%252e"),
      ]);
      for (const bad of BAD) {
        const { sent, error } = await send(method, withId(args, id, bad));
        expect(sent, `${id}=${JSON.stringify(bad)}`).toEqual([]);
        expect(error).toBeInstanceOf(StudioClientError);
        expect(error).toMatchObject({ status: 400, code: "invalid_request" });
      }
    }
  });

  it.each([
    [
      "streamRun",
      (api: StudioClient, id: string) => api.streamRun(id, { onFrame: () => undefined }),
      "runs",
    ],
    [
      "streamRunModes",
      (api: StudioClient, id: string) =>
        api.streamRunModes(id, ["values"], { onFrame: () => undefined }),
      "runs",
    ],
    [
      "streamThread",
      (api: StudioClient, id: string) => api.streamThread(id, { onFrame: () => undefined }),
      "threads",
    ],
  ] as ReadonlyArray<
    readonly [string, (api: StudioClient, id: string) => StudioEventStream, string]
  >)("%s", async (_name, open, kind) => {
    const { sent, client: api } = client();
    const usable = open(api, "id-1");
    await Promise.race([
      usable.done.catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 20)),
    ]);
    usable.close();
    expect(sent[0]).toBe(`GET /base/studio/v1/${kind}/id-1/stream`);
    const refusing = client();
    for (const bad of BAD)
      await expect(open(refusing.client, bad).done, JSON.stringify(bad)).rejects.toThrow(
        StudioStreamRefused,
      );
    expect(refusing.sent).toEqual([]);
  });

  it("reads only the path, and only whole segments", () => {
    for (const path of [
      "/studio/v1/runs/a.b",
      "/studio/v1/runs/...",
      "/studio/v1/runs/%252e%252e",
      "/studio/v1/runs?q=../..",
      "https://studio.example.test/a/b#../x",
    ])
      expect(isRequestPath(path), path).toBe(true);
    for (const path of [
      "/studio/v1/runs/",
      "/studio/v1/runs/../x",
      "/studio/v1/./x",
      "/studio/v1/runs/%2E%2e",
      "https://studio.example.test/a/..",
    ])
      expect(isRequestPath(path), path).toBe(false);
  });
});

describe("requests in the source", () => {
  /** Every line of the client that sends a request. Each is behind `isRequestPath`, or passes on a request that already was. */
  const SENDERS: Readonly<Record<string, readonly string[]>> = {
    "client.ts": [
      'const response = await this.doFetch(this.base + path, withStudioToken(this.options.token, { method: "GET", headers: { accept: "*/*" } }));',
      "const response = await this.doFetch(this.base + path, withStudioToken(this.options.token, init));",
    ],
    "fetch.ts": ["return (input, init) => doFetch(input, withStudioToken(token, init));"],
    "sse.ts": [
      'const response = await doFetch(options.url, withStudioToken(options.token, { headers, signal: connection.signal, cache: "no-store" }));',
    ],
  };

  it("sends every request from a checked place", () => {
    const directory = fileURLToPath(new URL(".", import.meta.url));
    const found: Record<string, string[]> = {};
    for (const file of readdirSync(directory).filter(
      (name) => name.endsWith(".ts") && !name.endsWith(".test.ts"),
    )) {
      const lines = readFileSync(directory + file, "utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter(
          (line) =>
            !line.startsWith("//") &&
            !line.startsWith("*") &&
            /\b(?:doFetch|fetch)\(/.test(
              line.replace(
                /\(input(?:: string)?, init(?:\?: RequestInit)?\) => fetch\(input, init\)/g,
                "",
              ),
            ),
        );
      if (lines.length > 0) found[file] = lines;
    }
    expect(found).toEqual(SENDERS);
  });
});
