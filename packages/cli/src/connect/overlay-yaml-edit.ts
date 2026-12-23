import { isDeepStrictEqual } from "node:util";
import { ownField } from "../own-fields.js";

/**
 * Change values in a hand-written `models.yaml` without rewriting the rest of it. The scanner below reads lines the
 * way core's `parseFrontmatterYaml` does and remembers where each value stands; the edit then replaces, adds or
 * removes only the values that differ. It never has to be right about every file: the caller reads the result back
 * with the real parser and refuses when the values are not the ones it asked for.
 */

/** The file cannot be changed in place. The message says why, never what the file holds. */
export class OverlayYamlEditError extends Error {}

type Values = { readonly [key: string]: unknown };
/** A line's content: `line` in the file, `at` where the content starts, `text` without its comment. */
interface Row {
  readonly line: number;
  readonly at: number;
  readonly text: string;
}
/** The value a node holds stands on `line` from `from` to `to`; a block's own lines follow, through `last`. */
interface Place {
  readonly line: number;
  readonly from: number;
  readonly to: number;
  readonly last: number;
}
interface Entry {
  readonly key: string;
  readonly first: Row;
  readonly value: Node;
}
type Node =
  | (Place & { readonly kind: "text"; readonly text: string })
  | (Place & { readonly kind: "map"; readonly at: number; readonly entries: readonly Entry[] })
  | (Place & {
      readonly kind: "list";
      readonly at: number;
      readonly items: readonly { readonly first: Row; readonly value: Node }[];
    });

