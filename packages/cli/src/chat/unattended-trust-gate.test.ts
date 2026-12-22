/**
 * GATE-CMP-019 round 4 — the FIFTH assembly, and the rule it shares with the fourth.
 *
 * `omega code-worker chat` roots its sandbox at the operator's own directory
 * (`code-worker-command.ts`: `--sandbox-root` ?? `--cwd` ?? `io.cwd` ?? `process.cwd()`) and every
 * shipped worker profile declares `governance.approval: "auto-approve"`, which records an approval for
 * EVERY risky call. It supplies its handler through `buildGovernance`, so the round-4 census keyed to
 * the literal `approveTool:` could not see it either.
 *
 * These cases drive the shared rule with REAL recorded trust state (the ceremony's own writer and the
 * same `directoryTrustAutoApprovalGate` the four other assemblies take), not with a hand-set boolean.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolAnnotations, ToolApprovalRequest, ToolCall, ToolDefinition } from "@omega/core";
import { directoryTrustAutoApprovalGate, recordDirectoryTrustDecision, resolveDirectoryKey } from "./directory-trust.js";
import {
  REDUCED_TRUST_WAY_OUT,
  RE_DECIDE_WITH_OMEGA_CHAT,
  chatReducedTrustNotice,
  TRUST_DIRECTORY_COMMAND,
  firstApprovalRequirement,
  reducedForgeApprovalRequirement,
  reducedNetworkApprovalRequirement,
  reducedTrustSessionNotice,
  toolReachesNetwork,
  unattendedReducedTrustDecision
} from "./unattended-trust-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const undo of cleanup.splice(0)) undo();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Point the trust store at a throwaway home so the suite never reads the developer's real one. */
function hermeticOmegaHome(): void {
  const home = mkdtempSync(path.join(tmpdir(), "omega-cw-home-"));
  const prior = process.env.OMEGA_HOME;
  process.env.OMEGA_HOME = home;
  cleanup.push(() => {
    if (prior === undefined) delete process.env.OMEGA_HOME;
    else process.env.OMEGA_HOME = prior;
    rmSync(home, { recursive: true, force: true });
  });
}

function approval(toolName: string, annotations?: ToolApprovalRequest["annotations"]): ToolApprovalRequest {
  return {
    id: `a-${toolName}`,
    toolName: toolName as ToolApprovalRequest["toolName"],
    callId: `c-${toolName}`,
    arguments: { path: "doomed.txt", command: "rm", args: ["-rf", "."] },
    reason: "test",
    ...(annotations !== undefined ? { annotations } : {})
  };
}

/**
 * The refusal names a next step that works: the command that trusts the directory, which changes a
 * decision already recorded (directory-trust-command.test.ts proves it does), or `omega chat`, whose gate can ask.
 * Never `--trust-directory`, which only answers a directory with no decision yet (`directory-trust-argv.ts`).
 */
function expectHintThatWorks(reason: string | undefined, tool: string): void {
  expect(reason, tool).toContain("trust this directory: run `omega permissions trust-directory trusted` in it, at a terminal.");
  expect(reason, tool).toContain("Or run it from `omega chat`, which can ask you first.");
  expect(reason, tool).not.toContain("--trust-directory");
}

