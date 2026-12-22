import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { JsonObject } from "@omega/core";
import type { ServeMountContext } from "./types.js";
import { createSwarmMount, type SwarmMountOptions } from "./swarm.js";

type Principal = ServeMountContext["principal"];
const SENDER: Principal = { kind: "user", id: "sender" };
const WORKER: Principal = { kind: "user", id: "worker" };
const OPERATOR: Principal = { kind: "token" };
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close();
});

interface Answer {
  readonly status: number;
  readonly value?: any;
  readonly error?: { readonly code: string };
}

async function call(
  mount: ReturnType<typeof createSwarmMount>["mount"],
  method: string,
  pathname: string,
  principal: Principal,
  body: JsonObject = {},
  headers: Record<string, string> = {},
): Promise<Answer & { readonly frames: string }> {
  const req = Readable.from([JSON.stringify(body)]) as unknown as ServeMountContext["req"];
  Object.assign(req, { headers });
  let answer: Answer = { status: 0 };
  let frames = "";
  const res = {
    headersSent: false,
    writableLength: 0,
    writeHead(status: number) {
      answer = { status };
      this.headersSent = true;
    },
    write(text: string) {
      frames += text;
      return true;
    },
    end: () => undefined,
    once: () => undefined,
  };
  const context = {
    method,
    pathname,
    studioPage: false,
    req,
    res,
    cors: {},
    tokenAccepted: true,
    principal,
    sendJson: (status: number, value: unknown) => {
      answer = { status, value };
    },
    sendError: (status: number, code: string) => {
      answer = { status, error: { code } };
    },
  } as unknown as ServeMountContext;
  await mount.handle(context);
  return { ...answer, frames };
}

function swarm(options: SwarmMountOptions = {}) {
  const created = createSwarmMount({ ownerId: "mailbox-test", ...options });
  cleanups.push(() => created.close());
  return created;
}

async function open(mount: ReturnType<typeof swarm>["mount"]): Promise<void> {
  const answer = await call(mount, "POST", "/agent-mailboxes", SENDER, {
    id: "session-1",
    objective: "route work",
    participants: [
      { endpoint: { id: "sender", kind: "agent" }, role: "main" },
      { endpoint: { id: "worker", kind: "subagent" }, role: "worker" },
    ],
  });
  expect(answer).toMatchObject({ status: 201, value: { agentMailbox: { id: "session-1" } } });
}

const send = (mount: ReturnType<typeof swarm>["mount"], principal: Principal, body: JsonObject) =>
  call(mount, "POST", "/agent-mailboxes/session-1/deliveries", principal, body);

