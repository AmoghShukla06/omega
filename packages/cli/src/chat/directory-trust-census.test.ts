/**
 * Directory-trust census: every place in the CLI source that reads a directory's trust state, and what that read
 * gates.
 *
 * GATED_SITES lists each reader as it stood in the core-20261127 source snapshot (tree 65aa2b3b), with the line it sat
 * on there and the relaxation it decides. Each row names the exact call text, so the table cannot silently drift from
 * the code it describes: the first test below reads every file and fails when a row's call is gone, unless the row is
 * listed in REPLACED_SITES with what replaced it.
 *
 * THE CENSUS. One predicate decides every relaxation: `directoryTrustAllowsRelaxations` (`decision === "trusted" &&
 * chainOk`), or `directoryTrustAutoApprovalGate`, which wraps it. The tests below fail when a source file outside
 * directory-trust.ts reads trust another way: a direct read of the trust log or a resolution, a comparison on a
 * decision value, or an instruction gate fed by anything but the predicate. A reader that decides no relaxation (a
 * trust card's wording, a re-decision) is allowed only where NON_GATING_READERS names it, with the reason.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export interface GatedSite {
  /** Path under packages/cli/src. */
  readonly file: string;
  /** The line the read sat on in the core-20261127 snapshot (informational; the call text is what is checked). */
  readonly baseLine: number;
  /** The call that reads trust, as written in the file. */
  readonly call: string;
  /** What the read decides. */
  readonly gates: string;
}

