import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore, type AgentSpec } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatSessionStoreV2, chatSessionRecordFileName, chatSessionStoreV2Root } from "../chat/session-store-v2.js";
import { loadSessionTranscript, persistTranscript } from "../chat/session-controls.js";
import { checkpointCompletedTurn } from "../chat/turn-checkpoint.js";
import { createFileBrain } from "../society/brain-store.js";
import { environmentSecretValues } from "./known-secret-values.js";
import * as knownSecrets from "./known-secret-values.js";

// Source-declared credential holders, not an invented *_FI_* name. The pinned base
// already collects all four; these are legitimate controls, NOT claimed RED cases.
const holders = ["FI_API_KEY", "FI_SECRET_KEY", "OMEGA_HUB_TOKEN", "OMEGA_MODEL_API_KEY"] as const;
const sinks = ["session-record", "turn-memory", "brain-insight", "brain-round-trip"] as const;
type Sink = (typeof sinks)[number];
const agent: AgentSpec = { id: "nt03-agent", name: "Fixture", instructions: "fixture", model: "fixture" };
const memoryOptions = { graph: true, embedder: null, selector: null, encryption: false } as const;
const sessionId = "nt03-session";
const projectId = "nt03-project";
const goal = "orchard planning";
const originalEnv = process.env;
let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-nt03-rval-"));
  // No inherited keys, real credential stores, model clients or network. Save only
  // the env object reference, never enumerate or print the runner's environment.
  process.env = { HOME: root, OMEGA_HOME: path.join(root, "empty-home"), OMEGA_PROFILE: "default", OMEGA_FI_TRACING: "off" };
});
afterEach(async () => {
  vi.restoreAllMocks();
  process.env = originalEnv;
  await rm(root, { recursive: true, force: true });
});

async function session() {
  const file = path.join(root, ".omega", "chat-sessions.json");
  const store = new ChatSessionStoreV2(file, { notify: () => undefined });
  const record = await store.create({ agent, input: { input: "ordinary prompt", sessionId, workspaceId: projectId }, metadata: { chatSessionId: sessionId, projectId } });
  return { file, store, record };
}

// Every returned string is the final file read after the real sink completed.
// Fresh instances assert that redaction did not replace persistence with a no-op.
async function persist(sink: Sink, text: string, expected: string): Promise<string[]> {
  if (sink === "session-record") {
    const { file, store, record } = await session();
    await persistTranscript(store, record.id, [{ role: "user", content: text }, { role: "assistant", content: "Acknowledged." }]);
    const bytes = await readFile(path.join(chatSessionStoreV2Root(file), "records", chatSessionRecordFileName(record.id)), "utf8");
    const loaded = await loadSessionTranscript(new ChatSessionStoreV2(file, { notify: () => undefined }), sessionId, projectId);
    expect(loaded).toMatchObject({ ok: true, recordId: record.id, history: [{ role: "user", content: expected }, { role: "assistant", content: "Acknowledged." }] });
    return [bytes];
  }
  if (sink === "turn-memory") {
    const { store, record } = await session();
    const file = path.join(root, "chat-memory.json");
    const result = await checkpointCompletedTurn({
      history: [], sessionStore: store, sessionRecordId: record.id,
      memory: new FileMemoryStore(file, memoryOptions), agentId: agent.id,
      projectId, sessionId, runId: "nt03-run", transcriptUserContent: "ordinary prompt",
      userInputForMemory: text, assistantContent: "Acknowledged."
    });
    expect(result.memoryRecorded).toBe(true);
    const bytes = await readFile(file, "utf8");
    const reopened = new FileMemoryStore(file, memoryOptions);
    expect((await reopened.list("workspace")).map((note) => note.content)).toEqual([expected]);
    const recalled = await reopened.search({ text: goal, scopes: ["workspace"], workspaceId: projectId, agentId: agent.id, limit: 5 });
    expect(recalled.map((hit) => hit.record.content)).toContain(expected);
    return [bytes];
  }
  const dir = path.join(root, "brain");
  const brain = createFileBrain(dir, true);
  if (sink === "brain-insight") {
    expect(await brain.contribute({ goal, artifact: "unused", insight: text, executionVerified: false, provenance: { source: "society-chat", sessionId } })).toEqual({ written: true });
    const bytes = await readFile(path.join(dir, "insights-brain.json"), "utf8");
    expect((await createFileBrain(dir, true).recall({ text: goal })).insights).toContain(expected);
    return [bytes];
  }
  // Both scalar artifact and array decomposition traverse maskedForBrain at :324;
  // their final bytes are written by the real verified-tree memory store.
  expect(await brain.contribute({ goal, artifact: text, decomposition: [text], executionVerified: true, provenance: { source: "elastic-society-chat", sessionId } })).toEqual({ written: true });
  const bytes = await Promise.all(["verified-tree.json", "decompositions-tree.json"].map((name) => readFile(path.join(dir, name), "utf8")));
  const sanitized = expected !== text;
  const verified = JSON.parse(bytes[0]!).verified;
  expect(Array.isArray(verified) && verified.length === 1 && verified[0]?.output === expected &&
    verified[0]?.sanitized === (sanitized ? true : undefined), "verified record persists expected content and sanitization status").toBe(true);
  const recalled = await createFileBrain(dir, true).recall({ text: goal });
  if (sanitized) {
    expect(recalled.verifiedSolutions.length === 0, "sanitized records are excluded from verified solutions").toBe(true);
  } else {
    expect(recalled.verifiedSolutions.length === 1 && recalled.verifiedSolutions[0]?.goal === goal &&
      recalled.verifiedSolutions[0]?.artifact === expected, "unchanged executed content remains a verified solution").toBe(true);
  }
  expect(recalled.decompositions).toEqual([{ goal, subtasks: [expected] }]);
  return bytes;
}

