import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import {
  parseAutoModelArgument,
  type AutoModelPerformance,
} from "./auto-model-selector.js";
import {
  chatRequestedModel,
  formatChatModelLabel,
  requestedModelName,
  type ChatRequestedModel
} from "./session-model-label.js";
import { resolveVertexCredentialsPath } from "@omega/core";
import { loadGatewayAuth } from "../gateway-auth-store.js";
import { loadCustomProviders } from "./custom-providers/load.js";
import {
  chatProviderCatalog,
  type ChatProviderCatalogEntry,
  type ChatProviderCredentialMode
} from "./provider-catalog.js";
import type { ChatCommandIo } from "./types.js";
import { checkLoadedModelPolicy, loadManagedSettings } from "./managed-settings.js";
import { canonicalizeModelAlias } from "../connect/model-aliases.js";
import { vendorForBackend } from "../connect/vendor-metadata.js";
import { truncateText, writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const MODEL_PROTOCOL = "omega-chat-model/v0";

export type ChatModelReceiptStatus = "current" | "switched" | "not-switchable" | "failed";

export interface ChatModelReceipt {
  readonly protocol: typeof MODEL_PROTOCOL;
  readonly generatedAt: string;
  readonly status: ChatModelReceiptStatus;
  readonly autoMode?: boolean;
  /** Recent closed-loop results, grouped by model; present when auto mode is wired to a live tracker. */
  readonly autoPerformance?: readonly AutoModelPerformance[];
  readonly picker: {
    readonly title: "Model picker";
    readonly currentLabel: string;
    readonly switchable: boolean;
    readonly switchHint: string;
    readonly authHint: string;
  };
  readonly current: {
    /** The id the session runs (`claude-fable-5-1`). */
    readonly model: string;
    /** The name typed for it when that name is another one (`fable` for `--model fable` or `/model fable`); else absent. */
    readonly requestedModel?: string;
    readonly provider: string;
    /** The raw runtime provider id (additive; may equal the model string for custom providers). */
    readonly providerId: string;
    readonly backend: string;
    readonly switchable: boolean;
    readonly contextWindow?: number;
    readonly contextWindowSource?: string;
  };
  readonly requested?: {
    readonly model: string;
  };
  readonly result?: {
    readonly model: string;
    readonly provider: string;
    /** The raw runtime provider id (additive; may equal the model string for custom providers). */
    readonly providerId: string;
  };
  readonly reason?: string;
  readonly safety: {
    readonly modelTurn: false;
    readonly networkCall: false;
    readonly mutatesCredentials: false;
    readonly printsSecrets: false;
    readonly restartRequired: false;
    readonly switchesProvider: boolean;
  };
  readonly commands: {
    readonly current: string;
    readonly list: string;
    readonly switch: string;
    readonly auth: string;
  };
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly catalog?: readonly ChatModelCatalogRow[];
  readonly next: readonly string[];
}

export interface ChatModelCatalogEntry {
  readonly backend: string;
  readonly label: string;
  readonly defaultModel: string;
  readonly modelEnv?: string;
  readonly apiKeyEnv?: string;
  readonly kind: string;
  readonly aliases: readonly string[];
  readonly credential?: ChatProviderCredentialMode;
  readonly keyless?: boolean;
}

export interface ChatModelCatalogRow extends ChatModelCatalogEntry {
  readonly current: boolean;
  readonly marker: "*" | " ";
  readonly credentialStatus: "not-required" | "gateway" | "requires-login";
  readonly availability: "current" | "ready" | "needs-auth";
  readonly action: string;
  readonly loginCommand: string;
  readonly startCommand: string;
  readonly switchCommand: string;
}

export type ChatModelSwitchResult =
  | { readonly ok: true; readonly model: string; readonly providerId: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Where a session keeps the name typed for its model and the id it resolved to. A `/model <name>`
 * switch sets it; `/model` and `/status` read it to show `claude-fable-5-1 (from fable)`.
 */
export interface ChatRequestedModelSlot {
  readonly get: () => ChatRequestedModel | undefined;
  readonly set: (next: ChatRequestedModel | undefined) => void;
}

export interface ModelSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getModel: () => string;
  /** The name typed for the session's model; absent on a surface that does not keep one (the id alone is shown). */
  readonly requestedModel?: ChatRequestedModelSlot;
  readonly getProviderId: () => string;
  readonly getBackend: () => string;
  readonly isSwitchable: () => boolean;
  readonly switchModel: (target: string) => Promise<ChatModelSwitchResult>;
  readonly getContextWindow?: () => { readonly tokens: number; readonly source: string };
  readonly autoModel?: {
    readonly get: () => boolean;
    readonly set: (enabled: boolean) => void;
    readonly getPerformance?: () => readonly AutoModelPerformance[];
  };
  readonly catalog?: readonly ChatModelCatalogEntry[];
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export function createModelSlashCommands<Ctx>(
  input: ModelSlashCommandInput
): { readonly model: ChatSlashCommand<Ctx>; readonly models: ChatSlashCommand<Ctx> } {
  return {
    model: {
      name: "/model",
      aliases: ["/backend"],
      summary: "show or switch the model mid-session - /model <name> (also /backend)",
      acceptsArgs: true,
      source: "builtin",
      run: async (line) => { if (await writeModelListRefresh(input, line)) return; // `/model refresh` (and `/backend refresh`)
        const parsed = parseModelArgs(line, input.json);
        if (!parsed.ok) {
          writeOut(input.io, formatModelArgumentError(parsed.token, parsed.args, parsed.json, {
            description: "accepts at most one model name and optional --json.",
            tryCommand: `${parsed.token} <name> --json`
          }));
          return;
        }
        const token = slashToken(line) || "/model";
        if (parsed.target === undefined) {
          // `/backend` is the catalog/picker form: show current backend plus every known provider.
          const includeCatalog = token === "/backend";
          writeOut(input.io, formatModelReceipt(
            buildModelReceipt(input, "current", { includeCatalog }),
            input.json || parsed.json,
            includeCatalog ? "models" : "model"
          ));
          return;
        }
        const autoAction = parseAutoModelArgument(parsed.target);
        if (autoAction !== undefined) {
          if (input.autoModel === undefined) {
            writeOut(input.io, formatModelReceipt(buildModelReceipt(input, "not-switchable", {
              requestedModel: parsed.target,
              reason: "Auto model mode is not available on this surface."
            }), input.json || parsed.json, "model"));
            return;
          }
          if (autoAction.action === "on") {
            input.autoModel.set(true);
            writeOut(input.io, formatModelReceipt(buildModelReceipt(input, "switched", {
              requestedModel: parsed.target,
              reason: "Auto model mode enabled (opt-in, zero side effects; each turn prints its pick and reason)."
            }), input.json || parsed.json, "model"));
            return;
          }
          if (autoAction.action === "off") {
            input.autoModel.set(false);
            writeOut(input.io, formatModelReceipt(buildModelReceipt(input, "switched", {
              requestedModel: parsed.target,
              reason: `Auto model mode disabled; staying on ${input.getModel()}.`
            }), input.json || parsed.json, "model"));
            return;
          }
          writeOut(input.io, formatModelReceipt(buildModelReceipt(input, "current", {
            reason: input.autoModel.get()
              ? `Auto model mode is ON (current: ${input.getModel()}).`
              : `Auto model mode is OFF (current: ${input.getModel()}).`
          }), input.json || parsed.json, "model"));
          return;
        }
        if (!input.isSwitchable()) {
          writeOut(input.io, formatModelReceipt(buildModelReceipt(input, "not-switchable", {
            requestedModel: parsed.target,
            reason: "This chat process was not started with a Connect backend."
          }), input.json || parsed.json, "model"));
          return;
        }
        const managed = loadManagedSettings(input.io.env ?? process.env);
        const canonicalTarget = canonicalManagedModelTarget(parsed.target, input.getBackend());
        const managedModelCheck = checkLoadedModelPolicy(managed, canonicalTarget.model, canonicalTarget.provider);
        if (!managedModelCheck.allowed) {
          writeOut(input.io, formatModelReceipt(buildModelReceipt(input, "failed", {
            requestedModel: parsed.target,
            reason: managedModelCheck.reason
          }), input.json || parsed.json, "model"));
          return;
        }
        const switched = await input.switchModel(parsed.target);
        if (switched.ok) {
          input.autoModel?.set(false);
          // `/model fable` switches to claude-fable-5-1: the name typed stays beside that id, as at launch.
          input.requestedModel?.set(chatRequestedModel(parsed.target, switched.model));
        }
        writeOut(input.io, formatModelReceipt(buildModelReceipt(input, switched.ok ? "switched" : "failed", {
          requestedModel: parsed.target,
          ...(switched.ok
            ? { result: { model: switched.model, providerId: switched.providerId } }
            : { reason: switched.reason })
        }), input.json || parsed.json, "model"));
      }
    },
    models: {
      name: "/models",
      summary: "show model/provider and how to switch",
      acceptsArgs: true,
      source: "builtin",
      run: async (line) => { if (await writeModelListRefresh(input, line)) return; // `/models refresh`
        const parsed = parseModelsArgs(line, input.json);
        if (!parsed.ok) {
          writeOut(input.io, formatModelArgumentError(parsed.token, parsed.args, parsed.json));
          return;
        }
        writeOut(input.io, formatModelReceipt(buildModelReceipt(input, "current", { includeCatalog: true }), input.json || parsed.json, "models"));
      }
    }
  };
}

export function defaultChatModelCatalog(env?: NodeJS.ProcessEnv): readonly ChatModelCatalogEntry[] {
  const builtin = chatProviderCatalog().map(modelCatalogEntryFromProvider);
  const seen = new Set(builtin.map((e) => e.backend.toLowerCase()));
  const custom: ChatModelCatalogEntry[] = [];
  for (const def of loadCustomProviders(env ?? process.env)) {
    if (seen.has(def.id.toLowerCase())) continue;
    seen.add(def.id.toLowerCase());
    custom.push({
      backend: def.id,
      label: def.label,
      defaultModel: def.defaultModel,
      kind: "custom",
      aliases: [],
      credential: "omega-connect",
      apiKeyEnv: def.apiKeyEnv
    });
  }
  return [...builtin, ...custom];
}

function buildModelReceipt(
  input: ModelSlashCommandInput,
  status: ChatModelReceiptStatus,
  extra: {
    readonly requestedModel?: string;
    readonly result?: { readonly model: string; readonly providerId: string };
    readonly reason?: string;
    readonly includeCatalog?: boolean;
  } = {}
): ChatModelReceipt {
  const switchable = input.isSwitchable();
  const backend = input.getBackend();
  const effectiveEnv = input.io.env ?? process.env;
  const catalog = extra.includeCatalog === true
    ? modelCatalogRows(input.catalog ?? defaultChatModelCatalog(effectiveEnv), backend, effectiveEnv)
    : undefined;
  const workflow = modelWorkflowCockpit(input);
  const requestedModel = requestedModelName(input.getModel(), input.requestedModel?.get());
  const currentLabel = formatChatModelLabel(input.getModel(), requestedModel);
  return {
    protocol: MODEL_PROTOCOL,
    generatedAt: new Date().toISOString(),
    status,
    ...(input.autoModel !== undefined ? { autoMode: input.autoModel.get() } : {}),
    ...(input.autoModel?.getPerformance !== undefined
      ? { autoPerformance: input.autoModel.getPerformance() }
      : {}),
    picker: {
      title: "Model picker",
      currentLabel: `${currentLabel} via ${backend}`,
      switchable,
      switchHint: switchable ? "/model <name>" : "restart with omega chat --backend <provider>",
      authHint: "/login --json shows credential setup without printing secrets"
    },
    current: {
      model: input.getModel(),
      ...(requestedModel !== undefined ? { requestedModel } : {}),
      // QA #15: custom providers register under their model string, so `provider` used to just
      // repeat the model; show the distinct backend id instead (raw id kept in `providerId`).
      provider: displayProvider(input.getProviderId(), input.getModel(), backend),
      providerId: input.getProviderId(),
      backend,
      switchable,
      ...(input.getContextWindow !== undefined ? {
        contextWindow: input.getContextWindow().tokens,
        contextWindowSource: input.getContextWindow().source
      } : {})
    },
    ...(extra.requestedModel !== undefined ? { requested: { model: truncateText(extra.requestedModel, 180) } } : {}),
    ...(extra.result !== undefined
      ? {
          result: {
            model: extra.result.model,
            provider: displayProvider(extra.result.providerId, extra.result.model, backend),
            providerId: extra.result.providerId
          }
        }
      : {}),
    ...(extra.reason !== undefined ? { reason: extra.reason } : {}),
    safety: {
      modelTurn: false,
      networkCall: false,
      mutatesCredentials: false,
      printsSecrets: false,
      restartRequired: false,
      switchesProvider: status === "switched"
    },
    commands: {
      current: "/model --json",
      list: "/models --json",
      switch: switchable ? "/model <name>" : "start chat with --backend anthropic|openai",
      auth: "/login --json"
    },
    ...(workflow !== undefined ? { workflow } : {}),
    ...(catalog !== undefined ? { catalog } : {}),
    next: status === "switched"
      ? ["/status", "/models --json", "/health --json"]
      : switchable
        ? ["/model <name>", "/models --json", "/health --json"]
        : ["/login --json", "omega chat --backend anthropic", "omega chat --backend openai"]
  };
}

/**
 * The provider shown on `/model` receipts. Custom providers register their runtime provider id AS
 * the model string, which made the receipt's "provider" line a duplicate of "current" (QA #15);
 * when they collide, the backend id is the meaningful provider identity.
 */
function displayProvider(providerId: string, model: string, backend: string): string {
  return providerId === model && backend.length > 0 ? backend : providerId;
}

function modelCatalogRows(
  catalog: readonly ChatModelCatalogEntry[],
  currentBackend: string,
  env: NodeJS.ProcessEnv = process.env
): readonly ChatModelCatalogRow[] {
  const gatewayConfigured =
    Boolean(env["AGENTCC_API_KEY"]?.trim()) ||
    Boolean(env["OMEGA_GATEWAY_API_KEY"]?.trim()) ||
    Boolean(env["OMEGA_MODEL_BASE_URL"]?.trim()) ||
    loadGatewayAuth(env) !== undefined;
  const vertexConfigured = resolveVertexCredentialsPath(env) !== undefined;
  return catalog.map((entry) => {
    const current = entry.backend === currentBackend || entry.aliases.includes(currentBackend);
    const credentialStatus = entry.keyless === true ? "not-required" : credentialStatusForCatalogEntry(entry);
    const isLocal = entry.kind === "local" || entry.keyless === true || credentialStatus === "not-required";
    const isVertex =
      entry.backend === "vertex" ||
      entry.backend === "vertex-maas" ||
      entry.kind === "vertex" ||
      entry.credential === "service-account";
    const isLocalCli = entry.credential === "local-cli";
    const isCustom = entry.kind === "custom";
    const customConfigured = isCustom && (entry.apiKeyEnv ? Boolean(env[entry.apiKeyEnv]?.trim()) : true);
    const loginCommand = isLocal
      ? (entry.keyless === true ? "not required (start the local server)" : "not required")
      : credentialStatus === "gateway"
        ? "omega login --provider future-agi (or set AGENTCC_API_KEY)"
        : isLocalCli
          ? "omega login --reuse (uses local claude CLI)"
          : isVertex
            ? "set OMEGA_VERTEX_CREDS or GOOGLE_APPLICATION_CREDENTIALS to a service-account JSON key file"
            : isCustom
              ? (entry.apiKeyEnv ? `set ${entry.apiKeyEnv}` : "configure in ~/.omega/providers.json")
              : `/login ${entry.backend}`;
    const startCommand = `omega chat --backend ${entry.backend}`;
    const availability: ChatModelCatalogRow["availability"] = current
      ? "current"
      : isLocal
        ? "ready"
        : credentialStatus === "gateway"
          ? (gatewayConfigured ? "ready" : "needs-auth")
          : isVertex
            ? (vertexConfigured ? "ready" : "needs-auth")
            : isCustom
              ? (customConfigured ? "ready" : "needs-auth")
              : "needs-auth";
    return {
      ...entry,
      current,
      marker: current ? "*" : " ",
      credentialStatus,
      availability,
      action: current ? "/model <name>" : availability === "needs-auth" ? loginCommand : startCommand,
      loginCommand,
      startCommand,
      switchCommand: `${startCommand} --model <model>`
    };
  });
}

function credentialStatusForCatalogEntry(entry: ChatModelCatalogEntry): ChatModelCatalogRow["credentialStatus"] {
  if (entry.credential === "none") {
    return "not-required";
  }
  if (entry.credential === "gateway") {
    return "gateway";
  }
  return "requires-login";
}

function modelCatalogEntryFromProvider(entry: ChatProviderCatalogEntry): ChatModelCatalogEntry {
  return {
    backend: entry.backend,
    label: entry.label,
    defaultModel: entry.defaultModel,
    kind: entry.kind,
    aliases: entry.aliases,
    credential: entry.credential,
    ...(entry.modelEnv !== undefined ? { modelEnv: entry.modelEnv } : {}),
    ...(entry.apiKeyEnv !== undefined ? { apiKeyEnv: entry.apiKeyEnv } : {}),
    ...(entry.keyless === true ? { keyless: true } : {})
  };
}

function autoPerformanceLines(performance: readonly AutoModelPerformance[] | undefined): readonly string[] {
  if (performance === undefined || performance.length === 0) return [];
  return [
    "    auto outcomes:",
    ...performance.map((row) =>
      `      ${row.model} (${row.vendor}) · ${row.turns} turns · success ${row.successRate}% · failed-verify ${row.failedVerifyRate}% · retry ${row.retryRate}%`,
    ),
  ];
}

function formatModelReceipt(receipt: ChatModelReceipt, json: boolean, label: "model" | "models"): string {
  if (json) {
    return `${JSON.stringify({ model: receipt })}\n`;
  }
	  if (label === "models") {
	    const catalogLines = receipt.catalog !== undefined && receipt.catalog.length > 0
	      ? [
	          "    providers:",
          ...receipt.catalog.map((entry) => {
            const aliases = entry.aliases.length > 0 ? ` aliases=${entry.aliases.join(",")}` : "";
            const auth = entry.credentialStatus === "requires-login" ? `auth: ${entry.loginCommand}` : `auth: ${entry.credentialStatus}`;
            const action = entry.current ? `switch: ${entry.switchCommand}` : `use: ${entry.action}`;
            return `    ${entry.marker} ${entry.backend.padEnd(12)} ${entry.defaultModel.padEnd(24)} ${entry.label} | ${auth} | ${action}${aliases}`;
          })
        ]
      : [];
	    return [
	      "",
	      "  models:",
	      "  model picker:",
	      `    current   : ${receipt.picker.currentLabel}`,
      `    provider  : ${receipt.current.provider}`,
      `    switch    : ${receipt.picker.switchHint}`,
      `    auth      : ${receipt.picker.authHint}`,
      ...(receipt.workflow !== undefined ? [`    workflow  : ${formatWorkflowCockpitSummary(receipt.workflow)}`] : []),
      ...autoPerformanceLines(receipt.autoPerformance),
      `    safety    : no model turn | no network call | no credential mutation | no secret output`,
      ...catalogLines,
      ""
    ].join("\n");
  }
  return [
    "",
    "  model:",
    `    status    : ${receipt.status}`,
    `    current   : ${formatChatModelLabel(receipt.current.model, receipt.current.requestedModel)}`,
    `    provider  : ${receipt.current.provider}`,
    `    backend   : ${receipt.current.backend}`,
    ...(receipt.current.contextWindow !== undefined ? [`    context  : ${receipt.current.contextWindow} tokens (${receipt.current.contextWindowSource})`] : []),
    ...(receipt.autoMode !== undefined ? [`    auto      : ${receipt.autoMode ? "on" : "off"}`] : []),
    ...(receipt.requested !== undefined ? [`    requested : ${receipt.requested.model}`] : []),
    ...(receipt.result !== undefined ? [`    switched  : ${receipt.result.model} / ${receipt.result.provider}`] : []),
    ...(receipt.reason !== undefined ? [`    reason    : ${receipt.reason}`] : []),
    ...autoPerformanceLines(receipt.autoPerformance),
    `    switch    : ${receipt.picker.switchHint}`,
    `    auth      : ${receipt.picker.authHint}`,
    ...(receipt.workflow !== undefined ? [`    workflow  : ${formatWorkflowCockpitSummary(receipt.workflow)}`] : []),
    `    safety    : no model turn | no network call | no credential mutation | no secret output`,
    `    next      : ${receipt.next.join(" | ")}`,
    ""
  ].join("\n");
}

function modelWorkflowCockpit(input: ModelSlashCommandInput): ChatWorkflowCockpitSummary | undefined {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? buildWorkflowCockpitSummary(receipt) : undefined;
}

function canonicalManagedModelTarget(target: string, backend: string): { readonly model: string; readonly provider?: string } {
  const vendor = vendorForBackend(backend);
  if (vendor === undefined) return backend === "echo" ? { model: target } : { model: target, provider: backend };
  const separator = target.search(/[/:]/u);
  if (separator > 0 && separator < target.length - 1) {
    const prefix = target.slice(0, separator);
    const qualifiedVendor = vendorForBackend(prefix);
    // A slash in a provider's model id is not a provider qualifier unless it names this
    // line-mode route. Preserve ids such as openrouter/anthropic/claude for that case.
    if (qualifiedVendor === vendor) {
      return {
        model: canonicalizeModelAlias(vendor, target.slice(separator + 1)),
        provider: vendor,
      };
    }
  }
  return { model: canonicalizeModelAlias(vendor, target), provider: vendor };
}

function parseModelArgs(line: string, globalJson: boolean): { readonly ok: true; readonly target: string | undefined; readonly json: boolean } | { readonly ok: false; readonly token: string; readonly args: string; readonly json: boolean } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const targets = args.filter((arg) => arg !== "--json");
  const joinedTarget = targets.join(" ");
  if (targets.length > 1 && parseAutoModelArgument(joinedTarget) === undefined) {
    return {
      ok: false,
      token: slashToken(line) || "/model",
      args: args.join(" "),
      json
    };
  }
  return {
    ok: true,
    target: targets.length > 1 ? joinedTarget : targets[0],
    json
  };
}

function parseModelsArgs(line: string, globalJson: boolean): { readonly ok: true; readonly json: boolean } | { readonly ok: false; readonly token: string; readonly args: string; readonly json: boolean } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const extras = args.filter((arg) => arg !== "--json");
  if (extras.length === 0) {
    return { ok: true, json };
  }
  return {
    ok: false,
    token: slashToken(line) || "/models",
    args: args.join(" "),
    json
  };
}

