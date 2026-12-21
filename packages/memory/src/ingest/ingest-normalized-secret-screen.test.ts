import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { ingestMemorySource } from "./connector-registry.js";
import { databaseConnector } from "./connector-database.js";
import { ingestChunkedDocument, ingestMemoryConversation, ingestMemoryDocument } from "./pipeline.js";
import { ingestMemoryFeed, type MemorySourcePuller } from "./source-pull.js";
import type { MemorySourceConnector } from "./connector-types.js";
import type { MemoryChunk, MemoryDocument } from "./types.js";

/**
 * (b): a credential split by formatting (whitespace and line-break runs, JWT dots, Unicode hyphenation,
 * bidi and invisible characters, fullwidth punctuation, quoted, listed and CSV forms, column-wise cells) is refused
 * on every ingest path, whole call, with nothing stored, and ordinary prose, code and tables are not refused.
 * Synthetic test keys only, built by concatenation.
 */

const KID = "AKIA" + "QZ7RTW2X9YB4MKVD";
const GH = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
const SK = "sk-" + "Zq8Rw2Lm5Np7Xc4Vb9Tk3Hy6";
const JWT_PARTS = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJ0ZXN0LXVzZXIifQ", "c2lnbmF0dXJlLWZvci10ZXN0cw"];
const PEM_BODY = "MIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu\nKUpRKfFLfRYC9AIKjbJTWit+CqvjWYzvQwECAwEAAQ";
const AWS_SECRET = "wJalr" + "XUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY".slice(0, 35);
const STRIPE = "sk_live_" + "Zq8Rw2Lm5Np7Xc4Vb9Tk3";
const ANT = "sk-ant-" + "api03-Zq8Rw2Lm5Np7Xc4Vb9Tk3Hy6";
const FRAGMENTS = [AWS_SECRET.slice(5, 17), STRIPE.slice(8, 18), ANT.slice(13, 25), KID.slice(4, 12), KID.slice(12), GH.slice(4, 14), GH.slice(20, 30), SK.slice(3, 12), SK.slice(14), JWT_PARTS[1]!.slice(3, 15), JWT_PARTS[2]!.slice(0, 12), PEM_BODY.slice(0, 12)];
const binding = { scope: "workspace" as const, workspaceId: "w1" };

const thirds = (key: string): [string, string, string] => {
  const a = Math.floor(key.length / 3);
  return [key.slice(0, a), key.slice(a, 2 * a), key.slice(2 * a)];
};
const halves = (key: string): [string, string] => [key.slice(0, Math.floor(key.length / 2)), key.slice(Math.floor(key.length / 2))];
const groups = (key: string, size: number): string[] => key.match(new RegExp(`.{1,${size}}`, "g"))!;

