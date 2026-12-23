/**
 * Standalone CLI module for Omega Multimodal Rich Memory (`omega memory multimodal ...`).
 *
 * Kept strictly standalone so compose can wire the 1-line subcommand registration cleanly
 * without overlapping `cli-main.ts` or any other Wave-11 lane.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_GEMINI_MULTIMODAL_MODEL,
  DEFAULT_OPENROUTER_MULTIMODAL_MODEL,
  FileSystemMediaVault,
  createGeminiMultimodalAdapters,
  createOpenRouterMultimodalAdapters,
  detectMediaMagic,
  hydrateMultimodalRecall,
  ingestMultimodalSource,
  searchMultimodalMemory,
  verifiablyEraseMultimodalMemory,
  type MediaVaultTenant,
  type MemoryScope,
  type MultimodalAdapterBundle,
  type MultimodalIngestOptions
} from "@omega/core";
import { openMemoryFile, requireWritableMemory } from "./project-memory-store.js";
import { requirePermittedModel } from "./model-policy.js";

const DEFAULT_STORE_PATH = ".omega/memory.json";
const DEFAULT_VAULT_DIR = ".omega/media-vault";
const VALID_SCOPES = new Set<MemoryScope>(["global", "org", "workspace", "agent", "user", "session"]);

export const MEMORY_MULTIMODAL_USAGE = [
  "omega memory multimodal — ingest, recall, hydrate, inspect, and cryptographically erase rich multimodal memory",
  "",
  "Commands:",
  "  omega memory multimodal inspect <file> [--json]",
  "  omega memory multimodal ingest <file> --scope <scope> [--workspace <id>] [--org <id>] [--user <id>] [--agent <id>] [--session <id>] [--id <docId>] [--actor <actor>] [--supersedes-doc <id>] [--store <path>] [--vault <dir>] [--json]",
  "  omega memory ingest <file> --scope <scope> [--workspace <id>] [--org <id>] [--store <path>] [--vault <dir>] [--json]  (shorthand for multimodal ingest)",
  "  omega memory multimodal recall <query> --scope <scope> [--workspace <id>] [--org <id>] [--limit <n>] [--hydrate] [--multimodal] [--store <path>] [--vault <dir>] [--json]",
  "  omega memory multimodal erase <recordId...> --scope <scope> [--workspace <id>] [--org <id>] [--store <path>] [--vault <dir>] [--json]"
].join("\n");

export interface MemoryMultimodalCommandIo {
  readonly stdout: {
    write(chunk: string): unknown;
  };
}

export interface MemoryMultimodalCommandDeps {
  readonly adapters?: MultimodalAdapterBundle;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === flag) return args[i + 1];
    if (arg?.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  return undefined;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function positionalArgs(args: readonly string[]): string[] {
  const valueFlags = new Set([
    "--scope",
    "--workspace",
    "--org",
    "--user",
    "--agent",
    "--session",
    "--id",
    "--actor",
    "--title",
    "--supersedes-doc",
    "--store",
    "--vault",
    "--limit",
    "--model"
  ]);
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (valueFlags.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("--")) {
      continue;
    }
    out.push(arg);
  }
  return out;
}

function parseTenantFromArgs(args: readonly string[]): MediaVaultTenant {
  const rawScope = (flagValue(args, "--scope") ?? "workspace") as MemoryScope;
  if (!VALID_SCOPES.has(rawScope)) {
    throw new Error(`Invalid --scope "${rawScope}". Expected one of: global, org, workspace, agent, user, session.`);
  }
  const orgId = flagValue(args, "--org");
  const workspaceId = flagValue(args, "--workspace");
  const ownerId = flagValue(args, "--user");
  const agentId = flagValue(args, "--agent");
  const sessionId = flagValue(args, "--session");
  return {
    scope: rawScope,
    ...(orgId !== undefined ? { orgId } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(ownerId !== undefined ? { ownerId } : {}),
    ...(agentId !== undefined ? { agentId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {})
  };
}

/** `fetch`, once the managed policy permits the model. Asked per call: a text file is ingested without one. */
function permittedFetch(env: NodeJS.ProcessEnv, model: string, provider: string): (input: string, init?: RequestInit) => Promise<Response> {
  return async (input, init) => {
    requirePermittedModel(env, model, provider);
    return globalThis.fetch(input, init);
  };
}

