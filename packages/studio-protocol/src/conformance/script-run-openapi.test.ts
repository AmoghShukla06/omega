// The Studio API document declares the five orchestration-script run operations (record, append an event, list, get,
// list events) and the strict shapes of their bodies: the run record and both event kinds refuse unknown properties,
// which is what keeps script bytes, args and output out of the store. The checked-in document and the runs fragment
// carry them too (regenerated, not hand edited).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { STUDIO_OPERATIONS, studioOpenApiDocument } from "./openapi.js";

type Schema = {
  $ref?: string;
  type?: string | string[];
  const?: unknown;
  enum?: unknown[];
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: unknown;
  anyOf?: Schema[];
  oneOf?: Schema[];
  allOf?: Schema[];
  items?: Schema;
  [key: string]: unknown;
};
interface Parameter {
  name: string;
  in: string;
  required?: boolean;
}
interface Response {
  description: string;
  content?: Record<string, { schema: Schema }>;
}
interface Operation {
  operationId: string;
  parameters?: Parameter[];
  requestBody?: { content: Record<string, { schema: Schema }> };
  responses: Record<string, Response>;
}
interface Doc {
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, Schema> };
}

const OPERATIONS = [
  { operationId: "recordScriptRun", method: "put", path: "/studio/v1/script-runs/{runId}" },
  {
    operationId: "appendScriptRunEvent",
    method: "post",
    path: "/studio/v1/script-runs/{runId}/events",
  },
  { operationId: "listScriptRuns", method: "get", path: "/studio/v1/script-runs" },
  { operationId: "getScriptRun", method: "get", path: "/studio/v1/script-runs/{runId}" },
  {
    operationId: "listScriptRunEvents",
    method: "get",
    path: "/studio/v1/script-runs/{runId}/events",
  },
] as const;
const RESPONSES: Record<string, string[]> = {
  recordScriptRun: ["200", "400", "401", "409"],
  appendScriptRunEvent: ["201", "400", "401", "404", "409"],
  listScriptRuns: ["200", "400", "401"],
  getScriptRun: ["200", "401", "404"],
  listScriptRunEvents: ["200", "401", "404"],
};
const RECORD_PROPERTIES = [
  "kind",
  "threadId",
  "sessionId",
  "status",
  "startedAt",
  "endedAt",
  "title",
];
const RUN_PROPERTIES = [
  "runId",
  "kind",
  "threadId",
  "sessionId",
  "status",
  "startedAt",
  "endedAt",
  "title",
  "createdAt",
  "updatedAt",
];
const APPROVAL_PROPERTIES = [
  "kind",
  "approver",
  "decision",
  "at",
  "scriptSha256",
  "bytes",
  "lines",
  "choice",
  "approvedBy",
  "surface",
];
const APPROVAL_OPTIONAL = ["choice", "approvedBy", "surface"];
const RECEIPT_PROPERTIES = [
  "kind",
  "backend",
  "image",
  "network",
  "probe",
  "attempt",
  "status",
  "reason",
  "lanes",
];

const committed = (file: string) =>
  JSON.parse(readFileSync(new URL(`../../openapi/${file}`, import.meta.url), "utf8")) as Doc & {
    schemas?: Record<string, Schema>;
  };
const doc = () => studioOpenApiDocument() as unknown as Doc;
const find = (document: Doc, id: string): Operation => {
  for (const methods of Object.values(document.paths))
    for (const found of Object.values(methods)) if (found.operationId === id) return found;
  throw new Error(`no operation ${id}`);
};
const deref = (document: Doc, schema: Schema): Schema => {
  let current = schema;
  for (let hops = 0; current.$ref !== undefined && hops < 10; hops += 1) {
    const name = current.$ref.replace("#/components/schemas/", "");
    const next = document.components.schemas[name];
    if (next === undefined) throw new Error(`unresolved ${current.$ref}`);
    current = next;
  }
  return current;
};
/** The object a schema stands for, merging allOf parts (a schema may be written as a base plus extra properties). */
const objectOf = (document: Doc, schema: Schema): Schema => {
  const resolved = deref(document, schema);
  if (resolved.allOf === undefined) return resolved;
  const parts = resolved.allOf.map((part) => objectOf(document, part));
  return {
    type: "object",
    properties: Object.assign(
      {},
      ...parts.map((part) => part.properties ?? {}),
      resolved.properties ?? {},
    ),
    required: [
      ...new Set(parts.flatMap((part) => part.required ?? []).concat(resolved.required ?? [])),
    ],
    additionalProperties:
      resolved.additionalProperties ??
      parts.find((part) => part.additionalProperties !== undefined)?.additionalProperties,
  };
};
/** Every object alternative a schema allows (following $ref, oneOf and anyOf). */
const alternatives = (document: Doc, schema: Schema): Schema[] => {
  const resolved = deref(document, schema);
  const branches = resolved.oneOf ?? resolved.anyOf;
  return branches === undefined
    ? [objectOf(document, resolved)]
    : branches.flatMap((branch) => alternatives(document, branch));
};
const literal = (schema: Schema | undefined): unknown[] =>
  schema === undefined
    ? []
    : schema.const !== undefined
      ? [schema.const]
      : [...(schema.enum ?? [])];
