import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { fetchUsage, watchRun } from "./account/run-client.js";
import { checkServeChannels } from "./channels-check.js";
import { buildChatRealtimeStatus } from "./chat/realtime-status.js";
import { createOrchestrationScriptRemoteApprovals } from "./chat/orchestration-script-remote-approval.js";
import { createManagedTuiController } from "./chat/tui/managed-controller.js";
import { createWorkspaceTuiController } from "./chat/tui/workspace-controller.js";
import { delegatedWork } from "./cli-main.js";
import { delegatedWorkMailboxMaybeStreamHostedWorkerControlAnswer } from "./delegated-work-mailbox-interaction-helpers.js";
import { deployCronCommand } from "./deploy-cron.js";
import { fleetCommand } from "./fleet-command.js";
import { entryPath, versionPath } from "./hub/registry/client.js";
import {
  acknowledgeRemoteAgentMailboxDelivery,
  appendRemoteAgentMailboxDelivery,
  claimRemoteAgentMailboxDelivery,
  completeRemoteRun,
  failRemoteRun,
  getRemoteAgentMailboxSnapshot,
  getRemoteDelegatedWorkArtifactRecord,
  getRemoteWorkerRuntimeAdmissionRecord,
  tryGetRemoteAgentMailboxSession,
  tryGetRemoteAgentMailboxSnapshot,
} from "./omega-server-client.js";
import { osCommand } from "./os-command.js";
import { pathSegment } from "./path-segment.js";
import { realtimeCommand } from "./realtime-command.js";
import { runsSearchRemote } from "./runs-search-remote.js";
import { runsWatchCommand } from "./runs-watch.js";
import { runtimeSessionCommand } from "./runtime-session-command.js";
import { sandboxCommand } from "./sandbox-command.js";
import { isExpectedCliUserError } from "./telemetry/schema.js";

// A URL parser drops a "." or ".." path segment, so an id with that value would send the request to a parent route.
// Every id a command puts in a path is refused when it is "", "." or "..", and no request is sent.

const SERVER = "http://127.0.0.1:9";
const BAD = ["", ".", ".."] as const;
let sent: string[] = [];
let answer: (method: string, url: URL) => unknown = () => ({});
let directory = "";
let tokenFile = "";

const wire = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const method = init?.method ?? "GET";
  sent.push(`${method} ${url.pathname}`);
  return Response.json(answer(method, url));
}) as typeof fetch;

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "omega-path-segments-"));
  tokenFile = join(directory, "token");
  writeFileSync(tokenFile, "test-token-for-these-tests\n", { mode: 0o600 });
});
afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sent = [];
  answer = () => ({});
});

const silent = { write: () => true };
const io = { stdout: silent, stderr: silent, fetch: wire, env: { TEST_KEY: "test-value" } };

interface Outcome {
  readonly sent: readonly string[];
  /** Whether the command failed: a thrown error, or an exit code other than 0. */
  readonly refused: boolean;
  readonly error?: unknown;
}

async function outcome(run: () => unknown): Promise<Outcome> {
  sent = [];
  vi.stubGlobal("fetch", wire);
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    const code = await run();
    return { sent, refused: typeof code === "number" && code !== 0 };
  } catch (error) {
    return { sent, refused: true, error };
  }
}

/** `args` with the value at `index` replaced. */
const withId = (args: readonly string[], index: number, value: string): string[] =>
  args.map((arg, at) => (at === index ? value : arg));

/** One command line whose ids are `id-1`, `id-2`, ..., and the first request it sends. */
type Line = readonly [line: string, request: string];

async function expectLine(
  run: (args: string[]) => unknown,
  line: string,
  request: string,
  refused: readonly string[] = BAD,
): Promise<void> {
  const args = line.split(" ").map((word) => (word === "TOKEN_FILE" ? tokenFile : word));
  expect((await outcome(() => run(args))).sent[0]).toBe(request);
  for (const [index, word] of args.entries()) {
    if (!/^id-\d$/.test(word)) continue;
    for (const bad of refused) {
      const result = await outcome(() => run(withId(args, index, bad)));
      expect(result.sent, `${word} = ${JSON.stringify(bad)}`).toEqual([]);
      expect(result.refused, `${word} = ${JSON.stringify(bad)}`).toBe(true);
      if (bad !== "" && result.error !== undefined)
        expect(isExpectedCliUserError(result.error), String(result.error)).toBe(true);
    }
    const encoded = await outcome(() => run(withId(args, index, "%2e%2e")));
    expect(encoded.sent[0]).toBe(request.replace(word, "%252e%252e"));
  }
}

