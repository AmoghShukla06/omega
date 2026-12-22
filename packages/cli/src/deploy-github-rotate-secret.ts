// `omega deploy github rotate-secret`: replace a deployment's GitHub webhook signing secret on an EE control plane (the
// customer contract's rotateWorkspaceDeploymentGithubSecret, POST /workspace/deployments/{id}/source/github/webhook-secret).
// Every argument is checked before the token is read or any request is made (exit 2); the rotation needs --yes, since the
// old secret stops working at once. ONE POST, never retried, with an Idempotency-Key: a fresh UUID, or --idempotency-key.
// The new secret is the user's own: it is printed once, in the text and in --json. Under the CLI's stdout boundary an
// unreadable connect store makes the boundary mask every candidate run, which a real secret is; so the command refuses
// (exit 1) BEFORE any request when the boundary reports the store unreadable, rather than rotate and lose the secret.
// A replay of a key answers without the secret (the contract's replayOmits), and the command says so.
import { randomUUID } from "node:crypto";
import { DeploymentClientError, type DeploymentGithubSecretRotation } from "@omega/agent-server";
import { parseDeployArgsWithConnection, type DeployArgs, type DeployCommandIo } from "./deploy-command.js";
import { DeployConfirmationRequired } from "./deploy-confirmation.js";
import { createDeployOutputRedactor, type DeployOutputRedactor } from "./deploy-connection-output.js";
import { managementFailure, managementName, openManagementSession } from "./deploy-list.js";
import { cutForDisplay } from "./display-cut.js";
import { ownField, regExpTest } from "./own-fields.js";
import { deployProfileConnectionIo, resolveDeployProfileConnection } from "./deploy-profile-connection.js";
import { sharedStoreState } from "./output-mask-stream.js";
import { ProfileTokenFileError } from "./profile-token-file.js";

const CONNECTION = ["--control-plane", "--token-file", "--region", "--name"];
const ALLOWED = [...CONNECTION, "--json", "--yes", "--idempotency-key"];
const USAGE = "omega deploy github rotate-secret --control-plane <url> --token-file <path> [--region <name>] --name <name> --yes [--idempotency-key <key>] [--json]";

/** An argument refusal, before the token is read or any request is made: the command exits 2. */
export class DeployGithubSecretUsageError extends Error {}

function usageError(message: string): DeployGithubSecretUsageError {
  return new DeployGithubSecretUsageError(`${message} Usage: ${USAGE}`);
}

/** `args` are the words after `omega deploy github rotate-secret`. */
export async function deployGithubRotateSecretCommand(
  args: readonly string[], io: DeployCommandIo, output: DeployOutputRedactor = createDeployOutputRedactor()
): Promise<number> {
  try {
    return await rotateSecret(args, io, output);
  } catch (error) {
    if (!(error instanceof DeployGithubSecretUsageError)) throw error;
    io.printError(output.text(error.message));
    return 2;
  }
}

async function rotateSecret(args: readonly string[], io: DeployCommandIo, output: DeployOutputRedactor): Promise<number> {
  const remote: string[] = [], seen = new Set<string>();
  let yes = false, supplied: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!arg.startsWith("-")) throw usageError(`omega deploy github rotate-secret takes no positional argument; got ${JSON.stringify(cutForDisplay(arg, 40, "…"))}.`);
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = equals > 0 ? arg.split("=", 1)[0]! : arg;
    if (!ALLOWED.includes(flag)) throw usageError(`Unknown omega deploy github rotate-secret option ${JSON.stringify(cutForDisplay(flag, 40, "…"))}.`);
    if (seen.has(flag)) throw usageError(`${flag} is given more than once.`);
    seen.add(flag);
    if (flag === "--json" || flag === "--yes") {
      if (equals > 0) throw usageError(`${flag} takes no value.`);
      if (flag === "--yes") yes = true; else remote.push(flag);
      continue;
    }
    const value = equals > 0 ? arg.substring(equals + 1) : args[++index];
    // An explicit --flag=value may start with "--" (a key such as --retry-1); a following option is still no value.
    if (value === undefined || value === "" || (value.startsWith("--") && equals < 0)) throw usageError(`${flag} requires a value.`);
    if (flag === "--idempotency-key") supplied = value; else remote.push(flag, value);
  }
  const key = supplied === undefined ? randomUUID() : keyText(supplied);
  const confirmation = yes ? undefined
    : new DeployConfirmationRequired("omega deploy github rotate-secret replaces the deployment's GitHub webhook secret: the old secret stops working at once, " +
      "and GitHub deliveries fail their signature check until the new one is pasted into the repository's webhook settings. Repeat with --yes to confirm.");
  // The connection options and --name are arguments too: their refusals exit 2 like the rest. The connection is the
  // active profile's when nothing else selects one; a profile rule's refusal (exit 2) is printed as it is. The --yes
  // refusal follows them, still before the token is read, so it can name a profile connection.
  const connection = await resolveDeployProfileConnection((fallback, scopedEnv) => {
    let draft: DeployArgs;
    try { draft = parseDeployArgsWithConnection(["list", ...remote], process.cwd(), scopedEnv, fallback); managementName(draft); }
    catch (error) { throw error instanceof ProfileTokenFileError ? error : rotateSecretConnectionError(error); }
    if (confirmation !== undefined) throw confirmation;
    return draft;
  }, io.env, "github rotate-secret");
  const parsed = connection.parsed, name = managementName(parsed);
  const session = openManagementSession(parsed, deployProfileConnectionIo(connection, io, output, true), output);
  const client = session.client;
  if (client.rotateGithubSecret === undefined) throw new Error("This deployment client does not support rotating the GitHub webhook secret.");
  // The boundary's own state, never a private store read; no boundary installed (a direct call) leaves behaviour unchanged.
  if (sharedStoreState()[0]?.().unreadable === true) {
    io.printError("Nothing was rotated and no request was sent: the saved connection store (connect.json) cannot be read, so the new secret would print masked and be lost. Fix or move connect.json, then run this command again.");
    return 1;
  }
  const found = await session.find(name);
  let rotation: DeploymentGithubSecretRotation;
  try { rotation = await client.rotateGithubSecret(found.id, { idempotencyKey: key }); }
  catch (error) { throw rotateFailure(error, name, key, parsed); }
  session.emit({ deployment: { id: found.id, name: found.name }, ...rotation }, rotationLines(name, rotation));
  return 0;
}