const jsonSchema = (response: Response | undefined): Schema => {
  const schema = response?.content?.["application/json"]?.schema;
  if (schema === undefined) throw new Error("no application/json body");
  return schema;
};
const requestSchema = (operation: Operation): Schema => {
  const schema = operation.requestBody?.content["application/json"]?.schema;
  if (schema === undefined) throw new Error(`${operation.operationId} has no JSON request body`);
  return schema;
};
const keys = (schema: Schema) => Object.keys(schema.properties ?? {}).sort();
const eventSchema = (document: Doc, kind: string): Schema => {
  const found = alternatives(
    document,
    requestSchema(find(document, "appendScriptRunEvent")),
  ).filter((option) => literal(option.properties?.kind).includes(kind));
  expect(found, kind).toHaveLength(1);
  return found[0]!;
};

describe("the orchestration-script run operations in the Studio API document", () => {
  it("declares the five operations with their operationIds, methods and paths", () => {
    const document = doc();
    for (const { operationId, method, path } of OPERATIONS) {
      expect([operationId, document.paths[path]?.[method]?.operationId]).toEqual([
        operationId,
        operationId,
      ]);
    }
  });

  it("the operation table holds them too", () => {
    for (const { operationId, method, path } of OPERATIONS) {
      expect(
        STUDIO_OPERATIONS.filter((operation) => operation.operationId === operationId).map(
          (operation) => `${operation.method} ${operation.path}`,
        ),
      ).toEqual([`${method} ${path}`]);
    }
  });

  it("each declares its answers, and its errors use the Studio error envelope", () => {
    const document = doc();
    for (const { operationId } of OPERATIONS) {
      const responses = find(document, operationId).responses;
      for (const status of RESPONSES[operationId]!)
        expect([operationId, status, responses[status] !== undefined]).toEqual([
          operationId,
          status,
          true,
        ]);
      for (const status of RESPONSES[operationId]!.filter((code) => Number(code) >= 400)) {
        expect([operationId, status, jsonSchema(responses[status]).$ref]).toEqual([
          operationId,
          status,
          "#/components/schemas/StudioErrorBody",
        ]);
      }
    }
  });

  it("names runId as a path parameter and the list's limit, offset and sessionId as query parameters", () => {
    const document = doc();
    for (const { operationId, path } of OPERATIONS.filter((operation) =>
      operation.path.includes("{runId}"),
    )) {
      expect([
        operationId,
        find(document, operationId).parameters?.find((parameter) => parameter.name === "runId"),
      ]).toEqual([operationId, expect.objectContaining({ in: "path", required: true })]);
    }
    const query = (find(document, "listScriptRuns").parameters ?? [])
      .filter((parameter) => parameter.in === "query")
      .map((parameter) => parameter.name)
      .sort();
    expect(query).toEqual(expect.arrayContaining(["limit", "offset", "sessionId"]));
  });

  it("every schema the five operations name exists in the components", () => {
    const document = doc();
    const refs: string[] = [];
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value !== null && typeof value === "object")
        for (const [key, item] of Object.entries(value))
          key === "$ref" && typeof item === "string" ? refs.push(item) : walk(item);
    };
    for (const { operationId } of OPERATIONS) walk(find(document, operationId));
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs)
      expect(
        document.components.schemas[ref.replace("#/components/schemas/", "")],
        ref,
      ).toBeDefined();
  });
});

