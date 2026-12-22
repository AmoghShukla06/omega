import type { JsonObject } from "@omega/core";
// Loads a project: applies its env, imports each entry's module, and lets the entry's kind turn the
// export into an entry body. Every failure is that entry's own named load error, so one broken entry never
// stops the others from serving. This public loader serves the omega CLI and host processes; inside the protected
// Studio worker it refuses first (caller-guard B2), and the worker loads through boundary/protected-project-loader.ts
// on its own bootstrap authority.

import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { PROJECT_CAPABILITIES_FILENAME } from "@omega/core";
import { STUDIO_ENTRY_ID_PATTERN, type StudioEntryLoadError } from "@omega/studio-protocol";
import { modelObjectHint } from "./entry-model-hint.js";
import { STUDIO_ENTRY_KINDS, recognisedEntryKind, studioEntryKind } from "./entry-kinds.js";
import { readConfinedManifestEnv, StudioEnvironment } from "./env.js";
import { jsonEntryModule } from "./init-capabilities.js";
import { StudioEntryLoadFailure } from "./kinds/kind.js";
import { jsonReason, type StudioEntryDeclarationSource, type StudioProjectSource } from "./manifest.js";
import { loadInitCompanion, type ImportModule, type InitCompanion } from "./init-project.js";
import { importLoadError } from "./module-errors.js";
import type { StudioEntryBody, StudioProject, StudioProjectEntry } from "./types.js";
import { projectEntryUi, withEntryUi } from "../ui/project-ui.js";
import { importUserModule } from "../module-scope.js";
import { refusePublicHelperInWorker } from "../boundary/private-runtime-bridge.js";

export interface StudioProjectLoadOptions {
  /** The environment manifest env is applied to (default `process.env`). */
  readonly env?: NodeJS.ProcessEnv;
  /** Imports one entry module by file URL (default: the runtime's own `import()`). */
  readonly importModule?: ImportModule;
  /**
   * Told every manifest env value once the env is applied and before any entry module is imported (that code
   * may print a value and exit). A throw stops the load: no entry code runs.
   */
  readonly beforeImport?: (secretValues: readonly string[]) => void | Promise<void>;
}

// Entry modules are the user's own files, named by file URL (module-scope.ts refuses a held package's file).
const nativeImport = (url: string) => importUserModule(url, process.cwd());

export interface LoadedStudioProject {
  readonly project: StudioProject;
  /** Each module that loaded, by entry id, for companion exports (such as `store`) a caller may want. */
  readonly modules: ReadonlyMap<string, Readonly<Record<string, unknown>>>;
}

export async function loadStudioProject(source: StudioProjectSource, options: StudioProjectLoadOptions = {}): Promise<LoadedStudioProject> {
  // Inside the protected worker a caller's source, options, importer and callbacks carry no authority: refuse
  // (NO_WORKER_AUTHORITY) before reading or invoking any of them. Outside the worker this is a no-op.
  refusePublicHelperInWorker("loadStudioProject");
  const environment = new StudioEnvironment(options.env);
  if (source.env !== undefined) {
    try { environment.apply(readConfinedManifestEnv(source.env, source.root), "The project env"); }
    catch (error) { throw new Error(error instanceof Error ? error.message : String(error)); }
  }
  if (source.langgraphEnv !== undefined) {
    // Staged, never applied: it is for the agent process that names it, and is masked like any declared value.
    environment.stage(source.langgraphEnv, "LangGraph env");
    const target = options.env ?? process.env;
    environment.apply(Object.fromEntries(Object.keys(source.langgraphEnv)
      .filter((name) => Object.hasOwn(target, name) && typeof target[name] === "string")
      .map((name) => [name, target[name]!])), "LangGraph effective env");
  }
  // Every entry's env is in place before any entry module runs.
  const envErrors = new Map<string, StudioEntryLoadError>();
  for (const declaration of source.declarations) {
    if (declaration.type !== "module" || declaration.env === undefined) continue;
    try { environment.apply(readConfinedManifestEnv(declaration.env, source.root), `Entry "${declaration.id}"`); }
    catch (error) { envErrors.set(declaration.id, failureOf(error)); }
  }
  await options.beforeImport?.(environment.secretValues());
  const entries: StudioProjectEntry[] = [];
  const modules = new Map<string, Readonly<Record<string, unknown>>>();
  const importModule = options.importModule ?? nativeImport;
  const companion = await jsonCompanion(source, importModule);
  for (const declaration of source.declarations) {
    const envError = envErrors.get(declaration.id);
    const entry = envError === undefined
      ? await loadEntry(declaration, source, modules, importModule, companion)
      : failed(declaration, envError);
    entries.push(entry);
  }
  const project: StudioProject = withEntryUi({
    name: source.name, root: source.root, source: source.source, entries, secretValues: environment.secretValues(),
    ...(source.skippedConfigs === undefined ? {} : { skippedConfigs: source.skippedConfigs })
  }, await projectEntryUi(source.root));
  return { project, modules };
}

