// Experiment records: one concern. One JSON file per experiment beside the dev store (by default
// `.omega/studio/experiments/<id>.json`, in memory with an in-memory store), written whole after every row,
// so a reader always sees how far it is. An experiment this process is running is in `active`; one a file
// says is running whose runner is gone (this process no longer runs it, or its process ended) is read as
// interrupted, written back as such, and never resumed silently.

import {
  StudioProtocolError, STUDIO_EXPERIMENTS_PROTOCOL, studioExperimentRowGroups,
  type StudioExperiment, type StudioExperimentList, type StudioExperimentResult, type StudioExperimentSummary
} from "@omega/studio-protocol";
import { datasetScopeKey, UNSTAMPED_DATASET_KEY, type StudioDatasetScope } from "../datasets/scope.js";
import { studioLocalFiles, studioLocalFolder, type StudioLocalFiles } from "../datasets/files.js";
import { studioRunOwnerGone } from "../runs/interrupted-recovery.js";
import { regExpTest } from "../own-fields.js";
import type { StudioDevStore } from "../store/dev-store.js";

/** The process that runs an experiment. */
export interface StudioExperimentOwner {
  readonly pid: number;
  readonly server: string;
}

/** What an experiment's file holds: the experiment, and who runs it. */
export interface StoredStudioExperiment extends StudioExperiment {
  readonly owner: StudioExperimentOwner;
  /** The stamp key of the dataset it runs on (datasets/scope.ts); a record without one ran on an unstamped dataset. */
  readonly datasetKey?: string;
}

const ID = /^[A-Za-z0-9_-]{1,128}$/;
/** Experiments this process is running now. */
const active = new Set<string>();

export class StudioExperiments {
  constructor(private readonly files: StudioLocalFiles) {}

  /** Raw lookup by id without scope filtering; for conflict/idempotency checks on import. */
  inspectRaw(id: string): StoredStudioExperiment | undefined {
    return regExpTest(ID, id) ? this.read(id) : undefined;
  }

  /** Writes the experiment whole (a new one, or its progress). */
  save(experiment: StoredStudioExperiment): void {
    this.files.write(experiment.id, `${JSON.stringify(experiment, null, 2)}\n`);
  }

  /** This process runs `id` until `done` is called. */
  begin(id: string): () => void {
    active.add(id);
    return () => { active.delete(id); };
  }

  /** One experiment: 404 when there is none with the id. */
  get(id: string, scope?: StudioDatasetScope): StudioExperiment {
    const stored = ID.test(id) ? this.read(id) : undefined;
    // An experiment on a dataset of another key answers as a missing id does.
    if (stored === undefined || !onKey(stored, scope)) {
      throw new StudioProtocolError("experiment_not_found", `No experiment has the id ${JSON.stringify(id)}`, 404, { experimentId: id });
    }
    return publicExperiment(stored);
  }

  /** Experiments, newest first, optionally of one dataset or one entry. */
  list(scope?: StudioDatasetScope, filter: { readonly dataset?: string; readonly entryId?: string } = {}): StudioExperimentList {
    const experiments = this.files.names().map((id) => this.read(id)).filter((item): item is StoredStudioExperiment => item !== undefined)
      .filter((item) => onKey(item, scope))
      .filter((item) => (filter.dataset === undefined || item.dataset === filter.dataset) && (filter.entryId === undefined || item.entryId === filter.entryId))
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id < b.id ? 1 : -1))
      .map(summaryOf);
    return { protocol: STUDIO_EXPERIMENTS_PROTOCOL, experiments };
  }

  /** Deletes a finished experiment: 404 when unknown or outside scope; 409 while still running. */
  delete(id: string, scope?: StudioDatasetScope): void {
    const stored = ID.test(id) ? this.read(id) : undefined;
    if (stored === undefined || !onKey(stored, scope)) {
      throw new StudioProtocolError("experiment_not_found", `No experiment has the id ${JSON.stringify(id)}`, 404, { experimentId: id });
    }
    if (stored.status === "running") {
      throw new StudioProtocolError("experiment_running", `Experiment ${stored.name} is still running; cancel it before deleting.`, 409, { experimentId: id });
    }
    this.files.remove(id);
  }

  private read(id: string): StoredStudioExperiment | undefined {
    const stored = this.files.read(id);
    if (stored === undefined) return undefined;
    let experiment: StoredStudioExperiment;
    try { experiment = JSON.parse(stored.text) as StoredStudioExperiment; } catch { return undefined; }
    if (experiment.protocol !== STUDIO_EXPERIMENTS_PROTOCOL || experiment.id !== id) return undefined;
    if (experiment.status !== "running" || !ownerGone(experiment)) return experiment;
    const interrupted = interruptedCopy(experiment, new Date().toISOString());
    this.save(interrupted);
    return interrupted;
  }
}

