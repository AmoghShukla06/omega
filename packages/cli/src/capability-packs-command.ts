import { randomUUID } from "node:crypto";
import { spawnUserShellCommand } from "@omega/studio";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  FileCapabilityPackInstallStore,
  FileCapabilityPackMutationJournal,
  applyCapabilityPackInstall,
  createCapabilityPackInstallPlan,
  createCapabilityPackInstallRecord,
  readCapabilityPackFromDirectory,
  rollbackCapabilityPackAppliedFiles,
  SkillRegistry,
  summarizeCapabilityPackActivationEvidence,
  summarizeCapabilityPackCommandReport,
  summarizeCapabilityPackInstallPlan,
  summarizeCapabilityPackInstallRecord,
  summarizeCapabilityPackManifest,
  verifyCapabilityPackAppliedFiles,
  verifyCapabilityPackProvenanceAttestation,
  type CapabilityPackActivationEvidence,
  type CapabilityPackApplyResult,
  type CapabilityPackCommandLabel,
  type CapabilityPackCommandReport,
  type CapabilityPackCommandRun,
  type CapabilityPackInstallPolicy,
  type CapabilityPackInstallRecord,
  type CapabilityPackJournalAdoption,
  type CapabilityPackJournalAnchorResult,
  type CapabilityPackJournalAppendResult,
  type CapabilityPackJournalEntry,
  type CapabilityPackJournalEventKind,
  type CapabilityPackSource,
  type JsonObject,
  type JsonValue
} from "@omega/core";
import { connectHomeDir } from "./connect/store.js";
import { createCapabilityPackCheckReportFile, verifyCapabilityPackCheckReportFile } from "./capability-pack-check-reports.js";
import { omegaCliVersion } from "./plugin-store.js";

/**
 * WHERE THE OFF-SITE HALF OF THE HEIGHT COMMITMENT LIVES (GATE-CMP-005, round 7).
 *
 * Under the machine-global Omega home — the same `OMEGA_HOME`/`OMEGA_PROFILE` resolution the plugin
 * registry, the trust store and the machine-local keys already use — and therefore NOT in the workspace
 * the journal sits in. That is the whole point: the attack this closes restores every file beside the
 * journal to an earlier consistent state, and a record inside that directory is part of what gets
 * restored. One `cp` cannot reach across this boundary.
 *
 * Resolution lives here rather than in core because core must not read the environment; core takes the
 * directory it is given, and a caller that has none keeps every other protection unchanged.
 */
function capabilityPackCorroborationDir(): string {
  return path.join(connectHomeDir(process.env), "journal-corroboration");
}

/** One place that decides how a journal is opened, so the three call sites cannot drift apart. */
function openCapabilityPackJournal(journalPath: string): FileCapabilityPackMutationJournal {
  return new FileCapabilityPackMutationJournal(journalPath, undefined, capabilityPackCorroborationDir());
}

export async function capabilityPacksCommand(args: string[]): Promise<number> {
  const command = args[0];
  const commandArgs = args.slice(1);
  if (!command || command === "help" || command === "--help") {
    printCapabilityPacksHelp();
    return 0;
  }

  if (command === "inspect") {
    await capabilityPackInspect(commandArgs);
    return 0;
  }
  if (command === "plan") {
    await capabilityPackPlan(commandArgs);
    return 0;
  }
  if (command === "check") {
    return capabilityPackCheck(commandArgs);
  }
  if (command === "doctor") {
    return capabilityPackSelfCheck(commandArgs, "doctor");
  }
  if (command === "eval") {
    return capabilityPackSelfCheck(commandArgs, "eval");
  }
  if (command === "install") {
    return capabilityPackInstall(commandArgs);
  }
  if (command === "list") {
    await capabilityPackList(commandArgs);
    return 0;
  }
  if (command === "get") {
    await capabilityPackGet(commandArgs);
    return 0;
  }
  if (command === "verify") {
    return capabilityPackVerify(commandArgs);
  }
  if (command === "journal") {
    return capabilityPackJournal(commandArgs);
  }
  if (command === "rollback") {
    await capabilityPackRollback(commandArgs);
    return 0;
  }

  throw new Error(`Unknown capability-packs command: ${command}`);
}

async function capabilityPackInspect(args: string[]): Promise<void> {
  const pack = await readCapabilityPackFromDirectory(capabilityPackReadOptionsFromArgs(args, "inspect"));
  assertCapabilityPackExpectedFingerprint(args, pack);
  if (hasFlag(args, "--json")) {
    writeJson({
      pack: summarizeCapabilityPackManifest(pack)
    });
    return;
  }
  process.stdout.write(formatCapabilityPackSummary(summarizeCapabilityPackManifest(pack)) + "\n");
}

async function capabilityPackPlan(args: string[]): Promise<void> {
  const pack = await readCapabilityPackFromDirectory(capabilityPackReadOptionsFromArgs(args, "plan"));
  // Plan runs no command: a check counts only from a verified report (a bare --doctor-passed/--eval-passed is not evidence).
  const checks = await capabilityPackSuppliedChecks(args, pack, "plan");
  const plan = createCapabilityPackInstallPlan(
    pack,
    { ...(await capabilityPackActivationEvidenceFromArgs(args, pack)), ...checks.evidence },
    capabilityPackInstallPolicyFromArgs(args)
  );
  const summary = {
    pack: summarizeCapabilityPackManifest(pack),
    plan: summarizeCapabilityPackInstallPlan(plan),
    checkIssues: checks.issues
  };
  if (hasFlag(args, "--json")) {
    writeJson(summary);
    return;
  }
  process.stdout.write(`${formatCapabilityPackSummary(summary.pack)}\n\n${formatCapabilityPackPlan(summary.plan)}${formatCheckIssues(checks.issues)}\n`);
}

/**
 * `omega capability-packs check <path> --doctor|--eval --out <file>`: runs the pack's doctor or eval commands
 * (--doctor-command/--eval-command, else omega's default for the pack's kind) in the pack's directory and writes a check
 * report bound to this pack, which `plan` and `install` accept as --doctor-report/--eval-report
 * (capability-pack-check-reports.ts). Exit 1 when the check fails; the report is written either way.
 */
async function capabilityPackCheck(args: string[]): Promise<number> {
  const labels = (["doctor", "eval"] as const).filter((label) => hasFlag(args, `--${label}`));
  const out = valueAfter(args, "--out");
  if (labels.length !== 1 || out === undefined) {
    throw new Error("Usage: omega capability-packs check <path> --doctor|--eval --out <file> [--doctor-command \"...\"|--eval-command \"...\"] [--json]");
  }
  const label = labels[0]!;
  const pack = await readCapabilityPackFromDirectory(capabilityPackReadOptionsFromArgs(args, "check"));
  const commands = capabilityPackCheckCommands(args, pack, label);
  const report = await runCapabilityPackCommands(label, commands, pack.source.root, pack.integrity.fingerprint);
  const file = createCapabilityPackCheckReportFile(pack, report, report.results.map((result) => result.command), omegaCliVersion(), new Date());
  await writeJsonFile(out, file);
  if (hasFlag(args, "--json")) {
    writeJson({ pack: summarizeCapabilityPackManifest(pack), out, report });
  } else {
    process.stdout.write(`${maskEchoedSpan(formatCapabilityPackCommandReport(report))}\n\nCheck report: ${out}\n`);
  }
  return report.passed ? 0 : 1;
}

