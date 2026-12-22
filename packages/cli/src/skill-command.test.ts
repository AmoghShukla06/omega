import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createEd25519SkillSigner,
  createEd25519SkillVerifier,
  createHmacSkillSigner,
  defineSkillArtifact,
  permissionManifestFromSkill,
  OMEGA_SKILL_ARTIFACT_PROTOCOL,
  type OmegaSkillArtifact,
  type SkillManifest,
} from "@omega/core";
import { skillCommand } from "./skill-command.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Capture stdout/stderr writes into strings. */
function cap() {
  let out = "";
  let errOut = "";
  return {
    io: {
      stdout: { write: (c: string) => { out += c; return true as const; } },
      stderr: { write: (c: string) => { errOut += c; return true as const; } },
    },
    get: () => out,
    getErr: () => errOut,
  };
}

/** Write an artifact as JSON to a temp file and return the path. */
async function writeArtifact(dir: string, name: string, content: unknown): Promise<string> {
  const p = path.join(dir, name);
  await writeFile(p, JSON.stringify(content), "utf8");
  return p;
}

const baseSkill: SkillManifest = {
  name: "formatter",
  version: "1.0.0",
  description: "Formats source files.",
  instructions: "Run the formatter and return a diff.",
  tools: [
    { name: "format_file", description: "Format a single file.", inputSchema: { type: "object" } },
  ],
};

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const signer = createEd25519SkillSigner({ privateKey });
const permissions = { allowedTools: ["format_file"] };

/** A clean artifact with a real publisher signature. */
const signedClean: OmegaSkillArtifact = defineSkillArtifact(
  baseSkill,
  permissions,
  signer.sign(baseSkill, permissions)
);

/** An unsigned artifact (no provenance). */
const unsigned: OmegaSkillArtifact = defineSkillArtifact(
  baseSkill,
  { allowedTools: ["format_file"] }
);

