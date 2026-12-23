/**
 * ProcessPanel (Phase U) — a scannable, dense view of everything currently running under the chat session:
 * background tasks, the active society, governed shell jobs, scheduled jobs, and connected MCP servers.
 * PURE consumer: its only inputs are a normalized `RunningProcess[]` (from `process-registry`) + the theme;
 * it imports NOTHING from the engine or the live runtime, so it is fully render-testable in isolation.
 *
 * Management (kill/cancel) is the integrator's job: `onCancel` is declared and a hint row surfaces it, but
 * this component never invokes it — the live controller wires the real interrupt to the selected row.
 */
import { Box, Text, useInput } from "ink";
import type { WithTheme } from "../types.js";
import { processStatusGlyph, summarizeProcesses, type ProcessStatus, type RunningProcess } from "../../process-registry.js";
import { formatHostResourceUsage, type HostResourceUsage } from "../../process-resource-usage.js";
import { parseMouseEvent } from "../mouse.js";

/** What a key means while the panel is on screen. */
export type ProcessPanelKeyAction =
  | { readonly kind: "move"; readonly delta: -1 | 1 }
  | { readonly kind: "close" }
  /** Follow the selected background lane without affecting the foreground turn. */
  | { readonly kind: "followSelected" }
  /** W2-05 — act on the SELECTED row only (scheduled → cancel, task → cancel, shell → kill its tree). */
  | { readonly kind: "cancelSelected" }
  | { readonly kind: "noop" };

interface ProcessPanelKey {
  readonly upArrow?: boolean;
  readonly downArrow?: boolean;
  readonly escape?: boolean;
  readonly return?: boolean;
  readonly ctrl?: boolean;
  readonly meta?: boolean;
}

/**
 * Pure key dispatch for the panel. `k`/`c` are DESTRUCTIVE here (cancel a task, SIGTERM→SIGKILL a shell
 * tree), and Ink reports Ctrl-C as `c` with `key.ctrl` — so a modified key never reaches them: Ctrl-C is
 * the universal "get me out" and closes the panel, Ctrl-K is nothing. The wheel moves the selection;
 * a click is consumed and ignored (it has no row oracle and must never fall through to a kill).
 */
export function processPanelKeyAction(input: string, key: ProcessPanelKey): ProcessPanelKeyAction {
  const mouse = parseMouseEvent(input);
  if (mouse !== undefined) {
    return mouse.kind === "wheel-up"
      ? { kind: "move", delta: -1 }
      : mouse.kind === "wheel-down" ? { kind: "move", delta: 1 } : { kind: "noop" };
  }
  if (key.escape === true || (key.ctrl === true && input === "c")) { return { kind: "close" }; }
  if (key.upArrow === true) { return { kind: "move", delta: -1 }; }
  if (key.downArrow === true) { return { kind: "move", delta: 1 }; }
  if (key.return === true) { return { kind: "followSelected" }; }
  if (key.ctrl !== true && key.meta !== true && (input === "k" || input === "c")) {
    return { kind: "cancelSelected" };
  }
  return { kind: "noop" };
}

// W2-05 — the glyph comes from the registry (stale ⇒ ↻ resumable, never the failure ✗).
const statusGlyph = processStatusGlyph;

function statusColor(theme: WithTheme["theme"], status: ProcessStatus): string {
  return status === "done"
    ? theme.success
    : status === "failed"
      ? theme.danger
      : status === "stale"
        ? theme.warn // W2-05 — resumable + attention-worthy, NOT an error
        : theme.accent;
}

/** A short, fixed-width kind tag so rows align (`[task ] [agent] [shell] …`). */
function kindTag(kind: RunningProcess["kind"]): string {
  switch (kind) {
    case "background-task":
      return "task ";
    case "society":
      return "agent";
    case "shell":
      return "shell";
    case "scheduled":
      return "sched";
    case "mcp":
      return "mcp  ";
    default:
      return "?    ";
  }
}

