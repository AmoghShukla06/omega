import { createHash, createPrivateKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import path from "node:path";
import {
  signOmegaSessionReceipt,
  verifyOmegaSessionReceipt,
  type OmegaSessionReceiptApprovalDecision,
  type OmegaSessionReceiptCommand,
  type OmegaSessionReceiptDigest,
  type OmegaSessionReceiptEgressDecision,
  type OmegaSessionReceiptInput,
} from "@omega/core";
import { connectHomeDir } from "./connect/store.js";
import { loadManagedSettings } from "./chat/managed-settings.js";
import { ownField } from "./own-fields.js";

const execFileAsync = promisify(execFile);
const RECEIPT_KEY_FILE = "session-receipt-signing.key";
const DEFAULT_RECEIPT_FILE = ".omega/session-receipt.json";

type ReceiptIo = {
  readonly stdout?: { write(chunk: string): boolean | void };
  readonly stderr?: { write(chunk: string): boolean | void };
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
};

export async function receiptCommand(args: readonly string[], io: ReceiptIo = {}): Promise<number> {
  const command = args[0];
  if (command === "help" || command === "--help" || command === "-h") {
    (io.stdout ?? process.stdout).write(helpText());
    return 0;
  }
  if (command === "verify") return verifyReceipt(args.slice(1), io);
  // A bare `omega receipt`, or one that starts with a flag (`--out r.json`, `--json`), creates a receipt.
  if (command !== undefined && command !== "create" && !command.startsWith("-")) {
    throw new Error(
      `Unknown receipt command: ${command}. Use 'omega receipt' or 'omega receipt verify <file>'.`,
    );
  }
  return createReceipt(args, io);
}

const CREATE_FLAGS = ["--json", "--out", "--events-file", "--mcp-file", "--skill-file"];

async function createReceipt(args: readonly string[], io: ReceiptIo): Promise<number> {
  const unknown = args.filter((arg) => arg.startsWith("--") && !CREATE_FLAGS.includes(arg));
  if (unknown.length > 0)
    throw new Error(
      `Unknown option for omega receipt: ${unknown.join(", ")}. It takes ${CREATE_FLAGS.join(", ")}.`,
    );
  const env = io.env ?? process.env;
  const cwd = path.resolve(io.cwd ?? process.cwd());
  const eventsPath =
    valueAfter(args, "--events-file") ??
    env.OMEGA_SESSION_RECEIPT_EVENTS ??
    path.join(".omega", "session-events.json");
  const events = await readEvidenceFile(path.resolve(cwd, eventsPath));
  const outputPath = path.resolve(cwd, valueAfter(args, "--out") ?? DEFAULT_RECEIPT_FILE);
  const subject = await changedFileSubjects(cwd, outputPath);
  const managedSettings = loadManagedSettings(env);
  const managedSettingsSha256 =
    managedSettings.sourcePath === undefined ? null : await digestFile(managedSettings.sourcePath);
  const input: OmegaSessionReceiptInput = {
    subject,
    predicate: {
      sessionId:
        stringValue(events === undefined ? undefined : ownField(events, "sessionId")) ??
        env.OMEGA_SESSION_ID ??
        "not-recorded",
      generatedAt: new Date().toISOString(),
      commands: commandsFrom(events, env),
      egressDecisions: await egressFrom(events, cwd),
      approvalDecisions: await approvalsFrom(events, cwd),
      models: modelsFrom(events, env),
      mcpServers: await digestFiles(
        fileList(args, env, "--mcp-file", "OMEGA_RECEIPT_MCP_FILES"),
        cwd,
      ),
      skills: await digestFiles(
        fileList(args, env, "--skill-file", "OMEGA_RECEIPT_SKILL_FILES"),
        cwd,
      ),
      managedSettingsSha256,
    },
  };
  const keyFile = path.join(connectHomeDir(env), RECEIPT_KEY_FILE);
  let key: KeyObject;
  try {
    key = await loadOrCreateReceiptKey(keyFile);
  } catch (error) {
    if (!(error instanceof ReceiptKeyUnusableError)) throw error;
    // The path goes to the terminal only, never into a thrown error.
    (io.stderr ?? process.stderr).write(
      `omega receipt: ${error.message}: ${keyFile}\nThe file was left unchanged. Move it aside to create a new key; receipts signed with it keep its old fingerprint.\n`,
    );
    return 1;
  }
  const receipt = signOmegaSessionReceipt(input, key);
  await writeJsonAtomic(outputPath, receipt);

  if (args.includes("--json")) {
    (io.stdout ?? process.stdout).write(
      `${JSON.stringify({ action: "receipt.create", receiptPath: outputPath, keyFingerprint: receipt.signature.keyid, receipt }, null, 2)}\n`,
    );
  } else {
    (io.stdout ?? process.stdout).write(
      `Session receipt written: ${outputPath}\nPublic key fingerprint: ${receipt.signature.keyid}\n`,
    );
  }
  return 0;
}

async function verifyReceipt(args: readonly string[], io: ReceiptIo): Promise<number> {
  const file = valueAfter(args, "--file") ?? positional(args)[0];
  if (file === undefined) throw new Error("Usage: omega receipt verify <receipt.json> [--json]");
  const receiptPath = path.resolve(io.cwd ?? process.cwd(), file);
  const value = JSON.parse(await readFile(receiptPath, "utf8")) as unknown;
  const verification = verifyOmegaSessionReceipt(value);
  if (args.includes("--json")) {
    (io.stdout ?? process.stdout).write(
      `${JSON.stringify({ action: "receipt.verify", receiptPath, ...verification }, null, 2)}\n`,
    );
  } else {
    (io.stdout ?? process.stdout).write(
      verification.ok
        ? `Receipt verified (Ed25519; public key fingerprint ${verification.keyFingerprint})\n`
        : `Receipt verification failed: ${verification.reason ?? "invalid receipt"}\n`,
    );
  }
  return verification.ok ? 0 : 1;
}

/** The uncommitted files of the work tree, without the file this receipt is written to: an earlier receipt there is no change of the work. */
async function changedFileSubjects(
  cwd: string,
  receiptPath: string,
): Promise<OmegaSessionReceiptInput["subject"]> {
  // Git names changed files from the worktree root, raw and NUL-separated (`-z`), whatever directory this runs in.
  const top = (await git(cwd, ["rev-parse", "--show-toplevel"], "\n"))[0] ?? cwd;
  const output = await git(top, ["diff", "-z", "--name-only", "--diff-filter=ACMR", "HEAD", "--"]);
  const untracked = await git(top, ["ls-files", "-z", "--others", "--exclude-standard"]);
  const ownFile = await realpath(receiptPath).catch(() => receiptPath);
  const paths: string[] = [];
  for (const relative of new Set([...output, ...untracked])) {
    const file = path.resolve(top, relative);
    if (file !== receiptPath && (await realpath(file).catch(() => file)) !== ownFile)
      paths.push(relative);
  }
  if (paths.length === 0)
    throw new Error("omega receipt found no changed files in the current git worktree");
  return Promise.all(
    paths.map(async (relative) => ({
      name: relative,
      digest: { sha256: await digestFile(path.resolve(top, relative)) },
    })),
  );
}

async function git(cwd: string, args: readonly string[], separator = "\0"): Promise<string[]> {
  try {
    const result = await execFileAsync("git", args, { cwd, encoding: "utf8" });
    return String(result.stdout).split(separator).filter(Boolean);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`omega receipt could not inspect git: ${message}`);
  }
}

