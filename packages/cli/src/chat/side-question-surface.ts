/**
 * `/btw <question>` — ask a quick side question about the current conversation.
 *
 * The answer comes from one isolated model turn: it sees a COPY of the conversation so far plus the
 * question, it may call only read-only tools, and nothing it says is written back. The question and
 * the answer are not added to the chat history, not saved to the session transcript, not stored as
 * conversation memory, and so never sent with a later turn. The instruction feature that `/btw` used
 * to alias stays under its own name, `/side <note>`.
 */
import type {
  AgentSpec,
  Message,
  ModelUsage,
  OmegaRuntimeRunOptions,
  RunInput,
  RunOutput,
  ToolDefinition,
} from "@omega/core";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { ownField } from "../own-fields.js";
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";
import type { ChatCommandIo } from "./types.js";
import { contentToText, writeOut } from "./utils.js";

export const SIDE_QUESTION_PROTOCOL = "omega-chat-side-question/v0";

/** The label every side answer carries, so it is never mistaken for a reply in the conversation. */
export const SIDE_ANSWER_MARK = "↳ side answer (not added to the conversation)";

/** Where the instruction feature lives now that `/btw` asks a question. */
export const SIDE_NOTE_POINTER =
  "To add an instruction carried into future turns, use /side <note>";

/** Added to the agent's instructions for the side turn only. */
export const SIDE_QUESTION_INSTRUCTIONS = [
  "The user is asking a quick side question about this conversation.",
  "Answer it briefly from the conversation so far. You may use read-only tools to look something up.",
  "Do not change files, run commands that change anything, or continue the main task.",
  "This exchange is not added to the conversation.",
].join("\n");

export interface SideQuestionRequest {
  readonly question: string;
  /** A copy of the conversation so far; the side turn never writes to the live history. */
  readonly history: readonly Message[];
  /** The only tools the side turn may call. */
  readonly readOnlyTools: readonly string[];
}

export interface SideQuestionAnswer {
  readonly text: string;
  /** What the side turn spent; the chat adds it to the session's cost and budgets. */
  readonly usage?: ModelUsage;
}

export interface SideQuestionSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getHistory: () => readonly Message[];
  readonly getTools: () => readonly ToolDefinition[];
  readonly mcpToolNames: ReadonlySet<string>;
  readonly runSideQuestion: (request: SideQuestionRequest) => Promise<SideQuestionAnswer>;
}

/**
 * The tools a side question may call: those that declare `readOnly: true` on their own annotations
 * and are not destructive. MCP tools are left out because their annotations are the server's claim,
 * which the approval gate does not trust either.
 */
export function sideQuestionReadOnlyToolNames(
  tools: readonly ToolDefinition[],
  mcpToolNames: ReadonlySet<string>,
): string[] {
  const names: string[] = [];
  for (const tool of tools) {
    const annotations: unknown = ownField(tool, "annotations");
    if (annotations === null || typeof annotations !== "object") continue;
    if (ownField(annotations, "readOnly") !== true || ownField(annotations, "destructive") === true)
      continue;
    if (mcpToolNames.has(tool.name)) continue;
    if (!names.includes(tool.name)) names.push(tool.name);
  }
  return names;
}

/**
 * The agent spec for the side turn: the chat agent with the side instructions added, only the given
 * read-only tools, no handoffs, and memory that may be read but never written.
 */
export function sideQuestionAgentSpec(
  agent: AgentSpec,
  readOnlyTools: readonly string[],
): AgentSpec {
  const { toolAccess: _toolAccess, ...rest } = agent;
  const instructions =
    agent.instructions !== undefined && agent.instructions.length > 0
      ? `${agent.instructions}\n\n${SIDE_QUESTION_INSTRUCTIONS}`
      : SIDE_QUESTION_INSTRUCTIONS;
  return {
    ...rest,
    instructions,
    tools: [...readOnlyTools],
    handoffs: [],
    ...(agent.memory !== undefined
      ? {
          memory: {
            ...agent.memory,
            writeUserMessages: false,
            writeAssistantMessages: false,
            proceduralLearning: false,
          },
        }
      : {}),
  };
}

/** Run options that keep the side turn from storing anything learned from it. */
export const SIDE_QUESTION_RUN_OPTIONS: Pick<
  OmegaRuntimeRunOptions,
  | "strictToolAllowlist"
  | "skipAdversarialVerify"
  | "suppressEmbodimentEpisodeWrites"
  | "suppressAdaptiveToolObservations"
> = {
  strictToolAllowlist: true,
  skipAdversarialVerify: true,
  suppressEmbodimentEpisodeWrites: true,
  suppressAdaptiveToolObservations: true,
};

