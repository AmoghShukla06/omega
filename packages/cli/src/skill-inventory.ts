import { existsSync } from "node:fs";
import path from "node:path";
import { FileCapabilityPackInstallStore, FileLearningSkillStore } from "@omega/core";
import { PROJECT_CAPABILITIES_FILENAME, loadProjectCapabilities } from "./project-capabilities.js";

/**
 * THE SKILL INVENTORY BEHIND `omega skill list`.
 *
 * `omega skill list` did not exist: it exited 1 with "Unknown skill subcommand", and `skill --help`
 * offered only artifact verification, so a user looking for the skills they had could not find them
 * from the CLI at all (OMEGA-QA-004). Skills were discoverable only if you already knew that
 * capability packs and learned skills live behind two other command families.
 *
 * This reads the three places a skill can actually come from and reports each by name — including,
 * explicitly, the ones that are empty. An empty source is stated, never omitted, so the inventory
 * cannot imply that a store was consulted and found rich when it was simply absent.
 */

export const DEFAULT_CAPABILITY_PACK_STORE = ".omega/skillpacks/installations.json";
export const DEFAULT_LEARNING_SKILL_STORE = ".omega/learning-skills.json";
export const DEFAULT_LEARNING_RUNBOOK_STORE = ".omega/learning-runbooks.json"; export const DEFAULT_LEARNING_REVIEW_STORE = ".omega/learning-reviews.json"; // read by learning-command.ts and chat/learned-skills-loader.ts
export interface SkillInventoryEntry {
  readonly name: string;
  readonly origin: "capability-pack" | "learned" | "project" | "workspace";
  readonly description?: string;
  /** Where this skill came from: an install id, a store path, a manifest file. */
  readonly source: string;
  readonly version?: string;
}

export interface SkillInventorySource {
  readonly origin: SkillInventoryEntry["origin"];
  /** The file consulted, whether or not it existed. */
  readonly location: string;
  readonly present: boolean;
  readonly count: number;
  /** Why this source contributed nothing, when it did not. */
  readonly note?: string;
}

export interface SkillInventory {
  readonly skills: readonly SkillInventoryEntry[];
  readonly sources: readonly SkillInventorySource[];
}

export interface SkillInventoryOptions {
  readonly cwd?: string;
  readonly capabilityPackStore?: string;
  readonly learningSkillStore?: string;
  readonly projectCapabilities?: string;
}

