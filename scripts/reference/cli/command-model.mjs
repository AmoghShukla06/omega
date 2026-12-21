/**
 * One family's help text -> the model's `command` symbol (CliCommand + Doc), plus parse diagnostics.
 */
import { cmp } from "./shard-io.mjs";
import { defaultFrom, envFrom, flagMentions, parseFlagTable, parseUsageLine, proseStart, withoutDefault } from "./parse-usage.mjs";
import { splitTop } from "./tokens.mjs";
import { sha16 } from "./hash.mjs";

const PROSE_SKIP = /^\s*$/;

/** "inspect and review traces" -> "Inspect and review traces." */
export function asSentence(text) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!flat) return "";
  return `${flat.charAt(0).toUpperCase()}${flat.slice(1)}${/[.!?]$/.test(flat) ? "" : "."}`;
}

function firstSentence(text) {
  const flat = String(text).replace(/\s+/g, " ").trim();
  const match = /^(.+?[.!?])(?:\s|$)/.exec(flat);
  return (match ? match[1] : flat).trim();
}

function argumentModel(arg) {
  const name = arg.name.replace(/^<|>$/g, "");
  return { name, ...(arg.optional ? { optional: true } : {}), ...(arg.rest ? { rest: true } : {}) };
}

function flagModel(flag, docs) {
  const entries = docs.filter((entry) => entry.name === flag.name || flag.aliases.includes(entry.name));
  const out = { name: flag.name };
  if (flag.aliases.length > 0) out.aliases = [...flag.aliases].sort();
  if (flag.value !== undefined) out.value = flag.value;
  if (flag.repeatable) out.repeatable = true;
  if (entries.length > 0) {
    const env = envFrom(entries.map((entry) => entry.text).join(" "));
    if (env) out.env = env;
    const standard = defaultFrom(entries[0].text);
    // The default is stated once, in the Default column: a "(default X)" or "Default: X." clause leaves the text.
    const own = standard !== undefined && entries.length === 1 && standard !== env;
    if (own) out.default = standard;
    const text = own ? withoutDefault(entries[0].text) || entries[0].text : entries[0].text;
    // Help tables often write a lowercase fragment ("print JSON"); the reference shows sentences.
    const markdown = entries.length === 1 ? asSentence(text) : entries.map((entry) => `- \`${entry.form}\`: ${asSentence(entry.text)}`).join("\n");
    out.doc = { summary: firstSentence(asSentence(text)), markdown };
  }
  return out;
}

/** Merge a flag seen on several lines into one entry per name. */
function mergeFlags(list) {
  const byName = new Map();
  for (const flag of list) {
    const found = byName.get(flag.name);
    if (!found) {
      byName.set(flag.name, { ...flag, aliases: [...flag.aliases] });
      continue;
    }
    if (found.value === undefined && flag.value !== undefined) found.value = flag.value;
    for (const alias of flag.aliases) if (!found.aliases.includes(alias)) found.aliases.push(alias);
    found.repeatable ||= flag.repeatable;
  }
  return [...byName.values()].sort((a, b) => cmp(a.name, b.name));
}

/**
 * Some families print their commands without the `omega <family>` prefix, under a `Commands:` heading:
 *   Commands:
 *     from-spec --spec a.json      (or the description on the next, deeper-indented line)
 * Rewrite those lines to the prefixed form so one parser reads every family; deeper continuation lines
 * become the command's trailing note.
 */
