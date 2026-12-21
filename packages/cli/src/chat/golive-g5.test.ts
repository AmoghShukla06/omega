import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, LocalSandbox, type Message } from "@omega/core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { CHAT_TUI_VALUE_FLAGS, chatLaunchRefusal, maybeRunChatTui } from "../chat-command/tui-routing.js";
import { createContextSlashCommands } from "./context-surface.js";
import { createEvalSlashCommands, runChatEval } from "./eval-surface.js";
import { createExternalPlatformSlashCommands } from "./external-platform-surface.js";
import { createScheduleSlashCommand, runLineModeSchedule } from "./schedule-surface.js";
import { createSessionLifecycleSlashCommands } from "./session-lifecycle-surface.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { parseTaskTreeArgs } from "./task-tree-surface/input.js";
import { createWorkflowModeSlashCommands } from "./workflow-mode-surface.js";
import type { ChatCommandIo } from "./types.js";

// A missing launch refusal must fail at an assertion, never mount a real TUI in the RED run.
vi.mock("./tui/entry.js", () => ({ runChatTui: vi.fn(async () => 0) }));

function capture() {
  const chunks: string[] = [];
  const io: ChatCommandIo = { stdout: { write(value: string) { chunks.push(value); return true; } } };
  return { io, text: () => chunks.join("") };
}

function records(text: string): Array<Record<string, any>> {
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();
  return lines.map((line) => JSON.parse(line) as Record<string, any>);
}

async function workspace(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "g5-regression-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return root;
}

function lifecycle(root: string, json: boolean) {
  const out = capture();
  const history: Message[] = [{ role: "user", content: "fixture" }, { role: "assistant", content: "fixture reply" }];
  const commands = createSessionLifecycleSlashCommands<undefined>({
    io: out.io, json, sessionStore: new InMemoryDurableRunStore(),
    agent: { id: "g5", name: "G5 fixture", instructions: "fixture", model: "echo", sandbox: { mode: "none" } },
    sessionId: "g5-session", sessionRecordId: "g5-record", projectId: "g5-project", workspaceRoot: root,
    history, afterArchive: async () => {}, afterDelete: async () => {}, afterResume: async () => {}
  });
  return { out, history, registry: new ChatSlashRegistry<undefined>().registerAll(commands) };
}

