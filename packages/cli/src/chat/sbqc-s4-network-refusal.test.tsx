/**
 * sandbox journey (sbqc), step 4: a script whose own pre-run check finds a network need.
 *
 * - (a) A declared or statically detected network use (fetch, XMLHttpRequest, WebSocket: the check that wrote the
 *   card's old "will be refused" line) gets a refusal card with no approve action. The gate is not asked for an
 *   approval, nothing is launched (no host, no journal, no lane), and no approval record exists for the call.
 * - (b) No key (a, Enter, Tab, digits) approves the refusal card.
 * - (c) The refusal is recorded: /scripts list and /scripts inspect show a refused run that was not run.
 * - (d) A script that reaches for the network only at run time (a name the static check does not see) still gets
 *   the approval card, runs, and fails network_disabled; the screens say it ran and was stopped.
 *
 * No model or provider is called. Runs use the inline host with journals on disk in a temp workspace.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { render } from "ink-testing-library";
import {
  FileOmegaDurableTaskJournalStore,
  type JsonObject,
  type ToolApprovalRequest,
  type ToolExecutionContext,
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeChatApproveTool } from "./approval-gate.js";
import { directoryTrustAutoApprovalGate, recordDirectoryTrustDecision } from "./directory-trust.js";
import { takeOrchestrationScriptApproval } from "./orchestration-script-approval.js";
import type { OrchestrationInterpreterHost } from "./orchestration-script-host.js";
import { createInlineInterpreterHost } from "./orchestration-script-inline-host.test-helper.js";
import { orchestrationJournalPath } from "./orchestration-script-journal.js";
import { orchestrationScriptOutcomeLines } from "./orchestration-script-outcome.js";
import { createOrchestrationScriptSlashCommands } from "./orchestration-script-slash.js";
import { createOrchestrationScriptTool } from "./orchestration-script-tool.js";
import { FakeLaneLauncher, TEST_ROSTER } from "./orchestration-script.test-helper.js";
import {
  GATE_CHAT,
  fixtureSandbox,
  overlayRequestFrom,
  readableFrame,
  scriptApprovalRequest,
  sleep,
} from "./orchestration-script-sbux2.test-helper.js";
import { ApprovalOverlay } from "./tui/components/ApprovalOverlay.js";
import { defaultTuiTheme } from "./tui/theme.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

const NOT_RUN =
  "Not run: this script uses the network and the network is off for scripts. Edit it or ask for a version without network.";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const NETWORK_SCRIPTS = [
  { name: "fetch", script: 'return fetch("https://example.com");', token: "fetch", line: 1 },
  {
    name: "XMLHttpRequest",
    script:
      'const url = "https://example.com/data";\nconst request = new XMLHttpRequest();\nreturn url;',
    token: "XMLHttpRequest",
    line: 2,
  },
  {
    name: "WebSocket",
    script:
      'phase("connect");\nconst label = "socket";\nconst socket = new WebSocket("wss://example.com/socket");\nreturn label;',
    token: "WebSocket",
    line: 3,
  },
] as const;

/** The chat gate over a temp workspace, the tool on the inline host with spies, and the agent loop's order of calls. */
function journey() {
  const root = mkdtempSync(path.join(tmpdir(), "omega-sbqc-s4-"));
  roots.push(root);
  const asked: ChatConfirmRequest[] = [];
  let answer: (request: ChatConfirmRequest) => boolean = () => false;
  const io = {
    env: {},
    confirm: async (request: ChatConfirmRequest) => {
      asked.push(request);
      return answer(request);
    },
  } as unknown as ChatCommandIo;
  const trustEnv = { OMEGA_HOME: mkdtempSync(path.join(tmpdir(), "omega-sbqc-s4-trust-")) };
  roots.push(trustEnv.OMEGA_HOME);
  recordDirectoryTrustDecision({
    workspaceRoot: root,
    decision: "trusted",
    sessionId: "sbqc-s4",
    env: trustEnv,
  });
  const approve = makeChatApproveTool(
    io,
    true,
    fixtureSandbox(root),
    false,
    () => [],
    undefined,
    undefined,
    () => "default",
    undefined,
    directoryTrustAutoApprovalGate({ workspaceRoot: root, env: trustEnv }),
    undefined,
    undefined,
    () => TEST_ROSTER,
  );
  const inline = createInlineInterpreterHost();
  const open = vi.fn<OrchestrationInterpreterHost["open"]>((input, options) =>
    inline.open(input, options),
  );
  const getLauncher = vi.fn(() => new FakeLaneLauncher());
  const openJournal = vi.fn(
    (runId: string) => new FileOmegaDurableTaskJournalStore(orchestrationJournalPath(root, runId)),
  );
  const tool = createOrchestrationScriptTool({
    permissionMode: () => "default",
    getLauncher,
    getSubagents: () => TEST_ROSTER,
    openJournal,
    journalPath: (runId) => orchestrationJournalPath(root, runId),
    host: { kind: "inline", open },
    env: {},
  });
  let calls = 0;
  /** The gate, then the tool only when the gate approved, as the agent loop does. */
  async function submit(
    args: JsonObject,
    onCard: (request: ChatConfirmRequest) => boolean = () => false,
  ) {
    answer = onCard;
    calls += 1;
    const callId = `sbqc-s4-${calls}`;
    const request: ToolApprovalRequest = scriptApprovalRequest(tool, callId, args);
    const decision = await approve(request, GATE_CHAT);
    const result = decision.approved
      ? ((await tool.execute(args, {
          ...GATE_CHAT,
          toolCallId: callId,
          sandbox: fixtureSandbox(root),
        } as unknown as ToolExecutionContext)) as JsonObject)
      : undefined;
    return { decision, result, callId };
  }
  return { root, asked, submit, tool, open, getLauncher, openJournal };
}