/** Every read of directory trust in the core-20261127 snapshot, outside directory-trust.ts itself. */
export const GATED_SITES: readonly GatedSite[] = [
  { file: "chat-command.ts", baseLine: 894, call: "directoryTrustAutoApprovalGate({ workspaceRoot, env: io.env ?? process.env })", gates: "line-mode chat approval gate: saved approval rules and /approve session prefixes auto-approve" },
  { file: "chat-command.ts", baseLine: 925, call: "trustAllowsFileInstructions: directoryTrustAllowsRelaxations({ workspaceRoot, env: io.env ?? process.env })", gates: "line-mode system prompt: repo instruction files (AGENTS.md, CLAUDE.md and the rest)" },
  { file: "chat-command.ts", baseLine: 954, call: "chatApprovalPosture(() => operatorState.permissionMode, directoryTrustAutoApprovalGate({ workspaceRoot, env: io.env ?? process.env }))", gates: "line-mode delegated member and orchestration approval posture" },
  { file: "chat-command.ts", baseLine: 988, call: "trustAllowsFileInstructions: directoryTrustAllowsRelaxations({ workspaceRoot, env: io.env ?? process.env })", gates: "line-mode /instructions reload: repo instruction files" },
  { file: "chat/unattended-trust-gate.ts", baseLine: 211, call: "return directoryTrustAllowsRelaxations(input)", gates: "the reduced-trust session notice (chat-command.ts:597, tui/live-controller.ts:5483) and whether a piped run stops at its first command" },
  { file: "chat/background-runtime.ts", baseLine: 613, call: "trustAllowsAutoApprovals: directoryTrustAutoApprovalGate({", gates: "background-lane approval gate: carried /approve prefixes and saved rules" },
  { file: "chat/learned-skills-loader.ts", baseLine: 103, call: "directoryTrustAllowsRelaxations({ workspaceRoot: root, env })", gates: "stored learned skills, runbooks and signed skills loaded into the chat" },
  { file: "chat/workspace-subagents.ts", baseLine: 48, call: "!directoryTrustAllowsRelaxations({ workspaceRoot, env: io.env ?? process.env })", gates: ".omega/agents/*.json workspace subagents admitted (their spec text is a subagent system prompt)" },
  { file: "chat/slash-command-composition.ts", baseLine: 938, call: "getTrustAllowsFileInstructions: () => directoryTrustAllowsRelaxations({", gates: "/init project scan: repo instruction files" },
  { file: "chat/tui/live-controller.ts", baseLine: 5965, call: "const trustOk = directoryTrustAllowsRelaxations({", gates: "TUI approval overlay: a saved approval rule answers without asking" },
  { file: "chat/tui/live-controller.ts", baseLine: 6072, call: "directoryTrustAutoApprovalGate({ workspaceRoot: options.workspaceRoot, env: options.io.env ?? process.env }),", gates: "TUI chat approval gate: saved rules and /approve prefixes" },
  { file: "chat/tui/live-controller.ts", baseLine: 6090, call: "() => { const rules = loadApprovalRules(options.workspaceRoot); return rules.chainOk ? rules.rules : []; }, directoryTrustAutoApprovalGate(", gates: "TUI forged-tool test approval gate" },
  { file: "chat/tui/live-controller.ts", baseLine: 6107, call: "chatApprovalPosture(() => operatorState.permissionMode, directoryTrustAutoApprovalGate({ workspaceRoot: options.workspaceRoot, env: options.io.env ?? process.env }))", gates: "TUI delegated member and orchestration approval posture" },
  { file: "chat/tui/live-controller.ts", baseLine: 6287, call: "const trustAllowsFileInstructions = directoryTrustAllowsRelaxations({ workspaceRoot: options.workspaceRoot, env: options.io.env ?? process.env });", gates: "TUI system prompt at start: repo instruction files" },
  { file: "chat/tui/live-controller.ts", baseLine: 6325, call: "trustAllowsFileInstructions: directoryTrustAllowsRelaxations({ workspaceRoot: options.workspaceRoot, env: options.io.env ?? process.env })", gates: "TUI instruction rebuild (/instructions reload, a trust card or /trust answer)" },
  { file: "code-worker-chat-runtime.ts", baseLine: 672, call: "if (!directoryTrustAutoApprovalGate({ workspaceRoot: input.sandboxRoot, env: input.env ?? process.env })()) process.stderr.write(codeWorkerReducedNotice(input, false));", gates: "code-worker reduced-trust notice" },
  { file: "code-worker-chat-runtime.ts", baseLine: 673, call: "const codeWorkerTrustGate = directoryTrustAutoApprovalGate({", gates: "code-worker governance approval posture" },
  { file: "code-worker-chat-runtime.ts", baseLine: 1708, call: "if (directoryTrustAutoApprovalGate({ workspaceRoot: input.sandboxRoot, env: input.env ?? process.env })()) return organOn;", gates: "code-worker forge (forged tools built and loaded)" },
  { file: "code-worker-chat-runtime.ts", baseLine: 1732, call: "const trust = directoryTrustAutoApprovalGate({ workspaceRoot: input.sandboxRoot, env: input.env ?? process.env });", gates: "code-worker approvalRequired: terminal.exec, network and forge tools stop the run" },
  { file: "code-worker-chat-runtime.ts", baseLine: 1747, call: "const trust = directoryTrustAutoApprovalGate({ workspaceRoot: input.sandboxRoot, env: input.env ?? process.env });", gates: "code-worker approveTool: the unattended refusal" },
  { file: "web-command.ts", baseLine: 374, call: "webReducedTrustNotice(directoryTrustAutoApprovalGate({ workspaceRoot, env: options.env ?? process.env }), workspaceRoot)", gates: "omega web reduced-trust notice" },
  { file: "web-command.ts", baseLine: 413, call: "approvalRequired: webReducedTrustApprovalRequirement(directoryTrustAutoApprovalGate({ workspaceRoot, env: options.env ?? process.env }), options.env ?? process.env)", gates: "omega web: network tools go to the gate" },
  { file: "web-command.ts", baseLine: 415, call: "trustAllowsAutoApprovals: directoryTrustAutoApprovalGate({", gates: "omega web approval handler: unattended refusal of commands" },
  { file: "chat/chat-forge-wiring.ts", baseLine: 78, call: "const trust = resolveDirectoryTrust(input);", gates: "chat forge posture: forge_tool / improve_tool approval reason and forged-tool status (read trust its own way)" },
  { file: "chat/directory-trust-argv.ts", baseLine: 155, call: "resolveDirectoryTrust({ workspaceRoot: input.workspaceRoot, env }).decision", gates: "--trust-directory: the decision being changed (not a relaxation)" },
  { file: "chat/directory-trust-argv.ts", baseLine: 199, call: "return shouldRunDirectoryTrustCeremony({ workspaceRoot: input.workspaceRoot, env: input.env ?? process.env });", gates: "whether the TUI mounts the launch trust card (not a relaxation)" },
  { file: "chat/directory-trust-command.ts", baseLine: 127, call: "const before = resolveDirectoryTrust({ workspaceRoot: directory, env: io.env });", gates: "omega permissions trust-directory: the decision being changed (not a relaxation)" },
  { file: "chat/tui/App.tsx", baseLine: 673, call: "trustCardOpensOn({ card: \"launch\"", gates: "which option the launch trust card opens on" },
  { file: "chat/tui/App.tsx", baseLine: 1785, call: "trustCommandCard(resolveDirectoryTrust({ workspaceRoot, ...trustEnv }), savedDirectoryTrustDecision({ workspaceRoot, ...trustEnv }))", gates: "/trust card: its current-state line and where it opens (not a relaxation)" },
  { file: "chat/tui/entry.tsx", baseLine: 667, call: "trustCeremonyNeededAfterArgv(trustArgv, { workspaceRoot, env: trustEnv })", gates: "whether the TUI shows the launch trust card (not a relaxation)" }
];

