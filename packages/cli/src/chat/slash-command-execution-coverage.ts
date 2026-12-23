import type { ChatCommandPaletteRecord } from "./command-palette.js";
// TUI-B09: a scenario for a command the menus leave out on purpose (retired, or maintainer-only) is not "missing".
import { isUnlistedByDesignCommand } from "./command-retirement.js";

export interface ChatSlashCommandExecutionScenario {
  readonly command: string;
  readonly invocation: string;
  readonly reason: "canonical" | "alias";
  readonly canonicalName: string;
}

export type ChatSlashModelBackedExecutionExpectation =
  | "queues-model-turn"
  | "queues-next-turn"
  | "runs-model-workflow"
  | "runs-workflow-receipt";

export interface ChatSlashModelBackedExecutionScenario {
  readonly command: string;
  readonly invocation: string;
  readonly expectation: ChatSlashModelBackedExecutionExpectation;
  readonly receiptPath?: readonly string[];
  readonly protocol?: string;
  readonly requiredPaths?: readonly (readonly string[])[];
  readonly falsePaths?: readonly (readonly string[])[];
}

type ChatSlashModelBackedExecutionScenarioEntry =
  | ChatSlashModelBackedExecutionScenario
  | readonly ChatSlashModelBackedExecutionScenario[];

export type ChatSlashInvalidArgumentReason =
  | "invalid-arguments"
  | "missing-arguments"
  | "unexpected-arguments"
  /** OT-FIX-TUI-2 — a setting line mode cannot honour (vim keys); the error names what does. */
  | "full-screen-terminal-only"
  /** `/diff <path>` names a file with no recorded agent edit. */
  | "path-not-found";

export type ChatSlashInvalidArgumentFamily =
  | "core"
  | "inspect"
  | "queue"
  | "session"
  | "diff"
  | "process"
  | "terminal"
  | "capability"
  | "context"
  | "memory"
  | "model"
  | "realtime"
  | "workflow"
  | "recovery"
  | "task-distribution"
  | "society"
  | "delivery"
  | "handoff"
  | "operator"
  | "safety";

export interface ChatSlashInvalidArgumentScenario {
  readonly command: string;
  readonly invocation: string;
  readonly reason: ChatSlashInvalidArgumentReason;
  readonly family: ChatSlashInvalidArgumentFamily;
  readonly errorToken?: string;
}

export type ChatSlashWorkflowCockpitFamily =
  | "inspect"
  | "terminal"
  | "capability"
  | "context"
  | "memory"
  | "workflow"
  | "recovery"
  | "task-distribution"
  | "society"
  | "session"
  | "delivery"
  | "process";

export type ChatSlashWorkflowCockpitField = "workflow" | "workflowCockpit";

export interface ChatSlashWorkflowCockpitScenario {
  readonly command: string;
  readonly invocation: string;
  readonly family: ChatSlashWorkflowCockpitFamily;
  readonly outputKey: string;
  readonly receiptPath?: readonly string[];
  readonly field: ChatSlashWorkflowCockpitField;
}

export type ChatSlashJsonReceiptFamily =
  | "core"
  | "setup"
  | "readiness"
  | "release"
  | "session"
  | "diff"
  | "inspect"
  | "queue"
  | "terminal"
  | "capability"
  | "context"
  | "memory"
  | "model"
  | "cost"
  | "realtime"
  | "workflow"
  | "recovery"
  | "task-distribution"
  | "society"
  | "delivery"
  | "handoff"
  | "operator"
  | "safety";

export interface ChatSlashJsonReceiptScenario {
  readonly command: string;
  readonly invocation: string;
  readonly family: ChatSlashJsonReceiptFamily;
  readonly receiptPath: readonly string[];
  readonly protocol: string;
  readonly requiredPaths: readonly (readonly string[])[];
  readonly falsePaths?: readonly (readonly string[])[];
}

export interface ChatSlashCommandExecutionCoverage {
  readonly protocol: "omega-chat-slash-command-execution-coverage/v0";
  readonly releaseGate: "REL2-slash-command-execution";
  readonly commandOnly: {
    readonly commands: number;
    readonly scenarios: number;
  };
  readonly modelBacked: {
    readonly commands: number;
    readonly scenarios: number;
    readonly receiptValidated: {
      readonly commands: number;
      readonly scenarios: number;
      readonly protocols: readonly string[];
    };
    readonly missing: readonly string[];
    readonly nativeOnly: readonly string[];
  };
  readonly invalidArguments: {
    readonly commands: number;
    readonly scenarios: number;
    readonly families: readonly ChatSlashInvalidArgumentFamily[];
    readonly missing: readonly string[];
  };
  readonly workflowCockpit: {
    readonly commands: number;
    readonly scenarios: number;
    readonly families: readonly ChatSlashWorkflowCockpitFamily[];
    readonly missing: readonly string[];
  };
  readonly jsonReceipts: {
    readonly commands: number;
    readonly scenarios: number;
    readonly families: readonly ChatSlashJsonReceiptFamily[];
    readonly missing: readonly string[];
  };
  readonly scenarios: readonly ChatSlashCommandExecutionScenario[];
  readonly modelBackedScenarios: readonly ChatSlashModelBackedExecutionScenario[];
  readonly invalidArgumentScenarios: readonly ChatSlashInvalidArgumentScenario[];
  readonly workflowCockpitScenarios: readonly ChatSlashWorkflowCockpitScenario[];
  readonly jsonReceiptScenarios: readonly ChatSlashJsonReceiptScenario[];
  readonly excludedNativeControls: readonly string[];
  readonly excludedModelBacked: readonly string[];
}

const TUI_NATIVE_ONLY_COMMANDS = new Set(["/stop", "/exit"]);
const TUI_NATIVE_ONLY_MODEL_BACKED_COMMANDS = new Set(["/correct"]);

const MODEL_BACKED_SCENARIOS: Readonly<Record<string, ChatSlashModelBackedExecutionScenarioEntry>> = {
  "/ask": { command: "/ask", invocation: "/ask explain the parser bridge", expectation: "queues-model-turn" },
  "/code": { command: "/code", invocation: "/code add parser bridge coverage", expectation: "queues-model-turn" },
  "/architect": { command: "/architect", invocation: "/architect design parser bridge coverage", expectation: "queues-model-turn" },
  "/commit": { command: "/commit", invocation: "/commit checkpoint model-backed slash coverage", expectation: "queues-model-turn" },
  "/branch": { command: "/branch", invocation: "/branch feature/chat-slash-coverage", expectation: "queues-model-turn" },
  "/btw": {
    command: "/btw",
    invocation: "/btw what does the parser bridge do? --json",
    expectation: "runs-model-workflow",
    receiptPath: ["sideAnswer"],
    protocol: "omega-chat-side-question/v0",
    requiredPaths: [["question"], ["answer"], ["addedToHistory"]],
    falsePaths: [["addedToHistory"]],
  },
  "/review": { command: "/review", invocation: "/review src/chat", expectation: "queues-model-turn" },
  "/code-review": { command: "/code-review", invocation: "/code-review src/chat", expectation: "queues-model-turn" },
  "/security-review": { command: "/security-review", invocation: "/security-review src/chat", expectation: "queues-model-turn" },
  "/simplify": { command: "/simplify", invocation: "/simplify src/chat", expectation: "queues-model-turn" },
  "/load": { command: "/load", invocation: "/load prompt.txt --json", expectation: "queues-next-turn" },
  "/import": { command: "/import", invocation: "/import prompt.txt --json", expectation: "queues-next-turn" },
  "/plan": { command: "/plan", invocation: "/plan wire elastic society coverage --json", expectation: "runs-model-workflow" },
  "/compact": { command: "/compact", invocation: "/compact --dry-run --json", expectation: "runs-workflow-receipt" },
  "/retry": { command: "/retry", invocation: "/retry", expectation: "queues-model-turn" },
  "/background": {
    command: "/background",
    invocation: "/background researcher inspect parser coverage --json",
    expectation: "runs-workflow-receipt",
    receiptPath: ["background"],
    protocol: "omega-chat-background-lane/v0",
    requiredPaths: [["ok"], ["id"], ["agent"], ["task"], ["status"], ["scope"]],
  },
  "/deep-research": {
    command: "/deep-research",
    invocation: "/deep-research which parser is faster --json",
    expectation: "runs-workflow-receipt",
    receiptPath: ["background"],
    protocol: "omega-chat-background-lane/v0",
    requiredPaths: [["ok"], ["id"], ["agent"], ["task"], ["status"], ["scope"]],
  },
  "/task-tree": [
    {
      command: "/task-tree",
      invocation: "/task-tree run wire parser coverage --route elastic --json",
      expectation: "runs-workflow-receipt",
      receiptPath: ["taskTree"],
      protocol: "omega-chat-task-tree-operator-run/v0",
      requiredPaths: [["mode"], ["command"], ["task"], ["route"], ["tool"], ["toolAvailable"], ["persistedReceipts"], ["receiptCount"], ["execution"], ["safety"], ["nextActions"]],
      falsePaths: [["execution", "chatTurnQueued"], ["safety", "directShell"], ["safety", "directWrites"], ["safety", "liveNetwork"]],
    },
    {
      command: "/task-tree",
      invocation: "/task-tree drive --route elastic --wait-ms 50 --max-steps 2 --max-launches 1 --json",
      expectation: "runs-workflow-receipt",
      receiptPath: ["taskTree"],
      protocol: "omega-chat-task-tree-operator-drive/v0",
      requiredPaths: [["mode"], ["command"], ["selector"], ["route"], ["tool"], ["toolAvailable"], ["receiptCount"], ["execution"], ["safety"], ["nextActions"]],
      falsePaths: [["execution", "chatTurnQueued"], ["safety", "directShell"], ["safety", "directWrites"], ["safety", "liveNetwork"]],
    },
  ],
  "/resume-task": {
    command: "/resume-task",
    invocation: "/resume-task bg-1 --json",
    expectation: "runs-workflow-receipt",
    receiptPath: ["resumeTask"],
    protocol: "omega-chat-background-lane/v0",
    requiredPaths: [["ok"], ["id"], ["reason"]],
  },
  "/continue-task": {
    command: "/continue-task",
    invocation: "/continue-task bg-1 hello --json",
    expectation: "runs-workflow-receipt",
    receiptPath: ["continueTask"],
    protocol: "omega-chat-background-lane/v0",
    requiredPaths: [["ok"], ["id"], ["reason"]],
  },
  "/workflow-approve": {
    command: "/workflow-approve",
    invocation: "/workflow-approve bg-1 --json",
    expectation: "runs-workflow-receipt",
    receiptPath: ["workflowApprove"],
    protocol: "omega-chat-saved-workflow/v1",
    requiredPaths: [["ok"], ["id"], ["reason"]],
  },
  "/merge-task": {
    command: "/merge-task",
    invocation: "/merge-task bg-1 --json",
    expectation: "runs-workflow-receipt",
    receiptPath: ["mergeTask"],
    protocol: "omega-chat-background-lane/v0",
    requiredPaths: [["ok"], ["id"], ["reason"]],
  },
  "/delegate": {
    command: "/delegate",
    invocation: "/delegate researcher inspect parser coverage --json",
    expectation: "runs-model-workflow",
    receiptPath: ["delegate"],
    protocol: "omega-chat-delegate/v0",
    requiredPaths: [["ok"], ["status"], ["target"], ["task"], ["transcriptPersisted"], ["mainModelTurn"], ["delegatedModelTurn"]],
    falsePaths: [["mainModelTurn"]],
  },
};

