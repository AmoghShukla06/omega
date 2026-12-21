import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { saveApprovalRule, loadApprovalRules } from "../approval-rules.js";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { approvalOptionsForRequest } from "./components/approval-keys.js";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent
} from "@omega/core";
import { approvalAuditActor, createLiveTuiController } from "./live-controller.js";
import { approvalEnterDefault } from "./components/approval-default-tier.js";
import type { ChatTuiController, TuiApprovalDenyCause, TuiApprovalRequest, TuiEventHandlers, TuiStatus, TuiTool } from "./types.js";

/**
 * F4 through the REAL live controller: the card the operator sees for an `edit_file` call is built by
 * the gate AND forwarded by the controller's confirm bridge. Before, the bridge forwarded only the
 * command, so even a gate that produced a diff would have shown `edit <path>` with nothing under it.
 */

const SKEPTIC_AGENT_IDS = new Set(["harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier"]);
const SKEPTIC_RESPONSE: ModelResponse = {
  content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}'
};

/** Asks for ONE file change (a surgical edit by default), then answers once it sees the tool result. */
class EditOnceProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;

  constructor(
    private readonly call: { readonly name: string; readonly arguments: JsonObject } = {
      name: "edit_file",
      arguments: { path: "math.ts", oldString: "return a - b;", newString: "return a + b;" }
    }
  ) {}

  private respond(request: ModelRequest): ModelResponse {
    if (SKEPTIC_AGENT_IDS.has(request.agent.id)) return SKEPTIC_RESPONSE;
    if (request.messages.some((message) => message.role === "tool" && message.toolCallId === "edit-1")) {
      return { content: "edit fixture completed." };
    }
    return {
      content: "",
      toolCalls: [{ id: "edit-1", name: this.call.name, arguments: this.call.arguments }]
    };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.respond(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }
}

function handlers(
  approvals: TuiApprovalRequest[],
  status: Partial<TuiStatus>[],
  onApproval: (request: TuiApprovalRequest) => void,
  tools: TuiTool[] = []
): TuiEventHandlers {
  return {
    onMessage: () => {},
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: (tool) => { tools.push(tool); },
    onThinking: () => {},
    onStatus: (next) => status.push(next),
    onApproval: (request) => {
      approvals.push(request);
      onApproval(request);
    },
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {}
  };
}

