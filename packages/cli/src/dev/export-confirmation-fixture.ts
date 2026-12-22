import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, vi } from "vitest";
import { studioDevCommand } from "./dev-command.js";
import { writeStudioTokenFile } from "./token-file.js";

// Only synthetic fixture generations enter this helper. The caller has stopped/simulated the
// holder and confirms that no publisher uses this store on any machine or PID namespace.
// Exercise the actual command dispatcher, not a direct removal or a second lock protocol.
export async function confirmExportLockRecovery(
  file: string,
  expectedHolder: string,
): Promise<void> {
  const lock = `${file}.lock`;
  const entries = readdirSync(lock);
  expect(entries.length === 1, "R4G recovery fixture has exactly one owner generation").toBe(true);
  const entry = path.join(lock, entries[0]!);
  const raw = readFileSync(entry, "utf8");
  const owner = JSON.parse(raw) as { nonce: string };
  const generation = owner.nonce;
  const original = randomUUID();
  const next = randomUUID();
  writeFileSync(file, `${original}\n`, { flag: "wx", mode: 0o600 });
  let message: string | undefined;
  try {
    writeStudioTokenFile(file, next);
  } catch (error) {
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === "EEXIST")
      message = error.message;
  }
  const quoted = `'${regExpReplace(path.resolve(file), /'/g, "'\\''")}'`;
  const expected =
    `Studio token export sidecar ${JSON.stringify(lock)} is locked by a live or unverified owner. ` +
    `Holder: ${expectedHolder}; generation=${generation}. ` +
    "Automatic reclamation requires qualified machine identity and the same stable boot. Linux also requires the same PID namespace and an absent PID (ESRCH); live-looking or reused PIDs require explicit recovery. Darwin permits an absent PID or mismatched process start identity. " +
    "No lease, heartbeat or filesystem-locality inference is used. Retry after a verifiable publisher exits, or use another --token-file path. " +
    "For explicit recovery, confirm no omega dev publisher is running on any machine or PID namespace sharing this store, " +
    `then remove only this generation by running:\nomega dev --reclaim-export-lock ${generation} --token-file ${quoted}\n` +
    "This command only removes the confirmed sidecar generation and exits; rerun omega dev to publish.";
  expect(
    message === expected &&
      !message.includes(original) &&
      !message.includes(next) &&
      !message.includes(raw),
    "R4G automatic recovery refuses with exact value-free holder generation and command guidance",
  ).toBe(true);
  expect(
    readFileSync(entry, "utf8") === raw && readFileSync(file, "utf8") === `${original}\n`,
    "R4G refusal preserves both the held generation and existing export",
  ).toBe(true);
  const output: string[] = [];
  let recovered = false;
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    output.push(String(chunk));
    return true;
  });
  try {
    await studioDevCommand(["--reclaim-export-lock", generation, "--token-file", file]);
    recovered = true;
  } catch {
    /* Assert a fixed boolean, never a caught diagnostic or runtime fixture value. */
  } finally {
    stdout.mockRestore();
  }
  expect(
    recovered &&
      !existsSync(lock) &&
      readFileSync(file, "utf8") === `${original}\n` &&
      output.join("") ===
        "Confirmed Studio export lock generation removed. No export was changed and Studio was not started; rerun omega dev to publish.\n",
    "R4G the explicit command removes only the confirmed sidecar and leaves export bytes unchanged",
  ).toBe(true);
  let cleanup: (() => void) | undefined;
  try {
    cleanup = writeStudioTokenFile(file, next);
  } catch {
    /* Fixed-message assertion below. */
  }
  expect(
    cleanup !== undefined && readFileSync(file, "utf8") === `${next}\n` && !existsSync(lock),
    "R4G normal publication succeeds after confirmed recovery",
  ).toBe(true);
  cleanup?.();
  expect(
    !existsSync(file) && !existsSync(lock),
    "R4G recovered publication cleans up normally",
  ).toBe(true);
}

// Imported last (imports are hoisted).
import { regExpReplace } from "../own-fields.js";
