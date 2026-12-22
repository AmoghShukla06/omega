/**
 * The one count rule and wording that `omega init`'s `First-run checks:` line and `omega first-run status`'s header
 * share. An item is ready only when its check passed. An item still to review, or blocked, is
 * never counted as ready, and each is named under its own heading. The model credential's check is shared too (lead
 * ruling 531.4b): `omega init` records what `omega first-run status` finds for the same shell.
 */
import { describeModelRoute, VERTEX_CREDENTIAL_ENV_KEYS, type AgentBuilderFirstRunPostureItem } from "@omega/core";

/** An item's verdict in `omega init`'s terms: `ready` (its check passed), `needs_review` (still to review) or `blocked`. */
export type FirstRunCheckStatus = AgentBuilderFirstRunPostureItem["status"];

/** The count and text of a first-run checklist, as both `omega init` and `omega first-run status` print it. */
export interface FirstRunChecksSummary {
  /** Items whose check passed. */
  readonly readyItems: number;
  /** Items still to review. */
  readonly reviewItems: number;
  /** Items blocked. */
  readonly blockedItems: number;
  readonly totalItems: number;
  /** `<ready> of <total> ready; to review: <labels>; blocked: <labels>`, each list left out when it is empty. */
  readonly summary: string;
}

/**
 * Counts and words a checklist: `3 of 5 ready; to review: release packet; blocked: sandbox posture`. Each item is named
 * by its label in lower case, in checklist order. The weighted score is not part of it.
 */
export function firstRunChecksSummary(
  items: readonly { readonly status: FirstRunCheckStatus; readonly label: string }[]
): FirstRunChecksSummary {
  const named = (status: FirstRunCheckStatus): string[] =>
    items.filter((item) => item.status === status).map((item) => item.label.toLowerCase());
  const review = named("needs_review");
  const blocked = named("blocked");
  const readyItems = items.filter((item) => item.status === "ready").length;
  return {
    readyItems,
    reviewItems: review.length,
    blockedItems: blocked.length,
    totalItems: items.length,
    summary: `${readyItems} of ${items.length} ready${review.length > 0 ? `; to review: ${review.join(", ")}` : ""}${blocked.length > 0 ? `; blocked: ${blocked.join(", ")}` : ""}`
  };
}

/**
 * The plain phrase init's Checks line leads with: `3 of 5 launch checks ready: model credential, trace path, proof
 * gates; not yet: sandbox posture, release packet`. Items are named by their own labels in lower case, in checklist
 * order; each list is left out when it is empty, `namesReady: false` drops the ready names and `namesNotYet: false` the not-yet names, to keep a line short.
 */
export function firstRunChecksPhrase(
  items: readonly { readonly status: FirstRunCheckStatus; readonly label: string }[],
  options: { readonly namesReady: boolean; readonly namesNotYet?: boolean }
): string {
  const ready = items.filter((item) => item.status === "ready").map((item) => item.label.toLowerCase());
  const notYet = items.filter((item) => item.status !== "ready").map((item) => item.label.toLowerCase());
  const readyNames = options.namesReady && ready.length > 0 ? `: ${ready.join(", ")}` : "";
  const notYetNames = options.namesNotYet !== false && notYet.length > 0 ? `; not yet: ${notYet.join(", ")}` : "";
  return `${ready.length} of ${items.length} launch checks ready${readyNames}${notYetNames}`;
}

/** What the model credential's check found: whether it passed, what passed and what it still needs. */
export interface FirstRunCredentialCheck {
  /** Echo, a keyless route, or every recorded credential group available; AWS chains are not probed. */
  readonly passed: boolean;
  /** Availability reasons and env var names only, never values. */
  readonly checks: readonly string[];
  /** What it still needs: `<REF> environment value or availability proof` for each ref, or that none was recorded. */
  readonly missing: readonly string[];
}

/**
 * The model credential's one check (lead ruling 531.4b): `omega first-run status` evaluates the credential item with it,
 * and `omega init` records the credential ready where it passes, so for the same shell both count it the same way. It
 * passes for echo, keyless native routes, or each recorded ref available in the environment or evidence packet.
 * Only native model primaries expand to alias groups; sandbox refs and legacy gateway refs are checked by exact name.
 * Bedrock's bearer token can be checked, but its AWS credential chain is not probed. No key values or files are recorded.
 */
