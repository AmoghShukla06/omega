import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  OMEGA_SKILL_ARTIFACT_PROTOCOL,
  type OmegaSkillArtifact,
  type SkillManifest
} from "@omega/core";
import {
  admitAndSignSkill,
  inertSkills,
  installSkill,
  liveSkills,
  loadSkillPacks,
  rollbackLastSkillChange,
  sanitizeSkillToken,
  setSkillActive,
  skillCommandName,
  uninstallSkill,
  verifySkillArtifact,
  type EvaluatedSkillPack,
  type SkillPacksSnapshot
} from "./skills-registry.js";
import { ownField } from "../own-fields.js";

/**
 * W3-04 `/skills` surface — the ONE renderer + dispatcher for signed skill packs, shared by line-mode
 * chat and the TUI (both consume the same pure `renderSkillsList` / structured JSON). One concern:
 * turn `/skills …` into a lifecycle op on {@link skills-registry} and an honest receipt — never a
 * capability claim the store cannot back.
 *
 * Sub-commands: `` / `list`, `sign <draft.json>` (forge → verify → sign → write a shareable artifact),
 * `add <artifact.json>` (verify → install + activate), `activate|deactivate <name>`, `remove <name>`,
 * `rollback` (undo the last change via the capability-pack journal), `verify <name>` (why a pack is
 * live or inert). Inert (signature-failing) skills are LISTED with the reason, never callable.
 */

export const SKILLS_SURFACE_PROTOCOL = "omega-skills-surface/v1" as const;

const USAGE = [
  "/skills — signed capability packs (forge → sign → activate → share)",
  "  /skills                     list installed skills (live · inert · off)",
  "  /skills sign <draft.json>   verify + HMAC-sign a skill draft into a shareable artifact",
  "  /skills add <artifact.json> verify a signed artifact and activate it",
  "  /skills activate <name>     turn a skill on (registers /skill-name + @skill)",
  "  /skills deactivate <name>   turn a skill off (keeps it installed)",
  "  /skills remove <name>       uninstall a skill",
  "  /skills rollback            undo the most recent change (capability journal)",
  "  /skills verify <name>       show why a skill is live or inert",
  "  SKILL.md folders            ~/.omega/skills, ~/.claude/skills, .omega/skills, .claude/skills load as guidance (load_skill)"
].join("\n");

/** A minimal write + file-IO seam so the surface is testable without touching real stdout/disk. */
export interface SkillsSurfaceIo {
  readonly write: (text: string) => void;
  readonly readFile?: (file: string) => string;
  readonly writeFile?: (file: string, content: string) => void;
}

export interface SkillsSurfaceInput {
  readonly line: string;
  readonly workspaceRoot: string;
  readonly sessionId: string;
  readonly io: SkillsSurfaceIo;
  readonly json?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => Date;
}

export interface SkillsSurfaceResult {
  readonly handled: true;
  /** The op performed (for a caller that wants to react, e.g. re-register slash commands). */
  readonly action: "list" | "sign" | "add" | "activate" | "deactivate" | "remove" | "rollback" | "verify" | "usage" | "error";
  /** True when the op changed the live skill set (caller should refresh registered commands). */
  readonly changed: boolean;
  readonly text: string;
  readonly json: unknown;
}

interface ParsedSkillsCommand {
  readonly sub: string;
  readonly arg: string;
  readonly json: boolean;
}

/** The lifecycle sub-commands `/skills` accepts after the bare status view. */
export const SKILLS_LIFECYCLE_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "list", "sign", "add", "install", "activate", "on", "deactivate", "off", "remove", "uninstall", "rollback", "undo", "verify"
]);

export function parseSkillsCommand(line: string): ParsedSkillsCommand {
  const withoutJson = line.replace(/(^|\s)--json(\s|$)/g, " ").trim();
  const tokens = withoutJson.split(/\s+/).filter((token) => token.length > 0);
  // tokens[0] is the command itself (/skills or an alias); drop it.
  const rest = tokens.slice(1);
  const sub = (rest[0] ?? "").toLowerCase();
  const arg = rest.slice(1).join(" ").trim();
  return { sub, arg, json: /(^|\s)--json(\s|$)/.test(line) };
}