describe("the orchestration-script run component schemas", () => {
  it("the record body is strict: exactly its seven properties, kind and status fixed, threadId, sessionId and endedAt optional", () => {
    const document = doc();
    const body = objectOf(document, requestSchema(find(document, "recordScriptRun")));
    expect(body.additionalProperties).toBe(false);
    expect(keys(body)).toEqual([...RECORD_PROPERTIES].sort());
    expect([...(body.required ?? [])].sort()).toEqual(["kind", "startedAt", "status", "title"]);
    expect(literal(body.properties?.kind)).toEqual(["orchestration-script"]);
    expect(literal(body.properties?.status)).toEqual(["running", "done", "failed", "refused"]);
  });

  it("the approval event is strict, with exactly its properties, choice, approvedBy and surface optional", () => {
    const document = doc();
    const approval = eventSchema(document, "script.approval");
    expect(approval.additionalProperties).toBe(false);
    expect(keys(approval)).toEqual([...APPROVAL_PROPERTIES].sort());
    expect([...(approval.required ?? [])].sort()).toEqual(
      APPROVAL_PROPERTIES.filter((name) => !APPROVAL_OPTIONAL.includes(name)).sort(),
    );
    expect(literal(approval.properties?.approver).sort()).toEqual(["auto", "operator"]);
    expect(literal(approval.properties?.decision).sort()).toEqual(["approved", "denied"]);
    expect(literal(approval.properties?.choice).sort()).toEqual(["once", "session"]);
    expect(approval.properties?.scriptSha256?.pattern).toBe("^[0-9a-f]{64}$");
  });

  it("the receipt event is strict, with exactly its properties, all required, network none and strict lanes", () => {
    const document = doc();
    const receipt = eventSchema(document, "script.receipt");
    expect(receipt.additionalProperties).toBe(false);
    expect(keys(receipt)).toEqual([...RECEIPT_PROPERTIES].sort());
    expect([...(receipt.required ?? [])].sort()).toEqual([...RECEIPT_PROPERTIES].sort());
    expect(literal(receipt.properties?.network)).toEqual(["none"]);
    const lanes = objectOf(document, receipt.properties!.lanes!);
    expect(lanes.additionalProperties).toBe(false);
    expect(keys(lanes)).toEqual(["done", "failed"]);
    expect([...(lanes.required ?? [])].sort()).toEqual(["done", "failed"]);
  });

  it("the event body allows only the two event kinds", () => {
    const document = doc();
    const kinds = alternatives(
      document,
      requestSchema(find(document, "appendScriptRunEvent")),
    ).flatMap((option) => literal(option.properties?.kind));
    expect(kinds.sort()).toEqual(["script.approval", "script.receipt"]);
  });

  it("a stored run is strict with exactly its ten properties, in the list page and in the detail", () => {
    const document = doc();
    const page = objectOf(document, jsonSchema(find(document, "listScriptRuns").responses["200"]));
    expect(keys(page)).toEqual(["nextOffset", "runs", "total"]);
    expect(page.additionalProperties).toBe(false);
    const run = objectOf(document, deref(document, page.properties!.runs!).items!);
    expect(run.additionalProperties).toBe(false);
    expect(keys(run)).toEqual([...RUN_PROPERTIES].sort());
    const detail = objectOf(document, jsonSchema(find(document, "getScriptRun").responses["200"]));
    expect(detail.additionalProperties).toBe(false);
    expect(keys(detail)).toEqual([...RUN_PROPERTIES, "events"].sort());
    const events = objectOf(
      document,
      jsonSchema(find(document, "listScriptRunEvents").responses["200"]),
    );
    expect(keys(events)).toEqual(["events"]);
    expect(events.additionalProperties).toBe(false);
  });
});

describe("the checked-in documents", () => {
  it("studio-v1.openapi.json declares the five operations", () => {
    const document = committed("studio-v1.openapi.json");
    for (const { operationId, method, path } of OPERATIONS)
      expect([operationId, document.paths[path]?.[method]?.operationId]).toEqual([
        operationId,
        operationId,
      ]);
  });

  it("the runs fragment holds the five operations", () => {
    const fragment = committed("fragments/runs.json");
    for (const { operationId, method, path } of OPERATIONS)
      expect([operationId, fragment.paths[path]?.[method]?.operationId]).toEqual([
        operationId,
        operationId,
      ]);
  });
});
