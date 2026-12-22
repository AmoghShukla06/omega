import { describe, expect, it } from "vitest";
import { MEMORY_BLOCK_DELETE_USAGE } from "./memory-block-delete-usage.js";
import { WORKFLOW_COMMANDS } from "./family-inventories/workflow.js";
import { PERSONAL_COMMANDS } from "./family-inventories/personal.js";
import { FRAMEWORK_BUNDLE_USAGE } from "./family-inventories/framework.js";
import { PROMPT_COMMANDS } from "./family-inventories/prompt.js";
import { learnCommand } from "./learn-command.js";
import { CHAT_RETIRED_COMMANDS } from "./chat/command-retirement.js";

describe("CLI help flags, learn -h, and /image attachment guidance", () => {
  it("lists documented flags in framework, workflow, prompt, personal, and memory block delete usage", () => {
    expect(FRAMEWORK_BUNDLE_USAGE).toContain("--name");
    expect(FRAMEWORK_BUNDLE_USAGE).toContain("--version");
    expect(FRAMEWORK_BUNDLE_USAGE).toContain("--case-id");
    expect(FRAMEWORK_BUNDLE_USAGE).toContain("--case-input");
    expect(FRAMEWORK_BUNDLE_USAGE).toContain("--expected-output-contains");

    const wfEval = WORKFLOW_COMMANDS.lines.find((l) => l.usage.startsWith("omega workflow eval "));
    expect(wfEval?.usage).toContain("--provider");
    expect(wfEval?.usage).toContain("--provider-id");

    const promptVer = PROMPT_COMMANDS.lines.find((l) => l.usage.startsWith("omega prompt version "));
    expect(promptVer?.usage).toContain("--prompt-id");
    expect(promptVer?.usage).toContain("--model");

    const personalHealth = PERSONAL_COMMANDS.lines.find((l) => l.usage.startsWith("omega personal health "));
    expect(personalHealth?.usage).toContain("--fail-on-degraded");

    expect(MEMORY_BLOCK_DELETE_USAGE).toContain("--store");
  });

  it("accepts -h in omega learn and exits 0", async () => {
    let out = "";
    const code = await learnCommand(["-h"], { stdout: { write: (s: string) => { out += s; return true; } } as NodeJS.WriteStream });
    expect(code).toBe(0);
    expect(out).toContain("omega learn");
  });

  it("points /image guidance to @<path> and Ctrl+V instead of /add", () => {
    expect(CHAT_RETIRED_COMMANDS["/image"]).toContain("@<path>");
    expect(CHAT_RETIRED_COMMANDS["/image"]).not.toContain("/add <path>");
  });
});

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { memoryCommand } from "./memory-command.js";
import { experimentCommand } from "./experiment-command.js";
import { identityCapabilityInstructions } from "./chat/capability-operating-instructions/identity.js";

describe("CLI polish regressions (memory -h/did-you-mean, experiment flat variant, self-help, install.sh)", () => {
  it("memory -h exits 0 and memory serch suggests search", async () => {
    let out = "";
    const rc = await memoryCommand(["-h"], {
      stdout: { write: (s: string) => { out += s; return true; } } as never,
      stdin: process.stdin
    });
    expect(rc).toBe(0);
    expect(out).toContain("omega memory");
    await expect(
      memoryCommand(["serch"], { stdout: { write: () => true } as never, stdin: process.stdin })
    ).rejects.toThrow(/Did you mean: search/);
  });

  it("experiment run exits 2 naming a flat variant missing descriptor", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-exp-flat-"));
    try {
      const variantsFile = path.join(dir, "variants.json");
      writeFileSync(variantsFile, JSON.stringify([{ id: "flat-a", score: 0.6 }]), "utf8");
      let errText = "";
      const rc = await experimentCommand(
        ["run", "--goal", "g", "--variants", variantsFile],
        {
          stdout: { write: () => true } as never,
          stderr: { write: (s: string) => { errText += s; return true; } } as never
        }
      );
      expect(rc).toBe(2);
      expect(errText).toContain("flat-a");
      expect(errText).toContain("descriptor");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("identity instructions include /theme, all 7 theme names, /model, and omega update/rollback self-help", () => {
    const lines = identityCapabilityInstructions({ names: new Set() }).join("\n");
    expect(lines).toContain("/theme");
    expect(lines).toContain("/model");
    expect(lines).toContain("omega update");
    expect(lines).toContain("omega update rollback");
    for (const themeId of [
      "future-agi",
      "midnight-obsidian",
      "tokyo-night",
      "catppuccin-mocha",
      "nord-frost",
      "solarized-light",
      "paper-light"
    ]) {
      expect(lines).toContain(themeId);
    }
  });

  it("install.sh warns on PATH shadowing and names npm switch steps on refusal", () => {
    const script = readFileSync(new URL("../../../install.sh", import.meta.url), "utf8");
    expect(script).toContain("command -v omega");
    expect(script).toContain("npm uninstall -g @future-agi/omega");
    expect(script).toContain("OMEGA_BIN_DIR");
  });

  it("install.sh PATH-shadow warning prints the npm uninstall command intact", () => {
    const script = readFileSync(new URL("../../../install.sh", import.meta.url), "utf8");
    const start = script.indexOf('_resolved_omega="$(command -v omega');
    const end = script.indexOf("\nfi\n", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const snippet = script.slice(start, end + 3);
    const dir = mkdtempSync(path.join(tmpdir(), "omega-install-shadow-"));
    try {
      const shadowDir = path.join(dir, "shadow");
      const targetDir = path.join(dir, "target");
      mkdirSync(shadowDir);
      mkdirSync(targetDir);
      writeFileSync(path.join(shadowDir, "omega"), "#!/bin/sh\n", { mode: 0o755 });
      const out = execFileSync("/bin/sh", ["-c", snippet], {
        env: { PATH: `${shadowDir}:/usr/bin:/bin`, TARGET_DIR: targetDir },
        encoding: "utf8"
      });
      expect(out).toContain(`another omega earlier on PATH (${shadowDir}/omega) shadows the newly installed ${targetDir}/omega.`);
      expect(out).toContain(`  Put ${targetDir} first on PATH (or run 'npm uninstall -g @future-agi/omega' if the shadowing binary came from npm).\n`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
