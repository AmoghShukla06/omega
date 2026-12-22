// The line under a waiting run that says how to answer it names a command only where that command can answer: a run
// whose tool step uses a tool defined in your own code is refused by `omega workflow resume` (the CLI cannot run that
// tool), so get and list point at the resume from code instead.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AgentWorkflowRunner, EchoModelProvider, FileWorkflowRunStore, OmegaRuntime, ProviderRegistry, createOmega, defineWorkflow, inputStep,
  outputStep, tool, toolStep, workflowInterrupt, type AgentWorkflow, type JsonObject
} from "@omega/core";
import { main } from "./index.js";
import { unavailableAgents } from "./workflow-resume-claim.js";

const FROM_CODE = "Answer it from your code: AgentWorkflowRunner.resume (see Pause inside a tool step)";

let dir: string;
let stdout: string;
let stderr: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-cli-answer-where-"));
  stdout = ""; stderr = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => { stdout += chunk.toString(); return true; });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { stderr += chunk.toString(); return true; });
  process.exitCode = undefined;
});
afterEach(async () => { vi.restoreAllMocks(); process.exitCode = undefined; await rm(dir, { recursive: true, force: true }); });

/** The docs' tool-step sample: a tool defined in code pauses with workflowInterrupt. */
async function parkCodeTool(storePath: string): Promise<string> {
  const refundOrder = tool({ name: "refund_order", description: "Refund an order once a person says yes.", inputSchema: { order: "string", amount: "number" },
    execute: ({ order, amount }: { order: string; amount: number }) => ({ answer: workflowInterrupt({ ask: `Refund ${amount} USD for ${order}?` }) }) });
  const refund = defineWorkflow({ name: "Refund with a check", steps: [inputStep(), toolStep("refund", refundOrder, { arguments: { order: "{{input.order}}", amount: 40 } }),
    outputStep("final", { inputFrom: "nodes.refund.content" })] });
  const run = await createOmega({ tools: [refundOrder] }).runWorkflow(refund, { order: "A-1042" });
  expect(run.status).toBe("waiting");
  return (await new FileWorkflowRunStore(storePath).save({ workflow: refund.workflow, input: { input: { order: "A-1042" } }, run })).id;
}

/** An ordinary wait step: the CLI can resume it. */
async function parkWait(storePath: string): Promise<string> {
  const workflow: AgentWorkflow = {
    id: "reply", name: "Reply", entryNodeIds: ["input"], outputNodeId: "final",
    nodes: [{ id: "input", kind: "input" }, { id: "reply", kind: "wait", config: { resumeKey: "customer-reply" } }, { id: "final", kind: "output", config: { input: { text: "{{nodes.reply.value}}" } } }],
    edges: [{ id: "a", source: "input", target: "reply" }, { id: "b", source: "reply", target: "final" }]
  };
  const run = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) }) }).run(workflow, { input: "T-1" });
  expect(run.status).toBe("waiting");
  return (await new FileWorkflowRunStore(storePath).save({ workflow, input: { input: "T-1" }, run })).id;
}

async function cli(args: string[]): Promise<{ readonly out: string[]; readonly code: number }> {
  stdout = ""; stderr = ""; process.exitCode = undefined;
  let code: number;
  try { const returned = await main(args); code = typeof returned === "number" ? returned : Number(process.exitCode ?? 0); } catch { code = 1; }
  return { out: stdout.split("\n"), code };
}

