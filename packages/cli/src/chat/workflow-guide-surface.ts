import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { omegaDocsUrl } from "../docs-urls.js";
import { workflowApprovalDisplayText } from "../workflow-approval-display.js";
import type { ChatBackgroundTask } from "./background-tasks.js";
import { CHAT_COMMAND_RELEASE_V1_NEXT_COMMANDS } from "./command-center.js";
import { offeredCommandLine } from "./command-retirement.js";
import {
  M1_ACCEPTANCE_PLACEHOLDERS,
  type ChatM1AcceptancePlaceholder
} from "./m1-acceptance-placeholders.js";
import {
  CHAT_M1_TEAM_SOCIETY_COMMAND_ONLY_INSPECTION_COMMANDS,
  CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS,
  M1_ACCEPTANCE_WORKFLOW_VERIFICATION,
  type ChatM1AcceptanceStepVerification
} from "./m1-acceptance-verification.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import {
  CHAT_SETUP_CHECK_COMMAND,
  CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND,
  CHAT_SETUP_APPLY_COMMAND,
  CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
  CHAT_SETUP_COMMAND_REFERENCE,
  CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_REFERENCE,
  CHAT_SETUP_VERIFY_COMMAND,
  type ChatSetupCommandReference,
  type ChatSetupReleasePackageSequenceReference
} from "./setup-wizard.js";
import type { SavedWorkflowDescriptor } from "./saved-workflows.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import { firstTaskLines, isDocumentWorkspace, readWorkspaceCensus } from "./first-task-guide.js";
import { workflowLaneApprovalLabel } from "./workflow-lane-approval-label.js";
import { workflowLaneSettledSteps } from "./workflow-lane-progress.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

export interface WorkflowGuideSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly workspaceRoot?: string;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  readonly getSavedWorkflows?: () => readonly SavedWorkflowDescriptor[];
  readonly getBackgroundTasks?: () => readonly ChatBackgroundTask[];
}

export interface ChatWorkflowGuideStep {
  readonly id: string;
  readonly title: string;
  readonly intent: string;
  readonly commands: readonly string[];
  readonly evidence: readonly string[];
  readonly safety: readonly string[];
  readonly verification?: ChatM1AcceptanceStepVerification;
}

export interface ChatWorkflowDiffReviewLoop {
  readonly protocol: "omega-chat-workflow-diff-review-loop/v0";
  readonly sourceReceipt: "omega-chat-diff-review/v0";
  readonly inspectCommand: "/diff --json";
  readonly writeGate: "file writes are apply/reject reviewed before landing";
  readonly recoverCommands: readonly ["/undo --json", "/redo --json"];
  readonly verifyCommands: readonly ["/test [command]", "/release checklist --json"];
  readonly handoffCommands: readonly string[];
  readonly safety: {
    readonly guideOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly modelTurn: false;
  };
}

