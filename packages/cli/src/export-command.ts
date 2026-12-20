import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { regExpReplace, regExpTest } from "./own-fields.js";
import { archiveManifest, boundedFile, fetchAgentArchive } from "./export-archive.js";
import { collectExportSkills, type ExportSkill } from "./skill-export.js";

const SECRET_KEY = /(token|secret|password|passwd|credential|api[-_]?key|authorization|cookie|private[-_]?key|connector)/iu;
// Credential values by shape: key=value assignments, provider key prefixes, bearer tokens, PEM private keys, Google API keys.
const SECRET_VALUE = new RegExp(`${SECRET_KEY.source}\\s*(?:[:=]|\\bis\\s)|(?:sk|ghp|gho|ghs|xox[abp])[-_][A-Za-z0-9]{16,}|Bearer\\s+\\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----|AIza[0-9A-Za-z_-]{35}|AKIA[0-9A-Z]{16}`, "iu");
const NOT_CARRIED = [
  { item: "Connected apps and credentials", reason: "Never exported. Connect the apps again in the workspace you import into." },
  { item: "Per-tool Auto / Ask / Deny settings", reason: "They name tools of connections that do not travel with the agent." },
  { item: "Skills", reason: "Skills belong to the original workspace's library." },
  { item: "Memory and history from the original workspace", reason: "They describe people and work in the workspace it came from." },
  { item: "Run history", reason: "Runs and their receipts stay where they happened." }
];
const PROVIDER_KEYS: Readonly<Record<string, string>> = { openai: "OPENAI_API_KEY", anthropic: "ANTHROPIC_API_KEY", google: "GOOGLE_API_KEY", gemini: "GOOGLE_API_KEY", mistral: "MISTRAL_API_KEY", groq: "GROQ_API_KEY", xai: "XAI_API_KEY", cohere: "COHERE_API_KEY" };
const ownField = (value: Record<string, unknown>, key: string): unknown => Object.hasOwn(value, key) ? value[key] : undefined;
function refuse(message: string): never { throw new Error(`omega export: ${message}`); }
function record(value: unknown, allowed: readonly string[], required: readonly string[] = allowed): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) refuse("Expected an object.");
  const result = value as Record<string, unknown>;
  if (Object.keys(result).some((key) => !allowed.includes(key)) || required.some((key) => !Object.hasOwn(result, key))) refuse("Unknown or missing archive field.");
  return result;
}
function list(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) refuse(`Expected a list of at most ${max} entries.`);
  return value;
}
function text(value: unknown, max: number, prose = false): string {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value, "utf8") > max || regExpTest(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u, value)) refuse("Invalid archive text.");
  if (regExpTest(SECRET_VALUE, value)) refuse("Authored text looks like a credential; remove it before export.");
  return value;
}
function scan(value: unknown): void {
  if (typeof value === "string" && regExpTest(SECRET_VALUE, value)) refuse("Credential-looking text is not exportable.");
  if (Array.isArray(value)) { value.forEach(scan); return; }
  if (value !== null && typeof value === "object") for (const [key, child] of Object.entries(value)) {
    if (regExpTest(SECRET_KEY, key)) refuse("Credential-looking keys are not exportable.");
    scan(child);
  }
}
function definition(file: string) {
  const fd = openSync(file, "r"), bytes = Buffer.alloc(256 * 1024 + 1); let size = 0;
  try {
    if (!fstatSync(fd).isFile()) refuse("Definition must be a regular file.");
    while (size < bytes.length) { const count = readSync(fd, bytes, size, bytes.length - size, null); if (!count) break; size += count; }
  } finally { closeSync(fd); }
  if (size === bytes.length) refuse("Definition exceeds 256 KiB.");
  return parseDefinition(bytes.subarray(0, size));
}
function parseDefinition(bytes: Buffer) {
  if (bytes.length > 256 * 1024) refuse("Definition exceeds 256 KiB.");
  // A parse error quotes the input it failed on; refuse with a fixed message instead.
  let raw: unknown;
  try { raw = JSON.parse(bytes.toString("utf8")); } catch { return refuse("Invalid agent definition JSON."); }
  scan(raw);
  const manifest = record(raw, ["schemaVersion", "exportedAt", "agent", "notCarried"], ["schemaVersion", "agent"]);
  if (ownField(manifest, "schemaVersion") !== "omega-workforce-agent/v1") refuse("Unsupported archive schemaVersion.");
  const exportedAt = ownField(manifest, "exportedAt");
  if (exportedAt !== undefined && typeof exportedAt !== "string") refuse("exportedAt must be text.");
  const a = record(ownField(manifest, "agent"), ["name", "role", "purpose", "responsibilities", "workMode", "examples", "modelId", "unattended"], ["name", "role", "purpose", "responsibilities", "workMode"]);
  const workMode = ownField(a, "workMode"), unattended = ownField(a, "unattended");
  if (workMode !== "on_demand" && workMode !== "always_on") refuse("Invalid workMode.");
  if (unattended !== undefined && typeof unattended !== "boolean") refuse("unattended must be boolean.");
  const name = text(ownField(a, "name"), 200), role = text(ownField(a, "role"), 200), purpose = text(ownField(a, "purpose"), 4_000);
  const responsibilities = list(ownField(a, "responsibilities"), 64).map((value) => text(value, 1_000));
  const exampleValue = ownField(a, "examples");
  const examples = list(exampleValue === undefined ? [] : exampleValue, 16).map((value) => {
    const pair = record(value, ["prompt", "response"]);
    return `User: ${text(ownField(pair, "prompt"), 2_000)}\nAssistant: ${text(ownField(pair, "response"), 2_000)}`;
  });
  const modelId = ownField(a, "modelId"), omitted = ownField(manifest, "notCarried");
  const notCarried = list(omitted === undefined ? NOT_CARRIED : omitted, 64).map((value) => {
    const entry = record(value, ["item", "reason"]);
    return `- ${text(ownField(entry, "item"), 1_000, true)}: ${text(ownField(entry, "reason"), 4_000, true)}`;
  });
  return { name, instructions: [role, purpose, ...responsibilities, ...examples].join("\n\n"), model: modelId === undefined ? undefined : text(modelId, 256), notCarried };
}
function checkTarget(out: string): boolean {
  for (let current = path.dirname(out); ; current = path.dirname(current)) {
    const stat = lstatSync(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) refuse("Output parents must be existing real directories.");
    if (current === path.dirname(current)) break;
  }
  let stat: ReturnType<typeof lstatSync>;
  try { stat = lstatSync(out); } catch (error) {
    if (error !== null && typeof error === "object" && ownField(error as Record<string, unknown>, "code") === "ENOENT") return false;
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory() || readdirSync(out).length) refuse("Output must be an absent or empty real directory; nothing is overwritten.");
  return true;
}
export function exportHelp(): string {
  return "omega export --definition <omega-agent.json> --out <dir> [--with-skills] [--json]\nOr: omega export --archive <omega-agent.zip> --out <dir> [--with-skills] [--json]\nOr: omega export --server <url> --agent <id> --token-file <path> --out <dir> [--with-skills] [--json]\nCreate a runnable native Studio project from an agent archive manifest. Choose exactly one source.\n--with-skills copies workspace SKILL.md folders and reviewed learned skills into .omega/skills.\n--out must be absent or empty, with existing non-symlink parents.\n--json reports output paths and the keyless default model; export never reads model credentials.\nUse --help or -h for help. Next: cd into the output and run omega dev.";
}
export interface ExportCommandIo {
  print(line: string): void;
  readonly cwd?: string;
}
export function exportCommand(args: readonly string[], io: ExportCommandIo = { print: (line) => process.stdout.write(`${line}\n`) }): number | Promise<number> {
  if (args.includes("--help") || args.includes("-h")) { io.print(exportHelp()); return 0; }
  const options = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (!["--definition", "--archive", "--server", "--agent", "--token-file", "--out", "--json", "--with-skills"].includes(flag) || options.has(flag)) refuse(exportHelp());
    const value = flag === "--json" || flag === "--with-skills" ? "true" : args[++i];
    if (!value?.trim() || value.startsWith("--")) refuse(exportHelp());
    options.set(flag, value);
  }
  const input = options.get("--definition"), archive = options.get("--archive"), server = options.get("--server"), agent = options.get("--agent"), token = options.get("--token-file"), target = options.get("--out");
  if (!target || Number(!!input) + Number(!!archive) + Number(!!server) !== 1 || (server ? !agent || !token : !!agent || !!token)) refuse(exportHelp());
  const render = (a: ReturnType<typeof definition>) => writeProject(a, target, options, io, io.cwd ?? process.cwd());
  if (server) return fetchAgentArchive(server, agent!, token!).then((bytes) => render(parseDefinition(bytes)));
  return render(archive ? parseDefinition(archiveManifest(boundedFile(archive, 8 * 1024 * 1024))) : definition(input!));
}
function writeProject(a: ReturnType<typeof definition>, target: string, options: Map<string, string>, io: ExportCommandIo, workspaceRoot: string): number {
  const out = path.resolve(target), existing = checkTarget(out);
  const id = regExpReplace(regExpReplace(a.name.toLowerCase(), /[^a-z0-9]+/gu, "-"), /^-|-$/gu, "").slice(0, 60) || "agent";
  const vendor = a.model?.split(":")[0] ?? "", key = ownField(PROVIDER_KEYS, vendor);
  const providerKey = typeof key === "string" ? key : undefined, echoFallback = a.model !== "echo";
  const withSkills = options.has("--with-skills");
  const skills: readonly ExportSkill[] = withSkills ? collectExportSkills(workspaceRoot) : [];
  const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  const source = [
    'import { agent as defineAgent, createOmega, InMemoryTraceSink } from "@omega/core";',
    `const configured = ${JSON.stringify(a.model ?? "echo")};`,
    `const providerKey = ${JSON.stringify(providerKey ?? "")};`,
    'const hasKey = providerKey !== "" && Object.hasOwn(process.env, providerKey) && Boolean(process.env[providerKey]);',
    'const override = Object.hasOwn(process.env, "OMEGA_EXPORT_MODEL") ? process.env.OMEGA_EXPORT_MODEL : undefined;',
    'const model = override ?? (configured === "echo" || hasKey ? configured : "echo");',
    `export const agent = defineAgent({ id: ${JSON.stringify(id)}, name: ${JSON.stringify(a.name)}, instructions: ${JSON.stringify(a.instructions)}, model, tools: [], skills: [] });`,
    'export const app = createOmega({ agents: [agent], trace: new InMemoryTraceSink() });', ""
  ].join("\n");
  const warning = 'Without OMEGA_EXPORT_MODEL or a usable model key, the exported agent runs on the "echo" stand-in model, which only echoes input, until OMEGA_EXPORT_MODEL or a real model key is set, so its output must not be read as the agent\'s.';
  const notCarried = withSkills ? a.notCarried.filter((entry) => !entry.startsWith("- Skills:")) : a.notCarried;
  const skillGuidance = withSkills
    ? [`${skills.length} workspace and reviewed learned skill${skills.length === 1 ? "" : "s"} copied to .omega/skills/.`, "They remain plain SKILL.md guidance files and carry no tools or permissions."]
    : [];
  const fidelity = withSkills
    ? "Tools/connectors, skill revisions, historical memory, sharing, environment bindings, deployment state and EE approval/budget behavior are not recreated. The copied skills are guidance files; the generated agent's tools and inline skills remain empty."
    : "Tools/connectors, skill content and revisions, historical memory, sharing, environment bindings, deployment state and EE approval/budget behavior are not recreated. Tools and skills are explicitly empty.";
  const readme = [
    `# ${a.name}`, "", a.instructions, "", ...(echoFallback ? [warning, ""] : []), ...skillGuidance,
    "## Provision separately", "",
    "Use Node >=22.18 and a separately installed or built compatible Omega CLI with its runtime dependencies; no publicly installable package version is assumed.",
    "For Studio TypeScript, @omega/core must be resolvable from this generated project. A global CLI installation alone does not provide that dependency setup.",
    "Export provides no dependency installer or lockfile, no Docker/Compose generation, and no fresh-machine portability or standalone Studio bootstrap.",
    "Configure the destination model/provider and supply its local credentials for meaningful model execution. Set provider keys in your shell or choose OMEGA_EXPORT_MODEL explicitly.",
    ".env.example contains names only and is not loaded automatically. Unknown provider prefixes require OMEGA_EXPORT_MODEL.", "",
    "## Fidelity limits", "", "Left out on purpose:", ...notCarried,
    "Schedules/triggers, channel subscriptions and per-tool Auto / Ask / Deny policy are not carried, even when an older archive does not list them above.",
    fidelity,
    "Echo is deterministic transport/runtime validation only: it does not obey the authored instructions or prove meaningful model behavior. This is not full Fleet parity.", "",
    "## Headless echo smoke", "",
    "omega.smoke.agent.json is a separate, closed-capability JSON companion, always using echo. It does not import agent.ts; the built CLI supplies runtime dependencies, not the export directory.",
    "First export into a fresh temporary directory outside any repository. Use that clean directory as cwd, an isolated HOME and an allowlisted environment; do not copy ambient credentials or capability/config files into it.",
    "Replace the absolute Node and built CLI paths below with your compatible local installation. Run this single smoke with no --backend or --mcp; learned skills, route policy and context-repair policy are disabled.",
    "```sh", "cd /absolute/path/to/fresh-temporary-export", 'smoke_home="$(mktemp -d)"',
    'trap \'rm -rf "$smoke_home"\' EXIT',
    'env -i HOME="$smoke_home" PATH="/usr/bin:/bin" OMEGA_NO_UPDATE_CHECK=1 NO_COLOR=1 /absolute/path/to/node /absolute/path/to/cli/dist/index.js run --spec omega.smoke.agent.json --input \'export smoke\' --no-learned-skills --no-route-policy --no-context-repair-policy',
    "```", "Expected output: `Echo: export smoke`. This demonstrates deterministic runtime execution, not the authored agent's intent or a real-provider run.", "",
    "## Local Studio after provisioning", "", "From this directory:", "```sh", "omega dev",
    "omega serve --host 127.0.0.1 --token-file <path> --create-token-file", "```",
    "Bind to loopback and configure a local bearer token file. Prefer a token digest (sha256:<64 hex digits>) in that file; keep the bearer token separately for clients.",
    "Review same-user worker exposure: local worker process isolation is not EE tenancy. A worker under the same user can read that user's files; a digest avoids giving it the bearer token through the configured file.",
    "Add TLS and review access controls before any external exposure; the loopback recipe above is not a production hosting claim.", ""
  ].join("\n");
  const artifacts: Record<string, string> = {
    ".env.example": `OMEGA_EXPORT_MODEL=\n${providerKey ? `${providerKey}=\n` : ""}`,
    "README.md": readme, "agent.ts": source,
    "omega.smoke.agent.json": json({ id, name: a.name, instructions: a.instructions, model: "echo", tools: [], skills: [] }),
    "omega.studio.json": json({ name: a.name, entries: [{ id, kind: "agent", module: "./agent.ts", export: "agent" }] }),
    "skills.json": json({ skills: skills.map(({ name, source, outputPath }) => ({ name, source, path: outputPath })), ...(withSkills ? {} : { notCarried: "Skills are not part of the archive; reconnect them in the workspace." }) })
  };
  for (const skill of skills) artifacts[skill.outputPath] = skill.content;
  if (!existing) mkdirSync(out);
  for (const [name, content] of Object.entries(artifacts)) {
    const file = path.join(out, name);
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, content, { flag: "wx", mode: 0o600 });
  }
  const files = Object.keys(artifacts).map((name) => path.join(out, name));
  io.print(options.has("--json") ? JSON.stringify({ out, files, model: echoFallback ? "echo" : a.model, echoFallback }) : `Wrote:\n${files.join("\n")}\nNext: cd ${JSON.stringify(out)} then run omega dev`);
  return 0;
}
