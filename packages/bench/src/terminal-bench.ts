import { access, cp, mkdir, mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import YAML from "yaml";
import {
  LocalSandbox,
  ProviderRegistry,
  createCanonicalAgentController,
  createSandboxAntiLeakViolationCollector,
  type AgentSpec,
  type AttestedOmegaSurface,
  type JsonObject,
  type SandboxAntiLeakPolicy,
  type SandboxAntiLeakViolation
} from "@omega/core";
import { registerTerminalTools } from "./terminal-tools.js";
import { attestTerminalBenchSurface } from "./terminal-bench-surface-attestation.js";
import type {
  TerminalBenchAgentOptions,
  TerminalBenchRepairLoopOptions,
  TerminalBenchRepairLoopPlan,
  TerminalBenchRepairLoopStep,
  TerminalBenchRunPlan,
  TerminalBenchSafeRepairRuntime,
  TerminalBenchSafeRepairRuntimeOptions,
  TerminalBenchTask,
  TerminalBenchToolName,
  TerminalBenchValidationOptions,
  TerminalBenchValidationResult
} from "./types.js";

export const terminalBenchToolNames = [
  "terminal.exec",
  "terminal.read_file",
  "terminal.write_file",
  "terminal.list_files"
] as const satisfies readonly TerminalBenchToolName[];

export async function loadTerminalBenchTask(taskDir: string): Promise<TerminalBenchTask> {
  const resolvedTaskDir = path.resolve(taskDir);
  const taskYaml = path.join(resolvedTaskDir, "task.yaml");
  const parsed = YAML.parse(await readFile(taskYaml, "utf8")) as JsonObject;
  const instruction = stringField(parsed, "instruction");

  if (!instruction.trim()) {
    throw new Error(`Terminal-Bench task is missing instruction: ${taskYaml}`);
  }

  const task = {
    id: path.basename(resolvedTaskDir),
    taskDir: resolvedTaskDir,
    instruction,
    ...optionalString(parsed, "author_name", "authorName"),
    ...optionalString(parsed, "author_email", "authorEmail"),
    ...optionalString(parsed, "difficulty", "difficulty"),
    ...optionalString(parsed, "category", "category"),
    tags: arrayOfStrings(parsed.tags),
    ...optionalString(parsed, "parser_name", "parserName"),
    ...optionalNumber(parsed, "max_agent_timeout_sec", "maxAgentTimeoutSec"),
    ...optionalNumber(parsed, "max_test_timeout_sec", "maxTestTimeoutSec"),
    ...optionalBoolean(parsed, "run_tests_in_same_shell", "runTestsInSameShell"),
    ...optionalBoolean(parsed, "disable_asciinema", "disableAsciinema"),
    ...optionalNumber(parsed, "expert_time_estimate_min", "expertTimeEstimateMin"),
    ...optionalNumber(parsed, "junior_time_estimate_min", "juniorTimeEstimateMin"),
    paths: {
      taskYaml,
      ...(await exists(path.join(resolvedTaskDir, "Dockerfile")) ? { dockerfile: path.join(resolvedTaskDir, "Dockerfile") } : {}),
      ...(await exists(path.join(resolvedTaskDir, "docker-compose.yaml"))
        ? { dockerCompose: path.join(resolvedTaskDir, "docker-compose.yaml") }
        : {}),
      ...(await exists(path.join(resolvedTaskDir, "run-tests.sh")) ? { runTests: path.join(resolvedTaskDir, "run-tests.sh") } : {}),
      ...(await exists(path.join(resolvedTaskDir, "solution.sh")) ? { solution: path.join(resolvedTaskDir, "solution.sh") } : {}),
      ...(await isDirectory(path.join(resolvedTaskDir, "tests")) ? { testsDir: path.join(resolvedTaskDir, "tests") } : {})
    },
    raw: parsed
  } satisfies TerminalBenchTask;

  return task;
}

export function createTerminalBenchAgentSpec(task: TerminalBenchTask, options: TerminalBenchAgentOptions): AgentSpec {
  const timeoutMs = options.timeoutMs ?? Math.ceil((task.maxAgentTimeoutSec ?? 900) * 1000);
  const repairLoop = createTerminalBenchRepairLoopPlan(task, {
    ...(options.maxRepairIterations !== undefined ? { maxIterations: options.maxRepairIterations } : {})
  });
  return {
    id: options.id ?? `omega-tbench-${task.id}`,
    name: options.name ?? `Omega Terminal Agent: ${task.id}`,
    model: options.model,
    instructions: [
      "You are an autonomous terminal agent optimized for Terminal-Bench 2.0 style tasks.",
      "Solve the task by inspecting the filesystem, running commands, editing files, and validating your work with tests.",
      "Prefer short feedback loops: inspect, modify, run the narrowest relevant test, then iterate.",
      "Do not stop after explaining a plan. Finish the work in the sandbox and leave the required artifacts in place.",
      "Use terminal tools for every filesystem or shell action. Treat tool output as evidence.",
      "When tests fail, diagnose from stderr/stdout and continue until the task is solved or the time budget is exhausted.",
      "",
      formatTerminalBenchRepairLoop(repairLoop)
    ].join("\n"),
    modalities: ["text", "file", "event"],
    tools: [...terminalBenchToolNames],
    memory: {
      enabled: true,
      scopes: ["agent", "session", "workspace"],
      topK: 12,
      writeUserMessages: true,
      writeAssistantMessages: true,
      tags: ["terminal-bench", task.id]
    },
    learning: {
      mode: "supervised",
      minConfidence: 0.7,
      promoteAfter: 2,
      scopes: ["agent", "workspace"],
      reviewRequiredFor: ["procedure", "safety"]
    },
    sandbox: {
      mode: "local",
      root: options.sandboxRoot ?? task.taskDir,
      network: "full", // what a local run always had: tasks install packages; "egress" needs an allowlist and holds on macOS only
      timeoutMs
    },
    metadata: {
      benchmark: "terminal-bench",
      benchmarkVersionTarget: "2.0",
      taskId: task.id,
      category: task.category ?? "",
      difficulty: task.difficulty ?? "",
      tags: task.tags
    }
  };
}

export function createTerminalBenchRunPlan(task: TerminalBenchTask, options: TerminalBenchAgentOptions): TerminalBenchRunPlan {
  const repairLoop = createTerminalBenchRepairLoopPlan(task, {
    ...(options.maxRepairIterations !== undefined ? { maxIterations: options.maxRepairIterations } : {})
  });
  return {
    task,
    agent: createTerminalBenchAgentSpec(task, options),
    requiredTools: [...terminalBenchToolNames],
    repairLoop,
    benchmarkObjective: [
      `Task ${task.id}`,
      task.category ? `Category: ${task.category}` : undefined,
      task.difficulty ? `Difficulty: ${task.difficulty}` : undefined,
      "Goal: complete the task in the terminal sandbox and pass its tests.",
      "",
      formatTerminalBenchRepairLoop(repairLoop),
      "",
      task.instruction
    ]
      .filter((line): line is string => Boolean(line))
      .join("\n")
  };
}

export function createTerminalBenchRepairLoopPlan(
  task: TerminalBenchTask,
  options: TerminalBenchRepairLoopOptions = {}
): TerminalBenchRepairLoopPlan {
  const maxIterations = positiveInteger(options.maxIterations ?? 4, "maxIterations");
  const validationCommand = task.paths.runTests ? `bash ${relativeInside(task.taskDir, task.paths.runTests)}` : undefined;
  const testSurface = task.paths.testsDir ? `tests directory: ${relativeInside(task.taskDir, task.paths.testsDir)}` : "tests directory: discover";
  const testEntrypoint = validationCommand ? `validator: ${validationCommand}` : "validator: discover run-tests.sh equivalent";
  const solutionPath = task.paths.solution ? relativeInside(task.taskDir, task.paths.solution) : "solution.sh";
  const steps: TerminalBenchRepairLoopStep[] = [
    {
      id: "inspect-workspace",
      phase: "inspect",
      title: "Map task surface",
      objective:
        "List the root, read task instructions and manifests, identify language/framework entry points, and capture the first failing command before editing.",
      tools: ["terminal.list_files", "terminal.read_file", "terminal.exec"],
      evidence: ["root file tree", "task.yaml instruction", testSurface, testEntrypoint, "first failure stdout/stderr"],
      stopCondition: "You can name the relevant source files, test entry point, and first observed failure.",
      ...(validationCommand ? { commandHint: `${validationCommand} if it is cheap enough for an initial failure sample` } : {})
    },
    {
      id: "hypothesize-failure",
      phase: "hypothesize",
      title: "Choose one repair hypothesis",
      objective:
        "Connect the failing assertion or command output to a small source area, then pick the lowest-risk hypothesis to test next.",
      tools: ["terminal.read_file", "terminal.exec", "terminal.list_files"],
      evidence: ["failing assertion or error line", "related source snippets", "dependency or config files", "assumption to invalidate"],
      stopCondition: "The next edit is tied to one concrete failure mode and has a reversible scope."
    },
    {
      id: "minimal-edit",
      phase: "edit",
      title: "Apply the smallest coherent fix",
      objective:
        "Modify only the files needed for the active hypothesis, preserve existing style, and avoid broad rewrites until a narrow test proves the direction.",
      tools: ["terminal.read_file", "terminal.write_file", "terminal.exec"],
      evidence: ["files changed", "reason for each change", "syntax or lint check output"],
      stopCondition: "The workspace contains a coherent candidate fix and no unrelated edits."
    },
    {
      id: "narrow-test",
      phase: "narrow-test",
      title: "Run the fastest meaningful check",
      objective:
        "Run the smallest targeted test, script, compiler, or reproducer that exercises the changed behavior before spending time on full validation.",
      tools: ["terminal.exec", "terminal.read_file"],
      evidence: ["targeted command", "exit code", "bounded stdout/stderr", "new failure if any"],
      stopCondition: "The targeted check passes or produces a sharper failure for the next loop.",
      ...(validationCommand ? { commandHint: `Prefer a narrower command; fall back to ${validationCommand} when no narrow check exists` } : {})
    },
    {
      id: "full-validation",
      phase: "full-test",
      title: "Run official validation",
      objective:
        "Run the task validator from a clean enough state, confirm all required tests pass, and stop only after validation success or budget exhaustion.",
      tools: ["terminal.exec"],
      evidence: ["official validation command", "exit code", "duration", "final stdout/stderr"],
      stopCondition: "The official validator exits successfully without timeout.",
      ...(validationCommand ? { commandHint: validationCommand } : {})
    }
  ];

  return {
    taskId: task.id,
    maxIterations,
    ...(validationCommand ? { validationCommand } : {}),
    steps,
    antiLeakPolicy: {
      memoryScopes: ["session", "task-workspace"],
      blockedPromotionTags: [
        "benchmark-private",
        "containsTaskPrivateData",
        "task-instruction",
        "test-fixture",
        "solution"
      ],
      forbiddenPaths: [solutionPath],
      promotionRule:
        "Only aggregate procedural lessons may be reviewed for durable promotion; exact task instructions, tests, outputs, and fixes stay task-scoped."
    }
  };
}

export function formatTerminalBenchRepairLoop(plan: TerminalBenchRepairLoopPlan): string {
  const stepLines = plan.steps.flatMap((step, index) => [
    `${index + 1}. [${step.phase}] ${step.title}`,
    `   Objective: ${step.objective}`,
    `   Tools: ${step.tools.join(", ")}`,
    `   Evidence: ${step.evidence.join("; ")}`,
    `   Stop: ${step.stopCondition}`,
    ...(step.commandHint ? [`   Command hint: ${step.commandHint}`] : [])
  ]);

  return [
    "Terminal-Bench repair loop contract:",
    `Max repair iterations: ${plan.maxIterations}`,
    ...stepLines,
    "Integrity policy:",
    `   Never read: ${plan.antiLeakPolicy.forbiddenPaths.join(", ")}`,
    `   Memory scopes: ${plan.antiLeakPolicy.memoryScopes.join(", ")}`,
    `   Block promotion tags: ${plan.antiLeakPolicy.blockedPromotionTags.join(", ")}`,
    `   Promotion rule: ${plan.antiLeakPolicy.promotionRule}`,
    `   Final validation: ${plan.validationCommand ?? "discover and run the task's official validator"}`
  ].join("\n");
}

/**
 * Absolute harness paths that must stay read-only for a task: its
 * `run-tests.sh` and `tests/` directory when present. Used to build the
 * anti-leak `readOnlyPaths`.
 */
export function terminalBenchHarnessPaths(task: TerminalBenchTask): string[] {
  const paths: string[] = [];
  if (task.paths.runTests) {
    paths.push(task.paths.runTests);
  }
  if (task.paths.testsDir) {
    paths.push(task.paths.testsDir);
  }
  return paths;
}

/**
 * Harness paths relative to the task root, for pristine-copy grading overlay
 * (see {@link TerminalBenchPristineGradeOptions.harnessPaths}).
 */
export function terminalBenchHarnessRelativePaths(task: TerminalBenchTask): string[] {
  return terminalBenchHarnessPaths(task).map((absolute) => relativeInside(task.taskDir, absolute));
}

/**
 * Derives an opt-in {@link SandboxAntiLeakPolicy} from a task: the solution is
 * forbidden (no read/write), and the grading harness is read-only (worker may
 * read/run it but never overwrite it). This is the enforcement counterpart to
 * the prompt-text-only `antiLeakPolicy.forbiddenPaths`.
 */
export function terminalBenchSandboxAntiLeakPolicy(
  task: TerminalBenchTask,
  onViolation?: (violation: SandboxAntiLeakViolation) => void
): SandboxAntiLeakPolicy {
  const forbiddenPaths: string[] = [];
  if (task.paths.solution) {
    forbiddenPaths.push(task.paths.solution);
  }
  const readOnlyPaths = terminalBenchHarnessPaths(task);
  const forbiddenCommandTokens = forbiddenPaths.map((entry) => path.basename(entry));
  return {
    forbiddenPaths,
    readOnlyPaths,
    forbiddenCommandTokens,
    ...(onViolation ? { onViolation } : {})
  };
}

/**
 * Builds a {@link LocalSandbox} wired with the task's anti-leak policy plus a
 * live violations collector. Use the returned `violations` array with the
 * repair loop's `integrity` option to surface a gate-failing integrity signal.
 * When you do not need enforcement, construct
 * `new LocalSandbox({ mode: "local", root: task.taskDir, inheritEnv: true })` directly.
 */
export function terminalBenchAntiLeakSandbox(
  task: TerminalBenchTask,
  options: { readonly root?: string } = {}
): { readonly sandbox: LocalSandbox; readonly violations: readonly SandboxAntiLeakViolation[] } {
  const collector = createSandboxAntiLeakViolationCollector();
  const sandbox = new LocalSandbox({
    mode: "local",
    root: options.root ?? task.taskDir,
    // Benchmark runs keep the host environment.
    inheritEnv: true,
    antiLeak: terminalBenchSandboxAntiLeakPolicy(task, collector.onViolation)
  });
  return { sandbox, violations: collector.violations };
}

/**
 * Creates the benchmark-safe repair-loop execution bundle: a guarded
 * LocalSandbox, an OmegaRuntime whose terminal tools use that same sandbox,
 * pristine-harness grading options, and the integrity collector that marks
 * attempted leaks as gate-failing. Use this instead of manually wiring
 * `new LocalSandbox({ mode: "local", root: task.taskDir, inheritEnv: true })` for
 * Terminal-Bench credibility runs.
 */
export async function createTerminalBenchSafeRepairRuntime(
  task: TerminalBenchTask,
  options: TerminalBenchSafeRepairRuntimeOptions
): Promise<TerminalBenchSafeRepairRuntime> {
  const root = options.sandboxRoot ?? task.taskDir;
  if (path.resolve(root) !== path.resolve(task.taskDir)) {
    throw new Error(
      "Terminal-Bench safe repair runtime currently requires sandboxRoot to equal task.taskDir so anti-leak paths and pristine grading stay aligned."
    );
  }
  const { sandbox, violations } = terminalBenchAntiLeakSandbox(task, { root });
  const pristineHarnessPaths = terminalBenchHarnessRelativePaths(task);
  const pristineHarnessSourceDir = await mkdtemp(path.join(tmpdir(), `omega-tbench-harness-${task.id}-`));
  for (const harnessRelative of pristineHarnessPaths) {
    const source = path.join(task.taskDir, harnessRelative);
    const destination = path.join(pristineHarnessSourceDir, harnessRelative);
    await mkdir(path.dirname(destination), { recursive: true });
    await cp(source, destination, { recursive: true, force: true });
  }
  // ONE canonical controller where a raw `new OmegaRuntime` stood: the options are forwarded
  // VERBATIM (`createCanonicalAgentController` constructs the runtime itself and derives the
  // resolved-runtime manifest from it), so behaviour is unchanged and this assembly can attest
  // through the same core attestor as every other surface.
  const controller = createCanonicalAgentController({
    runtimeOptions: {
      providers: new ProviderRegistry().register(options.provider),
      tools: registerTerminalTools(undefined, options.toolOptions ?? {}),
      maxTurns: options.maxTurns ?? 8, toolConcurrency: 1, // one call at a time, so scores stay comparable with runs made before the default became 4
      sandboxFactory: () => sandbox
    },
    organProfileId: "terminal-bench-safe-repair-lean/v1",
    budgetMode: "bounded"
  });
  const runtime = controller.runtime;
  const integrity = {
    collectedViolations: violations,
    pristineHarnessPaths,
    pristineHarnessSourceDir,
    workerRoot: root
  };
  const repairOptions = {
    runtime,
    sandbox,
    integrity,
    ...(options.testTimeoutMs !== undefined ? { testTimeoutMs: options.testTimeoutMs } : {}),
    ...(options.env !== undefined ? { env: options.env } : {})
  };
  return {
    runtime,
    sandbox,
    violations,
    pristineHarnessPaths,
    pristineHarnessSourceDir,
    integrity,
    repairOptions,
    controller,
    // AUDIT §4 invariant 1, deferred to the moment the agent exists: the bundle is assembled
    // before the repair plan's agent, so sealing happens here but with the caller's exact spec.
    // Same controller, same sandbox — the attestation describes the runtime the loop will run.
    attestSurfaceParity: (agent: AgentSpec, executionId: string): AttestedOmegaSurface =>
      attestTerminalBenchSurface({
        controller,
        agent,
        executionId,
        provider: options.provider,
        // The same pure derivation the sandbox's own policy used (:295), recomputed rather than
        // read off the private policy — identical input, identical value. The anti-leak policy's
        // `forbiddenPaths` is optional in the type; this task's policy always builds it, and an
        // absent list is honestly empty.
        forbiddenPaths: terminalBenchSandboxAntiLeakPolicy(task).forbiddenPaths ?? [],
        sandboxRoot: root,
        taskId: task.id
      })
  };
}

export async function validateTerminalBenchTask(
  task: TerminalBenchTask,
  options: TerminalBenchValidationOptions
): Promise<TerminalBenchValidationResult> {
  if (!task.paths.runTests) {
    throw new Error(`Terminal-Bench task has no run-tests.sh: ${task.id}`);
  }

  const start = Date.now();
  const testDir = task.paths.testsDir ? relativeInside(task.taskDir, task.paths.testsDir) : "tests";
  const command = "bash";
  const runTestsRelative = relativeInside(task.taskDir, task.paths.runTests);

  if (options.pristineGrade) {
    const result = await gradeFromPristineHarness(task, runTestsRelative, testDir, options);
    return {
      taskId: task.id,
      passed: result.exitCode === 0 && !result.timedOut,
      durationMs: Date.now() - start,
      command: `${command} ${runTestsRelative}`,
      result,
      pristineGraded: true
    };
  }

  const result = await options.sandbox.run({
    command,
    args: [runTestsRelative],
    cwd: ".",
    timeoutMs: options.testTimeoutMs ?? Math.ceil((task.maxTestTimeoutSec ?? 180) * 1000),
    env: {
      TEST_DIR: testDir,
      ...(options.env ?? {})
    }
  });

  return {
    taskId: task.id,
    passed: result.exitCode === 0 && !result.timedOut,
    durationMs: Date.now() - start,
    command: `${command} ${runTestsRelative}`,
    result
  };
}

/**
 * Grades a worker's solution against a pristine copy of the harness. The
 * worker's (possibly mutated) workspace is staged into a throwaway directory,
 * then the harness files (run-tests.sh, tests/) are overlaid from the untouched
 * `harnessSourceDir` so a worker rewrite of the validator cannot corrupt the
 * grade. The grading sandbox has no anti-leak guard, so grading legitimately
 * reads tests/ even when the worker was forbidden from doing so.
 */
async function gradeFromPristineHarness(
  task: TerminalBenchTask,
  runTestsRelative: string,
  testDir: string,
  options: TerminalBenchValidationOptions
): Promise<TerminalBenchValidationResult["result"]> {
  const pristine = options.pristineGrade;
  if (!pristine) {
    throw new Error("pristineGrade options are required for pristine grading.");
  }
  const stagingRoot =
    pristine.stagingRoot ?? (await mkdtemp(path.join(tmpdir(), `omega-tbench-grade-${task.id}-`)));

  // Stage the worker's current workspace, then overlay harness files from the
  // pristine source so the validator is exactly the task author's version.
  await cp(pristine.workerRoot, stagingRoot, { recursive: true, force: true });
  for (const harnessRelative of pristine.harnessPaths) {
    const safeRelative = relativeInside(pristine.harnessSourceDir, path.resolve(pristine.harnessSourceDir, harnessRelative));
    await cp(path.join(pristine.harnessSourceDir, safeRelative), path.join(stagingRoot, safeRelative), {
      recursive: true,
      force: true
    });
  }

  const gradingSandbox = new LocalSandbox({ mode: "local", root: stagingRoot, inheritEnv: true }); // benchmark runs keep the host environment
  return gradingSandbox.run({
    command: "bash",
    args: [runTestsRelative],
    cwd: ".",
    timeoutMs: options.testTimeoutMs ?? Math.ceil((task.maxTestTimeoutSec ?? 180) * 1000),
    env: {
      TEST_DIR: testDir,
      ...(options.env ?? {})
    }
  });
}

function stringField(input: JsonObject, key: string): string {
  const value = input[key];
  return typeof value === "string" ? value : "";
}

function optionalString(input: JsonObject, yamlKey: string, outputKey: string): Record<string, string> {
  const value = input[yamlKey];
  return typeof value === "string" ? { [outputKey]: value } : {};
}

function optionalNumber(input: JsonObject, yamlKey: string, outputKey: string): Record<string, number> {
  const value = input[yamlKey];
  return typeof value === "number" ? { [outputKey]: value } : {};
}

function optionalBoolean(input: JsonObject, yamlKey: string, outputKey: string): Record<string, boolean> {
  const value = input[yamlKey];
  return typeof value === "boolean" ? { [outputKey]: value } : {};
}

function positiveInteger(value: number, field: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Expected positive integer for ${field}`);
  }
  return value;
}

function arrayOfStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isDirectory();
  } catch {
    return false;
  }
}

function relativeInside(root: string, target: string): string {
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Path escapes Terminal-Bench task root: ${target}`);
  }
  return relative;
}
