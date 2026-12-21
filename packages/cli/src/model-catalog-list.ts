/**
 * `omega models` — the catalog listing the unstuck copy has always promised.
 *
 * `UNKNOWN_MODEL_FIX` tells a stuck operator to "run `omega models` to see the catalog". Measured
 * before this existed: `models` was a bare alias of `model`, so it exited 0 and printed provider
 * SMOKE/CONFORMANCE/route-policy help — no catalog anywhere in it. Someone who followed the
 * instruction after a `--model` typo learned nothing and was no less stuck, which is worse than
 * silence because it spends their trust in the error message.
 *
 * The listing reads the same `catalogBackedRegistry` the `--model` validator reads, so what it
 * prints is exactly what that check accepts. Any other source could drift and send an operator to a
 * model the validator would then refuse.
 */
import { catalogModelIdsForVendor } from "./connect/models-dev.js";
import { providerChoicesText, providerNameNotShown, shownProviderName, UNKNOWN_PROVIDER_EXIT_CODE } from "./provider-name-refusal.js";
import { catalogBackedRegistry } from "./providers/catalog-registry.js";

export interface ModelCatalogListIo {
  readonly stdout?: { write(chunk: string): void };
  /** Where `--json` writes a refusal, so standard output stays JSON (default `process.stderr`). */
  readonly stderr?: { write(chunk: string): void };
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** Providers whose model set is a live proxy, so the catalog is advisory rather than a gate. */
const PASSTHROUGH_NOTE: Readonly<Record<string, string>> = {
  openrouter: "proxy — any upstream id routes, listing is advisory"
};

function parseFlag(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index >= 0 && index + 1 < args.length) return args[index + 1];
  const inline = args.find((a) => a.startsWith(`${flag}=`));
  return inline?.slice(flag.length + 1);
}

/**
 * `--provider` given with no id after it: nothing, a blank id, `--provider=` or another flag next.
 * {@link parseFlag} read nothing as no filter, so `omega models --provider` listed every provider, and the next flag as an id.
 */
function providerIdMissing(args: readonly string[]): boolean {
  const index = args.indexOf("--provider");
  const value = index >= 0 ? args[index + 1] : args.find((a) => a.startsWith("--provider="))?.slice("--provider=".length);
  return (index >= 0 || value !== undefined) && (value === undefined || value.trim() === "" || value.startsWith("-"));
}

export async function modelCatalogList(
  args: readonly string[],
  io: ModelCatalogListIo = {}
): Promise<number> {
  const write = (line: string): void => {
    (io.stdout ?? process.stdout).write(`${line}\n`);
  };
  const env = io.env ?? process.env; if (args[0] === "refresh") { const [, ...rest] = args; return await (await import("./connect/model-list-refresh.js")).modelsRefreshCommand(rest, io); } // `omega models refresh`
  const json = args.includes("--json");
  const providerFilter = parseFlag(args, "--provider")?.trim().toLowerCase();
  const grep = parseFlag(args, "--grep")?.trim().toLowerCase();

  const { registry, source, models } = await catalogBackedRegistry({ env }); const overlay = loadModelRegistry({ env: env as NodeJS.ProcessEnv }); if (providerFilter !== undefined && overlay.providers.some((p) => p.id === providerFilter)) return listCustomProvider(providerFilter, overlay, grep, json, write);
  /** A usage error: exit 2, in either output mode, before anything is listed (on standard error with `--json`). */
  const refuse = (text: string): number => {
    if (json) (io.stderr ?? process.stderr).write(`${text}\n`);
    else write(text);
    return UNKNOWN_PROVIDER_EXIT_CODE;
  };
  // No id after `--provider` listed every provider, or read the next flag as an id.
  if (providerIdMissing(args)) {
    return refuse(`omega models: --provider needs a provider id after it, such as openai, so nothing was listed. Known: ${registry.listProviders().map((p) => p.id).join(", ")}.`);
  }
  // A `--provider` the catalog does not have is a usage error, with the closest ids and then every
  // id (lead ruling 410 Q3). It exited 1 (text) or 0 (`--json`).
  if (providerFilter !== undefined && !registry.listProviders().some((p) => p.id === providerFilter)) {
    const known = registry.listProviders().map((p) => ({ name: p.id })), shown = shownProviderName(providerFilter, known);
    return refuse(`No provider${shown !== undefined ? ` "${shown}"` : `: ${providerNameNotShown("--provider")}`}. ${providerChoicesText(providerFilter, known)}`);
  }
  const providers = registry
    .listProviders()
    .filter((p) => providerFilter === undefined || p.id === providerFilter)
    .map((p) => ({
      id: p.id,
      label: p.label,
      // The provider's own default model and the bundled snapshot ids join the registry's: they are what
      // `omega chat --backend <vendor>` runs, `--model` accepts and the /model picker shows, so a fresh
      // install (no models.dev cache) must not list fewer models than it will run.
      modelIds: [
        ...new Set([
          ...registry.listModelIds(p.id),
          ...registry.listEndpoints(p.id).flatMap((e) => (e.defaultModel !== undefined ? [e.defaultModel] : [])),
          ...catalogModelIdsForVendor(p.id),
          // The model registry overlay (~/.omega/models.json, ./.omega/models.json): added models join, hidden ones leave.
          ...overlayModelsForVendor(p.id, overlay).map((model) => model.id)
        ])
      ]
        .filter((id) => !isModelHidden(p.id, id, overlay))
        .filter((id) => grep === undefined || id.toLowerCase().includes(grep))
    }))
    .concat(overlay.providers
      .filter((custom) => providerFilter === undefined || custom.id === providerFilter)
      .map((custom) => ({
        id: custom.id,
        label: custom.label ?? custom.id,
        modelIds: overlayModelsForVendor(custom.id, overlay).map((model) => model.id).filter((id) => grep === undefined || id.toLowerCase().includes(grep))
      })))
    .filter((p) => p.modelIds.length > 0 || providerFilter !== undefined);

  if (json) {
    write(JSON.stringify({ source, catalogModels: models, providers, ...overlayListingJson(overlay) }, null, 2));
    return 0;
  }
  for (const error of overlay.errors) write(`models.json error (file not applied): ${error}`);

  if (source === "builtin") {
    // Say so plainly: an operator comparing this against a vendor's website needs to know the local
    // snapshot is absent, not that the vendor has three models.
    write("No models.dev snapshot cached — showing built-in providers only.");
    write("Run a chat once (or `omega setup`) to populate ~/.omega/models-dev.json.");
    write("");
  }

  if (providers.length === 0) {
    write(
      providerFilter !== undefined
        ? `No provider "${providerFilter}". Run \`omega models\` for the full list.`
        : "No models matched."
    );
    return providerFilter !== undefined || grep !== undefined ? 1 : 0;
  }

  for (const provider of providers) {
    const note = PASSTHROUGH_NOTE[provider.id];
    const count = provider.modelIds.length;
    write(`${provider.label} (${provider.id}) — ${count} model${count === 1 ? "" : "s"}${note !== undefined ? ` · ${note}` : ""}`);
    // A full listing is thousands of lines; show a sample and tell the operator how to see the rest,
    // rather than making them pipe a wall of text into `less` to answer "is my model here?".
    const shown = grep !== undefined || providerFilter !== undefined ? provider.modelIds : provider.modelIds.slice(0, 8);
    for (const id of shown) write(`  ${id}${overlayRowNote(provider.id, id, overlay)}`);
    if (shown.length < count) {
      write(`  … ${count - shown.length} more — \`omega models --provider ${provider.id}\``);
    }
    write("");
  }
  write("Filter: `omega models --provider <id>` · `omega models --grep <text>` · `--json`");
  return 0;
}

