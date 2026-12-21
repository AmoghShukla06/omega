import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import type { JsonObject } from "@omega/core";
import type { ServeMountContext } from "./types.js";
import { createSwarmMount } from "./swarm.js";

function request(
  pathname: string,
  body: JsonObject,
  principal: ServeMountContext["principal"],
): { context: ServeMountContext; answer: () => unknown } {
  const req = Readable.from([JSON.stringify(body)]) as unknown as ServeMountContext["req"];
  Object.assign(req, { headers: {} });
  let result: unknown;
  const response = {
    headersSent: false,
    writeHead: () => undefined,
    write: () => true,
    end: () => undefined,
  };
  const context = {
    method: "POST",
    pathname,
    studioPage: false,
    req,
    res: response,
    cors: {},
    tokenAccepted: true,
    principal,
    upstream: { host: "127.0.0.1", port: 1, token: "test" },
    authorize: async () => undefined,
    authorizeAction: async () => undefined,
    draining: () => false,
    health: () => ({ status: 200, body: {} as never }),
    sendJson: (status: number, value: unknown) => {
      result = { status, value };
    },
    sendError: (status: number, code: string, message: string) => {
      result = { status, error: { code, message } };
    },
  } as unknown as ServeMountContext;
  return { context, answer: () => result };
}

async function open(mount: ReturnType<typeof createSwarmMount>["mount"]): Promise<void> {
  const call = request(
    "/agent-mailboxes",
    {
      id: "session-1",
      objective: "route work",
      participants: [
        { endpoint: { id: "sender", kind: "agent" }, role: "main" },
        { endpoint: { id: "worker", kind: "subagent" }, role: "worker" },
      ],
    },
    { kind: "user", id: "sender" },
  );
  await mount.handle(call.context);
  expect(call.answer()).toMatchObject({
    status: 201,
    value: { agentMailbox: { id: "session-1" } },
  });
}

describe("swarm agent mailbox routes", () => {
  it("stamps the authenticated sender and claimant instead of trusting body identities", async () => {
    const { mount, close } = createSwarmMount({ ownerId: "mailbox-test" });
    try {
      await open(mount);
      const sent = request(
        "/agent-mailboxes/session-1/deliveries",
        {
          from: { id: "forged" },
          to: { id: "worker" },
          content: "hello",
        },
        { kind: "user", id: "sender" },
      );
      await mount.handle(sent.context);
      const delivery = (
        sent.answer() as { value: { delivery: { id: string; message: { from: { id: string } } } } }
      ).value.delivery;
      expect(delivery.message.from.id).toBe("sender");

      const claim = request(
        "/agent-mailboxes/session-1/claim",
        { claimer: "forged", toId: "forged" },
        { kind: "user", id: "worker" },
      );
      await mount.handle(claim.context);
      expect(claim.answer()).toMatchObject({
        value: { claimed: true, delivery: { claimedBy: { id: "worker" } } },
      });
    } finally {
      close();
    }
  });

  it("rejects oversized messages and a full recipient inbox with typed errors", async () => {
    const { mount, close } = createSwarmMount({ ownerId: "mailbox-test", mailboxMaxInboxSize: 1 });
    try {
      await open(mount);
      const oversized = request(
        "/agent-mailboxes/session-1/deliveries",
        { to: "worker", content: "x".repeat(65 * 1024) },
        { kind: "user", id: "sender" },
      );
      await mount.handle(oversized.context);
      expect(oversized.answer()).toMatchObject({
        status: 413,
        error: { code: "message_too_large" },
      });

      const first = request(
        "/agent-mailboxes/session-1/deliveries",
        { to: "worker", content: "one" },
        { kind: "user", id: "sender" },
      );
      await mount.handle(first.context);
      expect(first.answer()).toMatchObject({ status: 201 });
      const second = request(
        "/agent-mailboxes/session-1/deliveries",
        { to: "worker", content: "two" },
        { kind: "user", id: "sender" },
      );
      await mount.handle(second.context);
      expect(second.answer()).toMatchObject({ status: 429, error: { code: "inbox_full" } });
    } finally {
      close();
    }
  });

  it("rate limits each authenticated sender", async () => {
    const { mount, close } = createSwarmMount({
      ownerId: "mailbox-test",
      mailboxRateLimit: { max: 1, windowMs: 60_000 },
    });
    try {
      await open(mount);
      const first = request(
        "/agent-mailboxes/session-1/deliveries",
        { to: "worker", content: "one" },
        { kind: "user", id: "sender" },
      );
      await mount.handle(first.context);
      expect(first.answer()).toMatchObject({ status: 201 });
      const second = request(
        "/agent-mailboxes/session-1/deliveries",
        { to: "worker", content: "two" },
        { kind: "user", id: "sender" },
      );
      await mount.handle(second.context);
      expect(second.answer()).toMatchObject({
        status: 429,
        error: { code: "rate_limited" },
      });
    } finally {
      close();
    }
  });

  it("returns mailbox deliveries as an SSE stream", async () => {
    const { mount, close } = createSwarmMount({ ownerId: "mailbox-test" });
    try {
      await open(mount);
      const sent = request(
        "/agent-mailboxes/session-1/deliveries",
        { to: "worker", content: "hello" },
        { kind: "user", id: "sender" },
      );
      await mount.handle(sent.context);
      const stream = request(
        "/agent-mailboxes/session-1/events",
        {},
        { kind: "user", id: "worker" },
      );
      stream.context.method = "GET";
      const frames: string[] = [];
      (stream.context.res as unknown as { write: (frame: string) => void }).write = (
        frame: string,
      ) => {
        frames.push(frame);
      };
      await mount.handle(stream.context);
      expect(frames.join(" ")).toContain("event: delivery");
      expect(frames.join(" ")).toContain("hello");
    } finally {
      close();
    }
  });
});