async function digestFile(file: string): Promise<string> {
  return createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
}

async function digestFiles(
  files: readonly string[],
  cwd: string,
): Promise<OmegaSessionReceiptDigest[]> {
  const output: OmegaSessionReceiptDigest[] = [];
  for (const file of [...new Set(files)]) {
    const absolute = path.resolve(cwd, file);
    try {
      output.push({
        name: path.relative(cwd, absolute) || path.basename(absolute),
        sha256: await digestFile(absolute),
      });
    } catch {
      // An explicitly named MCP or skill file that disappeared is not evidence of what was loaded.
    }
  }
  return output;
}

function commandsFrom(
  events: EvidenceFile | undefined,
  env: NodeJS.ProcessEnv,
): OmegaSessionReceiptCommand[] {
  const fromFile = arrayValue(events?.commands).flatMap((item) => {
    if (!isRecord(item) || typeof item.command !== "string" || item.command.trim() === "")
      return [];
    const sandboxMode = stringValue(item.sandboxMode);
    const profile = stringValue(item.profile);
    return [
      {
        command: item.command,
        ...(sandboxMode !== undefined ? { sandboxMode } : {}),
        ...(profile !== undefined ? { profile } : {}),
      },
    ];
  });
  // Without a record of the session's commands the list is empty: this command is not one of them.
  if (fromFile.length > 0 || env.OMEGA_CURRENT_COMMAND === undefined) return fromFile;
  return [
    {
      command: env.OMEGA_CURRENT_COMMAND,
      sandboxMode: env.OMEGA_SANDBOX_MODE ?? "unknown",
      ...(env.OMEGA_PROFILE !== undefined ? { profile: env.OMEGA_PROFILE } : {}),
    },
  ];
}

async function egressFrom(
  events: EvidenceFile | undefined,
  cwd: string,
): Promise<OmegaSessionReceiptEgressDecision[]> {
  const fromFile = egressItems(arrayValue(events?.egressDecisions));
  if (fromFile.length > 0) return fromFile;
  const evidence = await readEvidenceFile(path.resolve(cwd, ".omega/egress-decisions.json"));
  return egressItems(arrayValue(evidence?.egressDecisions));
}

function egressItems(items: readonly unknown[]): OmegaSessionReceiptEgressDecision[] {
  return items.flatMap((item) => {
    if (!isRecord(item)) return [];
    const host = ownField(item, "host");
    const port = ownField(item, "port");
    if (
      typeof host !== "string" ||
      typeof port !== "number" ||
      !Number.isInteger(port) ||
      typeof item.allowed !== "boolean"
    )
      return [];
    const reason = stringValue(item.reason);
    return [
      {
        host,
        port,
        allowed: item.allowed,
        ...(reason !== undefined ? { reason } : {}),
      },
    ];
  });
}