function resolveAdaptersFromEnv(
  args: readonly string[],
  deps: MemoryMultimodalCommandDeps
): MultimodalAdapterBundle | undefined {
  if (deps.adapters !== undefined) return deps.adapters;
  const env = deps.env ?? process.env;
  const model = flagValue(args, "--model");
  const geminiKey = env.GEMINI_API_KEY ?? env.GOOGLE_API_KEY;
  if (typeof geminiKey === "string" && geminiKey.trim().length > 0) {
    return createGeminiMultimodalAdapters({
      fetch: permittedFetch(env, model ?? DEFAULT_GEMINI_MULTIMODAL_MODEL, "google"),
      apiKey: geminiKey.trim(),
      ...(model !== undefined ? { model } : {})
    });
  }
  const openRouterKey = env.OPENROUTER_API_KEY;
  if (typeof openRouterKey === "string" && openRouterKey.trim().length > 0) {
    return createOpenRouterMultimodalAdapters({
      fetch: permittedFetch(env, model ?? DEFAULT_OPENROUTER_MULTIMODAL_MODEL, "openrouter"),
      apiKey: openRouterKey.trim(),
      ...(model !== undefined ? { model } : {})
    });
  }
  return {
    visionExtractor: {
      id: "omega-local-metadata-vision",
      async extractImage(input) {
        const name = input.filename ?? input.uri ?? "image";
        return {
          extractedText: `Visual artifact ${name} (${input.mediaType}, ${input.bytes.byteLength} bytes).`,
          visualDescription: `Magic-verified ${input.mediaType} stored in FileSystemMediaVault (${input.bytes.byteLength} bytes).`,
          layoutCaption: `${name} (${input.mediaType})`
        };
      }
    },
    audioTranscriber: {
      id: "omega-local-metadata-audio",
      async transcribeAudio(input) {
        const name = input.filename ?? input.uri ?? "audio";
        return {
          summary: `Audio artifact ${name} (${input.mediaType}, ${input.bytes.byteLength} bytes).`,
          segments: [
            {
              startMs: 0,
              endMs: 1000,
              text: `Magic-verified audio artifact ${name} (${input.mediaType}, ${input.bytes.byteLength} bytes) stored in MediaVault.`
            }
          ]
        };
      }
    },
    videoAnalyzer: {
      id: "omega-local-metadata-video",
      async analyzeVideo(input) {
        const name = input.filename ?? input.uri ?? "video";
        return {
          summary: `Video artifact ${name} (${input.mediaType}, ${input.bytes.byteLength} bytes).`,
          scenes: [
            {
              startMs: 0,
              endMs: 1000,
              visualSummary: `Magic-verified video artifact ${name} (${input.mediaType}, ${input.bytes.byteLength} bytes) stored in MediaVault.`
            }
          ]
        };
      }
    }
  };
}

