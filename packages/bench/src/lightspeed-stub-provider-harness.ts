import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type {
  JsonObject,
  Message,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelToolSchema,
  ToolCall,
} from "@omega/core";

/** Label written into every report: the session runs on a stub provider and makes no live model call. */
export const LIGHTSPEED_HARNESS_LABEL = "deterministic stub-provider session; no live model calls";
/** Number of user turns a run plays when no `turns` option is given. */
export const DEFAULT_LIGHTSPEED_TURNS = 10;
/** Provider wire formats each captured request is serialized into for the prefix comparison. */
export const LIGHTSPEED_WIRE_FORMATS = [
  "anthropic-messages",
  "openai-responses",
  "openai-chat-completions",
  "bedrock-converse",
] as const;
/** One of the provider wire formats in {@link LIGHTSPEED_WIRE_FORMATS}. */
export type LightspeedWireFormat = (typeof LIGHTSPEED_WIRE_FORMATS)[number];

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type WireBody = Record<string, Json>;

interface WireCapture {
  readonly body: WireBody;
  readonly bytes: number;
  readonly systemBytes: number;
  readonly toolsBytes: number;
  readonly system: string;
  readonly tools: string;
}

/** One model call the stub provider recorded, with its request serialized in every wire format. */
export interface LightspeedCallCapture {
  readonly turn: number;
  readonly sequence: number;
  readonly purpose: "primary" | "tool-follow-up";
  readonly wire: Readonly<Record<LightspeedWireFormat, WireCapture>>;
}

/** Model calls made during one user turn, by purpose. */
export interface LightspeedTurnReport {
  readonly turn: number;
  readonly modelCalls: number;
  readonly purposes: readonly string[];
  readonly sideCalls: number;
}

/** How much of the request prefix two consecutive model calls share in one wire format. */
export interface LightspeedPrefixPair {
  readonly fromSequence: number;
  readonly toSequence: number;
  readonly systemByteIdentical: boolean;
  readonly toolDefinitionsByteIdentical: boolean;
  readonly commonPrefixBytes: number;
  readonly requestBytes: number;
  readonly commonPrefixFraction: number;
}

/** Prefix stability of every captured request in one wire format. */
export interface LightspeedFormatReport {
  readonly format: LightspeedWireFormat;
  readonly requestCount: number;
  readonly systemBytesIdentical: boolean;
  readonly toolDefinitionsBytesIdentical: boolean;
  readonly consecutive: readonly LightspeedPrefixPair[];
}

/** Results of one run with memory off or on: calls per turn, captured requests and per-format prefix reports. */
export interface LightspeedArmReport {
  readonly memory: "off" | "on";
  readonly turns: readonly LightspeedTurnReport[];
  readonly totalModelCalls: number;
  readonly callsPerTurn: readonly number[];
  readonly calls: readonly LightspeedCallCapture[];
  readonly formats: readonly LightspeedFormatReport[];
}

/** The full harness report: both memory arms plus the run settings. It always records zero live model calls. */
export interface LightspeedHarnessReport {
  readonly schemaVersion: 1;
  readonly label: string;
  readonly turns: number;
  readonly generatedAt: string;
  readonly modelCalls: 0;
  readonly arms: readonly LightspeedArmReport[];
}

const TOOL_SCHEMAS: readonly ModelToolSchema[] = [
  {
    name: "lookup_context",
    description: "Look up the deterministic fixture context for the current turn.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
      additionalProperties: false,
    },
  },
];

const AGENT = {
  id: "lightspeed-fixture",
  name: "Lightspeed fixture",
  model: "stub-lightspeed",
  instructions: "Answer the user's request using the supplied context.",
};

const SYSTEM_PREFIX = "You are the Lightspeed measurement fixture. Keep the answer concise.";

function asText(message: Message): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .map((part) => ("text" in part ? part.text : JSON.stringify(part)))
    .join("");
}

function systemMessages(messages: readonly Message[]): readonly Message[] {
  return messages.filter((message) => message.role === "system" || message.role === "developer");
}

function systemText(messages: readonly Message[]): string {
  return systemMessages(messages).map(asText).join("\n");
}

function textContent(message: Message): Json {
  if (typeof message.content === "string") return message.content;
  return message.content.map((part) => {
    if (part.type === "text") return { type: "text", text: part.text };
    return { ...part } as Json;
  });
}

function toolSchema(tool: ModelToolSchema): Json {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
  };
}

