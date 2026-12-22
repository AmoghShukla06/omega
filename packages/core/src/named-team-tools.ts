// Tools that let an agent read and manage named teams. Reads run freely; writes and runs wait for approval,
// and no tool resumes a waiting team run, so a model cannot approve its own team's tool calls.

import { tool } from "./framework.js";
import { namedTeamLoader, type NamedTeamScope, type NamedTeamStore } from "./named-team-store.js";
import { runNamedTeam, type NamedTeamRunOptions } from "./named-team.js";
import { ownField } from "./own-fields.js";
import type { SocietyCandidate } from "./society-emergence.js";
import type { JsonObject, JsonValue, ToolDefinition, ToolExecutionContext } from "./types.js";

/** Options for {@link namedTeamTools}. */
export interface NamedTeamToolsOptions {
  /** Where teams are stored. */
  readonly store: NamedTeamStore;
  /** The tenant every tool acts in. No tool takes a scope argument. */
  readonly scope: NamedTeamScope;
  /** The host's member catalog: a team may only use members listed here. Ids must be unique. */
  readonly members: readonly SocietyCandidate[];
  /** Include `team_create`. Default true; only an own `false` leaves it out. */
  readonly create?: boolean;
  /** Include `team_update`. Default true; only an own `false` leaves it out. */
  readonly update?: boolean;
  /** Include `team_delete`. Default true; only an own `false` leaves it out. */
  readonly delete?: boolean;
  /** When given, adds `team_run`, which runs a stored team with these host hooks. */
  readonly run?: Pick<
    NamedTeamRunOptions,
    | "executeMember"
    | "planner"
    | "limits"
    | "integrator"
    | "maxConcurrentSubtasks"
    | "workerExecutorSpendLedgerId"
  >;
}

const CATALOG_ERROR = "Every team member must come from the host member catalog.";
const READ_ONLY = { readOnly: true, approval: { mode: "never" } } as const;

function switchOption(options: NamedTeamToolsOptions, name: "create" | "update" | "delete"): boolean {
  const value = ownField(options, name);
  if (value === undefined) return true;
  if (typeof value !== "boolean") throw new TypeError(`namedTeamTools: ${name} must be true or false.`);
  return value;
}

function closed(properties: JsonObject, required: readonly string[]): JsonObject {
  return { type: "object", properties, required: [...required], additionalProperties: false };
}

function field(input: unknown, name: string): unknown {
  return ownField(input, name);
}

function text(input: unknown, name: string): string {
  const value = field(input, name);
  if (typeof value !== "string") throw new TypeError(`${name} must be a string.`);
  return value;
}

function optionalRevision(input: unknown): { readonly revision?: number } {
  const value = field(input, "revision");
  if (value === undefined) return {};
  if (typeof value !== "number" || !Number.isInteger(value)) throw new TypeError("revision must be an integer.");
  return { revision: value };
}

function expectedRevision(input: unknown): number {
  const value = field(input, "expectedRevision");
  if (typeof value !== "number" || !Number.isInteger(value)) throw new TypeError("expectedRevision must be an integer.");
  return value;
}

const ID = { type: "string", minLength: 1, maxLength: 120 } as const;
const REVISION = { type: "integer", minimum: 1 } as const;
const DEFINITION_PROPERTIES: JsonObject = {
  id: ID,
  name: { type: "string", minLength: 1, maxLength: 120 },
  description: { type: "string", maxLength: 2000 },
  memberIds: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 64 },
};

/**
 * Tools for a named team store: `team_list`, `team_get`, `team_revisions`; `team_create`, `team_update` and
 * `team_delete` unless switched off with `false`, each asking for approval on every call; and `team_run`
 * when `run` is given, which also asks for approval and may return a waiting run for the host to resume
 * with `resumeNamedTeam`.
 */
