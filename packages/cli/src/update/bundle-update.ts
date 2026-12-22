/**
 * Real self-update for BUNDLE installs (U2, self-hosted-URL model). A bundle install can't `git pull`, so
 * it pulls a sha256-pinned tarball from the owner's release server instead. This module owns:
 *   - the DECISION (pure, unit-tested): compare the running version to the server's latest.json and gate
 *     on the Node floor →  up-to-date | node-too-old | update-available,
 *   - the download + sha256 VERIFY (the digest is the ONLY trust anchor — a mismatch aborts, never swaps),
 *   - the atomic SWAP, delegated to the POSIX helper `scripts/apply-bundle-swap.sh` whose transaction shape
 *     mirrors install.sh (extract → rename-old-aside → rename-new-in → the `omega` symlink is unchanged
 *     because the install dir keeps its path). Only install.sh's install is swapped: without its receipt
 *     (./install-owner.ts) `--yes` is refused before any request. The replaced install is kept at
 *     `previousInstallDir` (./bundle-rollback.ts) for `omega update rollback`.
 *
 * Every side effect — HTTP, hashing, temp-file writes, the swap — is an INJECTABLE seam, so the decision
 * logic is tested with no network and no real install to clobber. Nothing here writes to the credential
 * store or prints secrets; the release server is unauthenticated (public builds), sha256 is the integrity gate.
 */
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { isIPv4 } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { execOwnShellScript, firstOwnFile, omegaCheckoutRoot } from "@omega/studio";
import {
  isNewerVersion,
  parseLatestManifest,
  resolveReleaseSource,
  type LatestManifest
} from "./release-source.js";
import { installOwnerVerdict, type InstallOwnerVerdict } from "./install-owner.js";
import { previousInstallDir, readInstallIdentity } from "./bundle-rollback.js";

// ── pure decisions ──────────────────────────────────────────────────────────────────────

/** What a version+node comparison against the server's manifest concludes. */
export type BundleUpdatePlan =
  | { readonly kind: "up-to-date"; readonly currentVersion: string; readonly remoteVersion: string }
  | { readonly kind: "node-too-old"; readonly remoteVersion: string; readonly requiredNode: number; readonly haveNode: number }
  | { readonly kind: "update-available"; readonly manifest: LatestManifest };

/**
 * Decide what to do with a fetched manifest. Pure. Order matters: we only enforce the Node floor once we
 * know an update is actually on offer (an up-to-date user on old Node needs no warning). Fail-closed —
 * `isNewerVersion` already returns false on unparseable input, so junk versions read as "up-to-date".
 */
export function planBundleUpdate(input: {
  readonly currentVersion: string;
  readonly manifest: LatestManifest;
  readonly nodeMajor: number;
}): BundleUpdatePlan {
  const { currentVersion, manifest, nodeMajor } = input;
  if (!isNewerVersion(currentVersion, manifest.version)) {
    return { kind: "up-to-date", currentVersion, remoteVersion: manifest.version };
  }
  if (manifest.minNode !== undefined && nodeMajor < manifest.minNode) {
    return { kind: "node-too-old", remoteVersion: manifest.version, requiredNode: manifest.minNode, haveNode: nodeMajor };
  }
  return { kind: "update-available", manifest };
}

/** The verdict of hashing a downloaded tarball against the manifest's expected digest. */
export type ShaVerdict =
  | { readonly kind: "verified"; readonly sha256: string }
  | { readonly kind: "sha-mismatch"; readonly expected: string; readonly actual: string };

/**
 * Compare a computed digest to the expected one, case-insensitively. Pure — this is the gate that decides
 * whether a downloaded artifact is allowed anywhere near the install directory.
 */
export function verifyTarballSha(expected: string, actualHex: string): ShaVerdict {
  const exp = expected.trim().toLowerCase();
  const act = actualHex.trim().toLowerCase();
  return exp === act ? { kind: "verified", sha256: act } : { kind: "sha-mismatch", expected: exp, actual: act };
}

// ── injectable seams ──────────────────────────────────────────────────────────────────────