export interface ChatWorkflowGuide {
  readonly protocol: "omega-chat-workflow-guide/v0";
  readonly id: "context-to-diff" | "first-task" | "m1-acceptance";
  readonly title: string;
  readonly modelTurn: false;
  readonly safety: {
    readonly commandOnlyGuide: true;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
  readonly steps: readonly ChatWorkflowGuideStep[];
  readonly starterTasks?: readonly string[];
  readonly reviewLoop?: ChatWorkflowDiffReviewLoop;
  readonly setupCommandReference?: ChatSetupCommandReference;
  readonly releasePackageSequence?: ChatSetupReleasePackageSequenceReference;
  readonly placeholders?: readonly ChatM1AcceptancePlaceholder[];
  readonly acceptance: readonly string[];
  readonly next: string;
}

export type ChatWorkflowsCategoryId =
  | "first-run-setup"
  | "live-status"
	  | "manual-handoff"
  | "release-readiness"
  | "actions"
  | "receipt-only-detail";

export interface ChatWorkflowsCategory {
  readonly id: ChatWorkflowsCategoryId;
  readonly title: string;
  readonly purpose: string;
  readonly commands: readonly string[];
  readonly next: readonly string[];
  readonly safety: readonly string[];
}

interface SavedWorkflowInventoryEntry {
  readonly command: string;
  readonly workflowId: string;
  readonly scope: SavedWorkflowDescriptor["scope"];
  readonly summary: string;
}

export interface ChatWorkflowsReceipt {
  readonly protocol: "omega-chat-workflows/v0";
  readonly command: "/workflows --json";
  readonly sourceCommands: readonly [
    "/workflow list --json",
    "/workflow context-diff --json",
    "/workflow m1 --json",
    "/todos --json",
    "/tasks --json",
    "/readiness --json"
  ];
  readonly status: "ready";
  readonly modelTurn: false;
  readonly guides: readonly {
    readonly id: ChatWorkflowGuide["id"];
    readonly title: string;
    readonly command: string;
    readonly stepCount: number;
    readonly next: string;
  }[];
  readonly savedWorkflows?: readonly SavedWorkflowInventoryEntry[];
  readonly reviewLoop: ChatWorkflowDiffReviewLoop;
  readonly categories: readonly ChatWorkflowsCategory[];
  readonly next: readonly string[];
  readonly safety: {
    readonly receiptOnly: true;
    readonly runsCommands: false;
    readonly writes: false;
    readonly startsServer: false;
    readonly readsSecrets: false;
    readonly liveNetwork: false;
    readonly modelTurn: false;
  };
}

const WORKFLOW_GUIDE_ALIASES = {
  contextToDiff: ["context-diff", "context-to-diff", "coding", "m1.3"],
  firstTask: ["first-task"],
  m1Acceptance: ["m1", "m1-acceptance", "acceptance", "daily-driver", "readiness"]
} as const;

const CONTEXT_TO_DIFF_REVIEW_LOOP: ChatWorkflowDiffReviewLoop = {
  protocol: "omega-chat-workflow-diff-review-loop/v0",
  sourceReceipt: "omega-chat-diff-review/v0",
  inspectCommand: "/diff --json",
  writeGate: "file writes are apply/reject reviewed before landing",
  recoverCommands: ["/undo --json", "/redo --json"],
  verifyCommands: ["/test [command]", "/release checklist --json"],
  handoffCommands: CHAT_MANUAL_HANDOFF_COMMANDS,
  safety: {
    guideOnly: true,
    runsCommands: false,
    writes: false,
    modelTurn: false
  }
};

const CONTEXT_TO_DIFF_GUIDE: ChatWorkflowGuide = {
  protocol: "omega-chat-workflow-guide/v0",
  id: "context-to-diff",
  title: "First coding task: context to diff to handoff",
  modelTurn: false,
  safety: {
    commandOnlyGuide: true,
    writes: false,
    startsServer: false,
    readsSecrets: false,
    liveNetwork: false,
    modelTurn: false
  },
  steps: [
    {
      id: "inspect",
      title: "Inspect the active session and repo shape",
      intent: "establish session, health, context, and map evidence before asking the model to work",
      commands: ["/status --json", "/health --json", "/context --json", "/map --json"],
      evidence: ["session id", "health id", "context provenance", "workspace map entries"],
      safety: ["no model turn", "no file writes", "no live network probe"]
    },
    {
      id: "add-context",
      title: "Add only the files needed for the task",
      intent: "pin editable/read-only context or load a file as the next explicit model prompt",
      commands: ["@path", "/add <path>", "/read-only <path>", "/load <path>", "/import <path>"],
      evidence: ["pinned path", "read-only vs editable mode", "sandbox denial reason when refused"],
      safety: ["workspace sandbox applies", "forbidden paths fail closed", "large context is budgeted"]
    },
    {
      id: "do-work",
      title: "Run the coding turn and local checks",
      intent: "make the change, then verify through governed local workflow commands",
      commands: ["/code <task>", "/run <command>", "/test [command]", "/lint [command]", "/git diff --stat"],
      evidence: ["model turn transcript", "shell receipt", "exit code", "stdout/stderr summary"],
      safety: ["tool approval gate applies", "shell sandbox applies", "high-risk commands require review"]
    },
    {
      id: "review-recover",
      title: "Review and recover edits",
      intent: "inspect exact file deltas and keep undo/redo available before handoff",
      commands: ["/diff --json", "/undo --json", "/redo --json"],
      evidence: ["edited paths", "added/removed line counts", "undo/redo receipt"],
      safety: ["no model turn", "file writes are apply/reject gated before landing", "recovery path is visible"]
    },
    {
      id: "handoff",
      title: "Package the work for another engineer",
      intent: "emit context, verification, health, and resume evidence for continuation",
      commands: ["/copy-context --json", "/health --json", "/handoff --json"],
      evidence: ["context refs", "health id", "resume/session command", "verification notes"],
      safety: ["no model turn", "no secret reads", "machine-readable receipt"]
    }
  ],
  reviewLoop: CONTEXT_TO_DIFF_REVIEW_LOOP,
  acceptance: [
    "The operator can inspect context and map before the coding turn.",
    "The task can add context, run checks, review diff, recover edits, and hand off without leaving chat.",
    "The context-to-diff guide names omega-chat-diff-review/v0 so recovery, verification, and handoff are visible before work starts.",
    "Command-only guide output never starts a model turn, server, live network probe, secret read, or file write."
  ],
  next: "/workflow context-diff --json"
};

function makeFirstTaskGuide(starterTasks: readonly string[]): ChatWorkflowGuide {
  return {
    protocol: "omega-chat-workflow-guide/v0",
    id: "first-task",
    title: "First task: turn this folder into a useful result",
    modelTurn: false,
    safety: {
      commandOnlyGuide: true,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    },
    starterTasks,
    steps: starterTasks.map((task, index) => ({
      id: `starter-${index + 1}`,
      title: task,
      intent: "choose a useful outcome from the files already in this folder",
      commands: ["/add <file>", "/code <task>", "/diff --json"],
      evidence: ["the selected files", "a plan before the first change", "a reviewable diff"],
      safety: ["show the plan first", "no file writes until reviewed"]
    })),
    acceptance: [
      "The three starter tasks are based on the bounded top-level file census.",
      "Each task shows the plan before any change.",
      "This guide is command-only and never starts a model turn, server, network probe, secret read, or file write."
    ],
    next: "/first-task"
  };
}

/** A folder of documents gets starter tasks for its files; a code repo and every other folder get the coding guide. */
function firstTaskGuideForWorkspace(workspaceRoot: string | undefined): ChatWorkflowGuide {
  const census = workspaceRoot === undefined ? undefined : readWorkspaceCensus(workspaceRoot);
  return isDocumentWorkspace(census) ? makeFirstTaskGuide(firstTaskLines(census)) : CONTEXT_TO_DIFF_GUIDE;
}

const M1_ACCEPTANCE_GUIDE: ChatWorkflowGuide = {
  protocol: "omega-chat-workflow-guide/v0",
  id: "m1-acceptance",
  title: "M-1 acceptance: setup to handoff",
  modelTurn: false,
  safety: {
    commandOnlyGuide: true,
    writes: false,
    startsServer: false,
    readsSecrets: false,
    liveNetwork: false,
    modelTurn: false
  },
  steps: [
    {
      id: "bootstrap",
      title: "Preview, verify, and apply setup explicitly",
      intent: "prove setup can be reviewed before write and applied only after explicit confirmation",
      commands: [
        ...CHAT_SETUP_COMMAND_REFERENCE.proofCommands,
        CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND,
        "/setup plan --answers <answers.json> --json",
        "/setup apply --answers <answers.json> --yes --json",
        CHAT_SETUP_CHECK_COMMAND,
        CHAT_SETUP_VERIFY_COMMAND
      ],
      evidence: ["setup chat bootstrap receipt", "setup dry-run receipt", "setup apply receipt", "redacted smoke posture", "verification status"],
      safety: ["preview before write", "do not supply secret values as receipt evidence", "apply requires explicit confirmation"],
      verification: M1_ACCEPTANCE_WORKFLOW_VERIFICATION.bootstrap
    },
    {
      id: "orient",
      title: "Start chat and discover the operator surface",
      intent: "make command discovery and readiness visible before doing work",
      commands: ["omega chat", "/help --cheatsheet", "/commands --quickstart --json", "/models --json", "/readiness --json"],
      evidence: ["command cheatsheet", "quickstart command inventory", "model/provider catalog", "readiness receipt"],
      safety: ["no model turn for discovery", "readiness does not execute its runbook"],
      verification: M1_ACCEPTANCE_WORKFLOW_VERIFICATION.orient
    },
    {
      id: "inspect-organs",
      title: "Inspect framework organs from chat",
      intent: "inspect setup, model/provider choice, permissions, tools, MCP resources/prompts, integrations, skills, hooks, IDE posture, memory, realtime, health, context, and workflow without scattered docs",
      commands: [
        ...CHAT_SETUP_COMMAND_REFERENCE.routeInspectionCommands,
        "/models --json",
        "/permissions --json",
        "/capabilities --json",
        "/tools --json",
        ...CHAT_M1_TOOL_MCP_COMMAND_ONLY_INSPECTION_COMMANDS,
        "/memory --json",
        "/realtime --json",
        "/health --json",
        "/context --json",
        "/workflow context-diff --json"
      ],
      evidence: ["setup next steps", "permission posture", "tool/MCP no-live-probe receipts", "integration hooks/IDE posture", "memory transparency", "health id"],
      safety: ["no live network unless explicitly requested", "no secret reads", "no background work"],
      verification: M1_ACCEPTANCE_WORKFLOW_VERIFICATION["inspect-organs"]
    },
    {
      id: "first-task",
      title: "Do a normal coding task in chat",
      intent: "pin context, run a governed coding turn, verify locally, and review diff evidence",
      commands: ["/add <file>", "/map --json", "/code <task>", "/test [command]", "/diff --json"],
      evidence: ["pinned context", "workspace map", "model turn transcript", "test receipt", "diff receipt"],
      safety: ["sandbox and approval gates apply", "diff is reviewable", "recovery remains available"],
      verification: M1_ACCEPTANCE_WORKFLOW_VERIFICATION["first-task"]
    },
    {
      id: "team-lane",
      title: "Use bounded team help and merge through the main lane",
      intent: "prove background help is an inspectable artifact and merge remains governed",
      commands: ["/agents --json", "/society --json", ...CHAT_M1_TEAM_SOCIETY_COMMAND_ONLY_INSPECTION_COMMANDS, "/background researcher <task>", "/tasks --json", "/task <id> --json", "/cancel-task <id> --json", "/merge-task <id>"],
      evidence: ["agent roster", "society route posture", "parallel team plan", "task list", "task artifact", "merge receipt", "main-checkout edit evidence"],
      safety: ["research lanes stay artifact-only", "coder lanes use isolated worktrees when available", "merge routes through main governed turn"],
      verification: M1_ACCEPTANCE_WORKFLOW_VERIFICATION["team-lane"]
    },
    {
      id: "handoff",
      title: "Hand the durable session to another engineer",
      intent: "package context, readiness, release proof, session, and continuation commands",
      commands: ["/readiness --json", "/release --json", "/release run --json", "/release evidence --json", "/release package --json", "/release package-proof --json", "/release package-evidence --json", ...CHAT_MANUAL_HANDOFF_COMMANDS],
      evidence: ["context refs", "acceptance command queue", "release verification proof", "persisted release-run artifact", "release-run artifact inspection", "release package verdict", "final package proof", "persisted package-proof inspection", "release.handoffPackage first-release package commands", "handoff receipt", "resume command"],
      safety: ["no model turn", "no secret reads", "machine-readable receipts"],
      verification: M1_ACCEPTANCE_WORKFLOW_VERIFICATION.handoff
    }
  ],
  setupCommandReference: CHAT_SETUP_COMMAND_REFERENCE,
  releasePackageSequence: CHAT_SETUP_RELEASE_PACKAGE_SEQUENCE_REFERENCE,
  placeholders: M1_ACCEPTANCE_PLACEHOLDERS,
  acceptance: [
    "A fresh engineer can follow the guide from setup preview through durable handoff.",
    "Every inspection command is available from chat and has JSON evidence.",
    "Release package proof is inspected after persisted release-run evidence and before the final handoff package commands.",
    `First-release acceptance proof includes release.handoffPackage packageCommands: ${CHAT_MANUAL_HANDOFF_COMMANDS.join(", ")}.`,
    "The guide points to readiness commandQueue for blocker/runbook commands but never executes them."
  ],
  next: "/readiness --json"
};

const WORKFLOW_GUIDES: readonly ChatWorkflowGuide[] = [CONTEXT_TO_DIFF_GUIDE, M1_ACCEPTANCE_GUIDE];

export function createWorkflowGuideSlashCommand<Ctx>(
  input: WorkflowGuideSlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/workflow",
    aliases: ["/recipe", "/first-task", "/acceptance"],
    summary: "show reproducible terminal workflow recipes - /workflow [context-diff|m1]",
    acceptsArgs: true,
    source: "builtin",
    run: (line) => {
      const workflowCockpit = workflowGuideCockpit(input);
      const parsed = parseWorkflowGuideArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatWorkflowGuideError(line, parsed.token, parsed.args, parsed.json, workflowCockpit));
        return;
      }
      if (parsed.list) {
        writeOut(input.io, formatWorkflowGuideList(parsed.json, workflowCockpit));
        return;
      }
      const guide = parsed.guideId === "first-task"
        ? firstTaskGuideForWorkspace(input.workspaceRoot)
        : getWorkflowGuide(parsed.guideId);
      writeOut(input.io, formatWorkflowGuide(guide, parsed.json, workflowCockpit));
    }
  };
}

