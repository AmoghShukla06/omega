import { AsyncLocalStorage } from "node:async_hooks";
import type { ToolAnnotations, ToolDefinition } from "@omega/core";
import type { ToolClasses } from "./approvals.js";
import type { OmegaAgentBrowserOptions } from "./extension-types.js";

type BrowserModule = typeof import("@omega/browser-tools-provider");

/** A flagged origin the browser holds a question for, with the classes of its unanswered findings; a named session keeps these between runs. */
export type BrowserContentHold = import("@omega/browser-tools-provider").OmegaBrowserContentHold;
/** What a named session stores for secret fills next to the page-content holds. */
export type BrowserSecretHolds = { readonly origins: readonly string[]; readonly overflow: boolean };

/** What a browser call returns when no Chromium can be launched on this machine. */
export const BROWSER_UNAVAILABLE_MESSAGE = "Browser unavailable: no Playwright Chromium or supported system Chrome/Chromium/Edge executable was found on this machine. " +
  "Install one with `npx -y playwright@1.65.1 install chromium` (the Chromium build the bundled Playwright 1.65.1 launches), then start a new run; `omega doctor` shows what is missing. Nothing was opened.";

/**
 * Provider tools this mount cannot serve: an upload needs a host attachment resolver, which agents do not supply, so it would only ever fail.
 */
export const BROWSER_TOOLS_WITHOUT_HOST_SUPPORT: ReadonlySet<string> = new Set(["browser_upload_file"]);

/** The browser this handle offers: on by default; `browser: false` turns it off. */
export interface ResolvedBrowser {
  readonly module: BrowserModule;
  readonly headless: boolean;
  /** Canonical exact origins; absent: any public http(s) origin (no file:, loopback, private or link-local host). */
  readonly allowedOrigins?: readonly string[];
  /** Canonical denied origins and `*.host` patterns; absent: none. */
  readonly deniedOrigins?: readonly string[];
  /** Refuse every IP-literal host; absent: no. */
  readonly blockIpLiterals?: true;
  /** Every browser tool name, fixed for the handle (named sessions pin them). `browser_type_secret` is not in it: the provider does not offer that tool without a `secretResolver`, and the agents' browser has none. */
  readonly toolNames: readonly string[];
  /** Whether a Chromium was found when the handle was created (capability text; every run checks again). */
  readonly chromiumAtCreate: boolean;
}

/** Validate the option and load the provider package before any provider or workspace work. */
export async function resolveBrowserOptions(options: boolean | OmegaAgentBrowserOptions | undefined): Promise<ResolvedBrowser | undefined> {
  if (options === false) return undefined;
  if (options !== undefined && options !== true && (options === null || typeof options !== "object" || Array.isArray(options))) {
    throw new Error("browser must be true, false or an options object");
  }
  const config: OmegaAgentBrowserOptions = typeof options === "object" ? options : {};
  for (const key of Object.keys(config)) if (key !== "allowedOrigins" && key !== "deniedOrigins" && key !== "blockIpLiterals" && key !== "headless") throw new Error(`browser has an unknown option ${JSON.stringify(key)}`);
  const headless = Object.hasOwn(config, "headless") ? config.headless : undefined;
  const origins = Object.hasOwn(config, "allowedOrigins") ? config.allowedOrigins : undefined;
  const denied = Object.hasOwn(config, "deniedOrigins") ? config.deniedOrigins : undefined;
  const blockIpLiterals = Object.hasOwn(config, "blockIpLiterals") ? config.blockIpLiterals : undefined;
  if (headless !== undefined && typeof headless !== "boolean") throw new Error("browser.headless must be a boolean");
  if (blockIpLiterals !== undefined && typeof blockIpLiterals !== "boolean") throw new Error("browser.blockIpLiterals must be a boolean");
  const module = await import("@omega/browser-tools-provider");
  // Exact credential-free http(s) origins; a path, query or credential is refused rather than widened to its origin.
  const allowedOrigins = origins === undefined ? undefined : Object.freeze([...module.canonicalBrowserAllowedOrigins(origins)]);
  const deniedOrigins = denied === undefined ? undefined : Object.freeze([...module.canonicalBrowserDeniedOrigins(denied)]);
  const toolNames = Object.freeze(module.createBrowserToolSchemaTemplates().map((tool) => tool.name).filter((name) => !BROWSER_TOOLS_WITHOUT_HOST_SUPPORT.has(name)));
  return Object.freeze({ module, headless: headless ?? true, ...(allowedOrigins ? { allowedOrigins } : {}), ...(deniedOrigins && deniedOrigins.length > 0 ? { deniedOrigins } : {}), ...(blockIpLiterals === true ? { blockIpLiterals } : {}), toolNames, chromiumAtCreate: module.chromiumExecutableAvailable() });
}

