import { existsSync, realpathSync } from "node:fs";
import { omegaDocsUrl } from "./docs-urls.js";
import { LANGGRAPH_PYTHON_NEXT_COMMANDS, LANGGRAPH_PYTHON_TEMPLATE, LANGGRAPH_PYTHON_WITHOUT_UV_COMMAND, LANGGRAPH_PYTHON_WITHOUT_UV_LINE, ensureStarterDirectory, langGraphPythonStarterFiles } from "./init-langgraph-python.js";
import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkFrameworkBundleFiles,
  compileAgentBlueprint,
  createAgentBuilderFirstRunProof,
  createAgentBuilderFirstRunEvalSuite,
  createAgentBuilderFirstRunSimulationScenario,
  createAgentBuilderPlanFromBrief,
  createAgentBlueprintFromSpec,
  createFrameworkBundle,
  frameworkBundleToFiles,
  generatedArtifactSchemaStamp,
  stampGeneratedArtifact,
  type AgentSpec,
  type AgentBuilderFirstRunProof,
  type AgentBuilderBriefCategory,
  type AgentWorkflow,
  type JsonObject,
  type SandboxNetworkNoneHostInput,
  type SandboxNetworkNoneHostReport,
  type SandboxNetworkFixParts, type SandboxPolicy
} from "@omega/core";

import { chooseInitSandboxForHost } from "./init-sandbox-host.js";
import { initModelEnvironment } from "./init-command-model.js";
import { scaffoldCapabilitiesManifest } from "./scaffold-capabilities.js";
import { scaffoldDependencyPlan, scaffoldOverrideFields, type ScaffoldDependencyPlan } from "./scaffold-dependencies.js";
import {
  isApprovalToolName,
  scaffoldSkillInstructions,
  scaffoldToolDescriptor,
  titleFromToolName,
  toolDescription
} from "./scaffold-tool-descriptors.js";
import { autoSandbox, createSandboxRoot, defaultBrief, SCAFFOLD_SANDBOX_ROOT, toolSecretEnv, withExactSandbox } from "./scaffold-sandbox.js";

const cliModuleDir = path.dirname(fileURLToPath(import.meta.url));

export interface InitCommandIo {
  readonly stdout?: {
    write(chunk: string): void;
  };
  readonly stderr?: {
    write(chunk: string): void;
  };
  /**
   * Test seam: the host's network-"none" probes (the confinement probe's and Docker's). Unset, `omega init`
   * asks this host.
   */
  readonly sandboxNetworkHost?: SandboxNetworkNoneHostInput;
  /**
   * Test seam: the user's pnpm version for the install line (a string; null where no pnpm runs; undefined where it
   * could not tell). Unset, `omega init` asks `pnpm --version` (only without --json, for a pnpm project).
   */
  readonly pnpmVersion?: () => string | null | undefined;
}

/** The sandbox `omega init` wrote, and the one line it printed about it. */
export interface InitCommandSandboxResult {
  /** The mode the spec got. */
  readonly mode: SandboxPolicy["mode"] | "none";
  /** The spec's `network`, when it has one. */
  readonly network?: SandboxPolicy["network"];
  /** The full `Sandbox:` line; where the host refuses its shell commands, the human output prints a short one instead. */
  readonly line: string;
  /** Whether a local sandbox holds network "none" on this host; present when the scaffold asked for a local one. */
  readonly networkNoneHost?: SandboxNetworkNoneHostReport;
}

export interface InitCommandResult {
  readonly action: "init";
  readonly targetDir: string;
  readonly agentId: string; /** The approval step every run of the scaffolded workflow waits at; absent when it has none. */ readonly workflowApproval?: InitWorkflowApproval;
  readonly category: AgentBuilderBriefCategory;
  readonly signals: readonly string[];
  readonly tools: readonly string[];
  readonly guardrails: readonly string[];
  readonly firstRun: AgentBuilderFirstRunProof;
  readonly files: readonly string[];
  readonly frameworkCheck: {
    readonly passed: boolean;
    readonly errors: number;
    readonly warnings: number;
  };
  readonly commands: readonly string[];
  readonly sandbox: InitCommandSandboxResult;
}

interface InitFile {
  readonly path: string;
  readonly content: string;
}

export async function initCommand(args: readonly string[], io: InitCommandIo = {}): Promise<number> {
  // `--help`/`-h` ANYWHERE is a help request, checked before any value is parsed or any file written:
  // `omega init my-agent --help` and `omega init -h` used to scaffold a full project (CLI-AL-03).
  if (args[0] === "help" || hasFlag(args, "--help") || hasFlag(args, "-h")) {
    printInitHelp(io);
    return 0;
  }

  const targetDir = initTargetDir(args); // every option is checked before anything is read or written (DX-01)
  const template = valueAfter(args, "--template");
  if (template !== undefined) return initTemplate(template, targetDir, args, io);
  const name = valueAfter(args, "--name") ?? titleFromDir(targetDir);
  const id = sanitizeId(valueAfter(args, "--id") ?? name);
  const model = valueAfter(args, "--model") ?? "echo";
  const modelEnvironment = initModelEnvironment(model);
  const category = optionalCategory(valueAfter(args, "--category"));
  const brief = valueAfter(args, "--brief") ?? defaultBrief(name, category);
  const requestedSandbox = valueAfter(args, "--sandbox");
  const sandboxMode = optionalSandboxMode(requestedSandbox ?? "local");
  const sandboxProvider = optionalSandboxProvider(sandboxMode, valueAfter(args, "--sandbox-provider"));
  const force = hasFlag(args, "--force");
  const json = hasFlag(args, "--json"); const declared = initRefusesOutsideCheckout(); if (declared && initNeedsOmegaPackages(args, category, sandboxMode)) return refuseInitOutsideCheckout(io, json); // an installed omega writes a declared agent (initDeclaredAgent)

  const briefPlan = createAgentBuilderPlanFromBrief(brief, {
    id,
    model,
    ...(category === undefined ? {} : { category }) // an explicit --category picks the template outright
  });
  // A local sandbox with network "none" (the default project, a personal brief under --sandbox auto) is checked
  // against this host before anything is written: where it would refuse every shell command, Docker holds
  // "none" instead when it answers, and the one Sandbox: line says which (init-sandbox-host.ts).
  const plannedSandbox = sandboxMode === "auto"
    ? autoSandbox(briefPlan.agent.sandbox)
    : sandboxForInit(sandboxMode, briefPlan.agent.sandbox, sandboxProvider);
  const sandboxChoice = chooseInitSandboxForHost(plannedSandbox, {
    explicitLocal: requestedSandbox === "local",
    ...(io.sandboxNetworkHost !== undefined ? { host: io.sandboxNetworkHost } : {})
  });
  const agentSpec = scaffoldAgentFromBriefPlan(briefPlan.agent, {
    brief,
    id,
    name,
    sandboxMode,
    sandbox: sandboxChoice.sandbox,
    recommendedTools: briefPlan.recommendedTools,
    recommendedSkills: briefPlan.recommendedSkills,
    recommendedHandoffs: briefPlan.recommendedHandoffs,
    ...(sandboxChoice.sandbox !== plannedSandbox ? { sandboxNote: sandboxChoice.line } : {})
  });
  const workflow = scaffoldWorkflowFromBriefPlan(briefPlan.workflow, agentSpec, name, id);
  // The host's answer, where init asked it: a local "none" sandbox it refuses is `blocked` (refused), never ready.
  const firstRun = firstRunProofForInit(
    createAgentBuilderFirstRunProof(agentSpec, workflow, sandboxChoice.host !== undefined ? { networkNoneHost: sandboxChoice.host } : {}),
    id, agentSpec.model, agentSpec.sandbox?.secretEnv ?? []
  );
  const blueprint = createAgentBlueprintFromSpec(agentSpec, {
    id: `${id}-blueprint`,
    name: `${name} Blueprint`,
    includeDefaultReleaseGates: true,
    includeDeployment: true
  });
  const build = compileAgentBlueprint(blueprint); if (declared) return initDeclaredAgent(io, { args, targetDir, id, name, model, brief, modelEnvironment, requestedSandbox, force, json, workflow, agentSpec: withExactSandbox(build.agent ?? agentSpec, agentSpec.sandbox), plannedSandbox, sandboxChoice, sandboxHost: sandboxChoice.host });
  const scaffoldBriefPlan = {
    ...briefPlan,
    agent: agentSpec,
    workflow,
    title: name,
    summary: agentSpec.description ?? briefPlan.summary,
    firstRun
  };
  const expectedOutputContains = model === "echo" ? "Echo:" : undefined;
  const smokeEval = stampGeneratedArtifact(createAgentBuilderFirstRunEvalSuite(scaffoldBriefPlan, {
    id: `${id}-smoke-eval`,
    name: `${name} Smoke Eval`,
    source: "omega.init",
    ...(expectedOutputContains === undefined ? {} : { expectedOutputContains })
  }), "eval_suite");
  const rehearsal = stampGeneratedArtifact(createAgentBuilderFirstRunSimulationScenario(scaffoldBriefPlan, {
    id: `${id}-operator-rehearsal`,
    name: `${name} Operator Rehearsal`,
    source: "omega.init",
    ...(expectedOutputContains === undefined ? {} : { expectedOutputContains })
  }), "simulation_scenario");
  const frameworkCases = smokeEval.cases.slice(0, 4).map((evalCase) => ({
    id: evalCase.id,
    // The first-run builder emits single-input cases, though its return type also permits conversations.
    input: evalCase.input!,
    ...(expectedOutputContains === undefined ? {} : { expectedOutputContains }),
    ...(evalCase.tags === undefined ? {} : { tags: evalCase.tags }),
    ...(evalCase.metadata === undefined ? {} : { metadata: evalCase.metadata })
  }));
  const frameworkBundle = createFrameworkBundle({
    id: `${id}-framework`,
    name: `${name} Framework Bundle`,
    agents: [agentSpec],
    workflows: [workflow],
    cases: frameworkCases,
    metadata: {
      source: "omega.init",
      category: briefPlan.category,
      signals: [...briefPlan.signals],
      ...generatedArtifactSchemaStamp("framework_bundle")
    }
  });
  const frameworkFiles = frameworkBundleToFiles(frameworkBundle, {
    basePath: `.omega/framework/${id}`
  });
  const frameworkManifest = frameworkFiles.find((file) => file.kind === "manifest")?.content;
  if (frameworkManifest === undefined) {
    throw new Error("omega init could not create a framework bundle manifest.");
  }
  const frameworkCheck = checkFrameworkBundleFiles({
    manifest: frameworkManifest,
    files: frameworkFiles
      .filter((file) => file.kind !== "manifest")
      .map((file) => ({ path: file.path, content: file.content })),
    baseDir: targetDir
  });
  // One dependency plan, used by the generated package.json, sources, README and next commands, so
  // what the project installs and what the README claims cannot drift.
  const dependencyPlan = scaffoldDependencyPlan({
    fromDir: cliModuleDir,
    override: process.env.OMEGA_INIT_CORE_DEPENDENCY,
    includeHostedSandbox: agentSpec.sandbox?.mode === "remote"
  });
  // Where the host moved the sandbox to Docker, pulling its image comes first: otherwise the first command's
  // `docker create` pulls it inside that command's start budget (its timeout, 60 seconds at most).
  const dockerForHost = sandboxChoice.sandbox !== plannedSandbox && sandboxChoice.sandbox?.mode === "docker"
    ? sandboxChoice.sandbox.image
    : undefined;
  // This tag is built from source, not pulled from a public registry. Ship its recipe with the project.
  const buildSandboxImage = agentSpec.sandbox?.mode === "docker" && agentSpec.sandbox.image === "omega-agent-sandbox:latest";
  const commands = [
    ...(buildSandboxImage ? ["docker build -t omega-agent-sandbox:latest ./sandbox"] : []),
    ...(dockerForHost !== undefined ? [`docker pull ${dockerForHost}`] : []),
    ...initCommands(id, dependencyPlan.packageManager)
  ];
  const files: InitFile[] = [
    ...(buildSandboxImage ? [{ path: "sandbox/Dockerfile", content: sandboxDockerfileSource() }] : []),
    { path: "omega.agent.json", content: jsonContent(withExactSandbox(build.agent ?? agentSpec, agentSpec.sandbox)) },
    // Declares the tools/skills the spec references so `omega run` can execute this scaffold.
    { path: "omega.capabilities.json", content: jsonContent(scaffoldCapabilitiesManifest(agentSpec)) },
    { path: "omega.workflow.json", content: jsonContent(workflow) },
    { path: "omega.blueprint.json", content: jsonContent(blueprint) },
    { path: "omega.eval.json", content: jsonContent(smokeEval) },
    { path: "omega.simulation.json", content: jsonContent(rehearsal) },
    { path: ".omega/first-run.json", content: jsonContent(firstRun) },
    { path: ".omega/first-run-evidence.json", content: jsonContent(firstRunEvidenceTemplate()) },
    { path: "quickstart.ts", content: quickstartSource(agentSpec, dependencyPlan.rootPackage, dependencyPlan.hostedSandboxPackage) },
    { path: "tools.ts", content: toolsSource(agentSpec, dependencyPlan.rootPackage) },
    { path: "skills.ts", content: skillsSource(agentSpec, dependencyPlan.rootPackage) },
    { path: "scripts/check-scaffold.ts", content: scaffoldCheckSource() },
    { path: "AGENTS.md", content: agentsMd(agentSpec, firstRun) },
    { path: "README.md", content: readmeSource({ name, id, model, commands, runIt: initReadmeRunIt(commands, dependencyPlan), firstRun, dependencyPlan, sandboxNote: initRefusedSandboxLine(sandboxChoice), sandboxFixParts: initRefusedSandboxFixParts(sandboxChoice), sandboxHost: ownField(sandboxChoice, "host"), rerunArgs: initRerunArgs(args), dockerSandbox: initDockerRerunSandbox(requestedSandbox) }) },
    { path: "package.json", content: jsonContent(packageJson(name, id, dependencyPlan)) }, ...initPnpmWorkspaceFiles(dependencyPlan), // pnpm 10+ reads overrides there
    { path: "tsconfig.json", content: jsonContent(tsconfigJson()) },
    { path: ".env.example", content: envExample(modelEnvironment, agentSpec.tools ?? []) },
    // Fail-closed: ignore everything under .omega/ (runtime state + chat transcripts)
    // by default, then re-include only the scaffold's committable project files. New
    // runtime artifacts (e.g. chat-sessions.json) are ignored automatically.
    { path: ".gitignore", content: ".omega/*\n!.omega/first-run.json\n!.omega/first-run-evidence.json\n!.omega/framework/\nnode_modules/\ndist/\n.env\n" },
    ...frameworkFiles.map((file) => ({ path: file.path, content: jsonContent(file.content) }))
  ];

  await mkdir(targetDir, { recursive: true }); withInitPnpmLockfile(files, realpathSync(targetDir), dependencyPlan); // after mkdir: link: versions are relative to the real folder
  await assertWritable(files, targetDir, force);
  await Promise.all(files.map((file) => writeInitFile(targetDir, file)));
  // After the files, so `.omega/` keeps the mode the files' own mkdir gave it.
  await createSandboxRoot(targetDir, agentSpec.sandbox);

  // Only the invocation's next steps need cd; the generated README stays project-relative.
  const changeDirectory = targetDir === process.cwd() ? [] : [`cd '${targetDir.replace(/'/g, "'\\''")}'`];
  const result: InitCommandResult = {
    action: "init",
    targetDir,
    agentId: id,
    category: briefPlan.category,
    signals: briefPlan.signals,
    tools: briefPlan.tools,
    guardrails: briefPlan.guardrails,
    firstRun, ...initWorkflowApprovalField(workflow),
    files: files.map((file) => file.path),
    frameworkCheck: {
      passed: frameworkCheck.passed,
      errors: frameworkCheck.errors,
      warnings: frameworkCheck.warnings
    },
    commands: [...changeDirectory, ...commands],
    sandbox: {
      mode: agentSpec.sandbox?.mode ?? "none",
      ...(agentSpec.sandbox?.network !== undefined ? { network: agentSpec.sandbox.network } : {}),
      line: sandboxChoice.line,
      ...(sandboxChoice.host !== undefined ? { networkNoneHost: sandboxChoice.host } : {})
    }
  };

  if (json) {
    writeWorkflowOutput(workflowOutputWriter("stdout", io.stdout), { json: result });
  } else {
    for (const warning of dependencyPlan.warnings) {
      writeErr(io, `Warning: ${workflowApprovalDisplayText(String(warning))}\n`);
    }
    // Walk 2 S2: about 10 lines (writeInitSummary). The README's Run and Release sections keep every other project command.
    writeInitSummary(io, {
      targetDir,
      id,
      model,
      fileCount: files.length,
      steps: [...changeDirectory, ...commands],
      plan: dependencyPlan, category: briefPlan.category,
      workflow, sandboxChoice, firstRun, frameworkCheck, frameworkManifest: `.omega/framework/${id}/omega.framework.json`, provisions: buildSandboxImage || dockerForHost !== undefined,
      rerun: `omega init '${targetDir.replace(/'/g, "'\\''")}'${initRerunArgs(args)}${initDockerRerunSandbox(requestedSandbox)} --force`, noneRerun: `omega init '${targetDir.replace(/'/g, "'\\''")}'${initRerunArgs(args)} --sandbox none --force`,
      smallerDir: initSmallerDirWord(initSmallerDirPath(targetDir)),
      pnpmVersion: dependencyPlan.packageManager === "pnpm" ? (io.pnpmVersion ?? probePnpmVersion)() : undefined
    });
  }

  return frameworkCheck.passed ? 0 : 1;
}

