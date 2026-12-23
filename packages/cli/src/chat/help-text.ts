import { localServerNote } from "../connect/vendor-argument.js";
import { chatProviderBackendChoices } from "./provider-catalog-data.js";

/**
 * `omega chat --help`: the usage, where to start, every flag, and how the model is chosen.
 *
 * TUI-B09 (X19, audit FR-10: `omega chat --help` printed 135 lines, opening on an "Operator reference" with the
 * release command path). The release path, the command guide loop and the paragraphs that listed slash commands
 * are gone: `/help` inside chat lists the commands, and the docs cover memory, sessions and learning. Every flag
 * keeps its line, because the CLI reference is read from this screen. The option rows are wrapped to
 * {@link CHAT_HELP_MAX_LINE} columns; the usage lines and {@link CHAT_MODEL_CHOICE_HELP} are printed as written.
 */
export function chatHelpText(): string {
  return [
    "omega chat [--backend <backend>] [--model <model>] [--session <id> | --continue [title]]",
    "           [--image <path>]... [--attach <path>]...",
    "           [--workspace <dir>] [--project <id>] [--memory-store <path>] [--session-store <path>] [--plugin-dir <dir>]",
    "           [--no-learning | --learning on|off] [--json] [--tui | --no-tui | --classic] [--fullscreen]",
    "omega chat [options] \"<prompt>\"   run one turn and exit; with --json, print its JSON record",
    "omega chat send --session <id> [--json] \"<prompt>\"   submit to a running local TUI and get an ack",
    "",
    "An agent chat in the terminal with file, shell and search tools.",
    "Local interactive chat (TTY, no --json, flagship) shows answers after its built-in check decision.",
    "A live activity line shows progress while waiting; tool/approval views may take its place.",
    "The skeptic asks a model to review completion claims; it does not guarantee correctness.",
    "Each answer sent to the skeptic adds one model call; skipped answers add no skeptic call.",
    "Default: one repair, then up to two more attempts if still refuted (up to four checks).",
    "--lean removes organs and skeptic calls/repairs, not separate full-screen completion checks.",
    "With streaming enabled, a streaming provider and no other output check, --lean can show live text.",
    "Each turn sees the turns before it. End with /exit, /quit or EOF.",
    "",
    "Start here",
    "  omega chat                     open the TUI in this directory",
    "  /getstarted                    connect a model",
    "  /init                          have Omega read this project and write its notes",
    "  /help                          every command · /model switch model · @ file · ! shell",
    "",
    ...helpOption("--backend <b>", "Model backend; `/models --json` lists them, with no secrets. Accepted:"),
    // Generated from the provider catalog so --help cannot drift (it named 11 backends while the flag accepted ~10 more).
    ...wrapHelpList(chatProviderBackendChoices(), CHAT_HELP_OPTION_INDENT),
    ...wrapHelpWords(
      `(echo answers offline; ${localServerNote()}; gateway needs OMEGA_MODEL_BASE_URL, vertex a service account, and any other \`omega login\`, its API-key variable or ~/.omega/<vendor>.key.)`,
      CHAT_HELP_OPTION_INDENT,
      CHAT_HELP_OPTION_INDENT
    ),
    ...helpOption("--model <model>", "Model (default: the backend's own); <vendor>/<model> also names the backend."),
    ...helpOption("--image <path>", "Attach a local PNG, JPEG, GIF or WebP image; repeat for multiple images."),
    ...helpOption("--attach <path>", "Attach a local text or document file; repeat to preserve command-line order. Text files are included directly."),
    ...helpOption("--session <id>", "Session id; reuse one to resume its transcript and memory (default: new)."),
    ...helpOption("--continue [title]", "Last-active saved-turn session in this project, or unique [title] match."),
    ...helpOption("--workspace <dir>", "Sandbox root for the file, shell and search tools (default: cwd)."),
    ...helpOption("--worktree <name>", "Start in the git worktree <repo>/.omega/worktrees/<name> (made on first use)."),
    ...helpOption("--from <ref>", "With --worktree, start from a local or remote git ref; missing remote branches are fetched."),
    ...helpOption("--branch <name>", "With --worktree, use this branch instead of omega/worktree/<name>."),
    ...helpOption("--shared", "Allow another chat session to use the same checkout; otherwise a fresh worktree is suggested."),
    ...helpOption("--session-messaging", "Opt in to messages from other chats; use omega sessions message to send."),
    ...helpOption("--project <id>", "Project id for memory (default: the folder's name). Alias: --workspace-id."),
    ...helpOption("--user <id>", "User for memory and saved sessions in this project. Alias: --user-id."),
    ...helpOption("--initiator <id>", "Identity that triggered the run; defaults to OMEGA_INITIATOR or a supported CI actor."),
    ...helpOption("--memory-store <p>", "Memory store file (default: <workspace>/.omega/chat-memory.json)."), ...helpOption("--no-memory-blocks", "Send no project memory block to the model."),
    ...helpOption("--session-store <p>", "Transcript store file (default: <workspace>/.omega/chat-sessions.json)."),
    ...helpOption("--plugin-dir <dir>", "Load a plugin directory for this session only; re-reads its skill files while chat runs and never changes the plugin registry."),
    ...helpOption("--mcp <name>", "Select a configured MCP server by name for this chat session."),
    ...helpOption("--no-learning", "Save no conventions from this session (alias: --learning off)."),
    ...helpOption("--no-learned-skills", "Load no stored skill or runbook this session: no index or load_skill tool."),
    ...helpOption("--rsi", "Propose a governed agent improvement after each turn."),
    ...helpOption("--forge-tools", "Write/test tools for trusted tasks; saved for next time. Calls ask, reduced too (full access approves); subprocesses lack host env but use files/network."),
    ...helpOption("--forge-tools-in-process", "In-process JS context: no host env or code from strings; not isolation."),
    ...helpOption("--no-forge-tools", "Keep tool creation off even when another config source asks for it."),
    ...helpOption("--forge-governed", "Gate adoption on evidence; promotions.jsonl by store; OMEGA_FORGE_GOVERNED=1."),
    ...helpOption("--no-forge-governed", "Keep governed adoption off, even when OMEGA_FORGE_GOVERNED is set."),
    ...helpOption("--orchestration-scripts, --no-orchestration-scripts", "Scripts; or OMEGA_ORCHESTRATION_SCRIPTS=1|0."),
    ...helpOption("--forged-tool-store <p>", "Forge store (default: <workspace>/.omega/forged-tools.json)."),
    ...helpOption("--token-budget <n>", "Warn past this many tokens, every model call counted; stop new team-route/task-tree members, not the lead."),
    ...helpOption("--cost-budget-usd <n>", "Advisory USD warning budget (same rules as --token-budget; warns only and does not stop the lead — use --max-budget-usd for a hard cap)."),
    ...helpOption("--max-budget-usd <n>", "Hard USD spend cap across lead, delegates, verifiers and retries; stops new billable calls (exit 3) and refuses unpriced routes."),
    ...helpOption("--max-turns <n>", "Model and tool rounds per turn; whole number >= 1. Default: no cap."),
    ...helpOption("--timeout <dur>", "Stop a headless run after a duration such as 30s, 5m, 2h or 1d (exit 124)."),
    ...helpOption("--verify-gate on|off", "A one-shot that changed files is reminded to run the tests. Default: on."),
    ...helpOption("--max-retries <n>", "Retries of a turn after a transient provider error (5xx, dropped connection, rate limit, timeout). Default 3; 0 turns retries off."), // packages/core/src/model-retry.ts:40 (DEFAULT_CHAT_MAX_RETRIES)
    ...helpOption("--allow-metered-failover", "Full-screen chat: at a subscription's limit, move to a metered API-key route without asking (charges apply). No effect in -p, --json or --classic."),
    ...helpOption("--retry-window <seconds>", "After the normal retry/failover budget, keep a trace-free turn pending through transient provider errors for this many seconds. Off by default; capped at 24 hours."),
    ...helpOption("--preaction-deny", "Deny non-read-only tool calls before they run. Off by default; stricter gate for unattended runs."),
    ...helpOption("--no-record-tool-arguments", "Omit tool args from turn records. Default: kept, masked (OMEGA_RECORD_TOOL_ARGUMENTS=0)."),
    ...helpOption("--brain-dir <p>", "Shared brain dir (default OMEGA_BRAIN_DIR or ~/.omega/brain); --solo wins."),
    ...helpOption("--context-repair-policy-record-store <p>", "Promoted context repair policy store (JSON or SQLite). Default: .omega/context-repair-policy-records.json."),
    ...helpOption("--context-store <p>", "Where run context is read and recorded (default: .omega/contexts.json)."),
    ...helpOption("--no-context-repair-policy", "Apply no promoted context repair policy this session."),
    ...helpOption("--dangerously-allow-all-tools", "Approve all except interactive rm deletes (--yolo, --full-access); off: headless high-risk denied."),
    "  --permission-profile <name>, --org <id>  Select named permission profile and policy org.",
    "  --sandbox-network <full|allowlist|off>  Shell net policy (--sandbox-egress-allowlist <h>).",
    ...helpOption("--browser-approve", "Ask for every browser action, reads included. No terminal: decline; full access: approve."),
    ...helpOption("--json", "Print one structured turn record per line instead of terminal text."),
    ...helpOption("--events", "with --json: one JSON line per event as it happens (model text, tool calls, approvals, turns) instead of one per turn"),
    ...helpOption("--input-format <fmt>", "Piped input format: text (default) or jsonl (one JSON message object or string per line)."),
    ...helpOption("--output-schema <file>", "Validate each final assistant answer against this JSON Schema file; fail closed on mismatch (exit 2)."),
    ...helpOption("--atif-path <file>", "Write an ATIF-v1.8 trajectory.json file (or set OMEGA_ATIF_PATH)."),
    ...helpOption("--effort <level>", "Initial reasoning effort (low|medium|high|xhigh|max|default). Alias: --reasoning-effort."),
    ...helpOption("--context-window <n>", "Override model context window tokens (or set OMEGA_CONTEXT_WINDOW)."),
    ...helpOption("--max-output-tokens <n>", "Override max output tokens per reply (or set OMEGA_MAX_OUTPUT_TOKENS)."),
    ...helpOption("--plain", "Plain text: no markdown or syntax rendering (the default off a terminal)."),
    ...helpOption("--lean, --organs lean", "No organs or skeptic check/repair calls. Live text needs a streaming provider and no other output check; separate full-screen completion checks remain. --organs takes precedence if both flags are supplied."),
    ...helpOption("--organs flagship", "Default organs; the skeptic reviews completion claims, not a correctness guarantee. Local TTY without --json: answer held for the check decision; one model call per skeptic-checked answer, with possible repair/recheck calls."),
    "Terminal UI (the default interactive surface):",
    ...helpOption("--tui", "Force the full-screen chat UI (the default for an interactive launch)."),
    ...helpOption("--no-auto-compact", "Disable automatic transcript summaries for this chat; /compact still works."),
    ...helpOption("--no-tui, --classic", "Use the plain line-mode chat instead of the TUI."),
    ...helpOption("--fullscreen", "Run the TUI in the terminal's alternate screen (contained app layout)."),
    ...helpOption("--no-sleep-inhibitor", "Let the machine sleep during a long turn. Default: an interactive terminal keeps it awake (OMEGA_NO_SLEEP_INHIBITOR=1 does the same)."),
    ...helpOption("--solo", "Use an isolated brain directory, <workspace>/.omega/brain-solo, and never touch the shared machine one."),
    ...helpOption("--society-auto, --no-society-auto", "Turn on or off parallel-member routing, where an engagement gate decides when a turn fans out. Default: off (OMEGA_SOCIETY_AUTO=1|0)."),
    ...helpOption("--no-society-roster-seed", "Do not seed the member roster for parallel-member routing (OMEGA_SOCIETY_ROSTER_SEED=0 does the same)."),
    ...helpOption("--demo", "Open the TUI on a scripted offline mock (see the UI; no model needed)."),
    ...helpOption("--onboarding, --getstarted", "Open the setup wizard on launch (it also runs on the first run)."),
    ...helpOption("--no-onboarding", "Skip the first-run setup wizard."),
    ...helpOption("--trust-directory <trusted|reduced>", "Answer the trust prompt in advance (scripted launches)."),
    ...helpOption("--workspace-server <url>", "Attach to a remote workspace (alias: --workspace-server-url)."),
    ...helpOption("--workspace-transport local|daemon|remote|workspace", "Other values refused. Alias: --tui-workspace-transport."),
    ...helpOption("--workspace-remote, --managed-agent-tui", "Open the remote workspace controller even without a server flag; it still needs a server URL."),
    ...helpOption("--workspace-agent <id>", "Agent to open in the remote workspace. Alias: --agent-id."),
    ...helpOption("--workspace-title <t>", "Title of the remote workspace conversation. Alias: --title."),
    ...helpOption("--workspace-conversation <id>", "Remote conversation to open. Alias: --conversation-id."),
    ...helpOption("--workspace-mode <mode>", "Remote workspace mode: agent or society. Other values are refused."),
    ...helpOption("--workspace-api-key <k>", "API key for the remote workspace. Prefer --workspace-api-key-env <var>, which names a variable (aliases: --workspace-server-api-key-env, --server-api-key-env)."),
    "Workspace: --workspace-server > --url > --server > --server-url > env > http://127.0.0.1:8787.",
    "--url/--server/--server-url and --api-key need daemon|remote|workspace; otherwise refused.",
    ...helpOption("--local, --in-process", "Force the in-process controller when a managed daemon is configured."),
    "Unknown flags are refused with a suggestion; code-worker-only flags need omega code-worker chat.",
    "In chat: `@path` adds a file as context; `!command` runs a shell line in the sandbox (`!help`).",
    "Ctrl-C stops the active turn and keeps the session; a second Ctrl-C at an idle prompt exits.",
    ...CHAT_MODEL_CHOICE_HELP
  ].join("\n") + "\n";
}

