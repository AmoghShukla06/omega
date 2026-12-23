import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import {
  FileAgentMailboxStore,
  FileOmegaDelegatedWorkArtifactStore,
  agentMailboxDeliveryToJson,
  omegaDelegatedWorkArtifactRecordToJson,
} from "@omega/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const SESSION = "watch-recovery-session";

describe("delegated-work mailbox-run watch recovery", { timeout: 30_000 }, () => {
  let dir: string;
  let mailbox: FileAgentMailboxStore;
  let work: FileOmegaDelegatedWorkArtifactStore;
  let server: Server;
  let model: Server;
  let serverUrl: string;
  let modelUrl: string;
  let firstEvent: boolean;
  let claims: number;
  let appended: number;
  let modelCalls: number;

  beforeAll(async () => {
    await import("./index.js");
  }, 60_000);

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-mailbox-watch-recovery-"));
    mailbox = new FileAgentMailboxStore(path.join(dir, "mailbox.json"));
    work = new FileOmegaDelegatedWorkArtifactStore(path.join(dir, "work.json"));
    firstEvent = true;
    claims = 0;
    appended = 0;
    modelCalls = 0;
    await mailbox.saveSession({
      id: SESSION,
      objective: "keep watching after an unconfirmed event",
      createdAt: "2026-06-01T15:40:00.000Z",
      participants: [
        { role: "main", endpoint: { id: "agent:main", kind: "agent" } },
        { role: "worker", endpoint: { id: "agent:worker", kind: "subagent" } },
      ],
      evidenceRefs: ["proof:session"],
    });
    await mailbox.appendDelivery({
      id: "watch-work",
      sessionId: SESSION,
      createdAt: "2026-06-01T15:40:10.000Z",
      message: {
        id: "watch-work-message",
        from: { id: "agent:main", kind: "agent" },
        to: { id: "agent:worker", kind: "subagent" },
        intent: "delegation",
        content: "Answer.",
        timestamp: "2026-06-01T15:40:10.000Z",
      },
      evidenceRefs: ["proof:work"],
    });
    model = createServer((_request, response) => {
      modelCalls += 1;
      reply(response, { ok: true });
    });
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
    modelUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}/model`;
    server = createServer((request, response) => {
      void handleRequest(request, response).catch((error: unknown) =>
        reply(response, { error: String(error) }, 500),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    model.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => model.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const { pathname } = new URL(request.url ?? "/", "http://127.0.0.1");
    const body = await readJson(request);
    if (pathname === `/agent-mailboxes/${SESSION}`) {
      reply(response, { snapshot: await mailbox.snapshot(SESSION) });
      return;
    }
    if (pathname === `/agent-mailboxes/${SESSION}/claim`) {
      claims += 1;
      const delivery = await mailbox.claimNextDelivery(
        { sessionId: SESSION, toId: "agent:worker" },
        body.claimer as never,
        {},
      );
      reply(
        response,
        delivery === undefined
          ? { claimed: false }
          : { claimed: true, delivery: agentMailboxDeliveryToJson(delivery) },
      );
      return;
    }
    if (pathname === `/agent-mailboxes/${SESSION}/deliveries`) {
      appended += 1;
      if (firstEvent) {
        firstEvent = false;
        reply(response, { error: "temporary failure" }, 503);
        return;
      }
      const delivery = await mailbox.appendDelivery(body as never);
      reply(response, { delivery: agentMailboxDeliveryToJson(delivery) });
      return;
    }
    if (pathname === "/delegated-work-artifacts") {
      reply(response, {
        delegatedWorkArtifact: omegaDelegatedWorkArtifactRecordToJson(
          await work.save(body as never),
        ),
      });
      return;
    }
    if (pathname.startsWith("/agent-mailbox-deliveries/") && pathname.endsWith("/ack")) {
      const id = pathname.split("/").at(-2)!;
      reply(response, {
        delivery: agentMailboxDeliveryToJson(await mailbox.acknowledgeDelivery(id, body as never)),
      });
      return;
    }
    reply(response, { error: "not found" }, 404);
  }

  async function run(): Promise<{ code: number; out: string; err: string }> {
    let out = "",
      err = "";
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      out += String(chunk);
      return true;
    });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      err += String(chunk);
      return true;
    });
    try {
      const { delegatedWork } = await import("./index.js");
      const worker = `fetch(${JSON.stringify(modelUrl)}).then(() => { require("node:fs").appendFileSync(${JSON.stringify(path.join(dir, "runs"))}, "x"); process.stdout.write("OMEGA_TURN " + JSON.stringify({kind:"progress",content:"working"}) + "\\n"); process.stdout.write("OMEGA_TURN " + JSON.stringify({kind:"result",content:"done"}) + "\\n"); })`;
      const code = await delegatedWork([
        "mailbox-run",
        SESSION,
        "--server",
        serverUrl,
        "--to",
        "agent:worker",
        "--claimer",
        "agent:worker",
        "--command",
        process.execPath,
        "--arg",
        "-e",
        "--arg",
        worker,
        "--cwd",
        dir,
        "--parse-worker-events",
        "--watch",
        "--poll-ms",
        "10",
        "--max-idle-polls",
        "2",
        "--subagent-session-store",
        path.join(dir, "subagents.json"),
        "--json",
      ]);
      return { code, out, err };
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  }

  it("continues polling after an unconfirmed event without repeating paid work", async () => {
    const result = await run();
    const json = JSON.parse(result.out) as {
      stoppedReason: string;
      processed: number;
      results: Array<{ workerEventsUndelivered?: number }>;
    };
    expect(result.code).toBe(1);
    expect(json).toMatchObject({ stoppedReason: "max-idle-polls", processed: 1 });
    expect(json.results[0]).toMatchObject({ workerEventsUndelivered: 1 });
    expect(claims).toBeGreaterThan(1);
    expect(appended).toBe(2);
    expect(await readFile(path.join(dir, "runs"), "utf8")).toBe("x");
    expect(modelCalls).toBe(1);
    expect(result.err.match(/was not confirmed as delivered/g)).toHaveLength(1);
    expect(result.err).not.toContain("temporary failure\nThe worker");
  });
});

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  let text = "";
  for await (const chunk of request) text += String(chunk);
  return text === "" ? {} : (JSON.parse(text) as Record<string, unknown>);
}

function reply(response: ServerResponse, body: Record<string, unknown>, status = 200): void {
  response.statusCode = status;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(body));
}