/** BASE rows whose call text was replaced, keyed `file:baseLine`, with what reads trust there in this tree. */
export const REPLACED_SITES: Readonly<Record<string, string>> = {
  "chat/chat-forge-wiring.ts:78": "chatForgeDirectoryPosture returns directoryTrustAllowsRelaxations(input) ? \"trusted\" : \"reduced\"",
  "chat/tui/App.tsx:673": "the launch card opens on reduced: trustCardOpensOn({ card: \"launch\" }) reads no trust state",
  "chat-command.ts:925": "readProjectInstructions passes trustAllowsFileInstructions: instructionTrust = directoryTrustAllowsRelaxations(...); instructionTrustChanged() compares it on every input line, at each turn and in /instructions",
  "chat-command.ts:954": "chatApprovalPosture(runtimePermissionMode, directoryTrustAutoApprovalGate({ workspaceRoot, env: io.env ?? process.env })) keeps the predicate gate while clamping auto-edit for background lanes",
  "chat-command.ts:988": "the /instructions reload calls readProjectInstructions(true): a fresh config load and a fresh predicate read",
  "chat/tui/live-controller.ts:6107": "chatApprovalPosture(permissionModeForRun, directoryTrustAutoApprovalGate({ workspaceRoot: options.workspaceRoot, env: options.io.env ?? process.env })) keeps the predicate gate while clamping auto-edit for background lanes",
  "chat/tui/live-controller.ts:6287": "readProjectInstructions passes trustAllowsFileInstructions: liveInstructionTrust = directoryTrustAllowsRelaxations(...)",
  "chat/tui/live-controller.ts:6325": "the rebuild calls readProjectInstructions(true); liveInstructionTrustChanged() compares liveInstructionTrust at turn start, in /instructions and before a slash command runs"
};

/** Readers of the predicate added after the core-20261127 snapshot, and what each gates. */
export const ADDED_GATED_SITES: readonly { readonly file: string; readonly gates: string }[] = [
  { file: "chat/config.ts", gates: "the project config's setup.projectInstructions, setup.sandboxRoots and setup.commands at every config load" },
  { file: "chat/tool-runtime.ts", gates: "the project config's setup.sandboxRoots read roots, re-read when trust is withdrawn mid-session" },
  { file: "chat/startup-remediation-shell.ts", gates: "/instructions in the startup remediation shell: repo instruction files" },
  { file: "chat/setup-wizard.ts", gates: "/setup verify: repo instruction files" },
  { file: "chat/saved-workflows.ts", gates: "workspace-scoped saved workflows listed and loaded" },
  { file: "chat/saved-workflow-lane.ts", gates: "a workspace-scoped saved workflow run as a lane" },
  { file: "chat/scheduler-store.ts", gates: "workspaceOmegaStoresTrusted: the workspace's .omega scheduled tasks and forged tools loaded, run and drained by the schedule daemon" },
  { file: "chat/tui/live-controller.ts", gates: "liveInstructionTrustChanged: the layered instruction files and setup note rebuilt when the trust answer changed" },
  { file: "chat-command.ts", gates: "instructionTrustChanged: the layered instruction files and setup note read again when the trust answer changed" },
  { file: "connect/model-registry-providers.ts", gates: "a project .omega/models.json's providers (base URL, key reference, headers) offered to the picker and backend resolution" },
  { file: "connect/model-registry-overlay.ts", gates: "loadModelRegistry: a project .omega/models.json's models, hidden models and compaction applied to sessions, the picker and the catalog" }
];

/**
 * Consumers of the predicate's answer that read no trust state themselves: each takes the boolean an ADDED or GATED
 * site computed, and only `true` reads as trusted.
 */
