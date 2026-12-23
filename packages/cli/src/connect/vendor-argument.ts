import { closestProviderNames, providerNameNotShown, shownProviderName, UNKNOWN_PROVIDER_EXIT_CODE } from "../provider-name-refusal.js";
import { configuredOAuthProviderIds } from "./providers.js";
import { CONNECT_VENDORS, NATIVE_CONNECT_VENDORS, VENDOR_PROFILES, vendorForBackend } from "./vendor-metadata.js";
import type { ConnectVendor } from "./store.js";

/** The exit code of a refused vendor name: a usage error; it exited 1 before. */
export const UNKNOWN_VENDOR_EXIT_CODE = UNKNOWN_PROVIDER_EXIT_CODE;

/**
 * Resolving "which vendor did the operator name?" for the credential commands.
 *
 * This is its own module because the answer gates a WRITE to the credential store, and the old
 * inline resolver could only say "anthropic" or "anthropic": it scanned every token for something
 * that looked like a vendor and fell back to the default when nothing matched. A mistyped provider
 * (`omega login anthropc …`) therefore silently overwrote the real Anthropic credential. The three
 * outcomes below are distinguishable, so a caller can refuse before touching the store.
 */
export type VendorArgument =
  /** No vendor named at all — the caller's documented default (or an interactive picker) applies. */
  | { readonly kind: "none" }
  /** A vendor id or alias, given as a positional (`anthropic`) or a flag (`--gemini`). */
  | { readonly kind: "vendor"; readonly vendor: ConnectVendor }
  /** A token in vendor position that names no known vendor. NEVER treat this as the default. */
  | { readonly kind: "unknown"; readonly token: string };

/**
 * Flags on the credential surface whose NEXT token is a value, not a vendor. Without this, a key
 * that happens to spell a vendor alias (`--key claude-…`) would select the vendor it spells.
 * Keep in sync with the flags `auth-command.ts` reads via `valueAfter`.
 */
export const VENDOR_ARGUMENT_VALUE_FLAGS: readonly string[] = ["--key", "--vendor", "--provider", "--model", "--enterprise-url", "--client-id", "--account"];

/** Subcommands of `omega auth` that operators occasionally type after `omega login`. */
const AUTH_SUBCOMMAND_HINTS: Readonly<Record<string, string>> = {
  status: "omega auth status",
  logout: "omega auth logout",
  list: "omega auth list",
  providers: "omega auth providers",
  switch: "omega auth switch",
  remove: "omega auth remove",
  refresh: "omega auth refresh"
};

/**
 * Whether interactive menu input looks like a pasted API key or token (known key prefixes,
 * long hex strings, UUIDs, or high-entropy mixed tokens) rather than a menu selection or provider name.
 */
export function looksLikePastedCredential(input: string): boolean {
  const value = input.trim();
  if (value.length < 16) return false;
  if (/^(?:sk-|pk-|rk_|sk_(?:live|test)_|whsec_|gh[pousr]_|glpat-|hf_|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-|eyJ[A-Za-z0-9_-]{8,}\.)/i.test(value)) {
    return true;
  }
  if (/^(?:Bearer|Basic)\s+\S{10,}/i.test(value)) return true;
  if (/^[0-9a-f]{24,}$/i.test(value)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return true;
  if (/^[A-Za-z0-9]{16,}$/.test(value) && /[0-9]/.test(value) && /[A-Za-z]/.test(value)) return true;
  if (value.length >= 20 && /^[A-Za-z0-9._:/+=-]+$/.test(value) && /[0-9]/.test(value) && /[A-Za-z]/.test(value)) {
    return true;
  }
  return false;
}

/** Every token a user may legitimately type to name a vendor: ids first, then aliases. */
export function knownVendorTokens(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const tokens: string[] = [];
  for (const vendor of [...CONNECT_VENDORS, ...NATIVE_CONNECT_VENDORS]) {
    tokens.push(vendor);
    for (const alias of VENDOR_PROFILES[vendor].aliases ?? []) {
      tokens.push(alias);
    }
  }
  tokens.push(...configuredOAuthProviderIds(env));
  return tokens;
}

/**
 * Read the vendor argument out of a credential-command argv.
 *
 * Scans left to right, skipping the values of value-taking flags. A `--<token>` flag resolves as a
 * vendor when it names one and is otherwise ignored (the surface has its own method flags). The
 * first bare positional is the vendor position: it resolves, or it is reported as unknown.
 */
export function resolveVendorArgument(
  args: readonly string[],
  valueFlags: readonly string[] | undefined = VENDOR_ARGUMENT_VALUE_FLAGS,
  env: NodeJS.ProcessEnv = process.env
): VendorArgument {
  const skipValueOf = new Set(valueFlags ?? VENDOR_ARGUMENT_VALUE_FLAGS);
  const configured = new Set(configuredOAuthProviderIds(env));
  const resolveName = (name: string): ConnectVendor | undefined => vendorForBackend(name) ?? (configured.has(name as ConnectVendor) ? name as ConnectVendor : undefined);
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] ?? "";
    if (token === "--vendor" || token === "--provider") {
      const value = args[index + 1]?.trim();
      if (value === undefined || value.length === 0) return { kind: "unknown", token: "" };
      index += 1;
      const vendor = resolveName(value);
      return vendor !== undefined ? { kind: "vendor", vendor } : { kind: "unknown", token: value };
    }
    if (skipValueOf.has(token)) {
      index += 1; // the next token is this flag's value, never a vendor
      continue;
    }
    if (token.startsWith("--provider=") || token.startsWith("--vendor=")) {
      // `--provider=<name>` / `--vendor=<name>` names the vendor as `--provider <name>` / `--vendor <name>` does: never ignored.
      const value = token.slice(token.indexOf("=") + 1).trim();
      if (value.length === 0) return { kind: "unknown", token: "" };
      const vendor = resolveName(value);
      return vendor !== undefined ? { kind: "vendor", vendor } : { kind: "unknown", token: value };
    }
    if (token.startsWith("-")) {
      const vendor = resolveName(token.replace(/^-+/, ""));
      if (vendor !== undefined) {
        return { kind: "vendor", vendor };
      }
      continue; // a method flag (--api-key/--oauth/--reuse/…) or an unrelated option
    }
    if (token.trim().length === 0) {
      continue;
    }
    const vendor = resolveName(token);
    return vendor !== undefined ? { kind: "vendor", vendor } : { kind: "unknown", token };
  }
  return { kind: "none" };
}