const osLines: readonly Line[] = [
  ["processes inspect id-1", "GET /os/processes/id-1"],
  ["processes events id-1", "GET /os/processes/id-1/events"],
  ...["pause", "resume", "stop", "kill", "retry"].map(
    (verb): Line => [`processes ${verb} id-1`, `POST /os/processes/id-1/${verb}`],
  ),
  ["promotions inspect id-1", "GET /os/promotions/id-1"],
  ["promotions rollback id-1 --reason r", "POST /os/promotions/id-1/rollback"],
  ["connectors show id-1", "GET /os/connectors/id-1"],
  ["connectors tools id-1", "GET /os/connectors/id-1/tools"],
  ["connectors connect id-1 --agent a", "POST /os/connectors/id-1/connect"],
  ["connectors test id-1", "POST /os/connectors/id-1/test"],
  ["connectors disconnect id-1 --agent a --confirm", "DELETE /os/connectors/id-1"],
  ["connectors oauth status id-1", "GET /os/connectors/id-1/oauth"],
  ["connectors oauth start id-1 --agent a", "POST /os/connectors/id-1/oauth/start"],
  ["connectors oauth remount id-1 --agent a", "POST /os/connectors/id-1/oauth/remount"],
  ["connectors oauth disconnect id-1 --agent a --confirm", "DELETE /os/connectors/id-1/oauth"],
  ["connectors api-key status id-1", "GET /os/connectors/id-1/api-key"],
  [
    "connectors api-key connect id-1 --agent a --credential-env TEST_KEY",
    "POST /os/connectors/id-1/api-key/connect",
  ],
  [
    "connectors api-key rotate id-1 --agent a --credential-env TEST_KEY",
    "POST /os/connectors/id-1/api-key/rotate",
  ],
  ["connectors api-key remount id-1 --agent a", "POST /os/connectors/id-1/api-key/remount"],
  ["connectors api-key disconnect id-1 --agent a --confirm", "DELETE /os/connectors/id-1/api-key"],
  ["channels events id-1", "GET /os/channels/id-1/events"],
  ["channels event id-1 id-2", "GET /os/channels/id-1/events/id-2"],
  ["channels subscriptions id-1", "GET /os/channels/id-1/subscriptions"],
  ["channels subscription id-1 id-2", "GET /os/channels/id-1/subscriptions/id-2"],
  ["channels deliveries id-1 id-2", "GET /os/channels/id-1/events/id-2/deliveries"],
  [
    "channels subscribe id-1 --url https://hook.example.test/",
    "POST /os/channels/id-1/subscriptions",
  ],
  [
    "channels rotate-secret id-1 id-2 --signing-secret-env TEST_KEY",
    "POST /os/channels/id-1/subscriptions/id-2/signing-secret",
  ],
  ["channels test id-1 id-2", "POST /os/channels/id-1/subscriptions/id-2/test"],
  ["channels emit id-1 id-2 --confirm", "POST /os/channels/id-1/events/id-2/emit"],
  [
    "channels redrive id-1 id-2 id-3 --confirm",
    "POST /os/channels/id-1/events/id-2/deliveries/id-3/redrive",
  ],
  ["channels disable id-1 id-2 --confirm", "DELETE /os/channels/id-1/subscriptions/id-2"],
];

/** The second id is optional: "" lists instead. */
const osOptionalIdLines: readonly Line[] = [
  ["channels schemas id-1 id-2 1", "GET /os/channels/id-1/schemas/id-2/1"],
  ["channels replays id-1 id-2", "GET /os/channels/id-1/replays/id-2"],
];

const fleetLines: readonly Line[] = [
  ["get id-1 --mode console", "GET /os/agents/id-1"],
  ["get id-1 --mode workspace", "GET /workspace/workforce/agents/id-1"],
  ["get id-1 --mode studio", "GET /studio/v1/assistants/id-1"],
  ["deploy id-1 --mode console", "POST /os/agents/id-1/deploy"],
  ["deploy id-1 --mode workspace", "POST /workspace/workforce/agents/id-1/control"],
  ["invoke id-1 --input hi --mode console", "POST /os/agents/id-1/runs"],
  ["runs id-1 --mode console", "GET /os/agents/id-1/runs"],
  ["runs id-1 --mode workspace", "GET /workspace/workforce/agents/id-1/runs"],
  ["logs id-1 --mode workspace", "GET /workspace/conversations/id-1/observations"],
  ["logs id-1 --os --mode console", "GET /os/processes/id-1/events"],
  ["logs id-1 --mode studio", "GET /studio/v1/runs/id-1"],
  ["rewind id-1 --step 1 --mode studio", "GET /studio/v1/runs/id-1/checkpoints"],
  ["rewind id-1 --step 1 --mode workspace", "GET /workspace/conversations/id-1"],
  ["fork id-1 --mode studio", "POST /studio/v1/runs/id-1/fork"],
  ["fork id-1 --mode workspace", "POST /workspace/conversations/id-1/fork"],
  ["approve id-1 --mode studio", "POST /studio/v1/approvals/id-1/decide"],
  ["approve id-1 --mode workspace", "POST /workspace/approvals/id-1"],
  ["reject id-1 --reason r --mode studio", "POST /studio/v1/approvals/id-1/decide"],
  ["reject id-1 --reason r --mode workspace", "POST /workspace/approvals/id-1"],
  ["pause id-1 --process --mode console", "POST /os/processes/id-1/pause"],
  ["pause id-1 --run --mode studio", "POST /studio/v1/runs/id-1/pause"],
  ["pause id-1 --run --mode workspace", "POST /workspace/conversations/id-1/pause"],
  ["resume id-1 --mode console", "POST /os/agents/id-1/resume"],
  ["resume id-1 --workspace --mode workspace", "POST /workspace/workforce/agents/id-1/control"],
  ["trigger fire id-1 --secret s --payload {}", "POST /workspace/triggers/id-1/events"],
  ["trigger receipts id-1", "GET /workspace/triggers/id-1/receipts"],
  ["trigger rotate id-1", "POST /workspace/triggers/id-1/rotate"],
  ["trigger delete id-1", "DELETE /workspace/triggers/id-1"],
  ["schedule run id-1 --mode workspace", "POST /workspace/schedules/id-1/run"],
  ["schedule run id-1 --mode studio", "POST /studio/v1/crons/id-1/run"],
  ["schedule delete id-1 --mode workspace", "DELETE /workspace/schedules/id-1"],
  ["schedule delete id-1 --mode studio", "DELETE /studio/v1/crons/id-1"],
  ["delete id-1 --mode console", "DELETE /os/agents/id-1"],
  ["delete id-1 --mode workspace", "DELETE /workspace/workforce/agents/id-1"],
  ["delete id-1 --mode studio", "DELETE /studio/v1/assistants/id-1"],
];

