// @vitest-environment jsdom
// Every control in caller-controls.ts, for a viewer (may = []) and for Ada, an editor the list refuses deleting conversations
// and runs, reading code and deploying: a control whose action the list refuses is off (disabled, or aria-disabled for a menu
// item) with the one reason "Your role can't …" from caller-may.ts as its title; one it allows is on. Real components on a
// connection whose server answers from a fake fetch. Deterministic component interactions; not browser evidence.
import { STUDIO_CALLER_ABILITIES, type StudioCaller, type StudioCallerAbility, type StudioGraphDocument, type StudioGraphNode, type StudioInfo, type StudioThread } from "@omega/studio-protocol/client";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AddToQueue } from "../annotation-queues/AddToQueue.js";
import { QueueReviewer } from "../annotation-queues/QueueReviewer.js";
import { ReviewSheet } from "../annotation-queues/ReviewSheet.js";
import { DeployAction } from "../app/DeployAction.js";
import { DeployMenu } from "../app/DeployMenu.js";
import { ProjectsLinks } from "../projects/ProjectsLink.js";
import { useWorkspaceActions } from "../app/workspace-actions.js";
import { Composer as ChatComposer } from "../chat/Composer.js";
import { Transcript } from "../chat/Transcript.js";
import { AddToDataset } from "../datasets/AddToDataset.js";
import { DatasetView } from "../datasets/DatasetView.js";
import { useNodeEditors } from "../editor/node-editors.js";
import { EvaluatorsSheet } from "../evaluators/EvaluatorsSheet.js";
import { FailureCard } from "../failure/FailureCard.js";
import { NodeForkActions, StepForkActions } from "../fork/ForkActions.js";
import { AgentCard } from "../home/AgentCard.js";
import { Composer as RunComposer } from "../input/Composer.js";
import { StepMenu } from "../inspector/StepMenu.js";
import { ModelPicker } from "../presets/ModelPicker.js";
import { NodeActionsScope, NodeCardActions } from "../presets/NodeActions.js";
import { NodeGear } from "../presets/NodeGear.js";
import { NodeSettings } from "../presets/NodeSettings.js";
import type { PresetControls } from "../presets/usePresets.js";
import { PresetSheet } from "../presets/PresetSheet.js";
import { ProjectsScreen } from "../projects/ProjectsScreen.js";
import { DEFAULT_RUN_OPTIONS } from "../run-options/run-options.js";
import { runFromView } from "../run/run-model.js";
import { RunsSheet } from "../runs/RunsSheet.js";
import { SchedulesPanel } from "../schedules/SchedulesPanel.js";
import { TurnMenu } from "../story/TurnMenu.js";
import { DeleteThread } from "../threads/DeleteThread.js";
import { ThreadRow } from "../threads/ThreadRow.js";
import { ThreadsRail } from "../threads/ThreadsRail.js";
import { railThreads } from "../threads/shown-thread.js";
import { COMPOSER_REFUSED_WORDS } from "../input/composer-refusal.js";
import { CALLER_CONTROLS } from "./caller-controls.js";
import { CALLER_REFUSED_REASON, OPERATOR_ONLY_ABILITIES } from "./caller-may.js";
import { CallerPopover } from "./CallerPopover.js";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";
import { forgetRefusals } from "./refusals-seen.js";