/** The runtime call behind `/btw`, shared by the chat composition and its tests. */
export async function runSideQuestionTurn(input: {
  readonly runtime: {
    run(agent: AgentSpec, input: RunInput, options?: OmegaRuntimeRunOptions): Promise<RunOutput>;
  };
  readonly agent: AgentSpec;
  readonly request: SideQuestionRequest;
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly userId?: string;
  readonly signal?: AbortSignal;
}): Promise<SideQuestionAnswer> {
  const run = await input.runtime.run(
    sideQuestionAgentSpec(input.agent, input.request.readOnlyTools),
    {
      input: input.request.question,
      sessionId: input.sessionId,
      workspaceId: input.workspaceId,
      ...(ownField(input, "userId") !== undefined ? { userId: ownField(input, "userId")! } : {}),
      ...(input.request.history.length > 0 ? { history: [...input.request.history] } : {}),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    },
    SIDE_QUESTION_RUN_OPTIONS,
  );
  return {
    text: contentToText(run.content),
    ...(run.usage !== undefined ? { usage: run.usage } : {}),
  };
}

export function createSideQuestionSlashCommand<Ctx>(
  input: SideQuestionSlashCommandInput,
): ChatSlashCommand<Ctx> {
  return {
    name: "/btw",
    summary:
      "ask a quick side question; the answer is not added to the conversation — /btw <question>",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => slashToken(line) === "/btw",
    run: async (line) => {
      const parsed = parseSideQuestionArgs(line, input.json);
      if (parsed.question.length === 0) {
        writeOut(input.io, formatMissingQuestion(parsed));
        return;
      }
      const history = input.getHistory().map(copyMessage);
      const readOnlyTools = sideQuestionReadOnlyToolNames(input.getTools(), input.mcpToolNames);
      let answer: SideQuestionAnswer;
      try {
        answer = await input.runSideQuestion({ question: parsed.question, history, readOnlyTools });
      } catch (error) {
        const detail = (error instanceof Error ? error.message : String(error)).slice(0, 200);
        writeOut(input.io, formatSideQuestionFailure(parsed, detail));
        return;
      }
      writeOut(input.io, formatSideAnswer(parsed, answer.text, readOnlyTools));
    },
  };
}

/** A deep copy where the message allows one, so nothing the side turn does can reach the live history. */
function copyMessage(message: Message): Message {
  try {
    return structuredClone(message);
  } catch {
    return { ...message };
  }
}

interface ParsedSideQuestionArgs {
  readonly input: string;
  readonly json: boolean;
  readonly question: string;
}

function parseSideQuestionArgs(line: string, globalJson: boolean): ParsedSideQuestionArgs {
  const input = line.trim();
  const words = input.split(/\s+/).slice(1);
  let start = 0;
  let end = words.length;
  let json = false;
  while (start < end && words[start] === "--json") {
    json = true;
    start += 1;
  }
  while (end > start && words[end - 1] === "--json") {
    json = true;
    end -= 1;
  }
  return { input, json: globalJson || json, question: words.slice(start, end).join(" ") };
}

function formatMissingQuestion(parsed: ParsedSideQuestionArgs): string {
  if (parsed.json) {
    return `${JSON.stringify({
      commandError: {
        protocol: "omega-chat-command-error/v0",
        input: parsed.input,
        token: "/btw",
        reason: "missing-arguments",
        detail: "missing question",
        valid: ["/btw <question>", "--json"],
        examples: ["/btw what does the second step do?"],
        hint: SIDE_NOTE_POINTER,
        next: { sideNote: "/side <note>", help: "/help btw" },
      },
    })}\n`;
  }
  return [
    "",
    "  Usage: /btw <question> — ask a quick side question; the answer is not added to the conversation.",
    `  ${SIDE_NOTE_POINTER}.`,
    "",
  ].join("\n");
}

function formatSideAnswer(
  parsed: ParsedSideQuestionArgs,
  text: string,
  readOnlyTools: readonly string[],
): string {
  const answer = sanitizeExternalTerminalText(text).trim();
  if (parsed.json) {
    return `${JSON.stringify({
      sideAnswer: {
        protocol: SIDE_QUESTION_PROTOCOL,
        mark: SIDE_ANSWER_MARK,
        question: parsed.question,
        answer,
        readOnlyTools,
        addedToHistory: false,
      },
    })}\n`;
  }
  const body = answer.length > 0 ? answer : "(the side answer was empty)";
  return `\n  ${SIDE_ANSWER_MARK}\n${body
    .split("\n")
    .map((row) => `  ${row}`)
    .join("\n")}\n\n`;
}

function formatSideQuestionFailure(parsed: ParsedSideQuestionArgs, detail: string): string {
  const reason = sanitizeExternalTerminalText(detail);
  if (parsed.json) {
    return `${JSON.stringify({
      sideAnswer: {
        protocol: SIDE_QUESTION_PROTOCOL,
        ok: false,
        question: parsed.question,
        reason,
        addedToHistory: false,
      },
    })}\n`;
  }
  return `\n  Side question failed: ${reason}\n  Nothing was added to the conversation.\n`;
}
