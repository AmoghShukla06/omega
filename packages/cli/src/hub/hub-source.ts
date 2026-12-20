/**
 * Where entries come from. By default, the checkout this CLI runs from (or OMEGA_HUB_DIR). With
 * `--from github:<owner>/<repo>@<sha-or-tag>`, a tarball from codeload.github.com, streamed through
 * gunzip and a minimal tar reader that keeps only `hub/**`, the folders entries name in `source`,
 * and runner preload scripts, while skipping unrelated repository files on the fly and refusing
 * absolute paths, `..`, symlinks, hard links, oversized entries, and archive bombs. Nothing is
 * extracted outside a new temp folder, and every entry is validated again before it is used.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, createReadStream, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, gunzipSync } from "node:zlib";
import type { HubCheckout } from "./hub-runner.js";
import { describeFetchFailure, githubHubSource } from "./fetch-failure.js";

export const MAX_ENTRY_BYTES = 2 * 1024 * 1024;
export const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
export const MAX_EXTRACTED_BYTES = 64 * 1024 * 1024;
export const MAX_DECOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_ARCHIVE_ENTRIES = 100_000;
const MAX_PAX_BYTES = 1 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;

const RUNNER_FILES = new Set([
  "scripts/hub/preload.mjs",
  "scripts/hub/live-preload.mjs",
  "scripts/hub/resolve.mjs",
  "scripts/lib/no-sign-in-preload.mjs",
  "scripts/lib/no-sign-in-guard.mjs",
  "scripts/lib/no-sign-in-classify.mjs",
  "scripts/lib/internal-packages.mjs",
  "examples/docs/_shared/workspace-resolve.mjs"
]);

export interface ExtractHubLimits {
  readonly maxEntryBytes?: number;
  readonly maxExtractedBytes?: number;
  readonly maxDecompressedBytes?: number;
  readonly maxEntries?: number;
}

export interface HubSource {
  /** A repository root whose `hubDir` holds the entries (a checkout, or the extracted tarball). */
  readonly root: string;
  readonly hubDir: string;
  /** What the lock records: "checkout" or "github:<owner>/<repo>@<ref>". */
  readonly label: string;
  readonly commit: string;
  /** Removes a downloaded source after its command has finished using it. */
  readonly cleanup: () => void;
}

/** The commit of a checkout, or forty zeros when git cannot say. */
export function checkoutCommit(root: string): string {
  try {
    return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "0".repeat(40);
  }
}

export interface TarEntry {
  readonly path: string;
  readonly type: "file" | "dir" | "symlink" | "link" | "other";
  readonly data: Buffer;
}

const field = (block: Buffer, start: number, length: number) => block.subarray(start, start + length).toString("utf8").replace(/\0.*$/s, "");

function paxRecords(data: Buffer): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  let text = data.toString("utf8");
  while (text.length > 0) {
    const space = text.indexOf(" ");
    const length = Number(text.slice(0, space));
    if (!Number.isFinite(length) || length <= 0) break;
    const record = text.slice(space + 1, length - 1);
    const equals = record.indexOf("=");
    if (equals > 0) out[record.slice(0, equals)] = record.slice(equals + 1);
    text = text.slice(length);
  }
  return out;
}

function tarMemberType(flag: string): TarEntry["type"] {
  if (flag === "0" || flag === "\0" || flag === "7") return "file";
  if (flag === "5") return "dir";
  if (flag === "2") return "symlink";
  if (flag === "1") return "link";
  return "other";
}

function parseMemberSize(block: Buffer, pending: Record<string, string>): number {
  const raw = Object.hasOwn(pending, "size") ? pending.size : undefined;
  const size = raw !== undefined ? Number(raw) : parseInt(field(block, 124, 12).trim() || "0", 8);
  if (!Number.isSafeInteger(size) || size < 0) throw new Error("the archive holds an invalid member size");
  return size;
}

