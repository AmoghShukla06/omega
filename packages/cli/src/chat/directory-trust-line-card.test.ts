import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  directoryTrustAllowsRelaxations,
  savedDirectoryTrustDecision,
  type DirectoryTrustDecision
} from "./directory-trust.js";
import {
  LINE_MODE_TRUST_KEPT_NOTE,
  LINE_MODE_TRUST_LATER_NOTE,
  LINE_MODE_TRUST_QUESTION,
  LINE_MODE_TRUST_UNKNOWN_NOTE,
  runLineModeTrustCard
} from "./directory-trust-line-card.js";

const cleanup: (() => void)[] = [];

afterEach(() => {
  for (const undo of cleanup.splice(0)) undo();
});

async function askCard(
  answers: readonly (string | undefined)[],
  options: { readonly setup?: (workspace: string) => void } = {}
): Promise<{
  readonly decision: DirectoryTrustDecision | undefined;
  readonly output: string;
  readonly questions: readonly string[];
  readonly workspace: string;
  readonly env: NodeJS.ProcessEnv;
  readonly kept: readonly string[];
}> {
  const home = mkdtempSync(path.join(tmpdir(), "omega-line-card-home-"));
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-line-card-ws-"));
  cleanup.push(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  });
  options.setup?.(workspace);
  const env: NodeJS.ProcessEnv = { ...process.env, OMEGA_HOME: home };
  const chunks: string[] = [];
  const questions: string[] = [];
  const kept: string[] = [];
  let index = 0;
  const decision = await runLineModeTrustCard({
    workspaceRoot: workspace,
    env,
    write: (text) => {
      chunks.push(text);
    },
    readAnswer: async (question) => {
      questions.push(question);
      const next = index < answers.length ? answers[index] : undefined;
      index += 1;
      return next;
    },
    keepMessage: (text) => {
      kept.push(text);
    }
  });
  return { decision, output: chunks.join(""), questions, workspace, env, kept };
}

