import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import type { GuardDetector } from "../guards/types.js";
import { ingestMemorySource } from "./connector-registry.js";
import { ingestChunkedDocument, ingestMemoryConversation, ingestMemoryDocument } from "./pipeline.js";
import { ingestMemoryFeed, type MemorySourcePuller } from "./source-pull.js";
import * as writeScreen from "./write-screen.js";
import type { MemoryChunk, MemoryDocument } from "./types.js";

/**
 * round 2 (fi-security 0ad20f60): the forms round 1 still stored (metadata `name: value` pairs, a real-size JWT
 * split at its dots or wrapped, a value after `NAME=` in groups, curly quotes) and the new-screen gaps (detector errors,
 * column cost, percent-decoding, non-plain objects, the name anchor, fullwidth and ideographic stops, list markers,
 * controls and variation selectors, the chunker's hard cut). Each RED refuses the whole call with nothing stored; the
 * benign set is stored. Synthetic test keys only, built by concatenation.
 */

const KID = "AKIA" + "QZ7RTW2X9YB4MKVD";
const GH = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
const SK = "sk-" + "Zq8Rw2Lm5Np7Xc4Vb9Tk3Hy6";
const AWS_SECRET = "Zq8Rw2Lm5N" + "p7Xc4Vb9Tk" + "3Hy6Ja1Gs0" + "Df8Pu2Ie4O";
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

const FRAGMENTS = [KID.slice(4, 14), GH.slice(4, 16), SK.slice(3, 14), AWS_SECRET.slice(4, 16), PW.slice(2, 12), VALUE24.slice(3, 15),
  ...JWTS.map(([, jwt]) => jwt.slice(60, 80))];
const halves = (key: string): [string, string] => [key.slice(0, Math.floor(key.length / 2)), key.slice(Math.floor(key.length / 2))];
const groups = (key: string, size: number): string[] => key.match(new RegExp(`.{1,${size}}`, "g"))!;
const wrap = (text: string, width: number) => groups(text, width).join("\n");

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
const spec = { id: "src", binding, actor: "user:ana" };

function callerChunk(text: string, metadata: Record<string, unknown>): MemoryChunk {
  return { id: "notes#0", documentId: "notes", index: 0, total: 1, text, headingPath: [], charStart: 0, charEnd: text.length, tokenEstimate: 10,
    contentHash: "0".repeat(64), binding, provenance: doc(text).provenance, tags: [], format: "prose", boundary: "paragraph", rendered: false, metadata } as unknown as MemoryChunk;
}
async function feedRefused(extra: Record<string, unknown>): Promise<void> {
  const { store, put } = newStore();
  const puller: MemorySourcePuller = { id: "docs", sourceKind: "test", async *pull() { yield { key: "k1", extra: extra as never, source: { uri: "file:///k1.txt", text: PLAIN, mediaType: "text/plain" } }; } };
  await expectRefused(async () => {
    const receipt = await ingestMemoryFeed(puller, { feedId: "feed", binding, actor: "user:ana" }, { store });
    expectValueFree(receipt);
    const failed = receipt.documents.find((d) => d.error !== undefined);
    if (failed !== undefined && /write gate/.test(failed.error!)) throw Object.assign(new Error(failed.error), { code: "MEMING_WRITE_BLOCKED" });
    return receipt;
  }, store, put);
}

describe("D-P1-1: metadata `name: value` pairs are screened together", () => {
  it.each([
    ["document metadata { aws_secret_access_key: <40-char secret> }", { aws_secret_access_key: AWS_SECRET }],
    ["document metadata, nested { auth: { password } }", { auth: { password: PW } }],
    ["document metadata, an array of { name, value } pairs", { env: [{ name: "REGION", value: "eu-west-1" }, { name: "DB_PASSWORD", value: PW }] }],
    ["document metadata, { key, value } pair object", { setting: { key: "client_secret", value: VALUE24 } }],
    ["document metadata, a [name, value] tuple", { pairs: [["api_key", VALUE24]] }]
  ])("%s", async (_name, metadata) => {
    const { store, put } = newStore();
    expect(AWS_SECRET).toHaveLength(40);
    await expectRefused(() => ingestMemoryDocument(doc(PLAIN, { metadata: metadata as never }), { store }), store, put);
  });

  it("provenance.extra { client_secret }", async () => {
    const { store, put } = newStore();
    await expectRefused(() => ingestMemoryDocument(doc(PLAIN, { provenance: { sourceUri: "file:///n.txt", channel: "upload", actor: "user:ana", extra: { client_secret: VALUE24 } } }), { store }), store, put);
  });

  it("chunk metadata (caller chunks) { api_key }", async () => {
    const { store, put } = newStore();
    await expectRefused(() => ingestChunkedDocument(doc(PLAIN), [callerChunk(PLAIN, { api_key: VALUE24 })], { store }, { format: "prose", formatEvidence: "declared", formatReason: "test" } as never), store, put);
  });

  it("feed extra { token } (provenance.extra of the pulled document)", async () => {
    await feedRefused({ token: VALUE24 });
  });

  it("feed extra, nested { auth: { password } }", async () => {
    await feedRefused({ auth: { password: PW } });
  });
});