const info = (caller: StudioCaller): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 },
  capabilities: ["runs", "threads", "presets", "prices", "deploy", "fork", "source-edit"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }, caller
});
const thread: StudioThread = {
  id: "thread_1", name: "Refund for order A-1001", entryId: "support", metadata: {}, status: "idle", runs: [], runCount: 1,
  lastRunId: "run_1", lastRunStatus: "succeeded", createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z"
};
const run = {
  id: "run_finished_aaaa1111", workflowId: "wf-support", traceId: "trace-1", status: "succeeded", createdAt: "2026-11-01T10:00:00.000Z",
  updatedAt: "2026-11-01T10:00:02.000Z", lastCheckpointId: null, threadId: "thread_1", entryId: "support", project: null
};
const PLAN = {
  kind: "replay", runId: "run_failed", checkpointId: "before-draft", step: 1, editedNodeIds: [], inheritedNodeIds: ["input"],
  reroute: { removedEdgeIds: [], addedEdgeIds: [] }, frontier: ["draft"], wasFrontier: ["draft"], willRun: ["draft"], nowUnreachable: [],
  inheritedDecisions: [], droppedDecisions: [], drift: { status: "ok", reason: null, nodeIds: [], acknowledged: false },
  notRewound: ["outside services", "model sampling"]
};
const node = (id: string, kind: StudioGraphNode["kind"]): StudioGraphNode => ({
  id, localId: id, parentId: null, depth: 0, kind, label: id, description: null, config: null, fingerprint: id, subgraph: null
});
const graph = { nodes: [node("input", "input"), node("draft", "agent")], edges: [] } as unknown as StudioGraphDocument;
// A finished run whose draft gave an output: a node's and a step's fork entries offer Edit and Replay from here for it.
const forkAt = (second: number) => new Date(Date.parse("2026-11-01T10:00:00.000Z") + second * 1000).toISOString();
const forkCheckpoint = (id: string, superstep: number, next: readonly string[]) => ({
  id, phase: "after_superstep", superstep, createdAt: forkAt(superstep + 0.6), completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [...next], state: {}
});
const forkRun = runFromView({
  id: "run_forked", status: "succeeded", threadId: null, checkpoints: [forkCheckpoint("f0", 0, ["draft"]), forkCheckpoint("f1", 1, [])],
  steps: [
    { nodeId: "input", kind: "input", status: "succeeded", superstep: 0, startedAt: forkAt(0), endedAt: forkAt(0.5), input: { message: "Where is my order?" } },
    { nodeId: "draft", kind: "agent", status: "succeeded", superstep: 1, startedAt: forkAt(1), endedAt: forkAt(1.5), input: null, output: "It arrives Thursday." }
  ]
} as never);
const project = { protocol: "studio-project/1", id: "proj_1", name: "billing", description: null, createdAt: "2026-11-01T10:00:00.000Z", actor: "ada", runCount: 0, lastRunAt: null };
const queue = { protocol: "studio-annotation-queue/1", id: "q_1", name: "Refunds", description: null, instructions: null, feedbackKeys: null, createdAt: "2026-11-01T10:00:00.000Z", actor: "ada", counts: { pending: 1, done: 0 } };
const evaluator = { name: "answer-check", version: 1, createdAt: "2026-11-01T10:00:00.000Z", judge: { kind: "workflow.status", params: { status: "succeeded" } } };
const testRow = { id: "row_1", input: { question: "Where is my order?" }, output: null, source: { runId: "run_1", nodeId: "draft", superstep: 1, entryId: "support" }, createdAt: "2026-11-01T10:00:00.000Z" };
// One saved assistant (not the default, two versions: v1 offers Use v1) for an entry with one changeable agent whose node declares
// a field: its sheet's actions, Settings for the node, the node's gear and the model picker all show for it.
const presetVersion = (version: number) => ({ version, config: {}, createdAt: "2026-11-01T10:00:00.000Z", note: null, name: "Terse", description: null, entryId: "support" });
const preset = {
  id: "preset_1", entryId: "support", name: "Terse", description: null, incarnation: "preset_1-i", activeVersion: 2, latestVersion: 2, default: false,
  createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z", versions: [presetVersion(1), presetVersion(2)]
};
const presetOptions = {
  agents: [{ nodeId: "draft", agentId: "writer", model: "m1", instructions: "Answer.", tools: [], inline: false }], contextSchema: null, problems: [],
  nodes: [{ nodeId: "draft", schema: { type: "object", properties: { tone: { type: "string", title: "Tone" } } } }]
};
const cron = {
  id: "cron_1", schedule: "*/5 * * * *", timezone: "UTC", entry: "support", threadId: null, paused: false, nextRunAt: null, lastRunAt: null, lastRunId: null,
  lastSkippedAt: null, createdAt: "2026-11-01T10:00:00.000Z", createdBy: "sha256:0123456789ab"
};
const model = (id: string) => ({ id, provider: "local", displayName: id, available: true });
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

