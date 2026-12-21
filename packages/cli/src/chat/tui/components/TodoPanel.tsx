import { memo } from "react";
/**
 * TodoPanel (W2-04) — the plan checklist anchored under the prompt. THIN SHELL over the pure
 * todo-feed model: every glyph is backed by a task-tree execution receipt event (live fold) or a
 * persisted receipt (resume) — never by model claims. Replaces the retired DecompositionTreePanel:
 * the plan view now lives here, compact, where the operator's eyes already are.
 */
import { Box, Text } from "ink";
import type { WithTheme } from "../types.js";
import { todoHeadLabel, todoStepGlyph, type TodoModel, type TodoStepChange, type TodoStepState } from "../todo-feed.js";

function changeMarker(change: TodoStepChange | undefined): string {
  if (change === "added") return "+";
  if (change === "revised") return "~";
  return "";
}

function stepColor(theme: WithTheme["theme"], state: TodoStepState): string {
  switch (state) {
    case "done":
      return theme.success;
    case "failed":
      return theme.danger;
    case "running":
      return theme.accent;
    case "stale":
      return theme.warn;
    case "cancelled":
      return theme.muted;
    default:
      return theme.dim;
  }
}

export interface TodoPanelProps extends WithTheme {
  readonly model: TodoModel;
}

/** One wrapped line: `▾ plan 2/5 · ✓ scan repo · ⟳ patch parser · ○ run suite`. */
export const TodoPanel = memo(function TodoPanel({ theme, model }: TodoPanelProps) {
  if (model.steps.length === 0) {
    return null;
  }
  return (
    <Box paddingLeft={1}>
      <Text wrap="wrap">
        <Text color={theme.muted} bold>{todoHeadLabel(model)}</Text>
        {model.steps.map((step) => {
          const marker = changeMarker(step.change);
          return (
            <Text key={step.id}>
              <Text color={theme.dim}>{" · "}</Text>
              {marker.length > 0 ? <Text color={theme.highlight} bold>{`${marker} `}</Text> : null}
              <Text color={stepColor(theme, step.state)}>{`${todoStepGlyph(step.state)} ${step.title}`}</Text>
            </Text>
          );
        })}
        {/* Honest provenance: a resumed checklist was rebuilt from saved records, not this turn. */}
        {model.source === "resumed" ? <Text color={theme.dim}>{" · restored"}</Text> : null}
      </Text>
    </Box>
  );
});
