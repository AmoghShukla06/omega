/**
 * Independent web_fetch provider selection.
 *
 * Search and fetch solve different parts of web research, so fetch must not inherit the
 * search provider choice. Native HTTP is the safe, zero-config default. Firecrawl uses the
 * existing core site loader when selected and falls back to native HTTP if its service fails.
 */
import { assertPublicHttpUrl } from "./public-url-guard.js";
import { loadFirecrawl, type FirecrawlFetch } from "./web-site-loaders.js";
import { createHttpWebFetchPort, type WebFetchPort, type WebPage } from "./web-research.js";
type NativeWebFetchOptions = NonNullable<Parameters<typeof createHttpWebFetchPort>[0]>;
/** The fetch a `web_fetch` provider sends its requests with. */
export type WebFetchProviderFetch = NonNullable<NativeWebFetchOptions["fetchImpl"]>;
/** Optional browser reader the native transport falls back to for JavaScript shells and consent walls. */
export type WebFetchProviderBrowserOpen = NativeWebFetchOptions["browserOpen"];
/** A `web_fetch` provider: its id, whether it needs a key, and how it builds its reader. */
export interface WebFetchProviderEntry {
  readonly id: string;
  readonly label: string;
  readonly needsKey: boolean;
  readonly keyEnvVars: readonly string[];
  readonly createPort: (options: {
    readonly env: Record<string, string | undefined>;
    readonly fetchImpl?: WebFetchProviderFetch;
    readonly browserOpen?: WebFetchProviderBrowserOpen;
    readonly allowCidrs?: readonly string[];
    readonly userAgent?: string;
  }) => WebFetchPort | null;
}
/** The `web_fetch` provider in use, with a note when the requested one was not available. */
export interface ResolvedWebFetchProvider {
  readonly providerId: string;
  readonly port: WebFetchPort;
  readonly note: string;
  readonly fallback?: true;
  readonly requested?: true;
}

const NATIVE_ID = "native";
const FIRECRAWL_ID = "firecrawl";

function readEnvKey(env: Record<string, string | undefined>, names: readonly string[]): string {
  for (const name of names) {
    const value = (env[name] ?? "").trim();
    if (value.length > 0) return value;
  }
  return "";
}

function fallbackTitle(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.hostname + (parsed.pathname === "/" ? "" : parsed.pathname);
  } catch {
    return url;
  }
}

function pageFromFirecrawl(
  url: string,
  page: { pageContent: string; metadata: Record<string, unknown> },
  maxChars: number,
): WebPage {
  const source = typeof page.metadata.source === "string" ? page.metadata.source : url;
  const title =
    typeof page.metadata.title === "string" ? page.metadata.title : fallbackTitle(source);
  const text = page.pageContent;
  return {
    url: source,
    title,
    text: text.slice(0, maxChars),
    truncated: text.length > maxChars,
    contentType: "text/markdown",
    rawBody: text,
  };
}

function createNativePort(options: {
  readonly env: Record<string, string | undefined>;
  readonly fetchImpl?: WebFetchProviderFetch;
  readonly browserOpen?: WebFetchProviderBrowserOpen;
  readonly allowCidrs?: readonly string[];
  readonly userAgent?: string;
}): WebFetchPort {
  return createHttpWebFetchPort({
    env: options.env,
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    ...(options.browserOpen === undefined ? {} : { browserOpen: options.browserOpen }),
    ...(options.allowCidrs === undefined ? {} : { allowCidrs: options.allowCidrs }),
    ...(options.userAgent === undefined ? {} : { userAgent: options.userAgent }),
  });
}