/** Every side effect the executor performs, injectable so the flow is testable without a network or disk. */
export interface BundleUpdateSeams {
  /** HTTP fetch (defaults to global fetch). */
  readonly fetchImpl?: typeof fetch;
  /** Hash raw tarball bytes → lowercase hex (defaults to node:crypto sha256). */
  readonly computeSha256?: (bytes: Uint8Array) => string;
  /** Persist verified bytes to a temp file and return its path (defaults to os tmpdir). */
  readonly writeTempTarball?: (bytes: Uint8Array, version: string) => Promise<string>;
  /**
   * Perform the atomic install swap from a verified tarball (defaults to apply-bundle-swap.sh, which keeps the
   * replaced install at `previousInstallDir`), which must hold `version` of the bundle install.sh installs.
   */
  readonly applySwap?: (args: { readonly tarballPath: string; readonly installDir: string; readonly version: string }) => Promise<SwapReport | void>;
  /** Whether install.sh owns the install dir, the only kind `--yes` replaces (defaults to its receipt check). */
  readonly checkInstallOwner?: (installDir: string) => InstallOwnerVerdict;
  /** Running Node major (defaults to process.versions.node). */
  readonly nodeMajor?: number;
}

/**
 * The outcome of a remote check — used both by `--check` and the startup-notice refresh. An error's `reason` is the
 * whole sentence to print: it says which it was (no answer, an HTTP error, a file that is no manifest, a signature
 * that does not match, a setting) and names the URL, so the caller adds no guess of its own.
 */
export type BundleCheckResult =
  | { readonly kind: "checked"; readonly remoteVersion: string; readonly plan: BundleUpdatePlan; readonly manifestUrl: string; readonly baseUrl: string }
  | { readonly kind: "error"; readonly reason: string; readonly manifestUrl: string; readonly baseUrl: string };

const DEFAULT_FETCH_TIMEOUT_MS = 15_000;

function isAllowedResponseUrl(urlString: string | undefined): boolean {
  if (!urlString) return true;
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol === "http:") {
      return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]";
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Fetch + parse + plan against the resolved release source. No swap, no confirmation — this is the read-only
 * probe. Network failures, non-200s, and malformed manifests all resolve to a structured `error` (never
 * throw), because this runs on a detached refresh where a crash would be invisible.
 */
export async function checkBundleUpdate(input: {
  readonly currentVersion: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly seams?: BundleUpdateSeams;
}): Promise<BundleCheckResult> {
  const env = input.env ?? process.env;
  const seams = input.seams ?? {};
  const { baseUrl, channel, manifestUrl } = resolveReleaseSource(env);
  const fetchImpl = seams.fetchImpl ?? globalThis.fetch;
  const nodeMajor = seams.nodeMajor ?? runningNodeMajor();
  const githubMode = isGitHubReleasesSource(baseUrl, channel);
  const probeUrl = githubMode ? githubChecksumsUrl(baseUrl) : manifestUrl;

  const shownUrl = maskEchoedSpan(probeUrl);
  const pinned = pinnedReleaseKey(env);
  if (pinned.kind === "unusable") {
    // A key that cannot be read must stop the update, not skip the check it asks for. Nothing is requested.
    return { kind: "error", reason: pinned.reason, manifestUrl: probeUrl, baseUrl };
  }

  let published: Uint8Array;
  const probe: ReleaseRequest = { url: probeUrl, at: probeUrl };
  try {
    const response = await fetchFollowing(fetchImpl, probe, DEFAULT_FETCH_TIMEOUT_MS);
    if (!isAllowedResponseUrl(response.url)) {
      return { kind: "error", reason: `refused redirect to non-https release URL, from ${shownUrl}`, manifestUrl: probeUrl, baseUrl };
    }
    if (!response.ok) {
      return { kind: "error", reason: `the release server answered HTTP ${response.status} for ${shownUrl}`, manifestUrl: probeUrl, baseUrl };
    }
    published = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    return { kind: "error", reason: maskCaughtErrorText(error, `couldn't reach the release server at ${probeUrl}: ${requestFailure(error, probe)}`), manifestUrl: probeUrl, baseUrl };
  }

  // Note on checksum origin: latest.json / SHA256SUMS.txt is fetched over HTTPS from the release origin.
  // When OMEGA_RELEASE_PUBLIC_KEY is set (release-signature.ts), require a valid detached .sig before trusting sha256.
  if (pinned.kind === "key") {
    let sigBytes: Uint8Array;
    const sigProbe: ReleaseRequest = { url: `${probeUrl}.sig`, at: `${probeUrl}.sig` };
    try {
      const sigRes = await fetchFollowing(fetchImpl, sigProbe, DEFAULT_FETCH_TIMEOUT_MS);
      if (!isAllowedResponseUrl(sigRes.url) || !sigRes.ok) {
        return { kind: "error", reason: `the release server answered HTTP ${sigRes.status} for ${shownUrl}.sig, the signature OMEGA_RELEASE_PUBLIC_KEY requires`, manifestUrl: probeUrl, baseUrl };
      }
      sigBytes = new Uint8Array(await sigRes.arrayBuffer());
    } catch (error) {
      return { kind: "error", reason: maskCaughtErrorText(error, `couldn't reach the release server at ${probeUrl}.sig: ${requestFailure(error, sigProbe)}`), manifestUrl: probeUrl, baseUrl };
    }
    if (!verifyReleaseSignature(published, sigBytes, pinned.key)) {
      return {
        kind: "error",
        reason: `refused ${shownUrl}: Ed25519 signature verification failed, so the key in OMEGA_RELEASE_PUBLIC_KEY did not sign this file. It may have been changed on the server or on the way; nothing was installed`,
        manifestUrl: probeUrl,
        baseUrl
      };
    }
  }

  // Decoded only after the check: decoding drops a byte order mark and replaces invalid bytes, and the signature covers both.
  const raw = new TextDecoder().decode(published);
  const parsed = githubMode
    ? parseGitHubChecksumsManifest(raw, githubDownloadBaseUrl(baseUrl))
    : parseLatestManifest(raw);
  if (!parsed.ok) {
    return { kind: "error", reason: `the release server answered with a bad manifest at ${shownUrl}: ${maskEchoedSpan(parsed.reason)}`, manifestUrl: probeUrl, baseUrl };
  }
  const plan = planBundleUpdate({ currentVersion: input.currentVersion, manifest: parsed.manifest, nodeMajor });
  return { kind: "checked", remoteVersion: parsed.manifest.version, plan, manifestUrl: probeUrl, baseUrl };
}

