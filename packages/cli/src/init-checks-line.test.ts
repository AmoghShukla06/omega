import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentBuilderFirstRunProof } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { firstRunChecksPhrase } from "./first-run-checks.js";
import { frameworkCommand } from "./framework-command.js";
import { initChecksLine, initCommand } from "./init-command.js";

// RC walk E1, P2 wording: the Checks line is the ready count of deploy checks, a note that they are needed only before
// you deploy (not to try the agent) while any is not ready, then where the details are. The not-ready names and the
// words "launch checks" are no longer printed. A passed framework check, the ready names and the other templates are
// not on it. Only a failed framework check's long text can pass 200 characters; the line then drops the parenthetical.
// These tests call the real builder and pin the exact text, so they do not mirror the implementation.

const LABELS = ["Model Credential", "Sandbox Posture", "Trace Path", "Proof Gates", "Release Packet"];
const MANIFEST = ".omega/framework/greeter/omega.framework.json";
const PASSED = { passed: true, errors: 0, warnings: 0 };
const FAILED = { passed: false, errors: 2, warnings: 0 };
const DETAILS = ". Details: omega first-run status";
const DEPLOY_NOTE = " (needed only before you deploy, not to try the agent)";

/** A recorded checklist with the labelled items ready and the rest to review. */
function proof(ready: readonly string[]): AgentBuilderFirstRunProof {
  const items = LABELS.map((label) => ({ id: label, kind: "check", label, status: ready.includes(label) ? "ready" : "needs_review", detail: "", next: "" }));
  return { items } as unknown as AgentBuilderFirstRunProof;
}

function line(ready: readonly string[], check = PASSED, manifest = MANIFEST): string {
  return initChecksLine(proof(ready), check, manifest);
}

describe("the Checks line: the deploy-check count, that it is needed only before a deploy, where the details are", () => {
  it("3 of 5 ready: the walk's line, byte for byte", () => {
    expect(line(["Model Credential", "Trace Path", "Proof Gates"])).toBe(
      "Checks: 3 of 5 deploy checks ready (needed only before you deploy, not to try the agent). Details: omega first-run status"
    );
  });

  it("4 of 5 and 2 of 5 ready carry the deploy note and name no not-ready check", () => {
    expect(line(["Model Credential", "Sandbox Posture", "Trace Path", "Proof Gates"])).toBe(`Checks: 4 of 5 deploy checks ready${DEPLOY_NOTE}${DETAILS}`);
    expect(line(["Trace Path", "Proof Gates"])).toBe(`Checks: 2 of 5 deploy checks ready${DEPLOY_NOTE}${DETAILS}`);
    expect(line([])).toBe(`Checks: 0 of 5 deploy checks ready${DEPLOY_NOTE}${DETAILS}`);
  });

  it("all ready: no deploy note", () => {
    expect(line(LABELS)).toBe("Checks: 5 of 5 deploy checks ready. Details: omega first-run status");
  });

  it("names neither a passed framework check, the not-ready or ready checks, the other templates, launch checks nor README.md", () => {
    for (const ready of [[], ["Trace Path"], ["Model Credential", "Trace Path", "Proof Gates"], LABELS]) {
      const text = line(ready);
      expect(text.startsWith("Checks: ")).toBe(true);
      expect(text).not.toContain("framework");
      expect(text).not.toContain("Other templates");
      expect(text).not.toContain("README.md");
      expect(text).not.toContain("launch checks");
      expect(text).not.toContain("not yet");
      for (const label of LABELS) expect(text).not.toContain(label.toLowerCase());
      expect(text.endsWith(". Details: omega first-run status")).toBe(true);
      expect(text.length).toBeLessThanOrEqual(200);
    }
  });

  it("a failed framework check keeps today's wording first, and keeps the deploy note when the line fits", () => {
    expect(line(["Model Credential", "Trace Path", "Proof Gates"], FAILED, "a.json")).toBe(
      `Checks: framework failed with 2 errors (see omega framework check a.json); 3 of 5 deploy checks ready${DEPLOY_NOTE}${DETAILS}`
    );
    // Exactly 200 characters still fits.
    const edge = line(["Model Credential", "Trace Path", "Proof Gates"], FAILED, "abcdefghijklm.json");
    expect(edge).toBe(`Checks: framework failed with 2 errors (see omega framework check abcdefghijklm.json); 3 of 5 deploy checks ready${DEPLOY_NOTE}${DETAILS}`);
    expect(edge.length).toBe(200);
  });

  it("a failed framework check that would pass 200 characters keeps its text whole and drops the deploy note", () => {
    const text = line(["Model Credential", "Trace Path", "Proof Gates"], FAILED);
    expect(text).toBe(`Checks: framework failed with 2 errors (see omega framework check ${MANIFEST}); 3 of 5 deploy checks ready${DETAILS}`);
    expect(text.length).toBeLessThanOrEqual(200);
    // omega.framework.json alone makes the full form 202 characters, so it is cut too.
    expect(line(["Model Credential", "Trace Path", "Proof Gates"], FAILED, "omega.framework.json")).toBe(
      `Checks: framework failed with 2 errors (see omega framework check omega.framework.json); 3 of 5 deploy checks ready${DETAILS}`
    );
  });

  it("a failed framework check with every deploy check ready has no deploy note to drop", () => {
    expect(line(LABELS, FAILED)).toBe(`Checks: framework failed with 2 errors (see omega framework check ${MANIFEST}); 5 of 5 deploy checks ready${DETAILS}`);
  });
});

