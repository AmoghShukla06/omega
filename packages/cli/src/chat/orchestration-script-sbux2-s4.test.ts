/**
 * sandbox journey, step 4 (ome74sbux2): a script that uses the network.
 *
 * - (a) Before approval, the operator is told: the text the gate shows for a script that calls fetch, XMLHttpRequest
 *   or WebSocket (the card's detail, or the refusal when no card is raised) says the script uses the network, that it
 *   will be refused because scripts run with the network off, and names the token and its line.
 * - (b) At run time the failure reads as a network policy refusal: reason network_disabled, the host it tried is
 *   named, and the error does not read "… is not defined". Checked in the realm with the static scan skipped (as the
 *   network policy test does) and on the regular run path.
 * - (c) GUARD: a static import or require of node:http / node:https keeps its refusal before any card or realm.
 *
 * No model or provider is called. Runs use the inline host.
 */
import type { ToolExecutionContext } from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import type { OrchestrationInterpreterHost } from "./orchestration-script-host.js";
import { createOrchestrationScriptTool } from "./orchestration-script-tool.js";
import {
  runTestScript,
  TEST_ROSTER,
  throwingLauncher,
} from "./orchestration-script.test-helper.js";
import { raiseScriptCard } from "./orchestration-script-sbux2.test-helper.js";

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

/** What the operator reads before any approval: the card detail when a card is raised, else the refusal reason. */
async function preApprovalText(
  script: string,
): Promise<{ readonly text: string; readonly approved: boolean }> {
  const { decision, asked } = await raiseScriptCard({ script }, false);
  const shown = asked
    .map((request) =>
      [request.detail, request.refusalReason].filter((part) => part !== undefined).join("\n"),
    )
    .join("\n");
  return { text: asked.length > 0 ? shown : (decision.reason ?? ""), approved: decision.approved };
}

describe("s4 (a): the network warning comes before approval", () => {
  it.each(NETWORK_SCRIPTS)(
    "RED s4a-$name: the pre-approval text says the script uses the network and was not run, with the token and line",
    async ({ script, token, line }) => {
      const { text, approved } = await preApprovalText(script);
      expect(approved).toBe(false);
      expect(text).toMatch(/uses the network/iu);
      // The check that wrote the card's "will be refused" line refuses before any card that has an approve action.
      expect(text).toContain(
        "Not run: this script uses the network and the network is off for scripts. Edit it or ask for a version without network.",
      );
      expect(text).toContain(token);
      expect(text).toMatch(new RegExp(`\\bline ${line}\\b`, "u"));
    },
  );

  it("GUARD s4a-plain: a script with no network use gets no network warning", async () => {
    const { text } = await preApprovalText(
      'const label = "fetch the totals";\nreturn label.length;',
    );
    expect(text).not.toMatch(/uses the network/iu);
  });
});

describe("s4 (b): the run-time failure reads as a network policy refusal", () => {
  it.each([
    ["fetch", 'return fetch("https://example.com");'],
    ["WebSocket", 'const socket = new WebSocket("wss://example.com/socket");\nreturn 1;'],
  ])(
    "RED s4b-realm-%s: with the scan skipped the run fails network_disabled, names example.com, and does not say 'is not defined'",
    async (_name, script) => {
      const snapshot = await runTestScript({
        script,
        launcher: throwingLauncher(),
        skipScan: true,
      });
      expect(snapshot.status).toBe("failed");
      expect(snapshot.reason).toBe("network_disabled");
      expect(snapshot.error).toContain("example.com");
      expect(snapshot.error).not.toContain("is not defined");
    },
  );

  it("RED s4b-run: on the regular run path a fetch script ends network_disabled, names example.com, and does not say 'is not defined'", async () => {
    const snapshot = await runTestScript({
      script: 'return fetch("https://example.com");',
      launcher: throwingLauncher(),
    });
    expect(["failed", "refused"]).toContain(snapshot.status);
    expect(snapshot.reason).toBe("network_disabled");
    expect(snapshot.error).toContain("example.com");
    expect(snapshot.error).not.toContain("is not defined");
  });

  it("GUARD s4b-no-globals: the realm adds no network globals", async () => {
    const snapshot = await runTestScript({
      script: "return [typeof fetch, typeof WebSocket, typeof XMLHttpRequest];",
      launcher: throwingLauncher(),
      skipScan: true,
    });
    expect(snapshot).toMatchObject({
      status: "done",
      result: ["undefined", "undefined", "undefined"],
    });
  });
});

describe("s4 (c): network module imports keep their refusal", () => {
  it.each([
    'import http from "node:http";\nreturn 1;',
    'const https = require("node:https");\nreturn 1;',
  ])(
    "GUARD s4c-gate: the gate refuses %s with network_disabled and raises no card",
    async (script) => {
      const { decision, asked } = await raiseScriptCard({ script }, true);
      expect(asked).toHaveLength(0);
      expect(decision.approved).toBe(false);
      expect(decision.reason).toMatch(/^network_disabled: /u);
    },
  );

  it.each([
    ['import http from "node:http";', "import"],
    ['require("node:https");', "require"],
  ])(
    "GUARD s4c-tool: the tool refuses %s before opening the interpreter",
    async (script, token) => {
      const open = vi.fn<OrchestrationInterpreterHost["open"]>();
      const openJournal = vi.fn(() => {
        throw new Error("the preflight must not open a journal");
      });
      const tool = createOrchestrationScriptTool({
        permissionMode: () => "full-access",
        getLauncher: () => throwingLauncher(),
        getSubagents: () => TEST_ROSTER,
        host: { kind: "inline", open },
        openJournal,
        env: {},
      });
      const result = await tool.execute({ script }, {
        sessionId: "ome74sbux2-s4",
        userId: "operator",
      } as ToolExecutionContext);
      expect(open).not.toHaveBeenCalled();
      expect(openJournal).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        ok: false,
        status: "refused",
        reason: "network_disabled",
        findings: [expect.objectContaining({ token, reason: "network" })],
      });
    },
  );
});
