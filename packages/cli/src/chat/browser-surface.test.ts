import { describe, expect, it } from "vitest";
import { createBrowserSlashCommands, runBrowserStatus } from "./browser-surface.js";
import { BROWSER_DRIVER_TOOLS, browserDriverStatus } from "./browser-driver-status.js";
import { buildWorkflowCockpitSummary } from "./workflow-cockpit-summary.js";
import type { ChatCommandIo } from "./types.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function capture(): { io: ChatCommandIo; text: () => string } {
  const buffer: string[] = [];
  return {
    io: { stdout: { write: (v: string) => (buffer.push(v), true) } },
    text: () => buffer.join("")
  };
}

function workflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "browser driver work",
      signalCount: 3,
      signals: ["browser", "tooling", "inspection"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-browser",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /browser --json before claiming browser driver integration."]
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked",
        organCoverage: {
          externalResearchNodeCount: 1,
          runtimeOrganNodeCount: 1,
          capabilityMapNodeCount: 1,
          coveredNodeCount: 3,
          coveredOrgans: ["external research", "runtime organs", "capability map"],
          fullStackOrganCoverage: true
        }
      }
    }
  };
}

describe("/browser status", () => {
  it("shows the persistent profile and attached Chrome warning", () => {
    const out = capture();
    runBrowserStatus(
      out.io,
      "/browser",
      false,
      undefined,
      undefined,
      new Set(BROWSER_DRIVER_TOOLS),
      undefined,
      { name: "work", path: "/private/omega/browser-profiles/work.json", clear: () => true, save: async () => true },
      "http://127.0.0.1:9222"
    );
    expect(out.text()).toContain("Profile: work");
    expect(out.text()).toContain("Warning: the agent and you share this Chrome's tabs, cookies, and page actions.");
  });

  it("lists the governed browser tools in human mode", () => {
    const out = capture();
    runBrowserStatus(out.io, "/browser", false, undefined, undefined, new Set(BROWSER_DRIVER_TOOLS));
    expect(out.text()).toContain("Browser: available");
    expect(out.text()).toContain("browser_open");
    expect(out.text()).toContain("browser_snapshot");
    expect(out.text()).toContain("browser_fill_form");
    expect(out.text()).toContain("browser_dom_query");
    expect(out.text()).toContain("browser_table_aggregate");
    expect(out.text()).toContain("browser_navigate");
    expect(out.text()).toContain("approval-gated");
  });

  it("emits a json receipt with the tools + governance", () => {
    const out = capture();
    runBrowserStatus(out.io, "/browser --json", false, undefined, undefined, new Set(BROWSER_DRIVER_TOOLS));
    const parsed = JSON.parse(out.text().trim()) as {
      browser: {
        protocol: string;
        driverProtocol: string;
        available: boolean;
        tools: string[];
        presentTools: string[];
        readOnlyTools: string[];
        actingTools: string[];
        governance: { approval: string };
      };
    };
    expect(parsed.browser.protocol).toBe("omega-chat-browser/v0");
    expect(parsed.browser.driverProtocol).toBe("omega-chat-browser-driver/v0");
    expect(parsed.browser.available).toBe(true);
    expect(parsed.browser.tools).toContain("browser_click");
    expect(parsed.browser.tools).toContain("browser_fill_form");
    expect(parsed.browser.tools).toContain("browser_dom_query");
    expect(parsed.browser.tools).toContain("browser_table_aggregate");
    expect(parsed.browser.tools).toContain("browser_wait");
    expect(parsed.browser.presentTools).toContain("browser_open");
    expect(parsed.browser.readOnlyTools).toContain("browser_dom_query");
    expect(parsed.browser.readOnlyTools).toContain("browser_table_aggregate");
    expect(parsed.browser.actingTools).toContain("browser_fill_form");
    expect(parsed.browser.governance.approval).toBe("on-risk");
  });

  it("threads latest workflow cockpit evidence into json and human status", () => {
    const workflow = buildWorkflowCockpitSummary(workflowReceipt());
    const out = capture();
    runBrowserStatus(out.io, "/browser --json", false, workflow);
    const parsed = JSON.parse(out.text().trim()) as {
      browser: {
        workflow: {
          summary: string;
          blocker?: string;
          inspect: string;
          control: string;
          last: {
            available: boolean;
            summary: readonly string[];
          };
        };
      };
    };

    expect(parsed.browser.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /browser --json before claiming browser driver integration.",
      blocker: "needs setup: next action Inspect /browser --json before claiming browser driver integration.",
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society",
      last: { available: true }
    });
    expect(parsed.browser.workflow.last.summary).toEqual(expect.arrayContaining([
      "organism-status: called yes; ok no; full capability no; status organs yes; three lanes yes; next action Inspect /browser --json before claiming browser driver integration.",
      "organs: external research 1; runtime organs 1; capability map 1; covered 3; full-stack organs yes"
    ]));

    const human = capture();
    runBrowserStatus(human.io, "/browser", false, workflow);

    expect(human.text()).toContain("Workflow: needs setup: next action Inspect /browser --json before claiming browser driver integration.");
    expect(human.text()).toContain("inspect=/route last --json");
  });
});