/** Every member of a tar archive, with pax paths applied; `comment` is the pax global comment (git archive puts the commit there). */
export function readTar(buffer: Buffer): { entries: TarEntry[]; comment?: string } {
  const entries: TarEntry[] = [];
  let comment: string | undefined;
  let pending: Record<string, string> = Object.create(null) as Record<string, string>;
  let offset = 0;
  while (offset + 512 <= buffer.length) {
    const block = buffer.subarray(offset, offset + 512);
    if (block.every((byte) => byte === 0)) break;
    const size = parseMemberSize(block, pending);
    const flag = String.fromCharCode(block[156] ?? 48);
    const prefix = field(block, 345, 155);
    const name = field(block, 0, 100);
    const data = buffer.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (flag === "g") {
      const records = paxRecords(data);
      if (Object.hasOwn(records, "comment") && records.comment !== undefined) comment = records.comment;
      continue;
    }
    if (flag === "x") {
      pending = paxRecords(data);
      continue;
    }
    const memberPath = (Object.hasOwn(pending, "path") ? pending.path : undefined) ?? (prefix ? `${prefix}/${name}` : name);
    pending = Object.create(null) as Record<string, string>;
    entries.push({ path: memberPath, type: tarMemberType(flag), data: Buffer.from(data) });
  }
  return comment === undefined ? { entries } : { entries, comment };
}

/** A member path made safe: relative, no `..`, no backslashes; null when it is not. */
export function safeMemberPath(memberPath: string): string | null {
  if (memberPath.startsWith("/") || memberPath.includes("\\") || /^[A-Za-z]:/.test(memberPath)) return null;
  const parts = memberPath.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.some((part) => part === "..")) return null;
  return parts.join("/");
}

interface ResolvedLimits {
  readonly maxEntryBytes: number;
  readonly maxExtractedBytes: number;
  readonly maxDecompressedBytes: number;
  readonly maxEntries: number;
}

function resolveLimits(limits?: ExtractHubLimits): ResolvedLimits {
  return {
    maxEntryBytes: limits?.maxEntryBytes ?? MAX_ENTRY_BYTES,
    maxExtractedBytes: limits?.maxExtractedBytes ?? MAX_EXTRACTED_BYTES,
    maxDecompressedBytes: limits?.maxDecompressedBytes ?? MAX_DECOMPRESSED_BYTES,
    maxEntries: limits?.maxEntries ?? MAX_ARCHIVE_ENTRIES
  };
}

class TarStreamExtractor {
  private readonly baseDir: string;
  private readonly headerBuf = Buffer.alloc(512);
  private headerFilled = 0;
  private phase: "header" | "data" | "pad" = "header";
  private remainingData = 0;
  private remainingPad = 0;
  private currentMode: "skip" | "pax-global" | "pax-next" | "file" = "skip";
  private currentRel = "";
  private currentSize = 0;
  private currentChunks: Buffer[] = [];
  private pending: Record<string, string> = Object.create(null) as Record<string, string>;
  private decompressedBytes = 0;
  private entryCount = 0;
  private done = false;
  comment: string | undefined;
  readonly sources = new Set<string>();
  readonly skippedRoots = new Set<string>();
  readonly missedSources = new Set<string>();

  constructor(
    private readonly into: string,
    private readonly hubDirName: string,
    private readonly limits: ResolvedLimits,
    private readonly bytes = new Map<string, number>(),
    private readonly writtenRels = new Set<string>(),
    private extractedBytes = 0,
    private readonly onlySources?: ReadonlySet<string>
  ) {
    this.baseDir = path.resolve(into);
  }

  forMissedSources(): TarStreamExtractor {
    return new TarStreamExtractor(
      this.into,
      this.hubDirName,
      this.limits,
      this.bytes,
      this.writtenRels,
      this.extractedBytes,
      new Set(this.missedSources)
    );
  }