export function createWorkflowsSlashCommand<Ctx>(
  input: WorkflowGuideSlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/workflows",
    aliases: [],
    summary: "list saved workflows and their last runs; /workflows help to save or fix one",
    acceptsArgs: true,
    source: "builtin",
    run: (line) => {
      const workflowCockpit = workflowGuideCockpit(input);
      const parsed = parseWorkflowsArgs(line, input.json);
      if (!parsed.ok) {
        writeOut(input.io, formatWorkflowsError(line, parsed.token, parsed.args, parsed.json, workflowCockpit));
        return;
      }
      writeOut(input.io, formatWorkflows(parsed.json, workflowCockpit, input.getSavedWorkflows?.(), {
        help: parsed.help,
        tasks: input.getBackgroundTasks?.() ?? []
      }));
    }
  };
}

export function formatWorkflowGuide(guide: ChatWorkflowGuide, json: boolean, workflowCockpit?: ChatWorkflowCockpitSummary): string {
  if (json) {
    return `${JSON.stringify({
      workflowGuide: {
        ...guide,
        ...(workflowCockpit !== undefined ? { workflowCockpit } : {})
      }
    })}\n`;
  }
  return [
    "",
    `  workflow: ${guide.id}`,
    `    title          ${guide.title}`,
    `    receipt        ${guide.protocol}`,
    ...(workflowCockpit !== undefined ? [`    cockpit       ${formatWorkflowCockpitSummary(workflowCockpit)}`] : []),
    "    safety         guide only | no writes | no server start | no secret reads | no live network | no model turn",
    "    steps:",
    // OT-FIX-TUI-1-c: without OMEGA_MAINTAINER=1 the human guide leaves out every maintainer command (the steps'
    // commands and checks, the release sequence, verify and next); --json keeps them.
    ...(guide.starterTasks !== undefined
      ? ["    starter tasks:", ...guide.starterTasks.map((task) => `       ${task}`)]
      : []),
    ...guide.steps.flatMap((step, index) => [
      `    ${index + 1}. ${step.id} - ${step.title}`,
      `       intent    ${step.intent}`,
      ...offeredCommandLine("       commands  ", step.commands, " -> "),
      `       evidence  ${step.evidence.join(" | ")}`,
      `       safety    ${step.safety.join(" | ")}`,
      ...(step.verification !== undefined
        ? [
            ...offeredCommandLine("       verify   ", step.verification.evidenceCommands, " -> "),
            `       pass     ${step.verification.passCriteria.join(" | ")}`
          ]
        : [])
    ]),
    ...(guide.placeholders !== undefined && guide.placeholders.length > 0
      ? [
          "    placeholders:",
          ...guide.placeholders.map((placeholder) => `       ${placeholder.token.padEnd(14)} ${placeholder.description} source: ${placeholder.sourceCommands.join(" | ")} example: ${placeholder.example}`)
        ]
      : []),
    ...(guide.releasePackageSequence !== undefined
      ? offeredCommandLine("    release seq    ", [guide.releasePackageSequence.command, `${guide.releasePackageSequence.path} (${guide.releasePackageSequence.protocol})`], " -> ")
      : []),
    ...(guide.reviewLoop !== undefined
      ? [
          `    review loop    ${guide.reviewLoop.inspectCommand} -> ${guide.reviewLoop.sourceReceipt}`,
          `    write gate     ${guide.reviewLoop.writeGate}`,
          ...offeredCommandLine("    recover        ", guide.reviewLoop.recoverCommands, " -> "),
          ...offeredCommandLine("    verify         ", guide.reviewLoop.verifyCommands, " -> "),
          ...offeredCommandLine("    handoff        ", guide.reviewLoop.handoffCommands, " -> ")
        ]
      : []),
    "    acceptance:",
    ...guide.acceptance.map((item) => `       - ${item}`),
    ...offeredCommandLine("    next           ", [guide.next], " -> "),
    ""
  ].join("\n");
}