const INVALID_ARGUMENT_SCENARIOS: readonly ChatSlashInvalidArgumentScenario[] = [
  { command: "/home", invocation: "/home extra --json", reason: "unexpected-arguments", family: "core" },
  { command: "/now", invocation: "/now extra --json", reason: "unexpected-arguments", family: "core" },
  { command: "/cost", invocation: "/cost extra --json", reason: "unexpected-arguments", family: "core" },
  { command: "/status", invocation: "/status extra --json", reason: "unexpected-arguments", family: "inspect" },
  { command: "/activity", invocation: "/activity extra --json", reason: "unexpected-arguments", family: "inspect" },
  { command: "/queue", invocation: "/queue unknown --json", reason: "unexpected-arguments", family: "queue" },
  { command: "/actions", invocation: "/actions extra --json", reason: "unexpected-arguments", family: "queue" },
  { command: "/sessions", invocation: "/sessions extra --json", reason: "unexpected-arguments", family: "session" },
  { command: "/new", invocation: "/new extra --json", reason: "unexpected-arguments", family: "session" },
  { command: "/fork", invocation: "/fork a b --json", reason: "invalid-arguments", family: "session" },
  { command: "/delete", invocation: "/delete --json", reason: "missing-arguments", family: "session" },
  { command: "/export", invocation: "/export a b --json", reason: "invalid-arguments", family: "session" },
  { command: "/diff", invocation: "/diff missing.txt --json", reason: "path-not-found", family: "diff" },
  { command: "/ps", invocation: "/ps extra --json", reason: "unexpected-arguments", family: "process" },
  { command: "/terminal-setup", invocation: "/terminal-setup bad --json", reason: "invalid-arguments", family: "terminal" },
  { command: "/theme", invocation: "/theme neon --json", reason: "invalid-arguments", family: "terminal" },
  { command: "/statusline", invocation: "/statusline maybe --json", reason: "invalid-arguments", family: "terminal" },
  // OT-FIX-TUI-2: line mode has no vim editing, so every /keymap and /vim value is refused by name.
  { command: "/keymap", invocation: "/keymap vim --json", reason: "full-screen-terminal-only", family: "terminal" },
  { command: "/vim", invocation: "/vim on --json", reason: "full-screen-terminal-only", family: "terminal" },
  { command: "/tools", invocation: "/tools --source --json", reason: "invalid-arguments", family: "capability" },
  { command: "/capabilities", invocation: "/capabilities extra --json", reason: "invalid-arguments", family: "capability" },
  { command: "/mcp", invocation: "/mcp --bad --json", reason: "invalid-arguments", family: "capability" },
  { command: "/skills", invocation: "/skills extra --json", reason: "invalid-arguments", family: "capability" },
  { command: "/context", invocation: "/context bogus --json", reason: "invalid-arguments", family: "context" },
  { command: "/add", invocation: "/add --json", reason: "missing-arguments", family: "context" },
  { command: "/map", invocation: "/map --query --json", reason: "invalid-arguments", family: "context" },
  { command: "/memory", invocation: "/memory search --json", reason: "missing-arguments", family: "memory" },
  { command: "/memory", invocation: "/memory ops --json", reason: "missing-arguments", family: "memory" },
  { command: "/memory", invocation: "/audit --json", reason: "missing-arguments", family: "memory", errorToken: "/audit" },
  { command: "/memory", invocation: "/rollback --json", reason: "missing-arguments", family: "memory", errorToken: "/rollback" },
  { command: "/memory", invocation: "/forget --json", reason: "missing-arguments", family: "memory", errorToken: "/forget" },
  { command: "/model", invocation: "/model alpha beta --json", reason: "invalid-arguments", family: "model" },
  { command: "/models", invocation: "/models extra --json", reason: "invalid-arguments", family: "model" },
  { command: "/realtime", invocation: "/realtime attach --json", reason: "missing-arguments", family: "realtime" },
  { command: "/ask", invocation: "/ask --json", reason: "missing-arguments", family: "workflow" },
  { command: "/code", invocation: "/code --json", reason: "missing-arguments", family: "workflow" },
  { command: "/architect", invocation: "/architect --json", reason: "missing-arguments", family: "workflow" },
  { command: "/plan", invocation: "/plan --json", reason: "missing-arguments", family: "workflow" },
  { command: "/branch", invocation: "/branch --json", reason: "missing-arguments", family: "workflow" },
  { command: "/retry", invocation: "/retry extra --json", reason: "invalid-arguments", family: "recovery" },
  { command: "/compact", invocation: "/compact --keep nope --json", reason: "invalid-arguments", family: "recovery" },
  { command: "/background", invocation: "/background researcher --json", reason: "missing-arguments", family: "task-distribution" },
  { command: "/resume-task", invocation: "/resume-task --json", reason: "missing-arguments", family: "task-distribution" },
  { command: "/continue-task", invocation: "/continue-task --json", reason: "missing-arguments", family: "task-distribution" },
  { command: "/continue-task", invocation: "/continue-task bg-1 --json", reason: "missing-arguments", family: "task-distribution" },
  { command: "/cancel-task", invocation: "/cancel-task --json", reason: "missing-arguments", family: "task-distribution" },
  { command: "/merge-task", invocation: "/merge-task --json", reason: "missing-arguments", family: "task-distribution" },
  { command: "/task", invocation: "/task bg-1 extra --json", reason: "unexpected-arguments", family: "task-distribution" },
  { command: "/task-tree", invocation: "/task-tree run --json", reason: "missing-arguments", family: "task-distribution" },
  { command: "/task-tree", invocation: "/task-tree drive --json --route nope", reason: "unexpected-arguments", family: "task-distribution" },
  { command: "/society", invocation: "/society unknown --json", reason: "unexpected-arguments", family: "society" },
  { command: "/society", invocation: "/society schedule-plan --schedule-id nightly --json", reason: "missing-arguments", family: "society" },
  { command: "/delegate", invocation: "/delegate --json", reason: "missing-arguments", family: "society" },
  { command: "/channels", invocation: "/channels extra --json", reason: "unexpected-arguments", family: "delivery" },
  { command: "/notifications", invocation: "/notifications extra --json", reason: "unexpected-arguments", family: "delivery" },
  { command: "/copy", invocation: "/copy one two --json", reason: "unexpected-arguments", family: "handoff" },
  { command: "/last", invocation: "/last extra --json", reason: "invalid-arguments", family: "handoff" },
  { command: "/paste", invocation: "/paste extra --json", reason: "unexpected-arguments", family: "handoff" },
  { command: "/raw", invocation: "/raw maybe --json", reason: "invalid-arguments", family: "operator" },
  { command: "/verbose", invocation: "/verbose maybe --json", reason: "invalid-arguments", family: "operator" },
  { command: "/effort", invocation: "/effort impossible --json", reason: "invalid-arguments", family: "operator" },
  { command: "/sandbox-add-read-dir", invocation: "/sandbox-add-read-dir --json", reason: "invalid-arguments", family: "safety" },
  { command: "/approve", invocation: "/approve revoke --json", reason: "invalid-arguments", family: "safety" },
];

const WORKFLOW_COCKPIT_SCENARIOS: readonly ChatSlashWorkflowCockpitScenario[] = [
  { command: "/status", invocation: "/status --json", family: "inspect", outputKey: "status", receiptPath: ["status", "cockpit"], field: "workflow" },
  { command: "/activity", invocation: "/activity --json", family: "inspect", outputKey: "activity", field: "workflow" },
  { command: "/terminal-setup", invocation: "/terminal-setup --json", family: "terminal", outputKey: "terminalSetup", field: "workflow" },
  { command: "/theme", invocation: "/theme plain --json", family: "terminal", outputKey: "theme", field: "workflow" },
  { command: "/tools", invocation: "/tools --json", family: "capability", outputKey: "tools", receiptPath: [], field: "workflow" },
  { command: "/capabilities", invocation: "/capabilities --json", family: "capability", outputKey: "capabilities", field: "workflow" },
  { command: "/mcp", invocation: "/mcp --json", family: "capability", outputKey: "mcp", field: "workflow" },
  { command: "/context", invocation: "/context --json", family: "context", outputKey: "context", field: "workflow" },
  { command: "/context", invocation: "/context next --json", family: "context", outputKey: "contextNext", field: "workflow" },
  { command: "/memory", invocation: "/memory --json", family: "memory", outputKey: "memory", receiptPath: [], field: "workflow" },
  { command: "/workflows", invocation: "/workflows --json", family: "workflow", outputKey: "workflows", field: "workflowCockpit" },
  { command: "/workflow", invocation: "/workflow list --json", family: "workflow", outputKey: "workflowGuides", field: "workflowCockpit" },
  { command: "/verify", invocation: "/verify release --json", family: "workflow", outputKey: "verify", field: "workflow" },
  { command: "/compact", invocation: "/compact --dry-run --json", family: "recovery", outputKey: "compact", field: "workflow" },
  { command: "/retry", invocation: "/retry --json", family: "recovery", outputKey: "retry", field: "workflow" },
  { command: "/task-tree", invocation: "/task-tree --json", family: "task-distribution", outputKey: "taskTree", field: "workflow" },
  { command: "/society", invocation: "/society --json", family: "society", outputKey: "society", field: "workflow" },
  { command: "/agents", invocation: "/agents --json", family: "society", outputKey: "agents", field: "workflow" },
  { command: "/history", invocation: "/history --json", family: "session", outputKey: "history", field: "workflow" },
  { command: "/export", invocation: "/export --json", family: "session", outputKey: "export", field: "workflow" },
  { command: "/channels", invocation: "/channels --json", family: "delivery", outputKey: "channels", field: "workflow" },
  { command: "/notifications", invocation: "/notifications --json", family: "delivery", outputKey: "notifications", field: "workflow" },
  { command: "/ps", invocation: "/ps --json", family: "process", outputKey: "ps", field: "workflow" },
];

