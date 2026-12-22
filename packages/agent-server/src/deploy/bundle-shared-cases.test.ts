import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { bundleProject } from "./bundle.js";

// The Python client (sdks/python/omega_client) bundles by the same rules and reads the same two files in its own test.
// When this fails because a rule changed on purpose, change the Python rule too, then regenerate the vectors:
// `node sdks/python/omega_client/tests/bundle-vectors.mjs`, with this package built.
interface Case {
  readonly id: string;
  readonly dirs?: readonly string[];
  readonly files?: readonly {
    readonly path: string;
    readonly text?: string;
    readonly base64?: string;
    readonly executable?: boolean;
  }[];
  readonly symlinks?: readonly { readonly path: string; readonly target: string }[];
  readonly max_bytes?: number;
  readonly max_files?: number;
}
type Vector = { readonly id: string } & Record<string, unknown>;

function shared(name: string): unknown {
  return JSON.parse(
    readFileSync(
      new URL(`../../../../sdks/python/omega_client/tests/${name}`, import.meta.url),
      "utf8",
    ),
  );
}
const { cases } = shared("bundle-vector-cases.json") as { cases: readonly Case[] };
const { vectors } = shared("bundle-vectors.json") as { vectors: readonly Vector[] };

async function outcome(item: Case): Promise<Vector> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-bundle-shared-"));
  try {
    for (const folder of item.dirs ?? []) await mkdir(path.join(root, folder), { recursive: true });
    for (const file of item.files ?? []) {
      const target = path.join(root, file.path);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(
        target,
        file.base64 === undefined ? file.text! : Buffer.from(file.base64, "base64"),
      );
      await chmod(target, file.executable ? 0o755 : 0o644);
    }
    for (const link of item.symlinks ?? []) {
      await mkdir(path.dirname(path.join(root, link.path)), { recursive: true });
      await symlink(link.target, path.join(root, link.path));
    }
    const bundle = bundleProject(root, {
      ...(item.max_bytes === undefined ? {} : { maxBytes: item.max_bytes }),
      ...(item.max_files === undefined ? {} : { maxFiles: item.max_files }),
    });
    return {
      id: item.id,
      files: bundle.files,
      excluded: bundle.excluded,
      contentSha256: bundle.contentSha256,
      tarBase64: gunzipSync(bundle.archive).toString("base64"),
    };
  } catch (error) {
    return { id: item.id, error: (error as Error).message.split(root).join("<root>") };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// Linux only: the cases hold names that differ in letter case alone, or hold a newline, which other file systems refuse.
describe.runIf(process.platform === "linux")("bundle cases shared with the Python client", () => {
  it("has one recorded result per case", () => {
    expect(cases.length).toBeGreaterThan(0);
    expect(vectors.map((vector) => vector.id)).toEqual(cases.map((item) => item.id));
  });

  it.each(cases.map((item, index) => [item.id, item, vectors[index]!] as const))(
    "%s",
    async (_id, item, vector) => {
      // The archive digest depends on the zlib Node ships with, so the uncompressed tar is compared instead.
      const { sha256: _archive, ...expected } = vector;
      expect(await outcome(item)).toEqual(expected);
    },
  );
});
