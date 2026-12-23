import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { DEFAULT_LEARNING_RUNBOOK_STORE, DEFAULT_LEARNING_SKILL_STORE } from "../skill-inventory.js";
import { projectProviderEntries, projectProviderLine } from "../connect/project-provider-boundary.js"; import { projectChatConfigTrustGatedSetupFields } from "./config.js";
import { discoverInstructionFiles } from "./project-instructions.js";
import { SKILLS_STORE_RELATIVE_PATH } from "./skills-registry.js";
import { WORKSPACE_AGENTS_DIR } from "./workspace-subagents.js";

/**
 * The trust card's one-time preview: what this directory WOULD load if you trusted it, by name only.
 *
 * It lists the repo instruction files the prompt would fold in, the `.omega/agents` specs that would join the roster,
 * the stored skill and runbook files that would load, and the project config's `setup` fields that would apply. It
 * reads directory listings, file sizes and the config's key names: no file's text, no spec's instructions and no
 * setup value reaches a line, and nothing in the directory runs. Both trust cards (the full-screen one and line
 * mode's) print these lines and decide nothing.
 */
export function directoryTrustPreview(workspaceRoot: string, env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const lines: string[] = safely(() => projectProviderEntries(workspaceRoot, env), []).map((entry) => `model ${printableName(projectProviderLine(entry))}`);
  for (const file of safely(() => discoverInstructionFiles(workspaceRoot), [])) {
    lines.push(`instruction file  ${printableName(file)}${sizeNote(path.join(workspaceRoot, file))}`);
  }
  for (const file of workspaceAgentFiles(workspaceRoot)) {
    lines.push(`workspace agent   ${printableName(file)}`);
  }
  for (const file of [DEFAULT_LEARNING_SKILL_STORE, DEFAULT_LEARNING_RUNBOOK_STORE, SKILLS_STORE_RELATIVE_PATH]) {
    if (existsSync(path.join(workspaceRoot, file))) lines.push(`stored skills     ${file}`);
  }
  const setupFields = safely(() => projectChatConfigTrustGatedSetupFields(workspaceRoot), [] as readonly string[]);
  if (setupFields.length > 0) {
    lines.push(`project setup     ${setupFields.map((field) => `setup.${field}`).join(", ")} (${path.join(".omega", "chat.config.json")})`);
  }
  return lines.length > 0 ? lines : ["nothing: no instruction files, workspace agents, stored skills or project setup here"];
}

/**
 * A repo-supplied file name as one printable line: control characters (C0, DEL, C1) and the Unicode bidirectional
 * controls are written as `\uXXXX`, so a name cannot move the cursor, clear a line or reorder the card's text.
 */
export function printableName(name: string): string {
  return name.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, (char) => `\\u${char.codePointAt(0)!.toString(16).padStart(4, "0")}`);
}

function workspaceAgentFiles(workspaceRoot: string): readonly string[] {
  const names = safely(() => readdirSync(path.join(workspaceRoot, WORKSPACE_AGENTS_DIR)), [] as string[]);
  return names.filter((name) => name.toLowerCase().endsWith(".json")).sort().map((name) => path.join(WORKSPACE_AGENTS_DIR, name));
}

function sizeNote(file: string): string {
  const size = safely(() => statSync(file).size, undefined);
  return size === undefined ? "" : ` (${size} bytes)`;
}

function safely<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}
