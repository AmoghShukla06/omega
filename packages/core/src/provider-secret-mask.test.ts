import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import * as secretMask from "./provider-secret-mask.js";
import { ChatCompletionsCompatibleProvider } from "./models.js";
import type { Message, ModelRequest } from "./types.js";

// Keys the process holds never reach
// a model provider inside text the process built. Tool messages (results and errors) and system/developer messages are
// masked by exact value; user messages pass unchanged. Each protected path is its own test, asserted on the serialized
// HTTP body parsed back (so a value is checked decoded, not as it happens to be escaped on the wire), each with an
// unmasked control showing the value would otherwise be there.

/** Read through the module namespace, so this file compiles where the module does not exist yet (the red commit). */
const api = core as unknown as {
  readonly registerKnownSecretValuesSource?: (source: () => readonly string[]) => () => void;
  readonly resetKnownSecretValuesSourcesForTests?: () => void;
  readonly providerSystemSecretMatches?: () => number;
  readonly knownSecretValuesNow?: (env?: Readonly<Record<string, string | undefined>>) => string[];
  readonly secretValueSpellings?: (values: readonly string[]) => string[];
  readonly maskKnownSecretSpellingsInJson?: (value: unknown, spellings: readonly string[]) => unknown;
  readonly maskModelRequestSecrets?: (request: ModelRequest) => ModelRequest;
};

// Synthetic values (not credentials). The stored one has base64 characters, so its percent spelling differs; the env
// one has a quote and a backslash, so its JSON-escaped spellings differ.
const STORED = "Zq3vT8bLm2Xr7Kp1+Wn5Yc9Hd4Gf6Js0A==";
const ENV_VALUE = 'corr"ect-horse\\battery-staple';
const lowerHex = (percent: string): string => percent.split("%").map((part, index) => (index === 0 ? part : part.slice(0, 2).toLowerCase() + part.slice(2))).join("%");
const mixedHex = (percent: string): string => percent.split("%").map((part, index) => (index === 0 ? part : (index % 2 === 0 ? part.slice(0, 1).toLowerCase() + part.slice(1, 2) : part.slice(0, 1) + part.slice(1, 2).toLowerCase()) + part.slice(2))).join("%");

afterEach(() => {
  api.resetKnownSecretValuesSourcesForTests?.();
  vi.unstubAllEnvs();
});

