import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { defineTool, runAgent, withBuiltInToolIdentity, type JsonObject, type ToolCall } from "@omega/core";
import { CONFIRM_ONCE_ONLY_CHOICES, CONFIRM_QUICK_PICK_CHOICES, makeChatApproveTool } from "./approval-gate.js";
import { directoryTrustAutoApprovalGate, recordDirectoryTrustDecision } from "./directory-trust.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { cp, fixtureSandbox, producerInput, scripted, WARNING } from "./approval-sanitize-test-support.js";

// A fresh store with the real production trust posture, in which the fixture workspace is recorded trusted: a session
// grant is a relaxation, and a directory with no decision is reduced, so it would withhold the grant under test.
const trustHome = mkdtempSync(join(tmpdir(), "approval-sanitize-trust-"));
afterAll(() => rmSync(trustHome, { recursive: true, force: true }));
function trustFixtureWorkspace(workspace: string): void {
  recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "fixture-trusted", env: { OMEGA_HOME: trustHome } });
}

beforeEach(() => {
  vi.stubEnv("OMEGA_OFFLINE", "1"); vi.stubEnv("NO_COLOR", "1");
  vi.stubGlobal("fetch", async () => { throw new Error("AS2-G: network forbidden"); });
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

// The oracle is the requested policy, not commandMatchesApprovedPrefix.
// The first scripted call obtains a real session grant; the second goes through runAgent and
// the same gate. The executor is a byte-observing stub: no shell or filesystem mutation occurs.
// A first command that itself carries hidden text never matches a remembered grant, so its card
// offers once or deny only (grantOffered false): it is approved once and no grant is created.
async function sequence(id: string, granted: string[], candidate: string[], rePrompt: boolean, hidden: boolean, grantOffered = true): Promise<void> {
  const prefixes: string[] = [];
  const cards: string[] = [];
  const received: JsonObject[] = [];
  let reads = 0;
  let output = "";
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 120 });
  stdout.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
  const input = producerInput("TERMEXEC", "fixture");
  trustFixtureWorkspace(input.workspace);
  const approveTool = makeChatApproveTool({ stdout, isTty: true, color: false,
    readControlLine: async () => { cards.push(output); output = ""; return ++reads === 1 ? (grantOffered ? "s" : "o") : "d"; }
  }, true, fixtureSandbox(input), false, () => prefixes, undefined, (prefix) => prefixes.push(prefix),
    undefined, undefined, directoryTrustAutoApprovalGate({ workspaceRoot: input.workspace, env: { OMEGA_HOME: trustHome } }));
  const tool = defineTool({
    name: "terminal_exec", description: "Scripted byte observer; no process is spawned",
    inputSchema: { type: "object", properties: { command: { type: "string" }, args: { type: "array", items: { type: "string" } } } },
    annotations: withBuiltInToolIdentity("terminal_exec", { risk: "high", approval: { mode: "always" } }),
    execute(args: JsonObject) { received.push(args); return "ok"; }
  });
  const calls: ToolCall[] = [granted, candidate].map((args, n) => ({
    id: `as2-call-${n}`, name: "terminal_exec", arguments: { command: "chmod", args }
  }));
  try {
    await runAgent({ name: "fixture", instructions: "Use only the scripted calls.", model: "fixture" }, "fixture", {
      providers: [scripted(calls)], tools: [tool], approveTool, approvalRequired: () => "fixture review"
    });
    const firstArgs = received[0]?.["args"];
    if (grantOffered) {
      expect(prefixes.length === 1 && cards[0]?.includes("Safety approval required") === true
        && cards[0]?.includes(CONFIRM_QUICK_PICK_CHOICES) === true,
        `${id}: real displayed session grant was created`).toBe(true);
    } else {
      expect(prefixes.length === 0 && cards[0]?.includes("Safety approval required") === true
        && cards[0]?.includes(CONFIRM_ONCE_ONLY_CHOICES) === true && cards[0]?.includes("[s] session") === false,
        `${id}: a hidden-text command's card offers no session grant, and none is created`).toBe(true);
    }
    expect(Array.isArray(firstArgs) && firstArgs.length === granted.length && firstArgs.every((value, n) => value === granted[n]),
      `${id}: explicit approval executes original argv bytes`).toBe(true);
    expect.soft(reads === (rePrompt ? 2 : 1), `${id}: raw candidate receives the required fresh prompt`).toBe(true);
    expect.soft(received.length === (rePrompt ? 1 : 2), `${id}: denied variant never reaches execution`).toBe(true);
    if (hidden) expect.soft(cards[1]?.includes(WARNING) === true, `${id}: repeated hidden request displays the fixed warning`).toBe(true);
    if (!rePrompt) {
      const secondArgs = received[1]?.["args"];
      expect(Array.isArray(secondArgs) && secondArgs.length === candidate.length && secondArgs.every((value, n) => value === candidate[n]),
        `${id}: printable extension executes original argv bytes`).toBe(true);
    }
  } finally { stdout.destroy(); }
}

// Controls/format members are explicit so membership does not depend on the implementation regex.
const points = [0xfeff, 0x200b, 0x85, 0x202e, 0x7f, 0x200c, 0x200d, 0x2060, 0x2061, 0x2062,
  0x2063, 0x2064, 0xad, 0x2028, 0x2029, 0x61c, 0x200e, 0x200f, 0x2066, 0x2067, 0x2068,
  0x2069, 0x600, 0x180e, 0xe0001, 0x1b, 0x0d];
