// `omega agent-mailbox` end to end on a real file store: the filter flags the help advertises, text output,
// close/pause/reopen, takeover, check exit codes, and the parsers' error messages.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  agentEndpointKindFromCli,
  agentMailboxAcknowledgementStatusFromCli,
  agentMailboxCommand,
  agentMailboxContentFromArgs,
  agentMailboxParticipantsFromArgs,
  agentMailboxReference,
  agentMailboxRoleFromCli,
  agentMessageConfidentialityFromCli,
  agentMessageIntentFromCli,
  agentMessagePriorityFromCli
} from "./agent-mailbox-command.js";
import { acknowledgeMailboxWithLockRetry } from "./agent-mailbox-ack-retry.js";

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function run(args: string[]): Promise<{ code: number; out: string }> {
  let out = "";
  vi.spyOn(process.stdout, "write").mockImplementation(((c: unknown) => { out += String(c); return true; }) as typeof process.stdout.write);
  try {
    return { code: await agentMailboxCommand(args), out };
  } finally {
    vi.restoreAllMocks();
  }
}
const json = async (args: string[]) => JSON.parse((await run([...args, "--json"])).out);

async function seeded() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-mailbox-flows-"));
  dirs.push(dir);
  const store = path.join(dir, "m.json");
  const s = ["--store", store];
  await run(["open", "--session-id", "s1", "--objective", "Ship it", "--participant", "worker:agent:w1", "--reviewer", "agent:rev", ...s, "--created-at", "2026-06-01T00:00:00.000Z"]);
  await run(["open", "--session-id", "s2", "--objective", "Other", "--task-id", "t-9", ...s, "--created-at", "2026-06-01T00:00:05.000Z"]);
  await run(["send", "s1", "--from", "agent:main", "--to", "agent:w1", "--intent", "delegation", "--content", "first", "--delivery-id", "d1", "--created-at", "2026-06-01T00:01:00.000Z", ...s]);
  await run(["send", "s1", "--from", "agent:main", "--to", "agent:rev", "--intent", "request", "--content", "second", "--delivery-id", "d2", "--thread-id", "th-2", "--available-at", "2999-01-01T00:00:00.000Z", "--created-at", "2026-06-01T00:02:00.000Z", ...s]);
  return { s, store };
}

describe("agent-mailbox filters the help advertises", () => {
  it("list --participant-id and --role and --task-id narrow the sessions; --status filters", async () => {
    const { s } = await seeded();
    expect((await json(["list", "--participant-id", "agent:w1", ...s])).sessions.map((x: { id: string }) => x.id)).toEqual(["s1"]);
    expect((await json(["list", "--role", "reviewer", ...s])).sessions.map((x: { id: string }) => x.id)).toEqual(["s1"]);
    expect((await json(["list", "--task-id", "t-9", ...s])).sessions.map((x: { id: string }) => x.id)).toEqual(["s2"]);
    expect((await json(["list", "--limit", "1", ...s])).sessions).toHaveLength(1);
    expect((await json(["list", "--status", "closed", ...s])).sessions).toEqual([]);
    const text = (await run(["list", ...s])).out;
    expect(text).toMatch(/s1/);
    expect(text).toMatch(/s2/);
  });

  it("deliveries --available hides a delivery that is not yet available; --participant-id, --to, --from, --intent, --thread-id filter", async () => {
    const { s } = await seeded();
    const all = (await json(["deliveries", "--session-id", "s1", ...s])).deliveries.map((d: { id: string }) => d.id).sort();
    expect(all).toEqual(["d1", "d2"]);
    const available = (await json(["deliveries", "--session-id", "s1", "--available", "--now", "2026-06-02T00:00:00.000Z", ...s])).deliveries.map((d: { id: string }) => d.id);
    expect(available).toEqual(["d1"]);
    expect((await json(["deliveries", "--session-id", "s1", "--participant-id", "agent:rev", ...s])).deliveries.map((d: { id: string }) => d.id)).toEqual(["d2"]);
    expect((await json(["deliveries", "--session-id", "s1", "--to", "agent:w1", ...s])).deliveries.map((d: { id: string }) => d.id)).toEqual(["d1"]);
    expect((await json(["deliveries", "--session-id", "s1", "--from-id", "agent:main", "--intent", "request", ...s])).deliveries.map((d: { id: string }) => d.id)).toEqual(["d2"]);
    expect((await json(["deliveries", "--session-id", "s1", "--thread-id", "th-2", ...s])).deliveries.map((d: { id: string }) => d.id)).toEqual(["d2"]);
    expect((await json(["pending", "--session-id", "s1", "--status", "queued", "--limit", "1", ...s])).deliveries).toHaveLength(1);
    expect((await run(["deliveries", "--session-id", "s1", ...s])).out).toMatch(/d1/);
  });
});

