import type { JsonObject, JsonValue, ToolCall, ToolResult } from "@omega/core";
import { describe, expect, it } from "vitest";
import {
  handleStreamRender,
  renderToolResultCard,
  toToolCallRecord,
  toToolResultRecord,
  toolCallRecordsFromModelStreamEvent,
  turnActionSignature
} from "./stream-records.js";

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        buffer.push(value);
        return true;
      }
    },
    text: () => buffer.join("")
  };
}

function toolCall(name: string, args: JsonObject, id = `${name}-call`): ToolCall {
  return { id, name, arguments: args };
}

function toolResult(input: {
  readonly name: string;
  readonly content?: JsonValue;
  readonly ok?: boolean;
  readonly error?: string;
  readonly id?: string;
}): ToolResult {
  return {
    id: input.id ?? `${input.name}-result`,
    name: input.name,
    ok: input.ok ?? true,
    content: input.content ?? {},
    ...(input.error !== undefined ? { error: input.error } : {})
  };
}

function renderToolCall(call: ToolCall): string {
  const out = capture();
  handleStreamRender(
    { kind: "model.stream.tool_call", toolCall: call },
    { stdout: out.stdout },
    () => undefined
  );
  return out.text();
}

function expectLinesBounded(text: string, max = 100): void {
  for (const line of text.split("\n").filter((entry) => entry.length > 0)) {
    expect(line.length, line).toBeLessThanOrEqual(max);
  }
}