const realtimeLines: readonly Line[] = [
  ["get id-1", "GET /realtime/sessions/id-1"],
  ["events id-1", "GET /realtime/sessions/id-1/events"],
  ["replay id-1", "GET /realtime/sessions/id-1/replay"],
  ["turn id-1", "POST /realtime/sessions/id-1/turn"],
  ["close id-1", "POST /realtime/sessions/id-1/close"],
];

const cronLines: readonly Line[] = [
  ["create --thread id-1 --schedule @hourly --input {}", "POST /studio/v1/threads/id-1/crons"],
  ["pause id-1", "PATCH /studio/v1/crons/id-1"],
  ["resume id-1", "PATCH /studio/v1/crons/id-1"],
  ["run id-1", "POST /studio/v1/crons/id-1/run"],
  ["delete id-1 --yes", "DELETE /studio/v1/crons/id-1"],
];

const delegatedWorkLines: readonly Line[] = [
  ["dispatch-run-eval id-1", "POST /delegated-work-artifacts/id-1/dispatch-run-eval"],
  ["worker-pool-eval id-1", "POST /delegated-work-artifacts/id-1/worker-pool-eval"],
  ["review id-1", "POST /delegated-work-artifacts/id-1/review"],
  ["merge id-1 --review-record-id r", "POST /delegated-work-artifacts/id-1/merge"],
  ["rest id-1", "POST /delegated-work-artifacts/id-1/rest"],
  ["team-optimization-memory id-1", "POST /delegated-work-artifacts/id-1/memory"],
  ["responder-policy-optimization-memory id-1", "POST /delegated-work-artifacts/id-1/memory"],
];

describe("ids in command request paths", () => {
  const os = (args: string[]) =>
    osCommand(args, { ...io, env: { ...io.env, OMEGA_OS_URL: SERVER } });
  it.each(osLines)("omega os %s", (line, request) => expectLine(os, line, request));
  it.each(osOptionalIdLines)("omega os %s", (line, request) =>
    expectLine(os, line, request, [".", ".."]),
  );
  it.each(fleetLines)("omega fleet %s", (line, request) =>
    expectLine(
      (args) => fleetCommand([...args, "--url", SERVER, "--api-key", "test-key"], io),
      line,
      request,
    ),
  );
  it.each(realtimeLines)("omega realtime %s", (line, request) =>
    expectLine((args) => realtimeCommand([...args, "--server", SERVER], io), line, request),
  );
  it("omega runtime-session get id-1", () =>
    expectLine(
      (args) => runtimeSessionCommand([...args, "--server", SERVER], io),
      "get id-1",
      "GET /runtime-sessions/id-1",
    ));
  it.each(cronLines)("omega deploy cron %s", (line, request) =>
    expectLine(
      (args) =>
        deployCronCommand([...args, "--url", SERVER, "--token-file", tokenFile], {
          print: () => undefined,
          printError: () => undefined,
          env: {},
        }),
      line,
      request,
    ),
  );
  it.each(delegatedWorkLines)("omega delegated-work %s", (line, request) =>
    expectLine((args) => delegatedWork([...args, "--server", SERVER]), line, request),
  );
});

describe("ids in client request paths", () => {
  const auth = { enabled: false, headers: {} };
  const token = { reveal: () => "test-token" } as never;
  const calls: readonly (readonly [name: string, request: string, run: (id: string) => unknown])[] =
    [
      [
        "completeRemoteRun",
        "POST /runs/id-1/complete",
        (id) => completeRemoteRun(SERVER, auth, id, {} as never, {}),
      ],
      [
        "failRemoteRun",
        "POST /runs/id-1/fail",
        (id) => failRemoteRun(SERVER, auth, id, "x" as never, {} as never),
      ],
      [
        "getRemoteAgentMailboxSnapshot",
        "GET /agent-mailboxes/id-1",
        (id) => getRemoteAgentMailboxSnapshot(SERVER, auth, id),
      ],
      [
        "tryGetRemoteAgentMailboxSnapshot",
        "GET /agent-mailboxes/id-1",
        (id) => tryGetRemoteAgentMailboxSnapshot(SERVER, auth, id),
      ],
      [
        "tryGetRemoteAgentMailboxSession",
        "GET /agent-mailboxes/id-1",
        (id) => tryGetRemoteAgentMailboxSession(SERVER, auth, id),
      ],
      [
        "appendRemoteAgentMailboxDelivery",
        "POST /agent-mailboxes/id-1/deliveries",
        (id) => appendRemoteAgentMailboxDelivery(SERVER, auth, id, {}),
      ],
      [
        "claimRemoteAgentMailboxDelivery",
        "POST /agent-mailboxes/id-1/claim",
        (id) => claimRemoteAgentMailboxDelivery(SERVER, auth, id, {} as never),
      ],
      [
        "acknowledgeRemoteAgentMailboxDelivery",
        "POST /agent-mailbox-deliveries/id-1/ack",
        (id) => acknowledgeRemoteAgentMailboxDelivery(SERVER, auth, id, {}),
      ],
      [
        "getRemoteDelegatedWorkArtifactRecord",
        "GET /delegated-work-artifacts/id-1",
        (id) => getRemoteDelegatedWorkArtifactRecord(SERVER, auth, id),
      ],
      [
        "getRemoteWorkerRuntimeAdmissionRecord",
        "GET /worker-runtime-admissions/id-1",
        (id) => getRemoteWorkerRuntimeAdmissionRecord(SERVER, auth, id),
      ],
      [
        "watchRun",
        "GET /workspace/conversations/id-1",
        (id) => watchRun(SERVER, token, id, wire, { timeoutMs: 0 }),
      ],
      [
        "fetchUsage",
        "GET /billing/accounts/id-1/usage/attribution",
        (id) => fetchUsage(SERVER, token, id, wire),
      ],
      [
        "hosted worker-control stream",
        "GET /agent-mailboxes/id-1/events",
        (id) =>
          delegatedWorkMailboxMaybeStreamHostedWorkerControlAnswer(
            {
              args: ["--worker-control-stream-server"],
              serverUrl: SERVER,
              auth,
              session: { id },
              delivery: { id: "d" },
              workerEvent: { kind: "question" },
              workerEventDelivery: { id: "e", sequence: 1 },
              claimerId: "c",
              claimerKind: "k",
              controlFilePath: "x",
            } as never,
            { hasFlag: (args: readonly string[], flag: string) => args.includes(flag) } as never,
          ),
      ],
      [
        "workspace terminal: transcript",
        "GET /workspace/conversations/id-1",
        (id) =>
          createWorkspaceTuiController({ baseUrl: SERVER, fetch: wire } as never)
            .loadSessionTranscript!(id),
      ],
      [
        "workspace terminal: attach",
        "GET /workspace/conversations/id-1",
        (id) =>
          createWorkspaceTuiController({ baseUrl: SERVER, fetch: wire } as never).attachSession!(
            id,
          ),
      ],
      [
        "workspace terminal: approval",
        "POST /workspace/approvals/id-1",
        (id) =>
          createWorkspaceTuiController({ baseUrl: SERVER, fetch: wire } as never).resolveApproval(
            id,
            "once",
          ),
      ],
    ];

  it.each(calls)("%s sends %s", async (_name, request, run) => {
    expect((await outcome(() => run("id-1"))).sent[0]).toBe(request);
    for (const bad of BAD) {
      const result = await outcome(() => run(bad));
      expect(result.sent, JSON.stringify(bad)).toEqual([]);
      expect(result.refused, JSON.stringify(bad)).toBe(true);
    }
    expect((await outcome(() => run("%2e%2e"))).sent[0]).toBe(
      request.replace("id-1", "%252e%252e"),
    );
  });

  it("the Hub registry paths", () => {
    expect(versionPath("id-1", "id-2", "1.0.0")).toBe("/entries/id-1/id-2/versions/1.0.0");
    for (const bad of BAD) {
      expect(() => entryPath(bad, "n")).toThrow();
      expect(() => entryPath("p", bad)).toThrow();
      expect(() => versionPath("p", "n", bad)).toThrow();
    }
  });

  it("a refused id is a usage error that names neither the id nor a URL", () => {
    try {
      pathSegment("..");
      expect.unreachable();
    } catch (error) {
      expect(isExpectedCliUserError(error)).toBe(true);
      expect((error as Error).message).toBe(
        'An id in a request path must not be empty, "." or "..".',
      );
    }
  });
});

