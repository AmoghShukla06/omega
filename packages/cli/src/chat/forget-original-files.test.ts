/**
 * What a forget in the chat does with the original file of an ingested document: the line-mode `/forget`, the full-screen terminal's
 * `/forget` and the model's `forget` tool, each driven through the real chat with its own store files. The project directory is
 * never the process's. A scripted model, no network, synthetic text.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileMemoryStore,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type MemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { createMemoryIngestSlashCommand } from "./memory-ingest-surface.js";
import { forgetUserFactsReport } from "./memory-operator.js";
import { createChatMemoryTools } from "./memory-tools.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./tui/types.js";

const PDF = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 144]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length 58>>stream
BT /F1 12 Tf 20 100 Td (The badge number is 4417.) Tj ET
endstream endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
trailer<</Root 1 0 R>>
%%EOF
`;
/** It shares the number with the document and not its sentence, so each is erased on its own evidence. */
const FACT = "Ana has badge number 4417";
const PROJECT = "p-1";
const NOTED = { content: "Noted." } as const;
const SKEPTIC = {
  content:
    'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}',
} as const;

let root: string;
let workspace: string;
let document: string;
let env: NodeJS.ProcessEnv;
let controller: ChatTuiController | undefined;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-forget-files-")));
  workspace = path.join(root, "ws");
  const home = path.join(root, "home");
  mkdirSync(workspace);
  mkdirSync(home);
  execFileSync("git", ["-C", workspace, "init", "--quiet"], { stdio: "ignore" });
  document = path.join(root, "badge.pdf");
  writeFileSync(document, PDF);
  env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    OMEGA_BRAIN_DIR: path.join(root, "brain"),
    OMEGA_NO_UPDATE_CHECK: "1",
    OMEGA_NO_SLEEP_INHIBITOR: "1",
  };
  for (const key of ["HOME", "OMEGA_HOME", "OMEGA_BRAIN_DIR"]) vi.stubEnv(key, env[key]);
  for (const key of [
    "OMEGA_CHAT_STATE_DIR",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "OPENROUTER_API_KEY",
  ])
    vi.stubEnv(key, undefined);
});

