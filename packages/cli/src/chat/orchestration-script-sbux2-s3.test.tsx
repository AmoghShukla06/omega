/**
 * sandbox journey, step 3 (ome74sbux2): approving the script card, what a deny says, and what the answer
 * screen shows after the run.
 *
 * - (a) The card's key hint names a key path to "once" (tab, ↓ or 1); GUARD: the card still opens on deny.
 * - (b) A deny of the script card tells the model and a line-mode reader that nothing ran and how to ask again.
 *   GUARD: the full-screen decline card already says so.
 * - (c) The card says why there is no session-wide choice for scripts: approval covers these exact bytes, and a
 *   changed script asks again. GUARD: the card offers deny and once only (grants: []).
 * - (d) A finished run's tool row says where it ran: the Docker backend and the network off.
 * - (e) The Tool Search row on the answer screen does not list unrelated tool names.
 *
 * No model or provider is called. Runs use the inline host, or a host that reports a Docker receipt.
 */
import { render } from "ink-testing-library";
import type { JsonObject, ToolExecutionContext, ToolResult } from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import { ApprovalOverlay } from "./tui/components/ApprovalOverlay.js";
import { approvalOpeningIndex, approvalOptionsForRequest } from "./tui/components/approval-keys.js";
import { MessageLine } from "./tui/components/MessageLine.js";
import { defaultTuiTheme } from "./tui/theme.js";
import { previewToolResult } from "./tui/tool-output-preview.js";
import { summarizeToolResult } from "./tui/tool-result-summary.js";
import { formatTuiToolNotRun } from "./tui/turn-error-copy.js";
import { renderToolResultCard } from "./stream-records.js";
import { createInlineInterpreterHost } from "./orchestration-script-inline-host.test-helper.js";
import { throwingLauncher } from "./orchestration-script.test-helper.js";
import {
  PRIMES_SCRIPT,
  buildScriptTool,
  createDockerReceiptTestHost,
  overlayRequestFrom,
  raiseScriptCard,
  readableFrame,
  sleep,
} from "./orchestration-script-sbux2.test-helper.js";

const TOOL = "run_orchestration_script";
const ENTER = "\r";

async function primesCard() {
  const { request, decision } = await raiseScriptCard({ script: PRIMES_SCRIPT });
  if (request === undefined) throw new Error(`the gate raised no card: ${decision.reason}`);
  return overlayRequestFrom(request);
}

async function openOverlay() {
  const request = await primesCard();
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
  await sleep(400);
  return { ...view, request, onDecide, frame: () => readableFrame(view.lastFrame() ?? "") };
}

/** The frame below the option pills: the gloss, the key hint and the tip. */
function belowPills(frame: string): string {
  const lines = frame.split("\n");
  const pills = lines.findIndex(
    (line) => /\bdeny\b/u.test(line) && /\bonce\b/u.test(line) && !line.includes("·"),
  );
  return lines.slice(pills < 0 ? 0 : pills + 1).join("\n");
}

describe("s3 (a): the approve path is easy to find", () => {
  it("GUARD s3a-default: the script card opens on deny", async () => {
    const request = await primesCard();
    const options = approvalOptionsForRequest(request);
    expect(options).toEqual(["deny", "once"]);
    expect(options[approvalOpeningIndex(options, request)]).toBe("deny");
  });

  it("RED s3a-hint: the hint under the pills names a key that reaches once (tab, ↓ or 1) in the same phrase", async () => {
    const view = await openOverlay();
    try {
      const hints = belowPills(view.frame());
      // A phrase (between · separators) that links a key to once, such as "tab or 1 → once" or "once: press 1".
      const phrases = hints.split(/\n|·/u).map((phrase) => phrase.trim());
      const linked = phrases.filter(
        (phrase) => /(?:\btab\b|↓|(?<![\w/])1(?![\w/]))/u.test(phrase) && /\bonce\b/u.test(phrase),
      );
      expect(linked, `no hint phrase links tab, ↓ or 1 to once in:\n${hints}`).not.toEqual([]);
    } finally {
      view.unmount();
    }
  });
});

describe("s3 (b): a deny says what happened and how to ask again", () => {
  it("RED s3b-reason: the gate's decline reason for a denied script says nothing ran and how to ask again", async () => {
    const { decision, asked } = await raiseScriptCard({ script: PRIMES_SCRIPT }, (request) => {
      request.reportDecline?.("denied");
      return false;
    });
    expect(asked).toHaveLength(1);
    expect(decision.approved).toBe(false);
    expect(decision.reason).toMatch(/\b(?:did not run|nothing ran|was not run|not run)\b/iu);
    expect(decision.reason).toMatch(/\bask\b[^.]{0,40}\bagain\b|\bre-?ask\b/iu);
  });

  it("GUARD s3b-tui: the full-screen decline card says the script did not run and how to bring the card back", async () => {
    const { decision } = await raiseScriptCard({ script: PRIMES_SCRIPT }, (request) => {
      request.reportDecline?.("denied");
      return false;
    });
    const reason = decision.reason ?? "";
    const card = formatTuiToolNotRun(TOOL, reason, { approval: "rejected", reason });
    expect(card).toBeDefined();
    expect(card).toMatch(/did not run/iu);
    expect(card).toMatch(/ask again/iu);
  });
});