describe("round 2 adversarial: field forms", () => {
  it.each([
    ["metadata key path past 128 characters", { [`${"section".repeat(20)}`]: { aws_secret_access_key: AWS_SECRET } }],
    ["tag split in 4-char groups (P3: split forms in fields)", undefined],
    ["title with curly-quoted halves (P3)", undefined],
    ["sourceUri query value double percent-encoded", undefined]
  ] as const)("%s", async (name, metadata) => {
    const { store, put } = newStore();
    const overrides: Partial<MemoryDocument> = metadata !== undefined ? { metadata: metadata as never }
      : name.startsWith("tag") ? { tags: ["ops", groups(KID, 4).join(" ")] }
      : name.startsWith("title") ? { title: halves(KID).map((h) => `“${h}”`).join(" ") }
      : { provenance: { sourceUri: `https://files.example.test/r?k=%2541${KID.slice(1)}`, channel: "upload", actor: "user:ana" } };
    await expectRefused(() => ingestMemoryDocument(doc(PLAIN, overrides), { store }), store, put);
  });
  it("conversation turn with a getter content", async () => {
    const { store, put } = newStore();
    const turn = { turnId: "t0", turnIndex: 0, speaker: "ari", role: "user" as const, content: "" };
    let reads = 0;
    Object.defineProperty(turn, "content", { get: () => (reads++ === 0 ? PLAIN : KID), enumerable: true });
    await expectRefused(() => ingestMemoryConversation({ conversationId: "c", sessionId: "s", binding: { scope: "session", sessionId: "tenant" },
      participants: [{ id: "ari", name: "Ari" }], turns: [turn] }, { store }), store, put);
  });
});

describe("D-P1-2: a real-size JWT split at its dots, wrapped, or split by an invisible character", () => {
  for (const [length, jwt] of JWTS) {
    it(`${length} chars, split after each dot across lines`, async () => {
      const { store, put } = newStore();
      expect(jwt.length).toBeGreaterThanOrEqual(length);
      await expectRefused(() => ingestMemoryDocument(doc(prose(jwt.split(".").join(".\n"))), { store }), store, put);
    });
    it(`${length} chars, line-wrapped at 76`, async () => {
      const { store, put } = newStore();
      await expectRefused(() => ingestMemoryDocument(doc(prose(wrap(jwt, 76))), { store }), store, put);
    });
    it(`${length} chars, one invisible tag character (U+E0041, Cf) at a fifth`, async () => {
      const { store, put } = newStore();
      const at = Math.floor(jwt.length / 5);
      await expectRefused(() => ingestMemoryDocument(doc(prose(`${jwt.slice(0, at)}\u{E0041}${jwt.slice(at)}`)), { store }), store, put);
    });
    it(`${length} chars, one invisible tag character (U+E0041, Cf) at four fifths`, async () => {
      const { store, put } = newStore();
      const at = Math.floor((4 * jwt.length) / 5);
      await expectRefused(() => ingestMemoryDocument(doc(prose(`${jwt.slice(0, at)}\u{E0041}${jwt.slice(at)}`)), { store }), store, put);
    });
    it(`${length} chars, one ZWSP in the middle`, async () => {
      const { store, put } = newStore();
      await expectRefused(() => ingestMemoryDocument(doc(prose(halves(jwt).join("​"))), { store }), store, put);
    });
  }
});

