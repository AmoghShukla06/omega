/**
 * Channel reply formatting: converts the agent's Markdown into each platform's own formatting, so a reply arrives with
 * bold text, links and code blocks instead of literal `**`, `[text](url)` and code fences.
 *
 * The converters cover the common Markdown subset: bold, italic, strikethrough, inline code, fenced code blocks, links,
 * bullet and numbered lists, block quotes and headings (shown in bold). Anything else stays as text. Each converter is
 * a pure function of its input with no dependency, so the same committed reply gives the same output, and a
 * resumed send after a restart produces the same chunks.
 *
 * Links are kept only for `http:`, `https:` and `mailto:` URLs; any other `[text](url)` stays literal text. Model text
 * is escaped for the platform, so it cannot produce markup of its own: in Slack it cannot produce `<!channel>`, a
 * `<@U…>` mention or a link, and in Telegram or email HTML it cannot add a tag.
 *
 * Platform syntax: Slack mrkdwn (docs.slack.dev, "Formatting message text"), Telegram HTML style (core.telegram.org
 * Bot API, "Formatting options"), WhatsApp text formatting (WhatsApp Help Center, "How to format your messages").
 */
import { chunkMessage } from "../chunk.js";

/** One inline run of a Markdown line. */
type Inline =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "code"; readonly text: string }
  | { readonly kind: "strong" | "em" | "strike"; readonly children: readonly Inline[] }
  | { readonly kind: "link"; readonly href: string; readonly children: readonly Inline[] };