describe("omega workflow get and list: the answer line names what can answer the run", () => {
  it("WF-ANSWER-FROM-CODE points a run whose tool the CLI cannot run at the resume from code, in get and list", async () => {
    const storePath = path.join(dir, "runs.json");
    const id = await parkCodeTool(storePath);
    const shown = await cli(["workflow", "get", id, "--run-store", storePath]);
    const at = shown.out.indexOf("Waiting for an answer to refund:interrupt:0: Refund 40 USD for A-1042?");
    expect(at).toBeGreaterThanOrEqual(0);
    expect(shown.out[at + 1]).toBe(FROM_CODE);
    expect(shown.out.join("\n")).not.toContain("Answer it: omega workflow resume");
    const listed = await cli(["workflow", "list", "--run-store", storePath]);
    const row = listed.out.indexOf("  Waiting for an answer to refund:interrupt:0: Refund 40 USD for A-1042?");
    expect(row).toBeGreaterThanOrEqual(0);
    expect(listed.out[row + 1]).toBe(`  ${FROM_CODE}`);
    expect(listed.out.join("\n")).not.toContain("Answer it: omega workflow resume");
  });

  it("WF-ANSWER-REFUSAL-AGREES: the printed resume command is the one that the resume refuses for that run", async () => {
    // Guard: the command get would have printed for the code-tool run exits 1 and names the tool; the run stays waiting.
    const storePath = path.join(dir, "runs.json");
    const id = await parkCodeTool(storePath);
    const resumed = await cli(["workflow", "resume", id, "--resume-key", "refund:interrupt:0", "--value", "yes", "--run-store", storePath]);
    expect(resumed.code).not.toBe(0);
    expect((await new FileWorkflowRunStore(storePath).get(id))?.status).toBe("waiting");
  });

  it("WF-ANSWER-CLI-WHERE-IT-CAN keeps the resume command for a run the CLI can resume (a wait step)", async () => {
    const storePath = path.join(dir, "runs.json");
    const id = await parkWait(storePath);
    const shown = await cli(["workflow", "get", id, "--run-store", storePath]);
    expect(shown.out).toContain(`Answer it: omega workflow resume ${id} --resume-key customer-reply --value <answer> --run-store ${storePath}`);
    expect(shown.out.join("\n")).not.toContain("Answer it from your code");
  });

  it("refuses resuming a waiting run when a remaining agent step lacks --spec and keeps the run waiting", async () => {
    const storePath = path.join(dir, "agent-runs.json");
    const workflow: AgentWorkflow = {
      id: "wait-then-agent",
      name: "Wait then agent",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "reply", kind: "wait", config: { resumeKey: "customer-reply" } },
        { id: "resolve", kind: "agent", config: { agentId: "resolver" } },
        { id: "final", kind: "output", config: { input: { answer: "{{nodes.resolve.content}}" } } }
      ],
      edges: [
        { id: "e1", source: "input", target: "reply" },
        { id: "e2", source: "reply", target: "resolve" },
        { id: "e3", source: "resolve", target: "final" }
      ]
    };
    const run = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) }) }).run(workflow, { input: "T-2" });
    expect(run.status).toBe("waiting");
    const store = new FileWorkflowRunStore(storePath);
    const id = (await store.save({ workflow, input: { input: "T-2" }, run })).id;

    const shown = await cli(["workflow", "get", id, "--run-store", storePath]);
    expect(shown.code).toBe(0);
    expect(shown.out.join("\n")).not.toContain("Answer it: omega workflow resume ");
    expect(shown.out.join("\n")).toContain("--spec");
    expect(shown.out.join("\n")).toContain("resolver");

    const listed = await cli(["workflow", "list", "--status", "waiting", "--run-store", storePath]);
    expect(listed.code).toBe(0);
    expect(listed.out.join("\n")).not.toContain("Answer it: omega workflow resume ");
    expect(listed.out.join("\n")).toContain("resolver");

    await expect(main(["workflow", "resume", id, "--resume-key", "customer-reply", "--value", "Order 7731", "--run-store", storePath]))
      .rejects.toThrow(/Agent resolver is not loaded.*--spec/s);

    const after = await new FileWorkflowRunStore(storePath).get(id);
    expect(after?.status).toBe("waiting");
  });

  it("shell-quotes generated --spec paths for adversarial agent ids and uses safe placeholders for hidden chars", async () => {
    const storePath = path.join(dir, "runs.json");
    const workflow: AgentWorkflow = {
      id: "adversarial-agent-ids",
      name: "Adversarial agent ids",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "reply", kind: "wait", config: { resumeKey: "customer-reply" } },
        { id: "step_subst", kind: "agent", config: { agentId: "$(touch /tmp/marker)" } },
        { id: "step_space", kind: "agent", config: { agentId: "my agent" } },
        { id: "step_quote", kind: "agent", config: { agentId: "a'b" } },
        { id: "step_ctrl", kind: "agent", config: { agentId: "bad\nid" } },
        { id: "final", kind: "output", config: { input: "{{nodes.step_ctrl.output}}" } }
      ],
      edges: [
        { id: "e1", source: "input", target: "reply" },
        { id: "e2", source: "reply", target: "step_subst" },
        { id: "e3", source: "step_subst", target: "step_space" },
        { id: "e4", source: "step_space", target: "step_quote" },
        { id: "e5", source: "step_quote", target: "step_ctrl" },
        { id: "e6", source: "step_ctrl", target: "final" }
      ]
    };
    const run = await new AgentWorkflowRunner({
      runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) })
    }).run(workflow, { input: "T-3" });
    expect(run.status).toBe("waiting");
    const id = (await new FileWorkflowRunStore(storePath).save({ workflow, input: { input: "T-3" }, run })).id;

    const shown = await cli(["workflow", "get", id, "--run-store", storePath]);
    expect(shown.code).toBe(0);
    const out = shown.out.join("\n");
    expect(out).toContain("--spec '$(touch /tmp/marker).agent.json'");
    expect(out).not.toContain("--spec $(touch /tmp/marker).agent.json");
    expect(out).toContain("--spec 'my agent.agent.json'");
    expect(out).toContain(`--spec 'a'"'"'b.agent.json'`);
    expect(out).toContain("--spec <agent.json>");
  });

  it("allows resuming a conditional branch when only the selected branch agent is loaded", async () => {
    const storePath = path.join(dir, "runs.json");
    const branchBSpecPath = path.join(dir, "branch-b.agent.json");
    await writeFile(
      branchBSpecPath,
      JSON.stringify({ id: "branch-b", name: "Branch B", instructions: "Handle branch B.", model: "echo", tools: [] }),
      "utf8"
    );
    const workflow: AgentWorkflow = {
      id: "conditional-branch-resume",
      name: "Conditional branch resume",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "reply", kind: "wait", config: { resumeKey: "branch-choice" } },
        { id: "route", kind: "decision", config: { input: "{{nodes.reply.value.branch}}" } },
        { id: "agent_a", kind: "agent", config: { agentId: "branch-a", prompt: "A: {{nodes.reply.value.branch}}" } },
        { id: "agent_b", kind: "agent", config: { agentId: "branch-b", prompt: "B: {{nodes.reply.value.branch}}" } },
        { id: "final", kind: "output", config: { input: "{{nodes.agent_b.output}}" } }
      ],
      edges: [
        { id: "e1", source: "input", target: "reply" },
        { id: "e2", source: "reply", target: "route" },
        { id: "e3", source: "route", target: "agent_a", kind: "branch", condition: { equals: "a" } },
        { id: "e4", source: "route", target: "agent_b", kind: "branch", condition: { equals: "b" } },
        { id: "e5", source: "agent_a", target: "final" },
        { id: "e6", source: "agent_b", target: "final" }
      ]
    };
    const run = await new AgentWorkflowRunner({
      runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) })
    }).run(workflow, { input: "T-4" });
    expect(run.status).toBe("waiting");
    const store = new FileWorkflowRunStore(storePath);
    const id = (await store.save({ workflow, input: { input: "T-4" }, run })).id;

    // Precheck must not demand unloaded branch-a before the decision resolves.
    const savedBefore = await store.get(id);
    expect(savedBefore).toBeDefined();
    expect(unavailableAgents(savedBefore!, [{ id: "branch-b", name: "Branch B", instructions: "Handle B.", model: "echo", tools: [] }])).toEqual([]);

    const resumed = await cli([
      "workflow",
      "resume",
      id,
      "--resume-key",
      "branch-choice",
      "--value-json",
      '{"branch":"b"}',
      "--spec",
      branchBSpecPath,
      "--run-store",
      storePath
    ]);
    expect(resumed.code, stderr || resumed.out.join("\n")).toBe(0);
    const savedAfter = await store.get(id);
    expect(savedAfter?.status).toBe("succeeded");
    expect(savedAfter?.run.steps.some((step) => step.nodeId === "agent_b" && step.status === "succeeded")).toBe(true);
    expect(savedAfter?.run.steps.some((step) => step.nodeId === "agent_a")).toBe(false);
  });

  it("honors child checkpoints for nested workflow steps instead of demanding already-completed child agents", async () => {
    const storePath = path.join(dir, "runs.json");
    const childWorkflow: AgentWorkflow = {
      id: "nested-child",
      name: "Nested child",
      entryNodeIds: ["c_input"],
      outputNodeId: "c_out",
      nodes: [
        { id: "c_input", kind: "input" },
        { id: "c_done", kind: "agent", config: { agentId: "already-finished-agent", prompt: "{{input}}" } },
        { id: "c_wait", kind: "wait", config: { resumeKey: "child-reply" } },
        { id: "c_next", kind: "agent", config: { agentId: "remaining-child-agent", prompt: "{{nodes.c_wait.value}}" } },
        { id: "c_out", kind: "output", config: { input: "{{nodes.c_next.output}}" } }
      ],
      edges: [
        { id: "ce1", source: "c_input", target: "c_done" },
        { id: "ce2", source: "c_done", target: "c_wait" },
        { id: "ce3", source: "c_wait", target: "c_next" },
        { id: "ce4", source: "c_next", target: "c_out" }
      ]
    };
    const parentWorkflow: AgentWorkflow = {
      id: "nested-parent",
      name: "Nested parent",
      entryNodeIds: ["p_input"],
      outputNodeId: "p_out",
      nodes: [
        { id: "p_input", kind: "input" },
        { id: "sub", kind: "workflow", config: { workflow: childWorkflow as unknown as JsonObject } },
        { id: "p_out", kind: "output", config: { input: "{{nodes.sub.output}}" } }
      ],
      edges: [
        { id: "pe1", source: "p_input", target: "sub" },
        { id: "pe2", source: "sub", target: "p_out" }
      ]
    };
    const run = await new AgentWorkflowRunner({
      runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) }),
      agents: [{ id: "already-finished-agent", name: "Done", instructions: "First step.", model: "echo", tools: [] }]
    }).run(parentWorkflow, { input: "T-5" });
    expect(run.status, JSON.stringify(run.output)).toBe("waiting");
    const store = new FileWorkflowRunStore(storePath);
    const id = (await store.save({ workflow: parentWorkflow, input: { input: "T-5" }, run })).id;
    const saved = await store.get(id);
    expect(saved).toBeDefined();
    expect(unavailableAgents(saved!, [{ id: "remaining-child-agent", name: "Next", instructions: "Second step.", model: "echo", tools: [] }])).toEqual([]);
    expect(unavailableAgents(saved!, [])).toEqual(["remaining-child-agent"]);
  });
});
