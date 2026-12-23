/**
 * `omega hub run <id>`: run an entry. Keyless by default: the live-model switch is removed from the
 * child's environment and the runner preload installs the network guard, so a scripted model plays.
 * Both modes install the repository's sign-in guard.
 *
 * `--live <vendor:model>` runs the entry on that model with your keys. The keys are checked by NAME:
 * the command prints `set` or `missing`, never a value, and never writes or logs one. With
 * `--env-file`, names are read from the file and the file is handed to the child as Node's own
 * `--env-file`. A community entry asks first ("This runs code from ... on your machine").
 *
 * `--any-model` runs a model the manifest does not list. When the manifest names no key for its vendor,
 * the key checked is the one Omega's own route for that vendor reads (`groq:` reads GROQ_API_KEY); a local
 * server such as Ollama needs none; for a route whose credentials are not one named key (Bedrock's AWS
 * chain, an unknown prefix) nothing is checked and the run says so: the flag means "try anyway".
 *
 * When a Hub blocklist is cached (an earlier registry command fetched one), the folder's digest, and
 * for a copy `omega hub add` made the reference it came from, are checked against it first, with no
 * network: a copy of something the Hub removed is refused wherever it sits.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { BUILTIN_API_KEY_ENV, BUILTIN_PROVIDERS } from "@omega/core";
import { DEFAULT_CAPTIONS, MANIFEST_FILE, filesRootOf, parseEnvExample, readManifest, type HubManifest } from "@omega/hub";
import { keylessEnv, runnerArgv, spawnAttached, withPreload, type HubCheckout } from "./hub-runner.js";
import { checkLocalCopy, type LockRecord } from "./registry/blocklist.js";

export interface HubRunOptions {
  readonly live?: string;
  readonly anyModel: boolean;
  readonly envFile?: string;
  readonly yes: boolean;
  readonly args: readonly string[];
  /** Run a copy the Hub removed for a reason other than a security issue (SPEC §12.2). */
  readonly allowRemoved?: boolean;
}

export interface HubRunIo {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly out: (text: string) => void;
  readonly isTty: boolean;
  readonly confirm: (question: string) => Promise<boolean>;
  readonly spawn?: (args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => Promise<number>;
}

/** The project copy `omega hub add` recorded for `id`: the nearest .omega/hub.lock.json above `cwd`, with its lock entry. */
function lockedCopy(id: string, cwd: string): { dir: string; record: LockRecord } | null {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const lock = path.join(dir, ".omega", "hub.lock.json");
    if (existsSync(lock)) {
      try {
        const record = (JSON.parse(readFileSync(lock, "utf8")) as { entries?: Record<string, LockRecord & { dir?: unknown }> }).entries?.[id];
        if (typeof record?.dir === "string") {
          const copy = path.resolve(dir, record.dir);
          if (existsSync(path.join(copy, MANIFEST_FILE))) return { dir: copy, record };
        }
      } catch {
        // an unreadable lock falls through to the checkout
      }
    }
    if (path.dirname(dir) === dir) return null;
  }
}

/** The entry to run: `./<id>`, else the copy `omega hub add` recorded in the lock, else the checkout's. */
export function locateEntry(id: string, cwd: string, checkout: HubCheckout): { dir: string; label: string; lock?: LockRecord } | null {
  const local = path.join(cwd, id);
  const copy = lockedCopy(id, cwd);
  if (existsSync(path.join(local, MANIFEST_FILE))) return { dir: local, label: `./${id}`, ...(copy && path.resolve(copy.dir) === path.resolve(local) ? { lock: copy.record } : {}) };
  if (copy) return { dir: copy.dir, label: `your copy ./${path.relative(cwd, copy.dir) || "."}`, lock: copy.record };
  const inCheckout = path.join(checkout.hubDir, id);
  if (existsSync(path.join(inCheckout, MANIFEST_FILE))) return { dir: inCheckout, label: `the Omega checkout (${path.basename(checkout.hubDir)}/${id})` };
  return null;
}

export interface KeyStatus {
  readonly name: string;
  readonly set: boolean;
  readonly why?: string;
  readonly get?: string;
}

/**
 * Which of the model's keys are set, by name. `fileNames` are names an `--env-file` gives a non-empty
 * value. Values are only tested for presence; nothing here keeps or prints one.
 */
export function keyStatus(manifest: HubManifest, model: string, env: NodeJS.ProcessEnv, fileNames: ReadonlySet<string> = new Set()): KeyStatus[] {
  const vendor = model.split(":")[0];
  const live = manifest.models.live?.find((item) => item.model === model) ?? manifest.models.live?.find((item) => item.model.split(":")[0] === vendor);
  return (live?.keys ?? []).map((name) => {
    const doc = manifest.keys?.find((key) => key.name === name);
    return { name, set: isKeySet(name, env, fileNames), ...(doc ? { why: doc.why, get: doc.get } : {}) };
  });
}