/** The widest option or prose line `omega chat --help` prints (the usage lines and the model-choice block aside). */
export const CHAT_HELP_MAX_LINE = 100;

/** The approved help line budget, shared by unit and PTY help checks. It grew from 85 when every accepted flag got its line (121: `--user`). */
export const CHAT_HELP_MAX_LINES = 160; // 160: `--allow-metered-failover` (+2). 158: `--session-messaging` (+1) and `--plugin-dir <dir>` (+2). 155: `--timeout <dur>` and `--initiator <id>` (+3). 152: `--from <ref>` and `--shared` (two lines each) and `--branch <name>` on top of 147. 147: `--retry-window <seconds>` (+3) together with `omega chat send`, `--image` and `--attach` (+5) on main's 139 lines. 145: `omega chat send`, the `--image`/`--attach` usage line and the `--image`, `--attach` options (+4) on top of `--atif-path`, `--effort`, `--context-window` and `--max-output-tokens`. 137: `--worktree <name>` (+1). 124: `--orchestration-scripts, --no-orchestration-scripts` (+1) and `--verify-gate on|off` (+1) on top of 122 (`--user` + `--no-memory-blocks`)

/** Option text starts in this column; a longer flag keeps its text on the same line, two spaces after it. */
const CHAT_HELP_OPTION_INDENT = " ".repeat(23);