/** The terminal outcome of a download+verify+swap attempt (what `omega update --yes` reports). */
export type BundleUpdateOutcome =
  | { readonly kind: "up-to-date"; readonly currentVersion: string; readonly remoteVersion: string }
  | { readonly kind: "node-too-old"; readonly remoteVersion: string; readonly requiredNode: number; readonly haveNode: number }
  | { readonly kind: "needs-confirm"; readonly manifest: LatestManifest }
  | { readonly kind: "error"; readonly reason: string }
  | { readonly kind: "sha-mismatch"; readonly expected: string; readonly actual: string }
  | {
      readonly kind: "swapped";
      readonly fromVersion: string;
      readonly toVersion: string;
      /** What the swap helper warned about although the swap succeeded, e.g. that it could not keep the replaced install. */
      readonly warnings?: readonly string[];
    };

/**
 * Full download → verify → swap flow. Returns a structured {@link BundleUpdateOutcome} for the command layer
 * to render (keeping this module free of copy). The swap runs ONLY when install.sh owns the install dir, the
 * plan says update-available, the caller confirmed (`--yes`), AND the sha256 verified — every earlier branch
 * returns without touching disk, and a confirmed run on files install.sh does not own sends no request.
 */
export async function performBundleUpdate(input: {
  readonly currentVersion: string;
  readonly installDir: string;
  readonly confirmed: boolean;
  /** Optional version to skip during automatic updates (e.g. a version the user explicitly rolled back from). */
  readonly skipVersion?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly seams?: BundleUpdateSeams;
}): Promise<BundleUpdateOutcome> {
  const env = input.env ?? process.env;
  const seams = input.seams ?? {};
  if (input.confirmed) {
    const owner = (seams.checkInstallOwner ?? installOwnerVerdict)(input.installDir);
    if (!owner.ok) {
      return {
        kind: "error",
        reason: `not replacing these files, and nothing was requested or downloaded: ${owner.reason}. Only a copy installed by install.sh updates itself; update this one the way it was installed`
      };
    }
  }

  // What is installed now, not what this process was started from: another window may have updated since, and
  // swapping its version in a second time would replace the kept copy `omega update rollback` needs.
  const currentVersion = (input.confirmed ? readInstallIdentity(input.installDir)?.version : undefined) ?? input.currentVersion;
  const check = await checkBundleUpdate({ currentVersion, env, seams });
  if (check.kind === "error") {
    return { kind: "error", reason: check.reason };
  }
  const plan = check.plan;
  if (plan.kind === "up-to-date") {
    return { kind: "up-to-date", currentVersion: plan.currentVersion, remoteVersion: plan.remoteVersion };
  }
  if (plan.kind === "node-too-old") {
    return { kind: "node-too-old", remoteVersion: plan.remoteVersion, requiredNode: plan.requiredNode, haveNode: plan.haveNode };
  }
  // plan.kind === "update-available"
  if (input.skipVersion !== undefined && plan.manifest.version === input.skipVersion) {
    return { kind: "up-to-date", currentVersion, remoteVersion: plan.manifest.version };
  }
  if (!input.confirmed) {
    return { kind: "needs-confirm", manifest: plan.manifest };
  }

  const manifest = plan.manifest;
  const fetchImpl = seams.fetchImpl ?? globalThis.fetch;
  const computeSha256 = seams.computeSha256 ?? defaultComputeSha256;
  const writeTempTarball = seams.writeTempTarball ?? defaultWriteTempTarball;
  const applySwap = seams.applySwap ?? defaultApplySwap;

  let bytes: Uint8Array;
  const download: ReleaseRequest = { url: manifest.url, at: manifest.url };
  try {
    const response = await fetchFollowing(fetchImpl, download, DEFAULT_FETCH_TIMEOUT_MS * 8);
    if (!isAllowedResponseUrl(response.url)) {
      return { kind: "error", reason: "download refused: redirected to non-https release URL" };
    }
    if (!response.ok) {
      return { kind: "error", reason: `download failed: HTTP ${response.status} for ${manifest.url}` };
    }
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    return { kind: "error", reason: maskCaughtErrorText(error, `download of ${manifest.url} failed: ${requestFailure(error, download)}`) };
  }

  const verdict = verifyTarballSha(manifest.sha256, computeSha256(bytes));
  if (verdict.kind === "sha-mismatch") {
    // The bytes on the wire don't match the digest the owner published — refuse to install them. This is
    // the security boundary: a mismatch means a corrupted download or a tampered artifact, never proceed.
    return { kind: "sha-mismatch", expected: verdict.expected, actual: verdict.actual };
  }

  let tarballPath: string;
  try {
    tarballPath = await writeTempTarball(bytes, manifest.version);
  } catch (error) {
    return { kind: "error", reason: maskCaughtErrorText(error, `could not stage the download: ${(error as Error).message}`) };
  }

  let report: SwapReport | void;
  try {
    report = await applySwap({ tarballPath, installDir: input.installDir, version: manifest.version });
  } catch (error) {
    return { kind: "error", reason: maskCaughtErrorText(error, `install swap failed: ${(error as Error).message}`) };
  } finally {
    if (seams.writeTempTarball === undefined) {
      await rm(path.dirname(tarballPath), { recursive: true, force: true }).catch(() => undefined);
    }
  }
  const warnings = report?.warnings ?? [];
  return { kind: "swapped", fromVersion: currentVersion, toVersion: manifest.version, ...(warnings.length > 0 ? { warnings } : {}) };
}