/** One layout per form class from the lens table, each a split credential inside ordinary prose. */
const FORMS: readonly (readonly [string, string])[] = [
  ["4-char groups split by spaces", groups(KID, 4).join(" ")],
  ["3-way split by spaces", thirds(KID).join(" ")],
  ["in-line comma + semicolon", (([a, b, c]) => `${a}, ${b}; ${c}`)(thirds(KID))],
  ["fullwidth comma U+FF0C", halves(KID).join("，")],
  ["fullwidth semicolon U+FF1B (sk- key)", halves(SK).join("；")],
  ["LRM U+200E", halves(KID).join("‎")],
  ["LRI..PDI isolate", (([a, b]) => `${a}⁦${b}⁩`)(halves(KID))],
  ["INVISIBLE SEPARATOR U+2063", halves(KID).join("⁣")],
  ["MONGOLIAN VOWEL SEPARATOR U+180E", halves(KID).join("᠎")],
  ["ZWSP U+200B", halves(KID).join("​")],
  ["hyphenation U+2010 + LF", halves(KID).join("‐\n")],
  ["hyphenation '-' + U+2028", halves(KID).join("- ")],
  ["hyphenation '-' + NEL", halves(KID).join("-\u0085")],
  ["4-char groups by NBSP", groups(KID, 4).join(" ")],
  ["'- ' bullet items", halves(KID).map((h) => `- ${h}`).join("\n")],
  ["single-quoted list", `[${halves(KID).map((h) => `'${h}'`).join(", ")}]`],
  ["3 tab cells after a prose line", `Keys below.\n${thirds(KID).join("\t")}`],
  ["CSV in text, column-wise", `Vendor keys\nname,part\nkey,${halves(KID)[0]}\nkey,${halves(KID)[1]}`],
  ["every char space-separated", [...KID].join(" ")],
  ["3-way space + tab", (([a, b, c]) => `${a} ${b}\t${c}`)(thirds(KID))],
  ["3-way space + LF", (([a, b, c]) => `${a} ${b}\n${c}`)(thirds(KID))],
  ["GitHub token 3-way space", thirds(GH).join(" ")],
  ["JWT split after each dot across lines", JWT_PARTS.join(".\n")],
  ["JWT split before each dot across lines", JWT_PARTS.join("\n.")],
  ["named AWS secret access key, 3-way space", `aws_secret_access_key = ${thirds(AWS_SECRET).join(" ")}`],
  ["control (refused at REL too): named AWS secret access key after ':', U+2028 hyphenation", `secret_access_key: ${halves(AWS_SECRET).join("-\u2028")}`],
  ["string concatenation with ' + '", halves(KID).map((h) => `"${h}"`).join(" + ")],
  ["ideographic comma U+3001", halves(KID).join("\u3001")],
  ["middle dot U+00B7", halves(KID).join("\u00B7")],
  ["nine-space run", halves(KID).join("         ")],
  ["split inside the prefix", `AK IA${KID.slice(4)}`],
  ["GitHub token every char space-separated", [...GH].join(" ")],
  ["Stripe key 4-char groups", groups(STRIPE, 4).join(" ")],
  ["Anthropic key LRM 2-way", halves(ANT).join("\u200E")],
  ["PEM header word split by a space", `-----BEGIN RSA PRIV ATE KEY-----\n${PEM_BODY}\n-----END RSA PRIVATE KEY-----`]
];
const prose = (form: string) => `Deploy notes for the nightly job.\n${form}\nThe job runs nightly and posts a summary.`;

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
const spec = { id: "src", binding, actor: "user:ana" };
const enc = (text: string) => new TextEncoder().encode(text);
function pdfOf(pages: readonly string[]): Uint8Array {
  const escape = (text: string) => text.replace(/[\\()]/g, (c) => `\\${c}`);
  const objects = ["<</Type/Catalog/Pages 2 0 R>>", `<</Type/Pages/Kids[${pages.map((_, i) => `${3 + 2 * i} 0 R`).join(" ")}]/Count ${pages.length}/Resources<</Font<</F1 ${3 + 2 * pages.length} 0 R>>>>>>`];
  pages.forEach((page, i) => {
    const stream = page.split("\n").map((line, l) => `BT /F1 12 Tf 72 ${720 - 14 * l} Td (${escape(line)}) Tj ET`).join("\n");
    objects.push(`<</Type/Page/Parent 2 0 R/Contents ${4 + 2 * i} 0 R>>`, `<</Length ${stream.length}>>\nstream\n${stream}\nendstream`);
  });
  objects.push("<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>");
  return enc(["%PDF-1.4", ...objects.map((o, i) => `${i + 1} 0 obj\n${o}\nendobj`), "trailer<</Root 1 0 R>>", "%%EOF"].join("\n"));
}

describe("(b): split forms on the document path", () => {
  it.each(FORMS)("%s", async (_name, form) => {
    const { store, put } = newStore();
    await expectRefused(() => ingestMemoryDocument(doc(prose(form)), { store }), store, put);
  });
});

