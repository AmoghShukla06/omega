/**
 * W3-12 — session-handoff queue proof. Deterministic (injected clock), no network, no real home:
 * every store/verify call is given an `env` with `OMEGA_HOME` pointed at a per-test tmp dir so the
 * machine-local HMAC key never touches the real Omega home.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Message } from "@omega/core";
import {
  buildSessionHandoffTranscriptDigest,
  drainPendingSessionHandoffs,
  fileSessionHandoffStore,
  memorySessionHandoffStore,
  resolveSessionHandoffRepository,
  resolveSessionHandoffStorePath,
  sessionHandoffKeyPath,
  sessionHandoffReturnReview,
  verifySessionHandoffChain,
  type AppendSessionHandoffInput,
  type SessionHandoffFireOutcome,
  type SessionHandoffRecord,
  type SessionHandoffStore
} from "./session-handoff.js";

const T0 = 1_750_000_000_000;

let tmpRoots: string[] = [];
function tmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}
afterEach(() => {
  for (const root of tmpRoots) rmSync(root, { recursive: true, force: true });
  tmpRoots = [];
});

/** A workspace + an isolated OMEGA_HOME so the HMAC key lands in a tmp dir, not the real home. */
function scope(): { workspaceRoot: string; env: NodeJS.ProcessEnv; now: () => Date } {
  return {
    workspaceRoot: tmpDir("omega-handoff-ws-"),
    env: { ...process.env, OMEGA_HOME: tmpDir("omega-handoff-home-") },
    now: () => new Date(T0)
  };
}

const APPEND: Omit<AppendSessionHandoffInput, "instruction"> = {
  sessionId: "chat-ab12",
  projectId: "proj-1",
  target: "daemon",
  turns: 3,
  transcriptDigest: "user: fix the parser"
};

function completedFire(runId: string, mergeReceiptId?: string): (record: SessionHandoffRecord) => Promise<SessionHandoffFireOutcome> {
  return async () => ({
    status: "completed",
    runId,
    artifact: { runId, ...(mergeReceiptId !== undefined ? { mergeReceiptId, mergeReceiptStatus: "applied" as const } : {}) }
  });
}

describe("session handoff repository — checkout metadata", () => {
  it("seals the remote URL without its user, password, query or fragment", async () => {
    const repo = tmpDir("omega-handoff-repo-");
    const git = (...args: string[]): string => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    git("-c", "user.email=fixture@example.test", "-c", "user.name=fixture", "commit", "-q", "--allow-empty", "-m", "init");
    git("remote", "add", "origin", "https://user:pass-word@git.example.test:8443/team/app.git?private_token=query-word&ref=main#fragment-word");

    expect(await resolveSessionHandoffRepository(repo)).toEqual({
      repositoryUrl: "https://git.example.test:8443/team/app.git",
      commitSha: git("rev-parse", "HEAD")
    });
  });
});

