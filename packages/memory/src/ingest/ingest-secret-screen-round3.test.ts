import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { ingestChunkedDocument, ingestMemoryConversation, ingestMemoryDocument } from "./pipeline.js";
import type { MemoryChunk, MemoryDocument } from "./types.js";

/**
 * round 3 (fi-security 56556fc8): a line-wrapped real-size JWT with one invisible character (N-1), name pairs
 * between non-adjacent siblings and flat alternating arrays (N-2), the writer's fixed names read through a Proxy `get`
 * (N-3), the pair bytes charged before they are built (N-4), one invisible-character set (N-5), the name anchor after
 * `/` or `+` and with the value on the next line (N-6), guillemets and CJK brackets under a name (quote set), and the
 * fix-forward items. Each RED refuses the whole call with nothing stored; the benign set is stored. Synthetic test keys
 * only, built by concatenation.
 */

const KID = "AKIA" + "QZ7RTW2X9YB4MKVD";
const PW = "Xk9mP2vL" + "7qR4tW8z";
const VALUE24 = "Zq8Rw2Lm" + "5Np7Xc4V" + "b9Tk3Hy6";
const binding = { scope: "workspace" as const, workspaceId: "w1" };

const b64url = (text: string) => Buffer.from(text).toString("base64url");
/** A synthetic JWT of `length` characters: a short header, a payload padded to size and a 43-character signature. */
function jwtOf(length: number): string {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const signature = b64url("synthetic-signature-for-tests-only!").slice(0, 43);
  let claims = "";
  let payload = b64url(JSON.stringify({ sub: "test-user", note: claims }));
  while (header.length + payload.length + signature.length + 2 < length) {
    claims += "x" + String(claims.length % 10);
    payload = b64url(JSON.stringify({ sub: "test-user", note: claims }));
  }
  return `${header}.${payload}.${signature}`;
}
const JWTS = [800, 1200, 1500].map((n) => [n, jwtOf(n)] as const);
const LONG_JWT = jwtOf(2600);

const FRAGMENTS = [KID.slice(4, 14), PW.slice(2, 12), VALUE24.slice(3, 15), ...JWTS.map(([, jwt]) => jwt.slice(60, 80)), LONG_JWT.slice(60, 80)];
const groups = (key: string, size: number): string[] => key.match(new RegExp(`.{1,${size}}`, "g"))!;
const wrap = (text: string, width: number, eol = "\n") => groups(text, width).join(eol);
const insertAt = (text: string, at: number, char: string) => `${text.slice(0, at)}${char}${text.slice(at)}`;

function newStore() {
  const store = new InMemoryMemoryStore({ writeGate: false });
  return { store, put: vi.spyOn(store, "put") };
}
function expectValueFree(value: unknown): void {
  const text = JSON.stringify(value);
  for (const fragment of FRAGMENTS) expect(text).not.toContain(fragment);
}
const consoleCalls: unknown[][] = [];
afterEach(() => { vi.restoreAllMocks(); consoleCalls.length = 0; });
async function expectRefused(run: () => Promise<unknown>, store: InMemoryMemoryStore, put: { mock: { calls: unknown[] } }): Promise<void> {
  for (const method of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { consoleCalls.push(args); });
  const before = JSON.stringify(await store.list());
  let caught: { code?: string; message?: string; details?: unknown } | undefined;
  try { await run(); } catch (error) { caught = { code: (error as { code?: string }).code, message: (error as Error).message, details: (error as { details?: unknown }).details }; }
  expect(caught?.code).toBe("MEMING_WRITE_BLOCKED");
  expectValueFree(caught);
  expectValueFree(consoleCalls);
  expect(put.mock.calls).toHaveLength(0);
  expect(JSON.stringify(await store.list())).toBe(before);
}
function doc(text: string, overrides: Partial<MemoryDocument> = {}): MemoryDocument {
  return { id: "notes", text, binding, provenance: { sourceUri: "file:///notes.txt", channel: "upload", actor: "user:ana" }, ...overrides };
}
const prose = (form: string) => `Deploy notes for the nightly job.\n${form}\nThe job runs nightly and posts a summary.`;
const PLAIN = "The deploy job uploads the build every night and posts a summary to the channel.";