/** One run's browser tools. `available` false: every call refuses without an effect, so it needs no approval. */
export interface BrowserMount {
  readonly tools: readonly ToolDefinition[];
  readonly available: boolean;
  /** The origins held for a flagged page right now (empty when the provider reports none). Read it after the run's calls and before or after `close`. */
  holds(): readonly BrowserContentHold[];
  /** True when the held origins did not all fit in `holds()`: the next run's browser asks before every page-changing call, and one approval ends it. */
  holdsOverflow(): boolean;
  /** The origins where a secret fill asks that `holds()` does not list (answered or `credential_prompt` findings), and the secret-fill overflow mark: no approval ends it, and it lasts for the named session. */
  secretHolds(): BrowserSecretHolds;
  close(): Promise<void>;
}

const BROWSER_HOLDS_UNRESTORABLE_MESSAGE = "The browser did not start: this session holds origins whose page text was flagged, and the installed browser provider cannot hold them. Nothing was opened.";

/** Effect-free refusals: no approval is asked for a call that cannot open anything. */
const UNAVAILABLE_ANNOTATIONS: ToolAnnotations = { readOnly: true, destructive: false, idempotent: true, openWorld: false, risk: "low",
  approval: { mode: "never", reason: "No browser can be launched; the call only returns the install instruction." } };