export function namedTeamTools(options: NamedTeamToolsOptions): ToolDefinition[] {
  const store = ownField(options, "store"), scope = ownField(options, "scope");
  const catalog = ownField(options, "members");
  if (store === undefined || scope === undefined || !Array.isArray(catalog)) {
    throw new TypeError("namedTeamTools needs a store, a scope and a member catalog.");
  }
  const byId = new Map<string, SocietyCandidate>();
  for (const member of catalog as readonly SocietyCandidate[]) {
    const id = ownField(member, "id"), name = ownField(member, "name"), capabilities = ownField(member, "capabilities");
    if (typeof id !== "string" || !id.trim() || typeof name !== "string" || typeof capabilities !== "string" || byId.has(id)) {
      throw new TypeError("namedTeamTools: the member catalog needs unique ids with a name and capabilities.");
    }
    byId.set(id, { id, name, capabilities });
  }
  const create = switchOption(options, "create"), update = switchOption(options, "update"), remove = switchOption(options, "delete");
  const run = ownField(options, "run");
  if (run !== undefined && (typeof run !== "object" || run === null || Array.isArray(run))) throw new TypeError("namedTeamTools: run must be an object.");

  const roster = (input: unknown): SocietyCandidate[] => {
    const ids = field(input, "memberIds");
    if (!Array.isArray(ids)) throw new TypeError("memberIds must be an array.");
    return ids.map((id: unknown) => {
      const member = typeof id === "string" ? byId.get(id) : undefined;
      if (member === undefined) throw new TypeError(CATALOG_ERROR);
      return { ...member };
    });
  };
  const definition = (input: unknown, id: string) => {
    const description = field(input, "description");
    if (description !== undefined && typeof description !== "string") throw new TypeError("description must be a string.");
    return { id, name: text(input, "name"), ...(description !== undefined ? { description } : {}), members: roster(input) };
  };
  const writeAnnotations = (reason: string) => ({ destructive: true, risk: "high", approval: { mode: "always", reason } }) as const;
  const out = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value)) as JsonValue;

  const tools: ToolDefinition[] = [
    tool({
      name: "team_list",
      description: "List the named teams in this workspace, ordered by id, with their latest revision.",
      inputSchema: closed({ limit: { type: "integer", minimum: 1, maximum: 100 }, after: { type: "string" } }, []),
      annotations: READ_ONLY,
      execute: async (input: JsonObject): Promise<JsonValue> => {
        const limit = field(input, "limit"), after = field(input, "after");
        if (limit !== undefined && typeof limit !== "number") throw new TypeError("limit must be a number.");
        if (after !== undefined && typeof after !== "string") throw new TypeError("after must be a string.");
        return out({
          teams: await store.list(scope, { ...(limit !== undefined ? { limit } : {}), ...(after !== undefined ? { after } : {}) }),
        });
      },
    }) as unknown as ToolDefinition,
    tool({
      name: "team_get",
      description: "Read one named team: the latest revision, or a pinned revision.",
      inputSchema: closed({ id: ID, revision: REVISION }, ["id"]),
      annotations: READ_ONLY,
      execute: async (input: JsonObject): Promise<JsonValue> => {
        const record = await store.get(scope, text(input, "id"), optionalRevision(input));
        return out({ team: record ?? null });
      },
    }) as unknown as ToolDefinition,
    tool({
      name: "team_revisions",
      description: "List every revision of a named team, oldest first.",
      inputSchema: closed({ id: ID }, ["id"]),
      annotations: READ_ONLY,
      execute: async (input: JsonObject): Promise<JsonValue> => out({ revisions: await store.revisions(scope, text(input, "id")) }),
    }) as unknown as ToolDefinition,
  ];

  if (create) {
    tools.push(tool({
      name: "team_create",
      description: "Create a named team from members in the host catalog. A person approves each call.",
      inputSchema: closed(DEFINITION_PROPERTIES, ["id", "name", "memberIds"]),
      annotations: writeAnnotations("Creating a team changes the stored teams."),
      execute: async (input: JsonObject): Promise<JsonValue> => out({ team: await store.create(scope, definition(input, text(input, "id"))) }),
    }) as unknown as ToolDefinition);
  }
  if (update) {
    tools.push(tool({
      name: "team_update",
      description: "Replace a named team's definition as a new revision; expectedRevision must be the latest. A person approves each call.",
      inputSchema: closed({ ...DEFINITION_PROPERTIES, expectedRevision: REVISION }, ["id", "name", "memberIds", "expectedRevision"]),
      annotations: writeAnnotations("Updating a team changes the stored teams."),
      execute: async (input: JsonObject): Promise<JsonValue> => {
        const id = text(input, "id");
        return out({ team: await store.update(scope, id, definition(input, id), { expectedRevision: expectedRevision(input) }) });
      },
    }) as unknown as ToolDefinition);
  }
  if (remove) {
    tools.push(tool({
      name: "team_delete",
      description: "Delete a named team and all its revisions; expectedRevision must be the latest. A person approves each call.",
      inputSchema: closed({ id: ID, expectedRevision: REVISION }, ["id", "expectedRevision"]),
      annotations: writeAnnotations("Deleting a team removes all its revisions."),
      execute: async (input: JsonObject): Promise<JsonValue> => {
        await store.delete(scope, text(input, "id"), { expectedRevision: expectedRevision(input) });
        return { deleted: true };
      },
    }) as unknown as ToolDefinition);
  }
  if (run !== undefined) {
    tools.push(tool({
      name: "team_run",
      description: "Run a stored team on a task. A person approves each call. A result with status waiting needs a decision from the host.",
      inputSchema: closed({ id: ID, task: { type: "string", minLength: 1 }, revision: REVISION }, ["id", "task"]),
      annotations: { destructive: true, risk: "high", approval: { mode: "always" } },
      execute: async (input: JsonObject, context: ToolExecutionContext): Promise<JsonValue> => {
        const signal = ownField(context, "signal");
        const result = await runNamedTeam(text(input, "id"), text(input, "task"), {
          ...run,
          loadTeam: namedTeamLoader(store, scope, optionalRevision(input).revision),
          ...(signal !== undefined ? { signal } : {}), ...streamToEnclosingRun(context),
        });
        return out({
          status: result.status, teamRevision: result.teamRevision ?? null, runId: result.runId, output: result.output,
          ...(result.pendingApproval !== undefined ? { pendingApproval: result.pendingApproval } : {}),
        });
      },
    }) as unknown as ToolDefinition);
  }
  return tools;
}

import { currentModelStreamForward } from "./model-stream-forward.js";

/** When the calling run listens to nested model streams, hands a team run an `onModelStreamEvent` that forwards each member's events to it. */
function streamToEnclosingRun(toolContext: ToolExecutionContext): Pick<NamedTeamRunOptions, "onModelStreamEvent"> {
  const forward = currentModelStreamForward();
  if (forward === undefined) return {};
  return {
    onModelStreamEvent: (event, context) => {
      // The member's own namespace follows this tool call's segment: ["tool:<callId>", "member:<id>", ...].
      return forward(event, { segment: `tool:${toolContext.toolCallId ?? ""}`, turn: context.turn, model: context.model, ns: [...context.ns] });
    },
  };
}