/**
 * `omega capability-packs doctor [<path>]` and `omega capability-packs eval [<path>]`: the checks a local pack runs
 * by default (its `doctorCommands` and `evalCommands`), so `check`, `install --run-doctor` and `install --run-eval`
 * run them in the pack's directory with no --doctor-command or --eval-command. Both read the pack and run no model.
 * doctor: the pack reads (skill files found, skill names unique) and every skill has instructions within the size limit.
 * eval: every skill loads into a skill registry and gives an agent instructions, and each trigger (else the skill's
 * name) activates one skill only. Exit 1 with each problem listed when a check fails.
 */
async function capabilityPackSelfCheck(args: string[], label: CapabilityPackCommandLabel): Promise<number> {
  const readArgs = firstPositionalArg(args, CAPABILITY_PACK_VALUE_FLAGS) === undefined && valueAfter(args, "--root") === undefined ? [".", ...args] : args;
  let pack: Awaited<ReturnType<typeof readCapabilityPackFromDirectory>> | undefined;
  let problems: string[];
  let cases: { readonly phrase: string; readonly skill: string }[] = [];
  try {
    pack = await readCapabilityPackFromDirectory(capabilityPackReadOptionsFromArgs(readArgs, label));
    if (label === "doctor") {
      problems = capabilityPackDoctorProblems(pack);
    } else {
      ({ problems, cases } = capabilityPackSmokeEval(pack));
    }
  } catch (error) {
    problems = [errorMessage(error)];
  }
  const passed = problems.length === 0;
  const skills = pack?.skills.map((skill) => skill.manifest.name) ?? [];
  if (hasFlag(args, "--json")) {
    writeJson({ label, passed, packId: pack?.id ?? null, skills, ...(label === "eval" ? { cases } : {}), problems });
  } else {
    const lines = [`${label}: ${passed ? "pass" : "fail"}${pack ? ` (${pack.id}, ${skills.length} skill${skills.length === 1 ? "" : "s"})` : ""}`];
    if (passed) lines.push(...(label === "eval" ? cases.map((item) => `  - ${item.phrase} -> ${item.skill}`) : skills.map((name) => `  - ${name}`)));
    else lines.push(...problems.map((problem) => `  - ${problem}`));
    process.stdout.write(`${lines.map(printableName).join("\n")}\n`);
  }
  return passed ? 0 : 1;
}

function capabilityPackDoctorProblems(pack: Awaited<ReturnType<typeof readCapabilityPackFromDirectory>>): string[] {
  const problems: string[] = [];
  for (const skill of pack.skills) {
    if ((skill.manifest.instructions ?? "").trim().length === 0) {
      problems.push(`${skill.sourcePath}: ${skill.manifest.name} has no instructions after its frontmatter.`);
    }
    if (skill.manifest.metadata?.instructionsTruncated === true) {
      problems.push(`${skill.sourcePath}: ${skill.manifest.name} has instructions over the size limit, so they were cut (see --max-instruction-bytes).`);
    }
  }
  return problems;
}

function capabilityPackSmokeEval(pack: Awaited<ReturnType<typeof readCapabilityPackFromDirectory>>): {
  problems: string[];
  cases: { readonly phrase: string; readonly skill: string }[];
} {
  const problems: string[] = [];
  const registry = new SkillRegistry();
  for (const skill of pack.skills) {
    try {
      registry.register(skill.manifest);
    } catch (error) {
      problems.push(`${skill.sourcePath}: ${errorMessage(error)}`);
    }
  }
  for (const skill of pack.skills) {
    if (registry.get(skill.manifest.name) !== skill.manifest) continue;
    if (registry.instructions([skill.manifest.name]).trim().length === 0) {
      problems.push(`${skill.sourcePath}: ${skill.manifest.name} gives an agent no instructions.`);
    }
  }
  const claimedBy = new Map<string, string[]>();
  for (const skill of pack.skills) {
    const phrases = skill.triggers.length > 0 ? skill.triggers : [skill.rawName];
    for (const phrase of new Set(phrases.map((value) => value.trim().toLowerCase()).filter(Boolean))) {
      claimedBy.set(phrase, [...(claimedBy.get(phrase) ?? []), skill.manifest.name]);
    }
  }
  const cases: { readonly phrase: string; readonly skill: string }[] = [];
  for (const [phrase, names] of claimedBy) {
    if (names.length === 1) cases.push({ phrase, skill: names[0]! });
    else problems.push(`The trigger "${phrase}" activates ${names.length} skills (${names.join(", ")}); give each skill its own triggers.`);
  }
  return { problems, cases };
}

/** The doctor or eval commands this invocation runs: --doctor-command/--eval-command, else the pack's own. */
function capabilityPackCheckCommands(
  args: string[], pack: Awaited<ReturnType<typeof readCapabilityPackFromDirectory>>, label: CapabilityPackCommandLabel
): string[] {
  return label === "doctor" ? capabilityPackDoctorCommandsFromArgs(args, pack.doctorCommands) : capabilityPackEvalCommandsFromArgs(args, pack.evalCommands);
}

/**
 * The doctor and eval evidence that comes from supplied reports (--doctor-report/--eval-report), verified against this
 * pack, and why a check does not count. On install a check with no report is run instead (see capabilityPackInstall),
 * so a bare --doctor-passed/--eval-passed is only reported here for plan, which runs nothing.
 */