function callerChunk(text: string, overrides: Record<string, unknown> = {}): MemoryChunk {
  return { id: "notes#0", documentId: "notes", index: 0, total: 1, text, headingPath: [], charStart: 0, charEnd: text.length, tokenEstimate: 10,
    contentHash: "0".repeat(64), binding, provenance: doc(text).provenance, tags: [], format: "prose", boundary: "paragraph", rendered: false, metadata: {},
    ...overrides } as unknown as MemoryChunk;
}
const DECLARED = { format: "prose", formatEvidence: "declared", formatReason: "test" } as never;

/** A Proxy over `target` whose `get` answers `value` for `name`, which `ownKeys` and the descriptors do not list. */
function hiddenGet<T extends object>(target: T, name: string, value: unknown): T {
  return new Proxy(target, { get: (t, key, receiver) => (key === name ? value : Reflect.get(t, key, receiver)) });
}

describe("N-1: a 76-column line-wrapped real-size JWT with one invisible character", () => {
  const CHARS = [["ZWSP", "​"], ["tag U+E0041", "\u{E0041}"], ["word joiner", "⁠"], ["soft hyphen", "­"]] as const;
  for (const [length, jwt] of JWTS) {
    const wrapped = wrap(jwt, 76);
    const lastLine = wrapped.lastIndexOf("\n") + 1;
    const offsets = [
      ["start", 5],
      ["middle", Math.floor(wrapped.length / 2)],
      ["near a wrap", 76 * 5 + 4], // the last character of a line, before its line break
      ["last line", lastLine + 10]
    ] as const;
    offsets.forEach(([where, at], k) => {
      const [charName, char] = CHARS[k]!;
      it(`${length} chars, ${charName} at the ${where}`, async () => {
        const { store, put } = newStore();
        expect(jwt.length).toBeGreaterThanOrEqual(length);
        await expectRefused(() => ingestMemoryDocument(doc(prose(insertAt(wrapped, at, char))), { store }), store, put);
      });
    });
  }
  it("1200 chars, CRLF-wrapped at 76, ZWSP in the middle", async () => {
    const { store, put } = newStore();
    const wrapped = wrap(JWTS[1]![1], 76, "\r\n");
    await expectRefused(() => ingestMemoryDocument(doc(prose(insertAt(wrapped, Math.floor(wrapped.length / 2), "​"))), { store }), store, put);
  });
  it("1500 chars, wrapped at 76 and indented two spaces (YAML block), ZWSP in the middle", async () => {
    const { store, put } = newStore();
    const wrapped = groups(JWTS[2]![1], 76).map((line) => `  ${line}`).join("\n");
    await expectRefused(() => ingestMemoryDocument(doc(prose(`token: |\n${insertAt(wrapped, 700, "​")}`)), { store }), store, put);
  });
  it("1500 chars, wrapped at 76 with a space before each line break, ZWSP in the middle", async () => {
    const { store, put } = newStore();
    await expectRefused(() => ingestMemoryDocument(doc(prose(insertAt(wrap(JWTS[2]![1], 76, " \n"), 700, "​"))), { store }), store, put);
  });
  it("1500 chars, wrapped at 64, ZWSP just after a line break", async () => {
    const { store, put } = newStore();
    const wrapped = wrap(JWTS[2]![1], 64);
    await expectRefused(() => ingestMemoryDocument(doc(prose(insertAt(wrapped, 65 * 7, "​"))), { store }), store, put);
  });
});

