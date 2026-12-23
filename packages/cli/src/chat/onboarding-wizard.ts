import { readFileSync } from "node:fs";
import { resolveVertexCredentialsPath } from "@omega/core";
import { CONNECT_VENDORS, VENDOR_PROFILES, defaultModelForVendor, vendorEnvApiKey } from "../connect/backend.js";
import { connectStorePath, isUnusedClaudeToken } from "../connect/store.js";
import type { ConnectVendor } from "../connect/store.js";
import { resolveVertexServiceAccount } from "../connect/vertex-service-account.js";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import { connectorExampleLabels, joinExampleLabels } from "./connector-examples.js";
import { gettingStartedChecklist } from "./getting-started-checklist.js";
import { CLAUDE_CODE_BACKEND, CLAUDE_CODE_DEFAULT_MODEL, claudeCodeBinaryPresent } from "./claude-code-backend.js";
import { customProviderOptions } from "./custom-providers/custom-options.js";
import { loadCustomProviders } from "./custom-providers/with-overlay.js";
import { chatProviderCatalogEntryForBackend } from "./provider-catalog.js";
import {
  persistOnboardingProviderChoice,
  type OnboardingProviderChoiceOutcome
} from "./onboarding-persistence.js";
import {
  onboardingStepLabels,
  ONBOARDING_TEXT_STEP_IDS,
  type OnboardingConceptId
} from "./onboarding-steps.js";
import { workspaceHasGit } from "./first-task-guide.js";
import { groupModelVendors, modelRecommendationRank, recommendedModelVendor } from "./onboarding-model-picker.js";
import { chatOutputColumns } from "./terminal-io.js";
import { chatStyle, resolveChatColor, sectionRule, type ChatStyle } from "./theme.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

/**
 * `/onboarding` — a premium, interactive first-run wizard. The stock `/onboarding` stays a posture alias
 * of `/setup` that printed command chains. This is the real thing: it DETECTS which model providers are
 * configured (env API keys + Omega Connect credentials), lets you pick one, and PERSISTS that choice to
 * the project chat config so the next session actually runs on it (execute-not-inspect — not a receipt).
 *
 * Connectors, honestly: Omega's connector surface is its **model providers** (see CONNECT_VENDORS) and
 * **MCP** servers — both shown here. The messaging apps the connector catalog has recipes for are
 * reachable as MCP tool bridges (read & send text); the copy names them from the generated catalog
 * (connector-examples.ts), so it never promises an app whose recipe was withdrawn. Native hosted chat
 * is `omega gateway`. We never fake a native "connected" state. Stateless/stepwise
 * (`/getstarted [step]`) like `/tour`, styled via the theme.
 */

export const CHAT_ONBOARDING_PROTOCOL = "omega-chat-onboarding/v0";

/**
 * The HOUSE model's backend id — `gemini-3.5-flash` on Google Vertex AI, authenticated with a Google
 * SERVICE ACCOUNT rather than an API key.
 *
 * It is deliberately not a `ConnectVendor` (`providers/registry-vendor-parity.test.ts` asserts
 * `CONNECT_VENDORS` must not contain it; `chat/vertex-backend.ts` explains why), and this wizard used
 * to build its whole world from `CONNECT_VENDORS`. Measured consequence, on a live first run: the model
 * picker listed 18 providers and none of them was the house model, and `/getstarted use vertex`
 * answered `unknown provider 'vertex'`. The house model was the one model a new user could not pick.
 *
 * `chat/provider-catalog.ts` is the single source for its id/label/default model/credential env var —
 * read from there so this table and the backend catalog cannot drift.
 */
export const HOUSE_PROVIDER_BACKEND = "vertex";

export type ProviderVendorId = ConnectVendor | typeof HOUSE_PROVIDER_BACKEND | typeof CLAUDE_CODE_BACKEND;

export interface ProviderStatus {
  readonly vendor: ProviderVendorId;
  readonly label: string;
  readonly defaultModel: string;
  readonly apiKeyEnv: string;
  readonly configured: boolean;
  /** "local" = a keyless local server (Ollama/LM Studio): no credential needed, needs the server running. */
  readonly via: "connect" | "env" | "local" | "none";
  /** The stored Connect credential's auth mode when `via === "connect"` (drives the Codex vs api-key default). */
  readonly authMode?: "oauth" | "apiKey";
  /**
   * How this provider is authenticated, when that is NOT "paste an API key". `service-account` means a
   * Google service-account JSON key file — so the copy must never say "paste a key" or "/login", both
   * of which are dead ends for it.
   */
  readonly credential?: "service-account";
}