async function capabilityPackSuppliedChecks(
  args: string[], pack: Awaited<ReturnType<typeof readCapabilityPackFromDirectory>>, mode: "plan" | "install"
): Promise<{ evidence: { doctorReport?: CapabilityPackCommandReport; evalReport?: CapabilityPackCommandReport }; issues: string[] }> {
  const evidence: { doctorReport?: CapabilityPackCommandReport; evalReport?: CapabilityPackCommandReport } = {};
  const issues: string[] = [];
  for (const label of ["doctor", "eval"] as const) {
    if (mode === "install" && capabilityPackRunsCheck(args, label)) continue;
    const reportPath = valueAfter(args, `--${label}-report`);
    if (reportPath === undefined) {
      if (mode === "plan" && hasFlag(args, `--run-${label}`)) {
        issues.push(`${label}: plan runs no checks, so --run-${label} counts only on install. Pass --${label}-report <file> from omega capability-packs check to plan with a result.`);
      } else if (hasFlag(args, `--${label}-passed`)) {
        issues.push(`${label}: --${label}-passed is not evidence by itself, and plan runs no checks. Pass --${label}-report <file> from omega capability-packs check, or install with --run-${label}.`);
      }
      continue;
    }
    let value: unknown;
    try {
      value = await readJsonFile(reportPath);
    } catch (error) {
      issues.push(`${label}: the report ${reportPath} could not be read: ${maskCaughtErrorText(error, errorMessage(error))}`);
      continue;
    }
    // The same check install would run: the commands named here, else the pack's own.
    const commands = capabilityPackCheckCommands(args, pack, label).map((command) => command.trim()).filter(Boolean);
    const verified = verifyCapabilityPackCheckReportFile(value, { pack, label, omegaVersion: omegaCliVersion(), commands, now: new Date() });
    // The verified file names this pack's fingerprint; the gate admits a report only when it carries it.
    if (verified.ok) evidence[label === "doctor" ? "doctorReport" : "evalReport"] = { ...verified.report, fingerprint: pack.integrity.fingerprint };
    else issues.push(`${label}: ${reportPath} is refused: ${verified.reason}.`);
  }
  return { evidence, issues };
}

/** Whether install runs the check itself: asked with --run-<label>, or claimed with a bare --<label>-passed and no report. */
function capabilityPackRunsCheck(args: string[], label: CapabilityPackCommandLabel): boolean {
  return hasFlag(args, `--run-${label}`) || (hasFlag(args, `--${label}-passed`) && valueAfter(args, `--${label}-report`) === undefined);
}

function formatCheckIssues(issues: readonly string[]): string {
  return issues.length === 0 ? "" : `\n\nCheck issues:\n${issues.map((issue) => `  - ${printableName(maskEchoedSpan(issue))}`).join("\n")}`;
}

async function capabilityPackInstall(args: string[]): Promise<number> {
  const pack = await readCapabilityPackFromDirectory(capabilityPackReadOptionsFromArgs(args, "install"));
  const commandReports: CapabilityPackCommandReport[] = [];
  const commandEvidence: {
    doctorReport?: CapabilityPackCommandReport;
    evalReport?: CapabilityPackCommandReport;
  } = {};
  // A check counts when it runs here (--run-doctor, or a bare --doctor-passed, which is not evidence by itself) or from a
  // verified report (--doctor-report); the same for eval.
  if (capabilityPackRunsCheck(args, "doctor")) {
    const report = await runCapabilityPackCommands("doctor", capabilityPackDoctorCommandsFromArgs(args, pack.doctorCommands), pack.source.root, pack.integrity.fingerprint);
    commandReports.push(report);
    if (!report.passed) {
      printCapabilityPackCommandFailure(args, pack, commandReports, "doctor");
      return 1;
    }
    commandEvidence.doctorReport = report;
  }
  if (capabilityPackRunsCheck(args, "eval")) {
    const report = await runCapabilityPackCommands("eval", capabilityPackEvalCommandsFromArgs(args, pack.evalCommands), pack.source.root, pack.integrity.fingerprint);
    commandReports.push(report);
    if (!report.passed) {
      printCapabilityPackCommandFailure(args, pack, commandReports, "eval");
      return 1;
    }
    commandEvidence.evalReport = report;
  }
  if (commandReports.length > 0) {
    // The checks ran against the bytes read above; install writes those bytes, so the sources must still be them.
    const after = await readCapabilityPackFromDirectory(capabilityPackReadOptionsFromArgs(args, "install"));
    if (after.integrity.fingerprint !== pack.integrity.fingerprint) {
      printCapabilityPackSourcesChanged(args, pack, commandReports);
      return 1;
    }
  }
  const checks = await capabilityPackSuppliedChecks(args, pack, "install");
  const activationEvidence = {
    ...(await capabilityPackActivationEvidenceFromArgs(args, pack)),
    ...checks.evidence,
    ...commandEvidence
  };
  const plan = createCapabilityPackInstallPlan(pack, activationEvidence, capabilityPackInstallPolicyFromArgs(args));
  if (plan.status !== "ready") {
    const summary = {
      pack: summarizeCapabilityPackManifest(pack),
      plan: summarizeCapabilityPackInstallPlan(plan)
    };
    if (hasFlag(args, "--json")) {
      writeJson({
        ...summary,
        commandReports,
        checkIssues: checks.issues,
        installed: false
      });
    } else {
      const commandOutput = commandReports.length ? `\n\n${commandReports.map(formatCapabilityPackCommandReport).join("\n\n")}` : "";
      process.stdout.write(`${maskEchoedSpan(formatCapabilityPackSummary(summary.pack))}\n\n${maskEchoedSpan(formatCapabilityPackPlan(summary.plan))}${commandOutput}${formatCheckIssues(checks.issues)}\n\nInstall blocked: failed gates remain.\n`);
    }
    return 1;
  }

  for (const gateResult of plan.gates) {
    if ((gateResult.name === "doctor_passed" || gateResult.name === "eval_passed") && gateResult.basis === "attested") {
      const check = gateResult.name === "doctor_passed" ? "doctor" : "eval";
      process.stderr.write(`Note: ${gateResult.name} was attested with --${check}-passed; no ${check} command ran.\n`);
    }
  }
  const storePath = capabilityPackStorePath(args);
  const journalPath = capabilityPackJournalPath(args);
  await assertCapabilityPackJournalAppendable(journalPath);
  const store = new FileCapabilityPackInstallStore(storePath);
  const record = await store.save(
    createCapabilityPackInstallRecord({
      pack,
      plan,
      ...(plan.rollbackRef !== undefined ? { rollbackRef: plan.rollbackRef } : {}),
      metadata: {
        source: "omega-cli",
        root: pack.source.root,
        activationEvidence: summarizeCapabilityPackActivationEvidence(activationEvidence, pack.integrity.fingerprint)
      }
    })
  );
  const journalEntries: CapabilityPackJournalEntry[] = [];
  const recorded = await appendCapabilityPackJournalEntry(args, record, "install_recorded", {
    store: storePath,
    status: record.status,
    sourceFingerprint: record.pack.integrity.fingerprint,
    activationEvidence: summarizeCapabilityPackActivationEvidence(activationEvidence, pack.integrity.fingerprint),
    commandReports: commandReports.map(summarizeCapabilityPackCommandReport)
  });
  journalEntries.push(recorded.entry);
  const adopted = recorded.adopted;
  const applied = hasFlag(args, "--apply") ? await applyCapabilityPackInstall(record, { workspaceRoot: capabilityPackWorkspaceRoot(args) }) : undefined;
  if (applied !== undefined) {
    journalEntries.push((await appendCapabilityPackJournalEntry(args, record, "apply_completed", summarizeCapabilityPackApplyResult(applied))).entry);
  }
  if (hasFlag(args, "--json")) {
    writeJson({
      store: storePath,
      journal: journalPath,
      installed: true,
      record: summarizeCapabilityPackInstallRecord(record),
      applied: applied ?? null,
      commandReports,
      journalEntries,
      journalAnchorAdopted: adopted ?? null
    });
    return 0;
  }
  const appliedText = applied ? `\nApplied root: ${applied.installedRoot}\nApplied files: ${applied.files.length}` : "";
  const commandText = commandReports.length ? `\n\n${commandReports.map(formatCapabilityPackCommandReport).join("\n\n")}` : "";
  process.stdout.write(
    `Installed capability pack: ${pack.id}\nInstall record: ${record.id}\nStore: ${storePath}\nJournal: ${journalPath}\nRollback ref: ${record.rollback.ref}${appliedText}${formatCapabilityPackJournalAdoption(adopted)}${commandText}\n`
  );
  return 0;
}