export function formatWorkflows(
  json: boolean,
  workflowCockpit?: ChatWorkflowCockpitSummary,
  savedWorkflows: readonly SavedWorkflowDescriptor[] = [],
  options: { readonly help?: boolean; readonly tasks?: readonly ChatBackgroundTask[] } = {}
): string {
  if (!json) {
    return options.help === true ? formatSavedWorkflowHelp() : formatSavedWorkflowInventory(savedWorkflows, options.tasks ?? []);
  }
  const savedInventory = savedWorkflows.map((descriptor) => ({
    command: descriptor.command,
    workflowId: descriptor.workflow.id,
    scope: descriptor.scope,
    summary: workflowApprovalDisplayText(descriptor.summary)
  }));
  const receipt = buildWorkflowsReceipt(savedInventory);
  return `${JSON.stringify({
    workflows: {
      ...receipt,
      ...(workflowCockpit !== undefined ? { workflowCockpit } : {})
    }
  })}\n`;
}

const SAVED_WORKFLOW_HELP_DOCS_URL = omegaDocsUrl("chat/background-tasks#save-and-fix-a-workflow");

/**
 * `/workflows help` in text: the saved-workflow tasks (save, run, follow, approve, read a failure, fix), each with the
 * command to run and the text chat prints, then one pointer to the setup guides (`/recipe list`, which runs in line
 * mode and the full-screen terminal), the full receipt (`/workflows --json`) and the docs section. Every line fits 80
 * columns and names no maintainer command, so OMEGA_MAINTAINER does not change it. Each row claims only what the code
 * prints: `/workflows` names the failed step only when one was recorded, a refusal from the background runtime has
 * no hint, and the loader skips a file without the `.workflow.json` suffix without a note.
 */