describe("N-2: every string child is paired with every secret-name sibling; flat alternating arrays", () => {
  it.each([
    ["{ name: 'api_key', type: 'string', value }", { setting: { name: "api_key", type: "string", value: VALUE24 } }],
    ["{ value, type: 'string', name: 'password' } (value first)", { setting: { value: PW, type: "string", name: "password" } }],
    ["{ name: 'client_secret', description, value } (a long sibling between)", { setting: { name: "client_secret", description: "used by the nightly job", value: VALUE24 } }],
    ["a name-shaped key with no value of its own: { token: true, label, value }", { setting: { token: true, label: "nightly", value: VALUE24 } }],
    ["a name-shaped key with no value of its own: { api_key: null, value }", { setting: { api_key: null, value: VALUE24 } }],
    ["rawHeaders [k1, v1, k2, v2, k3, v3]", { rawHeaders: ["Content-Type", "text/plain", "X-Api-Key", VALUE24, "Accept", "*/*"] }],
    ["a flat [k, v, k, v] array, secret pair second", { env: ["REGION", "eu-west-1", "DB_PASSWORD", PW] }]
  ])("%s", async (_name, metadata) => {
    const { store, put } = newStore();
    await expectRefused(() => ingestMemoryDocument(doc(PLAIN, { metadata: metadata as never }), { store }), store, put);
  });
});

describe("N-3: the writer's fixed names are read as the writer reads them (a Proxy `get` ownKeys does not list)", () => {
  it("a document Proxy whose `get` answers a key id for title", async () => {
    const { store, put } = newStore();
    await expectRefused(() => ingestMemoryDocument(hiddenGet(doc(`# Notes\n\n${PLAIN}`), "title", KID), { store }), store, put);
  });
  it("caller chunks: a document Proxy whose `get` answers a key id for title (stored in chunk metadata)", async () => {
    const { store, put } = newStore();
    await expectRefused(() => ingestChunkedDocument(hiddenGet(doc(PLAIN), "title", KID), [callerChunk(PLAIN)], { store }, DECLARED), store, put);
  });
  it("a document Proxy whose `get` answers a key id in tags", async () => {
    const { store, put } = newStore();
    await expectRefused(() => ingestMemoryDocument(hiddenGet(doc(PLAIN, { tags: ["ops"] }), "tags", ["ops", KID]), { store }), store, put);
  });
  it("a caller chunk Proxy whose `get` answers a key id in headingPath", async () => {
    const { store, put } = newStore();
    await expectRefused(() => ingestChunkedDocument(doc(PLAIN), [hiddenGet(callerChunk(PLAIN), "headingPath", ["Notes", KID])], { store }, DECLARED), store, put);
  });
  it("a document whose title getter answers differently on each plain read", async () => {
    const { store, put } = newStore();
    let reads = 0;
    const d = hiddenGet(doc(`# Notes\n\n${PLAIN}`), "title", undefined);
    const flipping = new Proxy(d, { get: (t, key, receiver) => (key === "title" ? (reads++ % 2 === 0 ? "Notes" : KID) : Reflect.get(t, key, receiver)) });
    await expectRefused(() => ingestMemoryDocument(flipping, { store }), store, put);
  });
});

describe("N-4: the pair bytes are charged before they are built", () => {
  it("a wide object under a long key path is refused in bounded time", async () => {
    const { store, put } = newStore();
    const wide: Record<string, string> = {};
    for (let k = 0; k < 20_000; k += 1) wide[`c${k}`] = "x";
    let metadata: Record<string, unknown> = wide;
    for (let level = 0; level < 30; level += 1) metadata = { [`section_${String(level).padStart(2, "0")}_${"k".repeat(90)}`]: metadata };
    const started = performance.now();
    await expectRefused(() => ingestMemoryDocument(doc(PLAIN, { metadata: metadata as never }), { store }), store, put);
    expect(performance.now() - started).toBeLessThan(10_000);
  }, 60_000);
});

describe("N-5: one invisible-character set for the token widening and the view", () => {
  it.each([
    ["U+3164 and U+115F", "ㅤ", "ᅟ"],
    ["U+FFA0 and U+1160", "ﾠ", "ᅠ"],
    ["U+17B4 and U+17B5", "឴", "឵"],
    ["a C0 control (U+0001) and a C1 control (U+0081)", "\u0001", "\u0081"]
  ])("%s, 1,200 characters apart inside a 2,600-character JWT", async (_name, first, second) => {
    const { store, put } = newStore();
    expect(LONG_JWT.length).toBeGreaterThanOrEqual(2600);
    const text = insertAt(insertAt(LONG_JWT, 1800, second), 600, first);
    await expectRefused(() => ingestMemoryDocument(doc(prose(text)), { store }), store, put);
  });
});

