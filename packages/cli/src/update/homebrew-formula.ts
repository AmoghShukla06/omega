/**
 * Homebrew tap formula URL resolution and Ruby formula version parsing (``).
 */

export const HOMEBREW_FORMULA = "future-agi/tap/omega";

/** Derive the raw GitHub formula URL (or Homebrew core API URL) for a Homebrew formula reference. Pure. */
export function homebrewTapFormulaUrl(formula: string): string | undefined {
  const trimmed = formula.trim();
  if (trimmed.length === 0) return undefined;
  const tapMatch = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/.exec(trimmed);
  if (tapMatch !== null) {
    const [, owner, tap, name] = tapMatch;
    if (!owner || !tap || !name) return undefined;
    const repo = tap.startsWith("homebrew-") ? tap : `homebrew-${tap}`;
    return `https://raw.githubusercontent.com/${owner}/${repo}/main/Formula/${name}.rb`;
  }
  if (/^[A-Za-z0-9._-]+$/.test(trimmed)) {
    return `https://formulae.brew.sh/api/formula/${trimmed}.json`;
  }
  return undefined;
}

/** Extract the package version from a Homebrew Ruby formula (explicit `version "..."` or tarball URL). Pure. */
export function parseHomebrewFormulaVersion(formulaSource: string): string | undefined {
  const explicit = /^\s*version\s+["'](\d+(?:\.\d+){1,3}(?:-[0-9A-Za-z.-]+)?)["']/m.exec(formulaSource);
  if (explicit?.[1]) return explicit[1];
  const fromTarball = /^\s*url\s+["'][^"']*\/omega-cli-(\d+(?:\.\d+){1,3}(?:-[0-9A-Za-z.-]+)?)\.(?:tar\.gz|tgz)["']/m.exec(formulaSource);
  if (fromTarball?.[1]) return fromTarball[1];
  const fromReleaseTag = /^\s*url\s+["'][^"']*\/releases\/download\/v(\d+(?:\.\d+){1,3}(?:-[0-9A-Za-z.-]+)?)\//m.exec(formulaSource);
  return fromReleaseTag?.[1];
}

export async function fetchHomebrewFormulaLatestVersion(formula: string = HOMEBREW_FORMULA): Promise<string | undefined> {
  const url = homebrewTapFormulaUrl(formula);
  if (url === undefined) return undefined;
  try {
    const res = await fetch(url, {
      headers: { accept: url.endsWith(".json") ? "application/json" : "text/plain" },
      signal: AbortSignal.timeout(5_000)
    });
    if (!res.ok) return undefined;
    if (url.endsWith(".json")) {
      const data = (await res.json()) as unknown;
      if (data !== null && typeof data === "object" && Object.hasOwn(data, "versions")) {
        const versions = (data as Record<string, unknown>)["versions"];
        if (versions !== null && typeof versions === "object" && Object.hasOwn(versions, "stable")) {
          const stable = (versions as Record<string, unknown>)["stable"];
          if (typeof stable === "string" && stable.trim().length > 0) return stable.trim();
        }
      }
      return undefined;
    }
    return parseHomebrewFormulaVersion(await res.text());
  } catch {
    return undefined;
  }
}
