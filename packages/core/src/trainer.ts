import { createHash } from "node:crypto";
import { nowIso } from "./id.js";
import type { OmegaWeakTaskTrainingCohort } from "./weak-task-training-cohort.js";
import type { JsonObject, JsonValue } from "./types.js";

/**
 * `omega-trainer/v0` is the pluggable training SEAM that finally consumes the JSONL the
 * model-learning spine already produces. The chain is: eval failure -> learning experience
 * -> weak-task row -> curated training cohort -> {@link weakTaskCohortToTrainingExport} JSONL.
 * Until now the anti-forgetting promotion gate ({@link createOmegaAdaptationPromotionGate})
 * guarded a training step that did not exist — it scored baseline vs. candidate without any
 * way to actually PRODUCE a candidate model from the cohort. This module closes that gap: a
 * trainer takes the curated JSONL + a base model and returns a `candidateModelId` the gate can
 * then evaluate on the held-out split.
 *
 * Two implementations ship:
 *  - {@link EchoOmegaTrainer}: deterministic, no network. Derives the candidate id from a
 *    fingerprint of the JSONL + base model, so dry-runs and tests are fully reproducible.
 *  - {@link OpenAiFineTuneTrainer}: submits the JSONL to a real fine-tune API through an
 *    INJECTED fetch-like client (dependency-injected so tests mock it and never touch the
 *    network). Honest about async reality: a freshly created fine-tune job has no trained
 *    model id yet, so when the provider has not resolved one the candidate id falls back to
 *    the job id and `metadata.status` is marked pending.
 */
export const OMEGA_TRAINER_PROTOCOL = "omega-trainer/v0" as const;

export const OMEGA_ECHO_TRAINER_ID = "omega-echo-trainer/v0" as const;
export const OMEGA_OPENAI_FINETUNE_TRAINER_ID = "omega-openai-finetune-trainer/v0" as const;

/**
 * Input to any trainer: the curated training JSONL (newline-delimited fine-tune examples, as
 * produced by {@link weakTaskCohortToTrainingExport}) plus the base model to adapt. The source
 * `cohort` is optional context (provenance, capability coverage) — trainers must train from the
 * `jsonl`, never re-derive it, so the trained data always matches the curation gate.
 */
export interface OmegaTrainerInput {
  /** Newline-delimited JSON training examples (one per curated row). */
  readonly jsonl: string;
  /** Base model id to adapt / fine-tune. */
  readonly baseModel: string;
  /** Optional provenance: the curated cohort the JSONL was materialized from. */
  readonly cohort?: OmegaWeakTaskTrainingCohort;
  /** Optional free-form context forwarded into the result metadata. */
  readonly metadata?: JsonObject;
}

/**
 * Result of a training submission. `candidateModelId` is the id the promotion gate evaluates
 * next. For async providers this may be the JOB id (not yet a trained model) — inspect
 * `metadata.status` ("pending" vs "succeeded") to know which.
 */
export interface OmegaTrainerResult {
  readonly protocol: typeof OMEGA_TRAINER_PROTOCOL;
  /** Stable identity of the trainer that produced this candidate. */
  readonly trainerId: string;
  /** Candidate model id to hand to the promotion gate. */
  readonly candidateModelId: string;
  /** Base model the candidate was derived from. */
  readonly baseModel: string;
  readonly at: string;
  readonly metadata?: JsonObject;
}

export interface OmegaTrainer {
  readonly trainerId: string;
  train(input: OmegaTrainerInput): Promise<OmegaTrainerResult>;
}

function requireJsonl(jsonl: string): void {
  if (typeof jsonl !== "string" || jsonl.trim().length === 0) {
    throw new Error("OmegaTrainer: `jsonl` training data is empty.");
  }
}

function requireBaseModel(baseModel: string): void {
  if (typeof baseModel !== "string" || baseModel.trim().length === 0) {
    throw new Error("OmegaTrainer: `baseModel` is required.");
  }
}

/**
 * Deterministic, no-network trainer for tests and dry-runs. The candidate model id is a pure
 * function of the JSONL + base model (via a sha256 fingerprint), so the same training input
 * always yields the same candidate id — the determinism the promotion gate needs to reproduce
 * a comparison. It does NOT train anything; it proves the seam end-to-end without a provider.
 */