/** The options that configure the TypeScript agent a plain `omega init` builds: a starter template has no use for them. */
const INIT_AGENT_OPTIONS = ["--name", "--id", "--model", "--category", "--brief", "--sandbox", "--sandbox-provider"] as const;

/** `--template <name>`: a starter that is not the brief-compiled agent. Everything is refused before anything is written. */
async function initTemplate(template: string, targetDir: string, args: readonly string[], io: InitCommandIo): Promise<number> {
  if (template !== LANGGRAPH_PYTHON_TEMPLATE) {
    throw new Error(`omega init: unknown template ${JSON.stringify(workflowApprovalDisplayText(String(template)))}. The template is ${LANGGRAPH_PYTHON_TEMPLATE}. Nothing was written.`);
  }
  for (const option of INIT_AGENT_OPTIONS) {
    if (args.some((item) => item === option || item.startsWith(`${option}=`))) {
      throw new Error(`omega init: ${option} configures the TypeScript agent and does not apply to --template ${LANGGRAPH_PYTHON_TEMPLATE}. Nothing was written.`);
    }
  }
  const files = langGraphPythonStarterFiles();
  await ensureStarterDirectory(targetDir);
  await assertWritable(files, targetDir, hasFlag(args, "--force"));
  await Promise.all(files.map((file) => writeInitFile(targetDir, file)));
  const changeDirectory = targetDir === process.cwd() ? [] : [`cd '${targetDir.replace(/'/g, "'\\''")}'`];
  const commands = [...changeDirectory, ...LANGGRAPH_PYTHON_NEXT_COMMANDS];
  if (hasFlag(args, "--json")) {
    writeWorkflowOutput(workflowOutputWriter("stdout", io.stdout), { json: { action: "init", template, targetDir, files: files.map((file) => file.path), commands, withoutUv: LANGGRAPH_PYTHON_WITHOUT_UV_COMMAND } });
  } else {
    writeOut(io, `Python LangGraph starter written: ${workflowApprovalDisplayText(String(targetDir))}\n`);
    writeOut(io, `Files: ${workflowApprovalDisplayText(String(files.map((file) => file.path).join(", ")))}\n`);
    writeOut(io, "Next commands:\n"); writeInitCommandLines(io, commands);
    writeOut(io, LANGGRAPH_PYTHON_WITHOUT_UV_LINE); writeOut(io, "omega dev opens Studio in your browser (or prints a link to open).\n");
  }
  return 0;
}

function scaffoldAgentFromBriefPlan(agent: AgentSpec, input: {
  readonly brief: string;
  readonly id: string;
  readonly name: string;
  readonly sandboxMode: SandboxPolicy["mode"] | "auto";
  /** The sandbox chosen for this host (`chooseInitSandboxForHost`). */
  readonly sandbox: SandboxPolicy | undefined;
  /** Scaffold tools/skills/handoffs declared in omega.capabilities.json for init projects. */
  readonly recommendedTools?: readonly string[];
  readonly recommendedSkills?: readonly string[];
  readonly recommendedHandoffs?: readonly string[];
  /** Why it differs from the one `--sandbox` names, when it does. */
  readonly sandboxNote?: string;
}): AgentSpec {
  const sandbox = input.sandbox;
  const tools = agent.tools ?? (input.recommendedTools !== undefined && input.recommendedTools.length > 0 ? [...input.recommendedTools] : undefined);
  const skills = agent.skills ?? (input.recommendedSkills !== undefined && input.recommendedSkills.length > 0 ? [...input.recommendedSkills] : undefined);
  const handoffs = agent.handoffs ?? (input.recommendedHandoffs !== undefined && input.recommendedHandoffs.length > 0 ? [...input.recommendedHandoffs] : undefined);
  return stampGeneratedArtifact({
    ...agent,
    id: input.id,
    name: input.name,
    ...(tools === undefined ? {} : { tools }),
    ...(skills === undefined ? {} : { skills }),
    ...(handoffs === undefined ? {} : { handoffs }),
    ...(sandbox === undefined ? {} : { sandbox }),
    metadata: {
      ...(agent.metadata ?? {}),
      omegaInit: {
        source: "omega init",
        brief: input.brief,
        generatedAt: new Date().toISOString(),
        sandboxMode: input.sandboxMode,
        ...(input.sandboxNote !== undefined ? { sandboxNote: input.sandboxNote } : {})
      }
    }
  }, "agent_spec");
}

const STARTER_WORKFLOW_INPUT_SCHEMA: JsonObject = {
  type: "object",
  properties: {
    request: {
      type: "string",
      title: "Request",
      description: "The request or question for the starter workflow."
    }
  },
  required: ["request"]
};

function scaffoldWorkflowFromBriefPlan(workflow: AgentWorkflow, agent: AgentSpec, name: string, id: string): AgentWorkflow {
  return stampGeneratedArtifact({
    ...workflow,
    id: `${id}-workflow`,
    name: `${name} Workflow`,
    nodes: workflow.nodes.map((node) => {
      if (node.kind === "input") {
        return {
          ...node,
          config: {
            ...(node.config ?? {}),
            inputSchema: STARTER_WORKFLOW_INPUT_SCHEMA
          }
        };
      }
      if (node.kind !== "agent") {
        return node;
      }
      const description = agent.description ?? node.description;
      return {
        ...node,
        label: agent.name,
        ...(description === undefined ? {} : { description }),
        config: {
          ...(node.config ?? {}),
          agent: agentSpecToJson(agent)
        }
      };
    }),
    metadata: {
      ...(workflow.metadata ?? {}),
      source: "omega-init",
      agentId: agent.id,
      inputSchema: STARTER_WORKFLOW_INPUT_SCHEMA
    }
  }, "workflow");
}

