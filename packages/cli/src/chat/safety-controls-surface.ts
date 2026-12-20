import path from "node:path";
import { realpathSync } from "node:fs";
import { classifyOmegaCommandRisk, type OmegaCommandRiskLevel } from "@omega/core";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { looksUnclassifiedDestructive } from "./approval-gate.js";
import {
  APPROVAL_RULES_STORE_RELATIVE_PATH,
  loadApprovalRules,
  revokeApprovalRule,
  saveApprovalRule,
  type ApprovalRule
} from "./approval-rules.js";
import {
  formatControlReceipt,
  normalizeWhitespace,
  pushUniqueBounded,
  type ChatOperatorState
} from "./operator-state.js";
import { checkManagedModePolicy, loadManagedSettings } from "./managed-settings.js";
import { getTelemetryClient } from "../telemetry/index.js";
import { listPermissionProfiles, resolvePermissionProfile } from "./permission-profiles.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

export interface SafetyControlSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly workspaceRoot: string;
  readonly state: ChatOperatorState;
  /** The live session id is recorded for durable-rule audit receipts. */
  readonly sessionId?: string;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

interface ParsedSafetyArgs {
  readonly token: string;
  readonly input: string;
  readonly args: string;
  readonly value: string;
  readonly json: boolean;
}

const COMMAND_ERROR_PROTOCOL = "omega-chat-command-error/v0";
const SAFETY_CONTROL_PROTOCOL = "omega-chat-safety-control/v0";
const ROOT_PATH = path.parse(path.resolve(path.sep)).root;

type SafetyRiskTarget = "command-prefix" | "read-root";

interface SafetyRiskWarning {
  readonly code: string;
  readonly detail: string;
}

interface SafetyRiskMetadata {
  readonly target: SafetyRiskTarget;
  readonly classification: OmegaCommandRiskLevel;
  readonly factors: readonly string[];
  readonly warnings: readonly SafetyRiskWarning[];
}

export function createSafetyControlSlashCommands<Ctx>(
  input: SafetyControlSlashCommandInput
): readonly ChatSlashCommand<Ctx>[] {
  return [
    {
      name: "/sandbox-add-read-dir",
      aliases: ["/add-dir"],
      summary: "record an extra read directory request - /sandbox-add-read-dir <path> or /add-dir <path>",
      acceptsArgs: true,
      source: "builtin",
      run: (line) => runSandboxAddReadDirCommand(input, line)
    },
    {
      name: "/approve",
      summary: "manage shell command approvals - /approve [list|revoke|clear|--save <prefix>|<command>]",
      acceptsArgs: true,
      source: "builtin",
      run: (line) => runApproveCommand(input, line)
    },
    // W1-05 durable approval rules — the store behind the approval overlay's "always" choice.
    // These claim the `/permissions rules` / `/permissions revoke` sub-forms; the config-surface
    // `/permissions` matcher declines them so they reach here despite registering later.
    {
      name: "/permissions rules",
      summary: "list saved always-approval rules - /permissions rules",
      acceptsArgs: true,
      source: "builtin",
      match: (line) => /^\/permissions\s+rules(?:\s|$)/i.test(line.trim()),
      run: (line) => runPermissionsRulesCommand(input, line)
    },
    {
      name: "/permissions revoke",
      summary: "revoke a saved always-approval rule - /permissions revoke <id>",
      acceptsArgs: true,
      source: "builtin",
      match: (line) => /^\/permissions\s+revoke(?:\s|$)/i.test(line.trim()),
      run: (line) => runPermissionsRevokeCommand(input, line)
    },
    {
      name: "/permission-profile",
      aliases: ["/perm-profile"],
      summary: "list, inspect, or switch reusable permission profiles - /permission-profile [list|show <name>|use <name>]",
      acceptsArgs: true,
      source: "builtin",
      run: (line) => runPermissionProfileCommand(input, line)
    }
  ];
}