/** The ingest paths, each a driver that ingests `text` (one split form) on its default options. */
const PATHS: readonly (readonly [string, (text: string, store: InMemoryMemoryStore) => Promise<unknown>])[] = [
  ["chunked (caller chunks split mid-key)", (text, store) => {
    const d = doc(text);
    const cut = Math.floor(text.length / 2);
    const chunk = (index: number, body: string, start: number): MemoryChunk => ({
      id: `notes#${index}`, documentId: "notes", index, total: 2, text: body, headingPath: [], charStart: start, charEnd: start + body.length,
      tokenEstimate: 10, contentHash: String(index).repeat(64), binding, provenance: d.provenance, tags: [], format: "prose", boundary: "paragraph", rendered: false
    } as unknown as MemoryChunk);
    return ingestChunkedDocument(d, [chunk(0, text.slice(0, cut), 0), chunk(1, text.slice(cut), cut)], { store }, { format: "prose", formatEvidence: "declared", formatReason: "test" } as never);
  }],
  ["conversation (one turn)", (text, store) => ingestMemoryConversation({
    conversationId: "c1", sessionId: "s1", binding: { scope: "session", sessionId: "tenant" }, participants: [{ id: "ari", name: "Ari" }],
    turns: [{ turnId: "t0", turnIndex: 0, speaker: "ari", role: "user", content: text }]
  }, { store })],
  ["conversation (across turns)", (text, store) => ingestMemoryConversation({
    conversationId: "c1", sessionId: "s1", binding: { scope: "session", sessionId: "tenant" }, participants: [{ id: "ari", name: "Ari" }],
    turns: text.split("\n").filter((line) => line.trim().length > 0).map((content, i) => ({ turnId: `t${i}`, turnIndex: i, speaker: "ari", role: "user" as const, content }))
  }, { store })],
  ["csv (text/csv cell)", (text, store) => ingestMemorySource({ uri: "file:///k.csv", text: `name,note\nkey,"${text.replace(/"/g, "'")}"\nother,plain`, mediaType: "text/csv" }, spec, { store })],
  ["pdf (one page)", (text, store) => ingestMemorySource({ uri: "file:///k.pdf", bytes: pdfOf([text]), mediaType: "application/pdf" }, spec, { store })],
  ["html (<p> bytes)", (text, store) => ingestMemorySource({ uri: "file:///k.html", bytes: enc(`<html><body><h1>Notes</h1><p>${text.replace(/\n/g, "<br>")}</p></body></html>`), mediaType: "text/html" }, spec, { store })],
  ["text (txt bytes)", (text, store) => ingestMemorySource({ uri: "file:///k.txt", bytes: enc(text), mediaType: "text/plain" }, spec, { store })],
  ["markdown (md text)", (text, store) => ingestMemorySource({ uri: "file:///k.md", text: `# Notes\n\n${text}`, mediaType: "text/markdown" }, spec, { store })],
  ["database (row value)", (text, store) => ingestMemorySource({ uri: "sqlite://ops.db/notes", text: "" }, spec, {
    store, connectors: [databaseConnector({ columns: ["id", "note"], rows: [{ id: 1, note: text }] }, { name: "notes", sql: "select id, note from notes" }, "sqlite")]
  })],
  ["caller connector (segments)", (text, store) => {
    const lines = text.split("\n");
    const connector: MemorySourceConnector = { id: "caller", extensions: [], mediaTypes: [], canHandle: () => true,
      parse: () => ({ connectorId: "caller", sourceFormat: "note", dropped: [], warnings: [],
        segments: lines.map((line, i) => ({ text: line.length > 0 ? line : ".", unit: { type: "section" as const, ordinal: i } })) }) };
    return ingestMemorySource({ uri: "file:///n.note", text: "x" }, spec, { store, connectors: [connector] });
  }],
  ["feed (pulled document)", async (text, store) => {
    const puller: MemorySourcePuller = { id: "docs", sourceKind: "test", async *pull() { yield { key: "k1", source: { uri: "file:///k1.txt", text, mediaType: "text/plain" } }; } };
    const receipt = await ingestMemoryFeed(puller, { feedId: "feed", binding, actor: "user:ana" }, { store });
    expectValueFree(receipt);
    const failed = receipt.documents.find((d) => d.error !== undefined);
    if (failed !== undefined) throw Object.assign(new Error(failed.error), { code: "MEMING_WRITE_BLOCKED" });
    return receipt;
  }]
];
const PATH_FORMS = FORMS.filter(([name]) => ["4-char groups split by spaces", "JWT split after each dot across lines", "hyphenation U+2010 + LF",
  "LRM U+200E", "fullwidth comma U+FF0C", "single-quoted list", "3-way space + LF"].includes(name));