describe("DX9-B03 status has no origin-policy authority", () => {
  const provenance = "Browser origin policy and SSRF enforcement are not attested by this status.";

  it.each([{ tools: [] }, { tools: [...BROWSER_DRIVER_TOOLS] }])("does not infer egress enforcement from inventory: %j", ({ tools }) => {
    const status = browserDriverStatus({ toolNames: new Set(tools) });
    expect(status.governance).toMatchObject({ provenance });
    expect(JSON.stringify(status)).not.toContain("SSRF-sensitive targets denied");
    expect(JSON.stringify(status)).not.toContain("navigation-provenance gate");
    expect(status.protocol).toBe("omega-chat-browser-driver/v0");
    expect(status.tools).toEqual([...BROWSER_DRIVER_TOOLS]);
    expect(status.presentTools).toEqual(tools);
    expect(status.safety).toEqual({
      startsBrowser: false, probesNetwork: false, drivesPage: false,
      readsSecrets: false, mutatesConfig: false, modelTurn: false,
    });
  });

  it("keeps the same non-attestation in the JSON slash receipt", () => {
    const out = capture();
    runBrowserStatus(out.io, "/browser --json", false);
    const { browser } = JSON.parse(out.text());
    expect(browser.governance.provenance).toBe(provenance);
    expect(browser.safety.startsBrowser).toBe(false);
    expect(browser.safety.probesNetwork).toBe(false);
    expect(browser.modelTurn).toBe(false);
    expect(browser.driverProtocol).toBe("omega-chat-browser-driver/v0");
  });
});


describe("DX9-B05 browser availability requires inventory evidence", () => {
  it.each([
    { label: "unavailable", names: undefined },
    { label: "unavailable", names: [] },
    { label: "partial", names: ["browser_open"] },
    { label: "available", names: [...BROWSER_DRIVER_TOOLS] },
  ])("reports $label consistently for $names", ({ label, names }) => {
    const toolNames = names === undefined ? undefined : new Set(names);
    const human = capture();
    runBrowserStatus(human.io, "/browser", false, undefined, undefined, toolNames);
    expect(human.text()).toContain(`Browser: ${label}`);
    if (label !== "available") {
      expect(human.text()).not.toContain("can drive a real");
      expect(human.text()).not.toContain('Try: ask "open');
      expect(human.text()).toContain("startup browser diagnostic");
    }
    const out = capture();
    runBrowserStatus(out.io, "/browser --json", false, undefined, undefined, toolNames);
    const { browser } = JSON.parse(out.text());
    expect(browser).toMatchObject({
      available: label === "available", partial: label === "partial", presentTools: names ?? [],
      missingTools: BROWSER_DRIVER_TOOLS.filter((tool) => !names?.includes(tool)),
      modelTurn: false, takeoverAvailable: false,
      safety: { startsBrowser: false, probesNetwork: false, drivesPage: false },
    });
    if (label !== "available") {
      for (const tool of browser.missingTools) expect(human.text()).toContain(tool);
    }
    expect(browserDriverStatus(toolNames === undefined ? {} : { toolNames }).available).toBe(label === "available");
  });

  it("reads the current inventory getter without losing resolved visibility", async () => {
    const out = capture();
    let names = new Set<string>();
    const commands = createBrowserSlashCommands({
      io: out.io, json: false, getToolNames: () => names,
      getTakeover: () => ({ visible: true, take() {}, give() {}, held: () => false, close: async () => {} }),
    });
    await commands[0]!.run("/browser --json", undefined);
    names = new Set(BROWSER_DRIVER_TOOLS);
    await commands[0]!.run("/browser --json", undefined);
    const receipts = out.text().trim().split("\n").map((line) => JSON.parse(line).browser);
    expect(receipts[0]).toMatchObject({ available: false, presentTools: [], visible: true });
    expect(receipts[1]).toMatchObject({ available: true, presentTools: [...BROWSER_DRIVER_TOOLS], visible: true });
    expect(receipts[1].engine).toContain("visible Chromium");
    expect(receipts[1].safety.startsBrowser).toBe(false);
  });
});
