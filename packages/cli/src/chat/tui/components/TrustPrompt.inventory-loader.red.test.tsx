/**
 * RED (invfix): the full-screen trust card lists the instruction files the layered loader loads: a
 * GEMINI.md the loader reads is on the card, and one linked outside the folder (the loader refuses it) is not.
 * Main's L4f finding: the card counted GEMINI.md where its cells left it out. At 01863981 the card listed the
 * loader's untrusted receipts, so a GEMINI.md linked outside was counted.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { TrustPrompt } from "./TrustPrompt.js";
import { defaultTuiTheme } from "../theme.js";
import { buildTrustCeremony } from "../../directory-trust.js";
import { buildDirectoryTrustInventory } from "../../directory-trust-inventory.js";
import { discoverInstructionFiles } from "../../project-instructions.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function write(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function folder(gemini: "file" | "linked outside"): { readonly workspace: string; readonly env: NodeJS.ProcessEnv } {
  const root = mkdtempSync(path.join(tmpdir(), "omega-trust-card-loader-"));
  roots.push(root);
  const workspace = path.join(root, "proj");
  write(path.join(workspace, "AGENTS.md"), "a\n");
  write(path.join(workspace, "CLAUDE.md"), "c\n");
  if (gemini === "file") {
    write(path.join(workspace, "GEMINI.md"), "g\n");
  } else {
    write(path.join(root, "outside", "notes.md"), "o\n");
    symlinkSync(path.join(root, "outside", "notes.md"), path.join(workspace, "GEMINI.md"));
  }
  return { workspace, env: { OMEGA_HOME: path.join(root, "omega-home"), HOME: path.join(root, "home") } };
}

const flat = (frame: string | undefined): string => (frame ?? "").replace(/[│╭╮╰╯─]/gu, " ").replace(/\s+/gu, " ").trim();

async function card(workspace: string, env: NodeJS.ProcessEnv): Promise<string> {
  const inventory = await buildDirectoryTrustInventory({ workspaceRoot: workspace, env });
  const { lastFrame } = render(
    <TrustPrompt theme={defaultTuiTheme} ceremony={buildTrustCeremony({ workspaceRoot: workspace, homeDir: "/home/dev" })}
      columns={100} onDecide={() => {}} inventory={inventory} />
  );
  return flat(lastFrame());
}

describe("trust card: the instruction files are the loader's set", () => {
  it("lists AGENTS.md, CLAUDE.md and GEMINI.md when the loader loads all three", async () => {
    const { workspace, env } = folder("file");
    const files = discoverInstructionFiles(workspace);
    expect(files).toEqual(["AGENTS.md", "CLAUDE.md", "GEMINI.md"]);
    const text = await card(workspace, env);
    expect(text).toContain(`Loads from this folder (${files.length} items):`);
    expect(text).toContain(`instruction files (${files.length}): ${files.join(", ")}`);
  });

  it("leaves out a GEMINI.md linked outside the folder, as the loader does", async () => {
    const { workspace, env } = folder("linked outside");
    const text = await card(workspace, env);
    expect(text).toContain("Loads from this folder (2 items):");
    expect(text).toContain("instruction files (2): AGENTS.md, CLAUDE.md");
    expect(text).not.toContain("GEMINI.md");
  });
});
