// What the fork takeover says and sends (UX spec §4.10, §5.2): one concern, pure. Whether a node's output can be
// edited at a step (only a node that finished in that step of an after-step checkpoint, and never a Wait's or an
// Approval's answer, said in the map's word for the kind); the patch the editor sends (only the changed fields, as JSON
// Pointers inside the node's output); the preview's plain lines, each built from the server's dry run; and a refusal in
// the page's words.

import type {
  StudioCheckpoint, StudioForkPatchOperation, StudioForkPlan, StudioGraphDocument, StudioGraphNode, StudioRunView
} from "@omega/studio-protocol/client";
import { kindWord } from "../graph/node-words.js";
import { diffJson, toJsonPatch, type Json } from "../state/json-patch.js";
import { deploymentStopView } from "../deployment/stop-state.js";
import { stopKindOf, stopRefusalText } from "../deployment/stop-words.js";

/** Whether a node's output can be edited at a step, and if not, where (the step's number in the strip) or why not. */
export type Editability =
  | { readonly kind: "ok"; readonly output: Json }
  | { readonly kind: "decision" }
  | { readonly kind: "elsewhere"; readonly step: number }
  | { readonly kind: "not-finished" }
  | { readonly kind: "not-after-step"; readonly step: number | undefined };

/** The kinds whose output is a person's answer: never edited, only asked again by a replay from before it. */
export const DECISION_KINDS: ReadonlySet<string> = new Set(["approval", "wait"]);

/**
 * Why a Wait or Approval step's answer has no Edit, naming its kind as the map does (graph/node-words.ts: "A Wait
 * step", "An Approval step"); "This step" when the kind is not known. `replay` is how the place it is said names the
 * replay that asks again: "here" beside a node's own Replay from here, "none" (no replay named) where there is none,
 * else "the step before it".
 */
export function answerNotEditable(kind: string | undefined, replay: "here" | "before" | "none" = "before"): string {
  const word = kind === undefined || kind === "" ? undefined : kindWord(kind);
  const subject = word === undefined ? "This step" : `${/^[AEIOU]/.test(word) ? "An" : "A"} ${word} step`;
  if (replay === "none") return `${subject}'s answer can't be edited.`;
  return `${subject}'s answer can't be edited. Replay from ${replay === "here" ? "here" : "the step before it"} to answer it again.`;
}

/** `steps` are the strip's checkpoints (finished ones left out); `index` is the selected one's. */
export function editability(
  view: Pick<StudioRunView, "steps">, steps: readonly StudioCheckpoint[], index: number,
  node: { readonly id: string; readonly kind: StudioGraphNode["kind"] | "unknown" } | undefined
): Editability {
  const checkpoint = steps[index];
  if (node !== undefined && DECISION_KINDS.has(node.kind)) return { kind: "decision" };
  if (checkpoint === undefined || checkpoint.phase !== "after_superstep") {
    const before = steps.slice(0, Math.max(0, index)).map((item, at) => ({ item, at })).reverse().find(({ item }) => item.phase === "after_superstep");
    return { kind: "not-after-step", step: before === undefined ? undefined : before.at + 1 };
  }
  const nodeId = node?.id ?? "";
  const nodes = checkpoint.state.nodes as Record<string, Json> | undefined;
  const finishedHere = view.steps.some((step) => step.nodeId === nodeId && step.status === "succeeded" && step.superstep === checkpoint.superstep);
  if (finishedHere && nodes !== undefined && Object.hasOwn(nodes, nodeId)) return { kind: "ok", output: nodes[nodeId]! };
  const finished = [...view.steps].reverse().find((step) => step.nodeId === nodeId && step.status === "succeeded");
  if (finished === undefined) return { kind: "not-finished" };
  const at = steps.findIndex((item) => item.phase === "after_superstep" && item.superstep === finished.superstep);
  return at < 0 ? { kind: "not-finished" } : { kind: "elsewhere", step: at + 1 };
}

