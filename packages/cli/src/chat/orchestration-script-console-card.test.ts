// The Console decides an orchestration script on the same card the terminal shows: the registered text is the whole
// card (script, args, limits, run target), and a Console approval counts only for that text.
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { LocalSandbox } from "@omega/core";
import { makeChatApproveTool, withOrchestrationScriptGateRecording } from "./approval-gate.js";
import type { OrchestrationScriptStudioRecorder } from "./orchestration-script-studio-recorder.js";
import type {
  RemoteScriptApproval,
  RemoteScriptDecision,
} from "./orchestration-script-remote-approval.js";

vi.setConfig({ testTimeout: 30_000 });
const SCRIPT = "return 1;";
const ARGS = { note: "lane instructions the script never shows" };
const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

async function decideOnConsole(
  approvedSha: (registered: string) => string,
): Promise<{ readonly registered: string; readonly approved: boolean }> {
  let registered = "";
  const approve = (subjectSha256: string): RemoteScriptDecision => ({
    approvalId: "osa-abcdefghijklmnop",
    subjectSha256,
    decision: "approve",
    surface: "console",
    display: "Alice",
  });
  const remote = {
    id: "osa-abcdefghijklmnop",
    ttlMs: 600_000,
    get subjectSha256() {
      return sha(registered);
    },
    waitForDecision: async () => approve(approvedSha(registered)),
    decideFromTerminal: vi.fn(async () => ({ disconnected: true as const })),
    withdraw: vi.fn(async () => undefined),
  } as unknown as RemoteScriptApproval;
  const recorder = {
    remoteApprovals: {
      register: async (input: { readonly script: string }) => {
        registered = input.script;
        return remote;
      },
      close: async () => undefined,
    },
  } as unknown as OrchestrationScriptStudioRecorder;
  const io = {
    env: { OMEGA_RUNS_SERVER: "http://127.0.0.1:4555", OMEGA_RUNS_TOKEN_FILE: "/x" },
    confirm: () => never<boolean>(),
    stdinIsTty: true,
    write: () => undefined,
  };
  const gate = withOrchestrationScriptGateRecording(
    makeChatApproveTool(
      io as never,
      true,
      { root: "/work" } as unknown as LocalSandbox,
      false,
      () => [],
    ),
    recorder,
  );
  const decision = await gate(
    {
      toolName: "run_orchestration_script",
      arguments: { script: SCRIPT, args: ARGS, maxAgents: 7 },
      annotations: { provenance: { source: "@omega/cli/chat/orchestration-script-tool" } },
    } as never,
    { sessionId: "s1", userId: "u1" } as never,
  );
  return { registered, approved: decision.approved };
}

describe("an orchestration script decided in the Console", () => {
  it("registers the whole card, args and limits included, and a Console approval of it runs", async () => {
    const { registered, approved } = await decideOnConsole((text) => sha(text));
    expect(registered).toContain(SCRIPT);
    expect(registered).toContain(ARGS.note);
    expect(registered).toMatch(/up to 7 agents in total/u);
    expect(approved).toBe(true);
  });

  it("a Console approval of the script text alone does not approve the args and limits", async () => {
    const { approved } = await decideOnConsole(() => sha(SCRIPT));
    expect(approved).toBe(false);
  });
});