describe("agent-mailbox claim, takeover, close", () => {
  it("claim with nothing claimable says so and --check exits 1; a claimed delivery acks, and --takeover needs a reason", async () => {
    const { s } = await seeded();
    const none = await run(["claim", "s2", "--to", "agent:w1", ...s]);
    expect(none.code).toBe(0);
    expect(none.out).toMatch(/No claimable mailbox delivery for agent:w1 in s2/);
    expect((await run(["claim", "s2", "--to", "agent:w1", "--check", ...s])).code).toBe(1);
    expect((await json(["claim", "s2", "--to", "agent:w1", ...s])).claimed).toBe(false);

    const claimed = await run(["claim", "s1", "--to", "agent:w1", "--claimer", "agent:w1", "--lease-ms", "60000", "--now", "2026-06-01T00:03:00.000Z", ...s]);
    expect(claimed.out).toMatch(/d1/);
    await expect(agentMailboxCommand(["ack", "d1", "--takeover", ...s])).rejects.toThrow(/requires --by/);
    await expect(agentMailboxCommand(["ack", "d1", "--by", "agent:other", "--takeover", ...s])).rejects.toThrow(/requires a reason/);
    const failedAck = await run(["ack", "d1", "--by", "agent:w1", "--status", "failed", "--summary", "could not", "--check", ...s]);
    expect(failedAck.code).toBe(1);
    const delivery = (await json(["delivery", "d1", ...s])).delivery;
    expect(delivery.status).toBe("failed");
  });

  it("pause, reopen, archive and close change the session status, and an unknown session is an error", async () => {
    const { s } = await seeded();
    const status = async () => (await json(["get", "s1", ...s])).snapshot.session.status;
    expect(await status()).toBe("open");
    await run(["pause", "s1", ...s]);
    expect(await status()).toBe("paused");
    await run(["reopen", "s1", ...s]);
    expect(await status()).toBe("open");
    await run(["archive", "s1", ...s]);
    expect(await status()).toBe("archived");
    await run(["close", "s1", ...s]);
    expect(await status()).toBe("closed");
    await expect(agentMailboxCommand(["send", "nope", "--from", "agent:main", "--to", "agent:w1", "--content", "x", ...s])).rejects.toThrow(/Agent mailbox session not found: nope/);
    expect((await run(["get", "s1", ...s])).out).toMatch(/s1/);
  });

  it("unknown command, missing arguments and help", async () => {
    await expect(agentMailboxCommand(["frobnicate"])).rejects.toThrow("Unknown agent-mailbox command: frobnicate");
    await expect(agentMailboxCommand(["open"])).rejects.toThrow(/Usage: omega agent-mailbox open/);
    await expect(agentMailboxCommand(["claim", "s1"])).rejects.toThrow(/Usage: omega agent-mailbox claim/);
    await expect(agentMailboxCommand(["ack"])).rejects.toThrow(/Usage: omega agent-mailbox ack/);
    expect((await run(["help"])).out).toMatch(/neutral agent-to-agent session bus/);
    expect((await run([])).code).toBe(0);
  });
});