// The server, for every read the controls make; anything else is not in this fixture.
async function server(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const method = (init?.method ?? "GET").toUpperCase();
  if (url.pathname === "/studio/v1/threads/count") return json({ count: 1 });
  if (method === "GET" && url.pathname === "/studio/v1/threads") return json({ threads: [thread], total: 1, nextOffset: null });
  if (method === "GET" && url.pathname === "/studio/v1/runs") return json({ runs: [run], total: 1, nextOffset: null });
  if (method === "GET" && url.pathname === "/studio/v1/crons") return json({ crons: [cron], limit: 50 });
  if (method === "GET" && url.pathname === "/studio/v1/projects") return json({ protocol: "studio-project/1", items: [project], nextCursor: null });
  if (method === "GET" && url.pathname === "/studio/v1/annotation-queues") return json({ protocol: "studio-annotation-queue/1", items: [queue], nextCursor: null });
  if (method === "GET" && url.pathname === "/studio/v1/entries/support/presets") {
    return json({ protocol: "studio-presets/1", entryId: "support", presets: [preset], defaultPresetId: null, options: presetOptions });
  }
  // The model picker's list, and the conversation it keeps a model for (it keeps one already: Stop keeping shows).
  if (method === "GET" && url.pathname === "/studio/v1/models") return json({ models: [model("local:a"), model("local:b")] });
  if (method === "GET" && url.pathname === "/studio/v1/threads/thread_keep") return json({ ...thread, id: "thread_keep", model: "local:a" });
  if (url.pathname === "/studio/v1/runs/run_failed/fork" && url.searchParams.get("dryRun") === "1") return json({ plan: PLAN });
  // The Evaluators sheet (one saved evaluator) and the Tests sheet's one test set (one kept test).
  if (method === "GET" && url.pathname === "/studio/v1/entries/support") {
    return json({ id: "support", label: "Support", kind: "graph", source: { module: "./support.ts", export: "default" }, status: "ready", loadError: null, runnable: true, default: true, fingerprint: "sha256:fixture" });
  }
  if (method === "GET" && url.pathname === "/studio/v1/evaluators") return json({ evaluators: [evaluator], total: 1 });
  if (method === "GET" && url.pathname.startsWith("/studio/v1/evaluators/answer-check")) return json(evaluator);
  if (method === "GET" && url.pathname === "/studio/v1/experiments") return json({ protocol: "studio-experiments/1", experiments: [] });
  if (method === "GET" && url.pathname === "/studio/v1/datasets/lanes") return json({ protocol: "studio-datasets/1", name: "lanes", location: null, rows: [testRow] });
  if (method === "GET" && url.pathname === "/studio/v1/datasets") return json({ protocol: "studio-datasets/1", location: null, datasets: [] });
  return json({ error: { code: "not_found", message: "Not in this fixture" } }, 404);
}