/**
 * The module an `omega init` project's JSON entries load with (init-project.ts): its tools, skills and models in an
 * `app`. Only for the fallback (no omega.studio.json), and only when it has a JSON entry.
 */
async function jsonCompanion(source: StudioProjectSource, importModule: ImportModule): Promise<InitCompanion | undefined> {
  if (source.source !== "fallback") return undefined;
  const specs = source.declarations.flatMap((declaration) => {
    if (declaration.type !== "json") return [];
    // Explicit capabilities preserve omega run's declared/stubbed contract; do not import companion code for them.
    if (existsSync(path.join(path.dirname(declaration.filePath), PROJECT_CAPABILITIES_FILENAME))) return [];
    try { return [JSON.parse(readFileSync(declaration.filePath, "utf8")) as unknown]; } catch { return []; }
  });
  return specs.length === 0 ? undefined : loadInitCompanion(source.root, specs, importModule);
}

async function loadEntry(
  declaration: StudioEntryDeclarationSource, source: StudioProjectSource, modules: Map<string, Readonly<Record<string, unknown>>>,
  importModule: ImportModule, companion: InitCompanion | undefined
): Promise<StudioProjectEntry> {
  if (declaration.type === "invalid") return failed(declaration, { code: "invalid_entry", message: declaration.message, hint: null });
  const kind = studioEntryKind(declaration.kind);
  if (kind === undefined) {
    return failed(declaration, {
      code: "unsupported_kind",
      message: `Entry "${declaration.id}" has kind "${declaration.kind}"; this omega dev serves ${STUDIO_ENTRY_KINDS.map((item) => item.kind).join(", ")}.`,
      hint: null
    });
  }
  let module: Readonly<Record<string, unknown>>;
  let value: unknown;
  let exportName: string;
  if (declaration.type === "json") {
    try { value = JSON.parse(readFileSync(declaration.filePath, "utf8")); }
    catch (error) {
      // JSON.parse's reason without the excerpt it may quote (an entry file can hold env values, as the manifest can), and what to fix.
      return failed(declaration, { code: "module_failed", message: `${declaration.module} is not valid JSON: ${jsonReason(error)}`,
        hint: `Fix the JSON syntax in ${declaration.module}` });
    }
    // An `omega init` project's declared tools and skills, as `omega run` registers them.
    try { module = jsonEntryModule(declaration.filePath, source.root, value); }
    catch (error) { return failed(declaration, failureOf(error)); }
    if (module.runtime === undefined) {
      if (companion !== undefined && !companion.ok) return failed(declaration, companion.error(declaration.id));
      module = companion?.module ?? module;
    }
    exportName = "(file)";
  } else {
    if (!existsSync(declaration.modulePath)) {
      return failed(declaration, {
        code: "module_not_found",
        message: `Entry "${declaration.id}": module ${declaration.module} was not found.`,
        hint: "Module paths in omega.studio.json are relative to the manifest."
      });
    }
    try { module = await importModule(pathToFileURL(declaration.modulePath).href); }
    catch (error) { return failed(declaration, importLoadError(error, { id: declaration.id, module: declaration.module, root: source.root })); }
    // `--workflow` keeps its rule: the `workflow` export, else the default export.
    exportName = source.source === "workflow" && module.workflow === undefined ? "default" : declaration.export;
    if (!(exportName in module) || module[exportName] === undefined) {
      const available = Object.keys(module).filter((name) => name !== "__esModule");
      return failed(declaration, {
        code: "export_not_found",
        message: `Entry "${declaration.id}": ${declaration.module} has no export "${exportName}".`,
        hint: available.length === 0 ? null : `It exports ${available.map((name) => `\`${name}\``).join(", ")}.`
      });
    }
    value = module[exportName];
  }
  const where = declaration.type === "json" ? declaration.module : `${declaration.module}#${exportName}`;
  if (!kind.matches(value)) {
    const actual = recognisedEntryKind(value);
    return failed(declaration, {
      code: "kind_mismatch",
      message: `Entry "${declaration.id}" is declared as a ${kind.kind}, but ${where} is ` +
        `${actual === undefined ? "not an entry Studio knows" : `a ${actual}`}.` +
        (actual === undefined ? modelObjectHint(value) : ""),
      hint: null
    });
  }
  let body: StudioEntryBody;
  try { body = kind.load(value, { module, where, baseDir: source.root }); }
  catch (error) { return failed(declaration, failureOf(error)); }
  const id = source.source === "workflow" ? workflowEntryId(body) : declaration.id;
  modules.set(id, module);
  const label = declaration.type === "module" && declaration.label !== undefined ? declaration.label : defaultLabel(body, id);
  const inputSchema = declaration.type === "module" && declaration.inputSchema !== undefined
    ? declaration.inputSchema
    : workflowDeclaredInputSchema(body);
  return {
    id, kind: kind.kind, label,
    source: { module: declaration.module, export: declaration.type === "json" ? null : exportName },
    ...(inputSchema !== undefined ? { inputSchema } : {}),
    ...(declaration.type === "module" && declaration.presetDeclarations !== undefined ? { presetDeclarations: declaration.presetDeclarations } : {}),
    body
  };
}

function failed(declaration: StudioEntryDeclarationSource, loadError: StudioEntryLoadError): StudioProjectEntry {
  const exportName = declaration.type === "module" ? declaration.export : null;
  return {
    id: declaration.id,
    kind: declaration.type === "invalid" ? "unknown" : declaration.kind,
    label: declaration.type === "module" && declaration.label !== undefined ? declaration.label : declaration.id,
    source: { module: declaration.module, export: exportName },
    loadError
  };
}

function failureOf(error: unknown): StudioEntryLoadError {
  if (error instanceof StudioEntryLoadFailure) return error.loadError;
  return { code: "module_failed", message: error instanceof Error ? error.message : String(error), hint: null };
}

function defaultLabel(body: StudioEntryBody, id: string): string {
  return body.workflow?.name ?? body.agent?.name ?? id;
}

/** A `--workflow` entry is named after its workflow, when that id can be a path segment. */
function workflowEntryId(body: StudioEntryBody): string {
  const id = body.workflow?.id ?? "";
  return STUDIO_ENTRY_ID_PATTERN.test(id) ? id : "workflow";
}

function workflowDeclaredInputSchema(body: StudioEntryBody): JsonObject | undefined {
  const workflow = body.workflow;
  if (workflow === undefined) return undefined;
  const fromMeta = workflow.metadata !== undefined && Object.hasOwn(workflow.metadata, "inputSchema")
    ? workflow.metadata.inputSchema
    : undefined;
  if (fromMeta !== null && typeof fromMeta === "object" && !Array.isArray(fromMeta)) {
    return fromMeta as JsonObject;
  }
  const inputNode = workflow.nodes.find((node) => node.kind === "input");
  const fromNode = inputNode?.config !== undefined && Object.hasOwn(inputNode.config, "inputSchema")
    ? inputNode.config.inputSchema
    : undefined;
  if (fromNode !== null && typeof fromNode === "object" && !Array.isArray(fromNode)) {
    return fromNode as JsonObject;
  }
  return undefined;
}
