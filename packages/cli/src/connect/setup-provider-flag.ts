/**
 * `omega setup --provider <vendor>` and its alias `omega connect --provider <vendor>` (lead rulings 309 (1) and 410 Q1).
 *
 * `omega setup` read `--provider` only to refuse a name that is no vendor, so a vendor it knew was accepted and ignored:
 * `omega connect --provider openai` ran the generic setup and exited 0. Now the flag names the vendor the guided setup
 * sets up. A vendor whose key is already stored or set is reported ready; in a terminal, setup asks for that vendor's
 * key straight away instead of asking which vendor (a local model server needs none, so Enter stores nothing). In order,
 * after `--help`: a name that is no vendor keeps the unknown-vendor refusal, and no name after `--provider` is refused;
 * then `--json` or a headless flag (`--answers`, `--dry-run`, `--check`, ...), which do not read `--provider`, is refused
 * naming the answers' `backend`, and for a vendor that needs a key that login command ({@link setupProviderRefusal}); then
 * with no terminal, {@link setupVendorWithoutTerminal} names `omega login <vendor> --api-key --key <key>`, or for a local
 * model server how to start it and chat. Each refusal exits {@link SETUP_PROVIDER_REFUSED_EXIT_CODE}.
 */
import type { AuthCommandIo } from "../auth-command.js";
import { VENDOR_PROFILES, vendorForBackend } from "./backend.js";
import type { ConnectVendor } from "./store.js";
import { LOCAL_SERVER_VENDORS, UNKNOWN_VENDOR_EXIT_CODE, unknownVendorMessage } from "./vendor-argument.js";

/** The exit code of each refusal here: a usage error, as for a vendor name that is no vendor. */
export const SETUP_PROVIDER_REFUSED_EXIT_CODE = UNKNOWN_VENDOR_EXIT_CODE;

/**
 * What the first `--provider <name>` or `--provider=<name>` in `args` names: `none` with no `--provider`; `missing` with no
 * name after it (nothing, an empty name or another flag); `vendor` for a vendor id or alias; `unknown` for any other name.
 */
export type SetupProviderFlag =
  | { readonly kind: "none" }
  | { readonly kind: "missing" }
  | { readonly kind: "vendor"; readonly vendor: ConnectVendor }
  | { readonly kind: "claude-code" }
  | { readonly kind: "unknown"; readonly token: string; readonly flag?: string };

const SETUP_VALUE_FLAGS = new Set(["--provider", "--answers", "--client-id", "--enterprise-url", "--org"]);

export function setupProviderFlag(args: readonly string[]): SetupProviderFlag {
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] ?? "";
    if (token !== "--provider" && !token.startsWith("--provider=")) continue;
    const value = token === "--provider" ? args[index + 1] : token.slice("--provider=".length);
    if (value === undefined || value.trim() === "" || value.startsWith("-")) return { kind: "missing" };
    const normalized = value.trim().toLowerCase();
    if (normalized === "claude-code" || normalized === "claude-sub" || normalized === "claude-subscription") {
      return { kind: "claude-code" };
    }
    const vendor = vendorForBackend(value);
    return vendor !== undefined ? { kind: "vendor", vendor } : { kind: "unknown", token: value, flag: "--provider" };
  }
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] ?? "";
    if (token === "--") break;
    if (token.startsWith("-")) {
      if (SETUP_VALUE_FLAGS.has(token)) {
        index += 1;
      }
      continue;
    }
    const trimmed = token.trim();
    if (trimmed.length === 0) continue;
    const normalized = trimmed.toLowerCase();
    if (normalized === "claude-code" || normalized === "claude-sub" || normalized === "claude-subscription") {
      return { kind: "claude-code" };
    }
    const vendor = vendorForBackend(trimmed);
    return vendor !== undefined ? { kind: "vendor", vendor } : { kind: "unknown", token: trimmed, flag: "vendor" };
  }
  return { kind: "none" };
}

/** The command that stores a key for `vendor` with no terminal: `omega login openai --api-key --key <key>`. */
export function setupVendorLoginCommand(vendor: ConnectVendor): string {
  return `omega login ${vendor} --api-key --key <key>`;
}