// Imported last (imports are hoisted) so the line numbers above stay put for the docs that cite them.
import { isModelHidden, loadModelRegistry, overlayModelsForVendor, type MergedModelRegistry } from "./connect/model-registry-overlay.js";
import { describeOverlayModel } from "./models-registry-command.js";

/** `  · models.json: 1M ctx · $2/$8 per 1M` after a model the overlay defines; empty for a catalog-only model. */
function overlayRowNote(provider: string, id: string, overlay: MergedModelRegistry): string {
  const entry = overlay.models.find((model) => model.provider.toLowerCase() === provider.toLowerCase() && model.id === id);
  return entry !== undefined ? `  · models.json: ${describeOverlayModel(entry)}` : "";
}

/** The overlay's part of `omega models list --json`: present only when an overlay file exists (the shape is unchanged otherwise). */
function overlayListingJson(overlay: MergedModelRegistry): { readonly overlay?: Record<string, unknown> } {
  if (!overlay.files.some((file) => file.exists)) return {};
  return {
    overlay: {
      files: overlay.files.filter((file) => file.exists).map((file) => ({ layer: file.layer, path: file.path, errors: file.errors })),
      models: overlay.models,
      hide: overlay.hide
    }
  };
}

/** `omega models --provider <custom id>`: a provider the model registry overlay defines (the catalog has none of it). */
function listCustomProvider(id: string, overlay: MergedModelRegistry, grep: string | undefined, json: boolean, write: (line: string) => void): number {
  const custom = overlay.providers.find((provider) => provider.id === id)!;
  const rows = overlayModelsForVendor(id, overlay).filter((model) => grep === undefined || model.id.toLowerCase().includes(grep));
  if (json) {
    write(JSON.stringify({ source: "models.json", catalogModels: 0, providers: [{ id, label: custom.label ?? id, modelIds: rows.map((model) => model.id) }], ...overlayListingJson(overlay) }, null, 2));
    return 0;
  }
  write(`${custom.label ?? id} (${id}) — ${rows.length} model${rows.length === 1 ? "" : "s"} · custom provider, ${custom.baseUrl} (${custom.layer} models.json)`);
  for (const model of rows) write(`  ${model.id}  · ${describeOverlayModel(model)}`);
  if (rows.length === 0) write(`  (none yet: omega providers discover ${id}, or omega models add <model> --provider ${id})`);
  return 0;
}
