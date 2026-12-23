import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import type { ModelProvider } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import { chatCommandPaletteTokens } from "../chat/command-palette.js";
import { chatProviderCatalog } from "../chat/provider-catalog-data.js";
import { CHAT_CORE_TOOL_NAMES, CHAT_ORGANISM_FAMILY_TOOL_NAMES } from "../chat/tool-surface.js";
import { TUI_NATIVE_COMMANDS } from "../chat/tui/slash.js";
import {
  appendToTelemetryQueue,
  COMMON_TELEMETRY_PROPERTIES,
  createTelemetryClient,
  EVENT_PROPERTY_ALLOWLIST,
  ensureTelemetryInstallId,
  getTelemetryClient,
  loadTelemetryQueue,
  type QueuedTelemetryEvent,
  resetTelemetryClientForTests,
  runTelemetryFlushChild,
  sanitizeTelemetryProperties,
  type TelemetryEventName,
  telemetryQueuePath,
} from "./index.js";
import { TELEMETRY_PROPERTY_KINDS } from "./schema.js";
import {
  acceptTelemetryValue,
  isPublicModelId,
  KNOWN_CHAT_COMMANDS,
  KNOWN_PROVIDERS,
  KNOWN_TOOLS,
} from "./value-kinds.js";

/** Stands for whatever a person or a model wrote. */
const MARKER = "zebrafinch";
const INSTALL_ID = "00000000-0000-4000-8000-000000000001";
const EVENTS = Object.keys(EVENT_PROPERTY_ALLOWLIST) as TelemetryEventName[];
const PROPERTIES = [
  ...new Set([
    ...COMMON_TELEMETRY_PROPERTIES,
    ...EVENTS.flatMap((e) => EVENT_PROPERTY_ALLOWLIST[e]),
  ]),
];
const CRASH_TEXT = ["error_message", "stack_trace"];

const cleanupDirs: string[] = [];
afterEach(async () => {
  resetTelemetryClientForTests();
  while (cleanupDirs.length > 0) await rm(cleanupDirs.pop()!, { recursive: true, force: true });
});

async function startStandIn(status = 200) {
  const bodies: string[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      bodies.push(raw);
      res.statusCode = status;
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    host: `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`,
    bodies,
    events: () =>
      bodies.flatMap((body) => (JSON.parse(body) as { batch: QueuedTelemetryEvent[] }).batch),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function home(host: string): Promise<{ dir: string; env: NodeJS.ProcessEnv }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "omega-tel-kinds-"));
  cleanupDirs.push(dir);
  const env = {
    PATH: process.env["PATH"],
    HOME: dir,
    OMEGA_HOME: path.join(dir, ".omega"),
    OMEGA_POSTHOG_HOST: host,
    OMEGA_POSTHOG_KEY: "test-fixture-public-project-key",
  };
  return { dir, env };
}

