import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import ts from "typescript";
import { LOCAL_PUBLIC_OPERATIONS, MACHINE_PUBLIC_OPERATIONS } from "./provider-operation-boundary.js";

// Review is by serving call path, not module-import reachability: the local
// provider also imports services/transport, but its task callbacks never call
// them. Keep fixture/type-only importers explicit rather than silently exempting
// new production files. A new importer needs a fresh reachability review.
const reviewedUnreachable = {
  "machine/command-driver.ts": "runProvisioner is owned by driver provision/terminate/listOwned, not machine-exec task callbacks.",
  "machine/swarm-pool.ts": "runDocker starts and removes a docker pool's worker containers for the pool reconciler; no task factory supplier or task callback calls it.",
  "reality/command-oracle.ts": "spawnCommandExec is owned by reality oracle execution; task callbacks use provider exec instead.",
  "runtime/psql-bridge.ts": "runPsqlStatement is synchronous database tooling; neither task factory supplier invokes it.",
  "sandbox-docker/container-exec.ts": "ContainerSandboxProvider has no task-scope capability; local and machine-exec callbacks never call runContainer/CLI cleanup.",
  "sandbox-docker/service.ts": "ContainerServiceManager owns service start/log/stop CLI calls; no task callback invokes this manager.",
  "sandbox/service.ts": "LocalServiceManager.startService is separate from executeWorkspaceCommand/runSessionControl; containSessionTaskScopes does not call stopAll.",
  "sandbox/service-process-groups.ts": "ChildProcess is type-only; this module only signals existing service groups, never spawns.",
  "sandbox/session-transport.ts": "openSessionLoopbackTransport is called only by explicit resource transport APIs, never by task inspection/exec/control.",
  "managed/agent-loop/real-drive.fixture.ts": "Test fixture verification callback invokes execFileSync; task factory callbacks never import this fixture.",
  "managed/agent-loop/workspace-artifacts/harvest-context.fixture.ts": "Test fixture verification callback invokes execFileSync; not a task factory supplier or helper.",
  "sandbox-docker/workspace-allocation.fixture.ts": "Test fixture: launch() spawns a node+tsx child actor for allocation concurrency tests; only workspace-allocation*.test.ts files and their *.child.ts actors import it; never a task factory supplier or helper.",
} as const;

it("F6-CENSUS-001", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const pending = [root]; const importers: string[] = []; let entries = 0;
  const importsProcess = /\b(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)["'](?:node:)?child_process["']/u;
  while (pending.length > 0) {
    const directory = pending.pop()!;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (++entries > 10_000) throw new Error("Process census exceeded its bounded source budget.");
      if (entry.name === "__tests__" || entry.name === "node_modules") continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) pending.push(absolute);
      else if (entry.isFile() && /\.[cm]?[jt]sx?$/u.test(entry.name) && !/\.(?:test|spec)\./u.test(entry.name)) {
        if (importsProcess.test(readFileSync(absolute, "utf8"))) importers.push(path.relative(root, absolute).split(path.sep).join("/"));
      }
    }
  }
  expect(importers.includes("sandbox/exec.ts"), "F6 census includes the reachable primitive positive control").toBe(true);
  const reviewed = ["sandbox/exec.ts", ...Object.keys(reviewedUnreachable)].sort();
  expect(importers.sort().join("\n") === reviewed.join("\n"),
    "F6 every process importer is gated or explicitly reviewed unreachable; additions require review").toBe(true);
});


