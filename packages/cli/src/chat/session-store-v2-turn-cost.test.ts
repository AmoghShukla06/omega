/**
 * What one turn of a long chat costs the session record: strings scanned for secrets, record files written and bytes
 * written, counted rather than timed. The masking guarantees that the saved work must not weaken are checked here too.
 */
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSpec, Message } from "@omega/core";
import { registerHeldSecretValues } from "../connect/known-secret-values.js";
import { persistTranscriptToRecord, persistWorkflowReceipt } from "./session-controls.js";
import {
  ChatSessionStoreV2,
  chatSessionRecordFileName,
  chatSessionStoreV2Root,
} from "./session-store-v2.js";
import {
  CHAT_WORKFLOW_TURN_RECEIPT_PROTOCOL,
  type ChatWorkflowTurnReceipt,
} from "./workflow-turn-receipt.js";

const work = vi.hoisted(() => ({ strings: 0, writes: 0, bytes: 0 }));
vi.mock("@omega/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/core")>();
  return {
    ...actual,
    redactSecretsInText: (...args: Parameters<typeof actual.redactSecretsInText>) => {
      work.strings += 1;
      return actual.redactSecretsInText(...args);
    },
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    writeFile: (...args: Parameters<typeof actual.writeFile>) => {
      if (/[/\\]records[/\\]/.test(String(args[0]))) {
        work.writes += 1;
        work.bytes += Buffer.byteLength(String(args[1]));
      }
      return actual.writeFile(...args);
    },
  };
});

const agent: AgentSpec = {
  id: "omega-chat",
  name: "Omega",
  instructions: "chat",
  model: "fixture",
};
const receipt = (reason: string): ChatWorkflowTurnReceipt => ({
  protocol: CHAT_WORKFLOW_TURN_RECEIPT_PROTOCOL,
  routeMode: "auto",
  source: "auto",
  classifier: { route: "direct", reason, signalCount: 0, signals: [] },
  routeControl: false,
  execution: { modelTurn: true, taskTree: { expected: false, toolCalled: false } },
});
const history = (turns: number): Message[] =>
  Array.from({ length: turns }, (_, turn): Message[] => [
    { role: "user", content: `Question ${turn} about the build` },
    { role: "assistant", content: `Answer ${turn}: the build passed` },
  ]).flat();

let directory: string;
let storePath: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "omega-session-turn-cost-"));
  storePath = path.join(directory, "chat-sessions.json");
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const open = () => new ChatSessionStoreV2(storePath, { notify: () => {} });
const recordPath = (id: string) =>
  path.join(chatSessionStoreV2Root(storePath), "records", chatSessionRecordFileName(id));
const recordText = (id: string) => readFile(recordPath(id), "utf8");
const start = async (store: ChatSessionStoreV2): Promise<string> =>
  (
    await store.create({
      agent,
      input: { input: "", sessionId: "long", workspaceId: "project" },
      metadata: { chatSessionId: "long", transcript: [] },
    })
  ).id;

/** The three saves of a turn: what was dispatched, the workflow receipt when the turn settles, then the transcript. */
async function saveTurn(
  store: ChatSessionStoreV2,
  id: string,
  turn: number,
): Promise<{ strings: number; writes: number; bytes: number }> {
  Object.assign(work, { strings: 0, writes: 0, bytes: 0 });
  await store.update(id, { metadata: { dispatched: `turn-${turn}` } });
  await persistWorkflowReceipt(store, id, receipt("no signals"));
  expect((await persistTranscriptToRecord(store, id, history(turn))).saved).toBe(true);
  return { ...work };
}

async function turnCost(
  turns: number,
): Promise<{ strings: number; writes: number; bytes: number; size: number }> {
  const store = open();
  const id = await start(store);
  await saveTurn(store, id, turns - 1);
  const cost = await saveTurn(store, id, turns);
  return { ...cost, size: (await stat(recordPath(id))).size };
}

describe("the cost of saving one turn", () => {
  it("scans only the new strings, however long the chat is", async () => {
    const short = await turnCost(20);
    const long = await turnCost(600);
    expect(long.strings).toBe(short.strings);
    expect(long.strings).toBeLessThan(20);
  });

  it("writes the record twice, not three times, when the workflow receipt is the one already saved", async () => {
    const cost = await turnCost(600);
    expect(cost.writes).toBe(2);
    expect(cost.bytes).toBeLessThanOrEqual(2 * cost.size);
  });

  it("scans the whole chat once when it is opened again, then only new strings", async () => {
    const id = await start(open());
    await persistTranscriptToRecord(open(), id, history(300));
    const reopened = open();
    expect((await saveTurn(reopened, id, 301)).strings).toBeGreaterThan(600);
    expect((await saveTurn(reopened, id, 302)).strings).toBeLessThan(20);
  });
});

