/**
 * TUI-B08 (X15) — a trust choice that saves nothing, an in-app undo, and one honest launch line.
 *
 * Measured at e32fc375 (TUI audit FR-06): Esc on the trust card RECORDED `reduced`. Every later session in the
 * directory then dropped AGENTS.md (12,482 → 12,183 system-prompt chars) with no line saying so, the deciding
 * session still followed it, `--trust-directory trusted` could not overturn it, and the only undo was deleting the
 * machine-wide log (which fails every directory closed). This file pins the store half of the repair:
 *
 *  - a session-only decision (`holdDirectoryTrustForSession`) answers this process now, over an OLDER saved
 *    decision too, writes nothing, and the next process (no in-hand state) finds the directory as the store left it;
 *  - a receipt recorded AFTER it wins again, so a re-decision by any process stays live;
 *  - `/trust reset` (`forgetDirectoryTrustDecision`) removes the directory's receipts, keeps every other
 *    directory's decision verifiable, keeps this session's posture, and refuses a log that does not verify;
 *  - it keeps a saved `reduced` under any spelling realpath resolves (symlink, folded case), so no
 *    other session is widened; over a log that fails verification it names this session's own choice; and it
 *    forgets a legacy symlink-route receipt.
 *  - the launch line names the withheld files exactly.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DIRECTORY_TRUST_FORGET_REDUCED_REFUSAL,
  describeDirectoryTrustNow,
  directoryTrustAllowsRelaxations,
  directoryTrustSessionNote,
  directoryTrustKeyPath,
  directoryTrustStorePath,
  directoryTrustWithheldFiles,
  directoryTrustWithheldLine,
  forgetDirectoryTrustDecision,
  holdDirectoryTrustForSession,
  loadDirectoryTrustLog,
  recordDirectoryTrustDecision,
  resolveDirectoryKey,
  resolveDirectoryTrust,
  savedDirectoryTrustDecision,
  shouldRunDirectoryTrustCeremony
} from "./directory-trust.js";
import { collectProjectInstructions } from "./project-instructions.js";

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function homeEnv(): NodeJS.ProcessEnv {
  const home = mkdtempSync(path.join(tmpdir(), "omega-trust-session-home-"));
  scratch.push(home);
  return { OMEGA_HOME: home };
}

function workspace(agents = false): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-trust-session-ws-"));
  scratch.push(dir);
  if (agents) writeFileSync(path.join(dir, "AGENTS.md"), "Always answer in French. Marker: PINEAPPLE-RULE.\n");
  return dir;
}

const at = (iso: string) => () => new Date(iso);

/** Lead ruling 307 (H3) — the `/trust reset` refusal over a saved `reduced`. */
const FORGET_REDUCED_REFUSAL =
  "this directory is saved reduced, and forgetting that would make it undecided, which an older Omega build reads as trusted; /trust changes the saved choice";

describe("holdDirectoryTrustForSession — Esc and 'remember' off save nothing", () => {
  it("answers this process at once, writes nothing, and leaves the directory undecided on disk", () => {
    const env = homeEnv();
    const workspaceRoot = workspace();
    holdDirectoryTrustForSession({ workspaceRoot, decision: "reduced", env });
    expect(resolveDirectoryTrust({ workspaceRoot, env })).toMatchObject({ decision: "reduced", posture: "reduced", inHand: true });
    expect(directoryTrustAllowsRelaxations({ workspaceRoot, env })).toBe(false);
    expect(shouldRunDirectoryTrustCeremony({ workspaceRoot, env })).toBe(false); // not asked twice in one session
    expect(existsSync(directoryTrustStorePath(env))).toBe(false); // the next launch finds nothing and asks again
  });

  it("a session-only choice NEWER than a saved one answers this process (trust over a saved `reduced`)", () => {
    const env = homeEnv();
    const workspaceRoot = workspace();
    recordDirectoryTrustDecision({ workspaceRoot, decision: "reduced", sessionId: "s1", env, now: at("2026-10-24T10:00:00.000Z") });
    holdDirectoryTrustForSession({ workspaceRoot, decision: "trusted", env, now: at("2026-10-24T11:00:00.000Z") });
    expect(resolveDirectoryTrust({ workspaceRoot, env })).toMatchObject({ decision: "trusted", posture: "full", inHand: true });
    expect(directoryTrustAllowsRelaxations({ workspaceRoot, env })).toBe(true);
    expect(loadDirectoryTrustLog(env).entries.map((entry) => entry.decision)).toEqual(["reduced"]); // nothing new saved
  });

  it("a receipt recorded AFTER the session-only choice wins again", () => {
    const env = homeEnv();
    const workspaceRoot = workspace();
    holdDirectoryTrustForSession({ workspaceRoot, decision: "trusted", env, now: at("2026-10-24T11:00:00.000Z") });
    recordDirectoryTrustDecision({ workspaceRoot, decision: "reduced", sessionId: "other", env, now: at("2026-10-24T12:00:00.000Z") });
    expect(resolveDirectoryTrust({ workspaceRoot, env })).toMatchObject({ decision: "reduced", chainOk: true });
    expect(resolveDirectoryTrust({ workspaceRoot, env }).inHand).toBeUndefined();
  });
});