/**
 * Whether a dry run runs nothing where the run ended: no step ran after its checkpoint, and none runs after the
 * edit or replay either. Such a fork is the run's end again (core refuses its finished checkpoint, checkpoint_not_replayable),
 * so the page refuses it too and points at the step before. An edit that sends the run on to a step is not this.
 */
export function runsNothingAtEnd(plan: Pick<StudioForkPlan, "frontier" | "wasFrontier" | "willRun">): boolean {
  return plan.wasFrontier.length === 0 && plan.frontier.length === 0 && plan.willRun.length === 0;
}

/**
 * Whether editing `nodeId` at the last strip step of a finished run can only run nothing: the graph is
 * loaded, the step is the last strip step (`after_superstep` with no `nextNodeIds`), the run's last checkpoint has
 * phase `finished`, `nodeId` is a node the graph declares (a Send instance id is not: the server copies its declaration's
 * edges onto it), no graph edge declares a loop, and no graph edge leaves `nodeId` (both ids share graph namespacing).
 */
export function endsWithNothingAfter(
  checkpoints: readonly StudioCheckpoint[],
  steps: readonly StudioCheckpoint[],
  index: number,
  nodeId: string,
  graph: Pick<StudioGraphDocument, "nodes" | "edges"> | null | undefined
): boolean {
  if (graph === undefined || graph === null || !graph.nodes.some((node) => node.id === nodeId)) return false;
  if (steps.length === 0 || index !== steps.length - 1) return false;
  const last = checkpoints.at(-1);
  if (last === undefined || last.phase !== "finished") return false;
  const step = steps[index];
  if (step === undefined || step.phase !== "after_superstep" || step.nextNodeIds.length !== 0) return false;
  return !graph.edges.some((edge) => edge.loop != null || edge.source === nodeId);
}

/** The step before a strip step, as a place to fork from: a node whose output was made in it, else a replay from it. */
export interface StepBefore {
  /** The step's number in the strip (1 is the first). */
  readonly step: number;
  /** A node that finished in that step and can be edited there; undefined for a replay from that step. */
  readonly nodeId?: string;
}

/**
 * Where to go from a fork that runs nothing at the run's end: the strip step before `index`, editing the first node that
 * finished in it (not a Wait's or an Approval's answer), else replaying from it. Undefined at the first step.
 */
export function stepBefore(
  view: Pick<StudioRunView, "steps">, steps: readonly StudioCheckpoint[], index: number, mode: "fork" | "replay",
  kindOf: (nodeId: string) => StudioGraphNode["kind"] | "unknown"
): StepBefore | undefined {
  if (index < 1 || steps[index - 1] === undefined) return undefined;
  if (mode === "replay") return { step: index };
  const superstep = steps[index - 1]!.superstep;
  const made = view.steps.filter((step) => step.status === "succeeded" && step.superstep === superstep).map((step) => step.nodeId);
  const nodeId = [...new Set(made)].find((id) => editability(view, steps, index - 1, { id, kind: kindOf(id) }).kind === "ok");
  return nodeId === undefined ? { step: index } : { step: index, nodeId };
}

/** A step before's link, as both refusals say it: "Edit Support at step 2", else "Replay from step 2". */
export function stepBeforeWords(before: StepBefore, nameOf: (id: string) => string): string {
  return before.nodeId === undefined ? `Replay from step ${before.step}` : `Edit ${nameOf(before.nodeId)} at step ${before.step}`;
}

/** The operations that turn `before` into `after`: only the changed fields (the whole output when its root changed). */
export function editPatch(nodeId: string, before: Json, after: Json): StudioForkPatchOperation[] {
  return toJsonPatch(diffJson(before, after)).map((op) => op.op === "remove"
    ? { nodeId, op: "remove", path: op.path }
    : { nodeId, op: op.op, path: op.path, value: op.value as Exclude<StudioForkPatchOperation["value"], undefined> });
}