async function capabilityPackList(args: string[]): Promise<void> {
  const storePath = capabilityPackStorePath(args);
  const status = valueAfter(args, "--status") as "installed" | "rolled_back" | undefined;
  const records = await new FileCapabilityPackInstallStore(storePath).list(status);
  if (hasFlag(args, "--json")) {
    writeJson({
      store: storePath,
      records: records.map(summarizeCapabilityPackInstallRecord)
    });
    return;
  }
  if (records.length === 0) {
    process.stdout.write(`No capability pack installs in ${storePath}\n`);
    return;
  }
  process.stdout.write(
    records.map((record) => `${record.id}\t${record.status}\t${record.pack.id}\t${record.installedAt}`).join("\n") + "\n"
  );
}

async function capabilityPackGet(args: string[]): Promise<void> {
  const id = args[0];
  if (!id) {
    throw new Error("Usage: omega capability-packs get <installId> [--store .omega/skillpacks/installations.json]");
  }
  const storePath = capabilityPackStorePath(args);
  const record = await new FileCapabilityPackInstallStore(storePath).get(id);
  if (!record) {
    throw new Error(`Capability pack install not found: ${id}`);
  }
  if (hasFlag(args, "--json")) {
    writeJson({
      store: storePath,
      record: summarizeCapabilityPackInstallRecord(record)
    });
    return;
  }
  process.stdout.write(`${formatCapabilityPackSummary(summarizeCapabilityPackManifest(record.pack))}\n\nInstall: ${record.id}\nStatus: ${record.status}\nRollback ref: ${record.rollback.ref}\n`);
}

async function capabilityPackRollback(args: string[]): Promise<void> {
  const id = args[0];
  if (!id) {
    throw new Error("Usage: omega capability-packs rollback <installId> [--store .omega/skillpacks/installations.json] [--reason ...]");
  }
  const storePath = capabilityPackStorePath(args);
  const journalPath = capabilityPackJournalPath(args);
  await assertCapabilityPackJournalAppendable(journalPath);
  const reason = valueAfter(args, "--reason");
  const store = new FileCapabilityPackInstallStore(storePath);
  const current = await store.get(id);
  if (!current) {
    throw new Error(`Capability pack install not found: ${id}`);
  }
  let appliedRollback: CapabilityPackApplyResult | undefined;
  try {
    appliedRollback = hasFlag(args, "--apply")
      ? await rollbackCapabilityPackAppliedFiles(current, { workspaceRoot: capabilityPackWorkspaceRoot(args), skipIntegrityCheck: hasFlag(args, "--force") })
      : undefined;
  } catch (error) {
    await appendCapabilityPackJournalEntry(args, current, "rollback_refused", {
      store: storePath,
      forced: hasFlag(args, "--force"),
      error: maskCaughtErrorText(error, errorMessage(error))
    });
    throw error;
  }
  const record = await store.rollback(id, {
    source: "omega-cli",
    ...(reason !== undefined ? { reason } : {})
  });
  const rolledBack = await appendCapabilityPackJournalEntry(args, record, "rollback_completed", {
    store: storePath,
    reason: reason ?? null,
    forced: hasFlag(args, "--force"),
    appliedRollback: appliedRollback !== undefined ? summarizeCapabilityPackApplyResult(appliedRollback) : null
  });
  const journalEntry = rolledBack.entry;
  if (hasFlag(args, "--json")) {
    writeJson({
      store: storePath,
      journal: journalPath,
      record: summarizeCapabilityPackInstallRecord(record),
      appliedRollback: appliedRollback ?? null,
      journalEntry,
      journalAnchorAdopted: rolledBack.adopted ?? null
    });
    return;
  }
  const appliedText = appliedRollback ? `\nRemoved applied root: ${appliedRollback.installedRoot}` : "";
  process.stdout.write(
    `Rolled back capability pack install: ${record.id}\nRollback ref: ${record.rollback.ref}\nStore: ${storePath}\nJournal: ${journalPath}${appliedText}${formatCapabilityPackJournalAdoption(rolledBack.adopted)}\n`
  );
}

async function capabilityPackVerify(args: string[]): Promise<number> {
  const id = args[0];
  if (!id) {
    throw new Error("Usage: omega capability-packs verify <installId> [--store .omega/skillpacks/installations.json] [--workspace .] [--json]");
  }
  const storePath = capabilityPackStorePath(args);
  const journalPath = capabilityPackJournalPath(args);
  await assertCapabilityPackJournalAppendable(journalPath);
  const record = await new FileCapabilityPackInstallStore(storePath).get(id);
  if (!record) {
    throw new Error(`Capability pack install not found: ${id}`);
  }
  const verification = await verifyCapabilityPackAppliedFiles(record, { workspaceRoot: capabilityPackWorkspaceRoot(args) });
  const verified = await appendCapabilityPackJournalEntry(args, record, "verify_completed", {
    ok: verification.ok,
    installedRoot: verification.installedRoot,
    expectedDigest: verification.expectedDigest.value,
    actualDigest: verification.actualDigest?.value ?? null,
    issues: verification.issues.map((issue) => ({ code: issue.code, path: issue.path ?? null }))
  });
  const journalEntry = verified.entry;
  if (hasFlag(args, "--json")) {
    writeJson({
      store: storePath,
      journal: journalPath,
      verification,
      journalEntry,
      journalAnchorAdopted: verified.adopted ?? null
    });
    return verification.ok ? 0 : 1;
  }
  process.stdout.write(`${formatCapabilityPackVerification(verification)}\nJournal: ${journalPath}${formatCapabilityPackJournalAdoption(verified.adopted)}\n`);
  return verification.ok ? 0 : 1;
}

/**
 * `omega capability-packs journal` — and, with `--anchor`, the operator's explicit adoption.
 *
 * EXIT CODE. Zero only when the journal is ATTESTED: a signed height commitment stands and the journal
 * honours it. "No break found" is not the same claim, and on a journal that predates anchoring it is
 * the only claim available — which is why `verified / Entries: 1 / exit 0` came back from a journal
 * someone had just truncated with one `sed` (GATE-CMP-005). A script that asks this verb whether the
 * ledger is intact must not be told yes when the honest answer is "I cannot establish that".
 */