/**
 * The house provider's live status. Zero file I/O when no credential env var is set — this runs on
 * every model-option refresh in the TUI (`detectAllProviderOptions`), not just at startup.
 *
 * `configured` means "a service-account key resolves", the same bar every env-key vendor is held to (an
 * API key's validity is not verified at detect time either). It deliberately does NOT mean "Vertex is
 * enabled on that project" — that is only knowable by calling Vertex.
 */
export function houseProviderStatus(env: NodeJS.ProcessEnv = process.env): ProviderStatus {
  const entry = chatProviderCatalogEntryForBackend(HOUSE_PROVIDER_BACKEND);
  const credentialEnv = entry?.apiKeyEnv ?? "GOOGLE_APPLICATION_CREDENTIALS";
  const raw = resolveVertexCredentialsPath(env);
  const configured = raw !== undefined && raw.length > 0 && resolveVertexServiceAccount(raw).ok;
  return {
    vendor: HOUSE_PROVIDER_BACKEND,
    label: entry?.label ?? "Google Vertex AI (house model, service account)",
    defaultModel: entry?.defaultModel ?? "gemini-3.5-flash",
    apiKeyEnv: credentialEnv,
    configured,
    via: configured ? "env" : "none",
    credential: "service-account"
  };
}

/**
 * The auth mode of each vendor's stored Connect credential (openai `oauth` = the Codex/ChatGPT-account
 * backend, which needs a different default model than an api key). Injectable read for tests; fail-soft.
 */
export function connectConfiguredVendorAuthModes(
  env: NodeJS.ProcessEnv = process.env,
  read: (path: string) => string = (p) => readFileSync(p, "utf8")
): ReadonlyMap<ConnectVendor, "oauth" | "apiKey"> {
  try {
    const parsed = JSON.parse(read(connectStorePath(env))) as {
      credentials?: Record<string, { authMode?: string }>;
    };
    const out = new Map<ConnectVendor, "oauth" | "apiKey">();
    for (const [vendor, cred] of Object.entries(parsed.credentials ?? {})) {
      if ((cred?.authMode === "oauth" || cred?.authMode === "apiKey") &&
        !isUnusedClaudeToken(vendor, cred.authMode)) {
        out.set(vendor as ConnectVendor, cred.authMode);
      }
    }
    return out;
  } catch {
    return new Map();
  }
}

/** Vendors that have a stored Omega Connect credential. Injectable read for tests; fail-soft to none. */
export function connectConfiguredVendors(
  env: NodeJS.ProcessEnv = process.env,
  read: (path: string) => string = (p) => readFileSync(p, "utf8")
): ReadonlySet<ConnectVendor> {
  try {
    const parsed = JSON.parse(read(connectStorePath(env))) as {
      credentials?: Record<string, { authMode?: string }>;
    };
    const usable: ConnectVendor[] = [];
    for (const [vendor, cred] of Object.entries(parsed.credentials ?? {})) {
      if (!isUnusedClaudeToken(vendor, cred?.authMode)) {
        usable.push(vendor as ConnectVendor);
      }
    }
    return new Set(usable);
  } catch {
    return new Set();
  }
}

/**
 * Detect every provider's configured state from env API keys + Connect credentials.
 *
 * The HOUSE model leads the list — this array is what the TUI's `/model` picker and the first-run
 * wizard's model step render (via `detectAllProviderOptions`), and both are flat numbered lists, so
 * position 1 is the only way to say "start here". Pure + testable.
 */
export function detectProviders(
  env: NodeJS.ProcessEnv = process.env,
  connectVendors: ReadonlySet<ConnectVendor> = connectConfiguredVendors(env),
  connectAuthModes: ReadonlyMap<ConnectVendor, "oauth" | "apiKey"> = connectConfiguredVendorAuthModes(env)
): readonly ProviderStatus[] {
  return [houseProviderStatus(env), ...connectProviderStatuses(env, connectVendors, connectAuthModes)];
}

/** A row of the text wizard: a built-in provider, or one the user added (whose id is any string). */
type WizardProvider = Omit<ProviderStatus, "vendor"> & { readonly vendor: string };