function chatToolSchema(tool: ModelToolSchema): Json {
  return {
    type: "function",
    function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
  };
}

function responseToolSchema(tool: ModelToolSchema): Json {
  return {
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
  };
}

function anthropicContent(message: Message): Json {
  if (message.role === "tool") {
    return [
      {
        type: "tool_result",
        tool_use_id: message.toolCallId ?? message.name ?? "tool",
        content: asText(message),
      },
    ];
  }
  if (message.role === "assistant" && message.toolCalls?.length) {
    const blocks: Json[] = [];
    if (asText(message)) blocks.push({ type: "text", text: asText(message) });
    for (const call of message.toolCalls) {
      blocks.push({ type: "tool_use", id: call.id, name: call.name, input: call.arguments });
    }
    return blocks;
  }
  return textContent(message);
}

function chatMessage(message: Message): Json {
  if (message.role === "tool") {
    return {
      role: "tool",
      tool_call_id: message.toolCallId ?? message.name ?? "tool",
      content: asText(message),
    };
  }
  if (message.role === "assistant" && message.toolCalls?.length) {
    return {
      role: "assistant",
      content: asText(message) || null,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.arguments) },
      })),
    };
  }
  return {
    role: message.role,
    ...(message.name === undefined ? {} : { name: message.name }),
    content: textContent(message),
  };
}

function responseInput(message: Message): Json {
  if (message.role === "tool") {
    return {
      type: "function_call_output",
      call_id: message.toolCallId ?? message.name ?? "tool",
      output: asText(message),
    };
  }
  if (message.role === "assistant" && message.toolCalls?.length) {
    return message.toolCalls.map((call) => ({
      type: "function_call",
      call_id: call.id,
      name: call.name,
      arguments: JSON.stringify(call.arguments),
    }));
  }
  return { role: message.role, content: textContent(message) };
}

function bedrockContent(message: Message): Json {
  if (message.role === "tool") {
    return [
      {
        toolResult: {
          toolUseId: message.toolCallId ?? message.name ?? "tool",
          content: [{ text: asText(message) }],
        },
      },
    ];
  }
  if (message.role === "assistant" && message.toolCalls?.length) {
    const content: Json[] = [];
    if (asText(message)) content.push({ text: asText(message) });
    for (const call of message.toolCalls) {
      content.push({ toolUse: { toolUseId: call.id, name: call.name, input: call.arguments } });
    }
    return content;
  }
  return [{ text: asText(message) }];
}

/**
 * Build the request envelopes used by the four built-in adapters. Keeping these projections in one
 * deterministic fixture makes the report useful for cache analysis without credentials or network.
 * The field order follows the adapters' wire contracts; JSON.stringify therefore measures bytes as
 * sent, rather than a token estimate.
 */
export function serializeLightspeedRequest(
  format: LightspeedWireFormat,
  request: ModelRequest,
): WireBody {
  const system = systemText(request.messages);
  const messages = request.messages.filter(
    (message) => message.role !== "system" && message.role !== "developer",
  );
  const tools = request.tools;
  switch (format) {
    case "anthropic-messages":
      return {
        model: request.agent.model,
        max_tokens: request.maxOutputTokens ?? 1024,
        ...(system ? { system: [{ type: "text", text: system }] } : {}),
        messages: messages.map((message) => ({
          role: message.role === "tool" ? "user" : message.role,
          content: anthropicContent(message),
        })),
        ...(tools.length ? { tools: tools.map(toolSchema) } : {}),
      };
    case "openai-chat-completions":
      return {
        model: request.agent.model,
        messages: request.messages.map(chatMessage),
        ...(tools.length ? { tools: tools.map(chatToolSchema) } : {}),
      };
    case "openai-responses":
      return {
        model: request.agent.model,
        input: request.messages.map(responseInput).flat(),
        ...(tools.length ? { tools: tools.map(responseToolSchema) } : {}),
      };
    case "bedrock-converse":
      return {
        modelId: request.agent.model,
        ...(system ? { system: [{ text: system }] } : {}),
        messages: messages.map((message) => ({
          role: message.role === "tool" ? "user" : message.role,
          content: bedrockContent(message),
        })),
        ...(tools.length
          ? {
              toolConfig: {
                tools: tools.map((tool) => ({
                  toolSpec: {
                    name: tool.name,
                    description: tool.description,
                    inputSchema: { json: tool.inputSchema },
                  },
                })),
              },
            }
          : {}),
      };
  }
}

