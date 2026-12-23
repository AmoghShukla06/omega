import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { InMemoryDurableRunStore, InMemoryMemoryStore, InMemoryTraceSink, type ToolCall, type TraceEvent } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RedactedSecret } from "../../connect/redacted-secret.js";
import { OmegaProviderStore } from "../../providers/provider-store.js";
import { resolveMemoryStorePath } from "../agent-runtime.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus, TuiTool } from "./types.js";

/**
 * `omega chat` masks a secret in a tool result before the model reads it (`redactToolResultSecrets`), and the
 * TUI says so. At 8c31dd53 the screen recorded `tool.result.redacted` and nothing in the CLI read it, so the demo's
 * secret step read as the model's own choice. One system line under the tool's card names how many secrets were
 * masked, where, and the detector, and no value.
 *
 * The fake token is built from parts at test time; no piece of it is in a test name or a message.
 */

const BODY = ["Q7mZ", "r2Vx", "K9pL", "w4Tn", "H8sB", "e3Yc", "J6uD", "f5Rg", "N1kW"].join("");
const SECOND_BODY = ["T3nV", "b8Qe", "Z1xC", "m6Rw", "P4kS", "y9Fd", "L2hJ", "u7Gt", "A5oE"].join("");
const token = (body: string) => "gh" + "p_" + body;
/** Every six-character window of each body: a transcript or request holding any of them leaked a piece. */
const PIECES = [BODY, SECOND_BODY].flatMap((body) => Array.from({ length: body.length - 5 }, (_, index) => body.slice(index, index + 6)));
const leakedPieces = (text: string) => PIECES.filter((piece) => text.includes(piece));

const SKEPTIC =
  'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}';
const SIDE_AGENTS = ["harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier"];

type Logged = { readonly kind: "tool"; readonly tool: TuiTool } | { readonly kind: "message"; readonly message: TuiMessage };

/** A scripted model: one tool call (`name`, `args`) on the first request, then a short answer. Keeps every request. */
function scripted(call: { readonly id: string; readonly name: string; readonly arguments: Record<string, unknown> }, answer = "Done.") {
  const requests: string[] = [];
  const provider = functionModel({
    id: "fixture",
    stream: true,
    respond(request) {
      requests.push(JSON.stringify(request));
      if (SIDE_AGENTS.includes(request.agent.id)) return SKEPTIC;
      const called = request.messages.some((message) => message.role === "tool");
      return called ? answer : { toolCalls: [{ id: call.id, name: call.name as ToolCall["name"], arguments: call.arguments as ToolCall["arguments"] }] };
    }
  });
  return { provider, requests };
}