const APPROVAL_RULES_RECEIPT_PROTOCOL = "omega-chat-approval-rules/v0";
/** Stated on every rules receipt so the scope is never oversold. */
const APPROVAL_RULES_SCOPE_NOTE =
  "rules only skip the approval prompt — the sandbox denylist, destructive-shape escalation, and plan-mode blocks still apply; exact rules match one command and prefix rules match saved argv words";

function runPermissionsRulesCommand(input: SafetyControlSlashCommandInput, line: string): void {
  const parsed = parseSafetyArgs(input, line);
  const body = normalizeWhitespace(parsed.value.replace(/^rules\s*/i, ""));
  if (body.length > 0) {
    writeOut(input.io, formatSafetyControlArgumentError(parsed, {
      detail: "takes no arguments beyond the subcommand",
      valid: ["/permissions rules", "/permissions revoke <id>", "--json"],
      examples: ["/permissions rules", "/permissions rules --json", "/permissions revoke 3"]
    }));
    return;
  }
  const snapshot = loadApprovalRules(input.workspaceRoot);
  if (parsed.json) {
    writeOut(input.io, `${JSON.stringify({
      permissionsRules: {
        protocol: APPROVAL_RULES_RECEIPT_PROTOCOL,
        store: APPROVAL_RULES_STORE_RELATIVE_PATH,
        count: snapshot.rules.length,
        chainOk: snapshot.chainOk,
        applied: snapshot.chainOk,
        note: APPROVAL_RULES_SCOPE_NOTE,
        rules: snapshot.rules,
        ...(snapshot.quarantined !== undefined ? { quarantined: snapshot.quarantined } : {})
      }
    })}\n`);
    return;
  }
  const quarantineWarnings = (snapshot.quarantined ?? []).map((notice) =>
    `  ⚠ quarantined: ${notice.file} — a store that failed verification was moved aside; review it, then delete the file to clear this warning`);
  if (snapshot.rules.length === 0) {
    const corruptNote = snapshot.chainOk ? "" : "  (the store file failed verification and was ignored)\n";
    const quarantineNote = quarantineWarnings.length > 0 ? `${quarantineWarnings.join("\n")}\n` : "";
    writeOut(input.io, `\n  approval rules: none saved — pick "always" on an approval or use /approve --save <command prefix> to add one.\n${corruptNote}${quarantineNote}`);
    return;
  }
  const chainMark = snapshot.chainOk ? "chain ✓" : "chain ✗";
  const header = snapshot.chainOk
    ? `  approval rules: ${snapshot.rules.length} saved · ${chainMark} · store ${APPROVAL_RULES_STORE_RELATIVE_PATH}`
    : `  approval rules: ${snapshot.rules.length} listed · ${chainMark} — hash-chain verification FAILED; none of these auto-run, and revoke is blocked (the next "always" quarantines this store and starts fresh)`;
  const rows = snapshot.rules.map((rule) => `    ${formatApprovalRuleRow(rule, chainMark)}`);
  writeOut(input.io, [
    "",
    header,
    ...rows,
    ...quarantineWarnings,
    `  note: ${APPROVAL_RULES_SCOPE_NOTE}`,
    "  revoke: /permissions revoke <id>",
    ""
  ].join("\n"));
}

function formatApprovalRuleRow(rule: ApprovalRule, chainMark: string): string {
  return `#${rule.id}  ${rule.kind}  ${JSON.stringify(rule.pattern)}  saved ${formatRuleTimestamp(rule.createdAt)} · session ${rule.sessionId} · ${chainMark}`;
}

