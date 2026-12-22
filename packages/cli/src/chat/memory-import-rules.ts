/** Splits a Claude Code or Codex memory file into whole rules for `/import <provider> memory`. */

/** One block of the file in reading order: a rule to import, or why the block holds none. */
export type MemoryRuleBlock =
  | { readonly text: string }
  | { readonly dropped: "frontmatter" | "comment" | "heading_only" | "empty" };

interface OpenBlock {
  readonly kind: "item" | "paragraph";
  /** Column of the item's marker; 0 for a paragraph. */
  readonly indent: number;
  text: string;
  /** The last line added: a colon at its end introduces whatever comes next. */
  lastLine: string;
  /** Number of the last numbered item read. */
  ordinal?: number;
  /** The block introduced the list below it, so the list is part of the rule. */
  introducesList?: boolean;
  /** The next line starts on its own line (after a code fence or a hard line break). */
  breakNext?: boolean;
}

const ENDS_WITH_COLON = /[:：][*_\s]*$/u;
const LIST_MARKER = /^(?:[-*+]|(\d{1,9})[.)])(?:[ \t]+(.*))?$/u;
const THEMATIC_BREAK = /^([-*_])(?:[ \t]*\1){2,}$/u;
const FENCE_OPEN = /^(?:`{3,}(?=[^`]*$)|~{3,})/u;

/**
 * Every rule comes back whole: wrapped lines, nested items, continuation paragraphs and code blocks stay with the item
 * or paragraph they belong to, a sentence that introduces a list keeps the list, and the headings above a rule are put
 * in front of it ("Never" above "push to main" is part of what the rule says). Where the Markdown is ambiguous the text
 * is kept together. A block that holds no rule is returned as dropped, so the receipt can name it.
 */