/** One request to the release server: the URL asked for, and the one in flight, which a redirect moves on. */
interface ReleaseRequest {
  readonly url: string;
  at: string;
}

/** As many redirects as fetch itself follows. */
const MAX_REDIRECTS = 20;
const REDIRECT_STATUS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/**
 * fetch, but following redirects here, so that `request.at` always names the server being asked. fetch's own error
 * does not: a TLS failure, a reset or a timeout behind a redirect carries no host at all. The timeout covers the
 * whole chain and the body; the caller still checks the final `response.url`.
 */
async function fetchFollowing(fetchImpl: typeof fetch, request: ReleaseRequest, timeoutMs: number): Promise<Response> {
  const signal = AbortSignal.timeout(timeoutMs);
  for (let redirects = 0; ; redirects += 1) {
    const response = await fetchImpl(request.at, { signal, redirect: "manual" });
    const header = REDIRECT_STATUS.has(response.status) ? response.headers.get("location") : null;
    if (header === null) return response;
    // A header's text has one character per byte. fetch reads those bytes as UTF-8 before it resolves the URL, so do the same.
    const location = Buffer.from(header, "latin1").toString("utf8");
    await response.body?.cancel().catch(() => undefined);
    if (redirects === MAX_REDIRECTS) throw new Error("redirect count exceeded");
    const next = URL.canParse(location, request.at) ? new URL(location, request.at) : undefined;
    // Checked here because fetch would repeat such a URL, its password and token included, in the error it throws.
    const usable = next !== undefined && /^https?:$/.test(next.protocol) && next.username === "" && next.password === "";
    if (!usable) throw new Error("the server redirected to a URL omega does not follow: it must be http or https, without a user name or password");
    request.at = next.href;
  }
}

/**
 * Why a request got no answer: the reason Node keeps in `error.cause`, the server it is about, and what to set for a
 * private certificate. Only the host of a redirect's target is shown: its path or query may hold a signed token.
 */