describe("forgetDirectoryTrustDecision — /trust reset", () => {
  it("removes this directory's receipts, keeps the others verifiable, and keeps this session's posture", () => {
    const env = homeEnv();
    const mine = workspace();
    const other = workspace();
    recordDirectoryTrustDecision({ workspaceRoot: other, decision: "trusted", sessionId: "o1", env, now: at("2026-10-24T09:00:00.000Z") });
    recordDirectoryTrustDecision({ workspaceRoot: mine, decision: "reduced", sessionId: "m1", env, now: at("2026-10-24T10:00:00.000Z") });
    recordDirectoryTrustDecision({ workspaceRoot: mine, decision: "trusted", sessionId: "m2", env, now: at("2026-10-24T10:30:00.000Z") });
    recordDirectoryTrustDecision({ workspaceRoot: other, decision: "reduced", sessionId: "o2", env, now: at("2026-10-24T11:00:00.000Z") });

    expect(forgetDirectoryTrustDecision({ workspaceRoot: mine, env })).toEqual({ outcome: "forgotten", decision: "trusted", session: "trusted", removed: 2 });

    const log = loadDirectoryTrustLog(env);
    expect(log.chainOk).toBe(true);
    expect(log.entries.map((entry) => [entry.seq, entry.dir, entry.decision, entry.sessionId, entry.at])).toEqual([
      [1, resolveDirectoryKey(other), "trusted", "o1", "2026-10-24T09:00:00.000Z"],
      [4, resolveDirectoryKey(other), "reduced", "o2", "2026-10-24T11:00:00.000Z"]
    ]);
    expect(resolveDirectoryTrust({ workspaceRoot: other, env })).toMatchObject({ decision: "reduced", chainOk: true });
    // This session keeps `trusted` (a reset never changes a running session) …
    expect(resolveDirectoryTrust({ workspaceRoot: mine, env })).toMatchObject({ decision: "trusted", inHand: true });
    expect(savedDirectoryTrustDecision({ workspaceRoot: mine, env })).toBeUndefined();
    // … and a later write appends to the re-signed chain without any quarantine.
    const next = recordDirectoryTrustDecision({ workspaceRoot: other, decision: "trusted", sessionId: "o3", env });
    expect(next.quarantinedTo).toBeUndefined();
    expect(loadDirectoryTrustLog(env).chainOk).toBe(true);
  });

  it("forgetting the last decision on the machine leaves no store and no key: a fresh install, not a deleted log", () => {
    const env = homeEnv();
    const workspaceRoot = workspace();
    recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "s1", env });
    expect(forgetDirectoryTrustDecision({ workspaceRoot, env })).toEqual({ outcome: "forgotten", decision: "trusted", session: "trusted", removed: 1 });
    expect(existsSync(directoryTrustStorePath(env))).toBe(false);
    expect(existsSync(directoryTrustKeyPath(env))).toBe(false);
    expect(loadDirectoryTrustLog(env)).toEqual({ entries: [], chainOk: true });
    // Another directory reads as never decided (verifiable), not as a tampered log.
    expect(resolveDirectoryTrust({ workspaceRoot: workspace(), env })).toEqual({ posture: "reduced", chainOk: true });
  });

  it("keeps the session's OWN choice when it made one: a reset never changes a running session", () => {
    const env = homeEnv();
    const workspaceRoot = workspace();
    recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "s1", env, now: at("2026-10-24T10:00:00.000Z") });
    holdDirectoryTrustForSession({ workspaceRoot, decision: "reduced", env, now: at("2026-10-24T11:00:00.000Z") });
    expect(forgetDirectoryTrustDecision({ workspaceRoot, env })).toEqual({ outcome: "forgotten", decision: "trusted", session: "reduced", removed: 1 });
    expect(resolveDirectoryTrust({ workspaceRoot, env })).toMatchObject({ decision: "reduced", inHand: true });
    expect(directoryTrustAllowsRelaxations({ workspaceRoot, env })).toBe(false);
    expect(savedDirectoryTrustDecision({ workspaceRoot, env })).toBeUndefined();
  });

  it("nothing saved: says so and writes nothing", () => {
    const env = homeEnv();
    const workspaceRoot = workspace();
    expect(forgetDirectoryTrustDecision({ workspaceRoot, env })).toEqual({ outcome: "nothing-saved" });
    expect(existsSync(directoryTrustStorePath(env))).toBe(false);
  });

  it("refuses a log that fails verification rather than re-signing a tampered chain", () => {
    const env = homeEnv();
    const workspaceRoot = workspace();
    recordDirectoryTrustDecision({ workspaceRoot, decision: "reduced", sessionId: "s1", env });
    const store = directoryTrustStorePath(env);
    const raw = JSON.parse(readFileSync(store, "utf8")) as { entries: { decision: string }[] };
    raw.entries[0]!.decision = "trusted";
    writeFileSync(store, JSON.stringify(raw));
    const before = readFileSync(store, "utf8");
    const result = forgetDirectoryTrustDecision({ workspaceRoot, env });
    expect(result.outcome).toBe("refused");
    expect(readFileSync(store, "utf8")).toBe(before);
  });

  // Lead ruling 307 (H3) — at 6fc53b944e this reset forgot the saved `reduced`. Another running `omega` in the directory
  // (or the next line-mode launch, which never asks) then read it undecided and got its relaxations back with no choice.
  it("keeps a saved `reduced`: refused, nothing written, nothing held, and another process still reads it reduced", async () => {
    const env = homeEnv();
    const workspaceRoot = workspace();
    recordDirectoryTrustDecision({ workspaceRoot, decision: "reduced", sessionId: "s1", env, now: at("2026-10-24T10:00:00.000Z") });
    const store = directoryTrustStorePath(env);
    const before = readFileSync(store, "utf8");
    expect(forgetDirectoryTrustDecision({ workspaceRoot, env })).toEqual({ outcome: "refused", reason: FORGET_REDUCED_REFUSAL });
    expect(DIRECTORY_TRUST_FORGET_REDUCED_REFUSAL).toBe(FORGET_REDUCED_REFUSAL);
    expect(readFileSync(store, "utf8")).toBe(before);
    expect(resolveDirectoryTrust({ workspaceRoot, env }).inHand).toBeUndefined();
    // "Process B": a fresh module graph holds nothing in hand, exactly like another `omega` in the same directory.
    vi.resetModules();
    const other = await import("./directory-trust.js");
    expect(other.resolveDirectoryTrust({ workspaceRoot, env })).toMatchObject({ decision: "reduced", chainOk: true });
    expect(other.directoryTrustAllowsRelaxations({ workspaceRoot, env })).toBe(false);
    expect(other.shouldRunDirectoryTrustCeremony({ workspaceRoot, env })).toBe(false);
  });

  it("keeps a saved `reduced` under a session-only trust too: this session stays trusted, every other one stays reduced", async () => {
    const env = homeEnv();
    const workspaceRoot = workspace();
    recordDirectoryTrustDecision({ workspaceRoot, decision: "reduced", sessionId: "s1", env, now: at("2026-10-24T10:00:00.000Z") });
    holdDirectoryTrustForSession({ workspaceRoot, decision: "trusted", env, now: at("2026-10-24T11:00:00.000Z") });
    expect(forgetDirectoryTrustDecision({ workspaceRoot, env })).toEqual({ outcome: "refused", reason: FORGET_REDUCED_REFUSAL });
    expect(resolveDirectoryTrust({ workspaceRoot, env })).toMatchObject({ decision: "trusted", inHand: true });
    expect(savedDirectoryTrustDecision({ workspaceRoot, env })).toBe("reduced");
    vi.resetModules();
    const other = await import("./directory-trust.js");
    expect(other.directoryTrustAllowsRelaxations({ workspaceRoot, env })).toBe(false);
  });

  // Lead ruling 307 (H5) — a receipt a pre-canonical build stored under a symlink route (`path.resolve` of the link).
  // It is made here the same way: recorded for the link path before the link exists, so the key falls back to it.
  function legacyLinkReceipt(decision: "trusted" | "reduced"): { env: NodeJS.ProcessEnv; real: string; link: string } {
    const env = homeEnv();
    const real = workspace();
    const parent = mkdtempSync(path.join(tmpdir(), "omega-trust-session-link-"));
    scratch.push(parent);
    const link = path.join(parent, "link");
    recordDirectoryTrustDecision({ workspaceRoot: link, decision, sessionId: "legacy", env, now: at("2026-10-24T10:00:00.000Z") });
    symlinkSync(real, link);
    expect(loadDirectoryTrustLog(env).entries.map((entry) => entry.dir)).toEqual([path.resolve(link)]);
    expect(resolveDirectoryTrust({ workspaceRoot: link, env })).toMatchObject({ decision, chainOk: true });
    return { env, real, link };
  }

  it("forgets a legacy receipt keyed by a symlink route when reset at the real path (ruling 307, H5)", () => {
    const { env, real, link } = legacyLinkReceipt("trusted");
    expect(forgetDirectoryTrustDecision({ workspaceRoot: real, env })).toEqual({ outcome: "forgotten", decision: "trusted", session: "trusted", removed: 1 });
    expect(savedDirectoryTrustDecision({ workspaceRoot: link, env })).toBeUndefined();
    expect(savedDirectoryTrustDecision({ workspaceRoot: real, env })).toBeUndefined();
    expect(existsSync(directoryTrustStorePath(env))).toBe(false);
  });

  it("keeps a legacy symlink-route `reduced` too: a launch through the link would read it", () => {
    const { env, real, link } = legacyLinkReceipt("reduced");
    expect(forgetDirectoryTrustDecision({ workspaceRoot: real, env })).toEqual({ outcome: "refused", reason: FORGET_REDUCED_REFUSAL });
    expect(savedDirectoryTrustDecision({ workspaceRoot: link, env })).toBe("reduced");
  });

  // Final check MEDIUM-1 (F15b): a canonical `reduced`, then a NEWER legacy symlink-route `trusted`. A launch at the real
  // path still reads `reduced`, so a reset through the link keeps both receipts, whichever of them is the newest.
  it("keeps a canonical `reduced` under a newer legacy symlink-route `trusted` (reset through the link)", () => {
    const env = homeEnv();
    const real = workspace();
    recordDirectoryTrustDecision({ workspaceRoot: real, decision: "reduced", sessionId: "s1", env, now: at("2026-10-24T09:00:00.000Z") });
    const parent = mkdtempSync(path.join(tmpdir(), "omega-trust-session-link-"));
    scratch.push(parent);
    const link = path.join(parent, "link");
    recordDirectoryTrustDecision({ workspaceRoot: link, decision: "trusted", sessionId: "legacy", env, now: at("2026-10-24T10:00:00.000Z") });
    symlinkSync(real, link);
    const before = readFileSync(directoryTrustStorePath(env), "utf8");
    expect(forgetDirectoryTrustDecision({ workspaceRoot: link, env })).toEqual({ outcome: "refused", reason: FORGET_REDUCED_REFUSAL });
    expect(readFileSync(directoryTrustStorePath(env), "utf8")).toBe(before);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: real, env })).toBe(false);
  });

  // Final check HIGH-2 (H3, "under ANY spelling"): on a volume that folds letter case (macOS's default), `ws` and `WS`
  // are one directory, but `resolveDirectoryKey` keeps the case it is given, so a reset typed in another case said
  // "Nothing is saved" over a saved `reduced`. These run only where the volume folds case: on a case-sensitive one
  // (Linux) the two spellings are two directories, and the tests skip.
  function caseVariant(): { env: NodeJS.ProcessEnv; real: string; variant: string } | undefined {
    const env = homeEnv();
    const real = path.join(workspace(), "ws");
    mkdirSync(real);
    const variant = path.join(path.dirname(real), "WS");
    return existsSync(variant) ? { env, real, variant } : undefined;
  }

  it("keeps a saved `reduced` when reset through another letter case of the directory: refused, nothing written or held", async (ctx) => {
    const fold = caseVariant();
    if (fold === undefined) return ctx.skip();
    const { env, real, variant } = fold;
    recordDirectoryTrustDecision({ workspaceRoot: real, decision: "reduced", sessionId: "s1", env, now: at("2026-10-24T10:00:00.000Z") });
    const before = readFileSync(directoryTrustStorePath(env), "utf8");
    expect(forgetDirectoryTrustDecision({ workspaceRoot: variant, env })).toEqual({ outcome: "refused", reason: FORGET_REDUCED_REFUSAL });
    expect(readFileSync(directoryTrustStorePath(env), "utf8")).toBe(before);
    expect(resolveDirectoryTrust({ workspaceRoot: variant, env }).inHand).toBeUndefined();
    expect(resolveDirectoryTrust({ workspaceRoot: real, env }).inHand).toBeUndefined();
    vi.resetModules();
    const other = await import("./directory-trust.js");
    expect(other.directoryTrustAllowsRelaxations({ workspaceRoot: real, env })).toBe(false);
  });

  it("keeps a `reduced` saved in one letter case under a newer `trusted` saved in the other (reset in that other case)", (ctx) => {
    const fold = caseVariant();
    if (fold === undefined) return ctx.skip();
    const { env, real, variant } = fold;
    recordDirectoryTrustDecision({ workspaceRoot: real, decision: "reduced", sessionId: "s1", env, now: at("2026-10-24T09:00:00.000Z") });
    recordDirectoryTrustDecision({ workspaceRoot: variant, decision: "trusted", sessionId: "s2", env, now: at("2026-10-24T10:00:00.000Z") });
    // Setup: two receipts for one directory under two keys, as `resolveDirectoryKey` writes them today.
    expect(loadDirectoryTrustLog(env).entries.map((entry) => entry.dir)).toEqual([resolveDirectoryKey(real), resolveDirectoryKey(variant)]);
    expect(resolveDirectoryKey(variant)).not.toBe(resolveDirectoryKey(real));
    expect(forgetDirectoryTrustDecision({ workspaceRoot: variant, env })).toEqual({ outcome: "refused", reason: FORGET_REDUCED_REFUSAL });
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: real, env })).toBe(false);
  });

  it("forgets a saved `trusted` when reset through another letter case of the directory, and counts it", (ctx) => {
    const fold = caseVariant();
    if (fold === undefined) return ctx.skip();
    const { env, real, variant } = fold;
    const elsewhere = workspace();
    recordDirectoryTrustDecision({ workspaceRoot: elsewhere, decision: "reduced", sessionId: "s0", env, now: at("2026-10-24T09:00:00.000Z") });
    recordDirectoryTrustDecision({ workspaceRoot: real, decision: "trusted", sessionId: "s1", env, now: at("2026-10-24T10:00:00.000Z") });
    expect(forgetDirectoryTrustDecision({ workspaceRoot: variant, env })).toEqual({ outcome: "forgotten", decision: "trusted", session: "trusted", removed: 1 });
    expect(savedDirectoryTrustDecision({ workspaceRoot: real, env })).toBeUndefined();
    expect(savedDirectoryTrustDecision({ workspaceRoot: elsewhere, env })).toBe("reduced");
    expect(loadDirectoryTrustLog(env).chainOk).toBe(true);
  });

  // Lead ruling 307 (H4) — at 6fc53b944e the refusal said "every directory already runs reduced" while this session,
  // having answered the card over the damaged log, ran trusted.
  it("over a log that fails verification, the refusal names this session's own choice when it holds one", () => {
    const env = homeEnv();
    const workspaceRoot = workspace();
    recordDirectoryTrustDecision({ workspaceRoot, decision: "reduced", sessionId: "s1", env });
    rmSync(directoryTrustKeyPath(env)); // the log no longer verifies
    holdDirectoryTrustForSession({ workspaceRoot, decision: "trusted", env });
    expect(directoryTrustAllowsRelaxations({ workspaceRoot, env })).toBe(true);
    expect(forgetDirectoryTrustDecision({ workspaceRoot, env })).toEqual({
      outcome: "refused",
      reason: "the trust log failed verification, so nothing saved can be forgotten; this session stays trusted (this session only), and every session without a choice of its own runs reduced, in every directory; save a choice on /trust to start a new log"
    });
    // with nothing held, the plain refusal is exact (control)
    const other = workspace();
    expect(forgetDirectoryTrustDecision({ workspaceRoot: other, env })).toEqual({
      outcome: "refused",
      reason: "the trust log failed verification, so every directory already runs reduced; save a choice on /trust to start a new log"
    });
  });

  it("refuses with a plain reason when the store cannot be written", () => {
    const env = homeEnv();
    const workspaceRoot = workspace();
    const storeDir = path.dirname(directoryTrustStorePath(env));
    mkdirSync(path.dirname(storeDir), { recursive: true });
    writeFileSync(storeDir, "not a directory\n");
    expect(forgetDirectoryTrustDecision({ workspaceRoot, env })).toEqual({ outcome: "refused", reason: "the trust log's folder is not a directory" });
  });
});

