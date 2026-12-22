// Invocation-local fallback for remote deploy verbs. Synchronous parsers still validate targets
// before the async token read; action handlers never reopen a profile token path.
import { timingSafeEqual } from "node:crypto";
import type { DeployArgs, DeployCommandIo } from "./deploy-command.js";
import type { DeployOutputRedactor } from "./deploy-connection-output.js";
import { captureProfileRequester, loadProfileRegistry, profileConnection, profileHome, type ProfileConnection } from "./chat/profiles.js";
import { ownField, regExpReplace, regExpTest, setOwn } from "./own-fields.js";
import {
  assertDistinctProfileTokenFiles, ProfileTokenFileError, readProfileTokenFile,
  refuseProfileCredentialOverlap, sameProfileTokenFile, type ProfileTokenHome
} from "./profile-token-file.js";
import { environmentCredential } from "./store-environment.js"; import { profileSlug } from "./connect/store.js";
import { DeployConfirmationRequired, requireDeployConfirmation } from "./deploy-confirmation.js";

/**
 * Every deploy action and family verb, and whether it falls back to the active profile's controlPlane and
 * controlPlaneTokenFile when no flag, saved target or region selects a control plane. A verb in neither list fails
 * deploy-profile-connection.test.ts. --local-docker and bundle never fall back, whatever the verb.
 */
export const DEPLOY_PROFILE_FALLBACK: Readonly<Record<string, "profile" | "never">> = {
  status: "profile", teardown: "profile", list: "profile", logs: "profile", revisions: "profile", metrics: "profile", open: "profile",
  rollback: "profile", restart: "profile", redeploy: "profile", env: "profile", scale: "profile", sizes: "profile", sbom: "profile",
  vulnerabilities: "profile", events: "profile", "run-history": "profile",
  "domains list": "profile", "domains add": "profile", "domains verify": "profile", "domains remove": "profile",
  "alerts list": "profile", "alerts create": "profile", "alerts delete": "profile", "alerts targets": "profile",
  "run-limits show": "profile", "run-limits set": "profile",
  "github connect": "profile", "github status": "profile", "github disconnect": "profile", "github repos": "profile", "github rotate-secret": "profile",
  "previews list": "profile", "previews get": "profile", "previews rm": "profile",
  // A new deployment and the token it issues, local and packaging commands, and the Studio data groups (their own servers).
  deploy: "never", bundle: "never", stop: "never", start: "never", "rotate-token": "never", target: "never", import: "never", build: "never", dockerfile: "never",
  frameworks: "never", cron: "never", threads: "never", runs: "never"
};

const PROFILE_ACTIONS = new Set<string>(Object.keys(DEPLOY_PROFILE_FALLBACK).filter((verb) => !verb.includes(" ") && ownField(DEPLOY_PROFILE_FALLBACK, verb) === "profile"));

/** --platform with no --token-file and no saved target: the active profile's controlPlaneTokenFile names the key pair file. */
function platformProfileKeys(draft: ConnectionDraft, scoped: NodeJS.ProcessEnv): void {
  if (Object.hasOwn(draft, "tokenFile") && ownField(draft, "tokenFile") !== undefined) return;
  let connection: ProfileConnection | undefined;
  try { const requester = captureProfileRequester(scoped); connection = profileConnection(scoped, requester.name, requester); } catch { return; }
  const file = connection !== undefined && Object.hasOwn(connection, "controlPlaneTokenFile") ? ownField(connection, "controlPlaneTokenFile") : undefined;
  if (file !== undefined) { setOwn(draft, "tokenFile", file); setOwn(draft, "platformKeySource", "the active profile"); }
}

/** The host of a control-plane URL, without userinfo, path or query; read from its href, never from a URL field. */
function controlPlaneHost(controlPlane: string): string {
  let href: string;
  try { href = new URL(controlPlane).href; } catch { return "(unreadable host)"; }
  return regExpReplace(href, /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]*@)?([^/?#]*)[\s\S]*$/i, "$1");
}

/** Names a profile connection, so a wrong active profile is visible before a change runs or is refused. */
export function profileTargetLine(profile: string, controlPlane: string): string {
  return `Profile ${profile}, control plane ${controlPlaneHost(controlPlane)}.`;
}

/** A confirmation refusal on a profile connection names that profile and host; any other error is returned unchanged. */
function profileConfirmation(error: unknown, profile: string | undefined, controlPlane: string | undefined): unknown {
  if (!(error instanceof DeployConfirmationRequired) || profile === undefined || controlPlane === undefined) return error;
  return new DeployConfirmationRequired(`${error.message} ${profileTargetLine(profile, controlPlane)}`);
}

/** A change deploy-command runs: restart, redeploy, teardown, rollback, a scale change, env set or unset. Family modules say so themselves. */
function deployCommandChange(parsed: unknown): boolean {
  if (parsed === null || typeof parsed !== "object") return false;
  const action = ownField(parsed, "action");
  if (action === "restart" || action === "redeploy" || action === "teardown" || action === "rollback") return true;
  if (action === "scale") return ownField(parsed, "events") !== true;
  return action === "env" && ownField(parsed, "envAction") !== "list";
}

export type DeployConnectionSource = "flags" | "target" | "profile";
type ConnectionDraft = Partial<Pick<DeployArgs, "action" | "target" | "controlPlane" | "tokenFile" | "profileOnly">>;
/** Internal parser seam, called after saved-target/region selection and before target validation. */
export type DeployConnectionFallback = (draft: ConnectionDraft, selectedTarget: boolean) => void;
type ResolvedConnection<T> = { parsed: T; env: NodeJS.ProcessEnv; source: DeployConnectionSource | undefined };

/** Capture the registry and requester once, without inheriting either selector or copying unrelated settings. */
export function deployProfileSelectionEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const scoped: NodeJS.ProcessEnv = Object.create(env);
  for (const key of ["OMEGA_PROFILE", "OMEGA_HOME"] as const) {
    setOwn(scoped, key, Object.hasOwn(env, key) ? ownField(env, key) : undefined);
  }
  return scoped;
}