function sandboxForInit(mode: SandboxPolicy["mode"], generated: SandboxPolicy | undefined, provider?: string): SandboxPolicy {
  if (mode === "none") {
    return { mode: "none" };
  }
  if (mode === "remote") {
    return {
      mode: "remote",
      provider: provider ?? "e2b",
      network: "full",
      timeoutMs: generated?.timeoutMs ?? 60000,
      commandAllowlist: generated?.commandAllowlist ?? ["node", "python3"]
    };
  }
  if (mode === "local") {
    return {
      mode: "local",
      root: SCAFFOLD_SANDBOX_ROOT,
      network: "none",
      timeoutMs: generated?.timeoutMs ?? 60000,
      inheritEnv: false,
      ...toolSecretEnv(generated?.secretEnv),
      commandAllowlist: generated?.commandAllowlist ?? ["node", "python3"]
    };
  }
  return {
    mode: "docker",
    image: generated?.image ?? "omega-agent-sandbox:latest",
    root: generated?.mode === "docker" && generated.root !== undefined && generated.root !== "/workspace" ? generated.root : SCAFFOLD_SANDBOX_ROOT, // host side
    network: generated?.network ?? "full",
    timeoutMs: generated?.timeoutMs ?? 60000,
    inheritEnv: false, containerWorkspaceRoot: (generated === undefined ? undefined : ownField(generated, "containerWorkspaceRoot")) ?? "/workspace", // where the container sees root (never Object.prototype's: PPOLL-SANDBOX)
    ...toolSecretEnv(generated?.secretEnv),
    commandAllowlist: generated?.commandAllowlist ?? ["node", "python3"],
    ...(generated?.commandDenylist === undefined ? {} : { commandDenylist: generated.commandDenylist })
  };
}

function agentSpecToJson(agent: AgentSpec): JsonObject {
  return JSON.parse(JSON.stringify(agent)) as JsonObject;
}

/** `npm run <script>` or `pnpm <script>`: how the generated project's scripts are invoked. */
function runScript(packageManager: ScaffoldDependencyPlan["packageManager"], script: string): string {
  return packageManager === "npm" ? `npm run ${script}` : `pnpm ${script}`;
}

function initCommands(id: string, packageManager: ScaffoldDependencyPlan["packageManager"]): readonly string[] {
  const frameworkManifest = `.omega/framework/${id}/omega.framework.json`;
  return [
    `${packageManager} install`,
    `${packageManager} start`,
    runScript(packageManager, "typecheck"),
    "omega first-run evidence --workflow-run trace_id --eval-result eval_id --simulation-result simulation_id --release release_id --json",
    "omega first-run status --json",
    "omega validate --spec omega.agent.json --json",
    "omega workflow validate omega.workflow.json --json",
    `omega framework check ${frameworkManifest} --json`,
    `omega framework commands ${frameworkManifest} --script`
  ];
}

function firstRunProofForInit(firstRun: AgentBuilderFirstRunProof, id: string, model: string, sandboxSecrets: readonly string[]): AgentBuilderFirstRunProof {
  const frameworkManifest = `.omega/framework/${id}/omega.framework.json`;
  const commandOverrides = new Map([
    ["sandbox-posture", "omega validate --spec omega.agent.json --json"],
    ["trace-path", "omega workflow run omega.workflow.json --input \"hello\" --stream --json"],
    ["proof-gates", "omega eval --spec omega.agent.json --suite omega.eval.json --json"],
    ["release-packet", "omega release create --spec omega.agent.json --policy development --store .omega/releases.json --json"]
  ]);
  const items = firstRun.items.map((made) => credentialForInit(made, model, sandboxSecrets)).map((item) => {
    const command = commandOverrides.get(item.id) ?? item.command;
    return {
      ...item,
      ...(command === undefined ? {} : { command }),
      next: item.id === "release-packet"
        ? `Create a development release only after first-run evidence is captured and ${frameworkManifest} passes.`
      : item.next
    };
  });
  const credential = items.find((item) => item.kind === "credential");
  const lifecycle = firstRun.lifecycle?.map((stage) => {
    if (model !== "echo" && credential !== undefined && stage.itemIds[0] === credential.id) {
      const { command: _gatewayCommand, ...rest } = stage;
      const refCount = credential.evidence?.split(",").filter((ref) => /^[A-Z][A-Z0-9_]*$/.test(ref.trim())).length ?? 0;
      return { ...rest, evidence: regExpReplace(stage.evidence, /\d+ secret refs$/u, `${refCount} secret refs`),
        ...(credential.command === undefined ? {} : { command: credential.command }) };
    }
    const command = commandOverrides.get(stage.itemIds[0] ?? "") ?? stage.command;
    return {
      ...stage,
      ...(command === undefined ? {} : { command })
    };
  });
  return {
    ...firstRun, score: scoreForInit(firstRun, items),
    items,
    ...(lifecycle === undefined ? {} : { lifecycle }),
    commands: items.map((item) => item.command).filter((command): command is string => command !== undefined)
  };
}

async function assertWritable(files: readonly InitFile[], targetDir: string, force: boolean): Promise<void> {
  if (force) {
    return;
  }
  const existing: string[] = [];
  await Promise.all(files.map(async (file) => {
    const outputPath = path.join(targetDir, file.path);
    try {
      await access(outputPath);
      existing.push(file.path);
    } catch {
      // Missing files are safe to create.
    }
  }));
  if (existing.length > 0) {
    throw new Error(`omega init would overwrite existing files: ${workflowApprovalDisplayText(String(existing.sort().join(", ")))}. Pass --force to replace them.`);
  }
}

async function writeInitFile(targetDir: string, file: InitFile): Promise<void> {
  const outputPath = path.join(targetDir, file.path);
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, file.content, "utf8");
}

// Same recipe as docker/sandbox.Dockerfile, with a dedicated build context containing no project files.
function sandboxDockerfileSource(): string {
  return String.raw`FROM node:22-bookworm-slim
WORKDIR /workspace
RUN apt-get update \
  && apt-get install -y --no-install-recommends git python3 python3-pip ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && chown node:node /workspace
USER node
ENV NODE_ENV=production
CMD ["node", "--version"]
`;
}

function quickstartSource(agentSpec: AgentSpec, corePackage: string, hostedSandboxPackage?: string): string {
  const modelRegistration = agentSpec.model === "echo"
    ? "new EchoModelProvider()"
    : `createProviderFromModel(${JSON.stringify(agentSpec.model)})`;
  const modelImport = agentSpec.model === "echo" ? "" : ", createProviderFromModel";
  return `import { EchoModelProvider, OmegaRuntime, ProviderRegistry, SkillRegistry, ToolRegistry${modelImport}, type AgentSpec } from ${JSON.stringify(corePackage)};
${hostedSandboxPackage === undefined ? "" : `import { registerHostedSandboxProviders } from ${JSON.stringify(hostedSandboxPackage)};\n`}import agentJson from "./omega.agent.json" with { type: "json" };
import { scaffoldTools } from "./tools.js";
import { scaffoldSkills } from "./skills.js";

${hostedSandboxPackage === undefined ? "" : "registerHostedSandboxProviders();\n\n"}const agent = agentJson as AgentSpec;
const providers = new ProviderRegistry().register(${modelRegistration});
const tools = new ToolRegistry();
for (const tool of scaffoldTools) {
  tools.register(tool);
}
// The spec's skills are registered too: a spec that declares a skill nothing registers is blocked
// by the agent contract, so the generated app must supply every capability its own spec names.
const skills = new SkillRegistry();
for (const skill of scaffoldSkills) {
  skills.register(skill);
}
const runtime = new OmegaRuntime({ providers, tools, skills, toolConcurrency: 4 }); // up to 4 read-only tool calls of one turn at once; 1 runs every call in turn

const output = await runtime.run(agent, {
  input: "hello from ${agentSpec.id}",
  sessionId: "init-session",
  userId: "local-user",
  workspaceId: "local-workspace"
});

console.log(output.content);
console.error("Next: omega dev opens Studio, where you can run this agent and see each step.");
`;
}

function skillsSource(agentSpec: AgentSpec, corePackage: string): string {
  const skills = uniqueStrings(agentSpec.skills ?? []);
  return `import { defineSkill } from ${JSON.stringify(corePackage)};

// Generated skill manifests for every skill \`omega.agent.json\` declares. A SkillManifest is
// declarative, so these are real skills: they contribute prompt guidance and memory seeds. Replace
// the instructions with reviewed policy before release.
export const scaffoldSkills = [
${skills.map((name) => `  defineSkill({
    name: ${JSON.stringify(name)},
    version: "0.0.0-omega-init",
    description: ${JSON.stringify(`Generated scaffold skill for ${name}. Replace with a reviewed manifest before release.`)},
    instructions: ${JSON.stringify(scaffoldSkillInstructions(name))},
    metadata: { source: "omega init", preview: true }
  })`).join(",\n")}
];
`;
}

function firstRunEvidenceTemplate(): JsonObject {
  return {
    version: 1,
    availableSecrets: [],
    receipts: {
      workflowRun: false,
      evalResult: false,
      simulationResult: false,
      release: false
    },
    notes: [
      "Store receipt refs only; never store secret values here.",
      "Set availableSecrets to env var names only after credential availability is verified.",
      "Receipts may be booleans, string refs, or objects with status/ref/evidenceRefs."
    ]
  };
}

function toolsSource(agentSpec: AgentSpec, corePackage: string): string {
  const tools = uniqueStrings(agentSpec.tools ?? []);
  return `import { jsonObjectSchema, tool, type JsonObject } from ${JSON.stringify(corePackage)};

const scaffoldToolInput = jsonObjectSchema({}, {
  additionalProperties: true,
  description: "Scaffolded tool input. Replace with a stricter schema before production."
});

export const scaffoldTools = [
${tools.map((name) => toolSource(name)).join(",\n")}
];

function scaffoldToolResult(name: string, input: JsonObject, status: string): JsonObject {
  return {
    tool: name,
    status,
    input,
    evidence: {
      source: "omega-init-scaffold",
      checkedAt: new Date().toISOString(),
      replaceBeforeProduction: true
    },
    next: "Replace this generated stub with a real connector or local tool implementation, then run eval and framework checks."
  };
}
`;
}

/**
 * The generated release guard. It matches markers that only a generated STUB carries — never the
 * manifest's protocol string, which survives implementing every tool and would block a finished
 * project forever. Declared skills are legitimately declarative and carry no marker.
 */
function scaffoldCheckSource(): string {
  return `import { readFileSync } from "node:fs";

const files = ["tools.ts", "omega.capabilities.json"];
// These markers appear only on GENERATED STUBS, so implementing every tool clears the guard.
const markers = ["replaceBeforeProduction: true", "omega-init-scaffold", "scaffoldStatus"];
const findings = files.flatMap((file) => {
  let content = "";
  try {
    content = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return markers
    .filter((marker) => content.includes(marker))
    .map((marker) => ({ file, marker }));
});

if (findings.length > 0 && process.env.OMEGA_ALLOW_SCAFFOLD_TOOLS !== "1") {
  console.error("Scaffold capability stubs are still present. Replace generated tool implementations (tools.ts) and remove their omega.capabilities.json declarations before production release.");
  for (const finding of findings) {
    console.error(\`- \${finding.file}: \${finding.marker}\`);
  }
  console.error("Set OMEGA_ALLOW_SCAFFOLD_TOOLS=1 only for local experiments.");
  process.exitCode = 1;
} else {
  console.log("No blocking scaffold tool markers found.");
}
`;
}

