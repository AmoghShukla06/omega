// GENERATED from research's VERIFIED claims-gate decisions (CHAT-LEARNED attempt-003,
// decisions.jsonl sha256 3e918ce0eb56c4bf4edd693e0cfba732a8ce5ea2e1f1caa39f372af70ac5528b). Do not edit by hand.
// Pins the in-product copy of the 72 omega-agent units: each source file contains the
// replacement text and no longer contains the denied text (short tokens are anchored with same-line context).
// Units 022 and 050 superseded, with 050-tryit added, by VERIFIED_DENIALS amend-learning-flag-001;
// decisions.jsonl sha256 bdf47aa5430743f628a622c60466850db8d67646038f7eecca2221cd0b4954c9.
// Unit chat-claims-usage-001 (full-screen /correct and /learn usage) added by VERIFIED_DENIALS amend-usage-001;
// decisions.jsonl sha256 62b28a19840868b22410926ccc9cb21dccc499706982ab4d83e98e0ad65d28b9.
// Units 030, 032 and 036 amended by (census diagnosis rd589, section 3.4): the SKILL.md split (learned-skills-loader.ts splitSet)
// counts and names split.stored, and 036 reads `${what}`, whose wording is pinned by chat-claims-036-what below.
// The denied strings below are test data, not product copy.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

interface ClaimsUnit { readonly unit: string; readonly file: string; readonly denied: string; readonly replacement: string; readonly anchored: boolean }