describe("firstRunChecksPhrase without the not-yet names (unchanged; init no longer prints it)", () => {
  it("keeps only the count", () => {
    const items = LABELS.map((label, index) => ({ label, status: index < 3 ? ("ready" as const) : ("needs_review" as const) }));
    expect(firstRunChecksPhrase(items, { namesReady: false, namesNotYet: false })).toBe("3 of 5 launch checks ready");
  });
});

// Lens finding 4: the deploy-only note told a person with a model other than echo and no key that nothing was needed to
// try the agent, though it cannot answer without the key. While the model credential (kind "credential") is not ready
// the line says to set the key instead; while it is ready (echo, or the key set) the deploy-only note stays.
const KINDS = ["credential", "sandbox", "trace", "eval", "release"] as const;
const KEY_NOTE = " (set your model's API key to try the agent)";

/** The recorded checklist with each item's real kind: the first is the model credential. */
function kindedProof(ready: readonly string[]): AgentBuilderFirstRunProof {
  const items = LABELS.map((label, index) => ({ id: label, kind: KINDS[index], label, status: ready.includes(label) ? "ready" : "needs_review", detail: "", evidence: "", next: "" }));
  return { score: 0, items, commands: [] } as unknown as AgentBuilderFirstRunProof;
}

function kindedLine(ready: readonly string[], check = PASSED, manifest = MANIFEST): string {
  return initChecksLine(kindedProof(ready), check, manifest);
}

describe("the Checks line says the model's key is needed to try the agent while the credential check is not ready", () => {
  it("the model credential not ready (a model other than echo, with no key): the key note, never the deploy-only note", () => {
    const text = kindedLine(["Trace Path", "Proof Gates"]);
    expect(text).toBe(`Checks: 2 of 5 deploy checks ready${KEY_NOTE}${DETAILS}`);
    expect(text).not.toContain("not to try the agent");
    expect(text).not.toContain("hosted");
  });

  it("only the model credential not ready: the key note", () => {
    expect(kindedLine(["Sandbox Posture", "Trace Path", "Proof Gates", "Release Packet"])).toBe(`Checks: 4 of 5 deploy checks ready${KEY_NOTE}${DETAILS}`);
  });

  it("a blocked credential, not only one to review, gets the key note too", () => {
    const proof = kindedProof(["Trace Path", "Proof Gates"]);
    const items = proof.items.map((item) => (item.kind === "credential" ? { ...item, status: "blocked" as const } : item));
    expect(initChecksLine({ ...proof, items }, PASSED, MANIFEST)).toBe(`Checks: 2 of 5 deploy checks ready${KEY_NOTE}${DETAILS}`);
  });

  it("the model credential ready (echo, or the key set) and another check not ready: the deploy-only note", () => {
    expect(kindedLine(["Model Credential", "Trace Path", "Proof Gates"])).toBe(`Checks: 3 of 5 deploy checks ready${DEPLOY_NOTE}${DETAILS}`);
    expect(kindedLine(["Model Credential"])).toBe(`Checks: 1 of 5 deploy checks ready${DEPLOY_NOTE}${DETAILS}`);
  });

  it("every check ready: no note", () => {
    expect(kindedLine(LABELS)).toBe(`Checks: 5 of 5 deploy checks ready${DETAILS}`);
  });

  it("a failed framework check keeps the key note when the line fits", () => {
    expect(kindedLine(["Trace Path", "Proof Gates"], FAILED, "a.json")).toBe(
      `Checks: framework failed with 2 errors (see omega framework check a.json); 2 of 5 deploy checks ready${KEY_NOTE}${DETAILS}`
    );
  });
});

