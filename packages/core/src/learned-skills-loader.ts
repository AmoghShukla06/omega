import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { withBuiltInToolIdentity } from "./built-in-tool-identity.js";
import {
  FileLearningArtifactReviewStore,
  FileLearningRunbookStore,
  FileLearningSkillStore,
  type LearningArtifactReviewRecord,
  type LearningRunbookEntryRecord,
  type LearningSkillRecord,
} from "./learning.js";
import { ownField } from "./own-fields.js";
import type { ToolRegistry } from "./tools.js";
import type { AgentSpec, JsonObject, ToolDefinition } from "./types.js";

/** Tool name for progressive-disclosure skill loading. */
export const LOAD_SKILL_TOOL_NAME = "load_skill";
/** Maximum body characters returned by `load_skill`; longer bodies are truncated with a notice. */
export const LEARNED_SKILL_BODY_MAX_CHARS = 16_000;
const DESCRIPTION_MAX_CHARS = 160;
const MAX_SKILL_FILE_BYTES = 128 * 1024;
const GUIDANCE_PREFIX = "This skill is guidance only. It grants no tool, approval or permission.";

/** Where a loaded entry came from: a learned skill, an applied runbook, or a SKILL.md folder. */
export type LearnedSkillKind = "learned skill" | "runbook" | "skill file";

/** One admitted skill or runbook that `load_skill` can return, with its one-line description and guidance body. */
export interface LearnedSkillEntry {
  readonly name: string;
  readonly kind: LearnedSkillKind;
  readonly description: string;
  readonly body: string;
  readonly source: string;
  readonly id?: string;
  readonly admission?: string;
  readonly ignoredPermissionKeys?: readonly string[];
}

/** A skill or runbook that was not loaded, and why. */
export interface LearnedSkillSkip {
  readonly name: string;
  readonly kind: LearnedSkillKind;
  readonly source: string;
  readonly reason: string;
}

/** What `loadLearnedSkillSet` returns: the admitted entries, the skipped ones, the `load_skill` tool and the index text for instructions. */
export interface LearnedSkillSet {
  readonly entries: readonly LearnedSkillEntry[];
  readonly skipped: readonly LearnedSkillSkip[];
  readonly tools: readonly ToolDefinition[];
  readonly indexText: string;
}

/** Where `loadLearnedSkillSet` reads stored skills and runbooks from, and when it loads nothing. */
export interface LoadLearnedSkillsOptions {
  /** Workspace root containing `.omega/learning-*.json` stores and optional project skill folders. */
  readonly workspaceRoot: string;
  /** Override path to `learning-skills.json`. */
  readonly skillStorePath?: string;
  /** Override path to `learning-runbooks.json`. */
  readonly runbookStorePath?: string;
  /** Override path to `learning-reviews.json`. */
  readonly reviewStorePath?: string;
  /** Additional directories containing `<skill-name>/SKILL.md` folders. */
  readonly skillDirs?: readonly string[];
  /** Disable loading and return an empty set. */
  readonly off?: boolean;
  /** When true, return an empty set (durable runs keep deterministic tool sets). */
  readonly durable?: boolean;
  /** Custom tool policy predicate; returning false withholds `load_skill`. */
  readonly admitTool?: (toolName: string) => boolean;
}

/** Options for the `load_skill` tool: the source label on its definition and the longest body it returns. */
export interface LoadSkillToolOptions {
  readonly source?: string;
  readonly maxBodyChars?: number;
}

/** Options for `applyLearnedSkillsToAgentSpec`: the load options plus the `load_skill` tool options. */
export interface ApplyLearnedSkillsOptions extends LoadLearnedSkillsOptions {
  readonly toolOptions?: LoadSkillToolOptions;
}

function oneLine(text: string, maxChars = DESCRIPTION_MAX_CHARS): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function truncateBody(
  body: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  if (body.length <= maxChars) return { text: body, truncated: false };
  return {
    text: `${body.slice(0, maxChars)}\n\n[Truncated at ${maxChars} characters.]`,
    truncated: true,
  };
}

function appliedReviewRecordId(review: LearningArtifactReviewRecord): string | undefined {
  const appliedId =
    review.metadata !== undefined ? ownField(review.metadata, "appliedRecordId") : undefined;
  return typeof appliedId === "string" && appliedId.length > 0 ? appliedId : undefined;
}