async function capabilityPackJournal(args: string[]): Promise<number> {
  const journalPath = capabilityPackJournalPath(args);
  const journal = openCapabilityPackJournal(journalPath);
  const anchored = hasFlag(args, "--anchor") ? await journal.anchor() : undefined;
  const verification = await journal.verify();
  const refused = anchored?.kind === "refused";
  if (hasFlag(args, "--json")) {
    writeJson({
      journal: journalPath,
      ...(anchored !== undefined ? { anchor: anchored } : {}),
      verification
    });
    return verification.attested && !refused ? 0 : 1;
  }
  const anchorText = anchored !== undefined ? `${formatCapabilityPackJournalAnchorResult(anchored)}\n` : "";
  process.stdout.write(anchorText + formatCapabilityPackJournalVerification(verification) + "\n");
  return verification.attested && !refused ? 0 : 1;
}

function formatCapabilityPackJournalAnchorResult(result: CapabilityPackJournalAnchorResult): string {
  if (result.kind === "refused") {
    return `Anchor refused: ${result.reason}`;
  }
  if (result.kind === "already_anchored") {
    return `Already anchored at height ${result.committedHeight}; nothing to adopt.`;
  }
  return [
    `Anchored this journal at its current height (${result.committedHeight}).`,
    `${result.preAnchorEntries} entr${result.preAnchorEntries === 1 ? "y predates" : "ies predate"} anchoring: from now on their removal is a break, but nothing can establish what happened to them before this moment.`,
    "The fact of anchoring is recorded beside the journal as well as in the anchor itself, so removing the anchor from here on is a BREAK, not a return to 'unanchored'."
  ].join("\n");
}

/**
 * Every mutating verb records through here, and every mutating verb therefore ADOPTS: an install that
 * upgraded into an anchoring build has a journal with no height commitment until its first mutation,
 * and this is that mutation. The append reports the adoption so the verb can SAY SO — anchoring is not
 * retroactive, and the operator is owed the number of entries it could not vouch for.
 */
async function appendCapabilityPackJournalEntry(
  args: string[],
  record: CapabilityPackInstallRecord,
  kind: CapabilityPackJournalEventKind,
  payload: JsonObject
): Promise<CapabilityPackJournalAppendResult> {
  return openCapabilityPackJournal(capabilityPackJournalPath(args)).appendEntry({
    kind,
    installId: record.id,
    packId: record.pack.id,
    sourceFingerprint: record.pack.integrity.fingerprint,
    actor: "omega-cli",
    payload
  });
}

/** One line an operator can act on, printed by whichever verb happened to be the one that anchored. */
function formatCapabilityPackJournalAdoption(adopted: CapabilityPackJournalAdoption | undefined): string {
  if (adopted === undefined) {
    return "";
  }
  return `\nJournal anchored at height ${adopted.committedHeight}: ${adopted.preAnchorEntries} entr${adopted.preAnchorEntries === 1 ? "y" : "ies"} predate anchoring and their integrity before this moment cannot be established.`;
}

async function assertCapabilityPackJournalAppendable(journalPath: string): Promise<void> {
  const verification = await openCapabilityPackJournal(journalPath).verify();
  if (!verification.ok) {
    throw new Error(`Capability-pack journal is corrupt: ${journalPath}`);
  }
}

function summarizeCapabilityPackApplyResult(result: CapabilityPackApplyResult): JsonObject {
  return {
    installId: result.installId,
    workspaceRoot: result.workspaceRoot,
    installedRoot: result.installedRoot,
    digest: result.digest?.value ?? null,
    files: result.files.length,
    verificationOk: result.verification?.ok ?? null
  };
}

async function runCapabilityPackCommands(
  label: CapabilityPackCommandLabel,
  commands: readonly string[],
  cwd: string,
  fingerprint: string
): Promise<CapabilityPackCommandReport> {
  const createdAt = new Date().toISOString();
  const cleanedCommands = commands.map((command) => command.trim()).filter(Boolean);
  const results: CapabilityPackCommandRun[] = [];
  for (const command of cleanedCommands) {
    const result = await runCapabilityPackShellCommand(label, command, cwd);
    results.push(result);
    if (result.exitCode !== 0) {
      break;
    }
  }
  return {
    label,
    passed: results.length > 0 && results.every((result) => result.exitCode === 0),
    results,
    createdAt,
    source: "omega-cli",
    fingerprint
  };
}

async function runCapabilityPackShellCommand(
  label: CapabilityPackCommandLabel,
  command: string,
  cwd: string
): Promise<CapabilityPackCommandRun> {
  const started = Date.now();
  const startedAt = new Date(started).toISOString();
  let stdout = ""; const stdoutDecoder = new StringDecoder("utf8");
  let stderr = ""; const stderrDecoder = new StringDecoder("utf8");
  let outputTruncated = false;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: Omit<CapabilityPackCommandRun, "durationMs" | "stdout" | "stderr" | "outputTruncated" | "startedAt" | "endedAt">): void => {
      if (settled) {
        return;
      }
      settled = true; const outTail = appendLimitedCommandOutput(stdout, stdoutDecoder.end()); stdout = outTail.value; outputTruncated ||= outTail.truncated; const errTail = appendLimitedCommandOutput(stderr, stderrDecoder.end()); stderr = errTail.value; outputTruncated ||= errTail.truncated; // decoders ended once: an incomplete UTF-8 tail at EOF is kept (review R32S10-OPS-CAPTURE-DECODERS-ARE-NOT-ENDED)
      resolve({
        ...result,
        durationMs: Date.now() - started,
        startedAt,
        endedAt: new Date().toISOString(),
        stdout: outputTruncated || stdout.length >= 20000 ? maskCapturedCut(stdout) : stdout, // a capture that reached its cap is masked as cut, also an exact fill that discarded nothing (outputTruncated stays false then: review R32S15)
        stderr: outputTruncated || stderr.length >= 20000 ? maskCapturedCut(stderr) : stderr,
        outputTruncated
      });
    };
    // The pack's doctor or eval command (--doctor-command/--eval-command, else omega's default for the pack's kind),
    // which the user opted into with --run-doctor/--run-eval, in the pack's directory.
    const child = spawnUserShellCommand(command, cwd, { env: process.env });
    child.stdout?.on("data", (chunk: unknown) => {
      const captured = appendLimitedCommandOutput(stdout, Buffer.isBuffer(chunk) ? stdoutDecoder.write(chunk) : chunk);
      stdout = captured.value;
      outputTruncated ||= captured.truncated;
    });
    child.stderr?.on("data", (chunk: unknown) => {
      const captured = appendLimitedCommandOutput(stderr, Buffer.isBuffer(chunk) ? stderrDecoder.write(chunk) : chunk);
      stderr = captured.value;
      outputTruncated ||= captured.truncated;
    });
    child.on("error", (error) => {
      finish({
        label,
        command,
        cwd,
        exitCode: null,
        signal: null,
        error: maskCaughtErrorText(error, errorMessage(error))
      });
    });
    child.on("close", (code, signal) => {
      finish({
        label,
        command,
        cwd,
        exitCode: code,
        signal
      });
    });
  });
}

