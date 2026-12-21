import type { JsonObject } from "@omega/core";
// The protected worker's private project loader (caller-guard B2 writer LOADER; D2 B2-B; ledger L01). It mirrors the
// public entry-loader.ts (env before any import, declarations, the omega init companion, kinds, typed per-entry
// results) on the worker's real authority only: the lifecycle and the protected imports come from the bootstrap
// capability through the private seam (lifecycleFor/protectedImportsFor refuse NO_WORKER_AUTHORITY for anything the
// bootstrap did not mint, before any other read). No caller importer, callback, port, URL or ambient scope selects
// what is loaded. Every module load goes through ProtectedImports.importFile with a ticket-bound edge; every await is
// re-checked (afterAwait); every read of user-derived values and every kind callback runs inside lifecycle.dispatch.
// A boundary refusal from any import, export read or kind callback is FATAL for the whole load: it is rethrown
// unwrapped and never becomes an entry diagnostic or a retry. Ordinary module failures (a syntax error, a missing
// package) stay that entry's named load error, as in the public loader.

import { bridgeChildEnvironment } from "./bridge-child-environment.js";
import { workerSessionEnvironment } from "../worker/worker-env.js";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  createOmega, PROJECT_CAPABILITIES_FILENAME, SkillRegistry,
  type ModelProvider, type SkillManifest, type ToolDefinition
} from "@omega/core";
import { STUDIO_ENTRY_ID_PATTERN, studioHostEnvNameClass, type StudioEntryLoadError } from "@omega/studio-protocol";
import {
  BRIDGE_ENTRY_KIND, BRIDGE_MAX_VARIABLES, BRIDGE_PASSED_VARIABLES, allowBridgeStarts, bridgeDataRoot, bridgeDeployDeclaredEnv, bridgeEnvPassthrough, bridgeHostConfiguration, bridgeLoadError, stopAllBridgeProcesses, bridgeVariableProblem,
  BRIDGE_PROXY_VARIABLES, bridgeProxyUserinfoSecrets, projectChildEnvironment, startBridge, type BridgeEntryValue, type BridgeProcess, type BridgeSource, type BridgeStart
} from "@omega/studio-adapter-bridge";
import { modelProviders } from "../project/model-providers.js";
import { modelObjectHint } from "../project/entry-model-hint.js";
import { STUDIO_ENTRY_KINDS, recognisedEntryKind, studioEntryKind, type StudioEntryKind } from "../project/entry-kinds.js";
import { readConfinedManifestEnv, StudioEnvironment } from "../project/env.js";
import { jsonEntryModule } from "../project/init-capabilities.js";
import { isJavaScriptBridge, isNodeDiscoveryBridge, isPythonDiscoveryBridge, pythonBridgeRuntimeVariableProblem } from "../project/foreign-sources.js";
import { StudioSecretValues, StudioStreamRedactor } from "../http/redaction.js";
import { StudioEntryLoadFailure } from "../project/kinds/kind.js";
import type { StudioEntryDeclarationSource, StudioProjectSource } from "../project/manifest.js";
import { importLoadError } from "../project/module-errors.js";
import { projectEntryDisplayMetadata, type StudioEntryBody, type StudioProject, type StudioProjectEntry } from "../project/types.js";
import type { StudioRuntimeHooks } from "../tool-approvals/attempt-scope.js";
import { parseStudioPythonDebug, STUDIO_PYTHON_DEBUG_VARIABLE, type StudioPythonDebug } from "../worker/python-debug.js";
import { isBoundaryFailure } from "./contracts.js";
import { captureHostLaunchEnvironment } from "./host-launch-environment.js";
import type {
  BootstrapCapability, BoundaryFailure, BoundaryTicket, CloseTicket, FileUrl, LoadEdge, ModuleNamespace, ProtectedImports, RouteClass, SourceFormat,
  State, WorkerLifecycle
} from "./contracts.js";
import { lifecycleFor, protectedImportsFor } from "./private-runtime-bridge.js";
import { studioLayoutH } from "../worker/layout-h.js";

const liveBridges = new Set<BridgeProcess>();
/**
 * Names a graph child under an operator limit may not be given, declared or on the operator's list, matched case-insensitively (the r4c
 * set, as agent-server serve/auth/python-auth.ts refusedWorkerName): the server's and host's own, the loader's and the dynamic
 * linker's, name resolution, TLS trust, proxies, the shell's, and model endpoints. studio-protocol studioHostEnvNameClass
 * replaces this module-local predicate on compose. A refused base name (PATH, HOME, TMPDIR) keeps the host's own value.
 */
const REFUSED_CHILD_PREFIXES: readonly string[] = ["OMEGA_", "FI_", "LD_", "DYLD_", "PYTHON", "MALLOC_", "GIT_", "OPENSSL_", "AGENTCC_"];
const REFUSED_CHILD_NAMES: ReadonlySet<string> = new Set([
  "NODE_OPTIONS", "NODE_PATH", "GLIBC_TUNABLES", "NODE_REPL_EXTERNAL_MODULE", "NODE_COMPILE_CACHE",
  "HOSTALIASES", "LOCALDOMAIN", "RES_OPTIONS", "RESOLV_HOST_CONF", "NIS_PATH", "GCONV_PATH", "GETCONF_DIR", "LOCPATH", "NLSPATH", "TZDIR", "TMPDIR",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "GRPC_PROXY", "FTP_PROXY", "WS_PROXY", "WSS_PROXY", "SOCKS_PROXY", "SOCKS5_PROXY",
  "PATH", "BASH_ENV", "ENV", "SHELLOPTS", "BASHOPTS", "PS4", "IFS", "HOME"
]);
const REFUSED_CHILD_SUFFIXES: readonly string[] = ["_BASE_URL", "_API_BASE", "_API_HOST"];
const refusedChildName = (name: string): boolean => {
  const upper = name.toUpperCase();
  return REFUSED_CHILD_PREFIXES.some((prefix) => upper.startsWith(prefix)) || REFUSED_CHILD_NAMES.has(upper) ||
    REFUSED_CHILD_SUFFIXES.some((suffix) => upper.endsWith(suffix)) || (upper.startsWith("FI_") && (upper.endsWith("_URL") || upper.endsWith("_ENDPOINT")));
};
/** A name's own string value in `from`, else undefined. */
const ownValue = (from: Readonly<Record<string, string | undefined>>, name: string): string | undefined => {
  const value = Object.hasOwn(from, name) ? from[name] : undefined;
  return typeof value === "string" ? value : undefined;
};