function jsonBytes(value: Json): number {
  return Buffer.byteLength(JSON.stringify(value));
}

function commonPrefixBytes(left: string, right: string): number {
  const max = Math.min(left.length, right.length);
  let index = 0;
  while (index < max && left.charCodeAt(index) === right.charCodeAt(index)) index += 1;
  return Buffer.byteLength(left.slice(0, index));
}

function captureRequest(
  request: ModelRequest,
  turn: number,
  sequence: number,
  purpose: LightspeedCallCapture["purpose"],
): LightspeedCallCapture {
  const wire = Object.fromEntries(
    LIGHTSPEED_WIRE_FORMATS.map((format) => {
      const body = serializeLightspeedRequest(format, request);
      const system =
        format === "openai-chat-completions" || format === "openai-responses"
          ? JSON.stringify(
              request.messages
                .filter((message) => message.role === "system" || message.role === "developer")
                .map(chatMessage),
            )
          : JSON.stringify(
              format === "bedrock-converse" ? (body.system ?? []) : (body.system ?? []),
            );
      const tools = JSON.stringify(body.tools ?? body.toolConfig ?? []);
      return [
        format,
        {
          body,
          bytes: jsonBytes(body),
          systemBytes: Buffer.byteLength(system),
          toolsBytes: Buffer.byteLength(tools),
          system,
          tools,
        },
      ];
    }),
  ) as Record<LightspeedWireFormat, WireCapture>;
  return { turn, sequence, purpose, wire };
}

/** Offline model provider that answers deterministically and records every request it receives. */
export class RecordingStubProvider implements ModelProvider {
  readonly id = "stub-lightspeed";
  readonly supports = ["text"] as const;
  readonly billing = "free" as const;
  readonly billingSource = "caller" as const;
  readonly calls: LightspeedCallCapture[] = [];
  private sequence = 0;

  constructor(private readonly turn: number) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const followUp = request.messages.at(-1)?.role === "tool";
    this.calls.push(
      captureRequest(request, this.turn, ++this.sequence, followUp ? "tool-follow-up" : "primary"),
    );
    if (!followUp) {
      const call: ToolCall = {
        id: `lookup-${this.turn}`,
        name: "lookup_context",
        arguments: { query: `turn-${this.turn}` },
      };
      return { content: "", toolCalls: [call] };
    }
    return { content: `Deterministic answer for turn ${this.turn}.` };
  }
}

function makeRequest(messages: Message[], memory: readonly string[]): ModelRequest {
  const system = `${SYSTEM_PREFIX}${memory.length ? `\nMemory context:\n${memory.join("\n")}` : ""}`;
  return {
    agent: AGENT,
    messages: [{ role: "system", content: system }, ...messages],
    tools: [...TOOL_SCHEMAS],
    modalities: ["text"],
    maxOutputTokens: 128,
  };
}

function executeTool(call: ToolCall): string {
  return `fixture context for ${String(call.arguments.query)}: prior context is deterministic.`;
}

function buildFormatReport(
  calls: readonly LightspeedCallCapture[],
  format: LightspeedWireFormat,
): LightspeedFormatReport {
  const values = calls.map((call) => call.wire[format]);
  const consecutive: LightspeedPrefixPair[] = [];
  for (let index = 1; index < values.length; index += 1) {
    const previous = values[index - 1]!;
    const current = values[index]!;
    const previousJson = JSON.stringify(previous.body);
    const currentJson = JSON.stringify(current.body);
    const prefix = commonPrefixBytes(previousJson, currentJson);
    consecutive.push({
      fromSequence: calls[index - 1]!.sequence,
      toSequence: calls[index]!.sequence,
      systemByteIdentical: previous.system === current.system,
      toolDefinitionsByteIdentical: previous.tools === current.tools,
      commonPrefixBytes: prefix,
      requestBytes: current.bytes,
      commonPrefixFraction: current.bytes === 0 ? 1 : prefix / current.bytes,
    });
  }
  return {
    format,
    requestCount: values.length,
    systemBytesIdentical: values.every((value) => value.system === values[0]?.system),
    toolDefinitionsBytesIdentical: values.every((value) => value.tools === values[0]?.tools),
    consecutive,
  };
}