function appendLimitedCommandOutput(current: string, chunk: unknown): { readonly value: string; readonly truncated: boolean } {
  const limit = 20000; if (chunk === "" || (Buffer.isBuffer(chunk) && chunk.length === 0)) return { value: current, truncated: false }; // an empty flush (a decoder's end()) discards nothing (review R32S15-SEC-CAPTURE-EMPTY-EOF-TAIL-FALSELY-MARKS-EXACT-FILL-TRUNCATED)
  if (current.length >= limit) {
    return { value: current, truncated: true };
  }
  const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
  const next = current + text;
  if (next.length <= limit) {
    return { value: next, truncated: false };
  }
  return { value: next.slice(0, limit), truncated: true }; // the raw capture, capped at its original extent; masked once at finish (maskCapturedCut), never re-opened by a shorter masked rendering (review R32S10-SEC-CAPTURE-REOPENS-AFTER-REDACTION-SHRINKS-ITS-BUFFER)
}

function capabilityPackDoctorCommandsFromArgs(args: string[], fallback: readonly string[]): string[] {
  const commands = valuesAfter(args, "--doctor-command");
  return commands.length > 0 ? commands : [...fallback];
}

function capabilityPackEvalCommandsFromArgs(args: string[], fallback: readonly string[]): string[] {
  const commands = valuesAfter(args, "--eval-command");
  return commands.length > 0 ? commands : [...fallback];
}

function assertCapabilityPackExpectedFingerprint(args: string[], pack: Awaited<ReturnType<typeof readCapabilityPackFromDirectory>>): boolean {
  const expected = valueAfter(args, "--expected-fingerprint");
  if (expected === undefined) {
    return false;
  }
  if (expected !== pack.integrity.fingerprint) {
    throw new Error(`Capability-pack fingerprint mismatch: expected ${expected}, actual ${pack.integrity.fingerprint}`);
  }
  return true;
}

function capabilityPackWorkspaceRoot(args: string[]): string {
  return valueAfter(args, "--workspace") ?? ".";
}

function printCapabilityPackCommandFailure(
  args: string[],
  pack: Awaited<ReturnType<typeof readCapabilityPackFromDirectory>>,
  reports: readonly CapabilityPackCommandReport[],
  label: CapabilityPackCommandLabel
): void {
  const packSummary = summarizeCapabilityPackManifest(pack);
  if (hasFlag(args, "--json")) {
    writeJson({
      pack: packSummary,
      commandReports: reports,
      installed: false,
      error: `Capability-pack ${label} command failed.`
    });
    return;
  }
  process.stdout.write(
    `${formatCapabilityPackSummary(packSummary)}\n\n${reports.map(formatCapabilityPackCommandReport).join("\n\n")}\n\nInstall blocked: ${label} command failed.\n`
  );
}

function printCapabilityPackSourcesChanged(
  args: string[],
  pack: Awaited<ReturnType<typeof readCapabilityPackFromDirectory>>,
  reports: readonly CapabilityPackCommandReport[]
): void {
  const error = "Capability-pack sources changed while doctor/eval ran; the checked bytes are not the bytes that would be installed.";
  const packSummary = summarizeCapabilityPackManifest(pack);
  if (hasFlag(args, "--json")) {
    writeJson({ pack: packSummary, commandReports: reports, installed: false, error });
    return;
  }
  process.stdout.write(
    `${formatCapabilityPackSummary(packSummary)}\n\n${reports.map(formatCapabilityPackCommandReport).join("\n\n")}\n\nInstall blocked: ${error}\n`
  );
}

function formatCapabilityPackCommandReport(report: CapabilityPackCommandReport): string {
  const lines = [
    `${report.label}: ${report.passed ? "pass" : "fail"}`,
    ...report.results.map((result) => {
      const signal = result.signal ? ` signal=${result.signal}` : "";
      const error = result.error ? ` error=${result.error}` : "";
      return `  - ${result.command}: exit=${String(result.exitCode)}${signal}${error} (${result.durationMs}ms)`;
    })
  ];
  return lines.map(printableName).join("\n");
}

/** The flags that take a value, so the value is not read as the pack path. */
const CAPABILITY_PACK_VALUE_FLAGS: readonly string[] = [
  "--source",
  "--source-version",
  "--repository",
  "--provenance-file",
  "--max-files",
  "--max-depth",
  "--max-instruction-bytes",
  "--store",
  "--workspace",
  "--journal",
  "--doctor-command",
  "--eval-command",
  "--expected-fingerprint",
  "--provenance-attestation",
  "--provenance-key",
  "--provenance-key-env",
  "--doctor-report",
  "--eval-report",
  "--out"
];

function capabilityPackReadOptionsFromArgs(args: string[], command: string): Parameters<typeof readCapabilityPackFromDirectory>[0] {
  const root = valueAfter(args, "--root") ?? firstPositionalArg(args, CAPABILITY_PACK_VALUE_FLAGS);
  if (!root) {
    throw new Error(`Usage: omega capability-packs ${command} <path> [--json]`);
  }
  const source = valueAfter(args, "--source");
  const sourceVersion = valueAfter(args, "--source-version");
  const repository = valueAfter(args, "--repository");
  const maxFiles = optionalInt(args, "--max-files");
  const maxDepth = optionalInt(args, "--max-depth");
  const maxInstructionBytes = optionalInt(args, "--max-instruction-bytes");
  return {
    root,
    ...(source !== undefined ? { source: parseCapabilityPackSource(source) } : {}),
    ...(sourceVersion !== undefined ? { sourceVersion } : {}),
    ...(repository !== undefined ? { repository } : {}),
    ...(hasFlag(args, "--trusted-local") ? { trustedLocal: true } : {}),
    ...(maxFiles !== undefined ? { maxFiles } : {}),
    ...(maxDepth !== undefined ? { maxDepth } : {}),
    ...(maxInstructionBytes !== undefined ? { maxInstructionBytes } : {})
  };
}