describe("s3 (c): the card says why scripts are approved one at a time", () => {
  it("GUARD s3c-grants: the gate offers deny and once only for a script", async () => {
    const { asked } = await raiseScriptCard({ script: PRIMES_SCRIPT });
    expect(asked[0]?.grants).toEqual([]);
  });

  it("RED s3c-explain: the card says approval covers this exact script and that a changed script asks again", async () => {
    const view = await openOverlay();
    try {
      const frame = view.frame();
      expect(frame).toMatch(/\b(?:this|each|every|exact)\b[^·\n]{0,30}\b(?:script|bytes)\b/iu);
      expect(frame).toMatch(
        /\b(?:chang|edit|differ)\w*[^·\n]{0,60}\b(?:asks?|approv\w*)\b[^·\n]{0,20}\bagain\b|\basks?\b[^·\n]{0,20}\bagain\b[^·\n]{0,60}\b(?:chang|edit|differ)\w*/iu,
      );
    } finally {
      view.unmount();
    }
  });
});

async function runPrimes(
  host: ReturnType<typeof createDockerReceiptTestHost>,
): Promise<JsonObject> {
  const tool = buildScriptTool({
    permissionMode: () => "full-access",
    getLauncher: () => throwingLauncher(),
    host,
  });
  const content = (await tool.execute({ script: PRIMES_SCRIPT }, {
    sessionId: "ome74sbux2-s3",
    userId: "operator",
  } as ToolExecutionContext)) as JsonObject;
  expect(content).toMatchObject({
    ok: true,
    status: "done",
    result: { count: 20, sum: 639, last: 71 },
  });
  return content;
}

function fullScreenRow(name: string, content: JsonObject): string {
  const result = { id: "call-row", name, ok: true, content } as ToolResult;
  const summary = summarizeToolResult(name, content, true);
  const preview = previewToolResult(result, summary);
  const { lastFrame, unmount } = render(
    <MessageLine
      theme={defaultTuiTheme}
      columns={160}
      message={{
        id: "row",
        role: "tool",
        text: "",
        tool: {
          name,
          state: "ok",
          ...(preview.output.length > 0 ? { output: preview.output } : {}),
          ...(preview.raw !== undefined ? { raw: preview.raw } : {}),
          ...(summary !== undefined ? { summary, detail: summary } : {}),
        },
      }}
    />,
  );
  const frame = readableFrame(lastFrame() ?? "");
  unmount();
  return frame;
}

describe("s3 (d): the finished run says where it ran", () => {
  it("RED s3d-summary: the tool row summary of a Docker run names docker and the network off", async () => {
    const content = await runPrimes(createDockerReceiptTestHost());
    const summary = summarizeToolResult(TOOL, content, true) ?? "";
    expect(summary).toMatch(/\bdocker\b/iu);
    expect(summary).toMatch(/\bnetwork\b[^·\n]{0,12}\b(?:off|none)\b|\bno network\b|\boffline\b/iu);
  });

  it("RED s3d-row: the full-screen tool row and the line-mode card of a Docker run name docker and the network off", async () => {
    const content = await runPrimes(createDockerReceiptTestHost());
    const row = fullScreenRow(TOOL, content);
    expect(row).toMatch(/\bdocker\b/iu);
    expect(row).toMatch(/\bnetwork\b[^·\n]{0,12}\b(?:off|none)\b|\bno network\b|\boffline\b/iu);
    const classic = renderToolResultCard({ id: "call-row", name: TOOL, ok: true, content });
    expect(classic).toMatch(/\bdocker\b/iu);
    expect(classic).toMatch(/\bnetwork\b[^·\n]{0,12}\b(?:off|none)\b|\bno network\b|\boffline\b/iu);
  });

  it("GUARD s3d-inline: a run on the inline test host does not claim docker", async () => {
    const content = await runPrimes(
      createInlineInterpreterHost() as ReturnType<typeof createDockerReceiptTestHost>,
    );
    expect(summarizeToolResult(TOOL, content, true) ?? "").not.toMatch(/\bdocker\b/iu);
    expect(fullScreenRow(TOOL, content)).not.toMatch(/\bdocker\b/iu);
  });
});

describe("s3 (e): the answer screen keeps unrelated tools out", () => {
  it("RED s3e-tool-search: the Tool Search row does not list organism_status or run_task_tree_society", () => {
    const content = {
      ok: true,
      query: "run a script in the sandbox",
      count: 3,
      results: [
        {
          name: TOOL,
          description: "Run an approved orchestration script in the sandbox.",
          score: 9,
        },
        { name: "organism_status", description: "Report the organism task tree status.", score: 3 },
        {
          name: "run_task_tree_society",
          description: "Run a task tree with the society.",
          score: 2,
        },
      ],
    } satisfies JsonObject;
    const row = fullScreenRow("tool_search", content);
    expect(row).toMatch(/tool search/iu);
    expect(row).not.toContain("organism_status");
    expect(row).not.toContain("run_task_tree_society");
  });
});

describe("s3: Enter on the opening highlight", () => {
  it("GUARD s3-enter: Enter on the opening deny highlight does not approve the script", async () => {
    const view = await openOverlay();
    try {
      view.stdin.write(ENTER);
      await sleep(150);
      expect(view.onDecide).not.toHaveBeenCalledWith("once");
    } finally {
      view.unmount();
    }
  });
});
