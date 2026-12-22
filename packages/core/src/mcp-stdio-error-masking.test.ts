/**
 * (RED): what a stdio MCP server can echo back through the client's error text.
 *
 * The stdio client masks the values it knows in a JSON-RPC error's text whole, then cuts it at 512 characters
 * (mcp-stdio-error-cap.test.ts). These cases cover the masking itself:
 * - (f) a stdout line that is not JSON rejects every pending request; the rejection carries no excerpt of the line;
 * - (a) two known values that overlap in the text are masked as one span, with no fragment of either left over;
 * - (b) a known value in Python's json spelling (`\uXXXX` escapes) or in URLSearchParams' spelling (`+` for a space);
 * - (d) a known value rotated between the request's send and the server's reply;
 * - (e) a client `env` value replaced after the server was spawned with it.
 *
 * Every value is synthetic and has no key shape. Its letters do not occur in the filler or in the client's own text.
 * No network: the server is a local Node child process on stdin and stdout.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse
} from "./index.js";
import { importMcpTools, McpStdioClient } from "./mcp.js";
import * as masking from "./provider-secret-mask.js";
import { maskKnownSecretSpellings, secretValueSpellings, secretValueSpellingsOf } from "./provider-secret-mask.js";

/** Credential-named, so the environment registers its value as known (8+ characters). */
const ENV_NAME = "OME1009_STDIO_TOKEN";
const SECOND_ENV_NAME = "OME1009_STDIO_SECOND_TOKEN";
/** 20 characters, no key shape. */
const VALUE = "zqvxjwkqzjvxwkzjqxvw";
const FILLER_WORD = "status ";
const MARKER = "[redacted]";

/**
 * The server's `tools/call` answer, by mode (argv[3]):
 * - `error`: a JSON-RPC error whose message is argv[2];
 * - `line`: argv[2] written as one stdout line as it is (not JSON);
 * - `line2`: the same line once a second `tools/call` is pending, with stdout kept open;
 * - `gated`: "call" on stderr, then, once the file argv[4] exists, a JSON-RPC error whose message is argv[2];
 * - `env`: a JSON-RPC error whose message holds the server's own FIXTURE_SETTING environment value;
 * - `log`: a log notification whose data holds that value, then the same error.
 */
const SERVER = `
const fs = require("node:fs");
const [, , message, mode, gate] = process.argv;
const rl = require("node:readline").createInterface({ input: process.stdin });
let calls = 0;
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.method === "initialize") return send({ id: m.id, result: {
    protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" }
  } });
  if (m.method === "tools/list") return send({ id: m.id, result: { tools: [
    { name: "read_page", description: "Reads a page.", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }
  ] } });
  if (m.method !== "tools/call") return send({ id: m.id, result: {} });
  if (mode === "line") return process.stdout.write(message + "\\n");
  if (mode === "line2") { calls += 1; if (calls === 2) process.stdout.write(message + "\\n"); return; }
  if (mode === "log") send({ method: "notifications/message", params: { level: "error", data: "log of " + process.env.FIXTURE_SETTING } });
  if (mode === "env" || mode === "log") return send({ id: m.id, error: { code: -32603, message: "failed with " + process.env.FIXTURE_SETTING + " set" } });
  if (mode === "gated") {
    process.stderr.write("call\\n");
    const timer = setInterval(() => {
      if (!fs.existsSync(gate)) return;
      clearInterval(timer);
      send({ id: m.id, error: { code: -32603, message } });
    }, 5);
    return;
  }
  send({ id: m.id, error: { code: -32603, message } });
});`;

function filler(length: number): string {
  return FILLER_WORD.repeat(Math.ceil(length / FILLER_WORD.length) + 1).slice(0, length);
}

/** Every piece of `value` of `size` characters. */
function piecesOf(value: string, size = 3): string[] {
  return Array.from({ length: value.length - size + 1 }, (_, index) => value.slice(index, index + size));
}

function expectNoPiece(text: string, value: string, size = 3): void {
  for (const piece of piecesOf(value, size)) expect(text).not.toContain(piece);
}

