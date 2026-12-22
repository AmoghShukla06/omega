import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelProvider } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { type OutputJsonSchema, compileOutputSchema, outputSchemaErrors } from "./output-schema.js";

const cleanup: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function answerWith(content: string, schema: OutputJsonSchema) {
  const home = mkdtempSync(path.join(tmpdir(), "omega-output-schema-"));
  cleanup.push(home);
  const schemaPath = path.join(home, "answer.schema.json");
  writeFileSync(schemaPath, JSON.stringify(schema));
  let calls = 0;
  const provider: ModelProvider = {
    id: "gpt-4o",
    supports: ["text"],
    async generate() {
      calls += 1;
      return { content };
    },
  };
  let stdout = "";
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const code = await chatCommand(
    [
      ...["--model", "gpt-4o", "--json", "--lean", "--workspace", home],
      ...["--output-schema", schemaPath, "list the failing tests"],
    ],
    {
      stdout: {
        isTTY: false,
        write: (chunk: string) => {
          stdout += chunk;
          return true;
        },
      },
      provider,
      env: { ...process.env, OMEGA_HOME: home, HOME: home },
    },
  );
  return { code, calls, stdout };
}

const tree = {
  $ref: "#/components/schemas/Node",
  components: {
    schemas: {
      Node: {
        type: "object",
        required: ["name"],
        properties: {
          name: { type: "string" },
          children: { type: "array", items: { $ref: "#/components/schemas/Node" } },
        },
      },
    },
  },
};

describe("--output-schema enforces every constraint it accepts", () => {
  it.each<[string, OutputJsonSchema, unknown, unknown]>([
    ["uniqueItems", { uniqueItems: true }, ["a", "b"], ["a", "a"]],
    ["contains", { contains: { const: "z" } }, ["a", "z"], ["a"]],
    ["maxContains", { contains: { const: "z" }, maxContains: 1 }, ["z"], ["z", "z"]],
    ["prefixItems", { prefixItems: [{ const: "b" }] }, ["b"], ["a"]],
    ["items: false", { prefixItems: [{}], items: false }, [1], [1, 2]],
    ["propertyNames", { propertyNames: { pattern: "^x" } }, { x1: 1 }, { a: 1 }],
    ["patternProperties", { patternProperties: { "^n": { type: "number" } } }, { n: 1 }, { n: "" }],
    [
      "additionalProperties with patternProperties",
      { patternProperties: { "^n": true }, additionalProperties: false },
      { n: 1 },
      { a: 1 },
    ],
    ["a false property", { properties: { gone: false } }, {}, { gone: 1 }],
    ["dependentRequired", { dependentRequired: { a: ["b"] } }, { a: 1, b: 1 }, { a: 1 }],
    ["dependentSchemas", { dependentSchemas: { a: { required: ["b"] } } }, { b: 1 }, { a: 1 }],
    ["then", { if: { required: ["a"] }, then: { required: ["b"] } }, {}, { a: 1 }],
    ["else", { if: { required: ["a"] }, else: { required: ["b"] } }, { a: 1 }, {}],
    ["format", { format: "date-time" }, "2026-01-02T03:04:05Z", "yesterday"],
    ["maxLength in characters", { maxLength: 1 }, "\u{1F600}", "ab"],
    ["a recursive $ref", tree, { name: "a", children: [] }, { name: "a", children: [{}] }],
    ["an escaped $ref", { $ref: "#/$defs/a%20b", $defs: { "a b": { type: "null" } } }, null, 1],
    ["a false schema", { anyOf: [false, { type: "null" }] }, null, 1],
    // An unknown keyword is a note. It must not loosen the oneOf or not it sits in.
    [
      "oneOf with a note",
      {
        oneOf: [
          { type: "number", note: "n" },
          { minimum: 5, note: "n" },
        ],
      },
      1,
      6,
    ],
    ["not with a note", { not: { type: "number", note: "n" } }, "a", 1],
  ])("%s", (_name, schema, good, bad) => {
    expect(compileOutputSchema(schema)).toMatchObject({ ok: true });
    expect(outputSchemaErrors(good, schema)).toEqual([]);
    expect(outputSchemaErrors(bad, schema)).not.toEqual([]);
  });

  it("keeps notes and unknown formats as notes", () => {
    const schema = { title: "Count", format: "uint32", "x-order": 1, deprecated: true };
    expect(outputSchemaErrors(-1, schema)).toEqual([]);
    expect(outputSchemaErrors("text", schema)).toEqual([]);
  });

  it("fails an answer it cannot finish checking", () => {
    let answer: unknown = [];
    for (let depth = 0; depth < 50_000; depth += 1) answer = [answer];
    expect(outputSchemaErrors(answer, { items: { $ref: "#" } })).not.toEqual([]);
  });

  it.each<[OutputJsonSchema, string]>([
    [
      { properties: { a: { unevaluatedProperties: false } } },
      "unevaluatedProperties at #/properties/a is not supported (use additionalProperties)",
    ],
    [{ items: [{ type: "string" }] }, "a list of items at # is not supported (use prefixItems)"],
    [{ dependencies: { a: ["b"] } }, "dependencies at # is not supported"],
    [
      { $ref: "https://example.com/answer.json" },
      '$ref "https://example.com/answer.json" at # does not name a schema in this file',
    ],
    [{ $ref: "#/$defs/missing" }, "does not name a schema in this file"],
    [{ $ref: "#/$defs/a", $defs: { a: { type: "strng" } } }, "type at #/$defs/a does not have"],
    [{ pattern: "(" }, 'the pattern "(" at # is not a valid regular expression'],
    [{ required: "a" }, "required at # does not have a valid value"],
    [{ minItems: "1" }, "minItems at # does not have a valid value"],
    [{ anyOf: [] }, "anyOf at # does not have a valid value"],
    [{ properties: { a: 1 } }, "#/properties/a is not a schema"],
  ])("refuses %j", (schema, problem) => {
    const compiled = compileOutputSchema(schema);
    expect(compiled).toMatchObject({ ok: false, problem: expect.stringContaining(problem) });
    expect(outputSchemaErrors({}, schema)).not.toEqual([]);
  });
});

describe("omega chat --output-schema", () => {
  const unique = {
    type: "object",
    properties: { failing: { type: "array", uniqueItems: true } },
  };

  it("exits 2 on an answer that breaks uniqueItems, and 0 on one that keeps it", async () => {
    const broken = await answerWith('{"failing":["a","a"]}', unique);
    expect(broken).toMatchObject({ code: 2, calls: 2 }); // the refused answer is asked for once more
    expect(broken.stdout).toContain("OMEGA_OUTPUT_SCHEMA_MISMATCH");
    expect(await answerWith('{"failing":["a","b"]}', unique)).toMatchObject({ code: 0, calls: 1 });
  });

  it("exits 2 before any model call on a constraint it cannot check", async () => {
    const run = await answerWith("{}", { unevaluatedProperties: false });
    expect(run).toMatchObject({ code: 2, calls: 0 });
    expect(run.stdout).toContain("unevaluatedProperties at # is not supported");
  });
});