export class EchoOmegaTrainer implements OmegaTrainer {
  readonly trainerId = OMEGA_ECHO_TRAINER_ID;

  private readonly at: string | undefined;

  constructor(options: { readonly at?: string } = {}) {
    this.at = options.at;
  }

  async train(input: OmegaTrainerInput): Promise<OmegaTrainerResult> {
    requireJsonl(input.jsonl);
    requireBaseModel(input.baseModel);
    const exampleCount = input.jsonl.split("\n").filter((line) => line.trim().length > 0).length;
    // Fingerprint is over jsonl + baseModel ONLY — never `at`, `cohort`, or anything random.
    const fingerprint = stableFingerprint({ jsonl: input.jsonl, baseModel: input.baseModel });
    const candidateModelId = `${input.baseModel}:omega-echo-${fingerprint.slice(0, 16)}`;
    return cleanObject<OmegaTrainerResult>({
      protocol: OMEGA_TRAINER_PROTOCOL,
      trainerId: this.trainerId,
      candidateModelId,
      baseModel: input.baseModel,
      at: this.at ?? nowIso(),
      metadata: {
        status: "succeeded",
        synthetic: true,
        exampleCount,
        fingerprint,
        ...(input.cohort !== undefined ? { cohortId: input.cohort.cohortId } : {}),
        ...(input.metadata ?? {})
      }
    });
  }
}

/** Minimal fetch-like response shape the OpenAI trainer needs (a subset of the DOM `Response`). */
export interface OmegaFetchLikeResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

/**
 * Minimal fetch-like request init the OpenAI trainer issues. The file upload sends `FormData`
 * (multipart/form-data, as the Files API requires); the other requests send a JSON string or no body.
 */
export interface OmegaFetchLikeInit {
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string | FormData;
}

/**
 * Dependency-injected fetch-like client. Tests supply a mock; production supplies a thin wrapper
 * over the global `fetch`. This is the ONLY way the OpenAI trainer touches the network, so tests
 * are guaranteed not to call the real API.
 */
export type OmegaFetchLike = (url: string, init?: OmegaFetchLikeInit) => Promise<OmegaFetchLikeResponse>;

export interface OpenAiFineTuneTrainerOptions {
  /** Injected fetch-like client. REQUIRED so tests mock it and never hit the network. */
  readonly fetch: OmegaFetchLike;
  /** API key, supplied by the caller (never read from the environment here). Optional for mocks. */
  readonly apiKey?: string;
  /** API base, default OpenAI's public base. Overridable for self-hosted/proxy gateways. */
  readonly baseUrl?: string;
  /** Default suffix tag applied to fine-tune jobs (provider-side label). */
  readonly suffix?: string;
  readonly at?: string;
  /**
   * Poll the job (`GET /v1/fine_tuning/jobs/{id}`) until it ends, so the result names the trained
   * model. `true` uses the defaults. When absent, `train()` returns as soon as the job is created.
   */
  readonly waitForCompletion?: boolean | OpenAiFineTuneWaitOptions;
  /** Waits between polls. Default: a timer that the wait's `signal` cancels. Injectable for tests. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Clock for the wait's timeout. Default `Date.now`. */
  readonly now?: () => number;
}

/** How `OpenAiFineTuneTrainer` waits for a fine-tune job. */
export interface OpenAiFineTuneWaitOptions {
  /** Delay between polls, in milliseconds. Default 15,000. */
  readonly intervalMs?: number;
  /**
   * Stop waiting after this many milliseconds and return the pending result, marked
   * `waitTimedOut: true`; the job keeps running at the provider. Default 7,200,000 (two hours).
   */
  readonly timeoutMs?: number;
  /** Aborts the wait with the signal's reason; the job keeps running at the provider. */
  readonly signal?: AbortSignal;
}

const OPENAI_FINE_TUNE_TERMINAL_STATUSES = new Set(["succeeded", "failed", "cancelled"]);

interface OpenAiFileResponse {
  readonly id?: unknown;
}

interface OpenAiFineTuneJobResponse {
  readonly id?: unknown;
  readonly status?: unknown;
  readonly fine_tuned_model?: unknown;
  readonly model?: unknown;
  readonly error?: unknown;
}

