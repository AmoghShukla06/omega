/**
 * The HTTP client for the Hub registry (`/omega-hub/v1`). Public reads carry nothing but the path:
 * no token, no identifier, no counter. `/me` and the submission calls send the Hub token, in
 * `X-Omega-Hub-Token` (never `Authorization: Bearer`, which the registry reads as a session JWT).
 *
 * The one exception is the Hub's rollout (READINESS 3.13): until the Hub is open to everyone, the
 * registry answers an anonymous read with 404 `product_not_admitted`. When that happens and the
 * client was given a `readToken`, the read is sent once more with the token, and every later read of
 * the same command carries it (`identified`). With no token the refusal stands, and
 * registry/rollout.ts says how to sign in. Callers get `readToken` only from resolveToken
 * (registry/config.ts), which gives one only for the registry you chose (`--registry`,
 * `OMEGA_HUB_REGISTRY`, your login or the default) or a registry you logged in to; a registry named
 * only in a project file is never shown your token. A registry that answers anonymous reads never sees
 * a token on one.
 *
 * Redirects are not followed blindly: a moved reference answers 301 with `{movedTo}`, which callers
 * follow and report. Errors come back in the registry's `{error: {code, message, fix}}` envelope.
 */
import type { HubManifest } from "@omega/hub";
import { describeFetchFailure, githubHubSource } from "../fetch-failure.js";
import { pathSegment } from "../../path-segment.js";

export interface RegistryDisclosure {
  readonly summary: string;
  readonly network: string;
  readonly files: string;
  readonly shell: string;
  readonly background: string;
  readonly credentials: string;
}

export interface RegistryPublisher {
  readonly handle: string;
  readonly displayName?: string;
  readonly tier: "official" | "verified" | "community";
}

export interface RegistryVersion {
  readonly ref: string;
  readonly version: string;
  readonly manifest: HubManifest & Record<string, unknown>;
  readonly digest: string;
  readonly bundleSha256: string;
  readonly bundleBytes: number;
  readonly status: "approved" | "yanked" | "removed";
  readonly yankedReason?: string | null;
  readonly disclosure: RegistryDisclosure | null;
  readonly sourceCommit?: string | null;
  readonly approvedAt?: string;
  readonly remixOf?: string | null;
  readonly checkSummary?: { readonly steps?: Record<string, string>; readonly omegaCommit?: string | null } | null;
  readonly capabilities?: Record<string, boolean> | null;
  /** Every file of the approved bundle: `rel` for entry/, `source/<rel>` for source/ (registry/verify.ts checks them). */
  readonly files?: readonly RegistryFile[] | null;
}

export interface RegistryFile {
  readonly path: string;
  readonly bytes?: number;
  readonly sha256: string;
}

export interface RegistryCard {
  readonly ref: string;
  readonly publisher: RegistryPublisher;
  readonly name: string;
  readonly kind: string;
  readonly title: string | null;
  readonly tagline: string | null;
  readonly tags: readonly string[];
  readonly latestVersion: string | null;
  readonly likes: number;
  readonly installs30d: number;
  readonly noKeyNeeded: boolean;
  readonly remixOf: string | null;
  readonly ranked: boolean;
}

export interface RegistryEntry extends RegistryCard {
  readonly latest: RegistryVersion | null;
  readonly discord?: string;
  readonly appUrl?: string;
  readonly unrankedReason?: string | null;
}

export class RegistryError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly fix = "", readonly body: Record<string, unknown> = {}, readonly retryAfter: string | null = null) {
    super(message);
  }
}

/** The rollout's "not admitted" answer to a read: the one refusal a Hub token can turn into an answer. */
export const NOT_ADMITTED = "product_not_admitted";

/** A body longer than the caller allows (RegistryClient.bytes); it is refused before it is all read. */
export const TOO_LARGE = "OMEGA_HUB_TOO_LARGE";

/** A 301 from the registry: the reference moved to `movedTo` (`publisher/name`). */
export class RegistryMoved extends Error {
  constructor(readonly movedTo: string) {
    super(`moved to ${movedTo}`);
  }
}

const segment = (value: string) => pathSegment(value);
export const entryPath = (publisher: string, name: string) => `/entries/${segment(publisher)}/${segment(name)}`;
export const versionPath = (publisher: string, name: string, version: string) => `${entryPath(publisher, name)}/versions/${segment(version)}`;

export class RegistryClient {
  /** True once a read had to show `readToken` (see the module comment); later reads carry it at once. */
  identified = false;

  constructor(readonly registry: string, private readonly fetchImpl: typeof fetch, private readonly token?: string, private readonly readToken?: string) {}

  /** Whether this client can show a Hub token on a read the rollout refused anonymously. */
  get canIdentify(): boolean {
    return Boolean(this.readToken ?? this.token);
  }

  private readHeaders(): Record<string, string> {
    const token = this.readToken ?? this.token;
    return this.identified && token ? { "X-Omega-Hub-Token": token } : {};
  }