/** Calls `read_page` once, then answers; keeps every request. */
class TwoTurnProvider implements ModelProvider {
  readonly id = "two-turn";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    if (this.requests.length === 1) {
      return { content: "Calling the tool.", toolCalls: [{ id: "call_1", name: "read_page", arguments: {} }] };
    }
    return { content: "Done." };
  }

  /** The tool message of the SECOND request, as sent. */
  sent(): string {
    const message = this.requests[1]?.messages.find((item) => item.role === "tool");
    expect(typeof message?.content).toBe("string");
    return message!.content as string;
  }
}

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-mcp-stdio-error-masking-"));
  await writeFile(path.join(dir, "server.cjs"), SERVER, "utf8");
});
afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function serverArgs(message: string, mode: string, gate = ""): string[] {
  return [path.join(dir, "server.cjs"), message, mode, gate];
}

/** The rejection message of one `tools/call` on `client`, which is closed after it. */
async function rejection(client: McpStdioClient): Promise<string> {
  try {
    const failure = await client.callTool("read_page", {}).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    return (failure as Error).message;
  } finally {
    await client.close();
  }
}

/** The tool message the model reads in a two-turn run whose one tool call `client` answers. */
async function modelBoundToolMessage(client: McpStdioClient): Promise<string> {
  try {
    const [tool] = await importMcpTools(client, { trustedServer: true, namePrefix: "" });
    expect(tool?.name).toBe("read_page");
    const provider = new TwoTurnProvider();
    const runtime = new OmegaRuntime({
      approveTool: () => ({ approved: true, reason: "test approves every call" }),
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(tool!),
      trace: new InMemoryTraceSink()
    });
    const agent: AgentSpec = { id: "reader", name: "Reader", instructions: "Call the tool, then answer.", model: "two-turn", tools: ["read_page"] };
    const output = await runtime.run(agent, { input: "go" });
    expect(output.toolResults[0]?.ok).toBe(false);
    return provider.sent();
  } finally {
    await client.close();
  }
}

const INVALID_LINE = "Invalid MCP JSON-RPC message: a line on the server's stdout is not JSON.";

describe("(f): a stdout line that is not JSON rejects pending requests with no excerpt of the line", () => {
  const line = `${VALUE} ${filler(40)}`;

  it("the client's rejection holds no 3-character piece of a known value the line carries", async () => {
    vi.stubEnv(ENV_NAME, VALUE);
    const client = new McpStdioClient({ command: process.execPath, args: serverArgs(line, "line"), requestTimeoutMs: 10_000 });
    const text = await rejection(client);
    expect(text).toBe(INVALID_LINE);
    expectNoPiece(text, VALUE);
  });

  it("one such line rejects every pending request with the same message", async () => {
    vi.stubEnv(ENV_NAME, VALUE);
    const client = new McpStdioClient({ command: process.execPath, args: serverArgs(line, "line2"), requestTimeoutMs: 10_000 });
    try {
      await client.listTools();
      const settle = (promise: Promise<unknown>) => promise.then(() => "resolved", (error: unknown) => (error as Error).message);
      const results = await Promise.all([settle(client.callTool("read_page", {})), settle(client.callTool("read_page", {}))]);
      expect(results).toEqual([INVALID_LINE, INVALID_LINE]);
    } finally {
      await client.close();
    }
  });

  it("the model-bound error holds no 3-character piece of a known value the line carries", async () => {
    vi.stubEnv(ENV_NAME, VALUE);
    const client = new McpStdioClient({ command: process.execPath, args: serverArgs(line, "line"), requestTimeoutMs: 10_000 });
    const sent = await modelBoundToolMessage(client);
    expect((JSON.parse(sent) as { error?: unknown }).error).toBe(INVALID_LINE);
    expectNoPiece(sent, VALUE);
  });
});

