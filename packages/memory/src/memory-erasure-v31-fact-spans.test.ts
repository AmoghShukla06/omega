/**
 * v3.1 STEER 2 item 5: a conversation fact that names the erased turn ONLY in metadata.fact.sourceSpans[].recordId (no
 * sourceRecordIds entry) is found and erased with the turn, in a default single-org store and in a configured multi-tenant store with
 * orgId on every record. In-memory, file (keyed), file (`encryption: false`). Synthetic fixtures; no network.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { verifiablyDeleteMemory } from "./memory-deletion.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  type MemoryConnector,
  type MemoryStore,
} from "./stores/memory.js";

const CANARY = "OME69V31_SPANS_CANARY_ana_contact_3307";
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

type Kind = "memory" | "file-keyed" | "file-plain";
type Mode = "single-org" | "multi-tenant";
const binding = (mode: Mode) => ({
  ...(mode === "multi-tenant" ? { orgId: "org-a" } : {}),
  ownerId: "owner-a",
  agentId: "agent-a",
  sessionId: "session-a",
});

async function open(kind: Kind, mode: Mode): Promise<MemoryConnector> {
  const options = mode === "multi-tenant" ? { tenancy: "multi-tenant" as const } : {};
  if (kind === "memory") return new InMemoryMemoryStore(options) as unknown as MemoryConnector;
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ome69v31-spans-"));
  dirs.push(dir);
  return new FileMemoryStore(
    path.join(dir, "memory.json"),
    kind === "file-plain" ? { ...options, encryption: false } : options,
  ) as unknown as MemoryConnector;
}

function administrator(store: MemoryConnector): MemoryStore {
  return new Proxy(store as unknown as MemoryStore, {
    get(inner, key) {
      if (key === "list")
        return (scope: Parameters<MemoryStore["list"]>[0]) =>
          inner.list(scope, { allTenants: true });
      if (key === "delete")
        return (id: string, opts: Parameters<MemoryStore["delete"]>[1]) =>
          inner.delete(id, {
            ...opts,
            allTenants: true,
            actor: { userId: "fixture-administrator" },
          });
      const held = Reflect.get(inner, key);
      return typeof held === "function" ? held.bind(inner) : held;
    },
  });
}

describe("v3.1: a fact naming the turn only in sourceSpans", () => {
  for (const kind of ["memory", "file-keyed", "file-plain"] as const) {
    for (const mode of ["single-org", "multi-tenant"] as const) {
      it(`(spans) ${kind} ${mode}: the fact is found and erased, and the receipt verifies`, async () => {
        const store = await open(kind, mode);
        const t1 = await (store as unknown as MemoryStore).put({
          ...binding(mode),
          scope: "session",
          kind: "episodic",
          content: "Ana shared her contact detail",
          tags: ["conversation"],
          importance: 0.3,
        } as never);
        const f1 = await (store as unknown as MemoryStore).put({
          ...binding(mode),
          scope: "session",
          kind: "semantic",
          content: "Ana shared a contact detail",
          tags: ["conversation-fact"],
          importance: 0.5,
          metadata: {
            fact: {
              version: "omega-conversation-fact/v1",
              subject: "Ana",
              relation: "shared",
              object: CANARY,
              sourceRecordIds: [],
              sourceTurnIds: ["t1"],
              sourceSpans: [
                { recordId: t1.id, turnId: "t1", start: 0, end: 10, quote: "Ana shared" },
              ],
            },
          },
        } as never);
        const receipt = await verifiablyDeleteMemory(administrator(store), t1.id, {
          verifyAttempts: 1,
          verifyRetryDelayMs: 0,
        });
        const ids = new Set(
          (await store.list(undefined, { allTenants: true } as never)).map((record) => record.id),
        );
        expect(
          { factLive: ids.has(f1.id), verified: receipt.verified },
          "a fact naming the turn only in sourceSpans was not reached",
        ).toEqual({ factLive: false, verified: true });
      });
    }
  }
});
