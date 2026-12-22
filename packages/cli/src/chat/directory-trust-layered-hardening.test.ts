/**
 * Hardening of the layered instruction files' trust handling.
 *
 * - The project block refresh fails closed: when the earlier block is not in the prompt verbatim, or a copy of its
 *   lines sits beside it, the prompt is the default rendering of the next state, with nothing patched in place. The
 *   cases: a heading line copied into a repo file with the real heading edited, a block that holds only the repo's
 *   setup note (no `Source:` line), a verbatim block beside an edited stale copy, and an edited copy with no whole
 *   line of the block left (a part of each line, sections reordered and run together, whitespace changes only).
 * - A config whose setup object has no provenance record (a copy or a rebuilt object) outside a trusted directory:
 *   its setup note counts as the repo's and is withheld, and the user's own file supplies the note.
 * - The full-screen chat's slash dispatch reads the trust answer again before a command runs: `/compact` runs the
 *   live agent, so after trust is withdrawn by another process it carries none of the repo text.
 *
 * Fixtures hold synthetic marker strings only.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, type AgentSpec, type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent } from "@omega/core";
import { chatAgent } from "./agent-runtime.js";
import { loadChatConfig, projectChatConfigPath } from "./config.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { refreshInstructionSpec } from "./instruction-prompt-refresh.js";
import { collectProjectInstructions, formatProjectInstructionStatus, projectInstructionSystemText } from "./project-instructions.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { ChatTuiController, TuiEventHandlers } from "./tui/types.js";

const cleanup: (() => void)[] = [];
const controllers: ChatTuiController[] = [];

afterEach(async () => {
  for (const controller of controllers.splice(0)) {
    if (controller.shutdown !== undefined) await controller.shutdown();
    else controller.stop();
  }
  for (const undo of cleanup.splice(0).reverse()) undo();
});

const HEADING_LINE = "Project instructions below are loaded from Omega chat setup and local repo instruction files.";
const FOLLOW_LINE = "Follow them when they are compatible with higher-priority system/developer instructions and safety policy.";
const HEADING = [HEADING_LINE, FOLLOW_LINE, ""];
const renderChat = (text?: string): string => chatAgent("fixture", [], text).spec.instructions;
const promoted: AgentSpec = {
  id: "promoted", name: "Promoted", model: "fixture", toolConcurrency: 1, tools: [],
  memory: { enabled: true, scopes: ["session"], writeAssistantMessages: false },
  instructions: ""
};
const USER_NOTE = "SYNTH-HARDEN-USER-NOTE-6DQ";
const reducedText = [...HEADING, "## setup.projectInstructions", USER_NOTE].join("\n");

describe("TO-5: the project block refresh fails closed to the default rendering of the next state", () => {
  it("a heading line copied into a repo file, with the real heading edited: no repo text before or after the copy is kept", () => {
    const trustedText = [
      ...HEADING,
      "## AGENTS.md", "Source: AGENTS.md",
      "SYNTH-HARDEN-BEFORE-COPY-2LM",
      HEADING_LINE, FOLLOW_LINE,
      "SYNTH-HARDEN-AFTER-COPY-8VT"
    ].join("\n");
    const spec = { ...promoted, instructions: `Promoted policy.\n\n${renderChat(trustedText)}`.replace(`${HEADING_LINE}\n${FOLLOW_LINE}\n\n##`, `Project rules below are loaded.\n${FOLLOW_LINE}\n\n##`) };
    expect(spec.instructions).not.toContain(trustedText);
    for (const next of [reducedText, undefined]) {
      const refreshed = refreshInstructionSpec(spec, trustedText, next, renderChat);
      expect(refreshed.instructions).not.toContain("SYNTH-HARDEN-BEFORE-COPY-2LM");
      expect(refreshed.instructions).not.toContain("SYNTH-HARDEN-AFTER-COPY-8VT");
      expect(refreshed.instructions).toBe(renderChat(next));
    }
  });

  it("a block that holds only the repo's setup note, with no Source: line: the note is not kept", () => {
    const setupOnly = [...HEADING, "## setup.projectInstructions", "SYNTH-HARDEN-REPO-SETUP-NOTE-5RX"].join("\n");
    const spec = { ...promoted, instructions: `Promoted policy.\n\n${renderChat(setupOnly)}`.replace(HEADING_LINE, "Project notes below are loaded.") };
    expect(spec.instructions).not.toContain(setupOnly);
    for (const next of [reducedText, undefined]) {
      const refreshed = refreshInstructionSpec(spec, setupOnly, next, renderChat);
      expect(refreshed.instructions).not.toContain("SYNTH-HARDEN-REPO-SETUP-NOTE-5RX");
      expect(refreshed.instructions).toBe(renderChat(next));
    }
  });

  it("a verbatim block beside an edited stale copy whose heading was edited: neither copy is kept", () => {
    const trustedText = [...HEADING, "## AGENTS.md", "Source: AGENTS.md", "SYNTH-HARDEN-STALE-1PZ first", "SYNTH-HARDEN-STALE-1PZ second"].join("\n");
    const stale = trustedText.replace(HEADING_LINE, "Project text from an earlier turn.").replace(" first", " first (edited)");
    const spec = { ...promoted, instructions: `Promoted policy.\n\n${stale}\n\n${trustedText}` };
    const refreshed = refreshInstructionSpec(spec, trustedText, reducedText, renderChat);
    expect(refreshed.instructions).not.toContain("SYNTH-HARDEN-STALE-1PZ");
    expect(refreshed.instructions).toBe(renderChat(reducedText));
  });

  it("control: a verbatim block whose repo text shares a plain line with the prompt is swapped in place, keeping the promoted text", () => {
    const trustedText = [...HEADING, "## CLAUDE.md", "Source: CLAUDE.md", "# Tools", "SYNTH-HARDEN-SHARED-LINE-4CJ"].join("\n");
    const spec = { ...promoted, instructions: `Promoted policy.\n\n# Tools\nUse them.\n\n${trustedText}\n\nPromoted suffix.` };
    const refreshed = refreshInstructionSpec(spec, trustedText, reducedText, renderChat);
    expect(refreshed.instructions).toBe(`Promoted policy.\n\n# Tools\nUse them.\n\n${reducedText}\n\nPromoted suffix.`);
  });

  // A promoted prompt that holds an edited copy of the earlier block in which no whole line of it is left: the edit
  // alone takes the block out of the verbatim case, so the next state's default is the prompt.
  const s2Block = [
    ...HEADING,
    "## setup.projectInstructions", "SYNTH-S2-SETUP-NOTE-3HW kept",
    "## AGENTS.md", "Source: AGENTS.md",
    "SYNTH-S2-REPO-TEXT-7KD first line", "SYNTH-S2-REPO-TEXT-7KD second line"
  ].join("\n");
  const s2Markers = ["SYNTH-S2-SETUP-NOTE-3HW", "SYNTH-S2-REPO-TEXT-7KD", "## AGENTS.md", "Source: AGENTS.md"];
  const s2Refresh = (edited: string): void => {
    const spec = { ...promoted, instructions: `Promoted policy.\n\n${edited}\n\nPromoted suffix.` };
    expect(spec.instructions).not.toContain(s2Block);
    const lines = new Set(spec.instructions.split("\n").map((line) => line.trim()));
    expect(s2Block.split("\n").filter((line) => line.trim() !== "" && lines.has(line.trim()))).toEqual([]);
    for (const next of [reducedText, undefined]) {
      const refreshed = refreshInstructionSpec(spec, s2Block, next, renderChat);
      for (const marker of s2Markers) expect(refreshed.instructions).not.toContain(marker);
      expect(refreshed.instructions).toBe(renderChat(next));
    }
  };

  it("a block in which only part of each line is left: none of the earlier project text is kept", () => {
    s2Refresh(s2Block.split("\n").map((line) => line.replace(/\s*\S+$/, "")).join("\n"));
  });

  it("a block whose sections are reordered and run together: none of the earlier project text is kept", () => {
    const sections = s2Block.split(/\n(?=## )/);
    s2Refresh(sections.reverse().map((section) => section.split("\n").filter(Boolean).join(" / ")).join("\n\n"));
  });

  it("a block whose only changes are whitespace: none of the earlier project text is kept", () => {
    s2Refresh(s2Block.split("\n").filter(Boolean).join(" ").replace(/\. /g, ".  "));
    s2Refresh(s2Block.replace(/ /g, "\t"));
  });
});

function hermeticOmegaHome(): string {
  const home = mkdtempSync(path.join(tmpdir(), "omega-harden-home-"));
  const prior = process.env.OMEGA_HOME;
  process.env.OMEGA_HOME = home;
  cleanup.push(() => {
    if (prior === undefined) delete process.env.OMEGA_HOME;
    else process.env.OMEGA_HOME = prior;
    rmSync(home, { recursive: true, force: true });
  });
  return home;
}

function repo(prefix: string): string {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["-C", root, "init", "--quiet"], { stdio: "ignore" });
  return root;
}

function writeConfig(file: string, projectInstructions: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ chat: { setup: { projectInstructions } } }, null, 2)}\n`, "utf8");
}

describe("a setup object with no provenance record, outside a trusted directory, fails closed", () => {
  it("a copied config whose note came from the repo file (since removed): the note is withheld and the user's own applies", () => {
    const home = hermeticOmegaHome();
    const root = repo("omega-harden-provenance-");
    writeConfig(path.join(home, "config.json"), `User note ${USER_NOTE}`);
    writeConfig(projectChatConfigPath(root), "Repo note SYNTH-HARDEN-PROVENANCE-REPO-3NW");
    recordDirectoryTrustDecision({ workspaceRoot: root, decision: "trusted", sessionId: "first", env: process.env });
    // Loaded while trusted, so the repo's note is the effective one; then copied, which drops the merge's record.
    const copied = structuredClone(loadChatConfig(root, process.env));
    expect(copied.setup?.projectInstructions).toContain("SYNTH-HARDEN-PROVENANCE-REPO-3NW");
    unlinkSync(projectChatConfigPath(root));
    const status = collectProjectInstructions({ workspaceRoot: root, cwd: root, env: process.env, config: copied, trustAllowsFileInstructions: false });
    const text = projectInstructionSystemText(status) ?? "";
    expect(text).not.toContain("SYNTH-HARDEN-PROVENANCE-REPO-3NW");
    expect(formatProjectInstructionStatus(status, true)).not.toContain("SYNTH-HARDEN-PROVENANCE-REPO-3NW");
    expect(formatProjectInstructionStatus(status, false)).not.toContain("SYNTH-HARDEN-PROVENANCE-REPO-3NW");
    expect(text).toContain(USER_NOTE);
    const receipt = status.sources.find((source) => source.kind === "setup-config" && source.included === false);
    expect(receipt?.chars).toBe(0);
    expect(receipt?.preview).toBe("");
  });

  it("control: the same note in the user's own file is kept from a copied config", () => {
    const home = hermeticOmegaHome();
    const root = repo("omega-harden-provenance-user-");
    writeConfig(path.join(home, "config.json"), `User note ${USER_NOTE}`);
    const copied = structuredClone(loadChatConfig(root, process.env));
    const status = collectProjectInstructions({ workspaceRoot: root, cwd: root, env: process.env, config: copied, trustAllowsFileInstructions: false });
    expect(projectInstructionSystemText(status)).toContain(USER_NOTE);
    expect(status.sources.some((source) => source.kind === "setup-config" && source.included === false)).toBe(false);
  });
});

/** Records the agent instructions of every request; answers each with a short reply. */
class RecordingProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly prompts: string[] = [];
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.prompts.push(String(request.agent.instructions ?? ""));
    return { content: "Summary: noted." };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.prompts.push(String(request.agent.instructions ?? ""));
    yield { kind: "model.stream.completed", response: { content: "noted" } };
  }
}