describe("N-6: the name anchor reads what the assigned-value detector reads", () => {
  it.each([
    ["user/password: <groups>", `user/password: ${groups(PW, 4).join(" ")}`],
    ["a+token= <groups>", `a+token= ${groups(VALUE24, 4).join(" ")}`],
    ["password: then the value on the next line", `password:\n${groups(PW, 4).join(" ")}`],
    ["API_KEY= then the value on the next line", `API_KEY=\n  ${groups(VALUE24, 4).join(" ")}`],
    ["`password =value` (P3)", `password =${groups(PW, 4).join(" ")}`]
  ])("%s", async (_name, form) => {
    const { store, put } = newStore();
    await expectRefused(() => ingestMemoryDocument(doc(prose(form)), { store }), store, put);
  });
});

describe("quote set: guillemets and CJK brackets under a name anchor", () => {
  it.each([
    ["password: «groups»", `password: «${groups(PW, 4).join(" ")}»`],
    ["api_key: ‹groups›", `api_key: ‹${groups(VALUE24, 4).join(" ")}›`],
    ["token=「groups」", `token=「${groups(VALUE24, 4).join(" ")}」`],
    ["client_secret: 『groups』", `client_secret: 『${groups(VALUE24, 4).join(" ")}』`]
  ])("%s", async (_name, form) => {
    const { store, put } = newStore();
    await expectRefused(() => ingestMemoryDocument(doc(prose(form)), { store }), store, put);
  });
});

describe("P2 EXISTING, fixed forward", () => {
  it.each([
    ["password: “one piece”", `password: “${PW}”`],
    ["api_key: «one piece»", `api_key: «${VALUE24}»`],
    ["token: 「one piece」", `token: 「${VALUE24}」`]
  ])("a one-piece named value in curly or CJK quotes: %s", async (_name, form) => {
    const { store, put } = newStore();
    await expectRefused(() => ingestMemoryDocument(doc(prose(form)), { store }), store, put);
  });
  it("a conversation turn speaker that answers differently on a second read", async () => {
    const { store, put } = newStore();
    const turn = { turnId: "t0", turnIndex: 0, speaker: "ari", role: "user" as const, content: PLAIN };
    let reads = 0;
    Object.defineProperty(turn, "speaker", { get: () => (reads++ === 0 ? "ari" : KID), enumerable: true });
    await expectRefused(() => ingestMemoryConversation({ conversationId: "c", sessionId: "s", binding: { scope: "session", sessionId: "tenant" },
      participants: [{ id: "ari", name: "Ari" }], turns: [turn] }, { store }), store, put);
  });
  it("a conversation Proxy whose `get` answers a key id for conversationId", async () => {
    const { store, put } = newStore();
    const conversation = { conversationId: "c", sessionId: "s", binding: { scope: "session" as const, sessionId: "tenant" },
      participants: [{ id: "ari", name: "Ari" }], turns: [{ turnId: "t0", turnIndex: 0, speaker: "ari", role: "user" as const, content: PLAIN }] };
    await expectRefused(() => ingestMemoryConversation(hiddenGet(conversation, "conversationId", `c-${KID}`), { store }), store, put);
  });
  it("a Proxy metadata whose descriptor answers differently on a second read", async () => {
    const { store, put } = newStore();
    let reads = 0;
    const metadata = new Proxy({ note: "fine" } as Record<string, unknown>, {
      getOwnPropertyDescriptor: (t, key) => (key === "note" ? { value: reads++ === 0 ? "fine" : KID, writable: true, enumerable: true, configurable: true } : Reflect.getOwnPropertyDescriptor(t, key)),
      get: (t, key) => (key === "note" ? (reads > 1 ? KID : "fine") : Reflect.get(t, key))
    });
    await expectRefused(() => ingestMemoryDocument(doc(PLAIN, { metadata: metadata as never }), { store }), store, put);
  });
  it("a title 40 prototype levels down is refused (P3: the walk refuses past its bound)", async () => {
    const { store, put } = newStore();
    let holder: object = { title: KID };
    for (let level = 0; level < 40; level += 1) holder = Object.create(holder) as object;
    const d = Object.assign(holder, doc(PLAIN, {})) as MemoryDocument;
    await expectRefused(async () => {
      await ingestMemoryDocument(d, { store });
      throw Object.assign(new Error("not refused"), { code: "NOT_REFUSED" });
    }, store, put);
  });
});