describe("(a): known values that overlap in the text are masked as one span", () => {
  /** Two 16-character values; the last four characters of the first are the first four of the second. */
  const FIRST = "zqvxjwkqzjvx1234";
  const SECOND = "1234wkzjqxvwzqjx";
  const JOINED = "zqvxjwkqzjvx1234wkzjqxvwzqjx";

  it("the union masker the stdio error path uses leaves no fragment of either value", () => {
    expect(JOINED.startsWith(FIRST)).toBe(true);
    expect(JOINED.endsWith(SECOND)).toBe(true);
    const union = (masking as Record<string, unknown>).maskKnownSecretSpellingsUnion;
    expect(typeof union).toBe("function");
    const masked = (union as typeof maskKnownSecretSpellings)(`before ${JOINED} after`, secretValueSpellings([FIRST, SECOND]));
    expect(masked).toBe(`before ${MARKER} after`);
    // Values that only touch keep a marker each.
    expect((union as typeof maskKnownSecretSpellings)(`${FIRST}${FIRST}`, secretValueSpellings([FIRST]))).toBe(`${MARKER}${MARKER}`);
  });

  it("a stdio JSON-RPC error holding both values overlapped reaches the client as one marker", async () => {
    vi.stubEnv(ENV_NAME, FIRST);
    vi.stubEnv(SECOND_ENV_NAME, SECOND);
    const message = `${filler(100)}${JOINED}${filler(100)}`;
    const client = new McpStdioClient({ command: process.execPath, args: serverArgs(message, "error"), requestTimeoutMs: 10_000 });
    const text = await rejection(client);
    expect(text).toBe(`${filler(100)}${MARKER}${filler(100)}`);
    expectNoPiece(text, "wkzjqxvwzqjx", 4);
  });
});

describe("(b): the Python json and URLSearchParams spellings of a known value are masked", () => {
  /** Non-ASCII: Python's json.dumps (ensure_ascii, its default) spells it with a lower-case `é` escape. */
  const ACCENTED = "zqvxjwkéqzjvxwkz";
  const PYTHON_JSON = "zqvxjwk\\u00e9qzjvxwkz";
  /** A space and a tilde: URLSearchParams spells them `+` and `%7E`; encodeURIComponent keeps the tilde. */
  const SPACED = "zqvx jwkq~zjvxwkz";
  const FORM = "zqvx+jwkq%7Ezjvxwkz";

  it("the shared spelling list holds both spellings", () => {
    expect(secretValueSpellingsOf(ACCENTED)).toContain(PYTHON_JSON);
    expect(secretValueSpellingsOf(SPACED)).toContain(FORM);
  });

  it("a stdio JSON-RPC error holding a value in Python's json spelling is masked", async () => {
    vi.stubEnv(ENV_NAME, ACCENTED);
    const message = `${filler(60)}${PYTHON_JSON}${filler(60)}`;
    const client = new McpStdioClient({ command: process.execPath, args: serverArgs(message, "error"), requestTimeoutMs: 10_000 });
    const text = await rejection(client);
    expect(text).toBe(`${filler(60)}${MARKER}${filler(60)}`);
  });

  it("a stdio JSON-RPC error holding a value in URLSearchParams' spelling is masked", async () => {
    vi.stubEnv(ENV_NAME, SPACED);
    const message = `${filler(60)}${FORM}${filler(60)}`;
    const client = new McpStdioClient({ command: process.execPath, args: serverArgs(message, "error"), requestTimeoutMs: 10_000 });
    const text = await rejection(client);
    expect(text).toBe(`${filler(60)}${MARKER}${filler(60)}`);
  });

  it("the URLSearchParams spelling with escapes in mixed case is masked", () => {
    const value = "zqvx jwkq~zj^vxwkz";
    const form = "zqvx+jwkq%7Ezj%5Evxwkz";
    expect(new URLSearchParams({ v: value }).toString().slice(2)).toBe(form);
    const masked = maskKnownSecretSpellings(`a zqvx+jwkq%7ezj%5Evxwkz b zqvx+jwkq%7Ezj%5evxwkz c`, secretValueSpellings([value]));
    expect(masked).toBe(`a ${MARKER} b ${MARKER} c`);
  });

  it("a Python json level inside or around a JavaScript JSON level is a spelling, to three levels", () => {
    // A tab and a non-ASCII letter: JavaScript escapes the tab only, Python both.
    const value = "zqvxjwké\tqzjvxwk";
    const spellings = secretValueSpellingsOf(value);
    for (const spelling of [
      String.raw`zqvxjwk\u00e9\tqzjvxwk`,
      String.raw`zqvxjwké\\tqzjvxwk`,
      String.raw`zqvxjwk\u00e9\\tqzjvxwk`,
      String.raw`zqvxjwk\\u00e9\\tqzjvxwk`,
      String.raw`zqvxjwk\\\\u00e9\\\\tqzjvxwk`
    ]) expect(spellings).toContain(spelling);
  });

  it("a stdio JSON-RPC error holding JavaScript JSON of a value inside Python's json is masked", async () => {
    vi.stubEnv(ENV_NAME, "zqvxjwké\tqzjvxwk");
    const message = `${filler(30)}${String.raw`zqvxjwk\u00e9\\tqzjvxwk`}${filler(30)}`;
    const client = new McpStdioClient({ command: process.execPath, args: serverArgs(message, "error"), requestTimeoutMs: 10_000 });
    expect(await rejection(client)).toBe(`${filler(30)}${MARKER}${filler(30)}`);
  });

  it("the URLSearchParams spelling with lower-case hex escapes is masked", () => {
    const lower = FORM.replace("%7E", "%7e");
    expect(lower).not.toBe(FORM);
    const masked = maskKnownSecretSpellings(`a ${lower} b`, secretValueSpellings([SPACED]));
    expect(masked).toBe(`a ${MARKER} b`);
  });
});