describe("the TUI line under a tool card when the secret screen masked its result", () => {
  let workspace: string;
  let controller: ChatTuiController | undefined;
  let traced: TraceEvent[];
  beforeEach(async () => {
    workspace = await mkdtemp(path.join(tmpdir(), "omega-tui-secretnotice-"));
    execFileSync("git", ["-C", workspace, "init", "--quiet"], { stdio: "ignore" });
    const env = { HOME: workspace, OMEGA_HOME: path.join(workspace, ".omega"), OMEGA_BRAIN_DIR: path.join(workspace, "brain") };
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    traced = [];
    const record = InMemoryTraceSink.prototype.record;
    // `/why`'s per-turn sink records the same event objects again, so each event is kept once.
    vi.spyOn(InMemoryTraceSink.prototype, "record").mockImplementation(function (this: InMemoryTraceSink, event: TraceEvent) {
      if (!traced.includes(event)) traced.push(event);
      return record.call(this, event);
    });
  });
  afterEach(async () => {
    if (controller?.shutdown !== undefined) await controller.shutdown();
    else controller?.stop();
    controller = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });

  async function drive(provider: ReturnType<typeof scripted>["provider"], options: { readonly memory?: InMemoryMemoryStore; readonly storedSession?: true; readonly prompt?: string } = {}) {
    const log: Logged[] = [];
    const status: Partial<TuiStatus>[] = [];
    const handlers: TuiEventHandlers = {
      onMessage: (message) => log.push({ kind: "message", message }),
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: (tool) => log.push({ kind: "tool", tool }),
      onThinking: () => {},
      onStatus: (item) => status.push(item),
      onApproval: (request) => controller?.resolveApproval(request.id, "once"),
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {}
    };
    controller = createLiveTuiController({
      io: {
        provider,
        ...(options.memory !== undefined ? { memory: options.memory } : {}),
        ...(options.storedSession === true ? {} : { sessionStore: new InMemoryDurableRunStore() }),
        workspace,
        env: { HOME: workspace, OMEGA_HOME: path.join(workspace, ".omega"), OMEGA_BRAIN_DIR: path.join(workspace, "brain") }
      },
      args: ["--model", "fixture", "--brain-dir", path.join(workspace, "brain"), "--no-society-auto"],
      workspaceRoot: workspace
    });
    await controller.start(handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit(options.prompt ?? "Read handbook.md and tell me what section 3 says.");
    await vi.waitFor(() => expect(status.filter((item) => item.settledTurn === true).length).toBe(1), { timeout: 30_000 });
    const messages = log.flatMap((entry) => (entry.kind === "message" ? [entry.message] : []));
    const transcript = JSON.stringify(log);
    return { log, messages, transcript, settledTurns: () => status.filter((item) => item.settledTurn === true).length };
  }

  const secretLines = (messages: readonly TuiMessage[]) =>
    messages.filter((message) => message.role === "system" && /secrets? (?:masked|-named field)|secret-named fields? masked/.test(message.text)).map((message) => message.text);

  /** The first message logged after the Read card settled, and that card. */
  function afterReadCard(log: readonly Logged[]) {
    const settledRead = (entry: Logged) => entry.kind === "tool" && entry.tool.name === "file_read" && entry.tool.state !== "running" && entry.tool.state !== "queued";
    const cardIndex = log.length - 1 - [...log].reverse().findIndex(settledRead);
    const next = log.slice(cardIndex + 1).find((entry) => entry.kind === "message");
    return { cardIndex, next: next?.kind === "message" ? next.message : undefined };
  }

  it("base check: a file_read of a token file records one tool.result.redacted event for the call", async () => {
    await writeFile(path.join(workspace, "handbook.md"), `# Handbook\n\n## 3. Deploys\n\nThe deploy token is ${token(BODY)} and rotates monthly.\n`);
    const { provider } = scripted({ id: "call-read-1", name: "file_read", arguments: { path: "handbook.md" } });
    await drive(provider);
    const redacted = traced.filter((event) => event.kind === "tool.result.redacted" && event.data.callId === "call-read-1");
    expect(redacted).toHaveLength(1);
    expect(redacted[0]!.data.redactions).toBeGreaterThanOrEqual(1);
    expect(leakedPieces(JSON.stringify(traced.filter((event) => event.kind === "tool.result.redacted")))).toEqual([]);
  }, 60_000);

  it("(i) a Read of a file holding one token adds the line right after the Read card, and no request or transcript holds a piece of it", async () => {
    await writeFile(path.join(workspace, "handbook.md"), `# Handbook\n\n## 3. Deploys\n\nThe deploy token is ${token(BODY)} and rotates monthly.\n`);
    const { provider, requests } = scripted({ id: "call-read-1", name: "file_read", arguments: { path: "handbook.md" } });
    const { log, messages, transcript } = await drive(provider);

    expect(secretLines(messages)).toEqual(["1 secret masked in handbook.md before the model saw it (github-token)"]);
    const { cardIndex, next } = afterReadCard(log);
    expect(cardIndex).toBeGreaterThanOrEqual(0);
    expect(next).toMatchObject({ role: "system", text: "1 secret masked in handbook.md before the model saw it (github-token)" });
    expect(requests.some((request) => request.includes("[REDACTED:secret.github-token]"))).toBe(true);
    expect(leakedPieces(requests.join("\n"))).toEqual([]);
    expect(leakedPieces(transcript)).toEqual([]);
  }, 60_000);

  it("(ii) two tokens in one line count as two secrets", async () => {
    await writeFile(path.join(workspace, "handbook.md"), `deploy ${token(BODY)} and backup ${token(SECOND_BODY)}\n`);
    const { provider, requests } = scripted({ id: "call-read-2", name: "file_read", arguments: { path: "handbook.md" } });
    const { messages, transcript } = await drive(provider);

    expect(secretLines(messages)).toEqual(["2 secrets masked in handbook.md before the model saw it (github-token)"]);
    expect(leakedPieces(requests.join("\n"))).toEqual([]);
    expect(leakedPieces(transcript)).toEqual([]);
  }, 60_000);

  it("(iii) GUARD: a Read of a file with no secret adds no line", async () => {
    await writeFile(path.join(workspace, "handbook.md"), "# Handbook\n\n## 3. Deploys\n\nDeploys run on Fridays.\n");
    const { provider } = scripted({ id: "call-read-3", name: "file_read", arguments: { path: "handbook.md" } });
    const { messages } = await drive(provider);

    expect(secretLines(messages)).toEqual([]);
    expect(traced.filter((event) => event.kind === "tool.result.redacted")).toHaveLength(0);
  }, 60_000);

  it("the saved copy of a long tool output masks a key this process holds, whatever its shape", async () => {
    const held = `${BODY}${SECOND_BODY}`;
    vi.stubEnv("MISTRAL_API_KEY", held);
    const plain = `line ${"of ordinary output ".repeat(3)}\n`.repeat(275);
    await writeFile(path.join(workspace, "handbook.md"), `the service answered with ${held} today\n${plain}`);
    const { provider } = scripted({ id: "call-shell-1", name: "file_read", arguments: { path: "handbook.md" } });
    const { log } = await drive(provider);

    const card = [...log].reverse().find((entry) => entry.kind === "tool" && entry.tool.outputPath !== undefined);
    const outputPath = card?.kind === "tool" ? card.tool.outputPath : undefined;
    expect(outputPath).toBeDefined();
    const saved = await readFile(outputPath!, "utf8");
    expect(saved).toContain("the service answered with [redacted] today");
    expect(saved.length).toBeGreaterThan(16_384);
    expect(leakedPieces(saved)).toEqual([]);
    expect(await readdir(path.dirname(outputPath!))).toHaveLength(1);
  }, 60_000);

  it("masks the keys saved with `omega providers add` in the saved output and the session files: in use, unused, and added while it is open", async () => {
    const env = { HOME: workspace, OMEGA_HOME: path.join(workspace, ".omega") };
    const add = async (label: string, value: string) =>
      await new OmegaProviderStore({ env }).addAccount({
        providerId: "fixture-host", label, authMethod: "api-key", material: { kind: "api-key", secret: new RedactedSecret(value, label) }
      });
    const [inUse, unused, later] = ["a1", "b2", "c3"].map((start) => `${start}7f3a9c2e5d8b1064a7f3c9e2d5b80`) as [string, string, string];
    await add("in use", inUse);
    await add("unused", unused);
    const plain = `line ${"of ordinary output ".repeat(3)}\n`.repeat(275);
    const handbook = async (line: string) => await writeFile(path.join(workspace, "handbook.md"), `${line}\n${plain}`);
    await handbook(`first ${inUse} second ${unused}`);
    let calls = 0;
    let turns = 1;
    const provider = functionModel({
      id: "fixture",
      stream: true,
      respond(request) {
        if (SIDE_AGENTS.includes(request.agent.id)) return SKEPTIC;
        if (calls === turns) return "Done.";
        calls += 1;
        return { toolCalls: [{ id: `call-shell-${calls}`, name: "file_read" as ToolCall["name"], arguments: { path: "handbook.md" } }] };
      }
    });
    const sessions = path.join(workspace, ".omega", "chat-sessions.v2");
    /** The session files (records, their index, saved tool output) that hold `value`. */
    const holding = async (value: string): Promise<string[]> => {
      const found: string[] = [];
      for (const entry of await readdir(sessions, { recursive: true, withFileTypes: true })) {
        const file = path.join(entry.parentPath, entry.name);
        if (entry.isFile() && (await readFile(file, "utf8")).includes(value)) found.push(path.relative(sessions, file));
      }
      return found;
    };
    const { log, settledTurns } = await drive(provider, { storedSession: true, prompt: `Why did staging refuse ${inUse}? Read handbook.md.` });
    const saved = () => log.flatMap((entry) => (entry.kind === "tool" && entry.tool.outputPath !== undefined ? [entry.tool.outputPath] : []));
    const [first] = saved();
    expect(await readFile(first!, "utf8")).toContain("first [redacted] second [redacted]\n");

    await add("added later", later);
    await handbook(`first ${inUse} second ${unused} third ${later}`);
    turns = 2;
    controller!.submit(`Read it again. Why did staging refuse ${later}?`);
    await vi.waitFor(() => expect(settledTurns()).toBe(2), { timeout: 30_000 });
    expect(await readFile(saved().at(-1)!, "utf8")).toContain("first [redacted] second [redacted] third [redacted]");
    expect(saved().at(-1)).not.toBe(first);
    await controller!.shutdown?.();
    expect(await holding("Why did staging refuse [redacted]?")).toContain("index.json");
    expect(await holding("third [redacted]")).not.toEqual([]);
    expect(await holding(inUse)).toEqual([]);
    expect(await holding(unused)).toEqual([]);
    expect(await holding(later)).toEqual([]);
  }, 90_000);

  const storedLines = (messages: readonly TuiMessage[]) =>
    messages.filter((message) => message.role === "system" && message.text.startsWith("memory: stored with")).map((message) => message.text);

  it("(iv) a remember whose fact holds a masked span adds the stored-with line after the turn", async () => {
    const memory = new InMemoryMemoryStore();
    const { provider } = scripted({ id: "call-remember-1", name: "remember", arguments: { fact: "Section 3: the deploy token is [REDACTED:secret.github-token]; it rotates monthly." } }, "Saved.");
    const { messages } = await drive(provider, { memory });

    expect(storedLines(messages)).toEqual(["memory: stored with 1 secret masked (github-token)"]);
    expect((await memory.list()).map((record) => record.content)).toContain("Section 3: the deploy token is [REDACTED:secret.github-token]; it rotates monthly.");
  }, 60_000);

  it("(iv) GUARD: a remember of plain text adds no stored-with line", async () => {
    const memory = new InMemoryMemoryStore();
    const { provider } = scripted({ id: "call-remember-2", name: "remember", arguments: { fact: "Section 3: deploys run on Fridays." } }, "Saved.");
    const { messages } = await drive(provider, { memory });

    expect(storedLines(messages)).toEqual([]);
  }, 60_000);

  it("(vii) GUARD: a remember of a raw token on the chat's default store keeps the base outcome and adds no stored-with line", async () => {
    const { provider } = scripted({ id: "call-remember-3", name: "remember", arguments: { fact: `The deploy token is ${token(BODY)}` } }, "Saved.");
    const { log, messages, transcript } = await drive(provider);

    expect(storedLines(messages)).toEqual([]);
    expect(secretLines(messages)).toEqual([]);
    // The base outcome (recorded at 8c31dd53): the default store's gate refuses the secret, so the call fails and
    // nothing is stored.
    const card = [...log].reverse().find((entry) => entry.kind === "tool" && entry.tool.name === "remember");
    expect(card?.kind === "tool" ? card.tool.state : undefined).toBe("failed");
    const storePath = resolveMemoryStorePath(["--model", "fixture", "--brain-dir", path.join(workspace, "brain"), "--no-society-auto"], workspace);
    const stored = await readFile(storePath, "utf8").catch(() => "");
    expect(leakedPieces(stored)).toEqual([]);
    expect(leakedPieces(transcript)).toEqual([]);
  }, 60_000);
});
