import { randomUUID } from "node:crypto";
import { DeploymentClientError } from "@omega/agent-server";
import { parseDeployArgsWithConnection, type DeployCommandIo } from "./deploy-command.js";
import { createDeployOutputRedactor, type DeployOutputRedactor } from "./deploy-connection-output.js";
import { managementFailure, managementName, openManagementSession } from "./deploy-list.js";
import { ownField, regExpTest } from "./own-fields.js";
import { cutForDisplay } from "./display-cut.js";
import { deployGithubRotateSecretCommand } from "./deploy-github-rotate-secret.js";
import { DeployConfirmationRequired } from "./deploy-confirmation.js";
import { deployProfileConnectionIo, resolveDeployProfileConnection } from "./deploy-profile-connection.js";
/** Every github and previews verb; each has a profile choice in DEPLOY_PROFILE_FALLBACK. */
export const GITHUB_VERBS = ["connect", "status", "disconnect", "repos", "rotate-secret"] as const;
export const PREVIEWS_VERBS = ["list", "get", "rm"] as const;
/** An --idempotency-key that is bad or given to a verb that sends no change: a usage error (exit 2), before the token is read. */
class DeployGithubKeyUsageError extends DeployConfirmationRequired {}
const TARGET = "--control-plane <url> --token-file <path> [--region <name>]";
export function deployGithubHelp(): string[] { return [
  `  omega deploy github connect <owner/repo> ${TARGET} --name <name> [--branch <b>] [--path <p>] [--no-previews] [--installation <id>] [--idempotency-key <key>] [--json]`,
  `  omega deploy github status ${TARGET} --name <name> [--json]`,
  `  omega deploy github disconnect ${TARGET} --name <name> --yes [--idempotency-key <key>] [--json] (also tears down live previews)`,
  `  omega deploy github rotate-secret ${TARGET} --name <name> --yes [--idempotency-key <key>] [--json]`,
  "                     replace the GitHub webhook signing secret: the old secret stops working at once. The new secret is shown once,",
  "                     in the text and in --json; paste it into the repository's GitHub webhook settings right away. One POST with an",
  "                     Idempotency-Key: a fresh UUID, or --idempotency-key <key> (1 to 256 printable characters) to learn whether a failed",
  "                     rotation went through; a used key answers without the secret, so rotate again with a new key to get one.",
  `  omega deploy github repos ${TARGET} [--installation <id>] [--json]`,
  `  omega deploy previews ${TARGET} --name <name> [--json]`,
  `  omega deploy previews get <pr> ${TARGET} --name <name> [--json]`,
  `  omega deploy previews rm <pr> ${TARGET} --name <name> --yes [--idempotency-key <key>] [--json]`
]; }
/** The key that repeats a change whose outcome is unknown (the request was sent; no answer, or the control plane failed). */
function withRetryKey(error: unknown, key: string, check: string): unknown {
  if (!(error instanceof DeploymentClientError) || (!["network", "timeout", "server_error", "unavailable", "invalid_response", "rate_limited"].includes(error.code) && !((ownField(error, "status") ?? 0) >= 500))) return error; // the GitHub route reports a 5xx as "refused"
  return new Error(`${error.message} The change may or may not have been made: check it with ${check}, and if it was not, repeat the same command with --idempotency-key ${key}; a repeat never changes anything twice.`);
}
/** An Idempotency-Key the contract takes: 1 to 256 printable ASCII characters, without spaces at either end. */
function keyText(value: string): string {
  if (value.length > 256 || value.trim() !== value || !regExpTest(/^[\x20-\x7e]+$/, value)) throw new DeployGithubKeyUsageError("--idempotency-key takes 1 to 256 printable ASCII characters, without spaces at either end.");
  return value;
}
/** The server's answer with the key beside it: an object keeps every field; anything else (null for a 204) comes as `result`. */
function withKey(answer: unknown, key: string): unknown {
  return answer !== null && typeof answer === "object" && !Array.isArray(answer) ? { ...(answer as Record<string, unknown>), idempotencyKey: key } : { result: answer, idempotencyKey: key };
}
function keyLine(key: string): string { return `Idempotency-Key  ${key} (repeat with --idempotency-key to retry this same change)`; }
function field(value: unknown, key: string): unknown { return value !== null && typeof value === "object" ? ownField(value as Record<string, unknown>, key) : undefined; }
function items(value: unknown): unknown[] { if (!Array.isArray(value)) throw new Error("Invalid GitHub control-plane response."); return value as unknown[]; }
function positive(value: string, label: string): number { if (!regExpTest(/^[1-9][0-9]*$/, value) || !Number.isSafeInteger(Number(value))) throw new Error(`${label} must be a positive integer.`); return Number(value); }
function statusLines(value: unknown): string[] { return ["connected", "repo", "branch", "path", "previews", "lastCommit", "lastSyncAt", "error"].map((key) => `${key}: ${String(field(value, key) ?? "-")}`); }
function previewLines(value: unknown[]): string[] { return ["pr  state  url  branch  commit  updated  error", ...value.map((row) => ["pr", "state", "url", "branch", "commit", "updatedAt", "error"].map((key) => key === "commit" ? cutForDisplay(String(field(row, key) ?? "-"), 7) : String(field(row, key) ?? "-")).join("  "))]; }
export async function deployGithubCommand(args: readonly string[], io: DeployCommandIo, output: DeployOutputRedactor = createDeployOutputRedactor()): Promise<number> {
  if (args[0] === "github" && args[1] === "rotate-secret") return await deployGithubRotateSecretCommand(args.slice(2), io, output);
  const github = args[0] === "github", action = github ? args[1] : args[1] === undefined || args[1]!.startsWith("--") ? "list" : args[1];
  if (!((github ? GITHUB_VERBS.filter((verb) => verb !== "rotate-secret") : PREVIEWS_VERBS) as readonly string[]).includes(action ?? "")) throw new Error("Choose github connect/status/disconnect/repos/rotate-secret or previews/get/rm.");
  const positional = action === "connect" || action === "get" || action === "rm", value = positional ? args[2] : undefined;
  const flags = new Map<string, string>(), remote: string[] = [], common = ["--control-plane", "--token-file", "--region", "--name", "--json"];
  const allowed = [...common, ...(action === "connect" ? ["--branch", "--path", "--no-previews", "--installation", "--idempotency-key"] : action === "repos" ? ["--installation"] : action === "disconnect" || action === "rm" ? ["--yes", "--idempotency-key"] : [])];
  for (let index = positional ? 3 : github || action !== "list" ? 2 : 1; index < args.length; index++) {
    const arg = args[index]!, equals = arg.indexOf("="), key = equals < 0 ? arg : arg.substring(0, equals), boolean = ["--json", "--yes", "--no-previews"].includes(key);
    if (key === "--idempotency-key" && !allowed.includes(key)) throw new DeployGithubKeyUsageError(`--idempotency-key is for github connect, github disconnect, previews rm and github rotate-secret; omega deploy ${github ? "github" : "previews"} ${action ?? ""} sends no change.`);
    if (!allowed.includes(key) || flags.has(key) || (boolean && equals >= 0)) throw new Error(`Invalid or repeated GitHub/preview option ${key}.`);
    const value = boolean ? "true" : equals < 0 ? args[++index] : arg.substring(equals + 1);
    if (key === "--idempotency-key" && (value === undefined || value === "" || (value.startsWith("--") && equals < 0))) throw new DeployGithubKeyUsageError("--idempotency-key requires a value.");
    if (value === undefined || value === "" || (value.startsWith("--") && !(key === "--idempotency-key" && equals >= 0))) throw new Error(`${key} requires a value.`);
    flags.set(key, value); if (common.includes(key)) remote.push(key, ...(boolean ? [] : [value]));
  }
  if (action === "connect" && (value === undefined || !regExpTest(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/, value))) throw new Error("GitHub repository must be owner/repo.");
  const pr = action === "get" || action === "rm" ? positive(value ?? "", "pr") : undefined, installation = flags.has("--installation") ? positive(flags.get("--installation")!, "--installation") : undefined;
  const sourcePath = flags.get("--path") ?? ".";
  if (sourcePath.startsWith("/") || sourcePath.includes("..") || sourcePath.includes("\\")) throw new Error("--path must be relative, without '..', a leading slash or backslash.");
  const suppliedKey = flags.has("--idempotency-key") ? keyText(flags.get("--idempotency-key")!) : undefined;
  const changes = action === "connect" || action === "disconnect" || action === "rm", key = !changes ? undefined : suppliedKey ?? `omega-${action === "rm" ? "preview" : "github"}-${randomUUID()}`;
  const removal = action === "disconnect" || action === "rm";
  const confirmation = removal && !flags.has("--yes") ? new DeployConfirmationRequired("Removal requires --yes; disconnect also tears down all live previews.") : undefined;
  // The connection is the active profile's when nothing else selects one. --name and the --yes refusal (exit 2) follow
  // it, before the token is read, so a profile-sourced refusal names that profile and host.
  const connection = await resolveDeployProfileConnection((fallback, scopedEnv) => {
    let draft;
    try { draft = parseDeployArgsWithConnection(["list", ...remote], process.cwd(), scopedEnv, fallback); }
    catch (error) { throw githubConnectionError(github, action!, error); }
    if (action !== "repos") managementName(draft);
    if (confirmation !== undefined) throw confirmation;
    return draft;
  }, io.env, `${github ? "github" : "previews"} ${action ?? ""}`);
  const parsed = connection.parsed, name = action === "repos" ? undefined : managementName(parsed);
  const session = openManagementSession(parsed, deployProfileConnectionIo(connection, io, output, action === "connect" || removal), output);
  let sent = false;
  try {
    const client = session.client; if (client.github === undefined) throw new Error("This deployment client does not support GitHub sources or previews.");
    const id = name === undefined ? undefined : (await session.find(name)).id;
    if (action === "connect" || action === "repos") {
      const installations = installation === undefined || action === "repos" ? items(await client.github("installations")) : [{ installationId: installation }];
      const catalog: { installation: unknown; installationId: number; repos: unknown[] }[] = [];
      for (const entry of installations) {
        const rawId = field(entry, "installationId"); if (typeof rawId !== "number" || !Number.isSafeInteger(rawId) || rawId <= 0) throw new Error("Invalid installation id in GitHub response.");
        if (installation !== undefined && rawId !== installation) continue;
        const repos: unknown[] = [], seen = new Set<string>(); let cursor: string | undefined;
        for (let page = 0; page < 20; page++) {
          const result = await client.github("repos", { installation: rawId, ...(cursor === undefined ? {} : { cursor }) }); repos.push(...items(Array.isArray(result) ? result : field(result, "items")));
          const next = field(result, "nextCursor"); if (next === undefined) break;
          if (page === 19) throw new Error("GitHub repositories exceed 20 pages; narrow the installation's repository access and retry.");
          if (typeof next !== "string" || next === "" || seen.has(next)) throw new Error("Invalid GitHub repository cursor."); seen.add(next); cursor = next;
        }
        catalog.push({ installation: entry, installationId: rawId, repos });
      }
      if (action === "repos") {
        if (installation !== undefined && catalog.length === 0) throw new Error("installation_not_found: choose an installation from omega deploy github repos.");
        session.emit(catalog, catalog.flatMap((entry) => [`installation ${entry.installationId} ${String(field(entry.installation, "account") ?? "-")}`, ...entry.repos.map((repo) => `  ${String(field(repo, "repo"))}  ${String(field(repo, "defaultBranch"))}`)])); return 0;
      }
      // GitHub owner and repo names are case-insensitive; the PUT sends the name as GitHub spells it.
      const sameRepo = (repo: unknown) => { const name = field(repo, "repo"); return typeof name === "string" && name.toLowerCase() === value!.toLowerCase(); };
      const matches = catalog.filter((entry) => entry.repos.some(sameRepo));
      if (matches.length === 0) throw new Error(installation === undefined ? "github_app_not_installed: install the GitHub App for this repository, grant it repository access, then retry." : "repo_not_accessible: grant this installation access to the repository.");
      if (matches.length > 1) throw new Error(`Choose --installation; matching installations: ${matches.map((entry) => entry.installationId).join(", ")}.`);
      const match = matches[0]!, repo = match.repos.find(sameRepo), branch = flags.get("--branch") ?? field(repo, "defaultBranch");
      if (typeof branch !== "string" || branch === "") throw new Error("Invalid repository defaultBranch; supply --branch.");
      sent = true;
      const result = await client.github("source", { id: id!, method: "PUT", idempotencyKey: key!, body: { installationId: match.installationId, repo: String(field(repo, "repo")), branch, path: sourcePath, previews: !flags.has("--no-previews") } });
      session.emit(withKey(result, key!), [...statusLines(result), keyLine(key!)]); return 0;
    }
    const remove = action === "disconnect" || action === "rm"; sent = remove;
    const result = await client.github(github ? "source" : "previews", { id: id!, method: remove ? "DELETE" : "GET", ...(key === undefined ? {} : { idempotencyKey: key }), ...(pr === undefined ? {} : { pr }) });
    if (remove) { session.emit(withKey(result, key!), [github ? "Disconnected GitHub; live previews are torn down too." : `Preview ${pr} teardown accepted.`, keyLine(key!)]); return 0; }
    session.emit(result, github ? statusLines(result) : previewLines(action === "get" ? [result] : items(result))); return 0;
  } catch (error) { const body = field(error, "githubBody"); if (parsed.json && body !== undefined) session.emit(body, []); throw managementFailure(sent && key !== undefined ? withRetryKey(error, key, github ? `omega deploy github status --name ${name ?? "<name>"}` : `omega deploy previews --name ${name ?? "<name>"}`) : error); }
}