describe("stream record tool cards", () => {
  it("shows a released worktree as an undelivered continuation instead of tool success", () => {
    const text = renderToolResultCard(toolResult({ name: "continue_background_task", content: {
      ok: false, id: "bg-1", reason: "worktree_released", status: "done"
    } }));
    expect(text).toContain("not delivered: bg-1 worktree was released (worktree_released).");
    expect(text).toContain("Next: /background coder <task>");
    expect(text).not.toContain("continue_background_task ok");
  });

  it("bounds long call cards across shell, file, tool search, and delegate-like tools", () => {
    const long = "segment-".repeat(40);
    const samples = [
      toolCall("terminal_exec", { command: "pnpm", args: ["exec", "vitest", long] }),
      toolCall("shell", { command: `printf ${long}` }),
      toolCall("file_read", { path: `packages/cli/src/${long}.ts` }),
      toolCall("file_write", { path: `packages/cli/src/${long}.ts`, content: "x" }),
      toolCall("file_delete", { path: `tmp/${long}.txt` }),
      toolCall("file_search", { query: long, path: `packages/${long}` }),
      toolCall("tool_search", { query: long }),
      toolCall("mcp_tool_search", { query: long }),
      toolCall("delegate_to_society", { task: long }),
      toolCall("custom_delegate_worker", { objective: long })
    ];

    const rendered = samples.map(renderToolCall);

    for (const text of rendered) {
      expectLinesBounded(text);
      expect(text).toContain("…");
    }
    expect(rendered.join("\n")).toContain("tool search");
    expect(rendered.join("\n")).toContain("society · medium");
    expect(rendered.join("\n")).toContain("delegate · medium");
  });

	  it("renders multiline command stdout and stderr summaries without wide lines", () => {
    const long = "stdout-token-".repeat(30);
    const text = renderToolResultCard(toolResult({
      name: "terminal_exec",
      content: {
        exitCode: 2,
        stdout: ["first stdout", long, "third stdout", "fourth stdout", "fifth stdout"].join("\n"),
        stderr: ["first stderr", "second stderr", "third stderr", "fourth stderr", "fifth stderr"].join("\n")
      }
    }));

    expect(text).toContain("out: first stdout");
    expect(text).toContain("err: first stderr");
    expect(text).toContain("lines hidden");
    expect(text).toContain("exit 2 · sandbox: standard");
	    expectLinesBounded(text);
	  });

	  it("expands multiline command output when verbose rendering is enabled", () => {
	    const text = renderToolResultCard(toolResult({
	      name: "terminal_exec",
	      content: {
	        exitCode: 0,
	        stdout: ["one", "two", "three", "four", "five", "six"].join("\n")
	      }
	    }), { verbose: true });

	    expect(text).toContain("out: six");
	    expect(text).not.toContain("lines hidden");
	    expectLinesBounded(text);
	  });

	  it("renders failed tools with multiline bounded error summaries", () => {
    const text = renderToolResultCard(toolResult({
      name: "shell",
      ok: false,
      error: [
        "command failed",
        "stderr detail ".repeat(30),
        "third error line",
        "fourth error line",
        "fifth error line"
      ].join("\n")
    }));

    expect(text).toContain("shell failed: command failed");
    expect(text).toContain("stderr detail");
    expect(text).toContain("lines hidden");
    expectLinesBounded(text);
  });

  it("says a refused file_write wrote nothing, on the card and in the summary", () => {
    const refused = toolResult({
      name: "file_write",
      content: { ok: false, path: "big.txt", error: "Not written: big.txt has 8000 bytes and this content has 4" }
    });
    const card = renderToolResultCard(refused);
    expect(card).toContain("refused, nothing written: big.txt has 8000 bytes");
    expect(card).not.toContain("applied");
    expect(toToolResultRecord(refused).summary).toContain("failed: Not written: big.txt");
  });

  it("renders boxed file-operation results with bounded details", () => {
    const longPath = `packages/cli/src/${"deep/".repeat(30)}target.ts`;

    const write = renderToolResultCard(toolResult({
      name: "file_write",
      content: { bytes: 2048 }
    }));
    const deleted = renderToolResultCard(toolResult({
      name: "file_delete",
      content: { path: longPath, deleted: true }
    }));
    const editFailed = renderToolResultCard(toolResult({
      name: "edit_file",
      content: {
        ok: false,
        error: `oldString not found in ${longPath}\ntry a narrower replacement`
      }
    }));

    expect(write).toContain("applied · 2048 bytes");
    expect(deleted).toContain("deleted packages/cli/src");
    expect(editFailed).toContain("failed: oldString not found");
    expectLinesBounded(`${write}${deleted}${editFailed}`);
  });

  it("never summarizes a structured refusal as a successful read, move or delete", () => {
    // file_read now REFUSES a binary file with {ok:false}. Summarizing that as "read 0 lines"
    // claimed a success the tool never reported.
    const binary = renderToolResultCard(toolResult({
      name: "file_read",
      content: { path: "logo.png", ok: false, binary: true, format: "PNG image", error: "logo.png is PNG image (70 bytes), not UTF-8 text" }
    }));
    expect(binary).toContain("refused");
    expect(binary).toContain("PNG image");
    expect(binary).not.toContain("read 0 lines");

    const paged = renderToolResultCard(toolResult({
      name: "file_read",
      content: { path: "big.log", content: "a\nb", truncated: true, totalLines: 60_000, nextOffset: 3 }
    }));
    expect(paged).toContain("of 60000");
    expect(paged).toContain("next offset 3");

    const moved = renderToolResultCard(toolResult({
      name: "file_move",
      content: { from: "logo.png", to: "assets/logo.png", moved: true }
    }));
    expect(moved).toContain("moved logo.png");

    const blocked = renderToolResultCard(toolResult({
      name: "file_delete",
      content: { path: "src", ok: false, error: "src is a non-empty directory. Pass recursive:true" }
    }));
    expect(blocked).toContain("non-empty directory");
    expectLinesBounded(`${binary}${paged}${moved}${blocked}`);
  });

  it("renders tool-search-like result names as ranked tool counts", () => {
    const text = renderToolResultCard(toolResult({
      name: "mcp_tool_search",
      content: { count: 3 }
    }));

    expect(text).toBe(" → 3 ranked tools\n");
  });

  it("reports a tool that returned {ok:false,error} as failed with its reason (a refused web_fetch)", () => {
    const refused = toToolResultRecord(toolResult({
      name: "web_fetch",
      content: { ok: false, error: "refused: http://127.0.0.1:8080/ resolves to a loopback address" }
    }));
    expect(refused.ok).toBe(false);
    expect(refused.summary).toBe("failed: refused: http://127.0.0.1:8080/ resolves to a loopback address");
    expect(refused.error).toBe("refused: http://127.0.0.1:8080/ resolves to a loopback address");
    const fine = toToolResultRecord(toolResult({ name: "web_fetch", content: { ok: true, text: "hi" } }));
    expect(fine.ok).toBe(true);
  });

  it("renders task-tree receipt inspection without dumping receipt bodies", () => {
    const routeCapabilities = {
      routes: {
        background: { available: true, tools: ["start_background_task"] },
        direct: { available: true, tools: ["run_task_tree_direct"] },
        elastic: { available: false, tools: [] },
        society: { available: false, tools: [] },
      },
    };
    const list = renderToolResultCard(toolResult({
      name: "task_tree_receipts",
      content: { mode: "list", count: 2, executionCapabilities: routeCapabilities, receipts: [{ id: "receipt-1" }] }
    }));
    const detailRecord = toToolResultRecord(toolResult({
      name: "task_tree_receipts",
      content: { mode: "detail", id: "receipt-1", executionCapabilities: routeCapabilities, receipt: { nodes: ["large"] } }
    }));

    expect(list).toContain("2 task-tree receipts");
    expect(list).toContain("bg y");
    expect(list).toContain("dir y");
    expect(list).toContain("el n");
    expect(list).toContain("soc n");
    expect(list).not.toContain("large");
    expect(detailRecord.summary).toBe("task-tree receipt receipt-1 · bg y · dir y · el n · soc n");
  });

  it("renders task-tree status as compact counts", () => {
    const card = renderToolResultCard(toolResult({
      name: "inspect_task_tree",
      content: {
        complete: false,
        counts: { total: 5, done: 2, ready: 1, running: 1 },
        nodes: [{ id: "large", summary: "should not render" }],
      }
    }));
    const record = toToolResultRecord(toolResult({
      name: "inspect_task_tree",
      content: {
        complete: true,
        counts: { total: 5, done: 5, ready: 0, running: 0 },
      }
    }));

    expect(card).toContain("task tree open");
    expect(card).toContain("2/5 done");
    expect(card).toContain("1 ready");
    expect(card).not.toContain("should not render");
    expect(record.summary).toBe("task tree complete · 5/5 done · 0 ready");
  });

  it("renders task-tree execution route capability without dumping receipt bodies", () => {
    const content = {
      complete: false,
      counts: { total: 2, done: 1, ready: 1, running: 0 },
      executionCapabilities: {
        routes: {
          background: { available: true, tools: ["start_background_task"] },
          direct: { available: true, tools: ["run_task_tree_direct"] },
          elastic: { available: false, tools: [] },
          society: { available: false, tools: [] },
        },
      },
      nodes: [{ id: "large", summary: "should not render" }],
    };
    const card = renderToolResultCard(toolResult({
      name: "inspect_task_tree",
      content,
    }));
    const record = toToolResultRecord(toolResult({
      name: "inspect_task_tree",
      content,
    }));

    expect(card).toContain("task tree open");
    expect(card).toContain("bg y");
    expect(card).toContain("dir y");
    expect(card).toContain("el n");
    expect(card).toContain("soc n");
    expect(card).not.toContain("should not render");
    expect(record.summary).toBe(
      "task tree open · 1/2 done · 1 ready · bg y · dir y · el n · soc n",
    );
  });

  it("renders society status as compact lane and action guidance", () => {
    const content = {
      taskDistribution: {
        threeLaneBreakdown: false,
        lanes: {
          background: true,
          society: false,
          direct: true,
        },
      },
      latestWorkflow: {
        organismEvidence: {
          routes: "partial",
        },
        taskTree: {
          nodes: [{ id: "large", summary: "should not render" }],
        },
      },
      nextActions: [
        "Do not claim full Omega society/task-distribution execution until executionCapabilities show background, direct, and an elastic or delegated society route.",
        "Attach run_task_tree_elastic before claiming society execution.",
      ],
    };
    const card = renderToolResultCard(toolResult({
      name: "society_status",
      content,
    }));
    const record = toToolResultRecord(toolResult({
      name: "society_status",
      content,
    }));

    expect(card).toContain("society three-lane n");
    expect(card).toContain("bg y");
    expect(card).toContain("soc n");
    expect(card).toContain("dir y");
    expect(card).toContain("routes partial");
    expect(card).toContain("action (+1) Do not claim full Omega society/task-distribution execution");
    expect(card).not.toContain("should not render");
    expect(record.summary).toContain("society three-lane n");
    expect(record.summary).toContain("routes partial");
    expect(record.summary).toContain("action (+1) Do not claim full Omega society/task-distribution execution");
  });

  it("renders workflow status as compact route evidence and action guidance", () => {
    const content = {
      route: { mode: "auto" },
      latest: {
        available: true,
        routeMode: "organism",
        organismEvidence: {
          lanes: "full",
          organs: "full",
          routes: "partial",
        },
        taskTree: {
          nodes: [{ id: "large", summary: "should not render" }],
        },
      },
      taskTree: {
        threeLaneToolsReady: true,
        lanes: {
          background: { available: true },
          society: { available: true },
          direct: { available: true },
        },
      },
      nextActions: [
        "Do not claim full Omega organism execution until background, direct, and at least one society execution route are visible in executionCapabilities.",
      ],
    };
    const card = renderToolResultCard(toolResult({
      name: "workflow_status",
      content,
    }));
    const record = toToolResultRecord(toolResult({
      name: "workflow_status",
      content,
    }));

    expect(card).toContain("workflow organism");
    expect(card).toContain("latest y");
    expect(card).toContain("three-lane y");
    expect(card).toContain("bg y");
    expect(card).toContain("soc y");
    expect(card).toContain("dir y");
    expect(card).toContain("lanes full");
    expect(card).toContain("organs full");
    expect(card).toContain("routes partial");
    expect(card).toContain("action Do not claim full Omega organism execution");
    expect(card).not.toContain("should not render");
    expect(record.summary).toContain("workflow organism");
    expect(record.summary).toContain("routes partial");
    expect(record.summary).toContain("action Do not claim full Omega organism execution");
  });

  it("renders organism status as compact readiness and action guidance", () => {
    const content = {
      organism: {
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: false,
      },
      lanes: {
        background: { available: true },
        society: { available: false },
        direct: { available: true },
      },
      evidence: {
        organismEvidence: {
          lanes: "partial",
          organs: "full",
          routes: "missing",
          summary: "should not render",
        },
      },
      nextActions: [
        "Do not claim full organism lane coverage until background, society, and direct lane evidence is present or explicitly out of scope.",
      ],
    };
    const card = renderToolResultCard(toolResult({
      name: "organism_status",
      content,
    }));
    const record = toToolResultRecord(toolResult({
      name: "organism_status",
      content,
    }));

    expect(card).toContain("organism full n");
    expect(card).toContain("core y");
    expect(card).toContain("organs y");
    expect(card).toContain("three-lane n");
    expect(card).toContain("bg y");
    expect(card).toContain("soc n");
    expect(card).toContain("dir y");
    expect(card).toContain("lanes partial");
    expect(card).toContain("routes missing");
    expect(card).toContain("action Do not claim full organism lane coverage");
    expect(card).not.toContain("should not render");
    expect(record.summary).toContain("organism full n");
    expect(record.summary).toContain("routes missing");
    expect(record.summary).toContain("action Do not claim full organism lane coverage");
  });

  it("renders component status organs as compact posture cards", () => {
    const cases = [
      {
        name: "memory_status",
        content: {
          memory: {
            recordCount: 8,
            learnedCount: 3,
            scopes: { counts: { workspace: 5, session: 3 } },
            recentRecords: [{ id: "large", content: "should not render" }],
          },
          sharedBrain: { attached: true, shared: false },
          latestWorkflow: {
            present: true,
            organismStatus: {
              nextActions: [
                "Do not claim full Omega organism integration until these status organs are visible: realtime_status.",
              ],
            },
            memoryEvidence: { workflowSignals: ["memory", "brain"] },
          },
          nextActions: [
            "Use recall before claiming remembered project/session context; memory_status reports posture and record metadata only.",
          ],
        },
        expected: [
          "memory records 8",
          "conventions 3",
          "workspace 5",
          "session 3",
          "brain y",
          "memory workflow y",
          "signals 2",
          "workflow action Do not claim full Omega organism integration",
          "action Use recall before claiming remembered",
        ],
      },
      {
        name: "tooling_status",
        content: {
          tools: { total: 12, mcp: 4, writesOrActs: 3, toolSearchEnabled: true },
          mcp: { servers: { total: 2 }, bridgedTools: { total: 4 } },
          drivers: { browser: { available: true } },
          connectors: { configured: 1 },
          latestWorkflow: {
            present: true,
            taskTree: {
              preflightAudit: {
                nextActions: [
                  "Do not claim full Omega organism integration until these status organs are visible: safety_status.",
                ],
              },
            },
            toolingEvidence: { workflowSignals: ["tool", "connector", "browser"] },
          },
          nextActions: [
            "No configured connector apps are visible; do not claim Gmail/Slack/app connector coverage.",
            "Use safety_status before invoking write/action tools; tooling_status only reports availability and risk posture.",
          ],
          sample: [{ description: "should not render" }],
        },
        expected: [
          "tooling tools 12",
          "mcp 4",
          "writes 3",
          "search y",
          "servers 2",
          "bridged 4",
          "browser y",
          "connectors 1",
          "tooling workflow y",
          "signals 3",
          "workflow action Do not claim full Omega organism integration",
          "action (+1) No configured connector apps",
        ],
      },
      {
        name: "framework_status",
        content: {
          runtimeOrgans: {
            flagship: { enabled: false },
            toolForge: { enabled: true },
            recursiveSelfImprovement: { enabled: false },
            causalAttribution: { enabled: true, lastTraceEvents: 7 },
          },
          latestWorkflow: {
            present: true,
            frameworkEvidence: { workflowSignals: ["framework"] },
          },
          nextActions: [
            "Flagship organs are off or unknown; do not claim metacognition/foraging/tool-skill assistance.",
            "Forge is enabled.",
          ],
        },
        expected: ["framework flagship n", "forge y", "rsi n", "why y", "traces 7", "framework workflow y", "signals 1", "action (+1) Flagship organs are off"],
      },
      {
        name: "component_status",
        content: {
          release: { status: "partial", coverage: { ready: 9, total: 12 }, components: [{ summary: "should not render" }] },
          localWiring: { status: "partial", wired: 7, requiredAreas: 10 },
          modelTools: { total: 30, statusOrgans: ["memory_status", "tooling_status"] },
          latestWorkflow: {
            present: true,
            componentEvidence: { workflowSignals: ["component", "release"] },
          },
          nextActions: [
            "Component release and local wiring are ready; ground full-stack chat integration claims in component_status and focused receipts.",
          ],
        },
        expected: ["component release partial", "coverage 9/12", "local partial", "wired 7/10", "tools 30", "status-organs 2", "component workflow y", "signals 2", "action Component release and local wiring are ready"],
      },
      {
        name: "realtime_status",
        content: {
          realtime: {
            attached: true,
            serverSource: "personal-process",
            personalProcess: { status: "running", activeRealtimeSessions: 2 },
            notificationReceipt: { status: "ready", requested: true },
          },
          latestWorkflow: {
            present: true,
            realtimeEvidence: { workflowSignals: ["realtime", "continuation"] },
          },
          nextActions: [
            "Notification receipt follow-up is not requested; do not claim autonomous notification continuation from realtime_status.",
          ],
        },
        expected: ["realtime attached y", "server personal-process", "personal running", "active 2", "notify ready", "requested y", "realtime workflow y", "signals 2", "action Notification receipt follow-up is not requested"],
      },
      {
        name: "safety_status",
        content: {
          permission: {
            mode: "plan",
            autoApproval: { mutationsBlocked: true, shellCommands: false },
            sessionApprovedShellPrefixes: { count: 1 },
          },
          sandbox: {
            configuredReadRoots: { count: 2 },
            extraReadRoots: { count: 1 },
          },
          gates: { backgroundMerge: "merge review required before isolated coder work is final" },
          latestWorkflow: {
            present: true,
            safetyEvidence: { workflowSignals: ["safety", "merge", "approval"] },
          },
          nextActions: [
            "Plan mode blocks mutations; do not start file edits, shell commands, schedules, or background merges until permissions change.",
            "Merge isolated background work through the background merge gate before claiming final code integration.",
          ],
        },
        expected: ["safety mode plan", "blocked y", "shell n", "approvals 1", "reads 2+1", "merge review required", "safety workflow y", "signals 3", "action (+1) Plan mode blocks mutations"],
      },
    ];

    for (const entry of cases) {
      const card = renderToolResultCard(toolResult({
        name: entry.name,
        content: entry.content,
      }));
      const record = toToolResultRecord(toolResult({
        name: entry.name,
        content: entry.content,
      }));

      for (const expected of entry.expected) {
        expect(card, entry.name).toContain(expected);
        expect(record.summary, entry.name).toContain(expected);
      }
      expect(card, entry.name).not.toContain("should not render");
    }
  });

  it("renders bounded task-tree drive results as compact progress", () => {
    const card = renderToolResultCard(toolResult({
      name: "drive_task_tree",
      content: {
        stopReason: "background_started",
        stepCount: 2,
        finalStatus: {
          counts: { total: 4, done: 3, ready: 0, running: 1 },
          executionCapabilities: {
            routes: {
              background: { available: true },
              direct: { available: true },
              elastic: { available: false },
              society: { available: false },
            },
          },
          nodes: [{ id: "large", summary: "should not render" }],
        },
      }
    }));
    const record = toToolResultRecord(toolResult({
      name: "drive_task_tree",
      content: {
        stopReason: "complete",
        stepCount: 0,
        finalStatus: {
          counts: { total: 4, done: 4, ready: 0, running: 0 },
        },
      }
    }));

    expect(card).toContain("drive background_started");
    expect(card).toContain("2 steps");
    expect(card).toContain("3/4 done");
    expect(card).toContain("bg y");
    expect(card).toContain("soc n");
    expect(card).not.toContain("should not render");
    expect(record.summary).toBe("drive complete · 0 steps · 4/4 done");
  });

  it("renders one-call task-tree runs without dumping nested receipts", () => {
    const card = renderToolResultCard(toolResult({
      name: "run_task_tree",
      content: {
        phase: "dispatch",
        stopReason: "dispatch_background_started",
        executionCapabilities: {
          routes: {
            background: { available: true },
            direct: { available: true },
            elastic: { available: false },
            society: { available: false },
          },
        },
        dispatch: { nodes: [{ id: "large", summary: "should not render" }] },
      }
    }));
    const record = toToolResultRecord(toolResult({
      name: "run_task_tree",
      content: {
        phase: "drive",
        stopReason: "drive_complete",
      }
    }));

    expect(card).toContain("run dispatch_background_started");
    expect(card).toContain("dispatch");
    expect(card).toContain("bg y");
    expect(card).toContain("soc n");
    expect(card).not.toContain("should not render");
    expect(record.summary).toBe("run drive_complete · drive");
  });

  it("adds one unverified line to a task-tree card for the society steps whose check did not run", () => {
    const society = (verification?: JsonObject): JsonObject => ({
      phase: "society",
      result: { node: { id: "integrate" }, delegateResult: { ok: true, ...(verification !== undefined ? { verification } : {}) } },
    });
    const notRun = { verified: false, reason: "not run: this host cannot confine python/node; the answer is unverified" };
    const blocked = { verified: false, reason: "blocked by sandbox policy — unverified (not run): rm is not allowed" };
    // A drive step holds the advance receipt it ran, and a society advance holds the society receipt.
    const steps = [
      { index: 1, phase: "society", result: society(notRun) },
      { index: 2, phase: "background", result: { phase: "background", result: { startedCount: 1 } } },
      { index: 3, phase: "society", result: society() },
      { index: 4, phase: "society", result: society(blocked) },
      { index: 5, phase: "society", result: society(notRun) },
      "not a step",
    ];
    const line = `unverified — ${notRun.reason}; ${blocked.reason}`;
    const drive = { stopReason: "complete", stepCount: 5, finalStatus: { counts: { total: 2, done: 2 } }, steps } as unknown as JsonObject;
    const oneReason = { ...drive, steps: steps.filter((_step, index) => index !== 3) } as unknown as JsonObject;

    // The same reason twice is one line; the card bounds that line to its width, as for run_task_tree_society.
    expect(renderToolResultCard(toolResult({ name: "drive_task_tree", content: oneReason })))
      .toBe(`\n  │ ↳ drive complete · 5 steps · 2/2 done\n  │   unverified — ${notRun.reason}\n  └─\n`);
    expect(toToolResultRecord(toolResult({ name: "drive_task_tree", content: drive })).summary)
      .toBe(`drive complete · 5 steps · 2/2 done · ${line}`);
    expect(toToolResultRecord(toolResult({ name: "run_task_tree", content: { stopReason: "drive_complete", phase: "drive", drive } })).summary)
      .toBe(`run drive_complete · drive · ${line}`);
    expect(toToolResultRecord(toolResult({ name: "advance_task_tree", content: society(blocked) })).summary)
      .toBe(`advance society · unverified — ${blocked.reason}`);
    // A check that ran, a run that never drove, and a verification without verified: false add nothing.
    expect(toToolResultRecord(toolResult({ name: "advance_task_tree", content: society() })).summary).toBe("advance society");
    expect(toToolResultRecord(toolResult({ name: "advance_task_tree", content: society({ verified: true, reason: "ran" }) })).summary)
      .toBe("advance society");
    expect(toToolResultRecord(toolResult({ name: "run_task_tree", content: { stopReason: "dispatch_failed", phase: "dispatch" } })).summary)
      .toBe("run dispatch_failed · dispatch");
  });

  it("renders fixed society member tool results as compact member evidence", () => {
    const card = renderToolResultCard(toolResult({
      name: "society:file_search",
      content: {
        tool: "file_search",
        objective: "inspect the shared marker before integrating",
        result: { hits: 1 },
      },
    }));
    const record = toToolResultRecord(toolResult({
      name: "society:file_search",
      content: {
        tool: "file_search",
        objective: "inspect the shared marker before integrating",
        result: { hits: 1 },
      },
    }));

    expect(card).toContain("society file_search");
    expect(card).toContain("inspect the shared marker");
    expect(record.summary).toBe("society file_search · inspect the shared marker before integrating");
  });

  it("leaves JSON turn record projections unformatted", () => {
    const call = toolCall("terminal_exec", { command: "pnpm", args: ["test"], cwd: "." }, "c1");
    const failed = toolResult({
      id: "r1",
      name: "terminal_exec",
      ok: false,
      error: "line one\nline two"
    });
    const exited = toolResult({
      id: "r2",
      name: "terminal_exec",
      content: { exitCode: 17, stdout: "ignored for record" }
    });

    expect(toToolCallRecord(call)).toEqual({
      id: "c1",
      name: "terminal_exec",
      argumentKeys: ["command", "args", "cwd"],
      argumentDigest: expect.stringMatching(/^[a-f0-9]{12}$/),
      arguments: { command: "pnpm", args: ["test"], cwd: "." }
    });
    expect(toToolResultRecord(failed)).toEqual({
      id: "r1",
      name: "terminal_exec",
      ok: false,
      summary: "failed: line one\nline two",
      error: "line one\nline two"
    });
    expect(toToolResultRecord(exited)).toEqual({
      id: "r2",
      name: "terminal_exec",
      ok: true,
      summary: "exit 17"
    });
  });

  it("normalizes completed-response tool calls and uses argument-aware action signatures", () => {
    const first = toolCall("file_search", { query: "needle", path: "src" }, "call-1");
    const reordered = toolCall("file_search", { path: "src", query: "needle" }, "call-1");
    const changed = toolCall("file_search", { query: "other", path: "src" }, "call-2");

    const firstRecord = toToolCallRecord(first);
    const reorderedRecord = toToolCallRecord(reordered);
    const changedRecord = toToolCallRecord(changed);

    expect(firstRecord.argumentDigest).toBe(reorderedRecord.argumentDigest);
    expect(changedRecord.argumentDigest).not.toBe(firstRecord.argumentDigest);
    expect(turnActionSignature([firstRecord])).toBe(`file_search(path,query)#${firstRecord.argumentDigest}`);

    const completedRecords = toolCallRecordsFromModelStreamEvent({
      kind: "model.stream.completed",
      response: { content: "", toolCalls: [first] }
    });
    expect(completedRecords).toEqual([firstRecord]);
  });

  it("falls back to completed tool results for sentinel action signatures when call events were absent", () => {
    const first = toolResult({
      id: "result-1",
      name: "file_search",
      content: { hits: 0, files: 0 }
    });
    const same = toolResult({
      id: "result-2",
      name: "file_search",
      content: { hits: 0, files: 0 }
    });
    const changed = toolResult({
      id: "result-3",
      name: "file_search",
      content: { hits: 2, files: 1 }
    });

    expect(turnActionSignature([], [first])).toBe(turnActionSignature([], [same]));
    expect(turnActionSignature([], [changed])).not.toBe(turnActionSignature([], [first]));
  });
});