describe("(b): split forms on every ingest path", () => {
  for (const [path, run] of PATHS) {
    // A Type1-font PDF literal string carries Latin-1 only, so the PDF path runs the ASCII forms.
    it.each(path.startsWith("pdf") ? PATH_FORMS.filter(([, form]) => /^[\x00-\x7f]*$/.test(form)) : PATH_FORMS)(`${path}: %s`, async (_name, form) => {
      const { store, put } = newStore();
      await expectRefused(() => run(prose(form), store), store, put);
    });
  }

  it("csv bytes: column-wise split across two rows", async () => {
    const { store, put } = newStore();
    const [a, b] = halves(KID);
    await expectRefused(() => ingestMemorySource({ uri: "file:///k.csv", bytes: enc(`name,part\nkey,${a}\nkey,${b}\n`), mediaType: "text/csv" }, spec, { store }), store, put);
  });

  it("database: JWT split across three rows at its dots", async () => {
    const { store, put } = newStore();
    await expectRefused(() => ingestMemorySource({ uri: "sqlite://ops.db/t", text: "" }, spec, {
      store, connectors: [databaseConnector({ columns: ["id", "part"], rows: JWT_PARTS.map((part, i) => ({ id: i + 1, part: i < 2 ? `${part}.` : part })) }, { name: "t", sql: "select" }, "sqlite")]
    }), store, put);
  });

  it("pdf: JWT across pages at its dots", async () => {
    const { store, put } = newStore();
    await expectRefused(() => ingestMemorySource({ uri: "file:///k.pdf", bytes: pdfOf(JWT_PARTS.map((part, i) => `Page ${i + 1}\n${i < 2 ? `${part}.` : part}`)), mediaType: "application/pdf" }, spec, { store }), store, put);
  });
});

/** Ordinary prose, code and tables: none is refused. 200+ snippets. */
const BENIGN: string[] = (() => {
  const out: string[] = [];
  const hex = ["3f2a9c1e4b7d8a6f0e5c2b1a9d8e7f6a5b4c3d2e", "9e107d9d372bb6826bd81d3542a419d6", "deadbeefcafebabe0123456789abcdef", "a94a8fe5ccb19ba61c4c0873d391e987982fbbd3"];
  const uuids = ["0b7e4c2a-9f1d-4e3b-8a6c-5d2f1e0a9b8c", "123e4567-e89b-12d3-a456-426614174000"];
  for (const h of hex) out.push(`Commit ${h} fixed the build.`, `The object id is ${h.slice(0, 12)} ${h.slice(12, 24)} ${h.slice(24)}.`, `sha256: ${h}${h.slice(0, 24)}`);
  for (const u of uuids) out.push(`Request ${u} timed out after 30 s.`, `id,${u}\nname,ops`, `- ${u}\n- ${u.toUpperCase()}`);
  for (const v of ["v1.2.3", "2.14.0-rc.1", "10.0.19045.3693", "1.0.0+build.5", "v22.18.0"]) out.push(`Upgrade to ${v} before Friday.`, `Version ${v} ships with the ${v.split(".")[0]} line.`);
  for (const n of ["1 000 000", "12 345,67", "3 141 592 653", "+44 20 7946 0000 ext. 12", "0.000 001"]) out.push(`The total was ${n} units.`, `Budget: ${n}`);
  out.push("这是一个测试文档，包含中文文本和数字 12345。", "全角文字：ＡＢＣ１２３，テスト；ｄｅｆ。", "日本語のテキスト、カタカナ、ひらがな。", "한국어 문장입니다. 테스트 123.",
    "النص العربي مع English words و 123 أرقام.", "טקסט בעברית עם mixed English וספרות 456.", "‏מספר ההזמנה ⁦ORDER-7781⁩ התקבל.‎", "‫عنوان‬ Section 4.2",
    "ＡＳＩＡ ＰＡＣＩＦＩＣ ＲＥＧＩＯＮ", "Ｔｏｋｙｏ，Ｏｓａｋａ；Ｋｙｏｔｏ");
  out.push("a.b.c", "x.y.z is a path", "eyJ is how a base64 JSON object starts.", "The JWT format is header.payload.signature.", "Use jwt.io to read eyJ... tokens; never paste real ones.",
    "AKIA is the prefix of long-lived AWS key ids.", "ASIA PACIFIC SALES 2024 grew.", "ASIA PACIFIC REGION SALES TEAM", "The sk- prefix marks a key.", "Our sk-learn notebook trains the model nightly.",
    "gh pr create --fill", "ghp is a GitHub prefix.", "hf_hub_download fetches the model.", "xai is a vendor name.", "gsk is a company.", "whsec is a Stripe prefix.",
    "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUQ\n-----END CERTIFICATE-----", "-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYI\n-----END PUBLIC KEY-----",
    "Hyphen‐\nated words are joined in print.", "co-\noperate with the team", "line one line two para", "next\u0085line",
    "name,age,city\nAna,34,Lisbon\nBea,29,Porto\nCai,41,Faro", "id\tstatus\n1\tok\n2\tfailed", "| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |", "x;y;z\n1;2;3\n4;5;6",
    "status: ok\nstatus: degraded\nstatus: ok", "host: db1\nport: 5432\nuser: app", "['alpha', 'beta', 'gamma']", "[\"one\", \"two\", \"three\"]",
    "const a = b.c.d(e);\nreturn a?.f ?? g;", "def f(x):\n    return x * 2", "SELECT id, name FROM users WHERE id = 7;", "curl -s https://example.com/api/v1/items?page=2",
    "export PATH=$HOME/.local/bin:$PATH", "git log --oneline -3", "docker run -p 8080:80 nginx:1.25", "npm i -D vitest@3.2.4",
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "Phone +1 555 0100 and room 4 B.", "Order AB12 CD34 EF56 GH78 shipped.", "Serial: X7K9 P2M4 Q8R1 T5W3", "ISBN 978 3 16 148410 0", "IBAN-like ref DE00 0000 0000 0000 0000 00",
    "password: see the team vault", "token: rotate monthly", "api_key = ${ENV_API_KEY}", "secret = os.environ['APP_SECRET']",
    "access_key: <redacted>", "The access key rotates every 90 days.", "a + b + c = d", "\"use\" + \"strict\"", "东京、大阪、京都。", "Price · Size · Color",
    "password = hunter two", "secret: the meeting moved to 3 pm", "token = next(iterator)", "api-key: required, see docs/auth.md",
    "A K I A spelled out is just letters.", "S K - space separated letters", "e y J letters", "The keys are 'red', 'green' and 'blue'.", "- first\n- second\n- third");
  const words = ["deploy", "build", "nightly", "summary", "channel", "upload", "review", "release", "branch", "merge", "token", "secret", "password", "key", "credential"];
  for (let i = 0; out.length < 230; i += 1) {
    const w = (k: number) => words[(i * 7 + k * 3) % words.length]!;
    out.push(`The ${w(0)} ${w(1)} ran ${i} times; ${w(2)} ${w(3)} at ${10 + (i % 12)}:${String(i % 60).padStart(2, "0")}.`);
  }
  return out;
})();

