/**
 * RED (invfix): the trust inventory counts exactly what the loaders load.
 *
 * Main's L4f finding: the inventory listed 12 items where the cards expect 11, and the extra one was GEMINI.md, which
 * the layered instruction loader (instruction-files.ts) reads at the project top. The cells here pin the rule both
 * ways round: a GEMINI.md the loader loads is on the card, and a GEMINI.md the loader refuses (a link to a file
 * outside the folder) is not, on the inventory, on `status --json` and in `discoverInstructionFiles`, the trust
 * card's preview. At 01863981 the inventory listed the loader's untrusted receipts, which skip the loader's
 * outside-the-folder check, so the linked GEMINI.md was counted.
 *
 * The tools group follows its loaders too: `loadWorkspaceSubagents` and `loadSavedWorkflows` read nothing in a folder
 * that runs reduced, and a folder with no decision runs reduced, so there the group lists neither.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadInstructionFiles } from "../instruction-files.js";
import { buildDirectoryTrustInventory } from "./directory-trust-inventory.js";
import { trustDirectoryStatusCommand } from "./directory-trust-status.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { toolsInventoryFixture, type InventoryFixture } from "./directory-trust-inventory.test-helper.js";
import { discoverInstructionFiles } from "./project-instructions.js";
import { loadSavedWorkflows } from "./saved-workflows.js";
import { loadWorkspaceSubagents } from "./workspace-subagents.js";

const roots: string[] = [];
const fixtures: InventoryFixture[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

function write(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** A folder with AGENTS.md and CLAUDE.md, and a GEMINI.md that is a regular file or a link to a file outside it. */
function folder(gemini: "file" | "linked outside"): { readonly workspace: string; readonly env: NodeJS.ProcessEnv } {
  const root = mkdtempSync(path.join(tmpdir(), "omega-trust-inventory-loader-"));
  roots.push(root);
  const workspace = path.join(root, "proj");
  write(path.join(workspace, "AGENTS.md"), "AGENTS-BODY-MARKER\n");
  write(path.join(workspace, "CLAUDE.md"), "CLAUDE-BODY-MARKER\n");
  if (gemini === "file") {
    write(path.join(workspace, "GEMINI.md"), "GEMINI-BODY-MARKER\n");
  } else {
    write(path.join(root, "outside", "notes.md"), "OUTSIDE-FILE-MARKER\n");
    symlinkSync(path.join(root, "outside", "notes.md"), path.join(workspace, "GEMINI.md"));
  }
  return { workspace, env: { OMEGA_HOME: path.join(root, "omega-home"), HOME: path.join(root, "home") } };
}

/** The repo files a trusted directory loads into the prompt: the layered loader's included sources, user layer aside. */
function loaderSet(workspace: string): string[] {
  const home = mkdtempSync(path.join(tmpdir(), "omega-trust-inventory-loader-home-"));
  roots.push(home);
  return loadInstructionFiles({ workspaceRoot: workspace, cwd: workspace, homeDir: home, trusted: true }).sources
    .filter((source) => source.included && source.layer !== "user")
    .map((source) => source.path);
}

async function instructionItems(workspace: string, env: NodeJS.ProcessEnv): Promise<readonly string[] | undefined> {
  const inventory = await buildDirectoryTrustInventory({ workspaceRoot: workspace, env });
  return inventory.groups.find((group) => group.kind === "instructions")?.items;
}

async function statusInstructionItems(workspace: string, env: NodeJS.ProcessEnv): Promise<readonly string[] | undefined> {
  const out: string[] = [];
  const code = await trustDirectoryStatusCommand(["--json"], { cwd: workspace, env, stdout: { write: (text: string) => out.push(text) }, stderr: { write: () => undefined } });
  expect(code).toBe(0);
  const parsed = JSON.parse(out.join("")) as { inventory: { groups: { kind: string; items: string[] }[] } };
  return parsed.inventory.groups.find((group) => group.kind === "instructions")?.items;
}

describe("trust inventory: the instruction files are the loader's set", () => {
  it("a folder with AGENTS.md, CLAUDE.md and GEMINI.md: the card lists the three files the loader loads", async () => {
    const { workspace, env } = folder("file");
    expect(loaderSet(workspace)).toEqual(["AGENTS.md", "CLAUDE.md", "GEMINI.md"]);
    expect(discoverInstructionFiles(workspace)).toEqual(loaderSet(workspace));
    expect(await instructionItems(workspace, env)).toEqual(loaderSet(workspace));
    expect(await statusInstructionItems(workspace, env)).toEqual(loaderSet(workspace));
  });

  it("a GEMINI.md linked to a file outside the folder: the loader leaves it out, and the card and the preview follow", async () => {
    const { workspace, env } = folder("linked outside");
    expect(loaderSet(workspace)).toEqual(["AGENTS.md", "CLAUDE.md"]);
    expect(discoverInstructionFiles(workspace)).toEqual(loaderSet(workspace));
    expect(await instructionItems(workspace, env)).toEqual(loaderSet(workspace));
    expect(await statusInstructionItems(workspace, env)).toEqual(loaderSet(workspace));
  });

  it("the card names files and opens none of them: no file body reaches the inventory", async () => {
    for (const kind of ["file", "linked outside"] as const) {
      const { workspace, env } = folder(kind);
      const printed = JSON.stringify(await buildDirectoryTrustInventory({ workspaceRoot: workspace, env }));
      for (const marker of ["AGENTS-BODY-MARKER", "CLAUDE-BODY-MARKER", "GEMINI-BODY-MARKER", "OUTSIDE-FILE-MARKER"]) expect(printed).not.toContain(marker);
    }
  });
});

describe("trust inventory: the tools group is what its loaders load", () => {
  it("lists the workspace agents and saved workflows the loaders return, undecided, trusted and reduced", async () => {
    const fixture = toolsInventoryFixture();
    fixtures.push(fixture);
    const { workspace, env } = fixture;
    const expected = (): string[] => [
      ...loadWorkspaceSubagents(workspace, { env }).map((agent) => `agent ${agent.id}`),
      "command /user:deploy",
      ...loadSavedWorkflows(workspace, () => false, { env }).accepted.filter((workflow) => workflow.scope === "workspace").map((workflow) => `workflow ${workflow.command}`),
      "scheduled tasks (.omega/scheduled-tasks.json)"
    ];
    const tools = async (): Promise<readonly string[] | undefined> =>
      (await buildDirectoryTrustInventory({ workspaceRoot: workspace, env })).groups.find((group) => group.kind === "tools")?.items;

    expect(await tools()).toEqual(expected());
    expect(await tools()).toEqual(["command /user:deploy", "scheduled tasks (.omega/scheduled-tasks.json)"]);

    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "s", env });
    expect(await tools()).toEqual(expected());
    expect(await tools()).toEqual(["agent helper", "command /user:deploy", "workflow /release", "scheduled tasks (.omega/scheduled-tasks.json)"]);

    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "reduced", sessionId: "s", env });
    expect(await tools()).toEqual(expected());
  });
});