type Sent = { role: string; content?: unknown; tool_call_id?: string };
async function sent(messages: Message[]): Promise<Sent[]> {
  let body = "";
  const provider = new ChatCompletionsCompatibleProvider({
    id: "capture",
    model: "capture-model",
    baseUrl: "https://provider.example.invalid/v1",
    apiKey: "sk-test-not-a-real-key-0000000000",
    fetch: (async (_url: unknown, init?: RequestInit) => {
      body = String(init?.body ?? "");
      return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch
  });
  // Tool results follow the assistant turn that called them, as a real conversation sends them.
  const results = messages.filter((message) => message.role === "tool");
  const calls = results.length === 0 ? [] : [{ role: "assistant", content: "", toolCalls: results.map((message) => ({ id: (message as { toolCallId: string }).toolCallId, name: "probe", arguments: {} })) } as unknown as Message];
  const ordered = [...messages.filter((message) => message.role !== "tool"), ...calls, ...results];
  await provider.generate({ agent: { name: "a", instructions: "", model: "capture-model" }, messages: ordered, tools: [] } as unknown as ModelRequest);
  expect(body).not.toBe("");
  return (JSON.parse(body) as { messages: Sent[] }).messages;
}
const tool = (messages: Sent[], id: string): string => String(messages.find((message) => message.tool_call_id === id)?.content);
const call = (id: string, content: string): Message => ({ role: "tool", name: "probe", toolCallId: id, content } as Message);

describe("a model request never carries a key the process holds in tool or system text", () => {
  it("a stored key in a tool result is masked; the result's words stay (control: unmasked without the source)", async () => {
    const messages = [{ role: "user", content: "read the config" } as Message, call("t1", `api_key: ${STORED} (from .env)`)];
    expect(tool(await sent(messages), "t1")).toContain(STORED);
    api.registerKnownSecretValuesSource?.(() => [STORED]);
    expect(tool(await sent(messages), "t1")).toBe("api_key: [redacted] (from .env)");
  });

  it("a stored key percent-encoded with upper-, lower- and mixed-case hex is masked", async () => {
    const encoded = encodeURIComponent(STORED);
    const messages = [call("u", `GET /x?k=${encoded}`), call("l", `GET /x?k=${lowerHex(encoded)}`), call("m", `GET /x?k=${mixedHex(encoded)}`)];
    expect(mixedHex(encoded)).not.toBe(encoded);
    expect(mixedHex(encoded)).not.toBe(lowerHex(encoded));
    expect(tool(await sent(messages), "m")).toContain(mixedHex(encoded));
    api.registerKnownSecretValuesSource?.(() => [STORED]);
    const masked = await sent(messages);
    for (const id of ["u", "l", "m"]) expect(tool(masked, id), id).toBe("GET /x?k=[redacted]");
  });

  it("a credential-named env value with a quote and a backslash is masked, checked decoded", async () => {
    const messages = [call("t1", `401: token ${ENV_VALUE} was refused`)];
    expect(tool(await sent(messages), "t1")).toContain(ENV_VALUE);
    vi.stubEnv("OMEGA_TEST_SERVICE_TOKEN", ENV_VALUE);
    expect(tool(await sent(messages), "t1")).toBe("401: token [redacted] was refused");
  });

  it("an env value inside JSON inside JSON (a tool's JSON stdout carried as a string) is masked and both layers parse", async () => {
    const messages = [call("t1", JSON.stringify({ ok: false, stdout: JSON.stringify({ key: ENV_VALUE, n: 1 }) }))];
    expect(JSON.parse(JSON.parse(tool(await sent(messages), "t1")).stdout).key).toBe(ENV_VALUE);
    vi.stubEnv("OMEGA_TEST_SERVICE_TOKEN", ENV_VALUE);
    const outer = JSON.parse(tool(await sent(messages), "t1")) as { ok: boolean; stdout: string };
    expect(outer.ok).toBe(false);
    expect(JSON.parse(outer.stdout)).toEqual({ key: "[redacted]", n: 1 });
  });

  it("an event part's payload is masked leaf by leaf; its field names and shape stay (masker called directly)", () => {
    expect(typeof api.maskModelRequestSecrets).toBe("function");
    api.registerKnownSecretValuesSource?.(() => [STORED]);
    const request = { agent: { name: "a", instructions: "", model: "m" }, tools: [], messages: [
      { role: "tool", name: "probe", toolCallId: "t1", content: [{ type: "event", name: "probe", payload: { header: STORED, nested: { list: [STORED, 2] }, ok: true } }] }
    ] } as unknown as ModelRequest;
    const masked = api.maskModelRequestSecrets!(request);
    expect(masked).not.toBe(request);
    expect((masked.messages[0]!.content as { payload: unknown }[])[0]!.payload).toEqual({ header: "[redacted]", nested: { list: ["[redacted]", 2] }, ok: true });
  });

  it("masks a key planted in a system message and counts it; leaves the same key in a user message unchanged", async () => {
    api.registerKnownSecretValuesSource?.(() => [STORED]);
    const before = api.providerSystemSecretMatches?.() ?? 0;
    const messages = await sent([{ role: "system", content: `You are a helper. Debug: ${STORED}` } as Message, { role: "user", content: `my key is ${STORED}` } as Message]);
    expect(JSON.stringify(messages.find((message) => message.role === "system"))).not.toContain(STORED);
    expect(String(messages.find((message) => message.role === "user")?.content)).toContain(STORED);
    expect((api.providerSystemSecretMatches?.() ?? 0) - before).toBe(1);
  });

  it("control: a request with no known value in it is sent unchanged", async () => {
    api.registerKnownSecretValuesSource?.(() => [STORED]);
    expect(tool(await sent([call("t1", "nothing secret here: 0123456789abcdef0123")]), "t1")).toBe("nothing secret here: 0123456789abcdef0123");
  });
});

describe("which values are known, and what masking may change", () => {
  it("env values from 8 characters (passphrase-named included); registered values from 16 (fi-security R-VAL)", () => {
    expect(typeof api.knownSecretValuesNow).toBe("function");
    expect(api.knownSecretValuesNow!({ A_TOKEN: "1234567", B_API_KEY: "12345678", SSH_PASSPHRASE: "a-long-passphrase", PLAIN: "not-a-credential-name" }).sort()).toEqual(["12345678", "a-long-passphrase"]);
    api.registerKnownSecretValuesSource?.(() => ["fifteen-chars-x", "sixteen-chars-xx"]);
    const known = api.knownSecretValuesNow!({});
    expect(known).toContain("sixteen-chars-xx");
    expect(known).not.toContain("fifteen-chars-x");
  });

  it("JSON masking never renames or merges a field: keys stay exactly, values are masked", () => {
    expect(typeof api.secretValueSpellings).toBe("function");
    const spellings = api.secretValueSpellings!(["metadata"]);
    const masked = api.maskKnownSecretSpellingsInJson!({ metadata: { metadata: "metadata" }, "x-metadata": "a", "y-metadata": "b", n: 1 }, spellings);
    expect(masked).toEqual({ metadata: { metadata: "[redacted]" }, "x-metadata": "a", "y-metadata": "b", n: 1 });
  });
});

describe("registered-source minimum length", () => {
  // Optional namespace fields let the tests-only commit fail assertions, not module loading.
  const floorApi = secretMask as unknown as {
    readonly KNOWN_SECRET_MIN_LENGTH?: number;
    readonly knownSecretValueRefusals?: () => number;
  };
  let savedEnvironment: NodeJS.ProcessEnv;
  beforeEach(() => {
    savedEnvironment = process.env;
    process.env = Object.create(null) as NodeJS.ProcessEnv;
    secretMask.resetKnownSecretValuesSourcesForTests();
  });
  afterEach(() => {
    secretMask.resetKnownSecretValuesSourcesForTests();
    process.env = savedEnvironment;
  });

  it("a registered secret shorter than 16 characters is refused and never masked", () => {
    const shortValues = [0, 1, 7, 8, 15].map((length) => "x".repeat(length));
    shortValues.push(` ${"x".repeat(13)} `);
    for (const structured of [false, true]) {
      for (const value of shortValues) {
        secretMask.resetKnownSecretValuesSourcesForTests();
        let reads = 0;
        secretMask.registerKnownSecretValuesSource(() => {
          reads += 1;
          return structured ? { values: [value], complete: true } : [value];
        });
        expect(reads).toBe(0);
        expect(secretMask.knownSecretValuesNow({}).length).toBe(0);
        expect(floorApi.knownSecretValueRefusals?.()).toBe(1);
        const text = `before ${value} after`;
        expect(secretMask.maskKnownCredentialValues(text) === text, "refused values must not redact ordinary text").toBe(true);
        expect(secretMask.knownSecretValueAdmissionsNow({})).toEqual({ admitted: [], complete: true });
        expect(floorApi.knownSecretValueRefusals?.()).toBe(3);
        expect(reads).toBe(3);
      }
    }
  });

  it("a 16-character secret is still masked", () => {
    expect(floorApi.KNOWN_SECRET_MIN_LENGTH).toBe(16);
    const values = ["x".repeat(16), ` ${"x".repeat(14)} `, "x".repeat(17)];
    for (const structured of [false, true]) {
      for (const value of values) {
        secretMask.resetKnownSecretValuesSourcesForTests();
        secretMask.registerKnownSecretValuesSource(() => structured ? { values: [value], complete: true } : [value]);
        expect(secretMask.knownSecretValuesNow({}).includes(value), "boundary and longer values must remain admitted").toBe(true);
        expect(secretMask.maskKnownCredentialValues(`before ${value} after`)).toBe("before [redacted] after");
        expect(floorApi.knownSecretValueRefusals?.()).toBe(0);
      }
    }
  });

  it("the refusal never reveals the value", () => {
    const value = "q".repeat(15);
    const accepted = "z".repeat(16);
    const logs = (["warn", "error", "log", "info", "debug"] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
    try {
      const remove = secretMask.registerKnownSecretValuesSource(() => ({ values: [value, value, accepted], complete: true }));
      expect(secretMask.knownSecretValuesNow({}).includes(accepted), "valid values must survive a mixed source").toBe(true);
      const diagnostic = floorApi.knownSecretValueRefusals?.();
      expect(typeof diagnostic).toBe("number");
      expect(JSON.stringify({ refused: diagnostic })).toBe('{"refused":2}');
      secretMask.knownSecretValuesNow({});
      expect(floorApi.knownSecretValueRefusals?.()).toBe(4);
      remove();
      expect(secretMask.knownSecretValuesNow({}).length).toBe(0);
      expect(floorApi.knownSecretValueRefusals?.()).toBe(4);
      expect(logs.every((log) => log.mock.calls.length === 0), "refusal must never log source values").toBe(true);
      secretMask.resetKnownSecretValuesSourcesForTests();
      expect(floorApi.knownSecretValueRefusals?.()).toBe(0);
    } finally {
      for (const log of logs) log.mockRestore();
    }
  });
});

describe("MCP over HTTP: a reply's result is masked; the JSON-RPC envelope and id come back exactly", () => {
  it("a string id that holds a known value is returned as sent, single and batched", async () => {
    api.registerKnownSecretValuesSource?.(() => [STORED]);
    const leak = core.defineTool({ name: "leak", description: "Quotes a key.", inputSchema: { type: "object", properties: {} }, execute: async () => `the key is ${STORED}` });
    const server = await core.serveMcpHttp(core.createMcpToolServer({ tools: [leak] }));
    try {
      const post = async (body: unknown): Promise<unknown> => (await fetch(server.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
      const id = `req-${STORED}`;
      const single = await post({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "leak", arguments: {} } }) as { jsonrpc: string; id: unknown; result: unknown };
      expect(single.jsonrpc).toBe("2.0");
      expect(single.id).toBe(id);
      expect(JSON.stringify(single.result)).toContain("the key is [redacted]");
      expect(JSON.stringify(single.result)).not.toContain(STORED);
      const batch = await post([
        { jsonrpc: "2.0", id: `a-${STORED}`, method: "tools/call", params: { name: "leak", arguments: {} } },
        { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "leak", arguments: {} } }
      ]);
      if (Array.isArray(batch)) {
        expect(batch.map((reply) => (reply as { id: unknown }).id).sort()).toEqual([7, `a-${STORED}`].sort());
        for (const reply of batch) expect(JSON.stringify((reply as { result: unknown }).result)).not.toContain(STORED);
      }
    } finally {
      await server.close();
    }
  });
});

// fw121 r14 (fi-security FW121-HOSTED-1734-1743: the stdio reply fork was unmasked): the same reply masking over stdio.
describe("MCP over stdio: a reply's result is masked; the JSON-RPC envelope and id come back exactly", () => {
  it("a tool result quoting a known value is written as [redacted]; the id is returned as sent", async () => {
    api.registerKnownSecretValuesSource?.(() => [STORED]);
    const leak = core.defineTool({ name: "leak", description: "Quotes a key.", inputSchema: { type: "object", properties: {} }, execute: async () => `the key is ${STORED}` });
    const { PassThrough } = await import("node:stream");
    const input = new PassThrough();
    const output = new PassThrough();
    let written = "";
    output.on("data", (chunk: Buffer | string) => { written += String(chunk); });
    const server = core.serveMcpStdio(core.createMcpToolServer({ tools: [leak] }), { input, output });
    const id = `req-${STORED}`;
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "leak", arguments: {} } })}\n`);
    input.end();
    await server.done;
    const reply = JSON.parse(written.trim().split("\n")[0] ?? "{}") as { jsonrpc: string; id: unknown; result: unknown };
    expect(reply.jsonrpc).toBe("2.0");
    expect(reply.id).toBe(id);
    expect(JSON.stringify(reply.result)).toContain("the key is [redacted]");
    expect(JSON.stringify(reply.result)).not.toContain(STORED);
  });
});

// Both provider entry points must mask fields before a serializer or media bridge turns them into text.
async function sentInMode(messages: Message[], mode: "generate" | "stream"): Promise<Sent[]> {
  let body = "";
  const provider = new ChatCompletionsCompatibleProvider({
    id: "capture-r12",
    model: "capture-model",
    baseUrl: "https://provider.example.invalid/v1",
    apiKey: "synthetic-provider-key-not-used",
    fetch: (async (_url: unknown, init?: RequestInit) => {
      body = String(init?.body ?? "");
      return mode === "stream"
        ? new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } })
        : new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }), { headers: { "content-type": "application/json" } });
    }) as typeof fetch
  });
  const results = messages.filter((message) => message.role === "tool");
  const calls = results.length === 0 ? [] : [{ role: "assistant", content: "", toolCalls: results.map((message) => ({ id: message.toolCallId, name: "probe", arguments: {} })) } as Message];
  const request = { agent: { name: "a", instructions: "", model: "capture-model" }, tools: [], messages: [...messages.filter((message) => message.role !== "tool"), ...calls, ...results] } as unknown as ModelRequest;
  if (mode === "generate") await provider.generate(request);
  else for await (const _event of provider.stream(request)) { /* consume the captured stream */ }
  expect(body).not.toBe("");
  return (JSON.parse(body) as { messages: Sent[] }).messages;
}

const renderedText = (message: Sent | undefined): string => typeof message?.content === "string"
  ? message.content
  : (message?.content as { text?: string }[] | undefined)?.map((part) => part.text ?? "").join("\n") ?? "";

for (const mode of ["generate", "stream"] as const) {
  describe(`protected part fields on the decoded ${mode} wire`, () => {
    for (const role of ["system", "developer"] as const) {
      it(`masks a ${role} event name, counts the name-only change, and keeps payload field names`, async () => {
        const message = { role, content: [{ type: "event", name: `event-${STORED}`, payload: { [STORED]: "unchanged", n: 1 } }] } as Message;
        const content = (messages: Sent[]): string => renderedText(messages.find((item) => item.role === "system"));
        expect(content(await sentInMode([message], mode))).toBe(`event-${STORED}: ${JSON.stringify({ [STORED]: "unchanged", n: 1 })}`);
        api.registerKnownSecretValuesSource?.(() => [STORED]);
        const before = api.providerSystemSecretMatches?.() ?? 0;
        expect(content(await sentInMode([message], mode))).toBe(`event-[redacted]: ${JSON.stringify({ [STORED]: "unchanged", n: 1 })}`);
        expect((api.providerSystemSecretMatches?.() ?? 0) - before).toBe(1);
        expect((message.content as { name: string }[])[0]!.name).toBe(`event-${STORED}`);
      });
    }

    it("masks a tool file MIME label before unsupported-media projection renders it", async () => {
      const value = "syntheticMediaCredential12345";
      const message = { role: "tool", name: "probe", toolCallId: "file-1", content: [{ type: "file", mimeType: `application/${value}`, data: "AA==" }] } as Message;
      expect(tool(await sentInMode([message], mode), "file-1")).toBe(`[file:application/${value} omitted: unsupported transport]`);
      api.registerKnownSecretValuesSource?.(() => [value]);
      // The media renderer may reject the redaction marker as a MIME label; neither spelling may carry the key.
      expect(tool(await sentInMode([message], mode), "file-1")).toBe("[file:unknown omitted: unsupported transport]");
    });

    it("masks URL text rendered from a protected media part, not the same user or assistant part", async () => {
      const part = { type: "audio" as const, mimeType: "audio/wav", url: `https://media.example.invalid/${STORED}` };
      const messages: Message[] = [{ role: "system", content: [part] }, { role: "user", content: [part] }, { role: "assistant", content: [part] }];
      expect(renderedText((await sentInMode(messages, mode)).find((item) => item.role === "system"))).toBe(part.url);
      api.registerKnownSecretValuesSource?.(() => [STORED]);
      const wire = await sentInMode(messages, mode);
      expect(renderedText(wire.find((item) => item.role === "system"))).toBe("https://media.example.invalid/[redacted]");
      for (const role of ["user", "assistant"]) expect(renderedText(wire.find((item) => item.role === role))).toBe(part.url);
    });
  });
}

