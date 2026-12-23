import type { WithControlPrompt } from "./terminal-io.js";
import type { K1DisplayCarrier } from "./decision-surface-envelope.js";
import type {
  ClthFusionTelemetry,
  DurableRunStore,
  JsonObject,
  MemoryOperation,
  MemoryRecord,
  MemoryStore,
  McpClient,
  ModelProvider,
  OmegaAdaptationPromotionGate,
  OmegaCommandRiskLevel,
  OutputTruncation,
  SandboxMountNamespaceReport, SandboxNetworkNoneHostInput,
  RunOutput,
  ToolName
} from "@omega/core";
import type { SentinelStatus } from "../chat-sentinel.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import type { ChatInitiator } from "./run-initiator.js";

export type ChatOutputStream = Pick<NodeJS.WriteStream, "write"> & {
  readonly isTTY?: boolean;
  readonly columns?: number;
};

export type ChatProfileSource = "project" | "environment" | "saved" | "default";

export interface ChatProfileSelection {
  readonly name: string;
  readonly source: ChatProfileSource;
};

export interface ChatCommandIo {
  readonly stdout?: ChatOutputStream;
  /** Diagnostics and headless-launch guidance stay off stdout, especially when --json is in use. */
  readonly stderr?: ChatOutputStream;
  readonly stdin?: AsyncIterable<string>;
  /**
   * The launch is one turn given as an argument (`omega chat "hello"`): stdin is that one line, and chat exits
   * after it, so nothing the output names can be typed into this chat. Set where the prompt argument enters
   * (chat-command.ts); every surface that would suggest a slash command or a key to press prints a shell
   * command instead, or nothing.
   */
  readonly oneShot?: boolean; /** A lane's own gate cannot ask, but a person is at the chat's terminal: not a headless run. */ readonly operatorOutOfReach?: boolean;
  readonly isTty?: boolean;
  /**
   * Whether a person types stdin at a terminal. Unset: `process.stdin.isTTY` when `stdin` is not injected, else `isTty`.
   * A REDUCED directory stops a run nobody can answer at its first command or network tool (reduced-run-stop.ts), and a
   * script on stdin under a terminal on stdout is such a run.
   */
  readonly stdinIsTty?: boolean;
  readonly color?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  /** The profile snapshot selected for this chat; background lanes and relaunches reuse it. */
  readonly profile?: ChatProfileSelection;
  readonly fetch?: typeof fetch;
  readonly mcpClientFactory?: (server: { readonly name: string; readonly command?: string; readonly args?: readonly string[]; readonly env?: Record<string, string>; readonly url?: string; readonly authTokenEnv?: string; readonly headers?: Record<string, string>; readonly trusted?: boolean }) => McpClient;
  readonly provider?: ModelProvider;
  readonly workspace?: string;
  readonly memory?: MemoryStore;
  readonly sessionStore?: DurableRunStore;
  readonly onTurnStart?: (turn: number, abort: () => void) => void;
  readonly onActiveTurnLine?: (handler: (line: string) => void) => () => void;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly confirm?: (request: ChatConfirmRequest) => Promise<boolean>;
  /** Optional editor approval transport for file edits. Undefined keeps the terminal-only flow. */
  readonly ideBridgeApproval?: (request: ChatConfirmRequest) => Promise<boolean | undefined>;
  /** Source adapter consumed by the control prompt transport. */
  readonly readControlLine?: () => Promise<string | undefined>;
  readonly withControlPrompt?: WithControlPrompt;
  readonly getControlPromptSignal?: () => AbortSignal | undefined;
  readonly copyText?: (text: string) => void | Promise<void>;
  /**
   * Test seam: the host probes behind the network-"none" first-run notice and the `/sandbox` and
   * `/permissions` receipts' `networkNone` (the confinement probe's and Docker's). Unset, this host is asked.
   */
  readonly sandboxNetworkHost?: SandboxNetworkNoneHostInput;
  /**
   * Test seam: chat's own shell's Linux mount namespace report, as `omega doctor sandbox` and the launch's `Sandbox:` line
   * read it (undefined: no mount namespace is asked for, as off Linux). Unset, this host is asked.
   */
  readonly sandboxShellMountNamespace?: () => SandboxMountNamespaceReport | undefined;
  /** Active reusable permission profile for this chat session, when selected. */
  readonly getPermissionProfile?: () => import("./permission-profiles.js").PermissionProfile | undefined;
  /** Optional observer invoked on each tool approval decision for per-turn metrics. */
  readonly onToolApprovalDecision?: (event: { readonly toolName: string; readonly asked: boolean; readonly approved: boolean; readonly riskLevel?: string; readonly reason?: string }) => void;
  /** Optional observer invoked when an interactive approval prompt is shown (e.g. for line-mode notifications). */
  readonly onApprovalPrompt?: (request: ChatConfirmRequest) => void;
}