const isValues = (value: unknown): value is Values =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/** The same text for equal values, whatever the order of their keys. */
function canonical(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join()}]`;
  if (!isValues(value)) return String(value);
  const fields = Object.entries(value).filter(([, field]) => field !== undefined);
  return `{${fields
    .map(([name, field]) => `${JSON.stringify(name)}:${canonical(field)}`)
    .sort()
    .join()}}`;
}
const isEmpty = (value: unknown): boolean =>
  Array.isArray(value) ? value.length === 0 : isValues(value) && Object.keys(value).length === 0;

/** Calls `visit` for each character outside quotes, until it returns true; the index it stopped at, or -1. */
function findUnquoted(text: string, visit: (ch: string, index: number) => boolean): number {
  let quote = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote !== "") quote = ch === quote ? "" : quote;
    else if (ch === '"' || ch === "'") quote = ch;
    else if (visit(ch, i)) return i;
  }
  return -1;
}
const keyColon = (text: string): number =>
  findUnquoted(text, (ch, i) => ch === ":" && (i + 1 === text.length || text[i + 1] === " "));
const isItem = (text: string): boolean => text === "-" || text.startsWith("- ");

function rowsOf(lines: readonly string[]): Row[] {
  return lines.flatMap((full, line) => {
    const comment = findUnquoted(
      full,
      (ch, i) => ch === "#" && (i === 0 || full[i - 1] === " " || full[i - 1] === "\t"),
    );
    const text = (comment < 0 ? full : full.slice(0, comment)).trimEnd();
    const at = text.length - text.trimStart().length;
    return text.length === 0 ? [] : [{ line, at, text: text.slice(at) }];
  });
}

const uneven = (row: Row): OverlayYamlEditError =>
  new OverlayYamlEditError(`line ${row.line + 1} does not line up with the entries around it`);

/** Reads the block at `rows[next]`; `next` moves past it. The empty place before it is where its value would stand. */
function readBlock(rows: readonly Row[], cursor: { next: number }, empty: Place): Node {
  const { at } = rows[cursor.next]!;
  const here = (): Row | undefined =>
    rows[cursor.next]?.at === at ? rows[cursor.next] : undefined;
  const value = (row: Row, skipped: number): Node => {
    const from = row.at + skipped + row.text.slice(skipped).search(/\S|$/);
    const place = { line: row.line, from, to: row.at + row.text.length, last: row.line };
    const next = rows[cursor.next];
    return from === place.to && next !== undefined && next.at > at
      ? readBlock(rows, cursor, place)
      : { kind: "text", ...place, text: row.text.slice(from - row.at) };
  };
  if (isItem(rows[cursor.next]!.text)) {
    const items: { first: Row; value: Node }[] = [];
    for (let row = here(); row !== undefined && isItem(row.text); row = here()) {
      cursor.next += 1;
      const inner = row.text.slice(1).trimStart();
      const column = row.at + row.text.length - inner.length;
      if (inner.length === 0 || /^[[{"']/.test(inner) || keyColon(inner) < 0) {
        items.push({ first: row, value: value(row, 1) });
        continue;
      }
      // A map whose first key stands after the dash: read it as if it had a line of its own.
      const own: Row[] = [{ line: row.line, at: column, text: inner }];
      while ((rows[cursor.next]?.at ?? -1) > row.at) own.push(rows[cursor.next++]!);
      const place = { line: row.line, from: column, to: column, last: row.line };
      const innerCursor = { next: 0 };
      items.push({ first: row, value: readBlock(own, innerCursor, place) });
      if (innerCursor.next !== own.length) throw uneven(own[innerCursor.next]!);
    }
    return { kind: "list", ...empty, at, items, last: items.at(-1)!.value.last };
  }
  const entries: Entry[] = [];
  for (let row = here(); row !== undefined; row = here()) {
    cursor.next += 1;
    const colon = keyColon(row.text);
    if (colon < 0)
      throw new OverlayYamlEditError(`line ${row.line + 1} is not a "key: value" entry`);
    entries.push({
      key: row.text.slice(0, colon).trim(),
      first: row,
      value: value(row, colon + 1),
    });
  }
  return { kind: "map", ...empty, at, entries, last: entries.at(-1)!.value.last };
}

/** The parts of an inline `[a, b]` or `{ k: v }`, as written; undefined for any other text. */
function inlineParts(
  text: string,
): { readonly parts: readonly string[]; readonly pad: string } | undefined {
  if (!/^(\[.*\]|\{.*\})$/.test(text)) return undefined;
  const inner = text.slice(1, -1);
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  findUnquoted(inner, (ch, i) => {
    if (ch === "[" || ch === "{") depth += 1;
    else if (ch === "]" || ch === "}") depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(inner.slice(start, i).trim());
      start = i + 1;
    }
    return false;
  });
  parts.push(inner.slice(start).trim());
  return {
    parts: parts.filter((part) => part.length > 0),
    pad: inner.trim() === "" ? (text[0] === "{" ? " " : "") : /^\s*/.exec(inner)![0],
  };
}

export interface OverlayYamlFormat {
  /** A value on its own lines, indented by `indent`. */
  readonly block: (value: unknown, indent: number) => string;
  readonly scalar: (value: unknown) => string;
  /** The value a piece of inline text holds. */
  readonly read: (text: string) => unknown;
  /** What makes an item of a list the same item after a change. */
  readonly identity: (item: unknown) => string;
}

/**
 * `text` with the values of `before` turned into those of `after`. Comments, order, quoting and indentation of
 * everything else stay as they are; the comments inside a removed entry go with it. Throws
 * {@link OverlayYamlEditError} when it cannot do that.
 */
export function editOverlayYaml(
  text: string,
  before: Values,
  after: Values,
  format: OverlayYamlFormat,
): string {
  const lines = text.split("\n");
  const eol = lines[0]!.endsWith("\r") ? "\r" : "";
  const gone = new Set<number>();
  const added = new Map<number, string[]>();
  const replaced = new Map<number, { from: number; to: number; text: string }>();

  /** The last of the comment lines right after `last` that are indented by at least `column`: they belong to it. */
  const withComments = (last: number, column: number): number => {
    let end = last;
    while (lines[end + 1]?.trimStart().startsWith("#") && lines[end + 1]!.search(/\S/) >= column)
      end += 1;
    return end;
  };
  const insert = (after: number, block: string): void => {
    added.set(after, [
      ...(added.get(after) ?? []),
      ...block
        .replace(/\n$/, "")
        .split("\n")
        .map((line) => line + eol),
    ]);
  };
  const replace = (place: Place, value: string): void => {
    const gap =
      value !== "" && place.from > 0 && /[:-]/.test(lines[place.line]![place.from - 1]!) ? " " : "";
    const from =
      value === "" ? lines[place.line]!.slice(0, place.from).trimEnd().length : place.from;
    replaced.set(place.line, { from, to: place.to, text: gap + value });
  };
  /** Takes out an entry's lines, and the comments after it that are indented as part of it. */
  const remove = (first: Row, last: number): void => {
    for (let i = withComments(last, first.at + 1); i >= first.line; i -= 1) gone.add(i);
  };
  /** New entries go after a block's last one and the comments that belong to it. */
  const append = (block: Place & { readonly at: number }, value: unknown): void =>
    insert(withComments(block.last, block.at), format.block(value, block.at));
  const inline = (value: unknown, old = ""): string => {
    if (!Array.isArray(value) && !isValues(value)) return format.scalar(value);
    const was = inlineParts(old);
    const pad = was?.pad ?? (Array.isArray(value) ? "" : " ");
    const wrap = (parts: readonly string[], open: string, close: string): string =>
      parts.length === 0 ? open + close : `${open}${pad}${parts.join(", ")}${pad}${close}`;
    if (Array.isArray(value)) {
      // Each part is read once: a list can hold thousands.
      const left = new Map<string, string[]>();
      for (const part of was?.parts ?? []) {
        const key = canonical(format.read(part));
        const same = left.get(key);
        if (same === undefined) left.set(key, [part]);
        else same.push(part);
      }
      return wrap(
        value.map((item) => left.get(canonical(item))?.shift() ?? inline(item)),
        "[",
        "]",
      );
    }
    const written = new Map(
      (was?.parts ?? []).map((part) => [part.slice(0, keyColon(part)).trim(), part]),
    );
    const keys = [
      ...[...written.keys()].filter((key) => ownField(value, key) !== undefined),
      ...Object.keys(value).filter((key) => !written.has(key)),
    ];
    return wrap(
      keys.map((key) => {
        const part = written.get(key);
        const oldValue = part?.slice(keyColon(part) + 1).trim();
        return oldValue !== undefined &&
          isDeepStrictEqual(format.read(oldValue), ownField(value, key))
          ? part!
          : `${key}: ${inline(ownField(value, key), oldValue)}`;
      }),
      "{",
      "}",
    );
  };

  const edit = (node: Node, was: unknown, now: unknown): void => {
    if (isDeepStrictEqual(was, now)) return;
    if (node.kind === "map" && isValues(was) && isValues(now)) {
      const again = node.entries.find((entry, i) =>
        node.entries.some((other, j) => j < i && other.key === entry.key),
      );
      if (again !== undefined)
        throw new OverlayYamlEditError(
          `line ${again.first.line + 1} repeats a key of the lines above it`,
        );
      const left = node.entries.filter((entry) => ownField(now, entry.key) !== undefined);
      if (left.length === 0) replace(node, isEmpty(now) ? "{}" : "");
      for (const entry of node.entries) {
        if (ownField(now, entry.key) !== undefined)
          edit(entry.value, ownField(was, entry.key), ownField(now, entry.key));
        else if (ownField(was, entry.key) !== undefined && node.line === entry.first.line)
          throw new OverlayYamlEditError(
            `line ${entry.first.line + 1} starts a list item with the value to remove`,
          );
        else if (ownField(was, entry.key) !== undefined) remove(entry.first, entry.value.last);
      }
      const extra = Object.keys(now).filter(
        (key) =>
          ownField(now, key) !== undefined && !node.entries.some((entry) => entry.key === key),
      );
      if (extra.length > 0)
        append(node, Object.fromEntries(extra.map((key) => [key, ownField(now, key)])));
      return;
    }
    if (
      node.kind === "list" &&
      Array.isArray(was) &&
      Array.isArray(now) &&
      was.length === node.items.length
    ) {
      const ids = was.map(format.identity);
      const wanted = now.map(format.identity);
      const places = new Map(wanted.map((id, i) => [id, i] as const).reverse());
      const kept = ids.filter((id) => places.has(id));
      const seen = new Set<string>();
      const twice = node.items.find((_, i) => seen.has(ids[i]!) || !seen.add(ids[i]!));
      if (twice !== undefined)
        throw new OverlayYamlEditError(
          `line ${twice.first.line + 1} repeats an item of the list above it`,
        );
      if (!isDeepStrictEqual(kept, wanted.slice(0, kept.length)))
        throw new OverlayYamlEditError(
          `the list at line ${node.items[0]!.first.line + 1} would have to change its order`,
        );
      if (now.length === 0) replace(node, "[]");
      node.items.forEach((item, i) => {
        const at = places.get(ids[i]!);
        if (at === undefined) remove(item.first, item.value.last);
        else edit(item.value, was[i], now[at]);
      });
      if (now.length > kept.length) append(node, now.slice(kept.length));
      return;
    }
    if (node.kind !== "text")
      throw new OverlayYamlEditError(`the value at line ${node.line + 1} would change its kind`);
    const blockLike = isValues(now) || (Array.isArray(now) && now.some(isValues));
    if (blockLike && !isEmpty(now) && (inlineParts(node.text)?.parts.length ?? 0) === 0) {
      // `models: []` or `models:` gets its first items: on their own lines, under the key.
      replace(node, "");
      const indent = lines[node.line]!.search(/[^\s-]/);
      insert(node.line, format.block(now, indent + 2));
    } else replace(node, inline(now, node.text));
  };

  const rows = rowsOf(lines);
  const cursor = { next: 0 };
  const start = { line: -1, from: 0, to: 0, last: lines.length - (lines.at(-1) === "" ? 2 : 1) };
  const root: Node =
    rows.length === 0
      ? { kind: "map", ...start, at: 0, entries: [] }
      : readBlock(rows, cursor, start);
  if (cursor.next !== rows.length) throw uneven(rows[cursor.next]!);
  // The writer leaves an empty section out. Here its key stays, with the comments around it.
  const target: Record<string, unknown> = { ...after };
  for (const [key, value] of Object.entries(before)) target[key] ??= Array.isArray(value) ? [] : {};
  if (rows.length === 0) insert(root.last, format.block(after, 0));
  else edit(root, before, target);

  return lines
    .flatMap((line, i) => {
      const change = replaced.get(i);
      const kept =
        change === undefined
          ? line
          : line.slice(0, change.from) + change.text + line.slice(change.to);
      return [...(gone.has(i) ? [] : [kept]), ...(added.get(i) ?? [])];
    })
    .join("\n");
}
