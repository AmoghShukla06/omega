// `/import agents` (the chat TUI) says, for each agent CLI it finds, what Omega can do with that agent's
// login. Every line must be exact against what `/login` reuse imports, which is a Codex login only
// (F-L04-03; lead ruling 104, Q-e). For the Gemini CLI it names what works for Gemini in Omega: the
// GEMINI_API_KEY variable, or a Google key stored with /login. Pure functions; no file, Keychain or
// network access.
import { describe, expect, it } from "vitest";
import { buildImportPlan } from "../import/index.js";
import type { AgentImportables, LocalAgentScanEntry } from "../import/types.js";
import { foundLoginHint, importAgentsScanText } from "./auth-actions.js";

/** A secret-shaped fixture in the environment: the hint names the variable, never its value. */
const GEMINI_KEY_FIXTURE = ["AIza", "IMPORTAGENTSHINTFIXTURE"].join("Sy");

function entry(id: LocalAgentScanEntry["id"], displayName: string, credentials: boolean): LocalAgentScanEntry {
  return {
    id,
    displayName,
    installed: true,
    configDir: `/home/u/.${id}`,
    importable: {
      ...(credentials ? { credentials: "present" as const } : {}),
      mcpServers: 0,
      instructions: [],
      subagents: 0,
      mcpServerNames: []
    },
    warnings: []
  };
}

describe("/import agents login lines (Q-e)", () => {
  it("a Gemini CLI login is not offered for reuse; the line names GEMINI_API_KEY and /login's API-key choice", () => {
    const hint = foundLoginHint("gemini-cli", {});
    expect(hint).not.toMatch(/reuse via \/login/);
    expect(hint).toContain("GEMINI_API_KEY");
    expect(hint).toContain("/login");
    expect(hint).toContain("Use an API key");
    expect(hint).toMatch(/not imported/);
  });

  it("with GEMINI_API_KEY set, the line says Omega's Gemini chat reads it as it is, and never prints the value", () => {
    const hint = foundLoginHint("gemini-cli", { GEMINI_API_KEY: GEMINI_KEY_FIXTURE });
    expect(hint).toMatch(/GEMINI_API_KEY is set/);
    expect(hint).not.toMatch(/reuse via \/login/);
    expect(hint).not.toContain(GEMINI_KEY_FIXTURE);
  });

  it("with only GOOGLE_API_KEY set, the line says the chat reads GEMINI_API_KEY instead", () => {
    const hint = foundLoginHint("gemini-cli", { GOOGLE_API_KEY: GEMINI_KEY_FIXTURE });
    expect(hint).toMatch(/GOOGLE_API_KEY is set/);
    expect(hint).toContain("GEMINI_API_KEY");
    expect(hint).not.toContain(GEMINI_KEY_FIXTURE);
  });

  it("a saved Codex login is offered for reuse in the /login menu", () => {
    expect(foundLoginHint("codex", {})).toBe("login available (reuse via /login)");
  });

  it("the whole scan text names the supported reuse routes", () => {
    const text = importAgentsScanText([
      entry("claude-code", "Claude Code", true),
      entry("codex", "Codex", true),
      entry("gemini-cli", "Gemini CLI", true),
      entry("cursor", "Cursor", false)
    ], {});
    const lines = text.split("\n");
    expect(lines.find((line) => line.includes("Codex"))).toContain("reuse via /login");
    expect(lines.find((line) => line.includes("Gemini CLI"))).toContain("GEMINI_API_KEY");
    expect(lines.find((line) => line.includes("Claude Code"))).toContain("omega code-worker chat --provider claude-code");
    expect(lines.find((line) => line.includes("Cursor"))).toBe("  • Cursor — nothing importable");
    expect(text).not.toMatch(/Logins\/model are reused via \/login/);
    expect(text).toContain("login is reused via /login; pick a model via /model.");
    expect(text).not.toContain("Reuse existing login");
    expect(importAgentsScanText([], {})).toMatch(/^No other agent CLIs detected/);
  });

  it("an import plan never reuses a Gemini CLI login (reuse imports a Codex login only)", () => {
    const gemini: AgentImportables = {
      id: "gemini-cli",
      displayName: "Gemini CLI",
      installed: true,
      configDir: "/home/u/.gemini",
      credentials: "present",
      mcpServers: [],
      instructions: [],
      subagents: 0,
      warnings: []
    };
    const plan = buildImportPlan([gemini], { agents: [{ id: "gemini-cli", credentials: true }] });
    expect(plan.actions.filter((action) => action.kind === "credentials")).toEqual([]);
    expect(plan.skipped).toContain("gemini-cli: no reusable credential vendor");
  });
});
