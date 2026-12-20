import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as mailboxCommands from "./agent-mailbox-command.js";
import { agentMailboxCommand } from "./agent-mailbox-command.js";

describe("agent-mailbox CLI commands", () => {
  it("opens a mailbox, sends work, claims it, acknowledges it, and snapshots the session", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-agent-mailbox-cli-"));
    try {
      const storePath = path.join(tmp, "agent-mailboxes.json");
      const opened = await runAgentMailboxCommand([
        "open",
        "--session-id",
        "mailbox-cli-session",
        "--objective",
        "Coordinate a main-agent to worker loop.",
        "--participant",
        "worker:agent:worker",
        "--created-at",
        "2026-06-01T12:00:00.000Z",
        "--store",
        storePath,
        "--json"
      ]);
      expect(opened).toMatchObject({
        storePath,
        session: {
          protocol: "omega-agent-mailbox-session/v0",
          id: "mailbox-cli-session",
          status: "open",
          participants: expect.arrayContaining([
            expect.objectContaining({ role: "main", endpoint: expect.objectContaining({ id: "agent:main" }) }),
            expect.objectContaining({ role: "worker", endpoint: expect.objectContaining({ id: "agent:worker" }) })
          ])
        }
      });

      const sent = await runAgentMailboxCommand([
        "send",
        "mailbox-cli-session",
        "--from",
        "agent:main",
        "--to",
        "agent:worker",
        "--intent",
        "delegation",
        "--content",
        "Implement the CLI mailbox path and report proof.",
        "--delivery-id",
        "mailbox-cli-delivery",
        "--thread-id",
        "thread-cli-mailbox",
        "--created-at",
        "2026-06-01T12:01:00.000Z",
        "--store",
        storePath,
        "--json"
      ]);
      expect(sent).toMatchObject({
        delivery: {
          protocol: "omega-agent-mailbox-delivery/v0",
          id: "mailbox-cli-delivery",
          sequence: 1,
          status: "queued",
          message: {
            intent: "delegation",
            from: { id: "agent:main" },
            to: { id: "agent:worker" }
          }
        }
      });

      const claimed = await runAgentMailboxCommand([
        "claim",
        "mailbox-cli-session",
        "--to",
        "agent:worker",
        "--claimer",
        "agent:worker",
        "--now",
        "2026-06-01T12:02:00.000Z",
        "--lease-ms",
        "30000",
        "--store",
        storePath,
        "--json"
      ]);
      expect(claimed).toMatchObject({
        claimed: true,
        delivery: {
          id: "mailbox-cli-delivery",
          status: "claimed",
          attempts: 1,
          claimedBy: { id: "agent:worker" },
          claimExpiresAt: "2026-06-01T12:02:30.000Z"
        }
      });

      const acknowledged = await runAgentMailboxCommand([
        "ack",
        "mailbox-cli-delivery",
        "--by",
        "agent:worker",
        "--status",
        "handled",
        "--at",
        "2026-06-01T12:03:00.000Z",
        "--summary",
        "CLI mailbox flow verified.",
        "--evidence-ref",
        "proof:cli-mailbox",
        "--artifact-ref",
        "artifact:cli-mailbox",
        "--store",
        storePath,
        "--json"
      ]);
      expect(acknowledged).toMatchObject({
        delivery: {
          id: "mailbox-cli-delivery",
          status: "acknowledged",
          acknowledgement: {
            status: "handled",
            by: { id: "agent:worker" },
            summary: "CLI mailbox flow verified.",
            evidenceRefs: ["proof:cli-mailbox"],
            artifactRefs: ["artifact:cli-mailbox"]
          }
        }
      });

      const deliveries = await runAgentMailboxCommand([
        "deliveries",
        "--session-id",
        "mailbox-cli-session",
        "--status",
        "acknowledged",
        "--store",
        storePath,
        "--json"
      ]);
      expect(deliveries.deliveries.map((delivery: { id: string }) => delivery.id)).toEqual(["mailbox-cli-delivery"]);

      const snapshot = await runAgentMailboxCommand([
        "get",
        "mailbox-cli-session",
        "--store",
        storePath,
        "--json"
      ]);
      expect(snapshot).toMatchObject({
        snapshot: {
          protocol: "omega-agent-mailbox-snapshot/v0",
          summary: {
            deliveryCount: 1,
            acknowledgedCount: 1,
            pendingCount: 0,
            lastSequence: 1
          }
        }
      });
      expect(JSON.parse(await readFile(storePath, "utf8"))).toMatchObject({
        version: 1,
        sessions: [expect.objectContaining({ id: "mailbox-cli-session" })],
        deliveries: [expect.objectContaining({ id: "mailbox-cli-delivery", status: "acknowledged" })]
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 10_000);
  it("enforces caller-authenticated peer edges for send, claim and ack", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-agent-mailbox-peer-policy-"));
    try {
      const storePath = path.join(tmp, "agent-mailboxes.json");
      const store = ["--store", storePath, "--json"];
      const opened = await runAgentMailboxCommand([
        "open", "--session-id", "peer-policy-session", "--objective", "Least privilege mailbox",
        "--participant", "main:agent:main", "--participant", "worker:agent:worker",
        "--peer-edge", "agent:main->agent:worker", "--caller", "agent:worker", ...store
      ]);
      const sid = opened.session.id;

      await expect(runAgentMailboxCommand([
        "send", sid, "--from", "agent:main", "--to", "agent:observer", "--caller", "agent:main", "--content", "blocked", ...store
      ])).rejects.toMatchObject({ code: "agent_mailbox_peer_not_allowed" });
      await expect(runAgentMailboxCommand([
        "send", sid, "--from", "agent:main", "--to", "agent:worker", "--content", "missing caller", ...store
      ])).rejects.toMatchObject({ code: "agent_mailbox_caller_required" });
      await runAgentMailboxCommand([
        "send", sid, "--from", "agent:main", "--to", "agent:worker", "--caller", "agent:main", "--content", "work", ...store
      ]);
      await expect(runAgentMailboxCommand([
        "claim", sid, "--to", "agent:worker", "--claimer", "agent:worker", "--caller", "agent:main", ...store
      ])).rejects.toMatchObject({ code: "agent_mailbox_caller_mismatch" });
      const claimed = await runAgentMailboxCommand([
        "claim", sid, "--to", "agent:worker", "--claimer", "agent:worker", "--caller", "agent:worker", ...store
      ]);
      await expect(runAgentMailboxCommand([
        "ack", claimed.delivery.id, "--by", "agent:worker", "--caller", "agent:main", ...store
      ])).rejects.toMatchObject({ code: "agent_mailbox_caller_mismatch" });
      await expect(runAgentMailboxCommand([
        "ack", claimed.delivery.id, "--by", "agent:observer", "--caller", "agent:observer", ...store
      ])).rejects.toMatchObject({ code: "agent_mailbox_peer_not_allowed" });
      await expect(runAgentMailboxCommand([
        "ack", claimed.delivery.id, "--by", "agent:worker", "--caller", "agent:worker", ...store
      ])).resolves.toMatchObject({ delivery: { status: "acknowledged" } });
      await expect(runAgentMailboxCommand(["deliveries", "--session-id", sid, ...store]))
        .rejects.toMatchObject({ code: "agent_mailbox_caller_required" });
      await expect(runAgentMailboxCommand(["delivery", claimed.delivery.id, "--caller", "agent:main", ...store]))
        .rejects.toMatchObject({ code: "agent_mailbox_caller_mismatch" });
      await expect(runAgentMailboxCommand(["delivery", claimed.delivery.id, "--caller", "agent:worker", ...store]))
        .resolves.toMatchObject({ delivery: { id: claimed.delivery.id, message: { to: { id: "agent:worker" } } } });
      await expect(runAgentMailboxCommand(["deliveries", "--session-id", sid, "--caller", "agent:worker", ...store]))
        .resolves.toMatchObject({ deliveries: [{ id: claimed.delivery.id }] });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("reports the true delivery counts on every status transition (OMEGA-QA-031)", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-agent-mailbox-transitions-"));
    try {
      const storePath = path.join(tmp, "agent-mailboxes.json");
      const store = ["--store", storePath, "--json"];
      const opened = await runAgentMailboxCommand(["open", "--objective", "transition receipts",
        "--participant", "main:agent:main", "--participant", "worker:agent:worker", ...store]);
      const sid = opened.session.id;
      for (const content of ["first", "second"]) {
        await runAgentMailboxCommand(["send", sid, "--from", "agent:main", "--to", "agent:worker",
          "--intent", "delegation", "--content", content, ...store]);
        const claimed = await runAgentMailboxCommand(["claim", sid, "--to", "agent:worker", ...store]);
        await runAgentMailboxCommand(["ack", claimed.delivery.id, "--by", "agent:worker", "--status", "handled", ...store]);
      }

      for (const status of ["paused", "open", "archived"]) {
        const transition = await runAgentMailboxCommand(["close", sid, "--status", status, ...store]);
        const snapshot = await runAgentMailboxCommand(["get", sid, ...store]);
        expect(transition.summary).toMatchObject({ status, deliveryCount: 2, acknowledgedCount: 2, lastSequence: 2 });
        // The transition receipt must agree with the snapshot taken right after it.
        expect(transition.summary).toEqual(snapshot.snapshot.summary);
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("refuses an acknowledgement from a non-claimant and allows an explicit takeover (OMEGA-QA-030)", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-agent-mailbox-ack-auth-"));
    try {
      const storePath = path.join(tmp, "agent-mailboxes.json");
      const store = ["--store", storePath, "--json"];
      const opened = await runAgentMailboxCommand(["open", "--objective", "ack authorization",
        "--participant", "main:agent:main", "--participant", "worker:agent:worker",
        "--participant", "observer:agent:observer", ...store]);
      const sid = opened.session.id;
      await runAgentMailboxCommand(["send", sid, "--from", "agent:main", "--to", "agent:worker",
        "--intent", "delegation", "--content", "work", ...store]);
      const claimed = await runAgentMailboxCommand(["claim", sid, "--to", "agent:worker", ...store]);
      const deliveryId = claimed.delivery.id;

      await expect(runAgentMailboxCommand(["ack", deliveryId, "--by", "agent:observer", "--status", "handled", ...store]))
        .rejects.toThrow(/claimed by agent:worker/);
      const stillClaimed = await runAgentMailboxCommand(["delivery", deliveryId, ...store]);
      expect(stillClaimed.delivery.status).toBe("claimed");
      expect(stillClaimed.delivery.acknowledgement).toBeUndefined();

      const takenOver = await runAgentMailboxCommand(["ack", deliveryId, "--by", "agent:observer", "--status", "handled",
        "--takeover-reason", "worker crashed", ...store]);
      expect(takenOver.delivery.acknowledgement.by.id).toBe("agent:observer");
      expect(takenOver.delivery.claimedBy.id).toBe("agent:observer");
      expect(takenOver.delivery.metadata.claimTakeover).toMatchObject({ from: "agent:worker", reason: "worker crashed" });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("refuses new work on an archived session (OMEGA-QA-032)", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-agent-mailbox-archive-"));
    try {
      const storePath = path.join(tmp, "agent-mailboxes.json");
      const store = ["--store", storePath, "--json"];
      const opened = await runAgentMailboxCommand(["open", "--objective", "archive boundary",
        "--participant", "main:agent:main", "--participant", "worker:agent:worker", ...store]);
      const sid = opened.session.id;
      await runAgentMailboxCommand(["send", sid, "--from", "agent:main", "--to", "agent:worker",
        "--intent", "delegation", "--content", "before archive", ...store]);
      await runAgentMailboxCommand(["close", sid, "--status", "archived", ...store]);

      await expect(runAgentMailboxCommand(["send", sid, "--from", "agent:main", "--to", "agent:worker",
        "--intent", "delegation", "--content", "after archive", ...store]))
        .rejects.toThrow(/archived and accepts no new deliveries/);
      const snapshot = await runAgentMailboxCommand(["get", sid, ...store]);
      expect(snapshot.snapshot.summary).toMatchObject({ status: "archived", deliveryCount: 1, lastSequence: 1 });

      await runAgentMailboxCommand(["close", sid, "--status", "open", ...store]);
      const resumed = await runAgentMailboxCommand(["send", sid, "--from", "agent:main", "--to", "agent:worker",
        "--intent", "delegation", "--content", "after reopen", ...store]);
      expect(resumed.delivery.sequence).toBe(2);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 20_000);
});


describe("agent-mailbox CLI output capture", () => {
  it.each([
    { firstToFinish: 0, rejectsEarly: false },
    { firstToFinish: 1, rejectsEarly: false },
    { firstToFinish: 0, rejectsEarly: true },
    { firstToFinish: 1, rejectsEarly: true }
  ])("isolates overlapping invocations when call $firstToFinish settles first (rejects: $rejectsEarly)", async ({ firstToFinish, rejectsEarly }) => {
    const entered = [deferred(), deferred()];
    const release = [deferred(), deferred()];
    const failure = new Error("controlled command failure");
    const outsideChunks: string[] = [];
    const originalWrite = process.stdout.write;
    const outsideWrite = ((chunk: string | Uint8Array): boolean => {
      outsideChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;
    process.stdout.write = outsideWrite;
    const command = vi.spyOn(mailboxCommands, "agentMailboxCommand").mockImplementation(async ([id]) => {
      const index = id === "first" ? 0 : 1;
      entered[index]!.resolve();
      await release[index]!.promise;
      if (rejectsEarly && index === firstToFinish) throw failure;
      process.stdout.write(JSON.stringify({ session: { id } }));
      return 0;
    });
    const pending = [runAgentMailboxCommand(["first"]), runAgentMailboxCommand(["second"])];
    // Observe rejection immediately: the RC1 helper parses an empty buffer for the first call.
    const outcomes = Promise.allSettled(pending);
    try {
      await Promise.all(entered.map(({ promise }) => promise));
      // Resume one invocation only after the other invocation has installed its capture.
      release[firstToFinish]!.resolve();
      await pending[firstToFinish]!.catch(() => undefined);
      release[1 - firstToFinish]!.resolve();
      const settled = await outcomes;
      expect(settled).toEqual(["first", "second"].map((id, index) =>
        rejectsEarly && index === firstToFinish
          ? { status: "rejected", reason: failure }
          : { status: "fulfilled", value: { session: { id } } }
      ));
      expect(outsideChunks).toEqual([]);
      expect(process.stdout.write).toBe(outsideWrite);
    } finally {
      for (const gate of release) gate.resolve();
      await outcomes;
      command.mockRestore();
      process.stdout.write = originalWrite;
    }
  });
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const mailboxOutput = new AsyncLocalStorage<string[]>();
let activeCaptures = 0;
let restoreOutput: (() => void) | undefined;

async function runAgentMailboxCommand(args: string[], expectedCode = 0): Promise<any> {
  const chunks: string[] = [];
  if (activeCaptures === 0) {
    const originalWrite = process.stdout.write;
    // One dispatcher routes each async invocation to its own buffer, not the latest caller's.
    const captureWrite = ((...writeArgs: Parameters<typeof process.stdout.write>): boolean => {
      const output = mailboxOutput.getStore();
      if (output === undefined) return originalWrite.apply(process.stdout, writeArgs);
      const chunk = writeArgs[0];
      output.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;
    process.stdout.write = captureWrite;
    restoreOutput = () => {
      if (process.stdout.write === captureWrite) process.stdout.write = originalWrite;
    };
  }
  activeCaptures++;
  try {
    return await mailboxOutput.run(chunks, async () => {
      const code = await agentMailboxCommand(args);
      expect(code).toBe(expectedCode);
      return JSON.parse(chunks.join("")) as any;
    });
  } finally {
    // A finished invocation cannot remove the dispatcher while another invocation still needs it.
    if (--activeCaptures === 0) {
      restoreOutput?.();
      restoreOutput = undefined;
    }
  }
}