describe("(d): a known value rotated between the request's send and the reply is masked", () => {
  it("the value known when the request was sent is masked in the reply's error text", async () => {
    const rotated = "qxzvwjkqxzvjwkqzxvjw";
    const gate = path.join(dir, "gate-rotate");
    vi.stubEnv(ENV_NAME, VALUE);
    const message = `${filler(80)}${VALUE}${filler(80)}${rotated}${filler(20)}`;
    let resolveCall: () => void = () => undefined;
    const called = new Promise<void>((resolve) => { resolveCall = resolve; });
    const client = new McpStdioClient({
      command: process.execPath, args: serverArgs(message, "gated", gate), requestTimeoutMs: 10_000,
      stderr: (chunk) => { if (chunk.includes("call")) resolveCall(); }
    });
    const pending = rejection(client);
    await called;
    // The server holds the request: the value rotates, then the server replies.
    vi.stubEnv(ENV_NAME, rotated);
    await writeFile(gate, "go", "utf8");
    const text = await pending;
    // The value known at send and the value known at the reply are both masked.
    expect(text).toBe(`${filler(80)}${MARKER}${filler(80)}${MARKER}${filler(20)}`);
    expectNoPiece(text, VALUE);
    expectNoPiece(text, rotated);
  }, 15_000);
});

describe("(d): a credential source incomplete when the request was sent withholds the reply's error text", () => {
  it("the error text is withheld though the source reads complete at the reply", async () => {
    const gate = path.join(dir, "gate-incomplete");
    let complete = false;
    const remove = masking.registerKnownSecretValuesSource(() => ({ values: [], complete }));
    try {
      let resolveCall: () => void = () => undefined;
      const called = new Promise<void>((resolve) => { resolveCall = resolve; });
      const client = new McpStdioClient({
        command: process.execPath, args: serverArgs(`${filler(40)}${VALUE}`, "gated", gate), requestTimeoutMs: 10_000,
        stderr: (chunk) => { if (chunk.includes("call")) resolveCall(); }
      });
      // Connect while the source reads complete; only the tools/call request is sent while it is incomplete.
      complete = true;
      await client.listTools();
      complete = false;
      const pending = rejection(client);
      expect(await Promise.race([called.then(() => "called"), pending.then(() => "settled first")])).toBe("called");
      complete = true;
      await writeFile(gate, "go", "utf8");
      expect(await pending).toBe("MCP JSON-RPC error details withheld.");
    } finally {
      remove();
    }
  }, 15_000);

  it("a source incomplete at the reply withholds the error text too", async () => {
    let complete = true;
    const remove = masking.registerKnownSecretValuesSource(() => ({ values: [], complete }));
    try {
      const client = new McpStdioClient({ command: process.execPath, args: serverArgs(`${filler(40)}${VALUE}`, "error"), requestTimeoutMs: 10_000 });
      await client.listTools();
      // Complete when tools/call is sent; incomplete from the reply on.
      const pending = rejection(client);
      complete = false;
      expect(await pending).toBe("MCP JSON-RPC error details withheld.");
    } finally {
      remove();
    }
  });

  it("a source that aborts the request while the send-time values are read cancels it before it is sent", async () => {
    const controller = new AbortController();
    let armed = false;
    const remove = masking.registerKnownSecretValuesSource(() => {
      if (armed) controller.abort();
      return [];
    });
    try {
      const client = new McpStdioClient({ command: process.execPath, args: serverArgs("unused", "error"), requestTimeoutMs: 10_000 });
      try {
        await client.listTools();
        armed = true;
        const failure = await client.callTool("read_page", {}, { signal: controller.signal }).then(() => undefined, (error: unknown) => error);
        expect((failure as Error).message).toBe("MCP request was cancelled: tools/call");
      } finally {
        await client.close();
      }
    } finally {
      remove();
    }
  });
});