/** `07-04 14:02` (local time) like the design copy; falls back to the raw ISO string when unparseable. */
function formatRuleTimestamp(createdAt: string): string {
  const time = new Date(createdAt);
  if (Number.isNaN(time.getTime())) {
    return createdAt;
  }
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${pad(time.getMonth() + 1)}-${pad(time.getDate())} ${pad(time.getHours())}:${pad(time.getMinutes())}`;
}

function runPermissionsRevokeCommand(input: SafetyControlSlashCommandInput, line: string): void {
  const parsed = parseSafetyArgs(input, line);
  const target = normalizeWhitespace(parsed.value.replace(/^revoke\s*/i, ""));
  const id = /^#?\d+$/.test(target) ? Number.parseInt(target.replace(/^#/, ""), 10) : undefined;
  if (id === undefined) {
    writeOut(input.io, formatSafetyControlArgumentError(parsed, {
      detail: target.length === 0 ? "missing rule id to revoke" : `expects a numeric rule id, got "${target}"`,
      valid: ["/permissions revoke <id>", "/permissions rules", "--json"],
      examples: ["/permissions revoke 3", "/permissions rules"]
    }));
    return;
  }
  const result = revokeApprovalRule(input.workspaceRoot, id);
  if (parsed.json) {
    writeOut(input.io, `${JSON.stringify({
      permissionsRevoke: {
        protocol: APPROVAL_RULES_RECEIPT_PROTOCOL,
        store: APPROVAL_RULES_STORE_RELATIVE_PATH,
        id,
        removed: result.removed !== undefined,
        ...(result.removed !== undefined ? { pattern: result.removed.pattern } : {}),
        remaining: result.remaining,
        chainOk: result.chainOk,
        ...(result.chainOk ? {} : { blocked: "chain-verification-failed" })
      }
    })}\n`);
    return;
  }
  if (!result.chainOk) {
    // Fail-closed: revoking from an unverified store must never re-seal its survivors into a
    // chain the gate would honor. Nothing was rewritten; nothing auto-runs while the chain is broken.
    writeOut(input.io, [
      "",
      `  ✗ revoke blocked — the rules store failed hash-chain verification, so nothing was rewritten.`,
      `  no saved rule auto-runs while the chain is broken (fail-closed). review: /permissions rules ·`,
      `  answering "always" or using /approve --save on a future command quarantines the broken store and starts a fresh one.`,
      ""
    ].join("\n"));
    return;
  }
  if (result.removed === undefined) {
    writeOut(input.io, `\n  approval rules: no rule #${id} — /permissions rules lists the saved ids.\n`);
    return;
  }
  const remainderNote = result.remaining === 1 ? "1 rule remains" : `${result.remaining} rules remain`;
  writeOut(input.io, `\n  ✓ revoked rule #${id} — ${JSON.stringify(result.removed.pattern)} prompts again · ${remainderNote}\n`);
}

function runSandboxAddReadDirCommand(input: SafetyControlSlashCommandInput, line: string): void {
  const parsed = parseSafetyArgs(input, line);
  if (parsed.value.length === 0) {
    const usage = parsed.token === "/add-dir" ? "/add-dir <path>" : "/sandbox-add-read-dir <path>";
    const valid = Array.from(new Set([usage, "/sandbox-add-read-dir <path>", "/add-dir <path>", "--json"]));
    writeOut(input.io, formatSafetyControlArgumentError(parsed, {
      detail: "missing path",
      valid,
      examples: [
        `${usage.replace(" <path>", "")} ../shared`,
        "/sandbox-add-read-dir project notes --json",
        "/add-dir /tmp/reference --json"
      ]
    }));
    return;
  }

  const resolved = path.resolve(input.workspaceRoot, parsed.value);
  const risk = classifyReadRootRisk(resolved, input.workspaceRoot);
  pushUniqueBounded(input.state.extraReadDirs, resolved, 20);
  writeOut(input.io, formatSafetyControlReceipt("sandboxAddReadDir", {
    path: resolved,
    activeNow: true,
    access: "read-list",
    writeAccess: false,
    risk,
    note: "active for read/list operations in this process; write/delete/run stay confined to the workspace"
  }, parsed.json, true, safetyWorkflowCockpit(input).workflow));
}

