import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export const DEEP_RESEARCH_PROTOCOL = "omega-chat-deep-research/v0";

const REQUIRED_SECTIONS = ["Summary", "Findings", "Conflicts", "Unresolved"] as const;

export interface DeepResearchFileReceipt {
  readonly protocol: typeof DEEP_RESEARCH_PROTOCOL;
  readonly status: "written-and-read-back";
  readonly path: string;
  readonly bytes: number;
  readonly readBackBytes: number;
  readonly nonEmpty: true;
}

/** The fixed contract shared by every local deep-research lane. */
export function buildDeepResearchPrompt(
  question: string,
  accessDate = new Date().toISOString().slice(0, 10),
): string {
  return [
    "Investigate the user's question as Omega's local deep-research analyst.",
    `Question: ${question.trim()}`,
    `Use ${accessDate} as the access date for sources you inspect today.`,
    "",
    "Return ONLY one Markdown research brief, with these headings in this order:",
    "## Summary",
    "## Findings",
    "## Conflicts",
    "## Unresolved",
    "",
    "The Summary must answer the question in a few sentences. Findings must contain the material claims and evidence.",
    "For every finding, include at least one source URL and an explicit access date. Keep conflicting evidence in Conflicts",
    "instead of silently choosing a side, and keep unanswered questions or missing evidence in Unresolved.",
    "Do not invent citations or claim to have accessed a source you did not inspect. Say 'None found' when a section",
    "has no entries. The brief must be useful on its own, concise enough to edit, and grounded in the evidence available",
    "to this lane. Do not include a Markdown fence or commentary outside the brief.",
  ].join("\n");
}

export function deepResearchSlug(question: string): string {
  const slug = question
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 72)
    .replace(/-+$/g, "");
  return slug.length > 0 ? slug : "research-brief";
}

function ensureResearchBriefShape(question: string, result: string): string {
  const body =
    result.trim().length > 0 ? result.trim() : "No research result was returned by the lane.";
  const title = body.startsWith("# ") ? body : `# Deep research: ${question.trim()}\n\n${body}`;
  const missing = REQUIRED_SECTIONS.filter(
    (section) => !new RegExp(`^#{1,6}\\s+${section}\\s*$`, "imu").test(title),
  );
  return missing.length === 0
    ? `${title}\n`
    : `${title}\n\n${missing.map((section) => `## ${section}\nNone supplied by the researcher.`).join("\n\n")}\n`;
}

export async function writeDeepResearchBrief(input: {
  readonly workspaceRoot: string;
  readonly question: string;
  readonly result: string;
}): Promise<DeepResearchFileReceipt> {
  const slug = deepResearchSlug(input.question);
  const markdown = ensureResearchBriefShape(input.question, input.result);
  await mkdir(path.resolve(input.workspaceRoot, "research"), { recursive: true });
  // Never overwrite an earlier (possibly edited) brief: a repeat question gets `<slug>-2.md`, `-3`, ...
  let relativePath = "";
  let absolutePath = "";
  for (let attempt = 1; ; attempt += 1) {
    relativePath = path.posix.join("research", `${slug}${attempt === 1 ? "" : `-${attempt}`}.md`);
    absolutePath = path.resolve(input.workspaceRoot, relativePath);
    try {
      await writeFile(absolutePath, markdown, { encoding: "utf8", flag: "wx" });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  const readBack = await readFile(absolutePath, "utf8");
  if (readBack.trim().length === 0 || readBack !== markdown) {
    throw new Error(`Deep-research read-back failed for ${relativePath}.`);
  }
  const bytes = Buffer.byteLength(markdown, "utf8");
  return {
    protocol: DEEP_RESEARCH_PROTOCOL,
    status: "written-and-read-back",
    path: relativePath,
    bytes,
    readBackBytes: Buffer.byteLength(readBack, "utf8"),
    nonEmpty: true,
  };
}
