import { ownJsonCopy } from "../own-fields.js";
import {
  ExplorationController,
  type JsonObject,
  type ToolDefinition,
  type ToolExecutionContext,
} from "@omega/core";

/** The tools whose primary purpose is discovering workspace context. */
export const CHAT_EXPLORATION_TOOL_NAMES = new Set([
  "file_read",
  "file_list",
  "file_search",
  "grep",
  "find_files",
]);

const RUN_CONTEXT_KEY = "explorationBudget";
const MIN_EXPLORATION_CALLS = 12;
const MAX_EXPLORATION_CALLS = 24;
const CALLS_PER_REQUEST_CHUNK = 180;
const MAX_TARGET_FILE_BONUS = 8;

export interface ChatExplorationBudgetClaim {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly notice?: string;
}

export interface ChatExplorationBudget {
  readonly limit: number;
  readonly requestLength: number;
  readonly targetFiles: readonly string[];
  readonly used: number;
  claim(toolName: string, input: JsonObject): ChatExplorationBudgetClaim;
  /** Another tool ran (an edit, a command): a read repeated after it can see new content, so it starts afresh. */
  noteChange(): void;
}

interface MutableChatExplorationBudget extends ChatExplorationBudget {
  controller: ExplorationController;
  used: number;
}

function targetFilesInRequest(request: string): string[] {
  // One pass over each whole path-like run: a pasted log full of `-` or `.` rules must not backtrack.
  const files = (request.match(/[\w./-]+/g) ?? []).flatMap(
    (run) => /^.*[\w.-]\.[A-Za-z0-9]{1,8}(?!\w)/.exec(run)?.[0] ?? [],
  );
  return [...new Set(files)].slice(0, 8);
}

/**
 * Keep a small task-aware budget without trying to infer the task's solution. Longer requests and
 * explicit file targets get more room; an unscoped small request starts at twelve discovery calls.
 */
export function estimateChatExplorationCalls(request: string): number {
  const normalized = request.trim();
  const targetBonus = Math.min(MAX_TARGET_FILE_BONUS, targetFilesInRequest(normalized).length * 2);
  const requestBonus = Math.min(8, Math.floor(normalized.length / CALLS_PER_REQUEST_CHUNK));
  return Math.min(
    MAX_EXPLORATION_CALLS,
    Math.max(MIN_EXPLORATION_CALLS, MIN_EXPLORATION_CALLS + requestBonus + targetBonus),
  );
}

/** The whole call, keys sorted: reading the next page (offset, limit) or another glob is a different operation. */
function operationKey(toolName: string, input: JsonObject): string {
  const { callId: _callId, ...arguments_ } = input;
  return `${toolName}:${JSON.stringify(ownJsonCopy(canonical(arguments_)))}`;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, entry]) => [key, canonical(entry)]),
  );
}

function operationLabel(toolName: string, input: JsonObject): string {
  const path = typeof input.path === "string" && input.path.trim().length > 0 ? input.path : ".";
  const query =
    typeof input.query === "string" && input.query.trim().length > 0 ? ` query=${input.query}` : "";
  return `${toolName} ${path}${query}`.slice(0, 240);
}

function budgetExhaustedNotice(budget: ChatExplorationBudget): string {
  const targets =
    budget.targetFiles.length === 0
      ? "no explicit file targets"
      : `targets: ${budget.targetFiles.join(", ")}`;
  return `Exploration budget exhausted (${budget.used}/${budget.limit} calls; ${targets}). Use the evidence already gathered or narrow the next task before exploring more files.`;
}

function repeatedRouteNotice(budget: ChatExplorationBudget, operation: string): string {
  return `Exploration route stopped after repeated unchanged reads: ${operation}. ${budget.used}/${budget.limit} task-aware calls used; choose a different path or query.`;
}

function budgetFromRunContext(runContext: object | undefined): ChatExplorationBudget | undefined {
  if (runContext === undefined || runContext === null || typeof runContext !== "object")
    return undefined;
  const candidate = (runContext as Record<string, unknown>)[RUN_CONTEXT_KEY];
  if (candidate === null || typeof candidate !== "object") return undefined;
  const budget = candidate as Partial<ChatExplorationBudget>;
  return typeof budget.claim === "function" &&
    typeof budget.noteChange === "function" &&
    typeof budget.limit === "number"
    ? (candidate as ChatExplorationBudget)
    : undefined;
}

export function createChatExplorationBudget(request: string): ChatExplorationBudget {
  const targetFiles = targetFilesInRequest(request);
  const budget: MutableChatExplorationBudget = {
    limit: estimateChatExplorationCalls(request),
    requestLength: request.length,
    targetFiles,
    used: 0,
    controller: new ExplorationController({ deadRouteThreshold: 3 }),
    noteChange() {
      budget.controller = new ExplorationController({ deadRouteThreshold: 3 });
    },
    claim(toolName, input) {
      const remainingBefore = Math.max(0, budget.limit - budget.used);
      if (remainingBefore === 0) {
        return { allowed: false, remaining: 0, notice: budgetExhaustedNotice(budget) };
      }

      const key = operationKey(toolName, input);
      budget.controller.observe({
        approachId: key,
        proven: false,
        errorDistance: 1,
        signals: [toolName, typeof input.path === "string" ? input.path : "."],
      });
      const decision = budget.controller.decide(key);
      if (decision.kind === "explore" || decision.kind === "abandon") {
        return {
          allowed: false,
          remaining: remainingBefore,
          notice: repeatedRouteNotice(budget, operationLabel(toolName, input)),
        };
      }

      budget.used += 1;
      return { allowed: true, remaining: budget.limit - budget.used };
    },
  };
  return budget;
}

/**
 * Attach the task budget to the file-discovery tools. Every other tool only tells the budget it ran, so a file
 * re-read after an edit is not mistaken for an unchanged route.
 */
export function withChatExplorationBudget(tools: readonly ToolDefinition[]): ToolDefinition[] {
  return tools.map((tool) => {
    if (!CHAT_EXPLORATION_TOOL_NAMES.has(tool.name)) {
      if (typeof tool.execute !== "function") return tool;
      return {
        ...tool,
        async execute(input: JsonObject, context: ToolExecutionContext) {
          try {
            return await tool.execute(input, context);
          } finally {
            budgetFromRunContext(context.runContext)?.noteChange();
          }
        },
      };
    }
    return {
      ...tool,
      async execute(input: JsonObject, context: ToolExecutionContext) {
        const budget = budgetFromRunContext(context.runContext);
        if (budget !== undefined) {
          const claim = budget.claim(tool.name, input);
          if (!claim.allowed)
            throw new Error(claim.notice ?? "Exploration call refused by the task-aware budget.");
        }
        return tool.execute(input, context);
      },
    };
  });
}