function canonicalApprovalWorkingDirectory(workspaceRoot: string): string {
  const resolved = path.resolve(workspaceRoot);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function runApproveCommand(input: SafetyControlSlashCommandInput, line: string): void {
  const parsed = parseSafetyArgs(input, line);
  const value = normalizeWhitespace(parsed.value);
  const workflow = safetyWorkflowCockpit(input).workflow;
  if (value.length === 0 || /^list$/i.test(value)) {
    writeOut(input.io, formatApprovalList(input.state.approvedCommandPrefixes, parsed.json, workflow));
    return;
  }

  const save = /^--save(?:\s+|$)(.*)$/iu.exec(value);
  if (save !== null) {
    const command = normalizeWhitespace(save[1] ?? "");
    if (command.length === 0) {
      writeOut(input.io, formatSafetyControlArgumentError(parsed, {
        detail: "missing command prefix to save",
        valid: ["/approve --save <command prefix>", "/approve list", "/permissions rules", "--json"],
        examples: ["/approve --save npm test *", "/approve --save git status --json"]
      }));
      return;
    }
    if (isBroadCommandPrefix(command)) {
      writeOut(input.io, formatSafetyControlArgumentError(parsed, {
        detail: "saved command prefixes must contain at least two command words",
        valid: ["/approve --save <command prefix>", "/approve list", "/permissions rules", "--json"],
        examples: ["/approve --save npm test *", "/approve --save git status"]
      }));
      return;
    }
    const risk = classifyApprovalPrefixRisk(command);
    try {
      const saved = saveApprovalRule({
        workspaceRoot: input.workspaceRoot,
        pattern: command,
        kind: "command-prefix",
        sessionId: input.sessionId ?? "slash-command",
        ...(input.io.env !== undefined ? { env: input.io.env } : {})
      });
      writeOut(input.io, formatSavedApprovalRule(saved.rule, saved.created, risk, parsed.json, workflow));
    } catch (error) {
      const detail = error instanceof Error ? error.message : "unable to save approval rule";
      writeOut(input.io, formatSafetyControlArgumentError(parsed, {
        detail,
        valid: ["/approve --save <command prefix>", "/approve list", "/permissions rules", "--json"],
        examples: ["/approve --save npm test *", "/approve --save git status"]
      }));
    }
    return;
  }

  if (/^clear$/i.test(value)) {
    const cleared = input.state.approvedCommandPrefixes.length;
    input.state.approvedCommandPrefixes.length = 0;
    input.state.approvedCommandWorkingDirectories = {};
    writeOut(input.io, formatSafetyControlReceipt("approve", {
      action: "clear",
      cleared,
      approvals: 0
    }, parsed.json, true, workflow));
    return;
  }

  if (/^revoke$/i.test(value)) {
    writeOut(input.io, formatMissingApproveRevokeTarget(parsed));
    return;
  }

  const revoke = /^revoke\s+(.+)$/i.exec(value);
  if (revoke !== null) {
    const command = normalizeWhitespace(revoke[1] ?? "");
    if (command.length === 0) {
      writeOut(input.io, formatMissingApproveRevokeTarget(parsed));
      return;
    }
    const before = input.state.approvedCommandPrefixes.length;
    for (let index = input.state.approvedCommandPrefixes.length - 1; index >= 0; index -= 1) {
      if (input.state.approvedCommandPrefixes[index] === command) {
        input.state.approvedCommandPrefixes.splice(index, 1);
      }
    }
    const removed = before - input.state.approvedCommandPrefixes.length;
    if (removed > 0) {
      delete input.state.approvedCommandWorkingDirectories[command];
    }
    writeOut(input.io, formatSafetyControlReceipt("approve", {
      action: "revoke",
      command,
      removed,
      approvals: input.state.approvedCommandPrefixes.length
    }, parsed.json, removed > 0, workflow));
    return;
  }

  const command = value;
  const risk = classifyApprovalPrefixRisk(command);
  pushUniqueBounded(input.state.approvedCommandPrefixes, command, 20);
  for (const grantedCommand of Object.keys(input.state.approvedCommandWorkingDirectories)) {
    if (!input.state.approvedCommandPrefixes.includes(grantedCommand)) {
      delete input.state.approvedCommandWorkingDirectories[grantedCommand];
    }
  }
  input.state.approvedCommandWorkingDirectories[command] = canonicalApprovalWorkingDirectory(input.workspaceRoot);
  writeOut(input.io, formatSafetyControlReceipt("approve", {
    action: "add",
    command,
    risk,
    approvals: input.state.approvedCommandPrefixes.length,
    approvedCommands: [...input.state.approvedCommandPrefixes]
  }, parsed.json, true, workflow));
}

function formatApprovalList(
  prefixes: readonly string[],
  json: boolean,
  workflow: ChatWorkflowCockpitSummary | undefined
): string {
  const payload = {
    action: "list",
    approvals: prefixes.length,
    approvedCommands: [...prefixes],
    ...(workflow !== undefined ? { workflow } : {})
  };
  if (json) {
    return formatSafetyControlReceipt("approve", payload, true, false, undefined);
  }
  const workflowLine = workflow !== undefined ? `  workflow: ${formatWorkflowCockpitSummary(workflow)}\n` : "";
  if (prefixes.length === 0) {
    return `\n  approve: no session command approvals.\n${workflowLine}`;
  }
  return `\n  approve: ${prefixes.length} session approval${prefixes.length === 1 ? "" : "s"}\n${workflowLine}${prefixes.map((prefix) => `    - ${prefix}`).join("\n")}\n`;
}

function formatSavedApprovalRule(
  rule: ApprovalRule,
  created: boolean,
  risk: SafetyRiskMetadata,
  json: boolean,
  workflow: ChatWorkflowCockpitSummary | undefined
): string {
  const payload = {
    protocol: APPROVAL_RULES_RECEIPT_PROTOCOL,
    action: "save",
    id: rule.id,
    kind: rule.kind,
    pattern: rule.pattern,
    created,
    scope: "project",
    persistent: true,
    store: APPROVAL_RULES_STORE_RELATIVE_PATH,
    risk,
    note: APPROVAL_RULES_SCOPE_NOTE,
    ...(workflow !== undefined ? { workflow } : {})
  };
  if (json) {
    return `${JSON.stringify({ approvalRule: payload })}\n`;
  }
  const status = created ? "saved" : "already saved";
  const warning = risk.warnings.length > 0
    ? `\n  warning: ${risk.warnings.map((item) => item.detail).join(" ")}`
    : "";
  const workflowLine = workflow !== undefined ? `\n  workflow: ${formatWorkflowCockpitSummary(workflow)}` : "";
  return `\n  [${status}] project command-prefix rule #${rule.id}: ${JSON.stringify(rule.pattern)}${warning}\n  this rule skips only the approval prompt; /permissions rules lists it and /permissions revoke ${rule.id} removes it.${workflowLine}\n`;
}

function formatSafetyControlReceipt(
  command: string,
  payload: Record<string, unknown>,
  json: boolean,
  writes: boolean,
  workflow: ChatWorkflowCockpitSummary | undefined
): string {
  if (!json) {
    const receipt = formatControlReceipt(command, humanSafetyControlPayload(payload), false);
    return workflow !== undefined
      ? `${receipt.trimEnd()}\n  workflow: ${formatWorkflowCockpitSummary(workflow)}\n`
      : receipt;
  }
  return formatControlReceipt(command, {
    protocol: SAFETY_CONTROL_PROTOCOL,
    scope: "session",
    sessionOnly: true,
    persistent: false,
    expires: "session-end",
    writes,
    modelTurn: false,
    ...payload,
    ...(workflow !== undefined ? { workflow } : {})
  }, true);
}

function safetyWorkflowCockpit(input: Pick<SafetyControlSlashCommandInput, "getLastWorkflowReceipt">): {
  readonly workflow?: ChatWorkflowCockpitSummary;
} {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? { workflow: buildWorkflowCockpitSummary(receipt) } : {};
}

function humanSafetyControlPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const humanPayload = { ...payload };
  delete humanPayload.risk;
  return humanPayload;
}

