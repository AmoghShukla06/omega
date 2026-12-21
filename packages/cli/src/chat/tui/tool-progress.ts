import type { TuiToolCard } from "./types.js";
import { salientToolDetail, toolDisplayName } from "./tool-format.js";

export type ToolProgressCategory = "explore" | "edit" | "command" | "other";

const EXPLORATION_TOOL_OPERATION =
  /(?:^|[_.:-])(?:fetch|find|get|grep|inspect|list|lookup|navigate|open|query|read|recall|screenshot|search)(?:[_.:-]|$)/u;
const EDIT_TOOL_OPERATION =
  /(?:^|[_.:-])(?:file_write|write_file|create_file|file_edit|edit_file|str_replace|apply_patch|patch|file_delete|delete_file|write|edit)(?:[_.:-]|$)/u;
const COMMAND_TOOL_OPERATION =
  /(?:^|[_.:-])(?:terminal_exec|run_command|shell|bash|exec)(?:[_.:-]|$)/u;
const ACTION_TOOL_OPERATION =
  /(?:^|[_.:-])(?:add|apply|approve|cancel|click|commit|copy|create|delete|disable|dispatch|edit|enable|exec|forget|merge|move|patch|post|push|rebook|remember|remove|rename|reprovision|run|schedule|send|set|shell|spawn|start|stop|submit|tap|toggle|type|upload|write)(?:[_.:-]|$)/u;
const STATUS_TOOL =
  /(?:^|[_.:-])(?:society|workflow|organism|memory|tooling|framework|harness|component|realtime|safety|reality|process)_status$/u;

export function hasDiffPayload(text: string | undefined): boolean {
  if (text === undefined || text.length === 0) return false;
  return (
    text.startsWith("---") ||
    text.startsWith("diff ") ||
    text.includes("\n@@ ") ||
    text.includes("@@ -")
  );
}

export function classifyToolProgressCategory(
  tool: Pick<TuiToolCard, "name" | "state" | "output" | "raw">,
): ToolProgressCategory {
  if (tool.state !== "ok") return "other";
  const normalizedName = tool.name.trim().toLowerCase();
  if (STATUS_TOOL.test(normalizedName)) return "other";
  if (
    EDIT_TOOL_OPERATION.test(normalizedName) ||
    (hasDiffPayload(tool.output ?? tool.raw) && !COMMAND_TOOL_OPERATION.test(normalizedName))
  ) {
    return "edit";
  }
  if (COMMAND_TOOL_OPERATION.test(normalizedName)) {
    return "command";
  }
  if (
    !hasDiffPayload(tool.output) &&
    !ACTION_TOOL_OPERATION.test(normalizedName) &&
    EXPLORATION_TOOL_OPERATION.test(normalizedName)
  ) {
    return "explore";
  }
  return "other";
}

function pluralizeLabel(label: string, count: number): string {
  if (count === 1) return label;
  return /(?:ch|sh|s|x|z)$/u.test(label) ? `${label}es` : `${label}s`;
}

export function summarizeExploreToolRun(tools: readonly { readonly name: string }[]): string {
  const counts = new Map<string, number>();
  for (const tool of tools) {
    const label = toolDisplayName(tool.name).toLowerCase();
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const parts = [...counts.entries()]
    .sort((left, right) => right[1] - left[1])
    .map(([label, count]) => `${count} ${pluralizeLabel(label, count)}`);
  return parts.length > 2
    ? `${parts.slice(0, 2).join(" · ")} · +${parts.length - 2} more`
    : parts.join(" · ");
}

function parseDiffAddedRemoved(text: string | undefined): {
  readonly added: number;
  readonly removed: number;
} {
  if (!text) return { added: 0, removed: 0 };
  let added = 0;
  let removed = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added += 1;
    else if (line.startsWith("-")) removed += 1;
  }
  return { added, removed };
}

export interface ProgressGroupSummary {
  readonly category: ToolProgressCategory;
  readonly title: string;
  readonly summary: string;
  readonly totalMs: number;
  readonly added: number;
  readonly removed: number;
  readonly fileCount: number;
}

export function summarizeToolProgressGroup(tools: readonly TuiToolCard[]): ProgressGroupSummary {
  const totalMs = tools.reduce((sum, t) => sum + (t.elapsedMs ?? 0), 0);
  const category = tools.length > 0 ? classifyToolProgressCategory(tools[0]!) : "explore";

  if (category === "edit") {
    let added = 0;
    let removed = 0;
    const files = new Set<string>();
    for (const tool of tools) {
      if (tool.diffSummary !== undefined) {
        added += tool.diffSummary.totalAdded;
        removed += tool.diffSummary.totalRemoved;
        for (const f of tool.diffSummary.files) {
          files.add(f.path);
        }
      } else {
        const diffSrc = hasDiffPayload(tool.raw)
          ? tool.raw
          : hasDiffPayload(tool.output)
            ? tool.output
            : undefined;
        const delta = parseDiffAddedRemoved(diffSrc);
        added += delta.added;
        removed += delta.removed;
        const target = salientToolDetail(tool.detail, 120);
        if (target.length > 0) files.add(target);
      }
    }
    const fileCount = files.size > 0 ? files.size : tools.length;
    const deltaPart = added > 0 || removed > 0 ? ` (+${added} / -${removed})` : "";
    return {
      category,
      title: "Edited",
      summary: `${fileCount} file${fileCount === 1 ? "" : "s"}${deltaPart}`,
      totalMs,
      added,
      removed,
      fileCount,
    };
  }

  if (category === "command") {
    return {
      category,
      title: "Ran",
      summary: `${tools.length} command${tools.length === 1 ? "" : "s"}`,
      totalMs,
      added: 0,
      removed: 0,
      fileCount: 0,
    };
  }

  return {
    category: "explore",
    title: "Explored",
    summary: summarizeExploreToolRun(tools),
    totalMs,
    added: 0,
    removed: 0,
    fileCount: tools.length,
  };
}

export type GroupedProgressSegment =
  | {
      readonly kind: "group";
      readonly category: "explore" | "edit" | "command";
      readonly tools: readonly TuiToolCard[];
    }
  | { readonly kind: "single"; readonly tool: TuiToolCard };

export function coalesceProgressSegments(
  tools: readonly TuiToolCard[],
  minGroupSize = 2,
): readonly GroupedProgressSegment[] {
  const out: GroupedProgressSegment[] = [];
  let runCategory: "explore" | "edit" | "command" | undefined;
  let run: TuiToolCard[] = [];

  const flush = (): void => {
    if (run.length === 0) return;
    if (runCategory !== undefined && run.length >= minGroupSize) {
      out.push({ kind: "group", category: runCategory, tools: run });
    } else {
      for (const t of run) out.push({ kind: "single", tool: t });
    }
    runCategory = undefined;
    run = [];
  };

  for (const tool of tools) {
    const cat = classifyToolProgressCategory(tool);
    if (cat === "other") {
      flush();
      out.push({ kind: "single", tool });
      continue;
    }
    if (runCategory === cat) {
      run.push(tool);
    } else {
      flush();
      runCategory = cat;
      run = [tool];
    }
  }
  flush();
  return out;
}