// The sheets' focus trap is left out: each sheet here would pull focus into itself and close the menus held open beside it.
vi.mock("../app/useModalFocus.js", async (original) => ({ ...(await original<typeof import("../app/useModalFocus.js")>()), useModalFocus: () => undefined }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(server));
  window.localStorage.setItem("omega-studio-threads-rail", "open");
});
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; forgetRefusals(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const noop = () => undefined;
function StepCode(): ReactElement {
  const editors = useNodeEditors({
    entryId: "support", graph, run: undefined, load: undefined, capabilities: ["source-edit", "presets"], presets: { catalog: undefined } as unknown as PresetControls,
    readOnly: false, openNode: noop, openRun: noop, close: noop
  });
  return <StepMenu items={editors.menu("draft")} />;
}
function AnswerMenu(): ReactElement {
  const workspace = useWorkspaceActions({
    entryId: "support", agent: "Support", graph, readOnly: false, canOpenRecord: false, openDrawer: noop, runAgain: noop, canListConversations: false,
    newConversation: async () => undefined, runOptions: DEFAULT_RUN_OPTIONS, setRunOptions: noop, stateless: false, setStateless: noop
  });
  return <TurnMenu answer="Refunded." link="" level="answers" setLevel={noop} runId="run_1" actions={workspace.actions} onlyActions />;
}

async function show(caller: StudioCaller): Promise<HTMLElement> {
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  vi.spyOn(connection.api, "info").mockResolvedValue(info(caller));
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}>
    {/* The header's Deploy and Stop or resume, the Deploy menu inside an agent, and the ☰ menu whose Deployment items stand in for them on a phone. */}
    <header data-testid="header"><DeployAction /><DeployMenu /><ProjectsLinks /></header>
    <CallerPopover caller={caller} capabilities={[]} close={noop} signOut={noop} />
    <ChatComposer title="Support" answering={false} sending={false} problem={undefined} onSend={async () => true} onStop={noop} />
    <Transcript messages={[{ role: "user", turn: "turn_1", text: "Refund order A-1001" } as never, { role: "agent", turn: "turn_1", runId: "run_1", status: "succeeded", text: "Refunded.", error: null, toolCalls: [] }]}
      navigation={[{ choices: [], index: 0 }, { choices: [], index: 0 }]}title="Support" loading={false} showTools={false} actions onChoose={noop} onEdit={noop} onRetry={noop} />
    <RunComposer entryId="support" agent="Support" schema={null} lastInput={undefined} phase={{ kind: "idle" }} onSend={noop} onCancel={noop} onContinue={noop}
      busy={false} problem={undefined} onRunMany={noop} />
    <AgentCard entry={{ id: "support", label: "Support", kind: "graph" } as never} shape={{ kind: "text" }} purpose={undefined}
      examples={["Where is my order?"]} last={undefined} now={Date.parse("2026-11-02T10:00:00.000Z")} sending={false} onAsk={noop} onOpen={noop} />
    <ThreadsRail entryId="support" currentThreadId={undefined} currentRunId={undefined} refresh="" stateless={false} navigate={noop} onChange={noop} />
    <ul><ThreadRow shown={railThreads([thread], new Set(), "")[0]!} current={false} currentRunId={undefined} showEntry={false} openThread={noop} openRun={noop}
      rename={noop} askDelete={noop} copy={noop} saveMetadata={async () => undefined} /></ul>
    <DeleteThread thread={thread} problem={undefined} executing={false} keepsRuns={false} harnessSession={false} confirm={noop} keep={noop} />
    <RunsSheet close={noop} />
    <NodeActionsScope value={{ hasSettings: () => false, code: noop }}><NodeCardActions node={node("draft", "agent")} selected /></NodeActionsScope>
    <NodeForkActions run={forkRun} graph={graph} readOnly={false} openFork={noop} nodeId="draft" />
    <StepForkActions run={forkRun} graph={graph} readOnly={false} openFork={noop} index={1} />
    <StepCode />
    <AnswerMenu />
    <FailureCard runId="run_failed" agent="Support" title={(id) => id} canRetry primary={false} onRetried={noop}
      view={{ entryId: "support", status: "failed", steps: [], checkpoints: [{ id: "before-draft", phase: "after_superstep", nextNodeIds: ["draft"], completedNodeIds: ["input"] }] } as never}
      failed={{ nodeId: "draft", nodeKind: "agent", error: "The model refused the request.", attempts: 1, declared: 1, step: 1, input: undefined, durationMs: 100 }} />
    <PresetSheet entryId="support" close={noop} />
    <NodeSettings entryId="support" nodeId="draft" graph={graph} run={undefined} where={undefined} close={noop} openRun={noop} />
    <NodeGear entryId="support" nodeId="draft" />
    <ModelPicker entryId="support" threadId="thread_keep" />
    <SchedulesPanel close={noop} />
    <ProjectsScreen navigate={noop} />
    <ReviewSheet close={noop} />
    <AddToQueue runIds={[run.id]} />
    <QueueReviewer queue={queue as never} onBack={noop} />
    <EvaluatorsSheet entryId="support" close={noop} />
    <DatasetView entryId="support" graph={graph} name="lanes" experimentId={undefined} chooseExperiment={noop} openRun={noop} />
    <AddToDataset entryId="support" runId="run_1" nodeId="draft" superstep={1} />
  </ConnectionProvider>));
  // The saved assistant is chosen in the sheet, as a person picks it: its actions show, and Settings and the gear save its next version.
  await vi.waitFor(() => expect(host!.querySelector('[data-testid="preset-row"][data-preset-id="preset_1"]')).not.toBeNull());
  await act(async () => { host!.querySelector<HTMLButtonElement>('[data-testid="preset-row"][data-preset-id="preset_1"]')!.click(); });
  // A row only shows its assistant; Use for next run picks it (it is off the page once an earlier caller's pick is kept).
  await vi.waitFor(() => expect(host!.querySelector('[data-testid="preset-edit"]')).not.toBeNull());
  const use = host.querySelector<HTMLButtonElement>('[data-testid="preset-use"]');
  if (use !== null) await act(async () => { use.click(); });
  for (const control of ["preset-edit", "preset-activate", "preset-duplicate", "gear-save"]) await vi.waitFor(() => expect(host!.querySelector(`[data-testid="${control}"]`), control).not.toBeNull());
  // Settings' Save shows once something changed (a caller refused it finds it there, off): one who may edit changes the instructions.
  const instructions = host.querySelector<HTMLTextAreaElement>('[data-testid="settings-instructions"]')!;
  if (!instructions.readOnly) await act(async () => { type(instructions, "Answer in one line."); });
  // A model other than the kept one is chosen for the next run: Keep for this conversation shows beside Stop keeping.
  await vi.waitFor(() => expect(host!.querySelector('[data-testid="stop-keeping-model"]')).not.toBeNull());
  await act(async () => { type(host!.querySelector<HTMLSelectElement>('[data-testid="model-picker"]')!, "local:b"); });
  // The conversation row's Metadata panel opens first (its menu item closes the menu), so its Edit shows beside the menus below.
  const rowMenus = host.querySelectorAll<HTMLButtonElement>('[data-testid="thread-menu"]');
  await act(async () => { rowMenus[rowMenus.length - 1]!.click(); });
  await act(async () => { host!.querySelector<HTMLButtonElement>('[data-testid="thread-metadata-open"]')!.click(); });
  // The menus that hold a control open as a person opens them.
  await vi.waitFor(() => expect(host!.querySelector('[data-testid="run-actions"]')).not.toBeNull());
  for (const menu of ["thread-menu", "rail-menu", "run-actions", "step-menu", "turn-menu"]) {
    const button = host.querySelector<HTMLButtonElement>(`[data-testid="${menu}"]`);
    expect(button, menu).not.toBeNull();
    await act(async () => { button!.click(); });
  }
  await vi.waitFor(() => expect(host!.querySelector('[data-testid="retry-step"]')).not.toBeNull());
  await vi.waitFor(() => expect(host!.querySelector('[data-testid="preset-new"]')).not.toBeNull());
  await vi.waitFor(() => expect(host!.querySelector('[data-testid="schedule-new"]')).not.toBeNull());
  await vi.waitFor(() => expect(host!.querySelector('[data-testid="schedule-edit"]')).not.toBeNull());
  for (const control of ["project-rename", "queue-delete", "aq-add", "reviewer-claim", "thread-metadata-edit", "evaluator-next", "evaluator-delete", "dataset-row-edit", "experiment-start"]) await vi.waitFor(() => expect(host!.querySelector(`[data-testid="${control}"]`), control).not.toBeNull());
  // Last, the header's ☰ menu, as a phone opens it, and the Deploy menu, as a wide screen inside an agent opens it: their Deployment
  // items are drawn only while each is open.
  await act(async () => { host!.querySelector<HTMLButtonElement>('[data-testid="header-menu"]')!.click(); });
  await act(async () => { host!.querySelector<HTMLButtonElement>('[data-testid="header-deploy-menu"]')!.click(); });
  return host;
}

