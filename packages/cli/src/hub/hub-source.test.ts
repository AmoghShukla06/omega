// The github source: a codeload tarball streamed through gunzip and a minimal tar reader, safely.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  extractHub,
  extractHubStream,
  MAX_ARCHIVE_BYTES,
  MAX_ENTRY_BYTES,
  parseGithubFrom,
  readTar,
  resolveSource,
  safeMemberPath
} from "./hub-source.js";
import { findCheckout, type HubCheckout } from "./hub-runner.js";
import { REPO_ROOT, tarGz } from "./hub-test-support.js";

const checkout = findCheckout({}, REPO_ROOT) as HubCheckout;

function tarHeader(name: string, size: number, type: string, linkname = ""): Buffer {
  const octal = (value: number, length: number) => `${value.toString(8).padStart(length - 1, "0")}\0`;
  const block = Buffer.alloc(512);
  block.write(name, 0, 100, "utf8");
  block.write(octal(0o644, 8), 100);
  block.write(octal(0, 8), 108);
  block.write(octal(0, 8), 116);
  block.write(octal(size, 12), 124);
  block.write(octal(0, 12), 136);
  block.write("        ", 148);
  block.write(type, 156);
  block.write(linkname, 157, 100, "utf8");
  block.write("ustar\u000000", 257);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return block;
}

function paxBlock(record: string, flag: "g" | "x"): Buffer {
  let length = record.length + 3;
  while (`${length} ${record}`.length !== length) length = `${length} ${record}`.length;
  const payload = Buffer.from(`${length} ${record}`);
  const pad = Buffer.alloc((512 - (payload.length % 512)) % 512);
  return Buffer.concat([tarHeader("pax_header", payload.length, flag), payload, pad]);
}

function tarMember(member: { path: string; data?: Buffer; type?: "file" | "symlink" | "link" }): Buffer {
  const blocks: Buffer[] = [];
  let headerName = member.path;
  if (Buffer.byteLength(member.path, "utf8") > 100) {
    blocks.push(paxBlock(`path=${member.path}\n`, "x"));
    headerName = "pax-long-path";
  }
  if (member.type === "symlink") {
    blocks.push(tarHeader(headerName, 0, "2", "../../etc/passwd"));
  } else if (member.type === "link") {
    blocks.push(tarHeader(headerName, 0, "1", "omega-abc/hub/x/omega.hub.json"));
  } else {
    const data = member.data ?? Buffer.alloc(0);
    const pad = Buffer.alloc((512 - (data.length % 512)) % 512);
    blocks.push(tarHeader(headerName, data.length, "0"), data, pad);
  }
  return Buffer.concat(blocks);
}

function buildTarGz(
  members: readonly { path: string; data?: Buffer; type?: "file" | "symlink" | "link" }[],
  opts?: { commit?: string; level?: number }
): Buffer {
  const commit = opts?.commit ?? "c".repeat(40);
  const blocks: Buffer[] = [paxBlock(`comment=${commit}\n`, "g")];
  for (const member of members) blocks.push(tarMember(member));
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks), opts?.level !== undefined ? { level: opts.level } : undefined);
}