describe("session handoff store — seal + keyed chain", () => {
  it("seals a pending, artifact-only record and chains the next append from its hash", () => {
    const s = scope();
    const store = fileSessionHandoffStore(s.workspaceRoot, s);
    const first = store.append({ ...APPEND, instruction: "fix parser" });
    expect(first.record.status).toBe("pending");
    expect(first.record.artifactOnly).toBe(true);
    expect(first.record.prevHash).toBe("genesis");
    expect(first.record.createdAt).toBe(new Date(T0).toISOString());

    const second = store.append({ ...APPEND, instruction: "then run the suite" });
    expect(second.record.prevHash).toBe(first.record.hash);

    const snapshot = store.load();
    expect(snapshot.chainOk).toBe(true);
    expect(snapshot.records.map((r) => r.instruction)).toEqual(["fix parser", "then run the suite"]);
  });

  it("persists across store instances and writes the queue + key 0600", () => {
    const s = scope();
    fileSessionHandoffStore(s.workspaceRoot, s).append({ ...APPEND, instruction: "task" });
    const file = resolveSessionHandoffStorePath(s.workspaceRoot);
    expect(existsSync(file)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(sessionHandoffKeyPath(s.env)).mode & 0o777).toBe(0o600);
    // A fresh instance reads the durable queue back and verifies it.
    const reopened = fileSessionHandoffStore(s.workspaceRoot, s).load();
    expect(reopened.records).toHaveLength(1);
    expect(reopened.chainOk).toBe(true);
  });

  it("a queue shipped from another machine (foreign key) never self-validates", () => {
    const s = scope();
    fileSessionHandoffStore(s.workspaceRoot, s).append({ ...APPEND, instruction: "task" });
    // Same file, but the reader has a DIFFERENT OMEGA_HOME (no matching key) — as if cloned from a repo.
    const foreignEnv = { ...process.env, OMEGA_HOME: tmpDir("omega-handoff-foreign-") };
    const asForeign = fileSessionHandoffStore(s.workspaceRoot, { env: foreignEnv, now: s.now }).load();
    expect(asForeign.records).toHaveLength(1); // listable
    expect(asForeign.chainOk).toBe(false); // never honored
  });

  it("a tampered instruction breaks the chain (tamper-evident)", () => {
    const s = scope();
    const store = fileSessionHandoffStore(s.workspaceRoot, s);
    store.append({ ...APPEND, instruction: "safe task" });
    const file = resolveSessionHandoffStorePath(s.workspaceRoot);
    const doc = JSON.parse(readFileSync(file, "utf8")) as { records: { instruction: string }[] };
    doc.records[0]!.instruction = "rm -rf / --injected";
    writeFileSync(file, JSON.stringify(doc), "utf8");
    expect(store.load().chainOk).toBe(false);
  });

  it("quarantines an unverifiable prior queue on the next append (never laundered)", () => {
    const s = scope();
    const file = resolveSessionHandoffStorePath(s.workspaceRoot);
    const store = fileSessionHandoffStore(s.workspaceRoot, s);
    store.append({ ...APPEND, instruction: "first" });
    // Corrupt the file, then append: the tampered store is moved aside, the new record starts clean.
    writeFileSync(file, "{ not valid json", "utf8");
    const result = store.append({ ...APPEND, instruction: "second" });
    expect(result.quarantinedTo).toBeDefined();
    expect(existsSync(path.join(s.workspaceRoot, result.quarantinedTo!))).toBe(true);
    const reloaded = store.load();
    expect(reloaded.chainOk).toBe(true);
    expect(reloaded.records.map((r) => r.instruction)).toEqual(["second"]);
    expect(reloaded.quarantined?.length).toBe(1);
  });

  it("verifies an empty chain trivially", () => {
    expect(verifySessionHandoffChain([], scope().env)).toBe(true);
  });
});

