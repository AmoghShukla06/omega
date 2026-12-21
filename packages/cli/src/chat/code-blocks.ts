/**
 * Fenced code blocks in a Markdown reply, for `/copy code [n]` in line mode and in the full-screen
 * terminal. Only the code is returned: the fence lines and the info string are left out.
 *
 * Fences follow CommonMark: three or more backticks or tildes, indented at most three spaces. A
 * block closes on a fence of the same character that is at least as long; an unclosed block runs to
 * the end of the reply. Content lines lose up to as many leading spaces as the opening fence had.
 */

export interface CodeBlock {
  /** 1-based position in the reply: the `n` in `/copy code <n>`. */
  readonly n: number;
  /** The first word of the info string (`ts`, `python`), when there is one. */
  readonly lang?: string;
  /** The code, without fences and without a trailing newline. */
  readonly code: string;
  readonly lines: number;
}

const OPENING_FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/u;

export function extractCodeBlocks(markdown: string): CodeBlock[] {
  const rows = markdown.replace(/\r\n?/gu, "\n").split("\n");
  const blocks: CodeBlock[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const open = OPENING_FENCE.exec(rows[i]!);
    if (open === null) continue;
    const indent = open[1]!.length;
    const fence = open[2]!;
    const info = open[3]!.trim();
    // A backtick fence's info string cannot hold a backtick (that line is inline code, not a fence).
    if (fence[0] === "`" && info.includes("`")) continue;
    const content: string[] = [];
    let j = i + 1;
    for (; j < rows.length; j += 1) {
      if (isClosingFence(rows[j]!, fence)) break;
      content.push(stripIndent(rows[j]!, indent));
    }
    const lang = info.split(/\s+/u)[0];
    const code = content.join("\n");
    blocks.push({
      n: blocks.length + 1,
      ...(lang !== undefined && lang.length > 0 ? { lang } : {}),
      code,
      lines: content.length,
    });
    i = j;
  }
  return blocks;
}

function isClosingFence(row: string, fence: string): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u.exec(row);
  return match !== null && match[1]![0] === fence[0] && match[1]!.length >= fence.length;
}

function stripIndent(row: string, indent: number): string {
  let cut = 0;
  while (cut < indent && row[cut] === " ") cut += 1;
  return row.slice(cut);
}

/** The first non-blank line of a block, for the numbered list (callers sanitize it for the terminal). */
export function codeBlockFirstLine(block: CodeBlock, max = 60): string {
  const first =
    block.code
      .split("\n")
      .find((row) => row.trim().length > 0)
      ?.trim() ?? "";
  return first.length > max ? `${first.slice(0, max - 1)}…` : first;
}

export type CodeBlockSelection =
  | { readonly kind: "copy"; readonly block: CodeBlock; readonly total: number }
  | { readonly kind: "choose"; readonly blocks: readonly CodeBlock[] }
  | { readonly kind: "none" }
  | { readonly kind: "out-of-range"; readonly ordinal: number; readonly total: number };

/**
 * What `/copy code [n]` does with a reply: copy the only block, copy block `n`, or, when there are
 * several and no `n`, list them so the user can pick one. Nothing is copied unless a block is chosen.
 */
export function selectCodeBlock(markdown: string, ordinal?: number): CodeBlockSelection {
  const blocks = extractCodeBlocks(markdown);
  if (blocks.length === 0) return { kind: "none" };
  if (ordinal === undefined) {
    return blocks.length === 1
      ? { kind: "copy", block: blocks[0]!, total: 1 }
      : { kind: "choose", blocks };
  }
  const block = blocks[ordinal - 1];
  return block === undefined
    ? { kind: "out-of-range", ordinal, total: blocks.length }
    : { kind: "copy", block, total: blocks.length };
}

/** The label a receipt uses for a copied block: `code block 2 of 3 (ts, 14 lines)`. */
export function codeBlockLabel(block: CodeBlock, total: number): string {
  const position = total > 1 ? `code block ${block.n} of ${total}` : "the code block";
  const detail = [block.lang, `${block.lines} ${block.lines === 1 ? "line" : "lines"}`]
    .filter((part) => part !== undefined)
    .join(", ");
  return `${position} (${detail})`;
}

/** Plain-text messages shared by both surfaces. */
export function codeBlockNoneMessage(): string {
  return "The latest reply has no code blocks.";
}

export function codeBlockOutOfRangeMessage(ordinal: number, total: number): string {
  return `There is no code block ${ordinal}: the latest reply has ${total} ${total === 1 ? "code block" : "code blocks"}. /copy code lists them.`;
}

export function codeBlockChooseHeader(count: number): string {
  return `The latest reply has ${count} code blocks. Copy one with /copy code <n>:`;
}

/** One row of the numbered list; `clean` makes the first line safe for the surface it is written to. */
export function codeBlockListRow(block: CodeBlock, clean: (text: string) => string): string {
  const lang = block.lang !== undefined ? `[${clean(block.lang)}] ` : "";
  return `${block.n}. ${lang}${clean(codeBlockFirstLine(block))}`;
}
