/**
 * The registry side of `omega hub`: `login`, `logout`, `publish`, `status`, and `list`, `search`,
 * `show`, `add` and `run` when they read the Future AGI Hub registry instead of the checkout.
 *
 * Which side a command takes:
 * - `publish`, `status`, `login`, `logout` and `outdated` always use the registry;
 * - `show`, `add` and `run` use it for a `hub:publisher/name[@version]` reference; hub-command.ts
 *   also normalizes qualified publisher/name targets for show and add, but keeps local IDs local;
 * - `new <id> --from hub:publisher/name[@version]` remixes an approved version from the registry;
 * - `list` and `search` use it by default, and `--local` (or `--from`) keeps them on the checkout.
 * Every other command, and every local form, makes no registry request.
 *
 * `add hub:` and registry remix work without an Omega checkout (an installed CLI); `run hub:` and
 * `publish` need one, for the runner and the local checks. Reads are anonymous; during the Hub's rollout a
 * refused anonymous read is asked again with your Hub token, and only ever to the registry this
 * command was pointed at (registry/client.ts, registry/config.ts resolveToken).
 */
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { capabilityPacksCommand } from "../capability-packs-command.js";
import { mcpCommand } from "../mcp-command.js";
import { pluginCommand } from "../plugin-command.js";
import type { HubAddDelegates } from "./hub-add.js";
import type { HubCommandIo } from "./hub-command.js";
import { checkoutRequired, findCheckout, type HubCheckout } from "./hub-runner.js";
import { refreshQuietly } from "./registry/blocklist.js";
import { RegistryClient, RegistryError } from "./registry/client.js";
import { resolveRegistry, resolveToken } from "./registry/config.js";
import { rolloutRefusal } from "./registry/rollout.js";
import { registryAdd, registryRun } from "./registry/install.js";
import { loginCommand, logoutCommand } from "./registry/login.js";
import { outdatedCommand } from "./registry/outdated.js";
import { publishCommand } from "./registry/publish.js";
import { registryList, registryShow } from "./registry/read.js";
import { REF_USAGE, isHubRef, parseHubRef, refProblem } from "./registry/refs.js";
import { registryRemix } from "./registry/remix.js";
import { statusCommand } from "./registry/submissions.js";
import { readStdinBounded } from "../stdin-input.js";

type Parse = (allowed: string[]) => { positional: string[]; values: Map<string, string>; flags: Set<string>; passthrough: string[]; error?: string };

const ALWAYS = new Set(["publish", "status", "login", "logout", "outdated"]);

/** Whether this invocation reads or writes the registry (see the module comment). */
export function usesRegistry(sub: string, rest: readonly string[]): boolean {
  if (ALWAYS.has(sub)) return true;
  const own = rest.includes("--") ? rest.slice(0, rest.indexOf("--")) : rest;
  if (own.includes("--local")) return false;
  if (["show", "add", "run"].includes(sub)) return own.some((arg) => isHubRef(arg)) || own.some((arg) => arg === "--registry" || arg.startsWith("--registry="));
  if (sub === "new") return isHubRef(own.find((arg) => arg.startsWith("--from="))?.slice("--from=".length) ?? (own.includes("--from") ? own[own.indexOf("--from") + 1] : undefined));
  if (sub === "list" || sub === "search") {
    if (own.some((arg) => arg === "--from" || arg.startsWith("--from="))) return false;
    return true;
  }
  return false;
}

async function readAll(): Promise<string> {
  return readStdinBounded(process.stdin);
}

async function promptHidden(question: string): Promise<string> {
  process.stdout.write(question);
  const muted = new Writable({ write: (_chunk, _encoding, done) => done() });
  const rl = createInterface({ input: process.stdin, output: muted, terminal: true });
  try {
    return await rl.question("");
  } finally {
    rl.close();
    process.stdout.write("\n");
  }
}