describe("live controller — edit approval card (F4)", () => {
  let ws: string | undefined;
  let controller: ChatTuiController | undefined;
  afterEach(async () => {
    if (controller !== undefined) {
      await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
      controller = undefined;
    }
    if (ws !== undefined) {
      await rm(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
      ws = undefined;
    }
  });

  it("forwards the diff and offers once, allow-edits-this-session or deny — never a saved rule keyed on a file name", async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-approval-card-"));
    execFileSync("git", ["-C", ws, "init", "--quiet"], { stdio: "ignore" });
    const original = "export function add(a: number, b: number): number {\n  return a - b;\n}\n";
    await writeFile(path.join(ws, "math.ts"), original);

    const approvals: TuiApprovalRequest[] = [];
    const status: Partial<TuiStatus>[] = [];
    const live = createLiveTuiController({
      io: { provider: new EditOnceProvider(), memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: ws
    });
    controller = live;
    await live.start(handlers(approvals, status, (request) => { live.resolveApproval(request.id, "deny"); }));
    live.setWorkflowMode?.("direct");
    live.submit("fix the subtraction in add");

    await vi.waitFor(() => {
      expect(status.some((frame) => frame.busy === false && frame.settledTurn === true)).toBe(true);
    }, { timeout: 20_000 });

    expect(approvals).toHaveLength(1);
    const card = approvals[0]!;
    expect(card.command).toBe("edit math.ts");
    expect(card.kind).toBe("file_edit");
    expect(card.factor).toBe("file_edit");
    expect(card.detail).toContain("-  return a - b;");
    expect(card.detail).toContain("+  return a + b;");
    // X07 — `session` here is the session's auto-edit switch; `always` (a rule keyed on a file name) never.
    expect(card.allowedDecisions).toEqual(["deny", "once", "session"]);
    expect(card.allowPermanent).toBe(false);
    // Tiered default: the gate placed the edit inside the workspace, so the card may open on "once".
    expect(card.workspaceContained).toBe(true);
    // …and it came from THIS process's gate — the only source a `once` default trusts.
    expect(card.fromLocalGate).toBe(true);
    expect(approvalEnterDefault(card)).toBe("once");
    // Denied ⇒ nothing was written.
    expect(await readFile(path.join(ws, "math.ts"), "utf8")).toBe(original);
  }, 30_000);

  it("omits the project-rule choice for a git_destructive_local command card", async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-approval-card-"));
    execFileSync("git", ["-C", ws, "init", "--quiet"], { stdio: "ignore" });
    await writeFile(path.join(ws, "fixture.txt"), "preserve fixture\n");
    const approvals: TuiApprovalRequest[] = [];
    const status: Partial<TuiStatus>[] = [];
    const live = createLiveTuiController({
      io: {
        provider: new EditOnceProvider({ name: "terminal_exec", arguments: { command: "git", args: ["clean", "-fd"] } }),
        memory: new InMemoryMemoryStore(), workspace: ws
      },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"], workspaceRoot: ws,
    });
    controller = live;
    await live.start(handlers(approvals, status, (request) => live.resolveApproval(request.id, "deny")));
    live.setWorkflowMode?.("direct");
    live.submit("ask me about the fixture cleanup");
    await vi.waitFor(() => expect(status.some((frame) => frame.busy === false && frame.settledTurn === true)).toBe(true), { timeout: 20_000 });
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({ factor: "git_destructive_local", allowPermanent: false });
    expect(approvalOptionsForRequest(approvals[0]!)).toEqual(["deny", "once", "session"]);
    expect(approvalEnterDefault(approvals[0]!)).toBe("deny");
    expect(await readFile(path.join(ws, "fixture.txt"), "utf8")).toBe("preserve fixture\n");
  }, 30_000);

  it("audits a timed-out or interrupted approval as the system, not the operator", () => {
    expect(approvalAuditActor(undefined)).toBe("operator");
    expect(approvalAuditActor("timed_out")).toBe("system");
    expect(approvalAuditActor("interrupted")).toBe("system");
  });

  // Honest decline copy, end to end: what the card's answer was is what the model and the tool card
  // are told — the operator's deny, or no answer at all (here: the unattended auto-deny timer).
  it.each([
    [undefined, "you chose deny on its approval card", "operator"],
    ["timed_out", "its approval card got no answer", "no_answer"]
  ] as const)("a deny with cause %s reads as %s", async (cause: TuiApprovalDenyCause | undefined, cardCopy, refusedBy) => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-approval-card-"));
    execFileSync("git", ["-C", ws, "init", "--quiet"], { stdio: "ignore" });
    await writeFile(path.join(ws, "math.ts"), "export function add(a: number, b: number): number {\n  return a - b;\n}\n");
    const provider = new EditOnceProvider();
    const seen: string[] = [];
    const recording: ModelProvider = {
      id: provider.id,
      supports: provider.supports,
      generate: async (request) => {
        seen.push(...request.messages.filter((message) => message.role === "tool").map((message) => String(message.content)));
        return provider.generate(request);
      },
      stream: (request) => {
        seen.push(...request.messages.filter((message) => message.role === "tool").map((message) => String(message.content)));
        return provider.stream(request);
      }
    };
    const approvals: TuiApprovalRequest[] = [];
    const status: Partial<TuiStatus>[] = [];
    const tools: TuiTool[] = [];
    const live = createLiveTuiController({
      io: { provider: recording, memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: ws
    });
    controller = live;
    await live.start(handlers(approvals, status, (request) => {
      if (cause === undefined) live.resolveApproval(request.id, "deny");
      else live.resolveApproval(request.id, "deny", cause);
    }, tools));
    live.setWorkflowMode?.("direct");
    live.submit("fix the subtraction in add");
    await vi.waitFor(() => {
      expect(status.some((frame) => frame.busy === false && frame.settledTurn === true)).toBe(true);
    }, { timeout: 20_000 });

    const card = tools.filter((tool) => tool.name === "edit_file").at(-1);
    expect(card?.output ?? "").toContain(cardCopy);
    expect(seen.some((content) => content.includes(`"refusedBy":"${refusedBy}"`))).toBe(true);
  }, 30_000);

  // Review finding — a file_write card looked like the edit card (same kind, same diff) but offered
  // session and always on the label `write <path>`; "always" saved a durable rule for that text, which
  // can only ever match a terminal_exec command line. Both edit-style cards offer the same three answers:
  // once, allow edits this session (X07), or deny — never always.
  it("a file_write card offers once, allow-edits-this-session or deny, like an edit", async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-approval-card-"));
    execFileSync("git", ["-C", ws, "init", "--quiet"], { stdio: "ignore" });
    const original = "alpha\nbeta\n";
    await writeFile(path.join(ws, "notes.md"), original);

    const approvals: TuiApprovalRequest[] = [];
    const status: Partial<TuiStatus>[] = [];
    const live = createLiveTuiController({
      io: {
        provider: new EditOnceProvider({ name: "file_write", arguments: { path: "notes.md", content: "alpha\ngamma\n" } }),
        memory: new InMemoryMemoryStore(),
        workspace: ws
      },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: ws
    });
    controller = live;
    await live.start(handlers(approvals, status, (request) => { live.resolveApproval(request.id, "deny"); }));
    live.setWorkflowMode?.("direct");
    live.submit("replace beta with gamma in the notes");

    await vi.waitFor(() => {
      expect(status.some((frame) => frame.busy === false && frame.settledTurn === true)).toBe(true);
    }, { timeout: 20_000 });

    expect(approvals).toHaveLength(1);
    const card = approvals[0]!;
    expect(card.command).toBe("write notes.md");
    expect(card.kind).toBe("file_edit");
    expect(card.detail).toContain("+gamma");
    expect(card.allowedDecisions).toEqual(["deny", "once", "session"]);
    expect(card.allowPermanent).toBe(false);
    expect(await readFile(path.join(ws, "notes.md"), "utf8")).toBe(original);
  }, 30_000);

  // X07 (LOOP-12, PAR-16) — the card's "allow edits this session" is the session's auto-edit posture,
  // exactly what Shift+Tab and `/mode auto-edit` set: the edit is applied, the HUD mode reads auto-edit,
  // the transcript says so, and the next edit in the session does not ask.
  it("allow edits this session applies the edit and switches the session to auto-edit, like Shift+Tab", async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-approval-card-"));
    execFileSync("git", ["-C", ws, "init", "--quiet"], { stdio: "ignore" });
    await writeFile(path.join(ws, "math.ts"), "export function add(a: number, b: number): number {\n  return a - b;\n}\n");
    const approvals: TuiApprovalRequest[] = [];
    const status: Partial<TuiStatus>[] = [];
    const messages: string[] = [];
    const live = createLiveTuiController({
      io: { provider: new EditOnceProvider(), memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: ws
    });
    controller = live;
    const h = handlers(approvals, status, (request) => { live.resolveApproval(request.id, "session"); });
    await live.start({ ...h, onMessage: (message) => { messages.push(message.text); } });
    live.setWorkflowMode?.("direct");
    expect(live.permissionMode?.()).toBe("default");
    live.submit("fix the subtraction in add");
    await vi.waitFor(() => {
      expect(status.some((frame) => frame.busy === false && frame.settledTurn === true)).toBe(true);
    }, { timeout: 20_000 });

    expect(approvals).toHaveLength(1);
    expect(await readFile(path.join(ws, "math.ts"), "utf8")).toContain("return a + b;");
    expect(live.permissionMode?.()).toBe("auto-edit");
    expect(status.some((frame) => frame.mode === "auto-edit")).toBe(true);
    expect(messages).toContain("permission mode → auto-edit — file edits auto-approved; delete & shell still ask");
  }, 30_000);

  it("allow edits this session on a command card never changes the permission mode", async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-approval-card-"));
    execFileSync("git", ["-C", ws, "init", "--quiet"], { stdio: "ignore" });
    execFileSync("mkdir", [path.join(ws, "sub")], { stdio: "ignore" });
    const approvals: TuiApprovalRequest[] = [];
    const status: Partial<TuiStatus>[] = [];
    const live = createLiveTuiController({
      io: {
        provider: new EditOnceProvider({ name: "shell", arguments: { command: "chmod -R 777 sub" } }),
        memory: new InMemoryMemoryStore(),
        workspace: ws
      },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: ws
    });
    controller = live;
    await live.start(handlers(approvals, status, (request) => { live.resolveApproval(request.id, "session"); }));
    live.setWorkflowMode?.("direct");
    live.submit("open up the sub directory");
    await vi.waitFor(() => {
      expect(status.some((frame) => frame.busy === false && frame.settledTurn === true)).toBe(true);
    }, { timeout: 20_000 });
    expect(approvals.length).toBeGreaterThan(0);
    expect(approvals[0]!.kind).toBeUndefined();
    expect(live.permissionMode?.()).toBe("default");
  }, 30_000);
});