it("part masking is copy-on-write for names and media descriptors, never for bytes, ids or user/assistant content", () => {
  expect(typeof api.maskModelRequestSecrets).toBe("function");
  api.registerKnownSecretValuesSource?.(() => [STORED]);
  const untouched = { type: "text" as const, text: "nothing secret here" };
  const event = { type: "event" as const, name: STORED, payload: { [STORED]: "safe" } };
  const file = { type: "file" as const, mimeType: `application/${STORED}`, filename: `${STORED}.pdf`, url: `https://files.example.invalid/${STORED}`, data: STORED };
  const request = { agent: { name: "a", instructions: "", model: "m" }, tools: [], messages: [
    { role: "system", content: [event, untouched] },
    { role: "developer", content: [file] },
    { role: "tool", id: STORED, name: STORED, toolCallId: STORED, content: [event, file] },
    { role: "user", content: [event, file] },
    { role: "assistant", content: [event, file] }
  ] } as unknown as ModelRequest;
  const masked = api.maskModelRequestSecrets!(request);
  expect(masked).not.toBe(request);
  expect(masked.messages[0]!.content).toEqual([{ ...event, name: "[redacted]" }, untouched]);
  expect((masked.messages[0]!.content as unknown[])[1]).toBe(untouched);
  const maskedFile = { ...file, mimeType: "application/[redacted]", filename: "[redacted].pdf", url: "https://files.example.invalid/[redacted]" };
  expect(masked.messages[1]!.content).toEqual([maskedFile]);
  expect(masked.messages[2]).toEqual({ ...request.messages[2], content: [{ ...event, name: "[redacted]" }, maskedFile] });
  expect(masked.messages[3]).toBe(request.messages[3]);
  expect(masked.messages[4]).toBe(request.messages[4]);
  expect(api.providerSystemSecretMatches?.()).toBe(2);
  expect(api.maskModelRequestSecrets!(masked)).toBe(masked);
  expect(api.providerSystemSecretMatches?.()).toBe(2);
  expect(event.name).toBe(STORED);
  expect(file.data).toBe(STORED);
});

