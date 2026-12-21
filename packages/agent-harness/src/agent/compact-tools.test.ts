import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ToolRegistry, type JsonValue, type ModelProvider, type ModelToolSchema, type ToolDefinition } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { fullProfile, leanProfile } from "./profiles.js";
import { createHarnessRuntimeComposition } from "./runtime-composition.js";
import { buildHarnessToolkit } from "./toolkit.js";

const realTools = () => buildHarnessToolkit({ webSearch: true, env: {} }).tools;

function modelSchemas(tools: readonly ToolDefinition[]): ModelToolSchema[] {
  const registry = new ToolRegistry();
  for (const tool of tools) registry.register(tool);
  return registry.schemas();
}

async function sentTools(compactToolDefinitions?: boolean): Promise<ModelToolSchema[]> {
  const requests: ModelToolSchema[][] = [];
  const provider: ModelProvider = {
    id: "compact-tools-capture",
    supports: ["text", "image"],
    toolResultMedia: ["image"], // Keep the real toolkit's image tool visible in the captured request.
    async generate(request) {
      requests.push(request.tools);
      return { content: "Completed." };
    }
  };
  const workdir = mkdtempSync(join(tmpdir(), "harness-compact-tools-"));
  try {
    const profile = leanProfile({
      maxTurns: 2,
      toolLoading: "eager",
      ...(compactToolDefinitions !== undefined ? { compactToolDefinitions } : {})
    });
    const result = await createHarnessAgent({ profile, provider, env: {}, sandboxKind: "local" }).runTask({
      taskId: "compact-tools", goal: "Reply with Completed.", workdir
    });
    expect(result.status).toBe("completed");
    expect(requests).toHaveLength(1);
    return requests[0]!;
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
}

function descriptionChars(value: JsonValue): number {
  if (Array.isArray(value)) return value.reduce<number>((total, child) => total + descriptionChars(child), 0);
  if (value === null || typeof value !== "object") return 0;
  return Object.entries(value).reduce((total, [key, child]) =>
    total + (key === "description" && typeof child === "string" ? child.length : descriptionChars(child)), 0);
}

function withoutDocumentation(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(withoutDocumentation);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => key !== "description" && key !== "examples")
    .map(([key, child]) => [key, withoutDocumentation(child)]));
}

function freezeDeep(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  for (const child of Object.values(value)) freezeDeep(child);
  Object.freeze(value);
}

// Keep baseline collection possible before the new module exists: missing-module errors belong to
// these unit tests, not to collection of the real-harness regression tests above.
async function loadCompactor(): Promise<typeof import("./compact-tools.js")> {
  const modulePath = "./compact-tools.js";
  return import(modulePath);
}