describe("drainPendingSessionHandoffs", () => {
  it("claims then settles each pending handoff, records the artifact, and is idempotent", async () => {
    const s = scope();
    const store = fileSessionHandoffStore(s.workspaceRoot, s);
    const a = store.append({ ...APPEND, instruction: "one" }).record;
    store.append({ ...APPEND, instruction: "two" });

    const summary = await drainPendingSessionHandoffs({ store, now: T0 + 5, fire: completedFire("run-x") });
    expect(summary).toMatchObject({ chainOk: true, pending: 2, drained: 2, completed: 2, failed: 0 });
    expect(summary.records.map((r) => r.artifactRunId)).toEqual(["run-x", "run-x"]);

    const after = store.load().records;
    expect(after.every((r) => r.status === "completed")).toBe(true);
    const settled = after.find((r) => r.id === a.id)!;
    expect(settled.settledAt).toBe(new Date(T0 + 5).toISOString());
    expect(settled.dispatchedAt).toBe(new Date(T0 + 5).toISOString());
    expect(settled.artifact?.runId).toBe("run-x");

    // A second drain finds nothing pending — no double-execution.
    let fired = 0;
    const again = await drainPendingSessionHandoffs({
      store,
      now: T0 + 10,
      fire: async () => { fired += 1; return { status: "completed" }; }
    });
    expect(again.drained).toBe(0);
    expect(fired).toBe(0);
  });

  it("runs NOTHING on a queue that failed verification (fail-closed)", async () => {
    const s = scope();
    const store = fileSessionHandoffStore(s.workspaceRoot, s);
    store.append({ ...APPEND, instruction: "task" });
    const file = resolveSessionHandoffStorePath(s.workspaceRoot);
    const doc = JSON.parse(readFileSync(file, "utf8")) as { records: { hash: string }[] };
    doc.records[0]!.hash = "forged";
    writeFileSync(file, JSON.stringify(doc), "utf8");

    let fired = 0;
    const summary = await drainPendingSessionHandoffs({
      store,
      now: T0,
      fire: async () => { fired += 1; return { status: "completed" }; }
    });
    expect(summary.chainOk).toBe(false);
    expect(summary.drained).toBe(0);
    expect(fired).toBe(0);
  });

  it("settles a record FAILED when fire throws (never silently retried)", async () => {
    const s = scope();
    const store = memorySessionHandoffStore(s);
    store.append({ ...APPEND, instruction: "boom" });
    const summary = await drainPendingSessionHandoffs({
      store,
      now: T0,
      fire: async () => { throw new Error("runtime exploded"); }
    });
    expect(summary).toMatchObject({ completed: 0, failed: 1 });
    expect(summary.records[0]).toMatchObject({ status: "failed", detail: "runtime exploded" });
    expect(store.load().records[0]!.status).toBe("failed");
  });

  it("honors a drain limit, leaving the rest pending for the next tick", async () => {
    const s = scope();
    const store = memorySessionHandoffStore(s);
    store.append({ ...APPEND, instruction: "one" });
    store.append({ ...APPEND, instruction: "two" });
    const summary = await drainPendingSessionHandoffs({ store, now: T0, limit: 1, fire: completedFire("run-1") });
    expect(summary.drained).toBe(1);
    expect(store.load().records.filter((r) => r.status === "pending")).toHaveLength(1);
  });
});

describe("sessionHandoffReturnReview (the return channel)", () => {
  it("is undefined until a run settles with an artifact, then always requires review", async () => {
    const s = scope();
    const store = memorySessionHandoffStore(s);
    const record = store.append({ ...APPEND, instruction: "task" }).record;
    expect(sessionHandoffReturnReview(record)).toBeUndefined();

    await drainPendingSessionHandoffs({ store, now: T0, fire: completedFire("run-9", "merge-77") });
    const settled = store.load().records[0]!;
    const review = sessionHandoffReturnReview(settled);
    expect(review).toEqual({ mergeRequired: true, mergeReviewed: true, mergeReceiptId: "merge-77", mergeReceiptStatus: "applied" });
  });

  it("requires review even before a merge receipt exists (artifact-only, never auto-merge)", async () => {
    const s = scope();
    const store = memorySessionHandoffStore(s);
    store.append({ ...APPEND, instruction: "task" });
    await drainPendingSessionHandoffs({ store, now: T0, fire: completedFire("run-2") });
    const review = sessionHandoffReturnReview(store.load().records[0]!);
    expect(review).toEqual({ mergeRequired: true, mergeReviewed: false });
  });
});

describe("buildSessionHandoffTranscriptDigest", () => {
  it("joins roles and tail-bounds long transcripts", () => {
    const history: Message[] = [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi there" }
    ];
    expect(buildSessionHandoffTranscriptDigest(history)).toBe("user: hello\nassistant: hi there");
    const long: Message[] = [{ role: "user", content: "x".repeat(5000) }];
    const digest = buildSessionHandoffTranscriptDigest(long, 100);
    expect(digest.startsWith("…")).toBe(true);
    expect(digest.length).toBe(101);
  });
});

describe("memory store honesty", () => {
  it("reports persistent:false and does not touch disk", () => {
    const store: SessionHandoffStore = memorySessionHandoffStore(scope());
    expect(store.persistent).toBe(false);
    store.append({ ...APPEND, instruction: "task" });
    expect(store.load().records).toHaveLength(1);
  });
});
