// The pinned release key and the signed manifest, in `omega update` and in the real scripts/install-remote.sh:
// one key setting and one .sig file must mean the same to both. A loopback server, no other network.
import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { checkBundleUpdate } from "./bundle-update.js";

const INSTALLER = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "..",
  "scripts",
  "install-remote.sh",
);
/** Debian's and Ubuntu's sh is dash; elsewhere sh may be bash, so dash runs too where there is one. */
const SHELLS = ["sh", ...(existsSync("/bin/dash") ? ["/bin/dash"] : [])];

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const PEM = publicKey.export({ type: "spki", format: "pem" }).toString();
const PRIVATE_PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const RSA_PEM = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .publicKey.export({ type: "spki", format: "pem" })
  .toString();
const escaped = (pem: string): string => pem.split("\n").join("\\n");

interface Signed {
  /** What the installer does with this key and this .sig, in each shell, and what it printed. */
  install(key: string): Promise<readonly { readonly code: number | null; readonly text: string }[]>;
  check(key: string): ReturnType<typeof checkBundleUpdate>;
  readonly dir: string;
  readonly requests: string[];
}

/**
 * A release server whose latest.json ends with a newline, as a JSON file normally does, and whose .sig file is
 * `sigOf(its bytes)`. `publish` turns that JSON text into the bytes of the published file.
 */
async function signedRelease(
  sigOf: (manifest: Buffer) => string | Uint8Array,
  publish: (json: string) => Buffer = (json) => Buffer.from(json),
): Promise<Signed> {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-signed-release-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const pkg = path.join(dir, "bundle", "package");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(
    path.join(pkg, "package.json"),
    JSON.stringify({ name: "@omega/cli", version: "0.2.0" }),
  );
  writeFileSync(
    path.join(pkg, "omega-launch.cjs"),
    '#!/usr/bin/env node\nprocess.stdout.write("0.2.0\\n");\n',
    { mode: 0o755 },
  );
  execFileSync(
    "tar",
    ["-czf", path.join(dir, "b.tgz"), "-C", path.join(dir, "bundle"), "package"],
    { env: { ...process.env, COPYFILE_DISABLE: "1" } },
  );
  const tarball = readFileSync(path.join(dir, "b.tgz"));
  let manifest: Buffer = Buffer.alloc(0);
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? "");
    if (request.url === "/stable/latest.json") response.end(manifest);
    else if (request.url === "/stable/latest.json.sig") response.end(sigOf(manifest));
    else if (request.url === "/stable/b.tgz") response.end(tarball);
    else response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  manifest = publish(
    `${JSON.stringify({ version: "0.2.0", url: `${base}/stable/b.tgz`, sha256: createHash("sha256").update(tarball).digest("hex") }, null, 2)}\n`,
  );
  let run = 0;
  const installWith = (
    shell: string,
    key: string,
  ): Promise<{ readonly code: number | null; readonly text: string }> => {
    run += 1;
    const own = path.join(dir, `run-${run}`);
    let text = "";
    const child = spawn(shell, [INSTALLER, "--base-url", base], {
      env: {
        PATH: process.env["PATH"] ?? "",
        HOME: own,
        TMPDIR: dir,
        OMEGA_BIN_DIR: path.join(own, "bin"),
        OMEGA_INSTALL_DIR: path.join(own, "omega"),
        OMEGA_RELEASE_PUBLIC_KEY: key,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk: Buffer) => {
        text += chunk.toString("utf8");
      });
    return new Promise((resolve) =>
      child.once("close", (code) => {
        expect(
          existsSync(path.join(own, "omega")),
          "an install directory exists only after a successful run",
        ).toBe(code === 0);
        resolve({ code, text });
      }),
    );
  };
  return {
    dir,
    requests,
    install: (key) => Promise.all(SHELLS.map((shell) => installWith(shell, key))),
    check: (key) =>
      checkBundleUpdate({
        currentVersion: "0.1.0",
        env: { OMEGA_RELEASE_BASE_URL: base, OMEGA_RELEASE_PUBLIC_KEY: key },
      }),
  };
}

const signature = (bytes: Buffer): Buffer => sign(null, bytes, privateKey);