  push(chunk: Buffer): void {
    this.decompressedBytes += chunk.length;
    if (this.decompressedBytes > this.limits.maxDecompressedBytes) {
      throw new Error(`decompressed archive exceeds ${this.limits.maxDecompressedBytes} bytes`);
    }
    let pos = 0;
    while (pos < chunk.length && !this.done) {
      if (this.phase === "header") {
        const need = 512 - this.headerFilled;
        const take = Math.min(need, chunk.length - pos);
        chunk.copy(this.headerBuf, this.headerFilled, pos, pos + take);
        this.headerFilled += take;
        pos += take;
        if (this.headerFilled === 512) {
          this.headerFilled = 0;
          this.onHeader(this.headerBuf);
        }
      } else if (this.phase === "data") {
        const take = Math.min(this.remainingData, chunk.length - pos);
        if (this.currentMode !== "skip" && take > 0) {
          this.currentChunks.push(Buffer.from(chunk.subarray(pos, pos + take)));
        }
        this.remainingData -= take;
        pos += take;
        if (this.remainingData === 0) {
          this.finishData();
          this.phase = this.remainingPad > 0 ? "pad" : "header";
        }
      } else {
        const take = Math.min(this.remainingPad, chunk.length - pos);
        this.remainingPad -= take;
        pos += take;
        if (this.remainingPad === 0) {
          this.phase = "header";
        }
      }
    }
  }

  end(): void {
    if (!this.done && (this.phase === "data" || this.headerFilled !== 0)) {
      throw new Error("the archive ended unexpectedly");
    }
  }

  private matchBudgetKey(rel: string): string | null {
    if (this.onlySources !== undefined) {
      for (const source of this.onlySources) {
        if (rel === source || rel.startsWith(`${source}/`)) return source;
      }
      return null;
    }
    if (rel === this.hubDirName || rel.startsWith(`${this.hubDirName}/`)) {
      const parts = rel.split("/");
      return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : rel;
    }
    if (RUNNER_FILES.has(rel)) return "__hub_runner__";
    for (const source of this.sources) {
      if (rel === source || rel.startsWith(`${source}/`)) return source;
    }
    const root = rel.split("/")[0];
    if (root) this.skippedRoots.add(root);
    return null;
  }

  private onHeader(block: Buffer): void {
    if (block.every((byte) => byte === 0)) {
      this.done = true;
      return;
    }
    const flag = String.fromCharCode(block[156] ?? 48);
    const size = parseMemberSize(block, this.pending);
    const pad = (512 - (size % 512)) % 512;
    if (flag === "g" || flag === "x") {
      if (size > MAX_PAX_BYTES) throw new Error("the archive holds an oversized pax header");
      this.currentMode = flag === "g" ? "pax-global" : "pax-next";
      this.currentChunks = [];
      this.currentSize = size;
      this.remainingData = size;
      this.remainingPad = pad;
      if (size === 0) {
        this.finishData();
        this.phase = "header";
      } else {
        this.phase = "data";
      }
      return;
    }
    this.entryCount += 1;
    if (this.entryCount > this.limits.maxEntries) {
      throw new Error(`the archive holds over ${this.limits.maxEntries} entries`);
    }
    const prefix = field(block, 345, 155);
    const name = field(block, 0, 100);
    const memberPath = (Object.hasOwn(this.pending, "path") ? this.pending.path : undefined) ?? (prefix ? `${prefix}/${name}` : name);
    this.pending = Object.create(null) as Record<string, string>;
    const type = tarMemberType(flag);
    const safe = safeMemberPath(memberPath);
    if (safe === null) throw new Error(`the archive holds an unsafe path: ${memberPath}`);
    const rel = safe.split("/").slice(1).join("/");
    const budgetKey = rel === "" ? null : this.matchBudgetKey(rel);
    if (budgetKey !== null && !this.writtenRels.has(rel)) {
      if (type === "symlink" || type === "link") {
        throw new Error(`the archive holds a link at ${rel}; entries may not contain links`);
      }
      if (type === "file") {
        const total = (this.bytes.get(budgetKey) ?? 0) + size;
        if (total > this.limits.maxEntryBytes) throw new Error(`${budgetKey} is over ${this.limits.maxEntryBytes} bytes`);
        this.bytes.set(budgetKey, total);
        this.extractedBytes += size;
        if (this.extractedBytes > this.limits.maxExtractedBytes) {
          throw new Error(`extracted hub files exceed ${this.limits.maxExtractedBytes} bytes`);
        }
        this.currentMode = "file";
        this.currentRel = rel;
        this.currentChunks = [];
        this.currentSize = size;
        this.remainingData = size;
        this.remainingPad = pad;
        if (size === 0) {
          this.finishData();
          this.phase = "header";
        } else {
          this.phase = "data";
        }
        return;
      }
    }
    this.currentMode = "skip";
    this.remainingData = size;
    this.remainingPad = pad;
    this.phase = size > 0 ? "data" : pad > 0 ? "pad" : "header";
  }