const JSON_RECEIPT_SCENARIOS: readonly ChatSlashJsonReceiptScenario[] = [
  {
    command: "/setup",
    invocation: "/setup --json",
    family: "setup",
    receiptPath: ["setup"],
    protocol: "omega-chat-setup-status/v0",
    requiredPaths: [["command"], ["status"], ["bridge"], ["firstRunSummary"], ["launchpad"], ["safety"], ["commands"], ["next"]],
    falsePaths: [["safety", "writes"], ["safety", "startsServer"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "modelTurn"]],
  },
  {
    command: "/setup",
    invocation: "/setup next --json",
    family: "setup",
    receiptPath: ["setupNext"],
    protocol: "omega-chat-setup-next/v0",
    requiredPaths: [["command"], ["inventory"], ["commandReference"], ["firstRunSummary"], ["firstRunPath"], ["bridge"], ["firstRunChecklist"], ["safety"], ["steps"], ["next"]],
    falsePaths: [["safety", "writes"], ["safety", "startsServer"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "modelTurn"]],
  },
  {
    command: "/setup",
    invocation: "/setup progress --json",
    family: "setup",
    receiptPath: ["setupProgress"],
    protocol: "omega-chat-setup-progress/v0",
    requiredPaths: [["required"], ["actionPlan"], ["guidedPath"], ["setupHealth"], ["firstRunSummary"], ["backendBoundaryPolicy"], ["commandReference"], ["receipts"], ["safety"], ["next"]],
    falsePaths: [["modelTurn"], ["safety", "writes"], ["safety", "startsServer"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "modelTurn"]],
  },
  {
    command: "/setup",
    invocation: "/setup questions --json",
    family: "setup",
    receiptPath: ["setupQuestions"],
    protocol: "omega-chat-setup-questions/v0",
    requiredPaths: [["inventory"], ["answersShape"], ["headlessCommand"], ["answerFileBootstrap"], ["configurationGuide"], ["answersTemplate"], ["questions"], ["questionGroups"], ["safety"], ["next"]],
    falsePaths: [["safety", "writes"], ["safety", "startsServer"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "modelTurn"]],
  },
  {
    command: "/setup",
    invocation: "/setup bootstrap --json",
    family: "setup",
    receiptPath: ["setupBootstrap"],
    protocol: "omega-chat-setup-bootstrap/v0",
    requiredPaths: [["command"], ["inventory"], ["target"], ["status"], ["answerFile"], ["commands"], ["nextCommands"], ["releasePackageSequence"], ["configurationGuide"], ["safety"], ["next"]],
    falsePaths: [["wrote"], ["safety", "writes"], ["safety", "writeRequested"], ["safety", "writesAnswerFile"], ["safety", "writesProjectConfig"], ["safety", "startsServer"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "modelTurn"], ["safety", "secretValues"]],
  },
  {
    command: "/setup",
    invocation: "/setup plan --json",
    family: "setup",
    receiptPath: ["setupPlan"],
    protocol: "omega-chat-setup-plan/v0",
    requiredPaths: [["writes"], ["proposedConfig"], ["diff"], ["checks"], ["next"]],
    falsePaths: [["writes"]],
  },
  {
    command: "/setup",
    invocation: "/setup check --json",
    family: "setup",
    receiptPath: ["setupCheck"],
    protocol: "omega-chat-setup-check/v0",
    requiredPaths: [["status"], ["project"], ["workspace"], ["configPath"], ["backend"], ["model"], ["checks"], ["next"]],
  },
  {
    command: "/setup",
    invocation: "/setup verify --json",
    family: "setup",
    receiptPath: ["setupVerify"],
    protocol: "omega-chat-setup-verify/v0",
    requiredPaths: [["status"], ["project"], ["workspace"], ["configPath"], ["backend"], ["model"], ["checks"], ["next"]],
  },
  {
    command: "/setup",
    invocation: "/setup smoke --json",
    family: "setup",
    receiptPath: ["setupSmoke"],
    protocol: "omega-chat-setup-smoke/v0",
    requiredPaths: [["status"], ["project"], ["workspace"], ["backend"], ["model"], ["checks"], ["next"]],
  },
  {
    command: "/readiness",
    invocation: "/readiness --json",
    family: "readiness",
    receiptPath: ["readiness"],
    protocol: "omega-chat-m1-readiness/v0",
    requiredPaths: [["components"], ["checks"], ["acceptanceRun"], ["completion"], ["routeCoverage"], ["slashCommandCoverage"], ["safety"], ["next"]],
    falsePaths: [["modelTurn"], ["safety", "writes"], ["safety", "startsServer"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "modelTurn"]],
  },
  {
    command: "/components",
    invocation: "/components --json",
    family: "readiness",
    receiptPath: ["componentRoutes"],
    protocol: "omega-chat-m1-route-coverage/v0",
    requiredPaths: [["coverage"], ["releaseManifest"], ["bridgeCoverage"], ["operatorSummary"], ["workflow"], ["groups"], ["safety"], ["next"]],
    falsePaths: [["safety", "runsCommands"], ["safety", "writes"], ["safety", "startsServer"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "modelTurn"]],
  },
  {
    command: "/progress",
    invocation: "/progress --json",
    family: "readiness",
    receiptPath: ["progress"],
    protocol: "omega-chat-m1-completion/v0",
    requiredPaths: [["requiredChecks"], ["acceptance"], ["blockers"], ["commandQueue"], ["bridge"], ["safety"], ["next"]],
    falsePaths: [["safety", "writes"], ["safety", "startsServer"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "modelTurn"]],
  },
  {
    command: "/todos",
    invocation: "/todos --json",
    family: "readiness",
    receiptPath: ["todos"],
    protocol: "omega-chat-todos/v0",
    requiredPaths: [["sourceCommands"], ["counts"], ["requiredChecks"], ["acceptance"], ["blockers"], ["items"], ["commandQueue"], ["safety"], ["next"]],
    falsePaths: [["safety", "runsCommands"], ["safety", "writes"], ["safety", "startsServer"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "modelTurn"]],
  },
  {
    command: "/blockers",
    invocation: "/blockers --json",
    family: "readiness",
    receiptPath: ["blockers"],
    protocol: "omega-chat-m1-blockers/v0",
    requiredPaths: [["requiredChecks"], ["acceptance"], ["checks"], ["acceptanceSteps"], ["commandQueue"], ["bridge"], ["safety"], ["next"]],
    falsePaths: [["safety", "writes"], ["safety", "startsServer"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "modelTurn"]],
  },
  {
    command: "/release",
    invocation: "/release --json",
    family: "release",
    receiptPath: ["release"],
    protocol: "omega-chat-m1-release/v0",
    requiredPaths: [["gates"], ["components"], ["bridgeCoverage"], ["requiredChecks"], ["acceptance"], ["commandQueue"], ["slashCommandCoverage"], ["featureProofMatrix"], ["deploymentReadiness"], ["releaseCandidate"], ["verification"], ["acceptanceExecution"], ["handoffPackage"], ["safety"], ["next"]],
    falsePaths: [["safety", "runsCommands"], ["safety", "writes"], ["safety", "startsServer"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "modelTurn"]],
  },
  {
    command: "/release",
    invocation: "/release matrix --json",
    family: "release",
    receiptPath: ["releaseFeatureMatrix"],
    protocol: "omega-chat-m1-feature-proof-matrix/v0",
    requiredPaths: [["sourceCommands"], ["totals"], ["slashCommandCoverage"], ["rows"], ["safety"], ["next"]],
    falsePaths: [["safety", "runsCommands"], ["safety", "writes"], ["safety", "startsServer"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "modelTurn"]],
  },
  {
    command: "/release",
    invocation: "/release checklist --json",
    family: "release",
    receiptPath: ["releaseChecklist"],
    protocol: "omega-chat-m1-release-checklist/v0",
    requiredPaths: [["release"], ["releaseRun"], ["package"], ["packageProof"], ["deploymentReadiness"], ["pmChecklist"], ["steps"], ["safety"], ["next"]],
    falsePaths: [["safety", "runsCommands"], ["safety", "writes"], ["safety", "startsServer"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "modelTurn"]],
  },
  {
    command: "/release",
    invocation: "/release deployment --json",
    family: "release",
    receiptPath: ["deploymentReadiness"],
    protocol: "omega-chat-deployment-readiness/v0",
    requiredPaths: [["releaseGate"], ["status"], ["summary"], ["totals"], ["gates"], ["screenshotScenes"], ["safety"], ["next"]],
    falsePaths: [["safety", "runsCommands"], ["safety", "writes"], ["safety", "startsServer"], ["safety", "startsOAuth"], ["safety", "opensBrowser"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "modelTurn"]],
  },
  {
    command: "/release",
    invocation: "/release package --json",
    family: "release",
    receiptPath: ["releasePackage"],
    protocol: "omega-chat-m1-release-package/v0",
    requiredPaths: [["release"], ["releaseRunArtifact"], ["manualWork"], ["handoffPackage"], ["packageCommands"], ["proofCommands"], ["finalSequence"], ["safety"], ["next"]],
    falsePaths: [["safety", "runsCommands"], ["safety", "writes"], ["safety", "startsServer"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "modelTurn"]],
  },
  {
    command: "/release",
    invocation: "/release notes --json",
    family: "release",
    receiptPath: ["releaseNotes"],
    protocol: "omega-chat-m1-release-notes/v0",
    requiredPaths: [["release"], ["components"], ["bridgeCoverage"], ["proof"], ["package"], ["packageProof"], ["highlights"], ["safety"], ["next"]],
    falsePaths: [["safety", "runsCommands"], ["safety", "writes"], ["safety", "startsServer"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "modelTurn"]],
  },
  {
    command: "/release-notes",
    invocation: "/release-notes --json",
    family: "release",
    receiptPath: ["releaseNotes"],
    protocol: "omega-chat-m1-release-notes/v0",
    requiredPaths: [["release"], ["components"], ["bridgeCoverage"], ["proof"], ["package"], ["packageProof"], ["highlights"], ["safety"], ["next"]],
    falsePaths: [["safety", "runsCommands"], ["safety", "writes"], ["safety", "startsServer"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "modelTurn"]],
  },
  {
    command: "/home",
    invocation: "/home --json",
    family: "core",
    receiptPath: ["home"],
    protocol: "omega-chat-home/v0",
    requiredPaths: [["session"], ["primaryActions"], ["readiness"], ["firstRunGuide"], ["firstRunPath"], ["frameworkOrgans"], ["onboardingPath"], ["messagingHandoff"], ["shipPath"], ["liveTerminalUx"], ["organism"], ["workflow"], ["priority"], ["lanes"], ["shortcuts"], ["safety"], ["next"]],
    falsePaths: [["safety", "runsCommands"], ["safety", "writes"], ["safety", "runsShell"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "modelTurn"]],
  },
  {
    command: "/now",
    invocation: "/now --json",
    family: "core",
    receiptPath: ["now"],
    protocol: "omega-chat-now/v0",
    requiredPaths: [["session"], ["nextCommand"], ["operatorLiveSummary"], ["queue"], ["organism"], ["workflow"], ["priority"], ["liveTerminalUx"], ["experience"], ["terminalReceipt"], ["lanes"], ["sequence"], ["safety"], ["next"]],
    falsePaths: [["safety", "runsCommands"], ["safety", "runsShell"], ["safety", "writes"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "opensBrowser"], ["safety", "startsOAuth"], ["safety", "modelTurn"]],
  },
  {
    command: "/actions",
    invocation: "/actions --json",
    family: "core",
    receiptPath: ["actions"],
    protocol: "omega-chat-turn-actions/v0",
    requiredPaths: [["status"], ["mode"], ["assistant"], ["edits"], ["availability"], ["liveTerminalUx"], ["operatorLiveSummary"], ["operatorHints"], ["commandGuide"], ["priority"], ["groups"], ["safety"], ["next"]],
    falsePaths: [["safety", "runsCommands"], ["safety", "runsShell"], ["safety", "writes"], ["safety", "readsFiles"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "modelTurn"]],
  },
  {
    command: "/raw",
    invocation: "/raw on --json",
    family: "operator",
    receiptPath: ["raw"],
    protocol: "omega-chat-operator-control/v0",
    requiredPaths: [["rawMode"], ["richRendering"]],
  },
  {
    command: "/fast",
    invocation: "/fast status --json",
    family: "operator",
    receiptPath: ["fast"],
    protocol: "omega-chat-operator-control/v0",
    requiredPaths: [["command"], ["status"], ["fastMode"], ["effort"], ["effectiveEffort"]],
  },
  {
    command: "/effort",
    invocation: "/effort high --json",
    family: "operator",
    receiptPath: ["effort"],
    protocol: "omega-chat-operator-control/v0",
    requiredPaths: [["effort"], ["fastMode"], ["effectiveEffort"]],
    falsePaths: [["fastMode"]],
  },
  {
    command: "/goal",
    invocation: "/goal ship autonomous chat --json",
    family: "operator",
    receiptPath: ["goal"],
    protocol: "omega-chat-operator-control/v0",
    requiredPaths: [["goal"]],
  },
  {
    command: "/side",
    invocation: "/side preserve society evidence --json",
    family: "operator",
    receiptPath: ["side"],
    protocol: "omega-chat-operator-control/v0",
    requiredPaths: [["ok"], ["notes"]],
  },
  {
    command: "/title",
    invocation: "/title Release Ops --json",
    family: "terminal",
    receiptPath: ["title"],
    protocol: "omega-chat-terminal-preference/v0",
    requiredPaths: [["title"]],
  },
  {
    command: "/theme",
    invocation: "/theme plain --json",
    family: "terminal",
    receiptPath: ["theme"],
    protocol: "omega-chat-terminal-preference/v0",
    requiredPaths: [["theme"], ["richRendering"]],
    falsePaths: [["richRendering"]],
  },
  {
    command: "/statusline",
    invocation: "/statusline off --json",
    family: "terminal",
    receiptPath: ["statusline"],
    protocol: "omega-chat-terminal-preference/v0",
    requiredPaths: [["statusline"]],
    falsePaths: [["statusline"]],
  },
  {
    command: "/keymap",
    invocation: "/keymap --json",
    family: "terminal",
    receiptPath: ["keymap"],
    protocol: "omega-chat-terminal-preference/v0",
    requiredPaths: [["keymap"], ["vimMode"], ["appliesTo"]],
  },
  {
    command: "/vim",
    invocation: "/vim --json",
    family: "terminal",
    receiptPath: ["vim"],
    protocol: "omega-chat-terminal-preference/v0",
    requiredPaths: [["vimMode"], ["keymap"], ["appliesTo"]],
    falsePaths: [["vimMode"]],
  },
  {
    command: "/route",
    invocation: "/route --json",
    family: "workflow",
    receiptPath: ["workflowRoute"],
    protocol: "omega-chat-workflow-route-control/v0",
    requiredPaths: [["command"], ["changed"], ["mode"], ["description"], ["valid"], ["classicPolicy"], ["execution"], ["workflow"]],
    falsePaths: [["changed"], ["execution", "modelTurn"], ["execution", "pendingTurnQueued"]],
  },
  {
    command: "/route",
    invocation: "/route last --json",
    family: "workflow",
    receiptPath: ["workflowRouteReceipt"],
    protocol: "omega-chat-workflow-route-receipt-inspection/v0",
    requiredPaths: [["command"], ["selector"], ["available"], ["summary"], ["execution"], ["next"]],
    falsePaths: [["execution", "modelTurn"], ["execution", "pendingTurnQueued"], ["execution", "affectsFutureTurns"]],
  },
  {
    command: "/sandbox",
    invocation: "/sandbox --json",
    family: "safety",
    receiptPath: ["sandbox"],
    protocol: "omega-chat-sandbox-status/v0",
    requiredPaths: [["sourceCommand"], ["status"], ["workspaceRoot"], ["writableRoots"], ["readRoots"], ["approvalGate"], ["tools"], ["commands"], ["safety"], ["next"]],
    falsePaths: [["safety", "commandExecution"], ["safety", "sandboxMutation"], ["safety", "approvalMutation"], ["safety", "writes"], ["safety", "startsServer"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "modelTurn"]],
  },
  {
    command: "/permissions",
    invocation: "/permissions queue --json",
    family: "safety",
    receiptPath: ["permissionsQueue"],
    protocol: "omega-chat-permissions-readonly/v0",
    requiredPaths: [["sourceCommand"], ["kind"], ["path"], ["status"], ["count"], ["permissions"], ["commands"], ["bridge"], ["next"], ["session"], ["safety"]],
    falsePaths: [["safety", "writes"], ["safety", "watchLoop"], ["safety", "approvalsOrRejections"], ["safety", "modelTurn"]],
  },
  {
    command: "/permissions",
    invocation: "/permissions grants --json",
    family: "safety",
    receiptPath: ["permissionsGrants"],
    protocol: "omega-chat-permissions-readonly/v0",
    requiredPaths: [["sourceCommand"], ["kind"], ["path"], ["status"], ["count"], ["grants"], ["commands"], ["bridge"], ["next"], ["session"], ["safety"]],
    falsePaths: [["safety", "writes"], ["safety", "watchLoop"], ["safety", "approvalsOrRejections"], ["safety", "modelTurn"]],
  },
  {
    command: "/connect",
    invocation: "/connect --json",
    family: "delivery",
    receiptPath: ["connect"],
    protocol: "omega-chat-connection-guide/v0",
    requiredPaths: [["target"], ["statusCard"], ["setup"], ["messagingHandoff"], ["routes"], ["nextBestAction"], ["safety"], ["next"]],
    falsePaths: [["safety", "runsCommands"], ["safety", "startsOAuth"], ["safety", "runsShell"], ["safety", "writes"], ["safety", "startsServer"], ["safety", "opensBrowser"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "modelTurn"]],
  },
  {
    command: "/connect",
    invocation: "/connect messaging --json",
    family: "delivery",
    receiptPath: ["connect"],
    protocol: "omega-chat-connection-guide/v0",
    requiredPaths: [["target"], ["statusCard"], ["setup"], ["messagingHandoff"], ["routes"], ["nextBestAction"], ["safety"], ["next"]],
    falsePaths: [["safety", "runsCommands"], ["safety", "startsOAuth"], ["safety", "runsShell"], ["safety", "writes"], ["safety", "startsServer"], ["safety", "opensBrowser"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "modelTurn"]],
  },
  {
    command: "/platforms",
    invocation: "/platforms --json",
    family: "delivery",
    receiptPath: ["externalPlatformInventory"],
    protocol: "omega-chat-external-platform-inventory/v0",
    requiredPaths: [["mode"], ["status"], ["summary"], ["filters"], ["commands"], ["parityCoverage"], ["safety"], ["next"]],
    falsePaths: [["safety", "readsSecrets"], ["safety", "writes"], ["safety", "startsServer"]],
  },
  {
    command: "/platforms",
    invocation: "/platforms --parity --json",
    family: "delivery",
    receiptPath: ["externalPlatformParity"],
    protocol: "omega-chat-external-platform-command-parity/v0",
    requiredPaths: [["mode"], ["source"], ["sources"], ["terminalUxParity"], ["nativeCommandProof"], ["nativeAliasProof"], ["status"], ["total"], ["visible"], ["covered"], ["missing"], ["counts"], ["visibleCounts"], ["filters"], ["rows"], ["safety"]],
  },
  {
    command: "/platforms",
    invocation: "/compat proactive --json",
    family: "delivery",
    receiptPath: ["externalPlatformInventory"],
    protocol: "omega-chat-external-platform-inventory/v0",
    requiredPaths: [["mode"], ["status"], ["summary"], ["filters", "query"], ["commands"], ["parityCoverage"], ["safety"], ["next"]],
    falsePaths: [["safety", "readsSecrets"], ["safety", "writes"], ["safety", "startsServer"]],
  },
  {
    command: "/desktop",
    invocation: "/desktop --json",
    family: "handoff",
    receiptPath: ["externalPlatform"],
    protocol: "omega-chat-external-platform/v0",
    requiredPaths: [["mode"], ["command"], ["invokedAs"], ["aliases"], ["category"], ["status"], ["purpose"], ["requestedArgs"], ["session"], ["runtime"], ["boundary"], ["capability"], ["localAction"], ["continuationSetup"], ["commands"], ["next"]],
    falsePaths: [["boundary", "modelTurn"], ["boundary", "runsShell"], ["boundary", "network"], ["boundary", "browserLaunch"], ["boundary", "readsSecrets"], ["boundary", "writes"], ["boundary", "startsServer"], ["continuationSetup", "transferStarted"], ["continuationSetup", "browserOpened"], ["continuationSetup", "qrPrinted"], ["continuationSetup", "socketOpened"], ["continuationSetup", "workspaceMutation"], ["continuationSetup", "tokenRead"], ["continuationSetup", "modelTurn"]],
  },
  {
    command: "/mobile",
    invocation: "/android --json",
    family: "handoff",
    receiptPath: ["externalPlatform"],
    protocol: "omega-chat-external-platform/v0",
    requiredPaths: [["mode"], ["command"], ["invokedAs"], ["aliases"], ["category"], ["status"], ["purpose"], ["requestedArgs"], ["session"], ["runtime"], ["boundary"], ["capability"], ["localAction"], ["continuationSetup"], ["commands"], ["next"]],
    falsePaths: [["boundary", "modelTurn"], ["boundary", "runsShell"], ["boundary", "network"], ["boundary", "browserLaunch"], ["boundary", "readsSecrets"], ["boundary", "writes"], ["boundary", "startsServer"], ["continuationSetup", "transferStarted"], ["continuationSetup", "browserOpened"], ["continuationSetup", "qrPrinted"], ["continuationSetup", "socketOpened"], ["continuationSetup", "workspaceMutation"], ["continuationSetup", "tokenRead"], ["continuationSetup", "modelTurn"]],
  },
  {
    command: "/remote",
    invocation: "/remote ws://localhost:8787 --json",
    family: "handoff",
    receiptPath: ["externalPlatform"],
    protocol: "omega-chat-external-platform/v0",
    requiredPaths: [["mode"], ["command"], ["invokedAs"], ["category"], ["status"], ["purpose"], ["requestedArgs"], ["session"], ["runtime"], ["boundary"], ["capability"], ["localAction"], ["continuationSetup"], ["continuationSetup", "remoteEndpoint"], ["continuationSetup", "remoteAttachCommand"], ["commands"], ["next"]],
    falsePaths: [["boundary", "modelTurn"], ["boundary", "runsShell"], ["boundary", "network"], ["boundary", "browserLaunch"], ["boundary", "readsSecrets"], ["boundary", "writes"], ["boundary", "startsServer"], ["continuationSetup", "transferStarted"], ["continuationSetup", "browserOpened"], ["continuationSetup", "qrPrinted"], ["continuationSetup", "socketOpened"], ["continuationSetup", "workspaceMutation"], ["continuationSetup", "tokenRead"], ["continuationSetup", "modelTurn"]],
  },
  {
    command: "/privacy-settings",
    invocation: "/privacy-settings --json",
    family: "safety",
    receiptPath: ["externalPlatform"],
    protocol: "omega-chat-external-platform/v0",
    requiredPaths: [["mode"], ["command"], ["invokedAs"], ["category"], ["status"], ["purpose"], ["requestedArgs"], ["session"], ["runtime"], ["boundary"], ["capability"], ["localAction"], ["commands"], ["next"]],
    falsePaths: [["boundary", "modelTurn"], ["boundary", "runsShell"], ["boundary", "network"], ["boundary", "browserLaunch"], ["boundary", "readsSecrets"], ["boundary", "writes"], ["boundary", "startsServer"]],
  },
  {
    command: "/voice",
    invocation: "/voice hold --json",
    family: "operator",
    receiptPath: ["externalPlatform"],
    protocol: "omega-chat-external-platform/v0",
    requiredPaths: [["mode"], ["command"], ["invokedAs"], ["category"], ["status"], ["purpose"], ["requestedArgs"], ["session"], ["runtime"], ["boundary"], ["capability"], ["localAction"], ["commands"], ["next"]],
    falsePaths: [["boundary", "modelTurn"], ["boundary", "runsShell"], ["boundary", "network"], ["boundary", "browserLaunch"], ["boundary", "readsSecrets"], ["boundary", "writes"], ["boundary", "startsServer"]],
  },
  {
    command: "/team-onboarding",
    invocation: "/team-onboarding --json",
    family: "setup",
    receiptPath: ["externalPlatform"],
    protocol: "omega-chat-external-platform/v0",
    requiredPaths: [["mode"], ["command"], ["invokedAs"], ["category"], ["status"], ["purpose"], ["requestedArgs"], ["session"], ["runtime"], ["boundary"], ["capability"], ["localAction"], ["onboardingFlow"], ["onboardingFlow", "protocol"], ["onboardingFlow", "steps"], ["onboardingFlow", "verification"], ["onboardingFlow", "next"], ["commands"], ["next"]],
    falsePaths: [["boundary", "modelTurn"], ["boundary", "runsShell"], ["boundary", "network"], ["boundary", "browserLaunch"], ["boundary", "readsSecrets"], ["boundary", "writes"], ["boundary", "startsServer"], ["onboardingFlow", "hostedFlowStarted"], ["onboardingFlow", "browserOpened"], ["onboardingFlow", "workspaceMutation"], ["onboardingFlow", "tokenRead"], ["onboardingFlow", "modelTurn"]],
  },
  {
    command: "/handoff",
    invocation: "/handoff --json",
    family: "handoff",
    receiptPath: ["handoff"],
    protocol: "omega-chat-handoff/v0",
    requiredPaths: [["session"], ["runtime"], ["instructions"], ["context"], ["background"], ["acceptance"], ["releaseHandoffPackage"], ["releasePackageSequence"], ["messagingHandoff"], ["next"]],
  },
  {
    command: "/handoff",
    invocation: "/handoff next --json",
    family: "handoff",
    receiptPath: ["handoffNext"],
    protocol: "omega-chat-handoff-next/v0",
    requiredPaths: [["sourceCommand"], ["releaseHandoffPackage"], ["releasePackageSequence"], ["session"], ["runtime"], ["instructions"], ["context"], ["background"], ["evidence"], ["reviewRecovery"], ["commandGroups"], ["bridge"], ["safety"]],
    falsePaths: [["safety", "writes"], ["safety", "startsServer"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "modelTurn"]],
  },
  {
    command: "/recap",
    invocation: "/recap --json",
    family: "handoff",
    receiptPath: ["recap"],
    protocol: "omega-chat-recap/v0",
    requiredPaths: [["sourceCommand"], ["summary"], ["session"], ["runtime"], ["instructions"], ["context"], ["background"], ["releasePackageSequence"], ["commands"], ["safety"], ["next"]],
    falsePaths: [["safety", "runsCommands"], ["safety", "writes"], ["safety", "startsServer"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "modelTurn"], ["safety", "modelSummaryCall"]],
  },
  {
    command: "/sessions",
    invocation: "/sessions --json",
    family: "session",
    receiptPath: [],
    protocol: "omega-chat-sessions/v0",
    requiredPaths: [["project"], ["currentSessionId"], ["picker"], ["sessions"], ["next"]],
    falsePaths: [["picker", "safety", "modelTurn"]],
  },
  {
    command: "/diff",
    invocation: "/diff --json",
    family: "diff",
    receiptPath: [],
    protocol: "omega-chat-diff/v0",
    requiredPaths: [["diff"], ["review"], ["next"]],
    falsePaths: [["modelTurn"], ["review", "safety", "modelTurn"]],
  },
  {
    command: "/status",
    invocation: "/status --json",
    family: "inspect",
    receiptPath: ["status", "cockpit"],
    protocol: "omega-chat-status-cockpit/v0",
    requiredPaths: [["workflow"], ["liveTerminal"], ["queue"], ["safety"]],
    falsePaths: [["safety", "modelTurn"]],
  },
  {
    command: "/activity",
    invocation: "/activity --json",
    family: "inspect",
    receiptPath: ["activity"],
    protocol: "omega-chat-activity/v0",
    requiredPaths: [["summary"], ["terminalUi"], ["activeTurnInput"], ["safety"]],
    falsePaths: [["safety", "modelTurn"]],
  },
  {
    command: "/queue",
    invocation: "/queue --json",
    family: "queue",
    receiptPath: ["queueSurface"],
    protocol: "omega-chat-queue-surface/v0",
    requiredPaths: [["drainPolicy"], ["commands", "inspect"], ["recoveryCard"], ["safety"]],
    falsePaths: [["safety", "modelTurn"]],
  },
  {
    command: "/terminal-setup",
    invocation: "/terminal-setup --json",
    family: "terminal",
    receiptPath: ["terminalSetup"],
    protocol: "omega-chat-terminal-setup/v0",
    requiredPaths: [["terminal"], ["activity"], ["firstRunPath"], ["safety"]],
    falsePaths: [["safety", "modelTurn"]],
  },
  {
    command: "/tools",
    invocation: "/tools --json",
    family: "capability",
    receiptPath: [],
    protocol: "omega-chat-tools/v0",
    requiredPaths: [["tools"], ["total"], ["available"], ["viaMcp"], ["safety"], ["next"]],
    falsePaths: [["safety", "modelTurn"], ["safety", "writes"], ["safety", "liveNetwork"]],
  },
  {
    command: "/capabilities",
    invocation: "/capabilities --json",
    family: "capability",
    receiptPath: ["capabilities"],
    protocol: "omega-chat-capabilities/v0",
    requiredPaths: [["tools"], ["mcp"], ["apps"], ["plugins"], ["skills"], ["safety"], ["next"]],
  },
  {
    command: "/mcp",
    invocation: "/mcp --json",
    family: "capability",
    receiptPath: ["mcp"],
    protocol: "omega-chat-mcp-inventory/v0",
    requiredPaths: [["servers"], ["bridgedTools"], ["resources"], ["prompts"], ["safety"], ["manage"]],
  },
  {
    command: "/mcp",
    invocation: "/mcp list --json",
    family: "capability",
    receiptPath: ["mcpList"],
    protocol: "omega-chat-mcp-list/v0",
    requiredPaths: [["action"], ["status"], ["servers"], ["bridgedTools"], ["counts"], ["safety"], ["source"], ["bridge"], ["next"]],
    falsePaths: [["safety", "modelTurn"], ["bridge", "serverAutoStart"], ["bridge", "defaultNetworkProbe"], ["bridge", "commandExecution"]],
  },
  {
    command: "/mcp",
    invocation: "/mcp get missing-fixture --json",
    family: "capability",
    receiptPath: ["mcpServer"],
    protocol: "omega-chat-mcp-server/v0",
    requiredPaths: [["action"], ["status"], ["roots"], ["safety"], ["source"], ["releaseLink"], ["next"]],
    falsePaths: [["safety", "modelTurn"]],
  },
  {
    command: "/resources",
    invocation: "/resources --json",
    family: "capability",
    receiptPath: ["resources"],
    protocol: "omega-chat-mcp-resources/v0",
    requiredPaths: [["kind"], ["status"], ["gate"], ["servers"], ["safety"], ["source"], ["next"]],
  },
  {
    command: "/prompts",
    invocation: "/prompts --json",
    family: "capability",
    receiptPath: ["prompts"],
    protocol: "omega-chat-mcp-prompts/v0",
    requiredPaths: [["kind"], ["status"], ["gate"], ["servers"], ["safety"], ["source"], ["next"]],
  },
  {
    command: "/apps",
    invocation: "/apps --json",
    family: "capability",
    receiptPath: ["apps"],
    protocol: "omega-chat-apps/v0",
    requiredPaths: [["workspace"], ["mcpServers"], ["mcpTools"], ["posture"], ["surfaces"], ["safety"], ["next"]],
    falsePaths: [["safety", "modelTurn"]],
  },
  {
    command: "/plugins",
    invocation: "/plugins --json",
    family: "capability",
    receiptPath: ["plugins"],
    protocol: "omega-chat-plugins/v0",
    requiredPaths: [["workspace"], ["mcpServers"], ["mcpTools"], ["posture"], ["surfaces"], ["safety"], ["next"]],
    falsePaths: [["safety", "modelTurn"]],
  },
  {
    command: "/skills",
    invocation: "/skills --json",
    family: "capability",
    receiptPath: ["skills"],
    protocol: "omega-chat-skills/v0",
    requiredPaths: [["learnedConventions"], ["toolSearch"], ["subagents"], ["safety"], ["next"]],
    falsePaths: [["safety", "modelTurn"]],
  },
  {
    command: "/hooks",
    invocation: "/hooks --json",
    family: "capability",
    receiptPath: ["hooks"],
    protocol: "omega-chat-hooks/v0",
    requiredPaths: [["toolApproval"], ["fileDiffReview"], ["surfaces"], ["safety"]],
    falsePaths: [["safety", "modelTurn"]],
  },
  {
    command: "/ide",
    invocation: "/ide --json",
    family: "capability",
    receiptPath: ["ide"],
    protocol: "omega-chat-ide/v0",
    requiredPaths: [["bridge"], ["workspace"], ["keymap"], ["vimMode"], ["surfaces"], ["safety"]],
    falsePaths: [["safety", "modelTurn"]],
  },
  {
    command: "/context",
    invocation: "/context --json",
    family: "context",
    receiptPath: ["context"],
    protocol: "omega-chat-context/v0",
    requiredPaths: [["sessionId"], ["projectId"], ["workspace"], ["budget"], ["contextPack"], ["operator"]],
  },
  {
    command: "/context",
    invocation: "/context next --json",
    family: "context",
    receiptPath: ["contextNext"],
    protocol: "omega-chat-context-next/v0",
    requiredPaths: [["status"], ["recommendations"], ["commandGroups"], ["bridge"], ["releasePackageSequence"], ["safety"]],
    falsePaths: [["safety", "writes"], ["safety", "startsServer"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "modelTurn"]],
  },
  {
    command: "/context",
    invocation: "/context all --json",
    family: "context",
    receiptPath: ["contextAll"],
    protocol: "omega-chat-context-all-alias/v0",
    requiredPaths: [["sourceCommand"], ["mode"], ["includes"], ["execution"], ["safety"]],
    falsePaths: [["execution", "modelTurn"], ["execution", "pendingTurnQueued"], ["safety", "writes"], ["safety", "startsServer"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "modelTurn"]],
  },
  {
    command: "/map",
    invocation: "/map --json",
    family: "context",
    receiptPath: ["map"],
    protocol: "omega-chat-workspace-map/v0",
    requiredPaths: [["entries"], ["symbols"], ["omitted"], ["repairLinks"], ["generatedAt"], ["truncated"]],
  },
  {
    command: "/memory",
    invocation: "/memory --json",
    family: "memory",
    receiptPath: [],
    protocol: "omega-chat-memory-transparency/v0",
    requiredPaths: [["command"], ["projectId"], ["sessionId"], ["agentId"], ["scope"], ["safety"], ["records"]],
    falsePaths: [["modelTurn"], ["safety", "writes"], ["safety", "modelTurn"], ["safety", "liveNetwork"]],
  },
  {
    command: "/memory",
    invocation: "/memory search parser --json",
    family: "memory",
    receiptPath: [],
    protocol: "omega-chat-memory-transparency/v0",
    requiredPaths: [["command"], ["query"], ["count"], ["bridge"], ["contentPolicy"], ["next"], ["safety"], ["results"]],
    falsePaths: [["modelTurn"], ["safety", "writes"], ["safety", "modelTurn"], ["safety", "liveNetwork"]],
  },
  {
    command: "/model",
    invocation: "/model --json",
    family: "model",
    receiptPath: ["model"],
    protocol: "omega-chat-model/v0",
    requiredPaths: [["picker"], ["current"], ["commands"], ["safety"]],
    falsePaths: [["safety", "modelTurn"]],
  },
  {
    command: "/models",
    invocation: "/models --json",
    family: "model",
    receiptPath: ["model"],
    protocol: "omega-chat-model/v0",
    requiredPaths: [["status"], ["current"], ["picker"], ["catalog"], ["safety"], ["commands"], ["next"]],
    falsePaths: [["safety", "modelTurn"], ["safety", "networkCall"], ["safety", "mutatesCredentials"], ["safety", "printsSecrets"], ["safety", "restartRequired"]],
  },
  {
    command: "/config",
    invocation: "/config --help --json",
    family: "setup",
    receiptPath: ["configHelp"],
    protocol: "omega-chat-config-help/v0",
    requiredPaths: [["command"], ["settable"], ["aliases"], ["examples"], ["safety"]],
    falsePaths: [["safety", "writes"], ["safety", "startsServer"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "commandExecution"], ["safety", "modelTurn"]],
  },
  {
    command: "/config",
    invocation: "/config theme=plain --json",
    family: "setup",
    receiptPath: ["configSet"],
    protocol: "omega-chat-config-set/v0",
    requiredPaths: [["command"], ["invokedAs"], ["ok"], ["applied"], ["operator"], ["richRendering"], ["safety"]],
    falsePaths: [["safety", "writes"], ["safety", "startsServer"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "commandExecution"], ["safety", "modelTurn"]],
  },
  {
    command: "/settings",
    invocation: "/settings verbose=true --json",
    family: "setup",
    receiptPath: ["configSet"],
    protocol: "omega-chat-config-set/v0",
    requiredPaths: [["command"], ["invokedAs"], ["ok"], ["applied"], ["operator"], ["richRendering"], ["safety"]],
    falsePaths: [["safety", "writes"], ["safety", "startsServer"], ["safety", "readsSecrets"], ["safety", "liveNetwork"], ["safety", "commandExecution"], ["safety", "modelTurn"]],
  },
  {
    command: "/cost",
    invocation: "/cost --json",
    family: "cost",
    receiptPath: ["cost"],
    protocol: "omega-chat-cost/v0",
    requiredPaths: [["inputTokens"], ["outputTokens"], ["priced"]],
    falsePaths: [["modelTurn"]],
  },
  {
    command: "/history",
    invocation: "/history --json",
    family: "session",
    receiptPath: ["history"],
    protocol: "omega-chat-history/v0",
    requiredPaths: [["mode"], ["sessionId"], ["projectId"], ["turns"], ["messages"], ["results"], ["safety"], ["next"]],
    falsePaths: [["safety", "modelTurn"], ["safety", "runsShell"], ["safety", "liveNetwork"], ["safety", "writes"]],
  },
  {
    command: "/history",
    invocation: "/history hello --json",
    family: "session",
    receiptPath: ["history"],
    protocol: "omega-chat-history/v0",
    requiredPaths: [["mode"], ["query"], ["sessionId"], ["projectId"], ["turns"], ["messages"], ["results"], ["safety"], ["next"]],
    falsePaths: [["safety", "modelTurn"], ["safety", "runsShell"], ["safety", "liveNetwork"], ["safety", "writes"]],
  },
  {
    command: "/export",
    invocation: "/export --json",
    family: "session",
    receiptPath: ["export"],
    protocol: "omega-chat-transcript-export/v0",
    requiredPaths: [["ok"], ["target"], ["format"], ["sessionId"], ["projectId"], ["turns"], ["messages"], ["chars"], ["contentIncluded"]],
    falsePaths: [["writes"], ["modelTurn"]],
  },
  {
    command: "/realtime",
    invocation: "/realtime list --json",
    family: "realtime",
    receiptPath: ["realtimeInspection"],
    protocol: "omega-chat-realtime-inspection/v0",
    requiredPaths: [["status"], ["action"], ["store"], ["server"], ["operation"], ["commands"], ["bridge"], ["safety"], ["next"]],
    falsePaths: [["operation", "chatExecutes"], ["operation", "mutationExecuted"], ["safety", "liveNetwork"], ["safety", "startsServer"], ["safety", "writes"], ["safety", "modelTurn"]],
  },
  {
    command: "/realtime",
    invocation: "/realtime attach rt-coverage --server http://localhost:8787 --json",
    family: "realtime",
    receiptPath: ["realtime"],
    protocol: "omega-chat-realtime-control/v0",
    requiredPaths: [["attached"], ["attachmentPersisted"], ["validation"], ["detail"], ["sessionId"], ["serverUrl"], ["attachedAt"], ["audit"], ["safety"], ["next"]],
    falsePaths: [["audit", "commandExecution"], ["audit", "backendMessaging"], ["audit", "liveNetwork"], ["audit", "startsServer"], ["audit", "opensLiveSession"], ["audit", "readsSecrets"], ["audit", "modelTurn"], ["safety", "remoteServerValidated"], ["safety", "liveNetwork"], ["safety", "startsServer"], ["safety", "opensLiveSession"], ["safety", "readsSecrets"], ["safety", "commandExecution"], ["safety", "modelTurn"]],
  },
  {
    command: "/realtime",
    invocation: "/realtime detach --json",
    family: "realtime",
    receiptPath: ["realtime"],
    protocol: "omega-chat-realtime-control/v0",
    requiredPaths: [["attached"], ["attachmentPersisted"], ["validation"], ["detail"], ["previousSessionId"], ["audit"], ["safety"], ["next"]],
    falsePaths: [["attached"], ["audit", "commandExecution"], ["audit", "backendMessaging"], ["audit", "liveNetwork"], ["audit", "startsServer"], ["audit", "opensLiveSession"], ["audit", "readsSecrets"], ["audit", "modelTurn"], ["safety", "remoteServerValidated"], ["safety", "liveNetwork"], ["safety", "startsServer"], ["safety", "opensLiveSession"], ["safety", "readsSecrets"], ["safety", "commandExecution"], ["safety", "modelTurn"]],
  },
  {
    command: "/channels",
    invocation: "/channels --json",
    family: "delivery",
    receiptPath: ["channels"],
    protocol: "omega-chat-channels-status/v0",
    requiredPaths: [["summary"], ["rows"], ["checks"], ["nextActions"], ["messagingHandoff"], ["safety"], ["next"]],
    falsePaths: [["safety", "modelTurn"], ["safety", "runsCommands"], ["safety", "liveNetwork"], ["safety", "writes"]],
  },
  {
    command: "/notifications",
    invocation: "/notifications --json",
    family: "delivery",
    receiptPath: ["notifications"],
    protocol: "omega-chat-notifications-status/v0",
    requiredPaths: [["summary"], ["rows"], ["checks"], ["nextActions"], ["messagingHandoff"], ["safety"], ["next"]],
    falsePaths: [["safety", "modelTurn"], ["safety", "runsCommands"], ["safety", "liveNetwork"], ["safety", "writes"]],
  },
  {
    command: "/workflows",
    invocation: "/workflows --json",
    family: "workflow",
    receiptPath: ["workflows"],
    protocol: "omega-chat-workflows/v0",
    requiredPaths: [["guides"], ["categories"], ["safety"]],
    falsePaths: [["modelTurn"], ["safety", "runsCommands"]],
  },
  {
    command: "/workflow",
    invocation: "/workflow list --json",
    family: "workflow",
    receiptPath: ["workflowGuides"],
    protocol: "omega-chat-workflow-guide-list/v0",
    requiredPaths: [["workflows"]],
    falsePaths: [["modelTurn"]],
  },
  {
    command: "/verify",
    invocation: "/verify release --json",
    family: "workflow",
    receiptPath: ["verify"],
    protocol: "omega-chat-verification-plan/v0",
    requiredPaths: [["plan"], ["plan", "commandQueue"], ["safety"]],
    falsePaths: [["safety", "modelTurn"]],
  },
  {
    command: "/compact",
    invocation: "/compact --dry-run --json",
    family: "recovery",
    receiptPath: ["compact"],
    protocol: "omega-chat-compact/v0",
    requiredPaths: [["plan"], ["request"], ["safety"]],
    falsePaths: [["safety", "normalTurn"]],
  },
  {
    command: "/retry",
    invocation: "/retry --json",
    family: "recovery",
    receiptPath: ["retry"],
    protocol: "omega-chat-retry/v0",
    requiredPaths: [["recovery"], ["execution"], ["safety"]],
    falsePaths: [["execution", "modelTurn"]],
  },
  {
    command: "/copy",
    invocation: "/copy --json",
    family: "handoff",
    receiptPath: ["copy"],
    protocol: "omega-chat-copy/v0",
    requiredPaths: [["ok"], ["status"], ["target"], ["copiedToClipboard"], ["fallbackReady"]],
    falsePaths: [["modelTurn"]],
  },
  {
    command: "/last",
    invocation: "/last --json",
    family: "handoff",
    receiptPath: ["lastResponse"],
    protocol: "omega-chat-last-response/v0",
    requiredPaths: [["status"], ["execution"], ["safety"], ["next"]],
    falsePaths: [["execution", "modelTurn"], ["execution", "pendingTurnQueued"]],
  },
  {
    command: "/paste",
    invocation: "/paste --json",
    family: "handoff",
    receiptPath: ["paste"],
    protocol: "omega-chat-paste/v0",
    requiredPaths: [["command"], ["ok"], ["status"], ["target"], ["readFromClipboard"], ["modelTurn"]],
    falsePaths: [["modelTurn"]],
  },
  {
    command: "/bug",
    invocation: "/bug setup froze --json",
    family: "operator",
    receiptPath: ["bug"],
    protocol: "omega-chat-bug/v0",
    requiredPaths: [["generatedAt"], ["status"], ["report"], ["session"], ["runtime"], ["boundary"], ["commands"], ["workflow"], ["next"]],
    falsePaths: [["boundary", "sentExternally"], ["boundary", "modelTurn"], ["boundary", "readsSecrets"]],
  },
  {
    command: "/approve",
    invocation: "/approve list --json",
    family: "safety",
    receiptPath: ["approve"],
    protocol: "omega-chat-safety-control/v0",
    requiredPaths: [["scope"], ["sessionOnly"], ["action"], ["approvals"]],
    falsePaths: [["writes"], ["modelTurn"], ["persistent"]],
  },
  {
    command: "/task-tree",
    invocation: "/task-tree --json",
    family: "task-distribution",
    receiptPath: ["taskTree"],
    protocol: "omega-chat-task-tree-status/v0",
    requiredPaths: [["mode"], ["reason"], ["nextActions"]],
  },
  {
    command: "/agent",
    invocation: "/agent --json",
    family: "task-distribution",
    receiptPath: ["agent"],
    protocol: "omega-chat-agent-control/v0",
    requiredPaths: [["main"], ["model"], ["preferred"], ["lanes"]],
  },
  {
    command: "/agent",
    invocation: "/agent researcher --json",
    family: "task-distribution",
    receiptPath: ["agent"],
    protocol: "omega-chat-agent-control/v0",
    requiredPaths: [["activeAgent"], ["scope"]],
  },
  {
    command: "/agent",
    invocation: "/agent main --json",
    family: "task-distribution",
    receiptPath: ["agent"],
    protocol: "omega-chat-agent-control/v0",
    requiredPaths: [["activeAgent"]],
  },
  {
    command: "/background",
    invocation: "/background researcher inspect parser coverage --json",
    family: "task-distribution",
    receiptPath: ["background"],
    protocol: "omega-chat-background-lane/v0",
    requiredPaths: [["ok"], ["id"], ["agent"], ["task"], ["status"], ["scope"]],
  },
  {
    command: "/tasks",
    invocation: "/tasks --json",
    family: "task-distribution",
    receiptPath: ["team"],
    protocol: "omega-chat-team/v0",
    requiredPaths: [["tasks"], ["mergePolicy"]],
  },
  {
    command: "/task",
    invocation: "/task bg-1 --json",
    family: "task-distribution",
    receiptPath: ["task"],
    protocol: "omega-chat-background-lane/v0",
    requiredPaths: [["ok"], ["reason"]],
  },
  {
    command: "/resume-task",
    invocation: "/resume-task bg-1 --json",
    family: "task-distribution",
    receiptPath: ["resumeTask"],
    protocol: "omega-chat-background-lane/v0",
    requiredPaths: [["ok"], ["id"], ["reason"]],
  },
  {
    command: "/continue-task",
    invocation: "/continue-task bg-1 hello --json",
    family: "task-distribution",
    receiptPath: ["continueTask"],
    protocol: "omega-chat-background-lane/v0",
    requiredPaths: [["ok"], ["id"], ["reason"]],
  },
  {
    command: "/workflow-approve",
    invocation: "/workflow-approve bg-1 --json",
    family: "task-distribution",
    receiptPath: ["workflowApprove"],
    protocol: "omega-chat-saved-workflow/v1",
    requiredPaths: [["ok"], ["id"], ["reason"]],
  },
  {
    command: "/cancel-task",
    invocation: "/cancel-task bg-1 --json",
    family: "task-distribution",
    receiptPath: ["cancelTask"],
    protocol: "omega-chat-background-lane/v0",
    requiredPaths: [["ok"], ["id"], ["reason"]],
  },
  {
    command: "/merge-task",
    invocation: "/merge-task bg-1 --json",
    family: "task-distribution",
    receiptPath: ["mergeTask"],
    protocol: "omega-chat-background-lane/v0",
    requiredPaths: [["ok"], ["id"], ["reason"]],
  },
  {
    command: "/agents",
    invocation: "/agents --json",
    family: "society",
    receiptPath: ["agents", "commandReference"],
    protocol: "omega-chat-team-command-reference/v0",
    requiredPaths: [["validAgentIds"], ["statusCommands"], ["foregroundCommands"], ["backgroundCommands"], ["safeNextCommands"]],
  },
  {
    command: "/society",
    invocation: "/society --json",
    family: "society",
    receiptPath: ["society", "commandReference"],
    protocol: "omega-chat-team-command-reference/v0",
    requiredPaths: [["validAgentIds"], ["statusCommands"], ["foregroundCommands"], ["backgroundCommands"], ["safeNextCommands"]],
  },
  {
    command: "/society",
    invocation: "/society plan --json",
    family: "society",
    receiptPath: ["societyPlan"],
    protocol: "omega-chat-society-parallel-work-plan/v0",
    requiredPaths: [["status"], ["readOnly"], ["executed"], ["planBuilt"], ["deterministic"], ["validAgentIds"], ["toolScopes"], ["parallelWorkPlan"], ["safetyPosture"], ["sideEffects"], ["safeNextCommands"]],
    falsePaths: [["executed"], ["safetyPosture", "launchesAgents"], ["safetyPosture", "schedulesDurableTasks"], ["safetyPosture", "modelTurns"], ["safetyPosture", "writesFiles"], ["sideEffects", "launchesAgents"], ["sideEffects", "schedulesDurableTasks"], ["sideEffects", "modelTurns"], ["sideEffects", "writesFiles"]],
  },
  {
    command: "/society",
    invocation: "/society form --json",
    family: "society",
    receiptPath: ["societyForm"],
    protocol: "omega-chat-society-inspection/v0",
    requiredPaths: [["topic"], ["status"], ["readOnly"], ["executed"], ["cliCommand"], ["requiredInputs"], ["inspectionCommands"], ["bridge"], ["sideEffects"], ["safeNextCommands"]],
    falsePaths: [["executed"], ["sideEffects", "launchesAgents"], ["sideEffects", "writesFiles"], ["sideEffects", "modelTurns"], ["bridge", "agentLaunch"], ["bridge", "commandExecution"]],
  },
  {
    command: "/society",
    invocation: "/society schedule-plan --json",
    family: "society",
    receiptPath: ["societySchedulePlan"],
    protocol: "omega-chat-society-schedule-plan/v0",
    requiredPaths: [["status"], ["readOnly"], ["executed"], ["planBuilt"], ["cliCommand"], ["bridge"], ["requiredInputs"], ["dueRun"], ["sideEffects"], ["safeNextCommands"]],
    falsePaths: [["executed"], ["planBuilt"], ["dueRun", "executed"], ["sideEffects", "schedulesDurableTasks"], ["sideEffects", "writesFiles"], ["sideEffects", "launchesAgents"], ["bridge", "durableScheduleWritten"], ["bridge", "commandExecution"]],
  },
  {
    command: "/clear",
    invocation: "/clear screen --json",
    family: "session",
    receiptPath: ["cleared"],
    protocol: "omega-chat-clear/v0",
    requiredPaths: [["mode"], ["screen"], ["memoryPreserved"], ["transcriptPreserved"], ["historyCleared"], ["transcriptReset"], ["terminalEscapes"], ["modelTurn"]],
    falsePaths: [["historyCleared"], ["transcriptReset"], ["terminalEscapes"], ["modelTurn"]],
  },
  {
    command: "/rewind",
    invocation: "/rewind 1 --json",
    family: "session",
    receiptPath: ["rewind"],
    protocol: "omega-chat-rewind/v0",
    requiredPaths: [["removedTurns"], ["removedMessages"], ["remainingMessages"], ["modelTurn"]],
    falsePaths: [["modelTurn"]],
  },
  {
    command: "/new",
    invocation: "/new --json",
    family: "session",
    receiptPath: ["new"],
    protocol: "omega-chat-new/v0",
    requiredPaths: [["historyCleared"], ["memoryPreserved"], ["transcriptReset"], ["modelTurn"]],
    falsePaths: [["modelTurn"]],
  },
  {
    command: "/clear",
    invocation: "/clear --json",
    family: "session",
    receiptPath: ["cleared"],
    protocol: "omega-chat-clear/v0",
    requiredPaths: [["mode"], ["screen"], ["historyCleared"], ["memoryPreserved"], ["transcriptPreserved"], ["transcriptReset"], ["terminalEscapes"], ["modelTurn"], ["screenClearCommand"]],
    falsePaths: [["screen"], ["terminalEscapes"], ["modelTurn"]],
  },
];