function toolSource(name: string): string {
  // Same descriptor the capability manifest is generated from, so `tools.ts` (the SDK path) and
  // `omega.capabilities.json` (the CLI path) describe the same tool.
  const descriptor = scaffoldToolDescriptor(name);
  return `  tool({
    name: ${JSON.stringify(name)},
    description: ${JSON.stringify(descriptor.description)},
    inputSchema: scaffoldToolInput,
    annotations: {
      title: ${JSON.stringify(descriptor.title)},
      readOnly: ${JSON.stringify(descriptor.readOnly)},
      destructive: false,
      idempotent: true,
      risk: ${JSON.stringify(descriptor.risk)},
      approval: {
        mode: ${JSON.stringify(descriptor.approvalMode)},
        reason: ${JSON.stringify(descriptor.approvalReason)}
      },
      evidence: {
        required: true,
        kinds: ["argument_keys", "content_preview"],
        maxPreviewChars: 1200
      },
      provenance: {
        kind: "local",
        source: "omega init"
      }
    },
    async execute(input, context) {
      await context.learn({
        kind: "tool_success",
        content: ${JSON.stringify(`${name} scaffold tool returned placeholder evidence. Replace it with a real implementation before production.`)},
        confidence: 0.7,
        source: ${JSON.stringify(name)},
        tags: ["omega-init", "tool-stub", ${JSON.stringify(name)}]
      });
      return scaffoldToolResult(${JSON.stringify(name)}, input, ${JSON.stringify(descriptor.stubStatus)});
    }
  })`;
}

function agentsMd(agentSpec: AgentSpec, firstRun: AgentBuilderFirstRunProof): string {
  const tools = (agentSpec.tools ?? []).map((tool) => `- ${tool}`).join("\n") || "- No tools configured.";
  const skills = (agentSpec.skills ?? []).map((skill) => `- ${skill}`).join("\n") || "- No skills configured.";
  const guardrails = (agentSpec.guardrails ?? []).map((guardrail) => `- ${guardrail.id}: ${guardrail.description}${guardrail.builtin === undefined ? ` (Declared policy with no check attached: each run reports it \`unenforced\`${guardrail.severity === "block" ? " and refuses to start" : " and goes on"}. Attach a check by id with \`guardrailChecks\` or set \`builtin\` to enforce it${guardrail.id === "approval-for-external-actions" ? "; until then tool approval policies and workflow approval steps gate these actions" : ""}.)` : ""}`).join("\n") || "- No guardrails configured.";
  const firstRunItems = firstRun.items.map((item) => `- ${item.label}: ${item.status} - ${item.next}`).join("\n");
  const lifecycleItems = firstRun.lifecycle?.map((stage) => `- ${stage.label}: ${stage.status} - ${stage.objective}`).join("\n") ?? "- Lifecycle workplan not generated.";
  return `# ${agentSpec.name}

## Operating Rules

- Keep \`omega.agent.json\` as the portable source of truth.
- Run eval, simulation, workflow, and framework checks before release.
- Treat learning as reviewable evidence, not silent mutation.
- Keep sandbox, memory, and external action policy explicit.
- Start every new environment from \`.omega/first-run.json\`; it is the generated proof ceremony for credentials, sandbox, trace, eval, and release.
- Record trace/eval/simulation/release refs in \`.omega/first-run-evidence.json\`; never store secret values there.

## Generated Capabilities

Tools:
${tools}

Skills:
${skills}

Guardrails:
${guardrails}

## First Run Posture

Score: ${firstRun.score}%

${firstRunItems}

## Lifecycle Workplan

${lifecycleItems}

## Local Proof Path

- \`cat .omega/first-run.json\`
- \`cat .omega/first-run-evidence.json\`
- \`omega first-run evidence --workflow-run trace_id --eval-result eval_id --simulation-result simulation_id --release release_id --json\`
- \`omega first-run status --json\`
- \`omega validate --spec omega.agent.json --json\`
- \`omega workflow validate omega.workflow.json --json\`
- \`omega framework check .omega/framework/${agentSpec.id}/omega.framework.json --json\`
`;
}

function readmeSource(input: {
  readonly name: string; readonly id: string;
  readonly model: string;
  readonly commands: readonly string[]; readonly runIt: string; // initReadmeRunIt: the README's first-screen command
  readonly firstRun: AgentBuilderFirstRunProof;
  readonly dependencyPlan: ScaffoldDependencyPlan; readonly sandboxNote: string | undefined; readonly sandboxFixParts: SandboxNetworkFixParts | undefined; // initRefusedSandboxLine, initRefusedSandboxFixParts
  readonly sandboxHost: SandboxNetworkNoneHostReport | undefined; readonly rerunArgs: string; readonly dockerSandbox: string; // the host's answer; initRerunArgs; initDockerRerunSandbox
}): string {
  const firstRunItems = input.firstRun.items.map((item) => `- ${item.label}: ${item.status}. ${item.next}`).join("\n"); const lifecycleItems = input.firstRun.lifecycle?.map((stage) => `- ${stage.label}: ${stage.status}. ${stage.exit}`).join("\n") ?? "- Lifecycle workplan not generated.";
  return `# ${input.name}

Generated by \`omega init\`.

Run it: \`${input.runIt}\` (\`omega dev\` opens Studio in your browser, or prints a link to open).

## Install

\`\`\`bash
${input.dependencyPlan.packageManager} install
\`\`\`

${installNotes(input.dependencyPlan)}

## Run

\`\`\`bash
${input.commands.filter((command) => !initIsReleaseCommand(command)).join("\n")}
\`\`\`

\`omega run\` executes the spec against the declarations in \`omega.capabilities.json\`; \`${input.dependencyPlan.packageManager} start\`
runs the same agent through the SDK with the real implementations in \`tools.ts\`. Replace a stub in
\`tools.ts\` and delete its entry from \`omega.capabilities.json\` to move a capability from declared
to implemented.

Model id: \`${input.model}\`.

## What Was Created

- \`omega.agent.json\`: portable agent spec for \`${input.id}\`.
- \`omega.capabilities.json\`: declares the tools and skills the spec references, so \`omega run\` can execute this project. The tools are stubs; they return a receipt marked \`stubbed\` and never do real work.
- \`omega.workflow.json\`: executable workflow graph.
- \`omega.blueprint.json\`: visual Builder graph.
- \`omega.eval.json\`: first deterministic eval suite.
- \`omega.simulation.json\`: first operator rehearsal.
- \`.omega/first-run.json\`: generated first-run proof posture for the model credential and the sandbox.
- \`.omega/first-run-evidence.json\`: local evidence packet for credential availability and trace/eval/simulation/release receipt refs.
- \`.omega/framework/${input.id}/omega.framework.json\`: portable framework bundle with release command plan.
- \`quickstart.ts\`: runnable local app entrypoint.
- \`tools.ts\`: generated tool stubs with evidence and approval annotations.
- \`skills.ts\`: generated skill manifests for every skill the spec declares.
- \`scripts/check-scaffold.ts\`: release guard that fails while generated tool stubs remain.

The scaffold is generated from the brief, so tools, skills, memory policy, approval flow, sandbox posture, tool contracts, and first proof cases are already shaped around the intended job.

${initReadmeReleaseSection(input.commands)}

## First Run Posture

Score: ${input.firstRun.score}%

${firstRunItems}${initSandboxReadmeSection(input.sandboxNote, input.sandboxFixParts, input.sandboxHost, input.rerunArgs, input.dockerSandbox)}

## Lifecycle Workplan

${lifecycleItems}
`;
}

function packageJson(name: string, id: string, plan: ScaffoldDependencyPlan): JsonObject {
  return {
    name: sanitizePackageName(name),
    private: true,
    type: "module",
    scripts: {
      start: "tsx quickstart.ts",
      typecheck: "tsc --noEmit",
      validate: "omega validate --spec omega.agent.json --json",
      workflow: "omega workflow run omega.workflow.json --input \"hello\" --json",
      framework: `omega framework check .omega/framework/${id}/omega.framework.json --json`, // the bundle's own path: cmd.exe never expands a `*`
      "check:scaffold": "tsx scripts/check-scaffold.ts",
      prepack: runScript(plan.packageManager, "check:scaffold")
    },
    dependencies: { ...plan.dependencies },
    devDependencies: {
      ...INIT_DEV_DEPENDENCIES
    },
    // The registry dev tools (INIT_DEV_DEPENDENCIES, at the end of this file): pnpm-lock.yaml
    // (withInitPnpmLockfile) locks these same ranges.
    // Workspace-protocol dependencies inside the linked package are pinned to a resolvable path so
    // the install works from a standalone directory (OMEGA-QA-007). Empty when nothing needs it.
    ...initPackageJsonManagerFields(plan) // + the pinned pnpm; the pnpm field moves to pnpm-workspace.yaml
  };
}

/** What the README says about the install, generated from the SAME plan the package.json used. */
function installNotes(plan: ScaffoldDependencyPlan): string {
  const lines: string[] = [];
  if (plan.linksLocalCheckout) {
    lines.push(
      "This project links the Omega checkout that generated it by absolute path, and pins that build's",
      initWritesPnpmWorkspace(plan) ? "workspace dependencies in `pnpm-workspace.yaml` (pnpm 10+) and package.json `overrides`/`resolutions`. It installs from any" : "workspace dependencies through `pnpm.overrides`/`overrides`/`resolutions`. It installs from any",
      `directory on THIS machine. It is not portable: on another machine, repoint the \`${plan.rootPackage}\``,
      "dependency (or set `OMEGA_INIT_CORE_DEPENDENCY` and re-run `omega init`)."
    );
  }
  for (const warning of plan.warnings) {
    lines.push(`> Warning: ${warning}`);
  }
  return lines.join("\n");
}

function tsconfigJson(): JsonObject {
  return {
    compilerOptions: {
      target: "ES2022",
      module: "NodeNext",
      moduleResolution: "NodeNext",
      strict: true,
      skipLibCheck: true,
      noEmit: true,
      types: ["node"]
    },
    include: ["quickstart.ts", "tools.ts", "skills.ts", "scripts/**/*.ts"]
  };
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values));
}

function envExample(lines: readonly string[], tools: readonly string[]): string {
  const toolLines = uniqueStrings(tools)
    .filter((toolName) => !isApprovalToolName(toolName))
    .flatMap((toolName) => [
      "",
      `# ${toolDescription(toolName)}`,
      `OMEGA_TOOL_${envName(toolName)}_SOURCE=`,
      `OMEGA_TOOL_${envName(toolName)}_APPROVAL=review`
    ]);
  return `${[...lines, ...toolLines].join("\n")}\n`;
}

function envName(value: string): string {
  return value.trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "TOOL";
}

function jsonContent(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function titleFromDir(targetDir: string): string {
  const base = path.basename(targetDir) || "omega-agent";
  return base
    .split(/[-_\s]+/g)
    .filter(Boolean)
    .map((word) => word.length > 0 ? `${word[0]!.toUpperCase()}${word.slice(1)}` : word)
    .join(" ") || "Omega Agent";
}

function sanitizeId(value: string): string {
  const id = value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return id || "omega-agent";
}

function sanitizePackageName(value: string): string {
  return sanitizeId(value).replace(/^-+/, "").slice(0, 214) || "omega-agent";
}

function optionalCategory(value: string | undefined): AgentBuilderBriefCategory | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === "personal" || value === "enterprise" || value === "realtime" || value === "engineering" || value === "research") {
    return value;
  }
  throw new Error(`Invalid --category value "${workflowApprovalDisplayText(String(value))}". Use personal, enterprise, realtime, engineering, or research.`);
}

function optionalSandboxMode(value: string): SandboxPolicy["mode"] | "auto" {
  if (value === "auto" || value === "none" || value === "local" || value === "docker" || value === "remote") {
    return value;
  }
  throw new Error(`Invalid --sandbox value "${workflowApprovalDisplayText(String(value))}". Use auto, none, local, docker, or remote.`);
}

const INIT_REMOTE_PROVIDERS = ["e2b", "daytona"];