/** Read every source of skills this install can see. Never throws for an absent store. */
export async function collectSkillInventory(options: SkillInventoryOptions = {}): Promise<SkillInventory> {
  const cwd = options.cwd ?? process.cwd();
  const skills: SkillInventoryEntry[] = [];
  const sources: SkillInventorySource[] = [];

  // 1. Skills carried by installed capability packs.
  const packStore = path.resolve(cwd, options.capabilityPackStore ?? DEFAULT_CAPABILITY_PACK_STORE);
  if (!existsSync(packStore)) {
    sources.push({
      origin: "capability-pack",
      location: packStore,
      present: false,
      count: 0,
      note: "No capability packs are installed. `omega capability-packs install` creates this store."
    });
  } else {
    let packCount = 0;
    try {
      for (const record of await new FileCapabilityPackInstallStore(packStore).list("installed")) {
        for (const skill of record.pack.skills) {
          packCount += 1;
          skills.push({
            name: skill.manifest.name,
            origin: "capability-pack",
            source: `${record.pack.id}@${record.pack.version} (install ${record.id})`,
            ...(skill.manifest.description !== undefined ? { description: skill.manifest.description } : {}),
            ...(skill.manifest.version !== undefined ? { version: skill.manifest.version } : {})
          });
        }
      }
      sources.push({ origin: "capability-pack", location: packStore, present: true, count: packCount });
    } catch (error) {
      sources.push({
        origin: "capability-pack",
        location: packStore,
        present: true,
        count: 0,
        note: maskCaughtErrorText(error, `Could not be read: ${error instanceof Error ? error.message : String(error)}`)
      });
    }
  }

  // 2. Skills the learning loop has recorded.
  const learningStore = path.resolve(cwd, options.learningSkillStore ?? DEFAULT_LEARNING_SKILL_STORE);
  if (!existsSync(learningStore)) {
    sources.push({
      origin: "learned",
      location: learningStore,
      present: false,
      count: 0,
      note: "No stored skills recorded. `omega learning skill-list` reads the same store."
    });
  } else {
    try {
      const records = await new FileLearningSkillStore(learningStore).list({});
      for (const record of records) {
        skills.push({
          name: record.manifest.name,
          origin: "learned",
          source: `${learningStore} (${record.id}, agent ${record.agentId})`,
          ...(record.manifest.description !== undefined ? { description: record.manifest.description } : {}),
          ...(record.manifest.version !== undefined ? { version: record.manifest.version } : {})
        });
      }
      sources.push({ origin: "learned", location: learningStore, present: true, count: records.length });
    } catch (error) {
      sources.push({
        origin: "learned",
        location: learningStore,
        present: true,
        count: 0,
        note: maskCaughtErrorText(error, `Could not be read: ${error instanceof Error ? error.message : String(error)}`)
      });
    }
  }

  // 3. Skills this project declares for its own specs.
  const projectSource = await loadProjectCapabilities({
    cwd,
    ...(options.projectCapabilities !== undefined ? { explicit: options.projectCapabilities } : {})
  }).catch(() => undefined);
  if (projectSource === undefined) {
    sources.push({
      origin: "project",
      location: path.resolve(cwd, PROJECT_CAPABILITIES_FILENAME),
      present: false,
      count: 0,
      note: `No ${PROJECT_CAPABILITIES_FILENAME} in this directory. \`omega init\` generates one.`
    });
  } else {
    for (const skill of projectSource.capabilities.skills) {
      skills.push({
        name: skill.name,
        origin: "project",
        source: projectSource.file,
        description: skill.description,
        version: skill.version
      });
    }
    sources.push({
      origin: "project",
      location: projectSource.file,
      present: true,
      count: projectSource.capabilities.skills.length
    });
  }

  // 4. Workspace SKILL.md folders (`.omega/skills`, `.agents/skills`, `.claude/skills`) — parity with `/skills`.
  // Scoped strictly to `cwd` (isolated synthetic env so host `~/.omega` is never read).
  const workspaceSkillDirs = [
    path.join(cwd, ".omega", "skills"),
    path.join(cwd, ".agents", "skills"),
    path.join(cwd, ".claude", "skills")
  ];
  const existingSkillDirs = workspaceSkillDirs.filter((dirPath) => existsSync(dirPath));
  if (existingSkillDirs.length > 0) {
    const isolatedHome = path.join(cwd, ".omega", "__skill_inventory_isolated_home__");
    const discovered = await discoverSkillFiles({
      workspaceRoot: cwd,
      env: { HOME: isolatedHome, OMEGA_HOME: isolatedHome, CLAUDE_CONFIG_DIR: isolatedHome },
      projectAllowed: true
    }).catch(() => ({ entries: [], skipped: [] }));
    for (const entry of discovered.entries) {
      skills.push({
        name: entry.name,
        origin: "workspace",
        source: entry.source,
        description: entry.description
      });
    }
    sources.push({
      origin: "workspace",
      location: existingSkillDirs.map((dirPath) => path.relative(cwd, dirPath) || dirPath).join(", "),
      present: true,
      count: discovered.entries.length,
      ...(discovered.entries.length === 0
        ? { note: "Directory exists but contains no valid SKILL.md entries." }
        : {})
    });
  }

  return { skills, sources };
}

/** The human rendering: the skills, then every source consulted, empty ones included. */
export function renderSkillInventory(inventory: SkillInventory): string {
  const lines: string[] = [];
  if (inventory.skills.length === 0) {
    lines.push("No skills are available to this install.");
  } else {
    lines.push(`Skills (${inventory.skills.length}):`);
    for (const skill of inventory.skills) {
      const version = skill.version !== undefined ? `@${skill.version}` : "";
      lines.push(`  ${skill.name}${version}  [${skill.origin}]  ${consentText(skill.description ?? "", Number.POSITIVE_INFINITY)}`.trimEnd());
      lines.push(`      from ${skill.source}`);
    }
  }
  lines.push("");
  lines.push("Sources consulted:");
  for (const source of inventory.sources) {
    const state = source.present ? `${source.count} skill${source.count === 1 ? "" : "s"}` : "not present";
    lines.push(`  ${source.origin}: ${source.location} — ${state}`);
    if (source.note !== undefined) {
      lines.push(`      ${source.note}`);
    }
  }
  return lines.map(printableName).join("\n");
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "./environment-variable-name.js";
import { discoverSkillFiles } from "./chat/skill-files.js";
import { consentText } from "./consent-text.js";
import { printableName } from "./chat/terminal-text-sanitizer.js";
