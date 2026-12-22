/**
 * item 4: the plan file.
 *
 * Every plan `/plan` drafts is saved as Markdown beside the session's own records, in the workspace's Omega
 * folder (`.omega/plans/<session>.md`, one current plan per session; `.omega/` ignores itself in git) so it
 * can be read, edited and run again. `/plan edit` opens it in `$VISUAL`/`$EDITOR`; the
 * edited file is parsed back with the same rules as a drafted plan, and only the edited plan runs once it
 * is approved. A file that no longer parses runs nothing and says why.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CHAT_PLAN_KIND, ChatPlanParseError, isChatPlanRisk, type ChatPlan, type ChatPlanRisk, type ChatPlanStep } from "../chat-plan.js";
import { splitEditorCommand } from "./input-source.js";
import { ownField } from "../own-fields.js";

export const CHAT_PLAN_FILE_MARKER = `<!-- ${CHAT_PLAN_KIND}: edit the steps below, keep each "## <n>. <title>" heading and its "- risk:" line, save and close. -->`;

export function chatPlanFileDir(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".omega", "plans");
}

export function chatPlanFilePath(sessionId: string, workspaceRoot: string): string {
  const safe = sessionId.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|-+$/g, "").slice(0, 96) || "session";
  return path.join(chatPlanFileDir(workspaceRoot), `${safe}.md`);
}

/** The Markdown form of a plan. {@link parseChatPlanMarkdown} reads it back. */
export function renderChatPlanMarkdown(plan: ChatPlan): string {
  const lines: string[] = [`# Plan: ${oneLine(plan.goal)}`, "", CHAT_PLAN_FILE_MARKER, ""];
  if (plan.summary !== undefined && plan.summary.trim().length > 0) {
    lines.push(`Summary: ${oneLine(plan.summary)}`, "");
  }
  for (const step of plan.steps) {
    lines.push(`## ${step.id}. ${oneLine(step.title)}`);
    lines.push(`- intent: ${oneLine(step.intent)}`);
    lines.push(`- risk: ${step.risk}`);
    lines.push(`- reversible: ${step.reversible ? "yes" : "no"}${step.reversibility.trim().length > 0 ? ` (${oneLine(step.reversibility)})` : ""}`);
    if (step.preview !== undefined && step.preview.trim().length > 0) {
      lines.push(`- action: ${oneLine(step.preview)}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

/**
 * Parse an (edited) plan file. Fail-closed like the drafted plan: no goal heading or no step is an error,
 * and so is a risk outside low|moderate|high|critical. Steps are renumbered in file order.
 */
export function parseChatPlanMarkdown(text: string): ChatPlan {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let goal: string | undefined;
  let summary: string | undefined;
  type Draft = { title: string; intent: string[]; stepRisk?: ChatPlanRisk; reversible?: boolean; reversibility?: string; preview?: string };
  const drafts: Draft[] = [];
  let inComment = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (inComment) {
      if (line.includes("-->")) inComment = false;
      continue;
    }
    if (line.startsWith("<!--")) {
      inComment = !line.includes("-->");
      continue;
    }
    if (line.length === 0) continue;
    const goalMatch = /^#\s+Plan:\s*(.+)$/i.exec(line);
    if (goalMatch !== null && drafts.length === 0) {
      goal = goalMatch[1]!.trim();
      continue;
    }
    const stepMatch = /^##\s+(?:\d+[.)]\s*)?(.+)$/.exec(line);
    if (stepMatch !== null) {
      drafts.push({ title: stepMatch[1]!.trim(), intent: [] });
      continue;
    }
    const current = drafts.at(-1);
    if (current === undefined) {
      const summaryMatch = /^Summary:\s*(.+)$/i.exec(line);
      if (summaryMatch !== null) summary = summaryMatch[1]!.trim();
      continue;
    }
    const field = /^[-*]\s*(intent|risk|reversible|action)\s*:\s*(.*)$/i.exec(line);
    if (field === null) {
      current.intent.push(line.replace(/^[-*]\s*/, ""));
      continue;
    }
    const key = field[1]!.toLowerCase();
    const value = field[2]!.trim();
    if (key === "intent") {
      current.intent.unshift(value);
    } else if (key === "risk") {
      const risk = value.toLowerCase();
      if (!isChatPlanRisk(risk)) {
        throw new ChatPlanParseError(`step "${current.title}" has risk "${value}"; use low, moderate, high or critical`);
      }
      current.stepRisk = risk;
    } else if (key === "reversible") {
      const match = /^(yes|no|true|false)\b\s*(?:\((.*)\))?\s*(.*)$/i.exec(value);
      if (match === null) {
        throw new ChatPlanParseError(`step "${current.title}" says reversible: "${value}"; use yes or no`);
      }
      current.reversible = /^(yes|true)$/i.test(match[1]!);
      const note = (match[2] ?? match[3] ?? "").trim();
      if (note.length > 0) current.reversibility = note;
    } else if (value.length > 0) {
      current.preview = value;
    }
  }
  if (goal === undefined || goal.length === 0) {
    throw new ChatPlanParseError("the plan file has no \"# Plan: <goal>\" heading");
  }
  if (drafts.length === 0) {
    throw new ChatPlanParseError("the plan file has no steps (each step starts with \"## <n>. <title>\")");
  }
  const steps: ChatPlanStep[] = drafts.map((draft, index) => ({
    id: index + 1,
    title: draft.title,
    intent: draft.intent.join(" ").trim() || draft.title,
    risk: ownField(draft, "stepRisk") ?? "moderate",
    reversible: draft.reversible ?? true,
    reversibility: draft.reversibility ?? (draft.reversible === false ? "not reversible" : "not stated"),
    ...(draft.preview !== undefined ? { preview: draft.preview } : {})
  }));
  return { kind: CHAT_PLAN_KIND, goal, steps, ...(summary !== undefined ? { summary } : {}) };
}

/** Save the plan as the session's current plan file; returns its path, or undefined when it could not be written. */
export function saveChatPlanFile(plan: ChatPlan, sessionId: string, workspaceRoot: string): string | undefined {
  const file = chatPlanFilePath(sessionId, workspaceRoot);
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, renderChatPlanMarkdown(plan), { mode: 0o600 });
    renameSync(temp, file);
    return file;
  } catch {
    return undefined;
  }
}

/** Read and parse the session's current plan file. */
export function loadChatPlanFile(
  sessionId: string,
  workspaceRoot: string
): { readonly ok: true; readonly file: string; readonly plan: ChatPlan } | { readonly ok: false; readonly file: string; readonly reason: string; readonly missing: boolean } {
  const file = chatPlanFilePath(sessionId, workspaceRoot);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return { ok: false, file, reason: "this session has no saved plan yet: /plan <goal> drafts one", missing: true };
  }
  try {
    return { ok: true, file, plan: parseChatPlanMarkdown(text) };
  } catch (error) {
    return { ok: false, file, reason: error instanceof Error ? error.message : String(error), missing: false };
  }
}

export type ChatPlanEditorOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

/** Open `file` in `$VISUAL`/`$EDITOR` on this terminal and wait for it to close. Never throws. */
export function openChatPlanInEditor(
  file: string,
  env: NodeJS.ProcessEnv = process.env,
  spawn: typeof spawnSync = spawnSync
): ChatPlanEditorOutcome {
  const command = [env.VISUAL, env.EDITOR].find((value) => value !== undefined && value.trim().length > 0);
  if (command === undefined) {
    return { ok: false, reason: "no editor is set: set $VISUAL or $EDITOR (for example export EDITOR=\"code --wait\")" };
  }
  const [executable, ...args] = splitEditorCommand(command);
  if (executable === undefined) {
    return { ok: false, reason: "the editor command is empty" };
  }
  try {
    const result = spawn(executable, [...args, file], { stdio: "inherit", shell: false });
    if (result.error !== undefined) {
      return { ok: false, reason: `${executable}: ${result.error.message}` };
    }
    if (typeof result.status === "number" && result.status !== 0) {
      return { ok: false, reason: `${executable} exited with status ${result.status}` };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: `${executable}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
