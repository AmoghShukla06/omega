import {
  createId,
  defineTool,
  type JsonObject,
  type ToolDefinition,
  withBuiltInToolIdentity,
} from "@omega/core";
import {
  type ElicitationContent,
  type ElicitationEnumOption,
  type ElicitationField,
  type ElicitationRequest,
  type ElicitationResult,
} from "./elicitation.js";
import { ownField } from "../own-fields.js";
import type { TuiQuestionRequest } from "./tui/types.js";

export const ASK_USER_PROTOCOL = "omega-ask-user/v1";

export interface AskUserOption {
  readonly label: string;
  readonly value?: string;
  readonly description?: string;
}

export interface AskUserRequest {
  readonly id: string;
  readonly question: string;
  readonly options: readonly AskUserOption[];
  readonly multiSelect: boolean;
  readonly allowFreeText: boolean;
}

export type AskUserResult =
  | { readonly ok: true; readonly answer?: string; readonly answers?: readonly string[] }
  | { readonly ok: false; readonly reason: "no_user_present" | "declined" | "canceled" };

export interface AskUserQuestionShape {
  readonly id: string;
  readonly question: string;
  readonly options: readonly AskUserOption[];
  readonly multiSelect: boolean;
  readonly allowFreeText: boolean;
}

export type AskUserSurface = (request: ElicitationRequest) => void;

export interface AskUserController {
  requestAskUser(request: AskUserRequest, signal?: AbortSignal): Promise<AskUserResult>;
  onAskUser(surface: AskUserSurface | undefined): void;
  resolveAskUser(id: string, result: ElicitationResult): void;
  pendingAskUsers(): readonly ElicitationRequest[];
}

interface PendingAskUser {
  readonly request: AskUserRequest;
  readonly form: ElicitationRequest;
  readonly resolve: (result: AskUserResult) => void;
}

const MAX_OPTIONS = 12;
const MAX_QUESTION_CHARS = 4_000;

function stringField(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value.trim() : fallback;
}

function parseOptions(value: unknown): AskUserOption[] {
  if (!Array.isArray(value)) return [];
  const options: AskUserOption[] = [];
  const values = new Set<string>();
  for (const item of value.slice(0, MAX_OPTIONS)) {
    if (typeof item === "string") {
      const label = stringField(item);
      if (label.length === 0 || values.has(label)) continue;
      values.add(label);
      options.push({ label, value: label });
      continue;
    }
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const label = stringField(ownField(item, "label"));
    if (label.length === 0) continue;
    const rawValue = stringField(ownField(item, "value"));
    const selected = rawValue.length > 0 ? rawValue : label;
    if (values.has(selected)) continue;
    values.add(selected);
    const description = stringField(ownField(item, "description"));
    options.push({
      label,
      value: selected,
      ...(description.length > 0 ? { description } : {}),
    });
  }
  return options;
}

function parseAskUserRequest(input: JsonObject): AskUserRequest {
  const question = stringField(ownField(input, "question"));
  if (question.length === 0) throw new Error("ask_user requires a non-empty question");
  const options = parseOptions(ownField(input, "options"));
  return {
    id: createId("question"),
    question: question.slice(0, MAX_QUESTION_CHARS),
    options,
    multiSelect: ownField(input, "multiSelect") === true && options.length > 0,
    allowFreeText: ownField(input, "allowFreeText") === true,
  };
}

function optionValue(option: AskUserOption): string {
  return option.value ?? option.label;
}

export function askUserForm(request: AskUserRequest): ElicitationRequest {
  const fields: ElicitationField[] = [];
  if (request.multiSelect && request.options.length > 0) {
    for (const [index, option] of request.options.entries()) {
      fields.push({
        name: `option_${index}`,
        kind: "boolean",
        title: option.label,
        ...(option.description !== undefined ? { description: option.description } : {}),
        required: false,
        default: false,
      });
    }
  } else if (request.options.length > 0) {
    const options: ElicitationEnumOption[] = request.options.map((option) => ({
      value: optionValue(option),
      label: option.label,
    }));
    fields.push({
      name: "answer",
      kind: "enum",
      title: "Choose one",
      required: true,
      options,
    });
  } else if (!request.allowFreeText) {
    fields.push({ name: "answer", kind: "string", title: "Answer", required: true });
  }
  if (request.allowFreeText) {
    fields.push({
      name: "free_text",
      kind: "string",
      title: request.options.length > 0 ? "Other answer" : "Answer",
      required: request.options.length === 0,
      description: "Optional free-text answer",
    });
  }
  return {
    id: request.id,
    serverName: "Omega",
    message: request.question,
    fields,
    source: "ask_user",
  };
}

