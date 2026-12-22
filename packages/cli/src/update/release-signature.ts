/**
 * The release key a user pins with `OMEGA_RELEASE_PUBLIC_KEY`, and the detached Ed25519 signature `omega update`
 * then requires on the release manifest (`latest.json.sig`, `SHA256SUMS.txt.sig`).
 *
 * The rules are the installer's too (scripts/install-remote.sh `pinned_public_key` and `verify_pinned_signature`), so one
 * key setting and one signature work for both:
 *   - the setting counts as soon as it is set, so a blank value is an error, never "no check";
 *   - the key is a public key in PEM form, the same with its line ends written as `\n` (how a .env file holds one), or
 *     the path of a file that holds one;
 *   - the signature covers the published file's exact bytes, its last newline included;
 *   - the `.sig` file is the 64 signature bytes, or those in base64 (what scripts/release/cli-archive-provenance.mjs writes).
 *
 * No message here repeats the setting's value: a private key pasted by mistake must not reach a terminal or a log.
 */
import { createPublicKey, verify, type KeyObject } from "node:crypto";
import { readFileSync, statSync } from "node:fs";

const WANTED =
  "it must be an Ed25519 public key in PEM form (-----BEGIN PUBLIC KEY-----), or the path of a file that holds one";
/** Far more than any PEM file holds; a larger file is not one. */
const MAX_KEY_FILE_BYTES = 64 * 1024;

export type PinnedReleaseKey =
  | { readonly kind: "unset" }
  | { readonly kind: "key"; readonly key: KeyObject }
  | { readonly kind: "unusable"; readonly reason: string };

/** The key `OMEGA_RELEASE_PUBLIC_KEY` pins, or why the value cannot be used. */
export function pinnedReleaseKey(env: NodeJS.ProcessEnv): PinnedReleaseKey {
  const value = env["OMEGA_RELEASE_PUBLIC_KEY"]?.trim();
  if (value === undefined) {
    return { kind: "unset" };
  }
  if (value.length === 0) {
    // What a failed `$(cat key.pem)` leaves behind: the user asked for the check, so it must not be skipped.
    return unusable(
      `is set but blank, so no signature can be checked; unset it to update without that check. Otherwise ${WANTED}`,
    );
  }
  const text = value.includes("-----BEGIN") ? value : readKeyFile(value);
  if (text === undefined) {
    return unusable(`is not a key, and there is no readable file at that path; ${WANTED}`);
  }
  const pem = /-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/.exec(
    text.split("\\n").join("\n"),
  )?.[0];
  if (pem === undefined) {
    return unusable(
      `holds ${text.includes("PRIVATE KEY-----") ? "a private key" : "no PEM public key"}; ${WANTED}`,
    );
  }
  let key: KeyObject;
  try {
    key = createPublicKey(pem);
  } catch {
    return unusable(`holds a damaged key; ${WANTED}`);
  }
  return key.asymmetricKeyType === "ed25519"
    ? { kind: "key", key }
    : unusable(`holds a key of another type (${key.asymmetricKeyType ?? "unknown"}); ${WANTED}`);
}

/** Whether `signature` (the bytes of a `.sig` file) is the key's signature of `signed`. A malformed one is not. */
export function verifyReleaseSignature(
  signed: Uint8Array,
  signature: Uint8Array,
  key: KeyObject,
): boolean {
  const bytes = signature.length === 64 ? signature : decodeBase64Signature(signature);
  return bytes !== undefined && verify(null, signed, key, bytes);
}

function decodeBase64Signature(file: Uint8Array): Uint8Array | undefined {
  const text = Buffer.from(file).toString("latin1").replace(/\s+/g, "");
  return /^[A-Za-z0-9+/]{86}==$/.test(text) ? Buffer.from(text, "base64") : undefined;
}

function readKeyFile(file: string): string | undefined {
  try {
    const stat = statSync(file);
    return stat.isFile() && stat.size <= MAX_KEY_FILE_BYTES
      ? readFileSync(file, "utf8")
      : undefined;
  } catch {
    return undefined;
  }
}

function unusable(problem: string): PinnedReleaseKey {
  return { kind: "unusable", reason: `OMEGA_RELEASE_PUBLIC_KEY ${problem}` };
}
