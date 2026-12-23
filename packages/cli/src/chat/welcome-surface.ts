import { currentGitBranch } from "./git-branch.js";
import { firstTaskLines, isDocumentWorkspace, readWorkspaceCensus } from "./first-task-guide.js";
import { formatChatModelLabel } from "./session-model-label.js";
import { chatStyle } from "./theme.js";
import {
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary,
} from "./workflow-cockpit-summary.js";

/**
 * The launch welcome — deliberately RESTRAINED. The prior version dumped ~40 lines (five "paths", an
 * 18-command chain, a 0–7 grid) which overwhelmed first-run users. This shows only: a brand line with the
 * live context, one line of what this is, and 3–5 clear next actions. Everything else lives behind
 * `/help`, `/commands`, and `/home`. Styled via the shared theme (no-op when color is off).
 */

export interface ChatWelcomeOptions {
  readonly setupConfigured?: boolean;
  readonly color?: boolean;
  readonly workflow?: ChatWorkflowCockpitSummary;
  /**
   * True ONLY for the implicit keyless echo fallback (no backend requested by flag or config).
   * The model chip then reads "no model yet — /getstarted" instead of "echo". An EXPLICIT echo
   * backend (--backend echo / config) keeps showing "echo"; leaving this unset is always safe.
   */
  readonly keylessFallback?: boolean;
  /**
   * The `--model` name typed for the session's model when it names another id (`fable` for claude-fable-5-1). The
   * model chip then reads `fable-5-1 (from fable)`: the compact id, then the name typed.
   */
  readonly requestedModel?: string;
  /**
   * The launch is one turn given as an argument (ChatCommandIo.oneShot): only the brand line, since the next
   * actions, the /resume hint and the key hints name things that cannot be typed into a chat that exits after
   * the turn.
   */
  readonly oneShot?: boolean;
  /** The session has no saved record (its folder cannot be written), so the welcome does not promise a resume. */
  readonly unsaved?: boolean;
}

/** Strip a leading `claude-`/vendor noise for a compact model label (display only). */
function compactModelLabel(model: string): string {
  return model.replace(/^claude-/, "").replace(/^(openai|anthropic|google|gemini)[-:]/, "");
}

/** Replace the home-dir prefix with `~` for a short, readable workspace path. */
function shortWorkspace(workspace: string): string {
  const home = process.env.HOME ?? "";
  if (home.length > 0 && workspace.startsWith(home)) {
    return `~${workspace.slice(home.length)}`;
  }
  return workspace;
}

export function chatWelcome(
  agentId: string,
  model: string,
  workspace: string,
  projectId: string,
  sessionId: string,
  options: ChatWelcomeOptions = {}
): string {
  const s = chatStyle(options.color === true);
  const setupConfigured = options.setupConfigured === true;
  const branch = currentGitBranch(workspace);
  const shortPath = shortWorkspace(workspace);

  // Brand line: ▌ omega    model · branch
  const modelChip = options.keylessFallback === true
    ? s.muted(options.oneShot === true ? "no model connected — offline echo" : "no model yet — /getstarted")
    : s.bold(formatChatModelLabel(compactModelLabel(model), options.requestedModel));
  const contextBits = [modelChip];
  if (branch !== undefined) {
    contextBits.push(s.muted(branch));
  }
  // Style the whole mark as one unit so "▌ omega" stays a contiguous (matchable) string even colored.
  const brand = `  ${s.accent(s.bold("▌ omega"))}    ${contextBits.join(s.muted(" · "))}`;
  if (options.oneShot === true) {
    return ["", brand, ""].join("\n");
  }

  // At most 4 next actions (first-screen budget ≤10 content lines, one lead action). /tour stays
  // discoverable via the first-run hint line below rather than costing a permanent row.
  const action = (cmd: string, desc: string): string =>
    `    ${s.accent("▸")} ${s.bold(cmd.padEnd(16))}${s.muted(desc)}`;
  const census = readWorkspaceCensus(workspace);
  const actions = isDocumentWorkspace(census)
    ? firstTaskLines(census).map((line) => `    ${s.accent("▸")} ${s.bold(line)}`)
    : [
        action("type a task…", "build · fix · explain · refactor"),
        action("/getstarted", "pick a model + set up (first-run wizard)"),
        action("/init", "scan this project"),
        action("/help", "all commands")
      ];

  const lines = [
    "",
    brand,
    "",
    `  ${s.muted(`Your terminal agent for ${shortPath}.`)}`,
    ...(options.workflow !== undefined
      ? [`  ${s.muted(`workflow ${formatWorkflowCockpitSummary(options.workflow)}`)}`]
      : []),
    `  ${s.bold(isDocumentWorkspace(census) ? "What do you want done?" : "What do you want to build?")}`,
    "",
    ...actions,
    "",
    `  ${s.dim(options.unsaved === true ? `session ${sessionId} · not saved` : `session ${sessionId} · resume later with /resume`)}`,
    `  ${s.muted("⏎ send   ⇧⏎ newline   ⌃C stop   ⇥ complete")}`,
    ""
  ];
  if (!setupConfigured) {
    lines.splice(lines.length - 1, 0, `  ${s.dim("first time here? /getstarted picks your model + sets up · /tour for a feature tour.")}`, "");
  }
  return lines.join("\n");
}