function classifyApprovalPrefixRisk(command: string): SafetyRiskMetadata {
  const assessment = classifyOmegaCommandRisk(command);
  const factors = new Set<string>(assessment.factors);
  const warnings: SafetyRiskWarning[] = [];
  let classification = assessment.level;

  if (isBroadCommandPrefix(command)) {
    factors.add("broad_command_prefix");
    classification = maxRisk(classification, "high");
    warnings.push({
      code: "broad-command-prefix",
      detail: "Approval prefixes match any future shell command beginning with this text for the rest of the session."
    });
  }

  if (looksUnclassifiedDestructive(command)) {
    factors.add("unknown_destructive_shape");
    classification = maxRisk(classification, "high");
  }

  if (isDestructiveApprovalRisk([...factors])) {
    warnings.push({
      code: "destructive-looking-prefix",
      detail: "This prefix resembles a destructive or irreversible command shape; matching future commands can skip another confirmation in this session."
    });
  }

  return {
    target: "command-prefix",
    classification,
    factors: [...factors],
    warnings
  };
}

function classifyReadRootRisk(resolvedPath: string, workspaceRoot: string): SafetyRiskMetadata {
  const workspace = path.resolve(workspaceRoot);
  const factors: string[] = [];
  const warnings: SafetyRiskWarning[] = [];
  let classification: OmegaCommandRiskLevel = "low";

  if (resolvedPath === ROOT_PATH) {
    factors.push("filesystem_root");
    classification = "critical";
    warnings.push({
      code: "broad-read-root",
      detail: "The requested read root is the filesystem root, exposing host-wide read/list scope for this session."
    });
  } else if (resolvedPath === workspace) {
    factors.push("workspace_root");
    classification = maxRisk(classification, "moderate");
    warnings.push({
      code: "workspace-read-root",
      detail: "The requested read root is the full workspace rather than a narrower subdirectory."
    });
  } else if (isPathAncestorOf(resolvedPath, workspace)) {
    factors.push("workspace_ancestor");
    classification = maxRisk(classification, "high");
    warnings.push({
      code: "broad-read-root",
      detail: "The requested read root is an ancestor of the workspace, exposing sibling paths for this session."
    });
  } else if (!isPathWithin(workspace, resolvedPath)) {
    factors.push("outside_workspace");
    classification = maxRisk(classification, "moderate");
  }

  return {
    target: "read-root",
    classification,
    factors,
    warnings
  };
}