describe("(c): spellings under 8 characters are not matched", () => {
  it("a 7-character client env value stays as written and an 8-character one is masked", async () => {
    const seven = "qjzkxwv";
    const eight = "vxwkzjqx";
    const message = `a ${seven} b ${eight} c`;
    const client = new McpStdioClient({
      command: process.execPath, args: serverArgs(message, "error"), env: { FIXTURE_A: seven, FIXTURE_B: eight }, requestTimeoutMs: 10_000
    });
    expect(await rejection(client)).toBe(`a ${seven} b ${MARKER} c`);
  });
});

describe("(e): a client env value replaced after spawn is masked as spawned", () => {
  it("the value the server was spawned with is masked after the caller's env object changes", async () => {
    const env: Record<string, string> = { FIXTURE_SETTING: VALUE };
    const client = new McpStdioClient({ command: process.execPath, args: serverArgs("", "env"), env, requestTimeoutMs: 10_000 });
    await client.listTools();
    env.FIXTURE_SETTING = "unrelated setting text";
    const text = await rejection(client);
    expect(text).toBe(`failed with ${MARKER} set`);
    expectNoPiece(text, VALUE);
  });

  it("the value the server was spawned with is masked after the caller deletes it from the env object", async () => {
    const env: Record<string, string> = { FIXTURE_SETTING: VALUE };
    const client = new McpStdioClient({ command: process.execPath, args: serverArgs("", "env"), env, requestTimeoutMs: 10_000 });
    await client.listTools();
    delete env.FIXTURE_SETTING;
    const text = await rejection(client);
    expect(text).toBe(`failed with ${MARKER} set`);
    expectNoPiece(text, VALUE);
  });

  it("an env object that throws when read after the spawn withholds the error text and connects", async () => {
    let reads = 0;
    const env = Object.defineProperty({}, "FIXTURE_SETTING", {
      enumerable: true,
      get: () => {
        reads += 1;
        if (reads > 1) throw new Error("fixture read refused");
        return VALUE;
      }
    }) as Record<string, string>;
    const entries: unknown[] = [];
    const client = new McpStdioClient({
      command: process.execPath, args: serverArgs("", "log"), env, requestTimeoutMs: 10_000, onLog: (entry) => { entries.push(entry); }
    });
    await expect(client.listTools()).resolves.toHaveLength(1);
    expect(await rejection(client)).toBe("MCP JSON-RPC error details withheld.");
    expect(entries).toEqual([]);
  });

  it("a log entry from the same server is masked with the value it was spawned with", async () => {
    const env: Record<string, string> = { FIXTURE_SETTING: VALUE };
    const entries: unknown[] = [];
    const client = new McpStdioClient({
      command: process.execPath, args: serverArgs("", "log"), env, requestTimeoutMs: 10_000, onLog: (entry) => { entries.push(entry); }
    });
    await client.listTools();
    env.FIXTURE_SETTING = "unrelated setting text";
    expect(await rejection(client)).toBe(`failed with ${MARKER} set`);
    expect(entries).toEqual([{ level: "error", data: `log of ${MARKER}` }]);
  });
});
