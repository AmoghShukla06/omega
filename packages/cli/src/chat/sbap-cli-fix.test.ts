// SBAP review fixes in the cli lane: the control signal still closes the script card in the race, the
// Console deny reason is written as plain one-line text, and a record resolved on the server wins a late terminal answer.
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { LocalSandbox } from "@omega/core";
import { makeChatApproveTool, withOrchestrationScriptGateRecording } from "./approval-gate.js";
import type { OrchestrationScriptStudioRecorder } from "./orchestration-script-studio-recorder.js";
import {
  raceOrchestrationScriptApproval,
  createOrchestrationScriptRemoteApprovals,
  type RemoteScriptApproval,
  type RemoteScriptDecision,
} from "./orchestration-script-remote-approval.js";

vi.setConfig({ testTimeout: 30_000 });
const SCRIPT = "return 1;";
const sha = (t: string) => createHash("sha256").update(t, "utf8").digest("hex");
const never = <T>() => new Promise<T>(() => undefined);

function approval(
  over: Partial<RemoteScriptApproval> = {},
): RemoteScriptApproval & { withdraw: ReturnType<typeof vi.fn> } {
  return {
    id: "osa-abcdefghijklmnop",
    ttlMs: 600_000,
    subjectSha256: sha(SCRIPT),
    waitForDecision: () => never(),
    decideFromTerminal: vi.fn(async () => ({ disconnected: true as const })),
    withdraw: vi.fn(async () => undefined),
    ...over,
  } as never;
}
const deny = (reason: string): RemoteScriptDecision => ({
  approvalId: "osa-abcdefghijklmnop",
  subjectSha256: sha(SCRIPT),
  decision: "deny",
  surface: "console",
  display: "Alice",
  reason,
});

describe("SBAP cli fixes", () => {
  it("an aborted control signal closes the card, nothing is approved, and a withdraw is sent", async () => {
    const control = new AbortController();
    const remote = approval();
    const confirm = vi.fn(
      (req: { signal?: AbortSignal; reportDecline?: (cause: string) => void }) =>
        new Promise<boolean>((resolve) => {
          req.signal?.addEventListener(
            "abort",
            () => {
              req.reportDecline?.("interrupted");
              resolve(false);
            },
            { once: true },
          );
        }),
    );
    const io = {
      env: { OMEGA_RUNS_SERVER: "http://127.0.0.1:4555", OMEGA_RUNS_TOKEN_FILE: "/x" },
      confirm,
      stdinIsTty: true,
      getControlPromptSignal: () => control.signal,
      write: () => undefined,
    };
    const recorder = {
      remoteApprovals: { register: async () => remote, close: async () => undefined },
    } as unknown as OrchestrationScriptStudioRecorder;
    const base = makeChatApproveTool(
      io as never,
      true,
      { root: "/work" } as unknown as LocalSandbox,
      false,
      () => [],
    );
    const gate = withOrchestrationScriptGateRecording(base, recorder);
    const pending = gate(
      {
        toolName: "run_orchestration_script",
        arguments: { script: SCRIPT },
        annotations: { provenance: { source: "@omega/cli/chat/orchestration-script-tool" } },
      } as never,
      { sessionId: "s1", userId: "u1" } as never,
    );
    await new Promise((r) => setTimeout(r, 300));
    control.abort();
    const decision = await pending;
    expect(decision.approved).toBe(false);
    expect(remote.withdraw).toHaveBeenCalledWith("cancelled");
  });

  it("a Console deny reason with ESC[2J, an OSC sequence and newlines is written as plain one-line text", async () => {
    const written: string[] = [];
    const outcome = await raceOrchestrationScriptApproval({
      approval: approval({
        waitForDecision: async () => deny("bad\u001b[2J\u001b]0;title\u0007\nline2\r\nend‮"),
      }),
      currentScript: () => SCRIPT,
      terminal: () => never(),
      write: (l) => written.push(l),
    });
    expect(outcome.reason).toBe("bad line2 end");
    expect(written.join("\n")).toBe("Decided in Console by Alice: denied: bad line2 end");
    expect(written.join("")).not.toMatch(/[\u001b\u0007\n]/u);
  });

  it("a deny reason is capped at 500 characters", async () => {
    const outcome = await raceOrchestrationScriptApproval({
      approval: approval({ waitForDecision: async () => deny("x".repeat(2000)) }),
      currentScript: () => SCRIPT,
      terminal: () => never(),
      write: () => undefined,
    });
    expect(Array.from(outcome.reason ?? "").length).toBeLessThanOrEqual(500);
  });

  it("wait fails, the Console deny was recorded, the terminal approves: the withdraw answer shows the deny, not approved", async () => {
    const written: string[] = [];
    const remote = approval({
      waitForDecision: async () => undefined,
      withdraw: vi.fn(async () => deny("no")) as never,
    });
    const outcome = await raceOrchestrationScriptApproval({
      approval: remote,
      currentScript: () => SCRIPT,
      terminal: async () => {
        await new Promise((r) => setTimeout(r, 30));
        return { approved: true };
      },
      write: (l) => written.push(l),
    });
    expect(outcome).toMatchObject({ approved: false, surface: "console", cause: "denied" });
    expect(written.join("\n")).toContain("denied: no");
  });

  it("withdraw returns the resolved decision from the server record, bound to id and sha", async () => {
    const id = "osa-abcdefghijklmnop";
    const calls: string[] = [];
    const fetch = async (input: string | URL | Request): Promise<Response> => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      const body = path.endsWith("/withdraw")
        ? {
            approval: {
              id,
              status: "resolved",
              subjectSha256: sha(SCRIPT),
              resolution: {
                decision: "deny",
                reason: "x\u001b[2Jy",
                actor: { display: "Bob" },
                surface: "console",
              },
            },
          }
        : { approval: { id } };
      return new Response(JSON.stringify(body), {
        status: path.endsWith("/withdraw") ? 200 : 201,
        headers: { "content-type": "application/json" },
      });
    };
    const remotes = createOrchestrationScriptRemoteApprovals({
      env: { OMEGA_RUNS_SERVER: "http://127.0.0.1:4555", OMEGA_RUNS_TOKEN_FILE: "/t" },
      fetch,
      notice: () => undefined,
      readFile: async () => "token-token-token",
      randomBytes: (n) => new Uint8Array(n).fill(7),
    })!;
    const reg = await remotes.register({ sessionId: "s", script: SCRIPT });
    const got = await reg!.withdraw("disconnected");
    expect(got).toMatchObject({ decision: "deny", display: "Bob", reason: "xy" });
  });
});
