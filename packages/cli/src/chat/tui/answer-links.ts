import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { sanitizeLinkUrl } from "./markdown-format.js";

export interface AnswerLink { label: string; href: string; }

type LinkCandidate = { readonly label: string; readonly start: number; readonly end: number };

const targets = /https?:\/\/[^\s<>"'\x60]+|(?:\.\/|~\/)?(?:[\w.-]+\/)*[\w-]+\.[a-z0-9]{1,12}\b/giu;
const quotedTargets = /(["'\x60])((?:(?!\1)[^\r\n\\])+\.[a-z0-9]{1,12})\1/giu;

function candidatesIn(text: string): LinkCandidate[] {
  const candidates: LinkCandidate[] = [];
  for (const match of text.matchAll(quotedTargets)) {
    const label = match[2];
    if (label !== undefined && match.index !== undefined) {
      candidates.push({ label, start: match.index, end: match.index + match[0].length });
    }
  }
  for (const match of text.matchAll(targets)) {
    if (match.index === undefined || (match.index > 0 && !/[\s(`"'\[]/u.test(text[match.index - 1]!))) continue;
    candidates.push({ label: match[0], start: match.index, end: match.index + match[0].length });
  }
  return candidates.sort((a, b) => a.start - b.start || b.end - a.end);
}

/** Resolve files only when the reader asks. Keep terminal links inside the real workspace. */
export function answerLinks(text: string, workspace?: string, home: string = homedir()): AnswerLink[] {
  const found = new Map<string, AnswerLink>();
  const candidates = candidatesIn(text);
  let previousEnd = -1;
  for (const candidate of candidates) {
    if (candidate.start < previousEnd || found.size >= 20) continue;
    previousEnd = candidate.end;
    const label = candidate.label.replace(/[.,;!?)\]]+$/u, "");
    try {
      const url = sanitizeLinkUrl(label);
      if (url) {
        const parsed = new URL(url);
        if (!parsed.username && !parsed.password) found.set(label, { label, href: parsed.href });
      } else if (workspace && !label.includes("..") && !label.includes(":")) {
        const root = realpathSync(workspace);
        const expanded = label === "~" ? home : label.startsWith("~/") ? path.join(home, label.slice(2)) : label;
        const file = realpathSync(path.resolve(root, expanded));
        const relative = path.relative(root, file);
        if (!relative.startsWith("..") && !path.isAbsolute(relative) && statSync(file).isFile()) {
          found.set(label, { label, href: pathToFileURL(file).href });
        }
      }
    } catch { /* The original plain text remains available for missing files and malformed URLs. */ }
  }
  return [...found.values()];
}
