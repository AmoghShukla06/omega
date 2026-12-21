/**
 * LOCAL-AGENT IMPORT — read Google Antigravity's local customizations (read-only).
 *
 * Grounded layout: Antigravity uses the Gemini config tree. Global customizations live under
 * `~/.gemini/config`; workspace customizations live under `<workspace>/.agents`. The reader imports
 * MCP configuration, rules, workflows, skills and the shared AGENTS.md/GEMINI.md files without
 * executing any foreign content. A workspace is a repository the user may have just cloned, so its
 * `.agents/` files are read without following symlinks, and its `mcp_config.json` is never imported:
 * a repo's MCP servers are project config that `omega migrate` previews. Session databases are intentionally not read here: they are SQLite
 * and may contain encrypted step bodies, so resumable session import needs a separate format adapter.
 */
import path from "node:path";
import type { ScanFs } from "./scan-fs.js";
import { confinedNodeScanFs, nodeScanFs } from "./scan-fs.js";
import { normalizeMcpServerMap } from "./mcp-normalize.js";
import { readInstructionFile } from "./read-helpers.js";
import type { AgentImportables, ImportedInstruction, ImportedMcpServer } from "./types.js";

export interface AntigravityReadOptions {
  readonly home: string;
  /** Pass only for a trusted directory: its `.agents/` instructions are imported. */
  readonly workspace?: string;
  readonly fs?: ScanFs;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readJsonMcp(fs: ScanFs, filePath: string): ImportedMcpServer[] {
  const raw = fs.readFile(filePath);
  if (raw === undefined) return [];
  try {
    // Antigravity accepts JSONC and trailing commas in mcp_config.json. Keep this parser local so
    // normal JSON readers retain their stricter contracts.
    const json = raw
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/,\s*([}\]])/g, "$1");
    const doc = asRecord(JSON.parse(json));
    return doc === undefined ? [] : normalizeMcpServerMap(doc.mcpServers);
  } catch {
    return [];
  }
}

function addInstruction(
  out: ImportedInstruction[],
  fs: ScanFs,
  absPath: string,
  sourcePath: string,
): void {
  const instruction = readInstructionFile(fs, absPath, sourcePath);
  if (instruction !== undefined) out.push(instruction);
}

function addMarkdownFiles(
  out: ImportedInstruction[],
  fs: ScanFs,
  dir: string,
  prefix: string,
): void {
  if (!fs.isDirectory(dir)) return;
  for (const name of [...fs.readDir(dir)].sort()) {
    if (!name.toLowerCase().endsWith(".md")) continue;
    addInstruction(out, fs, path.join(dir, name), path.join(prefix, name));
  }
}

function addSkillFiles(out: ImportedInstruction[], fs: ScanFs, dir: string, prefix: string): void {
  if (!fs.isDirectory(dir)) return;
  for (const name of [...fs.readDir(dir)].sort()) {
    const skill = path.join(dir, name, "SKILL.md");
    if (fs.isFile(skill)) addInstruction(out, fs, skill, path.join(prefix, name, "SKILL.md"));
    else if (fs.isDirectory(path.join(dir, name))) {
      for (const version of [...fs.readDir(path.join(dir, name))].sort()) {
        const versioned = path.join(dir, name, version, "SKILL.md");
        if (fs.isFile(versioned))
          addInstruction(out, fs, versioned, path.join(prefix, name, version, "SKILL.md"));
      }
    }
  }
}

function readAntigravityInstructions(
  fs: ScanFs,
  home: string,
  workspace?: { readonly root: string; readonly fs: ScanFs },
): ImportedInstruction[] {
  const out: ImportedInstruction[] = [];
  const scopes: Array<{ root: string; prefix: string; fs: ScanFs }> = [
    { root: path.join(home, ".gemini"), prefix: ".gemini", fs },
    { root: path.join(home, ".gemini", "config"), prefix: path.join(".gemini", "config"), fs },
  ];
  if (workspace !== undefined)
    scopes.push({
      root: path.join(workspace.root, ".agents"),
      prefix: ".agents",
      fs: workspace.fs,
    });

  for (const { root, prefix, fs } of scopes) {
    for (const name of ["AGENTS.md", "GEMINI.md"])
      addInstruction(out, fs, path.join(root, name), path.join(prefix, name));
    addMarkdownFiles(out, fs, path.join(root, "rules"), path.join(prefix, "rules"));
    addMarkdownFiles(out, fs, path.join(root, "workflows"), path.join(prefix, "workflows"));
    addMarkdownFiles(
      out,
      fs,
      path.join(root, "global_workflows"),
      path.join(prefix, "global_workflows"),
    );
    addSkillFiles(out, fs, path.join(root, "skills"), path.join(prefix, "skills"));
  }
  return out;
}

function readAntigravityMcp(fs: ScanFs, home: string): ImportedMcpServer[] {
  return readJsonMcp(fs, path.join(home, ".gemini", "config", "mcp_config.json")).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
}

/** Read Antigravity's MCP and customization files. No foreign file is written or executed. */
export function readAntigravityImportables(options: AntigravityReadOptions): AgentImportables {
  const fs = options.fs ?? nodeScanFs();
  const home = options.home;
  const configDir = path.join(home, ".gemini", "config");
  const workspace =
    options.workspace === undefined
      ? undefined
      : { root: options.workspace, fs: options.fs ?? confinedNodeScanFs(options.workspace) };
  const mcpServers = readAntigravityMcp(fs, home);
  const instructions = readAntigravityInstructions(fs, home, workspace);
  const workspaceMcp =
    workspace !== undefined &&
    workspace.fs.isFile(path.join(workspace.root, ".agents", "mcp_config.json"));
  const installed =
    fs.isDirectory(path.join(home, ".gemini", "antigravity")) ||
    fs.isNonEmptyFile(path.join(configDir, "mcp_config.json")) ||
    mcpServers.length > 0 ||
    instructions.length > 0;
  return {
    id: "antigravity",
    displayName: "Antigravity",
    installed,
    configDir,
    credentials: "none",
    mcpServers,
    instructions,
    subagents: 0,
    warnings: workspaceMcp
      ? [
          ".agents/mcp_config.json is this project's config and is not imported; preview it with omega migrate",
        ]
      : [],
  };
}