/**
 * Submits the curated JSONL to an OpenAI-style fine-tune API in two steps, faithfully:
 *  1. upload the JSONL to `/v1/files` (purpose `fine-tune`) -> training file id,
 *  2. create a fine-tune job referencing that file id + the base model.
 *
 * Both steps go through the injected fetch-like client. The candidate model id is the job's
 * `fine_tuned_model` IF the provider has already resolved one; a freshly created job has not
 * (the field is `null`), so the candidate falls back to the job id and `metadata.status` is the
 * provider status (e.g. "validating_files"/"queued"/"running") with `pending: true`. This avoids
 * the overclaim of pretending a trained model exists synchronously at submit time.
 */
export class OpenAiFineTuneTrainer implements OmegaTrainer {
  readonly trainerId = OMEGA_OPENAI_FINETUNE_TRAINER_ID;

  private readonly fetch: OmegaFetchLike;
  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly suffix: string | undefined;
  private readonly at: string | undefined;
  private readonly wait: OpenAiFineTuneWaitOptions | undefined;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly now: () => number;

  constructor(options: OpenAiFineTuneTrainerOptions) {
    if (typeof options.fetch !== "function") {
      throw new Error("OpenAiFineTuneTrainer: an injected `fetch` client is required.");
    }
    this.fetch = sameHostFetch(options.fetch);
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? "https://api.openai.com").replace(/\/+$/, "");
    this.suffix = options.suffix;
    this.at = options.at;
    this.wait = options.waitForCompletion === true ? {} : options.waitForCompletion || undefined;
    this.sleep = options.sleep ?? sleepFor;
    this.now = options.now ?? Date.now;
  }

  async train(input: OmegaTrainerInput): Promise<OmegaTrainerResult> {
    requireJsonl(input.jsonl);
    requireBaseModel(input.baseModel);

    const trainingFileId = await this.uploadTrainingFile(input.jsonl);
    const created = await this.createFineTuneJob(trainingFileId, input.baseModel);

    const jobId = typeof created.id === "string" ? created.id : undefined;
    if (jobId === undefined) {
      throw new Error("OpenAiFineTuneTrainer: fine-tune job response did not include a job id.");
    }
    const { job, waitTimedOut } = this.wait === undefined
      ? { job: created, waitTimedOut: undefined }
      : await this.waitForJob(jobId, created, this.wait);
    const status = typeof job.status === "string" ? job.status : "unknown";
    const trainedModel = typeof job.fine_tuned_model === "string" && job.fine_tuned_model.length > 0
      ? job.fine_tuned_model
      : undefined;
    const pending = trainedModel === undefined;
    const candidateModelId = trainedModel ?? jobId;

    return cleanObject<OmegaTrainerResult>({
      protocol: OMEGA_TRAINER_PROTOCOL,
      trainerId: this.trainerId,
      candidateModelId,
      baseModel: input.baseModel,
      at: this.at ?? nowIso(),
      metadata: {
        provider: "openai",
        jobId,
        trainingFileId,
        status: pending ? "pending" : "succeeded",
        providerStatus: status,
        pending,
        ...(waitTimedOut === true ? { waitTimedOut } : {}),
        ...(input.cohort !== undefined ? { cohortId: input.cohort.cohortId } : {}),
        ...(input.metadata ?? {})
      }
    });
  }

  private async uploadTrainingFile(jsonl: string): Promise<string> {
    // The Files API takes multipart/form-data: a `purpose` field and a `file` part. No content-type
    // header of our own, so fetch writes the multipart boundary.
    const form = new FormData();
    form.append("purpose", "fine-tune");
    form.append("file", new Blob([jsonl], { type: "application/jsonl" }), "training.jsonl");
    const response = await this.fetch(`${this.baseUrl}/v1/files`, {
      method: "POST",
      headers: this.headers(),
      body: form
    });
    const parsed = await this.readJson<OpenAiFileResponse>(response, "file upload");
    const fileId = typeof parsed.id === "string" ? parsed.id : undefined;
    if (fileId === undefined) {
      throw new Error("OpenAiFineTuneTrainer: file upload response did not include a file id.");
    }
    return fileId;
  }

  private async createFineTuneJob(trainingFileId: string, baseModel: string): Promise<OpenAiFineTuneJobResponse> {
    const body: JsonObject = { training_file: trainingFileId, model: baseModel };
    if (this.suffix !== undefined) {
      body.suffix = this.suffix;
    }
    const response = await this.fetch(`${this.baseUrl}/v1/fine_tuning/jobs`, {
      method: "POST",
      headers: this.headers("application/json"),
      body: JSON.stringify(body)
    });
    return this.readJson<OpenAiFineTuneJobResponse>(response, "fine-tune job creation");
  }

  private async waitForJob(
    jobId: string,
    created: OpenAiFineTuneJobResponse,
    wait: OpenAiFineTuneWaitOptions
  ): Promise<{ job: OpenAiFineTuneJobResponse; waitTimedOut: boolean }> {
    const intervalMs = wait.intervalMs ?? 15_000;
    const deadline = this.now() + (wait.timeoutMs ?? 7_200_000);
    let job = created;
    while (!OPENAI_FINE_TUNE_TERMINAL_STATUSES.has(String(job.status))) {
      wait.signal?.throwIfAborted();
      if (this.now() >= deadline) {
        return { job, waitTimedOut: true };
      }
      await this.sleep(intervalMs, wait.signal);
      wait.signal?.throwIfAborted();
      const response = await this.fetch(`${this.baseUrl}/v1/fine_tuning/jobs/${pathSegment(jobId, "OpenAiFineTuneTrainer: the fine-tune job id")}`, {
        method: "GET",
        headers: this.headers()
      });
      job = await this.readJson<OpenAiFineTuneJobResponse>(response, "fine-tune job poll");
    }
    if (job.status !== "succeeded") {
      const error = isJsonObject(job.error as JsonValue) ? (job.error as JsonObject).message : undefined;
      throw new Error(
        `OpenAiFineTuneTrainer: fine-tune job ${jobId} ended ${String(job.status)}${typeof error === "string" ? `: ${error}` : "."}`
      );
    }
    return { job, waitTimedOut: false };
  }

  private headers(contentType?: string): Record<string, string> {
    const headers: Record<string, string> = contentType !== undefined ? { "content-type": contentType } : {};
    if (this.apiKey !== undefined && this.apiKey.length > 0) {
      headers.authorization = `Bearer ${this.apiKey}`;
    }
    return headers;
  }

  private async readJson<T>(response: OmegaFetchLikeResponse, step: string): Promise<T> {
    if (!response.ok) {
      let detail = "";
      try {
        detail = await response.text();
      } catch {
        detail = "<unreadable error body>";
      }
      throw new Error(`OpenAiFineTuneTrainer: ${step} failed with status ${response.status}: ${detail}`);
    }
    return (await response.json()) as T;
  }
}