describe("every telemetry property has a kind", () => {
  it("no allowed property is without a kind, and no kind is left over", () => {
    expect(PROPERTIES.filter((name) => !TELEMETRY_PROPERTY_KINDS.has(name))).toEqual([]);
    expect(
      [...TELEMETRY_PROPERTY_KINDS.keys()].filter((name) => !PROPERTIES.includes(name)),
    ).toEqual([]);
  });

  it("a property nobody gave a kind is not sent, whatever it holds", () => {
    for (const value of [true, 1, "chat", ["chat"]]) {
      expect(
        acceptTelemetryValue(TELEMETRY_PROPERTY_KINDS.get("brand_new"), value),
      ).toBeUndefined();
    }
  });

  it("no property takes a person's words, a path, an address, a key or a name of theirs", () => {
    const key = ["sk", "proj", "a1".repeat(12)].join("-");
    const texts = [
      `Echo: ${MARKER} please`,
      MARKER,
      `/${MARKER}`,
      `/Users/${MARKER}/notes.txt`,
      `C:\\${MARKER}\\notes.txt`,
      `${MARKER}.ts`,
      `https://${MARKER}.example/v1`,
      `${MARKER}@acme.example`,
      `mcp__${MARKER}__search`,
      `gpt-4o-${MARKER}`,
      `1.2.3-${MARKER}`,
      `en-US-${MARKER}`,
      key,
    ];
    for (const event of EVENTS) {
      for (const name of [...COMMON_TELEMETRY_PROPERTIES, ...EVENT_PROPERTY_ALLOWLIST[event]]) {
        if (CRASH_TEXT.includes(name)) continue; // scrubbed text with its own rules (crash-scrub.ts)
        for (const text of texts) {
          // The class name of an error may be any one word of its shape.
          if (name === "error_name" && /^[\w.-]+$/u.test(text)) continue;
          const sent = JSON.stringify(sanitizeTelemetryProperties(event, { [name]: text }));
          expect(sent, `${event}.${name} = ${text}`).toBe("{}");
          const list = JSON.stringify(
            sanitizeTelemetryProperties(event, { [name]: [text, { text }] }),
          );
          expect(list, `${event}.${name} = [${text}]`).not.toContain(text.slice(0, 8));
        }
      }
    }
  });

  it("each kind refuses a value of another kind", () => {
    const wrong: Record<string, readonly unknown[]> = {
      "yes-no": ["true", "false", 1, 0, null, ["true"], {}],
      number: ["1", true, Number.NaN, Number.POSITIVE_INFINITY, null, [1], {}],
      "one-of": [true, 1, null, {}, "", " chat", "Chat ", "constructor"],
      "list-of": [true, 1, null, {}, "file_read", "tui_crash"],
      shape: [true, 1, null, {}, "", ["1.2.3"]],
      "crash-text": [true, 1, null, {}, "", "  ", ["text"]],
    };
    for (const [name, kind] of TELEMETRY_PROPERTY_KINDS) {
      for (const value of wrong[kind.kind]!) {
        expect(
          acceptTelemetryValue(kind, value),
          `${name} (${kind.kind}) = ${String(value)}`,
        ).toBeUndefined();
      }
    }
  });

  it("the turn, session and command values Omega sends are still accepted", () => {
    const turn = {
      provider: "openai",
      model: "gpt-4o",
      endpoint_kind: "custom",
      duration_ms: 12,
      duration_bucket: "<100ms",
      tool_names: ["file_read", "shell"],
      stop_reason: "end_turn",
      interrupted: false,
      permission_mode: "default",
      is_streamed: true,
      surface: "json",
    };
    expect({ ...sanitizeTelemetryProperties("tui_turn_completed", turn) }).toEqual(turn);
    // Names of the person's own servers and tools are left out of the list; Omega's own stay.
    expect(
      sanitizeTelemetryProperties("tui_turn_completed", {
        tool_names: ["file_read", `mcp__${MARKER}__search`, MARKER, 7],
      })["tool_names"],
    ).toEqual(["file_read"]);
  });

  it("everything on the envelope of a real client has its kind", async () => {
    const { env } = await home("http://127.0.0.1:9");
    const client = createTelemetryClient({
      env: { ...env, TERM_PROGRAM: "vscode", LANG: "en_US.UTF-8" },
      allowInTest: true,
      version: "1.9.0",
      sessionId: INSTALL_ID,
      spawnDetachedFlush: async () => false,
      processIds: { pid: 2, ppid: 2 },
    });
    client.capture("cli_invoked", { subcommand: "chat", exit_code: 0 });
    await client.flushDetached();
    client.dispose();
    const sent = Object.keys(loadTelemetryQueue(env)[0]!.properties);
    expect(sent).toEqual(expect.arrayContaining([...COMMON_TELEMETRY_PROPERTIES]));
  });
});