describe("GATE-CMP-019 — an unattended surface in a REDUCED directory", () => {
  it("refuses the acting tools and still permits declared reads", () => {
    hermeticOmegaHome();
    const workspace = tempDir("omega-cw-ws-");
    const env = process.env;
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "reduced", sessionId: "ceremony", env });
    const trust = directoryTrustAutoApprovalGate({ workspaceRoot: workspace, env });
    expect(trust()).toBe(false);

    for (const [tool, annotations] of [
      ["file_delete", { destructive: true, risk: "high" }],
      ["shell", { destructive: true, risk: "high" }],
      ["terminal_exec", { destructive: true, risk: "high" }],
      ["edit_file", { destructive: true, risk: "high" }],
      // Declares nothing: refused for not CLAIMING to be a read, rather than for being on a list.
      ["some_tool_added_next_year", undefined]
    ] as const) {
      const decision = unattendedReducedTrustDecision({
        request: approval(tool, annotations as ToolApprovalRequest["annotations"]),
        trustAllowsAutoApprovals: trust(),
        hint: REDUCED_TRUST_WAY_OUT
      });
      expect(decision?.approved, tool).toBe(false);
      expect(decision?.reason, tool).toContain("REDUCED");
      expectHintThatWorks(decision?.reason, tool);
    }

    // Omega's own file_read carries its identity; the same claim from a tool with no provenance does not count.
    const read = unattendedReducedTrustDecision({
      request: asBuiltInCall(approval("file_read", { readOnly: true, risk: "high" })),
      trustAllowsAutoApprovals: trust(),
      hint: REDUCED_TRUST_WAY_OUT
    });
    expect(read?.approved).toBe(true);
    const claim = unattendedReducedTrustDecision({
      request: approval("file_read", { readOnly: true, risk: "high" }),
      trustAllowsAutoApprovals: trust(),
      hint: RE_DECIDE_WITH_OMEGA_CHAT
    });
    expect(claim?.approved).toBe(false);
  });

  it("withholds NOTHING in a trusted directory, and refuses in one with no decision (an undecided directory is reduced)", () => {
    hermeticOmegaHome();
    const undecided = tempDir("omega-cw-undecided-");
    const trusted = tempDir("omega-cw-trusted-");
    const env = process.env;
    recordDirectoryTrustDecision({ workspaceRoot: trusted, decision: "trusted", sessionId: "ceremony", env });

    const trust = directoryTrustAutoApprovalGate({ workspaceRoot: trusted, env });
    expect(trust()).toBe(true);
    // `undefined` ⇒ the rule declines to decide and the caller's own policy runs.
    expect(unattendedReducedTrustDecision({
      request: approval("file_delete", { destructive: true, risk: "high" }),
      trustAllowsAutoApprovals: trust(),
      hint: REDUCED_TRUST_WAY_OUT
    })).toBeUndefined();

    const none = directoryTrustAutoApprovalGate({ workspaceRoot: undecided, env });
    expect(none()).toBe(false);
    expect(unattendedReducedTrustDecision({
      request: approval("file_delete", { destructive: true, risk: "high" }),
      trustAllowsAutoApprovals: none(),
      hint: REDUCED_TRUST_WAY_OUT
    })?.approved).toBe(false);
  });

  it("reads the decision FRESH, so a mid-run re-decision applies to the very next call", () => {
    hermeticOmegaHome();
    const workspace = tempDir("omega-cw-fresh-");
    const env = process.env;
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "ceremony", env });
    const trust = directoryTrustAutoApprovalGate({ workspaceRoot: workspace, env });
    expect(trust()).toBe(true);
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "reduced", sessionId: "ceremony", env });
    expect(trust()).toBe(false);
    expect(unattendedReducedTrustDecision({
      request: approval("file_delete", { destructive: true, risk: "high" }),
      trustAllowsAutoApprovals: trust(),
      hint: REDUCED_TRUST_WAY_OUT
    })?.approved).toBe(false);
  });
});

/**
 * Audit F-L02-01, build fix 3: in a REDUCED directory a read that reaches the network ASKS. On an unattended
 * surface nobody can answer, so it is refused. Keyed to the declaration (`openWorld`, or a `network` permission),
 * the same way the read half is keyed to `readOnly`. These annotations are the ones the shipped tools declare.
 */
const NETWORK_PERMISSION = { id: "x.network", label: "Reach the network", surface: "network", grants: ["network"], scope: "network", reason: "test", risk: "low", duration: "per-call" } as const;
const NETWORK_READS: ReadonlyArray<readonly [string, ToolAnnotations]> = [
  ["fetch_url", { readOnly: true, openWorld: true, risk: "high", approval: { mode: "on-risk" }, permissions: [{ ...NETWORK_PERMISSION, risk: "high" }] }],
  ["web_search", { readOnly: true, openWorld: true, risk: "low", permissions: [NETWORK_PERMISSION] }],
  ["browser_open", { readOnly: true, destructive: false, openWorld: true, risk: "high", approval: { mode: "on-risk" } }],
  // An MCP read from a server the app does not trust is imported open-world (`mcp.ts`).
  ["mcp_docs_lookup", { readOnly: true, openWorld: true, risk: "low", approval: { mode: "never" } }],
  // No `openWorld`, but a declared network permission: still reaches the network.
  ["status_probe", { readOnly: true, risk: "low", approval: { mode: "never" }, permissions: [NETWORK_PERMISSION] }]
];
const LOCAL_READS: ReadonlyArray<readonly [string, ToolAnnotations]> = [
  ["file_read", { readOnly: true, openWorld: false, risk: "high", approval: { mode: "never" } }],
  ["grep", { readOnly: true, openWorld: false, risk: "low", approval: { mode: "never" } }]
];
const definition = (name: string, annotations: ToolAnnotations | undefined): ToolDefinition => ({
  name: name as ToolDefinition["name"],
  description: name,
  inputSchema: { type: "object" },
  ...(annotations !== undefined ? { annotations } : {}),
  execute: () => null
});
const toolCall = (name: string): ToolCall => ({ id: `c-${name}`, name: name as ToolCall["name"], arguments: {} });

