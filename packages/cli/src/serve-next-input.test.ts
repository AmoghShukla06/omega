// the "Next:" line `omega serve` prints must run as printed. It used to send '"hello"' to every entry, so the
// Docker server's bundled support-desk sample (entry `support`, whose first step passes `input.message` to
// lookup_order) failed at once with "input.message must be a string". The input now follows the entry's inputSchema.
import { readFileSync } from "node:fs";
import type { AgentServerHandle, ServeToken } from "@omega/agent-server";
import { describe, expect, it } from "vitest";
import { serveNextInput, serveStartLines } from "./serve-command.js";

const TOKEN = "t".repeat(43);
const created: ServeToken = { digest: `sha256:${"0".repeat(64)}`, token: TOKEN, source: "created", file: "/data/serve-token" };

interface ManifestEntry { readonly id: string; readonly kind: string; readonly inputSchema?: Record<string, unknown> }
const SAMPLE = JSON.parse(readFileSync(new URL("../../studio/samples/support-desk/omega.studio.json", import.meta.url), "utf8")) as {
  readonly entries: readonly ManifestEntry[];
};

function handle(entries: readonly object[]): AgentServerHandle {
  return { host: "0.0.0.0", port: 4100, url: "http://0.0.0.0:4100", project: { name: "support-desk", entries }, storePath: "/data/server.sqlite",
    studioPage: false, allowedOrigins: [] } as unknown as AgentServerHandle;
}

const runnable = (entry: ManifestEntry) => ({ ...entry, label: entry.id, body: { agents: [], tools: [], fixture: {} } });

describe("omega serve's Next line sends an input the entry accepts", () => {
  it("prints the Docker server's support entry with an object input carrying its first listed example", () => {
    const lines = serveStartLines(handle(SAMPLE.entries.map(runnable)), created);
    expect(lines).toContain(
      "Next: omega runs create --entry support --input '{\"message\":\"My order A-1001 never arrived\"}' --server http://127.0.0.1:4100 --token-file /data/serve-token"
    );
    expect(lines.join("\n")).not.toContain(`--input '"hello"'`);
  });

  it("gives every bundled sample entry an input with each required property, of the declared type", () => {
    for (const entry of SAMPLE.entries) {
      const input = serveNextInput(entry.inputSchema) as Record<string, unknown>;
      const schema = entry.inputSchema as { required: string[]; properties: Record<string, { type: string; enum?: unknown[] }> };
      expect(typeof input, entry.id).toBe("object");
      for (const name of schema.required) {
        const property = schema.properties[name]!;
        expect(typeof input[name], `${entry.id}.${name}`).toBe(property.type);
        if (property.enum !== undefined) expect(property.enum).toContain(input[name]);
      }
      expect(Object.keys(input).every((name) => schema.required.includes(name)), entry.id).toBe(true);
    }
  });

  it("each listed example of the support entry is a message the entry's input accepts", () => {
    const support = SAMPLE.entries.find((entry) => entry.id === "support")!;
    const message = (support.inputSchema!.properties as Record<string, { type: string; examples: unknown[] }>).message!;
    expect(message.examples.length).toBeGreaterThan(0);
    for (const example of message.examples) expect(typeof example).toBe(message.type);
  });

  it("keeps \"hello\" for an entry with no object schema, and for one whose required property it cannot fill", () => {
    expect(serveNextInput(undefined)).toBe("hello");
    expect(serveNextInput({ type: "string" })).toBe("hello");
    expect(serveNextInput({ type: "object", properties: { file: { type: "object" } }, required: ["file"] })).toBe("hello");
    expect(serveNextInput({ type: "object", required: ["missing"] })).toBe("hello");
  });

  it("fills a required property from its default, enum or type, and leaves optional ones out", () => {
    expect(serveNextInput({
      type: "object",
      properties: { a: { type: "string", default: "x" }, b: { type: "string", enum: ["US", "DE"] }, c: { type: "string" },
        d: { type: "number", minimum: 5 }, e: { type: "integer" }, f: { type: "boolean" }, g: { type: "string" } },
      required: ["a", "b", "c", "d", "e", "f"]
    })).toEqual({ a: "x", b: "US", c: "hello", d: 5, e: 1, f: false });
    expect(serveNextInput({ type: "object", properties: { q: { type: "string" } } })).toEqual({});
  });

  it("reads only the schema's own fields: a polluted prototype supplies nothing", () => {
    const schema = Object.create({ type: "object", required: ["x"] }) as Record<string, unknown>;
    expect(serveNextInput(schema)).toBe("hello");
  });

  it("quotes an example with an apostrophe so the shell reads it back as printed", () => {
    const entry = { id: "faq", kind: "workflow", inputSchema: { type: "object", properties: { q: { type: "string", examples: ["What's new?"] } }, required: ["q"] } };
    const lines = serveStartLines(handle([runnable(entry)]), created);
    expect(lines).toContain(`Next: omega runs create --entry faq --input '{"q":"What'\\''s new?"}' --server http://127.0.0.1:4100 --token-file /data/serve-token`);
  });
});