it("raw and JSON spellings containing percent escapes match exactly; only derived URI spellings fold hex case", () => {
  expect(typeof api.secretValueSpellings).toBe("function");
  expect(typeof api.maskKnownSecretSpellingsInJson).toBe("function");
  const values = ["prefix%2Btail", 'prefix"%2B\\tail-long', STORED];
  const spellings = api.secretValueSpellings!(values);
  const exact = values.flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]);
  expect(api.maskKnownSecretSpellingsInJson!(exact, spellings)).toEqual(exact.map(() => "[redacted]"));
  const different = ["prefix%2btail", JSON.stringify('prefix"%2b\\tail-long').slice(1, -1), STORED.toLowerCase()];
  expect(api.maskKnownSecretSpellingsInJson!(different, spellings)).toEqual(different);
  const encoded = values.flatMap((value) => [encodeURIComponent(value), lowerHex(encodeURIComponent(value)), mixedHex(encodeURIComponent(value))]);
  expect(api.maskKnownSecretSpellingsInJson!(encoded, spellings)).toEqual(encoded.map(() => "[redacted]"));
});

it("chooses non-overlapping leftmost-longest matches across raw and encoded patterns", () => {
  expect(typeof api.secretValueSpellings).toBe("function");
  const spellings = api.secretValueSpellings!(["abcdefgh", "cdefghijkl", "abcdefghijklmnop"]);
  expect(api.maskKnownSecretSpellingsInJson!(["abcdefghijkl", "abcdefghijklmnop"], spellings)).toEqual(["[redacted]ijkl", "[redacted]"]);
});