describe("agent-mailbox parsers", () => {
  it("participants: defaults to a main, adds workers and reviewers once each, and rejects a malformed --participant", () => {
    const ps = agentMailboxParticipantsFromArgs(["--worker", "w1", "--worker-id", "w1", "--worker-id", "w2", "--reviewer", "r1", "--participant", "reviewer:r9"]);
    expect(ps.map((p) => `${p.role}:${p.endpoint.id}`)).toEqual(["reviewer:r9", "main:agent:main", "worker:w1", "worker:w2", "reviewer:r1"]);
    expect(agentMailboxParticipantsFromArgs(["--participant", "main:boss", "--main", "boss"]).map((p) => p.endpoint.id)).toEqual(["boss"]);
    expect(() => agentMailboxParticipantsFromArgs(["--participant", "noseparator"])).toThrow("Invalid --participant value: noseparator. Expected role:participantId.");
    expect(() => agentMailboxParticipantsFromArgs(["--participant", "worker:"])).toThrow(/Invalid --participant value/);
  });

  it("enums reject unknown values with the allowed ones", () => {
    expect(agentMailboxRoleFromCli("worker")).toBe("worker");
    expect(() => agentMailboxRoleFromCli("overlord")).toThrow(/overlord/);
    expect(() => agentMessageIntentFromCli("nonsense")).toThrow(/nonsense/);
    expect(() => agentMessagePriorityFromCli("whenever")).toThrow(/whenever/);
    expect(agentMessagePriorityFromCli("urgent")).toBe("urgent");
    expect(() => agentMessageConfidentialityFromCli("secret")).toThrow(/secret/);
    expect(agentMessageConfidentialityFromCli("restricted")).toBe("restricted");
    expect(() => agentMailboxAcknowledgementStatusFromCli("maybe")).toThrow(/maybe/);
    expect(agentMailboxAcknowledgementStatusFromCli("handled")).toBe("handled");
    expect(() => agentEndpointKindFromCli("toaster")).toThrow(/toaster/);
    expect(agentMailboxReference("x", undefined).id).toBe("x");
  });

  it("content: --content text, --content-json parsed, and neither is an error", async () => {
    expect(await agentMailboxContentFromArgs(["--content", "plain"])).toBe("plain");
    expect(await agentMailboxContentFromArgs(["--content-json", '{"a":1}'])).toEqual({ a: 1 });
    await expect(agentMailboxContentFromArgs([])).rejects.toThrow();
  });

  it("ack lock-timeout retry helper recovers on transient lock timeouts, preserves budget exhaustion, and recovers in CLI ack command", async () => {
    let transientCalls = 0;
    const ok = await acknowledgeMailboxWithLockRetry(
      async () => {
        transientCalls += 1;
        if (transientCalls < 3) {
          throw new Error("Timed out acquiring agent mailbox store lock: /tmp/mb.json.");
        }
        return "acked";
      },
      { maxRetries: 2, baseDelayMs: 5, maxDelayMs: 10 },
    );
    expect(ok).toBe("acked");
    expect(transientCalls).toBe(3);

    let nonTimeoutCalls = 0;
    await expect(
      acknowledgeMailboxWithLockRetry(async () => {
        nonTimeoutCalls += 1;
        throw new Error("validation failed");
      }),
    ).rejects.toThrow("validation failed");
    expect(nonTimeoutCalls).toBe(1);

    let storeMarkedCalls = 0;
    await expect(
      acknowledgeMailboxWithLockRetry(async () => {
        storeMarkedCalls += 1;
        const err = new Error("Timed out acquiring agent mailbox store lock: /tmp/mb.json.");
        Object.defineProperty(err, Symbol.for("omega.agentMailbox.ackLockRetryExhausted"), { value: true });
        throw err;
      }),
    ).rejects.toThrow(/Timed out acquiring agent mailbox store lock/);
    expect(storeMarkedCalls).toBe(1);

    const prevTimeout = process.env.OMEGA_FILE_STORE_LOCK_TIMEOUT_MS;
    process.env.OMEGA_FILE_STORE_LOCK_TIMEOUT_MS = "120";
    const d = await mkdtemp(path.join(tmpdir(), "omega-mailbox-cli-ack-retry-"));
    dirs.push(d);
    const file = path.join(d, "mailbox.json");
    const lockPath = `${path.resolve(file)}.lock`;
    try {
      await run(["open", "--session-id", "s-cli", "--objective", "cli ack retry", "--participant", "worker:agent:w1", "--store", file]);
      const sent = await run(["send", "s-cli", "--store", file, "--from", "agent:main", "--to", "agent:w1", "--content", "work", "--json"]);
      const deliveryId = (JSON.parse(sent.out) as { delivery: { id: string } }).delivery.id;
      await run(["claim", "s-cli", "--store", file, "--to", "agent:w1", "--claimer", "agent:w1", "--json"]);

      await mkdir(lockPath);
      await writeFile(
        path.join(lockPath, "owner.json"),
        JSON.stringify({ pid: process.pid, token: "cli-lock", createdAt: new Date().toISOString(), storePath: path.resolve(file) }),
        "utf8",
      );
      setTimeout(() => {
        void rm(lockPath, { recursive: true, force: true });
      }, 170);

      const ackRes = await run(["ack", deliveryId, "--store", file, "--by", "agent:w1", "--status", "handled", "--json"]);
      expect(ackRes.code).toBe(0);
      expect(JSON.parse(ackRes.out)).toMatchObject({ delivery: { id: deliveryId, status: "acknowledged" } });
    } finally {
      await rm(lockPath, { recursive: true, force: true });
      if (prevTimeout === undefined) delete process.env.OMEGA_FILE_STORE_LOCK_TIMEOUT_MS;
      else process.env.OMEGA_FILE_STORE_LOCK_TIMEOUT_MS = prevTimeout;
    }
  });
});