export function normalizeBareCommands(lines, command) {
  const out = [];
  let inBlock = false;
  for (const line of lines) {
    if (/^(Commands?|Subcommands?):\s*$/.test(line)) {
      inBlock = true;
      out.push(line);
      continue;
    }
    if (inBlock && line.trim() !== "") {
      if (!/^\s/.test(line)) {
        inBlock = false;
      } else if (/^ {2}[a-z][a-z0-9-]*(?:\|[a-z][a-z0-9-]*)*(?:\s|$)/.test(line) && !/^\s*omega\b/.test(line)) {
        out.push(`${command} ${line.trim()}`);
        continue;
      } else if (/^ {4,}[A-Za-z(]/.test(line) && out.length > 0 && out[out.length - 1].startsWith(`${command} `)) {
        out[out.length - 1] += `   ${line.trim()}`;
        continue;
      }
    }
    out.push(line);
  }
  return out;
}

/**
 * A family whose usage line names its commands in a placeholder (`omega auth <login|status|logout> …`)
 * may list each command's options as rows under it, without the `omega <family>` prefix:
 *     login   --<vendor> --api-key             store a vendor API key
 *             --key <value>                    provide the key inline
 *             --device | --headless            force the device-code flow
 *     status  [--json]                         show configured backends
 * Rewrite a row that starts with a named command to the prefixed form, and each `--flag` row under it to
 * `omega auth login [--key <value>]` (its description and wrapped lines dropped), so the flags attach to
 * that command. Only words the placeholder names start a row, and only when syntax follows (`-`, `[`, `<`):
 * `  list   show configured accounts` is a description. A rewritten flag row is not printed as such, so
 * `optionRows` names those lines: their flags count, their text is not a usage line.
 */
export function normalizePlaceholderRows(lines, command) {
  const escaped = command.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
  const named = new Set(lines.flatMap((line) => {
    const match = new RegExp(`^${escaped} <([a-z][a-z0-9-]*(?:\\|[a-z][a-z0-9-]*)+)>`).exec(line);
    return match ? match[1].split("|") : [];
  }));
  if (named.size === 0) return { lines, optionRows: new Set() };
  const out = [];
  const optionRows = new Set();
  let current;
  let rowIndent = 0;
  let column = 0;
  for (const line of lines) {
    const lead = /^\s*/.exec(line)[0].length;
    const row = /^ {2}([a-z][a-z0-9-]*)\s{2,}([-[<].*)$/.exec(line);
    if (row && named.has(row[1])) {
      current = row[1];
      rowIndent = lead;
      column = line.length - row[2].length;
      // The row keeps its indent, so a later row at that indent is not folded into this one's note.
      out.push(`${" ".repeat(lead)}${command} ${current} ${row[2]}`);
      continue;
    }
    // A flag row starts in the row's syntax column; a line indented further wraps a description.
    const flag = /^\s+(--?[A-Za-z][\w-]*(?: \| --?[A-Za-z][\w-]*)*)(.*)$/.exec(line);
    if (current !== undefined && flag && lead === column) {
      // Syntax only: the row's description is about the flag, not the command, so it must not become the
      // command's note. `--device | --headless` becomes `[--device|--headless]`.
      const syntax = flag[2].split(/\s{3,}/)[0].trimEnd();
      const rewritten = `${" ".repeat(rowIndent)}${command} ${current} [${flag[1].replace(/ \| /g, "|")}${syntax}]`;
      optionRows.add(rewritten);
      out.push(rewritten);
      continue;
    }
    // A wrapped description of a row: dropped with the row's description, so it is not read as syntax.
    if (current !== undefined && line.trim() !== "" && lead > column) continue;
    if (line.trim() === "" || lead <= rowIndent) current = undefined;
    out.push(line);
  }
  return { lines: out, optionRows };
}

/** A line that carries on the syntax of the usage line above it: `[--format a|b]`, `<file>`, `--out <path> [--json]`. */
function isSyntaxContinuation(text) {
  if (/^[[<(|]/.test(text)) return true;
  if (!/^--?[A-Za-z]/.test(text)) return false;
  return proseStart(splitTop(text), 0) === undefined && !/[.:]$/.test(text);
}

/**
 * Join what a help screen wraps under a subcommand's usage line back onto it:
 *   omega learn export --dataset <store.json> [--out train.jsonl]
 *                      [--holdout-ratio 0.2] [--format openai-chat|prompt-completion]   (syntax: joined)
 *       Export a fine-tune-ready JSONL for the curated rows.                          (sentence: the note)
 * Only lines indented past the usage line count. The note is set off by three spaces, the separator
 * parseUsageLine reads as "the usage ends here". On the family's own usage line (no subcommand) only
 * bracketed syntax is joined, as in
 *   omega chat [--backend <backend>] [--model <model>]
 *              [--workspace <dir>] [--json]
 * because what follows that line otherwise is the command's description.
 */
export function foldUsageLines(lines, heads) {
  const out = [];
  let open = -1;
  let indent = 0;
  let described = false;
  let family = -1;
  let familyIndent = 0;
  for (const line of lines) {
    const lead = /^\s*/.exec(line)[0].length;
    const text = line.trim();
    // A flag-table row (`--limit <n>   how many rows`) is never part of a usage line or its note.
    const flagRow = /^--?[A-Za-z][\w-]*(?:[ =][^\s]+)*\s{2,}\S/.test(text);
    if (family >= 0 && text !== "" && lead > familyIndent && /^\[/.test(text) && /\]$/.test(text) && !/\s{3,}\S/.test(text)) {
      out[family] += ` ${text}`;
      continue;
    }
    family = -1;
    if (open >= 0 && text !== "" && lead > indent && !flagRow && !/^\s*omega\s/.test(line)) {
      if (!described && isSyntaxContinuation(text)) {
        out[open] += ` ${text}`;
        continue;
      }
      // A sentence starts the note; once it has started, every deeper line carries it on.
      if (described || (/^[A-Z(]/.test(text) && !/^[A-Z][A-Z0-9_]+[:=]/.test(text))) {
        out[open] += described ? ` ${text}` : `   ${text}`;
        described = true;
        continue;
      }
    }
    open = -1;
    described = false;
    const parsed = parseUsageLine(line, heads);
    if (parsed && parsed.chain.length > 0) {
      open = out.length;
      indent = lead;
      described = Boolean(parsed.note);
    } else if (parsed && !parsed.note && (parsed.flags.length > 0 || parsed.args.length > 0)) {
      family = out.length;
      familyIndent = lead;
    }
    out.push(line);
  }
  return out;
}

/**
 * @param {{ name: string, aliases: string[], dispatchName: string }} family
 * @param {string} text  the family's help text
 */
export function parseFamily(family, text) {
  const names = [family.name, family.dispatchName, ...family.aliases].filter((n, i, all) => all.indexOf(n) === i);
  const heads = family.binary ? [family.binary] : names.map((n) => `omega ${n}`);
  const command = family.binary ?? `omega ${family.name}`;
  const { lines: rows, optionRows } = normalizePlaceholderRows(normalizeBareCommands(String(text).split("\n"), command), command);
  const lines = foldUsageLines(rows, heads);
  const usageLines = [];
  const prose = [];
  const unparsed = [];
  // Lines under an "Example:" heading are examples, not usage: their values are not arguments.
  let inExample = false;
  for (const line of lines) {
    if (/^\s*Examples?:\s*$/.test(line)) inExample = true;
    else if (line.trim() === "") inExample = false;
    const parsed = inExample ? undefined : parseUsageLine(line, heads);
    if (parsed && optionRows.has(line)) parsed.optionRow = true;
    if (parsed && (parsed.chain.length > 0 || parsed.flags.length > 0 || parsed.args.length > 0)) {
      usageLines.push(parsed);
    } else if (!parsed) {
      prose.push(line);
    }
  }
  const table = parseFlagTable(prose);
  const docs = table.entries;
  // Subcommand tree: a word at depth 2+ is a command only when a sibling line differs at that depth.
  const roots = new Map();
  const bare = { args: [], flags: [], usage: [] };
  const siblings = (prefix, depth) => new Set(usageLines.filter((u) => prefix.every((w, i) => u.chain[i]?.includes(w)) && u.chain[depth]).flatMap((u) => u.chain[depth]));
  // `agent-harness <models|run|bench> …` above one line per command is an overview of the command, not
  // a usage of each: it stays with the command itself.
  const overview = (usage) => usage.chain.length === 1 && usage.chain[0].length > 1 && usage.chain[0].every((word) => usageLines.some((u) => u !== usage && u.chain[0]?.length === 1 && u.chain[0][0] === word));
  // `omega auth <login|status|logout> [--api-key]` names the commands of the family in one placeholder:
  // its options belong to no one of them, so the line, its arguments and its flags stay with the
  // family. Each named command still gets an entry, with the line's note as its description unless a
  // line of its own has one. That note is about the line, not about each command it names, so an
  // authored description (scripts/docs/cli-reference-docs) replaces it (docFromPlaceholder).
  const placeholder = (usage) => usage.chain.length === 1 && usage.chain[0].length > 1 && usage.angled?.[0] === true;
  for (const usage of usageLines) {
    if (usage.chain.length === 0 || overview(usage) || placeholder(usage)) {
      bare.args.push(...usage.args.map(argumentModel));
      bare.flags.push(...usage.flags);
      bare.usage.push(usage.source);
      if (placeholder(usage)) {
        for (const word of usage.chain[0]) {
          let node = roots.get(word);
          if (!node) roots.set(word, (node = { name: word, path: [word], children: new Map(), usage: [], args: [], flags: [], notes: [] }));
          if (usage.note) (node.placeholderNotes ??= []).push(usage.note);
        }
        usage.placeholder = true;
      }
      continue;
    }
    for (const first of usage.chain[0]) {
      let node = roots.get(first);
      if (!node) roots.set(first, (node = { name: first, path: [first], children: new Map(), usage: [], args: [], flags: [], notes: [] }));
      let target = node;
      for (let depth = 1; depth < usage.chain.length; depth += 1) {
        const prefix = usage.chain.slice(0, depth).map((alts) => alts[0]);
        if (siblings(prefix, depth).size < 2 && !usage.chain[depth].some((w) => (roots.get(prefix[0])?.children.has(w)))) break;
        // Alternatives are siblings under one parent: `omega os processes <list|inspect|stop>`.
        const parent = target;
        for (const word of usage.chain[depth]) {
          let child = parent.children.get(word);
          if (!child) parent.children.set(word, (child = { name: word, path: [...parent.path, word], children: new Map(), usage: [], args: [], flags: [], notes: [] }));
          if (word === usage.chain[depth][0]) target = child;
        }
        // A last word with alternatives lists the verbs of a group: the line describes the group itself.
        if (usage.chain[depth].length > 1 && depth === usage.chain.length - 1) target = parent;
      }
      if (!usage.optionRow) target.usage.push(usage.source);
      target.args.push(...usage.args.map(argumentModel));
      target.flags.push(...usage.flags);
      if (usage.note) target.notes.push(usage.note);
      usage.target ??= target.path;
    }
  }
  const commandOf = (node) => {
    const fromPlaceholder = node.notes.length === 0 && (node.placeholderNotes?.length ?? 0) > 0;
    const out = {
      path: `${command} ${node.path.join(" ")}`,
      family: family.name,
      ...noteDoc(fromPlaceholder ? node.placeholderNotes : node.notes),
      usage: [...new Set(node.usage)],
      ...(node.args.length > 0 ? { arguments: dedupeArgs(node.args) } : {}),
      flags: mergeFlags(node.flags).map((flag) => flagModel(flag, docs)),
      ...(node.children.size > 0 ? { subcommands: [...node.children.values()].map(commandOf).sort(byPath) } : {})
    };
    // Not enumerable, so it never reaches a shard: only applyReferenceDocs reads it.
    if (fromPlaceholder) Object.defineProperty(out, "docFromPlaceholder", { value: true });
    return out;
  };
  const subcommands = [...roots.values()].map(commandOf).sort(byPath);
  const familyFlags = mergeFlags(bare.flags).map((flag) => flagModel(flag, docs));
  const known = new Set([...familyFlags.map((f) => f.name), ...subcommands.flatMap(allFlags)]);
  for (const entry of docs) {
    if (!known.has(entry.name) && ![...known].some((name) => entry.form.startsWith(name))) {
      familyFlags.push(flagModel({ name: entry.name, aliases: [], ...(entry.form.length > entry.name.length ? { value: entry.form.slice(entry.name.length).trim() } : {}) }, [entry]));
      known.add(entry.name);
    }
  }
  // Measured parse coverage: every --flag named in a usage line must exist in the model.
  const mentioned = new Set(usageLines.flatMap((u) => flagMentions(u.usageText)));
  for (const flag of mentioned) if (!known.has(flag) && !familyFlags.some((f) => f.aliases?.includes(flag)) && !subcommands.some((s) => hasAlias(s, flag))) unparsed.push(flag);
  // Headings that only introduce the usage lines or a flag table say nothing once those are modelled.
  const description = prose.filter((line, index) => !table.consumed.has(index) && !/^\s*(Usage|Commands?|Subcommands?|(?:Common |Global )?Options|Flags):\s*$/i.test(line));
  // A note on a bare line (`omega doctor [--fix]   diagnose your setup`) carries the line's flags and
  // argument count, so the caller can tell a note about the command from one about a single flag
  // (`omega login --reuse   reuse ...`).
  const notes = usageLines.filter((u) => u.note && !u.placeholder).map((u) => ({
    command: `${command}${u.target ? ` ${u.target.join(" ")}` : ""}`,
    note: u.note,
    bare: !u.target,
    ...(!u.target && (u.flags.length > 0 || u.args.length > 0) ? { flags: u.flags.map((f) => f.name), args: u.args.length } : {})
  }));
  return {
    usage: [...new Set(usageLines.filter((u) => !u.optionRow).map((u) => u.source))],
    arguments: dedupeArgs(bare.args),
    flags: familyFlags.sort((a, b) => cmp(a.name, b.name)),
    subcommands,
    prose: description,
    notes,
    flagMentions: mentioned.size,
    unparsed
  };
}

const byPath = (a, b) => cmp(a.path, b.path);

/** The notes printed beside a subcommand's usage lines, as its doc: the first sentence is the summary. */
function noteDoc(notes) {
  const unique = [...new Set(notes.map((note) => asSentence(note.replace(/^\((.*)\)$/, "$1"))))].filter(Boolean);
  if (unique.length === 0) return {};
  return { doc: { summary: firstSentence(unique[0]), markdown: unique.join("\n\n") } };
}

function allFlags(command) {
  return [...command.flags.flatMap((f) => [f.name, ...(f.aliases ?? [])]), ...(command.subcommands ?? []).flatMap(allFlags)];
}

function hasAlias(command, flag) {
  return allFlags(command).includes(flag);
}

function dedupeArgs(list) {
  const seen = new Set();
  return list.filter((arg) => (seen.has(arg.name) ? false : seen.add(arg.name)));
}

export { firstSentence, sha16 };