/**
 * The refusal of `named` before setup reads anything, or `undefined` when setup runs: a name that is no vendor (the
 * unknown-vendor refusal), no name after `--provider`, or a vendor with `--json` or a headless flag (`receiptOrHeadless`).
 */
export function setupProviderRefusal(named: SetupProviderFlag, receiptOrHeadless: boolean): string | undefined {
  if (named.kind === "unknown") return unknownVendorMessage(named.token, "login", named.flag ?? "--provider");
  if (named.kind === "missing") {
    return "omega setup: --provider needs a vendor name after it, such as openai, so nothing was run. " +
      "Leave it out to choose one, or run: omega setup --provider <vendor>\n";
  }
  if (named.kind === "claude-code" && receiptOrHeadless) {
    return "omega setup --provider claude-code: --json and headless flags do not run interactive Claude Code setup. " +
      "Run `omega login --reuse` in a terminal (or `claude auth login --claudeai`), then `omega chat --backend claude-code`.\n";
  }
  if (named.kind !== "vendor" || !receiptOrHeadless) return undefined;
  const { vendor } = named;
  const login = LOCAL_SERVER_VENDORS.includes(vendor) ? "" : `; store its key with: ${setupVendorLoginCommand(vendor)}`;
  return `omega setup --provider ${vendor}: --json and the headless flags (--answers, --dry-run, --check, --smoke, --live, ` +
    "--model-smoke, --apply, --write) do not read --provider, so nothing was run. Name the backend in the answers instead: " +
    `omega setup --answers '{"backend":"${vendor}"}' --dry-run --check${login}\n`;
}

/** Writes a refusal of {@link setupProviderRefusal} or {@link setupVendorWithoutTerminal} to standard error; returns its exit code. */
export function writeSetupProviderRefusal(io: AuthCommandIo, text: string): number {
  (io.stderr ?? io.stdout).write(text);
  return SETUP_PROVIDER_REFUSED_EXIT_CODE;
}

/**
 * `omega setup --provider <vendor>` with no terminal to ask for its key, once setup found it not ready (or `--add` or
 * `--force` asked for a new key). A vendor that needs a key exits 2 naming {@link setupVendorLoginCommand}. A local model
 * server needs none, so nothing is stored and the message names {@link localServerNextStep}, never a login: with neither
 * flag it exits 0, and with `--add` or `--force`, which ask in a terminal for an optional key, it exits 2.
 */
export function setupVendorWithoutTerminal(io: AuthCommandIo, vendor: ConnectVendor, args: readonly string[]): number {
  if (LOCAL_SERVER_VENDORS.includes(vendor)) {
    const asked = ["--add", "--force"].filter((flag) => args.includes(flag));
    if (asked.length === 0) {
      io.stdout.write(`${vendor} is a local model server and needs no key, so nothing was stored. ${localServerNextStep(vendor)}\n`);
      return 0;
    }
    return writeSetupProviderRefusal(
      io,
      `omega setup --provider ${vendor} ${asked.join(" ")} asks in a terminal for an optional key, and there is none here, so nothing ` +
        `was stored. ${vendor} is a local model server and needs no key. ${localServerNextStep(vendor)}\n`
    );
  }
  return writeSetupProviderRefusal(
    io,
    `omega setup --provider ${vendor} asks for the ${vendor} key in a terminal, and there is none here, so nothing was stored. ` +
      `Store it with: ${setupVendorLoginCommand(vendor)}\n`
  );
}

/**
 * What a local model server needs instead of a key: the server started where `omega chat --backend <vendor>` looks for it,
 * then that command. Ollama's address follows `OLLAMA_HOST` (`vendorBaseUrl` in backend.ts, connect/ollama-host.ts), named
 * here as the variable, never its value; LM Studio's is its profile's address.
 */
export function localServerNextStep(vendor: ConnectVendor): string {
  const { label, baseUrl } = VENDOR_PROFILES[vendor];
  const server = `the ${label.replace(/ \(local\)$/, "")} server`;
  const start = vendor === "ollama"
    ? `Start ${server} (ollama serve), which omega chat looks for at OLLAMA_HOST or else ${baseUrl}`
    : `Start ${server}, which omega chat looks for at ${baseUrl}`;
  return `${start}, then run: omega chat --backend ${vendor}`;
}
