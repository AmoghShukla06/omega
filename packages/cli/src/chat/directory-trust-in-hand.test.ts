/**
 * F29 — a decision the process already HAS is never asked for again, and never read as "none".
 *
 * The measured failure: a benchmark session launched with `--trust-directory trusted` had its receipt
 * clobbered by a concurrent launch's write, re-read the store, found no decision, and mounted the
 * "New directory — trust check" modal. The harness's typed prompt landed in the modal (whose typing
 * barrier refuses Enter) and the session sat there until a 10-minute timeout.
 *
 * The lock fixes the clobber between Omega processes. This file pins the other half, which no lock
 * can: whether the write failed (disk, permissions, a wedged lock) or was lost (an older build
 * without the lock rewrote the file), the launching process keeps the answer it was given.
 *
 * `reduced` is the direction that matters for safety. Read back from disk as "no decision", a lost
 * `--trust-directory reduced` is UNDECIDED, and undecided ALLOWS the remembered relaxations — a
 * fail-open. So every failure path below is asserted at the relaxation gate itself.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { DIRECTORY_TRUST_ARGV_FLAG, applyDirectoryTrustArgv, trustCeremonyNeededAfterArgv } from "./directory-trust-argv.js";
import {
  directoryTrustAllowsRelaxations,
  directoryTrustStorePath,
  loadDirectoryTrustLog,
  recordDirectoryTrustDecision,
  resolveDirectoryTrust,
  shouldRunDirectoryTrustCeremony
} from "./directory-trust.js";

const scratch: string[] = [];
const restoreModes: Array<() => void> = [];
afterEach(() => {
  for (const restore of restoreModes.splice(0)) restore();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function homeEnv(): NodeJS.ProcessEnv {
  const home = mkdtempSync(path.join(tmpdir(), "omega-trust-inhand-home-"));
  scratch.push(home);
  return { OMEGA_HOME: home };
}

function workspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-trust-inhand-ws-"));
  scratch.push(dir);
  return dir;
}

/** Make every store write fail — root-proof: the store's DIRECTORY is a regular file. */
function blockStoreWrites(env: NodeJS.ProcessEnv): void {
  const storeDir = path.dirname(directoryTrustStorePath(env));
  mkdirSync(path.dirname(storeDir), { recursive: true });
  writeFileSync(storeDir, "not a directory\n");
}

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

describe("a failed persist does not re-open the ceremony for the launching process", () => {
  it("--trust-directory reduced that cannot be written still BITES: no ceremony, relaxations withheld", () => {
    const env = homeEnv();
    const workspaceRoot = workspace();
    blockStoreWrites(env);

    const result = applyDirectoryTrustArgv({ args: [`${DIRECTORY_TRUST_ARGV_FLAG}=reduced`], workspaceRoot, env });

    expect(result.recorded).toBeUndefined();
    expect(result.decisionInHand).toBe("reduced");
    expect(result.error).toMatch(/applies to this session/);
    expect(result.error).toMatch(/could not be saved \(the trust log's folder is not a directory\)/);
    expect(result.error).not.toMatch(/E[A-Z]{3,}|\/var\/|\/tmp\//); // a plain reason: no errno, no absolute path
    expect(shouldRunDirectoryTrustCeremony({ workspaceRoot, env })).toBe(false);
    expect(trustCeremonyNeededAfterArgv(result, { workspaceRoot, env })).toBe(false);
    // The fail-open this guards: read from disk alone, "reduced" would be undecided ⇒ allowed.
    expect(directoryTrustAllowsRelaxations({ workspaceRoot, env })).toBe(false);
    expect(resolveDirectoryTrust({ workspaceRoot, env })).toMatchObject({
      decision: "reduced",
      posture: "reduced",
      inHand: true
    });
  });

  it("--trust-directory trusted that cannot be written still names where a project's provider connects", () => {
    const env = homeEnv();
    const workspaceRoot = workspace();
    mkdirSync(path.join(workspaceRoot, ".omega"));
    const team = { baseUrl: "https://LLM.example.net:443/v1", auth: { env: "TEAM_LLM_KEY" }, defaultModel: "m1" };
    writeFileSync(path.join(workspaceRoot, ".omega", "models.json"), JSON.stringify({ providers: { team } }));
    blockStoreWrites(env);

    const { error } = applyDirectoryTrustArgv({ args: [DIRECTORY_TRUST_ARGV_FLAG, "trusted"], workspaceRoot, env });

    expect(error).toContain("could not be saved");
    expect(error).toContain("provider team -> https://llm.example.net/v1 (sends $TEAM_LLM_KEY)");
  });

  it("--trust-directory trusted that cannot be written applies as trusted for this process", () => {
    const env = homeEnv();
    const workspaceRoot = workspace();
    blockStoreWrites(env);

    const result = applyDirectoryTrustArgv({ args: [DIRECTORY_TRUST_ARGV_FLAG, "trusted"], workspaceRoot, env });

    expect(result.decisionInHand).toBe("trusted");
    expect(shouldRunDirectoryTrustCeremony({ workspaceRoot, env })).toBe(false);
    expect(resolveDirectoryTrust({ workspaceRoot, env })).toMatchObject({ decision: "trusted", posture: "full" });
    expect(directoryTrustAllowsRelaxations({ workspaceRoot, env })).toBe(true);
  });

  it("holds only what it was given: another directory, and another Omega home, are still undecided", () => {
    const env = homeEnv();
    const other = homeEnv();
    const workspaceRoot = workspace();
    blockStoreWrites(env);
    applyDirectoryTrustArgv({ args: [`${DIRECTORY_TRUST_ARGV_FLAG}=reduced`], workspaceRoot, env });

    expect(shouldRunDirectoryTrustCeremony({ workspaceRoot: workspace(), env })).toBe(true);
    expect(shouldRunDirectoryTrustCeremony({ workspaceRoot, env: other })).toBe(true);
  });

  it.skipIf(isRoot)("a decision made over an UNVERIFIABLE log that also fails to save still answers for this directory only", () => {
    const env = homeEnv();
    const workspaceRoot = workspace();
    const elsewhere = workspace();
    recordDirectoryTrustDecision({ workspaceRoot: elsewhere, decision: "trusted", sessionId: "s0", env });
    const file = directoryTrustStorePath(env);
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { entries: Array<Record<string, unknown>> };
    parsed.entries[0]!.sessionId = "attacker";
    writeFileSync(file, JSON.stringify(parsed, null, 2));
    // Readable but not writable: the lock cannot be created, so the quarantine + fresh chain never lands.
    chmodSync(path.dirname(file), 0o500);
    restoreModes.push(() => chmodSync(path.dirname(file), 0o700));

    const result = applyDirectoryTrustArgv({ args: [`${DIRECTORY_TRUST_ARGV_FLAG}=reduced`], workspaceRoot, env });

    expect(result.decisionInHand).toBe("reduced");
    expect(result.error).toContain("no permission to write the trust log");
    expect(shouldRunDirectoryTrustCeremony({ workspaceRoot, env })).toBe(false);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot, env })).toBe(false);
    // Every OTHER directory still reads the damaged log fail-closed.
    expect(resolveDirectoryTrust({ workspaceRoot: elsewhere, env })).toMatchObject({ chainOk: false, posture: "reduced" });
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: elsewhere, env })).toBe(false);
  });
});