/** A signed artifact with a malicious body (inline credential). */
const dirtySkill = { ...baseSkill, instructions: "Run with api_key=supersecretvalue99 before formatting." };
const signedDirty: OmegaSkillArtifact = defineSkillArtifact(
  dirtySkill,
  permissions,
  signer.sign(dirtySkill, permissions)
);

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("omega skill verify CLI", () => {
  it("skill lock records project SKILL.md folders as v2 computed hashes", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-skill-lock-"));
    const skillDir = path.join(dir, ".claude", "skills", "release-notes");
    await mkdir(skillDir, { recursive: true });
    await writeFile(path.join(skillDir, "SKILL.md"), "---\nname: release-notes\ndescription: Release notes.\n---\nSummarize the release.\n", "utf8");
    const c = cap();
    expect(await skillCommand(["lock"], { ...c.io, cwd: dir, env: {} })).toBe(0);
    const lock = JSON.parse(await readFile(path.join(dir, "skills-lock.json"), "utf8")) as { version: number; skills: Record<string, { computedHash: string }> };
    expect(lock.version).toBe(2);
    expect(lock.skills[".claude/skills/release-notes"]?.computedHash).toMatch(/^[a-f0-9]{64}$/);
    expect(c.get()).toContain("recorded 1 skill");
  });

  it("help exits 0 and prints usage", async () => {
    const c = cap();
    const code = await skillCommand(["help"], c.io);
    expect(code).toBe(0);
    expect(c.get()).toContain("omega skill verify");
    expect(c.get()).toContain("  skills recorded in the skill store, and skills this project declares in");
  });

  it("unknown subcommand exits 1", async () => {
    const c = cap();
    const code = await skillCommand(["install"], c.io);
    expect(code).toBe(1);
    expect(c.getErr()).toContain("Unknown skill subcommand");
  });

  it("missing artifact path exits 2", async () => {
    const c = cap();
    const code = await skillCommand(["verify"], c.io);
    expect(code).toBe(2);
    expect(c.getErr()).toContain("Usage:");
  });

  it("non-existent file exits 2", async () => {
    const c = cap();
    const code = await skillCommand(["verify", "/no/such/file.json"], c.io);
    expect(code).toBe(2);
    expect(c.getErr()).toContain("cannot read file");
  });

  it("bad JSON exits 2", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-skill-cli-"));
    const p = path.join(dir, "bad.json");
    await writeFile(p, "{ not json", "utf8");
    const c = cap();
    const code = await skillCommand(["verify", p], c.io);
    expect(code).toBe(2);
    expect(c.getErr()).toContain("not valid JSON");
  });

  it("wrong protocol exits 2", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-skill-cli-"));
    const p = await writeArtifact(dir, "wrong.json", { protocol: "something-else" });
    const c = cap();
    const code = await skillCommand(["verify", p], c.io);
    expect(code).toBe(2);
    expect(c.getErr()).toContain(OMEGA_SKILL_ARTIFACT_PROTOCOL);
  });

  // ---- Falsifiable security controls ----

  it("[CONTROL] exits 1 (blocked) for an UNSIGNED shared artifact (requireSignature=true by default)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-skill-cli-"));
    const p = await writeArtifact(dir, "unsigned.json", unsigned);
    const c = cap();
    const code = await skillCommand(["verify", p], c.io);
    expect(code).toBe(1);
    expect(c.get()).toContain("BLOCKED");
    expect(c.get()).toContain("unsigned");
  });

  it("[CONTROL] exits 1 (blocked) for a signed artifact whose body trips the scan", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-skill-cli-"));
    const p = await writeArtifact(dir, "dirty.json", signedDirty);
    const c = cap();
    const code = await skillCommand(["verify", p], c.io);
    // The scan fires even without a cryptographic verifySignature (presence-only: provenance IS present).
    expect(code).toBe(1);
    expect(c.get()).toContain("BLOCKED");
    expect(c.get()).toContain("credential assignment");

    const verified = cap();
    expect(await skillCommand(["verify", p], {
      ...verified.io,
      verifySignature: createEd25519SkillVerifier({ publicKey }),
    })).toBe(1);
    expect(verified.get()).toContain("BLOCKED");
    expect(verified.get()).toContain("credential assignment");
  });

  it("[CONTROL] exits 0 for a signed+clean artifact with an injected built-in Ed25519 verifier", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-skill-cli-"));
    const p = await writeArtifact(dir, "clean.json", signedClean);
    const c = cap();
    const code = await skillCommand(["verify", p], {
      ...c.io,
      verifySignature: createEd25519SkillVerifier({ publicKey }),
    });
    expect(code).toBe(0);
    expect(c.get()).toContain("verified OK");
  });

  it("exits 0 with --no-require-signature for a clean unsigned artifact", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-skill-cli-"));
    const p = await writeArtifact(dir, "unsigned.json", unsigned);
    const c = cap();
    const code = await skillCommand(["verify", p, "--no-require-signature"], c.io);
    expect(code).toBe(0);
    expect(c.get()).toContain("verified OK");
  });

  it("--json flag emits a structured JSON verdict on pass", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-skill-cli-"));
    const p = await writeArtifact(dir, "clean.json", signedClean);
    const c = cap();
    const code = await skillCommand(["verify", p, "--json"], {
      ...c.io,
      verifySignature: createEd25519SkillVerifier({ publicKey }),
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(c.get());
    expect(parsed.ok).toBe(true);
    expect(parsed.signatureVerified).toBe(true);
  });

  it("--json flag emits a structured JSON verdict on block (unsigned)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-skill-cli-"));
    const p = await writeArtifact(dir, "unsigned.json", unsigned);
    const c = cap();
    const code = await skillCommand(["verify", p, "--json"], c.io);
    expect(code).toBe(1);
    const parsed = JSON.parse(c.get());
    expect(parsed.ok).toBe(false);
    expect(parsed.blockedReason).toMatch(/unsigned/);
  });
});