/** Whether `name` has a non-empty value in the shell or the env file; the value itself is never kept. */
function isKeySet(name: string, env: NodeJS.ProcessEnv, fileNames: ReadonlySet<string>): boolean {
  return fileNames.has(name) || (typeof env[name] === "string" && (env[name] ?? "").trim() !== "");
}

/**
 * For `--any-model` on a vendor the manifest lists no key for: the key Omega's own route for that vendor
 * reads. `keyless` is a local server that needs none (Ollama, LM Studio); `unknown` is a route Omega cannot
 * name one key for (Bedrock reads the AWS credential chain; an unknown prefix has no route).
 */
export function builtinVendorKeys(vendor: string): { readonly kind: "keys"; readonly names: readonly string[] } | { readonly kind: "keyless" } | { readonly kind: "unknown" } {
  const provider = BUILTIN_PROVIDERS.find((item) => item.id === vendor || (item.aliases ?? []).includes(vendor));
  if (provider?.keyless === true) return { kind: "keyless" };
  const name = BUILTIN_API_KEY_ENV[provider?.id ?? vendor];
  return name === undefined ? { kind: "unknown" } : { kind: "keys", names: [name] };
}

/** Names that an env file gives a value (values are read only to test for emptiness). */
export function envFileNames(file: string): Set<string> {
  const { names, valued } = parseEnvExample(readFileSync(file, "utf8"));
  return new Set(names.filter((name) => valued.includes(name)));
}

export async function runCommand(id: string, checkout: HubCheckout, options: HubRunOptions, io: HubRunIo): Promise<number> {
  const located = locateEntry(id, io.cwd, checkout);
  if (!located) {
    io.out(`No hub entry "${id}" in ./${id} or the checkout. See omega hub list.\n`);
    return 3;
  }
  const { manifest } = readManifest(located.dir);
  if (manifest) {
    const blocked = checkLocalCopy({ dir: located.dir, label: located.label, manifest, repoRoot: checkout.repoRoot, ...(located.lock ? { lock: located.lock } : {}) }, io.env, { allowRemoved: options.allowRemoved ?? false });
    if (blocked.text) io.out(blocked.text);
    if (!blocked.proceed) return 1;
  }
  const question = manifest && manifest.author?.kind !== "maintainer" ? `This runs code from ${consentText(located.label)} (by @${consentText(String(manifest.author?.github), CONSENT_NAME_MAX)}) on your machine. Continue?` : undefined;
  return runEntry(located, checkout, options, io, question);
}

/**
 * Run the entry in `located.dir`. `question`, when given, is asked first (and `--yes` answers it); the
 * caller decides who is trusted: the checkout's own entries, or the registry's Official tier.
 */