async function approvalsFrom(
  events: EvidenceFile | undefined,
  cwd: string,
): Promise<OmegaSessionReceiptApprovalDecision[]> {
  const fromFile = approvalItems(arrayValue(events?.approvalDecisions));
  if (fromFile.length > 0) return fromFile;
  const audit = await readEvidenceFile(path.resolve(cwd, ".omega/audit-log.json"));
  return approvalItems(arrayValue(audit?.entries));
}

function approvalItems(items: readonly unknown[]): OmegaSessionReceiptApprovalDecision[] {
  return items.flatMap((item) => {
    if (!isRecord(item)) return [];
    const authorization = isRecord(item.authorization) ? item.authorization : item;
    const id = stringValue(item.entryId) ?? stringValue(item.id);
    const decision = stringValue(authorization.decision);
    if (id === undefined || decision === undefined) return [];
    const action = stringValue(authorization.action);
    const resource = stringValue(authorization.resource);
    const recordedAt = stringValue(item.recordedAt);
    return [
      {
        id,
        decision,
        ...(action !== undefined ? { action } : {}),
        ...(resource !== undefined ? { resource } : {}),
        ...(recordedAt !== undefined ? { recordedAt } : {}),
      },
    ];
  });
}

function modelsFrom(events: EvidenceFile | undefined, env: NodeJS.ProcessEnv): string[] {
  const values = [
    ...arrayValue(events?.models).filter((item): item is string => typeof item === "string"),
    ...(env.OMEGA_RECEIPT_MODELS?.split(",") ?? []),
    ...(env.OMEGA_MODEL === undefined ? [] : [env.OMEGA_MODEL]),
    ...(env.OMEGA_MODEL_ID === undefined ? [] : [env.OMEGA_MODEL_ID]),
  ];
  return [...new Set(values.map((item) => item.trim()).filter(Boolean))];
}

function fileList(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  flag: string,
  envName: string,
): string[] {
  return [...valuesAfter(args, flag), ...(env[envName]?.split(",") ?? [])]
    .map((item) => item.trim())
    .filter(Boolean);
}

interface EvidenceFile {
  readonly sessionId?: unknown;
  readonly commands?: unknown;
  readonly egressDecisions?: unknown;
  readonly approvalDecisions?: unknown;
  readonly auditLog?: unknown;
  readonly entries?: unknown;
  readonly models?: unknown;
}

async function readEvidenceFile(file: string): Promise<EvidenceFile | undefined> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as unknown;
    return isRecord(parsed)
      ? (parsed as EvidenceFile)
      : Array.isArray(parsed)
        ? { commands: parsed }
        : undefined;
  } catch {
    return undefined;
  }
}

/** A signing key file that exists but cannot be used. It is never replaced: receipts it signed stay attributable. */
class ReceiptKeyUnusableError extends Error {
  constructor(readonly problem: string) {
    super(`the session receipt signing key ${problem}`);
  }
}

async function loadOrCreateReceiptKey(file: string, create = true): Promise<KeyObject> {
  let pem: string;
  try {
    pem = await readFile(file, "utf8");
  } catch (error) {
    if (!create || (error as NodeJS.ErrnoException).code !== "ENOENT")
      throw new ReceiptKeyUnusableError("cannot be read");
    return await createReceiptKey(file);
  }
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new ReceiptKeyUnusableError("is not a valid private key");
  }
  if (key.type !== "private" || key.asymmetricKeyType !== "ed25519")
    throw new ReceiptKeyUnusableError("is not an Ed25519 private key");
  return key;
}

/** Create the key only where no file exists (`wx`), so a concurrent creator's key is read, never replaced. */
async function createReceiptKey(file: string): Promise<KeyObject> {
  const generated = generateKeyPairSync("ed25519");
  const privatePem = generated.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    await writeFile(file, privatePem, { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch (error) {
    // Something is already there (another creator's key, or a dangling link): read it, never retry the create.
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      return await loadOrCreateReceiptKey(file, false);
    throw error;
  }
  return generated.privateKey;
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp-${process.pid.toString(36)}`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await chmod(temporary, 0o600);
  await rename(temporary, file);
}

function helpText(): string {
  return `omega receipt\n\nCommands:\n  omega receipt [--out <file>] [--events-file <file>] [--mcp-file <file>] [--skill-file <file>] [--json]\n  omega receipt verify <receipt.json> [--json]\n\nCreates a portable in-toto Statement v1 signed by a machine-local Ed25519 key. The receipt holds the digests of the uncommitted files in the git work tree and what the evidence file you give it says; verification needs only the public key embedded in the receipt.\n`;
}

function positional(args: readonly string[]): string[] {
  return args.filter((arg) => !arg.startsWith("--"));
}
function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}
function valuesAfter(args: readonly string[], flag: string): string[] {
  return args.flatMap((arg, index) =>
    arg === flag && args[index + 1] !== undefined ? [args[index + 1]!] : [],
  );
}
function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
