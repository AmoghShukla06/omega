#!/usr/bin/env node
// Publishes one tarball to npm with trusted publishing and provenance, and reads what npm already holds.
//
//   node scripts/ci/publish/npm-upload.mjs --tarball <file.tgz> --integrity <sha512-...>
//
// It does what `npm publish <tarball> --provenance --access public` does, without the npm program:
// npm's own library libnpmpublish (pinned in package-lock.json) builds the registry document, has the
// provenance statement signed through Sigstore and uploads both. Only the token exchange is ours,
// because it lives in the npm program and not in a library (npm's lib/utils/oidc.js;
// docs.npmjs.com/trusted-publishers).
// publish-npm.mjs starts this file once per package, in a clean environment, so a credential is good
// for one package and ends with the process. Nothing printed ever holds a token.
// Exit 0 published; 1 failed; 2 usage.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { PUBLIC_NPM_REGISTRY } from "../../release/coordinates.mjs";
import { parseFlags } from "./lib.mjs";

const require = createRequire(import.meta.url);
const TIMEOUT_MS = 5 * 60 * 1000;
/** npm's own defaults: two more tries, after 10 and 60 seconds. */
export const RETRY = { retries: 2, factor: 10, minTimeout: 10_000, maxTimeout: 60_000 };

/** `text` without the given secrets, and without anything that has the shape of an npm token or a JWT. Pure. */
export function redact(text, secrets = []) {
  let clean = String(text);
  for (const secret of secrets.filter(Boolean)) clean = clean.replaceAll(secret, "[redacted]");
  return clean
    .replace(/\bnpm_[\w-]{8,}/g, "[redacted]")
    .replace(/\beyJ[\w-]+(?:\.[\w-]+)*/g, "[redacted]");
}

/** One JSON request. A redirect is refused: the request may carry a token. */
async function requestJson(url, { fetchImpl, ...init }) {
  const response = await fetchImpl(url, {
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    ...init,
  });
  const text = await response.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    // An error page is not JSON; the callers judge the status and the missing body.
  }
  return { status: response.status, body };
}

/** A GET that is tried again after a lost connection, a 408, a 429 or a 5xx, as npm does. */
async function getJson(url, { retry = RETRY, ...init }) {
  for (let attempt = 0; ; attempt += 1) {
    let failure;
    try {
      const answer = await requestJson(url, init);
      if (![408, 420, 429].includes(answer.status) && answer.status < 500) return answer;
      failure = new Error(`HTTP ${answer.status}`);
    } catch (error) {
      failure = new Error(error.cause?.code ?? error.message);
    }
    if (attempt >= retry.retries) throw failure;
    await sleep(Math.min(retry.minTimeout * retry.factor ** attempt, retry.maxTimeout));
  }
}

/**
 * npm's public document of a package, or null when npm has no such package. Any other answer throws
 * (fail closed): an unread registry never counts as "not published yet".
 */
export async function packageDocument(
  name,
  { registry = PUBLIC_NPM_REGISTRY, fetchImpl = fetch, retry } = {},
) {
  const unclear = (why) => new Error(`could not tell what npm holds of ${name}: ${why}`);
  let answer;
  try {
    answer = await getJson(new URL(name.replace("/", "%2f"), registry), {
      headers: { accept: "application/json" },
      fetchImpl,
      retry,
    });
  } catch (error) {
    throw unclear(redact(error.message));
  }
  if (answer.status === 404) return null;
  if (answer.status !== 200) throw unclear(`HTTP ${answer.status}`);
  const { versions } = answer.body ?? {};
  if (answer.body?.name !== name || !versions || typeof versions !== "object")
    throw unclear("the answer is not this package's document");
  return answer.body;
}

