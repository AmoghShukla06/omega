import type {
  DurableRunRecord,
  DurableRunStatus,
  JsonObject,
  JsonValue,
  ToolDefinition,
} from "@omega/core";
import { withBuiltInToolIdentity } from "@omega/core";
import path from "node:path";
import { withDurableRunStore } from "../run-stores.js";

export const CHAT_DURABLE_RUN_INSPECTION_PROTOCOL = "omega-chat-durable-run-inspection/v0";

const DURABLE_RUN_STATUSES: readonly DurableRunStatus[] = [
  "queued",
  "running",
  "paused",
  "waiting_for_input",
  "succeeded",
  "failed",
  "cancelled",
];
const DURABLE_RUN_STATUS_SET = new Set<string>(DURABLE_RUN_STATUSES);
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 20;
const MAX_TEXT = 8_000;
const MAX_ITEMS = 12;

export interface DurableRunInspectionToolInput extends JsonObject {
  readonly id?: string;
  readonly status?: DurableRunStatus;
  readonly limit?: number;
}

export interface CreateDurableRunInspectionToolOptions {
  readonly workspaceRoot: string;
  /** Tests may point the tool at a temporary store; production uses the workspace's default store. */
  readonly storePath?: string;
}

function boundedText(value: string, max = MAX_TEXT): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

function preview(value: unknown, depth = 2): JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return boundedText(value);
  if (depth <= 0) return "[nested value omitted]";
  if (Array.isArray(value)) {
    return value.slice(0, MAX_ITEMS).map((item) => preview(item, depth - 1));
  }
  if (typeof value === "object") {
    const entries = Object.entries(value).slice(0, MAX_ITEMS);
    return Object.fromEntries(entries.map(([key, item]) => [key, preview(item, depth - 1)]));
  }
  return String(value);
}

function recordSnapshot(record: DurableRunRecord): JsonObject {
  const snapshot: JsonObject = {
    id: record.id,
    status: record.status,
    agentId: record.agent.id,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
  if (record.startedAt !== undefined) snapshot.startedAt = record.startedAt;
  if (record.endedAt !== undefined) snapshot.endedAt = record.endedAt;
  if (record.error !== undefined) snapshot.error = boundedText(record.error, 4_000);
  if (record.input.input !== undefined) snapshot.input = preview(record.input.input);
  if (record.output !== undefined) snapshot.output = preview(record.output.content);
  return snapshot;
}

function parseLimit(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_LIMIT;
  return Math.max(1, Math.min(MAX_LIMIT, Math.trunc(value)));
}

function parseId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const id = value.trim();
  return id.length === 0 ? undefined : id.slice(0, 200);
}

function invalidStatus(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return typeof value === "string" && DURABLE_RUN_STATUS_SET.has(value)
    ? undefined
    : "invalid_status";
}

function runStorePath(options: CreateDurableRunInspectionToolOptions): string {
  return options.storePath ?? path.join(options.workspaceRoot, ".omega", "runs.json");
}

export function createDurableRunInspectionTool(
  options: CreateDurableRunInspectionToolOptions,
): ToolDefinition<DurableRunInspectionToolInput, JsonValue> {
  return {
    name: "inspect_durable_runs",
    description:
      "Read the workspace durable run store. Use this to find or inspect runs started by omega worker, " +
      "another session, or a scheduled job; completed runs include their bounded result.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Optional durable run id to inspect." },
        status: {
          type: "string",
          enum: [...DURABLE_RUN_STATUSES],
          description: "Optional status filter when listing runs.",
        },
        limit: {
          type: "number",
          description: "Optional number of recent runs to return, from 1 to 20 (default 10).",
        },
      },
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity("inspect_durable_runs", {
      title: "Inspect durable runs",
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
      risk: "low",
      approval: {
        mode: "never",
        reason: "Read-only inspection of the workspace durable run store.",
      },
      provenance: { kind: "local", source: "@omega/cli/chat/durable-run-inspection-tool" },
    }),
    async execute(rawInput): Promise<JsonValue> {
      const id = parseId(rawInput.id);
      const status = rawInput.status;
      const invalid = invalidStatus(status);
      if (invalid !== undefined) {
        return {
          ok: false,
          protocol: CHAT_DURABLE_RUN_INSPECTION_PROTOCOL,
          readOnly: true,
          reason: invalid,
          allowedStatuses: [...DURABLE_RUN_STATUSES],
        };
      }
      const limit = parseLimit(rawInput.limit);
      try {
        return await withDurableRunStore(
          runStorePath(options),
          async (store): Promise<JsonObject> => {
            if (id !== undefined) {
              const record = await store.get(id);
              if (record === undefined) {
                return {
                  ok: false,
                  protocol: CHAT_DURABLE_RUN_INSPECTION_PROTOCOL,
                  readOnly: true,
                  mode: "detail",
                  id,
                  reason: "not_found",
                  nextActions: [
                    "Call inspect_durable_runs without id to list recent durable runs.",
                  ],
                };
              }
              return {
                ok: true,
                protocol: CHAT_DURABLE_RUN_INSPECTION_PROTOCOL,
                readOnly: true,
                mode: "detail",
                run: recordSnapshot(record),
              };
            }
            const records = await store.list(status);
            const runs = records.slice().reverse().slice(0, limit).map(recordSnapshot);
            return {
              ok: true,
              protocol: CHAT_DURABLE_RUN_INSPECTION_PROTOCOL,
              readOnly: true,
              mode: "list",
              status: status ?? null,
              limit,
              count: runs.length,
              runs,
              nextActions: [
                "Use id with inspect_durable_runs to inspect one run's result.",
                "Use omega runs resume or omega runs cancel for operator state changes.",
              ],
            };
          },
        );
      } catch {
        return {
          ok: false,
          protocol: CHAT_DURABLE_RUN_INSPECTION_PROTOCOL,
          readOnly: true,
          reason: "run_store_unavailable",
          nextActions: ["Check the workspace .omega/runs.json store and try again."],
        };
      }
    },
  };
}
