// Correctness, not measurement: with the cost defaults (toolLoading "deferred") every deferred built-in stays reachable.
// For longHorizonProfile and for fullProfile (webSearch false and true), on each route the line supports:
//   - the first model request offers the search the route uses: one custom `tool_search` on the relay (kit) route and on
//     Chat Completions, the provider's own tool search plus `defer_loading` on the four tools on a direct Anthropic route;
//   - each of extract_pdf, extract_spreadsheet, file_delete and file_move is found through `tool_search` (client routes:
//     the next request carries its definition) and a scripted call then runs the real tool body on a fixture.
// Fixtures: a temp dir per run; file_move and file_delete act on a.txt, extract_pdf reads a small valid PDF, and
// extract_spreadsheet reads a small valid .xlsx built here. Scripted providers only, never live inference.

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, ChatCompletionsCompatibleProvider, createRetryingModelProvider, withVendorToolChoiceNoneRecovery, type ModelProvider } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { fullProfile, longHorizonProfile, type HarnessProfile } from "./profiles.js";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Body = { readonly [key: string]: Json };
type Tool = { readonly name?: string; readonly type?: string; readonly defer_loading?: boolean; readonly function?: { readonly name?: string } };
type Call = { readonly name: string; readonly input: Json };

const DEFERRED = ["extract_pdf", "extract_spreadsheet", "file_delete", "file_move"] as const;
type Deferred = (typeof DEFERRED)[number];

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const enc = new TextEncoder();

function pdfBytes(text: string): Uint8Array {
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Kids[3 0 R]/Count 1/Resources<</Font<</F1 5 0 R>>>>>>",
    "<</Type/Page/Parent 2 0 R/Contents 4 0 R>>",
    `<</Length ${stream.length}>>\nstream\n${stream}\nendstream`,
    "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>"
  ];
  let pdf = "%PDF-1.4\n";
  objects.forEach((body, index) => { pdf += `${index + 1} 0 obj\n${body}\nendobj\n`; });
  pdf += `trailer<</Root 1 0 R/Size ${objects.length + 1}>>\n%%EOF\n`;
  return enc.encode(pdf);
}

/** A stored (uncompressed) ZIP with real CRC-32s and a central directory. */
function zipStore(entries: ReadonlyArray<readonly [string, string]>): Uint8Array {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of entries) {
    const nameBytes = Buffer.from(name);
    const data = Buffer.from(text);
    const crc = crc32(data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBytes.length, 26);
    parts.push(local, nameBytes, data);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(20, 6); head.writeUInt32LE(crc, 16);
    head.writeUInt32LE(data.length, 20); head.writeUInt32LE(data.length, 24); head.writeUInt16LE(nameBytes.length, 28);
    head.writeUInt32LE(offset, 42);
    central.push(head, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const centralBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBytes.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, centralBytes, end]);
}

function xlsxBytes(): Uint8Array {
  const ns = "http://schemas.openxmlformats.org/";
  return zipStore([
    ["[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="${ns}package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`],
    ["_rels/.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${ns}package/2006/relationships"><Relationship Id="rId1" Type="${ns}officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ["xl/workbook.xml", `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="${ns}spreadsheetml/2006/main" xmlns:r="${ns}officeDocument/2006/relationships"><sheets><sheet name="Sales" sheetId="1" r:id="rId1"/></sheets></workbook>`],
    ["xl/_rels/workbook.xml.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${ns}package/2006/relationships"><Relationship Id="rId1" Type="${ns}officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`],
    ["xl/worksheets/sheet1.xml", `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="${ns}spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Region</t></is></c><c r="B1"><v>120</v></c></row></sheetData></worksheet>`]
  ]);
}

/** A fresh work dir holding the fixture each deferred tool acts on. */
function fixtureDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "harness-reachable-"));
  roots.push(dir);
  writeFileSync(join(dir, "a.txt"), "hello");
  writeFileSync(join(dir, "doc.pdf"), pdfBytes("Quarterly revenue grew twelve percent over the prior quarter."));
  writeFileSync(join(dir, "book.xlsx"), xlsxBytes());
  return dir;
}

const CALLS: Record<Deferred, Call> = {
  extract_pdf: { name: "extract_pdf", input: { path: "doc.pdf" } },
  extract_spreadsheet: { name: "extract_spreadsheet", input: { path: "book.xlsx" } },
  file_delete: { name: "file_delete", input: { path: "a.txt" } },
  file_move: { name: "file_move", input: { from: "a.txt", to: "b.txt" } }
};
const effect = (name: Deferred, dir: string): boolean =>
  name === "file_delete" ? !existsSync(join(dir, "a.txt"))
    : name === "file_move" ? existsSync(join(dir, "b.txt")) && !existsSync(join(dir, "a.txt"))
      : true; // the extractors only read: the run's toolFailures 0 and toolsUsed carry the proof