/** The job's GitHub OIDC token for npm. */
async function githubIdToken({ registry, env, fetchImpl, retry }) {
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.append("audience", `npm:${new URL(registry).hostname}`);
  const headers = {
    accept: "application/json",
    authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`,
  };
  const { status, body } = await getJson(url, { headers, fetchImpl, retry });
  if (status !== 200 || typeof body?.value !== "string" || !body.value)
    throw new Error(`GitHub gave no OIDC token (HTTP ${status})`);
  return body.value;
}

/**
 * A short-lived npm token that can publish `name` and nothing else, in exchange for the job's OIDC
 * token. npm gives one only to the trusted publisher registered for that package.
 */
export async function exchangeToken(
  name,
  { registry = PUBLIC_NPM_REGISTRY, env = process.env, fetchImpl = fetch, retry } = {},
) {
  let idToken = "";
  try {
    idToken = await githubIdToken({ registry, env, fetchImpl, retry });
    const url = new URL(
      `/-/npm/v1/oidc/token/exchange/package/${name.replace("/", "%2f")}`,
      registry,
    );
    const headers = { accept: "application/json", authorization: `Bearer ${idToken}` };
    const { status, body } = await requestJson(url, { method: "POST", headers, fetchImpl });
    if (status < 200 || status > 299)
      throw new Error(
        `npm refused the exchange: HTTP ${status} ${body?.message ?? body?.error ?? ""}`.trim(),
      );
    if (typeof body?.token !== "string" || !body.token)
      throw new Error("npm's answer to the exchange has no token");
    return body.token;
  } catch (error) {
    const why = redact(error.cause?.code ?? error.message, [
      idToken,
      env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
    ]);
    throw new Error(
      `no publish credential for ${name}: ${why} (its trusted publisher on npm must name this repository, publish.yml and the environment npm-publish)`,
    );
  }
}

/** The manifest npm sends for a tarball: its package.json with npm's defaults filled in, and its readme. */
export async function readManifest(file, integrity) {
  // The copy libnpmpublish itself uses, so the two never differ.
  const PackageJson = createRequire(require.resolve("libnpmpublish"))("@npmcli/package-json");
  const dir = mkdtempSync(join(tmpdir(), "omega-npm-upload-"));
  try {
    execFileSync("tar", ["-xzf", file, "-C", dir, "--strip-components=1"]);
    const { content } = await PackageJson.prepare(dir);
    return { ...content, _integrity: integrity, _resolved: file, _from: `file:${file}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Publishes one tarball. Resolves to its name, version and transparency log entry; throws without a token in the message. */
export async function upload(
  tarball,
  integrity,
  {
    registry = PUBLIC_NPM_REGISTRY,
    env = process.env,
    fetchImpl = fetch,
    retry = RETRY,
    sigstore = {},
  } = {},
) {
  const file = resolve(tarball);
  const data = readFileSync(file);
  const actual = `sha512-${createHash("sha512").update(data).digest("base64")}`;
  if (actual !== integrity)
    throw new Error(`${tarball} has integrity ${actual}, not the plan's ${integrity}`);
  const { publish } = require("libnpmpublish");
  const manifest = await readManifest(file, integrity);
  const token = await exchangeToken(manifest.name, { registry, env, fetchImpl, retry });
  try {
    const result = await publish(manifest, data, {
      ...sigstore, // tests only: the addresses of a stand-in for Sigstore
      registry,
      access: "public",
      defaultTag: "latest",
      provenance: true,
      npmVersion: `libnpmpublish/${require("libnpmpublish/package.json").version}`,
      npmCommand: "publish",
      retry,
      timeout: TIMEOUT_MS,
      [`//${new URL(registry).host}/:_authToken`]: token,
    });
    return {
      name: manifest.name,
      version: manifest.version,
      transparencyLogUrl: result.transparencyLogUrl,
    };
  } catch (error) {
    const why = [error.code, error.message, error.cause?.message].filter(Boolean).join(": ");
    throw new Error(
      `${manifest.name}@${manifest.version} was not published: ${redact(why, [token, env.ACTIONS_ID_TOKEN_REQUEST_TOKEN])}`,
    );
  }
}

async function main() {
  let flags;
  try {
    flags = parseFlags(process.argv.slice(2), ["tarball", "integrity"]);
  } catch (error) {
    console.error(`npm-upload: ${error.message}`);
    return 2;
  }
  try {
    const { name, version, transparencyLogUrl } = await upload(flags.tarball, flags.integrity);
    console.log(`npm-upload: ${name}@${version}, provenance ${transparencyLogUrl}`);
    return 0;
  } catch (error) {
    console.error(`npm-upload: ${redact(error.message)}`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exit(await main());