export function runSkillsCommand(input: SkillsSurfaceInput): SkillsSurfaceResult {
  const parsed = parseSkillsCommand(input.line);
  const json = input.json === true || parsed.json;
  const env = input.env ?? process.env;

  switch (parsed.sub) {
    case "":
    case "list":
      return emit(input, json, "list", false, listSnapshot(input.workspaceRoot, env));
    case "sign":
      return emit(input, json, "sign", false, signDraft(input, parsed.arg, env));
    case "add":
    case "install":
      return emit(input, json, "add", true, addArtifact(input, parsed.arg, env));
    case "activate":
    case "on":
      return emit(input, json, "activate", true, toggle(input, parsed.arg, true, env));
    case "deactivate":
    case "off":
      return emit(input, json, "deactivate", true, toggle(input, parsed.arg, false, env));
    case "remove":
    case "uninstall":
      return emit(input, json, "remove", true, removeSkill(input, parsed.arg, env));
    case "rollback":
    case "undo":
      return emit(input, json, "rollback", true, rollback(input, env));
    case "verify":
      return emit(input, json, "verify", false, verifyOne(input.workspaceRoot, parsed.arg, env));
    default:
      return emit(input, json, "usage", false, { text: USAGE, json: { protocol: SKILLS_SURFACE_PROTOCOL, error: `unknown sub-command '${parsed.sub}'`, usage: USAGE } });
  }
}

interface SubResult {
  readonly text: string;
  readonly json: unknown;
}

function emit(
  input: SkillsSurfaceInput,
  json: boolean,
  action: SkillsSurfaceResult["action"],
  changesLive: boolean,
  result: SubResult
): SkillsSurfaceResult {
  const text = result.text.split("\n").map(printableLine).join("\n"), out = json ? `${JSON.stringify(result.json)}\n` : `${text}\n`;
  input.io.write(out);
  return { handled: true, action, changed: changesLive, text, json: result.json };
}

// list

function listSnapshot(workspaceRoot: string, env: NodeJS.ProcessEnv): SubResult {
  const snapshot = loadSkillPacks(workspaceRoot, env);
  return { text: renderSkillsList(snapshot), json: renderSkillsJson(snapshot) };
}

export function renderSkillsList(snapshot: SkillPacksSnapshot): string {
  const lines: string[] = ["Skills — signed capability packs (forge → sign → activate → share)"];
  if (snapshot.packs.length === 0) {
    lines.push("  (none installed) · /skills sign <draft.json> then /skills add <artifact.json>");
  }
  for (const pack of snapshot.packs) {
    lines.push(`  ${renderPackLine(pack)}`);
  }
  if (snapshot.journalOk === false) {
    lines.push("  ▲ capability journal failed verification — rollback is refused until a clean change re-seals it");
  }
  for (const notice of snapshot.quarantined ?? []) {
    lines.push(`  ▲ quarantined a tampered store to ${notice.file} (delete it to clear this)`);
  }
  return lines.join("\n");
}

function renderPackLine(pack: EvaluatedSkillPack): string {
  const skill = pack.record.artifact.skill;
  const token = sanitizeSkillToken(skill.name) ?? skill.name;
  const toolCount = skill.tools?.length ?? 0;
  const tools = `${toolCount} tool${toolCount === 1 ? "" : "s"}`;
  if (pack.live) {
    const keyFp = pack.record.artifact.provenance?.keyFingerprint?.slice(0, 8) ?? "unsigned";
    return `✓ /${token} · ${consentText(skill.description)} · signed ${keyFp} · ${tools}`;
  }
  if (pack.record.active) {
    return `✗ ${token} · INERT: ${consentText(pack.verification.blockedReason ?? "unverified")} · ${tools}`;
  }
  return `○ ${token} · off — /skills activate ${token}`;
}

function renderSkillsJson(snapshot: SkillPacksSnapshot): unknown {
  return {
    protocol: SKILLS_SURFACE_PROTOCOL,
    live: liveSkills(snapshot).map((artifact) => skillSummary(artifact)),
    inert: inertSkills(snapshot).map(({ artifact, reason }) => ({ ...skillSummary(artifact), reason })),
    off: snapshot.packs
      .filter((pack) => !pack.record.active)
      .map((pack) => skillSummary(pack.record.artifact)),
    journalOk: snapshot.journalOk,
    ...(snapshot.quarantined !== undefined ? { quarantined: snapshot.quarantined } : {})
  };
}

function skillSummary(artifact: OmegaSkillArtifact): Record<string, unknown> {
  const skill = artifact.skill;
  return {
    name: skill.name,
    command: skillCommandName(skill) ?? null,
    version: skill.version,
    description: skill.description,
    tools: (skill.tools ?? []).map((tool) => tool.name),
    allowedTools: artifact.permissions.allowedTools,
    keyFingerprint: artifact.provenance?.keyFingerprint ?? null
  };
}

// sign (forge → verify → sign → shareable artifact)