export const ANSWER_CONSUMERS: Readonly<Record<string, string>> = {
  "chat/project-instructions.ts": "collectProjectInstructions: trustAllowsFileInstructions (required) === true decides the layered files and the repo setup note",
  "instruction-files.ts": "loadInstructionFiles: `trusted` decides every non-user layer, import and rule; untrusted, a file is a receipt and is not opened",
  "chat/instruction-prompt-refresh.ts": "refreshInstructionSpec: swaps the project block it is handed, built from the answer above"
};

/**
 * Files that read trust state without deciding a relaxation, and why. Everything else outside directory-trust.ts must
 * go through the predicate.
 */
export const NON_GATING_READERS: Readonly<Record<string, string>> = {
  "chat/directory-trust-argv.ts": "--trust-directory compares the decision being asserted with the one recorded (re-decision rules)",
  "connect/project-provider-boundary.ts": "when the folder was trusted, to tell whether an earlier release already used its providers (connect/model-registry-providers.ts reads the trust itself through the predicate)",
  "chat/directory-trust-command.ts": "omega permissions trust-directory compares the decision being recorded with the one recorded",
  "chat/tui/App.tsx": "the /trust card's current-state line and the note after a choice (wording only)",
  "chat/directory-trust-line-card.ts": "line mode's trust card: which note follows the operator's answer (wording only)",
  "chat/tui/components/TrustPrompt.tsx": "where a trust card opens, through trustResolutionAllowsRelaxations (the predicate over a resolution in hand)",
  "chat/tui/trust-restart.ts": "after an answer on the /trust card: whether to try a refused start again (the start reads trust through the predicate) and the note that follows (wording only)"
};

/** The predicate and the gate constructor that wraps it: the only ways a gated site may read trust. */
const PREDICATE_CALLS = ["directoryTrustAllowsRelaxations(", "directoryTrustAutoApprovalGate("] as const;

/** Reads of trust state other than the predicate. */
const OTHER_TRUST_READS = [
  "resolveDirectoryTrust(",
  "loadDirectoryTrustLog(",
  "trustDecisionInHand(",
  "directoryTrustPosture(",
  "savedDirectoryTrustDecision(",
  "trustResolutionAllowsRelaxations(",
  "verifyDirectoryTrustChain("
] as const;

/** A comparison on a decision value: `decision === "trusted"`, `.decision !== "reduced"` and the like. */
const DECISION_COMPARISON = /\bdecision\s*[!=]==\s*["'](trusted|reduced)["']|["'](trusted|reduced)["']\s*[!=]==\s*[\w.?]*decision\b/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    if (!/\.(ts|tsx)$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name) || entry.name.endsWith(".d.ts")) return [];
    return [full];
  });
}

