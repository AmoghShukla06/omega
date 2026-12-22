/**
 * Validates README benchmark sections against public-claim honesty rules:
 *  - Rejects bare ranking / SOTA / superhuman claims anywhere in README unless
 *    paired on the same line with BOTH a public https:// URL AND an explicit
 *    unverified/internal disclaimer.
 *  - Requires every data row in the Sealed internal evaluations table AND every
 *    benchmark bullet inside the collapsed <details> list to carry an explicit
 *    per-row/per-item unverified label or a public https:// artifact link.
 *  - Verifies Terminal-Bench 2.0 carries its 95% CI overlap disclosure and
 *    SWE-bench Multilingual carries its non-significant paired-60 disclosure.
 */

export const RANKING_CLAIM_PATTERN =
  /\b(?:14\s+full-suite|no\.?\s*1\b|number\s+1\b|1st\b|world\s+sota\b|sota\b|ranks?\s+(?:first|#1|no\.?\s*1|1st)|top\s+of\s+the\s+leaderboard|(?:statistically\s+)?superhuman)\b|#1\b/i;

export const PUBLIC_URL_PATTERN = /https?:\/\/\S+/i;

export const UNVERIFIED_LABEL_PATTERN =
  /not independently (?:audited|verified)|internal evaluation|unverified/i;

/**
 * @param {string} markdown
 * @returns {string[]} List of violation messages (empty when valid).
 */
export function validateReadmeBenchmarkClaims(markdown) {
  const errors = [];
  const lines = markdown.split(/\r?\n/u);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (RANKING_CLAIM_PATTERN.test(line)) {
      const hasPublicUrl = PUBLIC_URL_PATTERN.test(line);
      const hasUnverifiedLabel = UNVERIFIED_LABEL_PATTERN.test(line);
      if (!(hasPublicUrl && hasUnverifiedLabel)) {
        errors.push(
          `README.md:${i + 1} makes an unlabelled or unlinked ranking/SOTA/superhuman claim: ${line.trim()}`
        );
      }
    }
  }

  // Anchor on the section heading: the README nav bar and later prose also
  // link to "Sealed internal evaluations", and matching those first would
  // validate an empty slice instead of the real table.
  const sealedHeading = /^##\s+Sealed internal evaluations/mu.exec(markdown);
  const sealedStart = sealedHeading ? sealedHeading.index : -1;
  if (sealedStart === -1) {
    errors.push("README.md must contain the Sealed internal evaluations section");
    return errors;
  }

  const nextHeading = markdown.indexOf("\n## ", sealedStart + 1);
  const sealedSection =
    nextHeading === -1 ? markdown.slice(sealedStart) : markdown.slice(sealedStart, nextHeading);

  const tableRows = sealedSection
    .split(/\r?\n/u)
    .filter(
      (line) =>
        line.startsWith("|") &&
        !line.startsWith("| ---") &&
        !line.startsWith("|---") &&
        !line.startsWith("| Domain") &&
        !line.startsWith("| Benchmark") &&
        !line.startsWith("| Suite")
    );

  if (tableRows.length < 6) {
    errors.push(`Expected >= 6 sealed evaluation table rows, found ${tableRows.length}`);
  }

  for (const row of tableRows) {
    if (!UNVERIFIED_LABEL_PATTERN.test(row) && !PUBLIC_URL_PATTERN.test(row)) {
      errors.push(
        `Sealed benchmark table row lacks a per-row unverified label or public artifact URL: ${row}`
      );
    }
  }

  const detailsStart = sealedSection.indexOf("<details>");
  const detailsEnd = sealedSection.indexOf("</details>", detailsStart === -1 ? 0 : detailsStart);
  if (detailsStart === -1 || detailsEnd === -1) {
    errors.push("Sealed internal evaluations section must contain a <details> block");
  } else {
    const detailsBody = sealedSection.slice(detailsStart, detailsEnd);
    const collapsedBullets = detailsBody
      .split(/\r?\n/u)
      .filter((line) => /^\s{2,}-\s+\*\*/.test(line));
    if (collapsedBullets.length < 10) {
      errors.push(
        `Expected >= 10 collapsed benchmark bullets inside <details>, found ${collapsedBullets.length}`
      );
    }
    for (const bullet of collapsedBullets) {
      if (!UNVERIFIED_LABEL_PATTERN.test(bullet) && !PUBLIC_URL_PATTERN.test(bullet)) {
        errors.push(
          `Collapsed benchmark bullet lacks a per-item unverified label or public artifact URL: ${bullet.trim()}`
        );
      }
    }
  }

  const tb2Line = lines.find((line) => /Terminal-Bench 2\.0/.test(line));
  if (!tb2Line) {
    errors.push("README.md is missing the Terminal-Bench 2.0 evaluation line");
  } else {
    if (!/95%\s*CI/i.test(tb2Line) || !/84\.7%/.test(tb2Line)) {
      errors.push(
        "Terminal-Bench 2.0 line must disclose its 95% CI overlap with the published 84.7% baseline"
      );
    }
    if (RANKING_CLAIM_PATTERN.test(tb2Line)) {
      errors.push("Terminal-Bench 2.0 line must not carry a bare ranking claim");
    }
  }

  const sweMultiLine = lines.find((line) => /SWE-bench Multilingual/.test(line));
  if (!sweMultiLine) {
    errors.push("README.md is missing the SWE-bench Multilingual evaluation line");
  } else {
    if (!/paired-60/i.test(sweMultiLine) || !/non-significant/i.test(sweMultiLine)) {
      errors.push(
        "SWE-bench Multilingual line must disclose the non-significant matched paired-60 control"
      );
    }
    if (RANKING_CLAIM_PATTERN.test(sweMultiLine)) {
      errors.push("SWE-bench Multilingual line must not carry a bare ranking claim");
    }
  }

  // TrajectDB is a separate Apache-2.0 project in its own repository
  // (future-agi/trajectdb); Omega ships a client for it. It must not be
  // presented as part of the open-source Omega runtime in this repository, and
  // its headline must be the typical-workload median, never the needle-query
  // Cold P95 tail.
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!/TrajectDB/.test(line)) continue;
    if ([...line.matchAll(/\*\*([^*]+)\*\*/g)].some((m) => /138\.6/.test(m[1]))) {
      errors.push(`README.md:${i + 1} headlines the TrajectDB 138.6x needle-query tail; headline the median instead`);
    }
    if (/\d×/.test(line) && !/median/i.test(line)) {
      errors.push(`README.md:${i + 1} gives a TrajectDB speedup without its median figure`);
    }
    if (/\d×/.test(line) && !/v1\.4\.0/.test(line)) {
      errors.push(`README.md:${i + 1} gives a TrajectDB speedup without naming its v1.4.0 parity cohort`);
    }
    if (/open-source Omega runtime[^.]*TrajectDB/i.test(line)) {
      errors.push(`README.md:${i + 1} presents TrajectDB as part of the open-source Omega runtime (it is a separate Apache-2.0 project in its own repository; Omega ships a client)`);
    }
  }

  return errors;
}