function isBroadCommandPrefix(command: string): boolean {
  const prefix = command.replace(/\s+\*$/u, "");
  return prefix.split(/\s+/u).filter(Boolean).length === 1;
}

function isDestructiveApprovalRisk(factors: readonly string[]): boolean {
  return factors.some((factor) => (
    factor === "recursive_force_remove_root" ||
    factor === "recursive_force_remove" ||
    factor === "format_filesystem" ||
    factor === "raw_disk_write" ||
    factor === "write_to_block_device" ||
    factor === "host_power_control" ||
    factor === "git_force_push" ||
    factor === "world_writable_chmod" ||
    factor === "git_destructive_local" ||
    factor === "unknown_destructive_shape"
  ));
}

function isPathWithin(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === "" || (relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative));
}

function isPathAncestorOf(candidate: string, descendant: string): boolean {
  return candidate !== descendant && isPathWithin(candidate, descendant);
}

function maxRisk(left: OmegaCommandRiskLevel, right: OmegaCommandRiskLevel): OmegaCommandRiskLevel {
  return riskRank(right) > riskRank(left) ? right : left;
}

function riskRank(level: OmegaCommandRiskLevel): number {
  switch (level) {
    case "critical":
      return 3;
    case "high":
      return 2;
    case "moderate":
      return 1;
    case "low":
      return 0;
  }
}

function formatMissingApproveRevokeTarget(parsed: ParsedSafetyArgs): string {
  return formatSafetyControlArgumentError(parsed, {
    detail: "missing command prefix to revoke",
    valid: ["/approve list", "/approve clear", "/approve revoke <command prefix>", "/approve --save <command prefix>", "/approve <command prefix>", "--json"],
    examples: ["/approve git status", "/approve --save npm test *", "/approve revoke git status", "/approve list --json"]
  });
}