/** Whether the experiment ran on a dataset of the caller's key: unstamped for a caller without a scope. */
const onKey = (stored: StoredStudioExperiment, scope: StudioDatasetScope): boolean => (stored.datasetKey ?? UNSTAMPED_DATASET_KEY) === datasetScopeKey(scope);

function ownerGone(experiment: StoredStudioExperiment): boolean {
  return experiment.owner.pid === process.pid ? !active.has(experiment.id) : studioRunOwnerGone(experiment.owner);
}

/** The experiment as it stands when its runner is gone: rows that had not ended did not run to the end. */
export function interruptedCopy(experiment: StoredStudioExperiment, at: string, problem?: string): StoredStudioExperiment {
  const results = experiment.results.map((result): StudioExperimentResult => {
    if (result.status === "running") return { ...result, status: "failed", error: "Studio stopped while this row's run was running." };
    if (result.status === "waiting") {
      return { ...result, status: "failed", error: "Studio stopped while this row's run was waiting for a person; the run can still be answered." };
    }
    return result.status === "pending" ? { ...result, status: "failed", error: "Studio stopped before this row ran." } : result;
  });
  const done = results.filter((result) => result.status === "scored" || result.status === "failed").length;
  return {
    ...experiment, status: "interrupted", done, results, updatedAt: at, endedAt: at,
    problem: problem ?? `Studio stopped before every row had run (${experiment.done} of ${experiment.total} done).`
  };
}

/** The experiment as it stands once cancelled: unfinished rows are failed and `done` reflects terminal rows. */
export function cancelledCopy(experiment: StoredStudioExperiment, at: string, problem?: string): StoredStudioExperiment {
  const results = experiment.results.map((result): StudioExperimentResult => {
    if (result.status === "running") return { ...result, status: "failed", error: "Experiment was cancelled while this row's run was running." };
    if (result.status === "waiting") return { ...result, status: "failed", error: "Experiment was cancelled while this row's run was waiting for a person." };
    return result.status === "pending" ? { ...result, status: "failed", error: "Experiment was cancelled before this row ran." } : result;
  });
  const done = results.filter((result) => result.status === "scored" || result.status === "failed").length;
  return {
    ...experiment, status: "cancelled", done, results, updatedAt: at, endedAt: at,
    problem: problem ?? `Experiment cancelled (${experiment.done} of ${experiment.total} done before cancel).`
  };
}

/** The experiment as the API shows it: no owner, and its results grouped by row (derived, never stored). */
export function publicExperiment(stored: StoredStudioExperiment): StudioExperiment {
  const { owner: _owner, datasetKey: _key, ...experiment } = stored;
  return { ...experiment, rows: studioExperimentRowGroups(experiment.results) };
}

function summaryOf(stored: StoredStudioExperiment): StudioExperimentSummary {
  const { owner: _owner, datasetKey: _key, results: _results, evaluators: _evaluators, ...summary } = stored;
  return summary;
}

const stores = new WeakMap<StudioDevStore, StudioExperiments>();

/** The experiments of a dev store: `experiments/` beside its file, or in memory with it. */
export function studioExperiments(devStore: StudioDevStore): StudioExperiments {
  let store = stores.get(devStore);
  if (store === undefined) {
    store = new StudioExperiments(studioLocalFiles(studioLocalFolder(devStore, "experiments"), ".json"));
    stores.set(devStore, store);
  }
  return store;
}