/** A person's change to a field: its value set as the browser sets it, then the event React listens for. */
function type(field: HTMLTextAreaElement | HTMLSelectElement, value: string): void {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field) as object, "value")!.set!.call(field, value);
  field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
}

/** The control is off with the reason (disabled, or aria-disabled for a menu item), or on with no reason. */
function state(control: HTMLElement): { off: boolean; title: string | null } {
  const off = (control as HTMLButtonElement).disabled === true || control.getAttribute("aria-disabled") === "true";
  return { off, title: off ? control.getAttribute("title") : null };
}

/**
 * The words a person sees at the control: its own text and its group's (its parent, or the one around that), without what only
 * a screen reader reads. A control at the top of this test page has no group of its own: there, it and the element after it. A
 * reason said once for a list of controls (a test set's rows: above the tests) is the shown line each control is described by.
 */
function shownBeside(control: HTMLElement): string {
  const group = control.parentElement!;
  const described = (control.getAttribute("aria-describedby") ?? "").split(" ").map((id) => id === "" ? null : document.getElementById(id));
  // A map card's refused Code says why on the card's own line, after its row of chips (NodeActions.tsx): that line too.
  const after = group === host || group.parentElement === host ? null : group.parentElement!.nextElementSibling;
  const near = [...(group === host ? [control, control.nextElementSibling] : [group.parentElement === host ? group : group.parentElement!]), ...described,
    ...(after?.matches(".refused-note") === true ? [after] : [])];
  return near.map((element) => {
    if (element === null || element.matches(".sr-only, [hidden]")) return "";
    const copy = element.cloneNode(true) as HTMLElement;
    for (const unseen of copy.querySelectorAll(".sr-only, [hidden]")) unseen.remove();
    return copy.textContent ?? "";
  }).join(" ");
}