describe("G5 line command regressions", () => {
  it.each([false, true])("CHAT-LINE-001 invalid regex is a recoverable command error json=%s", async (json) => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>().registerAll(createEvalSlashCommands({
      io: out.io, json, getLatestAssistantText: () => "fixture reply"
    }));
    await expect(registry.dispatch("/eval regex [", undefined)).resolves.toBe(true);
    if (json) expect(records(out.text())[0]).toHaveProperty("commandError");
    else expect(out.text()).toContain("/eval");
    await expect(registry.dispatch("/eval contains fixture", undefined)).resolves.toBe(true);
    if (json) expect(records(out.text()).at(-1)).toMatchObject({ eval: { passed: true, score: 1 } });
    else expect(out.text()).toContain("PASS");
  });

  it("CHAT-LINE-001 unexpected reply-reader failures still propagate", () => {
    const out = capture();
    const failure = new Error("fixture reader failure");
    expect(() => runChatEval({ io: out.io, json: true, getLatestAssistantText: () => { throw failure; } }, "/eval regex x")).toThrow(failure);
    expect(out.text()).toBe("");
  });

  it.each([false, true])("CHAT-LINE-002 directory export does not terminate command dispatch json=%s", async (json) => {
    const root = await workspace();
    await mkdir(path.join(root, "directory"));
    const h = lifecycle(root, json);
    await expect(h.registry.dispatch("/export directory", undefined)).resolves.toBe(true);
    if (json) expect(records(h.out.text())[0]).toMatchObject({ export: {
      protocol: "omega-chat-transcript-export/v0", command: "/export", ok: false,
      target: "workspace-file", sessionId: "g5-session", projectId: "g5-project", turns: 1,
      messages: 2, writes: false, path: "directory", modelTurn: false, contentIncluded: false
    } });
    else expect(h.out.text()).toContain("Could not export transcript.");
    await expect(h.registry.dispatch("/export transcript.txt", undefined)).resolves.toBe(true);
    expect(await readFile(path.join(root, "transcript.txt"), "utf8")).toContain("fixture reply");
    expect(h.history).toHaveLength(2);
  });

  it("CHAT-LINE-002 non-directory parent is a local filesystem refusal", async () => {
    const root = await workspace();
    await writeFile(path.join(root, "file"), "preserve");
    const h = lifecycle(root, true);
    await expect(h.registry.dispatch("/export file/child.txt", undefined)).resolves.toBe(true);
    expect(records(h.out.text())[0]).toMatchObject({ export: { ok: false, writes: false } });
    expect(await readFile(path.join(root, "file"), "utf8")).toBe("preserve");
  });

  it.each(["ask", "code", "architect"])("CHAT-LINE-003 global JSON queues /%s and retains receipt fields", async (mode) => {
    const out = capture();
    const ctx = { pendingTurnInput: undefined as string | undefined };
    const command = createWorkflowModeSlashCommands<typeof ctx>({ io: out.io, json: true }).find((candidate) => candidate.name === `/${mode}`)!;
    await command.run(`/${mode} fixture task`, ctx);
    expect(ctx.pendingTurnInput).toContain("fixture task");
    const receipt = records(out.text())[0]!.workflowModePreview;
    expect(receipt).toMatchObject({
      protocol: "omega-chat-workflow-mode-preview/v0", command: `/${mode}`, mode,
      invokedAs: `/${mode} fixture task`, input: "fixture task",
      prompt: { included: false, chars: ctx.pendingTurnInput!.length, sourceBuilder: "buildModePrompt" },
      execution: { status: "queued", modelTurn: true, pendingTurnQueued: true },
      safety: { noShell: false, noWrites: false, noLiveNetwork: false, noSecretReads: false },
      next: { queueTurn: `/${mode} fixture task`, help: `/help ${mode}`, commandsJson: `/commands ${mode} --json` }
    });
  });

  it.each([false, true])("CHAT-LINE-003 inline JSON remains preview-only global=%s", async (json) => {
    for (const line of ["/ask fixture --json", "/ask --json fixture"]) {
      const out = capture();
      const ctx = { pendingTurnInput: undefined as string | undefined };
      await createWorkflowModeSlashCommands<typeof ctx>({ io: out.io, json })[0]!.run(line, ctx);
      expect(ctx.pendingTurnInput).toBeUndefined();
      expect(records(out.text())[0]).toMatchObject({ workflowModePreview: {
        execution: { status: "preview", modelTurn: false, pendingTurnQueued: false },
        safety: { noShell: true, noWrites: true, noLiveNetwork: true, noSecretReads: true }
      } });
    }
  });

  it.each(["/eval", "/eval unknown fixture", "/eval regex", "/eval --json"])("CHAT-LINE-004 evaluation usage is JSON: %s", (line) => {
    const out = capture();
    runChatEval({ io: out.io, json: true, getLatestAssistantText: () => "fixture" }, line);
    expect(records(out.text())).toHaveLength(1);
    expect(records(out.text())[0]).toHaveProperty("commandError");
  });

  it.each(["status", "claude", "codex", "agents"])("CHAT-LINE-004 import %s honors global JSON without an inline flag", async (mode) => {
    const root = await workspace();
    const out = capture();
    const ctx = { pendingTurnInput: undefined as string | undefined };
    const registry = new ChatSlashRegistry<typeof ctx>().registerAll(createContextSlashCommands<typeof ctx>({
      io: out.io, json: true, sandbox: new LocalSandbox(chatSandboxPolicy(root)), pinnedContexts: [],
      persistPinnedContexts: async () => {}, getSnapshot: () => { throw new Error("unused snapshot"); },
      getLatestAssistantMessage: () => "fixture reply"
    }));
    await expect(registry.dispatch(`/import ${mode}`, ctx)).resolves.toBe(true);
    const first = records(out.text());
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ importStatus: { protocol: "omega-chat-import-status/v0", mode } });
    await registry.dispatch(`/import ${mode} --json`, ctx);
    const [global, inline] = records(out.text());
    const { invokedAs: _globalInvocation, ...globalReceipt } = global!.importStatus;
    const { invokedAs: _inlineInvocation, ...inlineReceipt } = inline!.importStatus;
    expect(globalReceipt).toEqual(inlineReceipt);
    expect(ctx.pendingTurnInput).toBeUndefined();
  });

  it.each(["--backend", "--session"])("CHAT-LINE-005 absent, empty and next-flag values are refused: %s", (flag) => {
    for (const args of [[flag], [flag, ""], [flag, "   "], [flag, "--json"], [`${flag}=`], [`${flag}=   `], [flag, "echo", flag]]) {
      expect(chatLaunchRefusal(args, {}), JSON.stringify(args)).toBeDefined();
    }
  });

  it("CHAT-LINE-005 every required value flag is checked, optional continue remains valid", () => {
    for (const flag of CHAT_TUI_VALUE_FLAGS.filter((value) => value !== "--continue")) {
      expect(chatLaunchRefusal([flag], {}), flag).toBeDefined();
    }
    expect(chatLaunchRefusal(["--continue"], {})).toBeUndefined();
    expect(chatLaunchRefusal(["--backend", "echo", "--session", "named"], {})).toBeUndefined();
  });

  it("CHAT-LINE-005 direct TUI routing refuses before mounting and JSON refusal is parseable", async () => {
    const out = capture();
    await expect(maybeRunChatTui(["--tui", "--json", "--session"], out.io)).resolves.toBe(1);
    expect(records(out.text())[0]).toMatchObject({ commandError: { reason: "missing-arguments" } });
  });

  it("CHAT-LINE-006 bare discovery agrees with store-backed scheduling and monitor limits", async () => {
    const root = await workspace();
    const out = capture();
    const command = createScheduleSlashCommand<undefined>({ io: out.io, json: true, workspaceRoot: root, now: () => 0 });
    await command.run("/schedule", undefined);
    const first = records(out.text())[0]!.schedule;
    expect(first).toMatchObject({ available: true, surface: "line-mode", scheduled: false, modelTurn: false });
    for (const key of ["protocol", "available", "surface", "reason", "usage", "openInteractive", "localAlternatives", "scheduled", "modelTurn"]) expect(first).toHaveProperty(key);
    expect(first.reason).toContain("line mode supports in / at / every / on-event");
    const scheduled = JSON.parse(runLineModeSchedule(root, "/schedule in 5m fixture", true, 0));
    expect(scheduled.schedule.scheduled.trigger.kind).toBe("once");
    expect(JSON.parse(runLineModeSchedule(root, "/schedule when-url http://127.0.0.1 fixture", true, 0)).schedule.error).toContain("interactive");
    await command.run("/schedule", undefined);
    expect(records(out.text()).at(-1)!.schedule.available).toBe(true);
    expect(JSON.parse(runLineModeSchedule(root, "/schedule list", true, 0)).schedule.tasks).toHaveLength(1);
  });

  it("CHAT-LINE-006 missing workspace retains the unavailable discovery receipt", async () => {
    const out = capture();
    await createScheduleSlashCommand<undefined>({ io: out.io, json: true }).run("/schedule", undefined);
    expect(records(out.text())[0]).toMatchObject({ schedule: { available: false, scheduled: false } });
  });

  it.each(["/profile", "/image", "/enable", "/disable"])("CHAT-LINE-007 bare retired alias returns guidance without effects: %s", async (name) => {
    for (const json of [false, true]) {
      for (const inline of [false, true]) {
        const out = capture();
        const registry = new ChatSlashRegistry<undefined>().registerAll(createExternalPlatformSlashCommands<undefined>({
          io: out.io, json, workspaceRoot: "/fixture", sessionId: "fixture", projectId: "fixture",
          getModel: () => "echo", getProviderId: () => "echo"
        }));
        await expect(registry.dispatch(`${name}${inline ? " --json" : ""}`, undefined)).resolves.toBe(true);
        if (json || inline) expect(records(out.text())[0]).toMatchObject({ externalPlatform: {
          command: name, status: "guidance-only", requestedArgs: [],
          boundary: { modelTurn: false, runsShell: false, network: false, browserLaunch: false, readsSecrets: false, writes: false, startsServer: false },
          commands: { local: expect.any(Array), external: expect.any(Array) }, next: expect.any(Array)
        } });
        else { expect(out.text().trim()).not.toBe(""); expect(out.text()).not.toContain("missing required argument"); }
      }
    }
  });

  it.each(["run fixture", "drive", "continue"])("DA-001 zero wait is accepted by %s without relaxing other limits", (verb) => {
    const parse = (tail: string) => parseTaskTreeArgs({ json: true }, `/task-tree ${verb} ${tail}`, "/task-tree");
    expect(parse("--wait-ms 0")).toMatchObject({ ok: true, waitMs: 0 });
    expect(parse("--wait-ms 000")).toMatchObject({ ok: true, waitMs: 0 });
    expect(parse("")).toMatchObject({ ok: true });
    expect(parse("--wait-ms 12")).toMatchObject({ ok: true, waitMs: 12 });
    for (const value of ["-1", "1.5", "3x", "1e3", "9007199254740992", "", "--json"]) expect(parse(`--wait-ms ${value}`), value).toMatchObject({ ok: false });
    for (const flag of ["--max-steps", "--max-launches", "--budget-ms"]) expect(parse(`${flag} 0`), flag).toMatchObject({ ok: false });
  });
});