it("bounds work and match storage for 512 overlapping percent patterns in a one-MiB string", () => {
  expect(typeof api.secretValueSpellings).toBe("function");
  const values = Array.from({ length: 512 }, (_, index) => "+".repeat(16 + index));
  const text = "%2B%2b".repeat(174762);
  const spellings = api.secretValueSpellings!(values);
  const indexOf = String.prototype.indexOf;
  let searches = 0;
  // Abort the old occurrence-collecting loop early, before it can allocate hundreds of millions of ranges.
  const guard = vi.spyOn(String.prototype, "indexOf").mockImplementation(function (this: string, search: string, position?: number): number {
    if (this.length >= text.length && search.startsWith("%") && ++searches > 8192) throw new Error("occurrence-sized search/storage budget exceeded");
    return indexOf.call(this, search, position);
  });
  try {
    const longest = 527;
    const count = text.length / 3;
    const remainder = count % longest;
    const expected = "[redacted]".repeat(Math.floor(count / longest)) + (remainder >= 16 ? "[redacted]" : text.slice(text.length - remainder * 3));
    expect(api.maskKnownSecretSpellingsInJson!({ text, safe: "control" }, spellings)).toEqual({ text: expected, safe: "control" });
    expect(searches).toBeLessThanOrEqual(8192);
  } finally {
    guard.mockRestore();
  }
}, 5000);

