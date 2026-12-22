// The literal credential shapes a deploy refuses to ship: one concern. The bundle scan reads them in every project file,
// and the build checks (build-config.ts) read them in the build commands and Dockerfile lines that reach the image.

/** High-confidence literal secret shapes, each with the words a refusal names it by. */
export const BUNDLE_CONTENT_SECRET_RULES: readonly (readonly [RegExp, string])[] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/, "an embedded private key"],
  [/\bsk-(?:ant-|proj-|live-|test-)[A-Za-z0-9_-]{16,}/, "an API key"],
  [/\b(?:sk|rk)_live_[A-Za-z0-9]{16,}/, "a live API key"],
  [/\bwhsec_[A-Za-z0-9_-]{16,}/, "a webhook secret"],
  [/\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}/, "a GitHub token"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/, "a GitHub personal access token"],
  [/\bglpat-[A-Za-z0-9_-]{16,}/, "a GitLab token"],
  [/\bhf_[A-Za-z0-9]{20,}/, "a Hugging Face token"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, "an AWS access key id"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, "a Google API key"],
  [/\bxox[baprs]-[A-Za-z0-9-]{16,}/, "a Slack token"],
  [/\bnpm_[A-Za-z0-9]{36}\b/, "an npm token"],
  [
    /\b(?:postgres(?:ql)?|rediss?|mongodb(?:\+srv)?):\/\/[^/\s:@]+:[^/\s@]+@/i,
    "a connection URI with an embedded password",
  ],
];

/** The first secret shape in `text`, or undefined. */
export function textSecretShape(text: string): string | undefined {
  return BUNDLE_CONTENT_SECRET_RULES.find(([pattern]) => pattern.test(text))?.[1];
}

/**
 * The first secret shape in a file's text, or undefined. The text is UTF-8, or UTF-16 (either byte order) when the file
 * starts with a UTF-16 byte-order mark or its first 8 KiB has the NUL bytes of UTF-16 text; other binary data is not text.
 */
export function contentSecretShape(content: Buffer): string | undefined {
  const text = decodedText(content);
  return text === undefined ? undefined : textSecretShape(text);
}

function decodedText(content: Buffer): string | undefined {
  const head = content.subarray(0, 8192);
  if (!head.includes(0)) return content.toString("utf8");
  const even = content.subarray(0, content.length - (content.length % 2));
  if (head[0] === 0xff && head[1] === 0xfe) return even.toString("utf16le");
  if (head[0] === 0xfe && head[1] === 0xff) return Buffer.from(even).swap16().toString("utf16le");
  // ASCII in UTF-16 puts a NUL in every other byte: the high byte of each unit, after it (LE) or before it (BE).
  let low = 0,
    high = 0;
  for (let at = 0; at + 1 < head.length; at += 2) {
    if (head[at] === 0) high += 1;
    if (head[at + 1] === 0) low += 1;
  }
  const units = Math.floor(head.length / 2);
  if (low * 2 > units && high * 8 < units) return even.toString("utf16le");
  if (high * 2 > units && low * 8 < units) return Buffer.from(even).swap16().toString("utf16le");
  return undefined;
}