function signDraft(input: SkillsSurfaceInput, arg: string, env: NodeJS.ProcessEnv): SubResult {
  if (arg.length === 0) {
    return errorResult("usage: /skills sign <draft.json>");
  }
  const readFile = input.io.readFile ?? ((file: string) => readFileSync(file, "utf8"));
  const writeFile = input.io.writeFile ?? ((file: string, content: string) => writeFileSync(file, content, { mode: 0o600 }));
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFile(resolvePath(input.workspaceRoot, arg)));
  } catch (error) {
    return errorResult(`cannot read draft '${arg}': ${messageOf(error)}`);
  }
  const draft = parsed as { readonly skill?: SkillManifest; readonly permissions?: OmegaSkillArtifact["permissions"] } | SkillManifest;
  const skill = extractSkill(draft);
  if (skill === undefined) {
    return errorResult(`'${arg}' has no skill manifest (need { name, version, description, tools? })`);
  }
  const permissions = ownField(draft as { readonly permissions?: OmegaSkillArtifact["permissions"] }, "permissions"); // the draft's own, never Object.prototype's: an inherited list is never signed (PPOLL-GRANTS-c re-check HIGH-1)
  const signed = admitAndSignSkill(skill, permissions, env);
  if (!signed.ok) {
    return errorResult(`sign blocked: ${signed.blockedReason}`);
  }
  const token = sanitizeSkillToken(skill.name) ?? "skill";
  const outPath = resolvePath(input.workspaceRoot, `${token}.artifact.json`);
  try {
    writeFile(outPath, `${JSON.stringify(signed.artifact, null, 2)}\n`);
  } catch (error) {
    return errorResult(`signed OK but could not write '${outPath}': ${messageOf(error)}`);
  }
  const rel = path.relative(input.workspaceRoot, outPath) || outPath;
  const keyFp = signed.artifact.provenance?.keyFingerprint.slice(0, 8) ?? "?";
  return {
    text: `✓ signed '${consentText(skill.name)}' → ${rel} · key ${keyFp} · share it, then /skills add ${rel}`,
    json: { protocol: SKILLS_SURFACE_PROTOCOL, signed: skillSummary(signed.artifact), file: rel }
  };
}

// add (verify → install + activate)

function addArtifact(input: SkillsSurfaceInput, arg: string, env: NodeJS.ProcessEnv): SubResult {
  if (arg.length === 0) {
    return errorResult("usage: /skills add <artifact.json>");
  }
  const readFile = input.io.readFile ?? ((file: string) => readFileSync(file, "utf8"));
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFile(resolvePath(input.workspaceRoot, arg)));
  } catch (error) {
    return errorResult(`cannot read artifact '${arg}': ${messageOf(error)}`);
  }
  if (!isArtifactShape(parsed)) {
    return errorResult(`'${arg}' is not an ${OMEGA_SKILL_ARTIFACT_PROTOCOL}`);
  }
  const artifact = parsed;
  const verification = verifySkillArtifact(artifact, env);
  const result = installSkill({ workspaceRoot: input.workspaceRoot, sessionId: input.sessionId, artifact, env, ...(input.now !== undefined ? { now: input.now } : {}) });
  if (!result.ok) {
    return errorResult(result.reason ?? "install failed");
  }
  const token = sanitizeSkillToken(artifact.skill.name) ?? artifact.skill.name;
  if (verification.ok) {
    return {
      text: `✓ added '${consentText(artifact.skill.name)}' — live now as /${token} + @${token}`,
      json: { protocol: SKILLS_SURFACE_PROTOCOL, added: skillSummary(artifact), live: true }
    };
  }
  return {
    text: `▲ added '${consentText(artifact.skill.name)}' but it is INERT: ${verification.blockedReason}. It is listed, not callable.`,
    json: { protocol: SKILLS_SURFACE_PROTOCOL, added: skillSummary(artifact), live: false, reason: verification.blockedReason }
  };
}

// activate / deactivate / remove / rollback / verify

function toggle(input: SkillsSurfaceInput, arg: string, active: boolean, env: NodeJS.ProcessEnv): SubResult {
  const name = resolveSkillName(input.workspaceRoot, arg, env);
  if (name === undefined) {
    return errorResult(`no installed skill matches '${arg}'`);
  }
  const result = setSkillActive({ workspaceRoot: input.workspaceRoot, sessionId: input.sessionId, name, active, env, ...(input.now !== undefined ? { now: input.now } : {}) });
  if (!result.ok) {
    return errorResult(result.reason ?? "no change");
  }
  const token = sanitizeSkillToken(name) ?? name;
  return active
    ? { text: `✓ activated '${consentText(name)}' — /${token} + @${token} enabled`, json: { protocol: SKILLS_SURFACE_PROTOCOL, activated: name } }
    : { text: `✓ deactivated '${consentText(name)}' — kept installed, /${token} disabled`, json: { protocol: SKILLS_SURFACE_PROTOCOL, deactivated: name } };
}