describe("omega init's Checks line follows the model credential (no provider is contacted)", () => {
  let directory: string;

  beforeEach(async () => {
    directory = realpathSync(await mkdtemp(path.join(tmpdir(), "omega-init-checks-key-")));
    vi.stubEnv("OMEGA_INIT_CORE_DEPENDENCY", undefined);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });

  async function checksLine(args: readonly string[]): Promise<string> {
    let stdout = "";
    let stderr = "";
    const code = await initCommand([...args, "--id", "greeter", "--name", "Greeter"], {
      stdout: { write: (chunk: string) => void (stdout += chunk) },
      stderr: { write: (chunk: string) => void (stderr += chunk) },
      sandboxNetworkHost: { platform: "darwin" as const, hasExecutable: () => true },
      pnpmVersion: () => "10.12.1"
    } as Parameters<typeof initCommand>[1]);
    expect(code, stderr).toBe(0);
    return stdout.trimEnd().split("\n").at(-1) ?? "";
  }

  it("openai:gpt-4o-mini with OPENAI_API_KEY unset: the key note, not the deploy-only note", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    const text = await checksLine([path.join(directory, "keyless"), "--model", "openai:gpt-4o-mini"]);
    expect(text).toMatch(/^Checks: \d of 5 deploy checks ready \(set your model's API key to try the agent\)\. Details: omega first-run status$/u);
    expect(text).not.toContain("not to try the agent");
  });

  it("the echo model (its credential ready): the deploy-only note", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    const text = await checksLine([path.join(directory, "echo")]);
    expect(text).toMatch(/^Checks: \d of 5 deploy checks ready \(needed only before you deploy, not to try the agent\)\. Details: omega first-run status$/u);
    expect(text).not.toContain("API key");
  });

  it("omega init in a subdirectory of $HOME passes framework check with 0 errors and matches omega framework check", async () => {
    const previousCwd = process.cwd();
    vi.stubEnv("HOME", directory);
    vi.stubEnv("OPENAI_API_KEY", "");
    process.chdir(directory);
    try {
      let stdout = "";
      let stderr = "";
      const code = await initCommand(["omega-demo", "--id", "demo", "--name", "Demo"], {
        stdout: { write: (chunk: string) => void (stdout += chunk) },
        stderr: { write: (chunk: string) => void (stderr += chunk) },
        sandboxNetworkHost: { platform: "darwin" as const, hasExecutable: () => true },
        pnpmVersion: () => "10.12.1"
      } as Parameters<typeof initCommand>[1]);
      expect(code, stderr).toBe(0);
      expect(stdout).not.toContain("framework failed");

      const manifest = path.join(directory, "omega-demo", ".omega", "framework", "demo", "omega.framework.json");
      let fwOut = "";
      let fwErr = "";
      const fwCode = await frameworkCommand(["check", manifest], {
        stdout: { write: (chunk: string) => void (fwOut += chunk) },
        stderr: { write: (chunk: string) => void (fwErr += chunk) }
      } as Parameters<typeof frameworkCommand>[1]);
      expect(fwCode, fwErr).toBe(0);
      expect(fwOut).toContain("0 error(s)");
    } finally {
      process.chdir(previousCwd);
    }
  });
});