function githubUsage(github: boolean, action: string): string {
  if (github) {
    switch (action) {
      case "connect": return `omega deploy github connect <owner/repo> ${TARGET} --name <name> [--branch <b>] [--path <p>] [--no-previews] [--installation <id>] [--idempotency-key <key>] [--json]`;
      case "status": return `omega deploy github status ${TARGET} --name <name> [--json]`;
      case "disconnect": return `omega deploy github disconnect ${TARGET} --name <name> --yes [--idempotency-key <key>] [--json]`;
      default: return `omega deploy github repos ${TARGET} [--installation <id>] [--json]`;
    }
  }
  switch (action) {
    case "get": return `omega deploy previews get <pr> ${TARGET} --name <name> [--json]`;
    case "rm": return `omega deploy previews rm <pr> ${TARGET} --name <name> --yes [--idempotency-key <key>] [--json]`;
    default: return `omega deploy previews ${TARGET} --name <name> [--json]`;
  }
}

function githubConnectionError(github: boolean, action: string, error: unknown): unknown {
  const message = error instanceof Error ? error.message : String(error);
  if (!message.startsWith("omega deploy list")) return error;
  const label = github ? `omega deploy github ${action}` : action === "list" ? "omega deploy previews" : `omega deploy previews ${action}`;
  return new Error(`${label} needs a control plane: ${githubUsage(github, action)}`);
}