async function capabilityPackActivationEvidenceFromArgs(
  args: string[],
  pack: Awaited<ReturnType<typeof readCapabilityPackFromDirectory>>
): Promise<CapabilityPackActivationEvidence> {
  const rollbackRef = valueAfter(args, "--rollback-ref");
  const fingerprintMatched = assertCapabilityPackExpectedFingerprint(args, pack);
  const attestationPath = valueAfter(args, "--provenance-attestation");
  const attestation = attestationPath !== undefined ? await readJsonFile(attestationPath) : undefined;
  const provenanceKey = capabilityPackProvenanceKeyFromArgs(args);
  const provenanceAttestationVerification = attestation !== undefined
    ? verifyCapabilityPackProvenanceAttestation(pack, attestation, {
        ...(provenanceKey !== undefined ? { signingKey: provenanceKey } : {}),
        requireSignature: true
      })
    : undefined;
  if (provenanceAttestationVerification !== undefined && !provenanceAttestationVerification.ok) {
    throw new Error(
      `Capability-pack provenance attestation failed: ${provenanceAttestationVerification.issues
        .map((issue) => issue.code)
        .join(", ")}`
    );
  }
  return {
    ...(hasFlag(args, "--source-version-pinned") ? { sourceVersionPinned: true } : {}),
    ...(hasFlag(args, "--provenance-verified") || fingerprintMatched || provenanceAttestationVerification?.signatureVerified === true
      ? { provenanceVerified: true }
      : {}),
    ...(attestation !== undefined ? { provenanceAttestation: attestation as NonNullable<CapabilityPackActivationEvidence["provenanceAttestation"]> } : {}),
    ...(provenanceAttestationVerification !== undefined ? { provenanceAttestationVerification } : {}),
    ...(hasFlag(args, "--permission-reviewed") ? { permissionDiffReviewed: true } : {}),
    ...(hasFlag(args, "--memory-reviewed") ? { memorySeedDiffReviewed: true } : {}),
    ...(rollbackRef !== undefined ? { rollbackRef } : {})
  };
}

function capabilityPackProvenanceKeyFromArgs(args: string[]): string | undefined {
  const direct = valueAfter(args, "--provenance-key");
  if (direct !== undefined) {
    return direct;
  }
  const envName = valueAfter(args, "--provenance-key-env");
  if (envName !== undefined) {
    return process.env[envName];
  }
  return process.env.OMEGA_CAPABILITY_PACK_PROVENANCE_KEY;
}

function capabilityPackInstallPolicyFromArgs(args: string[]): CapabilityPackInstallPolicy {
  return {
    ...(hasFlag(args, "--trust-local-source") ? { trustLocalSources: true } : {}),
    ...(hasFlag(args, "--allow-unpinned-source") ? { requirePinnedSource: false } : {}),
    ...(hasFlag(args, "--allow-unverified-provenance") ? { requireProvenance: false } : {})
  };
}

function capabilityPackStorePath(args: string[]): string {
  return valueAfter(args, "--store") ?? ".omega/skillpacks/installations.json";
}

function capabilityPackJournalPath(args: string[]): string {
  return valueAfter(args, "--journal") ?? path.join(path.dirname(capabilityPackStorePath(args)), "journal.jsonl");
}

function parseCapabilityPackSource(value: string): CapabilityPackSource {
  if (
    value === "procedure-pack" ||
    value === "memory-pack" ||
    value === "personal-context-pack" ||
    value === "expert-guidelines-pack" ||
    value === "operator-skills-pack" ||
    value === "personal-agent-pack" ||
    value === "local-gateway-pack" ||
    value === "local"
  ) {
    return value;
  }
  throw new Error(`Unsupported capability-pack source: ${value}`);
}

function formatCapabilityPackSummary(summary: JsonObject): string {
  const source = summary.source as JsonObject | undefined;
  const permissionDiff = summary.permissionDiff as JsonObject | undefined;
  const memorySeedDiff = summary.memorySeedDiff as JsonObject | undefined;
  const integrity = summary.integrity as JsonObject | undefined;
  return [
    `Capability pack: ${summary.id}`,
    `Name: ${summary.name}`,
    `Version: ${summary.version}`,
    source ? `Source: ${source.kind} ${source.version ? `(${source.version})` : ""}` : undefined,
    integrity ? `Fingerprint: ${integrity.fingerprint}` : undefined,
    `Skills: ${summary.skills} (${summary.inferredSkills} inferred)`,
    permissionDiff ? `Risk: ${permissionDiff.risk}; approval required: ${permissionDiff.requiresApproval}` : undefined,
    permissionDiff ? `Omega tools: ${((permissionDiff.omegaToolNames as JsonValue[] | undefined) ?? []).join(", ") || "none"}` : undefined,
    memorySeedDiff ? `Memory seeds: ${memorySeedDiff.seeds}; directive-like: ${memorySeedDiff.directiveLikeSeeds}` : undefined
  ]
    .filter((line): line is string => line !== undefined).map(printableName)
    .join("\n");
}