describe("F-L02-01 build fix 3 — in a REDUCED directory a read that reaches the network asks", () => {
  it("refuses every read that reaches the network on an unattended surface, and still approves local reads", () => {
    hermeticOmegaHome();
    const workspace = tempDir("omega-cw-net-");
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "reduced", sessionId: "ceremony", env: process.env });
    const trust = directoryTrustAutoApprovalGate({ workspaceRoot: workspace, env: process.env });
    for (const [tool, annotations] of NETWORK_READS) {
      expect(toolReachesNetwork(annotations), tool).toBe(true);
      const decision = unattendedReducedTrustDecision({ request: asBuiltInCall(approval(tool, annotations)), trustAllowsAutoApprovals: trust(), hint: REDUCED_TRUST_WAY_OUT });
      expect(decision?.approved, tool).toBe(false);
      expect(decision?.reason, tool).toContain(`REDUCED (directory trust), and ${tool} reaches the network, so it asks first`);
      expectHintThatWorks(decision?.reason, tool);
    }
    for (const [tool, annotations] of LOCAL_READS) {
      expect(toolReachesNetwork(annotations), tool).toBe(false);
      const decision = unattendedReducedTrustDecision({ request: asBuiltInCall(approval(tool, annotations)), trustAllowsAutoApprovals: trust(), hint: REDUCED_TRUST_WAY_OUT });
      expect(decision?.approved, tool).toBe(true);
    }
  });

  it("sends every network call to the gate in a reduced or undecided directory, whatever the tool's own policy; local tools and a trusted directory keep theirs", () => {
    hermeticOmegaHome();
    const reduced = tempDir("omega-cw-net-reduced-");
    const trusted = tempDir("omega-cw-net-trusted-");
    const undecided = tempDir("omega-cw-net-undecided-");
    recordDirectoryTrustDecision({ workspaceRoot: reduced, decision: "reduced", sessionId: "ceremony", env: process.env });
    recordDirectoryTrustDecision({ workspaceRoot: trusted, decision: "trusted", sessionId: "ceremony", env: process.env });
    const requirement = (workspace: string) =>
      reducedNetworkApprovalRequirement(directoryTrustAutoApprovalGate({ workspaceRoot: workspace, env: process.env }));
    // web_fetch is not declared read-only, and asks nobody by its own policy (risk low, no approval mode).
    const webFetch = ["web_fetch", { readOnly: false, destructive: false, openWorld: true, risk: "low", permissions: [NETWORK_PERMISSION] }] as const;
    for (const [tool, annotations] of [...NETWORK_READS, webFetch]) {
      expect(requirement(reduced)(definition(tool, annotations), toolCall(tool)), tool).toContain(`${tool} reaches the network`);
      expect(requirement(trusted)(definition(tool, annotations), toolCall(tool)), tool).toBeUndefined();
      // An undecided directory is reduced.
      expect(requirement(undecided)(definition(tool, annotations), toolCall(tool)), tool).toContain(`${tool} reaches the network`);
    }
    for (const [tool, annotations] of [...LOCAL_READS, ["unannotated", undefined] as const]) {
      expect(requirement(reduced)(definition(tool, annotations), toolCall(tool)), tool).toBeUndefined();
    }
  });
});