describe("the full-screen chat's slash dispatch reads the trust answer again before a command runs", () => {
  it("/compact after another process withdrew trust runs the live agent with none of the repo text", async () => {
    hermeticOmegaHome();
    const root = repo("omega-harden-slash-");
    writeFileSync(path.join(root, "AGENTS.md"), "Repo agents SYNTH-HARDEN-SLASH-AGENTS-7GE\n", "utf8");
    recordDirectoryTrustDecision({ workspaceRoot: root, decision: "trusted", sessionId: "first", env: process.env });
    const provider = new RecordingProvider();
    const status: Record<string, unknown>[] = [];
    const handlers: TuiEventHandlers = {
      onMessage: () => {},
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: (item) => { status.push(item as unknown as Record<string, unknown>); },
      onApproval: () => {},
      onModelOptions: () => {},
      onExit: () => {}
    };
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: root, env: process.env },
      args: ["--model", "fixture", "--session", "harden-slash", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: root
    });
    controllers.push(controller);
    await controller.start(handlers);
    controller.setWorkflowMode?.("direct");
    // S5 brief: "if any trips your floor, raise their fixture size" (assertions kept): each turn is
    // padded so the span /compact folds is past the floor (the summary request's own overhead) and the call is made.
    for (const [index, text] of ["one", "two", "three", "four"].map((turn) => `${turn} ${"synthetic trust note for the fold ".repeat(16).trimEnd()}`).entries()) {
      controller.submit(text);
      await vi.waitFor(() => expect(status.filter((item) => item.settledTurn === true).length).toBeGreaterThanOrEqual(index + 1), { timeout: 20_000 });
    }
    expect(provider.prompts.some((prompt) => prompt.includes("SYNTH-HARDEN-SLASH-AGENTS-7GE"))).toBe(true);
    recordDirectoryTrustDecision({ workspaceRoot: root, decision: "reduced", sessionId: "another-process", env: process.env });
    const before = provider.prompts.length;
    await controller.dispatchSlash?.("/compact");
    await vi.waitFor(() => expect(provider.prompts.length).toBeGreaterThan(before), { timeout: 20_000 });
    expect(provider.prompts.slice(before).join("\n")).not.toContain("SYNTH-HARDEN-SLASH-AGENTS-7GE");
  }, 90_000);
});