async function scripts(root: string, line: string): Promise<string> {
  let text = "";
  const io = {
    stdout: {
      write: (chunk: string) => {
        text += chunk;
        return true;
      },
    },
  } as never;
  const [command] = createOrchestrationScriptSlashCommands<Record<string, never>>({
    io,
    json: false,
    workspaceRoot: root,
    getRuns: () => undefined,
  });
  await command!.run(line, {});
  return text;
}

describe("sbqc s4 (a): a known network use is refused before any approval", () => {
  it.each(NETWORK_SCRIPTS)(
    "RED s4a-$name: the card is a refusal with no approve action, and nothing is launched",
    async ({ script, token, line }) => {
      const j = journey();
      // The operator's "yes" would approve a normal card; here it must change nothing.
      const { decision, result, callId } = await j.submit({ script }, () => true);
      expect(decision.approved).toBe(false);
      expect(decision.reason).toMatch(/^network_disabled: Not run: /u);
      expect(decision.metadata).toMatchObject({ refusal: "network_disabled" });
      expect(j.asked).toHaveLength(1);
      const card = j.asked[0]!;
      expect(card.refusalReason).toContain(NOT_RUN);
      expect(card.refusalReason).toContain(`${token} at line ${line}`);
      expect(card.grants).toEqual([]);
      expect(card.detail).toBeUndefined();
      expect(overlayRequestFrom(card).allowedDecisions).toEqual(["deny"]);
      expect(result).toBeUndefined();
      expect(
        takeOrchestrationScriptApproval(callId, {
          sessionId: GATE_CHAT.sessionId,
          principalId: `user:${GATE_CHAT.userId}`,
        }),
      ).toBeUndefined();
      expect(j.open).not.toHaveBeenCalled();
      expect(j.getLauncher).not.toHaveBeenCalled();
      expect(j.openJournal).not.toHaveBeenCalled();
    },
  );

  it("RED s4a-tool: calling the tool anyway in default mode starts no host, journal or lane", async () => {
    const j = journey();
    const result = await j.tool.execute({ script: NETWORK_SCRIPTS[0].script }, {
      ...GATE_CHAT,
      toolCallId: "sbqc-s4-direct",
    } as unknown as ToolExecutionContext);
    expect(result).toMatchObject({ ok: false, reason: "script_not_approved" });
    expect(j.open).not.toHaveBeenCalled();
    expect(j.getLauncher).not.toHaveBeenCalled();
    expect(j.openJournal).not.toHaveBeenCalled();
  });

  it("GUARD s4a-plain: a script with no network use still gets the approval card", async () => {
    const j = journey();
    const { decision, result } = await j.submit(
      { script: 'const label = "fetch the totals";\nreturn label.length;' },
      () => true,
    );
    expect(j.asked).toHaveLength(1);
    expect(j.asked[0]!.refusalReason).toBeUndefined();
    expect(decision.approved).toBe(true);
    expect(result).toMatchObject({ status: "done", result: 16 });
  });
});

