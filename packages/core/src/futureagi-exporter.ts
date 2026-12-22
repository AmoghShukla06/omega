/**
 * TRACE-FI — POST A FINISHED LIST OF TRACE EVENTS TO FUTURE AGI, ONCE.
 *
 * {@link FutureAgiTraceExporter} is for code that chooses when to send: it is not a `TraceSink`, and
 * the caller passes the events, usually one run's, after the run has ended. The request is the same
 * OTLP/HTTP JSON shape the background sink sends (`futureagi-tracing.ts`, `futureagi-spans.ts`).
 */

import { environmentSecretValues } from "./futureagi-content.js";
import { toFutureAgiTraceRequest, type FutureAgiSpanOptions } from "./futureagi-spans.js";
import { futureAgiTracesUrl } from "./futureagi-tracing.js";
import { registerTraceEventDetailConsumer, releaseTraceEventDetail } from "./trace-detail.js";
import type { TraceEvent } from "./types.js";

/** Options for {@link FutureAgiTraceExporter}. */
export interface FutureAgiTraceExporterOptions extends FutureAgiSpanOptions {
  /**
   * The traces URL, used as given (no path is appended). An endpoint other than the one `FI_BASE_URL`
   * names receives only the keys passed as `apiKey` and `secretKey`, never the environment's.
   *
   * @default futureAgiTracesUrl(FI_BASE_URL) — `https://api.futureagi.com/tracer/v1/traces`
   */
  readonly endpoint?: string;
  /**
   * Sent as `X-Api-Key`. When absent, `FI_API_KEY`, but only when `endpoint` is absent or is the URL
   * `FI_BASE_URL` names; otherwise the header is omitted.
   */
  readonly apiKey?: string;
  /**
   * Sent as `X-Secret-Key`. When absent, `FI_SECRET_KEY`, but only when `endpoint` is absent or is the
   * URL `FI_BASE_URL` names; otherwise the header is omitted.
   */
  readonly secretKey?: string;
  /** `fetch` for the POST. When absent, the global `fetch`, read once at construction. */
  readonly fetch?: typeof fetch;
  /** The project name when `projectName` is not set. Kept for the earlier option name. */
  readonly serviceName?: string;
}

/**
 * Posts a finished list of trace events to Future AGI as one OTLP/HTTP JSON request, in the same
 * shape as `FutureAgiTraceSink`. It is not a `TraceSink`: call `export` with the events,
 * usually once a run has ended.
 *
 * Building one asks the runtime for run content, so runs that START after it is built carry their
 * prompts, answers and tool input and output; call {@link FutureAgiTraceExporter.close} to stop. An
 * export lets go of its events' content once the request is built.
 */
export class FutureAgiTraceExporter {
  private readonly fetchImpl: typeof fetch;
  private readonly releaseDetail: () => void;
  private readonly url: string;
  private readonly headers: Record<string, string>;

  /**
   * @param options - Keys, URL, project and content settings. Every field is optional.
   */
  constructor(private readonly options: FutureAgiTraceExporterOptions = {}) {
    this.fetchImpl = options.fetch ?? fetch;
    const environmentUrl = futureAgiTracesUrl(process.env.FI_TRACES_URL?.trim() || process.env.FI_BASE_URL);
    this.url = options.endpoint ?? environmentUrl;
    // The environment's keys belong to the environment's Future AGI URL. An endpoint the caller chose
    // (an earlier collector, a proxy) gets only the keys the caller passed.
    const environmentKeys = this.url === environmentUrl;
    const apiKey = options.apiKey ?? (environmentKeys ? process.env.FI_API_KEY : undefined);
    const secretKey = options.secretKey ?? (environmentKeys ? process.env.FI_SECRET_KEY : undefined);
    this.headers = {
      "content-type": "application/json",
      ...(apiKey ? { "X-Api-Key": apiKey } : {}),
      ...(secretKey ? { "X-Secret-Key": secretKey } : {})
    };
    this.releaseDetail = registerTraceEventDetailConsumer();
  }

  /**
   * Sends the events in one POST, and lets go of their run content once the request is built.
   *
   * @param events - The trace events to export, usually one run's.
   * @returns The response.
   * @throws Error - "Future AGI trace export failed: <status> <body>" when the response is not OK.
   * Network errors from `fetch` propagate unchanged.
   */
  async export(events: readonly TraceEvent[]): Promise<Response> {
    const { endpoint: _endpoint, apiKey, secretKey, fetch: _fetch, serviceName, ...spanOptions } = this.options;
    const projectName = spanOptions.projectName?.trim() || serviceName?.trim() || undefined;
    let body: string;
    try {
      body = JSON.stringify(
        toFutureAgiTraceRequest(events, {
          ...spanOptions,
          ...(projectName !== undefined ? { projectName } : {}),
          secretValues: [
            ...(spanOptions.secretValues ?? []),
            ...[apiKey, secretKey].filter((value): value is string => Boolean(value)),
            ...environmentSecretValues(process.env)
          ]
        })
      );
    } finally {
      for (const event of events) releaseTraceEventDetail(event);
    }
    // The keys go to this URL only: a redirect is an error, never followed with them.
    const response = await this.fetchImpl(this.url, { method: "POST", headers: this.headers, body, redirect: "manual" });
    if (!response.ok) {
      throw new Error(`Future AGI trace export failed: ${response.status} ${await response.text()}`);
    }
    return response;
  }

  /** Stops asking the runtime for run content. The exporter can still export. */
  close(): void {
    this.releaseDetail();
  }
}
