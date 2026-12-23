import { recordConfigWrite } from "./config-forensics.js";
import {
  pickChatConfig,
  projectChatConfigPath,
  readChatConfigFileForWrite,
  readJsonFileSafely,
  withChatConfigFileLock,
  writeChatConfigFileAtomicallyWhileLocked,
} from "./config.js";

export interface OnboardingProviderChoicePersistence {
  readonly backend: string;
  readonly model: string;
  readonly completedAt: string;
  readonly setupCompleted: true;
}

/**
 * The keyless outcome: the CHOICE is saved (backend/model + `setup.pendingProvider`) but setup is
 * NOT stamped complete — `setup.completedAt` is written only once the provider actually has a
 * credential, so the next launch never claims "you're set" over a model that can't answer.
 */
export interface OnboardingProviderChoicePending {
  readonly backend: string;
  readonly model: string;
  readonly pendingProvider: string;
  readonly setupCompleted: false;
}

export type OnboardingProviderChoiceOutcome =
  | OnboardingProviderChoicePersistence
  | OnboardingProviderChoicePending;

interface PersistOnboardingProviderChoiceInput {
  readonly workspaceRoot: string;
  readonly backend: string;
  readonly model: string;
  readonly now?: () => Date;
  /**
   * Whether the chosen provider actually has a usable credential (env key or stored login).
   * `false` ⇒ record the choice as pending and DO NOT stamp `setup.completedAt`.
   * Callers that omit it assert the provider is configured (they must gate beforehand).
   */
  readonly configured?: boolean;
}

export function persistOnboardingProviderChoice(
  input: PersistOnboardingProviderChoiceInput & { readonly configured?: true }
): OnboardingProviderChoicePersistence;
export function persistOnboardingProviderChoice(
  input: PersistOnboardingProviderChoiceInput
): OnboardingProviderChoiceOutcome;
export function persistOnboardingProviderChoice(
  input: PersistOnboardingProviderChoiceInput
): OnboardingProviderChoiceOutcome {
  const backend = input.backend.trim();
  if (backend.length === 0 || backend === "echo") {
    throw new Error("onboarding cannot complete setup with the echo backend");
  }
  const configured = input.configured !== false;
  const file = projectChatConfigPath(input.workspaceRoot);
  return withChatConfigFileLock(file, () => {
    // A corrupt config file REFUSES the write (quarantined by the reader) — persisting a provider
    // choice must never rebuild the whole project config from `{}` over one bad byte.
    const raw = readChatConfigFileForWrite(file);
    const before = pickChatConfig(raw);
    const target = chatSectionOf(raw);
    const currentSetup = setupSectionOf(target);
    const save = (): void => {
      writeChatConfigFileAtomicallyWhileLocked(file, raw);
      // The pick replaces what the project ran on, so the config history says so, as for a `/model` pick.
      recordConfigWrite(input.workspaceRoot, { before, after: { ...before, backend, model: input.model }, actor: "model-pick" });
    };
    target.backend = backend;
    target.model = input.model;
    if (configured) {
      const completedAt = typeof currentSetup.completedAt === "string" && currentSetup.completedAt.length > 0
        ? currentSetup.completedAt
        : (input.now ?? (() => new Date()))().toISOString();
      const { pendingProvider: _pending, ...restSetup } = currentSetup;
      target.setup = {
        ...restSetup,
        completedAt,
      };
      save();
      return {
        backend,
        model: input.model,
        completedAt,
        setupCompleted: true,
      };
    }
    // Keyless: save the choice, mark it pending, and never stamp completion.
    const { completedAt: _completedAt, ...restSetup } = currentSetup;
    target.setup = {
      ...restSetup,
      pendingProvider: backend,
    };
    save();
    return {
      backend,
      model: input.model,
      pendingProvider: backend,
      setupCompleted: false,
    };
  });
}

export interface OnboardingDismissalPersistence {
  readonly dismissedAt: string;
}

/**
 * W1-11 — the decline STICKS. Persist `setup.dismissedAt` when the user leaves the wizard WITHOUT
 * completing setup (Esc/skip), so the next launch never re-opens a declined wizard; explicit
 * `--onboarding`/`--getstarted` (and the `/onboard`·`/getstarted` commands) still open it.
 * Completion is never faked: `completedAt` and a pending keyless choice are left exactly as they were.
 *
 * A corrupt config file REFUSES the write (throws, after the reader quarantines a copy): this is the
 * near-automatic destruction path — corrupt config ⇒ wizard auto-opens ⇒ Esc — so the dismissal
 * stamp must never rebuild the whole project config from `{}`.
 */
export function persistOnboardingDismissal(input: {
  readonly workspaceRoot: string;
  readonly now?: () => Date;
}): OnboardingDismissalPersistence {
  const file = projectChatConfigPath(input.workspaceRoot);
  return withChatConfigFileLock(file, () => {
    const raw = readChatConfigFileForWrite(file);
    const target = chatSectionOf(raw);
    const dismissedAt = (input.now ?? (() => new Date()))().toISOString();
    target.setup = { ...setupSectionOf(target), dismissedAt };
    writeChatConfigFileAtomicallyWhileLocked(file, raw);
    return { dismissedAt };
  });
}

/**
 * Read a persisted `setup.dismissedAt` back from the project chat config. Read here (not via the
 * typed `loadChatConfig`) because the typed loader intentionally picks only launch-relevant setup
 * keys; the dismissal marker is owned end-to-end by this module.
 */
export function readOnboardingDismissal(workspaceRoot: string): string | undefined {
  const raw = readJsonFileSafely(projectChatConfigPath(workspaceRoot));
  if (raw === undefined) {
    return undefined;
  }
  const dismissedAt = setupSectionOf(chatSectionOf(raw)).dismissedAt;
  return typeof dismissedAt === "string" && dismissedAt.length > 0 ? dismissedAt : undefined;
}

/** The chat config node: the project file either nests everything under `chat` or is flat. */
function chatSectionOf(raw: Record<string, unknown>): Record<string, unknown> {
  return raw.chat !== undefined && raw.chat !== null && typeof raw.chat === "object" && !Array.isArray(raw.chat)
    ? raw.chat as Record<string, unknown>
    : raw;
}

/** The `setup` object inside a chat config node (empty when absent/malformed). */
function setupSectionOf(target: Record<string, unknown>): Record<string, unknown> {
  return target.setup !== null && typeof target.setup === "object" && !Array.isArray(target.setup)
    ? target.setup as Record<string, unknown>
    : {};
}