function sleepFor(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(signal.reason);
    }, { once: true });
  });
}

export function omegaTrainerResultToJson(result: OmegaTrainerResult): JsonObject {
  return cleanObject(result);
}

export function isOmegaTrainerResult(value: unknown): value is OmegaTrainerResult {
  return (
    isJsonObject(value) &&
    value.protocol === OMEGA_TRAINER_PROTOCOL &&
    typeof value.trainerId === "string" &&
    typeof value.candidateModelId === "string" &&
    typeof value.baseModel === "string"
  );
}

export function parseOmegaTrainerResult(value: unknown): OmegaTrainerResult {
  if (!isOmegaTrainerResult(value)) {
    throw new Error("Value is not a valid omega-trainer/v0 result artifact.");
  }
  return value;
}

function cleanObject<T = JsonObject>(value: unknown): T {
  if (Array.isArray(value)) {
    return value.map((item) => cleanObject(item)) as unknown as T;
  }
  if (!isJsonObject(value)) {
    return value as T;
  }
  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .map(([key, item]) => [key, cleanObject(item)]);
  return Object.fromEntries(entries) as T;
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, JsonValue>)[key] ?? null)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// At the end so that no line above it moves (the docs cite this file by line number).
import { pathSegment } from "./path-segment.js";
import { sameHostFetch } from "./same-host-fetch.js";