const viewer: StudioCaller = { name: "Vera Viewer", kind: "user", may: [] };
/** The ⋯ that opens a rail menu item, for the items of the rail's menus (only one of which is open at a time). */
const RAIL_MENU_OF: Readonly<Record<string, string>> = { "thread-delete": "thread-menu", "thread-rename": "thread-menu", "rail-prune": "rail-menu",
  // A Runs row's menu closes on the press that opens a rail menu (RunsSheet.tsx): its items are opened again the same way.
  "run-delete": "run-actions", "run-add-to-queue": "run-actions" };
const COMPOSER_CONTROLS = new Set(["chat-send", "run-submit", "ask-send", "example-chip"]);
/**
 * Controls in the table that this page does not draw, each walked for a viewer and an editor in its own sheet's tests: a turn's Share and
 * the share sheet (share/), a run's rating thumbs (evaluators/), the keyed store and memory drawers (memory/), Try this call (try-call/,
 * inspector/), and the Add to review queue items of a turn's menu and the run menu.
 */
const WALKED_ELSEWHERE = new Set(["turn-action-share", "share-create", "run-feedback-up", "run-feedback-down", "keyed-store-add", "keyed-store-save", "keyed-store-delete",
  "memory-add", "step-view-try-call", "turn-action-add-to-queue", "run-menu-add-to-queue"]);
const ada: StudioCaller = { name: "Ada", kind: "user", may: ["run", "assistants:create", "assistants:edit", "assistants:delete", "prices:write", "deployment:stop", "threads:create", "projects:create", "queues:add"] };