/** Parses the editor's text: the JSON value, or why it is not JSON. */
export function parseEdited(text: string): { readonly value: Json } | { readonly problem: string } {
  try { return { value: JSON.parse(text) as Json }; } catch (error) {
    return { problem: `That isn't JSON yet: ${error instanceof Error ? error.message : String(error)}` };
  }
}

export interface PreviewLine {
  readonly id: string;
  /** Pieces of the line; `code` pieces are node names. */
  readonly pieces: ReadonlyArray<{ readonly text: string; readonly code?: boolean; readonly strong?: boolean }>;
  readonly tone?: "warn";
}

/** A node's name in the plan's lines: its label on the map when the graph is known (calm rule 9), else its id. */
export type NodeNamer = (id: string) => string;

/** The preview's lines, one sentence each, from the server's dry run (nothing is created yet). */
export function previewLines(plan: StudioForkPlan, nameOf: NodeNamer = (id) => id): PreviewLine[] {
  const names = (ids: readonly string[]): PreviewLine["pieces"] =>
    ids.flatMap((id, at) => [...(at === 0 ? [] : [{ text: ", " }]), { text: nameOf(id), code: true }]);
  const lines: PreviewLine[] = [];
  const same = plan.frontier.length === plan.wasFrontier.length && plan.frontier.every((id) => plan.wasFrontier.includes(id));
  if (plan.frontier.length === 0) lines.push({ id: "next", pieces: [{ text: "Nothing runs next: the turn ends at this step." }] });
  // The same next steps as the turn had: say so plainly, not "(unchanged)", which reads as "your edit is not used".
  else if (same) lines.push({ id: "next", pieces: [{ text: plan.frontier.length === 1 ? "Next step is still " : "Next steps are still " }, ...names(plan.frontier)] });
  else {
    lines.push({ id: "next", pieces: [{ text: "Next: " }, ...names(plan.frontier).map((piece) => ({ ...piece, strong: piece.code === true })),
      { text: " (was " }, ...(plan.wasFrontier.length === 0 ? [{ text: "nothing" }] : names(plan.wasFrontier)), { text: ")" }] });
  }
  if (plan.inheritedNodeIds.length > 0) lines.push({ id: "reused", pieces: [{ text: "Reused from this turn: " }, ...names(plan.inheritedNodeIds)] });
  // A rerun with other settings: which steps run again with them, as the server's dry run says (never the page's guess).
  if (plan.settings !== undefined) {
    const setting = plan.settings.preset === null ? "the settings as written" : `setting ${plan.settings.preset.name} v${plan.settings.preset.version}`;
    lines.push(plan.settings.changedNodeIds.length === 0
      ? { id: "settings", pieces: [{ text: `Runs with ${setting}; it changes no step that runs again.` }] }
      : { id: "settings", pieces: [{ text: "Runs again with new settings: " }, ...names(plan.settings.changedNodeIds), { text: ` (${setting})` }] });
  }
  const kept = plan.inheritedDecisions.flatMap((item) => item.nodeId === null ? [] : [item.nodeId]);
  if (kept.length > 0) lines.push({ id: "kept", pieces: [{ text: "Decisions kept: " }, ...names([...new Set(kept)])] });
  const asked = plan.droppedDecisions.flatMap((item) => item.nodeId === null ? [] : [item.nodeId]);
  if (asked.length > 0) {
    lines.push({ id: "asked", pieces: [{ text: "Asked again: " }, ...names([...new Set(asked)]), { text: " (decided after this step)" }] });
  }
  if (plan.nowUnreachable.length > 0) lines.push({ id: "skipped", pieces: [{ text: "No longer runs: " }, ...names(plan.nowUnreachable)] });
  // `willRun` is every node the frontier can still reach, both sides of a branch included: only the frontier is sure to
  // run next ("Next:" above); the rest can run, depending on what each step returns.
  const after = plan.willRun.filter((id) => !plan.frontier.includes(id));
  if (after.length > 0) lines.push({ id: "can-run", pieces: [{ text: "Can run after that: " }, ...names(after)] });
  if (plan.breakpoints !== undefined) {
    if ((plan.breakpoints.before?.length ?? 0) > 0) {
      lines.push({ id: "pause-before", pieces: [{ text: "Pauses before: " }, ...names(plan.breakpoints.before!)] });
    }
    if ((plan.breakpoints.after?.length ?? 0) > 0) {
      lines.push({ id: "pause-after", pieces: [{ text: "Pauses after: " }, ...names(plan.breakpoints.after!)] });
    }
  }
  if (plan.willRun.length > 0 || plan.frontier.length > 0) {
    lines.push({ id: "calls", pieces: [{ text: "Steps that run make their model and tool calls again." }] });
  }
  if (plan.drift.status === "warn") {
    lines.push({ id: "drift", tone: "warn", pieces: [...names(plan.drift.nodeIds), { text: " changed since this turn" }] });
  }
  lines.push({ id: "not-rewound", pieces: [{ text: "Not rewound: sandbox files, outside services, memory. Model output may differ." }] });
  return lines;
}