describe("swarm agent mailbox routes", () => {
  it("stamps the authenticated sender and claimant and marks the text untrusted", async () => {
    const { mount } = swarm();
    await open(mount);
    const sent = await send(mount, SENDER, {
      message: { from: { id: "worker" }, to: { id: "worker" }, content: "hello" },
    });
    expect(sent.status).toBe(201);
    expect(sent.value.delivery.message.from.id).toBe("sender");
    expect(sent.value.delivery.message.metadata).toMatchObject({
      communicationBoundary: "untrusted-inter-agent-artifact",
      sender: { id: "sender", principal: "user" },
    });

    // The sender cannot claim the worker's mail by naming it.
    const stolen = await call(mount, "POST", "/agent-mailboxes/session-1/claim", SENDER, {
      to: "worker",
      claimer: { id: "worker" },
    });
    expect(stolen).toMatchObject({ status: 200, value: { claimed: false } });

    const claimed = await call(mount, "POST", "/agent-mailboxes/session-1/claim", WORKER, {
      to: "sender",
      claimer: { id: "forged" },
    });
    expect(claimed).toMatchObject({
      status: 200,
      value: { claimed: true, delivery: { claimedBy: { id: "worker" } } },
    });
    const acked = await call(
      mount,
      "POST",
      `/agent-mailbox-deliveries/${encodeURIComponent(claimed.value.delivery.id)}/ack`,
      WORKER,
      { status: "handled", by: { id: "forged" } },
    );
    expect(acked).toMatchObject({
      status: 200,
      value: { delivery: { status: "acknowledged", acknowledgement: { by: { id: "worker" } } } },
    });
  });

  it("lets the operator credential name the endpoint it acts for and records that it did", async () => {
    const { mount } = swarm();
    await open(mount);
    const sent = await send(mount, OPERATOR, {
      message: { from: { id: "sender", kind: "agent" }, to: { id: "worker" }, content: "task" },
    });
    expect(sent.value.delivery.message).toMatchObject({
      from: { id: "sender" },
      metadata: { sender: { id: "sender", principal: "operator" } },
    });
    const claimed = await call(mount, "POST", "/agent-mailboxes/session-1/claim", OPERATOR, {
      to: "worker",
    });
    expect(claimed).toMatchObject({
      value: { claimed: true, delivery: { claimedBy: { id: "worker" } } },
    });
  });

  it("hides a session from a principal it does not list", async () => {
    const { mount } = swarm();
    await open(mount);
    const outsider: Principal = { kind: "user", id: "outsider" };
    expect(await call(mount, "GET", "/agent-mailboxes/session-1", outsider)).toMatchObject({
      status: 404,
    });
    expect(await send(mount, outsider, { to: "worker", content: "hi" })).toMatchObject({
      status: 404,
    });
    expect(await call(mount, "GET", "/agent-mailboxes/missing", OPERATOR)).toMatchObject({
      status: 404,
    });
  });

  it("answers an oversized message and a full inbox with typed errors, and a resend spends neither", async () => {
    const { mount } = swarm({ mailbox: { maxInboxSize: 1 } });
    await open(mount);
    expect(
      await send(mount, SENDER, { to: "worker", content: "x".repeat(65 * 1024) }),
    ).toMatchObject({
      status: 413,
      error: { code: "message_too_large" },
    });
    // The limit is the whole message, not only its content.
    expect(
      await send(mount, SENDER, {
        to: "worker",
        content: "small",
        metadata: { pad: "x".repeat(65 * 1024) },
      }),
    ).toMatchObject({ status: 413, error: { code: "message_too_large" } });

    const first = { id: "delivery-1", to: "worker", content: "one" };
    expect(await send(mount, SENDER, first)).toMatchObject({ status: 201 });
    expect(await send(mount, SENDER, first)).toMatchObject({
      status: 200,
      value: { delivery: { id: "delivery-1" } },
    });
    expect(await send(mount, SENDER, { ...first, content: "changed" })).toMatchObject({
      status: 409,
      error: { code: "conflict" },
    });
    expect(await send(mount, SENDER, { to: "worker", content: "two" })).toMatchObject({
      status: 429,
      error: { code: "inbox_full" },
    });
  });

  it("rate limits each authenticated sender", async () => {
    const { mount } = swarm({ mailbox: { rateLimit: { max: 1, windowMs: 60_000 } } });
    await open(mount);
    expect(await send(mount, SENDER, { to: "worker", content: "one" })).toMatchObject({
      status: 201,
    });
    expect(await send(mount, SENDER, { to: "worker", content: "two" })).toMatchObject({
      status: 429,
      error: { code: "rate_limited" },
    });
    // Another sender has its own bucket.
    expect(await send(mount, WORKER, { to: "sender", content: "three" })).toMatchObject({
      status: 201,
    });
  });

  it("streams the mailbox as server-sent events that resume after Last-Event-ID", async () => {
    const { mount } = swarm();
    await open(mount);
    await send(mount, SENDER, { to: "worker", content: "hello" });
    await send(mount, SENDER, { to: "worker", content: "again" });
    const parse = (text: string) =>
      text
        .split("\n\n")
        .filter((block) => block.length > 0)
        .map((block) =>
          Object.fromEntries(
            block
              .split("\n")
              .map((line) => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 2)]),
          ),
        );

    const all = await call(mount, "GET", "/agent-mailboxes/session-1/events", WORKER);
    expect(all.status).toBe(200);
    expect(parse(all.frames).map((event) => [event.event, event.id])).toEqual([
      ["snapshot", undefined],
      ["delivery", "1"],
      ["delivery", "2"],
    ]);
    expect(JSON.parse(parse(all.frames)[1]!.data!).message.content).toBe("hello");

    const resumed = await call(
      mount,
      "GET",
      "/agent-mailboxes/session-1/events",
      WORKER,
      {},
      { "last-event-id": "1" },
    );
    expect(parse(resumed.frames).map((event) => [event.event, event.id])).toEqual([
      ["delivery", "2"],
    ]);
  });

  it("never hands one message to two replicas that share the mailbox log", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-swarm-mailbox-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const databasePath = path.join(dir, "hub.swarm.sqlite");
    const a = swarm({ ownerId: "replica-a", databasePath });
    const b = swarm({ ownerId: "replica-b", databasePath });
    await open(a.mount);
    for (const content of ["one", "two", "three"])
      await send(b.mount, SENDER, { to: "worker", content });
    const claimed: string[] = [];
    for (let round = 0; round < 4; round += 1)
      for (const replica of [a, b]) {
        const answer = await call(
          replica.mount,
          "POST",
          "/agent-mailboxes/session-1/claim",
          WORKER,
        );
        if (answer.value?.claimed === true) claimed.push(answer.value.delivery.id);
      }
    expect(claimed).toHaveLength(3);
    expect(new Set(claimed).size).toBe(3);
  });
});