describe("directory-trust-line-card", () => {
  it("shows [trust] in place of [t] and stays within 80 columns", () => {
    expect(LINE_MODE_TRUST_QUESTION).toContain("[trust]");
    expect(LINE_MODE_TRUST_QUESTION).not.toContain("[t]");
    expect(LINE_MODE_TRUST_QUESTION).toContain("[d] don't trust");
    expect(LINE_MODE_TRUST_QUESTION).toContain("[p] preview");
    expect(LINE_MODE_TRUST_QUESTION).toContain("[Enter] decide later");
    expect(LINE_MODE_TRUST_QUESTION.length).toBeLessThanOrEqual(80);
  });

  it("explains what Enter does before asking, with the name the question gives it", async () => {
    const run = await askCard([""]);
    expect(run.decision).toBeUndefined();
    expect(run.output).toContain("Enter: decide later — this session runs reduced, nothing saved");
  });

  it('a buffered "t\\n" does not trust, explains why, and asks again', async () => {
    const run = await askCard(["t\n"]);
    expect(run.decision).toBeUndefined();
    expect(run.questions).toEqual([LINE_MODE_TRUST_QUESTION, LINE_MODE_TRUST_QUESTION]);
    expect(run.output).toContain("Type trust to trust this folder; t is not enough.");
    expect(run.output).toContain(LINE_MODE_TRUST_LATER_NOTE);
    expect(savedDirectoryTrustDecision({ workspaceRoot: run.workspace, env: run.env })).toBeUndefined();
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: run.workspace, env: run.env })).toBe(false);
  });

  it('"yes", "y", "no" and a repeated "t" decide nothing and ask again', async () => {
    const run = await askCard(["yes\n", "y\n", "no\n", "trust\n"]);
    expect(run.output.split(LINE_MODE_TRUST_UNKNOWN_NOTE).length - 1).toBe(3);
    expect(run.output).not.toContain(LINE_MODE_TRUST_KEPT_NOTE);
    expect(run).toMatchObject({ decision: "trusted", kept: [] });
    expect((await askCard(["t\n", "t\n", "d\n"])).decision).toBe("reduced");
  });

  it("keeps a message typed at the question, as typed, and asks again", async () => {
    const run = await askCard(["  Fix the README typo \n", "d\n"]);
    expect(run).toMatchObject({ decision: "reduced", kept: ["Fix the README typo"] });
    expect(run.questions).toHaveLength(2);
    expect(run.output).toContain(LINE_MODE_TRUST_KEPT_NOTE);
  });

  it("text that is never an answer ends undecided and reduced, so a pasted block cannot loop", async () => {
    const run = await askCard(Array.from({ length: 50 }, () => "t\n"));
    expect(run.decision).toBeUndefined();
    expect(run.questions).toHaveLength(4);
    expect(run.output).toContain(LINE_MODE_TRUST_LATER_NOTE);
    expect(savedDirectoryTrustDecision({ workspaceRoot: run.workspace, env: run.env })).toBeUndefined();
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: run.workspace, env: run.env })).toBe(false);
  });

  it('"trust\\n" trusts and records the decision', async () => {
    const run = await askCard(["trust\n"]);
    expect(run.decision).toBe("trusted");
    expect(run.questions).toEqual([LINE_MODE_TRUST_QUESTION]);
    expect(savedDirectoryTrustDecision({ workspaceRoot: run.workspace, env: run.env })).toBe("trusted");
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: run.workspace, env: run.env })).toBe(true);
  });

  it('"TRUST \\n" trusts (case-insensitive and trimmed)', async () => {
    const run = await askCard(["TRUST \n"]);
    expect(run.decision).toBe("trusted");
    expect(run.questions).toEqual([LINE_MODE_TRUST_QUESTION]);
    expect(savedDirectoryTrustDecision({ workspaceRoot: run.workspace, env: run.env })).toBe("trusted");
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: run.workspace, env: run.env })).toBe(true);
  });

  it('"t\\n" then "trust\\n" trusts on the re-ask', async () => {
    const run = await askCard(["t\n", "trust\n"]);
    expect(run.decision).toBe("trusted");
    expect(run.questions).toEqual([LINE_MODE_TRUST_QUESTION, LINE_MODE_TRUST_QUESTION]);
    expect(run.output).toContain("Type trust to trust this folder; t is not enough.");
    expect(savedDirectoryTrustDecision({ workspaceRoot: run.workspace, env: run.env })).toBe("trusted");
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: run.workspace, env: run.env })).toBe(true);
  });

  it('"d\\n" and "don\'t trust\\n" run reduced and record the decision', async () => {
    for (const answer of ["d\n", "don't trust\n"]) {
      const run = await askCard([answer]);
      expect(run.decision).toBe("reduced");
      expect(run.questions).toEqual([LINE_MODE_TRUST_QUESTION]);
      expect(savedDirectoryTrustDecision({ workspaceRoot: run.workspace, env: run.env })).toBe("reduced");
      expect(directoryTrustAllowsRelaxations({ workspaceRoot: run.workspace, env: run.env })).toBe(false);
    }
  });

  it('"p\\n" previews by name only and asks again before trusting on "trust\\n"', async () => {
    const marker = "SYNTHETIC-PREVIEW-BODY-MARKER";
    const run = await askCard(["p\n", "trust\n"], {
      setup: (workspace) => {
        writeFileSync(path.join(workspace, "AGENTS.md"), `# Notes\n${marker}\n`, "utf8");
      }
    });
    expect(run.decision).toBe("trusted");
    expect(run.questions).toEqual([LINE_MODE_TRUST_QUESTION, LINE_MODE_TRUST_QUESTION]);
    expect(run.output).toContain("AGENTS.md");
    expect(run.output).not.toContain(marker);
    expect(savedDirectoryTrustDecision({ workspaceRoot: run.workspace, env: run.env })).toBe("trusted");
  });

  it("Enter, end of input, and 't\\n' then Enter keep the undecided reduced default", async () => {
    for (const sequence of [[""], [undefined], ["t\n", ""]] as const) {
      const run = await askCard(sequence);
      expect(run.decision).toBeUndefined();
      expect(run.output).toContain(LINE_MODE_TRUST_LATER_NOTE);
      expect(savedDirectoryTrustDecision({ workspaceRoot: run.workspace, env: run.env })).toBeUndefined();
      expect(directoryTrustAllowsRelaxations({ workspaceRoot: run.workspace, env: run.env })).toBe(false);
    }
  });
});
