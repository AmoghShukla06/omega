/**
 * WEB CRAWLER — a site becoming governed memory, with the template left behind.
 *
 * ## Two phases, and the second one is why this is not just a loop around the HTML connector
 *
 *  1. **Fetch.** Breadth-first from the seeds, inside a declared host scope, under `robots.txt`,
 *     with a page cap, a depth cap, a politeness delay and content-hash de-duplication.
 *  2. **Decide, then yield.** Every page is parsed with the ordinary `htmlConnector`, the parses are
 *     compared ACROSS pages to find the template, and only then is each page handed to the ingest
 *     path with its template blocks removed.
 *
 * Phase 2 is the whole reason a crawler is a different thing from "fetch a page, ingest it, repeat".
 * A single page cannot tell content from boilerplate that the markup does not label — see
 * `crawl-boilerplate.ts` for why that class of block is the expensive one. A crawl can, because
 * repetition is the signal, and repetition only exists across pages.
 *
 * ## What it does NOT do, said plainly
 *
 * No JavaScript is executed. A site that renders its content client-side yields little text here,
 * and this connector says so in its warnings rather than storing an empty shell and reporting
 * success. Rendering belongs to the browser layer, which is a different component with a different
 * cost profile; pretending a fetcher can do it is how a customer discovers the gap in production.
 *
 * ## Governance
 *
 * The crawler is a {@link MemorySourcePuller}. It cannot name a tenant — the type has no field for
 * one — and `ingestMemoryFeed` validates the caller's binding before `pull()` is ever entered, so a
 * misbound crawl never issues a request. Every page ingests through `ingestMemorySource`, which is
 * the same write path an uploaded file takes, so provenance, scope stamping, replace-on-re-ingest
 * and extraction are inherited rather than re-established.
 */

import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { htmlConnector } from "./connector-html.js";
import type { MemoryConnectorParse, MemorySourceConnector, MemorySourceSegment } from "./connector-types.js";
import {
  detectBoilerplate,
  stripBoilerplate,
  type BoilerplateOptions,
  type BoilerplateVerdict,
  type PageSegments
} from "./crawl-boilerplate.js";
import { extractCrawlLinks, inCrawlScope, normalizeCrawlUrl, parseRobots, robotsAllows, type CrawlScope } from "./crawl-policy.js";
import type { MemoryPulledSource, MemorySourcePuller } from "./source-pull.js";
import { memIngFail } from "./types.js";

/** One HTTP response, reduced to what a crawl needs. Structural so `fetch` is not a dependency. */
export interface MemoryCrawlResponse {
  /** The FINAL url after redirects. Identity follows the redirect, not the request. */
  readonly url: string;
  readonly status: number;
  readonly contentType?: string;
  readonly body: string;
  readonly lastModified?: string;
}

/** The whole transport surface a crawl needs. A caller can satisfy this with anything. */
export type MemoryCrawlFetch = (url: string) => Promise<MemoryCrawlResponse>;