export function buildSlashCommandExecutionCoverage(
  records: readonly ChatCommandPaletteRecord[]
): ChatSlashCommandExecutionCoverage {
  const visibleCommands = new Set(records.map((record) => record.name));
  const nativeControls = records.filter((record) => TUI_NATIVE_ONLY_COMMANDS.has(record.name));
  const commandOnly = records.filter((record) =>
    record.turnEffect === "command-only" && !TUI_NATIVE_ONLY_COMMANDS.has(record.name)
  );
  const modelBacked = records.filter((record) => record.turnEffect !== "command-only");
  const modelBackedScenarioRecords = modelBacked
    .flatMap((record) => modelBackedExecutionScenarios(record.name));
  const modelBackedReceiptValidatedScenarios = modelBackedScenarioRecords.filter(hasModelBackedReceiptValidation);
  const nativeOnlyModelBacked = modelBacked
    .filter((record) => TUI_NATIVE_ONLY_MODEL_BACKED_COMMANDS.has(record.name))
    .map((record) => record.name);
  const missingModelBacked = modelBacked
    .filter((record) =>
      modelBackedExecutionScenarios(record.name).length === 0 &&
      !TUI_NATIVE_ONLY_MODEL_BACKED_COMMANDS.has(record.name)
    )
    .map((record) => record.name);
  const scenarios = commandOnly.flatMap((record) => commandOnlyExecutionScenarios(record));
  const invalidArgumentScenarios = INVALID_ARGUMENT_SCENARIOS
    .filter((scenario) => visibleCommands.has(scenario.command));
  const invalidArgumentFamilies = Array.from(new Set(invalidArgumentScenarios.map((scenario) => scenario.family))).sort();
  const missingInvalidArgumentScenarios = INVALID_ARGUMENT_SCENARIOS
    .filter((scenario) => !visibleCommands.has(scenario.command) && !isUnlistedByDesignCommand(scenario.command))
    .map((scenario) => scenario.command);
  const workflowCockpitScenarios = WORKFLOW_COCKPIT_SCENARIOS
    .filter((scenario) => visibleCommands.has(scenario.command));
  const workflowCockpitFamilies = Array.from(new Set(workflowCockpitScenarios.map((scenario) => scenario.family))).sort();
  const missingWorkflowCockpitScenarios = WORKFLOW_COCKPIT_SCENARIOS
    .filter((scenario) => !visibleCommands.has(scenario.command) && !isUnlistedByDesignCommand(scenario.command))
    .map((scenario) => scenario.command);
  const jsonReceiptScenarios = JSON_RECEIPT_SCENARIOS
    .filter((scenario) => visibleCommands.has(scenario.command));
  const jsonReceiptFamilies = Array.from(new Set(jsonReceiptScenarios.map((scenario) => scenario.family))).sort();
  const missingJsonReceiptScenarios = JSON_RECEIPT_SCENARIOS
    .filter((scenario) => !visibleCommands.has(scenario.command) && !isUnlistedByDesignCommand(scenario.command))
    .map((scenario) => scenario.command);
  return {
    protocol: "omega-chat-slash-command-execution-coverage/v0",
    releaseGate: "REL2-slash-command-execution",
    commandOnly: {
      commands: commandOnly.length,
      scenarios: scenarios.length,
    },
    modelBacked: {
      commands: modelBacked.length,
      scenarios: modelBackedScenarioRecords.length,
      receiptValidated: {
        commands: new Set(modelBackedReceiptValidatedScenarios.map((scenario) => scenario.command)).size,
        scenarios: modelBackedReceiptValidatedScenarios.length,
        protocols: Array.from(new Set(modelBackedReceiptValidatedScenarios.map((scenario) => scenario.protocol))).sort(),
      },
      missing: missingModelBacked,
      nativeOnly: nativeOnlyModelBacked,
    },
    invalidArguments: {
      commands: new Set(invalidArgumentScenarios.map((scenario) => scenario.command)).size,
      scenarios: invalidArgumentScenarios.length,
      families: invalidArgumentFamilies,
      missing: Array.from(new Set(missingInvalidArgumentScenarios)).sort(),
    },
    workflowCockpit: {
      commands: new Set(workflowCockpitScenarios.map((scenario) => scenario.command)).size,
      scenarios: workflowCockpitScenarios.length,
      families: workflowCockpitFamilies,
      missing: Array.from(new Set(missingWorkflowCockpitScenarios)).sort(),
    },
    jsonReceipts: {
      commands: new Set(jsonReceiptScenarios.map((scenario) => scenario.command)).size,
      scenarios: jsonReceiptScenarios.length,
      families: jsonReceiptFamilies,
      missing: Array.from(new Set(missingJsonReceiptScenarios)).sort(),
    },
    scenarios,
    modelBackedScenarios: modelBackedScenarioRecords,
    invalidArgumentScenarios,
    workflowCockpitScenarios,
    jsonReceiptScenarios,
    excludedNativeControls: nativeControls.flatMap((record) => [record.name, ...record.aliases]),
    excludedModelBacked: records
      .filter((record) => record.turnEffect !== "command-only")
      .map((record) => record.name),
  };
}