function requestFailure(error: unknown, request: ReleaseRequest): string {
  if (!URL.canParse(request.at)) return describeFetchFailure(error, request.at);
  const [from, at] = [new URL(request.url), new URL(request.at)];
  const redirected = at.host !== from.host ? `a redirect led to ${at.host}; ` : "";
  const peer = failedPeer(error);
  // A name resolves to addresses of its own, so only another port, or another address than the one asked for, is a proxy.
  const proxied = peer !== undefined && (peer.port !== portOf(at) || (isIPv4(at.hostname) && peer.address !== at.hostname));
  const elsewhere = proxied ? `; the connection that failed was to ${peer.address}:${peer.port}, through a proxy` : "";
  const trust = isTlsFailure(error) ? ". If the server or your network uses its own certificate authority, set NODE_EXTRA_CA_CERTS to the path of its PEM file" : "";
  return `${redirected}${describeFetchFailure(error, request.at)}${elsewhere}${trust}`;
}

/** The address and port of the connection that failed, which Node puts on the innermost error. */
function failedPeer(error: unknown, depth = 0): { readonly address: string; readonly port: number } | undefined {
  if (depth > 5 || typeof error !== "object" || error === null) return undefined;
  const own = (name: string): unknown => (Object.hasOwn(error, name) ? (error as Record<string, unknown>)[name] : undefined);
  const [address, port, errors] = [own("address"), own("port"), own("errors")];
  if (typeof address === "string" && typeof port === "number") return { address, port };
  return failedPeer(own("cause"), depth + 1) ?? failedPeer(Array.isArray(errors) ? errors[0] : undefined, depth + 1);
}

function portOf({ port, protocol }: URL): number {
  return port.length > 0 ? Number(port) : protocol === "http:" ? 80 : 443;
}

// ── default seam implementations ──────────────────────────────────────────────────────────

/** Running Node major from `process.versions.node` (defensive: NaN → 0 so any floor "fails" safely). */
export function runningNodeMajor(versions: NodeJS.ProcessVersions = process.versions): number {
  const major = Number.parseInt(String(versions.node).split(".")[0] ?? "", 10);
  return Number.isFinite(major) ? major : 0;
}

function defaultComputeSha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function defaultWriteTempTarball(bytes: Uint8Array, version: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-update-"));
  const file = path.join(dir, `omega-cli-${version}.tgz`);
  await writeFile(file, bytes, { mode: 0o600 });
  return file;
}

/**
 * Locate the POSIX swap helper. The install being swapped ships it beside its entry (`<installDir>/
 * apply-bundle-swap.sh`), so that is tried first: this module's own location says little, because the
 * bundle loads `omega update` from a lazy chunk in `<installDir>/chunks/`. Then the helper in this
 * module's own package (beside the bundle entry, or beside its chunks), then, only in an Omega checkout,
 * `packages/cli/scripts/`. Every fallback goes through module-scope.ts: a directory above the package
 * (a stranger's `node_modules/scripts/`, say) is never searched.
 */
export function resolveSwapScriptPath(installDir: string, anchor: string | URL = import.meta.url): string {
  const shipped = path.join(installDir, "apply-bundle-swap.sh");
  if (existsSync(shipped)) {
    return shipped;
  }
  const own = firstOwnFile(anchor, ["./apply-bundle-swap.sh", "../apply-bundle-swap.sh"]);
  if (own !== undefined) {
    return own;
  }
  const checkout = omegaCheckoutRoot(anchor);
  if (checkout !== undefined) {
    return path.join(checkout, "packages", "cli", "scripts", "apply-bundle-swap.sh");
  }
  throw new Error(`omega's update helper apply-bundle-swap.sh is missing from ${installDir} and from omega's own package; reinstall omega.`);
}

/** The helper's own warnings (`apply-bundle-swap: …` on stderr) when the swap succeeded. */
export interface SwapReport {
  readonly warnings: readonly string[];
}

function defaultApplySwap(args: { readonly tarballPath: string; readonly installDir: string; readonly version: string }): Promise<SwapReport> {
  const script = resolveSwapScriptPath(args.installDir);
  const keep = previousInstallDir(args.installDir);
  return new Promise((resolve, reject) => {
    // The helper must be a file of omega's own package (the install being swapped is the one running).
    execOwnShellScript(import.meta.url, script, [args.tarballPath, args.installDir, args.version, keep], {}, (error, _stdout, stderr) => {
      if (error) {
        reject(new Error(stderr.trim() || error.message));
        return;
      }
      resolve({ warnings: stderr.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("apply-bundle-swap: ")) });
    });
  });
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { describeFetchFailure, isTlsFailure } from "../hub/fetch-failure.js";
import { pinnedReleaseKey, verifyReleaseSignature } from "./release-signature.js";
import { maskCaughtErrorText, maskEchoedSpan } from "../environment-variable-name.js";
import { githubChecksumsUrl, githubDownloadBaseUrl, isGitHubReleasesSource, parseGitHubChecksumsManifest } from "./github-release-source.js";
