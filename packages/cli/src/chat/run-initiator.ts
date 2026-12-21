import { chatLaunchFlagTakesValue } from "../chat-command/launch-flag-redirects.js";
import { regExpTest } from "../own-fields.js";

/** Who started a turn, independent of the agent that executes it. */
export type ChatInitiatorKind = "human" | "automation";

/** Audit identity attached to a chat turn and, when applicable, a remote run request. */
export interface ChatInitiator {
  readonly kind: ChatInitiatorKind;
  readonly id: string;
  /** Stable provenance for the identity, such as `cli`, `omega`, or `github-actions`. */
  readonly source: string;
}

export const CHAT_INITIATOR_FLAGS = ["--initiator"] as const;

const INITIATOR_ID = /^[^\s]{1,256}$/u;

interface InitiatorCandidate {
  readonly value: string;
  readonly source: string;
  readonly defaultKind: ChatInitiatorKind;
}

/**
 * Resolve the identity that triggered this process. Explicit CLI input wins over OMEGA_INITIATOR,
 * which wins over the well-known CI actor variables. An absent actor stays absent: `CI=true` alone
 * does not identify a person and must not create a made-up audit identity.
 */
export function resolveChatInitiator(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ChatInitiator | undefined {
  const explicit = valueAfter(args, "--initiator");
  if (explicit !== undefined)
    return parseCandidate({ value: explicit, source: "cli", defaultKind: "human" });

  const configured = nonEmpty(env.OMEGA_INITIATOR);
  if (configured !== undefined) {
    return parseCandidate({ value: configured, source: "omega", defaultKind: "automation" });
  }

  const ci = firstNonEmpty([
    ["GITHUB_TRIGGERING_ACTOR", env.GITHUB_TRIGGERING_ACTOR, "github-actions"],
    ["GITHUB_ACTOR", env.GITHUB_ACTOR, "github-actions"],
    ["GITLAB_USER_LOGIN", env.GITLAB_USER_LOGIN, "gitlab-ci"],
    ["GITLAB_USER_ID", env.GITLAB_USER_ID, "gitlab-ci"],
    ["CIRCLE_USERNAME", env.CIRCLE_USERNAME, "circleci"],
    ["BUILDKITE_BUILD_CREATOR", env.BUILDKITE_BUILD_CREATOR, "buildkite"],
    ["BUILDKITE_BUILD_AUTHOR", env.BUILDKITE_BUILD_AUTHOR, "buildkite"],
    ["BUILD_USER_ID", env.BUILD_USER_ID, "ci"],
    ["BUILD_USER", env.BUILD_USER, "ci"],
    ["CI_ACTOR", env.CI_ACTOR, "ci"],
  ]);
  return ci === undefined
    ? undefined
    : parseCandidate({ value: ci.value, source: ci.source, defaultKind: "automation" });
}

/** Return a launch error for a present `--initiator` with no usable value. */
export function chatInitiatorLaunchRefusal(args: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === "--initiator=")
      return "omega chat did not start: --initiator needs a non-empty identity.\n";
    if (token !== "--initiator") continue;
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--") || nonEmpty(value) === undefined) {
      return "omega chat did not start: --initiator needs a non-empty identity.\n";
    }
    index += 1;
  }
  return undefined;
}

/** Header value for the attached-run endpoint; JSON preserves all three audit fields without guessing. */
export function chatInitiatorHeader(initiator: ChatInitiator): string {
  return JSON.stringify(initiator);
}

function parseCandidate(candidate: InitiatorCandidate): ChatInitiator | undefined {
  const value = nonEmpty(candidate.value);
  if (value === undefined || !regExpTest(INITIATOR_ID, value)) return undefined;
  const separator = value.indexOf(":");
  if (separator > 0) {
    const kind = value.slice(0, separator);
    const id = value.slice(separator + 1);
    if ((kind === "human" || kind === "automation") && regExpTest(INITIATOR_ID, id)) {
      return { kind, id, source: candidate.source };
    }
  }
  return { kind: candidate.defaultKind, id: value, source: candidate.source };
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === flag) {
      const value = args[index + 1];
      return value !== undefined && !value.startsWith("--") ? value : undefined;
    }
    if (token.startsWith(`${flag}=`)) return token.slice(flag.length + 1);
    if (
      token.startsWith("--") &&
      !token.includes("=") &&
      chatLaunchFlagTakesValue(token, CHAT_INITIATOR_FLAGS)
    ) {
      index += 1;
    }
  }
  return undefined;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

function firstNonEmpty(
  values: readonly [string, string | undefined, string][],
): { readonly value: string; readonly source: string } | undefined {
  for (const [source, value, label] of values) {
    const candidate = nonEmpty(value);
    if (candidate !== undefined) return { value: candidate, source: label || source };
  }
  return undefined;
}