/** One block: a fenced code block, or one source line by what it starts with. */
type Block =
  | { readonly kind: "code"; readonly lang: string; readonly lines: readonly string[] }
  | { readonly kind: "heading" | "quote" | "text"; readonly inline: readonly Inline[] }
  | { readonly kind: "bullet"; readonly indent: string; readonly inline: readonly Inline[] }
  | { readonly kind: "number"; readonly indent: string; readonly number: string; readonly inline: readonly Inline[] }
  | { readonly kind: "blank"; readonly raw: string };

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,}(?!~))([^`]*)$/;
const HEADING_LINE = /^ {0,3}#{1,6}[ \t]+(?![ \t])(|.*?[^ \t\n\r\u2028\u2029])(?:[ \t]+#+)?[ \t]*$/;
const QUOTE_LINE = /^ {0,3}>[ \t]?(.*)$/;
const BULLET_LINE = /^([ \t]*)[-*+][ \t]+(?![ \t])(.*)$/;
const NUMBER_LINE = /^([ \t]*)(\d{1,9})[.)][ \t]+(?![ \t])(.*)$/;
/** A code block's language label as Telegram's `language-…` class takes it; anything else is dropped. */
const LANGUAGE_WORD = /^[A-Za-z0-9_+#.-]{1,32}$/;
const WORD_CHARACTER = /^[\p{L}\p{N}_]$/u;
const PUNCTUATION = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~";

const isSpace = (ch: string | undefined): boolean => ch === " " || ch === "\t" || ch === "\n" || ch === " ";
const isWordCharacter = (ch: string | undefined): boolean => ch !== undefined && WORD_CHARACTER.test(ch);
const withoutReturn = (line: string): string => (line.endsWith("\r") ? line.slice(0, -1) : line);

/** Whether `line` closes a fence opened with `marker`: the same character, at least as many, then only spaces. */
function closesFence(line: string, marker: string): boolean {
  const text = withoutReturn(line).trimStart();
  let count = 0;
  while (text[count] === marker[0]) count += 1;
  return count >= marker.length && text.slice(count).trim() === "";
}

function parseBlocks(markdown: string): Block[] {
  const lines = markdown.split("\n"), blocks: Block[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = withoutReturn(lines[index]!);
    const fence = FENCE_OPEN.exec(line);
    if (fence !== null) {
      const marker = fence[1]!, info = fence[2]!.trim().split(/\s+/)[0] ?? "";
      const body: string[] = [];
      let next = index + 1;
      for (; next < lines.length && !closesFence(lines[next]!, marker); next += 1) body.push(withoutReturn(lines[next]!));
      blocks.push({ kind: "code", lang: LANGUAGE_WORD.test(info) ? info : "", lines: body });
      index = next; // past the closing fence (an unclosed block runs to the end)
      continue;
    }
    if (line.trim() === "") { blocks.push({ kind: "blank", raw: line }); continue; }
    const heading = HEADING_LINE.exec(line);
    if (heading !== null) { blocks.push({ kind: "heading", inline: parseInline(heading[1]!) }); continue; }
    const quote = QUOTE_LINE.exec(line);
    if (quote !== null) { blocks.push({ kind: "quote", inline: parseInline(quote[1]!) }); continue; }
    const bullet = BULLET_LINE.exec(line);
    if (bullet !== null) { blocks.push({ kind: "bullet", indent: bullet[1]!, inline: parseInline(bullet[2]!) }); continue; }
    const numbered = NUMBER_LINE.exec(line);
    if (numbered !== null) { blocks.push({ kind: "number", indent: numbered[1]!, number: numbered[2]!, inline: parseInline(numbered[3]!) }); continue; }
    blocks.push({ kind: "text", inline: parseInline(line) });
  }
  return blocks;
}

/** The index just past the code span whose opening backtick run starts at `start`, or -1 when it never closes. */
function codeSpanEnd(source: string, start: number): number {
  let run = 0;
  while (source[start + run] === "`") run += 1;
  for (let at = start + run; at < source.length;) {
    if (source[at] !== "`") { at += 1; continue; }
    let close = 0;
    while (source[at + close] === "`") close += 1;
    if (close === run) return at + close;
    at += close;
  }
  return -1;
}

/** Where the closing `delim` of a run whose content starts at `from` is, skipping escapes and code spans; -1 when none. */
function findClose(source: string, from: number, delim: string, wordBound: boolean): number {
  for (let at = from; at < source.length; at += 1) {
    const ch = source[at];
    if (ch === "\\") { at += 1; continue; }
    if (ch === "`") {
      const end = codeSpanEnd(source, at);
      if (end > 0) { at = end - 1; continue; }
    }
    if (at > from && source.startsWith(delim, at) && !isSpace(source[at - 1])) {
      if (delim.length === 1 && (source[at + 1] === delim || source[at - 1] === delim)) continue; // part of a double run
      if (wordBound && isWordCharacter(source[at + delim.length])) continue;
      return at;
    }
  }
  return -1;
}

/** A `[label](href)` starting at `start` with an allowed URL, or undefined. */
function matchLink(source: string, start: number): { label: string; href: string; end: number } | undefined {
  let depth = 0, close = start + 1;
  for (; close < source.length; close += 1) {
    const ch = source[close];
    if (ch === "\\") { close += 1; continue; }
    if (ch === "\n") return undefined;
    if (ch === "[") depth += 1;
    else if (ch === "]") { if (depth === 0) break; depth -= 1; }
  }
  if (close >= source.length || close === start + 1 || source[close + 1] !== "(") return undefined;
  let parens = 0, end = close + 2;
  for (; end < source.length; end += 1) {
    const ch = source[end]!;
    if (isSpace(ch)) return undefined;
    if (ch === "(") parens += 1;
    else if (ch === ")") { if (parens === 0) break; parens -= 1; }
  }
  if (end >= source.length) return undefined;
  const href = source.slice(close + 2, end);
  return allowedHref(href) ? { label: source.slice(start + 1, close), href, end: end + 1 } : undefined;
}

/** Only web and mail links, with no control character: never `javascript:`, `data:` or a platform's own scheme. */
function allowedHref(href: string): boolean {
  for (let at = 0; at < href.length; at += 1) {
    const code = href.charCodeAt(at);
    if (code < 0x20 || code === 0x7f) return false;
  }
  const lower = href.toLowerCase();
  return (lower.startsWith("https://") && href.length > 8) || (lower.startsWith("http://") && href.length > 7) ||
    (lower.startsWith("mailto:") && href.length > 7);
}

/** CommonMark's code span rule: one leading and one trailing space are dropped when both are there. */
function trimCode(text: string): string {
  return text.length > 2 && text.startsWith(" ") && text.endsWith(" ") && text.trim() !== "" ? text.slice(1, -1) : text;
}

function parseInline(source: string, inLink = false): Inline[] {
  const out: Inline[] = [];
  let text = "";
  const push = (node: Inline): void => {
    if (text.length > 0) { out.push({ kind: "text", text }); text = ""; }
    out.push(node);
  };
  const delimited = (start: number, delim: string, kind: "strong" | "em" | "strike"): number => {
    const from = start + delim.length, first = source[from];
    const wordBound = delim[0] === "_";
    if (first === undefined || isSpace(first) || (delim.length === 1 && first === delim)) return -1;
    if (wordBound && isWordCharacter(source[start - 1])) return -1;
    const close = findClose(source, from, delim, wordBound);
    if (close < 0) return -1;
    push({ kind, children: parseInline(source.slice(from, close), inLink) });
    return close + delim.length;
  };
  for (let at = 0; at < source.length;) {
    const ch = source[at]!;
    if (ch === "\\" && at + 1 < source.length && PUNCTUATION.includes(source[at + 1]!)) { text += source[at + 1]; at += 2; continue; }
    if (ch === "`") {
      let run = 0;
      while (source[at + run] === "`") run += 1;
      const end = codeSpanEnd(source, at);
      if (end > 0) { push({ kind: "code", text: trimCode(source.slice(at + run, end - run)) }); at = end; continue; }
      text += source.slice(at, at + run); at += run; continue;
    }
    if (ch === "[" && !inLink) {
      const link = matchLink(source, at);
      if (link !== undefined) { push({ kind: "link", href: link.href, children: parseInline(link.label, true) }); at = link.end; continue; }
    }
    const pair = source.slice(at, at + 2);
    if (pair === "**" || pair === "__" || pair === "~~") {
      const end = delimited(at, pair, pair === "~~" ? "strike" : "strong");
      if (end > 0) { at = end; continue; }
      text += pair; at += 2; continue;
    }
    if (ch === "*" || ch === "_") {
      const end = delimited(at, ch, "em");
      if (end > 0) { at = end; continue; }
    }
    text += ch; at += 1;
  }
  if (text.length > 0) out.push({ kind: "text", text });
  return out;
}

/**
 * How one platform writes inline runs. Every method gets already-escaped content except `text`, `code` and
 * `nestedCode`.
 */
interface InlineStyle {
  text(value: string): string;
  code(value: string): string;
  /** Code inside bold, italic, strikethrough or a link, for a platform that cannot nest code there; `code` without it. */
  nestedCode?(value: string): string;
  strong(inner: string): string;
  em(inner: string): string;
  strike(inner: string): string;
  link(href: string, label: string, labelText: string): string;
}

const plainText = (nodes: readonly Inline[]): string =>
  nodes.map(node => (node.kind === "text" || node.kind === "code" ? node.text : plainText(node.children))).join("");

/**
 * Renders runs; a style nested in the same style (bold in a bold heading) is written once. `within` names the styles and
 * link around the runs, so code inside them takes the style's `nestedCode` form.
 */
function renderInline(nodes: readonly Inline[], style: InlineStyle, within: ReadonlySet<string> = new Set()): string {
  let out = "";
  for (const node of nodes) {
    if (node.kind === "text") out += style.text(node.text);
    else if (node.kind === "code") out += within.size > 0 && style.nestedCode !== undefined ? style.nestedCode(node.text) : style.code(node.text);
    else if (node.kind === "link") out += style.link(node.href, renderInline(node.children, style, new Set([...within, "link"])), plainText(node.children));
    else {
      const inner = renderInline(node.children, style, new Set([...within, node.kind]));
      out += within.has(node.kind) ? inner : style[node.kind](inner);
    }
  }
  return out;
}

const STRONG: ReadonlySet<string> = new Set(["strong"]);

/** One output line per source line, for the chat platforms, with each platform's code block and quote form. */
function renderLines(markdown: string, style: InlineStyle, blocks: {
  code(lang: string, body: string): string; quotes(lines: readonly string[]): string;
}): string {
  const out: string[] = [];
  let quotes: string[] = [];
  const flush = (): void => { if (quotes.length > 0) { out.push(blocks.quotes(quotes)); quotes = []; } };
  for (const block of parseBlocks(markdown)) {
    if (block.kind === "quote") { quotes.push(renderInline(block.inline, style)); continue; }
    flush();
    if (block.kind === "code") out.push(blocks.code(block.lang, block.lines.join("\n")));
    else if (block.kind === "heading") out.push(style.strong(renderInline(block.inline, style, STRONG)));
    else if (block.kind === "bullet") out.push(`${block.indent}• ${renderInline(block.inline, style)}`);
    else if (block.kind === "number") out.push(`${block.indent}${block.number}. ${renderInline(block.inline, style)}`);
    else if (block.kind === "text") out.push(renderInline(block.inline, style));
    else if (block.kind === "blank") out.push(block.raw);
  }
  flush();
  return out.join("\n");
}

const escapeHtmlText = (value: string): string => value.split("&").join("&amp;").split("<").join("&lt;").split(">").join("&gt;");
const escapeHtmlAttribute = (value: string): string => escapeHtmlText(value).split("\"").join("&quot;");

const SLACK_STYLE: InlineStyle = {
  // Slack's three control characters (docs.slack.dev, "Escaping text"): never a mention, a broadcast or a link.
  text: escapeHtmlText,
  code: value => `\`${escapeHtmlText(value)}\``,
  strong: inner => `*${inner}*`,
  em: inner => `_${inner}_`,
  strike: inner => `~${inner}~`,
  link: (href, label, labelText) => {
    // `|` would end the URL and `<` / `>` the link, so they are percent-encoded; `&` is escaped as Slack asks.
    const url = escapeHtmlText(href).split("|").join("%7C").split("&lt;").join("%3C").split("&gt;").join("%3E");
    return labelText === href || label === "" ? `<${url}>` : `<${url}|${label}>`;
  }
};

/**
 * Converts Markdown to Slack mrkdwn and escapes `&`, `<` and `>`, so the text cannot mention, broadcast or link on its own.
 *
 * Bold is `*bold*`, italic `_italic_`, strikethrough `~strike~`, and a link `<url|text>`.
 */
export function toSlackMrkdwn(markdown: string): string {
  return renderLines(markdown, SLACK_STYLE, {
    code: (_lang, body) => `\`\`\`\n${escapeHtmlText(body)}\n\`\`\``,
    quotes: lines => lines.map(line => `> ${line}`).join("\n")
  });
}

const TELEGRAM_STYLE: InlineStyle = {
  text: escapeHtmlText,
  code: value => `<code>${escapeHtmlText(value)}</code>`,
  // Telegram's nesting rules (Bot API, "Formatting options"): bold, italic and strikethrough cannot contain code, and a
  // link cannot contain code, so code there is written as its text.
  nestedCode: escapeHtmlText,
  strong: inner => `<b>${inner}</b>`,
  em: inner => `<i>${inner}</i>`,
  strike: inner => `<s>${inner}</s>`,
  link: (href, label) => `<a href="${escapeHtmlAttribute(href)}">${label === "" ? escapeHtmlText(href) : label}</a>`
};

/**
 * Converts Markdown to Telegram's HTML style, escaping every `<`, `>` and `&` outside a generated tag.
 *
 * It writes `<b>`, `<i>`, `<s>`, `<code>`, `<pre>`, `<blockquote>` and `<a href>` for `parse_mode: "HTML"`, and closes
 * every tag it opens. Code inside bold, italic, strikethrough or a link is written as text, as Telegram does not nest
 * code there.
 */
export function toTelegramHtml(markdown: string): string {
  return renderLines(markdown, TELEGRAM_STYLE, {
    code: (lang, body) => (lang === "" ? `<pre>${escapeHtmlText(body)}</pre>` : `<pre><code class="language-${lang}">${escapeHtmlText(body)}</code></pre>`),
    quotes: lines => `<blockquote>${lines.join("\n")}</blockquote>`
  });
}

const WHATSAPP_STYLE: InlineStyle = {
  text: value => value,
  code: value => `\`${value}\``,
  strong: inner => `*${inner}*`,
  em: inner => `_${inner}_`,
  strike: inner => `~${inner}~`,
  // WhatsApp has no link text; it links a bare URL itself.
  link: (href, label, labelText) => (labelText === href || label === "" ? href : `${label} (${href})`)
};

/**
 * Converts Markdown to WhatsApp formatting, writing a link as `text (url)`.
 *
 * Bold is `*bold*`, italic `_italic_`, strikethrough `~strike~`, and code keeps its backticks. WhatsApp has no escape
 * character, so other text is sent as it is.
 */
export function toWhatsAppText(markdown: string): string {
  return renderLines(markdown, WHATSAPP_STYLE, {
    code: (_lang, body) => `\`\`\`\n${body}\n\`\`\``,
    quotes: lines => lines.map(line => `> ${line}`).join("\n")
  });
}

const escapeEmail = (value: string): string => escapeHtmlAttribute(value).split("'").join("&#39;");
const EMAIL_STYLE: InlineStyle = {
  text: escapeEmail,
  code: value => `<code>${escapeEmail(value)}</code>`,
  strong: inner => `<strong>${inner}</strong>`,
  em: inner => `<em>${inner}</em>`,
  strike: inner => `<s>${inner}</s>`,
  link: (href, label) => `<a href="${escapeEmail(href)}">${label === "" ? escapeEmail(href) : label}</a>`
};

/**
 * Converts Markdown to an HTML email body whose every tag is generated here.
 *
 * HTML in the Markdown is escaped and shown as text; it is not passed through.
 */
export function toEmailHtml(markdown: string): string {
  const out: string[] = [];
  let paragraph: string[] = [], quotes: string[] = [];
  let list: { tag: "ul" | "ol"; start: string; items: string[] } | undefined;
  const flushParagraph = (): void => { if (paragraph.length > 0) { out.push(`<p>${paragraph.join("<br>\n")}</p>`); paragraph = []; } };
  const flushQuotes = (): void => { if (quotes.length > 0) { out.push(`<blockquote>${quotes.join("<br>\n")}</blockquote>`); quotes = []; } };
  const flushList = (): void => {
    if (list === undefined) return;
    const start = list.tag === "ol" && list.start !== "1" ? ` start="${Number(list.start)}"` : "";
    out.push(`<${list.tag}${start}>${list.items.map(item => `<li>${item}</li>`).join("")}</${list.tag}>`);
    list = undefined;
  };
  const flush = (): void => { flushParagraph(); flushQuotes(); flushList(); };
  for (const block of parseBlocks(markdown)) {
    if (block.kind === "text") { flushQuotes(); flushList(); paragraph.push(renderInline(block.inline, EMAIL_STYLE)); continue; }
    if (block.kind === "quote") { flushParagraph(); flushList(); quotes.push(renderInline(block.inline, EMAIL_STYLE)); continue; }
    if (block.kind === "bullet" || block.kind === "number") {
      flushParagraph(); flushQuotes();
      const tag = block.kind === "bullet" ? "ul" : "ol";
      if (list === undefined || list.tag !== tag) { flushList(); list = { tag, start: block.kind === "number" ? block.number : "1", items: [] }; }
      list.items.push(renderInline(block.inline, EMAIL_STYLE));
      continue;
    }
    flush();
    if (block.kind === "heading") out.push(`<p><strong>${renderInline(block.inline, EMAIL_STYLE, STRONG)}</strong></p>`);
    else if (block.kind === "code") out.push(`<pre><code>${escapeEmail(block.lines.join("\n"))}</code></pre>`);
  }
  flush();
  return `<!doctype html>\n<html><body>\n${out.join("\n")}\n</body></html>\n`;
}

/** Whether Markdown has anything to convert: a block other than plain lines, or an inline run other than text. */
export function hasMarkdownFormatting(markdown: string): boolean {
  return parseBlocks(markdown).some(block => block.kind !== "blank" &&
    (block.kind !== "text" || block.inline.some(node => node.kind !== "text")));
}

/** Decodes the four entities Telegram's HTML style uses (`&amp;` last, so an escaped entity stays literal text). */
const decodeHtmlEntities = (value: string): string =>
  value.split("&quot;").join("\"").split("&lt;").join("<").split("&gt;").join(">").split("&amp;").join("&");

/** The closing and plain opening tags {@link toTelegramHtml} writes. */
const TELEGRAM_TAGS: ReadonlySet<string> = new Set(["b", "/b", "i", "/i", "s", "/s", "code", "/code", "pre", "/pre", "blockquote", "/blockquote", "/a"]);
/** Whether `tag` (the text between `<` and `>`) is one {@link toTelegramHtml} writes. */
const isTelegramTag = (tag: string): boolean => TELEGRAM_TAGS.has(tag) ||
  (tag.length > 9 && tag.startsWith("a href=\"") && tag.endsWith("\"") && !tag.slice(8, -1).includes("\"")) ||
  (tag.length > 22 && tag.startsWith("code class=\"language-") && tag.endsWith("\"") && !tag.slice(12, -1).includes("\""));

/**
 * The plain text of HTML that {@link toTelegramHtml} produced: its tags dropped, a link written `text (url)`, entities
 * decoded. Any other `<…>` is kept as text, so raw text sent with `parse_mode` loses nothing. Used to send a chunk
 * again without `parse_mode` when Telegram cannot parse it.
 */
export function telegramPlainText(html: string): string {
  let out = "";
  const links: Array<{ href: string; from: number }> = [];
  for (let at = 0; at < html.length;) {
    if (html[at] !== "<") {
      const next = html.indexOf("<", at);
      out += next < 0 ? html.slice(at) : html.slice(at, next);
      at = next < 0 ? html.length : next;
      continue;
    }
    const end = html.indexOf(">", at);
    if (end < 0) { out += html.slice(at); break; }
    const tag = html.slice(at + 1, end);
    if (!isTelegramTag(tag)) { out += "<"; at += 1; continue; }
    if (tag.startsWith("a href=\"")) links.push({ href: tag.slice(8, -1), from: out.length });
    else if (tag === "/a") {
      const link = links.pop();
      if (link !== undefined && out.slice(link.from) !== link.href) out += ` (${link.href})`;
    }
    at = end + 1;
  }
  return decodeHtmlEntities(out);
}

/** The opening line a code block split across chunks reopens with, and the line that closes it. */
function fenceMarker(line: string): { open: string; close: string } | undefined {
  const fence = FENCE_OPEN.exec(withoutReturn(line));
  return fence === null ? undefined : { open: withoutReturn(line).trim(), close: fence[1]! };
}

/**
 * Keeps each Markdown chunk's code blocks whole: a block cut at a chunk's end is closed there and reopened in the next.
 * No chunk is left holding an empty block: a block that opens on a chunk's last line opens in the next chunk instead, a
 * closing line that starts a chunk is dropped (the chunk before closed the block), and a chunk left empty is skipped.
 */
function balanceFences(chunks: readonly string[]): string[] {
  const out: string[] = [];
  let open: { open: string; close: string } | undefined;
  for (const chunk of chunks) {
    const lines = chunk.split("\n");
    if (open !== undefined && closesFence(lines[0]!, open.close)) { lines.shift(); open = undefined; }
    const carried = open;
    let body = 0;
    for (const line of lines) {
      if (open === undefined) { open = fenceMarker(line); body = 0; }
      else if (closesFence(line, open.close)) open = undefined;
      else body += 1;
    }
    if (open !== undefined && open !== carried && body === 0) lines.pop();
    if (lines.length === 0) continue;
    let text = carried === undefined ? lines.join("\n") : `${carried.open}\n${lines.join("\n")}`;
    if (open !== undefined && (open === carried || body > 0)) text += `\n${open.close}`;
    out.push(text);
  }
  return out;
}

/**
 * Splits a reply into chunks of at most `max` characters, then formats each one with `format`.
 *
 * The Markdown is chunked first (whole lines where it can, see {@link chunkMessage}) so a tag or entity is not cut, and
 * a code block split across chunks is closed and reopened. A chunk whose formatted text is longer than `max` is split
 * again in proportion, so markup does not push a message over the limit. The result is a pure function of the
 * arguments: the same reply gives the same chunks, so a resumed send's chunk count still holds. Without `format` this
 * is {@link chunkMessage}.
 */
export function formatChunks(text: string, max: number, format?: (markdown: string) => string): string[] {
  if (format === undefined) return chunkMessage(text, max);
  const limit = Math.max(1, max), out: string[] = [];
  const place = (piece: string): void => {
    const formatted = format(piece);
    if (formatted.length <= limit) { out.push(formatted); return; }
    // Split in proportion to the markup's growth; when reopened code fences keep a part as long as the piece, halve.
    for (let budget = Math.min(piece.length - 1, Math.floor((piece.length * limit) / formatted.length)); budget >= 1; budget = Math.floor(budget / 2)) {
      const parts = balanceFences(chunkMessage(piece, budget));
      if (parts.every(part => part.length < piece.length)) { for (const part of parts) place(part); return; }
    }
    throw new RangeError("A formatted chunk cannot fit in a message. Set maxMessageLength higher.");
  };
  for (const piece of balanceFences(chunkMessage(text, limit))) place(piece);
  return out;
}