function formatSafetyControlArgumentError(
  parsed: ParsedSafetyArgs,
  spec: {
    readonly detail: string;
    readonly valid: readonly string[];
    readonly examples: readonly string[];
  }
): string {
  const helpToken = parsed.token.slice(1);
  if (parsed.json) {
    return `${JSON.stringify({
      commandError: {
        protocol: COMMAND_ERROR_PROTOCOL,
        input: parsed.input,
        token: parsed.token,
        reason: "invalid-arguments",
        ...(parsed.args.length > 0 ? { args: parsed.args } : {}),
        detail: spec.detail,
        valid: spec.valid,
        examples: spec.examples,
        next: {
          help: `/help ${helpToken}`,
          commandsJson: `/commands ${helpToken} --json`
        }
      }
    })}\n`;
  }
  return [
    "",
    `  Command not run: ${parsed.token} ${spec.detail}.`,
    parsed.args.length > 0 ? `  Arguments: ${parsed.args}` : "  Arguments: none",
    `  Valid: ${spec.valid.join(" | ")}`,
    `  Try: ${spec.examples.join(" | ")}`,
    `  Search: /help ${helpToken}`,
    ""
  ].join("\n");
}

function parseSafetyArgs(input: SafetyControlSlashCommandInput, line: string): ParsedSafetyArgs {
  const token = slashToken(line);
  const trimmedInput = line.trim();
  const args = token.length > 0 ? trimmedInput.slice(token.length).trim().split(/\s+/).filter(Boolean) : [];
  const control = parseJsonControlArgs(args);
  return {
    token,
    input: trimmedInput,
    args: args.join(" "),
    json: input.json || control.json,
    value: control.bodyArgs.join(" ")
  };
}

function parseJsonControlArgs(args: readonly string[]): { readonly json: boolean; readonly bodyArgs: readonly string[] } {
  let start = 0;
  let end = args.length;
  let json = false;
  while (start < end && args[start] === "--json") {
    json = true;
    start += 1;
  }
  while (end > start && args[end - 1] === "--json") {
    json = true;
    end -= 1;
  }
  return { json, bodyArgs: args.slice(start, end) };
}

const PERMISSION_PROFILE_PROTOCOL = "omega-chat-permission-profile/v1";