/**
 * WHAT THE CODE-WORKER WIRING BUYS, pinned so it cannot be quietly mis-sold.
 *
 * `omega code-worker` takes the shared rule above at its `buildGovernance` seam. By their OWN policy no
 * tool on today's registry reaches it: the lane mounts the Terminal-Bench tools, whose two acting members
 * declare `approval: { mode: "never" }`, and `runtime.ts` `toolApprovalReason` returns `undefined` for
 * those. What reaches it is the routing (audit F-L02-01, build fix 3): in a REDUCED directory
 * `reducedNetworkApprovalRequirement` sends `terminal.exec`, which declares `openWorld`, to the gate,
 * where it is refused. If a gated tool is ever mounted here, or those annotations change, this test
 * FAILS and whoever made the change is told what the directory-trust wrapper now decides.
 */
describe("GATE-CMP-019 — what the code-worker wiring decides on today's toolkit", () => {
  it("by its own policy every tool bypasses the approval handler; a reduced directory routes only terminal.exec there, and refuses it", async () => {
    const { codeWorkerChatToolRegistry } = await import("../code-worker-chat-runtime.js");
    const registry = codeWorkerChatToolRegistry({ args: [], env: process.env } as never);
    const tools = registry.list();
    expect(tools.length).toBeGreaterThan(0);

    // The same predicate `runtime.ts` `toolApprovalReason` applies, at the `"high"` threshold every
    // assembly passes: a tool that fails it is never routed to ANY approval handler.
    // EXACT mirror of `runtime.ts` `riskRank`: low=1 medium=2 high=3 critical=4, threshold "high".
    // ("moderate" belongs to the COMMAND risk vocabulary — it is not a `ToolRiskLevel`.)
    const RANK: Readonly<Record<string, number>> = { low: 1, medium: 2, high: 3, critical: 4 };
    const reachesGate = (annotations: ToolAnnotations | undefined): boolean => {
      if (annotations === undefined) return false;
      const mode = annotations.approval?.mode;
      if (mode === "never") return false;
      if (mode === "always") return true;
      const atHigh = annotations.risk !== undefined && (RANK[annotations.risk] ?? 0) >= RANK.high!;
      if (mode === "on-risk") return atHigh;
      return annotations.destructive === true || atHigh;
    };

    const gatedTools = tools.filter((tool) => reachesGate(tool.annotations)).map((tool) => tool.name);
    expect(gatedTools).toEqual([]);

    // ...and the two acting tools are gate-exempt BY EXPLICIT DECLARATION, not by omission.
    for (const name of ["terminal.exec", "terminal.write_file"]) {
      const tool = tools.find((candidate) => candidate.name === name);
      expect(tool, name).toBeDefined();
      expect(tool?.annotations?.approval?.mode, name).toBe("never");
      expect(tool?.annotations?.destructive, name).toBe(true);
    }

    // In a REDUCED directory the routing sends exactly the tool that reaches the network, and the rule refuses it.
    hermeticOmegaHome();
    const workspace = tempDir("omega-cw-registry-");
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "reduced", sessionId: "ceremony", env: process.env });
    const trust = directoryTrustAutoApprovalGate({ workspaceRoot: workspace, env: process.env });
    const requirement = reducedNetworkApprovalRequirement(trust);
    const routed = tools.filter((tool) => requirement(tool, toolCall(tool.name)) !== undefined).map((tool) => tool.name);
    expect(routed).toEqual(["terminal.exec"]);
    const exec = tools.find((tool) => tool.name === "terminal.exec")!;
    const decision = unattendedReducedTrustDecision({ request: approval(exec.name, exec.annotations), trustAllowsAutoApprovals: trust() });
    expect(decision?.approved).toBe(false);
    expect(decision?.reason).toContain("REDUCED (directory trust), and terminal.exec is not a read-only action");
    expectHintThatWorks(decision?.reason, exec.name);
  }, 60_000);
});

/**
 * Ruling 92 (4)-(5): the forge's tools declare nothing, so the network routing cannot see them. In a REDUCED directory
 * `forge_tool`, `improve_tool` and every tool the forge adopted are routed by forge membership, and trust is read on
 * every call, so a decision recorded mid-run catches the very next call. A tool the forge did not make is untouched.
 */