function formatCapabilityPackVerification(verification: Awaited<ReturnType<typeof verifyCapabilityPackAppliedFiles>>): string {
  return [
    `Capability-pack applied root: ${verification.ok ? "verified" : "dirty"}`,
    `Install: ${verification.installId}`,
    `Root: ${verification.installedRoot}`,
    `Expected digest: ${verification.expectedDigest.value}`,
    verification.actualDigest ? `Actual digest: ${verification.actualDigest.value}` : undefined,
    `Expected files: ${verification.expectedFiles.length}`,
    `Actual files: ${verification.actualFiles.length}`,
    ...(verification.issues.length ? ["Issues:", ...verification.issues.map((issue) => `  - ${issue.code}${issue.path ? ` ${issue.path}` : ""}: ${issue.message}`)] : [])
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

/**
 * THREE status words, because the verifier has three answers. "verified" is reserved for a journal a
 * standing height commitment actually covers; a journal with no commitment reads "unanchored" and says
 * what that means and how to fix it. A bare "verified" over an unanchored journal is the defect this
 * command was filed for — it is what a truncated pre-upgrade journal printed.
 */
function formatCapabilityPackJournalVerification(verification: Awaited<ReturnType<FileCapabilityPackMutationJournal["verify"]>>): string {
  const status = !verification.ok ? "corrupt" : verification.attested ? "verified" : "unanchored";
  const height = verification.height;
  return [
    `Capability-pack journal: ${status}`,
    `Path: ${verification.path}`,
    `Entries: ${verification.entries.length}`,
    height.kind === "anchored" ? `Height: anchored at ${height.committedHeight} (omega ${omegaCliVersion()})` : undefined,
    height.kind === "anchored" && height.preAnchorEntries > 0
      ? `Pre-anchor entries: ${height.preAnchorEntries} — written before this journal was anchored; their integrity before anchoring cannot be established.`
      : undefined,
    // A protection that is not in place must not be implied. Anchoring is recorded a second time, beside
    // the journal, so that DELETING the anchor is a break rather than a quiet return to "unanchored" —
    // and since round 7 deleting THAT record is a break too, so the only way to reach this line is a
    // witness that is present but BEHIND the anchor and could not be advanced. Say which guarantee the
    // operator does not have while it stays that way.
    height.kind === "anchored" && !height.witnessed
      ? `Witness: BEHIND THE ANCHOR — ${path.basename(verification.path)}.witness stands, but it records a lower height than the anchor claims and could not be advanced (read-only workspace?). While it is, height is protected only up to the recorded mark: a deletion back to that mark, re-signed, would not be caught.`
      : undefined,
    // The off-site half, named whether or not it is standing. Every file beside this journal can be
    // restored together from a copy taken earlier — chain, anchor and witness all agreeing on a height
    // the install has since passed — and the ONLY record that survives that is the one kept outside the
    // workspace. Saying "verified" without saying whether it is there would scope the word dishonestly.
    height.kind === "anchored" && !height.corroborated
      ? `Corroboration: NOT CURRENT — no off-site record of this journal's height is kept under the Omega home, or the one kept there is behind the anchor and could not be advanced (a workspace moved, cloned or checked out here has none, and one can be removed from there). While it is, restoring this journal, its anchor and its witness together from a copy taken at or before that mark is not detectable.`
      : undefined,
    height.kind === "unanchored" ? `Height: unanchored — ${height.message}` : undefined,
    height.kind === "unanchored"
      ? `Anchor it: run any capability-packs mutating verb against this journal, or 'omega capability-packs journal --anchor --journal ${verification.path}'.`
      : undefined,
    verification.headHash ? `Head: ${verification.headHash}` : undefined,
    ...(verification.issues.length
      ? ["Issues:", ...verification.issues.map((issue) => `  - ${issue.code}${issue.sequence ? ` #${issue.sequence}` : ""}: ${issue.message}`)]
      : [])
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

function formatCapabilityPackPlan(summary: JsonObject): string {
  const failedGates = (summary.failedGates as JsonValue[] | undefined) ?? [];
  const gates = (summary.gates as JsonObject[] | undefined) ?? [];
  return [
    `Install plan: ${summary.status}`,
    `Activation mode: ${summary.activationMode}`,
    `Failed gates: ${failedGates.length ? failedGates.join(", ") : "none"}`,
    "Gates:",
    ...gates.map((gate) => `  - ${gate.name}: ${gate.passed ? "pass" : "fail"}${gate.required ? " (required)" : ""}`)
  ].join("\n");
}

function printCapabilityPacksHelp(): void {
  process.stdout.write(`omega capability-packs

Commands:
  omega capability-packs inspect <path> [--source procedure-pack|memory-pack|personal-context-pack|expert-guidelines-pack|operator-skills-pack|personal-agent-pack|local-gateway-pack|local] [--source-version git:<sha>] [--expected-fingerprint <sha256>] [--json]
  omega capability-packs check <path> --doctor|--eval --out <file> [--source-version git:<sha>] [--doctor-command "..."|--eval-command "..."] [--json]
  omega capability-packs doctor [<path>] [--json]
  omega capability-packs eval [<path>] [--json]
  omega capability-packs plan <path> [--source-version git:<sha>] [--expected-fingerprint <sha256>|--provenance-verified] [--permission-reviewed] [--memory-reviewed] [--doctor-report <file>] [--eval-report <file>] [--rollback-ref <ref>] [--json]
  omega capability-packs install <path> --source-version git:<sha> --expected-fingerprint <sha256>|--provenance-verified --permission-reviewed --memory-reviewed --run-doctor|--doctor-report <file> --run-eval|--eval-report <file> --rollback-ref <ref> [--doctor-command "..."] [--eval-command "..."] [--apply] [--workspace .] [--store .omega/skillpacks/installations.json] [--journal .omega/skillpacks/journal.jsonl] [--json]
  omega capability-packs list [--store .omega/skillpacks/installations.json] [--status installed|rolled_back] [--json]
  omega capability-packs get <installId> [--store .omega/skillpacks/installations.json] [--json]
  omega capability-packs verify <installId> [--workspace .] [--store .omega/skillpacks/installations.json] [--journal .omega/skillpacks/journal.jsonl] [--json]
  omega capability-packs journal [--store .omega/skillpacks/installations.json] [--journal .omega/skillpacks/journal.jsonl] [--anchor] [--json]
  omega capability-packs rollback <installId> [--apply] [--workspace .] [--force] [--store .omega/skillpacks/installations.json] [--journal .omega/skillpacks/journal.jsonl] [--reason "..."] [--json]

Use inspect/plan first. Install stays blocked until source pin, provenance, permission review, memory review, doctor, eval, and rollback evidence are present. --expected-fingerprint verifies the normalized source fingerprint and counts as provenance evidence. The fingerprint covers the source version, so take the value for install --source-version <v> --expected-fingerprint from an inspect run with the same --source-version <v>; a fingerprint printed without it will not match. Doctor and eval count only when they run: install runs them with --run-doctor/--run-eval (a bare --doctor-passed/--eval-passed also runs them on install; plan runs nothing and stays blocked), or from a check report written by "omega capability-packs check" and passed as --doctor-report/--eval-report. A report counts only for this pack's id, version and fingerprint (give check the same --source-version), made by the same omega version with the same commands this run would use (the --doctor-command/--eval-command named here, else the pack's own), and no more than 24 hours old. Reports are not signed: trust one as far as you trust whoever made it. The reports of the checks install runs are bound to the pack fingerprint, and the install is refused if a skill file changes while they run. --apply materializes reviewed skill files under .omega/skillpacks/<installId>/, verify checks the applied root hash, journal verifies the append-only mutation chain, and rollback --apply refuses dirty roots unless --force is set.
A local pack's own doctor and eval commands are "omega capability-packs doctor" and "omega capability-packs eval", which read the pack in the current directory (or <path>) and run no model. Doctor checks that the pack reads and every skill has instructions within the size limit; eval loads each skill and checks that each trigger activates one skill only.
The alias "omega skillpacks" is also supported.
`);
}

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function valuesAfter(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] !== undefined) {
      values.push(args[index + 1]!);
      index += 1;
    }
  }
  return values;
}

function firstPositionalArg(args: string[], valueFlags: readonly string[] = []): string | undefined {
  return positionalArgs(args, valueFlags)[0];
}

function positionalArgs(args: string[], valueFlags: readonly string[] = []): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith("--")) {
      if (valueFlags.includes(arg)) {
        index += 1;
      }
      continue;
    }
    values.push(arg);
  }
  return values;
}

function optionalInt(args: string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (!value) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

async function readJsonFile(filePath: string): Promise<unknown> {
  return JSON.parse(await readFile(filePath, "utf8")) as unknown;
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function writeJsonFile(outputPath: string, value: unknown): Promise<void> {
  const content = `${JSON.stringify(value, null, 2)}\n`;
  const outputDir = path.dirname(outputPath);
  const tempPath = path.join(outputDir, `.${path.basename(outputPath)}.${process.pid}.${randomUUID()}.tmp`);
  await mkdir(outputDir, { recursive: true });
  try {
    await writeFile(tempPath, content, "utf8");
    await rename(tempPath, outputPath);
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedSpan } from "./environment-variable-name.js";

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutForDisplay } from "./display-cut.js";
import { StringDecoder } from "node:string_decoder";
import { maskCapturedCut } from "./environment-variable-name.js";
import { printableName } from "./chat/terminal-text-sanitizer.js";