describe("D-P1-3: the value after `NAME=` or `NAME:` in whitespace groups", () => {
  it.each([
    ["env AWS_SECRET_ACCESS_KEY= then 4-char groups", `AWS_SECRET_ACCESS_KEY= ${groups(AWS_SECRET, 4).join(" ")}`],
    ["env AWS_SECRET_ACCESS_KEY=<group> then groups", `AWS_SECRET_ACCESS_KEY=${groups(AWS_SECRET, 4).join(" ")}`],
    ["query ?token= then GitHub token in groups", `https://ci.example.test/hook?token= ${groups(GH, 4).join(" ")}`],
    ["query ?token=<group> then groups", `https://ci.example.test/hook?token=${groups(GH, 4).join(" ")}`],
    ["DB_PASSWORD= then 4-char groups", `DB_PASSWORD= ${groups(PW, 4).join(" ")}`],
    ["api_key: then groups", `api_key: ${groups(VALUE24, 4).join(" ")}`],
    ["client_secret=<group> then groups", `client_secret=${groups(VALUE24, 4).join(" ")}`]
  ])("%s", async (_name, form) => {
    const { store, put } = newStore();
    await expectRefused(() => ingestMemoryDocument(doc(prose(form)), { store }), store, put);
  });
});

describe("D-P1-4: curly quotes and guillemets are join separators", () => {
  const [a, b] = halves(KID);
  it.each([
    ["single curly quotes U+2018/U+2019", `‘${a}’ ‘${b}’`],
    ["double curly quotes U+201C/U+201D", `“${a}” “${b}”`],
    ["curly-quoted halves concatenated with +", `“${a}” + “${b}”`],
    ["guillemets U+00AB/U+00BB", `«${a}» «${b}»`],
    ["curly-quoted GitHub token halves", halves(GH).map((h) => `“${h}”`).join(", ")],
    ["curly-quoted value after a name", `password: “${halves(PW)[0]}” “${halves(PW)[1]}”`],
    ["curly-quoted halves before a colon", `The key “${a}” “${b}”: rotate it today.`]
  ])("%s", async (_name, form) => {
    const { store, put } = newStore();
    await expectRefused(() => ingestMemoryDocument(doc(prose(form)), { store }), store, put);
  });
});

const crashOn = (marker: string): GuardDetector => ({ id: "test.crash", class: "secret", scan(text: string) { if (text.includes(marker)) throw new Error("detector crashed"); return []; } });

describe("D-P2-1: a blocked detector-error finding refuses in the field and normalized screens", () => {
  it("field screen: a detector that throws on the title", async () => {
    const { store, put } = newStore();
    await expectRefused(() => ingestMemoryDocument(doc(PLAIN, { title: "QQCRASHQQ" }), { store, writeGate: { extraDetectors: [crashOn("QQCRASHQQ")] } }), store, put);
  });
  it("normalized screen: a detector that throws only on the folded view", async () => {
    const { store, put } = newStore();
    await expectRefused(() => ingestMemoryDocument(doc(prose("QQCRA​SHQQ")), { store, writeGate: { extraDetectors: [crashOn("QQCRASHQQ")] } }), store, put);
  });
});

describe("D-P2-2: the column views are linear", () => {
  it("a 50k-row table rendered as `name: value` lines is screened within the round-1 cost bound", () => {
    const rows = Array.from({ length: 50_000 }, (_, i) => `id: ${i}\nregion: eu-west-${i % 3}\nstatus: ok\nowner: team-${i % 7}`).join("\n\n");
    const started = performance.now();
    const views = writeScreen.normalizedSecretViews(rows);
    const elapsed = performance.now() - started;
    expect(views).toBeTypeOf("string");
    expect(views!.length).toBeLessThanOrEqual(writeScreen.viewBound(rows.length));
    expect(elapsed).toBeLessThan(20_000);
  }, 60_000);
  it("a 50k-row comma table is screened within the round-1 cost bound", () => {
    const rows = ["id,region,status,owner,build", ...Array.from({ length: 50_000 }, (_, i) => `${i},eu-west-${i % 3},ok,team-${i % 7},b${i % 97}`)].join("\n");
    const started = performance.now();
    const views = writeScreen.normalizedSecretViews(rows);
    expect(views).toBeTypeOf("string");
    expect(performance.now() - started).toBeLessThan(20_000);
  }, 60_000);
});