/** Every provider the text wizard lists: the built-in ones, then the ones the user added. */
function wizardProviders(env: NodeJS.ProcessEnv): readonly WizardProvider[] {
  const builtIn = detectProviders(env);
  const taken = new Set(builtIn.map((provider) => provider.vendor.toLowerCase()));
  const keyEnv = new Map(loadCustomProviders(env).map((provider) => [provider.id, provider.apiKeyEnv]));
  const added = customProviderOptions(env)
    .filter((option) => !taken.has(option.vendor.toLowerCase()))
    .map(({ vendor, label, defaultModel, configured, via = "none" }) => ({ vendor, label, defaultModel, configured, via, apiKeyEnv: keyEnv.get(vendor) ?? "" }));
  return [...builtIn, ...added];
}

/** The `CONNECT_VENDORS` half of {@link detectProviders} — every vendor with an API key or a login. */
function connectProviderStatuses(
  env: NodeJS.ProcessEnv,
  connectVendors: ReadonlySet<ConnectVendor>,
  connectAuthModes: ReadonlyMap<ConnectVendor, "oauth" | "apiKey">
): readonly ProviderStatus[] {
  return CONNECT_VENDORS.map((vendor) => {
    const profile = VENDOR_PROFILES[vendor];
    const hasEnv = vendorEnvApiKey(vendor, env) !== undefined;
    // Legacy quarantined Claude tokens are already filtered by connectConfiguredVendors / AuthModes.
    const hasConnect = connectVendors.has(vendor);
    // A keyless local server (Ollama/LM Studio) needs no credential to SELECT — but this read cannot know
    // it is actually running, so it is NOT counted as a ready provider here (that would falsely tell a
    // first-run user "you're set"). It surfaces as a distinct `via: "local"` state with its own "needs the
    // server running" hint. The TUI asks the server (connect/local-server-probe.ts): its model options count
    // a server that answered as configured, and its `/model` switch binds one with no key (TUI-B06).
    const keyless = profile.keyless === true && !hasEnv && !hasConnect;
    // A stored Connect credential's auth mode wins for the default (Codex vs api key); an env-only key
    // is always api-key style. Absent ⇒ undefined (the profile default applies).
    const authMode = hasConnect ? connectAuthModes.get(vendor) : hasEnv ? "apiKey" : undefined;
    return {
      vendor,
      label: profile.label,
      // Auth-aware default: openai+oauth (Codex) advertises gpt-5.6-terra, not the api-key gpt-4o — so the
      // picker passes a model the ChatGPT-account backend actually accepts.
      defaultModel: defaultModelForVendor(vendor, authMode),
      apiKeyEnv: profile.apiKeyEnv,
      configured: hasEnv || hasConnect,
      via: hasConnect ? "connect" : hasEnv ? "env" : keyless ? "local" : "none",
      ...(authMode !== undefined ? { authMode } : {})
    };
  });
}

/** The parts of a model option the setup recap reads (a TUI model option). */
export interface SetupRecapOption {
  readonly vendor: string;
  readonly label: string;
  readonly configured: boolean;
  readonly via?: "env" | "connect" | "local" | "none";
}

/** What the session runs now: `keylessFallback` is the "no model" echo fallback (nothing bound). */
export interface SetupRecapStatus {
  readonly vendor?: string;
  readonly keylessFallback?: boolean;
}

/**
 * The model half of the line the TUI prints when setup is closed with Esc (audit FR-05). With a key in the
 * environment it used to say "OpenAI is ready." while nothing was bound, and the first reply then said no
 * model was connected. Now, when the session runs no model, a configured provider is named as found and not
 * in use, with the one command that uses it: "OpenAI key found (OPENAI_API_KEY), not in use — /model openai
 * to use it." A bound session still reads "<provider> is ready."
 */
export function setupRecapModelLine(options: readonly SetupRecapOption[], status: SetupRecapStatus): string {
  const configured = options.filter((option) => option.configured && option.vendor !== "echo");
  if (configured.length === 0) {
    return "no AI model connected yet — /login connects one (about a minute).";
  }
  if (status.keylessFallback !== true) {
    const bound = configured.find((option) => option.vendor === status.vendor) ?? configured[0]!;
    return `${bound.label} is ready.`;
  }
  // The same pick as the chooser's "quick setup — use <provider>" (native, then compatible, then local).
  const best = [...configured].sort((a, b) => modelRecommendationRank(a.vendor) - modelRecommendationRank(b.vendor))[0]!;
  const profile = (VENDOR_PROFILES as Record<string, (typeof VENDOR_PROFILES)[ConnectVendor] | undefined>)[best.vendor];
  const found = best.via === "local"
    ? `${best.label} is running`
    : best.via === "connect"
      ? `${best.label} credential found (saved in Omega)`
      : profile !== undefined
        ? `${best.label} key found (${profile.apiKeyEnv})`
        : `${best.label} key found`;
  return `${found}, not in use — /model ${best.vendor} to use it.`;
}

