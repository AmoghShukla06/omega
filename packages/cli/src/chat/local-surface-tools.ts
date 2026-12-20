/**
 * local-surface-tools.ts — the ONE seam every LOCAL surface builds its baseline toolkit from.
 *
 * `buildLocalSurfaceOrgans` (omega-runtime.ts) made the local surfaces share their COGNITION after
 * the GUI was found answering out of a runtime with no organs at all. It did not make them share
 * their TOOLKIT, and the same class of silent divergence survived there: measured on the clean
 * HEAD build, `omega chat` carried 41 tools and `omega web` carried 10. The GUI had no `web_search`
 * of any kind, so a research question that the terminal answers by searching, the browser surface
 * could only guess at — and nothing on either surface said so.
 *
 * The cause is a rule that lived in ONE surface instead of at a seam. `agent-platform-tools.ts`
 * attaches only capabilities gated on a key or a binary (Brave `web_search`, Playwright `browser_*`)
 * and, by its own contract, correctly attaches nothing when the box has no Brave key. The keyless
 * DuckDuckGo fallback that makes `web_search` work out of the box was then applied privately inside
 * `chat/tool-runtime.ts`, so it reached the terminal and nothing else.
 *
 * This module states the invariant once, as a function of the surface's own base toolkit:
 *
 *   A LOCAL surface always has exactly one `web_search`.
 *
 * "Exactly one" is the load-bearing half. Discovery already contributes a Brave-backed `web_search`
 * when the operator has a key, so a seam that unconditionally appended the keyless default would
 * hand the model two tools of the same name and let tool dispatch pick between them by position.
 * The keyless default therefore fills a GAP and never shadows a configured provider.
 *
 * What this seam deliberately does NOT do is invent a capability. It composes the caller's own base
 * tools and the caller's own discovery result; a surface that legitimately has no business searching
 * the web (an isolated benchmark arm whose allowlist excludes it) must not call this, and the
 * benchmark path in `chat/tool-runtime.ts` does not — its isolation filter is the authority there.
 */
import type { ToolDefinition } from "@omega/core";
import { createDefaultWebFetchPort, createDefaultWebSearchTool, createWebFetchManyTool, createWebFetchTool } from "@omega/core";
import { discoverPlatformAgentTools, type PlatformAgentTools } from "../agent-platform-tools.js";
import { createWorkspaceBrowserDownloadAcceptor } from "./browser-upload-attachments.js";
import { webFetchUserAgentFromEnv } from "./web-fetch-settings.js";

export const LOCAL_SURFACE_WEB_SEARCH_TOOL = "web_search";

export interface LocalSurfaceToolsOptions {
  /** Environment the keyless search provider resolves from. Defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Scoped private/fake-IP CIDRs for the native web fetch transport. */
  readonly webFetchAllowCidrs?: readonly string[];
  /** Workspace where approved browser downloads are stored. Omit to keep them as bounded session attachments. */
  readonly workspaceRoot?: string;
  /**
   * Pre-computed platform discovery. Injectable so a surface that already ran discovery does not run
   * it twice, and so tests can drive the seam without a network or a Playwright install.
   */
  readonly platform?: PlatformAgentTools;
  /**
   * Write-approval callback for `web_fetch` / `web_fetch_many` workspace artifact persistence.
   * Defaults to fail-closed (`false`) on non-interactive local surfaces (`omega web`) so fetched
   * remote bodies are never silently written into the workspace without approval.
   */
  readonly approveWebFetchArtifactWrite?: (info: { readonly path: string; readonly bytes: number; readonly contentType?: string; readonly url: string }) => Promise<boolean> | boolean;
  /** Optional fetch provider; otherwise OMEGA_FETCH_PROVIDER or native HTTP is used. */
  readonly fetchProvider?: string;
  /** Trusted transport seam shared by search and fetch provider adapters. */
  readonly fetchImpl?: Parameters<typeof createDefaultWebFetchPort>[0]["fetchImpl"];
}

export interface LocalSurfaceTools {
  readonly tools: ToolDefinition[];
  /** Human-readable lines describing what was attached or filled in, for operator-facing surfaces. */
  readonly notes: string[];
}

/**
 * Compose a local surface's baseline toolkit: its own base tools, plus discovered platform tools,
 * plus the keyless `web_search` when — and only when — nothing above already provides one.
 *
 * Order is preserved: the surface's own tools first, then discovery, then any gap fill, so a caller
 * reading the inventory sees its own toolkit unperturbed.
 */
export async function buildLocalSurfaceTools(
  baseTools: readonly ToolDefinition[],
  options: LocalSurfaceToolsOptions = {}
): Promise<LocalSurfaceTools> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? (await discoverPlatformAgentTools({
    env,
    ...(options.workspaceRoot !== undefined
      ? { acceptDownloadAttachment: createWorkspaceBrowserDownloadAcceptor(options.workspaceRoot) }
      : {})
  }));
  const tools: ToolDefinition[] = [...baseTools, ...platform.tools];
  const notes: string[] = [...platform.notes];

  if (!tools.some((tool) => tool.name === LOCAL_SURFACE_WEB_SEARCH_TOOL)) {
    // Keyless by construction (DuckDuckGo); `createDefaultWebSearchTool` always returns a tool named
    // `web_search`, and reports its own unavailability through the tool result rather than by
    // throwing — so a surface never loses the capability slot, only the answer.
    tools.push(createDefaultWebSearchTool({ env }));
    notes.push(
      `${LOCAL_SURFACE_WEB_SEARCH_TOOL}: enabled (keyless default; set OMEGA_BRAVE_API_KEY for Brave)`
    );
  }

  // Foraging's second action. Without it the agent can find a page and not read it.
  if (!tools.some((tool) => tool.name === "web_fetch")) {
    const resolvedFetch = createDefaultWebFetchPort({
      env,
      ...(options.fetchProvider === undefined ? {} : { preferred: options.fetchProvider }),
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      ...(options.webFetchAllowCidrs === undefined ? {} : { allowCidrs: options.webFetchAllowCidrs }),
      userAgent: webFetchUserAgentFromEnv(env),
    });
    const approveArtifactWrite = options.approveWebFetchArtifactWrite ?? (() => false);
    tools.push(createWebFetchTool(resolvedFetch.port, { approveArtifactWrite }));
    if (!tools.some((tool) => tool.name === "web_fetch_many")) {
      tools.push(createWebFetchManyTool(resolvedFetch.port, { approveArtifactWrite }));
    }
    notes.push(resolvedFetch.note);
  }

  return { tools, notes };
}