describe("every control whose action the caller's list refuses is off, with the one reason", () => {
  it("for a viewer and for Ada, each control in the table is off exactly when the list refuses its action, with that reason", async () => {
    // The table names every ability the page gates, and each has its one line in the same words.
    for (const ability of ["run", "threads:create", "threads:delete", "runs:delete", "source:read", "deployment:deploy", "threads:update", "assistants:create", "assistants:edit", "assistants:delete", "crons:create", "crons:update", "crons:delete", "runs:create",
      "projects:create", "projects:update", "projects:delete", "queues:create", "queues:delete", "queues:add", "queues:review",
      "evaluators:create", "evaluators:delete", "datasets:update", "datasets:delete", "experiments:create",
      "shares:create", "feedback:create", "store:write", "memory:write", "calls:try"] as const) {
      expect(CALLER_CONTROLS.some((row) => row.abilities.includes(ability)), ability).toBe(true);
    }
    // An ability only the server operator has is refused in the operator's words; every other in the role's.
    for (const ability of STUDIO_CALLER_ABILITIES) expect(CALLER_REFUSED_REASON[ability], ability).toMatch(OPERATOR_ONLY_ABILITIES.has(ability) ? /^Only the server operator can [a-z]/ : /^Your role can't [a-z]/);
    for (const caller of [viewer, ada]) {
      const page = await show(caller);
      const may = new Set<StudioCallerAbility>(caller.may);
      for (const row of CALLER_CONTROLS) {
        const refused = row.abilities.find((ability) => !may.has(ability));
        for (const testId of row.controls) {
          if (WALKED_ELSEWHERE.has(testId)) continue;
          // A composer's send (and a card's example chips) says its own line when the role may not run the agent (composer-refusal.ts).
          const reason = refused === undefined ? undefined : COMPOSER_CONTROLS.has(testId) && !may.has("run") ? COMPOSER_REFUSED_WORDS : CALLER_REFUSED_REASON[refused];
          const expected = reason === undefined ? { off: false, title: null } : { off: true, title: reason };
          // One rail menu is open at a time (threads/Menu.tsx): an item of one the next opened closed is opened again, as a person would.
          const opener = RAIL_MENU_OF[testId];
          if (opener !== undefined && page.querySelector(`[data-testid="${testId}"]`) === null) {
            await act(async () => { page.querySelector<HTMLButtonElement>(`[data-testid="${opener}"]`)!.click(); });
          }
          const found = [...page.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`)];
          expect(found.length, `${caller.name}: ${testId} is on the page`).toBeGreaterThan(0);
          for (const control of found) expect(state(control), `${caller.name}: ${row.action}: ${testId}`).toEqual(expected);
          // The reason is said in words too, not only in the title.
          if (reason !== undefined) expect(page.textContent, `${caller.name}: ${testId}`).toContain(reason);
          // And beside each control, as text a person sees: a title shows on no touch screen, and a screen-reader-only line to no one.
          if (reason !== undefined) for (const control of found) expect(shownBeside(control), `${caller.name}: ${testId} says why beside it`).toContain(reason);
        }
      }
      act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined;
    }
  });

  it("a caller who may stop but not deploy opens Stop and Resume alone from the header; one refused both finds it off", async () => {
    const page = await show(ada);
    const stop = page.querySelector<HTMLButtonElement>('[data-testid="header-stop"]')!;
    expect(stop.disabled).toBe(false);
    await act(async () => { stop.click(); });
    // The sheet is its own chunk (app/DeployPanel.tsx and StopSheet.tsx, loaded on first open): it shows once that load is in.
    await act(async () => { await Promise.all([import("../app/DeployPanel.js"), import("../app/StopSheet.js")]); });
    expect(page.querySelector('[role="dialog"]')?.textContent).toMatch(/^Stop or resume/);
    expect(page.querySelector('[data-testid="header-deploy"]')?.hasAttribute("disabled")).toBe(true);
    act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined;
    const viewerPage = await show(viewer);
    const off = viewerPage.querySelector<HTMLButtonElement>('[data-testid="header-stop"]')!;
    expect(off.disabled).toBe(true);
    expect(off.title).toBe(CALLER_REFUSED_REASON["deployment:stop"]);
  });
});