export function checkFirstRunCredential(
  item: AgentBuilderFirstRunPostureItem,
  input: { readonly model: string | undefined; readonly availableSecrets?: readonly string[]; readonly sandboxSecrets?: readonly string[] }
): FirstRunCredentialCheck {
  if (input.model === "echo") {
    return { passed: true, checks: ["echo model uses the local provider and does not require an external model secret"], missing: [] };
  }
  const refs = firstRunSecretRefs(item);
  // RC1 gateway records use exact refs even when the model id looks native.
  const native = refs.includes("OMEGA_MODEL_API_KEY") ? undefined : nativeCredentialRequirements(input.model);
  const availableSecrets = new Set(input.availableSecrets ?? []);
  const available = (ref: string, modelRequirement = false): boolean => {
    const value = process.env[ref];
    const trimmed = modelRequirement && (ref === "AWS_BEARER_TOKEN_BEDROCK" || native?.vendor === "vertex");
    const configured = trimmed ? value?.trim() : value;
    return (configured !== undefined && configured !== "") || availableSecrets.has(ref);
  };
  const reason = (ref: string): string => availableSecrets.has(ref) ? `${ref} availability recorded` : `${ref} is set`;
  const checks: string[] = [];
  const missing: string[] = [];
  // Init records the primary for each model group. Other evidence refs are exact, not model aliases.
  const modelGroups = native?.groups.filter(([primary]) => primary !== undefined && refs.includes(primary)) ?? [];
  const modelPrimaries = new Set(modelGroups.map(([primary]) => primary));
  for (const group of modelGroups) {
    const found = group.find((ref) => available(ref, true));
    if (found === undefined) missing.push(`${group.join(" or ")} environment value or availability proof`);
    else checks.push(reason(found));
  }
  // Keep sandbox provenance from AgentSpec: even a ref equal to a model primary must be present by that exact name.
  const exactRefs = new Set([...refs.filter((ref) => !modelPrimaries.has(ref)), ...(input.sandboxSecrets ?? [])]);
  for (const ref of exactRefs) {
    if (available(ref)) checks.push(reason(ref));
    else missing.push(`${ref} environment value or availability proof`);
  }
  if (native?.vendor === "bedrock") {
    if (available("AWS_BEARER_TOKEN_BEDROCK", true)) checks.push(reason("AWS_BEARER_TOKEN_BEDROCK"));
    else missing.push("Bedrock API key availability or AWS credential-chain verification (not performed by first-run status)");
  } else if (refs.length === 0) {
    if (native?.groups.length === 0) checks.push(`${native.vendor} route has no required model credential environment variables`);
    else missing.push("no credential refs were recorded");
  }
  return { passed: missing.length === 0, checks: [...new Set(checks)], missing };
}

/** The env var names a credential item records in its `evidence`, comma-separated, each once. */
function firstRunSecretRefs(item: AgentBuilderFirstRunPostureItem): string[] {
  return [...new Set(splitLiteral(item.evidence ?? "", ",")
    // A literal separator, split without consulting String.prototype[Symbol.split].
    .map((value) => value.trim())
    .filter((value) => regExpTest(/^[A-Z][A-Z0-9_]*$/, value)))];
}

/** Native route facts only: no provider calls, credential files or host endpoint overrides. */
function nativeCredentialRequirements(model: string | undefined): { readonly vendor: string; readonly groups: readonly (readonly string[])[] } | undefined {
  if (model === undefined || !/^[^:\s]+:\S+$/u.test(model)) return undefined;
  try {
    const route = describeModelRoute(model, { env: {} });
    return { vendor: route.vendor, groups: route.vendor === "vertex" ? [VERTEX_CREDENTIAL_ENV_KEYS] : route.requiredEnv };
  } catch {
    // Status also reads older or hand-authored records, including custom gateway ids.
    return undefined;
  }
}

/** Replace the builder's generic gateway credential with the native scaffold's requirements before checking it. */
export function nativeCredentialForInit(
  item: AgentBuilderFirstRunPostureItem, model: string, sandboxSecrets: readonly string[]
): AgentBuilderFirstRunPostureItem {
  if (item.kind !== "credential" || model === "echo") return item;
  const native = nativeCredentialRequirements(model);
  if (native === undefined) return item;
  const refs = [...new Set([...native.groups.flatMap(([primary]) => primary === undefined ? [] : [primary]), ...sandboxSecrets])];
  const requirements = native.groups.map((group) => group.join(" or "));
  const detail = native.vendor === "bedrock"
    ? "Bedrock uses a bearer token or AWS credential chain; first-run checks bearer-token availability only, not the chain"
    : requirements.length > 0
      ? `Required environment groups: ${requirements.join("; ")}`
      : `${native.vendor} route has no required model credential environment variables`;
  const { command: _gatewayCommand, ...rest } = item;
  return {
    ...rest,
    status: "needs_review",
    evidence: refs.length > 0 ? refs.join(", ") : "none: no required credential refs",
    detail: `${detail}${sandboxSecrets.length > 0 ? `; sandbox refs: ${sandboxSecrets.join(", ")}` : ""}; values stay outside AgentSpec`,
    next: native.vendor === "bedrock"
      ? "Export AWS_BEARER_TOKEN_BEDROCK or configure the AWS credential chain and region before starting. AWS credential-chain availability is not verified by first-run status. Set any sandbox secret refs too."
      : refs.length > 0
        ? "Export the required environment variables before starting: documented aliases satisfy only model requirements; sandbox refs need their exact names. .env.example is not loaded automatically."
        : "No required model credential environment variables; service availability is checked only when the model runs.",
    ...(refs.length > 0 ? { command: `export ${refs.map((ref) => `${ref}=...`).join(" ")}` } : {})
  };
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { regExpTest, splitLiteral } from "./own-fields.js";