export function askUserFormFromQuestion(request: TuiQuestionRequest): ElicitationRequest {
  return askUserForm({
    id: request.id,
    question: request.question,
    options: request.options,
    multiSelect: request.multiSelect,
    allowFreeText: request.allowFreeText,
  });
}

function resultFromForm(request: AskUserRequest, result: ElicitationResult): AskUserResult {
  if (result.action === "cancel") return { ok: false, reason: "canceled" };
  if (result.action === "decline") return { ok: false, reason: "declined" };
  const content: ElicitationContent = result.content ?? {};
  if (request.multiSelect) {
    const answers = request.options
      .filter((_, index) => content[`option_${index}`] === true)
      .map(optionValue);
    const freeText = content.free_text;
    if (typeof freeText === "string" && freeText.trim().length > 0) answers.push(freeText.trim());
    return { ok: true, answers };
  }
  const freeText = content.free_text;
  if (typeof freeText === "string" && freeText.trim().length > 0)
    return { ok: true, answer: freeText.trim() };
  const answer = content.answer;
  return { ok: true, ...(typeof answer === "string" ? { answer } : {}) };
}

export function tuiAskUserOf(controller: unknown): AskUserController | undefined {
  const candidate =
    typeof controller === "object" && controller !== null
      ? (controller as { askUser?: unknown }).askUser
      : undefined;
  const shape = candidate as Partial<AskUserController> | undefined;
  return shape !== undefined &&
    typeof shape.onAskUser === "function" &&
    typeof shape.resolveAskUser === "function"
    ? (candidate as AskUserController)
    : undefined;
}

export function createAskUserController(): AskUserController {
  const pending = new Map<string, PendingAskUser>();
  let surface: AskUserSurface | undefined;

  const settle = (entry: PendingAskUser, result: AskUserResult): void => {
    if (!pending.delete(entry.request.id)) return;
    entry.resolve(result);
  };

  return {
    async requestAskUser(request, signal) {
      if (surface === undefined) return { ok: false, reason: "no_user_present" };
      if (signal?.aborted === true) return { ok: false, reason: "canceled" };
      const form = askUserForm(request);
      const answered = new Promise<AskUserResult>((resolve) => {
        const entry = { request, form, resolve };
        pending.set(request.id, entry);
        surface?.(form);
        if (signal !== undefined) {
          signal.addEventListener("abort", () => settle(entry, { ok: false, reason: "canceled" }), {
            once: true,
          });
        }
      });
      return answered;
    },
    onAskUser(next) {
      surface = next;
      if (next !== undefined) for (const entry of pending.values()) next(entry.form);
    },
    resolveAskUser(id, result) {
      const entry = pending.get(id);
      if (entry !== undefined) settle(entry, resultFromForm(entry.request, result));
    },
    pendingAskUsers() {
      return [...pending.values()].map((entry) => entry.form);
    },
  };
}

export interface AskUserToolOptions {
  readonly requestAskUser?: (
    request: AskUserRequest,
    signal?: AbortSignal,
  ) => Promise<AskUserResult>;
}

export function createAskUserTool(options: AskUserToolOptions = {}): ToolDefinition {
  return defineTool({
    name: "ask_user",
    description:
      "Ask the user a focused question and wait for an answer. Use options for a single-choice question, multiSelect for checkboxes, and allowFreeText when a typed answer is useful. In headless runs this returns no_user_present instead of waiting.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "The question to show the user." },
        options: {
          type: "array",
          maxItems: MAX_OPTIONS,
          items: {
            anyOf: [
              { type: "string" },
              {
                type: "object",
                properties: {
                  label: { type: "string" },
                  value: { type: "string" },
                  description: { type: "string" },
                },
                required: ["label"],
                additionalProperties: false,
              },
            ],
          },
          description: "Choice labels, or objects with label/value/description.",
        },
        multiSelect: { type: "boolean", description: "Show checkboxes instead of one choice." },
        allowFreeText: { type: "boolean", description: "Include a field for a typed answer." },
      },
      required: ["question"],
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity("ask_user", {
      title: "Ask the user",
      readOnly: true,
      destructive: false,
      idempotent: false,
      openWorld: false,
      risk: "low",
      approval: { mode: "never", reason: "This tool only waits for the user's answer." },
      provenance: { kind: "local", source: "@omega/cli/chat/ask-user" },
    }),
    async execute(input, context) {
      const request = parseAskUserRequest(input);
      const result =
        options.requestAskUser === undefined
          ? { ok: false as const, reason: "no_user_present" as const }
          : await options.requestAskUser(request, context.signal);
      return {
        protocol: ASK_USER_PROTOCOL,
        question: request.question,
        ...result,
      } as JsonObject;
    },
  });
}