describe("compact tool definitions", () => {
  it("reduces real toolkit description characters sent to the model by at least 30% when enabled", async () => {
    const original = modelSchemas(realTools());
    const compact = await sentTools(true);
    const characters = (tools: readonly ModelToolSchema[]) => tools.reduce((total, tool) =>
      total + tool.description.length + descriptionChars(tool.inputSchema), 0);
    expect(original.length).toBeGreaterThan(0);
    expect(compact.map((tool) => tool.name)).toEqual(original.map((tool) => tool.name));
    expect(characters(original)).toBeGreaterThan(0);
    expect(characters(compact)).toBeLessThanOrEqual(characters(original) * 0.7);
  });

  it("preserves every real tool name, parameter name, type, required list and other schema constraints", async () => {
    const original = modelSchemas(realTools());
    const compact = await sentTools(true);
    expect(compact.map((tool) => tool.name)).toEqual(original.map((tool) => tool.name));
    for (const [index, tool] of compact.entries()) {
      expect(withoutDocumentation(tool.inputSchema)).toStrictEqual(withoutDocumentation(original[index]!.inputSchema));
      expect(tool.metadata).toStrictEqual(original[index]!.metadata);
    }
  });

  it("sends deep-equal original tool definitions when the flag is false or omitted", async () => {
    const original = modelSchemas(realTools());
    expect(await sentTools(false)).toStrictEqual(original);
    expect(await sentTools()).toStrictEqual(original);
  });

  it("keeps fullProfile compactToolDefinitions false by default", () => {
    expect(fullProfile().compactToolDefinitions).toBe(false);
    expect(fullProfile({ compactToolDefinitions: true }).compactToolDefinitions).toBe(true);
    expect(fullProfile().compactToolDefinitions).toBe(false);
  });

  it("does not mutate frozen toolkit definitions or replace execution and annotation references", async () => {
    const { compactToolDefinitions } = await loadCompactor();
    const original = realTools();
    const snapshot = JSON.stringify(original);
    freezeDeep(original);
    const compact = compactToolDefinitions(original);
    expect(compact).not.toBe(original);
    expect(JSON.stringify(original)).toBe(snapshot);
    expect(compactToolDefinitions(compact)).toStrictEqual(compact);
    for (const [index, tool] of compact.entries()) {
      expect(tool).not.toBe(original[index]);
      expect(tool.execute).toBe(original[index]!.execute);
      expect(tool.annotations).toBe(original[index]!.annotations);
      expect(tool.projectResultForModel).toBe(original[index]!.projectResultForModel);
    }
    expect(compactToolDefinitions([])).toEqual([]);
  });

  it("compacts nested schema documentation without rewriting named parameters or literal data", async () => {
    const { compactToolDefinitions } = await loadCompactor();
    const prose = "A useful explanation. More details and examples that are not needed in compact mode.";
    const literal = { description: prose, examples: ["keep this literal"] };
    const nested = { type: "string", description: prose, examples: ["drop this annotation"] };
    const tool: ToolDefinition = {
      name: "nested",
      description: "Handle nested input. More guidance follows.",
      inputSchema: {
        type: "object", description: prose, examples: [literal],
        properties: {
          description: nested,
          examples: { type: "array", items: nested, minItems: 1 },
          choice: { anyOf: [nested, { type: "null" }] },
          tuple: { type: "array", prefixItems: [nested], items: false },
          legacyTuple: { type: "array", items: [nested], additionalItems: false },
          payload: { type: "object", default: literal, const: literal, enum: [literal] },
          ref: { $ref: "#/$defs/description" }
        },
        required: ["description", "examples"], additionalProperties: false,
        $defs: { description: nested },
        dependentRequired: { description: ["examples"] },
        dependentSchemas: { examples: { properties: { description: nested } } },
        allOf: [{ if: { required: ["examples"] }, then: { properties: { description: nested } } }]
      },
      execute: (input) => input
    };
    const short = { type: "string", description: "A useful explanation." };
    const [compact] = compactToolDefinitions([tool]);
    expect(compact!.description).toBe("Handle nested input.");
    expect(compact!.inputSchema).toStrictEqual({
      type: "object", description: "A useful explanation.",
      properties: {
        description: short,
        examples: { type: "array", items: short, minItems: 1 },
        choice: { anyOf: [short, { type: "null" }] },
        tuple: { type: "array", prefixItems: [short], items: false },
        legacyTuple: { type: "array", items: [short], additionalItems: false },
        payload: { type: "object", default: literal, const: literal, enum: [literal] },
        ref: { $ref: "#/$defs/description" }
      },
      required: ["description", "examples"], additionalProperties: false,
      $defs: { description: short },
      dependentRequired: { description: ["examples"] },
      dependentSchemas: { examples: { properties: { description: short } } },
      allOf: [{ if: { required: ["examples"] }, then: { properties: { description: short } } }]
    });
  });

  it("bounds descriptions without sentence punctuation and preserves already short descriptions", async () => {
    const { compactToolDefinitions } = await loadCompactor();
    const tool: ToolDefinition = {
      name: "bounded", description: "word ".repeat(100),
      inputSchema: { type: "object", properties: {
        long: { type: "string", description: "word ".repeat(100) },
        short: { type: "string", description: "Short" },
        empty: { type: "string", description: "" }
      } },
      execute: () => null
    };
    const [compact] = compactToolDefinitions([tool]);
    expect(compact!.description.length).toBeLessThanOrEqual(240);
    expect(compact!.description.length).toBeGreaterThan(0);
    const properties = compact!.inputSchema.properties as Record<string, { description: string }>;
    expect(properties.long!.description.length).toBeLessThanOrEqual(120);
    expect(properties.long!.description.length).toBeGreaterThan(0);
    expect(properties.short!.description).toBe("Short");
    expect(properties.empty!.description).toBe("");
  });

  it("fingerprints enabled compaction without changing false or omitted profile identities", () => {
    const fingerprint = (compactToolDefinitions?: boolean) => createHarnessRuntimeComposition({
      profile: leanProfile(compactToolDefinitions === undefined ? {} : { compactToolDefinitions })
    }).provenance.profileFingerprint;
    expect(fingerprint(true)).not.toBe(fingerprint(false));
    expect(fingerprint(false)).toBe(fingerprint());
  });
});