/** Execute `omega memory multimodal <subcommand> ...`. */
export async function memoryMultimodalCommand(
  args: readonly string[],
  io: MemoryMultimodalCommandIo = { stdout: process.stdout },
  deps: MemoryMultimodalCommandDeps = {}
): Promise<number> {
  const subcommand = args[0];
  if (subcommand === undefined || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
    io.stdout.write(`${MEMORY_MULTIMODAL_USAGE}\n`);
    return 0;
  }

  const rest = args.slice(1);
  if (hasFlag(rest, "--help") || hasFlag(rest, "-h")) {
    io.stdout.write(`${MEMORY_MULTIMODAL_USAGE}\n`);
    return 0;
  }
  const asJson = hasFlag(rest, "--json");

  if (subcommand === "inspect") {
    const filePath = positionalArgs(rest)[0];
    if (filePath === undefined) {
      throw new Error("Usage: omega memory multimodal inspect <file> [--json]");
    }
    const resolved = path.resolve(filePath);
    const buf = await readFile(resolved);
    const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    const detected = detectMediaMagic(bytes, { filename: path.basename(resolved) });
    const result = {
      path: resolved,
      byteLength: bytes.byteLength,
      detected: detected ?? null
    };
    if (asJson) {
      io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (detected !== undefined) {
      io.stdout.write(
        `${path.basename(resolved)}: ${detected.modality}/${detected.format} (${detected.mediaType}, ${bytes.byteLength} bytes, magic-verified)\n`
      );
    } else {
      io.stdout.write(`${path.basename(resolved)}: unrecognized binary / plain text (${bytes.byteLength} bytes)\n`);
    }
    return 0;
  }

  const storePath = flagValue(rest, "--store") ?? DEFAULT_STORE_PATH;
  const vaultDir = flagValue(rest, "--vault") ?? DEFAULT_VAULT_DIR;
  const store = openMemoryFile(storePath);
  const vault = new FileSystemMediaVault(vaultDir);
  const tenant = parseTenantFromArgs(rest);

  if (subcommand === "ingest" || subcommand === "erase") requireWritableMemory(store);
  if (subcommand === "ingest") {
    const filePath = positionalArgs(rest)[0];
    if (filePath === undefined) {
      throw new Error("Usage: omega memory multimodal ingest <file> --scope <scope> [--workspace <id>] ...");
    }
    const resolved = path.resolve(filePath);
    const buf = await readFile(resolved);
    const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    const filename = path.basename(resolved);
    const docId = flagValue(rest, "--id") ?? `mm:${filename}`;
    const actor = flagValue(rest, "--actor") ?? "cli:multimodal";
    const title = flagValue(rest, "--title");
    const supersedesDoc = flagValue(rest, "--supersedes-doc");
    const adapters = resolveAdaptersFromEnv(rest, deps);

    const ingestOptions: MultimodalIngestOptions = {
      store,
      vault,
      indexEmbeddedOfficeMedia: hasFlag(rest, "--index-embedded-media"),
      ...(adapters !== undefined
        ? {
            visionExtractor: adapters.visionExtractor,
            audioTranscriber: adapters.audioTranscriber,
            videoAnalyzer: adapters.videoAnalyzer
          }
        : {})
    };

    const receipt = await ingestMultimodalSource(
      {
        uri: pathToFileURL(resolved).href,
        filename,
        bytes
      },
      {
        id: docId,
        binding: tenant,
        actor,
        ...(title !== undefined ? { title } : {}),
        ...(supersedesDoc !== undefined ? { supersedesDocumentId: supersedesDoc } : {})
      },
      ingestOptions
    );

    if (asJson) {
      io.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
    } else {
      io.stdout.write(
        [
          `Ingested ${filename} (${receipt.modality}/${receipt.sourceFormat})`,
          `  Document:  ${receipt.documentId}`,
          `  Records:   ${receipt.recordIds.length} (${receipt.chunkCount} chunk(s), ${receipt.segmentCount} unit(s))`,
          ...(receipt.artifactRef !== undefined ? [`  Artifact:  ${receipt.artifactRef}`] : []),
          ...(receipt.ocrFallbackUsed ? [`  OCR:       enabled (scanned PDF fallback)`] : []),
          ...(receipt.supersededRecordIds.length > 0 ? [`  Superseded: ${receipt.supersededRecordIds.length} prior record(s)`] : [])
        ].join("\n") + "\n"
      );
    }
    return 0;
  }

  if (subcommand === "recall") {
    const queryText = positionalArgs(rest).join(" ").trim();
    if (queryText.length === 0) {
      throw new Error("Usage: omega memory multimodal recall <query> --scope <scope> [--workspace <id>] ...");
    }
    const rawLimit = flagValue(rest, "--limit");
    const limit = rawLimit !== undefined ? Math.max(1, Number.parseInt(rawLimit, 10) || 10) : 10;
    const hits = await searchMultimodalMemory(
      store,
      { text: queryText, scopes: [tenant.scope], limit },
      { tenant, limit }
    );
    const hydrate = hasFlag(rest, "--hydrate") || hasFlag(rest, "--multimodal");
    const hydrated = hydrate
      ? await hydrateMultimodalRecall(hits, {
          vault,
          tenant,
          supportsMultimodalInput: hasFlag(rest, "--multimodal")
        })
      : undefined;

    if (asJson) {
      io.stdout.write(`${JSON.stringify({ hits, ...(hydrated !== undefined ? { hydrated } : {}) }, null, 2)}\n`);
    } else if (hits.length === 0) {
      io.stdout.write("No matching multimodal memories found.\n");
    } else {
      const lines = hits.map(
        (h, idx) =>
          `${idx + 1}. [${h.modality}] ${h.citation} (score=${h.fusedScore.toFixed(4)})\n   ${h.record.content.replace(/\s+/g, " ").slice(0, 180)}`
      );
      if (hydrated !== undefined) {
        lines.push(`Hydrated visual blocks: ${hydrated.hydratedVisualCount} (${hydrated.hydratedTotalBytes} bytes)`);
      }
      io.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  }

  if (subcommand === "erase") {
    const recordIds = positionalArgs(rest);
    if (recordIds.length === 0) {
      throw new Error("Usage: omega memory multimodal erase <recordId...> --scope <scope> [--workspace <id>] ...");
    }
    const receipt = await verifiablyEraseMultimodalMemory(store, vault, tenant, recordIds, {
      verifyAttempts: 2,
      verifyRetryDelayMs: 10
    });
    if (asJson) {
      io.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
    } else {
      io.stdout.write(
        [
          `Cryptographically erased ${recordIds.length} record(s) (verified=${receipt.allVerified})`,
          `  Vault blobs erased:   ${receipt.vaultErasure.erasedArtifactRefs.length}`,
          `  Vault blobs retained: ${receipt.vaultErasure.retainedArtifactRefs.length}`,
          ...(receipt.vaultErasure.unerasedArtifactRefs ?? []).map((ref) => `  Vault blob NOT erased (its metadata names another tenant or cannot be read): ${ref}`)
        ].join("\n") + "\n"
      );
    }
    return receipt.allVerified ? 0 : 1;
  }

  throw new Error(`Unknown multimodal subcommand "${subcommand}". Run with --help for usage.`);
}