export interface ChatConfirmRequest extends K1DisplayCarrier {
  /** Cancellation of this specific request, including time spent awaiting admission. */
  readonly signal?: AbortSignal;
  /** Display-only provenance, retained before previews remove or clip external text. */
  readonly hasHiddenControlCharacters?: boolean;
  /** Display-only count of sensitive spans already masked in the preview body, so surfaces disclose the redaction. */
  readonly maskedSpanCount?: number;
  readonly command: string;
  readonly risk: OmegaCommandRiskLevel;
  readonly factor?: string;
  /**
   * Optional approval-scope sink for the interactive quick-pick. When the operator chooses "session"
   * (and, in a later phase, "always") instead of a one-time "once", the gate invokes this so the caller
   * can register the command for auto-approval for the rest of the session. Absent for callers that have
   * no scope concept (e.g. file_write, which is diff-reviewed per edit). Never affects fail-closed deny.
   */
  readonly onApprovalScope?: (scope: "session" | "always") => void | Promise<void>;
  /**
   * Who is asking when it is not the foreground turn — `background lane bg-1 · Coder`. A surface shows
   * it with the command so the operator knows an unattended lane is waiting on them, and never offers
   * or matches a durable "always" rule for it: lanes deliberately do not consult those rules.
   */
  readonly origin?: string;
  /**
   * What KIND of action this card is about, for surfaces that render one (the TUI headline and body).
   * Omitted ⇒ a command line. `orchestration` = Omega planning/dispatching a task tree (`command` is a
   * plain-language sentence); `file_edit` = a file change (`command` names the file, `detail` is the diff);
   * `orchestration-script` = a `run_orchestration_script` call (`detail` is the card: every script line, escaped);
   * `paid-route` = moving the chat from a subscription to a route that is billed per token.
   */
  readonly kind?: "orchestration" | "file_edit" | "orchestration-script" | "paid-route";
  /** The reviewable body under `command` — for `file_edit`, a compact unified diff. */
  readonly detail?: string;
  /** Exact edit bytes used by an optional editor approval surface; never rendered or persisted. */
  readonly edit?: {
    readonly filePath: string;
    readonly originalContent: string;
    readonly proposedContent: string;
  };
  /** A gate refusal to display instead of the reviewable body, with no approval option. */
  readonly refusalReason?: string;
  /**
   * The tool this card gates, for audit and `--json` consumers, where `command` is a label rather than
   * the tool call (an orchestration sentence, an edit's file name). The line-mode card shows it as a
   * `tool` row; the TUI card does not (its headline already says what kind of action it is).
   */
  readonly tool?: string;
  /**
   * The scoped grants beyond "once" this gate can actually honour. Omitted ⇒ the surface's default
   * (session, plus always when the command shape allows a saved rule). `[]` ⇒ once or deny only —
   * used where `command` is a LABEL (a file name, a sentence), not an exact replayable command, so a
   * saved "always" rule keyed on it would grant far more than the card showed.
   */
  readonly grants?: readonly ("session" | "always")[];
  /**
   * The gate resolved the path a `file_edit` card writes and it lies inside the workspace root. A
   * surface may open such a card on "once" (the TUI's tiered default; `/undo` reverts an edit). Absent
   * means unknown — never a claim that the path is inside.
   */
  readonly workspaceContained?: boolean;
  /**
   * Called by the surface, BEFORE it answers "no", with why: the person chose deny (`denied`), the
   * prompt was cut off by a stop/interrupt or a session ending (`interrupted`), or an unattended
   * auto-deny fired (`timed_out`). The gate uses it to tell the model — and the tool card — the truth:
   * "the operator chose deny" and "nobody answered" need different next steps. A surface that never
   * calls it leaves the gate's neutral wording ("did not confirm").
   */
  readonly reportDecline?: (cause: ChatConfirmDeclineCause) => void; readonly ruleKey?: string;
}