function createFirecrawlPort(
  apiKey: string,
  native: WebFetchPort,
  fetchImpl?: WebFetchProviderFetch,
): WebFetchPort {
  // Firecrawl's loader and the native reader share the same trusted test/embedding transport.
  const firecrawlFetch = fetchImpl as unknown as FirecrawlFetch | undefined;
  return {
    id: FIRECRAWL_ID,
    async fetchPage(url, opts) {
      try {
        await assertPublicHttpUrl(url, { resolveDns: true });
        const maxChars = Math.max(200, Math.min(200_000, opts?.maxChars ?? 8000));
        const documents = await loadFirecrawl(url, {
          apiKey,
          mode: "scrape",
          onlyMainContent: true,
          maxChars,
          ...(firecrawlFetch === undefined ? {} : { fetch: firecrawlFetch }),
        });
        const document = documents[0];
        if (document === undefined || document.pageContent.trim() === "") {
          throw new Error("Firecrawl returned no readable content");
        }
        return pageFromFirecrawl(url, document, maxChars);
      } catch {
        // Provider outages, quota errors, malformed responses and empty pages should not make
        // web_fetch unusable. The native reader remains the deterministic fallback.
        return native.fetchPage(url, opts);
      }
    },
  };
}
/** Every `web_fetch` provider, the native reader first. */
export const WEB_FETCH_PROVIDERS: readonly WebFetchProviderEntry[] = [
  {
    id: NATIVE_ID,
    label: "Native HTTP",
    needsKey: false,
    keyEnvVars: [],
    createPort(options) {
      return createNativePort(options);
    },
  },
  {
    id: FIRECRAWL_ID,
    label: "Firecrawl",
    needsKey: true,
    keyEnvVars: ["FIRECRAWL_API_KEY", "OMEGA_FIRECRAWL_API_KEY"],
    createPort(options) {
      const { env, fetchImpl } = options;
      const apiKey = readEnvKey(env, ["FIRECRAWL_API_KEY", "OMEGA_FIRECRAWL_API_KEY"]);
      if (apiKey.length === 0) return null;
      return createFirecrawlPort(apiKey, createNativePort(options), fetchImpl);
    },
  },
];
/** The provider with this id (trimmed, any case), or undefined. */
export function webFetchProviderById(id: string): WebFetchProviderEntry | undefined {
  return WEB_FETCH_PROVIDERS.find((provider) => provider.id === id.trim().toLowerCase());
}

function missingKeyHint(names: readonly string[]): string {
  return names[0] ?? "the provider API key";
}

/** Resolve OMEGA_FETCH_PROVIDER independently from OMEGA_SEARCH_PROVIDER. */
export function resolveWebFetchProvider(options: {
  readonly env: Record<string, string | undefined>;
  readonly preferred?: string;
  readonly fetchImpl?: WebFetchProviderFetch;
  readonly browserOpen?: WebFetchProviderBrowserOpen;
  /** Scoped private/fake-IP ranges the native reader may reach (`chat.webFetch.allowCidrs`). */
  readonly allowCidrs?: readonly string[];
  /** Identity the native reader sends (`OMEGA_WEB_FETCH_USER_AGENT`). */
  readonly userAgent?: string;
}): ResolvedWebFetchProvider {
  const envPreference = (options.env.OMEGA_FETCH_PROVIDER ?? "").trim();
  const requestedId = options.preferred ?? (envPreference.length > 0 ? envPreference : NATIVE_ID);
  const requested =
    options.preferred !== undefined || envPreference.length > 0 ? { requested: true as const } : {};
  const provider = webFetchProviderById(requestedId);
  const nativeOptions = {
    env: options.env,
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    ...(options.browserOpen === undefined ? {} : { browserOpen: options.browserOpen }),
    ...(options.allowCidrs === undefined ? {} : { allowCidrs: options.allowCidrs }),
    ...(options.userAgent === undefined ? {} : { userAgent: options.userAgent }),
  };
  const native = createNativePort(nativeOptions);
  if (provider === undefined) {
    return {
      providerId: NATIVE_ID,
      port: native,
      note: `web_fetch: using Native HTTP (unknown provider "${requestedId}").`,
      fallback: true,
      ...requested,
    };
  }
  const port = provider.createPort(nativeOptions);
  if (port !== null) {
    return {
      providerId: provider.id,
      port,
      note:
        provider.id === NATIVE_ID
          ? "web_fetch: using Native HTTP."
          : `web_fetch: using ${provider.label} (native fallback on provider errors).`,
      ...requested,
    };
  }
  return {
    providerId: NATIVE_ID,
    port: native,
    note: `web_fetch: using Native HTTP — set ${missingKeyHint(provider.keyEnvVars)} for ${provider.label}.`,
    fallback: true,
    ...requested,
  };
}

/** Resolve and return the selected web_fetch port for local surfaces. */
export function createDefaultWebFetchPort(options: {
  readonly env: Record<string, string | undefined>;
  readonly preferred?: string;
  readonly fetchImpl?: WebFetchProviderFetch;
  readonly browserOpen?: WebFetchProviderBrowserOpen;
  /** Scoped private/fake-IP ranges the native reader may reach (`chat.webFetch.allowCidrs`). */
  readonly allowCidrs?: readonly string[];
  /** Identity the native reader sends (`OMEGA_WEB_FETCH_USER_AGENT`). */
  readonly userAgent?: string;
}): ResolvedWebFetchProvider {
  return resolveWebFetchProvider(options);
}