/** Seed URLs, injected transport, scope constraints, and page, depth, timing, and robots controls for a crawl. */
export interface MemoryCrawlOptions extends CrawlScope {
  /** Start URLs. Unparseable ones are dropped; their hosts are the default `allowHosts`. */
  readonly seeds: readonly string[];
  /** The transport: fetches one URL and returns its status, content type and body. */
  readonly fetch: MemoryCrawlFetch;
  /**
   * Hard ceiling on pages fetched. Default 50.
   *
   * @default 50
   */
  readonly maxPages?: number;
  /**
   * Link depth from the seeds. 0 = seeds only. Default 2.
   *
   * @default 2
   */
  readonly maxDepth?: number;
  /**
   * Politeness delay between requests, ms. A site's own `Crawl-delay` overrides it upward.
   *
   * @default 200
   */
  readonly delayMs?: number;
  /**
   * Sent in provenance and matched against robots.txt groups.
   *
   * @default "omega-memory-crawler"
   */
  readonly userAgent?: string;
  /**
   * `false` skips robots.txt entirely. Requires an explicit opt-out; the default is to honour it.
   *
   * @default true
   */
  readonly respectRobots?: boolean;
  /**
   * Tuning for cross-page template detection: blocks repeated on many pages are dropped as boilerplate. When
   * omitted, a block counts as boilerplate when it is at least 20 characters long and appears on at least half
   * of the crawled pages, and on no fewer than three of them.
   *
   * @default {}
   */
  readonly boilerplate?: BoilerplateOptions;
  /**
   * Replaces the function that waits between requests, for example to make the delay observable without
   * waiting. Defaults to a timer.
   */
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * Default maximum number of pages a crawl retains. Skipped or failed responses and robots.txt requests do not count
 * toward it, so a crawl can make more requests than this.
 * @default 50
 */
export const DEFAULT_CRAWL_MAX_PAGES = 50;
/**
 * Default link depth from seed URLs, where depth zero includes only seeds.
 * @default 2
 */
export const DEFAULT_CRAWL_MAX_DEPTH = 2;
/**
 * Fallback inter-request delay in milliseconds; a larger robots.txt crawl delay takes precedence.
 * @default 200
 */
export const DEFAULT_CRAWL_DELAY_MS = 200;
/**
 * Default crawler identity used for robots.txt matching and provenance.
 * @default "omega-memory-crawler"
 */
export const DEFAULT_CRAWL_USER_AGENT = "omega-memory-crawler";

/** One page the crawl kept. */
export interface CrawledPage {
  readonly url: string;
  readonly depth: number;
  readonly html: string;
  readonly lastModified?: string;
}

/** Everything the crawl decided, published so a run can be audited without re-crawling. */
export interface CrawlLog {
  readonly fetched: number;
  readonly kept: readonly string[];
  /** url -> why it was not kept. Includes robots refusals, off-scope links, duplicates, errors. */
  readonly skipped: readonly { readonly url: string; readonly reason: string }[];
  readonly robotsAgent?: string;
  readonly boilerplate?: BoilerplateVerdict;
  readonly warnings: readonly string[];
}

/** Stable identity of a page's BODY, for detecting the same page served at two URLs. */
function bodyHash(text: string): string {
  // FNV-1a. Not cryptographic and does not need to be: it decides "is this byte-identical to a page
  // we already have", and a collision costs one skipped duplicate, not a correctness failure.
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

function isHtmlResponse(response: MemoryCrawlResponse): boolean {
  const type = response.contentType?.split(";")[0]?.trim().toLowerCase();
  if (type === undefined) {
    return /<!doctype\s+html|<html\b|<body\b/i.test(response.body.slice(0, 2048));
  }
  return type === "text/html" || type === "application/xhtml+xml";
}

/**
 * Fetch a site, breadth-first, inside the declared scope.
 *
 * Exported separately from the puller so a crawl can be inspected — which URLs, in which order, and
 * why each refusal happened — without ingesting anything. A crawler whose scope decisions are only
 * observable as "records that did or did not appear in a store" is a crawler nobody can debug.
 */
export async function crawlSite(options: MemoryCrawlOptions): Promise<{ pages: CrawledPage[]; log: CrawlLog }> {
  const seeds = options.seeds.map((seed) => normalizeCrawlUrl(seed)).filter((url): url is string => url !== undefined);
  if (seeds.length === 0) {
    memIngFail("MEMING_INVALID_DOCUMENT", "A crawl needs at least one absolute http(s) seed URL.", {
      seeds: [...options.seeds]
    });
  }
  const seedHosts = [...new Set(seeds.map(hostOf).filter((host): host is string => host !== undefined))];
  const maxPages = options.maxPages ?? DEFAULT_CRAWL_MAX_PAGES;
  const maxDepth = options.maxDepth ?? DEFAULT_CRAWL_MAX_DEPTH;
  const userAgent = options.userAgent ?? DEFAULT_CRAWL_USER_AGENT;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let delayMs = options.delayMs ?? DEFAULT_CRAWL_DELAY_MS;

  const skipped: { url: string; reason: string }[] = [];
  const warnings: string[] = [];
  const pages: CrawledPage[] = [];
  const seen = new Set<string>(seeds);
  const bodies = new Map<string, string>();
  let robotsAgent: string | undefined;
  let fetched = 0;

  // robots.txt, once per host, BEFORE anything else on that host is requested.
  const robotsByHost = new Map<string, ReturnType<typeof parseRobots> | undefined>();
  const loadRobots = async (host: string, scheme: string): Promise<void> => {
    if (robotsByHost.has(host) || options.respectRobots === false) {
      return;
    }
    try {
      const response = await options.fetch(`${scheme}//${host}/robots.txt`);
      fetched += 1;
      if (response.status >= 200 && response.status < 300) {
        const policy = parseRobots(response.body, userAgent);
        robotsByHost.set(host, policy);
        robotsAgent = policy.matchedAgent;
        if (policy.crawlDelayMs !== undefined && policy.crawlDelayMs > delayMs) {
          delayMs = policy.crawlDelayMs;
          warnings.push(`${host} declares Crawl-delay; the crawl slowed to ${delayMs}ms between requests.`);
        }
        return;
      }
      robotsByHost.set(host, undefined);
    } catch (error) {
      // An unreachable robots.txt means the site said NOTHING, not that it said no. Treating a
      // transient 500 as a site-wide refusal would make the connector look broken at random.
      robotsByHost.set(host, undefined);
      warnings.push(`robots.txt for ${host} could not be read (${(error as Error).message}); proceeding as unrestricted.`);
    }
  };

  // ONE queue with a cursor rather than level-by-level batches. Breadth-first either way, but the
  // cursor is what makes "we stopped early with N links still queued" a fact the log can state:
  // with per-level batches, a cap hit mid-level leaves the unvisited remainder in a local that the
  // warning check cannot see, and the crawl reports a clean finish it did not have.
  const queue: { url: string; depth: number }[] = seeds.map((url) => ({ url, depth: 0 }));
  let cursor = 0;
  while (cursor < queue.length && pages.length < maxPages) {
    const item = queue[cursor] as { url: string; depth: number };
    cursor += 1;
    {
      const host = hostOf(item.url);
      if (host === undefined) {
        skipped.push({ url: item.url, reason: "unparseable URL" });
        continue;
      }
      if (!inCrawlScope(item.url, options, seedHosts)) {
        skipped.push({ url: item.url, reason: "outside the declared crawl scope" });
        continue;
      }
      await loadRobots(host, new URL(item.url).protocol);
      const policy = robotsByHost.get(host);
      if (policy !== undefined && !robotsAllows(policy, item.url)) {
        skipped.push({ url: item.url, reason: `robots.txt disallows it for "${policy.matchedAgent}"` });
        continue;
      }

      if (fetched > 0 && delayMs > 0) {
        await sleep(delayMs);
      }
      let response: MemoryCrawlResponse;
      try {
        response = await options.fetch(item.url);
        fetched += 1;
      } catch (error) {
        skipped.push({ url: item.url, reason: `fetch failed: ${(error as Error).message}` });
        continue;
      }
      if (response.status < 200 || response.status >= 300) {
        skipped.push({ url: item.url, reason: `HTTP ${response.status}` });
        continue;
      }
      if (!isHtmlResponse(response)) {
        // Refused by name rather than stored: the registry's fail-closed law, applied at the crawl
        // frontier so a PDF link does not become an HTML parse of its compressed bytes.
        skipped.push({ url: item.url, reason: `content type ${response.contentType ?? "unknown"} is not HTML` });
        continue;
      }

      // Identity follows the redirect: the URL that answered is the one worth citing.
      const finalUrl = normalizeCrawlUrl(response.url) ?? item.url;
      const hash = bodyHash(response.body);
      const existing = bodies.get(hash);
      if (existing !== undefined) {
        skipped.push({ url: finalUrl, reason: `byte-identical to ${existing}; stored once` });
        continue;
      }
      bodies.set(hash, finalUrl);
      if (finalUrl !== item.url && seen.has(finalUrl)) {
        skipped.push({ url: item.url, reason: `redirects to ${finalUrl}, already queued` });
        continue;
      }
      seen.add(finalUrl);
      pages.push({
        url: finalUrl,
        depth: item.depth,
        html: response.body,
        ...(response.lastModified !== undefined ? { lastModified: response.lastModified } : {})
      });

      if (item.depth < maxDepth) {
        for (const link of extractCrawlLinks(response.body, finalUrl)) {
          if (!seen.has(link)) {
            seen.add(link);
            queue.push({ url: link, depth: item.depth + 1 });
          }
        }
      }
    }
  }

  if (pages.length >= maxPages && cursor < queue.length) {
    warnings.push(
      `Crawl stopped at the ${maxPages}-page cap with ${queue.length - cursor} link(s) still queued; the site has more.`
    );
  }

  return {
    pages,
    log: {
      fetched,
      kept: pages.map((page) => page.url),
      skipped,
      ...(robotsAgent !== undefined ? { robotsAgent } : {}),
      warnings
    }
  };
}

/** A connector that returns one already-computed parse. Used to carry the crawl's own verdict. */
function fixedParse(parse: MemoryConnectorParse): MemorySourceConnector {
  return {
    id: parse.connectorId,
    extensions: [],
    mediaTypes: [],
    canHandle: () => true,
    parse: () => parse
  };
}

/** A crawl, presented as a pullable live source. */
export interface MemoryCrawlPuller extends MemorySourcePuller {
  /** Populated once `pull()` has run. The audit trail for the crawl that produced the memory. */
  log(): CrawlLog | undefined;
}

/**
 * Build a puller that crawls `options.seeds` and yields one document per content page.
 *
 * The page's key is its canonical URL, so a re-sync REPLACES the page rather than adding a second
 * copy of it — which is the property that makes a scheduled crawl safe to run nightly.
 */
export function crawlPuller(options: MemoryCrawlOptions): MemoryCrawlPuller {
  let log: CrawlLog | undefined;
  return {
    id: "web-crawl",
    sourceKind: "web",
    log: () => log,
    async *pull(): AsyncIterable<MemoryPulledSource> {
      const { pages, log: crawlLog } = await crawlSite(options);
      const html = htmlConnector();
      const parses = new Map<string, MemoryConnectorParse>();
      const pageSegments: PageSegments[] = [];
      const warnings = [...crawlLog.warnings];

      for (const page of pages) {
        try {
          const parse = html.parse({ uri: page.url, text: page.html, mediaType: "text/html" });
          parses.set(page.url, parse);
          pageSegments.push({ url: page.url, segments: parse.segments });
        } catch (error) {
          // A page with no content after chrome removal is a legitimate outcome (a nav-only index),
          // and it is reported instead of being emitted as an empty memory.
          warnings.push(`${page.url}: ${(error as Error).message.split("\n")[0]}`);
        }
      }

      const verdict = detectBoilerplate(pageSegments, options.boilerplate ?? {});
      log = { ...crawlLog, boilerplate: verdict, warnings };

      for (const page of pages) {
        const parse = parses.get(page.url);
        if (parse === undefined) {
          continue;
        }
        const { kept, removed } = stripBoilerplate(parse.segments, verdict);
        if (kept.length === 0) {
          warnings.push(`${page.url}: every block on this page also appears across the site; nothing was ingested from it.`);
          continue;
        }
        const stripped: MemoryConnectorParse = {
          ...parse,
          segments: kept as readonly MemorySourceSegment[],
          dropped: [
            ...parse.dropped,
            ...removed.map((block) => ({
              reason: `cross-page boilerplate: this block also appears on other pages of this site`,
              sample: block.slice(0, 160)
            }))
          ],
          warnings: [
            ...parse.warnings,
            ...(removed.length > 0
              ? [`${removed.length} block(s) removed as site template, detected across ${verdict.pageCount} crawled page(s).`]
              : [])
          ]
        };
        yield {
          key: page.url,
          source: { uri: page.url, text: page.html, mediaType: "text/html" },
          ...(parse.title !== undefined ? { title: parse.title } : {}),
          ...(page.lastModified !== undefined ? { sourceUpdatedAt: page.lastModified } : {}),
          extra: {
            crawlDepth: page.depth,
            userAgent: options.userAgent ?? DEFAULT_CRAWL_USER_AGENT,
            boilerplateBlocksRemoved: removed.length,
            crawledPages: verdict.pageCount
          },
          connectors: [fixedParse(stripped)]
        };
      }
    }
  };
}

/**
 * A transport over the platform's `fetch`, with the limits a crawler must have.
 *
 * Separate from the crawl so a caller can supply a proxied, authenticated or recorded transport
 * without this module knowing anything about it — and so the tests drive a real HTTP server through
 * the same adapter the product uses, rather than a stub that agrees with the crawler by
 * construction.
 */
function isPrivateOrLoopbackIp(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (
    lower === "::1" ||
    lower === "::" ||
    /^fe[89ab][0-9a-f]:/.test(lower) ||
    lower.startsWith("fc") ||
    lower.startsWith("fd") ||
    lower.startsWith("ff") ||
    lower.startsWith("64:ff9b:") ||
    lower.startsWith("2002:")
  ) {
    return true;
  }
  if (lower.startsWith("::ffff:")) {
    const rest = lower.slice(7);
    if (rest.includes(".")) return isPrivateOrLoopbackIp(rest);
    const hexParts = rest.split(":");
    if (hexParts.length === 2) {
      const hi = Number.parseInt(hexParts[0]!, 16);
      const lo = Number.parseInt(hexParts[1]!, 16);
      if (Number.isInteger(hi) && hi >= 0 && hi <= 0xffff && Number.isInteger(lo) && lo >= 0 && lo <= 0xffff) {
        return isPrivateOrLoopbackIp(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
      }
    }
    return true;
  }
  if (lower.startsWith("::") && lower.slice(2).includes(".")) {
    return true;
  }
  const parts = lower.split(".").map(Number);
  if (parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    const [a, b] = parts as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

const NEUTRAL_HEADERS = new Set(["accept", "accept-language", "range", "user-agent"]); // Any other may hold a key.

function headersForAnotherHost(
  headers: Readonly<Record<string, string>>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (NEUTRAL_HEADERS.has(k.toLowerCase())) {
      out[k] = v;
    }
  }
  return out;
}

async function assertPublicCrawlUrl(rawUrl: string): Promise<URL> {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`crawl refused: unsupported protocol ${parsed.protocol}`);
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error(`crawl refused: private or local host ${host} is not allowed`);
  }
  if (isIP(host) !== 0) {
    if (isPrivateOrLoopbackIp(host)) {
      throw new Error(`crawl refused: private or loopback address ${host} is not allowed`);
    }
    return parsed;
  }
  const resolved = await dnsLookup(host, { all: true });
  if (resolved.length === 0) throw new Error(`crawl refused: host ${host} did not resolve`);
  for (const entry of resolved) {
    if (isPrivateOrLoopbackIp(entry.address)) {
      throw new Error(`crawl refused: host ${host} resolved to private or loopback address ${entry.address}`);
    }
  }
  return parsed;
}

export function httpCrawlFetch(
  init: {
    readonly userAgent?: string;
    readonly timeoutMs?: number;
    /**
     * Truncate the body to this many characters (UTF-16 code units). Default 2,000,000. A longer
     * page is cut, not refused. The body is read as a stream and the download is cancelled once the
     * limit is reached, so this bounds what is downloaded as well as what reaches the crawl.
     */
    readonly maxBytes?: number;
    readonly headers?: Readonly<Record<string, string>>;
    /** Allow fetching loopback, link-local, and private network addresses (default: false). */
    readonly allowPrivateNetwork?: boolean;
    /** Optional custom fetch implementation (for testing or custom transports). */
    readonly fetchImpl?: typeof fetch;
  } = {}
): MemoryCrawlFetch {
  const userAgent = init.userAgent ?? DEFAULT_CRAWL_USER_AGENT;
  const timeoutMs = init.timeoutMs ?? 15_000;
  const maxBytes = init.maxBytes ?? 2_000_000;
  const allowPrivateNetwork = Object.hasOwn(init, "allowPrivateNetwork") && init.allowPrivateNetwork === true;
  const fetchFn = Object.hasOwn(init, "fetchImpl") && typeof init.fetchImpl === "function" ? init.fetchImpl : fetch;
  const maxRedirects = 10;
  return async (url: string): Promise<MemoryCrawlResponse> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let currentUrl = url;
      let crossedOrigin = false;
      const { origin: initialOrigin, host } = new URL(url);
      const upgradedOrigin = `https://${host}`;
      for (let hops = 0; hops <= maxRedirects; hops++) {
        if (!allowPrivateNetwork) await assertPublicCrawlUrl(currentUrl);
        const extraHeaders = init.headers === undefined
          ? {}
          : crossedOrigin
            ? headersForAnotherHost(init.headers)
            : init.headers;
        const response = await fetchFn(currentUrl, {
          redirect: "manual",
          signal: controller.signal,
          headers: { "user-agent": userAgent, accept: "text/html,application/xhtml+xml", ...extraHeaders }
        });
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get("location");
          void response.body?.cancel().catch(() => undefined);
          if (!location) {
            return { url: currentUrl, status: response.status, body: "" };
          }
          if (hops === maxRedirects) throw new Error(`crawl refused: exceeded ${maxRedirects} redirects`);
          const nextUrl = new URL(location, currentUrl);
          if (nextUrl.origin !== initialOrigin && nextUrl.origin !== upgradedOrigin) crossedOrigin = true;
          currentUrl = nextUrl.toString();
          continue;
        }
        const body = await readBodyUpTo(response, maxBytes);
        return {
          url: response.url === "" ? currentUrl : response.url,
          status: response.status,
          ...(response.headers.get("content-type") !== null
            ? { contentType: response.headers.get("content-type") as string }
            : {}),
          // Truncated rather than refused: a partial page still yields whole sections, and the
          // alternative — dropping a 3MB documentation page entirely — loses more than it protects.
          body,
          ...(response.headers.get("last-modified") !== null
            ? { lastModified: new Date(response.headers.get("last-modified") as string).toISOString() }
            : {})
        };
      }
      throw new Error("crawl refused: redirect loop");
    } finally {
      clearTimeout(timer);
    }
  };
}

/** Read a response body as text, stopping (and cancelling the download) once `limit` characters are in hand. */
async function readBodyUpTo(response: Response, limit: number): Promise<string> {
  if (response.body === null) {
    return "";
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (text.length < limit) {
      const { done, value } = await reader.read();
      if (done) {
        text += decoder.decode();
        break;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return text.length > limit ? text.slice(0, limit) : text;
}