function formatSavedWorkflowHelp(): string {
  return [
    "",
    "  Saved workflows: save, run and fix",
    "  Save     .omega/workflows/<name>.workflow.json in this project, or",
    "           $OMEGA_HOME/workflows/<name>.workflow.json (default ~/.omega),",
    "           as the JSON that `omega workflow run` accepts; /exit and start",
    "           omega chat again to register /<name>",
    "  Run      /<name> [input] prints \"Started background workflow bg-1: ...\"",
    "  Follow   /task bg-1 shows steps and errors; /tasks lists every task",
    "  Approve  /workflow-approve bg-1 [--reject --reason <why>] decides one wait;",
    "           with several waits, /task bg-1 lists them: add --approval <id>",
    "  Failed   /workflows shows \"bg-1 failed\" (plus \"at <step>\" when known);",
    "           /task bg-1 shows the error",
    "  Refused  \"Workflow not started: /<name> (<reason>)\"; most add a fix hint",
    "  Fix      omega workflow validate <file> checks the JSON; then /exit, start",
    "           omega chat again and run /<name> [input]",
    "  Missing  omega chat --no-tui prints startup skip notes; with no note,",
    "           check the directory and the .workflow.json suffix",
    "  Setup guides: /recipe list; full receipt (JSON): /workflows --json",
    `  ${SAVED_WORKFLOW_HELP_DOCS_URL}`,
    ""
  ].join("\n");
}