export interface OnboardingWizardInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly workspaceRoot: string;
  /** The model this chat's requests go to. A choice made here is for the next launch and does not change it. */
  readonly currentModel: string;
  readonly env?: NodeJS.ProcessEnv;
  /**
   * Injectable persist for tests; defaults to writing provider/model and — ONLY when the provider
   * actually has a credential — `setup.completedAt` (keyless choices stay pending, never "complete").
   */
  readonly persist?: (workspaceRoot: string, backend: string, model: string) => void | OnboardingProviderChoiceOutcome;
  /** Injectable clock for deterministic persistence tests. */
  readonly now?: () => Date;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

// The step sequence + labels come from the SINGLE canonical source (`onboarding-steps.ts`); a parity test
// pins the TUI wizard to the same list, so the two surfaces can no longer silently drift.
type Step = OnboardingConceptId;
const STEPS: readonly Step[] = ONBOARDING_TEXT_STEP_IDS;

function parseStep(token: string): Step {
  const idx = /^\d+$/.test(token) ? Number.parseInt(token, 10) - 1 : STEPS.indexOf(token as Step);
  return STEPS[Math.min(Math.max(idx, 0), STEPS.length - 1)] ?? "welcome";
}

/** The last step each session rendered — lets `/getstarted next` / `back` advance without retyping numbers. */
const lastStepByInput = new WeakMap<OnboardingWizardInput, Step>();

function stepRelativeTo(input: OnboardingWizardInput, direction: 1 | -1): Step {
  const current = lastStepByInput.get(input) ?? "welcome";
  const idx = Math.min(Math.max(STEPS.indexOf(current) + direction, 0), STEPS.length - 1);
  return STEPS[idx] ?? "welcome";
}

/** Wizards the user has talked past: their next message was for the model, so `next` or Enter is no longer for setup. */
const pausedWizards = new WeakSet<OnboardingWizardInput>();
/** The words a step takes on their own. Not `use …` (it starts sentences) or `exit`/`quit` (they end the chat). */
const BARE_WIZARD_WORD = /^(next|continue|back|prev|previous|skip|done)$/iu;

/**
 * The command a line typed in line mode means while a wizard step is on screen: a bare Enter or `next` advances,
 * `back` goes back and `skip` leaves. Undefined when the line is not for the wizard. A message for the model
 * pauses the wizard, so a later "continue" reaches the model; any `/getstarted` command resumes it.
 */
export function onboardingWizardLine(input: OnboardingWizardInput, line: string): string | undefined {
  const text = line.trim();
  if (onboardingWizardActiveStep(input) === undefined || pausedWizards.has(input)) return undefined;
  if (text.length === 0) return "/getstarted next";
  if (BARE_WIZARD_WORD.test(text)) return `/getstarted ${text.toLowerCase()}`;
  if (!text.startsWith("/")) pausedWizards.add(input);
  return undefined;
}

/** Whether a line-mode launch opens the wizard: `--onboarding` (also `--getstarted`), as in the full-screen chat. */
export function lineModeOpensWizard(args: readonly string[]): boolean {
  return args.includes("--onboarding") || args.includes("--getstarted");
}

/**
 * The step a /getstarted wizard is currently sitting on, or undefined when no wizard is mid-flight
 * (never started, skipped, or already on the final "done" step). {@link onboardingWizardLine} reads it.
 */
export function onboardingWizardActiveStep(input: OnboardingWizardInput): Step | undefined {
  const step = lastStepByInput.get(input);
  return step === undefined || step === "ready" ? undefined : step;
}