describe("the lists of Omega's own names", () => {
  it("hold every built-in command, provider and core tool, so none of them goes missing from the counts", () => {
    const commands = [
      ...chatCommandPaletteTokens(),
      ...TUI_NATIVE_COMMANDS.flatMap((command) => [command.name, ...(command.aliases ?? [])]),
    ].filter((name) => name.startsWith("/"));
    expect(commands.filter((name) => !KNOWN_CHAT_COMMANDS.has(name))).toEqual([]);
    expect(chatProviderCatalog().filter((entry) => !KNOWN_PROVIDERS.has(entry.backend))).toEqual(
      [],
    );
    const tools = [...CHAT_CORE_TOOL_NAMES, ...CHAT_ORGANISM_FAMILY_TOOL_NAMES];
    expect(tools.filter((name) => !KNOWN_TOOLS.has(name))).toEqual([]);
  });

  it("a model id is sent only when it is made of public model words and numbers", () => {
    const refused = chatProviderCatalog()
      .map((entry) => entry.defaultModel)
      .filter((model) => !isPublicModelId(model));
    expect(refused).toEqual([]);
    for (const model of [
      "claude-opus-4-5-20251101",
      "anthropic/claude-sonnet-4.5",
      "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
      "gemini-3.1-flash-lite-preview",
      "o3",
      "o4-mini",
      "qwen3-coder-480b-a35b",
      "llama3.1:8b-instruct-q4_K_M",
    ]) {
      expect(isPublicModelId(model), model).toBe(true);
    }
    for (const model of [
      MARKER,
      `ft:gpt-4o-mini-2024-07-18:${MARKER}::id`,
      `${MARKER}-gpt-4o`,
      `llama3-${MARKER}`,
      `/models/${MARKER}.gguf`,
      "arn:aws:bedrock:us-east-1:123456789012:inference-profile/claude",
      "2024-07-18",
      "",
      `gpt-${"4-".repeat(60)}`,
    ]) {
      expect(isPublicModelId(model), model).toBe(false);
    }
  });
});

describe("no text of a chat leaves the machine or waits in the queue file", () => {
  const streaming: ModelProvider = {
    id: "gpt-4o",
    supports: ["text"],
    generate: async () => ({ content: `answer ${MARKER}` }),
    async *stream() {
      yield { kind: "model.stream.delta", content: `answer ${MARKER}` };
      yield { kind: "model.stream.completed", response: { content: `answer ${MARKER}` } };
    },
  };
  const echo = ["--backend", "echo"];
  const model = ["--model", "gpt-4o"];
  const prompt = ["-p", `question ${MARKER}`];

  const cases: readonly [string, readonly string[], ModelProvider | undefined, string][] = [
    ["line mode", model, streaming, "line"],
    ["--json", [...model, "--json"], streaming, "json"],
    ["one-shot", [...model, ...prompt], streaming, "line"],
    ["one-shot --json", [...model, ...prompt, "--json"], streaming, "json"],
    ["the echo demo in line mode", echo, undefined, "line"],
    ["the echo demo with --json", [...echo, "--json"], undefined, "json"],
    ["the echo demo one-shot", [...echo, ...prompt], undefined, "line"],
  ];

  it.each(cases)(
    "%s",
    async (_name, args, provider, surface) => {
      const standIn = await startStandIn();
      try {
        const { dir, env } = await home(standIn.host);
        getTelemetryClient({
          env,
          workspaceRoot: dir,
          allowInTest: true,
          version: "1.9.0",
          spawnDetachedFlush: async () => false, // the events stay in the queue file, which is read below
          processIds: { pid: 2, ppid: 2 },
        });
        let printed = "";
        async function* lines() {
          yield `question ${MARKER}`;
          yield `/${MARKER}`;
        }
        const code = await chatCommand(["--no-tui", "--lean", ...args], {
          env,
          workspace: dir,
          stdin: lines(),
          ...(provider !== undefined ? { provider } : {}),
          stdout: { write: (text: string) => ((printed += text), true) },
        });
        expect(code).toBe(0);
        expect(printed).toContain(MARKER); // the chat did hold it

        const queued = readFileSync(telemetryQueuePath(env), "utf8");
        expect(queued).toContain("tui_turn_completed");
        expect(queued).not.toContain(MARKER);

        expect(await runTelemetryFlushChild({ env, allowInTest: true })).toBeGreaterThan(0);
        expect(standIn.bodies.join("\n")).not.toContain(MARKER);
        const turn = standIn.events().find((event) => event.event === "tui_turn_completed")!;
        expect(turn.properties["surface"]).toBe(surface);
        expect(turn.properties["is_streamed"]).toBe(true);
      } finally {
        await standIn.close();
      }
    },
    60_000,
  );
});