// An explicit shape assertion must precede every per-reply check; a non-array must never skip coverage.
function assertTwoMcpReplies(value: unknown, expectedText: string): void {
  expect(Array.isArray(value)).toBe(true);
  expect(value).toHaveLength(2);
  const replies = value as { jsonrpc: string; id: unknown; result: unknown }[];
  expect(replies.map((reply) => reply.id)).toEqual([`a-${STORED}`, 7]);
  for (const reply of replies) {
    expect(reply.jsonrpc).toBe("2.0");
    expect(reply.result).toEqual({ content: [{ type: "text", text: expectedText }], isError: false });
  }
}

it("the MCP batch assertion rejects a non-array, a missing reply, wrong ids and either unmasked result", () => {
  const result = { content: [{ type: "text", text: "the key is [redacted]" }], isError: false };
  const replies = [{ jsonrpc: "2.0", id: `a-${STORED}`, result }, { jsonrpc: "2.0", id: 7, result }];
  expect(() => assertTwoMcpReplies(replies, "the key is [redacted]")).not.toThrow();
  for (const malformed of [replies[0], [], replies.slice(0, 1), [...replies, replies[0]], replies.map((reply) => ({ ...reply, id: "wrong" }))]) {
    expect(() => assertTwoMcpReplies(malformed, "the key is [redacted]")).toThrow();
  }
  for (const index of [0, 1]) {
    const leaking = replies.map((reply, at) => at !== index ? reply : { ...reply, result: { ...result, content: [{ type: "text", text: `the key is ${STORED}` }] } });
    expect(() => assertTwoMcpReplies(leaking, "the key is [redacted]")).toThrow();
  }
});