const UNITS: readonly ClaimsUnit[] = [
 {
  "unit": "chat-claims-002",
  "file": "command-palette.ts",
  "denied": "\"skills Omega has learned and can reuse\"",
  "replacement": "\"inspect skills, tools, sources, and load status\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-003",
  "file": "command-palette.ts",
  "denied": "\"conventions I've learned, with provenance\"",
  "replacement": "\"saved project conventions, with provenance\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-004",
  "file": "command-palette.ts",
  "denied": "\"teach a convention that applies in future sessions\"",
  "replacement": "\"submit a convention to the model\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-005",
  "file": "command-palette.ts",
  "denied": "\"preview or retract a learned convention — /rollback <id> --dry-run\"",
  "replacement": "\"preview or retract a stored convention — /rollback <id> --dry-run\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-051",
  "file": "component-release.ts",
  "denied": "\"Memory transparency, learned conventions, audits, and rollback routes.\"",
  "replacement": "\"Memory transparency, stored conventions, audits, and rollback routes.\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-052",
  "file": "component-release.ts",
  "denied": "\"letting the user inspect learned memory, search it, and review conflicts before it affects future turns\"",
  "replacement": "\"letting the user inspect stored memory, search it, and review conflicts in the visible records\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-053",
  "file": "component-release.ts",
  "denied": "\"memory is transparent, reviewable, and reversible enough to trust in chat\"",
  "replacement": "\"memory records have inspection, audit, and convention-removal commands\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-054",
  "file": "component-release.ts",
  "denied": "\"inspect, search, and review memory before it affects future turns\"",
  "replacement": "\"inspect, search, and review stored memory records\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-064",
  "file": "help-text.ts",
  "denied": "\"Learn no conventions from this session (alias: --learning off).\"",
  "replacement": "\"Save no conventions from this session (alias: --learning off).\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-065",
  "file": "help-text.ts",
  "denied": "\"Load no learned skill or runbook this session: no index or load_skill tool.\"",
  "replacement": "\"Load no stored skill or runbook this session: no index or load_skill tool.\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-055",
  "file": "home-surface.ts",
  "denied": "\"inspect scoped memory, learned conventions, provenance, conflicts, and rollback path\"",
  "replacement": "\"inspect scoped memory, stored conventions, provenance, conflicts, and rollback path\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-026",
  "file": "learned-skills-loader.ts",
  "denied": "\"--no-learned-skills is set, so no learned skill or runbook is loaded\"",
  "replacement": "\"--no-learned-skills is set, so no stored skill or runbook is loaded\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-027",
  "file": "learned-skills-loader.ts",
  "denied": "\"this directory runs reduced (or its trust log does not verify), so no learned skill or runbook is loaded\"",
  "replacement": "\"this directory runs reduced (or its trust log does not verify), so no stored skill or runbook is loaded\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-028",
  "file": "learned-skills-loader.ts",
  "denied": "`Learned skills: none loaded. ${withheld}.\\n`",
  "replacement": "`Stored skills: none loaded. ${withheld}.\\n`",
  "anchored": false
 },
 {
  "unit": "chat-claims-029",
  "file": "learned-skills-loader.ts",
  "denied": "`Learned skills: none loaded. ${set.withheld}.`",
  "replacement": "`Stored skills: none loaded. ${set.withheld}.`",
  "anchored": false
 },
 {
  "unit": "chat-claims-034",
  "file": "learned-skills-loader.ts",
  "denied": "    ? \"Learned skills: none loaded\"",
  "replacement": "    ? \"Stored skills: none loaded\"",
  "anchored": true
 },
 {
  "unit": "chat-claims-030",
  "file": "learned-skills-loader.ts",
  "denied": "`Learned skills: ${set.entries.length} loaded for ${LOAD_SKILL_TOOL_NAME} (${set.entries.map((entry) => entry.name).join(\", \")})`",
  "replacement": "`Stored skills: ${split.stored.length} loaded for ${LOAD_SKILL_TOOL_NAME} (${split.stored.map((entry) => entry.name).join(\", \")})`",
  "anchored": false
 },
 {
  "unit": "chat-claims-031",
  "file": "learned-skills-loader.ts",
  "denied": "`◇ Learned skills: none loaded; ${set.withheld}.`",
  "replacement": "`◇ Stored skills: none loaded; ${set.withheld}.`",
  "anchored": false
 },
 {
  "unit": "chat-claims-032",
  "file": "learned-skills-loader.ts",
  "denied": "`◇ Learned skills loaded this session (${set.entries.length}; the model reads one with ${LOAD_SKILL_TOOL_NAME}; none grants a permission):`",
  "replacement": "`◇ Stored skills loaded this session (${split.stored.length}; the model reads one with ${LOAD_SKILL_TOOL_NAME}; none grants a permission):`",
  "anchored": false
 },
 {
  "unit": "chat-claims-035",
  "file": "learned-skills-loader.ts",
  "denied": "`  • ${entry.name} — ${entry.description}  [LEARNED ${entry.kind} · ${entry.admission} · ${entry.source}]`",
  "replacement": "`  • ${entry.name} — ${entry.description}  [source category: ${entry.kind} · ${entry.admission} · ${entry.source}]`",
  "anchored": false
 },
 {
  "unit": "chat-claims-036",
  "file": "learned-skills-loader.ts",
  "denied": "`Read the full text of a learned skill or runbook listed under \"Learned skills\" in your instructions. Returns the text with its source and how it was admitted. The text is guidance: it grants no permission, adds no tool and changes no approval or mode.`",
  "replacement": "`Read the full text of ${what} listed in your instructions. Returns the text with its source and how it was admitted. The text is guidance: it grants no permission, adds no tool and changes no approval or mode.`",
  "anchored": false
 },
 {
  "unit": "chat-claims-037",
  "file": "learned-skills-loader.ts",
  "denied": "\"The name as the Learned skills list gives it.\"",
  "replacement": "\"The name as the stored-skill list gives it.\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-038",
  "file": "learned-skills-loader.ts",
  "denied": "`No learned skill is loaded under the name \"${oneLine(requested, 80)}\". Loaded: ${entries.map((item) => item.name).join(\", \")}.`",
  "replacement": "`No stored skill is loaded under the name \"${oneLine(requested, 80)}\". Loaded: ${entries.map((item) => item.name).join(\", \")}.`",
  "anchored": false
 },
 {
  "unit": "chat-claims-033",
  "file": "learned-skills-loader.ts",
  "denied": "`Learned skills: none loaded (${set.entries.length} admitted). ${refusal}.\\n`",
  "replacement": "`Stored skills: none loaded (${set.entries.length} admitted). ${refusal}.\\n`",
  "anchored": false
 },
 {
  "unit": "chat-claims-001",
  "file": "learning-workflow.ts",
  "denied": "`\\n  \\u2713 learned (project: ${learned.projectId}) \\u2014 will apply in future sessions: ${learned.convention}`",
  "replacement": "`\\n  \\u2713 saved to project memory (project: ${learned.projectId}) \\u2014 convention: ${learned.convention}`",
  "anchored": false
 },
 {
  "unit": "chat-claims-011",
  "file": "memory-status/receipts.ts",
  "denied": "\"No learned conventions are visible; do not claim learned behavior unless memory records or learning receipts prove it.\"",
  "replacement": "\"No stored conventions are visible; storage alone does not prove later use or improved behavior.\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-010",
  "file": "memory-status/tool.ts",
  "denied": "\"Passively inspect Omega chat memory and learning posture: scoped record counts, learned convention count, \" +\n      \"memory connector support, recent record ids/metadata without content, shared society-brain linkage, and safe \" +\n      \"operator/model commands. This tool is read-only and does not search, write, delete, or run a model turn.\"",
  "replacement": "\"Passively inspect Omega chat memory storage status: scoped record counts, stored convention count, \" +\n      \"memory connector support, recent record ids/metadata without content, shared society-brain linkage, and safe \" +\n      \"operator/model commands. This tool is read-only and does not search, write, delete, or run a model turn.\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-008",
  "file": "memory-tools.ts",
  "denied": "\"Persist a durable fact the user asks you to remember (their name, preferences, project details). It is \" +\n        \"stored in Omega's memory and AUTO-RECALLED into your context in future sessions — this is how you remember \" +\n        \"across conversations. Use it whenever the user says 'remember …' or states a lasting fact about themselves. \" +\n        \"Do NOT write memory files by hand.\"",
  "replacement": "\"Save a project-scoped fact the user asks you to remember (their name, preferences, project details). It is \" +\n        \"written to Omega's project memory; the result reports the storage check, not a guarantee of later use. \" +\n        \"Use it whenever the user says 'remember …' or states a lasting fact about themselves. \" +\n        \"Do NOT write memory files by hand.\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-006",
  "file": "memory-tools.ts",
  "denied": "\"stored and read back from disk — I'll recall this in future sessions\"",
  "replacement": "\"stored and read back from disk — project memory; view with /memory\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-007",
  "file": "memory-tools.ts",
  "denied": "\"stored (this store cannot verify durability past its own cache) — I'll recall this in future sessions\"",
  "replacement": "\"stored (this store cannot verify durability past its own cache) — project memory; view with /memory\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-009",
  "file": "memory-tools.ts",
  "denied": "\"Look up facts you've remembered about the user or project from Omega's memory. Relevant memories are also \" +\n        \"auto-injected each turn; use this to deliberately search for something specific.\"",
  "replacement": "\"Search stored facts about the user or project in Omega's memory. Results depend on the query and scope; \" +\n        \"use this to look for something specific, without a guarantee of a match.\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-012",
  "file": "memory-transparency-surface.ts",
  "denied": "\"missing learned-convention id\"",
  "replacement": "\"missing stored-convention id\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-013",
  "file": "memory-transparency-surface.ts",
  "denied": "`No learned convention with id '${id}' in project ${ctx.projectId}.`",
  "replacement": "`No stored convention with id '${id}' in project ${ctx.projectId}.`",
  "anchored": false
 },
 {
  "unit": "chat-claims-014",
  "file": "memory-transparency-surface.ts",
  "denied": "`\\n  \\u26a0 cannot roll back ${id}: no learned convention with that id in project ${ctx.projectId}.\\n`",
  "replacement": "`\\n  \\u26a0 cannot roll back ${id}: no stored convention with that id in project ${ctx.projectId}.\\n`",
  "anchored": false
 },
 {
  "unit": "chat-claims-015",
  "file": "memory-transparency-surface.ts",
  "denied": "`Memory record '${id}' is not a learned convention.`",
  "replacement": "`Memory record '${id}' is not a convention record.`",
  "anchored": false
 },
 {
  "unit": "chat-claims-016",
  "file": "memory-transparency-surface.ts",
  "denied": "`\\n  \\u26a0 cannot roll back ${id}: no learned convention with that id in project ${ctx.projectId}.\\n`",
  "replacement": "`\\n  \\u26a0 cannot roll back ${id}: no stored convention with that id in project ${ctx.projectId}.\\n`",
  "anchored": false
 },
 {
  "unit": "chat-claims-017",
  "file": "memory-transparency-surface.ts",
  "denied": "`\\n  \\u2713 rolled back ${id} \\u2014 \"${truncateText(record.content, 60)}\". The agent will not apply it in future turns.`",
  "replacement": "`\\n  \\u2713 rolled back ${id} \\u2014 \"${truncateText(record.content, 60)}\". Removed from project memory.`",
  "anchored": false
 },
 {
  "unit": "chat-claims-018",
  "file": "memory-transparency-surface.ts",
  "denied": "`\\n     recorded in the audit log (governed delete \\u00b7 actor ${actor.userId}); you can re-learn it later.\\n`",
  "replacement": "`\\n     delete actor ${actor.userId}; use /audit for available history or /correct to submit it again.\\n`",
  "anchored": false
 },
 {
  "unit": "chat-claims-019",
  "file": "memory-transparency-surface.ts",
  "denied": "ountLabel(learnedCount, \"learned\")})`,",
  "replacement": "ountLabel(learnedCount, \"convention\")})`,",
  "anchored": true
 },
 {
  "unit": "chat-claims-020",
  "file": "memory-transparency-surface.ts",
  "denied": "el(status.learnedCount, \"learned\")}) ` +",
  "replacement": "el(status.learnedCount, \"convention\")}) ` +",
  "anchored": true
 },
 {
  "unit": "chat-claims-021",
  "file": "memory-transparency-surface.ts",
  "denied": "`  ${sectionRule(`learned \\u00b7 ${projectId}`, width, style)}`",
  "replacement": "`  ${sectionRule(`conventions \\u00b7 ${projectId}`, width, style)}`",
  "anchored": false
 },
 {
  "unit": "chat-claims-022",
  "file": "memory-transparency-surface.ts",
  "denied": "\"no stored conventions \\u2014 /correct or /learn submits one; saving needs --learning on.\"",
  "replacement": "\"no stored conventions — /correct or /learn:\\n  line mode can save; capture is on by default.\\n  --no-learning turns capture off.\\n  Full-screen sends a message; no convention capture.\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-023",
  "file": "memory-transparency-surface.ts",
  "denied": "`  ${sectionRule(`learned \\u00b7 ${records.length}`, width, style)}`",
  "replacement": "`  ${sectionRule(`conventions \\u00b7 ${records.length}`, width, style)}`",
  "anchored": false
 },
 {
  "unit": "chat-claims-024",
  "file": "memory-transparency-surface.ts",
  "denied": "`  \\u2502  /rollback ${record.id} to retract \\u2014 the agent will stop applying it\\n`",
  "replacement": "`  \\u2502  /rollback ${record.id} to request removal from project memory\\n`",
  "anchored": false
 },
 {
  "unit": "chat-claims-025",
  "file": "memory-transparency-surface.ts",
  "denied": "tring\" ? `via ${via}` : \"applied\";",
  "replacement": "tring\" ? `via ${via}` : \"stored\";",
  "anchored": true
 },
 {
  "unit": "chat-claims-039",
  "file": "onboarding-steps.ts",
  "denied": " tuiId: \"index\", label: \"learn your project\" },",
  "replacement": " tuiId: \"index\", label: \"scan your project\" },",
  "anchored": true
 },
 {
  "unit": "chat-claims-040",
  "file": "onboarding-wizard.ts",
  "denied": "      `  ${s.bold(\"Learn your project\")}`,",
  "replacement": "      `  ${s.bold(\"Scan your project\")}`,",
  "anchored": true
 },
 {
  "unit": "chat-claims-041",
  "file": "onboarding-wizard.ts",
  "denied": "\"Let omega read your repo's structure so answers are grounded in your code.\"",
  "replacement": "\"Let omega scan your repo's structure; inspect stored notes with /memory.\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-042",
  "file": "onboarding-wizard.ts",
  "denied": "\"set up omega — pick your AI, add its key, learn your project (first-run wizard)\"",
  "replacement": "\"set up omega — pick your AI, add its key, scan your project (first-run wizard)\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-057",
  "file": "organism-cockpit.ts",
  "denied": "\"ground work in durable memory, learned rules, and pinned context\"",
  "replacement": "\"inspect stored memory, project conventions, and pinned context\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-047",
  "file": "project-init-surface.ts",
  "denied": "\"  Later turns in this project will recall its structure (see /memory).\\n\"",
  "replacement": "\"  Project scan complete; inspect stored records with /memory.\\n\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-045",
  "file": "release-quickstart.ts",
  "denied": "\"  /init         learn this project (takes a few seconds)\"",
  "replacement": "\"  /init         scan this project and inspect its structure\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-056",
  "file": "setup-surface.ts",
  "denied": "\"inspect project memory, learned conventions, conflicts, and rollback/audit receipts\"",
  "replacement": "\"inspect project memory, stored conventions, conflicts, and rollback/audit receipts\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-058",
  "file": "status-formatters.ts",
  "denied": "      label: \"Learned conventions\",",
  "replacement": "      label: \"Stored conventions\",",
  "anchored": true
 },
 {
  "unit": "chat-claims-059",
  "file": "status-formatters.ts",
  "denied": "    styledKv(s, \"learned conventions\", `${onOff(s, input.lear",
  "replacement": "    styledKv(s, \"convention capture\", `${onOff(s, input.lear",
  "anchored": true
 },
 {
  "unit": "chat-claims-060",
  "file": "status-tool-card-summary.ts",
  "denied": "` · learned ${numberField(memory, \"learnedCount\") ?? 0}`",
  "replacement": "` · conventions ${numberField(memory, \"learnedCount\") ?? 0}`",
  "anchored": false
 },
 {
  "unit": "chat-claims-048",
  "file": "tour-surface.ts",
  "denied": "    title: \"Memory that compounds\",",
  "replacement": "    title: \"Inspect project memory\",",
  "anchored": true
 },
 {
  "unit": "chat-claims-049",
  "file": "tour-surface.ts",
  "denied": "\"omega recalls relevant project memory into each turn automatically (you'll see ↺ recalled …),\"",
  "replacement": "\"Use /memory to inspect stored project records and /recall to search for a specific fact,\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-050",
  "file": "tour-surface.ts",
  "denied": "\"and /correct to submit a convention; saving needs --learning on.\"",
  "replacement": "\"and /correct: line mode can save; capture defaults to on.\\n  --no-learning turns capture off.\\n  Full-screen sends a message; no convention capture.\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-050-tryit",
  "file": "tour-surface.ts",
  "denied": "\"/memory        ·  /correct <a convention to remember>\"",
  "replacement": "\"/memory        ·  /correct <convention text>\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-066",
  "file": "tui/App.tsx",
  "denied": "\"🔧 No custom tools yet. When Omega builds a tool while solving a task and its tests pass, it saves the tool and offers it again in later sessions.\"",
  "replacement": "\"◇ No custom tools listed. This view shows stored tool entries; /forge shows the current tool-building settings.\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-067",
  "file": "tui/App.tsx",
  "denied": "`🔧 Tools Omega built for itself (${skills.length}, kept across sessions):\\n${skills.map((s) => `  • ${s.name} — ${s.description}`).join(\"\\n\")}`",
  "replacement": "`◇ Stored custom tools (${skills.length}, listed now):\\n${skills.map((s) => `  • ${s.name} — ${s.description}`).join(\"\\n\")}`",
  "anchored": false
 },
 {
  "unit": "chat-claims-usage-001",
  "file": "tui/App.tsx",
  "denied": "`Usage: ${command} <what Omega should remember>  (e.g. \\`${command} always write dates as ISO-8601\\`)`",
  "replacement": "`Usage: ${command} <text to send>\\n  (e.g. \\`${command} use ISO-8601 dates\\`)`",
  "anchored": false
 },
 {
  "unit": "chat-claims-043",
  "file": "tui/components/OnboardingWizard.tsx",
  "denied": "\"your terminal agent — it plans, runs tools, and learns over time.\"",
  "replacement": "\"your terminal agent — work on tasks, run tools, and inspect project memory.\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-044",
  "file": "tui/components/OnboardingWizard.tsx",
  "denied": "\"this setup signs you in, picks a model, connects tools, and learns your project — about a minute.\"",
  "replacement": "\"this setup signs you in, picks a model, connects tools, and offers a project scan — about a minute.\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-091",
  "file": "tui/slash-discovery.ts",
  "denied": "\"inspect, teach, or erase project memory with provenance\"",
  "replacement": "\"inspect, store, or erase project memory with provenance\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-061",
  "file": "tui/slash-discovery.ts",
  "denied": "\"project memory and learned conventions\"",
  "replacement": "\"project memory and stored conventions\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-062",
  "file": "tui/slash-discovery.ts",
  "denied": "\"project memory and learned conventions\"",
  "replacement": "\"project memory and stored conventions\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-063",
  "file": "tui/slash-discovery.ts",
  "denied": "\"learned conventions with provenance\"",
  "replacement": "\"stored conventions with provenance\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-092",
  "file": "tui/slash-discovery.ts",
  "denied": "abel: \"Memory\", detail: \"teach a convention\" },",
  "replacement": "abel: \"Memory\", detail: \"submit a convention\" },",
  "anchored": true
 },
 {
  "unit": "chat-claims-068",
  "file": "tui/slash.ts",
  "denied": "\"custom tools Omega has built for itself (saved across sessions)\"",
  "replacement": "\"inspect stored custom tools and loaded skill entries\"",
  "anchored": false
 },
 {
  "unit": "chat-claims-046",
  "file": "welcome-surface.ts",
  "denied": "    action(\"/init\", \"learn this project\"),",
  "replacement": "    action(\"/init\", \"scan this project\"),",
  "anchored": true
 }
];

