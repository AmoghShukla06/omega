// The plugins section of the MCP page: install the tracker as a plugin with `omega plugins add`, then
// start `omega chat` twice, before and after its required setting is in the environment, and read what
// the chat bridged. Run from the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch2/plugin.ts
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ChatSession, at, makeWorkspace, omega, type ChatRecord, type Workspace } from "./chat-driver.ts";

export const PLUGIN_DIR = fileURLToPath(new URL("./tracker/", import.meta.url));
export const MANIFEST = new URL("./tracker/omega.plugin.json", import.meta.url);

interface Diagnostic {
  readonly name: string;
  readonly trusted: boolean;
  readonly toolNames: readonly string[];
  readonly deselectedToolNames?: readonly string[];
}

async function mcpInventory(ws: Workspace, extra: Record<string, string>) {
  const chat = ChatSession.start(ws, ["--backend", "echo"], extra);
  try {
    const record = await chat.command("/mcp");
    const notes = chat.notices.flatMap((notice) => (notice["notes"] ?? []) as string[]);
    return { record, notes };
  } finally {
    await chat.close();
  }
}

export async function main() {
  const ws = makeWorkspace();
  try {
    const add = omega(ws, ["plugins", "add", PLUGIN_DIR, "--yes"]);
    const allow = omega(ws, ["plugins", "enable", "docs.tracker", "--unconfined"]);
    const before = await mcpInventory(ws, {});
    const after = await mcpInventory(ws, { TRACKER_FILE: join(ws.project, "tracker.json") });
    return { add, allow, before, after };
  } finally {
    ws.cleanup();
  }
}

/** The lines the page prints. */
export function describe(run: Awaited<ReturnType<typeof main>>): string[] {
  const status = run.add.stdout.split("\n").find((line) => line.startsWith("Status:"))?.trim() ?? "";
  const [diagnostic] = (at(run.after.record, "mcp.diagnostics") ?? []) as Diagnostic[];
  const configured = (at(run.after.record, "mcp.servers") ?? []) as ChatRecord[];
  return [
    "$ omega plugins add ./tracker --yes",
    `exit ${run.add.status}; ${status}`,
    "$ omega plugins enable docs.tracker --unconfined",
    `exit ${run.allow.status}`,
    "$ omega chat",
    `  startup note: ${run.before.notes.join("; ").trim()}`,
    `  bridged tools: ${((at(run.before.record, "mcp.bridgedTools") ?? []) as string[]).length}`,
    "$ TRACKER_FILE=$PWD/tracker.json omega chat",
    `  server ${diagnostic!.name}, trusted ${diagnostic!.trusted}`,
    `  bridged tools: ${diagnostic!.toolNames.join(", ")}`,
    `  kept out by the manifest's tools list: ${(diagnostic!.deselectedToolNames ?? []).join(", ")}`,
    `  servers in your MCP config: ${configured.length}`
  ];
}

if (process.argv[1] === import.meta.filename) {
  for (const line of describe(await main())) console.log(line);
}