afterEach(async () => {
  await (controller?.shutdown?.() ?? Promise.resolve(controller?.stop()));
  controller = undefined;
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

/** Calls `forget` on a turn that asks for it, and keeps what the tool answered. */
class ForgetModel implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly answers: string[] = [];
  private respond(request: ModelRequest): ModelResponse {
    if (request.agent.id !== "omega-chat") return SKEPTIC;
    const lastUser = request.messages.map(({ role }) => role).lastIndexOf("user");
    const answer = request.messages.slice(lastUser + 1).find(({ role }) => role === "tool");
    if (answer !== undefined) this.answers.push(String(answer.content));
    return answer === undefined && String(request.messages[lastUser]?.content).includes("forget it")
      ? {
          content: "",
          toolCalls: [{ id: "c-1", name: "forget", arguments: { query: "badge number 4417" } }],
        }
      : NOTED;
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.respond(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    yield { kind: "model.stream.completed", response };
  }
}

/** One line-mode chat. A step is a line, or something done between two lines. */
async function lineChat(
  steps: readonly (string | (() => Promise<void>))[],
  options: { readonly args?: readonly string[]; readonly model?: ModelProvider } = {},
): Promise<string> {
  let text = "";
  const code = await chatCommand(
    ["--no-tui", "--model", "fixture", "--project", PROJECT, ...(options.args ?? [])],
    {
      stdout: { write: (chunk: string) => ((text += chunk), true) },
      stdin: (async function* () {
        for (const step of steps) {
          if (typeof step === "string") yield step;
          else await step();
        }
      })(),
      isTty: false,
      color: false,
      env,
      workspace,
      provider: options.model ?? new ForgetModel(),
      sessionStore: new InMemoryDurableRunStore(),
    },
  );
  expect(code).toBe(0);
  return text;
}

/** The full-screen terminal's controller over the same project. */
async function tui(model: ModelProvider = new ForgetModel()) {
  const status: Partial<TuiStatus>[] = [];
  const messages: string[] = [];
  const nothing = () => {};
  const handlers: TuiEventHandlers = {
    onMessage: (message) => messages.push(message.text),
    onStatus: (item) => status.push(item),
    onStreamDelta: nothing,
    onStreamEnd: nothing,
    onTool: nothing,
    onThinking: nothing,
    onApproval: nothing,
    onModelOptions: nothing,
    onSocietyTree: nothing,
    onExit: nothing,
  };
  const live = createLiveTuiController({
    io: { env, provider: model, sessionStore: new InMemoryDurableRunStore(), workspace },
    args: ["--model", "fixture", "--project", PROJECT, "--brain-dir", path.join(root, "brain")],
    workspaceRoot: workspace,
  });
  controller = live;
  await live.start(handlers);
  return {
    live,
    async ingest() {
      live.dispatchSlash?.(`/ingest ${document}`);
      await vi.waitFor(() => expect(messages.join("\n")).toContain("Ingested badge.pdf"), {
        timeout: 20_000,
      });
    },
    async turn(text: string) {
      const settled = () => status.filter((item) => item.settledTurn === true).length;
      const before = settled();
      live.setWorkflowMode?.("direct");
      live.submit(text);
      await vi.waitFor(() => expect(settled()).toBeGreaterThan(before), { timeout: 30_000 });
    },
  };
}

const VAULT = path.join(".omega", "media-vault");

/** The files left in the project's vault, relative to the project. */
function vaultFiles(): string[] {
  const vault = path.join(workspace, VAULT);
  if (!existsSync(vault)) return [];
  return readdirSync(vault, { recursive: true })
    .map((name) => path.join(VAULT, String(name)))
    .filter((name) => /\.(blob|meta\.json)$/u.test(name))
    .sort();
}

/** Another memory, in the store of `omega memory put`, that names the saved file. Resolves to its id. */
async function useItElsewhere(options: { readonly encryption?: false } = {}): Promise<string> {
  const [, meta] = vaultFiles();
  const { artifactRef } = JSON.parse(readFileSync(path.join(workspace, meta!), "utf8")) as {
    artifactRef: string;
  };
  const other = await new FileMemoryStore(
    path.join(workspace, ".omega", "memory.json"),
    options,
  ).put({
    scope: "workspace",
    workspaceId: PROJECT,
    content: "The visitor desk keeps this scan.",
    tags: [],
    importance: 0.5,
    metadata: { artifactRef },
  });
  return other.id;
}

const chatMemories = async () =>
  (
    await new FileMemoryStore(path.join(workspace, ".omega", "chat-memory.json")).list(undefined, {
      allTenants: true,
    })
  ).filter((record) => record.content.includes("badge number"));

/** The JSON answers of a `--json` chat for one command. */
const answers = (text: string, command: string) =>
  text
    .split(/^(?=\{)/mu)
    .filter((part) => part.startsWith("{"))
    .map((part) => JSON.parse(part) as Record<string, unknown>)
    .filter((answer) => JSON.stringify(answer).includes(command));

const hashOf = (file: string) => path.basename(file).slice(0, 64);

describe("/forget in line mode and the original file of an ingested document", () => {
  it("erases the file with its last memory, and says so before and after", async () => {
    let file = "";
    const text = await lineChat([
      `/ingest ${document}`,
      `/remember ${FACT}`,
      async () => {
        [file] = vaultFiles() as [string];
        expect(await chatMemories(), "the fact and the document").toHaveLength(2);
      },
      "/forget badge number",
      async () => expect(vaultFiles(), "a preview erases nothing").toHaveLength(2),
      "/forget confirm",
    ]);
    const [, preview, forgot] = text.split(/(?=\/forget preview|  forgot \d)/u);
    expect(preview).toContain(`original file ${file} would be erased`);
    expect(forgot).toContain("forgot 2 fact(s)");
    expect(forgot).toContain(`original file in ${path.dirname(file)}/ erased`);
    expect(forgot).toContain("/forget undo restores the memory, not an erased original file");
    expect(forgot).not.toContain("unverified");
    expect(forgot).not.toContain(hashOf(file));
    expect(vaultFiles()).toEqual([]);
    expect(await chatMemories()).toEqual([]);
  }, 60_000);

  it("reads unverified while another memory uses the file, names both, and leaves it", async () => {
    let file = "";
    let other = "";
    const text = await lineChat([
      `/ingest ${document}`,
      `/remember ${FACT}`,
      async () => {
        [file] = vaultFiles() as [string];
        other = await useItElsewhere();
      },
      "/forget badge number --yes",
    ]);
    const forgot = text.slice(text.indexOf("  forgot "));
    expect(forgot).toContain(`original file ${file} NOT erased: memory ${other} still uses it`);
    expect(forgot).toContain("The original file named above is kept.");
    // The fact alone was made from no file.
    expect(forgot.match(/ verified/gu)).toHaveLength(1);
    expect(forgot.match(/ unverified/gu)).toHaveLength(1);
    expect(vaultFiles()).toHaveLength(2);
    expect(readFileSync(path.join(workspace, file), "utf8")).toBe(PDF);
  }, 60_000);

  it("gives the receipt of omega memory delete --erase with --json, and no file name", async () => {
    let file = "";
    let other = "";
    const text = await lineChat(
      [
        `/ingest ${document}`,
        `/remember ${FACT}`,
        async () => {
          [file] = vaultFiles() as [string];
          other = await useItElsewhere();
        },
        "/forget badge number --yes",
      ],
      { args: ["--json"] },
    );
    const [answer] = answers(text, "/forget badge number --yes");
    expect(answer).toMatchObject({
      erased: [
        { content: FACT, verified: true },
        {
          verified: false,
          mediaFiles: [
            {
              folder: path.dirname(file),
              files: 1,
              recordIds: [expect.any(String)],
              erased: false,
              reason: `memory ${other} still uses it`,
            },
          ],
        },
      ],
    });
    expect(JSON.stringify(answer)).not.toContain(hashOf(file));
    expect(JSON.stringify(answer)).not.toContain(root);
  }, 60_000);

  it("reads the store --memory-store names", async () => {
    const store = path.join(root, "elsewhere", "facts.json");
    mkdirSync(path.dirname(store));
    const text = await lineChat(
      [`/ingest ${document}`, `/remember ${FACT}`, "/forget badge number --yes"],
      { args: ["--memory-store", store] },
    );
    expect(text).toContain("erased\n");
    expect(vaultFiles()).toEqual([]);
  }, 60_000);

  it("erases the file when the chat routes its memories to another file", async () => {
    const routed = path.join(workspace, ".omega", "routed.json");
    mkdirSync(path.dirname(routed));
    writeFileSync(
      path.join(workspace, ".omega", "chat.config.json"),
      JSON.stringify({
        memory: { backends: [{ type: "file", path: ".omega/routed.json", scopes: ["workspace"] }] },
      }),
    );
    recordDirectoryTrustDecision({
      workspaceRoot: workspace,
      decision: "trusted",
      sessionId: "test",
      env,
    });
    const text = await lineChat([
      `/ingest ${document}`,
      `/remember ${FACT}`,
      async () => {
        expect(vaultFiles()).toHaveLength(2);
        expect(
          await new FileMemoryStore(routed).list(undefined, { allTenants: true }),
        ).toHaveLength(2);
      },
      "/forget badge number --yes",
    ]);
    expect(text).toContain("forgot 2 fact(s)");
    expect(text).not.toContain("NOT erased");
    expect(vaultFiles()).toEqual([]);
  }, 60_000);

  it("reads a store in the old plain format, and does not convert it", async () => {
    let other = "";
    const text = await lineChat([
      `/ingest ${document}`,
      `/remember ${FACT}`,
      async () => {
        other = await useItElsewhere({ encryption: false });
      },
      "/forget badge number --yes",
    ]);
    expect(text).toContain(`NOT erased: memory ${other} still uses it`);
    expect(vaultFiles()).toHaveLength(2);
    const store = path.join(workspace, ".omega", "memory.json");
    expect(existsSync(`${store}.key`)).toBe(false);
    expect(readFileSync(store, "utf8")).toContain("The visitor desk keeps this scan.");
  }, 60_000);

  it("says nothing about files when none belongs to the memory", async () => {
    const text = await lineChat([`/remember ${FACT}`, "/forget badge number --yes"]);
    expect(text).toContain("forgot 1 fact(s)");
    expect(text).not.toContain("original file");
  }, 60_000);
});

describe("/forget in the full-screen terminal and the original file of an ingested document", () => {
  it("erases the file with its last memory", async () => {
    const { live, ingest } = await tui();
    await ingest();
    await live.rememberUserFact!(FACT);
    const [file] = vaultFiles() as [string];
    const preview = await live.previewForgetUserFact!("badge number");
    expect(preview).toHaveLength(2);
    expect(preview[0]!.files).toContain(`  original file ${file} would be erased`);
    expect(vaultFiles()).toHaveLength(2);

    const gone = await live.forgetUserFact!("badge number");
    expect(vaultFiles()).toEqual([]);
    expect(gone.map(({ verified }) => verified)).toEqual([true, true]);
    expect(gone[0]!.files).toContain(`  original file in ${path.dirname(file)}/ erased`);
  }, 60_000);

  it("does not call a memory verified while its file is kept", async () => {
    const { live, ingest } = await tui();
    await ingest();
    await live.rememberUserFact!(FACT);
    const [file] = vaultFiles() as [string];
    const other = await useItElsewhere();
    const gone = await live.forgetUserFact!("badge number");
    expect(gone.map(({ content, verified }) => [content === FACT, verified])).toEqual([
      [true, true],
      [false, false],
    ]);
    expect(gone[0]!.files?.[0]).toBe(
      `  original file ${file} NOT erased: memory ${other} still uses it`,
    );
    expect(vaultFiles()).toHaveLength(2);
  }, 60_000);
});

describe("the model's forget tool and the original file of an ingested document", () => {
  const surfaces = {
    "line mode": async (model: ForgetModel, between: () => Promise<void>) => {
      await lineChat([`/ingest ${document}`, between, "Please forget it."], { model });
    },
    "the full-screen terminal": async (model: ForgetModel, between: () => Promise<void>) => {
      const { ingest, turn } = await tui(model);
      await ingest();
      await between();
      await turn("Please forget it.");
    },
  };
  for (const [surface, chat] of Object.entries(surfaces)) {
    it(`erases the file with its last memory, in ${surface}`, async () => {
      const model = new ForgetModel();
      let file = "";
      await chat(model, async () => {
        [file] = vaultFiles() as [string];
      });
      expect(file).not.toBe("");
      expect(vaultFiles()).toEqual([]);
      expect(JSON.parse(model.answers[0]!)).toMatchObject({
        ok: true,
        proof: expect.arrayContaining([
          expect.objectContaining({
            verified: true,
            mediaFiles: [expect.objectContaining({ folder: path.dirname(file), erased: true })],
          }),
        ]),
        note: "erased + verified absent",
      });
    }, 60_000);

    it(`tells the model that the file was kept, in ${surface}`, async () => {
      const model = new ForgetModel();
      let other = "";
      await chat(model, async () => {
        other = await useItElsewhere();
      });
      const answer = JSON.parse(model.answers[0]!) as { note: string };
      expect(answer).toMatchObject({
        proof: expect.arrayContaining([
          expect.objectContaining({
            verified: false,
            mediaFiles: [
              expect.objectContaining({ erased: false, reason: `memory ${other} still uses it` }),
            ],
          }),
        ]),
      });
      expect(answer.note).toMatch(/NOT verified absent: original file kept\./u);
      expect(answer.note).not.toContain(VAULT);
      expect(vaultFiles()).toHaveLength(2);
    }, 60_000);
  }
});

describe("a forget over a store the host supplies", () => {
  const scope = { projectId: PROJECT, sessionId: "s-1", agentId: "omega-chat" };
  const ingestInto = async (memory: MemoryStore) => {
    const command = createMemoryIngestSlashCommand({
      memory,
      workspaceRoot: workspace,
      projectId: PROJECT,
      json: false,
      isIncognito: () => false,
      io: { stdout: { write: () => true }, env },
    });
    await command.run(`/ingest ${document}`, {} as never);
    const [record] = await memory.list();
    expect(vaultFiles()).toHaveLength(2);
    return record!;
  };
  const forget = async (memory: MemoryStore, files?: { workspaceRoot: string }) =>
    (await createChatMemoryTools({
      memory,
      workspaceId: PROJECT,
      agentId: "omega-chat",
      ...(files !== undefined ? { files: { ...files, args: [], env } } : {}),
    })
      .find(({ name }) => name === "forget")!
      .execute({ query: "badge number 4417" }, {} as never)) as {
      note: string;
      proof: { verified: boolean; mediaFiles?: { reason?: string }[] }[];
    };

  it("erases the file with its last memory", async () => {
    const memory = new InMemoryMemoryStore();
    await ingestInto(memory);
    const answer = await forget(memory, { workspaceRoot: workspace });
    expect(answer.note).toBe("erased + verified absent");
    expect(vaultFiles()).toEqual([]);
  });

  it("keeps the file when that store holds another memory of it", async () => {
    const memory = new InMemoryMemoryStore();
    const { metadata } = await ingestInto(memory);
    await memory.put({
      scope: "workspace",
      workspaceId: "another-project",
      content: "The visitor desk keeps this scan.",
      tags: [],
      importance: 0.5,
      metadata: metadata!,
    });
    const answer = await forget(memory, { workspaceRoot: workspace });
    expect(answer.proof[0]!.verified).toBe(false);
    expect(vaultFiles()).toHaveLength(2);
  });

  it("says the file is kept when the chat was given no place to look for it", async () => {
    const memory = new InMemoryMemoryStore();
    const record = await ingestInto(memory);
    await memory.put({
      scope: "workspace",
      workspaceId: PROJECT,
      agentId: "omega-chat",
      content: FACT,
      tags: ["user-fact"],
      importance: 0.9,
      metadata: {},
    });
    const report = await forgetUserFactsReport(memory, "badge number", scope);
    expect(report.erased.map(({ verified }) => verified)).toEqual([true, false]);
    expect(report.fileLines).toEqual([
      `  the original file of memory ${record.id} NOT erased: this chat does not erase original files`,
    ]);
    expect(vaultFiles()).toHaveLength(2);
  });

  it("reports the memories as erased and the file as kept when a store cannot be read", async () => {
    const memory = new InMemoryMemoryStore();
    await ingestInto(memory);
    mkdirSync(path.join(workspace, ".omega", "memory.json"));
    const answer = await forget(memory, { workspaceRoot: workspace });
    expect(answer.proof).toHaveLength(1);
    expect(answer.proof[0]!.mediaFiles![0]!.reason).toBe(
      "a memory store could not be read, so another memory may use it",
    );
    expect(await memory.list()).toEqual([]);
    expect(vaultFiles()).toHaveLength(2);
  });
});