  private finishData(): void {
    if (this.currentMode === "pax-global") {
      const records = paxRecords(Buffer.concat(this.currentChunks, this.currentSize));
      if (Object.hasOwn(records, "comment") && records.comment !== undefined) this.comment = records.comment;
    } else if (this.currentMode === "pax-next") {
      this.pending = paxRecords(Buffer.concat(this.currentChunks, this.currentSize));
    } else if (this.currentMode === "file") {
      const data = this.currentChunks.length === 1 ? this.currentChunks[0]! : Buffer.concat(this.currentChunks, this.currentSize);
      const target = path.resolve(this.baseDir, this.currentRel);
      if (target !== this.baseDir && !target.startsWith(`${this.baseDir}${path.sep}`)) {
        throw new Error(`the archive holds an unsafe path: ${this.currentRel}`);
      }
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, data);
      this.writtenRels.add(this.currentRel);
      if (this.onlySources === undefined) {
        const parts = this.currentRel.split("/");
        if (parts[0] === this.hubDirName && parts.length === 3 && parts[2] === "omega.hub.json") {
          try {
            const parsed = JSON.parse(data.toString("utf8")) as unknown;
            const source = parsed !== null && typeof parsed === "object" && Object.hasOwn(parsed, "source") ? (parsed as { source?: unknown }).source : undefined;
            if (typeof source === "string" && safeMemberPath(source) === source && !source.startsWith(`${this.hubDirName}/`)) {
              this.sources.add(source);
              const root = source.split("/")[0];
              if (root && this.skippedRoots.has(root)) this.missedSources.add(source);
            }
          } catch {
            // The validator reports a manifest that does not parse.
          }
        }
      }
    }
    this.currentMode = "skip";
    this.currentRel = "";
    this.currentSize = 0;
    this.currentChunks = [];
  }
}

async function runStreamPass(readable: Readable, extractor: TarStreamExtractor): Promise<void> {
  const gunzip = createGunzip({ chunkSize: STREAM_CHUNK_BYTES });
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      try {
        extractor.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        callback();
      } catch (error) {
        callback(error instanceof Error ? error : new Error(String(error)));
      }
    }
  });
  await pipeline(readable, gunzip, sink);
  extractor.end();
}

/**
 * Stream-extract `hub/**`, manifest `source` folders, and runner scripts from a gzipped tarball
 * stream into `into`, skipping unrelated files on the fly. Pass a stream factory `() => Readable`
 * so manifests referencing a `source` folder earlier in the archive can be recovered cleanly.
 */
export async function extractHubStream(
  source: Readable | (() => Readable),
  into: string,
  hubDirName = "hub",
  limits?: ExtractHubLimits
): Promise<{ commit?: string }> {
  const resolved = resolveLimits(limits);
  const extractor = new TarStreamExtractor(into, hubDirName, resolved);
  const open = typeof source === "function" ? source : () => source;
  await runStreamPass(open(), extractor);
  if (extractor.missedSources.size > 0 && typeof source === "function") {
    await runStreamPass(source(), extractor.forMissedSources());
  }
  return extractor.comment === undefined ? {} : { commit: extractor.comment };
}

/**
 * Extract `hub/**` and every `source` folder the entries name from a tarball into `into`. Throws on an
 * unsafe member, a link inside extracted trees, or an entry over 2 MB.
 */
export function extractHub(tarball: Buffer, into: string, hubDirName = "hub", limits?: ExtractHubLimits): { commit?: string } {
  const resolved = resolveLimits(limits);
  const raw = gunzipSync(tarball, { maxOutputLength: resolved.maxDecompressedBytes });
  const feed = (extractor: TarStreamExtractor) => {
    for (let offset = 0; offset < raw.length; offset += STREAM_CHUNK_BYTES) {
      extractor.push(raw.subarray(offset, Math.min(offset + STREAM_CHUNK_BYTES, raw.length)));
    }
    extractor.end();
  };
  const extractor = new TarStreamExtractor(into, hubDirName, resolved);
  feed(extractor);
  if (extractor.missedSources.size > 0) {
    feed(extractor.forMissedSources());
  }
  return extractor.comment === undefined ? {} : { commit: extractor.comment };
}

