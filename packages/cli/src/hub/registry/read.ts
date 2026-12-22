/**
 * `omega hub list`, `search` and `show hub:p/n[@v]` against the registry. The registry's public reads
 * hold approved versions only, so nothing listed here is waiting for review. The tier shown is the
 * registry's record for the publisher, and the disclosure is the text the reviewing maintainer
 * confirmed (never the publisher's draft).
 */
import { DISCORD_URL } from "./config.js";
import type { RegistryCard, RegistryClient, RegistryEntry, RegistryVersion } from "./client.js";
import { formatRef, type HubRef } from "./refs.js";
import { describeTier, isRefused, resolveVersion } from "./resolve.js";

export interface RegistryListFilters {
  readonly q?: string;
  readonly kind?: string;
  readonly tag?: string;
  readonly keyless?: boolean;
}

const MAX_PAGES = 20;
const pad = (text: string, width: number) => (text.length >= width ? `${text.slice(0, width - 1)}…` : text.padEnd(width));
const count = (value: number | undefined) => (value ? String(value) : "-");

/** Every card matching the filters, following `next` up to 20 pages of 60. */
export async function fetchCards(client: RegistryClient, filters: RegistryListFilters): Promise<RegistryCard[]> {
  const params = new URLSearchParams({ page_size: "60" });
  if (filters.q) params.set("q", filters.q);
  if (filters.kind) params.set("kind", filters.kind);
  if (filters.tag) params.set("tag", filters.tag);
  if (filters.keyless) params.set("noKey", "1");
  const cards: RegistryCard[] = [];
  let next: string | null = `/entries?${params.toString()}`;
  for (let page = 0; next && page < MAX_PAGES; page += 1) {
    const body: { results: RegistryCard[]; next: string | null } = await client.json(next);
    cards.push(...body.results);
    next = body.next;
  }
  return cards;
}

export function renderCards(cards: readonly RegistryCard[]): string {
  if (cards.length === 0) return "No approved entries match.\n";
  const lines = [`${pad("REFERENCE", 34)} ${pad("KIND", 9)} ${pad("TITLE", 36)} ${pad("VERSION", 9)} ${pad("TIER", 19)} ${pad("NO KEY", 7)} ${pad("LIKES", 6)} INSTALLS 30D`];
  for (const card of cards) {
    lines.push(outsideLines([`${pad(`hub:${card.ref}`, 34)} ${pad(card.kind, 9)} ${pad(card.title ?? "", 36)} ${pad(card.latestVersion ?? "yanked", 9)} ${pad(describeTier(card.publisher.tier), 19)} ${pad(card.noKeyNeeded ? "yes" : "no", 7)} ${pad(count(card.likes), 6)} ${count(card.installs30d)}`]));
  }
  return `${lines.join("\n")}\n`;
}

export async function registryList(client: RegistryClient, filters: RegistryListFilters, json: boolean): Promise<string> {
  const cards = await fetchCards(client, filters);
  if (json) return `${JSON.stringify({ schema: "omega-hub-registry-list/v1", registry: client.registry, ...(filters.q ? { query: filters.q } : {}), entries: cards })}\n`;
  return `Registry: --registry ${client.registry}\n${renderCards(cards)}${cards.length > 0 ? `Approved versions on ${client.registry}. Add one: omega hub add hub:<publisher>/<name>\n` : ""}`;
}

function disclosureLines(meta: RegistryVersion): string[] {
  const d = meta.disclosure;
  if (!d) return ["Disclosure: none confirmed for this version."];
  return [
    "Disclosure, confirmed in review:",
    `  ${d.summary}`,
    `  Network:       ${d.network}`,
    `  Files:         ${d.files}`,
    `  Shell:         ${d.shell}`,
    `  Keeps running: ${d.background}`,
    `  Credentials:   ${d.credentials}`
  ];
}

export function renderShow(entry: RegistryEntry, meta: RegistryVersion, ref: HubRef & { version: string }): string {
  const manifest = meta.manifest;
  const keys = Array.isArray(manifest.keys) ? manifest.keys : [];
  const commit = meta.sourceCommit ? ` · from commit ${cutShaped(meta.sourceCommit, 7, HEX_SHAPE)}` : "";
  const lines = [
    `${manifest.title ?? entry.title ?? entry.name}  (${formatRef(ref)}, ${entry.kind})`,
    manifest.tagline ?? entry.tagline ?? "",
    `by ${entry.publisher.displayName ?? entry.publisher.handle} (${entry.publisher.handle}) · ${describeTier(entry.publisher.tier)} · ${manifest.license ?? "no licence"}`,
    `Reviewed by Future AGI${meta.approvedAt ? ` · ${cutShaped(meta.approvedAt, 10, DATE_SHAPE)}` : ""} · version ${meta.version} · digest ${cutShaped(meta.digest, 15, DIGEST_SHAPE)}${commit}`,
    ...(meta.status === "yanked" ? [`Yanked: ${meta.yankedReason ?? "no reason given"}`] : []),
    ...(entry.ranked === false ? [`Not ranked: ${entry.unrankedReason ?? "a maintainer took it out of the rankings"}`] : []),
    ...(meta.remixOf ? [`Derived from ${meta.remixOf}`] : []),
    "",
    ...disclosureLines(meta),
    "",
    keys.length === 0 ? "Keys needed: none. It runs without a key." : `Keys needed (names only): ${keys.map((key) => key.name).join(", ")}`,
    `Likes ${count(entry.likes)} · Installs, last 30 days ${count(entry.installs30d)}`,
    `Discuss on Discord: ${entry.discord ?? DISCORD_URL}`,
    "",
    `omega hub add ${formatRef(ref)}`,
    `Run from an Omega checkout's CLI: omega hub run ${formatRef(ref)}`,
    ""
  ];
  return outsideLines(lines);
}

export async function registryShow(client: RegistryClient, ref: HubRef, json: boolean, out: (text: string) => void, env: NodeJS.ProcessEnv = {}): Promise<number> {
  // With --json, stdout is one JSON document: a yank warning or a move notice goes into its `notices`.
  const notices: string[] = [];
  const resolved = await resolveVersion(client, ref, json ? (text: string) => void notices.push(text) : (text) => out(wrapOutside(text, terminalColumns())), { env, action: "Nothing was shown." });
  if (isRefused(resolved)) {
    out(`${notices.join("")}${resolved.message}\n`);
    return resolved.code;
  }
  if (json) out(`${JSON.stringify({ schema: "omega-hub-registry-show/v1", registry: client.registry, entry: resolved.entry, version: resolved.meta, notices: notices.map((text) => text.trimEnd()) })}\n`);
  else out(renderShow(resolved.entry, resolved.meta, resolved.ref));
  return 0;
}

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutShaped, DATE_SHAPE, HEX_SHAPE, DIGEST_SHAPE } from "../../display-cut.js";
import { outsideLines, terminalColumns, wrapOutside } from "../../consent-text.js";