export async function runOnboarding(input: OnboardingWizardInput, line: string): Promise<void> {
  pausedWizards.delete(input);
  const env = input.env ?? process.env;
  const rest = line.replace(/^\/getstarted/, "").trim();
  const json = input.json || /(^|\s)--json(\s|$)/.test(rest);
  const body = rest.replace(/(^|\s)--json(\s|$)/, " ").trim();

  // Action: /getstarted use <vendor> [model] — apply + persist the choice. Words it cannot place are refused,
  // so nothing the user named is dropped without a word.
  const useMatch = /^use\s+(\S+)(?:\s+(\S+))?(?:\s+(\S.*))?$/i.exec(body);
  if (useMatch?.[3] !== undefined) {
    const usage = "/getstarted use <provider> [model]";
    const s = chatStyle(resolveChatColor(input.io));
    writeOut(input.io, json
      ? `${JSON.stringify({ onboarding: { protocol: CHAT_ONBOARDING_PROTOCOL, status: "usage", usage, unexpected: useMatch[3], modelTurn: false } })}\n`
      : `\n  ${s.danger(`nothing was saved: "${useMatch[3]}" is not part of the command`)} — ${usage}\n\n`);
    return;
  }
  if (useMatch) {
    await applyProvider(input, useMatch[1]!.toLowerCase(), useMatch[2], json);
    return;
  }
  if (/^(skip|done|exit|q|quit)$/i.test(body)) {
    // Leaving the wizard ends it: a later bare Enter must not silently resume stepping.
    lastStepByInput.delete(input);
    const workflow = onboardingWorkflow(input);
    if (json) {
      writeOut(input.io, `${JSON.stringify({
        onboarding: {
          protocol: CHAT_ONBOARDING_PROTOCOL,
          status: "exited",
          modelTurn: false,
          ...(workflow !== undefined ? { workflow } : {})
        }
      })}\n`);
    } else {
      const s = chatStyle(resolveChatColor(input.io));
      writeOut(input.io, [
        "",
        `  ${s.muted("setup skipped — /getstarted to resume, /help for everything.")}`,
        ""
      ].join("\n"));
    }
    return;
  }

  const providers = wizardProviders(env);
  const step = /^(next|continue)$/i.test(body)
    ? stepRelativeTo(input, 1)
    : /^(back|prev|previous)$/i.test(body)
      ? stepRelativeTo(input, -1)
      : parseStep(body);
  lastStepByInput.set(input, step);
  const workflow = onboardingWorkflow(input);
  if (json) {
    writeOut(input.io, `${JSON.stringify({
      onboarding: {
        protocol: CHAT_ONBOARDING_PROTOCOL,
        step,
        steps: STEPS,
        currentModel: input.currentModel,
        providers: providers.map((p) => ({ vendor: p.vendor, configured: p.configured, via: p.via, defaultModel: p.defaultModel })),
        configuredCount: providers.filter((p) => p.configured).length,
        modelTurn: false,
        ...(workflow !== undefined ? { workflow } : {})
      }
    })}\n`);
    return;
  }
  const s = chatStyle(resolveChatColor(input.io));
  const width = Math.min((chatOutputColumns(input.io) ?? 64) - 4, 60);
  writeOut(input.io, renderStep(step, providers, input.currentModel, s, width, workspaceHasGit(input.workspaceRoot)));
}

/** Every id `/getstarted use <x>` accepts, house model first — the same order the picker renders. */
function selectableProviderIds(): readonly string[] {
  return [HOUSE_PROVIDER_BACKEND, ...CONNECT_VENDORS];
}

/**
 * Resolve what the user typed after `use` into a selectable provider id. The house model answers to its
 * catalog aliases too (`vertex-ai`, `gcp-vertex`), because those are the names `--backend` already takes
 * and a first-run user has no way to know the two surfaces disagree.
 */
function resolveSelectableProvider(vendor: string): ProviderVendorId | undefined {
  const houseEntry = chatProviderCatalogEntryForBackend(HOUSE_PROVIDER_BACKEND);
  if (vendor === HOUSE_PROVIDER_BACKEND || (houseEntry?.aliases ?? []).includes(vendor)) {
    return HOUSE_PROVIDER_BACKEND;
  }
  const claudeCodeEntry = chatProviderCatalogEntryForBackend(CLAUDE_CODE_BACKEND);
  if (vendor === CLAUDE_CODE_BACKEND || (claudeCodeEntry?.aliases ?? []).includes(vendor)) {
    return CLAUDE_CODE_BACKEND;
  }
  return CONNECT_VENDORS.find((v) => v === vendor);
}