describe("D-P2-3: each valid %XX is decoded on its own", () => {
  it("sourceUri with a stray '%' before a percent-encoded key", async () => {
    const { store, put } = newStore();
    const uri = `https://files.example.test/report?discount=50%&ref=%41${KID.slice(1)}`;
    await expectRefused(() => ingestMemoryDocument(doc(PLAIN, { provenance: { sourceUri: uri, channel: "upload", actor: "user:ana" } }), { store }), store, put);
  });
  it("title with a bad escape and an encoded key", async () => {
    const { store, put } = newStore();
    await expectRefused(() => ingestMemoryDocument(doc(PLAIN, { title: `100%%20sure %41${KID.slice(1)}` }), { store }), store, put);
  });
});

describe("D-P2-4: getters, prototype values and Proxies are never screened in one view and written in another", () => {
  it("a getter title", async () => {
    const { store, put } = newStore();
    const d = doc(PLAIN);
    Object.defineProperty(d, "title", { get: () => KID, enumerable: true });
    await expectRefused(() => ingestMemoryDocument(d, { store }), store, put);
  });
  it("a title on the document's prototype", async () => {
    const { store, put } = newStore();
    const d = Object.assign(Object.create({ title: KID }) as MemoryDocument, doc(PLAIN));
    await expectRefused(async () => {
      await ingestMemoryDocument(d, { store });
      if (JSON.stringify(await store.list()).includes(KID.slice(4, 14))) throw Object.assign(new Error("stored"), { code: "STORED" });
      throw Object.assign(new Error("not refused"), { code: "NOT_REFUSED" });
    }, store, put);
  });
  it("a getter in metadata", async () => {
    const { store, put } = newStore();
    const metadata = {};
    Object.defineProperty(metadata, "note", { get: () => KID, enumerable: true });
    await expectRefused(() => ingestMemoryDocument(doc(PLAIN, { metadata: metadata as never }), { store }), store, put);
  });
  it("a prototype value in metadata", async () => {
    const { store, put } = newStore();
    const metadata = Object.create({ note: KID }) as Record<string, unknown>;
    metadata.owner = "ops";
    await expectRefused(async () => {
      await ingestMemoryDocument(doc(PLAIN, { metadata: metadata as never }), { store });
      throw Object.assign(new Error("not refused"), { code: "NOT_REFUSED" });
    }, store, put);
  });
  it("a Proxy in metadata", async () => {
    const { store, put } = newStore();
    const metadata = new Proxy({ note: "fine" }, { get: (target, key) => (key === "note" ? KID : Reflect.get(target, key)) });
    await expectRefused(() => ingestMemoryDocument(doc(PLAIN, { metadata: metadata as never }), { store }), store, put);
  });
});

describe("D-P2-5: the name anchor covers every name the shipped detectors read", () => {
  it.each([
    ["SECRET_KEY:", `SECRET_KEY: ${groups(VALUE24, 4).join(" ")}`],
    ["PRIVATE_KEY =", `PRIVATE_KEY = ${groups(VALUE24, 4).join(" ")}`],
    ["AUTH_KEY=", `AUTH_KEY= ${groups(VALUE24, 4).join(" ")}`],
    ["pwd:", `pwd: ${groups(PW, 4).join(" ")}`],
    ["credential:", `credential: ${groups(VALUE24, 4).join(" ")}`],
    ["refresh_tokens:", `refresh_tokens: ${groups(VALUE24, 4).join(" ")}`],
    ["\"Secret access key\":", `Secret access key: ${groups(AWS_SECRET, 4).join(" ")}`],
    ["secret-access-key:", `secret-access-key: ${groups(AWS_SECRET, 4).join(" ")}`],
    ["Api-Key:", `Api-Key: ${groups(VALUE24, 4).join(" ")}`]
  ])("%s", async (_name, form) => {
    const { store, put } = newStore();
    await expectRefused(() => ingestMemoryDocument(doc(prose(form)), { store }), store, put);
  });
});

describe("D-P2-6: fullwidth colon and full stop, and U+3002, are separators (JWT dots kept)", () => {
  const [a, b] = halves(KID);
  const [h, p, s] = jwtOf(200).split(".");
  it.each([
    ["fullwidth colon U+FF1A", `${a}：${b}`],
    ["fullwidth full stop U+FF0E", `${a}．${b}`],
    ["ideographic full stop U+3002", `${a}。${b}`],
    ["halfwidth ideographic full stop U+FF61", `${a}｡${b}`],
    ["JWT with ideographic full stops", `${h}。${p}。${s}`],
    ["fullwidth colon after a name", `password： ${groups(PW, 4).join(" ")}`]
  ])("%s", async (_name, form) => {
    const { store, put } = newStore();
    await expectRefused(() => ingestMemoryDocument(doc(prose(form)), { store }), store, put);
  });
});