/** One option row: `  <flag>` then its text, wrapped under the text column within {@link CHAT_HELP_MAX_LINE}. */
function helpOption(flag: string, text: string): string[] {
  const head = `  ${flag}`;
  const first = head.length + 2 <= CHAT_HELP_OPTION_INDENT.length ? head.padEnd(CHAT_HELP_OPTION_INDENT.length) : `${head}  `;
  return wrapHelpWords(text, first, CHAT_HELP_OPTION_INDENT);
}

/** `text` word-wrapped to {@link CHAT_HELP_MAX_LINE} columns: the first line after `first`, the rest after `rest`. */
function wrapHelpWords(text: string, first: string, rest: string): string[] {
  const lines: string[] = [];
  let line = first;
  let started = false;
  for (const word of text.split(" ")) {
    if (started && line.length + 1 + word.length > CHAT_HELP_MAX_LINE) {
      lines.push(line);
      line = `${rest}${word}`;
    } else {
      line = started ? `${line} ${word}` : `${line}${word}`;
    }
    started = true;
  }
  return [...lines, line];
}

/** `items` joined with " · ", wrapped after `indent` within {@link CHAT_HELP_MAX_LINE} columns. */
function wrapHelpList(items: readonly string[], indent: string): string[] {
  const lines: string[] = [];
  let line = "";
  for (const item of items) {
    const next = line.length === 0 ? item : `${line} · ${item}`;
    if (line.length > 0 && indent.length + next.length + 2 > CHAT_HELP_MAX_LINE) {
      lines.push(`${indent}${line} ·`);
      line = item;
    } else {
      line = next;
    }
  }
  return line.length > 0 ? [...lines, `${indent}${line}`] : lines;
}

/**
 * How `omega chat` picks the model, in the order `resolveChatBackend` (backend-resolution.ts) applies. A test there
 * runs each rule against these lines.
 */
export const CHAT_MODEL_CHOICE_HELP: readonly string[] = [
  "Which model answers: --backend <b>, or else the backend saved in .omega/chat.config.json or ~/.omega/config.json.",
  "A --model <vendor>/<model> (or <vendor>:<model>) names its own vendor when no backend names another one. With neither,",
  "a readable Vertex AI service-account key (OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA or GOOGLE_APPLICATION_CREDENTIALS)",
  "selects vertex; then OMEGA_CHAT_LIVE selects the gateway, which needs OMEGA_MODEL_BASE_URL; otherwise the offline",
  `echo model answers; each reply says so and names the vendor whose key you stored, if any. ${localServerNote()}.`,
  "An API key in the environment never picks a backend: OPENAI_API_KEY alone leaves the chat on echo until --backend openai."
];