async function runArm(memoryMode: "off" | "on", turns: number): Promise<LightspeedArmReport> {
  const providerCalls: LightspeedCallCapture[] = [];
  const turnReports: LightspeedTurnReport[] = [];
  const history: Message[] = [];
  const memory: string[] = [];
  for (let turn = 1; turn <= turns; turn += 1) {
    const provider = new RecordingStubProvider(turn);
    const user: Message = {
      role: "user",
      content: `User request ${turn}: summarize the fixture context.`,
    };
    const first = makeRequest([...history, user], memoryMode === "on" ? memory : []);
    const firstResponse = await provider.generate(first);
    const call = firstResponse.toolCalls?.[0];
    if (!call) throw new Error(`fixture turn ${turn} did not request its enabled tool`);
    const assistant: Message = {
      role: "assistant",
      content: firstResponse.content,
      toolCalls: firstResponse.toolCalls,
    };
    const tool: Message = { role: "tool", toolCallId: call.id, content: executeTool(call) };
    const second = makeRequest(
      [...history, user, assistant, tool],
      memoryMode === "on" ? memory : [],
    );
    const secondResponse = await provider.generate(second);
    history.push(user, assistant, tool, { role: "assistant", content: secondResponse.content });
    if (memoryMode === "on")
      memory.push(`- turn ${turn} was answered from deterministic fixture context`);
    providerCalls.push(...provider.calls);
    turnReports.push({
      turn,
      modelCalls: provider.calls.length,
      purposes: provider.calls.map((item) => item.purpose),
      sideCalls: 0,
    });
  }
  return {
    memory: memoryMode,
    turns: turnReports,
    totalModelCalls: providerCalls.length,
    callsPerTurn: turnReports.map((turn) => turn.modelCalls),
    calls: providerCalls,
    formats: LIGHTSPEED_WIRE_FORMATS.map((format) => buildFormatReport(providerCalls, format)),
  };
}

/** Runs the stub-provider session with memory off and on and returns the report. Makes no network call. */
export async function runLightspeedHarness(
  options: { readonly turns?: number } = {},
): Promise<LightspeedHarnessReport> {
  const turns = options.turns ?? DEFAULT_LIGHTSPEED_TURNS;
  if (!Number.isSafeInteger(turns) || turns < 1)
    throw new RangeError("turns must be a positive integer");
  return {
    schemaVersion: 1,
    label: LIGHTSPEED_HARNESS_LABEL,
    turns,
    generatedAt: new Date().toISOString(),
    modelCalls: 0,
    arms: [await runArm("off", turns), await runArm("on", turns)],
  };
}

/** Prints a short human-readable summary of a harness report to stdout. */
export function printLightspeedReport(report: LightspeedHarnessReport): void {
  console.log(`Lightspeed stub-provider harness: ${report.label}`);
  console.log(`turns: ${report.turns}; live model calls: ${report.modelCalls}`);
  for (const arm of report.arms) {
    console.log(
      `memory ${arm.memory}: ${arm.totalModelCalls} model calls (${arm.callsPerTurn.join(",")})`,
    );
    for (const format of arm.formats) {
      const identical = format.consecutive.filter(
        (pair) => pair.systemByteIdentical && pair.toolDefinitionsByteIdentical,
      ).length;
      const average =
        format.consecutive.length === 0
          ? 1
          : format.consecutive.reduce((sum, pair) => sum + pair.commonPrefixFraction, 0) /
            format.consecutive.length;
      console.log(
        `  ${format.format}: ${identical}/${format.consecutive.length} stable system+tools pairs; mean common-prefix fraction ${average.toFixed(3)}`,
      );
    }
  }
}

const USAGE = "Usage: omega-lightspeed-stub-provider [--turns 10] [--out report.json]";

function parseArgs(argv: readonly string[]): { readonly turns: number; readonly out?: string } {
  let turns = DEFAULT_LIGHTSPEED_TURNS;
  let out: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--turns") {
      turns = Number(argv[++index]);
    } else if (flag === "--out") {
      out = argv[++index];
    } else {
      throw new Error(`Unknown argument ${flag}. ${USAGE}`);
    }
  }
  if (!Number.isSafeInteger(turns) || turns < 1)
    throw new RangeError("--turns must be a positive integer");
  return { turns, ...(out === undefined ? {} : { out }) };
}

async function main(argv: readonly string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  let options: ReturnType<typeof parseArgs>;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  const report = await runLightspeedHarness(options);
  printLightspeedReport(report);
  if (options.out) {
    writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`wrote ${options.out}`);
  }
  return 0;
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await main(process.argv.slice(2));
}