/** Why a URL is outside the default reach (no allowedOrigins), or undefined when it is a public http(s) URL. */
export function defaultBrowserUrlRefusal(value: unknown): string | undefined {
  if (typeof value !== "string") return "the url must be a string";
  let url: URL;
  try { url = new URL(value); } catch { return "the url is not a valid absolute URL"; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return `only http: and https: URLs can be opened, not ${url.protocol}`;
  const host = url.hostname.replace(/^\[|\]$/gu, "").toLowerCase().replace(/\.$/u, "");
  if (isNonPublicHost(host)) return `${host} is a loopback, private or link-local address`;
  return undefined;
}

/**
 * The rule the default browser hands the provider (`denyRequestUrl`): true when a request must be refused at the network
 * layer. Every request of every type is judged, so a public page's image, stylesheet, fetch, frame or WebSocket to a host
 * outside the default reach does not complete and nothing from it can load into the page or a screenshot. `ws:`/`wss:` are
 * judged as `http:`/`https:`; `about:`, `data:` and `blob:` carry only what the page wrote; any other scheme is refused.
 * It reads the URL's text: a public name that resolves to a private address is not seen.
 */
export function defaultBrowserRequestDenied(url: string): boolean {
  if (url === "about:blank" || /^(?:data|blob):/iu.test(url)) return false;
  const text = /^wss?:/iu.test(url) ? url.replace(/^ws/iu, "http") : url;
  return defaultBrowserUrlRefusal(text) !== undefined;
}

function isNonPublicHost(host: string): boolean {
  if (host === "" || !host.includes(".") && !host.includes(":")) return true; // empty or a single-label intranet name
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".localdomain")) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host);
  if (v4) {
    const [a, b, c] = [Number(v4[1]), Number(v4[2]), Number(v4[3])];
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  if (host.includes(":")) {
    // WHATWG URL writes an IPv4-mapped address as hex groups (::ffff:7f00:1); judge the embedded IPv4.
    const mapped = /^(?:0{0,4}:){0,5}ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(host);
    if (mapped) {
      const hi = parseInt(mapped[1]!, 16), lo = parseInt(mapped[2]!, 16);
      return isNonPublicHost(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    // NAT64 (64:ff9b::/96) and 6to4 (2002::/16) embed an IPv4 address: refuse them outright, with site-local fec0::/10.
    const head = parseInt(host.split(":")[0] || "0", 16);
    if (host.startsWith("64:ff9b:") || head === 0x2002 || (head & 0xffc0) === 0xfec0) return true;
    const first = head;
    return host === "::" || host === "::1" || (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00 || first === 0 && host.startsWith("::");
  }
  return false;
}

/**
 * Why an `href` is outside the default reach. The provider requests an absolute href as given, so it is parsed on its own
 * (`http:10.0.0.1/` and `http:/10.0.0.1/` are the host 10.0.0.1, not a path on the page's host). A relative href stays on
 * the page's host unless it is protocol-relative or uses backslashes (`//h`, `/\\h`, `\\\\h`), so it is resolved against the
 * live page's own url (`base`, read without launching Chromium) and the resulting host is judged. With no usable page url
 * (no page is open, `about:blank`, an error page) the placeholder host stands in: the text can then only name a host by itself.
 */
function hrefRefusal(href: string, base: string): string | undefined {
  const text = href.trim();
  if (URL.canParse(text)) return defaultBrowserUrlRefusal(new URL(text).href);
  const placeholder = "http://relative.invalid/";
  const against = /^https?:/iu.test(base) && URL.canParse(base) ? base : placeholder;
  let resolved: URL;
  try { resolved = new URL(text, against); } catch { return "the href is not an address that can be checked"; }
  return resolved.hostname === "relative.invalid" ? undefined : defaultBrowserUrlRefusal(resolved.href);
}

/**
 * Why a screenshot of the live page must be withheld: a frame it shows is outside the default reach. The page's frames are
 * listed from the provider's live page; a frame whose url is not public http(s) (`about:blank` and `about:srcdoc` carry only
 * what the page itself wrote) drops the screenshot, and so does a page whose frames cannot be listed.
 */
function framedPageRefusal(provider: GuardProvider): string | undefined {
  if (typeof provider.hasPage === "function" && !provider.hasPage()) return undefined;
  let frames: readonly { url?(): unknown }[];
  try {
    // The provider has no frame listing of its own: read its live Playwright page (a private member) structurally.
    const page = Reflect.get(provider, "page") as { frames?(): readonly { url?(): unknown }[] } | null | undefined;
    if (page === null || typeof page !== "object" || typeof page.frames !== "function") return "the frames of the page could not be listed";
    frames = page.frames();
  } catch { return "the frames of the page could not be listed"; }
  if (!Array.isArray(frames)) return "the frames of the page could not be listed";
  for (const frame of frames) {
    let url: unknown;
    try { const read = frame === null || typeof frame !== "object" ? undefined : Reflect.get(frame, "url"); url = typeof read === "function" ? read.call(frame) : undefined; } catch { return "a frame of the page could not be read"; }
    if (url === "about:blank" || url === "about:srcdoc") continue;
    const refusal = defaultBrowserUrlRefusal(url);
    if (refusal) return `a frame of the page is outside the default reach (${refusal})`;
  }
  return undefined;
}

function frameDetail(reason: string): string {
  return `The screenshot was not shown: ${reason}. A screenshot shows frames as rendered, whatever their origin. Set browser.allowedOrigins to reach a specific origin.`;
}

/** Why a page the browser ended on is outside the default reach: an `about:blank` page is the empty page, not a destination. A tab entry spells it `""`. */
function pageRefusal(value: unknown, blankSpelling: readonly string[] = ["about:blank"]): string | undefined {
  return typeof value === "string" && blankSpelling.includes(value) ? undefined : defaultBrowserUrlRefusal(value);
}

/** What the guard needs from the provider: the detour and the live tab strip. */
interface GuardProvider {
  open(input: { url: string }): Promise<unknown>;
  listTabs?(): Promise<readonly { url?: unknown; active?: unknown }[]>;
  /** Whether a page has been launched; reading the tab strip without one would start the browser. */
  hasPage?(): boolean;
  /** The live page's url, or "" with no page; it does not launch the browser. */
  currentUrl?(): string;
}

const OUTSIDE_REACH = "Set browser.allowedOrigins to reach a specific origin.";

/** Send the browser to `about:blank` unless the run has settled and the provider is closed. */
async function detour(provider: GuardProvider, isClosed: () => boolean): Promise<void> {
  if (isClosed()) return;
  try { await provider.open({ url: "about:blank" }); } catch { /* the refusal that follows is the outcome either way */ }
}

/**
 * Default reach, after the call, a second layer behind the provider's request denial (`denyRequestUrl`, which refuses every
 * request to such a host): a redirect or a clicked link could still leave the opened public page for a loopback, private or
 * link-local host. The page the browser is on now is read live from
 * the provider's tab strip (a navigation can commit after the result's own `url` was read), and the result's `url` is checked
 * too. When either is outside the reach, drop the result (the model does not read that page), send the browser back to
 * `about:blank` and refuse. Tabs on such hosts are left out of the tab lists. A DNS name that resolves to a
 * private address is not seen, and a navigation that commits after this live read is not seen either: only
 * `allowedOrigins` limits every request by origin.
 */
async function guardPageReach<T>(result: T, provider: GuardProvider, isClosed: () => boolean): Promise<T> {
  const refusal = await livePageRefusal(provider, isClosed) ?? resultRefusal(result);
  if (refusal) {
    await detour(provider, isClosed);
    throw new Error(`Refused: the page moved to a host outside the default reach (${refusal}); its content was dropped and the browser was sent to about:blank. ${OUTSIDE_REACH}`);
  }
  if (result !== null && typeof result === "object") {
    const snapshot = Object.getOwnPropertyDescriptor(result, "accessibilitySnapshot")?.value;
    if (typeof snapshot === "string" && /^\s*- iframe\b/mu.test(snapshot)) result = { ...result, accessibilitySnapshot: stripFrameContent(snapshot) };
    const page = result as { tabs?: unknown };
    if (Array.isArray(page.tabs)) {
      const tabs = (page.tabs as unknown[]).filter((tab) => tab === null || typeof tab !== "object" || !Object.hasOwn(tab, "url") || pageRefusal(Object.getOwnPropertyDescriptor(tab, "url")?.value, ["about:blank", ""]) === undefined);
      return { ...result, tabs };
    }
  }
  return result;
}

/**
 * Playwright's ai-mode snapshot of `body` inlines the content of every iframe (any origin) under its `iframe` line (read from
 * playwright-core 1.60 `ariaSnapshotForFrame`). The default reach cannot see a frame's origin, so a frame's content is dropped
 * and its line is kept with a note.
 */
function stripFrameContent(snapshot: string): string {
  const out: string[] = [];
  let frameIndent = -1;
  for (const line of snapshot.split("\n")) {
    const indent = line.length - line.trimStart().length;
    if (frameIndent >= 0) {
      if (line.trim() === "" || indent > frameIndent) continue;
      frameIndent = -1;
    }
    const frame = /^\s*- iframe\b/u.test(line);
    out.push(frame ? `${line.replace(/:\s*$/u, "")} (content not shown: the origin of a frame is not checked by the default browser)` : line);
    if (frame) frameIndent = indent;
  }
  return out.join("\n");
}

function resultRefusal(result: unknown): string | undefined {
  if (result === null || typeof result !== "object" || !Object.hasOwn(result, "url")) return undefined;
  return pageRefusal(Object.getOwnPropertyDescriptor(result, "url")?.value);
}

/**
 * The page the browser is on right now, from the provider's own tab strip; a read that fails is refused rather than trusted.
 * After a failed call (`afterFailure`) the browser may not have launched, so a provider without a page is not read, and a
 * browser error page (`chrome-error:`) is not a destination: the call's own error is kept.
 */
async function livePageRefusal(provider: GuardProvider, isClosed: () => boolean, afterFailure = false): Promise<string | undefined> {
  // A closed handle is not read: listTabs launches the browser when none is running.
  if (isClosed() || typeof provider.listTabs !== "function") return undefined;
  if (afterFailure && typeof provider.hasPage === "function" && !provider.hasPage()) return undefined;
  let tabs: readonly { url?: unknown; active?: unknown }[];
  try { tabs = await provider.listTabs(); } catch { return "the page the browser is on could not be read"; }
  for (const tab of Array.isArray(tabs) ? tabs : []) {
    if (tab === null || typeof tab !== "object" || !Object.hasOwn(tab, "active") || tab.active !== true || !Object.hasOwn(tab, "url")) continue;
    const url = Object.getOwnPropertyDescriptor(tab, "url")?.value;
    if (afterFailure && typeof url === "string" && url.toLowerCase().startsWith("chrome-error:")) continue;
    const refusal = pageRefusal(url, ["about:blank", ""]);
    if (refusal) return refusal;
  }
  return undefined;
}

/** Run a call and apply the page check to its outcome; a failure's message can carry the current page's url and control labels, so it is checked too. */
async function guardedCall<T>(run: () => T | Promise<T>, provider: GuardProvider, isClosed: () => boolean): Promise<T> {
  let result: T;
  try { result = await run(); } catch (error) {
    const live = await livePageRefusal(provider, isClosed, true);
    const message = error instanceof Error ? error.message : String(error);
    const outside = live !== undefined || (message.match(/https?:\/\/[^\s"'<>)]+/giu) ?? []).some((candidate) => defaultBrowserUrlRefusal(candidate) !== undefined);
    if (!outside) throw error;
    await detour(provider, isClosed);
    throw new Error(`Refused: the call failed on a page outside the default reach; its details were dropped and the browser was sent to about:blank. ${OUTSIDE_REACH}`);
  }
  return guardPageReach(result, provider, isClosed);
}

const CURRENT_PAGE_DEFAULT = "Without browser.allowedOrigins this handle reads the current page only: the default scope is current_page and scope all_pages is refused. " +
  "Read further pages yourself with browser_click or browser_open.";

/** The tool as the default browser mounts it: the description and the scope field say what the handle really does. */
function withCurrentPageDefault(tool: ToolDefinition): ToolDefinition {
  const description = tool.description.replace(/By default it follows[^.]*?proved; set scope=current_page only when a partial page is intentional\./u, CURRENT_PAGE_DEFAULT);
  const schema = tool.inputSchema as { properties?: Record<string, object> } | undefined;
  const inputSchema = schema?.properties && Object.hasOwn(schema.properties, "scope")
    ? { ...schema, properties: { ...schema.properties, scope: { ...schema.properties["scope"], description: "Default and only allowed value here: current_page (all_pages is refused without browser.allowedOrigins)." } } }
    : tool.inputSchema;
  return { ...tool, description: description.includes(CURRENT_PAGE_DEFAULT) ? description : `${description} ${CURRENT_PAGE_DEFAULT}`, inputSchema } as ToolDefinition;
}

type MediaParts = Parameters<NonNullable<ToolContext["emitMedia"]>>[0];
type ToolContext = Parameters<ToolDefinition["execute"]>[1];

/** What the real sink did with the held media: how many emissions it took, and the first refusal that stopped the release. */
interface HeldAnswer { readonly taken: number; readonly refusal?: { reason: string; detail?: string } }

/**
 * Release the held media to the real sink after the page check, one emission at a time. The first refusal stops the
 * release, so the context image goes out only after the viewport image was accepted, as the provider's own delivery does.
 */
function deliverHeld(held: readonly MediaParts[], emitMedia: ToolContext["emitMedia"]): HeldAnswer {
  let taken = 0;
  for (const parts of held) {
    let answer: { accepted?: unknown; reason?: unknown } | undefined;
    try { answer = emitMedia?.(parts) as typeof answer; } catch { return { taken, refusal: { reason: "provider_unsupported" } }; }
    if (answer !== undefined && answer !== null && answer.accepted !== true) return { taken, refusal: { reason: typeof answer.reason === "string" ? answer.reason : "provider_unsupported" } };
    taken += 1;
  }
  return { taken };
}

/**
 * The provider recorded the held screenshot as delivered; make the fields say what the sink really took. The viewport
 * image is the first emission and the context image the second. Fields for an image that was not released are dropped
 * or set to false, so the model reads no label for an image it did not receive.
 */
function withMediaAnswer<T>(result: T, answer: HeldAnswer): T {
  if (result === null || typeof result !== "object" || (result as { screenshotDeliveredAsMedia?: unknown }).screenshotDeliveredAsMedia !== true) return result;
  const { refusal, taken } = answer;
  if (refusal === undefined) return result;
  const fields = result as { screenshotImages?: unknown; screenshotContextDeliveredAsMedia?: unknown };
  const hadContext = fields.screenshotContextDeliveredAsMedia === true;
  const { screenshotImages: _images, ...rest } = result as Record<string, unknown>;
  if (taken >= 1) {
    // The viewport image arrived; only the context image was refused.
    const images = Array.isArray(fields.screenshotImages) ? fields.screenshotImages.slice(0, 1) : undefined;
    return { ...rest, ...(images ? { screenshotImages: images } : {}),
      ...(hadContext ? { screenshotContextDeliveredAsMedia: false, screenshotContextOmitted: true, screenshotContextOmissionReason: "media_rejected" } : {}) } as T;
  }
  return { ...rest, screenshotDeliveredAsMedia: false, screenshotMediaOmitted: true, screenshotMediaOmissionReason: refusal.reason, ...(refusal.detail ? { screenshotMediaOmissionDetail: refusal.detail } : {}),
    ...(hadContext ? { screenshotContextDeliveredAsMedia: false, screenshotContextOmitted: true } : {}) } as T;
}

/** Without allowedOrigins every aggregate is a one-page total: it is not `complete` unless the page itself reported its record count. */
function flagCurrentPageTotal<T>(result: T): T {
  const fields = result as { complete?: unknown; warnings?: unknown; pageScope?: { indicatorFound?: unknown } } | null;
  if (fields === null || typeof fields !== "object" || fields.complete !== true) return result;
  // The page itself said how many records it holds ("1-20 of 20"): that total is proved, not assumed.
  if (fields.pageScope?.indicatorFound === true) return result;
  const warnings = Array.isArray(fields.warnings) ? fields.warnings : [];
  return { ...fields, complete: false, warnings: [...warnings, "Counted the current page only (the only scope for this browser); other pages of a paginated table are not included."] } as T;
}

/** The question the browser puts to the agent's approver when a page the model read held text aimed at the agent. */
export type BrowserPageContentQuestion = { readonly tool: string; readonly reason: string; readonly kinds: readonly string[]; readonly origin?: string };

/** The tool call that raised a page-content question, so the question can be attributed to the agent that made it. */
type ToolCallContext = Parameters<ToolDefinition["execute"]>[1];
const callers = new AsyncLocalStorage<ToolCallContext>();

/**
 * Per run, like MCP servers: a Playwright provider that launches Chromium on its first browser call and is closed when
 * the run settles. Without a Chromium, the same tool names return {@link BROWSER_UNAVAILABLE_MESSAGE}.
 */
export function mountBrowser(config: ResolvedBrowser, askPageContent?: (question: BrowserPageContentQuestion, caller?: ToolCallContext) => Promise<boolean>,
  /** Holds a named session carried from its earlier runs; they are armed before the first tool call. */
  restoredHolds: readonly BrowserContentHold[] = [], restoredOverflow = false,
  /** The secret-fill origins and overflow mark carried from the session's earlier runs. */
  restoredSecret: BrowserSecretHolds = { origins: [], overflow: false }): BrowserMount {
  const m = config.module;
  if (!m.chromiumExecutableAvailable()) {
    const tools = m.createBrowserToolSchemaTemplates().filter((tool) => config.toolNames.includes(tool.name)).map((tool): ToolDefinition => ({ ...tool, annotations: UNAVAILABLE_ANNOTATIONS,
      execute() { throw new Error(BROWSER_UNAVAILABLE_MESSAGE); } }));
    return { tools, available: false, holds: () => restoredHolds, holdsOverflow: () => restoredOverflow, secretHolds: () => restoredSecret, async close() {} };
  }
  // Headless and text-first, as the cli host builds it: any browser tool can still ask for pixels with includeScreenshot.
  const origins = Object.hasOwn(config, "allowedOrigins") ? config.allowedOrigins : undefined;
  const denyRules = { ...(config.deniedOrigins ? { deniedOrigins: [...config.deniedOrigins] } : {}), ...(config.blockIpLiterals === true ? { blockIpLiterals: true } : {}) };
  const provider = m.createOmegaPlaywrightBrowserToolsProvider({ headless: config.headless, screenshot: false, ...(askPageContent ? { confirmPageContent: (question: BrowserPageContentQuestion) => askPageContent(question, callers.getStore()) } : {}), ...(origins ? { allowedOrigins: [...origins] } : { denyRequestUrl: defaultBrowserRequestDenied, refusePrivateAddresses: true }), ...denyRules });
  const restoresSecret = restoredSecret.origins.length > 0 || restoredSecret.overflow;
  if (restoredHolds.length > 0 || restoredOverflow || restoresSecret) {
    // A provider that cannot hold the origins would run the next page-changing call unasked: fail closed and do not start the browser.
    if (typeof provider.restoreContentHolds !== "function" || (restoredOverflow && typeof provider.contentHoldsOverflow !== "function") || (restoresSecret && typeof provider.contentSecretHolds !== "function")) {
      void provider.close().catch(() => undefined);
      const refuse = (): never => { throw new Error(BROWSER_HOLDS_UNRESTORABLE_MESSAGE); };
      const tools = m.createBrowserToolSchemaTemplates().filter((tool) => config.toolNames.includes(tool.name)).map((tool): ToolDefinition => ({ ...tool, annotations: UNAVAILABLE_ANNOTATIONS, execute: refuse }));
      return { tools, available: false, holds: () => restoredHolds, holdsOverflow: () => restoredOverflow, secretHolds: () => restoredSecret, async close() {} };
    }
    provider.restoreContentHolds(restoredHolds, { overflow: restoredOverflow, secretOrigins: restoredSecret.origins, secretOverflow: restoredSecret.overflow });
  }
  // No permission controller: the handle's own exact per-call approvals guard every call.
  let closed = false;
  const tools = m.createBrowserToolsForProvider(provider, {}).filter((tool) => config.toolNames.includes(tool.name)).map((tool): ToolDefinition => {
    // Without allowedOrigins, `denyRequestUrl` refuses private hosts for every request; a tool's own url is also refused here, before the provider is called.
    const takesUrl = origins === undefined && Object.hasOwn((tool.inputSchema as { properties?: object } | undefined)?.properties ?? {}, "url");
    const mounted = origins === undefined && tool.name === "browser_table_aggregate" ? withCurrentPageDefault(tool) : tool;
    return { ...mounted, execute(input, context) { return callers.run(context, () => guarded(input, context)); } };
    function guarded(input: Parameters<ToolDefinition["execute"]>[0], context: ToolCallContext): ReturnType<ToolDefinition["execute"]> {
      if (closed) throw new Error("The browser is closed: this run has settled. Nothing was opened.");
      if (takesUrl) {
        const refusal = defaultBrowserUrlRefusal(input !== null && typeof input === "object" && Object.hasOwn(input, "url") ? (input as Record<string, unknown>)["url"] : undefined);
        if (refusal) throw new Error(`Refused, nothing was opened: ${refusal}. Set browser.allowedOrigins to reach a specific origin.`);
      }
      let currentPageOnly = false;
      if (origins === undefined) {
        const fields = input !== null && typeof input === "object" ? input as Record<string, unknown> : {};
        // An absolute href is requested as given, so it meets the same refusal as a url; a relative one resolves on the current page.
        const href = Object.hasOwn(fields, "href") ? fields["href"] : undefined;
        if (typeof href === "string") {
          const refusal = hrefRefusal(href, typeof provider.currentUrl === "function" ? provider.currentUrl() : "");
          if (refusal) throw new Error(`Refused, nothing was opened: ${refusal}. ${OUTSIDE_REACH}`);
        }
        // Following pagination merges pages whose hosts nothing here sees: the default stays on the current page.
        if (tool.name === "browser_table_aggregate") {
          if (Object.hasOwn(fields, "scope") && fields["scope"] === "all_pages") throw new Error("Refused, nothing was opened: scope all_pages follows links to pages this handle does not check. Use scope current_page, or set browser.allowedOrigins.");
          if (typeof Object.getOwnPropertyDescriptor(fields, "scope")?.value !== "string") input = { ...fields, scope: "current_page" } as typeof input;
          currentPageOnly = true;
        }
      }
      if (origins !== undefined) return tool.execute(input, context);
      // A screenshot is held back and released only after the page check passes, so a page outside the reach is not shown, even to a sink that reads media as it is emitted.
      const held: MediaParts[] = [];
      const guardedContext = context.emitMedia === undefined ? context : { ...context, emitMedia: (parts: Parameters<NonNullable<typeof context.emitMedia>>[0]) => { held.push(parts); return { accepted: true as const }; } };
      // A frame can be added and removed while the call runs, so a requested screenshot is judged on the frames before the call and again after it.
      const asksForScreenshot = input !== null && typeof input === "object" && Object.getOwnPropertyDescriptor(input, "includeScreenshot")?.value === true;
      const framedBefore = asksForScreenshot ? framedPageRefusal(provider) : undefined;
      return guardedCall(async () => tool.execute(input, guardedContext), provider, () => closed).then((result) => {
        const inline = result !== null && typeof result === "object" && typeof Object.getOwnPropertyDescriptor(result, "screenshot")?.value === "string";
        // A run that settled mid-call does not release its media: say so instead of reporting it delivered.
        const framed = closed || (held.length === 0 && !inline) ? framedBefore : framedBefore ?? framedPageRefusal(provider);
        if (framed !== undefined && !closed && inline) {
          // No media sink: the provider returned the pixels inside the result; drop them.
          const { screenshot: _shot, screenshotMimeType: _mime, ...rest } = result as Record<string, unknown>;
          result = { ...rest, screenshotMediaOmitted: true, screenshotMediaOmissionReason: "frame_outside_default_reach", screenshotMediaOmissionDetail: frameDetail(framed) } as typeof result;
        }
        const delivered: HeldAnswer | undefined = closed ? (held.length > 0 ? { taken: 0, refusal: { reason: "execution_settled" } } : undefined)
          : framed !== undefined && held.length > 0 ? { taken: 0, refusal: { reason: "frame_outside_default_reach", detail: frameDetail(framed) } }
          : deliverHeld(held, context.emitMedia);
        const answered = delivered === undefined ? result : withMediaAnswer(result, delivered);
        return currentPageOnly ? flagCurrentPageTotal(answered) : answered;
      });
    }
  });
  // The reach detour and every other navigation the runtime makes here carry no host marker, so none of them releases a hold.
  return { tools, available: true, holds: () => typeof provider.contentHolds === "function" ? provider.contentHolds() : restoredHolds,
    holdsOverflow: () => typeof provider.contentHoldsOverflow === "function" ? provider.contentHoldsOverflow() : restoredOverflow,
    secretHolds: () => typeof provider.contentSecretHolds === "function" ? provider.contentSecretHolds() : restoredSecret, close: () => { closed = true; return provider.close(); } };
}

/**
 * This run's classes with the browser mounted: with a Chromium every browser tool stays a write (an exact per-call
 * approval); without one the refusing tools are reads, so the install instruction reaches the model unasked.
 * `writeClass` (the run's live write ledger set) follows.
 */
export function browserRunClasses(classes: ToolClasses, mount: BrowserMount, writeClass: Set<string>): ToolClasses {
  const names = mount.tools.map((tool) => tool.name);
  if (mount.available) {
    for (const name of names) writeClass.add(name);
    return { ...classes, writes: new Set([...classes.writes, ...names]) };
  }
  for (const name of names) writeClass.delete(name);
  return { ...classes, reads: new Set([...classes.reads, ...names]), writes: new Set([...classes.writes].filter((name) => !names.includes(name))) };
}