/** Deployment data erase: stops every live bridge child (all of them started through startBridgeProcess) and refuses new starts. */
export const stopBridgesForErase = (): Promise<number> => stopAllBridgeProcesses({ refuseStarts: true });
/** Lifts the refusal stopBridgesForErase set. */
export const allowBridgesAfterErase = (): void => allowBridgeStarts();

export async function stopProtectedProjectBridges(capability: BootstrapCapability, closing: CloseTicket): Promise<void> {
  lifecycleFor(capability).assertDrained(closing);
  const bridges = [...liveBridges];
  for (const bridge of bridges) bridge.stop();
  await Promise.all(bridges.map((bridge) => bridge.exited));
}

/** What the private loader returns: the project, each loaded entry module and the ordinary import failures. */
export interface ProtectedLoadedProject {
  readonly project: StudioProject;
  /** Each module that loaded, by entry id, for companion exports (such as `store`). */
  readonly modules: ReadonlyMap<string, ModuleNamespace>;
  /** Ordinary (never boundary) import failures by target file URL, for the native TypeScript diagnostics. */
  readonly failures: ReadonlyMap<FileUrl, unknown>;
}

export interface ProtectedProjectLoadOptions {
  /**
   * Told every manifest env value once the env is applied and before any module is imported (the worker's
   * secrets handshake). Its rejection stops the load: no project module runs.
   */
  readonly beforeImport: (secretValues: readonly string[], exactValues?: readonly string[]) => Promise<void>;
  /** Worker-owned live session history, including exact inline values replayed by the parent handshake. */
  readonly secrets?: StudioSecretValues;
}

export interface ProtectedProjectLoader {
  load(ticket: BoundaryTicket, source: StudioProjectSource, options: ProtectedProjectLoadOptions): Promise<ProtectedLoadedProject>;
}

type Companion =
  | { readonly ok: true; readonly module: ModuleNamespace }
  | { readonly ok: false; readonly error: (entryId: string) => StudioEntryLoadError };

interface FactoryGuard {
  module: ModuleNamespace;
  refusal: BoundaryFailure | undefined;
}

/** worker-runtime loads in PROJECT_LOADING; POLICY_ACTIVE is accepted as the SEAM-EXPORTS r1 shape. */
const LOAD_STATES: readonly State[] = Object.freeze(["POLICY_ACTIVE", "PROJECT_LOADING"] as const);
/** The module names `omega init` writes its tools and skills to, in the order they are looked for (init-project.ts). */
const COMPANION_EXTENSIONS: readonly string[] = Object.freeze([".ts", ".mts", ".js", ".mjs"] as const);
const COMPANION_BASES: readonly ("tools" | "skills")[] = Object.freeze(["tools", "skills"] as const);

/** What the worker's boot environment fixes for every bridge start. Module-private; see bootEnvironment. */
interface BootEnvironment {
  /** The operator's OMEGA_BRIDGE_ENV_PASSTHROUGH list: undefined (omega dev, or a server that neither names child identities nor sets the list) means a declared name takes the server's value as before. */
  readonly operatorPassthrough: ReadonlySet<string> | undefined;
  /** User variable names explicitly declared to `omega deploy` via `--secret` / `--env` / `--env-file` (OMEGA_BRIDGE_DEPLOY_DECLARED_ENV). */
  readonly deployDeclaredEnv: readonly string[];
  /** The server's own environment as it was at boot. */
  readonly serverEnvironment: Readonly<Record<string, string | undefined>>;
  /** The host configuration (child identity, provisioning paths) from the same boot snapshot: a project's env applied later cannot name or clear a child identity. */
  readonly hostConfiguration: Readonly<Record<string, string>>;
  /** bridgeHostConfiguration of the environment itself, for the proxy secrets below. */
  readonly bootHostConfiguration: Readonly<Record<string, string>>;
  /** The worker's whole environment as it was at boot, for a child started from an explicit launcher. */
  readonly launchEnvironment: Readonly<Record<string, string | undefined>>;
  /** The platform's proxy values, and the password inside a proxy URL: secret to tenant output, so a child that echoes them shows the placeholder. */
  readonly proxyOutputSecrets: readonly string[];
  /** The one name bridgeDataRoot reads. */
  readonly dataRootEnvironment: Readonly<Record<string, string | undefined>>;
}

/**
 * Computes every boot constant of the loader from one environment, reading only `env` and having no side effects. It throws where the
 * module-load computation always threw: a half-set child id pair. `launch` is the worker's launch environment; the default is a copy of `env`.
 */