function formatWorkflowGuideList(json: boolean, workflowCockpit?: ChatWorkflowCockpitSummary): string {
  const list = {
    protocol: "omega-chat-workflow-guide-list/v0",
    modelTurn: false,
    workflows: WORKFLOW_GUIDES.map((guide) => ({
      id: guide.id,
      title: guide.title,
      command: `/workflow ${guide.id === "context-to-diff" ? "context-diff" : "m1"} --json`
    })),
    ...(workflowCockpit !== undefined ? { workflowCockpit } : {})
  };
  if (json) {
    return `${JSON.stringify({ workflowGuides: list })}\n`;
  }
  return [
    "",
    "  workflow guides:",
    ...(workflowCockpit !== undefined ? [`    cockpit           ${formatWorkflowCockpitSummary(workflowCockpit)}`] : []),
    ...WORKFLOW_GUIDES.map((guide) => {
      const command = guide.id === "context-to-diff" ? "/workflow context-diff" : "/workflow m1";
      return `    ${guide.id.padEnd(18)} ${guide.title} - ${command}`;
    }),
    ""
  ].join("\n");
}

function workflowGuideCockpit(input: Pick<WorkflowGuideSlashCommandInput, "getLastWorkflowReceipt">): ChatWorkflowCockpitSummary | undefined {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? buildWorkflowCockpitSummary(receipt) : undefined;
}

