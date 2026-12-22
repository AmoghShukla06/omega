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
  /**
   * The most path segments each file may build with `encodeURIComponent` itself, because it checks the id first (a
   * pattern, or a refusal of "." and ".."). Any other path segment uses `pathSegment` from path-segment.ts.
   */
  const CHECKED: Readonly<Record<string, number>> = {
    "channels-check.ts": 2,
    "chat/orchestration-script-remote-approval.ts": 1,
    "chat/tui/managed-controller.ts": 1,
    "datasets-command.ts": 4,
    "datasets-import.ts": 2,
    "deploy-control-plane.ts": 1,
    "deploy-data.ts": 2,
    "deploy-remote.ts": 1,
    "evaluators-command.ts": 1,
    "experiment-remote.ts": 2,
    "export-archive.ts": 1,
    "prompt-remote.ts": 1,
    "runs-compare.ts": 2,
    "runs-cost.ts": 1,
    "runs-diff.ts": 1,
    "runs-evaluate.ts": 4,
    "runs-feedback.ts": 1,
    "runs-memory.ts": 1,
    "runs-remote.ts": 8,
    "runs-search-remote.ts": 2,
    "runs-state.ts": 2,
    "runs-watch.ts": 3,
    "sandbox-command.ts": 41,
    "sandbox-shell.ts": 2,
    "serve-command.ts": 1,
    "trace-ship.ts": 1,
    "update/package-manager-update.ts": 1,
  };

  it("builds a path segment with `pathSegment`, or in a file that checks the id first", () => {
    const root = fileURLToPath(new URL(".", import.meta.url));
    const found: Record<string, number> = {};
    for (const name of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      const file = name.replaceAll("\\", "/");
      if (!/\.tsx?$/.test(file) || /\.test\.tsx?$/.test(file)) continue;
      const lines = readFileSync(join(root, name), "utf8")
        .split("\n")
        .filter(
          (line) => /\/\$\{\s*encodeURIComponent\(/.test(line) && !/^\s*(?:\/\/|\*)/.test(line),
        );
      if (lines.length > (CHECKED[file] ?? 0)) found[file] = lines.length;
    }
    expect(found).toEqual({});
  });
});