describe("(b): benign prose, code and tables are not refused", () => {
  it(`stores every one of ${BENIGN.length} benign snippets (0 false refusals)`, async () => {
    expect(BENIGN.length).toBeGreaterThanOrEqual(200);
    const refused: number[] = [];
    for (const [index, text] of BENIGN.entries()) {
      const store = new InMemoryMemoryStore({ writeGate: false });
      try { await ingestMemoryDocument(doc(text, { id: `b${index}` }), { store }); } catch (error) { if ((error as { code?: string }).code === "MEMING_WRITE_BLOCKED") refused.push(index); else throw error; }
    }
    expect(refused).toEqual([]);
  });

  it("benign conversation turns are not refused", async () => {
    const store = new InMemoryMemoryStore({ writeGate: false });
    const turns = BENIGN.slice(0, 40).map((content, i) => ({ turnId: `t${i}`, turnIndex: i, speaker: "ari", role: "user" as const, content }));
    const receipt = await ingestMemoryConversation({ conversationId: "c", sessionId: "s", binding: { scope: "session", sessionId: "tenant" }, participants: [{ id: "ari", name: "Ari" }], turns }, { store });
    expect(receipt.rawRecords).toHaveLength(40);
  });
});

describe("(b): the view bound", () => {
  it("text whose views pass the bound is refused, not sampled", async () => {
    const { store, put } = newStore();
    const dense = Array.from({ length: 4000 }, (_, i) => `sk- ${"A1b2".repeat(1)} ${i % 10}x9 Q7r8 Z${i % 7}k3 W4v5 M6n7 P8q9 R1s2 T3u4 V5w6 X7y8`).join("\n");
    await expectRefused(() => ingestMemoryDocument(doc(dense), { store }), store, put);
  });
});