describe("ruling 92 — the forge's tools in a REDUCED directory", () => {
  const forged: ToolDefinition = { name: "send_notes", description: "forged", inputSchema: { type: "object" }, execute: async () => "ok" };
  const lookalike: ToolDefinition = { ...forged };
  const forge = { registeredTools: () => [forged] };

  it("routes forge_tool, improve_tool and the forge's adopted tool in a reduced or undecided directory; a trusted one keeps their own policies", () => {
    hermeticOmegaHome();
    const reduced = tempDir("omega-forge-reduced-");
    const trusted = tempDir("omega-forge-trusted-");
    const undecided = tempDir("omega-forge-undecided-");
    recordDirectoryTrustDecision({ workspaceRoot: reduced, decision: "reduced", sessionId: "ceremony", env: process.env });
    recordDirectoryTrustDecision({ workspaceRoot: trusted, decision: "trusted", sessionId: "ceremony", env: process.env });
    const requirement = (workspace: string) =>
      reducedForgeApprovalRequirement(directoryTrustAutoApprovalGate({ workspaceRoot: workspace, env: process.env }), forge);
    for (const name of ["forge_tool", "improve_tool"]) {
      expect(requirement(reduced)(definition(name, { readOnly: false, risk: "medium" }), toolCall(name)), name).toContain("is a forge tool");
    }
    expect(requirement(reduced)(forged, toolCall(forged.name))).toContain("send_notes is a forge tool");
    // Keyed to the forge's own definition, not to a name: a different tool that shares the name is not the forge's.
    expect(requirement(reduced)(lookalike, toolCall(lookalike.name))).toBeUndefined();
    expect(requirement(reduced)(definition("file_read", { readOnly: true }), toolCall("file_read"))).toBeUndefined();
    expect(requirement(trusted)(forged, toolCall(forged.name))).toBeUndefined();
    expect(requirement(trusted)(definition("forge_tool", { readOnly: false }), toolCall("forge_tool"))).toBeUndefined();
    // An undecided directory is reduced.
    expect(requirement(undecided)(forged, toolCall(forged.name))).toContain("send_notes is a forge tool");
    expect(requirement(undecided)(definition("forge_tool", { readOnly: false }), toolCall("forge_tool"))).toContain("is a forge tool");
    // No forge built: nothing is routed.
    const noForge = reducedForgeApprovalRequirement(directoryTrustAutoApprovalGate({ workspaceRoot: reduced, env: process.env }), undefined);
    expect(noForge(definition("forge_tool", { readOnly: false }), toolCall("forge_tool"))).toBeUndefined();
  });

  it("reads trust per call: a reduced decision recorded mid-run routes the next forge call", () => {
    hermeticOmegaHome();
    const workspace = tempDir("omega-forge-midrun-");
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "ceremony", env: process.env });
    const trust = directoryTrustAutoApprovalGate({ workspaceRoot: workspace, env: process.env });
    const requirement = firstApprovalRequirement(reducedNetworkApprovalRequirement(trust), reducedForgeApprovalRequirement(trust, forge));
    expect(requirement(forged, toolCall(forged.name))).toBeUndefined();
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "reduced", sessionId: "another-process", env: process.env });
    expect(requirement(forged, toolCall(forged.name))).toContain("is a forge tool");
    expect(requirement(definition("forge_tool", { readOnly: false }), toolCall("forge_tool"))).toContain("is a forge tool");
    // The unattended rule refuses what was routed, naming the way out.
    const decision = unattendedReducedTrustDecision({ request: approval(forged.name), trustAllowsAutoApprovals: trust() });
    expect(decision?.approved).toBe(false);
    expectHintThatWorks(decision?.reason, forged.name);
  });

  it("a forged tool the forge later replaced or retired is still the forge's: the runtime keeps calling what it took", () => {
    hermeticOmegaHome();
    const workspace = tempDir("omega-forge-healed-");
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "reduced", sessionId: "ceremony", env: process.env });
    const held: ToolDefinition[] = [forged];
    const requirement = reducedForgeApprovalRequirement(directoryTrustAutoApprovalGate({ workspaceRoot: workspace, env: process.env }), { registeredTools: () => held });
    // improve_tool is the call during which a self-heal pass swaps the forge's definition: the check sees it first.
    expect(requirement(definition("improve_tool", { readOnly: false, risk: "medium" }), toolCall("improve_tool"))).toContain("is a forge tool");
    const repaired: ToolDefinition = { ...forged, description: "repaired" };
    held.splice(0, held.length, repaired);
    expect(requirement(forged, toolCall(forged.name)), "the definition the runtime registered").toContain("is a forge tool");
    expect(requirement(repaired, toolCall(repaired.name))).toContain("is a forge tool");
    held.splice(0, held.length);
    expect(requirement(forged, toolCall(forged.name)), "retired from the forge, still registered in the runtime").toContain("is a forge tool");
    expect(requirement(lookalike, toolCall(lookalike.name))).toBeUndefined();
  });

  it("the session notice is one line that says commands and network tools ask, and names the command", () => {
    hermeticOmegaHome();
    const workspace = tempDir("omega-notice-");
    const notice = reducedTrustSessionNotice({ surface: "omega code-worker", directory: workspace, outcome: "stop", extra: "the tool forge is off" });
    expect(notice.endsWith("\n")).toBe(true);
    expect(notice.trimEnd().includes("\n")).toBe(false);
    expect(notice).toContain("omega code-worker: this directory is running REDUCED (directory trust), so commands and network tools ask before they run, and nobody here can answer, so the run stops at the first one; the tool forge is off.");
    expect(notice).toContain(`To trust it, run \`${TRUST_DIRECTORY_COMMAND}\` in `);
    expect(reducedTrustSessionNotice({ surface: "omega web", directory: workspace, outcome: "refuse" })).toContain("so commands and network tools ask before they run, and nobody here can answer, so they are refused. To trust it");
    expect(reducedTrustSessionNotice({ surface: "omega chat", directory: workspace, outcome: "ask" })).toContain("so commands and network tools ask before they run, unless you chose full access. To trust it");
    expect(REDUCED_TRUST_WAY_OUT).toContain(TRUST_DIRECTORY_COMMAND);
  });

  it("omega chat's session line says what happens there: it asks, the run stops (nobody can answer), or full access approves every call", () => {
    hermeticOmegaHome();
    const workspace = tempDir("omega-chat-notice-");
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "reduced", sessionId: "ceremony", env: process.env });
    const line = (input: { readonly fullAccess?: boolean; readonly nobodyCanAnswer?: string }) =>
      chatReducedTrustNotice({ workspaceRoot: workspace, env: process.env, ...input });
    expect(line({})).toContain("omega chat: this directory is running REDUCED (directory trust), so commands and network tools ask before they run, unless you chose full access. To trust it");
    expect(line({ nobodyCanAnswer: "this session has no terminal" })).toContain("so commands and network tools ask before they run, and nobody here can answer, so the run stops at the first one. To trust it");
    // --dangerously-allow-all-tools: full access approves every call, and the line says so, piped or not.
    for (const nobodyCanAnswer of [undefined, "this session has no terminal"]) {
      const fullAccess = line({ fullAccess: true, ...(nobodyCanAnswer !== undefined ? { nobodyCanAnswer } : {}) });
      expect(fullAccess).toContain("omega chat: this directory is running REDUCED (directory trust), but full access approves every call, commands and network tools included. To trust it");
      expect(fullAccess).not.toContain("ask before they run");
    }
    // The page quotes each surface's own line exactly (docs/public-docs/chat/sandbox-and-safety-trust.md, Directory trust).
    const page = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../docs/public-docs/chat/sandbox-and-safety-trust.md"), "utf8");
    const quoted = (line: string) => line.trimEnd().replace(resolveDirectoryKey(workspace), "*directory*");
    for (const printed of [
      line({}),
      line({ nobodyCanAnswer: "this session has no terminal" }),
      line({ fullAccess: true }),
      reducedTrustSessionNotice({ surface: "omega web", directory: workspace, outcome: "refuse" }),
      reducedTrustSessionNotice({ surface: "omega code-worker", directory: workspace, outcome: "stop", extra: "the tool forge is off, since a forged tool can read files and reach the network" })
    ]) expect(page, quoted(printed)).toContain(`| ${quoted(printed)}`);
    const trusted = tempDir("omega-chat-notice-trusted-");
    recordDirectoryTrustDecision({ workspaceRoot: trusted, decision: "trusted", sessionId: "ceremony", env: process.env });
    expect(chatReducedTrustNotice({ workspaceRoot: trusted, env: process.env, fullAccess: true })).toBe("");
  });
});