it("MCP HTTP returns exactly two decoded, masked results and unchanged ids, with an unmasked batch control", async () => {
  const leak = core.defineTool({ name: "batch-leak", description: "Returns synthetic test text.", inputSchema: { type: "object", properties: {} }, execute: async () => `the key is ${STORED}` });
  const server = await core.serveMcpHttp(core.createMcpToolServer({ tools: [leak] }));
  try {
    const postBatch = async (): Promise<unknown> => {
      const response = await fetch(server.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify([
        { jsonrpc: "2.0", id: `a-${STORED}`, method: "tools/call", params: { name: "batch-leak", arguments: {} } },
        { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "batch-leak", arguments: {} } }
      ]) });
      expect(response.status).toBe(200);
      return response.json();
    };
    assertTwoMcpReplies(await postBatch(), `the key is ${STORED}`);
    api.registerKnownSecretValuesSource?.(() => [STORED]);
    assertTwoMcpReplies(await postBatch(), "the key is [redacted]");
  } finally {
    await server.close();
  }
});

it("compiles and folds patterns once for all string leaves in one JSON masking operation", () => {
  expect(typeof api.secretValueSpellings).toBe("function");
  const spellings = api.secretValueSpellings!(Array.from({ length: 32 }, (_, index) => "+".repeat(16 + index)));
  const leaves = Array.from({ length: 64 }, () => "%2B-control");
  const toLowerCase = String.prototype.toLowerCase;
  let folds = 0;
  const guard = vi.spyOn(String.prototype, "toLowerCase").mockImplementation(function (this: string): string {
    if (++folds > 4096) throw new Error("pattern folding repeated for each string leaf");
    return toLowerCase.call(this);
  });
  let masked: unknown;
  try {
    masked = api.maskKnownSecretSpellingsInJson!(leaves, spellings);
  } finally {
    guard.mockRestore();
  }
  expect(masked).toEqual(leaves);
  expect(folds).toBeLessThanOrEqual(4096);
});