function bootEnvironment(env: Readonly<Record<string, string | undefined>>, launch: Readonly<Record<string, string | undefined>> = Object.freeze({ ...env })): BootEnvironment {
  const operatorPassthrough = bridgeEnvPassthrough(env, studioLayoutH(env));
  const deployDeclaredEnv: readonly string[] = Object.freeze(bridgeDeployDeclaredEnv(env));
  const serverEnvironment: Readonly<Record<string, string | undefined>> = Object.freeze({ ...env });
  const hostConfiguration: Readonly<Record<string, string>> = Object.freeze(bridgeHostConfiguration(serverEnvironment));
  const bootHostConfiguration: Readonly<Record<string, string>> = Object.freeze(bridgeHostConfiguration(env));
  const proxyOutputSecrets: readonly string[] = Object.freeze(BRIDGE_PROXY_VARIABLES.flatMap((name) => {
    const value = Object.hasOwn(bootHostConfiguration, name) ? bootHostConfiguration[name] : undefined;
    if (value === undefined || value === "") return [];
    return [value, ...bridgeProxyUserinfoSecrets(value)];
  }));
  const dataRootEnvironment: Readonly<Record<string, string | undefined>> = Object.freeze({
    OMEGA_DEPLOY_NAME: Object.hasOwn(env, "OMEGA_DEPLOY_NAME") ? env["OMEGA_DEPLOY_NAME"] : undefined
  });
  return Object.freeze({ operatorPassthrough, deployDeclaredEnv, serverEnvironment, hostConfiguration, bootHostConfiguration, launchEnvironment: launch, proxyOutputSecrets, dataRootEnvironment });
}

/**
 * Read when this module loads in the worker, before any project env is applied, so a project's env can neither set the operator's
 * list nor pass as the server's value, and every bridge start reads this object, not the live process.env.
 */
const BOOT: BootEnvironment = bootEnvironment(process.env, captureHostLaunchEnvironment());

/**
 * Creates the worker's private project loader. The capability is the ONLY input: a forged one is refused by the
 * seam before anything else is read, so no caller-supplied lifecycle, importer or loader port can reach a load.
 */
export function createProtectedProjectLoader(capability: BootstrapCapability): ProtectedProjectLoader {
  return loaderOver(capability, BOOT);
}

/**
 * Test only: a loader over the boot environment computed from `env`, so a test can vary what the worker booted with without re-importing
 * this module. It leaves BOOT and every module-level state alone and does not capture the host launch environment again.
 */
export function createProtectedProjectLoaderForTest(capability: BootstrapCapability, env: Readonly<Record<string, string | undefined>>): ProtectedProjectLoader {
  return loaderOver(capability, bootEnvironment(env));
}

