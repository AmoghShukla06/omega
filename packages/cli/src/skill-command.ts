import { readFile } from "node:fs/promises";
import { collectSkillInventory, renderSkillInventory } from "./skill-inventory.js";
import { writeSkillLock } from "./chat/skill-files.js";
import {
  createEd25519SkillVerifier,
  createSecretPatternSkillScan,
  hmacSkillVerifierFromEnv,
  verifyOmegaSkillArtifact,
  OMEGA_SKILL_ARTIFACT_PROTOCOL,
  type OmegaSkillArtifact,
  type OmegaSkillVerificationOptions,
} from "@omega/core";

/**
 * `omega skill verify <artifact.json>` — fail-closed CLI gate for an `OmegaSkillArtifact`.
 *
 * Loads the JSON file, runs `verifyOmegaSkillArtifact` with the concrete secret-pattern scanner,
 * prints the verdict, and exits non-zero when blocked. Flags:
 *   --public-key <pem-file>  Verify an Ed25519 signature with the publisher's public key.
 *   --no-require-signature   Allow unsigned artifacts (local-dev opt-in; default requires a signature).
 *   --allow-unverified       Accept a signature that no key checked (exit 0 instead of 3).
 *   --json                   Print structured JSON verdict instead of text, with `signatureVerified`.
 *
 * Without --public-key, OMEGA_SKILL_SIGNING_KEY (HMAC) or an injected verifier, the signature is
 * only presence-checked, so content changed after signing still passes the checks: the verdict then
 * says "signature present, NOT cryptographically verified", --json carries `signatureVerified:
 * false`, and the command exits 3 so a pipeline cannot read it as a verified pass.
 *
 * Exit codes:
 *   0 — artifact passed all checks, and its signature was cryptographically verified (or it is
 *       unsigned under --no-require-signature, or unverified under --allow-unverified)
 *   1 — blocked (unsigned / bad signature / bad scan / missing manifest / unknown sub-command)
 *   2 — usage error (missing path, unreadable file, bad JSON, wrong protocol, bad --public-key)
 *   3 — passed the checks, but the signature is only present: no key verified it
 */