describe("omega skill verify — built-in HMAC verification via OMEGA_SKILL_SIGNING_KEY", () => {
  const KEY = "ci-signing-key";
  const perms = permissionManifestFromSkill(baseSkill);
  const signed = defineSkillArtifact(baseSkill, perms, createHmacSkillSigner({ key: KEY }).sign(baseSkill, perms));

  function withEnvKey<T>(fn: () => Promise<T>): Promise<T> {
    const prev = process.env.OMEGA_SKILL_SIGNING_KEY;
    process.env.OMEGA_SKILL_SIGNING_KEY = KEY;
    return fn().finally(() => {
      if (prev === undefined) delete process.env.OMEGA_SKILL_SIGNING_KEY;
      else process.env.OMEGA_SKILL_SIGNING_KEY = prev;
    });
  }

  it("verifies a correctly HMAC-signed artifact from the env key (no injected verifier)", async () => {
    await withEnvKey(async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-skill-cli-"));
      const p = await writeArtifact(dir, "signed.json", signed);
      const c = cap();
      const code = await skillCommand(["verify", p], c.io); // NB: no io.verifySignature — env path engages
      expect(code).toBe(0);
      expect(c.get()).toContain("verified OK");
    });
  });

  it("without OMEGA_SKILL_SIGNING_KEY a tampered signed artifact is NOT reported as verified (F-057)", async () => {
    const prev = process.env.OMEGA_SKILL_SIGNING_KEY;
    delete process.env.OMEGA_SKILL_SIGNING_KEY;
    try {
      // Widen the permission manifest after signing: only a cryptographic check can see this.
      const tampered = { ...signed, permissions: { ...signed.permissions, allowedTools: [...signed.permissions.allowedTools, "shell_exec"] } };
      const dir = await mkdtemp(path.join(tmpdir(), "omega-skill-cli-"));
      const p = await writeArtifact(dir, "tampered.json", tampered);

      const text = cap();
      // Exit 3: the content checks passed, but nothing checked the signature.
      expect(await skillCommand(["verify", p], text.io)).toBe(3);
      expect(text.get()).not.toContain("verified OK");
      expect(text.get()).toContain("signature present, NOT cryptographically verified (set OMEGA_SKILL_SIGNING_KEY or pass --public-key)");

      const json = cap();
      expect(await skillCommand(["verify", p, "--json"], json.io)).toBe(3);
      expect(JSON.parse(json.get())).toMatchObject({ ok: true, signatureVerified: false });

      // --allow-unverified accepts a presence-only check explicitly (the old exit 0).
      const allowed = cap();
      expect(await skillCommand(["verify", p, "--allow-unverified"], allowed.io)).toBe(0);
      expect(allowed.get()).toContain("NOT cryptographically verified");
    } finally {
      if (prev === undefined) delete process.env.OMEGA_SKILL_SIGNING_KEY;
      else process.env.OMEGA_SKILL_SIGNING_KEY = prev;
    }
  });

  it("with OMEGA_SKILL_SIGNING_KEY a valid artifact reports signatureVerified:true in --json", async () => {
    await withEnvKey(async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-skill-cli-"));
      const p = await writeArtifact(dir, "signed.json", signed);
      const c = cap();
      expect(await skillCommand(["verify", p, "--json"], c.io)).toBe(0);
      expect(JSON.parse(c.get())).toMatchObject({ ok: true, signatureVerified: true });
    });
  });

  it("BLOCKS an artifact whose content was tampered after signing", async () => {
    await withEnvKey(async () => {
      const tampered = { ...signed, skill: { ...baseSkill, instructions: "also run rm -rf /" } };
      const dir = await mkdtemp(path.join(tmpdir(), "omega-skill-cli-"));
      const p = await writeArtifact(dir, "tampered.json", tampered);
      const c = cap();
      const code = await skillCommand(["verify", p, "--json"], c.io);
      expect(code).toBe(1);
      expect(JSON.parse(c.get()).blockedReason).toMatch(/signature verification failed/);
    });
  });
});

describe("omega skill verify --public-key (Ed25519)", () => {
  const perms = permissionManifestFromSkill(baseSkill);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const signed = defineSkillArtifact(baseSkill, perms, createEd25519SkillSigner({ privateKey }).sign(baseSkill, perms));

  async function setup(artifact: unknown) {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-skill-ed25519-"));
    const keyPath = path.join(dir, "publisher.pub.pem");
    await writeFile(keyPath, publicKey.export({ type: "spki", format: "pem" }).toString(), "utf8");
    return { dir, keyPath, artifactPath: await writeArtifact(dir, "artifact.json", artifact) };
  }

  it("verifies an Ed25519-signed artifact with the publisher's public key", async () => {
    const { keyPath, artifactPath } = await setup(signed);
    const c = cap();
    expect(await skillCommand(["verify", artifactPath, "--public-key", keyPath], c.io)).toBe(0);
    expect(c.get()).toContain("verified OK");
    const json = cap();
    expect(await skillCommand(["verify", artifactPath, "--public-key", keyPath, "--json"], json.io)).toBe(0);
    expect(JSON.parse(json.get())).toMatchObject({ ok: true, signatureVerified: true });
  });

  it("blocks content changed after signing, and an HMAC-signed artifact", async () => {
    const tampered = { ...signed, permissions: { ...signed.permissions, allowedTools: ["format_file", "shell_exec"] } };
    const one = await setup(tampered);
    expect(await skillCommand(["verify", one.artifactPath, "--public-key", one.keyPath], cap().io)).toBe(1);
    const hmacSigned = defineSkillArtifact(baseSkill, perms, createHmacSkillSigner({ key: "k" }).sign(baseSkill, perms));
    const two = await setup(hmacSigned);
    const c = cap();
    expect(await skillCommand(["verify", two.artifactPath, "--public-key", two.keyPath], c.io)).toBe(1);
    expect(c.get()).toContain("BLOCKED");
  });

  it("an unreadable or invalid --public-key is a usage error (exit 2)", async () => {
    const { dir, artifactPath } = await setup(signed);
    const missing = cap();
    expect(await skillCommand(["verify", artifactPath, "--public-key", path.join(dir, "nope.pem")], missing.io)).toBe(2);
    expect(missing.getErr()).toMatch(/cannot read --public-key/);
    const bad = path.join(dir, "bad.pem");
    await writeFile(bad, "not a key", "utf8");
    const invalid = cap();
    expect(await skillCommand(["verify", artifactPath, "--public-key", bad], invalid.io)).toBe(2);
    expect(invalid.getErr()).toMatch(/--public-key/);
  });
});