/**
 * A random synthetic secret with no digits: hex digits are mapped to letters, so the value can never
 * contain a digit run that a PII scrubber (card or phone numbers) rewrites on its own.
 */
function syntheticSecret(): string {
  return `synthetic_${randomBytes(16).toString("hex").replace(/[0-9]/g, (digit) => "ghijklmnop"[Number(digit)] ?? "g")}`;
}

for (const sink of sinks) {
  describe(`NT03 R-VAL final bytes: ${sink}`, () => {
    it.each(holders)("keeps already-collected %s masked and the persisted record usable", async (holder) => {
      // Generated in-test only; no value from an env file, external store or log.
      const value = holder === "OMEGA_HUB_TOKEN" ? `ohp_${randomBytes(20).toString("hex")}` : syntheticSecret();
      process.env[holder] = value;
      expect(environmentSecretValues()).toContain(value);
      const text = `orchard planning note ${value} remains useful`;
      const written = await persist(sink, text, "orchard planning note [redacted] remains useful");
      for (const bytes of written) {
        expect(bytes.includes(value)).toBe(false);
        expect(bytes).toContain("[redacted]");
        expect(() => JSON.parse(bytes)).not.toThrow();
      }
    });

    it.each(["FI_API_KEY", "FI_SECRET_KEY"])("known-bad control: dropping %s makes the final-byte probe detect the omission", async (holder) => {
      const value = syntheticSecret();
      process.env[holder] = value;
      const collect = knownSecrets.knownSecretValues;
      expect(await collect()).toContain(value);
      // Test-only fault injection, scoped to this test and restored after it. No
      // production collector edits and no claim that the unmodified base is RED.
      vi.spyOn(knownSecrets, "knownSecretValues").mockImplementation(async (env = process.env) => (await collect(env)).filter((candidate) => candidate !== value));
      const text = `orchard planning note ${value} remains useful`;
      const written = await persist(sink, text, text);
      expect(written.length).toBeGreaterThan(0);
      for (const bytes of written) expect(bytes.includes(value)).toBe(true);
    });

    it("keeps ordinary prose, FI configuration identifiers and short values byte-identical", async () => {
      const short = randomBytes(3).toString("hex"); // six chars: existing floor, not a new exception
      process.env.FI_API_KEY = short;
      process.env.FI_PROJECT_NAME = "orchard planning";
      process.env.OMEGA_FI_CAPTURE_CONTENT = "disabled";
      const text = `orchard planning uses FI_PROJECT_NAME and OMEGA_FI_CAPTURE_CONTENT; note ${short}; ordinary prose stays useful`;
      expect(environmentSecretValues()).toEqual([]);
      for (const bytes of await persist(sink, text, text)) {
        // Assert the exact JSON spelling on disk, not merely a redactor's return.
        expect(bytes).toContain(JSON.stringify(text));
      }
    });

    it("preserves the existing standalone passphrase exact-value boundary", async () => {
      const value = syntheticSecret();
      process.env.GPG_PASSPHRASE = value;
      expect(environmentSecretValues()).toEqual([]);
      const text = `orchard planning note ${value} remains useful`;
      for (const bytes of await persist(sink, text, text)) expect(bytes).toContain(JSON.stringify(text));
    });
  });
}