describe("what the saved work must not weaken", () => {
  it("masks a key learned later in turns that were saved before it was known", async () => {
    const learned = "Kd3Vh8Tn5Wq1Zc7Lm9Xb2Rf6Yp4Js0Ga";
    const store = open();
    const id = await start(store);
    await persistTranscriptToRecord(store, id, [
      { role: "user", content: `The deployment uses ${learned}.` },
      ...history(3),
    ]);
    await persistTranscriptToRecord(store, id, [
      { role: "user", content: `The deployment uses ${learned}.` },
      ...history(4),
    ]);
    expect(await recordText(id)).toContain(learned);
    registerHeldSecretValues([learned]);
    await store.update(id, { metadata: { unrelated: true } });
    expect(await recordText(id)).not.toContain(learned);
    await persistTranscriptToRecord(store, id, [
      { role: "user", content: `The deployment uses ${learned}.` },
      ...history(5),
    ]);
    expect(await recordText(id)).not.toContain(learned);
    expect(await recordText(id)).toContain("The deployment uses [redacted].");
  });

  it("writes an unchanged workflow receipt when a key was learned since the last write", async () => {
    const learned = "Pw5Bn2Rk8Hd4Sx9Qe1Ug7Cv3Mj6Zt0Lf";
    const store = open();
    const id = await start(store);
    await persistWorkflowReceipt(store, id, receipt("no signals"));
    await persistTranscriptToRecord(store, id, [
      { role: "user", content: `The gateway uses ${learned}.` },
    ]);
    registerHeldSecretValues([learned]);
    await persistWorkflowReceipt(store, id, receipt("no signals"));
    expect(await recordText(id)).not.toContain(learned);
  });

  it("writes an unchanged workflow receipt when a window that does not know a key wrote the record since", async () => {
    const known = "Tz6Fw3Gy9Np2Vb8Xk5Ja1Sr7Qd4Hm0Ue";
    registerHeldSecretValues([known]);
    const store = open();
    const id = await start(store);
    await persistTranscriptToRecord(store, id, [
      { role: "user", content: `The worker uses ${known}.` },
    ]);
    await persistWorkflowReceipt(store, id, receipt("no signals"));
    const masked = await recordText(id);
    expect(masked).toContain("The worker uses [redacted].");
    // Known keys are shared by the whole process, so the other window's write is made by hand.
    await writeFile(recordPath(id), masked.replace("[redacted]", known), "utf8");
    await persistWorkflowReceipt(store, id, receipt("no signals"));
    expect(await recordText(id)).not.toContain(known);
  });

  it("writes a workflow receipt that is new, fail-closed, or replaced by another window", async () => {
    const store = open();
    const id = await start(store);
    const writes = async (run: () => Promise<void>): Promise<number> => {
      work.writes = 0;
      await run();
      return work.writes;
    };
    expect(await writes(() => persistWorkflowReceipt(store, id, receipt("first")))).toBe(1);
    expect(await writes(() => persistWorkflowReceipt(store, id, receipt("first")))).toBe(0);
    expect(await writes(() => persistWorkflowReceipt(store, id, receipt("second")))).toBe(1);
    expect(
      await writes(() =>
        persistWorkflowReceipt(store, id, receipt("second"), { failClosed: true }),
      ),
    ).toBe(1);
    expect(await writes(() => persistWorkflowReceipt(open(), id, receipt("other window")))).toBe(1);
    expect(await writes(() => persistWorkflowReceipt(store, id, receipt("second")))).toBe(1);
    expect((await open().get(id))?.metadata?.["workflowReceipt"]).toEqual(receipt("second"));
    expect(await writes(() => persistWorkflowReceipt(store, id, undefined))).toBe(1);
    expect(await writes(() => persistWorkflowReceipt(store, id, undefined))).toBe(0);
  });

  it("does not write the record again for an unchanged receipt when a search wrote its index in between", async () => {
    const store = open();
    const id = await start(store);
    await saveTurn(store, id, 3);
    expect((await store.searchCandidates("question")).records).toHaveLength(1);
    work.writes = 0;
    await persistWorkflowReceipt(store, id, receipt("no signals"));
    expect(work.writes).toBe(0);
  });

  it("keeps the turns another window saved when this one saves something else", async () => {
    const first = open();
    const id = await start(first);
    await persistTranscriptToRecord(first, id, history(2));
    await persistTranscriptToRecord(open(), id, history(9));
    await first.update(id, { metadata: { dispatched: "next" } });
    expect(((await first.get(id))?.metadata?.["transcript"] as unknown[]).length).toBe(18);
  });
});
