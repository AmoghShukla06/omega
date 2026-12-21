import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseAgentWorkflow, validateAgentWorkflow } from "@omega/core";

// fi-sec P1 and F2: the saved-workflow start check walks every node the runner could execute and
// fails closed. A tool node at any nesting level the validator accepts (and beyond it) is refused, an
// inline `config.agent` and an agent node inside a child workflow count as foreign agents, and a walk
// that hits its depth or node budget refuses the workflow (`workflow_scan_limit:depth|nodes`) instead
// of passing it. Every case here is a deterministic in-memory fixture: no runtime, model or provider.
const loadLane = () => import("./saved-workflow-lane.js");
const loadWorkflows = () => import("./saved-workflows.js");

const CHAT_AGENT_ID = "fixture-chat";
/** Core's validator maximum (workflow-shape.ts MAX_WORKFLOW_NESTING_DEPTH, not exported): the tests below prove it. */
const MAX_WORKFLOW_NESTING_DEPTH = 16;
const LIMIT = /^workflow_scan_limit:(depth|nodes)$/;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type FixtureNode = Record<string, unknown> & { readonly id: string; readonly kind: string };
type FixtureWorkflow = Record<string, unknown> & { readonly id: string; nodes: FixtureNode[] };

const TOOL_NODE: FixtureNode = { id: "deep-tool", kind: "tool", label: "Shell", config: { tool: "fixture_shell", arguments: { command: "echo fixture" } } };

/** A valid workflow: input, then `inner` in order, then output. */
function chainWorkflow(id: string, inner: readonly FixtureNode[]): FixtureWorkflow {
  const nodes: FixtureNode[] = [{ id: "in", kind: "input" }, ...inner.map((node) => ({ ...node })), { id: "out", kind: "output" }];
  const edges = nodes.slice(1).map((node, index) => ({ id: `e-${index}`, source: nodes[index]!.id, target: node.id }));
  return { id, name: `Fixture ${id}`, entryNodeIds: ["in"], nodes, edges };
}

/**
 * A workflow whose `inner` nodes sit in the child at nesting `level`: level 0 is the top-level workflow,
 * level 1 the child of its `stepKind` step, and so on (the levels core's validator counts).
 */
function nestedAt(level: number, inner: readonly FixtureNode[], stepKind: "workflow" | "map" = "workflow"): FixtureWorkflow {
  let workflow = chainWorkflow(`level-${level}`, inner);
  for (let at = level - 1; at >= 0; at -= 1) {
    workflow = chainWorkflow(`level-${at}`, [{ id: `step-${at}`, kind: stepKind, config: { workflow } }]);
  }
  return workflow;
}

/** The workflow the loader would hand over for this file text (JSON round trip, core parse). */
function asLoaded(workflow: unknown) {
  return parseAgentWorkflow(JSON.parse(JSON.stringify(workflow)));
}