function ProcessRow({
  theme,
  proc,
  selected
}: WithTheme & { readonly proc: RunningProcess; readonly selected: boolean }) {
  // S2: ONE outer `truncate-end` Text wrapping the colored segments (like SessionPicker / ModelPickerRow) — a
  // long label/detail then CLIPS at the row width instead of wrapping the fixed-width prefix columns onto a
  // second line and breaking the column alignment.
  return (
    <Box flexDirection="column">
      <Text wrap="truncate-end">
        <Text color={selected ? theme.accentBright : theme.dim}>{selected ? "▸ " : "  "}</Text>
        <Text color={statusColor(theme, proc.status)}>{`${statusGlyph(proc.status)} `}</Text>
        <Text color={theme.muted}>{`[${kindTag(proc.kind)}] `}</Text>
        <Text color={selected ? theme.accentBright : theme.text} bold={selected} inverse={selected}>
          {proc.label.replace(/\s+/gu, " ").trim()}
        </Text>
        {proc.detail !== undefined ? <Text color={theme.dim}>{`  · ${proc.detail.replace(/\s+/gu, " ").trim()}`}</Text> : null}
      </Text>
      {selected && proc.output !== undefined && proc.output.trim().length > 0 ? (
        <Text color={theme.dim} wrap="truncate-end">{`    ↳ ${proc.output.replace(/\s+/gu, " ").trim()}`}</Text>
      ) : null}
    </Box>
  );
}

export interface ProcessPanelProps extends WithTheme {
  readonly processes: readonly RunningProcess[];
  /** Current resource sample for the main Omega process and its workspace filesystem. */
  readonly resources?: HostResourceUsage;
  /** Highlight the selected row (the controller drives selection + the kill on it). */
  readonly selectedId?: string;
  /** Cancel/kill callback — surfaced in the hint row; the integrator invokes it from the live controller. */
  readonly onCancel?: (id: string) => void;
  /**
   * The panel's keys, delivered only while the panel is MOUNTED. The handler used to live in App behind
   * `isActive: processPanelOpen`, independent of which overlay actually rendered — so with a session
   * picker on top, a `k` typed into its filter also killed a process.
   */
  readonly onKey?: (action: Exclude<ProcessPanelKeyAction, { readonly kind: "noop" }>) => void;
}

/**
 * Render the process list. Header summarizes "N running" of the total; each row shows a status glyph, a
 * fixed-width kind tag, the label, and an optional detail. Empty list → a single muted line. The kill hint
 * appears only when `onCancel` is wired (the integrator owns the actual interrupt).
 */
export function ProcessPanel({ theme, processes, resources, selectedId, onCancel, onKey }: ProcessPanelProps) {
  const summary = summarizeProcesses(processes);
  useInput((input, key) => {
    const action = processPanelKeyAction(input, key);
    if (action.kind !== "noop") { onKey?.(action); }
  }, { isActive: onKey !== undefined });

  return (
    // S27: a bordered overlay to match its peers (SessionPicker / ModelPicker render in the same App ternary,
    // both bordered). S29-rule: `◇ processes` not `▌ processes` — the `▌` gutter is reserved for speakers.
    <Box flexDirection="column" borderStyle="round" borderColor={theme.glow} backgroundColor={theme.panel} paddingX={1}>
      <Box>
        <Text color={theme.accent} bold>{"◇ running work"}</Text>
        <Text color={theme.dim}>{`  ${summary.running} active · ${summary.total} total`}</Text>
      </Box>
      {resources !== undefined ? (
        <Text color={theme.dim}>{formatHostResourceUsage(resources)}</Text>
      ) : null}
      <Box flexDirection="column" marginTop={1}>
        {processes.length === 0 ? (
          <Text color={theme.muted}>{"nothing running right now"}</Text>
        ) : (
          processes.map((proc) => (
            <ProcessRow key={proc.id} theme={theme} proc={proc} selected={proc.id === selectedId} />
          ))
        )}
      </Box>
      {processes.length > 0 && onCancel !== undefined ? (
        <Box marginTop={1}>
          <Text color={theme.dim}>{"↑/↓ select · enter follow · k cancel · esc close"}</Text>
        </Box>
      ) : onKey !== undefined ? (
        <Box marginTop={1}>
          <Text color={theme.dim}>{"esc close"}</Text>
        </Box>
      ) : null}
    </Box>
  );
}