export function splitMemoryRules(source: string): readonly MemoryRuleBlock[] {
  const lines = source.replace(/^\uFEFF/u, "").split(/\r\n|\r|\n/u);
  const blocks: MemoryRuleBlock[] = [];
  const headings: { readonly level: number; readonly title: string; used: boolean }[] = [];
  let open: OpenBlock | undefined;
  let blank = false;
  let fence = "";
  let fenceIndent = 0;

  const close = (): void => {
    if (open === undefined) return;
    const text = open.text.trim();
    open = undefined;
    if (text.length === 0) {
      blocks.push({ dropped: "empty" });
      return;
    }
    if (text.startsWith("<!--") && text.indexOf("-->") === text.length - 3) {
      blocks.push({ dropped: "comment" });
      return;
    }
    for (const heading of headings) heading.used = true;
    const section = headings.map((heading) => heading.title).join(" > ");
    blocks.push({ text: section.length > 0 ? `${section}: ${text}` : text });
  };
  const leaveHeadings = (level: number): void => {
    while (headings.length > 0 && headings.at(-1)!.level >= level) {
      if (!headings.pop()!.used) blocks.push({ dropped: "heading_only" });
    }
  };
  const enterHeading = (level: number, title: string): void => {
    close();
    leaveHeadings(level);
    if (title.length > 0) headings.push({ level, title, used: false });
  };
  const append = (block: OpenBlock, text: string, ownLine: boolean): void => {
    const separator = block.text.length === 0 ? "" : ownLine || block.breakNext ? "\n" : " ";
    block.text += separator + text;
    block.lastLine = text;
    block.breakNext = false;
  };

  const start = frontmatterEnd(lines);
  if (start > 0) blocks.push({ dropped: "frontmatter" });
  for (let index = start; index < lines.length; index += 1) {
    const raw = lines[index]!;
    const line = raw.trim();
    const indent = indentOf(raw);
    if (open !== undefined && fence.length > 0) {
      append(open, raw.slice(Math.min(fenceIndent, indent)).trimEnd(), true);
      if (line.startsWith(fence) && line.replaceAll(fence.charAt(0), "").length === 0) {
        fence = "";
        open.breakNext = true;
      }
      continue;
    }
    if (line.length === 0) {
      blank = true;
      continue;
    }
    if (line.startsWith("<!--")) {
      blocks.push({ dropped: "comment" });
      while (index < lines.length && !lines[index]!.includes("-->")) index += 1;
      // Text after the comment, on its last line, is read as a line of its own.
      const rest = lines[index]?.slice(lines[index]!.indexOf("-->") + 3) ?? "";
      if (rest.trim().length > 0) {
        lines[index] = rest;
        index -= 1;
      }
      continue;
    }

    const inItem = open?.kind === "item" && indent > open.indent;
    if (indent < 4 && !inItem) {
      if (
        open?.kind === "paragraph" &&
        !open.introducesList &&
        !blank &&
        /^(?:=+|-+)$/u.test(line)
      ) {
        const title: string = open.text;
        open = undefined;
        enterHeading(line.startsWith("=") ? 1 : 2, title);
        continue;
      }
      if (THEMATIC_BREAK.test(line)) {
        close();
        continue;
      }
      const level = /^#{1,6}(?=[ \t]|$)/u.exec(line)?.[0].length;
      if (level !== undefined) {
        enterHeading(
          level,
          line
            .slice(level)
            .replace(/[ \t]#+$/u, "")
            .trim(),
        );
        continue;
      }
    }

    const introduced = open !== undefined && ENDS_WITH_COLON.test(open.lastLine);
    const marker = LIST_MARKER.exec(line);
    const ordinal = marker?.[1] === undefined ? undefined : Number(marker[1]);
    let text = line;
    let ownLine = blank || /^[|>]/u.test(line) || (open?.kind === "paragraph" && indent >= 4);
    let content = line;
    if (marker !== null && (blank || inItem || startsItem(open, ordinal))) {
      content = marker[2] ?? "";
      if (
        open !== undefined &&
        (inItem || open.introducesList || introduced || (open.kind === "paragraph" && !blank))
      ) {
        if (!inItem) {
          open.introducesList = true;
          if (ordinal !== undefined) open.ordinal = ordinal;
        }
        text = `${" ".repeat(Math.max(0, indent - open.indent))}${line}`;
        ownLine = true;
      } else {
        close();
        open = {
          kind: "item",
          indent,
          text: "",
          lastLine: "",
          ...(ordinal !== undefined ? { ordinal } : {}),
        };
        text = content;
      }
    } else if (blank && indent === 0 && !introduced && !FENCE_OPEN.test(line)) {
      close();
    }
    open ??= { kind: "paragraph", indent: 0, text: "", lastLine: "" };
    fence = FENCE_OPEN.exec(content)?.[0] ?? "";
    fenceIndent = indent;
    append(open, text, ownLine || fence.length > 0);
    if (/(?: {2}|\\)$/u.test(raw)) open.breakNext = true;
    blank = false;
  }
  close();
  leaveHeadings(1);
  return blocks;
}

/** Whether a marker directly under a line opens an item, not a wrapped line that happens to begin with a number. */
function startsItem(open: OpenBlock | undefined, ordinal: number | undefined): boolean {
  if (open === undefined || ordinal === undefined || ordinal === 1) return true;
  return open.ordinal !== undefined && (ordinal === open.ordinal || ordinal === open.ordinal + 1);
}

function indentOf(raw: string): number {
  const margin = /^[ \t]*/u.exec(raw)![0];
  return margin.replaceAll("\t", "    ").length;
}

/** The line after a YAML frontmatter block at the top of the file, or 0 when there is none. */
function frontmatterEnd(lines: readonly string[]): number {
  if (lines[0]?.trimEnd() !== "---") return 0;
  const end = lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)\s*$/u.test(line));
  const first = lines.slice(1, end).find((line) => line.trim().length > 0);
  return end > 0 && (first === undefined || /^[\w"'-]+\s*:(?:\s|$)/u.test(first)) ? end + 1 : 0;
}