/**
 * Share only invocation-local credentials with handlers. Explicit endpoints and targets stay silent. A change on a
 * profile connection (`change`, else a deploy-command change verb) also names the profile and host before it is sent.
 */
export function deployProfileConnectionIo(connection: ResolvedConnection<unknown>, io: DeployCommandIo, output: DeployOutputRedactor, change?: boolean): DeployCommandIo {
  if (connection.source !== "profile") return io;
  output.remember(environmentCredential(connection.env, "OMEGA_CONTROL_PLANE_TOKEN"));
  if (output.text("profile") === "profile") io.printError("profile");
  const parsed = connection.parsed;
  if ((change ?? deployCommandChange(parsed)) && parsed !== null && typeof parsed === "object") {
    const profile = ownField(parsed, "connectionProfile"), controlPlane = ownField(parsed, "controlPlane");
    if (typeof profile === "string" && typeof controlPlane === "string") io.printError(output.text(profileTargetLine(profile, controlPlane)));
  }
  const onDeploy = ownField(io, "onDeploy");
  return {
    env: connection.env,
    print: (line) => io.print(line),
    printError: (line) => io.printError(line),
    ...(onDeploy === undefined ? {} : { onDeploy: (event: Parameters<NonNullable<DeployCommandIo["onDeploy"]>>[0]) => onDeploy.call(io, event) })
  };
}

/**
 * `verb` names a family verb ("domains remove") whose parser reads the connection as list does; its choice in
 * DEPLOY_PROFILE_FALLBACK applies instead of the parsed action's. A DeployConfirmationRequired the parser throws after
 * a profile was selected (a family's --yes check) names that profile and host, as the deploy-command verbs' refusal does.
 */