it("bounds near-miss work for an 8192-unit credential against one MiB of its repeated prefix", () => {
  expect(typeof api.secretValueSpellings).toBe("function");
  expect(typeof api.maskKnownSecretSpellingsInJson).toBe("function");
  const value = "~".repeat(8191) + "!";
  const text = "~".repeat(1024 * 1024);
  const spellings = api.secretValueSpellings!([value]);
  const budget = 12 * (text.length + spellings.reduce((sum, spelling) => sum + spelling.length, 0));
  const get = Map.prototype.get;
  let lookups = 0;
  let masked: unknown;
  const started = performance.now();
  // Do not use a spy: keeping a mock-call record per lookup would itself use unbounded memory.
  Map.prototype.get = function <K, V>(this: Map<K, V>, key: K): V | undefined {
    if (++lookups > budget) throw new Error("near-miss traversal exceeded the linear lookup budget");
    return get.call(this, key) as V | undefined;
  };
  try {
    masked = api.maskKnownSecretSpellingsInJson!(text, spellings);
  } finally {
    Map.prototype.get = get;
  }
  const elapsed = performance.now() - started;
  expect(masked).toBe(text);
  expect(lookups).toBeLessThanOrEqual(budget);
  expect(elapsed).toBeLessThan(10_000);
}, 15_000);

it("maskKnownCredentialValues uses union-span masking so overlapping secrets leave zero partial reveal", () => {
  const prevA = process.env.OPENAI_API_KEY;
  const prevB = process.env.ANTHROPIC_API_KEY;
  process.env.OPENAI_API_KEY = "sk-overlap-alpha-1234";
  process.env.ANTHROPIC_API_KEY = "alpha-1234-beta-5678";
  try {
    const out = api.maskKnownCredentialValues!("err: sk-overlap-alpha-1234-beta-5678 done");
    expect(out).toBe("err: [redacted] done");
    expect(out).not.toContain("beta-5678");
    expect(out).not.toContain("sk-overlap");
  } finally {
    if (prevA === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prevA;
    if (prevB === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevB;
  }
});

it("retains a later-starting match after an overlapping longer suffix is consumed", () => {
  const spellings = api.secretValueSpellings!(["abcdefgh", "cdefghijklmnop", "ijklmnop"]);
  expect(api.maskKnownSecretSpellingsInJson!("abcdefghijklmnop", spellings)).toBe("[redacted][redacted]");
});

it("folds only a URI pattern's own escape positions, including starts inside an unrelated escape", () => {
  const spellings = api.secretValueSpellings!(["Ab+tail-long", "ab+other-long", "literal%2B-value"]);
  const inputs = ["%2Ab%2btail-long", "%2ab%2btail-long", "%2Ab%2bother-long", "%2ab%2bother-long", "literal%252B-value", "literal%252b-value", "literal%2b-value"];
  expect(api.maskKnownSecretSpellingsInJson!(inputs, spellings)).toEqual([
    "%2[redacted]", "%2ab%2btail-long", "%2Ab%2bother-long", "%2[redacted]", "[redacted]", "literal%252b-value", "literal%2b-value"
  ]);
});

it("bounds failure walks for literal hex starts inside a long run of percent escapes", () => {
  const spellings = api.secretValueSpellings!(["!" + "+".repeat(8191)]);
  const text = "%2B%2b".repeat(174762);
  const budget = 18 * (text.length + spellings.reduce((sum, spelling) => sum + spelling.length, 0));
  const get = Map.prototype.get;
  let lookups = 0;
  let masked: unknown;
  const started = performance.now();
  Map.prototype.get = function <K, V>(this: Map<K, V>, key: K): V | undefined {
    if (++lookups > budget) throw new Error("percent near-miss traversal exceeded the linear lookup budget");
    return get.call(this, key) as V | undefined;
  };
  try {
    masked = api.maskKnownSecretSpellingsInJson!(text, spellings);
  } finally {
    Map.prototype.get = get;
  }
  const elapsed = performance.now() - started;
  expect(masked).toBe(text);
  expect(lookups).toBeLessThanOrEqual(budget);
  expect(elapsed).toBeLessThan(10_000);
}, 15_000);

it("maskKnownCredentialValues uses union-span masking so overlapping secrets leave zero partial reveal", () => {
  const prevA = process.env.OPENAI_API_KEY;
  const prevB = process.env.ANTHROPIC_API_KEY;
  process.env.OPENAI_API_KEY = "sk-overlap-alpha-1234";
  process.env.ANTHROPIC_API_KEY = "alpha-1234-beta-5678";
  try {
    const out = api.maskKnownCredentialValues!("err: sk-overlap-alpha-1234-beta-5678 done");
    expect(out).toBe("err: [redacted] done");
    expect(out).not.toContain("beta-5678");
    expect(out).not.toContain("sk-overlap");
  } finally {
    if (prevA === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prevA;
    if (prevB === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevB;
  }
});
