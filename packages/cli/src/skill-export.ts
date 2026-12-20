import { lstatSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { checkSkillFile, parseSkillFileMirror } from "./chat/skill-files.js";
import { regExpTest } from "./own-fields.js";

const SECRET_KEY =
  /(token|secret|password|passwd|credential|api[-_]?key|authorization|cookie|private[-_]?key|connector)/iu;
const SECRET_VALUE = new RegExp(
  `${SECRET_KEY.source}\\s*(?:[:=]|\\bis\\s)|(?:sk|ghp|gho|ghs|xox[abp])[-_][A-Za-z0-9]{16,}|Bearer\\s+\\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----|AIza[0-9A-Za-z_-]{35}|AKIA[0-9A-Z]{16}`,
  "iu",
);
const WORKSPACE_SKILL_ROOTS = [".omega/skills", ".claude/skills", ".agents/skills"] as const;
const LEARNING_SKILLS_FILE = ".omega/learning-skills.json";
const LEARNING_REVIEWS_FILE = ".omega/learning-reviews.json";

export interface ExportSkill {
  readonly name: string;
  readonly source: string;
  readonly outputPath: string;
  readonly content: string;
}

function refuse(message: string): never {
  throw new Error(`omega export: ${message}`);
}

function own(value: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(value, key) ? value[key] : undefined;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function oneLine(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/gu, " ").trim() : "";
}

function checkSecrets(content: string): void {
  if (regExpTest(SECRET_VALUE, content))
    refuse("Skill content looks like a credential; remove it before export.");
}

function readSkill(file: string): string | undefined {
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1) return undefined;
  const content = readFileSync(file, "utf8");
  if (Buffer.byteLength(content, "utf8") > 32_000) return undefined;
  return content;
}

function safeName(value: string, fallback: string): string {
  const name = value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64);
  return name || fallback;
}

function uniqueOutputName(name: string, used: Set<string>): string {
  const base = safeName(name, "skill");
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate))
    candidate = `${base.slice(0, Math.max(1, 64 - String(suffix).length - 1))}-${suffix++}`;
  used.add(candidate);
  return candidate;
}

function makeSkill(name: string, source: string, content: string, used: Set<string>): ExportSkill {
  checkSecrets(content);
  const folder = uniqueOutputName(name, used);
  return { name, source, outputPath: `.omega/skills/${folder}/SKILL.md`, content };
}

function collectWorkspaceSkills(workspaceRoot: string, used: Set<string>): ExportSkill[] {
  const skills: ExportSkill[] = [];
  const seenNames = new Set<string>();
  for (const root of WORKSPACE_SKILL_ROOTS) {
    const directory = path.join(workspaceRoot, root);
    let info: ReturnType<typeof lstatSync>;
    try {
      info = lstatSync(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (!info.isDirectory() || info.isSymbolicLink()) continue;
    for (const child of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (child.name.startsWith(".") || !child.isDirectory() || child.isSymbolicLink()) continue;
      const source = `${root}/${child.name}/SKILL.md`;
      const content = readSkill(path.join(workspaceRoot, source));
      if (content === undefined) continue;
      let checked: ReturnType<typeof checkSkillFile>;
      try {
        checked = checkSkillFile(parseSkillFileMirror(content));
      } catch {
        continue;
      }
      if (!checked.ok || seenNames.has(checked.name)) continue;
      seenNames.add(checked.name);
      skills.push(makeSkill(checked.name, source, content, used));
    }
  }
  return skills;
}

function readStore(file: string, key: string): unknown[] {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    refuse(`Cannot read ${file}: invalid JSON.`);
  }
  const payload = object(parsed);
  const records = payload === undefined ? undefined : own(payload, key);
  return Array.isArray(records) ? records : [];
}

function learnedSkillContent(
  record: Record<string, unknown>,
): { name: string; content: string } | undefined {
  const manifest = object(own(record, "manifest"));
  if (manifest === undefined) return undefined;
  const name = oneLine(own(manifest, "name"));
  const description = oneLine(own(manifest, "description"));
  const instructions =
    typeof own(manifest, "instructions") === "string"
      ? String(own(manifest, "instructions")).trim()
      : description;
  if (
    !name ||
    !description ||
    !instructions ||
    description.length > 500 ||
    instructions.length > 16_000
  )
    return undefined;
  const exportedName = safeName(name, "learned-skill");
  return {
    name: exportedName,
    content: `---\nname: ${exportedName}\ndescription: ${description}\n---\n${instructions}\n`,
  };
}

function collectLearnedSkills(workspaceRoot: string, used: Set<string>): ExportSkill[] {
  const reviews = new Map<string, Record<string, unknown>>();
  for (const review of readStore(path.join(workspaceRoot, LEARNING_REVIEWS_FILE), "reviews")) {
    const value = object(review);
    const id = value === undefined ? undefined : own(value, "id");
    if (value !== undefined && typeof id === "string") reviews.set(id, value);
  }
  const skills: ExportSkill[] = [];
  for (const candidate of readStore(path.join(workspaceRoot, LEARNING_SKILLS_FILE), "skills")) {
    const record = object(candidate);
    if (
      record === undefined ||
      typeof own(record, "id") !== "string" ||
      typeof own(record, "sourceReviewId") !== "string"
    )
      continue;
    const review = reviews.get(String(own(record, "sourceReviewId")));
    const metadata = review === undefined ? undefined : object(own(review, "metadata"));
    if (
      review === undefined ||
      own(review, "status") !== "applied" ||
      own(metadata ?? {}, "appliedRecordId") !== own(record, "id")
    )
      continue;
    const learned = learnedSkillContent(record);
    if (learned === undefined) continue;
    skills.push(
      makeSkill(
        learned.name,
        `${LEARNING_SKILLS_FILE} (${String(own(record, "id"))})`,
        learned.content,
        used,
      ),
    );
  }
  return skills;
}

/** Collects workspace SKILL.md folders and reviewed learning skills without applying the chat loader's runtime caps. */
export function collectExportSkills(workspaceRoot: string): readonly ExportSkill[] {
  const used = new Set<string>();
  return [
    ...collectWorkspaceSkills(path.resolve(workspaceRoot), used),
    ...collectLearnedSkills(path.resolve(workspaceRoot), used),
  ];
}