describe("sbqc s4 (b): no key approves the refusal card", () => {
  it("RED s4b: a, Enter, Tab, digits and y do not reach once", async () => {
    const j = journey();
    await j.submit({ script: NETWORK_SCRIPTS[0].script });
    const request = overlayRequestFrom(j.asked[0]!);
    const onDecide = vi.fn();
    const view = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={request}
        onDecide={onDecide}
        columns={160}
        rows={60}
      />,
    );
    try {
      await sleep(300);
      const frame = readableFrame(view.lastFrame() ?? "");
      expect(frame).toContain("Not run: this script uses the network");
      expect(frame).toContain("Omega will not run this orchestration script");
      expect(frame).not.toContain("Omega wants to run");
      expect(frame).not.toMatch(/\bonce\b/u);
      for (const key of ["a", "A", "y", "1", "2", "3", "\t", "\u001b[B", "\r"]) {
        view.stdin.write(key);
        await sleep(40);
      }
      expect(onDecide.mock.calls.filter(([decision]) => decision !== "deny")).toEqual([]);
    } finally {
      view.unmount();
    }
  });
});

describe("sbqc s4 (c): the refusal is recorded as refused and not run", () => {
  it("RED s4c: /scripts list and /scripts inspect show it", async () => {
    const j = journey();
    await j.submit({ script: NETWORK_SCRIPTS[0].script });
    const list = await scripts(j.root, "/scripts list");
    const row = list.split("\n").find((line) => line.includes("osr-")) ?? "";
    expect(row).toMatch(/\brefused\b/u);
    expect(row).toContain("not run: network_disabled");
    expect(row).toMatch(/\b0 lanes\b/u);
    const runId = /osr-[a-z2-7]{16}/u.exec(row)?.[0] ?? "";
    expect(runId).not.toBe("");
    const inspect = await scripts(j.root, `/scripts inspect ${runId}`);
    expect(inspect).toContain("Attempt 1 · refused · reason network_disabled");
    expect(inspect).toContain("Steps: none journaled");
    expect(inspect).toContain(`Error: ${NOT_RUN}`);
    expect(inspect).not.toMatch(/Sandbox:/u);
    expect(j.open).not.toHaveBeenCalled();
  });
});

describe("sbqc s4 (d): a run-time-only network use is a run-time failure", () => {
  // The name is declared in an inner block, so the static check does not count the later call; the realm has no fetch.
  const LATE = '{ let fetch = 0; }\nreturn fetch("https://example.com/data");';

  it("RED s4d: the card asks as usual, the run fails network_disabled, and the screens say it ran and was stopped", async () => {
    const j = journey();
    const { decision, result } = await j.submit({ script: LATE }, () => true);
    expect(j.asked).toHaveLength(1);
    expect(j.asked[0]!.refusalReason).toBeUndefined();
    expect(decision.approved).toBe(true);
    expect(result).toMatchObject({ ok: false, status: "failed", reason: "network_disabled" });
    expect(String(result?.error)).toContain("example.com");
    expect(j.open).toHaveBeenCalledTimes(1);
    const lines = orchestrationScriptOutcomeLines("run_orchestration_script", result!);
    expect(lines[0]).toMatch(
      /^failed · network_disabled · Inspect: \/scripts inspect osr-[a-z2-7]{16}$/u,
    );
    expect(lines.join("\n")).toContain("Ran and was stopped: network is off");
    expect(lines.join("\n")).not.toContain("Not run");
    const list = await scripts(j.root, "/scripts list");
    const row = list.split("\n").find((line) => line.includes("osr-")) ?? "";
    expect(row).toMatch(/\bfailed\b/u);
    expect(row).toContain("ran and was stopped: network is off");
    expect(row).not.toContain("not run");
  });

  it("GUARD s4d-static: the refusal card text is not used for it", async () => {
    const j = journey();
    await j.submit({ script: LATE }, () => false);
    expect(j.asked[0]!.refusalReason).toBeUndefined();
  });
});