describe("line-mode stream sanitization (QA #13)", () => {
  const ESC = String.fromCharCode(27);
  const BEL = String.fromCharCode(7);
  const NUL = String.fromCharCode(0);

  it("echoes model deltas with escape/control sequences stripped, but accumulates the RAW text", () => {
    const out = capture();
    const seen: string[] = [];
    const raw = `hi ${ESC}]0;evil${BEL} there${NUL}`;

    handleStreamRender(
      { kind: "model.stream.delta", content: raw },
      { stdout: out.stdout },
      (text) => seen.push(text)
    );

    expect(seen).toEqual([raw]); // transcript/accumulator stays byte-faithful
    expect(out.text()).toBe("hi  there");
    expect(out.text()).not.toContain(ESC);
    expect(out.text()).not.toContain(BEL);
  });

  it("strips escape sequences from shell tool stdout/stderr card excerpts", () => {
    const card = renderToolResultCard(toolResult({
      name: "terminal_exec",
      content: {
        exitCode: 0,
        stdout: `ok line${NUL}\n${ESC}]0;spoofed-title${BEL}payload`,
        stderr: `warn ${ESC}[2J${ESC}[H`
      }
    }));

    expect(card).toContain("ok line");
    expect(card).toContain("payload");
    expect(card).not.toContain(ESC);
    expect(card).not.toContain(BEL);
    expect(card).not.toContain(NUL);
  });

  it("strips escape sequences from failed tool error card lines", () => {
    const card = renderToolResultCard(toolResult({
      name: "terminal_exec",
      ok: false,
      error: `denied ${ESC}]0;evil${BEL} by sandbox`
    }));

    expect(card).toContain("denied");
    expect(card).toContain("by sandbox");
    expect(card).not.toContain(ESC);
    expect(card).not.toContain(BEL);
  });
});

