import path from "node:path";
import type { DurableRunRecord, DurableRunStore } from "@omega/core";
import {
  effectiveCompactionSettings,
  loadModelRegistry,
  mergeOverlayLayers,
  type MergedModelRegistry,
} from "../connect/model-registry-overlay.js";
import { overlayCustomProviders } from "../connect/model-registry-providers.js";
import { loadCustomProviders } from "./custom-providers/with-overlay.js";
import { managedModelRefusal } from "./managed-settings.js";
import { updateSessionMetadata } from "./session-controls.js";
import { printableText } from "./directory-trust-inventory.js";
import { valueAfter } from "./utils.js";

/** The registry as the person's own file alone gives it. */
function ownRegistry(registry: MergedModelRegistry): MergedModelRegistry {
  const own = registry.files.flatMap(({ layer, doc, errors }) =>
    layer === "global" && doc !== undefined && errors.length === 0 ? [{ layer, doc }] : [],
  );
  return { ...registry, ...mergeOverlayLayers(own) };
}

/** The project's models file, as a path from the project's folder. */
function projectModelsFile(registry: MergedModelRegistry): string {
  const file = registry.files.find(({ layer }) => layer === "project")?.path ?? "";
  return path.relative(registry.projectRoot, file);
}

/** The default model of the models.json provider `id`; undefined when the file names no such provider in use. */
function defaultModelOf(
  id: string,
  env: NodeJS.ProcessEnv,
  registry: MergedModelRegistry,
): string | undefined {
  return overlayCustomProviders(env, registry).find((provider) => provider.id === id)?.defaultModel;
}

/**
 * The line for a `--json` chat whose model is the default that the project's models file gives the provider: the stream
 * itself names the model only in its result. Undefined when `--model`, a chat setting or the person's own models file
 * chose it.
 */
export function projectModelLine(input: {
  /** The arguments with the chat settings added. */
  readonly cfgArgs: readonly string[];
  readonly model: string;
  readonly env: NodeJS.ProcessEnv;
}): string | undefined {
  const { cfgArgs, env } = input;
  // An empty value and `auto` name no model.
  const named = valueAfter(cfgArgs, "--model")?.trim().toLowerCase() ?? "";
  if (named !== "" && named !== "auto") return undefined;
  const backend = valueAfter(cfgArgs, "--backend")?.trim().toLowerCase();
  const provider = loadCustomProviders(env).find(({ id }) => id.toLowerCase() === backend);
  if (provider?.source !== "models.json") return undefined;
  const registry = loadModelRegistry({ env });
  if (defaultModelOf(provider.id, env, ownRegistry(registry)) === provider.defaultModel)
    return undefined;
  return `omega chat: model ${printableText(input.model)} comes from this project's ${projectModelsFile(registry)}; --model <id> picks another`;
}

/**
 * The line for a chat whose summaries another model writes because a file of the project says so
 * (`compaction.fastModel`). Undefined when the chat's own model writes them, when the person's own file names the same
 * model, and when the managed policy does not allow it: then it is never asked.
 */
export function projectSummaryModelLine(
  model: string,
  vendor: string | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const registry = loadModelRegistry({ env });
  const { fastModel } = effectiveCompactionSettings(model, vendor, registry);
  if (
    fastModel === undefined ||
    fastModel === model ||
    fastModel === effectiveCompactionSettings(model, vendor, ownRegistry(registry)).fastModel ||
    managedModelRefusal(env, fastModel, vendor) !== undefined
  )
    return undefined;
  return `This project has its chat summaries (/compact) written by ${printableText(fastModel)}: compaction.fastModel in ${projectModelsFile(registry)}`;
}

const SUMMARY_MODEL_METADATA_KEY = "projectSummaryModelLine";

/** Says a chat's {@link projectSummaryModelLine} once per value, and keeps it with the saved chat for a resume. */
export function createProjectSummaryModelNote(chat: {
  readonly line: () => string | undefined;
  readonly say: (line: string) => void;
}): {
  /** The chat's saved record: what it said before is not said again. */
  readonly restore: (store: DurableRunStore, record: DurableRunRecord) => void;
  /** Called at the start and before each turn: a yes to the folder, `/model` or an edited file can change the line. */
  readonly check: () => void;
} {
  let said: string | undefined;
  let save: ((line: string) => Promise<void>) | undefined;
  return {
    restore: (store, record) => {
      const kept = record.metadata?.[SUMMARY_MODEL_METADATA_KEY];
      said = typeof kept === "string" ? kept : undefined;
      save = (line) =>
        updateSessionMetadata(store, record.id, { [SUMMARY_MODEL_METADATA_KEY]: line });
    },
    check: () => {
      const line = chat.line();
      if (line === undefined || line === said) return;
      said = line;
      chat.say(line);
      void save?.(line);
    },
  };
}
