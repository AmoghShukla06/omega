/**
 * Test support for the sandbox journey checks (ome74sbux2).
 *
 * - An interpreter host that runs the engine in this process, as the inline test host does, but reports the sandbox
 *   receipt a Docker launch reports (backend docker, the pinned image, network none, probe ok). It lets a check read
 *   what the transcript and `/scripts` say about where a run ran without starting a container. Not a boundary.
 * - The chat approval gate wired as the card-gate tests wire it, so a check reads the exact card request the gate
 *   raises for a `run_orchestration_script` call, and that request mapped the way the live controller maps it for
 *   the full-screen overlay.
 *
 * No model or provider is called.
 */
import {
  InMemoryOmegaDurableTaskJournalStore,
  type JsonObject,
  type LocalSandbox,
  type ToolApprovalRequest,
  type ToolDefinition,
} from "@omega/core";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeChatApproveTool } from "./approval-gate.js";
import { directoryTrustAutoApprovalGate, recordDirectoryTrustDecision } from "./directory-trust.js";
import type { OrchestrationInterpreterHost } from "./orchestration-script-host.js";
import { createInlineInterpreterHost } from "./orchestration-script-inline-host.test-helper.js";
import { ORCHESTRATION_DOCKER_IMAGE } from "./orchestration-script-launcher-docker.js";
import {
  createOrchestrationScriptTool,
  type CreateOrchestrationScriptToolOptions,
} from "./orchestration-script-tool.js";
import { FakeLaneLauncher, RUN_A, TEST_ROSTER } from "./orchestration-script.test-helper.js";
import type { TuiApprovalRequest } from "./tui/types.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

/** The receipt a Docker run with a passing probe records (orchestration-script-host.ts). */
export const DOCKER_SANDBOX_RECEIPT = Object.freeze({
  backend: "docker" as const,
  image: ORCHESTRATION_DOCKER_IMAGE,
  network: "none" as const,
  probe: "ok" as const,
});

/** A host that reports {@link DOCKER_SANDBOX_RECEIPT} and runs the script inline. */
export function createDockerReceiptTestHost(): OrchestrationInterpreterHost {
  const inline = createInlineInterpreterHost();
  return {
    kind: "child-process",
    async open(input, options) {
      options?.onSandboxReceipt?.({ ...DOCKER_SANDBOX_RECEIPT });
      return await inline.open(input, options);
    },
  };
}

/** The walk's first script: the sum of the first 20 primes. It names no agent, so it starts no lane. */
export const PRIMES_SCRIPT = [
  'phase("compute");',
  "const primes = [];",
  "for (let n = 2; primes.length < 20; n += 1) {",
  "  if (primes.every((p) => n % p !== 0)) primes.push(n);",
  "}",
  'log("primes", primes.join(", "));',
  "return { count: primes.length, sum: primes.reduce((a, b) => a + b, 0), last: primes.at(-1) };",
].join("\n");

/** A script that names the read-only `scout` agent, so it starts a lane. */
export const SCOUT_SCRIPT = [
  'phase("scan");',
  'const notes = await agent("Summarise README.md", { agent: "scout" });',
  "return notes;",
].join("\n");

export const GATE_CHAT = { sessionId: "ome74sbux2-gate", userId: "operator" };
export const fixtureSandbox = (root = "/work"): LocalSandbox =>
  ({
    root,
    async readFile(): Promise<string> {
      return "";
    },
    inspectCommand: () => ({ unresolved: [] }),
  }) as unknown as LocalSandbox;

/** The orchestration-script tool on the inline host with a fake launcher and in-memory journals. */
export function buildScriptTool(
  overrides: Partial<CreateOrchestrationScriptToolOptions> = {},
): ToolDefinition {
  const journals = new Map<string, InMemoryOmegaDurableTaskJournalStore>();
  return createOrchestrationScriptTool({
    getLauncher: () => new FakeLaneLauncher(),
    getSubagents: () => TEST_ROSTER,
    openJournal: (runId) => {
      const journal = journals.get(runId) ?? new InMemoryOmegaDurableTaskJournalStore();
      journals.set(runId, journal);
      return journal;
    },
    host: createInlineInterpreterHost(),
    env: {},
    newRunId: () => RUN_A,
    ...overrides,
  });
}

export function scriptApprovalRequest(
  tool: ToolDefinition,
  callId: string,
  args: JsonObject,
): ToolApprovalRequest {
  return {
    id: `approval-${callId}`,
    toolName: tool.name,
    callId,
    arguments: args,
    reason: "high-risk tool",
    ...scriptApprovalAnnotations(tool),
  } as ToolApprovalRequest;
}