function loaderOver(capability: BootstrapCapability, boot: BootEnvironment): ProtectedProjectLoader {
  const lifecycle: WorkerLifecycle = lifecycleFor(capability);
  const imports: ProtectedImports = protectedImportsFor(capability);
  const {
    operatorPassthrough: OPERATOR_PASSTHROUGH, deployDeclaredEnv: DEPLOY_DECLARED_ENV, serverEnvironment: SERVER_ENVIRONMENT, hostConfiguration: HOST_CONFIGURATION,
    launchEnvironment: BOOT_LAUNCH_ENVIRONMENT, proxyOutputSecrets: PROXY_OUTPUT_SECRETS, dataRootEnvironment: BOOT_DATA_ROOT_ENVIRONMENT
  } = boot;

  async function load(ticket: BoundaryTicket, source: StudioProjectSource, options: ProtectedProjectLoadOptions): Promise<ProtectedLoadedProject> {
    // The closure-issued ticket is verified before the source or options are read.
    lifecycle.assertLive(ticket, LOAD_STATES);

    /** A user-reachable read or callback: liveness first, then dispatch (checks before/after and on throw). */
    function checked<T>(action: () => T): T {
      lifecycle.assertLive(ticket, LOAD_STATES);
      return imports.callProject(ticket, action);
    }
    /** Every await is re-checked on success and on rejection: revocation dominates both. */
    function after<T>(pending: Promise<T>): Promise<T> {
      return lifecycle.afterAwait(ticket, LOAD_STATES, pending);
    }
    /** Rethrows a boundary refusal unwrapped. The classifier reads own data fields, dispatched (a value may be a Proxy). */
    function fatal(error: unknown): void {
      if (checked((): boolean => isBoundaryFailure(error))) throw error;
    }

    const rootUrl: FileUrl = pathToFileURL(source.root).href;
    const failures: Map<FileUrl, unknown> = new Map<FileUrl, unknown>();
    const modules: Map<string, ModuleNamespace> = new Map<string, ModuleNamespace>();
    let pythonDebugTaken = false;

    async function importChecked(file: string, route: RouteClass): Promise<ModuleNamespace> {
      const targetFileUrl: FileUrl = pathToFileURL(file).href;
      const fields: LoadEdge = {
        generationId: lifecycle.view().generationId, requestId: lifecycle.ticketRequest(ticket), parentFileUrl: rootUrl,
        targetFileUrl, route, phase: "project", format: formatOf(file)
      };
      const edge: LoadEdge = Object.freeze(fields);
      try {
        return await after(checked((): Promise<ModuleNamespace> => imports.importFile(ticket, edge)));
      } catch (error: unknown) {
        fatal(error);
        failures.set(targetFileUrl, error);
        throw error;
      }
    }

    // Every env (project, then each entry's) is in place before any module runs.
    const environment: StudioEnvironment = new StudioEnvironment();
    if (source.env !== undefined) {
      try { environment.apply(readConfinedManifestEnv(source.env, source.root), "The project env"); }
      catch (error: unknown) { throw new Error(error instanceof Error ? error.message : String(error)); }
    }
    const inlineExactValues = new Set<string>();
    if (source.langgraphEnv !== undefined) {
      // Staged, never applied: a langgraph.json env (inline map or dotenv file) is for its agent process alone, so no other
      // child, tool subprocess or later spawn of this process inherits it. It is declared, so it is masked like any other.
      environment.stage(source.langgraphEnv, "LangGraph env");
      // The shell wins; announce declared and effective values before the first import (the redactor applies its floor).
      const effective = Object.fromEntries(Object.keys(source.langgraphEnv)
        .filter((name) => Object.hasOwn(process.env, name) && typeof process.env[name] === "string")
        .map((name) => [name, process.env[name]!]));
      environment.apply(effective, "LangGraph effective env");
      for (const value of [...Object.values(source.langgraphEnv), ...Object.values(effective)]) inlineExactValues.add(value);
    }
    const envErrors: Map<string, StudioEntryLoadError> = new Map<string, StudioEntryLoadError>();
    for (const declaration of source.declarations) {
      if (declaration.type !== "module" || declaration.env === undefined) continue;
      try { environment.apply(readConfinedManifestEnv(declaration.env, source.root), `Entry "${declaration.id}"`); }
      catch (error: unknown) { envErrors.set(declaration.id, failureOf(error)); }
    }
    // The values the PROJECT supplied (manifest env, entry env, langgraph.json env and its env file), captured before any bridge
    // runs: a value the loader later copies from this process's environment for a bridge (requiredEnv/optionalEnv) is staged
    // too, but it is the server's, and under an operator limit it reaches a child only through the operator's list.
    const projectOwn: Readonly<Record<string, string>> = Object.freeze(environment.projectValues());
    const exactValues: readonly string[] = Object.freeze([...inlineExactValues]);
    const announceSecrets = (values: readonly string[]): Promise<void> => exactValues.length === 0
      ? options.beforeImport(values) : options.beforeImport(values, exactValues);
    const announced: readonly string[] = Object.freeze(environment.secretValues());
    await after(checked((): Promise<void> => announceSecrets(announced)));
    const outputSecrets = options.secrets ?? new StudioSecretValues();
    outputSecrets.add(PROXY_OUTPUT_SECRETS, PROXY_OUTPUT_SECRETS);

    async function jsonCompanion(): Promise<Companion | undefined> {
      if (source.source !== "fallback") return undefined;
      const specs: unknown[] = [];
      for (const declaration of source.declarations) {
        if (declaration.type !== "json") continue;
        // Explicit capabilities preserve omega run's declared/stubbed contract; no companion code is imported for them.
        if (existsSync(path.join(path.dirname(declaration.filePath), PROJECT_CAPABILITIES_FILENAME))) continue;
        try { specs.push(JSON.parse(readFileSync(declaration.filePath, "utf8")) as unknown); } catch { /* that entry reports its JSON error */ }
      }
      if (specs.length === 0) return undefined;
      const tools: ToolDefinition[] = [];
      const skills: SkillManifest[] = [];
      for (const base of COMPANION_BASES) {
        const file: string | undefined = companionFile(source.root, base);
        if (file === undefined) continue;
        let module: ModuleNamespace;
        try { module = await importChecked(file, "companion"); }
        catch (error: unknown) {
          fatal(error);
          const shown: string = `./${path.basename(file)}`;
          return { ok: false, error: (entryId: string): StudioEntryLoadError => checked((): StudioEntryLoadError => importLoadError(error, { id: entryId, module: shown, root: source.root })) };
        }
        const loaded: ModuleNamespace = module;
        checked((): void => {
          for (const value of Object.values(loaded)) {
            if (base === "tools") collectTools(value, tools); else collectSkills(value, skills);
          }
        });
        lifecycle.assertLive(ticket, LOAD_STATES);
      }
      const providers: ModelProvider[] = modelProviders(specs);
      const app = (studio: StudioRuntimeHooks): unknown => createOmega({
        providers, ...(tools.length === 0 ? {} : { tools }), ...(skills.length === 0 ? {} : { skills: skillRegistryOf(skills) }), ...studio
      });
      const companionModule: ModuleNamespace = { app };
      return { ok: true, module: companionModule };
    }

    /**
     * A user module's `app` factory runs inside a kind callback that turns its throw into an entry diagnostic
     * (kinds/workflow.ts callAppFactory). The guard forwards the call unchanged and records a boundary refusal
     * thrown by it, so that refusal stays fatal. Other kinds' internal conversions are a disclosed residual.
     */
    function guardFactory(declaration: StudioEntryDeclarationSource, module: ModuleNamespace): FactoryGuard {
      const guard: FactoryGuard = { module, refusal: undefined };
      const factory: unknown = declaration.type === "module" ? checked((): unknown => module["app"]) : undefined;
      if (typeof factory !== "function") return guard;
      const target: (...args: unknown[]) => unknown = factory as (...args: unknown[]) => unknown;
      const guardedApp: (this: unknown, ...args: unknown[]) => unknown = function guardedAppFactory(this: unknown, ...args: unknown[]): unknown {
        try { return Reflect.apply(target, this, args); }
        catch (error: unknown) {
          if (guard.refusal === undefined && checked((): boolean => isBoundaryFailure(error))) guard.refusal = error as BoundaryFailure;
          throw error;
        }
      };
      // The kind reads companion exports from this copy; the original namespace stays the module of record.
      guard.module = checked((): ModuleNamespace => ({ ...module, app: guardedApp }));
      return guard;
    }

    async function loadEntry(declaration: StudioEntryDeclarationSource, companion: Companion | undefined): Promise<StudioProjectEntry> {
      if (declaration.type === "invalid") return failed(declaration, { code: "invalid_entry", message: declaration.message, hint: null });
      const kind: StudioEntryKind | undefined = studioEntryKind(declaration.kind);
      if (kind === undefined) {
        return failed(declaration, {
          code: "unsupported_kind",
          message: `Entry "${declaration.id}" has kind "${declaration.kind}"; this omega dev serves ${STUDIO_ENTRY_KINDS.map((item: StudioEntryKind): string => item.kind).join(", ")}.`,
          hint: null
        });
      }
      let module: ModuleNamespace;
      let value: unknown;
      let exportName: string;
      if (declaration.type === "json") {
        try { value = JSON.parse(readFileSync(declaration.filePath, "utf8")) as unknown; }
        catch (error: unknown) {
          return failed(declaration, { code: "module_failed", message: `${declaration.module} is not valid JSON: ${jsonParseReason(error)}`, hint: `Fix the JSON syntax in ${declaration.module}` });
        }
        // An omega init project's declared tools and skills, as omega run registers them.
        try { module = jsonEntryModule(declaration.filePath, source.root, value); }
        catch (error: unknown) { return failed(declaration, failureOf(error)); }
        if (module["runtime"] === undefined && companion !== undefined) {
          if (!companion.ok) return failed(declaration, companion.error(declaration.id));
          module = companion.module;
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
        let imported: ModuleNamespace;
        try { imported = await importChecked(declaration.modulePath, "entry"); }
        catch (error: unknown) {
          fatal(error);
          return failed(declaration, checked((): StudioEntryLoadError => importLoadError(error, { id: declaration.id, module: declaration.module, root: source.root })));
        }
        lifecycle.assertLive(ticket, LOAD_STATES);
        // `--workflow` keeps its rule: the `workflow` export, else the default export.
        const name: string = source.source === "workflow" && checked((): unknown => imported["workflow"]) === undefined ? "default" : declaration.export;
        const present: boolean = checked((): boolean => name in imported && imported[name] !== undefined);
        if (!present) {
          const available: string[] = checked((): string[] => Object.keys(imported).filter((key: string): boolean => key !== "__esModule"));
          return failed(declaration, {
            code: "export_not_found",
            message: `Entry "${declaration.id}": ${declaration.module} has no export "${name}".`,
            hint: available.length === 0 ? null : `It exports ${available.map((key: string): string => `\`${key}\``).join(", ")}.`
          });
        }
        module = imported;
        value = checked((): unknown => imported[name]);
        exportName = name;
      }
      const entryModule: ModuleNamespace = module;
      const entryValue: unknown = value;
      const where: string = declaration.type === "json" ? declaration.module : `${declaration.module}#${exportName}`;
      if (!checked((): boolean => kind.matches(entryValue))) {
        const actual: string | undefined = checked((): string | undefined => recognisedEntryKind(entryValue));
        return failed(declaration, {
          code: "kind_mismatch",
          message: `Entry "${declaration.id}" is declared as a ${kind.kind}, but ${where} is ` +
            `${actual === undefined ? "not an entry Studio knows" : `a ${actual}`}.` +
            (actual === undefined ? checked((): string => modelObjectHint(entryValue)) : ""),
          hint: null
        });
      }
      let guard: FactoryGuard | undefined;
      let body: StudioEntryBody;
      try {
        const created: FactoryGuard = guardFactory(declaration, entryModule);
        guard = created;
        body = checked((): StudioEntryBody => kind.load(entryValue, { module: created.module, where, baseDir: source.root }));
      } catch (error: unknown) {
        fatal(error);
        const refusal: BoundaryFailure | undefined = guard?.refusal;
        if (refusal !== undefined) throw refusal;
        return failed(declaration, checked((): StudioEntryLoadError => failureOf(error)));
      }
      const swallowed: BoundaryFailure | undefined = guard?.refusal;
      if (swallowed !== undefined) throw swallowed;
      const loadedBody: StudioEntryBody = body;
      const id: string = source.source === "workflow" ? checked((): string => workflowEntryId(loadedBody)) : declaration.id;
      modules.set(id, entryModule);
      const label: string = declaration.type === "module" && declaration.label !== undefined ? declaration.label : checked((): string => defaultLabel(loadedBody, id));
      const inputSchema: JsonObject | undefined = declaration.type === "module" && declaration.inputSchema !== undefined
        ? declaration.inputSchema
        : workflowDeclaredInputSchema(loadedBody);
      return {
        id, kind: kind.kind, label,
        source: { module: declaration.module, export: declaration.type === "json" ? null : exportName },
        ...(inputSchema !== undefined ? { inputSchema } : {}),
        ...(declaration.type === "module" && declaration.presetDeclarations !== undefined ? { presetDeclarations: declaration.presetDeclarations } : {}),
        body: loadedBody
      };
    }

    /**
     * One `bridge` key: Studio starts its process (no shell, a working directory inside the project, variables passed by
     * name only: @omega/studio-adapter-bridge process.ts), waits for it to answer, and reads describe. Each described entry
     * becomes an entry; one the process could not load keeps its own load error, as a module entry does. A process that
     * does not start, exits or breaks the protocol is ONE load error, listed under the bridge's id. Nothing is imported
     * into this worker: the agent's code runs in that process only. An id another entry already has refuses the bridge.
     */
    async function loadBridge(bridge: BridgeSource, used: ReadonlySet<string>): Promise<readonly StudioProjectEntry[]> {
      const failedBridge = (loadError: StudioEntryLoadError): StudioProjectEntry => ({
        id: used.has(bridge.id) ? `${bridge.id}-process` : bridge.id, kind: BRIDGE_ENTRY_KIND, label: bridge.id,
        source: { module: bridge.module, export: null }, loadError
      });
      const kind: StudioEntryKind | undefined = studioEntryKind(BRIDGE_ENTRY_KIND);
      if (kind === undefined) return [failedBridge({ code: "unsupported_kind", message: `${bridge.module}: this omega dev does not start agent processes.`, hint: null })];
      const nodeDiscovery = isNodeDiscoveryBridge(bridge);
      const pythonDebugClaim = (): StudioPythonDebug | undefined => {
        if (pythonDebugTaken) return undefined;
        const requested = parseStudioPythonDebug(process.env[STUDIO_PYTHON_DEBUG_VARIABLE]);
        if (requested !== undefined) pythonDebugTaken = true;
        return requested;
      };
      const automatic = nodeDiscovery || isPythonDiscoveryBridge(bridge);
      const selectedNodeLangGraph = !automatic && (source.langgraphSelection?.config === bridge.module
        || source.langgraphSelections?.some((selection) => selection.config === bridge.module) === true);
      const explicitDeployDeclared = selectedNodeLangGraph
        ? DEPLOY_DECLARED_ENV.filter((name) => bridgeVariableProblem(name) === undefined && !/^(?:PYTHON|NODE_)/i.test(name))
        : [];
      const effectiveBridge = explicitDeployDeclared.length > 0
        ? { ...bridge, env: [...new Set([...bridge.env, ...explicitDeployDeclared])].sort() }
        : bridge;
      const useStagedEnvironment = automatic || selectedNodeLangGraph;
      // The shell's value, else the langgraph.json env value staged for this process (never in process.env).
      const stagedEnv = environment.staged();
      // Both launch paths read the same explicit environment: the boot environment plus the project's applied names and the accepted session
      // writes, never a value project code assigned to process.env after boot.
      const childEnvironment = bridgeChildEnvironment({ launch: BOOT_LAUNCH_ENVIRONMENT, applied: environment.appliedValues(), session: workerSessionEnvironment() });
      const valueOf = (name: string): string | undefined => Object.hasOwn(childEnvironment, name)
        ? childEnvironment[name] : Object.hasOwn(stagedEnv, name) ? stagedEnv[name] : undefined;
      const osEnvironment: Record<string, string> = Object.create(null) as Record<string, string>;
      if (useStagedEnvironment) for (const name of [...BRIDGE_PASSED_VARIABLES, ...effectiveBridge.env]) {
        const value = valueOf(name);
        if (value !== undefined) osEnvironment[name] = value;
      }
      // One listener per session: only the first Python child that serves takes --debug-port; a later one gets none (never a port clash).
      async function begin(command: BridgeSource, variables: Readonly<Record<string, string | undefined>>, debug?: StudioPythonDebug): Promise<BridgeStart> {
        lifecycle.assertLive(ticket, LOAD_STATES);
        // Add current values to the live session source; never snapshot away rotated-out exact values.
        outputSecrets.add([...environment.secretValues(), ...command.env.flatMap((name) => {
          const value = Object.hasOwn(variables, name) ? variables[name] : undefined;
          return typeof value === "string" ? [value] : [];
        })], exactValues);
        const output = { stdout: new StudioStreamRedactor(outputSecrets), stderr: new StudioStreamRedactor(outputSecrets) };
        const write = (text: string): void => { if (text !== "") process.stderr.write(text); };
        // Under an operator limit, a declared name takes the server's value only when the operator lists it, else the project's own value.
        const limited = OPERATOR_PASSTHROUGH === undefined ? undefined
          : projectChildEnvironment({ base: SERVER_ENVIRONMENT, declared: command.env, project: projectOwn, server: SERVER_ENVIRONMENT, passthrough: OPERATOR_PASSTHROUGH, refused: refusedChildName });
        if (limited !== undefined) process.stderr.write(`omega: an agent process's environment left out ${limited.dropped} declared environment name${limited.dropped === 1 ? "" : "s"} (not on OMEGA_BRIDGE_ENV_PASSTHROUGH)\n`);
        // The host configuration comes from the boot snapshot alone: its names are taken out of the environment handed over (the
        // bridge start reads a child identity from both), so a later write to this process's environment cannot name one.
        const given: Readonly<Record<string, string | undefined>> = limited?.env ?? variables;
        const liveHost = Object.keys(bridgeHostConfiguration(given));
        let handed = given;
        if (liveHost.length > 0) {
          const copy: Record<string, string | undefined> = { ...given };
          for (const name of liveHost) delete copy[name];
          handed = copy;
        }
        const pending = startBridge({
          source: command, root: source.root, dataRoot: bridgeDataRoot(source.root, BOOT_DATA_ROOT_ENVIRONMENT), environment: handed, relayEnvironment: BOOT_LAUNCH_ENVIRONMENT,
          hostConfiguration: HOST_CONFIGURATION,
          ...(debug === undefined ? {} : { debug }),
          output: (text, pipe = "stdout") => write(output[pipe].push(text)),
          outputClosed: () => { write(output.stdout.flush()); write(output.stderr.flush()); }
        }).then((result) => {
          if (result.ok) {
            liveBridges.add(result.process);
            void result.process.exited.then(() => liveBridges.delete(result.process));
          }
          return result;
        });
        try { return await after(pending); }
        catch (error: unknown) {
          // Revocation must not leave the just-described child running, even if its start settles later.
          void pending.then((result) => { if (result.ok) result.process.stop(); }, () => undefined);
          throw error;
        }
      }
      // Python children only: a JavaScript bridge (Node discovery, or an explicit node/bun/deno/npm launcher) never takes --debug-port, so a Python bridge loaded after it still can. A discovery probe that is restarted with the declared variables never listens; the child that stays does.
      const debugWanted = isJavaScriptBridge(effectiveBridge) ? undefined : pythonDebugClaim();
      let started: BridgeStart = await begin(effectiveBridge, useStagedEnvironment ? osEnvironment : childEnvironment, automatic ? undefined : debugWanted);
      if (!started.ok) return [failedBridge(started.loadError)];
      if (automatic) {
        const declared = (result: Extract<BridgeStart, { readonly ok: true }>, field: "requiredEnv" | "optionalEnv"): string[] =>
          [...new Set(result.values.flatMap((value) => value.entry[field] ?? []))].sort();
        const refuse = (message: string, hint: string | null = null): readonly StudioProjectEntry[] => {
          if (started.ok) started.process.stop();
          return [failedBridge({ code: "env_unreadable", message, hint })];
        };
        const problem = (names: readonly string[]): string | undefined => {
          if (names.length > BRIDGE_MAX_VARIABLES) return "requiredEnv/optionalEnv list too many variable names";
          for (const name of names) {
            const refused = bridgeVariableProblem(name)
              ?? (/^PYTHON/i.test(name) ? `requiredEnv/optionalEnv refuse ${name}; the ${nodeDiscovery ? "Node" : "Python"} launcher removes PYTHON* variables` : undefined)
              ?? (nodeDiscovery && /^NODE_/i.test(name) ? `requiredEnv/optionalEnv refuse ${name}; the Node launcher removes NODE_* variables` : undefined)
              ?? (!nodeDiscovery && pythonBridgeRuntimeVariableProblem(name) !== undefined ? `requiredEnv/optionalEnv refuse ${pythonBridgeRuntimeVariableProblem(name)}` : undefined);
            if (refused !== undefined) return refused;
          }
          return undefined;
        };
        const required = declared(started, "requiredEnv");
        const optional = declared(started, "optionalEnv");
        const adapterNames = [...new Set([...required, ...optional])].sort();
        const invalid = problem(adapterNames);
        if (invalid !== undefined) return refuse(invalid);
        // Operator-declared deployment `--secret` / `--env` / `--env-file` names (passed via
        // OMEGA_BRIDGE_DEPLOY_DECLARED_ENV): merge every safe name as optional so deployed graphs
        // receive the variables the operator explicitly deployed them with, while platform/runtime
        // variables remain scrubbed by `problem(...)` and output values remain masked.
        const deployDeclared = DEPLOY_DECLARED_ENV.filter(
          (name) => problem([name]) === undefined && !required.includes(name) && !optional.includes(name)
        );
        const names = [...new Set([...adapterNames, ...deployDeclared])].sort();
        const selected: Record<string, string> = Object.create(null) as Record<string, string>;
        const missing: string[] = [];
        // Under an operator limit, a required name is checked against the value the child gets: the server's when the operator lists it,
        // else the project's own (a value only the server sets, off the operator's list, is missing).
        const childValueOf = (name: string): string | undefined => OPERATOR_PASSTHROUGH === undefined ? valueOf(name)
          : refusedChildName(name) ? undefined
          : (OPERATOR_PASSTHROUGH.has(name) ? ownValue(SERVER_ENVIRONMENT, name) : undefined) ?? ownValue(projectOwn, name);
        for (const name of names) {
          const value = valueOf(name);
          const needed = required.includes(name);
          if (needed && OPERATOR_PASSTHROUGH !== undefined) {
            const given = childValueOf(name);
            if (given === undefined || given === "") { missing.push(name); continue; }
          }
          if (typeof value === "string" && (value !== "" || !needed)) selected[name] = value;
          else if (needed) missing.push(name);
        }
        if (missing.length > 0) return refuse(`Missing required variables: ${missing.join(", ")}`, `Pass ${missing.map((n) => `--secret ${n}`).join(" ")} or set ${missing.join(", ")} in --env-file.`);
        const forwarded = Object.keys(selected);
        const forwardedNames = [...new Set([...bridge.env, ...forwarded])].sort();
        const forwardingProblem = problem(forwardedNames);
        if (forwardingProblem !== undefined) return refuse(forwardingProblem);
        if (forwarded.length > 0 || debugWanted !== undefined) {
          started.process.stop();
          await after(started.process.exited);
          // Register only selected values, never OS passthrough; no second child before masking acknowledges.
          if (forwarded.length > 0) {
            // A name the host owns (a proxy or CA setting the shell holds) is forwarded from the shell, not written by the project: declare its value for masking and stage the rest.
            const hostOwned = Object.entries(selected).filter(([name]) => studioHostEnvNameClass(name) !== undefined);
            environment.declareValues(hostOwned.map(([, value]) => value));
            checked((): void => environment.stage(Object.fromEntries(Object.entries(selected).filter(([name]) => studioHostEnvNameClass(name) === undefined)), `${nodeDiscovery ? "Node" : "Python"} bridge requiredEnv/optionalEnv`));
            const selectedSecrets: readonly string[] = Object.freeze(environment.secretValues());
            await after(checked((): Promise<void> => announceSecrets(selectedSecrets)));
          }
          started = await begin({ ...bridge, env: forwardedNames }, { ...osEnvironment, ...selected }, debugWanted);
          if (!started.ok) return [failedBridge(started.loadError)];
          const nextRequired = declared(started, "requiredEnv");
          const nextOptional = declared(started, "optionalEnv");
          const refused = problem([...new Set([...nextRequired, ...nextOptional])]);
          if (refused !== undefined) return refuse(refused);
          if (nextRequired.join("\n") !== required.join("\n")) return refuse(`requiredEnv changed after restart: ${nextRequired.join(", ")}`);
          if (nextOptional.join("\n") !== optional.join("\n")) return refuse(`optionalEnv changed after restart: ${nextOptional.join(", ")}`);
        }
      }
      const clash: BridgeEntryValue | undefined = started.values.find((value: BridgeEntryValue): boolean => used.has(value.entry.id));
      if (clash !== undefined) {
        started.process.stop();
        return [failedBridge({
          code: "invalid_entry", message: `${bridge.module}: its process describes entry "${clash.entry.id}", which omega.studio.json already declares.`,
          hint: "Give one of them another id."
        })];
      }
      return started.values.map((value: BridgeEntryValue): StudioProjectEntry => {
        const shown = {
          id: value.entry.id, kind: BRIDGE_ENTRY_KIND, label: value.entry.label,
          source: { module: bridge.module, export: value.entry.id },
          ...projectEntryDisplayMetadata({ ...value.entry, runtime: started.description.agent })
        };
        const inputSchema = value.entry.inputSchema === undefined ? {} : { inputSchema: value.entry.inputSchema };
        if (value.entry.loadError !== undefined) return { ...shown, loadError: bridgeLoadError(value.entry.loadError, value.hidden) };
        let body: StudioEntryBody;
        try { body = checked((): StudioEntryBody => kind.load(value, { module: {}, where: `${bridge.module}#${value.entry.id}` })); }
        catch (error: unknown) {
          fatal(error);
          return { ...shown, loadError: checked((): StudioEntryLoadError => failureOf(error)) };
        }
        const presetDeclarations = value.entry.framework === "langgraph" && value.entry.contextSchema !== undefined
          ? { presetDeclarations: { contextSchema: value.entry.contextSchema } } : {};
        const graphSchemas = value.entry.framework === "langgraph" && value.entry.schemas !== undefined
          ? { graphSchemas: { ...value.entry.schemas } } : {};
        return { ...shown, ...inputSchema, ...presetDeclarations, ...graphSchemas, body };
      });
    }

    const companion: Companion | undefined = await jsonCompanion();
    lifecycle.assertLive(ticket, LOAD_STATES);
    const entries: StudioProjectEntry[] = [];
    for (const declaration of source.declarations) {
      const envError: StudioEntryLoadError | undefined = envErrors.get(declaration.id);
      const entry: StudioProjectEntry = envError === undefined ? await loadEntry(declaration, companion) : failed(declaration, envError);
      lifecycle.assertLive(ticket, LOAD_STATES);
      entries.push(entry);
    }
    // Agents in a process of their own (omega-bridge/1), after every declared entry: the async describe step that a
    // kind's synchronous load cannot take (loadBridge, above).
    const taken: Set<string> = new Set<string>(entries.map((entry: StudioProjectEntry): string => entry.id));
    for (const bridge of source.bridges ?? []) {
      const described: readonly StudioProjectEntry[] = await loadBridge(bridge, taken);
      lifecycle.assertLive(ticket, LOAD_STATES);
      for (const entry of described) { taken.add(entry.id); entries.push(entry); }
    }
    const project: StudioProject = {
      name: source.name, root: source.root, source: source.source, entries, secretValues: environment.secretValues(),
      ...(exactValues.length === 0 ? {} : { exactSecretValues: exactValues }),
      ...(source.skippedConfigs === undefined ? {} : { skippedConfigs: source.skippedConfigs })
    };
    lifecycle.assertLive(ticket, LOAD_STATES);
    return { project, modules, failures };
  }

  return Object.freeze({ load });
}

/** Advisory edge format (the broker evaluates with the format Node resolved and refuses unsupported ones). */
function formatOf(file: string): SourceFormat {
  const extension: string = path.extname(file).toLowerCase();
  if (extension === ".cjs") return "commonjs";
  if (extension === ".cts") return "commonjs-typescript";
  if (extension === ".ts" || extension === ".mts") return "module-typescript";
  return "module";
}

function companionFile(root: string, base: string): string | undefined {
  return COMPANION_EXTENSIONS.map((extension: string): string => path.join(root, `${base}${extension}`)).find((file: string): boolean => existsSync(file));
}

function failed(declaration: StudioEntryDeclarationSource, loadError: StudioEntryLoadError): StudioProjectEntry {
  const exportName: string | null = declaration.type === "module" ? declaration.export : null;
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
  const id: string = body.workflow?.id ?? "";
  return STUDIO_ENTRY_ID_PATTERN.test(id) ? id : "workflow";
}

/** Every tool an export holds: one tool, or an array of them (`scaffoldTools`). First of a name wins (init-project.ts). */
function collectTools(value: unknown, into: ToolDefinition[]): void {
  for (const item of Array.isArray(value) ? value : [value]) {
    if (!isRecord(item) || typeof item.name !== "string" || typeof item.execute !== "function") continue;
    if (!into.some((tool: ToolDefinition): boolean => tool.name === item.name)) into.push(item as unknown as ToolDefinition);
  }
}

/** Every skill manifest an export holds: one, or an array of them (`scaffoldSkills`). First of a name wins. */
function collectSkills(value: unknown, into: SkillManifest[]): void {
  for (const item of Array.isArray(value) ? value : [value]) {
    if (!isRecord(item) || typeof item.name !== "string" || typeof item.instructions !== "string") continue;
    if (!into.some((skill: SkillManifest): boolean => skill.name === item.name)) into.push(item as unknown as SkillManifest);
  }
}

function skillRegistryOf(skills: readonly SkillManifest[]): SkillRegistry {
  const registry: SkillRegistry = new SkillRegistry();
  for (const skill of skills) registry.register(skill);
  return registry;
}

// Preserve the existing independently testable factory export; it carries no loader/bootstrap authority.
export { modelProviders } from "../project/model-providers.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Hoisted: a JSON entry's parse error is reported by the parser's kind of error and position only, never the file's text.
import { jsonParseReason } from "../project/parse-error.js";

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
