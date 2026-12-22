/**
 * `omega hub list`, `omega hub search` and `omega hub show`: read the catalog of a source and print
 * it. Nothing here runs entry code.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { DEFAULT_CAPTIONS, buildCatalog, firstSection, searchCatalog, type HubCatalog, type HubCatalogEntry } from "@omega/hub";
import type { HubSource } from "./hub-source.js";

export function loadCatalog(source: HubSource): HubCatalog {
  return buildCatalog(source.root, { commit: source.commit, hubDir: source.hubDir });
}

const pad = (text: string, width: number) => (text.length >= width ? `${text.slice(0, width - 1)}…` : text.padEnd(width));

/** What runs with no key: the scripted model, the echo model, or nothing. */
export function keylessLabel(entry: Pick<HubCatalogEntry, "models">): string {
  return { scripted: "scripted model", recorded: "recorded model", echo: "echo model", none: "no model" }[entry.models.keyless] ?? entry.models.keyless;
}

/** The table `list` and `search` print. */
export function renderTable(entries: readonly HubCatalogEntry[]): string {
  if (entries.length === 0) return "No entries match.\n";
  const lines = [`${pad("ID", 24)} ${pad("KIND", 9)} ${pad("TITLE", 40)} ${pad("NO KEY", 15)} LIVE MODELS`];
  for (const entry of entries) {
    const live = entry.models.live.map((item) => item.model).join(", ") || "-";
    lines.push(printableName(`${pad(entry.id, 24)} ${pad(entry.kind, 9)} ${pad(entry.title, 40)} ${pad(keylessLabel(entry), 15)} ${live}`));
  }
  return `${lines.join("\n")}\n`;
}

export interface ListFilters {
  readonly kind?: string;
  readonly tag?: string;
  /** Only entries that need no key at all (no live models, no service keys). */
  readonly keyless?: boolean;
}

export function filterEntries(entries: readonly HubCatalogEntry[], filters: ListFilters): HubCatalogEntry[] {
  return entries.filter(
    (entry) =>
      (filters.kind === undefined || entry.kind === filters.kind) &&
      (filters.tag === undefined || entry.tags.includes(filters.tag)) &&
      (!filters.keyless || (entry.models.live.length === 0 && entry.keys.length === 0))
  );
}

export function listCommand(catalog: HubCatalog, filters: ListFilters, json: boolean): string {
  const entries = filterEntries(catalog.entries, filters);
  if (json) return `${JSON.stringify({ schema: "omega-hub-list/v1", commit: catalog.commit, entries })}\n`;
  return renderTable(entries);
}

export function searchCommand(catalog: HubCatalog, words: string, json: boolean): string {
  const entries = searchCatalog(catalog.entries, words);
  if (json) return `${JSON.stringify({ schema: "omega-hub-search/v1", query: words, entries })}\n`;
  return renderTable(entries);
}

/** The three commands of an entry: add it, run it with no key, run it with a key. */
export function entryCommands(entry: HubCatalogEntry): string[] {
  const first = entry.models.live[0]?.model;
  return [`omega hub add ${entry.id}`, `omega hub run ${entry.id}`, ...(first ? [`omega hub run ${entry.id} --live ${first}`] : [])];
}

/** `show`: what the entry is, what it needs, its keys (names only), and the commands. */
export function showCommand(catalog: HubCatalog, source: HubSource, id: string, json: boolean, runnable = true): { text: string; code: number } {
  const entry = catalog.entries.find((item) => item.id === id);
  if (!entry) return { text: `No hub entry "${id}". See omega hub list.\n`, code: 3 };
  if (json) return { text: `${JSON.stringify({ schema: "omega-hub-show/v1", commit: catalog.commit, entry })}\n`, code: 0 };
  const readmePath = path.join(source.root, entry.path, "README.md");
  const summary = existsSync(readmePath) ? firstSection(readFileSync(readmePath, "utf8")) : "";
  const lines = [
    `${entry.title}  (${entry.id}, ${entry.kind}, ${entry.difficulty})`,
    entry.tagline,
    `by @${entry.author.github}${entry.author.kind === "maintainer" ? " (maintainer)" : ""} · ${entry.license} · added ${entry.added}${entry.remix_of ? ` · remix of ${entry.remix_of}` : ""}`,
    "",
    ...(summary ? [consentText(summary, 2000), ""] : []),
    `No key: ${keylessLabel(entry)}. ${entry.cast?.caption ?? DEFAULT_CAPTIONS[entry.models.keyless]}`,
    `Files (${entry.filesRoot}): ${entry.files.map((file) => file.path).join(", ")}`,
    `Uses: ${entry.imports.join(", ") || "node built-ins only"}`
  ];
  const requires = [
    entry.requires.node ? `node ${entry.requires.node}` : null,
    ...(entry.requires.bins ?? []),
    entry.requires.playwright ? "Playwright Chromium" : null
  ].filter((item): item is string => item !== null);
  if (requires.length > 0) lines.push(`Needs: ${requires.join(", ")}`);
  if (entry.models.live.length > 0) {
    lines.push("", `Live models (at most ${entry.models.maxCalls ?? "?"} model calls a run):`);
    for (const item of entry.models.live) lines.push(`  ${item.model}  needs ${item.keys.join(", ") || "no key"}${item.checked ? `  (checked live ${item.checked})` : ""}`);
  }
  if (entry.keys.length > 0) {
    lines.push("", "Keys (names only; values stay in your shell):");
    for (const key of entry.keys) lines.push(`  ${key.name}  ${key.for}  ${key.why}  ${key.get}`);
  }
  lines.push("", ...entryCommands(entry), ...(runnable ? [] : ["(omega hub run needs an Omega checkout: git clone https://github.com/future-agi/omega, then pnpm install and pnpm build there.)"]), "");
  return { text: lines.map(printableName).join("\n"), code: 0 };
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { printableName } from "../chat/terminal-text-sanitizer.js";
import { consentText } from "../consent-text.js";
