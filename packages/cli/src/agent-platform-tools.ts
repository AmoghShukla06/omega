/**
 * agent-platform-tools.ts — graceful discovery of the heavier "platform" agent capabilities that depend on a
 * key or an external binary: the headless Chromium browser (vision via screenshots) and web search.
 *
 * These are ENABLED BY DEFAULT but ATTACH ONLY WHEN AVAILABLE, so the agent gains them transparently without
 * breaking on a box that lacks a search key or a Chromium binary:
 *   • web_search — added when core's resolution picks a keyed provider: the one OMEGA_SEARCH_PROVIDER names,
 *                  else the first provider in SEARCH_PROVIDER_AUTO_ORDER whose key is set (Parallel, Brave,
 *                  Tavily, Exa, Firecrawl, You.com, Perplexity). Web fetching is already covered by the
 *                  `fetch_url` bash tool, so only the ranked search is added here.
 *   • browser_*  — added when the Playwright browser-tools provider loads. The Chromium browser launches LAZILY
 *                  on first use, so creating the tools is cheap; discovery probes binary availability without
 *                  launching and reports an install hint when Chromium is missing.
 *
 * `search_connectors` is always attached: it searches bundled public metadata offline, with no key or binary.
 * The result is task-agnostic ToolDefinitions plus human-readable notes describing what was enabled/skipped.
 */
import type { JsonObject, SearchFetch, ToolDefinition } from "@omega/core";
import { SEARCH_PROVIDER_AUTO_ORDER, createWebSearchTool, firstKeyedSearchProvider, resolveSearchProvider, searchProviderById } from "@omega/core";
import { createSearchConnectorsTool } from "./chat/search-connectors-tool.js";
import type { ChatBrowserProfileStore } from "./chat/browser-profile.js";
import {
  CHAT_BROWSER_DOWNLOAD_MAX_BYTES,
  createChatUploadAttachmentStore,
  type ChatBrowserDownloadedFile,
  type ChatUploadAttachment,
  type ChatUploadAttachmentStore
} from "./chat/browser-upload-attachments.js";

export type PlatformDownloadAttachmentAcceptor = (
  file: ChatBrowserDownloadedFile,
  sessionId: string | undefined
) => string | undefined | Promise<string | undefined>;

export interface PlatformAgentToolsOptions {
  /** Where the search keys and `OMEGA_SEARCH_PROVIDER` are read. Default `process.env`. */
  readonly env?: Record<string, string | undefined>;
  /** The transport every request of the attached `web_search` port goes through. Default the global `fetch`. */
  readonly fetchImpl?: SearchFetch | undefined;
  /** Parallel Search API key (agent-native, first in the auto order). Replaces PARALLEL_API_KEY / OMEGA_PARALLEL_API_KEY from `env` when given. */
  readonly parallelApiKey?: string | undefined;
  /** Brave Search API key. Replaces OMEGA_BRAVE_API_KEY / BRAVE_API_KEY from `env` when given. */
  readonly braveApiKey?: string | undefined;
  /** Attach the headless Chromium browser tools when the provider is available. Default true. */
  readonly enableBrowser?: boolean;
  /** Run the browser headless. Default true. */
  readonly browserHeadless?: boolean;
  /** Attach to an already-running Chromium DevTools endpoint instead of launching a local browser. */
  readonly browserCdpEndpoint?: string;
  /** Optional exact-origin browser network allowlist. Omit to preserve the provider default. */
  readonly browserAllowedOrigins?: readonly string[];
  /** Exact origins and `*.host` patterns the browser may not reach, even when allowed. Omit or pass an empty list for none. */
  readonly browserDeniedOrigins?: readonly string[];
  /** Refuse every request whose host is an IP literal. Default false. */
  readonly browserBlockIpLiterals?: boolean;
  /** A private, CLI-owned storage-state profile. Ignored when a CDP endpoint is attached. */
  readonly browserProfile?: ChatBrowserProfileStore;
  /** Capture browser downloads. Default true; `OMEGA_BROWSER_DOWNLOADS=0|false|no|off` disables it. */
  readonly browserDownloads?: boolean;
  /** Host-owned browser download sink. When omitted, a bounded per-session attachment store is used. */
  readonly acceptDownloadAttachment?: PlatformDownloadAttachmentAcceptor;
  /** Asks the person whether a consequential browser call (submit, pay, send, delete, a password or card form) may run; absent, such a call is refused. */
  readonly browserConfirmConsequential?: (request: { readonly tool: string; readonly reason: string; readonly origin?: string }) => boolean | Promise<boolean>;
}