/**
 * The refusal message for an unknown vendor (exit code {@link UNKNOWN_VENDOR_EXIT_CODE}). It names the offending token only
 * when it is a word within a typo of a vendor (lead ruling 337 (3); else `the <flag> name given (not shown)`, `flag` being
 * `--provider` or `vendor`), the closest vendors when one is within a typo, and every vendor the build supports.
 */
export function unknownVendorMessage(token: string, command: string, flag = "vendor"): string {
  const ids = [...CONNECT_VENDORS, ...NATIVE_CONNECT_VENDORS, ...configuredOAuthProviderIds()].map((vendor) => {
    const aliases = VENDOR_PROFILES[vendor]?.aliases ?? [];
    return aliases.length > 0 ? `${vendor} (${aliases.join(", ")})` : vendor;
  });
  const known = [...CONNECT_VENDORS, ...NATIVE_CONNECT_VENDORS].map((vendor) => ({ name: vendor, aliases: VENDOR_PROFILES[vendor].aliases ?? [] }));
  const closest = closestProviderNames(token, known);
  const shown = shownProviderName(token, known);
  const subcommandHint = command === "login" ? AUTH_SUBCOMMAND_HINTS[token.trim().toLowerCase()] : undefined;
  const exampleLine = command === "auth logout"
    ? "Example: omega auth logout openai  (or omega auth logout --all; for custom providers, run omega providers remove <id>)\n"
    : `Example: omega ${command} anthropic --api-key  (prompts for the key without putting it on the command line; for a custom endpoint, run omega providers add --openai-compatible <url> --key-stdin)\n`;
  return (
    `Unsupported vendor${shown !== undefined ? ` '${shown}'` : `: ${providerNameNotShown(flag)}`}. Nothing was written; your stored credentials are unchanged.\n` +
    (subcommandHint !== undefined ? `Did you mean \`${subcommandHint}\`?\n` : "") +
    (closest.length > 0 ? `Closest: ${closest.join(", ")}.\n` : "") +
    `Supported vendors: ${ids.join(" · ")}\n` +
    exampleLine
  );
}

/** How a refusal names where `args`' vendor came from: `--provider` / `--vendor` when given, else `vendor`. */
export function vendorNameFlag(args: readonly string[]): string {
  if (args.some((token) => token === "--provider" || token.startsWith("--provider="))) return "--provider";
  if (args.some((token) => token === "--vendor" || token.startsWith("--vendor="))) return "--vendor";
  return "vendor";
}

/**
 * The vendors whose model server answers with no key: a local Ollama or LM Studio (`VendorProfile.keyless`).
 * A key stored or set for one is still sent, for a server that asks for one.
 */
export const LOCAL_SERVER_VENDORS: readonly ConnectVendor[] = CONNECT_VENDORS.filter((vendor) => VENDOR_PROFILES[vendor].keyless === true);

/** Every other vendor: it answers only once a credential (an API key, or a subscription login) is stored or set. */
export const API_KEY_VENDORS: readonly ConnectVendor[] = CONNECT_VENDORS.filter((vendor) => VENDOR_PROFILES[vendor].keyless !== true);
/** Single-source count of Connect vendors that accept an API key. */
export const API_KEY_VENDOR_COUNT = API_KEY_VENDORS.length;

/**
 * The vendors that need an API key, as one comma-separated list. The login help, the full reference and the setup
 * help read it, and name {@link LOCAL_SERVER_VENDORS} in {@link localServerNote} instead, so no page lists a local
 * server among the vendors that need a key (SURF-09: together the two lists are CONNECT_VENDORS).
 */
export function vendorListText(): string {
  return API_KEY_VENDORS.join(", ");
}

/** `ollama and lmstudio`. */
export function localServerVendorsText(): string {
  const names = [...LOCAL_SERVER_VENDORS];
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}`;
}

/**
 * The sentence every help page that speaks about credentials uses for the keyless vendors, so a page that says a
 * backend with no credential is refused also says which backends need none. help-keyless-claims.test.ts runs the
 * public help pages against it.
 */
export function localServerNote(): string {
  return `${localServerVendorsText()} ${LOCAL_SERVER_VENDORS.length === 1 ? "is a local model server and needs" : "are local model servers and need"} no key`;
}

/** The line the login, setup and full-reference help print after the API-key vendors: the vendors that need none. */
export function localServerLine(): string {
  return `Local model servers, no key needed: ${LOCAL_SERVER_VENDORS.join(", ")} (run \`omega chat --backend ${LOCAL_SERVER_VENDORS[0] ?? "ollama"}\`).`;
}