// This is the serving-path precondition for giving public exec its own store.
// Guarded inspection/control NEVER reaches provider.exec: only ordinary scope
// execution does. Review the positive direct edges as well as the absent edge.
it("F8-CENSUS-EXEC-001", () => {
  const source = (name: string): string => readFileSync(new URL(name, import.meta.url), "utf8");
  const local = source("./local-provider.ts"); const machine = source("../machine/machine-exec-provider.ts");
  const region = (text: string, start: string, end: string): string => {
    const from = text.indexOf(start); const to = text.indexOf(end, from + start.length);
    expect(from >= 0 && to > from, "F8 census boundaries exist as positive controls").toBe(true);
    return text.slice(from, to);
  };
  const machineFactory = region(machine, "  async createWorkspaceTaskScope(", "  private validateOwnershipScope(");
  const machineControl = machineFactory.slice(machineFactory.indexOf("      control: "));
  const localFactory = region(local, "  async createWorkspaceTaskScope(", "  async recoverWorkspaceTaskScopeForCleanup(");
  const localControl = localFactory.slice(localFactory.indexOf("      controlGate: "));
  const machineInspection = region(machine, "  private async workspaceRequest", "  /** Enumerate regular files");
  const localInspection = source("./local-session-workspace.ts");
  expect(machineFactory.includes("execute: (request, output) => this.exec(workspace, request, output)")
    && localFactory.includes("execute: (request, output) => this.executeWorkspaceCommand(workspace, request, output)"),
    "F8 only ordinary scope execute delegates to the public execution paths").toBe(true);
  expect(machineControl.includes("plumb(") && machineInspection.includes("plumb(")
    && localControl.includes("this.runSessionControl(") && localInspection.includes("spawnCapped("),
    "F8 guarded controls and inspections reach their direct primitives").toBe(true);
  const machineEntry = region(machine, "  private async inspectTaskWorkspace(", "  private validateOwnershipScope(");
  const localEntry = region(local, "  private async inspectTaskWorkspace(", "  /** Validate that a workspace handle points at an existing directory.");
  expect(machineEntry.includes("this.workspaceRequest(") && localEntry.includes("localSessionRequest("),
    "F8 inspection entrypoints route to the reviewed direct helper paths").toBe(true);
  expect([machineControl, localControl, machineInspection, localInspection, machineEntry, localEntry].every(text => !/\b(?:this|provider)\.exec\s*\(/u.test(text)),
    "F8 no guarded inspection or control adapter can enter the public exec isolation boundary").toBe(true);
  expect(machineFactory.includes("inspect: () => this.inspectTaskWorkspace(workspace)")
    && machineControl.includes("await this.inspectTaskWorkspace(workspace)")
    && localFactory.includes("inspect: () => this.inspectTaskWorkspace(workspace)")
    && !machineControl.includes("this.inspectSessionWorkspace("),
    "F8 guarded callbacks use private inspection paths rather than public isolation boundaries").toBe(true);
  expect(machine.includes("installProviderOperationBoundaries(MachineExecSandboxProvider.prototype, MACHINE_PUBLIC_OPERATIONS)")
    && local.includes("installProviderOperationBoundaries(LocalSandboxProvider.prototype, LOCAL_PUBLIC_OPERATIONS)")
    && MACHINE_PUBLIC_OPERATIONS.includes("exec") && LOCAL_PUBLIC_OPERATIONS.includes("exec"),
    "F8 public execution enters the module-installed whole-operation boundary").toBe(true);
});

// Pin the public surface independently of the runtime lists. In particular the
// machine provider has neither services nor a public stat operation; directory
// listing and collection are separate operations, not exemptions for future APIs.
const publicOperationCensus = [
  { source: "./local-provider.ts", className: "LocalSandboxProvider", listName: "LOCAL_PUBLIC_OPERATIONS", installed: LOCAL_PUBLIC_OPERATIONS,
    methods: ["adoptWorkspace", "attachSessionWorkspace", "collectArtifacts", "commitWorkspaceAdoption", "createSessionWorkspace",
      "createWorkspace", "createWorkspaceTaskScope", "destroyWorkspace", "detachSessionWorkspace", "exec", "execWithSensitiveEnv",
      "findSessionWorkspaceForCleanup", "inspectSessionMachine", "inspectSessionWorkspace", "listServices", "listWorkspaceDirectory",
      "openSessionWorkspaceCleanupTransport", "openWorkspaceTransport", "pause", "prepareWorkspaceAdoption", "readWorkspaceFile",
      "recoverSessionWorkspaceDetach", "resumePaused", "recoverWorkspaceCleanup", "recoverWorkspaceTaskScopeForCleanup", "serviceLogs", "startService",
      "stopService", "writeWorkspaceFile"], getters: ["workspaceCleanupBaseDir"] },
  { source: "../machine/machine-exec-provider.ts", className: "MachineExecSandboxProvider", listName: "MACHINE_PUBLIC_OPERATIONS", installed: MACHINE_PUBLIC_OPERATIONS,
    methods: ["adoptWorkspace", "collectArtifacts", "commitWorkspaceAdoption", "createSessionWorkspace", "createWorkspace", "createWorkspaceTaskScope",
      "destroyWorkspace", "exec", "inspectSessionMachine", "inspectSessionWorkspace", "listWorkspaceDirectory", "openWorkspaceTransport",
      "prepareWorkspaceAdoption", "readWorkspaceFile", "recoverWorkspaceCleanup", "writeWorkspaceFile"], getters: [] },
] as const;

it.each(publicOperationCensus)("F9-CENSUS-001 $className", row => {
  const text = readFileSync(new URL(row.source, import.meta.url), "utf8");
  const source = ts.createSourceFile(row.source, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const declaration = source.statements.find((node): node is ts.ClassDeclaration => ts.isClassDeclaration(node) && node.name?.text === row.className);
  expect(declaration !== undefined, "F9 census has the concrete provider class as a positive control").toBe(true);
  if (!declaration) throw new Error("Provider census class is absent.");
  const methods: string[] = []; const getters: string[] = [];
  for (const member of declaration.members) {
    const modifiers = ts.canHaveModifiers(member) ? ts.getModifiers(member) : undefined;
    if (modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.PrivateKeyword || modifier.kind === ts.SyntaxKind.ProtectedKeyword)) continue;
    if (ts.isConstructorDeclaration(member)) continue;
    const name = member.name;
    if (name && ts.isPrivateIdentifier(name)) continue;
    if (ts.isMethodDeclaration(member)) methods.push(name && ts.isIdentifier(name) ? name.text : "<computed-public-method>");
    else if (ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)) getters.push(name && ts.isIdentifier(name) ? name.text : "<computed-public-accessor>");
    else if (ts.isPropertyDeclaration(member) && ((member.initializer && (ts.isArrowFunction(member.initializer) || ts.isFunctionExpression(member.initializer)))
      || (member.type && ts.isFunctionTypeNode(member.type)))) methods.push("<public-callable-field>");
  }
  const same = (a: readonly string[], b: readonly string[]): boolean => [...a].sort().join(",") === [...b].sort().join(",");
  expect(same(methods, row.methods) && same(methods, row.installed),
    "F9 every public operation is pinned and independently wrapped; a new method requires boundary review").toBe(true);
  expect(same(getters, row.getters) && !declaration.heritageClauses?.some(clause => clause.token === ts.SyntaxKind.ExtendsKeyword),
    "F9 no new accessor or inherited public surface silently escapes the census").toBe(true);
  const installedCalls: ts.CallExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "installProviderOperationBoundaries") installedCalls.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  const installation = installedCalls[0];
  expect(installedCalls.length === 1 && installation?.arguments.length === 2
    && installation.arguments[0]?.getText(source) === `${row.className}.prototype`
    && installation.arguments[1]?.getText(source) === row.listName
    && ts.isExpressionStatement(installation.parent) && installation.parent.parent === source
    && source.statements[source.statements.length - 1] === installation.parent,
    "F9 module evaluation installs the exhaustive list exactly once at EOF, never in a constructor").toBe(true);
  const boundaryImports = source.statements.filter((node): node is ts.ImportDeclaration => ts.isImportDeclaration(node)
    && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text.endsWith("/provider-operation-boundary.js"));
  const boundaryImport = boundaryImports[0];
  const bindings = boundaryImport?.importClause?.namedBindings;
  const firstDeclaration = source.statements.find(node => !ts.isImportDeclaration(node));
  expect(boundaryImports.length === 1 && boundaryImport !== undefined && firstDeclaration !== undefined
    && boundaryImport.getStart(source) < firstDeclaration.getStart(source)
    && boundaryImport.importClause?.isTypeOnly === false && bindings !== undefined && ts.isNamedImports(bindings)
    && ["installProviderOperationBoundaries", row.listName].every(name => bindings.elements.some(element =>
      !element.isTypeOnly && element.name.text === name && (element.propertyName === undefined || element.propertyName.text === name))),
    "F9 the eager installer and list are runtime bindings in the early import area, not late imports").toBe(true);
  if (row.className === "LocalSandboxProvider") {
    const getter = declaration.members.find(member => ts.isGetAccessorDeclaration(member) && member.name.getText(source) === "workspaceCleanupBaseDir");
    expect(getter?.getText(source).includes("return this.baseDir;") && getter.getText(source).split(";").length === 2,
      "F9 the sole public getter is a data-only base-directory accessor").toBe(true);
  }
});