/** Comments out, so a doc-comment mention is not read as a call. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

const OWNERS = new Set(["chat/directory-trust.ts", "chat/directory-trust-in-hand.ts"]);

function relative(file: string): string {
  return path.relative(SRC_ROOT, file).split(path.sep).join("/");
}

describe("directory-trust census: the gated-site table", () => {
  it("every listed site is present in its file, or listed with what replaced it", () => {
    const missing = GATED_SITES.filter((site) => REPLACED_SITES[`${site.file}:${site.baseLine}`] === undefined
      && !readFileSync(path.join(SRC_ROOT, site.file), "utf8").includes(site.call));
    expect(missing.map((site) => `${site.file}:${site.baseLine}`)).toEqual([]);
  });

  it("every gated site in the tables reads trust through the predicate", () => {
    const gated = [...new Set([...GATED_SITES, ...ADDED_GATED_SITES].map((site) => site.file))].filter((file) => NON_GATING_READERS[file] === undefined && !file.endsWith("entry.tsx"));
    const offenders = gated.filter((file) => !PREDICATE_CALLS.some((call) => withoutComments(readFileSync(path.join(SRC_ROOT, file), "utf8")).includes(call)));
    expect(offenders).toEqual([]);
  });
});

describe("directory-trust census: consumers of the answer", () => {
  it("each consumer takes the answer as a boolean, reads no trust state, and only `true` reads as trusted", () => {
    const offenders: string[] = [];
    for (const file of Object.keys(ANSWER_CONSUMERS)) {
      const source = withoutComments(readFileSync(path.join(SRC_ROOT, file), "utf8"));
      if ([...PREDICATE_CALLS, ...OTHER_TRUST_READS].some((call) => source.includes(call))) offenders.push(`${file}: reads trust itself`);
    }
    expect(offenders).toEqual([]);
    const instructions = withoutComments(readFileSync(path.join(SRC_ROOT, "chat", "project-instructions.ts"), "utf8"));
    expect(instructions).toContain("readonly trustAllowsFileInstructions: boolean;");
    expect(instructions).toContain("input.trustAllowsFileInstructions === true");
  });
});

describe("directory-trust census: one predicate", () => {
  it("the predicate is `decision === \"trusted\" && chainOk`, and the gate constructor wraps it", () => {
    const owner = withoutComments(readFileSync(path.join(SRC_ROOT, "chat", "directory-trust.ts"), "utf8"));
    expect(owner).toContain("return trustResolutionAllowsRelaxations(resolveDirectoryTrust(input));");
    expect(owner).toContain("return trust.chainOk && trust.decision === \"trusted\";");
    expect(owner).toMatch(/return \(\) => directoryTrustAllowsRelaxations\(\{/);
    // The read that let an undecided directory through: anything but `trusted` counted as allowed.
    expect(owner).not.toMatch(/decision\s*!==\s*"reduced"/);
  });

  it("no source file outside directory-trust.ts reads trust state another way", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC_ROOT)) {
      const name = relative(file);
      if (OWNERS.has(name)) continue;
      const source = withoutComments(readFileSync(file, "utf8"));
      for (const read of OTHER_TRUST_READS) {
        // The identifier, not only a call: an import under another name is a read too.
        if (new RegExp(`\\b${read.slice(0, -1)}\\b`).test(source) && NON_GATING_READERS[name] === undefined) offenders.push(`${name}: ${read.slice(0, -1)}`);
      }
      if (NON_GATING_READERS[name] === undefined && DECISION_COMPARISON.test(source)) {
        offenders.push(`${name}: compares a decision value`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("every instruction-file gate is fed by the predicate", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC_ROOT)) {
      const source = withoutComments(readFileSync(file, "utf8"));
      for (const match of source.matchAll(/(?<![.\w])(getTrustAllowsFileInstructions|trustAllowsFileInstructions)\??\s*(?:=(?!=)|:)\s*([^,;\n]+)/g)) {
        const value = match[2]!.trim();
        if (/^(input\.getTrustAllowsFileInstructions|input\.trustAllowsFileInstructions)\b/.test(value)) continue;
        if (value === "boolean" || value.startsWith("() => boolean") || value.startsWith("boolean")) continue;
        if (value.includes("directoryTrustAllowsRelaxations(")) continue;
        // A variable the same file assigns straight from the predicate.
        const variable = /^([A-Za-z_$][\w$]*)$/.exec(value)?.[1];
        if (variable !== undefined && new RegExp(`\\b${variable} = directoryTrustAllowsRelaxations\\(`).test(source)) continue;
        offenders.push(`${relative(file)}: ${match[1]} = ${value.slice(0, 80)}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("every project-instruction read passes the trust predicate's answer", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC_ROOT)) {
      const source = withoutComments(readFileSync(file, "utf8"));
      let index = source.indexOf("collectProjectInstructions({");
      while (index >= 0) {
        const call = source.slice(index, source.indexOf("})", index) + 2);
        if (!/trustAllowsFileInstructions\b/.test(call)) offenders.push(`${relative(file)}: ${call.slice(0, 80)}`);
        index = source.indexOf("collectProjectInstructions({", index + 1);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("every approval-posture getter handed to a gate is the shared constructor", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC_ROOT)) {
      const source = withoutComments(readFileSync(file, "utf8"));
      for (const match of source.matchAll(/\btrustAllowsAutoApprovals\s*:\s*([^,;\n]+)/g)) {
        const value = match[1]!.trim();
        if (value.startsWith("directoryTrustAutoApprovalGate(")) continue;
        // A typed field, or a getter forwarded from the caller that was itself handed the shared constructor.
        if (value.startsWith("() => boolean") || value.startsWith("(() => boolean)") || /^boolean\b/.test(value)) continue;
        if (/^(input|options)\.trustAllowsAutoApprovals\b/.test(value) || /^trust\b/.test(value) || /^codeWorkerTrustGate\(\)/.test(value)) continue;
        if (value.startsWith("trustAllowsAutoApprovals")) continue;
        if (value.startsWith("() => false")) continue;
        offenders.push(`${relative(file)}: trustAllowsAutoApprovals: ${value.slice(0, 80)}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