/** The tool's own annotations and risk, read from null-prototype copies. */
function scriptApprovalAnnotations(tool: ToolDefinition): Record<string, unknown> {
  const own = Object.assign(Object.create(null) as Record<string, unknown>, tool);
  if (own["annotations"] === undefined) return {};
  const annotations = Object.assign(
    Object.create(null) as Record<string, unknown>,
    own["annotations"],
  );
  return {
    ...(annotations["risk"] !== undefined ? { risk: annotations["risk"] } : {}),
    annotations: own["annotations"],
  };
}

/**
 * The chat gate in default mode, in a TTY, with the test roster. `answer` decides each card; a function can call
 * `request.reportDecline("denied")` first to answer the way the overlay's deny does.
 */
export function scriptGate(
  answer: boolean | ((request: ChatConfirmRequest) => boolean | Promise<boolean>),
) {
  const asked: ChatConfirmRequest[] = [];
  const io = {
    env: {},
    confirm: async (request: ChatConfirmRequest) => {
      asked.push(request);
      return typeof answer === "function" ? answer(request) : answer;
    },
  } as unknown as ChatCommandIo;
  // GATE-CMP-019: the posture comes from the directory-trust gate, as on the other assemblies. The fixture directory
  // is recorded as trusted in a private trust home, so the card flow under test is the full-access one.
  const trustHome = mkdtempSync(path.join(tmpdir(), "omega-script-gate-trust-"));
  const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-script-gate-workspace-"));
  const trustEnv = { OMEGA_HOME: trustHome };
  recordDirectoryTrustDecision({
    workspaceRoot,
    decision: "trusted",
    sessionId: "ome74sbux2-gate",
    env: trustEnv,
  });
  const approve = makeChatApproveTool(
    io,
    true,
    fixtureSandbox(),
    false,
    () => [],
    undefined,
    undefined,
    () => "default",
    undefined,
    directoryTrustAutoApprovalGate({ workspaceRoot, env: trustEnv }),
    undefined,
    undefined,
    () => TEST_ROSTER,
  );
  return { approve: (request: ToolApprovalRequest) => approve(request, GATE_CHAT), asked };
}

/** Raises the card for `args` and returns the request the gate gave the confirm handler (or the refusal). */
export async function raiseScriptCard(
  args: JsonObject,
  answer: boolean | ((request: ChatConfirmRequest) => boolean | Promise<boolean>) = false,
) {
  const tool = buildScriptTool();
  const { approve, asked } = scriptGate(answer);
  const decision = await approve(scriptApprovalRequest(tool, `call-${randomUUID()}`, args));
  return { decision, asked, request: asked[0] };
}

/**
 * The overlay request the live controller builds from a gate request (live-controller.ts `h.onApproval`). Every
 * field of the gate request is carried, so a field a later change adds reaches the overlay in this check too.
 */
export function overlayRequestFrom(request: ChatConfirmRequest): TuiApprovalRequest {
  const rest = Object.assign(Object.create(null) as Record<string, unknown>, request);
  const grants = rest["grants"] as ChatConfirmRequest["grants"];
  const refusalReason = rest["refusalReason"] as ChatConfirmRequest["refusalReason"];
  for (const key of ["reportDecline", "onApprovalScope", "grants", "refusalReason"])
    delete rest[key];
  return {
    ...(rest as unknown as TuiApprovalRequest),
    id: "ome74sbux2-card",
    command: request.command,
    risk: String(request.risk),
    ...(refusalReason !== undefined
      ? { detail: refusalReason, allowedDecisions: ["deny"] }
      : grants !== undefined
        ? { allowedDecisions: ["deny", "once", ...grants.filter((grant) => grant !== "always")] }
        : {}),
    allowPermanent: false,
    fromLocalGate: true,
    requestedAt: new Date().toISOString(),
  } as TuiApprovalRequest;
}

const ESC = "\u001b";

/** A frame without colour codes or card borders, each line trimmed; a script row's inner `│` is kept. */
export const readableFrame = (text: string): string =>
  text
    .split(new RegExp(`${ESC}\\[[0-9;]*m`, "g"))
    .join("")
    .replace(/[║╔╗╚╝═╭╮╰╯─]/g, " ")
    .split("\n")
    .map((line) => line.trim().replace(/^│\s?/u, "").replace(/\s?│$/u, "").trim())
    .join("\n");

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));
