/**
 * The provider's ONE credential-safe URL projection.
 *
 * Every surface that hands a URL to a model goes through this exact rule: the AI accessibility
 * snapshot, the HTML preview sanitizer, the interactive-control collector, `browser_dom_query`'s
 * `href` source, `browser_links`, and the native-evidence network records. The page-realm
 * collectors cannot import it -- Playwright serializes them with `Function.prototype.toString()`
 * and evaluates the text in the page, where module bindings do not exist -- so `index.ts` composes
 * this function's own source into the evaluated program and passes it in as `projectUrl`. That is
 * why this function must stay self-contained: it may reference nothing outside its own body.
 * `credential-safe-url.test.ts` pins that by round-tripping it through `new Function`.
 *
 * The rule has two branches, and the split is the security boundary:
 *
 *  - A value that parses ON ITS OWN is an absolute URL. Its authority was parsed as an authority,
 *    so `origin` has already dropped any userinfo and `pathname` cannot carry a smuggled one.
 *    Accept http(s); refuse every other scheme.
 *
 *  - Anything else is a relative reference, and resolving it against the page is where a malformed
 *    href launders an authority into a PATH: `:` and `@` are legal path characters, so
 *    `new URL('"https://user:password@evil.test/q/', page)` yields
 *    `https://page/dir/%22https://user:password@evil.test/q/` -- origin+path, query and fragment
 *    gone, and the credentials still in front of the model (Playwright's YAML quoting produces the
 *    same shape). A relative reference is therefore accepted
 *    only when it cannot be a mangled absolute URL. The checks run over the part that survives
 *    projection -- the path; query and fragment are discarded anyway, so `/out?url=https://x`
 *    stays a usable link:
 *      * no character the URL parser silently percent-encodes into a path (C0, DEL, `"`, `\`,
 *        `<`, `>`, `^`, backtick, `{`, `|`, `}`) -- these arrive only from broken quoting;
 *      * no `://` anywhere in it -- the signature of an absolute URL that failed to parse, which
 *        is what `"https://...`, `""https://...`, `\https://...`, `/https://...` and
 *        `./https://...` all become;
 *      * no `:` in the first segment of a path-noscheme reference, which RFC 3986 forbids for
 *        exactly this reason (a first segment carrying a colon reads as a scheme);
 *      * and, after resolution, a belt-and-braces refusal of the LITERAL `user:pass@` shape in a
 *        path segment, which catches the one spelling `/%22https%3A//user:password@evil.test/q/`.
 *        It is not a general credential detector and must not be grown into one -- see BOUNDARY.
 *
 * BOUNDARY. Read this before adding another check.
 * This projection RETAINS THE PATH, so a path carries whatever the page put in it, secrets included:
 * `/reset/RESET-TOKEN-do-not-leak` projects verbatim, and so does
 * `/open/https%3A%2F%2Fu%3Ap%40db.internal%2F`, an ordinary encodeURIComponent'd redirect target
 * carrying REAL credentials in an ordinary path. That is the asserted contract ("origin
 * and path only", the doc comments on `OmegaBrowserInteractiveControl.href` and
 * `OmegaBrowserToolResult.accessibilitySnapshot`), not a hole in it. "Credentials" here means what the URL
 * parser calls credentials -- `url.username` / `url.password` -- the same definition the provider's
 * own allowed-origin validator and its `nativeEvidenceHttpLocation` / `nativeEvidenceOrigin`
 * guards use (`nativeEvidenceHttpLocation` / `nativeEvidenceOrigin` in index.ts and the allowed-origin
 * check in session-provider.ts), and every output of this function satisfies it. `/%40user:password%40evil.test/q/` projects to
 * `<page origin>/%40user:password%40evil.test/q/`, whose `username` and `password` are both empty
 * and whose host is the PAGE's host: no authority of the link's own reached the model, because the
 * link has none. Credential-SHAPED text inside a same-origin path is page content -- the same class
 * as the snapshot's `- text:` lines and `textPreview`, which hand a rendered
 * `https://user:password@host/x?token=...` to the model verbatim, by design, on every surface.
 * Three rounds tried to enumerate the shape and each was beaten by the next spelling: the literal
 * `@` above let `%40` through, a decoding round 3 let an `@` placed BEFORE the colon through
 * (`@user:password@evil.test`), and round 3 also refused `/wiki/Special:Search`, so it was refuted
 * and is not in this pin. A fourth attempt cannot close the class: no userinfo-shaped rule sees
 * `/open/https%3A%2F%2Fapi%2Fx%3Fapikey%3DSECRET`, and a decode-and-reparse rule that did would
 * also refuse the benign `/open/https%3A%2F%2Fdocs.example%2Fguide`. Refusing one more spelling
 * would only make the claim more confident while the class stayed exactly as open.
 *
 * `undefined` means "not projectable"; callers MUST drop the value rather than pass it through.
 * `base` resolves a raw relative href the way the in-page collectors resolve against
 * `document.baseURI`; with no base, a relative reference is not projectable.
 */
export function credentialSafeUrlOriginAndPath(value: string, base?: string): string | undefined {
  // Mirror the URL parser's own edge handling before inspecting characters, so ordinary sloppy
  // markup (`href="/orders\n  "`) keeps working: it strips leading/trailing C0-or-space and
  // removes every interior tab, LF and CR.
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) <= 0x20) end -= 1;
  const candidate = value
    .slice(0, end)
    .replace(/^[\u0000-\u0020]+/u, "")
    .replace(/[\u0009\u000A\u000D]/gu, "");
  if (candidate.length === 0) return undefined;

  let absolute: URL | undefined;
  try {
    absolute = new URL(candidate);
  } catch {
    absolute = undefined;
  }
  if (absolute !== undefined) {
    return absolute.protocol === "http:" || absolute.protocol === "https:"
      ? `${absolute.origin}${absolute.pathname}`
      : undefined;
  }

  if (base === undefined) return undefined;
  const structural = candidate.split(/[?#]/u)[0] ?? "";
  if (/[\u0000-\u001F\u007F"<>\\^`{|}]/u.test(structural)) return undefined;
  if (structural.includes("://")) return undefined;
  if ((structural.split("/")[0] ?? "").includes(":")) return undefined;

  let resolved: URL;
  try {
    resolved = new URL(candidate, base);
  } catch {
    return undefined;
  }
  if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return undefined;
  if (resolved.pathname.split("/").some((segment) => segment.includes("@") && (segment.split("@")[0] ?? "").includes(":"))) return undefined;
  return `${resolved.origin}${resolved.pathname}`;
}

/** The signature the page-realm collectors receive as their injected `projectUrl` parameter. */
export type CredentialSafeUrlProjection = typeof credentialSafeUrlOriginAndPath;