describe("events an older version left in the queue file", () => {
  const old = (extra: Record<string, unknown> = {}) => ({
    event: "tui_turn_completed",
    distinct_id: INSTALL_ID,
    timestamp: new Date(Date.now() - 60_000).toISOString(),
    properties: {
      is_streamed: `Echo: ${MARKER}`,
      command_name: `/${MARKER}`,
      model: MARKER,
      tool_names: [`mcp__${MARKER}__search`, "file_read"],
      input_tokens: 5,
      prompt: MARKER,
      $process_person_profile: false,
    },
    ...extra,
  });

  async function withQueue(host: string, entries: readonly unknown[]) {
    const { env } = await home(host);
    ensureTelemetryInstallId(env);
    await mkdir(env["OMEGA_HOME"]!, { recursive: true });
    await writeFile(telemetryQueuePath(env), JSON.stringify(entries), "utf8");
    return env;
  }

  it("are cleaned before they are sent, and keep what is allowed", async () => {
    const standIn = await startStandIn();
    try {
      const env = await withQueue(standIn.host, [
        old(),
        old({ note: MARKER, uuid: INSTALL_ID }),
        old({ event: MARKER }),
        old({ event: "constructor" }),
        old({ distinct_id: MARKER }),
        old({ timestamp: `${new Date().toUTCString()} (${MARKER})`, properties: MARKER }),
        MARKER,
        null,
      ]);
      expect(await runTelemetryFlushChild({ env, allowInTest: true })).toBe(3);
      expect(standIn.bodies.join("\n")).not.toContain(MARKER);
      const [first, second] = standIn.events();
      expect(first!.properties).toEqual({
        tool_names: ["file_read"],
        input_tokens: 5,
        $process_person_profile: false,
      });
      expect(second).toMatchObject({ uuid: INSTALL_ID });
      expect(existsSync(telemetryQueuePath(env))).toBe(false);
    } finally {
      await standIn.close();
    }
  });

  it("are cleaned in the file when they cannot be sent, and when a new event joins them", async () => {
    const standIn = await startStandIn(500);
    try {
      const failed = await withQueue(standIn.host, [old()]);
      expect(await runTelemetryFlushChild({ env: failed, allowInTest: true })).toBe(0);
      expect(standIn.bodies.join("\n")).not.toContain(MARKER);
      expect(readFileSync(telemetryQueuePath(failed), "utf8")).toContain("tui_turn_completed");
      expect(readFileSync(telemetryQueuePath(failed), "utf8")).not.toContain(MARKER);

      const joined = await withQueue(standIn.host, [old()]);
      appendToTelemetryQueue(
        [
          {
            event: "cli_invoked",
            distinct_id: INSTALL_ID,
            timestamp: new Date().toISOString(),
            properties: {},
          },
        ],
        joined,
      );
      expect(loadTelemetryQueue(joined)).toHaveLength(2);
      expect(readFileSync(telemetryQueuePath(joined), "utf8")).not.toContain(MARKER);
    } finally {
      await standIn.close();
    }
  });

  it("an install id that is not a random id is replaced by one", async () => {
    const { env } = await home("http://127.0.0.1:9");
    await mkdir(env["OMEGA_HOME"]!, { recursive: true });
    await writeFile(
      path.join(env["OMEGA_HOME"]!, "telemetry.json"),
      JSON.stringify({ installId: MARKER }),
    );
    expect(ensureTelemetryInstallId(env)).toMatch(/^[0-9a-f-]{36}$/u);
    expect(readFileSync(path.join(env["OMEGA_HOME"]!, "telemetry.json"), "utf8")).not.toContain(
      MARKER,
    );
  });
});

describe("the public page about telemetry", () => {
  it("lists exactly the properties each event may carry", () => {
    const page = readFileSync(
      path.resolve(process.cwd(), "../../docs/public-docs/chat/telemetry.md"),
      "utf8",
    );
    const listed = new Map(
      [...page.matchAll(/^\| `([a-z_]+)` \| (.+) \|$/gmu)].map((row) => [
        row[1]!,
        [...row[2]!.replace(/\([^)]*\)/gu, "").matchAll(/`([a-z_]+)`/gu)].map((name) => name[1]!),
      ]),
    );
    for (const event of EVENTS) {
      expect([...(listed.get(event) ?? [])].sort(), event).toEqual(
        [...EVENT_PROPERTY_ALLOWLIST[event]].sort(),
      );
    }
    const envelope =
      /^Common envelope properties attached to events: (.+)$/mu.exec(page)?.[1] ?? "";
    expect([...envelope.matchAll(/`([a-z_]+)`/gu)].map((name) => name[1]!).sort()).toEqual(
      [...COMMON_TELEMETRY_PROPERTIES].sort(),
    );
  });
});