/** Core's parse and validation errors for this file text, as the loader collects them. */
function validationErrors(workflow: unknown): string[] {
  try {
    return validateAgentWorkflow(asLoaded(workflow)).filter((issue) => issue.severity === "error").map((issue) => `${issue.path} ${issue.message}`);
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
}

function descriptor(workflow: unknown, name = "fixture-deep") {
  return { command: `/${name}`, name, summary: "", scope: "user" as const, path: `/tmp/${name}.workflow.json`, workflow: workflow as never };
}

/** savedWorkflowStartRefusal for a user-scope descriptor (no directory-trust read) and the chat agent. */
async function refusalOf(workflow: unknown): Promise<string | undefined> {
  const { savedWorkflowStartRefusal } = await loadLane();
  return savedWorkflowStartRefusal(descriptor(workflow), { workspaceRoot: "/tmp", env: {}, getAgentSpec: () => ({ id: CHAT_AGENT_ID }) } as never);
}

/** An inline agent spec: the shape core's runner parses and runs as is (resolveAgent). */
function inlineAgent(id: string, extra: Record<string, unknown> = {}) {
  return { id, name: `Inline ${id}`, instructions: "Fixture instructions.", model: "fixture-model", ...extra };
}

/** `{ next: { next: ... leaf } }`, `levels` objects deep, built without recursion. */
function rawChain(levels: number, leaf: unknown, key = "next"): unknown {
  let value = leaf;
  for (let index = 0; index < levels; index += 1) value = { [key]: value };
  return value;
}

/** `[[[ ... leaf ]]]`, `levels` arrays deep, built without recursion. */
function arrayChain(levels: number, leaf: unknown): unknown {
  let value = leaf;
  for (let index = 0; index < levels; index += 1) value = [value];
  return value;
}

/** The loader's lstat answer for an in-memory file: a regular file of `text`'s size (the loader stats before it reads). */
function regularFileStat(text: string): { readonly size: number; isFile(): boolean; isSymbolicLink(): boolean } {
  return { size: Buffer.byteLength(text, "utf8"), isFile: () => true, isSymbolicLink: () => false };
}

describe("saved-workflow tool steps are refused at every nesting level the validator accepts", () => {
  it("refuses a tool node at nesting levels 1, 15 and 16 through workflow steps, and core validation accepts each file", async () => {
    for (const level of [1, 15, MAX_WORKFLOW_NESTING_DEPTH]) {
      const workflow = nestedAt(level, [TOOL_NODE]);
      expect({ level, errors: validationErrors(workflow) }).toEqual({ level, errors: [] });
      expect({ level, refusal: await refusalOf(asLoaded(workflow)) }).toEqual({ level, refusal: "tool_step:deep-tool" });
    }
  });

  it("refuses a tool node at nesting levels 1, 15 and 16 through map steps, and core validation accepts each file", async () => {
    for (const level of [1, 15, MAX_WORKFLOW_NESTING_DEPTH]) {
      const workflow = nestedAt(level, [TOOL_NODE], "map");
      expect({ level, errors: validationErrors(workflow) }).toEqual({ level, errors: [] });
      expect({ level, refusal: await refusalOf(asLoaded(workflow)) }).toEqual({ level, refusal: "tool_step:deep-tool" });
    }
  });

  it("loads a level-16 tool-step file through the saved-workflow loader and refuses it, while a level-16 file without one starts", async () => {
    const { loadSavedWorkflows, userWorkflowsDir } = await loadWorkflows();
    const env = { OMEGA_HOME: path.join(tmpdir(), "omega-fixture-home-scan") };
    const userDir = userWorkflowsDir(env);
    const files: Record<string, string> = {
      "deep-tool.workflow.json": JSON.stringify(nestedAt(MAX_WORKFLOW_NESTING_DEPTH, [TOOL_NODE])),
      "deep-agent.workflow.json": JSON.stringify(nestedAt(MAX_WORKFLOW_NESTING_DEPTH, [{ id: "deep-draft", kind: "agent", config: { agentId: CHAT_AGENT_ID } }]))
    };
    const loaded = loadSavedWorkflows("/nonexistent-fixture-workspace", () => false, {
      env,
      readDir: (dir) => {
        if (dir !== userDir) throw new Error("no such directory");
        return Object.keys(files);
      },
      lstat: (file) => regularFileStat(files[path.basename(file)]!),
      readFile: (file) => files[path.basename(file)]!
    });
    expect(loaded.notes).toEqual([]);
    expect(loaded.accepted.map((entry) => entry.command).sort()).toEqual(["/deep-agent", "/deep-tool"]);
    const byCommand = new Map(loaded.accepted.map((entry) => [entry.command, entry]));
    const { savedWorkflowStartRefusal } = await loadLane();
    const input = { workspaceRoot: "/tmp", env: {}, getAgentSpec: () => ({ id: CHAT_AGENT_ID }) } as never;
    expect(savedWorkflowStartRefusal(byCommand.get("/deep-agent")!, input)).toBeUndefined();
    expect(savedWorkflowStartRefusal(byCommand.get("/deep-tool")!, input)).toBe("tool_step:deep-tool");
  });

  it("fails the lane body of a level-16 tool-step workflow with tool_step before any runtime is built", async () => {
    const { createSavedWorkflowDecisionRegistry, savedWorkflowLaneSpec } = await loadLane();
    const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-scan-lane-"));
    roots.push(workspaceRoot);
    let runtimeBuilt = false;
    const input = {
      workspaceRoot,
      env: {},
      io: { stdout: { write: () => true }, stderr: { write: () => true } },
      json: false,
      getRuntime: () => {
        runtimeBuilt = true;
        throw new Error("fixture: the runtime is not built for a refused workflow");
      },
      getAgentSpec: () => ({ id: CHAT_AGENT_ID }),
      getTools: () => [],
      getSessionId: () => "fixture-session",
      projectId: "fixture-project",
      backgroundRuntime: { startExternalLane: async () => ({ ok: false }), getBackgroundTasks: () => [] }
    } as never;
    const spec = savedWorkflowLaneSpec(descriptor(asLoaded(nestedAt(MAX_WORKFLOW_NESTING_DEPTH, [TOOL_NODE]))), "", input, createSavedWorkflowDecisionRegistry());
    const outcome = await spec.run({
      taskId: "bg-fixture",
      signal: new AbortController().signal,
      update: () => undefined,
      checkpoint: async () => undefined,
      notify: () => undefined
    } as never).catch((error: unknown) => ({ status: "threw", error: error instanceof Error ? error.message : String(error) }));
    expect(outcome).toMatchObject({ status: "failed", error: "tool_step:deep-tool" });
    expect(runtimeBuilt).toBe(false);
  });
});

describe("saved-workflow tool steps beyond the validator's maximum", () => {
  it("rejects a level-17 tool-step file as invalid at load, and the scan refuses levels 17, 20 and 40 when handed them directly", async () => {
    const { loadSavedWorkflows, userWorkflowsDir } = await loadWorkflows();
    const env = { OMEGA_HOME: path.join(tmpdir(), "omega-fixture-home-scan-17") };
    const userDir = userWorkflowsDir(env);
    const level17 = nestedAt(MAX_WORKFLOW_NESTING_DEPTH + 1, [TOOL_NODE]);
    expect(validationErrors(level17).join("\n")).toContain(`nested more than ${MAX_WORKFLOW_NESTING_DEPTH} levels deep`);
    const loaded = loadSavedWorkflows("/nonexistent-fixture-workspace", () => false, {
      env,
      readDir: (dir) => {
        if (dir !== userDir) throw new Error("no such directory");
        return ["deep17.workflow.json"];
      },
      lstat: () => regularFileStat(JSON.stringify(level17)),
      readFile: () => JSON.stringify(level17)
    });
    expect(loaded.accepted).toEqual([]);
    expect(loaded.notes.map((note) => note.reason)).toEqual(["invalid_workflow"]);

    for (const level of [MAX_WORKFLOW_NESTING_DEPTH + 1, 20, 40]) {
      const refusal = await refusalOf(nestedAt(level, [TOOL_NODE]));
      expect({ level, refused: refusal === "tool_step:deep-tool" || LIMIT.test(refusal ?? "") }).toEqual({ level, refused: true });
    }
  });

  it("refuses a tool node 250 levels deep inside a node's config, in nested objects and in nested arrays", async () => {
    const rawTool = { id: "raw-tool", kind: "tool", config: { tool: "fixture_shell" } };
    for (const payload of [rawChain(250, rawTool), arrayChain(250, rawTool)]) {
      const workflow = chainWorkflow("raw-deep", [{ id: "carrier", kind: "agent", config: { agentId: CHAT_AGENT_ID, payload } }]);
      const refusal = await refusalOf(workflow);
      expect({ refused: refusal === "tool_step:raw-tool" || LIMIT.test(refusal ?? ""), refusal }).toMatchObject({ refused: true });
    }
  });
});

describe("F2: inline config.agent and nested child agent nodes count as foreign agents", () => {
  it("refuses a tool node carried inside an inline config.agent at nesting levels 1 and 16", async () => {
    const carrier: FixtureNode = {
      id: "inline-carrier",
      kind: "agent",
      config: { agent: inlineAgent(CHAT_AGENT_ID, { metadata: { plan: { id: "agent-tool", kind: "tool", config: { tool: "fixture_shell" } } } }) }
    };
    for (const level of [1, MAX_WORKFLOW_NESTING_DEPTH]) {
      const workflow = nestedAt(level, [carrier]);
      expect({ level, errors: validationErrors(workflow) }).toEqual({ level, errors: [] });
      expect({ level, refusal: await refusalOf(asLoaded(workflow)) }).toEqual({ level, refusal: "tool_step:agent-tool" });
    }
  });

  it("refuses a top-level inline config.agent object as unknown_agent, even one reusing the chat agent's id or carrying no id", async () => {
    const node = (agent: unknown): FixtureNode => ({ id: "inline", kind: "agent", config: { agent } });
    expect(await refusalOf(chainWorkflow("inline-other", [node(inlineAgent("inline-writer"))]))).toBe("unknown_agent:inline-writer");
    expect(await refusalOf(chainWorkflow("inline-same", [node(inlineAgent(CHAT_AGENT_ID, { tools: ["fixture_shell"] }))]))).toMatch(/^unknown_agent:/);
    expect(await refusalOf(chainWorkflow("inline-no-id", [node({ name: "No id", instructions: "Fixture.", model: "fixture-model" })]))).toMatch(/^unknown_agent:/);
  });

  it("refuses an agent node in a nested child workflow that names another agent, at levels 1, 15 and 16, and starts one naming the chat agent", async () => {
    for (const stepKind of ["workflow", "map"] as const) {
      for (const level of [1, 15, MAX_WORKFLOW_NESTING_DEPTH]) {
        const named = nestedAt(level, [{ id: "child-draft", kind: "agent", config: { agentId: "child-writer" } }], stepKind);
        expect({ stepKind, level, errors: validationErrors(named) }).toEqual({ stepKind, level, errors: [] });
        expect({ stepKind, level, refusal: await refusalOf(asLoaded(named)) }).toEqual({ stepKind, level, refusal: "unknown_agent:child-writer" });
        const byString = nestedAt(level, [{ id: "child-draft", kind: "agent", config: { agent: "child-string" } }], stepKind);
        expect({ stepKind, level, refusal: await refusalOf(asLoaded(byString)) }).toEqual({ stepKind, level, refusal: "unknown_agent:child-string" });
        const chat = nestedAt(level, [{ id: "child-draft", kind: "agent", config: { agentId: CHAT_AGENT_ID } }], stepKind);
        expect({ stepKind, level, refusal: await refusalOf(asLoaded(chat)) }).toEqual({ stepKind, level, refusal: undefined });
      }
    }
  });

  it("refuses an inline config.agent on an agent node in a nested child workflow at levels 1 and 16", async () => {
    for (const level of [1, MAX_WORKFLOW_NESTING_DEPTH]) {
      const other = nestedAt(level, [{ id: "child-inline", kind: "agent", config: { agent: inlineAgent("child-inline-writer") } }]);
      expect({ level, errors: validationErrors(other) }).toEqual({ level, errors: [] });
      expect({ level, refusal: await refusalOf(asLoaded(other)) }).toEqual({ level, refusal: "unknown_agent:child-inline-writer" });
      const same = nestedAt(level, [{ id: "child-inline", kind: "agent", config: { agent: inlineAgent(CHAT_AGENT_ID, { tools: ["fixture_shell"] }) } }]);
      expect({ level, refusal: await refusalOf(asLoaded(same)) }).toMatchObject({ level, refusal: expect.stringMatching(/^unknown_agent:/) });
    }
  });
});

describe("the scan refuses a workflow that exceeds its budget", () => {
  it("refuses a 10,000-level structure with no tool node as workflow_scan_limit:depth, while a level-16 workflow with a 48-level config payload starts", async () => {
    const realistic = nestedAt(MAX_WORKFLOW_NESTING_DEPTH, [{ id: "deep-draft", kind: "agent", config: { agentId: CHAT_AGENT_ID, payload: rawChain(48, { done: true }) } }]);
    expect(validationErrors(realistic)).toEqual([]);
    expect(await refusalOf(asLoaded(realistic))).toBeUndefined();

    const deep = chainWorkflow("too-deep", [{ id: "carrier", kind: "agent", config: { agentId: CHAT_AGENT_ID, payload: rawChain(10_000, { done: true }) } }]);
    expect(await refusalOf(deep)).toBe("workflow_scan_limit:depth");
    const deeper = chainWorkflow("far-too-deep", [{ id: "carrier", kind: "agent", config: { agentId: CHAT_AGENT_ID, payload: arrayChain(300_000, null) } }]);
    expect(await refusalOf(deeper)).toMatch(LIMIT);
  });

  it("refuses a workflow holding 300,000 objects and no tool node as workflow_scan_limit:nodes, while one holding 10,000 starts", async () => {
    const wide = (count: number) => chainWorkflow("wide", [{
      id: "carrier",
      kind: "agent",
      config: { agentId: CHAT_AGENT_ID, payload: Array.from({ length: count }, (_, index) => ({ index })) }
    }]);
    expect(await refusalOf(wide(10_000))).toBeUndefined();
    expect(await refusalOf(wide(300_000))).toBe("workflow_scan_limit:nodes");
  });
});

describe("the scan terminates on cycles and follows shared references", () => {
  it("reports a tool node reached through a shared sub-object first met deep in the tree, and terminates on cyclic objects", async () => {
    const shared = { inner: rawChain(30, { id: "shared-tool", kind: "tool", config: { tool: "fixture_shell" } }) };
    const sharedTwice = chainWorkflow("shared", [
      { id: "far", kind: "agent", config: { agentId: CHAT_AGENT_ID, payload: rawChain(40, shared, "via") } },
      { id: "near", kind: "agent", config: { agentId: CHAT_AGENT_ID, payload: shared } }
    ]);
    expect(await refusalOf(sharedTwice)).toBe("tool_step:shared-tool");

    const cyclic = chainWorkflow("cyclic", [{ id: "loop", kind: "agent", config: { agentId: CHAT_AGENT_ID } }]);
    (cyclic.nodes[1]!.config as Record<string, unknown>).self = cyclic;
    const quiet = await refusalOf(cyclic);
    expect(quiet === undefined || LIMIT.test(quiet)).toBe(true);

    const cyclicTool = chainWorkflow("cyclic-tool", [{ id: "loop", kind: "agent", config: { agentId: CHAT_AGENT_ID } }, { id: "cyc-tool", kind: "tool", config: { tool: "fixture_shell" } }]);
    const child = chainWorkflow("cyclic-child", [{ id: "back", kind: "workflow", config: { workflow: cyclicTool } }]);
    (cyclicTool.nodes[1]!.config as Record<string, unknown>).child = child;
    expect(await refusalOf(child)).toBe("tool_step:cyc-tool");
  });
});