describe("a signed release means the same to `omega update` and to the installer", {
  timeout: 60_000,
}, () => {
  it("accepts the key as PEM text, as PEM with \\n escapes, and as a path, and the signature as raw bytes or base64, over the file's exact bytes", async () => {
    const wrapped = (bytes: Buffer): string =>
      (
        signature(bytes)
          .toString("base64")
          .match(/.{1,64}/g) ?? []
      ).join("\n");
    for (const sigOf of [
      signature,
      (bytes: Buffer) => `${signature(bytes).toString("base64")}\n`,
      wrapped,
    ]) {
      const release = await signedRelease(sigOf);
      const file = path.join(release.dir, "release-key.pem");
      writeFileSync(file, PEM);
      for (const key of [PEM, escaped(PEM), file]) {
        expect(await release.check(key)).toMatchObject({ kind: "checked", remoteVersion: "0.2.0" });
        for (const { code, text } of await release.install(key)) {
          expect(code, text).toBe(0);
          expect(text).toContain("verified Ed25519 signature for");
        }
      }
    }
  });

  it("checks the file's bytes, not its decoded text, when the two differ", async () => {
    const byteOrderMark = Buffer.from([0xef, 0xbb, 0xbf]);
    const withMark = (json: string): Buffer => Buffer.concat([byteOrderMark, Buffer.from(json)]);
    // A lone 0xff is no UTF-8: decoding turns it into U+FFFD, which is three other bytes.
    const withInvalidByte = (json: string): Buffer =>
      Buffer.concat([
        Buffer.from('{ "note": "'),
        Buffer.from([0xff]),
        Buffer.from(json.replace("{", '",')),
      ]);
    for (const publish of [withMark, withInvalidByte]) {
      const release = await signedRelease(signature, publish);
      const file = path.join(release.dir, "release-key.pem");
      writeFileSync(file, PEM);
      for (const key of [PEM, escaped(PEM), file]) {
        expect(await release.check(key)).toMatchObject({ kind: "checked", remoteVersion: "0.2.0" });
        for (const { code, text } of await release.install(key)) {
          expect(code, text).toBe(0);
          expect(text).toContain("verified Ed25519 signature for");
        }
      }
      // A signature of the decoded text is not one of the file.
      const decoded = await signedRelease(
        (bytes) => signature(Buffer.from(new TextDecoder().decode(bytes))),
        publish,
      );
      expect(await decoded.check(PEM)).toMatchObject({
        kind: "error",
        reason: expect.stringContaining("signature verification failed"),
      });
      for (const { code, text } of await decoded.install(PEM)) {
        expect(code).toBe(1);
        expect(text).toContain("Ed25519 signature verification failed");
      }
    }
  });

  it("refuses a signature that is not the key's over those bytes", async () => {
    const other = generateKeyPairSync("ed25519").privateKey;
    const withoutLastNewline = (bytes: Buffer): Buffer =>
      signature(bytes.subarray(0, bytes.length - 1));
    for (const sigOf of [
      withoutLastNewline,
      (bytes: Buffer) => sign(null, bytes, other),
      () => "not a signature\n",
      () => "",
    ]) {
      const release = await signedRelease(sigOf);
      expect(await release.check(PEM)).toMatchObject({
        kind: "error",
        reason: expect.stringContaining("signature verification failed"),
      });
      for (const { code, text } of await release.install(PEM)) {
        expect(code).toBe(1);
        expect(text).toContain("Ed25519 signature verification failed");
      }
    }
  });

  it("stops before any request on a value that is no usable key, names the setting and what it takes, and never repeats the value", async () => {
    const release = await signedRelease(signature);
    const bare = PEM.split("\n")[1]!;
    const damaged = PEM.replace(bare, `${bare.slice(0, 30)}=`);
    for (const key of [
      "no-such-dir/key-Zx81.pem",
      bare,
      PRIVATE_PEM,
      escaped(PRIVATE_PEM),
      RSA_PEM,
      damaged,
    ]) {
      const checked = await release.check(key);
      expect(checked.kind, key).toBe("error");
      const texts = [
        checked.kind === "error" ? checked.reason : "",
        ...(await release.install(key)).map(({ code, text }) => {
          expect(code, key).toBe(1);
          return text;
        }),
      ];
      for (const text of texts) {
        expect(text).toContain("OMEGA_RELEASE_PUBLIC_KEY");
        expect(text).toContain(
          "it must be an Ed25519 public key in PEM form (-----BEGIN PUBLIC KEY-----), or the path of a file that holds one",
        );
        expect(text).not.toContain("DECODER");
        for (const line of key
          .split(/\\n|\n/)
          .filter((part) => part.length > 0 && !part.startsWith("-----")))
          expect(text).not.toContain(line);
      }
    }
    expect(release.requests).toEqual([]);
  });

  it("treats a set but blank key as an error, never as no key: nothing is requested or installed", async () => {
    const release = await signedRelease(() => "not a signature\n");
    for (const key of ["", "   ", "\n"]) {
      expect(await release.check(key)).toMatchObject({
        kind: "error",
        reason: expect.stringContaining("OMEGA_RELEASE_PUBLIC_KEY is set but blank"),
      });
      for (const { code, text } of await release.install(key)) {
        expect(code, text).toBe(1);
        expect(text).toContain("OMEGA_RELEASE_PUBLIC_KEY is set but blank");
      }
    }
    expect(release.requests).toEqual([]);
  });
});
