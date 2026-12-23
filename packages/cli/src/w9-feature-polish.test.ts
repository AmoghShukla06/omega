import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { memoryEraseCommand } from "./memory-erase-command.js";
import { permissionsCommand } from "./permissions-command.js";
import { mcpCommand } from "./mcp-command.js";
import { skillCommand } from "./skill-command.js";
import { societyCommand } from "./society-command.js";
import {
  checkProjectHooksConfig,
  checkProjectMemoryStore,
  checkProjectSkillPacks,
  DOCTOR_HOOKS_CONFIG_ID,
  DOCTOR_MEMORY_STORE_ID,
  DOCTOR_SKILL_PACKS_ID
} from "./doctor/checks.js";
import { collectDoctorChecks } from "./doctor/doctor-command.js";
import {
  orderSlashDiscoveryEntries,
  slashDiscoveryFlow,
  slashDiscoveryGuidance,
  slashDiscoveryMenuGroup,
  slashDiscoverySearchText,
  slashDiscoveryVisibility
} from "./chat/tui/slash-discovery.js";
import { searchCommands } from "./chat/tui/command-search.js";

describe("w9 feature polish: doctor feature health, TUI discovery, universal -h, and typo suggestions", () => {
  const temps: string[] = [];

  afterEach(async () => {
    while (temps.length > 0) {
      const dir = temps.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTmp(): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-w9-polish-"));
    temps.push(dir);
    return dir;
  }

  it("handles -h cleanly and prints actionable typo suggestions across permissions, mcp, skill, society, and memory erase CLIs", async () => {
    let eraseHelpOut = "";
    expect(await memoryEraseCommand(["-h"], { stdout: { write: (s) => { eraseHelpOut += s; return true; } } })).toBe(0);
    expect(eraseHelpOut).toContain("omega memory erase");

    expect(await permissionsCommand(["-h"])).toBe(0);
    await expect(permissionsCommand(["aprovee"])).rejects.toThrow(
      /Unknown permissions command: aprovee\. Did you mean "approve"\?/
    );

    let mcpHelpOut = "";
    expect(await mcpCommand(["-h"], { stdout: (s) => { mcpHelpOut += s; }, env: {} })).toBe(0);
    expect(mcpHelpOut).toContain("omega mcp");

    let mcpTypoOut = "";
    expect(await mcpCommand(["lis"], { stdout: (s) => { mcpTypoOut += s; }, env: {} })).toBe(2);
    expect(mcpTypoOut).toContain('Unknown mcp command: lis. Did you mean "list"?');

    let skillErr = "";
    expect(await skillCommand(["verfy"], { stdout: { write: () => true }, stderr: { write: (s) => { skillErr += s; return true; } } })).toBe(1);
    expect(skillErr).toContain('Unknown skill subcommand: verfy. Did you mean "verify"?');

    let societyErr = "";
    expect(await societyCommand(["optimze"], { stdout: { write: () => true }, stderr: { write: (s) => { societyErr += s; return true; } } })).toBe(1);
    expect(societyErr).toContain('Unknown society subcommand: optimze. Did you mean "optimize"?');
  });

  it("reports workspace memory store, lifecycle hooks, and installed skills in doctor checks only when files exist", async () => {
    expect(checkProjectMemoryStore({ exists: false })).toBeUndefined();
    expect(checkProjectHooksConfig({ exists: false })).toBeUndefined();
    expect(checkProjectSkillPacks({ exists: false })).toBeUndefined();

    const dir = await makeTmp();
    await mkdir(path.join(dir, ".omega", "skillpacks"), { recursive: true });
    await writeFile(
      path.join(dir, ".omega", "memory.json"),
      JSON.stringify({
        records: [
          { id: "m1", content: "ok", metadata: {} },
          { id: "m2", content: "pending", metadata: { omegaQuarantine: { quarantined: true, reason: "needs_review" } } }
        ]
      }),
      "utf8"
    );
    await writeFile(
      path.join(dir, ".omega", "hooks.json"),
      JSON.stringify({ hooks: [{ event: "PreToolUse", command: "echo ok" }] }),
      "utf8"
    );
    await writeFile(
      path.join(dir, ".omega", "skillpacks", "installations.json"),
      JSON.stringify({ installations: [{ id: "code-review" }, { id: "sql-audit" }] }),
      "utf8"
    );

    const collected = collectDoctorChecks({ OMEGA_HOME: path.join(dir, "home"), PATH: "" }, dir);
    const byId = new Map(collected.results.map((r) => [r.id, r]));

    const mem = byId.get(DOCTOR_MEMORY_STORE_ID);
    expect(mem?.status).toBe("warn");
    expect(mem?.measured).toContain("2 records · 1 quarantined awaiting review");
    expect(mem?.fixCommand).toBe('omega memory search --query "*" --include-quarantined');

    const hooks = byId.get(DOCTOR_HOOKS_CONFIG_ID);
    expect(hooks?.status).toBe("ok");
    expect(hooks?.measured).toBe("1 hook entry configured and valid · supported events: SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, PostToolUseFailure, FileChanged, Stop, Notification, WorktreeCreate");

    const skills = byId.get(DOCTOR_SKILL_PACKS_ID);
    expect(skills?.status).toBe("ok");
    expect(skills?.measured).toBe("2 skill packs registered");

    const badHooks = checkProjectHooksConfig({ exists: true, parseError: "Unexpected token" });
    expect(badHooks?.status).toBe("fail");

    const badMemory = checkProjectMemoryStore({ exists: true, parseError: "Unexpected end of JSON" });
    expect(badMemory?.status).toBe("fail");

    const badSkills = checkProjectSkillPacks({ exists: true, parseError: "Bad JSON" });
    expect(badSkills?.status).toBe("fail");
  });

  it("surfaces /hooks in standard visibility and improves TUI slash intent discovery for flagship features", () => {
    expect(slashDiscoveryVisibility({ name: "/hooks", summary: "lifecycle hooks" })).toBe("standard");
    expect(slashDiscoveryMenuGroup({ name: "/hooks", summary: "lifecycle hooks" })).toBe("settings");
    expect(slashDiscoveryFlow({ name: "/hooks", summary: "lifecycle hooks" })?.id).toBe("safety");
    expect(slashDiscoveryGuidance({ name: "/rewind", summary: "rewind checkpoints" })?.examples).toContain("/rewind 1 --dry-run");
    expect(slashDiscoverySearchText({ name: "/memory", summary: "project memory" })).toContain("bitemporal");
    expect(slashDiscoverySearchText({ name: "/rewind", summary: "rewind turns" })).toContain("time travel");

    const ordered = orderSlashDiscoveryEntries([
      { name: "/home", summary: "home", category: "core" },
      { name: "/society", summary: "society", category: "team" },
      { name: "/permissions", summary: "permissions", category: "operator" },
      { name: "/rewind", summary: "rewind", category: "session" }
    ]).map((e) => e.name);
    expect(ordered.indexOf("/permissions")).toBeLessThan(ordered.indexOf("/rewind"));
    expect(ordered.indexOf("/rewind")).toBeLessThan(ordered.indexOf("/society"));

    const catalog = [
      { name: "/rewind", summary: "rewind turns and file checkpoints", category: "session" },
      { name: "/fork", summary: "fork this session", category: "session" },
      { name: "/hooks", summary: "manage lifecycle hooks", category: "operator" },
      { name: "/tokens", summary: "inspect token budget", category: "session" }
    ];
    expect(searchCommands("time travel", catalog)[0]?.name).toBe("/rewind");
    expect(searchCommands("guardrails", catalog)[0]?.name).toBe("/hooks");
    expect(searchCommands("branch session", catalog)[0]?.name).toBe("/fork");
    expect(searchCommands("token inspector", catalog)[0]?.name).toBe("/tokens");
  });
});