/** What to do after a Can't fork: a new run starts from the composer, on the code as it is. */
export const NEW_RUN_NEXT = "Start a new run from the composer instead.";

/**
 * The next step after a 409 checkpoint_not_forkable, from what the server allows: a removed node or any other changed
 * graph is refused at every step (studio fork-plan.ts refuses a fork under a changed graph), so the way on is a new run.
 * Undefined when the server's words name a step of their own ("… instead", "upgrade …").
 */
function cantForkNext(message: string): string | undefined {
  return /\b(instead|upgrade)\b/i.test(message) ? undefined : NEW_RUN_NEXT;
}

/**
 * A refusal the server gave, in the page's words (UX spec §5.2); `step` is a step to move to instead; `next` what to do after a
 * Can't fork. `nameOf` names a step as the map does (its card's label), where the caller has the map; without it, its id.
 */
export function refusalWords(code: string, message: string, details: Readonly<Record<string, unknown>> | undefined, nameOf?: (id: string) => string): {
  readonly text: string; readonly step?: number; readonly nodeId?: string; readonly next?: string;
} {
  const nodeId = typeof details?.nodeId === "string" ? details.nodeId : undefined;
  const step = typeof details?.step === "number" ? details.step : undefined;
  switch (code) {
    case "patch_out_of_scope":
      return step === undefined || nodeId === undefined ? { text: message } : { text: `Edit ${nameOf === undefined ? `\`${nodeId}\`` : nameOf(nodeId)} at step ${step} instead`, step, nodeId };
    case "patch_forbidden_node_kind": return { text: answerNotEditable(typeof details?.kind === "string" ? details.kind : undefined) };
    case "patch_requires_after_step_checkpoint":
      return step === undefined ? { text: "You can edit outputs only at a finished step." }
        : { text: `You can edit outputs only at a finished step. Pick step ${step}.`, step };
    case "patch_invalid_pointer":
      return { text: nodeId === undefined || details?.reserved === true ? message : `That field isn't in \`${nodeId}\`'s output.` };
    case "checkpoint_not_forkable": {
      const next = cantForkNext(message);
      return { text: message.startsWith("Can't fork") ? message : `Can't fork: ${message}`, ...(next === undefined ? {} : { next }) };
    }
    case "fork_child_level": return { text: message, ...(step === undefined ? {} : { step }) };
    // A stopped deployment: nothing ran; the words say how to resume and who can (deployment/stop-words.ts).
    case "deployment_stopped": return { text: stopRefusalText(stopKindOf(message), deploymentStopView().served, deploymentStopView().serveOwn === true) };
    default: return { text: `Something went wrong: ${message}` };
  }
}