function modelBackedExecutionScenarios(command: string): readonly ChatSlashModelBackedExecutionScenario[] {
  const entry = MODEL_BACKED_SCENARIOS[command];
  if (entry === undefined) {
    return [];
  }
  if (isModelBackedScenarioArray(entry)) {
    return entry;
  }
  return [entry];
}

function isModelBackedScenarioArray(
  entry: ChatSlashModelBackedExecutionScenarioEntry
): entry is readonly ChatSlashModelBackedExecutionScenario[] {
  return Array.isArray(entry);
}

function hasModelBackedReceiptValidation(
  scenario: ChatSlashModelBackedExecutionScenario
): scenario is ChatSlashModelBackedExecutionScenario & { readonly receiptPath: readonly string[]; readonly protocol: string } {
  return scenario.receiptPath !== undefined && scenario.protocol !== undefined;
}

function commandOnlyExecutionScenarios(
  record: ChatCommandPaletteRecord
): readonly ChatSlashCommandExecutionScenario[] {
  const commands = [record.name, ...record.aliases];
  return commands.map((command, index) => ({
    command,
    invocation: commandOnlyInvocation(command, record),
    reason: index === 0 ? "canonical" : "alias",
    canonicalName: record.name,
  }));
}

function commandOnlyInvocation(command: string, record: ChatCommandPaletteRecord): string {
  if (record.usage.includes("--json")) {
    return `${command} --json`;
  }
  return record.acceptsArgs ? `${command} --json` : command;
}