export async function registryCommand(sub: string, parse: Parse, io: HubCommandIo): Promise<number> {
  const out = io.stdout ?? ((text: string) => void process.stdout.write(text));
  const env = io.env ?? process.env;
  const cwd = io.cwd ?? process.cwd();
  const fetchImpl = io.fetch ?? fetch;
  const needCheckout = (): HubCheckout | null => {
    const found = findCheckout(env, io.repoRoot);
    if ("error" in found) {
      out(checkoutRequired(sub, found.error));
      return null;
    }
    return found;
  };
  const allowed: Record<string, string[]> = {
    login: ["--registry", "--token-stdin", "--token-file"],
    logout: [],
    publish: ["--registry", "--token-file", "--publisher", "--notes", "--wait"],
    status: ["--registry", "--token-file", "--json"],
    list: ["--registry", "--kind", "--tag", "--keyless", "--json"],
    search: ["--registry", "--kind", "--json"],
    show: ["--registry", "--json"],
    add: ["--registry", "--dir", "--install", "--yes", "--force", "--allow-removed"],
    run: ["--registry", "--live", "--any-model", "--env-file", "--yes", "--allow-removed"],
    outdated: ["--registry", "--fix"],
    new: ["--registry", "--from", "--author", "--dir"]
  };
  const parsed = parse(allowed[sub] ?? []);
  if (parsed.error) return 2;
  if (sub === "logout") return logoutCommand(env, out);
  let registry: string;
  try {
    registry = resolveRegistry(parsed.values.get("--registry"), env).url;
  } catch (error) {
    out(`omega hub ${sub}: ${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}\n`);
    return 2;
  }
  if (sub === "login") {
    const tokenFile = parsed.values.get("--token-file");
    return loginCommand({ tokenStdin: parsed.flags.has("--token-stdin"), ...(tokenFile !== undefined ? { tokenFile } : {}) }, {
      registry, fetch: fetchImpl, env, cwd, out, isTty: io.isTty ?? Boolean(process.stdin.isTTY), readStdin: io.readStdin ?? readAll, promptHidden
    });
  }
  const tokenFile = parsed.values.get("--token-file");
  const readToken = resolveToken({ registry, chosen: registry, env, cwd, ...(tokenFile !== undefined ? { tokenFile } : {}) });
  // Shown only when the rollout refuses an anonymous read; a missing or malformed token leaves reads anonymous.
  const publicClient = new RegistryClient(registry, fetchImpl, undefined, "token" in readToken ? readToken.token : undefined);
  const authed = (): RegistryClient | null => {
    const token = readToken;
    if ("error" in token) {
      out(`omega hub ${sub}: ${token.error}\n`);
      return null;
    }
    return new RegistryClient(registry, fetchImpl, token.token);
  };
  const json = parsed.flags.has("--json");
  try {
    if (sub === "status") {
      const client = authed();
      if (!client) return 2;
      await refreshQuietly(publicClient, env);
      return await statusCommand(client, parsed.positional[0], json, out);
    }
    if (sub === "publish") {
      const client = authed();
      const checkout = client ? needCheckout() : null;
      if (!client || !checkout) return 2;
      const [dir] = parsed.positional;
      const publisher = parsed.values.get("--publisher");
      const notes = parsed.values.get("--notes");
      return await publishCommand({ ...(dir !== undefined ? { dir } : {}), ...(publisher !== undefined ? { publisher } : {}), ...(notes !== undefined ? { notes } : {}), wait: parsed.flags.has("--wait") }, {
        client, checkout, cwd, env, out, ...(io.publishCheck ? { checkEntry: io.publishCheck } : {}), ...(io.pollMs !== undefined ? { pollMs: io.pollMs } : {}), ...(io.sleep ? { sleep: io.sleep } : {})
      });
    }
    if (sub === "outdated") return await outdatedCommand({ fix: parsed.flags.has("--fix") }, { cwd, env, out, fetch: fetchImpl, registry });
    if (sub === "new") {
      const [id] = parsed.positional;
      const from = parseHubRef(parsed.values.get("--from") ?? "");
      if (id === undefined || !from) {
        out(`Usage: omega hub new <id> --from ${REF_USAGE}${maskEchoedValue(refProblem(parsed.values.get("--from")))}\n`);
        return 2;
      }
      const author = parsed.values.get("--author");
      return await registryRemix(id, from, { dir: path.resolve(cwd, parsed.values.get("--dir") ?? "."), cwd, ...(author !== undefined ? { author } : {}), ...(io.today ? { today: io.today } : {}) }, { client: publicClient, env, out });
    }
    if (sub === "list" || sub === "search") {
      if (sub === "search" && parsed.positional.length === 0) {
        out("Usage: omega hub search <words> [--registry url]\n");
        return 2;
      }
      const kind = parsed.values.get("--kind");
      const tag = parsed.values.get("--tag");
      await refreshQuietly(publicClient, env);
      out(await registryList(publicClient, { ...(sub === "search" ? { q: parsed.positional.join(" ") } : {}), ...(kind ? { kind } : {}), ...(tag ? { tag } : {}), keyless: parsed.flags.has("--keyless") }, json));
      return 0;
    }
    const [arg] = parsed.positional;
    const ref = arg === undefined ? null : parseHubRef(arg);
    if (!ref) {
      out(`omega hub ${sub} ${maskEchoedValue(arg ?? "")}: name a registry entry as ${REF_USAGE}.${maskEchoedValue(refProblem(arg))} A bare id (without hub:) means the entry in your checkout.\n`);
      return 2;
    }
    if (sub === "show") {
      await refreshQuietly(publicClient, env);
      return await registryShow(publicClient, ref, json, out, env);
    }
    if (sub === "add") {
      const found = findCheckout(env, io.repoRoot);
      const checkout = "error" in found ? null : found;
      const delegates: HubAddDelegates = {
        plugins: io.delegates?.plugins ?? ((args) => pluginCommand(args, { cwd, env })),
        capabilityPacks: io.delegates?.capabilityPacks ?? ((args) => capabilityPacksCommand(args)),
        mcp: io.delegates?.mcp ?? ((args) => mcpCommand(args, { cwd, env }))
      };
      const dir = parsed.values.get("--dir");
      return await registryAdd(ref, { ...(dir !== undefined ? { dir } : {}), install: parsed.flags.has("--install"), yes: parsed.flags.has("--yes"), force: parsed.flags.has("--force"), allowRemoved: parsed.flags.has("--allow-removed") }, {
        client: publicClient, checkout, cwd, env, out, now: io.now ?? (() => new Date().toISOString()), delegates
      });
    }
    const checkout = needCheckout();
    if (!checkout) return 2;
    const live = parsed.values.get("--live");
    const envFile = parsed.values.get("--env-file");
    return await registryRun(ref, { ...(live !== undefined ? { live } : {}), ...(envFile !== undefined ? { envFile } : {}), anyModel: parsed.flags.has("--any-model"), yes: parsed.flags.has("--yes"), allowRemoved: parsed.flags.has("--allow-removed"), args: parsed.passthrough }, {
      client: publicClient, checkout, cwd, env, out, isTty: io.isTty ?? Boolean(process.stdin.isTTY), confirm: io.confirm ?? (async () => false), ...(io.spawn ? { spawn: io.spawn } : {})
    });
  } catch (error) {
    const rollout = rolloutRefusal(error, { registry, identified: publicClient.identified, env, action: "" });
    if (rollout) {
      out(`omega hub ${sub}: ${maskCaughtErrorText(error, rollout.message)}\n`);
      return rollout.code;
    }
    if (error instanceof RegistryError) out(`omega hub ${sub}: ${maskCaughtErrorText(error, error.message)}${maskCaughtErrorText(error, error.fix ? ` ${error.fix}` : "")}\n`);
    else out(`omega hub ${sub}: ${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}\n`);
    return 1;
  }
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedValue } from "../environment-variable-name.js";