/** Why a confirmation came back "no" (see {@link ChatConfirmRequest.reportDecline}). */
export type ChatConfirmDeclineCause = "denied" | "interrupted" | "timed_out" | "no_interactive_channel";

export interface ChatToolCallRecord {
  readonly id: string;
  readonly name: ToolName;
  readonly argumentKeys: readonly string[];
  readonly argumentDigest?: string;
  /** The call arguments with secrets masked and long strings cut, for audits; absent with `--no-record-tool-arguments`. */
  readonly arguments?: JsonObject;
}

export interface ChatToolResultRecord {
  readonly id: string;
  readonly name: ToolName;
  readonly ok: boolean;
  readonly summary: string;
  readonly error?: string;
  /** A refusal with a stable code (directory trust withheld a project skill from `load_skill`). */
  readonly refusal?: { readonly code: string; readonly cause: string; readonly next: string };
}

/** What a turn ran after its last file edit: each shell command with its exit code, oldest first. */
export interface ChatCommandsAfterEdit {
  /** The last file-tool call that changed a file, and its path when arguments were recorded. */
  readonly lastEdit: { readonly tool: string; readonly path?: string };
  readonly commands: readonly {
    readonly command: string;
    /** Absent when the result carried none (a background job) or the command was not run. */
    readonly exitCode?: number;
    readonly timedOut?: true;
    /** The call was refused or failed before the command ran. */
    readonly notRun?: true;
  }[];
  /** How many earlier commands were left off; the list keeps the last 10. */
  readonly omitted?: number;
}

export interface ChatLearnedRecord {
  readonly convention: string;
  readonly scope: "workspace";
  readonly projectId: string;
  readonly decision: OmegaAdaptationPromotionGate["decision"];
  readonly gateFingerprint: string;
  readonly recordId: string;
  readonly via: "command" | "lead-in";
}

export interface ChatMemoryRecordView {
  readonly id: string;
  readonly scope: MemoryRecord["scope"];
  readonly kind?: MemoryRecord["kind"];
  readonly workspaceId?: string;
  readonly createdAt: string;
  readonly content: string;
  readonly tags: readonly string[];
  readonly learned: boolean;
}

export interface ChatLearnedView {
  readonly id: string;
  readonly convention: string;
  readonly projectId?: string;
  readonly createdAt: string;
  readonly provenanceClass: "corrected" | "from a" | "from outcome";
  readonly via?: string;
  readonly gateDecision?: string;
  readonly gateFingerprint?: string;
}

export interface ChatAuditOpView {
  readonly kind: MemoryOperation["kind"];
  readonly at: string;
  readonly actor?: { readonly agentId?: string; readonly userId?: string };
}

export interface ChatAuditView {
  readonly id: string;
  readonly scope: MemoryRecord["scope"];
  readonly kind?: MemoryRecord["kind"];
  readonly content: string;
  readonly createdAt: string;
  readonly learned: boolean;
  readonly provenance: JsonObject;
  readonly ops: readonly ChatAuditOpView[];
}

export interface ChatResumeRecord {
  readonly resume: true;
  readonly sessionId: string;
  /** Turns restored as messages; a `/compact` summary row is not one of them. */
  readonly restoredTurns: number;
  /** Turns the restored transcript holds as `/compact` summaries; present when it has a summary row. */
  readonly summarizedTurns?: number;
  /** Summary rows saved without a turn count; present only when there is one. */
  readonly uncountedSummaries?: number;
  /** The restored turns that ended in a failure instead of an answer; present only when there is one. */
  readonly failedTurns?: number;
  /** Why the last turn failed; present only when it did. */
  readonly lastFailure?: string;
  readonly durableRunId: string;
}

/**
 * Startup notes for a `--json` session. The human path prints MCP/plugin notes straight to the
 * terminal; without this record a scripted operator got SILENCE for exactly the conditions they most
 * need to see — an installed plugin that was skipped because its files drifted, or because required
 * configuration is unset. Emitted once, before any turn record, and only when there is something to say.
 */
export interface ChatStartupNoticeRecord {
  readonly protocol: "omega-chat-startup-notice/v1";
  readonly sessionId: string;
  readonly notes: readonly string[];
}