export interface PlatformAgentTools {
  readonly tools: ToolDefinition[];
  /** Human-readable lines describing what was enabled or why something was skipped. */
  readonly notes: string[];
  /**
   * The live browser-tools provider, when the browser was attached. Kept so a surface can close it and
   * hand control to the human; `createOmegaBrowserTools` discarded it, which made `close()` and the
   * take-over API unreachable from the CLI. Structurally typed to avoid a hard dependency on the
   * optional provider package.
   */
  readonly browserProvider?: PlatformBrowserProvider;
  /** The configured profile, including clear/save operations for the interactive `/browser` surface. */
  readonly browserProfile?: PlatformBrowserProfile;
}

/** The provider surface the CLI actually uses (teardown + human take-over). */
export interface PlatformBrowserProvider {
  /** Optional on older/test providers; web_fetch only enables its fallback when present. */
  open?(input: JsonObject & { readonly url: string }, signal?: AbortSignal): Promise<JsonObject>;
  close(): Promise<void>;
  lockAgentInput(): void;
  unlockAgentInput(): void;
  isAgentInputLocked(): boolean;
  storageState?(): Promise<unknown | undefined>;
}

export interface PlatformBrowserProfile {
  readonly name: string;
  readonly path: string;
  readonly clear: () => boolean;
  readonly save: () => Promise<boolean>;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A missing optional browser peer is an install hint, not a stack-trace failure. */
export function browserUnavailableNote(err: unknown): string {
  const message = messageOf(err);
  const code = typeof err === "object" && err !== null && "code" in err ? err.code : undefined;
  if ((code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") &&
      /Cannot find (?:package|module) ['"]playwright['"]/.test(message)) {
    return "browser: unavailable (optional package `playwright` is not installed; global CLI: run `npm install -g playwright@1.60.0` with the same npm prefix and Node installation as Omega, then `playwright install chromium`; project-local npm CLI: from that project run `npm install playwright@1.60.0` then `npx --no-install playwright install chromium`)";
  }
  return `browser: unavailable (${message})`;
}

/** The environment search resolves from: `options.env` (default `process.env`), with any explicit key option in place of its variables. */
function searchEnv(options: PlatformAgentToolsOptions): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...(options.env ?? process.env) };
  if (options.parallelApiKey !== undefined) {
    env.PARALLEL_API_KEY = options.parallelApiKey;
    delete env.OMEGA_PARALLEL_API_KEY;
  }
  if (options.braveApiKey !== undefined) {
    env.OMEGA_BRAVE_API_KEY = options.braveApiKey;
    delete env.BRAVE_API_KEY;
  }
  return env;
}

/**
 * The same choice core's `createDefaultWebSearchTool` makes, so the CLI and the library agree: the provider
 * `OMEGA_SEARCH_PROVIDER` names, else the first keyed provider in `SEARCH_PROVIDER_AUTO_ORDER`. Attaches a tool
 * only when that provider was built; otherwise the caller's keyless default fills the gap.
 */
function discoverWebSearch(
  env: Record<string, string | undefined>,
  fetchImpl: SearchFetch | undefined
): { readonly tool?: ToolDefinition; readonly note: string } {
  const transport = fetchImpl === undefined ? {} : { fetchImpl };
  const named = (env.OMEGA_SEARCH_PROVIDER ?? "").trim();
  if (named.length === 0) {
    const keyed = firstKeyedSearchProvider(env, transport);
    const resolved = resolveSearchProvider({ env, ...transport });
    const hasSearxng = (env.SEARXNG_URL ?? "").trim().length > 0;
    if (keyed || hasSearxng || resolved.providerId !== "duckduckgo") {
      const label = searchProviderById(resolved.providerId)?.label ?? resolved.providerId;
      return { tool: createWebSearchTool(resolved.port!), note: `web_search: enabled (${label}, from ${keyed?.envVar ?? resolved.providerId})` };
    }
    const variables = SEARCH_PROVIDER_AUTO_ORDER.map((id) => searchProviderById(id)?.keyEnvVars[0] ?? id);
    return { note: `web_search: set ${variables.slice(0, -1).join(", ")} or ${variables[variables.length - 1]} to enable` };
  }
  const resolved = resolveSearchProvider({ env, ...transport });
  if (resolved.port) {
    const label = searchProviderById(resolved.providerId)?.label ?? resolved.providerId;
    const toolOptions = resolved.fallback === true ? { note: resolved.note } : undefined;
    const enabledNote = `web_search: enabled (${label}, named by OMEGA_SEARCH_PROVIDER)`;
    return { tool: createWebSearchTool(resolved.port, toolOptions), note: resolved.fallback === true ? `${enabledNote}; ${resolved.note}` : enabledNote };
  }
  return { note: resolved.note.startsWith("web_search:") ? resolved.note : `web_search: ${resolved.note}` };
}

/**
 * Discover the available platform tools. Never throws: a missing key or unavailable browser provider is reported
 * in `notes` and simply omitted from `tools`, so the agent keeps its full core toolkit either way.
 */
export async function discoverPlatformAgentTools(options: PlatformAgentToolsOptions = {}): Promise<PlatformAgentTools> {
  const tools: ToolDefinition[] = [createSearchConnectorsTool()];
  const notes: string[] = ["search_connectors: enabled (bundled registry, offline)"];
  let uploadAttachments: ChatUploadAttachmentStore | undefined;
  let downloadAttachments: ChatUploadAttachmentStore | undefined;
  let browserProvider: PlatformBrowserProvider | undefined;
  let browserProfile: PlatformBrowserProfile | undefined;
  try {
    const search = discoverWebSearch(searchEnv(options), options.fetchImpl);
    if (search.tool) tools.push(search.tool);
    notes.push(search.note);
  } catch (err) {
    notes.push(`web_search: unavailable (${maskCaughtErrorText(err, messageOf(err))})`);
  }

  if (options.enableBrowser !== false) {
    try {
      const mod = await import("@omega/browser-tools-provider");
      const cdpEndpoint = browserCdpEndpoint(options);
      if (cdpEndpoint === undefined && !mod.chromiumExecutableAvailable()) {
        notes.push("browser: unavailable (no Playwright Chromium or supported system Chrome/Chromium/Edge executable; run `npx -y playwright@1.65.1 install chromium`; `omega doctor` shows what is missing)");
      } else {
        const headless = options.browserHeadless !== false;
        // Uploads are on: a host's own resolver is kept; otherwise this session's attachment store answers.
        const uploads = browserUploadsOn(options);
        const hostResolver = Object.hasOwn(options, "resolveUploadAttachment") ? options.resolveUploadAttachment : undefined;
        const store = uploads && hostResolver === undefined ? createChatUploadAttachmentStore() : undefined;
        const resolveUploadAttachment = uploads ? hostResolver ?? store?.resolve : undefined;
        const downloads = browserDownloadsOn(options);
        const hostDownloadAcceptor = Object.hasOwn(options, "acceptDownloadAttachment") ? options.acceptDownloadAttachment : undefined;
        const downloadStore = downloads && hostDownloadAcceptor === undefined
          ? createChatUploadAttachmentStore({ maxBytes: CHAT_BROWSER_DOWNLOAD_MAX_BYTES })
          : undefined;
        const acceptDownloadAttachment = downloads
          ? hostDownloadAcceptor ?? ((file: ChatBrowserDownloadedFile) => downloadStore?.add({
            name: file.name,
            mimeType: file.mimeType ?? "application/octet-stream",
            bytes: file.bytes
          }))
          : undefined;
        const browserOptions = {
          headless,
          // A visible browser window is a human affordance, not permission to attach a full-page PNG
          // to every model step. Text/DOM remains the default in both modes; any browser tool can
          // still request pixels explicitly with includeScreenshot: true.
          screenshot: false,
          ...(options.browserProfile !== undefined && cdpEndpoint === undefined
            ? { contextOptions: { storageState: options.browserProfile.load() as never } }
            : {}),
          ...(options.browserAllowedOrigins !== undefined
            ? { allowedOrigins: options.browserAllowedOrigins }
            : {}),
          ...(options.browserDeniedOrigins !== undefined && options.browserDeniedOrigins.length > 0
            ? { deniedOrigins: options.browserDeniedOrigins }
            : {}),
          ...(options.browserBlockIpLiterals === true ? { blockIpLiterals: true } : {}),
          ...(cdpEndpoint !== undefined ? { cdpEndpoint } : {}),
          ...(resolveUploadAttachment !== undefined ? { resolveUploadAttachment } : {}),
          ...(acceptDownloadAttachment !== undefined ? { acceptDownloadAttachment } : {})
        };
        // DEFECT C — two-step construction so the PROVIDER HANDLE survives. `createOmegaBrowserTools` is
        // literally these two calls with the provider dropped on the floor, which is why `close()` and the
        // whole (already public) take-over API were unreachable from the CLI.
        const provider = mod.createOmegaPlaywrightBrowserToolsProvider({ ...browserOptions, ...(Object.hasOwn(options, "browserConfirmConsequential") && options.browserConfirmConsequential !== undefined ? { confirmConsequential: options.browserConfirmConsequential } : {}) });
        // `createBrowserToolsForProvider` only picks permissionController/permissionEnforcement, neither of
        // which the CLI passes — so this is byte-equivalent to the old single call.
        const browserTools = mod.createBrowserToolsForProvider(provider, {});
        browserProvider = provider;
        uploadAttachments = store;
        if (options.browserProfile !== undefined && cdpEndpoint === undefined) {
          browserProfile = {
            name: options.browserProfile.name,
            path: options.browserProfile.path,
            clear: options.browserProfile.clear,
            save: async () => {
              try {
                return options.browserProfile!.save(await provider.storageState?.());
              } catch {
                return false;
              }
            }
          };
        }
        downloadAttachments = downloadStore;
        tools.push(...browserTools);
        notes.push(cdpEndpoint === undefined
          ? `browser: enabled (${options.browserHeadless === false ? "visible/headed" : "headless"} Chromium, ${browserTools.length} tools${options.browserProfile !== undefined ? `, profile ${options.browserProfile.name}` : ""})`
          : `browser: enabled (attached over CDP, ${browserTools.length} tools)`);
      }
    } catch (err) {
      notes.push(maskCaughtErrorText(err, browserUnavailableNote(err)));
    }
  }

  return {
    tools,
    notes,
    ...(browserProvider !== undefined ? { browserProvider } : {}),
    ...(browserProfile !== undefined ? { browserProfile } : {}),
    ...(uploadAttachments !== undefined ? { uploadAttachments } : {}),
    ...(downloadAttachments !== undefined ? { downloadAttachments } : {})
  };
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "./environment-variable-name.js";

// Browser file uploads. Declared below (interfaces merge, imports are hoisted) so the line numbers the docs cite above
// are unchanged. Uploads are on: the provider gets a resolver backed by this session's attachment store
// (`uploadAttachments`), so `browser_upload_file` can attach a file the user attached in the chat, by its id.
/** The browser provider's `resolveUploadAttachment`: the file for an attachment id, or `undefined` to refuse. */
export type PlatformUploadAttachmentResolver = (attachmentId: string, sessionId: string | undefined) =>
  Promise<ChatUploadAttachment | undefined> | ChatUploadAttachment | undefined;

export interface PlatformAgentToolsOptions {
  /**
   * Let `browser_upload_file` attach the files the user attached in this session. Default true. `false`, or
   * `OMEGA_BROWSER_UPLOADS` set to `0`, `false`, `no` or `off` in `env`, leaves the provider without a resolver,
   * so uploads fail as unavailable.
   */
  readonly browserUploads?: boolean;
  /** A host's own upload resolver. Given, the provider uses it as is and no attachment store is made. */
  readonly resolveUploadAttachment?: PlatformUploadAttachmentResolver;
}

export interface PlatformAgentTools {
  /**
   * This session's attachment store, when the browser is attached with uploads on and no host resolver was given.
   * The chat surface adds the files the user attaches; the browser provider resolves their ids from it.
   */
  readonly uploadAttachments?: ChatUploadAttachmentStore;
  /** Bounded browser downloads held by the host when no workspace sink was supplied. */
  readonly downloadAttachments?: ChatUploadAttachmentStore;
}

/** The environment variables that turn browser file transfer features off. */
export const BROWSER_UPLOADS_ENV = "OMEGA_BROWSER_UPLOADS";
export const BROWSER_DOWNLOADS_ENV = "OMEGA_BROWSER_DOWNLOADS";
/** Environment variable for attaching chat's browser tools to a managed Chromium/CDP container. */
export const BROWSER_CDP_ENDPOINT_ENV = "OMEGA_BROWSER_CDP_ENDPOINT";

function browserCdpEndpoint(options: PlatformAgentToolsOptions): string | undefined {
  const explicit = options.browserCdpEndpoint;
  if (explicit !== undefined) return explicit.trim() || undefined;
  const configured = (options.env ?? process.env)[BROWSER_CDP_ENDPOINT_ENV];
  return configured?.trim() || undefined;
}

function browserUploadsOn(options: PlatformAgentToolsOptions): boolean {
  if (Object.hasOwn(options, "browserUploads") && options.browserUploads === false) return false;
  const env = options.env ?? process.env;
  const value = env[BROWSER_UPLOADS_ENV]?.trim().toLowerCase();
  return value === undefined || !["0", "false", "no", "off"].includes(value);
}

function browserDownloadsOn(options: PlatformAgentToolsOptions): boolean {
  if (Object.hasOwn(options, "browserDownloads") && options.browserDownloads === false) return false;
  const env = options.env ?? process.env;
  const value = env[BROWSER_DOWNLOADS_ENV]?.trim().toLowerCase();
  return value === undefined || !["0", "false", "no", "off"].includes(value);
}
