import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { knownSecretValues } from "../connect/known-secret-values.js";
import { ChatSessionStoreV2, chatSessionRecordFileName, chatSessionStoreV2Root } from "./session-store-v2.js";

const fixture = vi.hoisted(() => ({ current: [] as string[], unreadable: false }));
vi.mock("../connect/store.js", () => ({
  OmegaConnectStore: class {
    async load() {
      if (fixture.unreadable) throw new Error("synthetic store unavailable");
      return { credentials: Object.fromEntries(fixture.current.map((value, index) => [String(index), {
        secret: { reveal: () => value }
      }])) };
    }
  }
}));
vi.mock("../connect/known-secret-values.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../connect/known-secret-values.js")>();
  // The real collector and held registry, but never the test runner's environment or real connect store.
  return { ...actual, knownSecretValues: (env: NodeJS.ProcessEnv = {}) => actual.knownSecretValues(env) };
});

const FIRST = "Fa7Qm2Xc9Vb4Nn8Kk1Pp6Rr3Tt0Yy5Ww";
const SECOND = "Sb8Ln3Yd0Wc5Oo9Ll2Qq7Ss4Uu1Zz6Xx";
const agent = { id: "fixture-chat", name: "Fixture", instructions: "offline", model: "fixture" };
let directory: string;
let legacyPath: string;
beforeEach(async () => {
  fixture.current = [];
  fixture.unreadable = false;
  directory = await mkdtemp(path.join(tmpdir(), "omega-session-refresh-"));
  legacyPath = path.join(directory, "chat-sessions.json");
});
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });
const open = (file = legacyPath) => new ChatSessionStoreV2(file, { notify: () => {} });
const recordBytes = (id: string, file = legacyPath) => readFile(path.join(chatSessionStoreV2Root(file), "records", chatSessionRecordFileName(id)), "utf8");

async function create(store: ChatSessionStoreV2) {
  return store.create({
    agent, input: { input: "hello", sessionId: "fixture-session", workspaceId: "fixture-project" },
    metadata: { chatSessionId: "fixture-session", projectId: "fixture-project", transcript: [] }
  });
}

describe("J08-F03 dynamic session credential redaction", () => {
  it("masks a credential added after startup in the existing session record and index", async () => {
    const store = open();
    const record = await create(store);
    fixture.current = [FIRST]; // offline stand-in for in-chat login
    await store.update(record.id, { metadata: {
      chatSessionId: "fixture-session", projectId: FIRST,
      transcript: [{ role: "user", content: `The deployment service uses ${FIRST}.` }]
    } });
    const written = await recordBytes(record.id);
    expect(written).not.toContain(FIRST);
    expect(written).toContain("The deployment service uses");
    expect(await readFile(path.join(chatSessionStoreV2Root(legacyPath), "index.json"), "utf8")).not.toContain(FIRST);
    expect((await open().get(record.id))?.id).toBe(record.id);
  });

  it("masks a held credential before the index row's label is cut, so no part of it is kept", async () => {
    const long = `${FIRST}${SECOND}${FIRST}`;
    fixture.current = [long];
    const store = open();
    const record = await create(store);
    await store.update(record.id, { metadata: {
      sessionTitle: `${"why is this title refused ".repeat(4)}${long}`,
      transcript: [{ role: "user", content: `${"why is this refused ".repeat(4)}${long}` }]
    } });
    const index = await readFile(path.join(chatSessionStoreV2Root(legacyPath), "index.json"), "utf8");
    expect(index).not.toContain(long.slice(0, 12));
    const [row] = await store.listSessionIndexEntries();
    expect(row?.firstMessage).toContain("why is this refused");
    expect(row?.title).toContain("why is this title refused");
  });

  it("keeps old credentials masked after rotation and removal, including in a new store instance", async () => {
    fixture.current = [FIRST];
    const store = open();
    const record = await create(store);
    fixture.current = [SECOND];
    await store.update(record.id, { metadata: { transcript: [{ role: "assistant", content: `Used ${FIRST} then ${SECOND}.` }] } });
    expect(await recordBytes(record.id)).not.toContain(FIRST);
    expect(await recordBytes(record.id)).not.toContain(SECOND);
    fixture.current = [];
    await open().update(record.id, { metadata: { transcript: [{ role: "user", content: `Old values were ${FIRST} and ${SECOND}.` }] } });
    expect(await recordBytes(record.id)).not.toContain(FIRST);
    expect(await recordBytes(record.id)).not.toContain(SECOND);
  });

  it("retains observed environment credentials when that variable is replaced or removed", async () => {
    const oldValue = "Ec9Mn4Ze1Xd6Pp0Mm3Rr8Tt5Vv2Aa7Yy";
    const newValue = "Fd0No5Af2Ye7Qq1Nn4Ss9Uu6Ww3Bb8Zz";
    await knownSecretValues({ MISTRAL_API_KEY: oldValue });
    await knownSecretValues({ MISTRAL_API_KEY: newValue });
    expect(await knownSecretValues({})).toEqual(expect.arrayContaining([oldValue, newValue]));
  });

  it("retains observed connection credentials if the connection store later cannot be read", async () => {
    const held = "Ge1Op6Bg3Zf8Rr2Oo5Tt0Vv7Xx4Cc9Aa";
    fixture.current = [held];
    await knownSecretValues({});
    fixture.unreadable = true;
    expect(await knownSecretValues({})).toContain(held);
  });

  it("uses the same safe set for legacy record migration and leaves the original legacy bytes untouched", async () => {
    fixture.current = [FIRST];
    const seed = await create(open());
    const migratedPath = path.join(directory, "legacy", "chat-sessions.json");
    const legacy = JSON.stringify([{ ...seed, metadata: { ...seed.metadata, transcript: [{ role: "user", content: `Uses ${FIRST}.` }] } }]);
    await mkdir(path.dirname(migratedPath));
    await writeFile(migratedPath, legacy);
    const migrated = open(migratedPath);
    expect((await migrated.list()).length).toBe(1);
    expect(await recordBytes(seed.id, migratedPath)).not.toContain(FIRST);
    expect(await readFile(migratedPath, "utf8")).toBe(legacy);
    expect(JSON.parse(await readFile(path.join(chatSessionStoreV2Root(migratedPath), "migration.json"), "utf8"))).toMatchObject({ migrated: 1 });
  });
});