describe("D-P2-7: numbered and lettered list markers are separators", () => {
  const [a, b] = halves(KID);
  it.each([
    ["1. 2.", `1. ${a}\n2. ${b}`],
    ["1) 2)", `1) ${a}\n2) ${b}`],
    ["a. b.", `a. ${a}\nb. ${b}`],
    ["(a) (b)", `(a) ${a}\n(b) ${b}`],
    ["i. ii.", `i. ${a}\nii. ${b}`],
    ["(1) (2)", `(1) ${a}\n(2) ${b}`],
    ["indented A) B)", `  A) ${a}\n  B) ${b}`]
  ])("%s", async (_name, form) => {
    const { store, put } = newStore();
    await expectRefused(() => ingestMemoryDocument(doc(prose(form)), { store }), store, put);
  });
});

describe("D-P2-8: Cc controls and variation selectors are removed in the view", () => {
  const [a, b] = halves(KID);
  it.each([
    ["U+0001", `${a}\u0001${b}`],
    ["U+001F", `${a}\u001F${b}`],
    ["U+007F DEL", `${a}\u007F${b}`],
    ["U+009B CSI", `${a}\u009B${b}`],
    ["U+E0100 VS17", `${a}\u{E0100}${b}`],
    ["U+E01EF VS256", `${a}\u{E01EF}${b}`],
    ["U+180F FVS4", `${a}᠏${b}`]
  ])("%s", async (_name, form) => {
    const { store, put } = newStore();
    await expectRefused(() => ingestMemoryDocument(doc(prose(form)), { store }), store, put);
  });
});

describe("D-P2-9: the raw document text is screened whole, before the chunker's hard cut", () => {
  // One 'sentence' (no . ! ? or line break) longer than the 1600-character hard cut, with a contiguous credential across the
  // cut; no overlap, so neither chunk holds the credential whole.
  const filler = (n: number) => Array.from({ length: n }, (_, i) => `word${i % 10}`).join(" ");
  const straddle = (secret: string, offsetInSecret: number) => {
    const head = filler(200);
    const text = `${head} ${"q".repeat(1598 - offsetInSecret - head.length)} ${secret} ${filler(300)}`;
    expect(text.indexOf(secret)).toBe(1600 - offsetInSecret);
    return text;
  };
  it("a basic-auth URL cut in its password", async () => {
    const { store, put } = newStore();
    const text = straddle(`postgres://app:${PW}@dbhost/prod`, 18);
    expect(text.slice(0, 1600)).toContain("postgres://app:");
    expect(text.slice(1600)).not.toContain("postgres://");
    await expectRefused(() => ingestMemoryDocument(doc(text), { store, chunking: { overlapTokens: 0 } }), store, put);
  });
  it("caller chunks (not the document's text) with a basic-auth URL across their seam", async () => {
    const { store, put } = newStore();
    const url = `postgres://app:${PW}@dbhost/prod`;
    const chunk = (index: number, body: string): MemoryChunk => ({ ...callerChunk(body, {}), id: `notes#${index}`, index, total: 2, charStart: 0, charEnd: 7 } as MemoryChunk);
    await expectRefused(() => ingestChunkedDocument(doc("Summary"), [chunk(0, `Connect with ${url.slice(0, 20)}`), chunk(1, `${url.slice(20)} tonight`)], { store },
      { format: "prose", formatEvidence: "declared", formatReason: "test" } as never), store, put);
  });
  it("a password assignment cut in its value", async () => {
    const { store, put } = newStore();
    const text = straddle(`password=${PW}`, 12);
    await expectRefused(() => ingestMemoryDocument(doc(text), { store, chunking: { overlapTokens: 0 } }), store, put);
  });
});