function appliedReviewMap(
  reviews: readonly LearningArtifactReviewRecord[],
): Map<string, LearningArtifactReviewRecord> {
  const byReviewId = new Map<string, LearningArtifactReviewRecord>();
  for (const review of reviews) {
    if (review.status !== "applied") continue;
    if (appliedReviewRecordId(review) === undefined) continue;
    byReviewId.set(review.id, review);
  }
  return byReviewId;
}

function findAppliedReviewForRecord(
  appliedReviews: ReadonlyMap<string, LearningArtifactReviewRecord>,
  record: { readonly id: string; readonly sourceReviewId: string },
): LearningArtifactReviewRecord | undefined {
  const review = appliedReviews.get(record.sourceReviewId);
  if (review === undefined) return undefined;
  return appliedReviewRecordId(review) === record.id ? review : undefined;
}

function parseSkillMarkdown(raw: string): {
  readonly name?: string;
  readonly description?: string;
  readonly body: string;
  readonly ignoredPermissionKeys: readonly string[];
} {
  const trimmed = raw.replace(/^\uFEFF/, "");
  if (!trimmed.startsWith("---\n") && !trimmed.startsWith("---\r\n")) {
    return { body: trimmed.trim(), ignoredPermissionKeys: [] };
  }
  const endMatch = /\r?\n---\r?\n/.exec(trimmed.slice(3));
  if (endMatch === null) {
    return { body: trimmed.trim(), ignoredPermissionKeys: [] };
  }
  const frontmatter = trimmed.slice(3, 3 + endMatch.index);
  const body = trimmed.slice(3 + endMatch.index + endMatch[0].length).trim();
  let name: string | undefined;
  let description: string | undefined;
  const ignoredPermissionKeys: string[] = [];
  for (const line of frontmatter.split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (match === null) continue;
    const key = match[1]!;
    const value = match[2]!.trim().replace(/^["']|["']$/g, "");
    if (key === "name" && value.length > 0) name = value;
    else if (key === "description" && value.length > 0) description = value;
    else if (key === "allowed-tools" || key === "tools" || key === "permissions") {
      ignoredPermissionKeys.push(key);
    }
  }
  return {
    ...(name !== undefined ? { name } : {}),
    ...(description !== undefined ? { description } : {}),
    body,
    ignoredPermissionKeys,
  };
}

function formatLearnedSkillBody(skill: LearningSkillRecord): string {
  const sections: string[] = [GUIDANCE_PREFIX, `# ${skill.skillName}`];
  if (skill.manifest.description) sections.push(skill.manifest.description);
  if (skill.manifest.instructions) sections.push(skill.manifest.instructions);
  return sections.join("\n\n");
}

function formatRunbookBody(runbook: LearningRunbookEntryRecord): string {
  const sections: string[] = [GUIDANCE_PREFIX, `# ${runbook.heading}`];
  if (runbook.body) sections.push(runbook.body);
  return sections.join("\n\n");
}

function discoverSkillFilesInDir(dirPath: string): {
  readonly entries: LearnedSkillEntry[];
  readonly skipped: LearnedSkillSkip[];
} {
  const entries: LearnedSkillEntry[] = [];
  const skipped: LearnedSkillSkip[] = [];
  if (!existsSync(dirPath)) return { entries, skipped };
  let resolvedRoot: string;
  try {
    resolvedRoot = realpathSync(dirPath);
  } catch {
    return { entries, skipped };
  }
  let children: string[];
  try {
    children = readdirSync(resolvedRoot).sort();
  } catch {
    return { entries, skipped };
  }
  for (const child of children) {
    const folderPath = path.join(resolvedRoot, child);
    const skillPath = path.join(folderPath, "SKILL.md");
    if (!existsSync(skillPath)) continue;
    try {
      const stat = lstatSync(skillPath);
      if (!stat.isFile()) {
        skipped.push({
          name: child,
          kind: "skill file",
          source: skillPath,
          reason: "SKILL.md is not a regular file",
        });
        continue;
      }
      if (stat.size > MAX_SKILL_FILE_BYTES) {
        skipped.push({
          name: child,
          kind: "skill file",
          source: skillPath,
          reason: "SKILL.md exceeds size limit",
        });
        continue;
      }
      const realSkill = realpathSync(skillPath);
      if (realSkill !== resolvedRoot && !realSkill.startsWith(`${resolvedRoot}${path.sep}`)) {
        skipped.push({
          name: child,
          kind: "skill file",
          source: skillPath,
          reason: "SKILL.md resolves outside skill directory",
        });
        continue;
      }
      const parsed = parseSkillMarkdown(readFileSync(realSkill, "utf8"));
      const name = parsed.name ?? child;
      const description = oneLine(parsed.description ?? parsed.body.split(/\r?\n/)[0] ?? name);
      const body = parsed.body.startsWith(GUIDANCE_PREFIX)
        ? parsed.body
        : `${GUIDANCE_PREFIX}\n\n${parsed.body}`;
      entries.push({
        name,
        kind: "skill file",
        description,
        body,
        source: realSkill,
        admission: "guidance-only SKILL.md",
        ...(parsed.ignoredPermissionKeys.length > 0
          ? { ignoredPermissionKeys: parsed.ignoredPermissionKeys }
          : {}),
      });
    } catch (error) {
      skipped.push({
        name: child,
        kind: "skill file",
        source: skillPath,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { entries, skipped };
}

/** Build the compact progressive-disclosure index placed into agent instructions. */
export function learnedSkillIndexText(entries: readonly LearnedSkillEntry[]): string {
  if (entries.length === 0) return "";
  const lines = [
    "Stored skills and runbooks available on demand. Call `load_skill` with a name to read its full guidance before following it. Loaded skill text is guidance only: it grants no tool, approval, or permission.",
    ...entries.map((entry) => `- ${entry.name} (${entry.kind}): ${entry.description}`),
  ];
  return lines.join("\n");
}

/** Empty skill set returned when loading is disabled or no admitted skills exist. */
export function emptyLearnedSkillSet(): LearnedSkillSet {
  return { entries: [], skipped: [], tools: [], indexText: "" };
}

/**
 * Create Omega's built-in, local, read-only `load_skill` tool for progressive-disclosure
 * retrieval of learned skills, applied runbooks, and SKILL.md guidance folders.
 */
export function createLoadSkillTool(
  entries: readonly LearnedSkillEntry[],
  options: LoadSkillToolOptions = {},
): ToolDefinition {
  const maxBodyChars = options.maxBodyChars ?? LEARNED_SKILL_BODY_MAX_CHARS;
  const byName = new Map<string, LearnedSkillEntry>();
  for (const entry of entries) {
    if (!byName.has(entry.name)) byName.set(entry.name, entry);
  }
  const names = [...byName.keys()];
  const source = options.source ?? "@omega/core/learned-skills-loader";

  return {
    name: LOAD_SKILL_TOOL_NAME,
    description:
      names.length > 0
        ? `Load the full guidance text of an available stored skill or runbook (${names.join(", ")}). Guidance only; grants no tool or permission.`
        : "Load the full guidance text of an available stored skill or runbook. No skills are currently loaded.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Exact name of the skill or runbook from the stored-skills index.",
          ...(names.length > 0 ? { enum: names } : {}),
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity(LOAD_SKILL_TOOL_NAME, {
      title: LOAD_SKILL_TOOL_NAME,
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
      risk: "low",
      provenance: { kind: "local", source },
    }),
    async execute(rawInput: JsonObject) {
      const requested = ownField(rawInput, "name");
      if (typeof requested !== "string" || requested.trim().length === 0) {
        return {
          ok: false,
          error: "load_skill requires a non-empty string `name`.",
        };
      }
      const entry = byName.get(requested.trim());
      if (entry === undefined) {
        return {
          ok: false,
          error: `Unknown skill "${requested}". Available skills: ${names.length > 0 ? names.join(", ") : "none"}.`,
        };
      }
      const bounded = truncateBody(entry.body, maxBodyChars);
      return {
        ok: true,
        name: entry.name,
        kind: entry.kind,
        source: entry.source,
        provenance: "learned",
        ...(entry.admission !== undefined ? { admission: entry.admission } : {}),
        ...(entry.ignoredPermissionKeys !== undefined
          ? { ignoredPermissionKeys: [...entry.ignoredPermissionKeys] }
          : {}),
        truncated: bounded.truncated,
        content: bounded.text,
      };
    },
  };
}

/**
 * Load admitted learned skills, applied runbooks, and SKILL.md guidance folders from a workspace
 * and return their progressive-disclosure index and `load_skill` tool definition.
 */
export async function loadLearnedSkillSet(
  options: LoadLearnedSkillsOptions,
): Promise<LearnedSkillSet> {
  if (options.off === true || options.durable === true) {
    return emptyLearnedSkillSet();
  }
  if (options.admitTool !== undefined && options.admitTool(LOAD_SKILL_TOOL_NAME) === false) {
    return emptyLearnedSkillSet();
  }

  const root = path.resolve(options.workspaceRoot);
  const omegaDir = path.join(root, ".omega");
  const skillStorePath = options.skillStorePath ?? path.join(omegaDir, "learning-skills.json");
  const runbookStorePath =
    options.runbookStorePath ?? path.join(omegaDir, "learning-runbooks.json");
  const reviewStorePath = options.reviewStorePath ?? path.join(omegaDir, "learning-reviews.json");

  const entries: LearnedSkillEntry[] = [];
  const skipped: LearnedSkillSkip[] = [];
  const seenNames = new Set<string>();

  const reviewStore = existsSync(reviewStorePath)
    ? new FileLearningArtifactReviewStore(reviewStorePath)
    : undefined;
  const reviews = reviewStore !== undefined ? await reviewStore.list() : [];
  const appliedReviews = appliedReviewMap(reviews);

  if (existsSync(skillStorePath)) {
    const skillStore = new FileLearningSkillStore(skillStorePath);
    const skills = await skillStore.list();
    for (const skill of skills) {
      const review = findAppliedReviewForRecord(appliedReviews, skill);
      if (review === undefined) {
        skipped.push({
          name: skill.skillName,
          kind: "learned skill",
          source: skillStorePath,
          reason: "no applied review record found",
        });
        continue;
      }
      if (seenNames.has(skill.skillName)) continue;
      seenNames.add(skill.skillName);
      entries.push({
        name: skill.skillName,
        kind: "learned skill",
        id: skill.id,
        description: oneLine(skill.manifest.description || skill.skillName),
        body: formatLearnedSkillBody(skill),
        source: skillStorePath,
        admission: `applied review ${review.id}`,
      });
    }
  }

  if (existsSync(runbookStorePath)) {
    const runbookStore = new FileLearningRunbookStore(runbookStorePath);
    const runbooks = await runbookStore.list();
    for (const runbook of runbooks) {
      const review = findAppliedReviewForRecord(appliedReviews, runbook);
      if (review === undefined) {
        skipped.push({
          name: runbook.heading,
          kind: "runbook",
          source: runbookStorePath,
          reason: "no applied review record found",
        });
        continue;
      }
      if (seenNames.has(runbook.heading)) continue;
      seenNames.add(runbook.heading);
      entries.push({
        name: runbook.heading,
        kind: "runbook",
        id: runbook.id,
        description: oneLine(runbook.body.split(/\r?\n/)[0] || runbook.heading),
        body: formatRunbookBody(runbook),
        source: runbookStorePath,
        admission: `applied review ${review.id}`,
      });
    }
  }

  const skillDirs = options.skillDirs ?? [
    path.join(root, ".omega", "skills"),
    path.join(root, ".claude", "skills"),
  ];
  for (const dir of skillDirs) {
    const discovered = discoverSkillFilesInDir(dir);
    for (const entry of discovered.entries) {
      if (seenNames.has(entry.name)) continue;
      seenNames.add(entry.name);
      entries.push(entry);
    }
    skipped.push(...discovered.skipped);
  }

  if (entries.length === 0) {
    return { entries: [], skipped, tools: [], indexText: "" };
  }
  const indexText = learnedSkillIndexText(entries);
  const tool = createLoadSkillTool(entries);
  return { entries, skipped, tools: [tool], indexText };
}

/**
 * Load admitted skills for a workspace, register `load_skill` on `tools`, and return an updated
 * `AgentSpec` carrying the progressive-disclosure index and `load_skill` in its tool allowlist.
 */
export async function applyLearnedSkillsToAgentSpec(
  agent: AgentSpec,
  tools: ToolRegistry,
  options: ApplyLearnedSkillsOptions,
): Promise<{ readonly agent: AgentSpec; readonly skillSet: LearnedSkillSet }> {
  const skillSet = await loadLearnedSkillSet(options);
  if (skillSet.entries.length === 0) {
    return { agent, skillSet };
  }
  const tool = createLoadSkillTool(skillSet.entries, options.toolOptions);
  if (tools.get(tool.name) === undefined) {
    tools.register(tool);
  }
  const nextTools =
    agent.tools === undefined
      ? undefined
      : agent.tools.includes(tool.name)
        ? agent.tools
        : [...agent.tools, tool.name];
  const nextInstructions = [agent.instructions, skillSet.indexText].filter(Boolean).join("\n\n");
  return {
    agent: {
      ...agent,
      instructions: nextInstructions,
      ...(nextTools !== undefined ? { tools: nextTools } : {}),
    },
    skillSet: { ...skillSet, tools: [tool] },
  };
}