export interface ChatSentinelRecord {
  readonly protocol: "omega-chat-sentinel/v0";
  readonly level: SentinelStatus["level"];
  readonly summary: string;
  readonly repeatStreak: number;
  readonly stallStreak: number;
  readonly totalTokens: number;
  readonly totalCostUsd: number;
  readonly recommendation?: string;
  /** `--cost-budget-usd` cannot count this turn's dollars, and why (`chat-sentinel.ts` `costBudgetUncountedNotice`). */
  readonly costBudgetNotice?: string;
}

export type ChatTurnStopReason = "completed" | "interrupted" | "failed" | NonNullable<RunOutput["stopReason"]>;

export interface ChatTurnRecord {
  readonly outputTruncation?: OutputTruncation;
  /** The human or automation identity that triggered this turn, when the launch supplied one. */
  readonly initiator?: ChatInitiator;
  readonly turn: number;
  readonly input: string;
  readonly events: readonly JsonObject[];
  readonly content: string;
  /** The session this turn belongs to: `omega chat --session <id>` continues it. */
  readonly sessionId?: string;
  readonly completionFileCheck?: {
    readonly protocol: "omega-chat-completion-file-check/v1";
    readonly written: readonly string[];
    readonly missing: readonly string[];
    readonly unchecked: readonly string[];
    readonly notice?: string;
  };
  readonly runId: string;
  readonly traceId: string;
  readonly toolCalls: readonly ChatToolCallRecord[];
  readonly toolResults: readonly ChatToolResultRecord[];
  /** Cumulative request ledger, split between the lead model and Omega side work. */
  readonly sessionUsage?: import("./turn-cost.js").ChatSessionUsageBreakdown;
  readonly interrupted?: boolean;
  /**
   * Why the turn ended, as the runtime saw it (never the model's own account): `completed` when the model
   * answered, `interrupted` on Ctrl+C, SIGTERM or SIGINT, `failed` beside an `error`, else the run's `RunOutput.stopReason`
   * (`turn_limit` when `--max-turns` ran out).
   */
  readonly stopReason?: ChatTurnStopReason;
  readonly sentinel?: ChatSentinelRecord;
  readonly learned?: ChatLearnedRecord;
  readonly workflow?: ChatWorkflowTurnReceipt;
  /**
   * The calls this turn refused and went on past, in a REDUCED directory with nobody to answer: each tool, its call id
   * and the refusal its result carried (reduced-run-stop.ts). Absent when there were none.
   */
  readonly refused?: readonly { readonly tool: string; readonly callId: string; readonly reason: string }[];
  /** The run's `memoriesMasked`: each memory write of the turn that was masked, its fields and kinds, never a value. */
  readonly memoriesMasked?: RunOutput["memoriesMasked"];
  /** The run's verify gate counters (`RunOutput.verifyGate`): present only when a one-shot run passed the gate (chat/headless-verify-gate.ts). */
  readonly verifyGate?: RunOutput["verifyGate"];
  /** The shell commands run after the turn's last file-tool edit, from the tool log (chat/commands-after-edit.ts); absent when no file was edited. */
  readonly commandsAfterLastEdit?: ChatCommandsAfterEdit;
  /** CLTH v3.5 cross-family fusion telemetry when `OMEGA_FUSION_MODEL` is configured on a headless run. */
  readonly fusion?: ClthFusionTelemetry;
  /** Set when remote TrajectDB span ingest for this turn failed after retries. */
  readonly trajectDbWarning?: string;
  /** Warning surfaced when project memory could not be saved for this turn. */
  readonly memoryWarning?: string;
  /** Warning surfaced when the session transcript or automatic session memory copy could not be saved for this turn. */
  readonly sessionWarning?: string;
}

export interface ChatEditDelta {
  readonly path: string;
  readonly before: string | null;
  readonly after: string; /** The file_write call that asked for it: its entry is dropped when the tool refuses the write. */ readonly callId?: string;
  /** `before` is null because the file could not be read, not because it was new: /undo leaves it alone. */
  readonly beforeUnknown?: true;
  /** The bytes /undo and /redo write, for a side whose bytes its text does not give back (not UTF-8, or sent as base64). */
  readonly beforeBytes?: Uint8Array;
  readonly afterBytes?: Uint8Array;
}