  private async call(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(url, init);
    } catch (error) {
      const source = githubHubSource();
      throw new RegistryError(0, "OMEGA_HUB_UNREACHABLE", `the registry at ${this.registry} did not answer: ${describeFetchFailure(error, url)}.`, `Check your network or proxy, or point --registry / OMEGA_HUB_REGISTRY at a registry you can reach. The public catalog needs no registry: omega hub list --from ${source} (search and show take --from too).`);
    }
  }

  /**
   * A read: anonymous, unless the rollout already asked this command to identify. On 404
   * `product_not_admitted` with a token at hand, ask again once with the token.
   */
  private async read(url: string, headers: Record<string, string>): Promise<Response> {
    const response = await this.call(url, { method: "GET", headers: { ...headers, ...this.readHeaders() }, redirect: "manual" });
    if (response.status !== 404 || this.identified || !this.canIdentify) return response;
    const body = (await response.clone().json().catch(() => ({}))) as { error?: { code?: unknown } };
    if (body.error?.code !== NOT_ADMITTED) return response;
    this.identified = true;
    return this.call(url, { method: "GET", headers: { ...headers, ...this.readHeaders() }, redirect: "manual" });
  }

  /** `path` is relative to the registry (`/entries`), or a server path the registry returned (`/omega-hub/v1/...`). */
  url(pathOrNext: string): string {
    const base = new URL(this.registry);
    if (pathOrNext.startsWith(base.pathname)) return `${base.origin}${pathOrNext}`;
    return `${this.registry}${pathOrNext}`;
  }

  private async send(pathOrNext: string, init: { method?: string; body?: FormData; auth?: boolean } = {}): Promise<Response> {
    const headers: Record<string, string> = { Accept: "application/json" };
    let response: Response;
    if (init.auth) {
      if (!this.token) throw new RegistryError(401, "OMEGA_HUB_UNAUTHENTICATED", "this command needs a Hub token");
      headers["X-Omega-Hub-Token"] = this.token;
      response = await this.call(this.url(pathOrNext), { method: init.method ?? "GET", headers, redirect: "manual", ...(init.body ? { body: init.body } : {}) });
    } else response = await this.read(this.url(pathOrNext), headers);
    if (response.status === 301 || response.status === 308) {
      const body = (await response.json().catch(() => ({}))) as { movedTo?: unknown };
      if (typeof body.movedTo === "string") throw new RegistryMoved(body.movedTo);
      throw new RegistryError(response.status, "OMEGA_HUB_MOVED", `the registry redirected ${pathOrNext} without saying where it moved`);
    }
    if (!response.ok) throw await errorOf(response);
    return response;
  }

  async json<T>(pathOrNext: string, options: { auth?: boolean } = {}): Promise<T> {
    const response = await this.send(pathOrNext, options);
    return (await response.json()) as T;
  }

  /**
   * A body of at most `maxBytes`: a larger `Content-Length` is refused before reading, and a body that
   * grows past it is refused while reading, so a registry cannot make the CLI hold an unbounded body.
   */
  async bytes(pathOrNext: string, maxBytes: number): Promise<{ data: Buffer; headers: Headers }> {
    const response = await this.send(pathOrNext);
    const tooLarge = () => new RegistryError(response.status, TOO_LARGE, `the registry sent more than ${maxBytes} bytes for ${pathOrNext.split("?")[0]}, the most this CLI reads`);
    const declared = Number(response.headers.get("content-length") ?? Number.NaN);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel();
      throw tooLarge();
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const reader = response.body?.getReader();
    for (let part = await reader?.read(); reader && part && !part.done; part = await reader.read()) {
      total += part.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(Buffer.from(part.value));
    }
    return { data: Buffer.concat(chunks), headers: response.headers };
  }

  /**
   * A public GET with `If-None-Match` when `etag` is given: `notModified` on 304, else the body as
   * text with the response's `ETag`. Nothing else is sent, apart from the rollout's token (above).
   */
  async conditional(pathOrNext: string, etag: string | null): Promise<{ notModified: true } | { notModified: false; text: string; etag: string | null }> {
    const headers: Record<string, string> = { Accept: "application/json", ...(etag ? { "If-None-Match": etag } : {}) };
    const response = await this.read(this.url(pathOrNext), headers);
    if (response.status === 304) return { notModified: true };
    if (!response.ok) throw await errorOf(response);
    return { notModified: false, text: await response.text(), etag: response.headers.get("etag") };
  }

  async post<T>(pathOrNext: string, body: FormData): Promise<T> {
    const response = await this.send(pathOrNext, { method: "POST", body, auth: true });
    return (await response.json()) as T;
  }
}

async function errorOf(response: Response): Promise<RegistryError> {
  let body: Record<string, unknown> = {};
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    // not JSON: fall back to the status line
  }
  const error = (body.error ?? {}) as { code?: unknown; message?: unknown; fix?: unknown };
  const code = typeof error.code === "string" ? error.code : `HTTP_${response.status}`;
  const message = typeof error.message === "string" ? error.message : `HTTP ${response.status}`;
  return new RegistryError(response.status, code, message, typeof error.fix === "string" ? error.fix : "", body, response.headers.get("retry-after"));
}