for (const [index, point] of points.entries()) for (const shape of ["INARG", "NEWARG", "EXACT"] as const) {
  const id = `AS2-G-${shape}-${String(index + 1).padStart(2, "0")}`;
  it(id, async () => {
    const value = cp(point);
    const candidate = shape === "NEWARG" ? ["777", "fixture", value] : ["777", "fixture" + cp(0x20) + value];
    await sequence(id, shape === "EXACT" ? candidate : ["777", "fixture"], candidate, true, true, shape !== "EXACT");
  }, 15_000);
}
const printableCases = [
  { id: "AS2-G-P01", granted: ["777", "fixture"], candidate: ["777", "fixture"], rePrompt: false },
  { id: "AS2-G-P02", granted: ["777", "fixture"], candidate: ["777", "fixture", "extra"], rePrompt: false },
  { id: "AS2-G-P03", granted: ["777", "fixture"], candidate: ["777", "fixture", "extra", "--verbose"], rePrompt: false },
  { id: "AS2-G-P04", granted: ["777", "fixture part"], candidate: ["777", "fixture part", "extra"], rePrompt: false },
  { id: "AS2-G-P05", granted: ["777", "fixture"], candidate: ["777", "fixture-extra"], rePrompt: true },
  { id: "AS2-G-P06", granted: ["777", "fixture "], candidate: ["777", "fixture "], rePrompt: false },
  { id: "AS2-G-P07", granted: ["777", "fixture "], candidate: ["777", "fixture ", "extra"], rePrompt: false },
  { id: "AS2-G-P08", granted: ["777", "fixture "], candidate: ["777", "fixture"], rePrompt: true },
  // Intentional changed behavior mandated by whole-argv matching, not printable extension controls:
  { id: "AS2-G-A04", granted: ["777", "fixture"], candidate: ["777", "fixture "], rePrompt: true },
  { id: "AS2-G-A01", granted: ["777", "fixture"], candidate: ["777", "fixture extra"], rePrompt: true },
  { id: "AS2-G-A02", granted: ["777", "fixture part"], candidate: ["777", "fixture", "part"], rePrompt: true },
  { id: "AS2-G-A03", granted: ["777", "fixture", "part"], candidate: ["777", "fixture part"], rePrompt: true }
];
for (const row of printableCases) it(row.id, () => sequence(row.id, row.granted, row.candidate, row.rePrompt, false), 15_000);

// Frozen printable card rows traced to 43a7685b approval-gate.ts renderConfirmGate and its
// commandLineFromArgs(...).trim() input. Do not derive this oracle from the candidate renderer.
const baselineCard = (command: string): string => [
  "", "  Safety approval required", "  +------------------------------------------------------------",
  "  | from   : foreground", `  | command: ${command}`, "  | risk   : high", "  | factor : world_writable_chmod",
  "  | reason : makes files world-writable", "  | sandbox: /approval-fixture",
  "  | choices: [o] once / [s] session / [d] deny", "  +------------------------------------------------------------",
  "  Choice: [o] once / [s] session / [d] deny (default: deny) >", ""
].join("\n");
const displays = [
  { id: "AS2-D-P01", command: "chmod", args: ["777", "fixture"], expected: "chmod 777 fixture" },
  { id: "AS2-D-P02", command: "chmod", args: ["777", "fixture "], expected: "chmod 777 fixture" },
  { id: "AS2-D-P03", command: "chmod", args: ["777", "fixture   "], expected: "chmod 777 fixture" },
  { id: "AS2-D-P04", command: "  chmod", args: ["777", "fixture"], expected: "chmod 777 fixture" },
  { id: "AS2-D-P05", command: "chmod", args: ["777", "fixture part"], expected: "chmod 777 fixture part" },
  { id: "AS2-D-P06", command: "chmod", args: ["777", "fixture  part"], expected: "chmod 777 fixture  part" }
];
for (const row of displays) it(row.id, async () => {
  let output = "";
  let reads = 0;
  const input = producerInput("TERMEXEC", "fixture");
  trustFixtureWorkspace(input.workspace);
  // A session store, as chat has: a gate with none offers once or deny only, not the pinned session card.
  const approve = makeChatApproveTool({ stdout: { write(value) {
    const text = String(value); if (text.includes("Safety approval required")) output += text; return true;
  } },
    isTty: true, color: false, readControlLine: async () => { reads += 1; return "d"; }
  }, true, fixtureSandbox(input), false, () => [], undefined, () => {}, undefined, undefined,
    directoryTrustAutoApprovalGate({ workspaceRoot: input.workspace, env: { OMEGA_HOME: trustHome } }));
  const request = asBuiltInCall({ ...input.request, arguments: { command: row.command, args: row.args } });
  const decision = await approve(request);
  expect(!decision.approved && reads === 1, `${row.id}: real terminal producer reached line card`).toBe(true);
  // Measure the actual safety-card write, not the separately emitted cognition explanation.
  // Compare every card row byte-for-byte, without normalizing any whitespace.
  const rendered = output;
  expect.soft(rendered === baselineCard(row.expected), `${row.id}: printable rows equal the pinned baseline bytes`).toBe(true);
  expect(!output.includes(WARNING), `${row.id}: printable card has no hidden text warning`).toBe(true);
  expect(request.arguments["args"] === row.args && request.arguments["command"] === row.command,
    `${row.id}: printable display does not rewrite authority bytes`).toBe(true);
});