describe("tool-call records keep redacted arguments for audits", () => {
  const awsSecret = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYZQ4RTVBEXAMPLEKEY";
  it("records the arguments with secrets masked, next to the digest", () => {
    const record = toToolCallRecord(
      toolCall("shell", { command: `export AWS_SECRET_ACCESS_KEY=${awsSecret} && aws s3 ls`, cwd: "/work", apiKey: "abc123" })
    );
    expect(record.argumentDigest).toBeDefined();
    const text = JSON.stringify(record.arguments);
    expect(text).toContain("aws s3 ls");
    expect(text).toContain("/work");
    expect(text).not.toContain(awsSecret);
    expect(text).not.toContain("abc123");
  });
  it("bounds very long string arguments", () => {
    const record = toToolCallRecord(toolCall("file_write", { path: "a.txt", content: "x".repeat(20_000) }));
    expect(JSON.stringify(record.arguments).length).toBeLessThan(5_000);
  });
  it("the opt-out records the digest and keys only", () => {
    const record = toToolCallRecord(toolCall("shell", { command: "ls" }), { recordArguments: false });
    expect(record.arguments).toBeUndefined();
    expect(record.argumentKeys).toEqual(["command"]);
  });
  it("model stream events honor the opt-out too", () => {
    const events = toolCallRecordsFromModelStreamEvent(
      { kind: "model.stream.tool_call", toolCall: toolCall("shell", { command: "ls" }) } as never,
      { recordArguments: false }
    );
    expect(events[0]?.arguments).toBeUndefined();
  });
});