/** Parse `github:<owner>/<repo>@<ref>`. */
export function parseGithubFrom(value: string): { owner: string; repo: string; ref: string } | null {
  const match = /^github:([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)@([A-Za-z0-9._/-]+)$/.exec(value);
  return match ? { owner: match[1] ?? "", repo: match[2] ?? "", ref: match[3] ?? "" } : null;
}

async function downloadBoundedArchive(response: Response, url: string, destPath: string, maxBytes: number): Promise<void> {
  const maxMiB = Math.round(maxBytes / (1024 * 1024));
  const length = Number(response.headers?.get?.("content-length") ?? 0);
  if (Number.isFinite(length) && length > maxBytes) {
    throw new Error(`${url} is ${length} bytes, over the ${maxMiB} MiB limit for a hub archive`);
  }
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const fd = openSync(destPath, "w");
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new Error(`${url} is over the ${maxMiB} MiB limit for a hub archive`);
        }
        writeSync(fd, value);
      }
    } finally {
      closeSync(fd);
      reader.releaseLock();
    }
    return;
  }
  const body = Buffer.from(await response.arrayBuffer());
  if (body.length > maxBytes) throw new Error(`${url} is over the ${maxMiB} MiB limit for a hub archive`);
  writeFileSync(destPath, body);
}

/**
 * The source `--from` names (or the checkout when it is absent). A `github:` source needs no checkout:
 * an installed CLI passes `checkout` null and still reads the catalog.
 */
export async function resolveSource(from: string | undefined, checkout: HubCheckout | null, fetchImpl: typeof fetch = fetch): Promise<HubSource> {
  if (from === undefined || from === "checkout") {
    if (checkout === null) throw new Error(`there is no Omega checkout to read; name a source with --from ${githubHubSource()}`);
    return {
      root: checkout.repoRoot,
      hubDir: path.relative(checkout.repoRoot, checkout.hubDir) || "hub",
      label: "checkout",
      commit: checkoutCommit(checkout.repoRoot),
      cleanup: () => {}
    };
  }
  const github = parseGithubFrom(from);
  if (!github) throw new Error(`--from takes github:<owner>/<repo>@<sha-or-tag>, not "${from}"`);
  const url = `https://codeload.github.com/${github.owner}/${github.repo}/tar.gz/${github.ref}`;
  let response: Response;
  try {
    response = await fetchImpl(url);
  } catch (error) {
    throw new Error(`downloading ${github.owner}/${github.repo}@${github.ref} from codeload.github.com failed: ${describeFetchFailure(error, url)}. Check your network or proxy.`);
  }
  if (response.status === 404 || response.status === 401 || response.status === 403) {
    throw new Error(`${github.owner}/${github.repo}@${github.ref} could not be downloaded (HTTP ${response.status}): the repository is not public, or it has no branch, tag or commit named ${github.ref}.`);
  }
  if (!response.ok) throw new Error(`downloading ${url} failed: HTTP ${response.status}`);
  const into = mkdtempSync(path.join(os.tmpdir(), "omega-hub-source-"));
  const archivePath = path.join(os.tmpdir(), `omega-hub-archive-${randomUUID()}.tar.gz`);
  let succeeded = false;
  let cleaned = false;
  try {
    await downloadBoundedArchive(response, url, archivePath, MAX_ARCHIVE_BYTES);
    const { commit } = await extractHubStream(() => createReadStream(archivePath, { highWaterMark: STREAM_CHUNK_BYTES }), into);
    succeeded = true;
    return {
      root: into,
      hubDir: "hub",
      label: from,
      commit: commit ?? github.ref,
      cleanup: () => {
        if (cleaned) return;
        cleaned = true;
        rmSync(into, { recursive: true, force: true });
      }
    };
  } finally {
    rmSync(archivePath, { force: true });
    if (!succeeded) rmSync(into, { recursive: true, force: true });
  }
}