describe("DX8-CORE-01 deletes always ask through the real controller", () => {
  let home: string;
  let workspace: string;
  let live: ChatTuiController | undefined;
  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "omega-delete-home-"));
    workspace = await mkdtemp(path.join(tmpdir(), "omega-delete-workspace-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("OMEGA_HOME", path.join(home, "omega"));
    vi.stubEnv("OMEGA_BRAIN_DIR", path.join(home, "brain"));
    execFileSync("git", ["-C", workspace, "init", "--quiet"], { stdio: "ignore" });
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "fixture-trust" });
  });
  afterEach(async () => {
    await (live?.shutdown?.() ?? Promise.resolve(live?.stop()));
    live = undefined;
    vi.unstubAllEnvs();
    await rm(workspace, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });

  it.each(["same path", "different path", "earlier session"] as const)("a saved delete rule cannot suppress the card: %s", async (scenario) => {
    let target = "note.txt";
    const provider: ModelProvider = {
      id: "fixture", supports: ["text"],
      async generate(request) {
        if (SKEPTIC_AGENT_IDS.has(request.agent.id)) return SKEPTIC_RESPONSE;
        const lastUser = request.messages.map((m) => m.role).lastIndexOf("user");
        if (request.messages.slice(lastUser + 1).some((m) => m.role === "tool")) return { content: "delete fixture completed." };
        return { content: "", toolCalls: [{ id: `delete-${lastUser}`, name: "file_delete", arguments: { path: target } }] };
      },
    };
    if (scenario === "earlier session") {
      saveApprovalRule({ workspaceRoot: workspace, pattern: "delete note.txt", sessionId: "old-session" });
    }
    const approvals: TuiApprovalRequest[] = [];
    const status: Partial<TuiStatus>[] = [];
    let decision: "once" | "deny" = scenario === "earlier session" ? "deny" : "once";
    live = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace, env: process.env },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"], workspaceRoot: workspace,
    });
    await live.start(handlers(approvals, status, (request) => { live!.resolveApproval(request.id, decision); }));
    live.setWorkflowMode?.("direct");
    const runDelete = async () => {
      status.length = 0;
      live!.submit(`delete ${target}`);
      await vi.waitFor(() => expect(status.some((s) => s.busy === false && s.settledTurn === true)).toBe(true), { timeout: 20_000 });
    };
    await writeFile(path.join(workspace, target), "original contents\n");
    if (scenario !== "earlier session") {
      await runDelete();
      expect(existsSync(path.join(workspace, target))).toBe(false); // once still executes
      saveApprovalRule({ workspaceRoot: workspace, pattern: "delete note.txt", sessionId: "fixture-session" });
      if (scenario === "different path") target = "other.txt";
      await writeFile(path.join(workspace, target), "replacement contents\n");
      decision = "deny";
    }
    expect(loadApprovalRules(workspace).chainOk).toBe(true);
    await runDelete();
    expect.soft(approvals).toHaveLength(scenario === "earlier session" ? 1 : 2);
    for (const card of approvals) {
      expect.soft(card.allowedDecisions).toEqual(["deny", "once"]);
      expect.soft(card.allowPermanent).toBe(false);
      expect.soft(approvalOptionsForRequest(card)).toEqual(["deny", "once"]);
    }
    expect(existsSync(path.join(workspace, target))).toBe(true); // deny preserves the new bytes
    expect(await readFile(path.join(workspace, target), "utf8")).toBe(scenario === "earlier session" ? "original contents\n" : "replacement contents\n");
  }, 60_000);
});