function buildWorkflowsReceipt(savedWorkflows: readonly SavedWorkflowInventoryEntry[]): ChatWorkflowsReceipt {
  const categories: readonly ChatWorkflowsCategory[] = [
    {
      id: "first-run-setup",
      title: "First-run setup",
      purpose: "Load project instructions, then finish setup and auth posture before promising model work, app delivery, or release proof.",
      commands: ["/home", "/instructions --json", "/onboarding --json", "/setup next --json", "/setup questions --json", CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND, CHAT_SETUP_ANSWER_FILE_DRY_RUN_COMMAND, CHAT_SETUP_APPLY_COMMAND, CHAT_SETUP_CHECK_COMMAND, "/setup verify --json", "/terminal-setup --json", "/setup wizard"],
      next: ["/instructions --json", "/onboarding --json", CHAT_SETUP_BOOTSTRAP_WRITE_COMMAND, "/setup verify --json"],
      safety: ["command-only receipts", "answer-file and config writes require explicit confirmation", "no secrets in receipts"]
    },
    {
      id: "live-status",
      title: "Live status",
      purpose: "Inspect current turn, queue, activity, and recovery state before choosing the next action.",
      commands: ["/now --json", "/status --json", "/activity --json", "/queue --json"],
      next: ["/now --json", "/activity --json"],
      safety: ["no model turn", "no shell command", "no live network"]
    },
    {
      id: "manual-handoff",
      title: "Manual handoff",
      purpose: "Package context for manual paste and expose delivery boundaries without claiming backend delivery.",
      commands: CHAT_MANUAL_HANDOFF_COMMANDS,
      next: CHAT_MANUAL_HANDOFF_COMMANDS,
      safety: ["manual-paste delivery", "live app delivery requires external setup", "no OAuth or browser launch"]
    },
    {
      id: "release-readiness",
      title: "Release readiness",
      purpose: "Inspect ship checklist, readiness, persisted evidence, and package handoff receipts.",
      commands: ["/release checklist --json", "/readiness --json", "/release evidence --json", "/release package --json", "/release package-proof --json", "/release package-evidence --json"],
      next: ["/release checklist --json", "/readiness --json", "/release evidence --json"],
      safety: ["receipt-only until explicit release runner", "release runner skips unsafe/manual commands", "handoff omits secrets"]
    },
    {
      id: "actions",
      title: "Actions",
      purpose: "Choose after-turn shortcuts, context moves, local checks, and review/recovery commands.",
      commands: ["/actions --json", "/context next --json", "/test [command]", "/diff --json", "/undo --json", "/redo --json"],
      next: ["/actions --json", "/context next --json", "/diff --json"],
      safety: ["action list is command-only", "test command runs only when invoked separately", "diff/recovery visible"]
    },
    {
      id: "receipt-only-detail",
      title: "Receipt-only detail",
      purpose: "Inspect deeper local capabilities and team posture only when needed; backend-heavy launch commands stay out of the default path.",
      commands: ["/commands --json", "/workflow list --json", "/workflow m1 --json", "/capabilities --json", "/agents --json", "/society plan --json", "/tasks --json"],
      next: ["/commands --json", "/workflow m1 --json", "/tasks --json"],
      safety: ["receipt-only by default", "model-backed planning requires explicit prompt commands", "background launch commands are omitted from the default release-v1 path"]
    }
  ];
  return {
    protocol: "omega-chat-workflows/v0",
    command: "/workflows --json",
    sourceCommands: [
      "/workflow list --json",
      "/workflow context-diff --json",
      "/workflow m1 --json",
      "/todos --json",
      "/tasks --json",
      "/readiness --json"
    ],
    status: "ready",
    modelTurn: false,
    guides: WORKFLOW_GUIDES.map((guide) => ({
      id: guide.id,
      title: guide.title,
      command: `/workflow ${guide.id === "context-to-diff" ? "context-diff" : "m1"} --json`,
      stepCount: guide.steps.length,
      next: guide.next
    })),
    ...(savedWorkflows.length > 0 ? { savedWorkflows } : {}),
    reviewLoop: CONTEXT_TO_DIFF_REVIEW_LOOP,
    categories,
    next: CHAT_COMMAND_RELEASE_V1_NEXT_COMMANDS,
    safety: {
      receiptOnly: true,
      runsCommands: false,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

function parseWorkflowGuideArgs(
  line: string,
  globalJson: boolean
): { readonly ok: true; readonly json: boolean; readonly list: boolean; readonly guideId: ChatWorkflowGuide["id"] } | { readonly ok: false; readonly json: boolean; readonly token: string; readonly args: string } {
  const token = slashToken(line) || "/workflow";
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const positional: string[] = [];
  for (const arg of args) {
    if (arg === "--json") {
      continue;
    }
    if (arg.startsWith("--")) {
      return invalidWorkflowGuideArgs(line, args, json);
    }
    positional.push(arg.toLowerCase());
  }
  if (positional.length === 0) {
    return {
      ok: true,
      json,
      list: false,
      guideId: token === "/acceptance" ? "m1-acceptance" : token === "/first-task" ? "first-task" : "context-to-diff"
    };
  }
  if (positional.length === 1 && ["list", "ls"].includes(positional[0]!)) {
    return { ok: true, json, list: true, guideId: "context-to-diff" };
  }
  if (positional.length === 1 && (WORKFLOW_GUIDE_ALIASES.contextToDiff as readonly string[]).includes(positional[0]!)) {
    return { ok: true, json, list: false, guideId: "context-to-diff" };
  }
  if (positional.length === 1 && (WORKFLOW_GUIDE_ALIASES.firstTask as readonly string[]).includes(positional[0]!)) {
    return { ok: true, json, list: false, guideId: "first-task" };
  }
  if (positional.length === 1 && (WORKFLOW_GUIDE_ALIASES.m1Acceptance as readonly string[]).includes(positional[0]!)) {
    return { ok: true, json, list: false, guideId: "m1-acceptance" };
  }
  return invalidWorkflowGuideArgs(line, args, json);
}

function parseWorkflowsArgs(
  line: string,
  globalJson: boolean
): { readonly ok: true; readonly json: boolean; readonly help: boolean } | { readonly ok: false; readonly json: boolean; readonly token: string; readonly args: string } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const extras = args.filter((arg) => arg !== "--json");
  const help = extras.length === 1 && extras[0] === "help";
  if (extras.length === 0 || help) {
    return { ok: true, json, help };
  }
  return {
    ok: false,
    json,
    token: slashToken(line) || "/workflows",
    args: args.join(" ")
  };
}

function getWorkflowGuide(id: ChatWorkflowGuide["id"]): ChatWorkflowGuide {
  return WORKFLOW_GUIDES.find((guide) => guide.id === id) ?? CONTEXT_TO_DIFF_GUIDE;
}

function invalidWorkflowGuideArgs(
  line: string,
  args: readonly string[],
  json: boolean
): { readonly ok: false; readonly json: boolean; readonly token: string; readonly args: string } {
  return {
    ok: false,
    json,
    token: slashToken(line) || "/workflow",
    args: args.join(" ")
  };
}

function formatWorkflowGuideError(
  line: string,
  token: string,
  args: string,
  json: boolean,
  workflowCockpit?: ChatWorkflowCockpitSummary
): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token,
    reason: "invalid-arguments",
    args,
    valid: ["context-diff", "first-task", "m1", "acceptance", "list"],
    examples: ["/workflow context-diff", "/workflow m1 --json", "/acceptance --json", "/workflow list --json", "/first-task --json"],
    ...(workflowCockpit !== undefined ? { workflowCockpit } : {})
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} accepts context-diff, first-task, m1, acceptance, or list.`,
    ...(workflowCockpit !== undefined ? [`  Cockpit: ${formatWorkflowCockpitSummary(workflowCockpit)}`] : []),
    "  Try: /workflow m1 --json",
    ""
  ].join("\n");
}

function formatWorkflowsError(
  line: string,
  token: string,
  args: string,
  json: boolean,
  workflowCockpit?: ChatWorkflowCockpitSummary
): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token,
    reason: "invalid-arguments",
    args,
    valid: ["--json", "help"],
    examples: ["/workflows --json", "/workflows help", "/workflow list --json", "/workflow m1 --json"],
    ...(workflowCockpit !== undefined ? { workflowCockpit } : {})
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} only accepts --json and help.`,
    ...(workflowCockpit !== undefined ? [`  Cockpit: ${formatWorkflowCockpitSummary(workflowCockpit)}`] : []),
    "  Try: /workflows help or /workflows --json",
    ""
  ].join("\n");
}