describe("claims gate CHAT-LEARNED: in-product copy", () => {
  it("covers every omega-agent unit exactly once", () => {
    expect(new Set(UNITS.map((u) => u.unit)).size).toBe(72);
  });
  for (const u of UNITS) {
    it(`${u.unit} ${u.file}`, () => {
      const source = readFileSync(fileURLToPath(new URL(u.file, import.meta.url)), "utf8");
      expect(source.includes(u.replacement)).toBe(true);
      expect(source.includes(u.denied)).toBe(false);
    });
  }
});

// chat-claims-036's load_skill description reads `${what}`, so the wording `what` can take is pinned here, found
// by its declaration in createLoadSkillTool: a stored skill, runbook or skill file, and not "a learned skill".
describe("claims gate CHAT-LEARNED: the load_skill description's subject", () => {
  it("chat-claims-036-what learned-skills-loader.ts", () => {
    const source = readFileSync(fileURLToPath(new URL("learned-skills-loader.ts", import.meta.url)), "utf8");
    const declared = source.split("\n").filter((line) => /^\s*const what = /.test(line));
    expect(declared).toHaveLength(1);
    expect(declared[0]).toContain('? "a stored skill, runbook or skill file" : "a stored skill or runbook";');
    expect(declared[0]).not.toMatch(/learned skill/i);
  });
});