describe("stream records mask an AWS secret access key with its key id", () => {
  // The AWS documented example pair (IAM docs).
  const KEY_ID = "AKIAIOSFODNN7EXAMPLE";
  const SECRET = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";

  it.each([
    `use ${KEY_ID} with secret ${SECRET}`,
    `${KEY_ID} ${SECRET}`,
    `aws_secret_access_key=${SECRET}`,
    `secret access key ${SECRET}`
  ])("toToolCallRecord holds neither half of %s", (command) => {
    const record = JSON.stringify(toToolCallRecord(toolCall("shell", { command })));
    expect(record).not.toContain(SECRET);
    expect(record).not.toContain(KEY_ID);
    expect(record).toContain("[REDACTED:secret.aws-secret-access-key]");
  });
});

describe("file read line counts", () => {
  it("counts a file read the way the file has lines, so a one-line file reads as 1 line", () => {
    const read = (content: string) => renderToolResultCard(toolResult({ name: "file_read", content: { path: "notes.txt", content } }));
    expect(read("hello\n")).toBe(" → 1 line\n");
    expect(read("hello")).toBe(" → 1 line\n");
    expect(read("a\nb\n")).toBe(" → 2 lines\n");
    expect(read("a\n\n")).toBe(" → 2 lines\n");
    expect(read("")).toBe(" → 0 lines\n");
    const record = (content: string) => toToolResultRecord(toolResult({ name: "file_read", content: { path: "notes.txt", content } }));
    expect(record("hello\n").summary).toBe("read 1 line");
    expect(record("a\nb\n").summary).toBe("read 2 lines");
    // A page of "a\n\nb\n" that stops after line 2 returns "a\n": two lines, the second one blank.
    const page = { path: "notes.txt", content: "a\n", startLine: 1, endLine: 2, totalLines: 3, truncated: true, nextOffset: 3 };
    expect(renderToolResultCard(toolResult({ name: "file_read", content: page }))).toBe(" → 2 lines of 3 · next offset 3\n");
    expect(toToolResultRecord(toolResult({ name: "file_read", content: page })).summary).toBe("read 2 lines of 3 · next offset 3");
  });
});