function optionalSandboxProvider(mode: SandboxPolicy["mode"] | "auto", value: string | undefined): string | undefined {
  if (mode !== "remote") {
    if (value !== undefined) throw new Error("--sandbox-provider applies only with --sandbox remote. Nothing was written.");
    return undefined;
  }
  const provider = value ?? "e2b";
  if (!INIT_REMOTE_PROVIDERS.includes(provider)) {
    throw new Error(`Invalid --sandbox-provider value "${workflowApprovalDisplayText(String(provider))}". Use ${workflowApprovalDisplayText(String(INIT_REMOTE_PROVIDERS.join(" or ")))} (keys: E2B_API_KEY, DAYTONA_API_KEY). Nothing was written.`);
  }
  return provider;
}

/** The options `omega init` reads: those that take a value, and switches. */
const INIT_VALUE_OPTIONS = new Set(["--dir", "--name", "--id", "--model", "--category", "--brief", "--sandbox", "--sandbox-provider", "--template"]);
const INIT_SWITCHES = new Set(["--force", "--json", "--help", "-h"]);

/**
 * The directory arguments, after checking every option against the ones `omega init` reads. An unknown or
 * misspelt option, an option without a value (or with an empty one), a value on a switch, or a second
 * directory is refused before anything is written, and a switch never takes the next word: `--force my-agent`
 * scaffolds my-agent (it once scaffolded, and under --force overwrote, the current directory), and
 * `--naem greeter` is refused.
 */
function positional(args: readonly string[]): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const item = args[index]!;
    if (!item.startsWith("-") || item === "-") {
      values.push(item);
      continue;
    }
    const equals = item.indexOf("=");
    const option = equals === -1 ? item : item.slice(0, equals);
    if (INIT_SWITCHES.has(option)) {
      if (equals !== -1) throw new Error(`omega init: ${workflowApprovalDisplayText(String(option))} takes no value. Nothing was written.`);
      continue;
    }
    if (!INIT_VALUE_OPTIONS.has(option)) {
      throw new Error(`omega init: unknown option ${workflowApprovalDisplayText(String(option))}. Run omega init --help for the options. Nothing was written.`);
    }
    const value = equals === -1 ? args[index + 1] : item.slice(equals + 1);
    if (value === undefined || value === "" || (equals === -1 && value.startsWith("--"))) {
      throw new Error(`omega init: ${workflowApprovalDisplayText(String(option))} needs a value. Nothing was written.`);
    }
    if (equals === -1) index += 1;
  }
  if (values.length > 1) {
    throw new Error(`omega init takes one directory; got ${workflowApprovalDisplayText(String(values.map((value) => JSON.stringify(value)).join(" and ")))}. Nothing was written.`);
  }
  return values;
}

/** The project directory: every option is checked first (positional), then --dir, the one directory, or ".". */
function initTargetDir(args: readonly string[]): string {
  const directories = positional(args);
  return path.resolve(valueAfter(args, "--dir") ?? directories[0] ?? ".");
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const item = args[index];
    if (item === flag) {
      return args[index + 1];
    }
    if (item?.startsWith(`${flag}=`)) {
      return item.slice(flag.length + 1);
    }
  }
  return undefined;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function writeOut(io: InitCommandIo, chunk: string | readonly string[]): void {
  writeWorkflowOutput(workflowOutputWriter("stdout", io.stdout), { lines: typeof chunk === "string" ? [regExpReplace(chunk, /\n$/u, "")] : chunk });
}

/** Warnings go to stderr so `--json` stdout stays a clean receipt. */
function writeErr(io: InitCommandIo, chunk: string): void {
  writeWorkflowOutput(workflowOutputWriter("stderr", io.stderr), { text: regExpReplace(chunk, /\n$/u, "") });
}

function printInitHelp(io: InitCommandIo): void {
  // RC walk 3 R1: the synopsis, what it does, an example, the options, one per line, then the clone requirement.
  writeOut(io, `omega init [dir] [--model echo] [--category enterprise|personal|realtime|engineering|research] [--force] [--json]
Scaffold an agent project (agent spec, workflow, eval, quickstart) in [dir], or this folder, ready for pnpm install and omega dev.
Example: omega init demo --model echo
`.trimEnd().split("\n").concat(initHelpOptionLines(),
  initHelpRequirementLines())); // the options, then the requirements (two lines, so the cited line numbers below keep)
}

import { checkFirstRunCredential, firstRunChecksSummary, nativeCredentialForInit, type FirstRunCheckStatus } from "./first-run-checks.js"; // imported here (imports are hoisted) so the lines above keep the numbers the docs cite
/** "2 of 5 ready; to review: model credential, release packet; blocked: sandbox posture": `omega first-run status` counts and words its first line the same way. The weighted score stays in the JSON result only. */
function firstRunSummary(items: readonly { readonly status: FirstRunCheckStatus; readonly label: string }[]): string {
  return firstRunChecksSummary(items).summary;
}

import type { AgentBuilderFirstRunPostureItem } from "@omega/core"; // here for the same reason
/**
 * The model credential as `omega init` records it (lead ruling 531.4b): through the one check `omega first-run status`
 * makes (`checkFirstRunCredential`), in this shell, with no evidence packet yet. Where it passes the item is ready (the
 * echo model, a keyless native route, or the recorded native env requirements being available). Native records name
 * primary env refs plus sandbox secrets; aliases satisfy only the model, never exact sandbox refs. Missing env
 * requirements or an unverified AWS credential chain stay to review; no provider or credential file is opened.
 */
function credentialForInit(item: AgentBuilderFirstRunPostureItem, model: string, sandboxSecrets: readonly string[]): AgentBuilderFirstRunPostureItem {
  if (item.kind !== "credential") {
    return item;
  }
  item = nativeCredentialForInit(item, model, sandboxSecrets);
  const check = checkFirstRunCredential(item, { model, sandboxSecrets });
  const status = check.passed ? "ready" : "needs_review";
  if (status === item.status) {
    return item;
  }
  return check.passed
    ? { ...item, status, detail: `${check.checks.join("; ")} where omega init ran; values stay outside AgentSpec` }
    : { ...item, status };
}

/**
 * The setup progress of the record: `createAgentBuilderFirstRunProof`'s own score where the credential check changed no
 * item's status, and otherwise the same score over the recorded items, weighted as that function weights them (ready
 * 1, needs_review 0.55, blocked 0), so a hosted model whose key is set scores what the echo model scores on that host.
 */
function scoreForInit(made: AgentBuilderFirstRunProof, items: readonly AgentBuilderFirstRunPostureItem[]): number {
  if (items.length === made.items.length && items.every((item, index) => item.status === made.items[index]?.status)) {
    return made.score;
  }
  const weight = { ready: 1, needs_review: 0.55, blocked: 0 } as const;
  return items.length === 0 ? 0 : Math.round((items.reduce((total, item) => total + weight[item.status], 0) / items.length) * 100);
}

// PPOLL-SANDBOX's own-field read of containerWorkspaceRoot (port 4cd). Imported last (imports are hoisted) so the lines
// above keep the numbers the docs cite.
import { ownField, regExpReplace } from "./own-fields.js";

/**
 * The approval step the scaffolded workflow waits at, when it has one: the governed default
 * project's workflow is input -> agent -> Policy approval (required) -> output, so every run of it waits there.
 */
export interface InitWorkflowApproval {
  readonly nodeId: string;
  readonly approvalId: string;
  readonly label: string;
  readonly required: boolean;
}

/** The workflow's first approval node, in node order; undefined when it has none. */
export function initWorkflowApproval(workflow: AgentWorkflow): InitWorkflowApproval | undefined {
  const node = workflow.nodes.find((candidate) => candidate.kind === "approval");
  if (node === undefined) return undefined;
  const config = (node.config ?? {}) as { readonly approvalId?: unknown; readonly required?: unknown };
  const approvalId = typeof config.approvalId === "string" && config.approvalId !== "" ? config.approvalId : node.id;
  return { nodeId: node.id, approvalId, label: node.label ?? node.id, required: config.required !== false };
}

/** `{ workflowApproval }` for `omega init --json` when the workflow has an approval node, else nothing. */
function initWorkflowApprovalField(workflow: AgentWorkflow): { readonly workflowApproval?: InitWorkflowApproval } {
  const approval = initWorkflowApproval(workflow);
  return approval === undefined ? {} : { workflowApproval: { ...approval, nodeId: workflowApprovalJsonField(approval.nodeId), approvalId: workflowApprovalJsonField(approval.approvalId), label: workflowApprovalJsonField(approval.label) } };
}

/** The CLI-run form of the approval line (site gate FW119 C1): an exported seam; init itself names the approval on its Template line (writeInitSummary). */
function writeInitWorkflowApprovalLine(io: InitCommandIo, workflow: AgentWorkflow): void {
  const approval = initWorkflowApproval(workflow);
  if (approval === undefined) return;
  const hidden = workflowApprovalHasHiddenCharacters([approval.label, approval.approvalId, approval.nodeId]); if (hidden) writeOut(io, WORKFLOW_APPROVAL_HIDDEN_CONTROL_WARNING); writeOut(io, `Workflow: every run waits at ${workflowApprovalDisplayText(approval.label)} (approval ${workflowApprovalDisplayText(approval.approvalId)}) until it is approved: ${workflowApprovalCommand(undefined, approval.approvalId, undefined, [approval.label, approval.nodeId])}\n`);
}

// These presentation seams let tests check masking without runMain's output wrapper.
export { initWorkflowApprovalField, writeInitWorkflowApprovalLine };

// Imported last (imports are hoisted) so the line numbers above are unchanged.
// JSON field masking is handled by the lossless display boundary below.
import { workflowApprovalCommand } from "./workflow-approval-display.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { workflowApprovalDisplayText, workflowApprovalHasHiddenCharacters, WORKFLOW_APPROVAL_HIDDEN_CONTROL_WARNING } from "./workflow-approval-display.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { stringifyWorkflowDisplayJson } from "./workflow-display-json.js";