// Mirrored slash-commands.md table cells (MIRROR.json 9376be58d692ffc1...): the docs table equals the palette summaries.
const DOCS_CELLS = [
 {
  "unit": "chat-claims-003",
  "command": "/learned",
  "denied": "| `/learned` |  | conventions I've learned, with provenance | instant |",
  "replacement": "| `/learned` |  | saved project conventions, with provenance | instant |"
 },
 {
  "unit": "chat-claims-004",
  "command": "/correct",
  "denied": "| `/correct` | `/learn` | teach a convention that applies in future sessions | asks the AI |",
  "replacement": "| `/correct` | `/learn` | submit a convention to the model | asks the AI |"
 },
 {
  "unit": "chat-claims-005",
  "command": "/rollback",
  "denied": "| `/rollback` |  | preview or retract a learned convention — `/rollback <id> --dry-run` | instant |",
  "replacement": "| `/rollback` |  | preview or retract a stored convention — `/rollback <id> --dry-run` | instant |"
 },
 {
  "unit": "chat-claims-002",
  "command": "/skills",
  "denied": "| `/skills` |  | skills Omega has learned and can reuse | instant |",
  "replacement": "| `/skills` |  | inspect skills, tools, sources, and load status | instant |"
 },
 {
  "unit": "chat-claims-068",
  "command": "/skills",
  "denied": "| `/skills` | `/forged` | custom tools Omega has built for itself (saved across sessions) | same name |",
  "replacement": "| `/skills` | `/forged` | inspect stored custom tools and loaded skill entries | same name |"
 }
];

describe("claims gate CHAT-LEARNED: mirrored docs table cells", () => {
  const page = readFileSync(fileURLToPath(new URL("../../../../docs/public-docs/chat/slash-commands.md", import.meta.url)), "utf8");
  for (const c of DOCS_CELLS) {
    it(`${c.unit} ${c.command}`, () => {
      expect(page.includes(c.replacement)).toBe(true);
      expect(page.includes(c.denied)).toBe(false);
    });
  }
});