function removeSkill(input: SkillsSurfaceInput, arg: string, env: NodeJS.ProcessEnv): SubResult {
  const name = resolveSkillName(input.workspaceRoot, arg, env);
  if (name === undefined) {
    return errorResult(`no installed skill matches '${arg}'`);
  }
  const result = uninstallSkill({ workspaceRoot: input.workspaceRoot, sessionId: input.sessionId, name, env, ...(input.now !== undefined ? { now: input.now } : {}) });
  if (!result.ok) {
    return errorResult(result.reason ?? "no change");
  }
  return { text: `✓ removed '${consentText(name)}' — uninstalled (rollback cannot restore it; re-add the artifact)`, json: { protocol: SKILLS_SURFACE_PROTOCOL, removed: name } };
}

function rollback(input: SkillsSurfaceInput, env: NodeJS.ProcessEnv): SubResult {
  const result = rollbackLastSkillChange({ workspaceRoot: input.workspaceRoot, sessionId: input.sessionId, env, ...(input.now !== undefined ? { now: input.now } : {}) });
  if (!result.ok) {
    return errorResult(result.reason ?? "rollback failed");
  }
  const last = [...result.snapshot.journal].reverse().find((entry) => entry.kind === "rollback");
  const note = last?.note ?? "last change";
  return { text: `↺ rolled back — ${note} (${last?.skillName ?? ""})`.trim(), json: { protocol: SKILLS_SURFACE_PROTOCOL, rolledBack: note, skill: last?.skillName ?? null } };
}

function verifyOne(workspaceRoot: string, arg: string, env: NodeJS.ProcessEnv): SubResult {
  if (arg.length === 0) {
    return errorResult("usage: /skills verify <name>");
  }
  const snapshot = loadSkillPacks(workspaceRoot, env);
  const token = sanitizeSkillToken(arg) ?? arg;
  const pack = snapshot.packs.find((candidate) => sanitizeSkillToken(candidate.record.artifact.skill.name) === token || candidate.record.artifact.skill.name === arg);
  if (pack === undefined) {
    return errorResult(`no installed skill matches '${arg}'`);
  }
  const skill = pack.record.artifact.skill;
  const state = pack.live ? "live" : pack.record.active ? "inert" : "off";
  const detail = pack.verification.ok ? "signature verified · install scan clean" : (pack.verification.blockedReason ?? "unverified");
  return {
    text: `${pack.live ? "✓" : "✗"} ${consentText(skill.name)} — ${state} · ${detail}`,
    json: {
      protocol: SKILLS_SURFACE_PROTOCOL,
      name: skill.name,
      state,
      verified: pack.verification.ok,
      ...(pack.verification.blockedReason !== undefined ? { reason: pack.verification.blockedReason } : {}),
      allowedTools: pack.record.artifact.permissions.allowedTools
    }
  };
}

// helpers

function resolveSkillName(workspaceRoot: string, arg: string, env: NodeJS.ProcessEnv): string | undefined {
  if (arg.length === 0) {
    return undefined;
  }
  const snapshot = loadSkillPacks(workspaceRoot, env);
  const token = sanitizeSkillToken(arg) ?? arg;
  const match = snapshot.packs.find(
    (pack) => pack.record.artifact.skill.name === arg || sanitizeSkillToken(pack.record.artifact.skill.name) === token
  );
  return match?.record.artifact.skill.name;
}

function extractSkill(draft: unknown): SkillManifest | undefined {
  const container = draft as { readonly skill?: unknown } | null;
  const candidate = (container !== null && typeof container === "object" && "skill" in container) ? container.skill : draft;
  const skill = candidate as Partial<SkillManifest> | null;
  if (skill === null || typeof skill !== "object" || typeof skill.name !== "string" || typeof skill.version !== "string" || typeof skill.description !== "string") {
    return undefined;
  }
  return skill as SkillManifest;
}

function isArtifactShape(value: unknown): value is OmegaSkillArtifact {
  const artifact = value as Partial<OmegaSkillArtifact> | null;
  return (
    artifact !== null &&
    typeof artifact === "object" &&
    artifact.protocol === OMEGA_SKILL_ARTIFACT_PROTOCOL &&
    typeof artifact.skill === "object" &&
    artifact.skill !== null &&
    typeof artifact.permissions === "object" &&
    artifact.permissions !== null &&
    Array.isArray((artifact.permissions as { allowedTools?: unknown }).allowedTools)
  );
}

function resolvePath(workspaceRoot: string, arg: string): string {
  return path.isAbsolute(arg) ? arg : path.join(workspaceRoot, arg);
}

function errorResult(message: string): SubResult {
  return { text: `✗ ${message}`, json: { protocol: SKILLS_SURFACE_PROTOCOL, error: message } };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { consentText } from "../consent-text.js";
import { printableLine } from "./terminal-text-sanitizer.js";