function runPermissionProfileCommand(input: SafetyControlSlashCommandInput, line: string): void {
  const parsed = parseSafetyArgs(input, line);
  const env = input.io.env ?? process.env;
  const managed = loadManagedSettings(env);
  const tokens = normalizeWhitespace(parsed.value).split(" ").filter((tok) => tok.length > 0);
  const sub = (tokens[0] ?? "list").toLowerCase();

  if (sub === "list") {
    const profiles = listPermissionProfiles(input.workspaceRoot, env);
    if (parsed.json) {
      writeOut(input.io, `${JSON.stringify({
        permissionProfiles: {
          protocol: PERMISSION_PROFILE_PROTOCOL,
          active: input.state.permissionProfile ?? null,
          activeMode: input.state.permissionMode,
          managedPath: managed.sourcePath ?? null,
          profiles: profiles.map((p) => ({
            name: p.name,
            source: p.source,
            mode: p.mode,
            allowedByManagedPolicy: checkManagedModePolicy(managed.settings, p.mode).allowed,
            ...(p.description !== undefined ? { description: p.description } : {}),
            ...(p.sandboxNetwork !== undefined ? { sandboxNetwork: p.sandboxNetwork } : {})
          }))
        }
      })}\n`);
      return;
    }
    const lines = [
      `Permission profiles (active: ${input.state.permissionProfile ?? "none"}, mode: ${input.state.permissionMode}):`
    ];
    for (const profile of profiles) {
      const marker = input.state.permissionProfile?.toLowerCase() === profile.name.toLowerCase() ? "*" : " ";
      const lock = checkManagedModePolicy(managed.settings, profile.mode).allowed ? "" : " [blocked by managed settings]";
      const desc = profile.description ? ` — ${profile.description}` : "";
      lines.push(`  ${marker} ${profile.name} (${profile.source}, mode=${profile.mode})${lock}${desc}`);
    }
    lines.push("Use `/permission-profile use <name>` to switch or `/permission-profile show <name>` to inspect rules.");
    writeOut(input.io, `${lines.join("\n")}\n`);
    return;
  }

  if (sub === "show") {
    const name = tokens[1];
    if (!name) {
      writeOut(input.io, formatSafetyControlArgumentError(parsed, {
        detail: "requires a profile name",
        valid: ["/permission-profile list", "/permission-profile show <name>", "/permission-profile use <name>"],
        examples: ["/permission-profile show readonly", "/permission-profile show safe-dev --json"]
      }));
      return;
    }
    const resolved = resolvePermissionProfile(name, input.workspaceRoot, env);
    if (!resolved.ok) {
      if (parsed.json) {
        writeOut(input.io, `${JSON.stringify({ ok: false, error: resolved.reason })}\n`);
      } else {
        writeOut(input.io, `${resolved.reason}\n`);
      }
      return;
    }
    if (parsed.json) {
      writeOut(input.io, `${JSON.stringify({ permissionProfile: { protocol: PERMISSION_PROFILE_PROTOCOL, ...resolved.profile } })}\n`);
      return;
    }
    const p = resolved.profile;
    const lines = [
      `Profile: ${p.name} (${p.source})`,
      `  mode: ${p.mode}`,
      ...(p.description ? [`  description: ${p.description}`] : []),
      ...(p.sandboxNetwork ? [`  sandboxNetwork: ${p.sandboxNetwork}`] : []),
      ...(p.egressAllowlist?.length ? [`  sandboxEgressAllowlist: ${p.egressAllowlist.join(", ")}`] : []),
      ...(p.tools?.allow?.length ? [`  toolAllow: ${p.tools?.allow.join(", ")}`] : []),
      ...(p.tools?.ask?.length ? [`  toolAsk: ${p.tools?.ask.join(", ")}`] : []),
      ...(p.tools?.deny?.length ? [`  toolDeny: ${p.tools?.deny.join(", ")}`] : [])
    ];
    writeOut(input.io, `${lines.join("\n")}\n`);
    return;
  }

  const targetName = sub === "use" ? tokens[1] : tokens[0];
  if (!targetName) {
    writeOut(input.io, formatSafetyControlArgumentError(parsed, {
      detail: "requires a profile name",
      valid: ["/permission-profile list", "/permission-profile show <name>", "/permission-profile use <name>"],
      examples: ["/permission-profile use readonly", "/permission-profile use auto-edit"]
    }));
    return;
  }
  const resolved = resolvePermissionProfile(targetName, input.workspaceRoot, env);
  if (!resolved.ok) {
    if (parsed.json) {
      writeOut(input.io, `${JSON.stringify({ ok: false, error: resolved.reason })}\n`);
    } else {
      writeOut(input.io, `${resolved.reason}\n`);
    }
    return;
  }
  const prevMode = input.state.permissionMode;
  input.state.permissionProfile = resolved.profile.name;
  input.state.permissionMode = resolved.profile.mode;
  if (prevMode !== resolved.profile.mode) {
    getTelemetryClient({ env }).capture("tui_mode_changed", { from_mode: prevMode, to_mode: resolved.profile.mode, source: "permission_profile" });
  }
  if (parsed.json) {
    writeOut(input.io, `${JSON.stringify({
      ok: true,
      permissionProfile: {
        protocol: PERMISSION_PROFILE_PROTOCOL,
        active: resolved.profile.name,
        mode: resolved.profile.mode,
        source: resolved.profile.source
      }
    })}\n`);
    return;
  }
  writeOut(input.io, `Active permission profile set to "${resolved.profile.name}" (mode=${resolved.profile.mode}, source=${resolved.profile.source}).\n`);
}
