import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Message, RunOutput } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { CHAT_PLAN_KIND, ChatPlanParseError, type ChatPlan } from "../chat-plan.js";
import { adoptChatPlanFile, chatPlanContextMessage, chatPlanFilePath, ensureChatPlanContext, isChatPlanContextMessage, loadChatPlanFile, openChatPlanInEditor, parseChatPlanMarkdown, renderChatPlanMarkdown, saveChatPlanFile, saveChatPlanProposal } from "./plan-file.js";
import { createPlanSlashCommand, type PlanSlashCommandInput } from "./plan-surface.js";
import type { ChatCommandIo } from "./types.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function env(): NodeJS.ProcessEnv {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-plan-file-"));
  roots.push(root);
  return { HOME: root, OMEGA_HOME: path.join(root, "omega") };
}

const plan: ChatPlan = {
  kind: CHAT_PLAN_KIND,
  goal: "rename the retry budget",
  summary: "two edits",
  steps: [
    { id: 1, title: "Find every use", intent: "list the call sites", risk: "low", reversible: true, reversibility: "read only" },
    { id: 2, title: "Rename it", intent: "edit the module", risk: "high", reversible: false, reversibility: "rewrites files", preview: "sed -i s/a/b/ x.ts" }
  ]
};

describe("plan file", () => {
  it("round-trips a plan through its Markdown form", () => {
    expect(parseChatPlanMarkdown(renderChatPlanMarkdown(plan))).toEqual(plan);
  });

  it("reads a hand-edited file: steps renumbered, a dropped step gone, a new step added", () => {
    const edited = renderChatPlanMarkdown(plan)
      .replace(/## 1\. Find every use[\s\S]*?(?=## 2\.)/, "")
      .concat("## 9. Run the tests\n- intent: prove nothing broke\n- risk: moderate\n- reversible: yes\n");
    const parsed = parseChatPlanMarkdown(edited);
    expect(parsed.steps.map((step) => [step.id, step.title, step.risk])).toEqual([[1, "Rename it", "high"], [2, "Run the tests", "moderate"]]);
    expect(parsed.steps[0]!.preview).toBe("sed -i s/a/b/ x.ts");
  });

  it("refuses a file that is no longer a plan", () => {
    expect(() => parseChatPlanMarkdown("just notes")).toThrow(ChatPlanParseError);
    expect(() => parseChatPlanMarkdown("# Plan: x\n")).toThrow(/no steps/);
    expect(() => parseChatPlanMarkdown("# Plan: x\n## 1. a\n- risk: spicy\n")).toThrow(/risk "spicy"/);
  });

  it("round-trips dependencies and the resumable checkpoint", () => {
    const withDependencies: ChatPlan = {
      ...plan,
      steps: [
        { ...plan.steps[0]!, dependsOn: [] },
        { ...plan.steps[1]!, dependsOn: [1] }
      ],
      checkpoint: {
        aborted: true,
        steps: [
          { id: 1, title: "Find every use", status: "verified", wave: 1 },
          { id: 2, title: "Rename it", status: "aborted", wave: 2, detail: "stopped" }
        ]
      }
    };
    expect(parseChatPlanMarkdown(renderChatPlanMarkdown(withDependencies))).toEqual(withDependencies);
  });

  it("saves in the workspace's .omega folder per session and opens the editor on it", async () => {
    const e = env();
    const ws = e.HOME!;
    const file = await saveChatPlanFile(plan, "chat/1", ws);
    expect(file).toBe(chatPlanFilePath("chat/1", ws));
    expect(file!.startsWith(path.join(ws, ".omega", "plans"))).toBe(true);
    expect(loadChatPlanFile("chat/1", ws)).toMatchObject({ ok: true, plan });
    const spawned: unknown[] = [];
    const outcome = openChatPlanInEditor(file!, { ...e, EDITOR: "code --wait" }, ((command: string, args: readonly string[], options: { stdio: string }) => {
      spawned.push([command, args, options.stdio]);
      return { status: 0, pid: 1, output: [], stdout: "", stderr: "", signal: null };
    }) as never);
    expect(outcome).toEqual({ ok: true });
    expect(spawned).toEqual([["code", ["--wait", file], "inherit"]]);
    expect(openChatPlanInEditor(file!, { HOME: e.HOME })).toEqual({ ok: false, reason: expect.stringContaining("set $VISUAL or $EDITOR") });
  });

  it("a plan-mode reply never replaces a plan the user drafted or edited", async () => {
    const ws = env().HOME!;
    expect(await saveChatPlanProposal("First idea: rename it.", "rename", "s1", ws)).toBeDefined();
    expect(await saveChatPlanProposal("Better idea: rename and test.", "rename", "s1", ws)).toBeDefined();
    const proposal = loadChatPlanFile("s1", ws);
    expect(proposal).toMatchObject({ ok: true, plan: { summary: "Better idea: rename and test." } });

    // A proposal the user edited (/plan edit) is theirs now.
    writeFileSync(chatPlanFilePath("s1", ws), readFileSync(chatPlanFilePath("s1", ws), "utf8").replace("- intent: Better idea: rename and test.", "- intent: Rename, then run the retry tests."));
    expect(await saveChatPlanProposal("Third idea.", "rename", "s1", ws)).toBeUndefined();
    expect(loadChatPlanFile("s1", ws)).toMatchObject({ ok: true, plan: { steps: [{ intent: "Rename, then run the retry tests." }] } });

    await saveChatPlanFile(plan, "s1", ws);
    expect(await saveChatPlanProposal("What does the retry budget do?", "question", "s1", ws)).toBeUndefined();
    expect(loadChatPlanFile("s1", ws)).toMatchObject({ ok: true, plan });

    writeFileSync(chatPlanFilePath("s1", ws), "# half-edited plan with no steps yet\n");
    expect(await saveChatPlanProposal("Another reply.", "question", "s1", ws)).toBeUndefined();
    expect(readFileSync(chatPlanFilePath("s1", ws), "utf8")).toBe("# half-edited plan with no steps yet\n");
  });

  it("reloads a saved plan into model context and adopts it for a new session", async () => {
    const e = env();
    const ws = e.HOME!;
    expect(await saveChatPlanFile(plan, "old-session", ws)).toBeDefined();
    const history = [{ role: "user", content: "old request" }] as Message[];
    expect(ensureChatPlanContext(history, "old-session", ws).loaded).toBe(true);
    expect(history.filter(isChatPlanContextMessage)).toHaveLength(1);
    expect(history.at(-1)?.content).toContain("rename the retry budget");

    const adopted = await adoptChatPlanFile("old-session", "new-session", ws);
    expect(adopted).toMatchObject({ ok: true, sourceSessionId: "old-session", targetSessionId: "new-session" });
    const newHistory = [chatPlanContextMessage(plan, "new-session", ws)] as Message[];
    expect(ensureChatPlanContext(newHistory, "new-session", ws).loaded).toBe(true);
    expect(newHistory.filter(isChatPlanContextMessage)).toHaveLength(1);
    expect(newHistory[0]?.content).toContain("Session: new-session");
  });
});

describe("/plan with the plan file", () => {
  function harness(e: NodeJS.ProcessEnv, overrides: Partial<PlanSlashCommandInput> = {}) {
    let out = "";
    const io = { env: e, stdout: { write: (text: string) => { out += text; return true; } } } as unknown as ChatCommandIo;
    const history: Message[] = [];
    const ran: string[] = [];
    const draft = JSON.stringify({ summary: plan.summary, steps: plan.steps.map(({ id: _id, ...rest }) => rest) });
    const input: PlanSlashCommandInput = {
      io,
      json: false,
      getHistory: () => history,
      runModel: async (prompt) => {
        if (prompt.startsWith("Execute ONLY this step")) {
          ran.push(prompt.split("\n")[1]!);
          return { content: "done" } as unknown as RunOutput;
        }
        return { content: `\`\`\`json\n${draft}\n\`\`\`` } as unknown as RunOutput;
      },
      confirmStep: async () => "approved",
      persistTranscript: async () => undefined,
      getSessionId: () => "chat-1",
      workspaceRoot: e.HOME!,
      env: e,
      ...overrides
    };
    return { command: createPlanSlashCommand<unknown>(input), output: () => out, ran };
  }

  it("--draft saves the plan without running it; /plan edit opens it, and approval runs the edited file", async () => {
    const e = env();
    const editedTitles: string[] = [];
    const h = harness(e, {
      openEditor: (file) => {
        // The person deletes step 1 in their editor.
        const text = readFileSync(file, "utf8").replace(/## 1\. Find every use[\s\S]*?(?=## 2\.)/, "");
        writeFileSync(file, text);
        editedTitles.push(...parseChatPlanMarkdown(text).steps.map((step) => step.title));
        return { ok: true };
      },
      confirmPlanRun: async () => true
    });
    await h.command.run("/plan rename the retry budget --draft", {} as never);
    expect(h.output()).toContain(`plan saved: ${chatPlanFilePath("chat-1", e.HOME!)}`);
    expect(h.output()).toContain("Not run (--draft).");
    expect(h.ran).toEqual([]);
    await h.command.run("/plan edit", {} as never);
    expect(editedTitles).toEqual(["Rename it"]);
    expect(h.ran).toEqual(["Step 1: Rename it"]);
  });

  it("an edited plan that is declined is saved and not run; /plan run runs the saved file", async () => {
    const e = env();
    const h = harness(e, { openEditor: () => ({ ok: true }), confirmPlanRun: async () => false });
    await h.command.run("/plan rename the retry budget --draft --json", {} as never);
    const first = JSON.parse(h.output().trim().split("\n")[0]!) as { plan: Record<string, unknown> };
    // New keys come last, after the existing receipt fields.
    expect(Object.keys(first.plan)).toEqual(["kind", "goal", "summary", "steps", "file", "ran"]);
    await h.command.run("/plan edit", {} as never);
    expect(h.output()).toContain("Edited plan saved, not run");
    expect(h.ran).toEqual([]);
    await h.command.run("/plan run", {} as never);
    expect(h.ran).toEqual(["Step 1: Find every use", "Step 2: Rename it"]);
  });

  it("where no editor can take the terminal, /plan edit names the file instead; a goal starting with edit is still a goal", async () => {
    const e = env();
    const h = harness(e, { editorAvailable: () => false });
    await h.command.run("/plan edit", {} as never);
    expect(h.output()).toContain("No saved plan");
    await h.command.run("/plan edit the README --draft", {} as never);
    expect(h.output()).toContain("drafting a plan for: edit the README");
    await h.command.run("/plan edit", {} as never);
    expect(h.output()).toContain(`Edit the plan file in your editor: ${chatPlanFilePath("chat-1", e.HOME!)}`);
  });
});