describe("hub sources", () => {
  it("reads members and the commit from a git-archive style tarball", () => {
    const { entries, comment } = readTar(gunzipSync(tarGz([{ path: "omega-abc/hub/x/omega.hub.json", content: "{}" }], "d".repeat(40))));
    expect(comment).toBe("d".repeat(40));
    expect(entries.map((entry) => entry.path)).toEqual(["omega-abc/hub/x/omega.hub.json"]);
  });

  it("keeps only hub/** and the source folders entries name", () => {
    const into = mkdtempSync(path.join(os.tmpdir(), "omega-hub-extract-"));
    try {
      const tar = tarGz([
        { path: "omega-abc/hub/skills-entry/omega.hub.json", content: JSON.stringify({ source: "skills" }) },
        { path: "omega-abc/skills/one/SKILL.md", content: "---\nname: one\n---\n" },
        { path: "omega-abc/packages/core/src/index.ts", content: "export {};" }
      ]);
      expect(extractHub(tar, into).commit).toBe("c".repeat(40));
      expect(readFileSync(path.join(into, "skills", "one", "SKILL.md"), "utf8")).toContain("name: one");
      expect(existsSync(path.join(into, "packages"))).toBe(false);
    } finally {
      rmSync(into, { recursive: true, force: true });
    }
  });

  it("refuses absolute paths, .. and links", () => {
    expect(safeMemberPath("/etc/passwd")).toBeNull();
    expect(safeMemberPath("omega/../../x")).toBeNull();
    expect(safeMemberPath("omega/hub/./x")).toBe("omega/hub/x");
    const into = mkdtempSync(path.join(os.tmpdir(), "omega-hub-extract-"));
    try {
      expect(() => extractHub(tarGz([{ path: "omega-abc/../evil", content: "x" }]), into)).toThrow(/unsafe path/);
      expect(() => extractHub(tarGz([{ path: "omega-abc/hub/x/link", type: "symlink" }]), into)).toThrow(/link/);
      expect(() => extractHub(buildTarGz([{ path: "omega-abc/hub/x/hardlink", type: "link" }]), into)).toThrow(/link/);
    } finally {
      rmSync(into, { recursive: true, force: true });
    }
  });

  it("streams archives over 32 MiB compressed and over 64 MiB uncompressed by filtering out unrelated files", async () => {
    // 34 MiB stored (level 0) + 34 MiB zero-filled => > 34 MiB compressed and > 68 MiB uncompressed.
    const bigUnrelatedA = Buffer.alloc(34 * 1024 * 1024, 0x41);
    const bigUnrelatedB = Buffer.alloc(34 * 1024 * 1024, 0x00);
    const commit = "a".repeat(40);
    // Compress the 34 MiB block at level 0 so the gzipped archive itself exceeds the old 32 MiB cap,
    // and include a second 34 MiB member so the uncompressed tar exceeds the old 64 MiB cap.
    const archive = buildTarGz(
      [
        { path: "omega-v1.6.0/packages/unrelated/blob-a.bin", data: bigUnrelatedA },
        { path: "omega-v1.6.0/hub/demo-entry/omega.hub.json", data: Buffer.from(JSON.stringify({ source: "skills" })) },
        { path: "omega-v1.6.0/scripts/hub/preload.mjs", data: Buffer.from("export const ok = true;\n") },
        { path: "omega-v1.6.0/skills/demo/SKILL.md", data: Buffer.from("---\nname: demo\n---\n") },
        { path: "omega-v1.6.0/packages/unrelated/blob-b.bin", data: bigUnrelatedB }
      ],
      { commit, level: 0 }
    );
    expect(archive.length).toBeGreaterThan(32 * 1024 * 1024);

    const fakeFetch = (async () =>
      new Response(new Uint8Array(archive), {
        status: 200,
        headers: { "content-length": String(archive.length) }
      })) as typeof fetch;

    const source = await resolveSource("github:future-agi/omega@v1.6.0", null, fakeFetch);
    try {
      expect(source.commit).toBe(commit);
      expect(source.label).toBe("github:future-agi/omega@v1.6.0");
      expect(readFileSync(path.join(source.root, "hub", "demo-entry", "omega.hub.json"), "utf8")).toContain("skills");
      expect(readFileSync(path.join(source.root, "skills", "demo", "SKILL.md"), "utf8")).toContain("name: demo");
      expect(readFileSync(path.join(source.root, "scripts", "hub", "preload.mjs"), "utf8")).toContain("ok = true");
      expect(existsSync(path.join(source.root, "packages"))).toBe(false);
    } finally {
      rmSync(source.root, { recursive: true, force: true });
    }
  }, 30_000);

  it("extracts manifest source folders that appear earlier in the archive than hub/** and rejects links inside them", async () => {
    const into = mkdtempSync(path.join(os.tmpdir(), "omega-hub-early-src-"));
    try {
      const archive = buildTarGz([
        { path: "omega-abc/assets/doc.txt", data: Buffer.from("hello from early source") },
        { path: "omega-abc/hub/early/omega.hub.json", data: Buffer.from(JSON.stringify({ source: "assets" })) }
      ]);
      await extractHubStream(() => Readable.from([archive]), into);
      expect(readFileSync(path.join(into, "assets", "doc.txt"), "utf8")).toBe("hello from early source");

      const withLink = buildTarGz([
        { path: "omega-abc/assets/evil-link", type: "symlink" },
        { path: "omega-abc/hub/early/omega.hub.json", data: Buffer.from(JSON.stringify({ source: "assets" })) }
      ]);
      await expect(extractHubStream(() => Readable.from([withLink]), into)).rejects.toThrow(/link/);
    } finally {
      rmSync(into, { recursive: true, force: true });
    }
  });

  it("supports pax long paths and rejects oversized archives, entry floods, extracted-size bombs, and per-entry limits", async () => {
    const oversizedHeaderFetch = (async () =>
      new Response("", {
        status: 200,
        headers: { "content-length": String(MAX_ARCHIVE_BYTES + 1) }
      })) as typeof fetch;
    await expect(resolveSource("github:future-agi/omega@v1.6.0", null, oversizedHeaderFetch)).rejects.toThrow(/over the 256 MiB limit for a hub archive/);

    // Streaming body exceeding MAX_ARCHIVE_BYTES without Content-Length header
    const oneMiB = new Uint8Array(1024 * 1024);
    const oversizedStreamFetch = (async () => {
      let sent = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent > MAX_ARCHIVE_BYTES) {
            controller.close();
            return;
          }
          sent += oneMiB.byteLength;
          controller.enqueue(oneMiB);
        }
      });
      return new Response(stream, { status: 200 });
    }) as typeof fetch;
    await expect(resolveSource("github:future-agi/omega@v1.6.0", null, oversizedStreamFetch)).rejects.toThrow(/over the 256 MiB limit for a hub archive/);

    const into = mkdtempSync(path.join(os.tmpdir(), "omega-hub-limits-"));
    try {
      // PAX long path (> 100 chars) works through stream parser
      const deepName = `omega-abc/hub/long-entry/${"nested-folder-segment/".repeat(5)}file.txt`;
      expect(deepName.length).toBeGreaterThan(100);
      const longTar = buildTarGz([{ path: deepName, data: Buffer.from("deep-ok") }]);
      await extractHubStream(() => Readable.from([longTar]), into);
      expect(readFileSync(path.join(into, "hub", "long-entry", "nested-folder-segment", "nested-folder-segment", "nested-folder-segment", "nested-folder-segment", "nested-folder-segment", "file.txt"), "utf8")).toBe("deep-ok");

      // Path traversal rejected during streaming even in unrelated path
      const traversalTar = buildTarGz([{ path: "omega-abc/unrelated/../../escape.txt", data: Buffer.from("x") }]);
      await expect(extractHubStream(() => Readable.from([traversalTar]), into)).rejects.toThrow(/unsafe path/);

      // Per-entry size cap preserved
      const oversizedEntry = buildTarGz([{ path: "omega-abc/hub/big/data.bin", data: Buffer.alloc(MAX_ENTRY_BYTES + 1) }]);
      await expect(extractHubStream(() => Readable.from([oversizedEntry]), into)).rejects.toThrow(/is over 2097152 bytes/);

      // Entry count cap preserved
      const manyEntries = buildTarGz(
        Array.from({ length: 6 }, (_, idx) => ({ path: `omega-abc/unrelated/f${idx}.txt`, data: Buffer.from("a") }))
      );
      await expect(extractHubStream(() => Readable.from([manyEntries]), into, "hub", { maxEntries: 5 })).rejects.toThrow(/over 5 entries/);

      // Total extracted bytes cap preserved
      const smallHub = buildTarGz([{ path: "omega-abc/hub/a/f.txt", data: Buffer.alloc(200, 0x61) }]);
      await expect(extractHubStream(() => Readable.from([smallHub]), into, "hub", { maxExtractedBytes: 100 })).rejects.toThrow(/extracted hub files exceed/);

      // Decompressed bytes cap (gzip bomb protection) preserved
      const bomb = buildTarGz([{ path: "omega-abc/unrelated/zeros.bin", data: Buffer.alloc(16 * 1024, 0) }]);
      await expect(extractHubStream(() => Readable.from([bomb]), into, "hub", { maxDecompressedBytes: 4096 })).rejects.toThrow(/decompressed archive exceeds/);
    } finally {
      rmSync(into, { recursive: true, force: true });
    }
  });

  it("parses github:<owner>/<repo>@<ref> and says when the repository or ref is missing", async () => {
    expect(parseGithubFrom("github:future-agi/omega@v1.0.0")).toEqual({ owner: "future-agi", repo: "omega", ref: "v1.0.0" });
    expect(parseGithubFrom("https://github.com/future-agi/omega")).toBeNull();
    const notFound = (async () => new Response("", { status: 404 })) as typeof fetch;
    await expect(resolveSource("github:future-agi/omega@main", checkout, notFound)).rejects.toThrow(/could not be downloaded \(HTTP 404\): the repository is not public, or it has no branch, tag or commit named main/);
  });

  it("asks for a github: source when there is no checkout to default to", async () => {
    await expect(resolveSource(undefined, null)).rejects.toThrow(/there is no Omega checkout to read; name a source with --from github:future-agi\/omega@/);
  });

  it("resolves the checkout by default", async () => {
    const source = await resolveSource(undefined, checkout);
    expect(source.label).toBe("checkout");
    expect(source.hubDir).toBe("hub");
    expect(source.commit).toMatch(/^[0-9a-f]{40}$/);
  });
});