/** An Idempotency-Key the contract takes: 1 to 256 printable ASCII characters, without spaces at either end. */
function keyText(value: string): string {
  if (value.length > 256 || value.trim() !== value || !regExpTest(/^[\x20-\x7e]+$/, value)) {
    throw usageError("--idempotency-key takes 1 to 256 printable ASCII characters, without spaces at either end.");
  }
  return value;
}

function rotationLines(name: string, rotation: DeploymentGithubSecretRotation): string[] {
  const secret = ownField(rotation, "secret");
  if (rotation.created && typeof secret === "string") {
    // Shown as given when it is printable ASCII; otherwise as a JSON string, so a control character never reaches the
    // terminal and nothing of the secret is dropped (--json carries it as given).
    const plain = regExpTest(/^[\x21-\x7e]+$/, secret);
    return [
      `Rotated the GitHub webhook secret for ${name}. The old secret has stopped working.`,
      plain ? "New webhook secret (shown once; it is not shown again):"
        : "New webhook secret, shown once as a JSON string because it holds characters outside printable ASCII (paste the text between the quotes, unescaped):",
      `  ${plain ? secret : JSON.stringify(secret)}`,
      `Paste it into the repository's GitHub webhook settings now (Settings > Webhooks > ${rotation.url === "" ? "the deployment's webhook" : `the webhook for ${rotation.url}`} > Secret), then save.`,
      "Until then GitHub deliveries fail their signature check.",
      `Idempotency-Key ${rotation.idempotencyKey}.`
    ];
  }
  return [
    `That Idempotency-Key (${rotation.idempotencyKey}) was already used for ${name}, so this is the first rotation's answer: nothing rotated now.`,
    "The secret was shown when that rotation first ran and is not shown again.",
    `If you no longer have it, rotate again with a new key (leave out --idempotency-key): omega deploy github rotate-secret --name ${name} --yes with the same connection.`,
    `Webhook URL: ${rotation.url}`
  ];
}

/** A refusal in this route's words (the contract's codes, then its statuses); anything else as other management verbs report it. */
function rotateFailure(error: unknown, name: string, key: string, parsed: DeployArgs): unknown {
  if (!(error instanceof DeploymentClientError)) return error;
  const status = ownField(error, "status"), code = error.serverCode, after = error.retryAfterSeconds;
  const label = `HTTP ${typeof status === "number" ? status : "?"}${code === null ? "" : `, ${code}`}`;
  const later = after === null ? "later" : `in ${after} s`;
  switch (code) {
    case "role_forbidden": return new Error(`Only workspace owners and admins may rotate the GitHub webhook secret (${label}); ask one to run it.`);
    case "workspace_scope_denied": return new Error(`This token's account is not a current member of the workspace (${label}); use a token for a member, or ask an owner to add the account.`);
    case "deployment_busy": return new Error(`Another GitHub source change on ${name} is running (${label}); nothing was rotated. Try again shortly.`);
    case "limit_reached": return new Error(`${name} has used all 1000 webhook-secret rotations its deployment record allows (${label}); nothing was rotated, and the current secret stays in force. Reconnecting the source does not reset the count.`);
    case "bundle_too_large": return new Error(`The control plane refused the request as too large (${label}); nothing was rotated. Try again; if it repeats, report it with the request id.`);
    case "github_rate_limited": return new Error(`GitHub rate-limited the control plane (${label}). Try again ${later} with --idempotency-key ${key}: if this rotation went through after all, that answer says so.`);
    case "egress_refused": return new Error(`The control plane could not reach GitHub (${label}). Try again ${later} with --idempotency-key ${key}: if this rotation went through after all, that answer says so.`);
  }
  if (status === 404) {
    return new Error(`${name} has no GitHub source connected (${label}), or its repository or branch is gone. Connect one with omega deploy github connect <owner/repo> first; omega deploy github status shows the source.`);
  }
  if (status === 400 && code !== "wrong_region") {
    return new Error(`The control plane refused the rotation (${label}): ${name}'s GitHub source is not valid for it. Check it with omega deploy github status --name ${name}.`);
  }
  if (status === 429) return new Error(`Too many requests (${label}); nothing was rotated. Try again ${later}; repeating with --idempotency-key ${key} is safe.`);
  if (error.code === "network" || error.code === "timeout" || error.code === "invalid_response" || (typeof status === "number" && status >= 500)) {
    return new Error(`${error.message} The rotation may have been applied. Repeat with --idempotency-key ${key} to find out without rotating twice: ` +
      "if it was applied, the answer says the key was used and cannot show that secret again, so then rotate once more with a new key (leave out --idempotency-key).");
  }
  return managementFailure(error, parsed);
}

function rotateSecretConnectionError(error: unknown): DeployGithubSecretUsageError {
  const message = error instanceof Error ? error.message : String(error);
  return message.startsWith("omega deploy list") ? new DeployGithubSecretUsageError(`omega deploy github rotate-secret needs a control plane: ${USAGE}`) : usageError(message);
}