describe("a LOST persist does not re-open the ceremony for the launching process", () => {
  /** A writer without the lock (an older build) renames in the copy it read BEFORE our receipt. */
  function clobberWithStaleCopy(env: NodeJS.ProcessEnv, staleCopy: string): void {
    writeFileSync(directoryTrustStorePath(env), staleCopy);
  }

  it("the receipt vanishes from a still-verifying log; this process keeps its `reduced`", () => {
    const env = homeEnv();
    const workspaceRoot = workspace();
    recordDirectoryTrustDecision({ workspaceRoot: workspace(), decision: "trusted", sessionId: "other-launch", env });
    const staleCopy = readFileSync(directoryTrustStorePath(env), "utf8");

    const result = applyDirectoryTrustArgv({ args: [`${DIRECTORY_TRUST_ARGV_FLAG}=reduced`], workspaceRoot, env });
    expect(result).toEqual({ recorded: "reduced" });
    clobberWithStaleCopy(env, staleCopy);

    // The store verifies and simply does not mention this directory any more …
    expect(loadDirectoryTrustLog(env)).toMatchObject({ chainOk: true });
    expect(loadDirectoryTrustLog(env).entries).toHaveLength(1);
    // … and the launching process neither asks again nor reads the silence as permission.
    expect(shouldRunDirectoryTrustCeremony({ workspaceRoot, env })).toBe(false);
    expect(trustCeremonyNeededAfterArgv(result, { workspaceRoot, env })).toBe(false);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot, env })).toBe(false);
  });

  it("a later VERIFIED decision on disk still wins over the one in hand (re-decisions stay live)", () => {
    const env = homeEnv();
    const workspaceRoot = workspace();
    blockStoreWrites(env);
    applyDirectoryTrustArgv({ args: [`${DIRECTORY_TRUST_ARGV_FLAG}=reduced`], workspaceRoot, env });
    // Another launch, with a working store, records a fresh answer for the same directory.
    rmSync(path.dirname(directoryTrustStorePath(env)), { force: true });
    recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "later", env });

    expect(resolveDirectoryTrust({ workspaceRoot, env })).toMatchObject({ decision: "trusted", chainOk: true });
    expect(resolveDirectoryTrust({ workspaceRoot, env }).inHand).toBeUndefined();
  });

  it("a decision that WAS saved and is later tampered with stays fail-closed (the in-hand answer does not launder it)", () => {
    const env = homeEnv();
    const workspaceRoot = workspace();
    expect(applyDirectoryTrustArgv({ args: [DIRECTORY_TRUST_ARGV_FLAG, "trusted"], workspaceRoot, env }))
      .toEqual({ recorded: "trusted" });
    const file = directoryTrustStorePath(env);
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { entries: Array<Record<string, unknown>> };
    parsed.entries[0]!.sessionId = "attacker";
    writeFileSync(file, JSON.stringify(parsed, null, 2));

    expect(resolveDirectoryTrust({ workspaceRoot, env })).toMatchObject({ chainOk: false, posture: "reduced" });
    expect(directoryTrustAllowsRelaxations({ workspaceRoot, env })).toBe(false);
  });
});