/** Do not advertise a command whose displayed bytes cannot be pasted verbatim. */
function initNextCommandDisplay(command: string): string {
  const shown = workflowApprovalDisplayText(command);
  if (!workflowApprovalHasHiddenCharacters([command]) && shown === command) return shown;
  return "Command not shown as pasteable; use --json to recover original command values. Display: " + stringifyWorkflowDisplayJson(command);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { workflowApprovalJsonField } from "./workflow-approval-display.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { writeWorkflowOutput, workflowOutputWriter } from "./workflow-output.js";

/**
 * The human next steps, Studio first: what comes before the install (cd, a Docker image), the install, then
 * `omega dev`, which opens Studio. The project's other commands follow as optional; the first-run proof and
 * framework bundle commands stay in --json and the README. The --json `commands` list is unchanged.
 */
function initStudioSteps(commands: readonly string[], install: string): { readonly next: readonly string[]; readonly advanced: readonly string[] } {
  const installAt = commands.indexOf(install);
  return {
    next: [...commands.filter((_, index) => index <= installAt), "omega dev"],
    advanced: commands.filter((command, index) => index > installAt
      && !command.startsWith("omega first-run") && !command.startsWith("omega framework"))
  };
}

function writeInitCommandLines(io: InitCommandIo, commands: readonly string[]): void {
  for (const command of commands) writeOut(io, `  ${initNextCommandDisplay(command)}\n`);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import type { InitSandboxHostChoice } from "./init-sandbox-host.js";

/**
 * What init prints where the host refuses every shell command of the local sandbox it kept. A new user who only wants
 * `omega dev` or `omega run` needs to know they are not affected, then a fix on the line under it, a command where one exists
 * (initSandboxFixLine). The generated README's Sandbox section gives one cause and one fix per sandbox. The one line with
 * the reason and the fix stays in `--json` (`sandbox.line`), in that section below the list and in `.omega/first-run.json`.
 */
// The refused lines name the cause and why init kept local (initSandboxRefusedLines); the fix line follows (initSandboxFixLine).

/** How the refused line (`chooseInitSandboxForHost`) starts, and what ends its reason. */
const INIT_REFUSED_LINE_PREFIX = "Sandbox: local, ";
const INIT_REFUSED_FIX_MARKER = " Fix: ";

/** The fix's ordered options where the host refuses every shell command of the local sandbox init kept; else undefined. */
function initRefusedSandboxFixParts(choice: InitSandboxHostChoice): SandboxNetworkFixParts | undefined {
  const host = ownField(choice, "host");
  return host === undefined || initRefusedSandboxLine(choice) === undefined ? undefined : ownField(host, "fixParts");
}

/** The refused line's reason, `Sandbox: local, ` read as `the local sandbox's `, up to ` Fix: `; undefined where the line is not that shape. */
function initRefusedSandboxReason(refusedLine: string): string | undefined {
  const fixAt = refusedLine.indexOf(INIT_REFUSED_FIX_MARKER);
  if (!refusedLine.startsWith(INIT_REFUSED_LINE_PREFIX) || fixAt < INIT_REFUSED_LINE_PREFIX.length) return undefined;
  return `the local sandbox's ${refusedLine.substring(INIT_REFUSED_LINE_PREFIX.length, fixAt)}`;
}

/** The full `Sandbox:` line where the host refuses every shell command of the local sandbox init kept; else undefined. */
function initRefusedSandboxLine(choice: InitSandboxHostChoice): string | undefined {
  return ownField(choice, "host")?.enforceable === false && choice.sandbox?.mode === "local" ? choice.line : undefined;
}

/**
 * The `Sandbox:` lines of the human output: the full line, or for a refused sandbox the cause and why init kept local,
 * then the fix (initSandboxFixLine; `rerun` is init's own re-run with --force, `noneRerun` the same with --sandbox none).
 */
function initSandboxDisplayLines(choice: InitSandboxHostChoice, rerun: string, noneRerun: string): readonly string[] {
  const host = ownField(choice, "host");
  if (initRefusedSandboxLine(choice) === undefined || host === undefined) return [choice.line];
  return [...initSandboxRefusedLines(host), initSandboxFixLine(host, rerun, noneRerun)];
}

/**
 * The README's Sandbox section, after the first-run items, only where the host refuses the sandbox's commands. With the
 * fix's parts: the reason, the fixes numbered safest first (core's order), each with its risk where it has one, any
 * closing clause, then the full line in a details block. Without them, the full line as before.
 */
function initSandboxReadmeSection(
  refusedLine: string | undefined, fixParts: SandboxNetworkFixParts | undefined, host: SandboxNetworkNoneHostReport | undefined, rerunArgs: string,
  dockerSandbox: string
): string {
  if (refusedLine === undefined) return "";
  const reason = initRefusedSandboxReason(refusedLine);
  if (fixParts === undefined || fixParts.options.length === 0 || reason === undefined || host === undefined) {
    return `\n\n## Sandbox\n\nStudio (\`omega dev\`) works without the sandbox; only the agent's shell commands need it. What \`omega init\` found on this host:\n\n${refusedLine}`;
  }
  // One cause and one fix per sandbox (initSandboxReadmeFixes); the full line stays below them, as written.
  return (
    `\n\n## Sandbox\n\n${initSandboxReadmeFixes(host, rerunArgs, dockerSandbox)}\n\n` +
    `<details><summary>The full line omega init wrote</summary>\n\n${refusedLine}\n\n</details>`
  );
}

/**
 * The pnpm a generated pnpm project pins in package.json `packageManager`, so Corepack, and pnpm 10+'s own version
 * switch, run a known pnpm. The same version the repository root pins (init-command-pnpm.test.ts holds them equal).
 */
export const INIT_PNPM_PACKAGE_MANAGER = "pnpm@10.12.1";

/**
 * Whether init writes pnpm-workspace.yaml: a pnpm project whose core is a path link (link:, or a pinned file:) into a checkout.
 * The file makes the project its own workspace root, so pnpm does not join a workspace around it (RC walk G1: a scaffold
 * inside the checkout was installed as part of the checkout's 34 projects and stopped at pnpm's reinstall prompt), and it
 * holds the overrides, which pnpm reads there (pnpm 12 no longer reads package.json's "pnpm" field). A project whose core
 * OMEGA_INIT_CORE_DEPENDENCY pins (e.g. `workspace:*`) gets none, so it can still join an enclosing workspace, even when
 * a remote sandbox still file-links the hosted package (linksLocalCheckout is then true).
 */
function initWritesPnpmWorkspace(plan: ScaffoldDependencyPlan): boolean {
  const core = Object.hasOwn(plan.dependencies, plan.rootPackage) ? plan.dependencies[plan.rootPackage] : undefined;
  return plan.packageManager === "pnpm" && plan.linksLocalCheckout && core !== undefined && (core.startsWith("link:") || core.startsWith("file:"));
}

/**
 * The package.json fields after the dependencies: the pinned pnpm for a pnpm project, and the override blocks. Where
 * pnpm-workspace.yaml holds the overrides, the "pnpm" field is left out: pnpm 12 refuses `pnpm run` while that field
 * still carries overrides. `overrides` (npm) and `resolutions` (Yarn; pnpm 10 merges them too) stay.
 */
function initPackageJsonManagerFields(plan: ScaffoldDependencyPlan): Record<string, unknown> {
  const pinned = plan.packageManager === "pnpm" ? { packageManager: INIT_PNPM_PACKAGE_MANAGER } : {};
  const fields = Object.entries(scaffoldOverrideFields(plan));
  return { ...pinned, ...Object.fromEntries(initWritesPnpmWorkspace(plan) ? fields.filter(([field]) => field !== "pnpm") : fields) };
}

/** pnpm-workspace.yaml for a project whose core links a checkout by path (initWritesPnpmWorkspace); otherwise no file. */
function initPnpmWorkspaceFiles(plan: ScaffoldDependencyPlan): readonly InitFile[] {
  if (!initWritesPnpmWorkspace(plan)) return [];
  const overrides = Object.entries(plan.overrides);
  const lines = [
    "# Written by omega init. This project is its own pnpm workspace, so pnpm does not join a workspace around it.",
    "# pnpm reads overrides here (pnpm 12 no longer reads package.json's \"pnpm\" field); package.json keeps",
    "# \"overrides\" and \"resolutions\" for other package managers. Omega packages are link: specs: a file: copy",
    "# would be a second @omega/core, which Studio refuses.",
    "packages:",
    "  - \".\"", // pnpm's own default pattern for a workspace without a packages list: the root project only
    // JSON strings are valid YAML double-quoted scalars, so a path with any character stays one value.
    ...(overrides.length === 0 ? [] : ["overrides:", ...overrides.map(([name, spec]) => `  ${JSON.stringify(name)}: ${JSON.stringify(spec)}`)]),
    ""
  ];
  return [{ path: "pnpm-workspace.yaml", content: lines.join("\n") }, initProjectNpmrc()];
}

/**
 * The project .npmrc of the same projects. Under CI, pnpm 10 installs frozen unless the PROJECT .npmrc names
 * frozen-lockfile (installDeps reads rawLocalConfig, the project .npmrc; a pnpm-workspace.yaml setting does not reach
 * it). A new scaffold has no pnpm-lock.yaml, so its first install under CI=1 failed with
 * ERR_PNPM_LOCKFILE_CONFIG_MISMATCH (RC walks). One install setting; never a registry or a credential.
 */
function initProjectNpmrc(): InitFile {
  return { path: ".npmrc", content: [
    "# Written by omega init. Under CI (CI=1) pnpm installs with a frozen lockfile, and a new project has no",
    "# pnpm-lock.yaml yet, so its first install would fail. Remove this line once pnpm-lock.yaml is committed and",
    "# CI should keep it frozen.",
    "frozen-lockfile=false",
    "# No newer-pnpm banner during install: the project pins its pnpm (package.json packageManager).",
    "update-notifier=false",
    ""
  ].join("\n") };
}

/** The README's first-screen command: the same steps the human next steps print (the install, then omega dev), on one line. */
function initReadmeRunIt(commands: readonly string[], plan: ScaffoldDependencyPlan): string {
  return initStudioSteps(commands, `${plan.packageManager} install`).next.join(" && ");
}

/**
 * The pinned pnpm version. A corepack step names it, with the Installation guide's pnpm step for a Node without corepack,
 * only where the user's pnpm has another major (initPnpmCorepackNote); pnpm's notices are said once (RC walk E1).
 */
const INIT_PNPM_VERSION = INIT_PNPM_PACKAGE_MANAGER.split("@")[1] ?? INIT_PNPM_PACKAGE_MANAGER;

/** The one run the next steps offer: the echo model answers it at once; a hosted model needs `omega run --backend`. */
const INIT_RUN_COMMAND = "omega run --spec omega.agent.json --input \"hello\"";

/** The longest Checks line that names what is not ready yet; past it the line names the count only. */
const INIT_CHECKS_LINE_MAX = 200;

/** Where the Checks line sends a person for each item and what to do next (RC walk E1: last). */
const INIT_CHECKS_DETAILS = "Details: omega first-run status";

/** Said while a check is not ready but the model credential is: the rest are for deploying, not for trying the agent. */
const INIT_CHECKS_WHEN = " (needed only before you deploy, not to try the agent)";
/** Said instead while the model credential is not ready (a model other than echo with no key): the agent needs it. */
const INIT_CHECKS_KEY = " (set your model's API key to try the agent)";

/** The column a short next command is padded to before its note, so the notes line up; a longer one gets 4 spaces. */
const INIT_NEXT_NOTE_COLUMN = 20;

/** One next-step line: the command as pasteable text, then its note when it has one and the command shows as typed. */
function initNextLine(command: string, note?: string): string {
  const shown = initNextCommandDisplay(command);
  if (note === undefined || shown !== command) return `  ${shown}`;
  return shown.length < INIT_NEXT_NOTE_COLUMN ? `  ${shown.padEnd(INIT_NEXT_NOTE_COLUMN)}${note}` : `  ${shown}    ${note}`;
}

/**
 * The Checks line (RC walk E1): how many of the first-run checks `omega first-run status` shows are ready, called
 * deploy checks, and, while one is not, that they are needed only before deploying, not to try the agent, or, while
 * the model credential is one of them, that the model's API key must be set to try the agent (row B:
 * "launch checks", "sandbox posture" and "release packet" read as jargon on a new project, so the names stay in
 * `omega first-run status`). A failed framework bundle check leads it, in its own words; a passed one is left out.
 * Never "blocked:", which read as an error with no fix (walk 2 S2). The project's other commands are in the README's
 * Run and Release sections.
 */
export function initChecksLine(firstRun: AgentBuilderFirstRunProof, check: { readonly passed: boolean; readonly errors: number; readonly warnings: number }, manifest: string): string {
  const framework = check.passed
    ? ""
    : `framework failed with ${check.errors} errors (see omega framework check ${workflowApprovalDisplayText(manifest)}); `;
  const ready = firstRun.items.filter((item) => item.status === "ready").length;
  const count = `${String(ready)} of ${String(firstRun.items.length)} deploy checks ready`;
  // A model with no key cannot answer, so then the line must not say the checks can wait.
  const keyMissing = firstRun.items.some((item) => item.kind === "credential" && item.status !== "ready");
  const lineWith = (when: boolean): string =>
    `Checks: ${framework}${count}${when && ready < firstRun.items.length ? (keyMissing ? INIT_CHECKS_KEY : INIT_CHECKS_WHEN) : ""}. ${INIT_CHECKS_DETAILS}`;
  // Past 200 characters (only a failed framework check's long text gets here) the note goes; the count stays,
  // and `omega first-run status` names each item.
  const full = lineWith(true);
  return full.length <= INIT_CHECKS_LINE_MAX ? full : lineWith(false);
}

/**
 * omega init's human summary (walk 2 S2, RC walk 3 R2): what was created, with the model; the template in plain words
 * and the flag for a smaller one; where it links a local checkout, that it is not portable; the next steps, each with
 * what it does: what comes before the install (cd, a Docker image), the install (the pinned pnpm only where the user's
 * differs), the start command where a Docker image was provisioned (J21-002), `omega dev` (Studio, where workflow
 * runs wait for approval when the workflow has an approval step) and one `omega run` where the echo model answers it
 * (the agent, in this terminal, at once); the Sandbox line (and its fix, where refused); one Checks line. Nothing about it is in --json, whose result
 * is unchanged.
 */
function writeInitSummary(io: InitCommandIo, input: {
  readonly targetDir: string; readonly id: string; readonly model: string; readonly fileCount: number;
  /** The invocation's commands: the cd, then the scaffold's (`result.commands`). */
  readonly steps: readonly string[];
  readonly plan: ScaffoldDependencyPlan; readonly category: AgentBuilderBriefCategory; readonly workflow: AgentWorkflow;
  readonly sandboxChoice: InitSandboxHostChoice; readonly firstRun: AgentBuilderFirstRunProof;
  readonly frameworkCheck: { readonly passed: boolean; readonly errors: number; readonly warnings: number }; readonly frameworkManifest: string;
  /** Whether the steps before the install provision the sandbox (`docker build` of the scaffold's image, or `docker pull`). */
  readonly provisions: boolean;
  /** init's own re-run, with the directory and --force (initRerunArgs): the inline sandbox fix where it is one. */
  readonly rerun: string; readonly noneRerun: string; // and the same with --sandbox none: the safe fix
  /** Where the smaller starter would go, as a shell word relative to the current folder (`<dir>-py`). */
  readonly smallerDir: string;
  /** The user's pnpm version (InitCommandIo.pnpmVersion), for a pnpm project's install line. */
  readonly pnpmVersion: string | null | undefined;
}): void {
  const display = (value: string | number): string => workflowApprovalDisplayText(String(value));
  const install = `${input.plan.packageManager} install`;
  const installAt = input.steps.indexOf(install);
  writeOut(io, `Created ${display(input.id)} in ${display(input.targetDir)} (${display(input.fileCount)} files, ${display(input.model)} model).\n`);
  writeOut(io, `${display(initTemplateLine(input.category, initWorkflowApproval(input.workflow) !== undefined))}\n`);
  writeOut(io, `${initSmallerShownLine(input.smallerDir, display, workflowApprovalHasHiddenCharacters)}\n`);
  if (input.plan.linksLocalCheckout) writeOut(io, `${INIT_NOT_PORTABLE_LINE}\n`);
  writeOut(io, "Next:\n");
  for (const command of input.steps.filter((_, index) => index < installAt)) writeOut(io, `${initNextLine(command)}\n`);
  const corepack = input.plan.packageManager === "pnpm" ? initPnpmCorepackNote(INIT_PNPM_VERSION, input.pnpmVersion) : undefined;
  if (corepack !== undefined) writeOut(io, `${initNextLine("corepack enable", corepack)}\n`); // only for another pnpm major, or none
  writeOut(io, `${initNextLine(install, input.plan.packageManager === "pnpm" ? INIT_PNPM_INSTALL_NOTE : undefined)}\n`);
  // RC walk E1: pnpm's notices are on the install line (INIT_PNPM_INSTALL_NOTE), not on a line under it.
  // J21-002: a first run that needs a provisioning step (the Docker image built or pulled above) shows the generated
  // start command next, the one that runs the agent in that sandbox, as initCommands words it.
  if (input.provisions) writeOut(io, `${initNextLine(`${input.plan.packageManager} start`)}\n`);
  const studio = initWorkflowApproval(input.workflow) === undefined
    ? "opens Studio in your browser (or prints a link)"
    : "opens Studio; workflow runs wait for your approval under \"Waiting for you\"";
  writeOut(io, `${initNextLine("omega dev", `next: ${studio}`)}\n`); // RC walk R3: what to run after the install
  if (input.model === "echo") writeOut(io, `${initNextLine(INIT_RUN_COMMAND, "runs the agent in this terminal")}\n`);
  for (const line of initSandboxDisplayLines(input.sandboxChoice, input.rerun, input.noneRerun)) writeOut(io, `${initSandboxShownLine(line, line.includes(input.noneRerun) ? input.noneRerun : input.rerun, display, workflowApprovalHasHiddenCharacters)}\n`);
  writeOut(io, `${initChecksLine(input.firstRun, input.frameworkCheck, input.frameworkManifest)}\n`);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { detectCliOrigin } from "./cli-origin.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import {
  INIT_NOT_PORTABLE_LINE, INIT_PNPM_INSTALL_NOTE, initDockerRerunSandbox, initHelpOptionLines, initHelpRequirementLines, initIsReleaseCommand, initPnpmCorepackNote,
  initReadmeReleaseSection, initRerunArgs, initSandboxFixLine, initSandboxReadmeFixes, initSandboxRefusedLines, initSandboxShownLine, initSmallerDirWord, initSmallerShownLine, initTemplateLine,
  probePnpmVersion
} from "./init-wording.js";

/**
 * GA packages (`@future-agi/omega*`) are published on npm, so an installed CLI scaffolds npm projects by default.
 * In offline/air-gapped mode (`OMEGA_OFFLINE=1` with no `OMEGA_INIT_CORE_DEPENDENCY`), init falls back to a zero-npm
 * declared agent and refuses TypeScript-package options with `INIT_PACKAGES_NOT_ON_NPM`.
 * OMEGA_INIT_CORE_DEPENDENCY, an explicit core spec, stays the escape hatch (init's --help and the init docs page).
 */
const INIT_REFUSES_UNPUBLISHED_REGISTRY_PINS = false;

/** The refusal envelope: cause and next on stderr, or `{ "refusal": … }` under --json. */
const INIT_INSTALL_CLONE_DOCS_URL = omegaDocsUrl("get-started/installation#clone-and-build");
const INIT_OUTSIDE_CHECKOUT_REFUSAL = { kind: "setup", code: "INIT_PACKAGES_NOT_ON_NPM", cause: "OMEGA_OFFLINE=1 disables npm package scaffolding, so an installed omega cannot write a project that fetches @future-agi/omega* from npm.", next: `Unset OMEGA_OFFLINE to use published @future-agi/omega* packages, set OMEGA_INIT_CORE_DEPENDENCY, or clone the repo and run omega init inside it: ${INIT_INSTALL_CLONE_DOCS_URL}.`, docs: INIT_INSTALL_CLONE_DOCS_URL } as const;

/**
 * The one condition: init would write registry version pins while offline (`OMEGA_OFFLINE=1` with no explicit core pin).
 * A checkout or runtime image links its own packages, and --template langgraph-python writes no Omega package at all.
 */
function initRefusesOutsideCheckout(): boolean {
  if (!INIT_REFUSES_UNPUBLISHED_REGISTRY_PINS && process.env.OMEGA_OFFLINE !== "1") return false;
  const pinned = process.env.OMEGA_INIT_CORE_DEPENDENCY?.trim();
  if (pinned !== undefined && pinned.length > 0) return false;
  const kind = detectCliOrigin(cliModuleDir).kind;
  return kind === "release" || kind === "bundle";
}

/** Exit 1: a refusal, not a usage error (docs/public-docs/reference/exit-codes.md: 1 = failed or refused, 2 = usage). */
function refuseInitOutsideCheckout(io: InitCommandIo, json: boolean): number {
  printRefusal(cliRefusal(INIT_OUTSIDE_CHECKOUT_REFUSAL), { json, stdout: (line) => writeOut(io, line), stderr: (line) => writeErr(io, line) });
  return 1;
}

import { initPnpmLockfile } from "./init-pnpm-lockfile.js"; // here, after the code, so the lines above keep the numbers the docs cite
import { cliRefusal, printRefusal } from "./refusal-output.js"; // here for the same reason

/**
 * A project that gets pnpm-workspace.yaml (overrides, link: specs) also gets pnpm-lock.yaml, where one can be written
 * exactly (initPnpmLockfile), so its own frozen install (`pnpm install --frozen-lockfile`, as CI runs it) passes. Its
 * .npmrc then keeps CI's frozen install on: the lockfile matches package.json and pnpm-workspace.yaml. Without a lockfile
 * the files stay as they are, and the .npmrc turns the frozen first install off (initProjectNpmrc).
 */
export function withInitPnpmLockfile(files: InitFile[], projectDir: string, plan: ScaffoldDependencyPlan): void {
  const npmrc = files.findIndex((file) => file.path === ".npmrc");
  if (!initWritesPnpmWorkspace(plan) || npmrc === -1 || plan.checkoutRoot === undefined) return;
  const lockfile = initPnpmLockfile({ projectDir, checkoutRoot: plan.checkoutRoot, dependencies: plan.dependencies, devDependencies: INIT_DEV_DEPENDENCIES, overrides: plan.overrides });
  if (lockfile === undefined) return;
  files[npmrc] = { path: ".npmrc", content: [
    "# Written by omega init. pnpm-lock.yaml comes with the project and matches package.json and pnpm-workspace.yaml,",
    "# so an install with a frozen lockfile (pnpm install --frozen-lockfile, or CI=1) passes as is.",
    "# No newer-pnpm banner during install: the project pins its pnpm (package.json packageManager).",
    "update-notifier=false",
    ""
  ].join("\n") };
  files.splice(npmrc + 1, 0, { path: "pnpm-lock.yaml", content: lockfile });
}

/** The generated package.json's devDependencies; the generated pnpm-lock.yaml locks the same ranges. */
const INIT_DEV_DEPENDENCIES: Readonly<Record<string, string>> = { "@types/node": "^22.15.21", tsx: "^4.19.4", typescript: "^5.8.3" };

/**
 * Where the smaller Python starter goes (`<dir>-py`), as the hint prints it: relative to the current folder when that path
 * climbs out of it at most once (`demo-py`, `../demo-py`), else the absolute path (not `../../../../tmp/demo-py`).
 */
export function initSmallerDirPath(targetDir: string): string {
  const absolute = path.resolve(`${targetDir}-py`), relative = path.relative(process.cwd(), absolute);
  return relative === "" || path.isAbsolute(relative) || relative.startsWith(`..${path.sep}..`) ? absolute : relative;
}

/**
 * The options whose project needs Omega's npm packages, refused from an installed omega (refuseInitOutsideCheckout): a
 * brief or a category builds TypeScript tools and skills, and a remote sandbox needs the remote sandbox package.
 */
function initNeedsOmegaPackages(args: readonly string[], category: AgentBuilderBriefCategory | undefined, sandboxMode: SandboxPolicy["mode"] | "auto"): boolean {
  return valueAfter(args, "--brief") !== undefined || category !== undefined || sandboxMode === "remote";
}

/**
 * The next commands of a declared agent: one run of the spec in this terminal, Omega's terminal chat (which does not read
 * omega.agent.json), the spec served with Studio, and the spec deployed to local Docker.
 */
export const INIT_DECLARED_COMMANDS = [
  "omega run --spec omega.agent.json --input \"hello\"",
  "omega chat",
  "omega serve --token-file .omega/serve/token --create-token-file",
  "omega deploy --local-docker"
] as const;

/** The one line after `Created ...` for a declared agent. */
export const INIT_DECLARED_LINE = "Declared agent: omega.agent.json, with no npm packages to install (OMEGA_OFFLINE=1). Unset OMEGA_OFFLINE for @future-agi/omega* npm packages, or use a source checkout.";

/** What each next command does, on its line of the human output. */
const INIT_DECLARED_NOTES: Readonly<Record<string, string>> = {
  "omega run --spec omega.agent.json --input \"hello\"": "runs the agent in this terminal",
  "omega chat": "Omega's terminal chat (it does not read omega.agent.json)",
  "omega serve --token-file .omega/serve/token --create-token-file": "serves the agent and Studio; paste the token from that file into Studio",
  "omega deploy --local-docker": "runs the agent in a local Docker container"
};

/** `omega init` from a release or bundle CLI: the declared-agent project's result (`--json`). */
export interface InitDeclaredCommandResult {
  readonly action: "init";
  readonly project: "declared-agent";
  readonly targetDir: string;
  readonly agentId: string;
  readonly firstRun: AgentBuilderFirstRunProof;
  readonly files: readonly string[];
  readonly commands: readonly string[];
  readonly sandbox: InitCommandSandboxResult;
}

/**
 * A CLI installed from release tarballs or the installer bundle has no checkout to link, and Omega's packages are not on
 * npm, so the default project is a declared agent: the default project's spec (the same builder, the same sandbox for this
 * host) without the tools and skills that need TypeScript, and no package.json. The installed CLI chats with it, serves it
 * and deploys it as it is.
 */
async function initDeclaredAgent(io: InitCommandIo, input: {
  readonly args: readonly string[]; readonly targetDir: string; readonly id: string; readonly name: string; readonly model: string; readonly brief: string;
  readonly modelEnvironment: readonly string[]; readonly requestedSandbox: string | undefined; readonly force: boolean; readonly json: boolean;
  readonly workflow: AgentWorkflow;
  /** The default project's spec, as a checkout init writes it to omega.agent.json. */
  readonly agentSpec: AgentSpec;
  readonly plannedSandbox: SandboxPolicy | undefined; readonly sandboxChoice: InitSandboxHostChoice;
  readonly sandboxHost: SandboxNetworkNoneHostReport | undefined;
}): Promise<number> {
  const { agentSpec, sandboxChoice, targetDir, id } = input;
  // Only init's own record goes in the metadata: the blueprint's and the brief's name the tools a declared agent has none of.
  const omegaInit = agentSpec.metadata === undefined ? undefined : ownField(agentSpec.metadata, "omegaInit") as JsonObject | undefined;
  const spec: AgentSpec = stampGeneratedArtifact({
    id: agentSpec.id,
    name: agentSpec.name,
    instructions: agentSpec.instructions,
    model: agentSpec.model,
    description: `Declared agent generated by omega init. Brief: ${input.brief}`,
    // An explicit empty list: a spec with no tools field is offered every registered tool (validateAgentSpec warns).
    tools: [],
    skills: [],
    // Guardrails are JSON the runtime enforces (the builtin secrets check), so the declared agent keeps the default project's.
    ...(agentSpec.guardrails === undefined ? {} : { guardrails: agentSpec.guardrails }),
    ...(agentSpec.sandbox === undefined ? {} : { sandbox: agentSpec.sandbox }),
    metadata: { omegaInit: { ...(omegaInit ?? {}), project: "declared-agent" } }
  }, "agent_spec");
  const firstRun = initDeclaredFirstRun(firstRunProofForInit(
    createAgentBuilderFirstRunProof(spec, input.workflow, input.sandboxHost !== undefined ? { networkNoneHost: input.sandboxHost } : {}),
    id, spec.model, spec.sandbox?.secretEnv ?? []
  ));
  const dockerForHost = sandboxChoice.sandbox !== input.plannedSandbox && sandboxChoice.sandbox?.mode === "docker" ? sandboxChoice.sandbox.image : undefined;
  const buildSandboxImage = spec.sandbox?.mode === "docker" && spec.sandbox.image === "omega-agent-sandbox:latest";
  const provision = [
    ...(buildSandboxImage ? ["docker build -t omega-agent-sandbox:latest ./sandbox"] : []),
    ...(dockerForHost !== undefined ? [`docker pull ${dockerForHost}`] : [])
  ];
  const commands = [...provision, ...INIT_DECLARED_COMMANDS];
  const quoted = `'${targetDir.replace(/'/g, "'\\''")}'`;
  const files: InitFile[] = [
    ...(buildSandboxImage ? [{ path: "sandbox/Dockerfile", content: sandboxDockerfileSource() }] : []),
    { path: "omega.agent.json", content: jsonContent(spec) },
    { path: ".omega/first-run.json", content: jsonContent(firstRun) },
    { path: ".omega/first-run-evidence.json", content: jsonContent(firstRunEvidenceTemplate()) },
    { path: "README.md", content: initDeclaredReadme({ name: input.name, id, model: input.model, commands, firstRun, sandboxNote: initRefusedSandboxLine(sandboxChoice), sandboxFixParts: initRefusedSandboxFixParts(sandboxChoice), sandboxHost: ownField(sandboxChoice, "host"), rerunArgs: initRerunArgs(input.args), dockerSandbox: initDockerRerunSandbox(input.requestedSandbox), buildSandboxImage }) },
    { path: ".env.example", content: envExample(input.modelEnvironment, []) },
    // Fail-closed, as the default project: ignore everything under .omega/ but the first-run files.
    { path: ".gitignore", content: ".omega/*\n!.omega/first-run.json\n!.omega/first-run-evidence.json\n.env\n" }
  ];
  await mkdir(targetDir, { recursive: true });
  await assertWritable(files, targetDir, input.force);
  await Promise.all(files.map((file) => writeInitFile(targetDir, file)));
  await createSandboxRoot(targetDir, spec.sandbox);

  const changeDirectory = targetDir === process.cwd() ? [] : [`cd ${quoted}`];
  const result: InitDeclaredCommandResult = {
    action: "init",
    project: "declared-agent",
    targetDir,
    agentId: id,
    firstRun,
    files: files.map((file) => file.path),
    commands: [...changeDirectory, ...commands],
    sandbox: {
      mode: spec.sandbox?.mode ?? "none",
      ...(spec.sandbox?.network !== undefined ? { network: spec.sandbox.network } : {}),
      line: sandboxChoice.line,
      ...(sandboxChoice.host !== undefined ? { networkNoneHost: sandboxChoice.host } : {})
    }
  };
  if (input.json) {
    writeWorkflowOutput(workflowOutputWriter("stdout", io.stdout), { json: result });
    return 0;
  }
  const display = (value: string | number): string => workflowApprovalDisplayText(String(value));
  const rerun = `omega init ${quoted}${initRerunArgs(input.args)}${initDockerRerunSandbox(input.requestedSandbox)} --force`;
  const noneRerun = `omega init ${quoted}${initRerunArgs(input.args)} --sandbox none --force`;
  writeOut(io, `Created ${display(id)} in ${display(targetDir)} (${display(files.length)} files, ${display(input.model)} model).\n`);
  writeOut(io, `${INIT_DECLARED_LINE}\n`);
  writeOut(io, "Next:\n");
  for (const command of [...changeDirectory, ...provision]) writeOut(io, `${initNextLine(command)}\n`);
  for (const command of INIT_DECLARED_COMMANDS) writeOut(io, `${initNextLine(command, INIT_DECLARED_NOTES[command])}\n`);
  for (const line of initSandboxDisplayLines(sandboxChoice, rerun, noneRerun)) writeOut(io, `${initSandboxShownLine(line, line.includes(noneRerun) ? noneRerun : rerun, display, workflowApprovalHasHiddenCharacters)}\n`);
  writeOut(io, `${initChecksLine(firstRun, { passed: true, errors: 0, warnings: 0 }, `.omega/framework/${id}/omega.framework.json`)}\n`);
  return 0;
}

/** The first-run items a declared agent has the files for: the model credential and the sandbox (the spec alone). */
const INIT_DECLARED_FIRST_RUN_KINDS: ReadonlySet<string> = new Set(["credential", "sandbox"]);

/**
 * The first-run proof of a declared agent: only the items `omega first-run status` can check from omega.agent.json. The
 * trace, proof and release items read a workflow, an eval suite, a simulation and a framework bundle, which a declared
 * agent has none of, so they and the lifecycle stages that link them are left out; the score is the one over the kept items.
 */
function initDeclaredFirstRun(firstRun: AgentBuilderFirstRunProof): AgentBuilderFirstRunProof {
  const items = firstRun.items.filter((item) => INIT_DECLARED_FIRST_RUN_KINDS.has(item.kind));
  const kept = new Set(items.map((item) => item.id));
  const lifecycle = firstRun.lifecycle?.filter((stage) => stage.itemIds.length > 0 && stage.itemIds.every((itemId) => kept.has(itemId)));
  return {
    ...firstRun,
    score: scoreForInit(firstRun, items),
    items,
    ...(lifecycle === undefined ? {} : { lifecycle }),
    commands: uniqueStrings(items.map((item) => item.command).filter((command): command is string => command !== undefined))
  };
}

/** The declared agent's README: how to run it with the installed CLI, and where TypeScript tools come from. */
function initDeclaredReadme(input: {
  readonly name: string; readonly id: string; readonly model: string; readonly commands: readonly string[];
  readonly firstRun: AgentBuilderFirstRunProof; readonly sandboxNote: string | undefined; readonly sandboxFixParts: SandboxNetworkFixParts | undefined;
  readonly sandboxHost: SandboxNetworkNoneHostReport | undefined; readonly rerunArgs: string; readonly dockerSandbox: string; readonly buildSandboxImage: boolean;
}): string {
  const firstRunItems = input.firstRun.items.map((item) => `- ${item.label}: ${item.status}. ${item.next}`).join("\n");
  return `# ${input.name}

Generated by \`omega init\` from an installed omega: a declared agent, with no npm packages to install.

Run it with Studio: \`omega serve --token-file .omega/serve/token --create-token-file\`.

## Run

\`\`\`bash
${input.commands.join("\n")}
\`\`\`

- \`omega run --spec omega.agent.json --input "hello"\` runs one turn of this spec in this terminal and exits.
- \`omega chat\` opens Omega's chat in this terminal; it does not read \`omega.agent.json\`.
- \`omega serve --token-file .omega/serve/token --create-token-file\` serves the agent and Studio. Open the URL it prints and paste the token from \`.omega/serve/token\`.
- \`omega deploy --local-docker\` runs the agent in a local Docker container and prints its URL.

Model id: \`${input.model}\`.

## TypeScript tools

Tools written in TypeScript use \`@future-agi/omega-core\` from npm (unset \`OMEGA_OFFLINE\`), a local tarball via \`OMEGA_INIT_CORE_DEPENDENCY\`, or a source checkout (${INIT_INSTALL_CLONE_DOCS_URL}).

## What Was Created

- \`omega.agent.json\`: declared agent spec for \`${input.id}\`: id, name, model, instructions, guardrails and sandbox, with no tools.
- \`.omega/first-run.json\`: generated first-run proof posture for the model credential and the sandbox.
- \`.omega/first-run-evidence.json\`: local evidence packet for credential availability and trace/eval/simulation/release receipt refs.
- \`.env.example\`: the model settings, for a model other than echo.
- \`.gitignore\`: ignores \`.env\` and \`.omega/\` but the first-run files.${input.buildSandboxImage ? "\n- `sandbox/Dockerfile`: the recipe for the sandbox image `omega-agent-sandbox:latest`." : ""}

## First Run Posture

Score: ${input.firstRun.score}%

${firstRunItems}${initSandboxReadmeSection(input.sandboxNote, input.sandboxFixParts, input.sandboxHost, input.rerunArgs, input.dockerSandbox)}
`;
}