function formatModelArgumentError(
  token: string,
  args: string,
  json: boolean,
  options: {
    readonly description: string;
    readonly tryCommand: string;
  } = {
    description: "accepts only --json.",
    tryCommand: `${token} --json`
  }
): string {
  const helpToken = token.slice(1);
  if (json) {
    return `${JSON.stringify({
      commandError: {
        protocol: "omega-chat-command-error/v0",
        input: args.length > 0 ? `${token} ${args}` : token,
        token,
        reason: "invalid-arguments",
        ...(args.length > 0 ? { args } : {}),
        next: {
          help: `/help ${helpToken}`,
          commandsJson: `/commands ${helpToken} --json`
        }
      }
    })}\n`;
  }
  return [
    "",
    `  Command not run: ${token} ${options.description}`,
    args.length > 0 ? `  Extra arguments: ${args}` : "  Extra arguments: none",
    `  Try: ${options.tryCommand}`,
    `  Search: /help ${helpToken}`,
    ""
  ].join("\n");
}

/**
 * `/model refresh`, `/models refresh` (and `/backend refresh`): refresh the model list now
 * (connect/model-list-refresh.ts) and print "model list updated: +N new (…)", or the result as JSON with
 * `--json`. True when the line asked for a refresh. The model receipt is not reused for this: a refresh makes
 * network requests, and the receipt's `safety.networkCall: false` says the model commands make none.
 */
async function writeModelListRefresh(input: ModelSlashCommandInput, line: string): Promise<boolean> {
  const args = line.trim().split(/\s+/).slice(1);
  const words = args.filter((arg) => arg !== "--json");
  if (words.length !== 1 || words[0]!.toLowerCase() !== "refresh") {
    return false;
  }
  const { formatModelListRefresh, refreshModelList } = await import("../connect/model-list-refresh.js");
  const result = await refreshModelList({ trigger: "manual", ...(input.io.env !== undefined ? { env: input.io.env } : {}) });
  writeOut(input.io, input.json || args.includes("--json") ? `${JSON.stringify(result, null, 2)}\n` : `${formatModelListRefresh(result)}\n`);
  return true;
}