/** The new benign set: none is refused. */
const BENIGN_METADATA: Record<string, unknown>[] = [
  { owner: "alice", region: "eu-west-1", build_id: "3f2a9c1e4b7d8a6f0e5c2b1a9d8e7f6a5b4c3d2e", password_policy: "min 12" },
  { owner: "ops", tags: ["deploy", "nightly"], token_count: 1200, max_tokens: 4096, secret_name: "prod-db", credential_path: "/etc/app/cred" },
  { env: [{ name: "REGION", value: "eu-west-1" }, { name: "LOG_LEVEL", value: "debug" }], settings: { key: "theme", value: "dark" } },
  { auth: { method: "oauth", provider: "github", password_reset: "enabled" }, pairs: [["color", "blue"]] },
  { commit: "9e107d9d372bb6826bd81d3542a419d6a94a8fe5", sha256: "a94a8fe5ccb19ba61c4c0873d391e987982fbbd3a94a8fe5ccb19ba61c4c0873" }
];
const BENIGN_TEXT: string[] = [
  "She said “the deploy is done” and he replied ‘great, thanks’.",
  "“AKIA” is the prefix of AWS key ids, and “ghp_” marks GitHub tokens.",
  "Il a dit « bonjour » puis « au revoir » avant de partir.",
  "« Le déploiement est terminé », écrit l’équipe.",
  "1. Install the CLI\n2. Run the build\n3. Deploy the release",
  "a. first step\nb. second step\nc. third step",
  "(a) Alpha\n(b) Beta\n(c) Gamma",
  "i. Plan\nii. Build\niii. Ship",
  "1) eu-west-1\n2) us-east-2\n3) ap-south-1",
  "今日は晴れです。明日は雨です。",
  "文档已更新。请查看第 3 章。版本 2。2。1。",
  "ＡＢＣ：１２３．　Ｔｅｓｔ．",
  "注意：サービスは再起動されます．",
  "data:image/png;base64," + Buffer.from(Array.from({ length: 6000 }, (_, i) => (i * 31) % 256)).toString("base64"),
  "token_count: 1200\nmax_tokens: 4096\nsecret_name: prod-db",
  "password_policy= min 12 chars\npassword_hint: ask the admin",
  "An example token shape is eyJ... . eyJ... . sig, never a real one.",
  "Version 1．2．3 ships Friday： see the notes。",
  "Room 4\u0001B is booked.",
  "Emoji ️ and \u{E0100} selectors render as nothing."
];

describe("round 2 benign: no false refusals", () => {
  it.each(BENIGN_METADATA.map((m, i) => [i, m] as const))("benign metadata %i is stored", async (_i, metadata) => {
    const store = new InMemoryMemoryStore({ writeGate: false });
    await ingestMemoryDocument(doc(PLAIN, { metadata: metadata as never }), { store });
    expect((await store.list()).length).toBeGreaterThan(0);
  });
  it.each(BENIGN_TEXT.map((t, i) => [i, t] as const))("benign text %i is stored", async (_i, text) => {
    const store = new InMemoryMemoryStore({ writeGate: false });
    await ingestMemoryDocument(doc(text), { store });
    expect((await store.list()).length).toBeGreaterThan(0);
  });
  it("benign feed extra is stored", async () => {
    const store = new InMemoryMemoryStore({ writeGate: false });
    const puller: MemorySourcePuller = { id: "docs", sourceKind: "test", async *pull() { yield { key: "k1", extra: { owner: "alice", region: "eu-west-1" }, source: { uri: "file:///k1.txt", text: PLAIN, mediaType: "text/plain" } }; } };
    const receipt = await ingestMemoryFeed(puller, { feedId: "feed", binding, actor: "user:ana" }, { store });
    expect(receipt.documents.every((d) => d.error === undefined)).toBe(true);
  });
  it("benign conversation with curly quotes and numbered lists is stored", async () => {
    const store = new InMemoryMemoryStore({ writeGate: false });
    const turns = BENIGN_TEXT.slice(0, 9).map((content, i) => ({ turnId: `t${i}`, turnIndex: i, speaker: "ari", role: "user" as const, content }));
    const receipt = await ingestMemoryConversation({ conversationId: "c", sessionId: "s", binding: { scope: "session", sessionId: "tenant" }, participants: [{ id: "ari", name: "Ari" }], turns }, { store });
    expect(receipt.rawRecords).toHaveLength(9);
  });
  it("benign csv source with a header and numbered notes is stored", async () => {
    const store = new InMemoryMemoryStore({ writeGate: false });
    await ingestMemorySource({ uri: "file:///b.csv", text: "id,region,note\n1,eu-west-1,“ok”\n2,us-east-2,« fine »\n", mediaType: "text/csv" }, spec, { store });
    expect((await store.list()).length).toBeGreaterThan(0);
  });
});