/** The round-3 benign set: none is refused. */
const BENIGN_METADATA: Record<string, unknown>[] = [
  { setting: { name: "region", type: "string", value: "eu-west-1" } },
  { settings: [{ name: "password_policy", type: "string", value: "min 12" }, { name: "token_count", type: "number", value: "1200" }] },
  { rawHeaders: ["Content-Type", "text/plain", "Accept", "*/*", "User-Agent", "curl/8.4.0", "Cache-Control", "no-cache", "X-Request-Id", "req-1234"] },
  { env: ["REGION", "eu-west-1", "LOG_LEVEL", "debug", "TOKEN_TTL", "3600"] },
  { field: { name: "api_key_name", type: "string", value: "prod-reader", description: "the name of the key, not the key" } },
  { usage: { token_count: 512, prompt_tokens: 300 }, token_count: 812, request_id: "a1b2c3d4e5f60718293a4b5c6d7e8f90", model: "m-1" },
  { token: { type: "bearer", ttl: 3600 }, commit: "9e107d9d372bb6826bd81d3542a419d6a94a8fe5" }
];
const base64Wrapped = (() => {
  const base64 = Buffer.from(Array.from({ length: 150_000 }, (_, i) => (i * 37 + (i >> 7)) % 256)).toString("base64");
  const lines = groups(base64, 76);
  return lines.map((line, i) => (i % 20 === 7 ? insertAt(line, 30, "​") : line)).join("\n");
})();
const BENIGN_TEXT: string[] = [
  "user/name: alice\nuser/role: admin",
  "title:\nRelease notes for the March deploy",
  "password:\nReset it from the settings page.",
  "Content-Type: text/plain\nAccept: */*",
  "« Bonjour » dit-elle. 「こんにちは」と彼は言った。",
  "token_count =1200\nmax_tokens =4096",
  "Attachment:\n" + base64Wrapped,
  "Steps:\n  run the build\n  deploy the release\n  check the logs​ and the alerts\nDone.",
  "config:\n  region: eu-west-1\n  replicas: 3\n  image: registry.example.test/app:1.2.3\u2060\n  note: rotate weekly"
];

describe("round 3 benign: no false refusals", () => {
  it.each(BENIGN_METADATA.map((m, i) => [i, m] as const))("benign metadata %i is stored", async (_i, metadata) => {
    const store = new InMemoryMemoryStore({ writeGate: false });
    await ingestMemoryDocument(doc(PLAIN, { metadata: metadata as never }), { store });
    expect((await store.list()).length).toBeGreaterThan(0);
  });
  it.each(BENIGN_TEXT.map((t, i) => [i, t] as const))("benign text %i is stored", async (_i, text) => {
    const store = new InMemoryMemoryStore({ writeGate: false });
    await ingestMemoryDocument(doc(text), { store });
    expect((await store.list()).length).toBeGreaterThan(0);
  }, 60_000);
  it("a wide (2,000-key) nested metadata object is stored", async () => {
    const store = new InMemoryMemoryStore({ writeGate: false });
    const wide: Record<string, string> = {};
    for (let k = 0; k < 2_000; k += 1) wide[`field_${k}`] = `value ${k}`;
    await ingestMemoryDocument(doc(PLAIN, { metadata: { source: { export: { rows: wide } } } as never }), { store });
    expect((await store.list()).length).toBeGreaterThan(0);
  });
  // round 5 (NAMES-1/2/3 snapshot): a Proxy document is refused (snapshot-proxy), a documented behaviour change.
  it("a plain Proxy document (no hidden names) is refused by the ingest snapshot (snapshot-proxy)", async () => {
    const { store, put } = newStore();
    await expectRefused(() => ingestMemoryDocument(new Proxy(doc(`# Notes\n\n${PLAIN}`, { title: "Notes", tags: ["ops"] }), {}), { store }), store, put);
  });
});