export async function resolveDeployProfileConnection<T extends ConnectionDraft>(
  parse: (fallback: DeployConnectionFallback, scopedEnv: NodeJS.ProcessEnv) => T, env: NodeJS.ProcessEnv, verb?: string
): Promise<ResolvedConnection<T>> {
  const scoped = deployProfileSelectionEnv(env);
  let source: DeployConnectionSource | undefined;
  let profileName: string | undefined;
  let profilePlane: string | undefined;
  let profileTokenFile: string | undefined;
  let studioTokenFile: string | undefined;
  let profileHomes: ProfileTokenHome[] = [];
  let parsed: T;
  try { parsed = parse((draft, selectedTarget) => {
    const action = Object.hasOwn(draft, "action") ? ownField(draft, "action") : undefined;
    const target = Object.hasOwn(draft, "target") ? ownField(draft, "target") : undefined;
    if (action === "bundle" || target === "local-docker") return;
    if (Object.hasOwn(draft, "platform") && ownField(draft, "platform") === true) { platformProfileKeys(draft, scoped); return; }
    const controlPlane = Object.hasOwn(draft, "controlPlane") ? ownField(draft, "controlPlane") : undefined;
    if (controlPlane !== undefined) source = selectedTarget ? "target" : "flags";
    const fallsBack = verb === undefined ? action !== undefined && PROFILE_ACTIONS.has(action) : ownField(DEPLOY_PROFILE_FALLBACK, verb) === "profile";
    if (action === undefined || !fallsBack) return;
    const tokenFile = Object.hasOwn(draft, "tokenFile") ? ownField(draft, "tokenFile") : undefined;
    // environmentCredential also accepts fields held below Object.prototype (e.g. an embedder's env class).
    const hasCredential = tokenFile !== undefined || ownField(env, "OMEGA_CONTROL_PLANE_TOKEN") !== undefined;
    if (selectedTarget || (controlPlane !== undefined && hasCredential)) return;

    const pin = Object.hasOwn(draft, "profileOnly") ? ownField(draft, "profileOnly") : undefined;
    if (pin !== undefined) setOwn(scoped, "OMEGA_PROFILE", profileSlug(pin) ?? "default"); // An invalid name never equals "default", so it is refused below as an unknown one is.
    const requester = captureProfileRequester(scoped);
    let connection: ProfileConnection | undefined;
    // A missing/unknown active profile has no fallback, not authority to break explicit credentials.
    try { connection = profileConnection(scoped, requester.name, requester); } catch { connection = undefined; }
    if (pin !== undefined && (requester.name !== pin || connection === undefined)) {
      throw new ProfileTokenFileError("Profile selection rule: --profile-only requires a named profile with a configured control plane.");
    }
    if (connection === undefined) return;
    const selectedPlane = Object.hasOwn(connection, "controlPlane") ? ownField(connection, "controlPlane") : undefined;
    const profileFile = Object.hasOwn(connection, "controlPlaneTokenFile") ? ownField(connection, "controlPlaneTokenFile") : undefined;
    if (controlPlane !== undefined) {
      if (!hasCredential && profileFile !== undefined) {
        throw new ProfileTokenFileError("Profile token rule: use --token-file or OMEGA_CONTROL_PLANE_TOKEN with an explicit control plane.");
      }
      return;
    }
    if (selectedPlane === undefined) throw new ProfileTokenFileError("Profile token rule: the profile is missing controlPlane.");
    if (profileFile === undefined) throw new ProfileTokenFileError("Profile token rule: the profile is missing controlPlaneTokenFile.");
    if (hasCredential) {
      throw new ProfileTokenFileError("Profile token rule: pass --control-plane <url> with --token-file or OMEGA_CONTROL_PLANE_TOKEN, or drop that credential to use the profile token.");
    }
    setOwn(draft, "controlPlane", selectedPlane);
    setOwn(draft, "target", "control-plane");
    source = "profile";
    profileName = requester.name;
    profilePlane = selectedPlane;
    // Match the evaluator reader's namespace set exactly, including default and registry aliases.
    const names = new Set(["default", requester.name]);
    for (const record of loadProfileRegistry(scoped).profiles) {
      const name = Object.hasOwn(record, "name") ? ownField(record, "name") : undefined;
      if (typeof name === "string") names.add(name.toLowerCase());
    }
    profileHomes = [...names].map((name) => ({ home: profileHome(scoped, name), active: name === requester.name, isDefault: name === "default" }));
    profileTokenFile = profileFile;
    studioTokenFile = Object.hasOwn(connection, "tokenFile") ? ownField(connection, "tokenFile") : undefined;
    setOwn(draft, "tokenFile", profileFile);
  }, scoped); } catch (error) { throw profileConfirmation(error, profileName, profilePlane); }
  if (source !== undefined) setOwn(parsed, "connectionSource", source);
  if (profileName !== undefined) {
    setOwn(parsed, "connectionProfile", profileName);
    setOwn(parsed, "profileHomeIsLocal", Object.hasOwn(env, "OMEGA_HOME") || Object.hasOwn(process.env, "OMEGA_HOME"));
  }
  if (profileTokenFile === undefined) return { parsed, env, source };
  // Parsing selects and validates the connection first; consent still precedes all secret I/O.
  try { requireDeployConfirmation(parsed); refuseExistingPullFile(parsed); } catch (error) { throw profileConfirmation(error, profileName, profilePlane); }
  // Strip only ordinary ASCII file padding; Unicode whitespace and UTF-8 decoding errors
  // (replacement characters) must reach the transport grammar, not disappear through trim().
  if (studioTokenFile !== undefined) assertDistinctProfileTokenFiles(studioTokenFile, profileTokenFile);
  const management = await readProfileTokenFile(profileTokenFile, { profileHomes }, true);
  const token = regExpReplace(management.raw, /^[ \t\r\n]+|[ \t\r\n]+$/g, "");
  if (token === "") throw new ProfileTokenFileError("Profile token rule: the token file must not be empty.");
  if (regExpTest(/[^\x21-\x7e]/, token)) {
    throw new ProfileTokenFileError("Profile token rule: the profile token file must contain one non-empty credential without whitespace or control characters.");
  }
  if (studioTokenFile !== undefined) {
    const studio = await readProfileTokenFile(studioTokenFile, { profileHomes }, true);
    if (sameProfileTokenFile(management, studio)) refuseProfileCredentialOverlap();
    // Studio callers trim their file; compare the effective bearers, not file padding.
    const left = Buffer.from(studio.raw.trim()), right = Buffer.from(token);
    if (left.length === right.length && timingSafeEqual(left, right)) refuseProfileCredentialOverlap();
  }
  // The invocation-local overlay keeps even non-enumerable browser preferences without mutating
  // the caller. Drop the path before a legacy handler can reopen or persist the profile secret.
  setOwn(scoped, "OMEGA_CONTROL_PLANE_TOKEN", token);
  return { parsed: { ...parsed, tokenFile: undefined }, env: scoped, source };
}

// Imported last (imports are hoisted) so the cited line numbers above are unchanged: env pull's file check runs before the token read.
import { refuseExistingPullFile } from "./deploy-env-pull.js";