function formatSavedWorkflowInventory(
  inventory: readonly SavedWorkflowDescriptor[],
  tasks: readonly ChatBackgroundTask[]
): string {
  return [
    "",
    "  Saved workflows:",
    ...(inventory.length === 0
      ? [
        "    No saved workflows. Save one at .omega/workflows/<name>.workflow.json,",
        "    restart omega chat, then run /<name>."
      ]
      : inventory.flatMap((descriptor) => [
        `    ${descriptor.command} · ${workflowApprovalDisplayText(descriptor.summary)}`,
        `      run       ${descriptor.command} [input]`,
        `      last run  ${formatSavedWorkflowLastRun(descriptor, tasks)}`
      ])),
    "  Save, run or fix a saved workflow: /workflows help",
    ""
  ].join("\n");
}

function formatSavedWorkflowLastRun(descriptor: SavedWorkflowDescriptor, tasks: readonly ChatBackgroundTask[]): string {
  let latest: ChatBackgroundTask | undefined;
  let latestStartedAt = -Infinity;
  for (const task of tasks) {
    const ref = task.workflowRun;
    if (ref?.command !== descriptor.command || ref.workflowPath !== descriptor.path || ref.scope !== descriptor.scope) continue;
    const timestamp = Date.parse(task.startedAt);
    const startedAt = Number.isNaN(timestamp) ? -Infinity : timestamp;
    if (startedAt >= latestStartedAt) {
      latest = task;
      latestStartedAt = startedAt;
    }
  }
  const ref = latest?.workflowRun;
  if (latest === undefined || ref === undefined) return "no run in this session";
  const { id, status } = latest;
  const steps = ref.progress?.steps ?? [];
  const approvals = ref.approvals ?? [];
  const approval = ref.phase === "waiting" ? approvals[0] : undefined;
  const waiting = approval === undefined ? undefined
    : `waiting for approval: ${workflowLaneApprovalLabel(approval, workflowApprovalDisplayText)}${approvals.length > 1 ? ` (+${approvals.length - 1})` : ""}`;
  if (status === "cancelled" || status === "stale") {
    return waiting === undefined ? `${id} ${status}` : `${id} ${status} — stored run ${waiting}`;
  }
  if (status === "failed" || ref.phase === "failed") {
    const failed = steps.find((step) => step.state === "failed");
    return failed === undefined ? `${id} failed` : `${id} failed at ${workflowApprovalDisplayText(failed.label?.trim() || failed.nodeId)}`;
  }
  switch (ref.phase) {
    case "running":
      return steps.length > 0 ? `${id} running ${workflowLaneSettledSteps(steps)}/${steps.length} steps` : `${id} running`;
    case "waiting": {
      if (waiting === undefined) return `${id} waiting for input`;
      const next = status !== "running" ? "" : approvals.length > 1 ? ` — see /task ${id}` : ` — /workflow-approve ${id}`;
      return `${id} ${waiting}${next}`;
    }
    case "succeeded":
      return `${id} done`;
  }
}