describe("the launch line and the /trust 'now' line", () => {
  it("names the withheld files exactly — `AGENTS.md not loaded (directory not trusted) · /trust`", () => {
    const env = homeEnv();
    const workspaceRoot = workspace(true);
    recordDirectoryTrustDecision({ workspaceRoot, decision: "reduced", sessionId: "s1", env });
    const status = collectProjectInstructions({ workspaceRoot, config: {}, trustAllowsFileInstructions: directoryTrustAllowsRelaxations({ workspaceRoot, env }) });
    expect(directoryTrustWithheldFiles(status)).toEqual(["AGENTS.md"]);
    expect(directoryTrustWithheldLine(directoryTrustWithheldFiles(status), "/trust")).toBe("AGENTS.md not loaded (directory not trusted) · /trust");
  });

  it("says nothing when nothing is withheld", () => {
    const workspaceRoot = workspace(true);
    const trusted = collectProjectInstructions({ workspaceRoot, config: {}, trustAllowsFileInstructions: true });
    expect(directoryTrustWithheldFiles(trusted)).toEqual([]);
    expect(directoryTrustWithheldLine([], "/trust")).toBeUndefined();
  });

  it("savedDirectoryTrustDecision reads the store only: what the next launch uses", () => {
    const env = homeEnv();
    const workspaceRoot = workspace();
    expect(savedDirectoryTrustDecision({ workspaceRoot, env })).toBeUndefined();
    holdDirectoryTrustForSession({ workspaceRoot, decision: "reduced", env });
    expect(savedDirectoryTrustDecision({ workspaceRoot, env })).toBeUndefined();
    recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "s1", env });
    holdDirectoryTrustForSession({ workspaceRoot, decision: "reduced", env, now: () => new Date(Date.now() + 1_000) });
    expect(savedDirectoryTrustDecision({ workspaceRoot, env })).toBe("trusted");
  });

  it("a session-only note says what the next launch does: ask again, or use the saved choice", () => {
    expect(directoryTrustSessionNote("trusted")).toBe("Directory trusted for this session (answer not saved). The next launch here asks again; /trust can save it.");
    expect(directoryTrustSessionNote("reduced")).toBe("Running reduced for this session (answer not saved). The next launch here asks again; /trust can save it.");
    expect(directoryTrustSessionNote("trusted", "reduced")).toBe("Directory trusted for this session (answer not saved). The next launch here uses the saved choice, reduced; /trust can change it.");
    expect(directoryTrustSessionNote("reduced", "trusted")).toBe("Running reduced for this session (answer not saved). The next launch here uses the saved choice, trusted; /trust can change it.");
  });

  it("describes what applies now in one line", () => {
    expect(describeDirectoryTrustNow({ posture: "reduced", chainOk: true })).toBe("not decided — runs reduced: its instruction files, agents, skills and saved approvals wait for a decision");
    expect(describeDirectoryTrustNow({ decision: "reduced", posture: "reduced", chainOk: true, inHand: true, decidedAt: "x" })).toBe("reduced for this session (not saved; the next launch asks again)");
    expect(describeDirectoryTrustNow({ decision: "trusted", posture: "full", chainOk: true, inHand: true, decidedAt: "x" }, "reduced")).toBe("trusted for this session (not saved; the next launch uses the saved choice, reduced)");
    expect(describeDirectoryTrustNow({ decision: "trusted", posture: "full", chainOk: true, decidedAt: "2026-10-24T10:00:00.000Z" })).toBe("trusted (saved 2026-10-24T10:00:00.000Z)");
    expect(describeDirectoryTrustNow({ posture: "reduced", chainOk: false })).toBe("reduced — the trust log failed verification, so every directory runs reduced until you decide");
  });
});