it("F9-CENSUS-NPR-001", () => {
  const text = readFileSync(new URL("../machine/machine-exec-provider.ts", import.meta.url), "utf8");
  const source = ts.createSourceFile("machine-exec-provider.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const declaration = source.statements.find((node): node is ts.ClassDeclaration => ts.isClassDeclaration(node) && node.name?.text === "MachineExecSandboxProvider");
  const exec = declaration?.members.find((node): node is ts.MethodDeclaration => ts.isMethodDeclaration(node) && node.name.getText(source) === "exec");
  expect(exec?.body !== undefined, "F9 exec NPR census has its method-body positive control").toBe(true);
  const reads: string[] = []; let nested = false;
  const visit = (node: ts.Node, depth: number): void => {
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "input"
      && ["cwd", "args", "timeoutMs", "maxOutputBytes", "stdin", "signal"].includes(node.name.text)) {
      reads.push(node.name.text); if (depth !== 0) nested = true;
    }
    ts.forEachChild(node, child => visit(child, depth + (ts.isArrowFunction(child) || ts.isFunctionExpression(child) ? 1 : 0)));
  };
  if (exec?.body) visit(exec.body, 0);
  expect(!nested && reads.join(",") === "cwd,args,timeoutMs,maxOutputBytes,stdin,stdin,signal,signal,cwd",
    "F9 all nine existing input reads stay in the exec method scope, not an anonymous NPR key").toBe(true);
});
