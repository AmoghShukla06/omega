// JSON Schemas of the dev loop's bodies (the worker in `info`) and of a run's drift, merged into the OpenAPI
// components. Strict like the others. dev.ts and drift.ts describe the same shapes in TypeScript.

import { STUDIO_ENTRY_ID_PATTERN } from "../manifest.js";
import type { StudioJsonSchema } from "./json-schema.js";

type Schema = StudioJsonSchema;
const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const text: Schema = { type: "string", minLength: 1 };
const nullableText: Schema = { type: ["string", "null"] };
const list = (items: Schema): Schema => ({ type: "array", items });
const nullable = (schema: Schema): Schema => ({ anyOf: [schema, { type: "null" }] });
const fingerprint: Schema = { type: "string", pattern: "^sha256:[0-9a-f]{64}$" };

function object(properties: Record<string, Schema>, optional: readonly string[] = []): Schema {
  return { type: "object", properties, required: Object.keys(properties).filter((key) => !optional.includes(key)), additionalProperties: false };
}

export const STUDIO_DEV_COMPONENT_SCHEMAS: Readonly<Record<string, Schema>> = {
  StudioDeployRequest: object({}),
  StudioDeployToken: object({ token: text }),
  StudioDeploySnapshot: object({
    attemptId: text, attempt: { type: "integer", minimum: 0 }, version: { type: "integer", minimum: 0 },
    state: { enum: ["idle", "running", "succeeded", "failed"] },
    logs: { ...list({ enum: ["Bundling project", "Building image", "Starting deployment", "Checking health"] }), description: "The last 200 fixed phase lines." },
    url: nullable({ type: "string", pattern: "^(?:https://[^\\s\\\\/?#@\\u0000-\\u001f\\u007f-\\u009f]+(?:/[^\\s\\\\?#@\\u0000-\\u001f\\u007f-\\u009f]*)?|http://(?:127\\.0\\.0\\.1|\\[::1\\])(?::[0-9]+)?/?)$" }),
    target: { enum: ["self-hosted"] },
    failureReason: text
  }, ["target", "attemptId", "failureReason"]),
  StudioWorkerInfo: object({
    pid: nullable({ type: "integer", minimum: 1 }),
    generation: { type: "integer", minimum: 0 },
    state: { enum: ["starting", "ready", "reloading", "failed", "stopped"] },
    startedAt: nullableText,
    typescript: { enum: ["strip-types", "tsx", "none"] },
    inspector: nullableText,
    reload: { enum: ["restart", "defer", "off"] },
    problem: nullableText,
    failure: nullable({ enum: ["load", "crashes"] })
  }),
  StudioCheckpointDrift: object({
    checkpointId: text, forkable: { enum: ["ok", "warn", "blocked"] }, reason: nullableText, nodes: list(text)
  }),
  StudioRunDrift: object({
    runId: text,
    entryId: nullable({ type: "string", pattern: STUDIO_ENTRY_ID_PATTERN.source }),
    graph: { enum: ["current", "older", "unknown"] },
    basis: { enum: ["recorded", "graph"] },
    ranOn: nullable(fingerprint),
    current: nullable(fingerprint),
    changedNodes: list(text),
    removedNodes: list(text),
    addedNodes: list(text),
    label: nullableText,
    checkpoints: list(ref("StudioCheckpointDrift"))
  })
};