describe("ids that arrive in an answer or a file", () => {
  it("chat /realtime reports a refused session id without a request", async () => {
    const status = (id: string) =>
      buildChatRealtimeStatus({
        workspaceRoot: directory,
        commandArgs: ["--live", "--server", SERVER, "--session", id],
        env: {},
        fetch: wire,
      } as never);
    await outcome(() => status("id-1"));
    expect(sent).toContain("GET /realtime/sessions/id-1");
    for (const bad of [".", ".."]) {
      await outcome(() => status(bad));
      expect(sent).toEqual([]);
    }
  });

  it.each(["whatsapp", "teams"] as const)("omega channels check: %s", async (kind) => {
    const entry = (id: string) => ({
      [kind]: [
        {
          entryId: "e",
          phoneNumberId: id,
          tenantId: id,
          appId: "a",
          accessTokenRef: { env: "TEST_KEY" },
          appPasswordRef: { env: "TEST_KEY" },
        },
      ],
    });
    await checkServeChannels(entry("id-1") as never, io.env, wire);
    expect(sent.join()).toContain("/id-1");
    for (const bad of BAD) {
      sent = [];
      expect((await checkServeChannels(entry(bad) as never, io.env, wire))[0]).toMatchObject({
        status: "failed",
        reason: "identity_mismatch",
      });
      expect(sent).toEqual([]);
    }
  });

  it("a script approval id", async () => {
    const register = (id: string) => {
      answer = () => ({ approval: { id } });
      const remote = createOrchestrationScriptRemoteApprovals({
        env: { OMEGA_RUNS_SERVER: SERVER, OMEGA_RUNS_TOKEN_FILE: tokenFile },
        notice: () => undefined,
        readTokenFile: () => "test-token",
        fetch: (async (input: string, init?: RequestInit) =>
          new Response(await (await wire(input, init)).text(), { status: 201 })) as never,
      } as never);
      return remote!.register({ sessionId: "s", script: "run();" } as never);
    };
    expect(await register("id-1")).toMatchObject({ id: "id-1" });
    for (const bad of BAD) expect(await register(bad)).toBeUndefined();
  });

  it('omega runs search reads no detail of a listed run "." or ".."', async () => {
    const search = async (listed: string) => {
      const sent: string[] = [];
      const server = createServer((request, response) => {
        const path = new URL(request.url ?? "", "http://localhost").pathname;
        sent.push(path);
        response.setHeader("content-type", "application/json");
        const at = "2026-11-02T09:00:00Z";
        const run = { id: listed, workflowId: "w", status: "failed", createdAt: at, updatedAt: at };
        const list = {
          runs: [{ ...run, threadId: null, entryId: null }],
          total: 1,
          nextOffset: null,
        };
        response.end(JSON.stringify(path === "/studio/v1/runs" ? list : {}));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      onTestFinished(() => void server.close());
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const io = { stdout: () => undefined, stderr: () => undefined };
      const args = ["tokens>1", "--server", url, "--token-file", tokenFile, "--json"];
      await runsSearchRemote(args, io as never).catch(() => undefined);
      return sent;
    };
    expect(await search("id-1")).toEqual(["/studio/v1/runs", "/studio/v1/runs/id-1/trace-tree"]);
    for (const bad of [".", ".."]) expect(await search(bad)).toEqual(["/studio/v1/runs"]);
  });
  it('omega runs watch refuses a list that names a run "." or ".."', async () => {
    const row = (id: string) => ({
      id,
      workflowId: "w",
      traceId: "t",
      status: "succeeded",
      createdAt: "2026-11-02T09:00:00Z",
      updatedAt: "2026-11-02T09:00:00Z",
      lastCheckpointId: null,
      threadId: null,
      entryId: null,
    });
    let id = "";
    const server = createServer((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ runs: [row(id)], total: 1, nextOffset: null }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => void server.close());
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const watch = async (listed: string) => {
      id = listed;
      let errors = "";
      const code = await runsWatchCommand(["--once", "--server", url, "--token-file", tokenFile], {
        stdout: () => undefined,
        stderr: (text) => {
          errors += text;
        },
      });
      return { code, errors };
    };
    expect(await watch("id-1")).toEqual({ code: 0, errors: "" });
    for (const bad of BAD) {
      const { code, errors } = await watch(bad);
      expect(code, JSON.stringify(bad)).toBe(1);
      expect(errors).toContain("Invalid run response.");
    }
  });

  it("the managed terminal", async () => {
    const attach = (id: string) =>
      createManagedTuiController({ baseUrl: SERVER, fetch: wire, token: "test-token" } as never)
        .attachSession!(id);
    await outcome(() => attach("id-1"));
    const usual = [...sent];
    for (const bad of [".", ".."]) {
      await outcome(() => attach(bad));
      expect(sent.filter((request) => !usual.includes(request))).toEqual([]);
    }
  });
});

describe("omega sandbox", () => {
  const run = (...args: string[]) =>
    sandboxCommand([...args, "--provider", "omega"], {
      env: { FUTUREAGI_OMEGA_API_KEY: "test-key", OMEGA_BASE_URL: SERVER },
      apiUrls: { omega: SERVER },
      stdout: () => undefined,
      stderr: () => undefined,
    } as never);

  it("fork --snapshot", async () => {
    expect((await outcome(() => run("fork", "id-1", "--snapshot", "id-2"))).sent[0]).toBe(
      "POST /workspace/sandboxes/id-1/snapshots/id-2/restore",
    );
    for (const bad of BAD)
      expect(await outcome(() => run("fork", "id-1", "--snapshot", bad))).toMatchObject({
        sent: [],
        refused: true,
      });
  });

  it("files paths that name no file", async () => {
    const local = join(directory, "local.txt");
    writeFileSync(local, "x");
    const lines: readonly (readonly [string[], string])[] = [
      [["read", "id-1", "PATH"], "GET"],
      [["write", "id-1", "PATH", "--content", "x"], "PUT"],
      [["rm", "id-1", "PATH", "--recursive"], "DELETE"],
      [["upload", "id-1", local, "PATH"], "PUT"],
      [["download", "id-1", "PATH", local], "GET"],
    ];
    for (const [line, method] of lines) {
      const at = (path: string) =>
        outcome(() => run("files", ...line.map((word) => (word === "PATH" ? path : word))));
      expect((await at("src/a.txt")).sent[0], line[0]).toBe(
        `${method} /workspace/sandboxes/id-1/files/src/a.txt`,
      );
      for (const bad of ["", ".", "./", "././.", "/", ".."])
        expect(await at(bad), `${line[0]} ${bad}`).toMatchObject({ sent: [], refused: true });
    }
  });

  it('tunnel falls back to the port when the listed service id is ".."', async () => {
    for (const [id, target] of [
      ["id-2", "id-2"],
      ["..", "8080"],
    ] as const) {
      answer = (method) =>
        method === "GET"
          ? { services: [{ id, port: 8080 }] }
          : { url: "https://preview.example.test/" };
      expect((await outcome(() => run("tunnel", "id-1", "--port", "8080"))).sent).toContain(
        `POST /workspace/sandboxes/id-1/services/${target}/preview-token`,
      );
    }
  });
});

describe("request paths in the source", () => {
  type Listed = Readonly<Record<string, readonly string[]>>;
  /** A path as written in a template: its text and `${...}` values, up to a space, quote, bracket, comma or "?". */
  const PATH = /(?:[^\s`"'${}<>()|,;?]|\$\{[^{}`]*\})+/g;
  /** It starts with an http(s) address or a base-like variable, or has a route word before a value. */
  const REQUEST =
    /^https?:|\/[\w.:-]+\/\$\{|^\$\{(?:[^}]*(?:base|url|origin|server|endpoint)[^}]*|\w*(?:collection|route|path|api))\}\//i;
  const LOCAL = /^(?!\$\{|\/|https?:)|^\/(?:proc|tmp|run|mnt)\//;
  const HELPER = /^(?:pathSegment|segment|seg)\(/;
  /**
   * What builds a path without the helper: a template path with a value after "/", a string that ends in "/" joined with
   * "+", and any other `encodeURIComponent` that is not a `name=` query value. An `omega://` style reference and a
   * "GET /path" message are not requests. A plain value after some other variable (`${prefix}/${id}`) is not seen.
   */
  function unguarded(source: string): string[] {
    const code = source
      .split("\n")
      .map((line) => line.replace(/\/\*.*?\*\//g, "").trim())
      .filter((line) => !/^(?:\/\/|\/?\*)/.test(line))
      .join("\n")
      .replace(/[\w.-]+=\$\{encodeURIComponent\(/g, "${query(")
      .replace(/\b(?:GET|POST|PUT|PATCH|DELETE) \/[^`"'\n]*/g, "");
    const found = new Set<string>();
    let rest = code;
    for (const [path] of code.matchAll(PATH)) {
      const values = [...path.matchAll(/(?<!:\/)\/\$\{([^{}]*)\}/g)].map(([, value]) =>
        value!.trim(),
      );
      if (values.every((value) => HELPER.test(value))) continue;
      const reference = /^(?!https?:)[\w+.-]+:\/\//.test(path);
      if (
        !reference &&
        !path.includes("encodeURIComponent(") &&
        (LOCAL.test(path) || !REQUEST.test(path))
      )
        continue;
      if (!reference) found.add(path);
      rest = rest.replace(path, "");
    }
    for (const [call] of rest.matchAll(/encodeURIComponent(?:\([^()]*\)?)?/g)) found.add(call);
    for (const [joined] of code.matchAll(/["'`](?:\/|https?:)[^"'`\n]*\/["'`]\s*\+\s*[\w.]+/g))
      found.add(joined);
    return [...found];
  }
  /** Test support that ships in src. */
  const TEST_SUPPORT = new Set([
    "chat/orchestration-script-studio-recorder.test-helper.ts",
    "hub/registry/registry-test-server.ts",
  ]);
  /** A path whose id is checked first (a pattern, or a refusal of "." and ".."), or whose value is a fixed word or a number. */
  const CHECKED: Listed = {
    "approvals-command.ts": [
      "/approvals/${id}",
      "/approvals/${id}/decide",
      "encodeURIComponent(value)",
    ],
    "channels-check.ts": [
      "${TELEGRAM_API}/bot${token}/${method}",
      "https://graph.facebook.com/${WHATSAPP_GRAPH_API_VERSION}/${encodeURIComponent(phoneNumberId)}",
      "https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token",
    ],
    "channels-command.ts": ["${base}/bot${token}/${method}"],
    "chat/mcp-oauth-discovery.ts": [
      "${base.origin}/.well-known/${suffix}",
      "${base.origin}/.well-known/${suffix}${path}",
    ],
    "chat/orchestration-script-remote-approval.ts": ["/${encodeURIComponent(id)}"],
    "chat/orchestration-script-studio-recorder.ts": [
      "${server}/studio/v1/script-runs/${path}",
      "encodeURIComponent(runId)",
    ],
    "chat/tui/managed-controller.ts": [
      "${baseUrl}/workspace/artifacts/${encodeURIComponent(artifact.id)}",
    ],
    "chat/tui/workspace-controller.ts": [
      "/os/connectors/${segment(command.connectorId)}/${command.auth}",
    ],
    "datasets-command.ts": [
      "${api}/datasets/${encodeURIComponent(target)}/rows",
      "${api}/runs/${encodeURIComponent(second)}/test-row",
      "${collection}/${encodeURIComponent(target!)}",
      "${rowsPath}/${encodeURIComponent(second)}",
    ],
    "datasets-import.ts": [
      "${api}/datasets/${encodeURIComponent(dataset)}",
      "${api}/datasets/${encodeURIComponent(target)}/rows",
    ],
    "deploy-data.ts": [
      '/${encodeURIComponent(id)}${verb === "history" ? "/history" : ""}',
      "/studio/v1/${resource}",
      "/studio/v1/threads/${encodeURIComponent(thread)}/runs",
    ],
    "deploy-remote.ts": ["${collection}/${encodeURIComponent(selected.id)}"],
    "doctor/server-checks.ts": [
      "/studio/v1/entries/${SERVER_PROBE_ID}/presets",
      "/studio/v1/runs/${SERVER_PROBE_ID}/shares",
    ],
    "evaluators-command.ts": ["/${encodeURIComponent(name)}", "/versions/${requested}"],
    "experiment-remote.ts": [
      '${collection}/${encodeURIComponent(target!)}${isCompareRequest ? "/compare" : ""}',
      '${regExpReplace(collection, /\\/experiments$/, "")}/datasets/${encodeURIComponent(dataset)}',
    ],
    "export-archive.ts": ["/workspace/workforce/agents/${encodeURIComponent(id)}/export"],
    "fleet-command.ts": [
      "/os/agents/${seg(target)}/${action}",
      "/os/processes/${seg(target)}/${action}",
      "/studio/v1/runs/${seg(target)}/${action}",
      "/workspace/conversations/${seg(target)}/${action}",
    ],
    "hub/registry/submissions.ts": [
      "/submissions/${(mine[0] as Submission).id}",
      "/submissions/${id}",
    ],
    "interrupts-command.ts": [
      "/interrupts/${encodedId}",
      "/interrupts/${encodedId}/resolve",
      "encodeURIComponent(value)",
    ],
    "os-command.ts": ["${base}/${verb}", "/os/processes/${pathSegment(id)}/${verb}"],
    "path-segment.ts": ["encodeURIComponent(value)"],
    "prices-command.ts": ["/prices/${model(id)}"],
    "prompt-remote.ts": ["/${encodeURIComponent(segment)}", "encodeURIComponent(value)"],
    "realtime-command.ts": [
      "/realtime/sessions/${encodedSessionId}",
      "/realtime/sessions/${encodedSessionId}/close",
      "/realtime/sessions/${encodedSessionId}/events",
      "/realtime/sessions/${encodedSessionId}/input",
      "/realtime/sessions/${encodedSessionId}/interrupt",
      "/realtime/sessions/${encodedSessionId}/media-frame-speech-input",
      "/realtime/sessions/${encodedSessionId}/replay",
      "/realtime/sessions/${encodedSessionId}/signal",
      "/realtime/sessions/${encodedSessionId}/transport-stats",
      "/realtime/sessions/${encodedSessionId}/turn",
    ],
    "runs-compare.ts": [
      "/runs/${encodeURIComponent(id)}${tail}",
      "/runs/${encodeURIComponent(id)}/join",
    ],
    "runs-cost.ts": [
      "${connection.path}/studio/v1/runs/${encodeURIComponent(id)}/totals",
      "encodeURIComponent(model)",
    ],
    "runs-diff.ts": ["${path}/studio/v1/runs/${encodeURIComponent(id)}${tail}"],
    "runs-evaluate.ts": [
      "/datasets/${encodeURIComponent(dataset)}/rows",
      "/runs/${encodeURIComponent(runId)}",
      "/runs/${encodeURIComponent(targetRunId)}/evaluations",
      "encodeURIComponent(id)",
    ],
    "runs-feedback.ts": [
      "${path}/studio/v1/runs/${encodeURIComponent(runId)}/feedback",
      "/${encodeURIComponent(itemId)}",
      "encodeURIComponent(value)",
    ],
    "runs-memory.ts": [
      "${path}/studio/v1/runs/${encodeURIComponent(runId)}/memory",
      "/${encodeURIComponent(recordId)}",
      "encodeURIComponent(value)",
    ],
    "runs-remote.ts": [
      "${path}/studio/v1/runs/${encodeURIComponent(id)}",
      "${path}/studio/v1/runs/${encodeURIComponent(runId)}",
      "${path}/studio/v1/runs/${encodeURIComponent(runId)}/join",
      "${path}/studio/v1/threads/${encodeURIComponent(create.thread)}/runs",
      "${runPath}/${action}",
      "/${encodeURIComponent(id!)}",
      "/${encodeURIComponent(runId)}",
      "/${encodeURIComponent(runId)}/totals",
      "encodeURIComponent(thread)",
    ],
    "runs-search-remote.ts": ["${base}/studio/v1/${path}"],
    "runs-state.ts": [
      "${base}/studio/v1/runs/${encodeURIComponent(runId)}",
      "${runPath}/checkpoints/${encodeURIComponent(checkpointId)}",
      "encodeURIComponent(value)",
    ],
    "runs-watch.ts": [
      "/${encodeURIComponent(id)}",
      "/${encodeURIComponent(id)}/totals",
      "/${encodeURIComponent(run.id)}",
    ],
    "runtime-session-command.ts": [
      "/runtime-sessions/${encodedSessionId}",
      "/runtime-sessions/${encodedSessionId}/communication-eval",
      "/runtime-sessions/${encodedSessionId}/orchestration-plan",
      "/runtime-sessions/${encodedSessionId}/orchestration-receipt",
    ],
    "sandbox-command.ts": [
      '${config.provider === "e2b" ? "/sandboxes" : "/sandbox"}/${encodeURIComponent(id)}',
      "${path}/ports/${port}/preview-url",
      "/sandbox/${encodeURIComponent(idPos)}",
      "/sandboxes/${encodeURIComponent(idPos)}",
      "/v1/sandboxes/${encodeURIComponent(id)}",
      "/v1/sandboxes/${encodeURIComponent(id)}/tunnels/${port}",
      "/v1/sandboxes/${encodeURIComponent(idPos)}",
      "/v1/sandboxes/${encodeURIComponent(idPos)}/exec",
      "/v1/sandboxes/${encodeURIComponent(idPos)}/snapshot",
      "/workspace/sandboxes/${encodeURIComponent(id)}",
      "/workspace/sandboxes/${encodeURIComponent(id)}/services",
      "/workspace/sandboxes/${encodeURIComponent(id)}/services/${encodeURIComponent(serviceTarget)}/preview-token",
      "/workspace/sandboxes/${encodeURIComponent(idPos)}",
      "/workspace/sandboxes/${encodeURIComponent(idPos)}/${action}",
      "/workspace/sandboxes/${encodeURIComponent(idPos)}/activity${q}",
      "/workspace/sandboxes/${encodeURIComponent(idPos)}/auth-proxy",
      "/workspace/sandboxes/${encodeURIComponent(idPos)}/code",
      "/workspace/sandboxes/${encodeURIComponent(idPos)}/exec",
      "/workspace/sandboxes/${encodeURIComponent(idPos)}/files",
      "/workspace/sandboxes/${encodeURIComponent(idPos)}/files/${encodedRel}",
      "/workspace/sandboxes/${encodeURIComponent(idPos)}/files/${encodedRel}${rec}",
      "/workspace/sandboxes/${encodeURIComponent(idPos)}/files/${encodedRemote}",
      "/workspace/sandboxes/${encodeURIComponent(idPos)}/fork",
      "/workspace/sandboxes/${encodeURIComponent(idPos)}/metrics",
      "/workspace/sandboxes/${encodeURIComponent(idPos)}/processes",
      "/workspace/sandboxes/${encodeURIComponent(idPos)}/processes/${encodeURIComponent(procId)}/logs",
      "/workspace/sandboxes/${encodeURIComponent(idPos)}/processes/${encodeURIComponent(procId)}/signal",
      "/workspace/sandboxes/${encodeURIComponent(idPos)}/resize",
      "/workspace/sandboxes/${encodeURIComponent(idPos)}/services",
      "/workspace/sandboxes/${encodeURIComponent(idPos)}/snapshots",
      "/workspace/sandboxes/${encodeURIComponent(idPos)}/snapshots/${encodeURIComponent(snapId)}",
      "/workspace/sandboxes/${encodeURIComponent(idPos)}/snapshots/${encodeURIComponent(snapId)}/restore",
      "/workspace/sandboxes/${encodeURIComponent(idPos)}/snapshots/${encodeURIComponent(snapshotId)}/restore",
      "/workspace/sandboxes/images/${encodeURIComponent(imageId)}",
      "/workspace/sandboxes/images/${encodeURIComponent(imageId)}/tag",
      "/workspace/sandboxes/images/${encodeURIComponent(imageId)}/warm",
      "encodeURIComponent",
    ],
    "sandbox-shell.ts": [
      "${cleanBase}/workspace/sandboxes/${encodeURIComponent(options.id)}/channel/token",
      '${regExpReplace(baseUrl.pathname, /\\/+$/, "")}/workspace/sandboxes/${encodeURIComponent(id)}/channel',
    ],
    "studio-read-remote.ts": ["encodeURIComponent(id)"],
    "threads-admin.ts": [
      "/threads/${encoded}",
      "/threads/${encoded}/copy",
      "/threads/${encoded}/history",
      "/threads/${encoded}/state",
      "encodeURIComponent(id)",
    ],
    "threads-command.ts": ["${collection}/${encodedTarget}", "encodeURIComponent(target!)"],
    "trace-ship.ts": ["${path}/studio/v1/${suffix}", "runs/${encodeURIComponent(run.id)}/trace"],
    "update/github-release-source.ts": ["${cleanBase}/${rawFile}"],
    "update/package-manager-update.ts": [
      "https://registry.npmjs.org/${encodeURIComponent(pkg)}/latest",
    ],
    "update/release-source.ts": ['${baseUrl.replace(/\\/+$/, "")}/${channel}/latest.json'],
  };
  /** Not a request path: a query or masked value, a file, a link or a message. */
  const NOT_A_REQUEST_PATH: Listed = {
    "channels-check.ts": [
      '/channels/telegram/${String(field(entry, "entryId"))}',
      '/channels/telegram/${shown(field(entry, "entryId"))}',
    ],
    "chat/forged-tools.ts": ["encodeURIComponent(FORGE_TEST_NETWORK_DENY)"],
    "chat/share-surface.ts": ["http://127.0.0.1:${port}/s/${token}"],
    "chat/tui/red-green-shell.ts": ["${base}/${target}"],
    "connect/token-error-body.ts": ["encodeURIComponent(value)"],
    "deploy-control-plane-token.ts": ["encodeURIComponent(id)"],
    "deploy-control-plane.ts": [
      "${base}/workspace/deployments/${encodeURIComponent(id)}/access-token",
    ],
    "deploy-legacy-token.ts": ["encodeURIComponent(id)"],
    "docs-urls.ts": ["${OMEGA_DOCS_BASE_URL}/${cleanPath}${hash}"],
    "fleet-command.ts": ["encodeURIComponent(s)"],
    "gaia-dataset.ts": ["https://huggingface.co/datasets/${GAIA_DATASET_ID}"],
    "gateway/gateway-manage.ts": ["/gateway/${platform}/webhook"],
    "hub/hub-check.ts": [
      "${path.basename(checkout.hubDir)}/${id}/omega.hub.json.\\n",
      "${path.basename(path.dirname(entryDir))}/${id}",
    ],
    "hub/hub-run.ts": ["${path.basename(checkout.hubDir)}/${id}"],
    "living-agents-command.ts": ["encodeURIComponent(agentId)", "encodeURIComponent(tenant)"],
    "serve-command.ts": ["/a2a/${encodeURIComponent(id)}"],
    "update/package-manager-update.ts": ["${cellar}/omega/${kegVersion}/INSTALL_RECEIPT.json"],
  };
  /** Unchecked: the public GitHub repository and ref a user passes to `--from`, the package's own Homebrew formula name, and a pinned update version. */
  const FROM_CONFIGURATION: Listed = {
    "hub/hub-source.ts": [
      "https://codeload.github.com/${github.owner}/${github.repo}/tar.gz/${github.ref}",
    ],
    "update/homebrew-formula.ts": [
      "https://formulae.brew.sh/api/formula/${trimmed}.json",
      "https://raw.githubusercontent.com/${owner}/${repo}/main/Formula/${name}.rb",
    ],
    "update/release-source.ts": [
      '${baseUrl.replace(/\\/+$/, "")}/${channel}/versions/${version}.json',
    ],
  };
  it("puts every id in a path through the helper, or lists the path", () => {
    const directory = fileURLToPath(new URL(".", import.meta.url));
    const found: Record<string, string[]> = {};
    for (const name of readdirSync(directory, { recursive: true, encoding: "utf8" })) {
      const file = name.replaceAll("\\", "/");
      if (!/\.tsx?$/.test(file) || /\.test\.tsx?$/.test(file) || TEST_SUPPORT.has(file)) continue;
      const paths = unguarded(readFileSync(join(directory, name), "utf8"));
      if (paths.length > 0) found[file] = paths.sort();
    }
    const listed: Record<string, string[]> = {};
    for (const [file, paths] of [CHECKED, NOT_A_REQUEST_PATH, FROM_CONFIGURATION].flatMap((list) =>
      Object.entries(list),
    ))
      listed[file] = [...(listed[file] ?? []), ...paths].sort();
    expect(found).toEqual(listed);
  });
  it.each([
    ["an encoded id", "await fetch(`${b}/things/${encodeURIComponent(id)}/members`);"],
    [
      "an encoded id in a variable",
      "const e = encodeURIComponent(id);\nawait fetch(`${b}/things/${e}`);",
    ],
    ["an encoded id joined with +", 'await fetch(b + "/things/" + encodeURIComponent(id));'],
    ["a plain id", "await fetch(`${b}/things/${id}`);"],
    ["a plain id joined with +", 'await fetch(b + "/things/" + id);'],
    ["a plain id after a base URL", "await fetch(`${baseUrl}/${id}`);"],
    [
      "a plain id next to a checked one",
      "await fetch(`${b}/things/${pathSegment(id)}/parts/${part}`);",
    ],
  ])("reports %s", (_name, source) => {
    expect(unguarded(source).length).toBeGreaterThan(0);
  });
  it("reports nothing for the helper, a query value or a message", () => {
    expect(
      unguarded(
        "await fetch(`${b}/things/${pathSegment(id)}?q=${encodeURIComponent(q)}`);\nthrow new Error(`GET /things/${id} failed`);",
      ),
    ).toEqual([]);
  });
});