function hide(wrapped: ModelProvider): ModelProvider {
  return new Proxy(wrapped, {
    get(target, property) {
      if (property === "stream") return undefined;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
    has: (target, property) => property !== "stream" && Reflect.has(target, property)
  }) as ModelProvider;
}

/** The turn script: `search` first (client routes), then the tool call, then done. */
function script(name: Deferred, search: boolean): (turn: number) => Call | undefined {
  return (turn) => (search ? (turn === 1 ? { name: "tool_search", input: { query: name } } : turn === 2 ? CALLS[name] : undefined)
    : (turn === 1 ? CALLS[name] : undefined));
}

function anthropicRoute(next: (turn: number) => Call | undefined, baseUrl?: string) {
  const main: Body[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Body;
    const isMain = ((body["tools"] ?? []) as Tool[]).some((tool) => tool.name === "file_read");
    if (isMain) main.push(body);
    const call = isMain ? next(main.length) : undefined;
    const content = call !== undefined ? [{ type: "tool_use", id: `toolu_${main.length}`, name: call.name, input: call.input }] : [{ type: "text", text: "Done." }];
    return Response.json({ id: `msg_${main.length}`, type: "message", role: "assistant", model: "claude-sonnet-4-5", content, stop_reason: call !== undefined ? "tool_use" : "end_turn", usage: { input_tokens: 100, output_tokens: 20 } });
  }) as unknown as typeof fetch;
  const inner = new AnthropicMessagesProvider({ id: "anthropic:claude-sonnet-4-5", model: "claude-sonnet-4-5", authMode: "apiKey", token: () => "sk-ant-api03-x", fetch: fetchImpl, ...(baseUrl !== undefined ? { baseUrl } : {}) });
  return { main, provider: hide(createRetryingModelProvider(withVendorToolChoiceNoneRecovery("anthropic", inner))) };
}

function chatRoute(next: (turn: number) => Call | undefined) {
  const main: Body[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Body;
    const isMain = ((body["tools"] ?? []) as Tool[]).some((tool) => tool.function?.name === "file_read");
    if (isMain) main.push(body);
    const call = isMain ? next(main.length) : undefined;
    const message = call !== undefined
      ? { role: "assistant", content: null, tool_calls: [{ id: `call_${main.length}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.input) } }] }
      : { role: "assistant", content: "Done." };
    return Response.json({ id: `cmpl_${main.length}`, object: "chat.completion", model: "gpt-fixture", choices: [{ index: 0, message, finish_reason: call !== undefined ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
  }) as unknown as typeof fetch;
  return { main, provider: hide(new ChatCompletionsCompatibleProvider({ id: "host", model: "gpt-fixture", baseUrl: "https://fixture.invalid/v1", apiKey: "sk-fixture-key", fetch: fetchImpl })) };
}

const names = (body: Body, chat: boolean): string[] =>
  ((body["tools"] ?? []) as Tool[]).map((tool) => String(chat ? tool.function?.name : tool.name));

const PROFILES: ReadonlyArray<readonly [string, () => HarnessProfile]> = [
  ["longHorizonProfile", () => longHorizonProfile({ webSearch: false, maxTurns: 8 })],
  ["fullProfile webSearch false", () => fullProfile({ webSearch: false, maxTurns: 8 })],
  ["fullProfile webSearch true", () => fullProfile({ webSearch: true, maxTurns: 8 })]
];

describe("cost defaults keep every deferred built-in reachable", () => {
  for (const [label, makeProfile] of PROFILES) {
    describe(label, () => {
      it("the profile defaults to toolLoading deferred (no explicit value is set)", () => {
        expect(makeProfile().toolLoading).toBeUndefined();
      });

      for (const route of ["kit", "chat"] as const) {
        it(`${route} route: request 1 offers one custom tool_search; each deferred tool is found through it, its definition rides the next request, and the call runs`, async () => {
          const chat = route === "chat";
          for (const name of DEFERRED) {
            const dir = fixtureDir();
            const scripted = chat ? chatRoute(script(name, true)) : anthropicRoute(script(name, true), "https://relay.example.test/slot-1");
            const result = await createHarnessAgent({ profile: makeProfile(), provider: scripted.provider, env: {}, sandboxKind: "local" }).runTask({ taskId: `reach-${route}-${name}`, goal: `Use ${name}.`, workdir: dir });
            const first = names(scripted.main[0]!, chat);
            expect(first.filter((tool) => tool === "tool_search"), `${name}: tool_search offered once`).toHaveLength(1);
            for (const hidden of DEFERRED) expect(first, `${name}: ${hidden} is left out of request 1`).not.toContain(hidden);
            const second = names(scripted.main[1]!, chat);
            expect(second, `${name}: definition carried after the search`).toContain(name);
            expect(second.slice(0, first.length), `${name}: append-only`).toEqual(first);
            expect(result.status, name).toBe("completed");
            expect(result.toolsUsed, name).toEqual(["tool_search", name]);
            expect(result.toolFailures, name).toBe(0);
            expect(effect(name, dir), `${name}: effect on the fixture`).toBe(true);
          }
        });
      }

      it("direct Anthropic route: request 1 offers the provider's tool search with defer_loading on the four tools, and each call runs", async () => {
        for (const name of DEFERRED) {
          const dir = fixtureDir();
          const scripted = anthropicRoute(script(name, false));
          const result = await createHarnessAgent({ profile: makeProfile(), provider: scripted.provider, env: {}, sandboxKind: "local" }).runTask({ taskId: `reach-direct-${name}`, goal: `Use ${name}.`, workdir: dir });
          const tools = (scripted.main[0]!["tools"] ?? []) as Tool[];
          expect(tools.filter((tool) => String(tool.type ?? "").startsWith("tool_search_tool_")), `${name}: server tool search offered once`).toHaveLength(1);
          const deferred = tools.filter((tool) => tool.defer_loading === true).map((tool) => tool.name).sort();
          expect(deferred, `${name}: deferred definitions present`).toEqual([...DEFERRED].sort());
          expect(result.status, name).toBe("completed");
          expect(result.toolsUsed, name).toEqual([name]);
          expect(result.toolFailures, name).toBe(0);
          expect(effect(name, dir), `${name}: effect on the fixture`).toBe(true);
        }
      });
    });
  }
});