export interface SkillCommandIo {
  readonly stdout?: Pick<NodeJS.WriteStream, "write">;
  readonly stderr?: Pick<NodeJS.WriteStream, "write">;
  /** Workspace and environment seams for the lock command. */
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Optional injected signature verifier (for testing). When absent the presence-only check applies. */
  readonly verifySignature?: OmegaSkillVerificationOptions["verifySignature"];
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

const HELP = [
  "omega skill <list|lock|verify>",
  "",
  "omega skill list [--capability-pack-store <path>] [--learning-skill-store <path>] [--json]",
  "",
  "  Lists every skill this install can see: skills carried by installed capability packs,",
  "  skills recorded in the skill store, and skills this project declares in",
  "  omega.capabilities.json. Sources that are absent are named as absent, never hidden.",
  "",
  "omega skill lock [--json]",
  "",
  "  Records the current project SKILL.md folders in skills-lock.json (version 2).",
  "  Later loads compare every locked folder with its computedHash and withhold drift.",
  "",
  "omega skill verify <artifact.json> [--public-key <publisher.pem>] [--no-require-signature] [--allow-unverified] [--json]",
  "",
  "  Loads an OmegaSkillArtifact JSON file, runs the secret-pattern install scan,",
  "  and checks the permission manifest. Exits 0 on a verified pass, 1 when blocked,",
  "  2 on a usage error, 3 when the checks pass but no key verified the signature.",
  "",
  "  --public-key <file>      Verify an Ed25519 signature with the publisher's public key (PEM).",
  "  --no-require-signature   Accept unsigned artifacts (local-dev opt-in only).",
  "  --allow-unverified       Accept a signature that no key checked: exit 0 instead of 3.",
  "  --json                   Print a JSON verdict { ok, blockedReason?, signatureVerified } instead of text.",
  "",
  "  Pass --public-key for an Ed25519-signed artifact, or set OMEGA_SKILL_SIGNING_KEY for the built-in",
  "  HMAC: a tampered artifact or one signed with another key is then BLOCKED. Without either the",
  "  signature is only presence-checked: a passing signed artifact is reported as 'signature present,",
  "  NOT cryptographically verified' (signatureVerified: false) and exits 3, never 'verified OK'.",
  "",
  "Example:",
  "  omega skill verify my-skill.artifact.json",
].join("\n");

/** `omega skill list` — the honest inventory over every source a skill can come from. */
async function skillList(args: readonly string[], out: Pick<NodeJS.WriteStream, "write">): Promise<number> {
  const valueAfter = (flag: string): string | undefined => {
    const index = args.indexOf(flag);
    return index >= 0 && index + 1 < args.length ? args[index + 1] : undefined;
  };
  const inventory = await collectSkillInventory({
    ...(valueAfter("--capability-pack-store") !== undefined
      ? { capabilityPackStore: valueAfter("--capability-pack-store")! }
      : {}),
    ...(valueAfter("--learning-skill-store") !== undefined
      ? { learningSkillStore: valueAfter("--learning-skill-store")! }
      : {}),
    ...(valueAfter("--capabilities") !== undefined ? { projectCapabilities: valueAfter("--capabilities")! } : {})
  });
  if (hasFlag(args, "--json")) {
    out.write(`${JSON.stringify({ count: inventory.skills.length, ...inventory }, null, 2)}\n`);
    return 0;
  }
  out.write(`${renderSkillInventory(inventory)}\n`);
  return 0;
}

async function skillLock(args: readonly string[], io: SkillCommandIo, out: Pick<NodeJS.WriteStream, "write">, err: Pick<NodeJS.WriteStream, "write">): Promise<number> {
  try {
    const result = await writeSkillLock({ workspaceRoot: io.cwd ?? process.cwd() });
    if (hasFlag(args, "--json")) {
      out.write(`${JSON.stringify({ version: 2, file: result.file, skills: result.skills, skipped: result.skipped }, null, 2)}\n`);
    } else {
      out.write(`✓ recorded ${result.skills} skill${result.skills === 1 ? "" : "s"} in ${result.file}\n`);
      for (const skip of result.skipped) out.write(`  not recorded ${skip.name || "(unnamed)"}: ${skip.reason}\n`);
    }
    return 0;
  } catch (error) {
    err.write(`skill lock: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

export async function skillCommand(
  args: readonly string[],
  io: SkillCommandIo = {}
): Promise<number> {
  const out = io.stdout ?? process.stdout;
  const err = io.stderr ?? process.stderr;

  const sub = args[0] ?? "help";

  if (sub === "help" || sub === "--help" || sub === "-h") {
    out.write(HELP + "\n");
    return 0;
  }

  if (sub === "list" || sub === "ls") {
    return await skillList(args.slice(1), out);
  }

  if (sub === "lock") {
    return await skillLock(args.slice(1), io, out, err);
  }

  if (sub !== "verify") {
    const target = sub.toLowerCase();
    const candidates = ["list", "lock", "verify", "help"] as const;
    let best: string | undefined;
    let bestDist = 3;
    for (const candidate of candidates) {
      if (Math.abs(candidate.length - target.length) > 2) continue;
      let prev = Array.from({ length: candidate.length + 1 }, (_, i) => i);
      for (let i = 1; i <= target.length; i += 1) {
        const curr = [i];
        for (let j = 1; j <= candidate.length; j += 1) {
          curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + (target[i - 1] === candidate[j - 1] ? 0 : 1));
        }
        prev = curr;
      }
      const dist = prev[candidate.length]!;
      if (dist > 0 && dist < bestDist) {
        bestDist = dist;
        best = candidate;
      }
    }
    const hint = best !== undefined ? ` Did you mean "${best}"?` : "";
    err.write(`Unknown skill subcommand: ${maskEchoedSpan(sub)}.${hint} Try: omega skill list · omega skill lock · omega skill verify <artifact.json>\n`);
    return 1;
  }

  // Collect the positional artifact path (first non-flag arg after "verify", skipping flag values).
  const verifyArgs = args.slice(1);
  const publicKeyIndex = verifyArgs.indexOf("--public-key");
  const publicKeyPath = publicKeyIndex >= 0 ? verifyArgs[publicKeyIndex + 1] : undefined;
  const artifactPath = verifyArgs.find((a, index) => !a.startsWith("-") && !(publicKeyIndex >= 0 && index === publicKeyIndex + 1));
  if (!artifactPath || (publicKeyIndex >= 0 && (publicKeyPath === undefined || publicKeyPath.startsWith("-")))) {
    err.write("Usage: omega skill verify <artifact.json> [--public-key <publisher.pem>] [--no-require-signature] [--allow-unverified] [--json]\n");
    return 2;
  }

  const requireSignature = !hasFlag(verifyArgs, "--no-require-signature");
  const allowUnverified = hasFlag(verifyArgs, "--allow-unverified");
  const json = hasFlag(verifyArgs, "--json");

  // --public-key: the publisher's Ed25519 public key. Reading or parsing it is a usage error, never a pass.
  let publicKeyVerifier: OmegaSkillVerificationOptions["verifySignature"];
  if (publicKeyPath !== undefined) {
    let pem: string;
    try {
      pem = await readFile(publicKeyPath, "utf8");
    } catch (e) {
      err.write(`skill verify: cannot read --public-key '${maskEchoedSpan(publicKeyPath)}': ${maskCaughtErrorText(e, e instanceof Error ? e.message : String(e))}\n`);
      return 2;
    }
    try {
      publicKeyVerifier = createEd25519SkillVerifier({ publicKey: pem });
    } catch (e) {
      err.write(`skill verify: --public-key '${maskEchoedSpan(publicKeyPath)}' is not an Ed25519 public key: ${maskCaughtErrorText(e, e instanceof Error ? e.message : String(e))}\n`);
      return 2;
    }
  }

  // --- Load and parse ---
  let raw: string;
  try {
    raw = await readFile(artifactPath, "utf8");
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    err.write(`skill verify: cannot read file '${maskEchoedSpan(artifactPath)}': ${maskCaughtErrorText(e, msg)}\n`);
    return 2;
  }

  let artifact: unknown;
  try {
    artifact = JSON.parse(raw);
  } catch (e) {
    err.write(`skill verify: '${maskEchoedSpan(artifactPath)}' is not valid JSON\n`);
    return 2;
  }

  // Basic protocol guard — a wrong-protocol file is a usage error, not a security block.
  if (
    typeof artifact !== "object" ||
    artifact === null ||
    (artifact as Record<string, unknown>)["protocol"] !== OMEGA_SKILL_ARTIFACT_PROTOCOL
  ) {
    err.write(
      `skill verify: '${maskEchoedSpan(artifactPath)}' does not look like an OmegaSkillArtifact ` +
        `(expected protocol: "${OMEGA_SKILL_ARTIFACT_PROTOCOL}")\n`
    );
    return 2;
  }

  const typedArtifact = artifact as OmegaSkillArtifact;

  // --- Verify ---
  // A real cryptographic check is used when one is injected (tests) or when OMEGA_SKILL_SIGNING_KEY is
  // set (the built-in HMAC verifier — recomputes the content fingerprint + HMAC-checks the signature,
  // so a tampered or wrong-key artifact is rejected). Absent both, the presence-only path applies.
  const verifySignature = io.verifySignature ?? publicKeyVerifier ?? hmacSkillVerifierFromEnv();
  const options: OmegaSkillVerificationOptions = {
    // The CLI's no-key verdict is presence-only, not cryptographic admission for shared installs.
    requireSignature: verifySignature === undefined ? false : requireSignature,
    scan: createSecretPatternSkillScan(),
    ...(verifySignature !== undefined ? { verifySignature } : {}),
  };

  const signed = typedArtifact.provenance !== undefined;
  // Preserve RC1's order: invalid manifest first, then missing signature, then the install scan.
  const result = verifySignature === undefined && requireSignature && !signed &&
    Array.isArray(typedArtifact.permissions?.allowedTools)
    ? { ok: false, blockedReason: "unsigned skill artifact (a signature is required for shared installs)" }
    : verifyOmegaSkillArtifact(typedArtifact, options);
  // True only when a key (or injected verifier) cryptographically checked a present signature and the
  // artifact passed. Without one the signature is merely present, and the verdict must not say otherwise.
  const signatureVerified = result.ok && signed && verifySignature !== undefined;

  if (json) {
    out.write(JSON.stringify({ ...result, signatureVerified }) + "\n");
  } else if (result.ok && signed && verifySignature === undefined) {
    out.write(
      `skill artifact '${typedArtifact.skill?.name ?? artifactPath}' passed checks; ` +
        "signature present, NOT cryptographically verified (set OMEGA_SKILL_SIGNING_KEY or pass --public-key)\n"
    );
  } else if (result.ok) {
    out.write(
      `skill artifact '${typedArtifact.skill?.name ?? artifactPath}' verified OK\n`
    );
  } else {
    out.write(
      `skill artifact '${typedArtifact.skill?.name ?? artifactPath}' BLOCKED: ${result.blockedReason}\n`
    );
  }

  if (!result.ok) {
    return 1;
  }
  // A pass that no key checked is not a verified pass: exit 3 unless the caller accepted that.
  return signed && verifySignature === undefined && !allowUnverified ? 3 : 0;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedSpan } from "./environment-variable-name.js";