async function applyProvider(input: OnboardingWizardInput, vendor: string, requestedModel: string | undefined, json: boolean): Promise<void> {
  const s = chatStyle(resolveChatColor(input.io));
  const workflow = onboardingWorkflow(input);
  const builtIn = resolveSelectableProvider(vendor);
  const listed = wizardProviders(input.env ?? process.env);
  const added = builtIn === undefined ? listed.find((provider) => provider.vendor.toLowerCase() === vendor) : undefined;
  const match = builtIn ?? added?.vendor;
  if (match === undefined) {
    const known = new Set<string>(selectableProviderIds());
    const choices = [...known, ...listed.map((provider) => provider.vendor).filter((id) => !known.has(id))];
    const valid = choices.join(", ");
    writeOut(input.io, json
      ? `${JSON.stringify({
          onboarding: {
            protocol: CHAT_ONBOARDING_PROTOCOL,
            status: "unknown-provider",
            requested: vendor,
            valid: choices,
            ...(workflow !== undefined ? { workflow } : {})
          }
        })}\n`
      : [
          "",
          `  ${s.danger(`unknown provider '${vendor}'`)} — choose one of: ${valid}`,
          ""
        ].join("\n"));
    return;
  }
  const house = match === HOUSE_PROVIDER_BACKEND ? houseProviderStatus(input.env ?? process.env) : undefined;
  const isClaudeCode = match === CLAUDE_CODE_BACKEND;
  const profile = isClaudeCode
    ? { label: "Claude Code (local CLI)", apiKeyEnv: "", defaultModel: CLAUDE_CODE_DEFAULT_MODEL }
    : house ?? added ?? VENDOR_PROFILES[match as ConnectVendor];
  const profileLabel = profile.label;
  const profileKeyEnv = profile.apiKeyEnv;
  const model = requestedModel ?? profile.defaultModel;
  // Checked before anything is saved or switched. Claude Code answers to both names: its own backend and Anthropic.
  const refusal = [match, ...(isClaudeCode ? ["anthropic"] : [])]
    .map((provider) => checkCurrentModelPolicy(input.env ?? process.env, model, provider))
    .find((check) => !check.allowed);
  if (refusal !== undefined && !refusal.allowed) {
    writeOut(input.io, json
      ? `${JSON.stringify({
          onboarding: {
            protocol: CHAT_ONBOARDING_PROTOCOL,
            status: "blocked-by-policy",
            backend: match,
            model,
            reason: refusal.reason,
            persisted: false,
            modelTurn: false,
            ...(workflow !== undefined ? { workflow } : {})
          }
        })}\n`
      : [
          "",
          `  ${s.danger(`${profileLabel} was not selected.`)} ${refusal.reason}`,
          `  ${s.muted(`Nothing was saved; this chat stays on ${input.currentModel}. Pick another provider: /getstarted 3`)}`,
          ""
        ].join("\n"));
    return;
  }
  // Detect the credential BEFORE persisting so a keyless choice is recorded as pending, never "complete".
  const configured = isClaudeCode
    ? claudeCodeBinaryPresent(input.env ?? process.env)
    : listed.find((p) => p.vendor === match)?.configured === true;
  const persist = input.persist ?? ((workspaceRoot: string, backend: string, selectedModel: string) =>
    persistOnboardingProviderChoice({
      workspaceRoot,
      backend,
      model: selectedModel,
      configured,
      ...(input.now !== undefined ? { now: input.now } : {})
    }));
  const persistence = persist(input.workspaceRoot, match, model);
  // Picking a provider IS the model step — `/getstarted next` continues to "connect tools".
  lastStepByInput.set(input, "model");
  if (json) {
    writeOut(input.io, `${JSON.stringify({
      onboarding: {
        protocol: CHAT_ONBOARDING_PROTOCOL,
        status: "provider-set",
        backend: match,
        model,
        configured,
        persisted: true,
        setupCompleted: persistence !== undefined ? persistence.setupCompleted : configured,
        ...(persistence !== undefined && persistence.setupCompleted ? { completedAt: persistence.completedAt } : {}),
        ...(persistence !== undefined && !persistence.setupCompleted ? { pendingProvider: persistence.pendingProvider } : {}),
        modelTurn: false,
        ...(workflow !== undefined ? { workflow } : {})
      }
    })}\n`);
    return;
  }
  if (!configured) {
    // The missing credential IS the step — lead with it, one copy-pasteable command. Which command
    // depends on HOW the provider authenticates: `omega login … --api-key` is a dead end for the house
    // model, which wants a Google service-account KEY FILE and has no login at all.
    const missing = isClaudeCode
      ? [
          `  ${s.bold("One thing left:")} install Claude Code and sign in with your Claude account.`,
          `    ${s.accent("omega login --reuse")} ${s.muted("(or `claude auth login --claudeai`)")}`
        ]
      : house !== undefined
        ? [
            `  ${s.bold("One thing left:")} point Omega at a Google service-account key file.`,
            `    ${s.accent(`export ${profileKeyEnv}=/absolute/path/to/service-account.json`)}`,
            `  ${s.muted("No key yet? gcloud iam service-accounts keys create sa.json --iam-account <name>@<project>.iam.gserviceaccount.com")}`,
            `  ${s.muted("Set GOOGLE_CLOUD_PROJECT too, but only if the key file has no project_id.")}`
          ]
        : added !== undefined
          ? [profileKeyEnv.length > 0
              ? `  ${s.bold("One thing left:")} set ${s.accent(profileKeyEnv)} to your ${profileLabel} API key, then start omega again.`
              : `  ${s.bold("One thing left:")} save its key again: ${s.accent(`omega providers add --openai-compatible <base-url> --id ${match} --key-stdin`)}`]
          : [
            `  ${s.bold("One thing left:")} add your ${profileLabel} API key.`,
            `    ${s.accent(`omega login ${match} --api-key`)} ${s.muted(`(or set ${profileKeyEnv})`)}`
          ];
    writeOut(input.io, [
      "",
      `  ${s.success("✓")} ${s.bold(profileLabel)} selected (model ${s.accent(model)}).`,
      ...missing,
      `  ${s.muted(`This chat stays on ${input.currentModel}. Then start omega again — or pick a provider that's already set up: /getstarted 3`)}`,
      ""
    ].join("\n"));
    return;
  }
  writeOut(input.io, [
    "",
    `  ${s.success("✓")} ${s.bold(profileLabel)} set as your provider (model ${s.accent(model)}) — ready to use.`,
    `  ${s.muted(`Saved to this project — your next \`omega chat\` starts on it. This chat stays on ${input.currentModel}.`)}`,
    `  ${s.muted("Next: type next (connect tools) · or just type a task.")}`,
    ""
  ].join("\n"));
}

function renderStep(
  step: Step,
  providers: readonly WizardProvider[],
  currentModel: string,
  s: ChatStyle,
  width: number,
  hasGit: boolean
): string {
  const stepNo = STEPS.indexOf(step) + 1;
  const anyConfigured = providers.some((p) => p.configured);
  const labels = onboardingStepLabels(hasGit);
  const head = `  ${sectionRule(`setup ${stepNo}/${STEPS.length} · ${labels[step]}`, width, s)}`;
  const nav = stepNo < STEPS.length
    ? "type next (or press Enter) · back · skip to leave setup"
    : anyConfigured
      ? "you're set — just type a task"
      : "connect a model, then just type a task";
  const lines: string[] = ["", head, ""];
  if (step === "welcome") {
    lines.push(
      `  ${s.accent(s.bold("Let's get you set up."))}`,
      `  ${s.muted("Sign in, pick your AI, connect tools, and point it at your project.")}`
    );
  } else if (step === "login") {
    const configured = providers.filter((p) => p.configured).length;
    if (configured > 0) {
      lines.push(
        `  ${s.bold("Sign in")}  ${s.success("✓")} ${s.muted(`${configured} provider${configured === 1 ? "" : "s"} ready`)}`,
        "",
        `  ${s.accent("/login")} ${s.muted("adds another provider (sign in or paste a key)")}`
      );
    } else {
      lines.push(
        `  ${s.bold("Sign in")}`,
        `  ${s.muted("Connect an AI provider so replies come from a real model.")}`,
        "",
        `  ${s.accent("/login")} ${s.muted("sign in or paste an API key (about a minute)")}`
      );
    }
  } else if (step === "model") {
    const configured = providers.filter((p) => p.configured).length;
    // The house model is rendered as its OWN leading row rather than folded into a tier: `modelVendorTier`
    // knows only `CONNECT_VENDORS`, so Vertex would land under "OpenAI-compatible (API key)" — a label
    // that is wrong twice over for a service-account backend. Splitting it out also leaves the tier
    // grouping (and the ★ recommendation the TUI's quick-start shares) exactly as it was.
    const house = providers.find((p) => p.vendor === HOUSE_PROVIDER_BACKEND);
    const vendors = providers.filter((p) => p.vendor !== HOUSE_PROVIDER_BACKEND);
    const recommended = recommendedModelVendor(vendors);
    lines.push(`  ${s.bold("Pick your AI")}  ${s.muted(`(${configured}/${providers.length} ready · current: ${currentModel})`)}`, "");
    if (house !== undefined) {
      lines.push(`  ${s.muted("House model (Google service account — no API key)")}`);
      const dot = house.configured ? s.success("●") : s.muted("○");
      const detail = house.configured
        ? s.muted(`${house.defaultModel}  · ready`)
        : s.muted(`needs a service-account key — /getstarted use ${HOUSE_PROVIDER_BACKEND}`);
      lines.push(`   ${dot} ${s.accent(house.label.padEnd(20))} ${detail}`);
    }
    // Grouped by tier (native → compatible → local), recommended-first, honest tier hints (no faked pricing).
    for (const group of groupModelVendors(vendors)) {
      lines.push(`  ${s.muted(group.label)}`);
      for (const p of group.vendors) {
        const dot = p.configured ? s.success("●") : s.muted("○");
        const star = recommended !== undefined && p.vendor === recommended.vendor ? s.accent(" ★ recommended") : "";
        const name = s.accent(p.label.padEnd(20));
        const detail = p.via === "local"
          ? s.muted(`${p.defaultModel}  · needs the server running`)
          : p.configured
            ? s.muted(`${p.defaultModel}  · ready`)
            : s.muted(`needs a key — /getstarted use ${p.vendor}`);
        lines.push(`   ${dot} ${name} ${detail}${star}`);
      }
    }
    lines.push("", `  ${s.muted("set one:")} ${s.accent("/getstarted use <provider> [model]")} ${s.muted("e.g. /getstarted use anthropic")}`);
  } else if (step === "project" && hasGit) {
    lines.push(
      `  ${s.bold("Scan your project")}`,
      `  ${s.muted("Let omega scan your repo's structure; inspect stored notes with /memory.")}`,
      "",
      `  ${s.accent("/init")} ${s.muted("scan this project (takes a few seconds)")}`
    );
  } else if (step === "project") {
    lines.push(
      `  ${s.bold("Look at this folder")}`,
      `  ${s.muted("Let omega look at the files here; inspect stored notes with /memory.")}`,
      "",
      `  ${s.accent("/init")} ${s.muted("look at this folder (takes a few seconds)")}`
    );
  } else if (step === "connect") {
    const tools = connectorExampleLabels(["productivity", "dev"], 3).join(", ");
    const messaging = joinExampleLabels(connectorExampleLabels(["messaging"]));
    lines.push(
      `  ${s.bold("Connect tools")}`,
      `   ${s.success("●")} ${s.accent("AI models")} ${s.muted("— pick one in step 3")}`,
      `   ${s.success("●")} ${s.accent("MCP tools")} ${s.muted(`— add ${tools.length > 0 ? `${tools} and more` : "any MCP server"}: /mcp`)}`,
      `   ${s.success("●")} ${s.accent("Run as a chat bot")} ${s.muted("— native Telegram/Slack/WhatsApp: omega gateway connect <platform>")}`,
      ...(messaging.length > 0 ? [`   ${s.success("●")} ${s.accent("More messaging")} ${s.muted(`— ${messaging} read/send via MCP: /mcp`)}`] : []),
      "",
      `  ${s.muted("Native hosted chat is live for Telegram, Slack & WhatsApp (omega gateway); others ride MCP bridges.")}`,
      `  ${s.muted("In the full-screen chat, /getstarted lists every catalog connector (Space adds one); from a shell: omega mcp add <id> <command>.")}`
    );
  } else {
    lines.push(
      `  ${s.bold(anyConfigured ? "You're set." : "Almost there — no AI model is connected yet.")}`,
      ...(anyConfigured
        ? [`  ${s.muted("/help for everything · /tour for a feature tour · or just type a task.")}`]
        : [`  ${s.muted("Connect one:")} ${s.accent("omega login <vendor> --api-key")} ${s.muted("· or pick one: /getstarted 3")}`]),
      "",
      `  ${s.bold("Getting started")}`,
      ...gettingStartedChecklist(anyConfigured).map((item) =>
        `  ${item.complete ? s.success("✓") : s.muted("○")} ${s.muted(item.label)} ${s.dim("—")} ${s.accent(item.command)}`
      ),
      `  ${s.dim("Dismiss with /getstarted skip · revisit the path with /tour.")}`
    );
  }
  lines.push("", `  ${s.muted(nav)}`, "");
  return lines.join("\n");
}

function onboardingWorkflow(input: OnboardingWizardInput): ChatWorkflowCockpitSummary | undefined {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? buildWorkflowCockpitSummary(receipt) : undefined;
}

export function createOnboardingSlashCommands<Ctx>(input: OnboardingWizardInput): readonly ChatSlashCommand<Ctx>[] {
  return [
    {
      name: "/getstarted",
      aliases: ["/get-started"],
      summary: "set up omega — pick your AI, add its key, scan your project (first-run wizard)",
      acceptsArgs: true,
      source: "builtin",
      run: (line) => runOnboarding(input, line)
    }
  ];
}

// Imported last (imports are hoisted) so the line numbers above stay put.
import { checkCurrentModelPolicy } from "./managed-settings.js";