export async function runEntry(located: { dir: string; label: string }, checkout: HubCheckout, options: HubRunOptions, io: HubRunIo, question?: string): Promise<number> {
  const { out } = io;
  const { manifest, findings } = readManifest(located.dir);
  if (!manifest) {
    out(`${located.label}/${MANIFEST_FILE} cannot be read: ${maskEchoedValue(findings[0]?.message ?? "unknown error")}\n`);
    return 1;
  }
  const nodeSearchDirs: string[] = [];
  for (const start of [io.cwd, ...(process.argv[1] ? [path.dirname(path.resolve(process.argv[1]))] : [])]) {
    for (let dir = path.resolve(start); ; dir = path.dirname(dir)) {
      const candidate = path.join(dir, "node_modules");
      if (existsSync(candidate) && !nodeSearchDirs.includes(candidate)) nodeSearchDirs.push(candidate);
      const parent = path.dirname(dir);
      if (parent === dir) break;
    }
  }
  const existingNodePath = (io.env.NODE_PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of existingNodePath) if (!nodeSearchDirs.includes(dir)) nodeSearchDirs.push(dir);
  const childNodePath = nodeSearchDirs.length > 0 ? { NODE_PATH: nodeSearchDirs.join(path.delimiter) } : {};
  const spawnRun = io.spawn ?? ((args: readonly string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => spawnAttached(args, { ...opts, hubRoot: checkout.repoRoot }));
  if (question !== undefined) {
    if (!options.yes) {
      if (!io.isTty) {
        out(`${question}\nPass --yes to run it without a terminal prompt.\n`);
        return 2;
      }
      if (!(await io.confirm(wrapOutside(`${question} [y/N] `, terminalColumns())))) {
        out("Not run.\n");
        return 1;
      }
    }
  }
  const filesRoot = filesRootOf(checkout.repoRoot, located.dir, manifest);
  const filesEnv: Record<string, string> = filesRoot !== located.dir ? { OMEGA_HUB_FILES: filesRoot } : {};
  if (options.live === undefined) {
    out(`Keyless run of ${consentText(String(manifest.id), CONSENT_NAME_MAX)}. ${consentText(manifest.demo?.caption ?? DEFAULT_CAPTIONS[manifest.models.keyless])}\nRunning ${consentText(located.label)}.\n\n`);
    const args = runnerArgv(manifest.run.keyless, checkout, "keyless", options.args);
    return normalizeExit(await spawnRun(args, { cwd: located.dir, env: keylessEnv(io.env, { ...filesEnv, ...childNodePath }, checkout, (manifest.keys ?? []).map((key) => key.name)) }));
  }

  const model = options.live;
  const listed = (manifest.models.live ?? []).map((item) => item.model);
  if (listed.length === 0) {
    out(`${manifest.id} has no live models (it never calls one), so --live has nothing to run. Run it keyless: omega hub run ${manifest.id}.\n`);
    return 2;
  }
  if (!listed.includes(model)) {
    if (!options.anyModel) {
      out(`${manifest.id} is not written for ${model}. It lists: ${listed.join(", ") || "no live models"}. Pass --any-model to try anyway.\n`);
      return 2;
    }
    out(`Warning: ${manifest.id} was not written for ${model}; its prompts and call budget were set for ${listed.join(", ") || "no live model"}.\n`);
  }
  const refusal = modelRefusal(io.env, model);
  if (refusal !== undefined) {
    out(`${refusal}\n`);
    return 2;
  }
  if (options.envFile !== undefined && !existsSync(path.resolve(io.cwd, options.envFile))) {
    out(`--env-file ${maskEchoedValue(options.envFile)} does not exist.\n`);
    return 2;
  }
  const envFile = options.envFile === undefined ? undefined : path.resolve(io.cwd, options.envFile);
  const fileNames: ReadonlySet<string> = envFile ? envFileNames(envFile) : new Set();
  let statuses = keyStatus(manifest, model, io.env, fileNames);
  const vendor = model.split(":")[0] ?? "";
  if (statuses.length === 0 && !options.anyModel && builtinVendorKeys(vendor).kind !== "keyless") {
    out(`${manifest.id} lists no key for ${vendor} models, so there is no key to check. Use one of: ${listed.join(", ")}.\n`);
    return 2;
  }
  if (statuses.length === 0) {
    // --any-model on a vendor the manifest does not cover, or a listed local server: check the key Omega's own route for it reads.
    const builtin = builtinVendorKeys(vendor);
    if (builtin.kind === "unknown") out(`Omega cannot name the key ${vendor} models read, so it checks none; the run fails if their route finds no credentials.\n`);
    else if (builtin.kind === "keyless") out(`${vendor} models need no key.\n`);
    else statuses = builtin.names.map((name) => ({ name, set: isKeySet(name, io.env, fileNames) }));
  }
  const local = builtinVendorKeys(vendor).kind === "keyless";
  if (statuses.length > 0) {
    out(`Keys for ${model}:\n`);
    for (const status of statuses) {
      out(status.set ? `  ${status.name}  set\n` : `  ${status.name}  missing  (${consentText(status.why ?? "needed by this model").replace(/[.]$/, "")}${status.get ? `; get it at ${consentText(status.get)}` : ""})\n`);
    }
  }
  const missing = statuses.filter((status) => !status.set);
  if (missing.length > 0) {
    out(`Not run: set ${missing.map((status) => status.name).join(", ")} in your shell or an --env-file, then run it again.\n`);
    return 2;
  }
  const maxCalls = manifest.models.maxCalls ?? 2;
  out(`Live run on ${model}, at most ${maxCalls} model calls, ${local ? "on a local server" : "billed to your account"}.\n\n`);
  const argv = manifest.run.live ?? manifest.run.keyless;
  const extra = envFile ? [`--env-file=${envFile}`] : [];
  const args = runnerArgv([argv[0] ?? "node", ...extra, ...argv.slice(1)], checkout, "live", options.args);
  const env: NodeJS.ProcessEnv = withPreload({ ...io.env, ...filesEnv, ...childNodePath, OMEGA_LIVE_MODEL: model, OMEGA_HUB_MAX_CALLS: String(maxCalls) }, checkout.livePreload, checkout.runtimeResolve);
  return normalizeExit(await spawnRun(args, { cwd: located.dir, env }));
}

const normalizeExit = (code: number) => (code === 0 ? 0 : 1);

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskEchoedValue } from "../environment-variable-name.js";
import { modelRefusal } from "../model-policy.js";
import { CONSENT_NAME_MAX, consentText, terminalColumns, wrapOutside } from "../consent-text.js";
