import { defineTool } from "./tools.js";
import { activeTraceHeaders, fetchKeepingTraceOnOrigin } from "./trace-context/active-trace-headers.js";
import { SENSITIVE_FIELD_NAMES } from "./sensitive-field-names.js";
import type {
  JsonObject,
  JsonValue,
  ToolAnnotations,
  ToolAuthRequirement,
  ToolDefinition,
  ToolExecutionContext,
  ToolRiskLevel
} from "./types.js";

const httpMethods = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;
type HttpMethod = (typeof httpMethods)[number];

/** Options for `importOpenApiTools` and `apiTools`. */
export interface OpenApiImportOptions {
  /**
   * Base URL for every request. When absent, the document's first server URL, with `serverVariables`
   * filled in.
   */
  readonly baseUrl?: string;
  /**
   * Prefix added to every tool name, which is otherwise the operation id.
   *
   * @default ""
   */
  readonly namePrefix?: string;
  /** Headers sent with every request. */
  readonly defaultHeaders?: Record<string, string>;
  /**
   * Credential for each security scheme, keyed by scheme name: a literal value, or
   * `{ value, env, prefix }` to read it from an environment variable.
   */
  readonly credentials?: Readonly<Record<string, OpenApiCredentialBinding>>;
  /** Where environment credentials are read from. When absent, `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Values for the variables in server URLs. */
  readonly serverVariables?: Readonly<Record<string, string>>;
  /**
   * Most characters of a text response body kept in the tool result.
   *
   * @default 20000
   */
  readonly maxResponseTextChars?: number;
  /**
   * Most bytes of a binary response body kept in the tool result.
   *
   * @default 1048576
   */
  readonly maxResponseBinaryBytes?: number;
  /**
   * Per-request timeout in milliseconds.
   *
   * @default 30000
   */
  readonly timeoutMs?: number;
  /** Retry policy for failed requests. When absent, each request is tried once. */
  readonly retry?: OpenApiRetryPolicy;
  /**
   * Pagination for GET, HEAD and OPTIONS operations, as one policy or a function per operation. An
   * operation's `x-omega-pagination` extension is used when this gives none.
   */
  readonly pagination?: OpenApiPaginationImportPolicy;
  /** `fetch` implementation for every request. When absent, the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** Return `false` to skip an operation. When absent, every operation becomes a tool. */
  readonly includeOperation?: (operation: OpenApiOperationInfo) => boolean;
  /**
   * Sets an operation's risk, approval policy and data classes, replacing the method-based defaults.
   */
  readonly classifyOperation?: (operation: OpenApiOperationInfo) => OpenApiOperationPolicy | undefined;
  /**
   * What a response outside 2xx does. `"fail"` fails the tool call with an {@link OpenApiHttpError}
   * naming the status and the body, so the run records a failed tool result. `"return"` returns
   * `{ status, ok: false, headers, body }` as a successful result instead.
   *
   * @default "fail"
   */
  readonly httpErrors?: "fail" | "return";
}

/**
 * Thrown by an imported OpenAPI tool when the response is outside 2xx (unless `httpErrors` is
 * `"return"`). The runtime turns it into a failed tool result whose error is this message.
 * When a page request of a paginated call throws, `status` is 0, the message names the page and the
 * error (`failure`), and `body` holds the pages fetched before it.
 */
export class OpenApiHttpError extends Error {
  readonly status: number;
  readonly headers: JsonObject;
  readonly body: JsonValue;

  constructor(
    toolName: string,
    method: string,
    url: string,
    result: { status: number; headers: JsonObject; body: JsonValue; failure?: string }
  ) {
    const body = typeof result.body === "string" ? result.body : JSON.stringify(result.body) ?? "";
    const shown = body.length > 2_000 ? `${body.slice(0, 2_000)}…` : body;
    super(result.failure !== undefined
      ? `${toolName}: ${method.toUpperCase()} ${url} ${result.failure}`
      : `${toolName}: HTTP ${result.status} from ${method.toUpperCase()} ${url}${shown.length > 0 ? `: ${shown}` : ""}`);
    this.name = "OpenApiHttpError";
    this.status = result.status;
    this.headers = result.headers;
    this.body = result.body;
  }
}

export type OpenApiCredentialBinding =
  | string
  | {
      readonly value?: string;
      readonly env?: string;
      readonly prefix?: string | false;
    };

export interface OpenApiOperationInfo {
  readonly method: string;
  readonly path: string;
  readonly operationId: string;
  readonly summary?: string;
  readonly tags: string[];
}

export interface OpenApiOperationPolicy {
  readonly risk?: ToolRiskLevel;
  readonly approval?: ToolAnnotations["approval"];
  readonly dataClasses?: readonly string[];
}

/** When `importOpenApiTools` retries a request. */
export interface OpenApiRetryPolicy {
  /**
   * Total attempts per request, the first included.
   *
   * @default 1
   */
  readonly attempts?: number;
  /**
   * Delay before the first retry, in milliseconds.
   *
   * @default 250
   */
  readonly retryDelayMs?: number;
  /**
   * Longest delay between retries, in milliseconds.
   *
   * @default 5000
   */
  readonly maxRetryDelayMs?: number;
  /**
   * HTTP statuses that are retried.
   *
   * @default [408, 429, 500, 502, 503, 504]
   */
  readonly retryOnStatuses?: readonly number[];
  /**
   * HTTP methods that may be retried. POST and PATCH are left out by default because they are not
   * idempotent.
   *
   * @default ["GET", "HEAD", "OPTIONS", "PUT", "DELETE"]
   */
  readonly retryOnMethods?: readonly string[];
  /**
   * Retry when the request fails without a response.
   *
   * @default true
   */
  readonly retryOnNetworkError?: boolean;
  /**
   * Wait as long as a `Retry-After` header asks, up to `maxRetryDelayMs`.
   *
   * @default true
   */
  readonly respectRetryAfter?: boolean;
}

export type OpenApiPaginationImportPolicy =
  | OpenApiPaginationPolicy
  | ((operation: OpenApiOperationInfo) => OpenApiPaginationPolicy | undefined);

/**
 * How a paginated read operation fetches its next pages. It needs a `linkHeaderRel`, a
 * `nextUrlJsonPath`, or a `nextCursorJsonPath` with a `cursorQueryParam`.
 */
export interface OpenApiPaginationPolicy {
  /** `false` turns pagination off for the operation. */
  readonly enabled?: boolean;
  /**
   * Most pages fetched per call, capped at 100.
   *
   * @default 10
   */
  readonly maxPages?: number;
  /**
   * `rel` of the `Link` header entry that points to the next page. `false` ignores the `Link` header.
   *
   * @default "next"
   */
  readonly linkHeaderRel?: string | false;
  /** Path in the JSON body to the next page's URL. */
  readonly nextUrlJsonPath?: string;
  /** Path in the JSON body to the next page's cursor. Needs `cursorQueryParam`. */
  readonly nextCursorJsonPath?: string;
  /** Query parameter the cursor is sent in. */
  readonly cursorQueryParam?: string;
  /** Path in the JSON body to the items that are joined across pages. */
  readonly itemsJsonPath?: string;
}

interface OpenApiImportContext {
  readonly document: JsonObject;
  readonly title: string;
  readonly version: string;
  readonly baseUrl: string;
  readonly namePrefix: string;
  readonly defaultHeaders: Record<string, string>;
  readonly credentials: Readonly<Record<string, OpenApiCredentialBinding>>;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly serverVariables: Readonly<Record<string, string>>;
  readonly maxResponseTextChars: number;
  readonly maxResponseBinaryBytes: number;
  readonly timeoutMs: number;
  readonly retry: NormalizedOpenApiRetryPolicy;
  readonly pagination?: OpenApiPaginationImportPolicy;
  readonly classifyOperation?: (operation: OpenApiOperationInfo) => OpenApiOperationPolicy | undefined;
  readonly httpErrors: "fail" | "return";
  readonly fetchImpl: typeof fetch;
}

interface NormalizedOpenApiRetryPolicy {
  readonly attempts: number;
  readonly retryDelayMs: number;
  readonly maxRetryDelayMs: number;
  readonly retryOnStatuses: ReadonlySet<number>;
  readonly retryOnMethods: ReadonlySet<string>;
  readonly retryOnNetworkError: boolean;
  readonly respectRetryAfter: boolean;
}

interface NormalizedOpenApiPaginationPolicy {
  readonly maxPages: number;
  readonly linkHeaderRel?: string;
  readonly nextUrlJsonPath?: string;
  readonly nextCursorJsonPath?: string;
  readonly cursorQueryParam?: string;
  readonly itemsJsonPath?: string;
}

interface ParameterInfo {
  readonly name: string;
  readonly location: "path" | "query" | "header" | "cookie";
  readonly required: boolean;
  readonly description?: string;
  readonly schema: JsonObject;
  readonly style?: string;
  readonly explode?: boolean;
}

interface RequestBodyInfo {
  readonly required: boolean;
  readonly contentType: string;
  readonly schema: JsonObject;
}

interface OpenApiPreparedRequest {
	readonly url: string;
	readonly redactedUrl: string;
	readonly sensitiveUrlKeys: readonly string[]; readonly authQueryKeys: readonly string[]; readonly authQueryValues: readonly string[]; // The last two: only what the security scheme put there.
	readonly sensitiveUrlValues: readonly string[];
	readonly init: RequestInit;
}

type OpenApiResponseResult = JsonObject & {
	readonly status: number;
	readonly ok: boolean;
	readonly headers: JsonObject;
	readonly body: JsonValue;
};

interface OpenApiExecutedPage {
	readonly request: OpenApiPreparedRequest;
	readonly result: OpenApiResponseResult;
	readonly responseHeaders: Headers;
}

/**
 * Turns an OpenAPI document into one tool per operation. Each tool's input holds the operation's
 * parameters and body; calling it sends the HTTP request and returns `{ status, ok, headers, body }`.
 *
 * GET, HEAD and OPTIONS operations are `low` risk and never ask for approval. POST, PUT and PATCH are
 * `medium` and DELETE `high`, and every one of them asks for approval on each call (an `always`
 * policy), whatever the runtime's `approvalRiskThreshold`. An operation's `x-omega-risk` (or `x-risk`)
 * can raise the risk, and `classifyOperation` replaces the risk and the policy: return
 * `{ approval: { mode: "never" } }` for a write you trust to run unasked.
 *
 * A response outside 2xx fails the tool call with an {@link OpenApiHttpError} (status and body in its
 * message) unless `httpErrors` is `"return"`.
 *
 * @remarks Security: credentials are read from `credentials` and `env` when a call is made.
 */
export function importOpenApiTools(document: JsonObject, options: OpenApiImportOptions = {}): ToolDefinition[] {
  const context: OpenApiImportContext = {
    document,
    title: stringValue(objectValue(document.info)?.title) ?? "OpenAPI API",
    version: stringValue(objectValue(document.info)?.version) ?? stringValue(document.openapi) ?? "unknown",
    baseUrl: options.baseUrl !== undefined
      ? resolveServerUrl(options.baseUrl, undefined, options.serverVariables ?? {})
      : firstServerUrl(document, options.serverVariables ?? {}) ?? "",
    namePrefix: options.namePrefix ?? "",
    defaultHeaders: options.defaultHeaders ?? {},
    credentials: options.credentials ?? {},
    env: options.env ?? globalEnv(),
    serverVariables: options.serverVariables ?? {},
    maxResponseTextChars: options.maxResponseTextChars ?? 20_000,
    maxResponseBinaryBytes: options.maxResponseBinaryBytes ?? 1_048_576,
    timeoutMs: positiveInteger(options.timeoutMs) ?? 30_000,
    retry: normalizeRetryPolicy(options.retry),
    ...(options.pagination ? { pagination: options.pagination } : {}),
    ...(options.classifyOperation ? { classifyOperation: options.classifyOperation } : {}),
    httpErrors: options.httpErrors ?? "fail",
    fetchImpl: options.fetch ?? fetch
  };

  const paths = objectValue(document.paths);
  if (!paths) {
    return [];
  }

  const tools: ToolDefinition[] = [];
  for (const [apiPath, pathItemValue] of Object.entries(paths)) {
    const pathItem = objectValue(pathItemValue);
    if (!pathItem) {
      continue;
    }

    const sharedParameters = arrayValue(pathItem.parameters).flatMap((parameter) => parameterInfo(context, parameter));
    for (const method of httpMethods) {
      const operation = objectValue(pathItem[method]);
      if (!operation) {
        continue;
      }

      const operationId = stringValue(operation.operationId) ?? `${method}_${apiPath}`;
      const info: OpenApiOperationInfo = {
        method: method.toUpperCase(),
        path: apiPath,
        operationId,
        ...(stringValue(operation.summary) ? { summary: stringValue(operation.summary)! } : {}),
        tags: arrayValue(operation.tags).map(String)
      };

      if (options.includeOperation && !options.includeOperation(info)) {
        continue;
      }

      const operationParameters = arrayValue(operation.parameters).flatMap((parameter) => parameterInfo(context, parameter));
      const parameters = mergeParameters(sharedParameters, operationParameters);
      tools.push(createOpenApiTool(context, apiPath, method, operation, info, parameters));
    }
  }

  return tools;
}

function createOpenApiTool(
  context: OpenApiImportContext,
  apiPath: string,
  method: HttpMethod,
  operation: JsonObject,
  info: OpenApiOperationInfo,
  parameters: ParameterInfo[]
): ToolDefinition {
  const requestBody = requestBodyInfo(context, operation.requestBody);
  const name = normalizeToolName(`${context.namePrefix}${info.operationId}`);
  const pagination = paginationPolicyForOperation(context, info, operation, method);
  const description = [stringValue(operation.summary), stringValue(operation.description), `${info.method} ${apiPath}`]
    .filter((value): value is string => Boolean(value))
    .join("\n\n");
  const operationPolicy = context.classifyOperation?.(info);
  const risk = operationPolicy?.risk ?? riskForOperation(operation, method);
  const annotations: ToolAnnotations = {
    title: stringValue(operation.summary) ?? name,
    readOnly: method === "get" || method === "head" || method === "options",
    destructive: method === "post" || method === "put" || method === "patch" || method === "delete",
    idempotent: method === "get" || method === "head" || method === "options" || method === "put" || method === "delete",
    openWorld: true,
    risk,
    dataClasses: operationPolicy?.dataClasses ? [...operationPolicy.dataClasses] : ["external-api"],
    auth: authRequirements(context, operation),
    approval: operationPolicy?.approval ?? approvalForRisk(risk, info.method, apiPath),
    provenance: {
      kind: "openapi",
      source: context.title,
      operationId: info.operationId,
      method: info.method,
      path: apiPath,
      version: context.version
    },
    metadata: {
      tags: info.tags,
      requestContentType: requestBody?.contentType ?? "",
      credentialSchemes: Object.keys(context.credentials),
      timeoutMs: context.timeoutMs,
      retryAttempts: context.retry.attempts,
      ...(pagination ? {
        pagination: {
          maxPages: pagination.maxPages,
          ...(pagination.linkHeaderRel ? { linkHeaderRel: pagination.linkHeaderRel } : {}),
          ...(pagination.nextUrlJsonPath ? { nextUrlJsonPath: pagination.nextUrlJsonPath } : {}),
          ...(pagination.nextCursorJsonPath ? { nextCursorJsonPath: pagination.nextCursorJsonPath } : {}),
          ...(pagination.cursorQueryParam ? { cursorQueryParam: pagination.cursorQueryParam } : {}),
          ...(pagination.itemsJsonPath ? { itemsJsonPath: pagination.itemsJsonPath } : {})
        }
      } : {})
    }
  };

  return defineTool({
    name,
    description,
	inputSchema: inputSchema(parameters, requestBody),
	annotations,
	async execute(input, executionContext) {
		const request = buildRequest(context, apiPath, method, operation, parameters, requestBody, input, executionContext);
		const result = pagination
			? await executePaginatedOpenApiRequest(context, request, method, pagination)
			: (await executeOpenApiPage(context, request, method)).result;
		if (result.ok === false && context.httpErrors === "fail") {
			throw openApiHttpErrorFor(name, method, request.redactedUrl, result);
		}
		return result;
	}
  });
}

/**
 * The error for a result outside 2xx. A paginated call whose page request threw has no status for
 * that page, so its message names the page and the transport error instead of the first page's
 * status (or 0 when no page came back).
 */
function openApiHttpErrorFor(toolName: string, method: HttpMethod, url: string, result: JsonObject): OpenApiHttpError {
	const headers = objectValue(result.headers) ?? {};
	const body = result.body ?? null;
	const paginated = objectValue(body);
	if (paginated?.kind === "paginated" && typeof paginated.error === "string") {
		const failedPage = (typeof paginated.pageCount === "number" ? paginated.pageCount : 0) + 1;
		return new OpenApiHttpError(toolName, method, url, {
			status: 0,
			headers,
			body,
			failure: `failed on page ${failedPage}: ${paginated.error}`
		});
	}
	return new OpenApiHttpError(toolName, method, url, {
		status: typeof result.status === "number" ? result.status : 0,
		headers,
		body
	});
}

function inputSchema(parameters: ParameterInfo[], requestBody: RequestBodyInfo | undefined): JsonObject {
  const properties: JsonObject = {};
  const required: string[] = [];

  for (const location of ["path", "query", "header", "cookie"] as const) {
    const grouped = parameters.filter((parameter) => parameter.location === location);
    if (!grouped.length) {
      continue;
    }

    const groupedProperties: JsonObject = {};
    const groupedRequired: string[] = [];
    for (const parameter of grouped) {
      groupedProperties[parameter.name] = {
        ...parameter.schema,
        ...(parameter.description ? { description: parameter.description } : {})
      };
      if (parameter.required || parameter.location === "path") {
        groupedRequired.push(parameter.name);
      }
    }

    properties[location] = {
      type: "object",
      properties: groupedProperties,
      additionalProperties: false,
      ...(groupedRequired.length ? { required: groupedRequired } : {})
    };
    if (groupedRequired.length) {
      required.push(location);
    }
  }

  if (requestBody) {
    properties.body = requestBody.schema;
    if (requestBody.required) {
      required.push("body");
    }
  }

  return {
    type: "object",
    properties,
    additionalProperties: false,
    ...(required.length ? { required } : {})
  };
}

function buildRequest(
	context: OpenApiImportContext,
	apiPath: string,
	method: HttpMethod,
	operation: JsonObject,
	parameters: ParameterInfo[],
	requestBody: RequestBodyInfo | undefined,
	input: JsonObject,
	executionContext: ToolExecutionContext
): OpenApiPreparedRequest {
  const pathInput = objectValue(input.path) ?? {};
  const queryInput = objectValue(input.query) ?? {};
  const headerInput = objectValue(input.header) ?? {};
  const cookieInput = objectValue(input.cookie) ?? {};
  let resolvedPath = apiPath;

  for (const parameter of parameters.filter((item) => item.location === "path")) {
    const value = pathInput[parameter.name];
    if (value === undefined || value === null) {
      throw new Error(`Missing OpenAPI path parameter: ${parameter.name}`);
    }
    resolvedPath = resolvedPath.replace(new RegExp(`\\{${escapeRegExp(parameter.name)}\\}`, "g"), encodePathSegment(String(value)));
  }

  const url = buildOperationUrl(context.baseUrl, resolvedPath);
  const queryParameters = parameters.filter((item) => item.location === "query");
  assertKnownLocationKeys("query", queryInput, queryParameters);
  for (const parameter of queryParameters) {
    const value = queryInput[parameter.name];
    if (value !== undefined) {
      appendQuery(url, parameter.name, value);
    }
  }

  const headers = new Headers(context.defaultHeaders);
  const headerParameters = parameters.filter((item) => item.location === "header");
  assertKnownLocationKeys("header", headerInput, headerParameters);
  for (const parameter of headerParameters) {
    const key = parameter.name;
    assertAllowedModelHeaderName(key);
    const value = headerInput[key];
    if (value !== undefined && value !== null) {
      headers.set(key, String(value));
    }
  }

  const cookieParameters = parameters.filter((item) => item.location === "cookie");
  assertKnownLocationKeys("cookie", cookieInput, cookieParameters);
  const cookies = cookieParameters
    .map((parameter) => [parameter.name, cookieInput[parameter.name]] as const)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  if (cookies.length) {
    headers.set("cookie", cookies.join("; "));
  }
	const sensitiveQueryKeys = new Set<string>();
	applyAuth(context, operation, headers, url, cookies, runtimeCredentialBindings(executionContext), sensitiveQueryKeys);

	for (const [name, value] of Object.entries(activeTraceHeaders())) headers.set(name, value); // the calling tool's span
	const init: RequestInit = { method: method.toUpperCase(), headers };
	if (requestBody && input.body !== undefined) {
		init.body = serializeRequestBody(input.body, requestBody.contentType, headers);
	}

	const urlString = url.toString();
	const sensitiveUrlKeys = sensitiveQueryParameterNames(url, sensitiveQueryKeys);
	return {
		url: urlString,
		redactedUrl: redactedUrlString(url, sensitiveUrlKeys),
		sensitiveUrlKeys, authQueryKeys: [...sensitiveQueryKeys], authQueryValues: sensitiveQueryParameterValues(url, [...sensitiveQueryKeys]),
		sensitiveUrlValues: sensitiveQueryParameterValues(url, sensitiveUrlKeys),
		init
	};
}

async function executeOpenApiPage(
	context: OpenApiImportContext,
	request: OpenApiPreparedRequest,
	method: HttpMethod
): Promise<OpenApiExecutedPage> {
	const response = await fetchOpenApiResponse(context, request, method);
	const responseHeaders: Record<string, string> = {};
	response.headers.forEach((value, key) => {
		responseHeaders[key] = redactedResponseHeaderValue(key, value, request.url);
	});
	let body: JsonValue;
	try {
		body = await parseResponseBody(response, context.maxResponseTextChars, context.maxResponseBinaryBytes, context.timeoutMs);
	} catch (error) {
		await cancelResponseBody(response);
		throw error;
	}
	return {
		request,
		responseHeaders: response.headers,
		result: {
			status: response.status,
			ok: response.ok,
			headers: responseHeaders,
			body
		}
	};
}

async function executePaginatedOpenApiRequest(
	context: OpenApiImportContext,
	initialRequest: OpenApiPreparedRequest,
	method: HttpMethod,
	policy: NormalizedOpenApiPaginationPolicy
): Promise<JsonObject> {
	const pages: JsonObject[] = [];
	const items: JsonValue[] = [];
	const seenUrls = new Set<string>();
	let request: OpenApiPreparedRequest | undefined = initialRequest;
	let nextRequest: OpenApiPreparedRequest | undefined;
	let stopReason: string | undefined;
	let pageError: string | undefined;

	for (let index = 0; request && index < policy.maxPages; index += 1) {
		if (seenUrls.has(request.url)) {
			stopReason = "repeated-next-url";
			nextRequest = request;
			break;
		}
		seenUrls.add(request.url);
		nextRequest = undefined;
		let page: OpenApiExecutedPage;
		try {
			page = await executeOpenApiPage(context, request, method);
		} catch (error) {
			stopReason = "page-error";
			pageError = error instanceof Error ? error.message : String(error);
			break;
		}
		pages.push({
			index: index + 1,
			status: page.result.status,
			ok: page.result.ok,
			headers: page.result.headers,
			body: page.result.body
		});
		if (policy.itemsJsonPath !== undefined) {
			const pageItems = jsonArrayAtPath(page.result.body, policy.itemsJsonPath);
			if (pageItems) {
				items.push(...pageItems);
			}
		}
		if (page.result.ok !== true) {
			stopReason = "page-status";
			request = undefined;
			break;
		}
		nextRequest = nextPaginationRequest(context, page, policy);
		request = nextRequest;
	}

	if (request && pages.length >= policy.maxPages) {
		stopReason = "max-pages";
		nextRequest = request;
	}

	const first = pages[0];
	const failed = pages.find((page) => page.ok !== true);
	const statusSource = failed ?? first;
	const paginatedBody: JsonObject = {
		kind: "paginated",
		pageCount: pages.length,
		maxPages: policy.maxPages,
		truncated: Boolean(nextRequest || pageError),
		pages,
		...(items.length ? { items } : {}),
		...(stopReason ? { stopReason } : {}),
		...(pageError ? { error: pageError } : {})
	};
	return {
		status: typeof statusSource?.status === "number" ? statusSource.status : 0,
		ok: pages.length > 0 && pages.every((page) => page.ok === true) && !pageError,
		headers: objectValue(first?.headers) ?? {},
		body: paginatedBody
	};
}

async function fetchOpenApiResponse(
	context: OpenApiImportContext,
	request: OpenApiPreparedRequest,
	method: HttpMethod
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= context.retry.attempts; attempt += 1) {
    let timedOut = false;
    const controller = typeof AbortController !== "undefined" && context.timeoutMs > 0 ? new AbortController() : undefined;
    const timeout = controller
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, context.timeoutMs)
      : undefined;
    const init = cloneRequestInitForAttempt(request.init, controller?.signal);

    try {
      const response = await fetchKeepingTraceOnOrigin(context.fetchImpl, request.url, init, { download: { allowed: staysPublic, keys: request.authQueryValues } });
      if (timeout !== undefined) {
        clearTimeout(timeout);
      }
			if (shouldRetryResponse(context, method, response, attempt)) {
				const delayMs = retryDelayMs(context, response, attempt);
				if (delayMs === undefined) {
					return response;
				}
				await cancelResponseBody(response);
				await delay(delayMs);
				continue;
			}
			return response;
    } catch (error) {
      if (timeout !== undefined) {
        clearTimeout(timeout);
      }
			lastError = timedOut
				? new Error(`OpenAPI request timed out after ${context.timeoutMs}ms`)
				: redactFetchError(error, request);
      if (!shouldRetryError(context, method, attempt)) {
        throw lastError;
      }
      await delay(retryDelayMs(context, undefined, attempt) ?? context.retry.maxRetryDelayMs);
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError ?? "OpenAPI request failed."));
}

function shouldRetryResponse(
  context: OpenApiImportContext,
  method: HttpMethod,
  response: Response,
  attempt: number
): boolean {
  return attempt < context.retry.attempts &&
    context.retry.retryOnMethods.has(method.toUpperCase()) &&
    context.retry.retryOnStatuses.has(response.status);
}

function shouldRetryError(context: OpenApiImportContext, method: HttpMethod, attempt: number): boolean {
	return attempt < context.retry.attempts &&
		context.retry.retryOnNetworkError &&
		context.retry.retryOnMethods.has(method.toUpperCase());
}

async function cancelResponseBody(response: Response): Promise<void> {
	try {
		await response.body?.cancel();
	} catch {
		// Stream cleanup must not prevent retry or error propagation.
	}
}

function redactFetchError(
	error: unknown,
	request: {
		readonly url: string;
		readonly redactedUrl: string;
		readonly sensitiveUrlValues: readonly string[];
	}
): Error {
	const message = redactSensitiveErrorText(error instanceof Error ? error.message : String(error), request);
	const redacted = new Error(message);
	if (error instanceof Error) {
		redacted.name = error.name;
		if (error.stack) {
			redacted.stack = redactSensitiveErrorText(error.stack, request);
		}
	}
	return redacted;
}

function redactSensitiveErrorText(
	value: string,
	request: {
		readonly url: string;
		readonly redactedUrl: string;
		readonly sensitiveUrlValues: readonly string[];
	}
): string {
	let redacted = value.split(request.url).join(request.redactedUrl);
	for (const sensitiveValue of request.sensitiveUrlValues) {
		if (sensitiveValue.length > 0) {
			redacted = redacted.split(sensitiveValue).join("[redacted]");
		}
	}
	return redacted;
}

function retryDelayMs(context: OpenApiImportContext, response: Response | undefined, attempt: number): number | undefined {
  const retryAfter = context.retry.respectRetryAfter
    ? retryAfterDelayMs(response?.headers.get("retry-after"))
    : undefined;
  if (retryAfter !== undefined) {
    if (retryAfter > context.retry.maxRetryDelayMs) {
      return undefined;
    }
    return Math.max(retryAfter, context.retry.retryDelayMs);
  }
  const backoff = context.retry.retryDelayMs * Math.max(1, 2 ** (attempt - 1));
  return Math.min(backoff, context.retry.maxRetryDelayMs);
}

function cloneRequestInitForAttempt(init: RequestInit, signal: AbortSignal | undefined): RequestInit {
  return {
    ...init,
    headers: new Headers(init.headers),
    ...(init.body !== undefined && init.body !== null ? { body: cloneBody(init.body) } : {}),
    ...(signal ? { signal } : {})
  };
}

function cloneBody(body: BodyInit): BodyInit {
  if (typeof body === "string") {
    return body;
  }
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
    return new URLSearchParams(body);
  }
  if (typeof FormData !== "undefined" && body instanceof FormData) {
    return cloneFormData(body);
  }
  if (isBlobValue(body)) {
    return body;
  }
  if (body instanceof ArrayBuffer) {
    return body.slice(0);
  }
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength));
  }
  return body;
}

function cloneFormData(form: FormData): FormData {
  const clone = new FormData();
  form.forEach((value, key) => {
    if (isBlobValue(value)) {
      const maybeNamedBlob = value as Blob & { readonly name?: unknown };
      if (typeof maybeNamedBlob.name === "string") {
        clone.append(key, value, maybeNamedBlob.name);
      } else {
        clone.append(key, value);
      }
    } else {
      clone.append(key, value);
    }
  });
  return clone;
}

function applyAuth(
	context: OpenApiImportContext,
	operation: JsonObject,
	headers: Headers,
	url: URL,
	cookies: string[],
	runtimeCredentials: Readonly<Record<string, OpenApiCredentialBinding>>,
	sensitiveQueryKeys: Set<string>
): void {
  const schemes = objectValue(objectValue(context.document.components)?.securitySchemes) ?? {};
  const missingSchemes = new Set<string>();
  let hasAnonymousAlternative = false;
  for (const securityRequirement of securityRequirements(context, operation)) {
    const schemeNames = Object.keys(securityRequirement);
    if (!schemeNames.length) {
      hasAnonymousAlternative = true;
      continue;
    }

    const resolved = schemeNames.map((schemeName) => {
      const scheme = resolveRef(context, schemes[schemeName]);
      const binding = runtimeCredentials[schemeName] ?? context.credentials[schemeName];
      const credential = credentialValue(context, schemeName, runtimeCredentials);
      return { schemeName, scheme, binding, credential };
    });
    if (resolved.some((item) => !item.scheme || item.credential === undefined || item.credential.length === 0)) {
      for (const item of resolved) {
        if (!item.scheme || item.credential === undefined || item.credential.length === 0) {
          missingSchemes.add(item.schemeName);
        }
      }
      continue;
    }

    for (const item of resolved) {
      const scheme = item.scheme;
      const credential = item.credential;
      if (!scheme || credential === undefined) {
        continue;
      }
			applyAuthCredential(item.schemeName, scheme, credential, item.binding, headers, url, cookies, sensitiveQueryKeys);
    }
    if (cookies.length) {
      headers.set("cookie", cookies.join("; "));
    }
    return;
  }
  if (missingSchemes.size) {
    if (hasAnonymousAlternative) {
      return;
    }
    throw new Error(`Missing OpenAPI credentials for required auth scheme(s): ${Array.from(missingSchemes).sort().join(", ")}`);
  }
  if (cookies.length) {
    headers.set("cookie", cookies.join("; "));
  }
}

function applyAuthCredential(
	schemeName: string,
	scheme: JsonObject,
	credential: string,
	binding: OpenApiCredentialBinding | undefined,
	headers: Headers,
	url: URL,
	cookies: string[],
	sensitiveQueryKeys: Set<string>
): void {
  const type = stringValue(scheme.type);
  const location = stringValue(scheme.in);
  const parameterName = stringValue(scheme.name);
	if (type === "apiKey" && parameterName && isAuthLocation(location)) {
		if (location === "header") {
			headers.set(parameterName, credential);
			return;
		}
		if (location === "query") {
			url.searchParams.set(parameterName, credential);
			sensitiveQueryKeys.add(parameterName);
			return;
		}
    cookies.push(`${encodeURIComponent(parameterName)}=${encodeURIComponent(credential)}`);
    return;
  }

  const httpScheme = stringValue(scheme.scheme)?.toLowerCase();
  if (httpScheme === "basic") {
    const value = credential.toLowerCase().startsWith("basic ")
      ? credential
      : base64FromString(credential);
    headers.set("authorization", credentialWithPrefix(value, binding, "Basic"));
    return;
  }
  const defaultPrefix = type === "oauth2" || type === "openIdConnect" || httpScheme === "bearer"
    ? "Bearer"
    : undefined;
  headers.set("authorization", credentialWithPrefix(credential, binding, defaultPrefix));
}

function credentialValue(
  context: OpenApiImportContext,
  schemeName: string,
  runtimeCredentials: Readonly<Record<string, OpenApiCredentialBinding>>
): string | undefined {
  const binding = runtimeCredentials[schemeName] ?? context.credentials[schemeName];
  if (binding === undefined) {
    return undefined;
  }
  if (typeof binding === "string") {
    return binding;
  }
  if (binding.value !== undefined) {
    return binding.value;
  }
  if (binding.env !== undefined) {
    return context.env[binding.env];
  }
  return undefined;
}

function runtimeCredentialBindings(executionContext: ToolExecutionContext): Readonly<Record<string, OpenApiCredentialBinding>> {
  const metadata = executionContext.metadata ?? {};
  const direct = credentialRecord(metadata.openApiCredentials);
  if (direct !== undefined) {
    return direct;
  }
  const omega = objectValue(metadata.omega);
  return credentialRecord(omega?.openApiCredentials) ?? {};
}

function credentialRecord(value: JsonValue | undefined): Readonly<Record<string, OpenApiCredentialBinding>> | undefined {
  const record = objectValue(value);
  if (record === undefined) {
    return undefined;
  }
  const credentials: Record<string, OpenApiCredentialBinding> = {};
  for (const [key, item] of Object.entries(record)) {
    if (typeof item === "string") {
      credentials[key] = item;
      continue;
    }
    const binding = objectValue(item);
    if (binding === undefined) {
      continue;
    }
    credentials[key] = {
      ...(stringValue(binding.value) !== undefined ? { value: stringValue(binding.value)! } : {}),
      ...(stringValue(binding.env) !== undefined ? { env: stringValue(binding.env)! } : {}),
      ...(typeof binding.prefix === "string" || binding.prefix === false ? { prefix: binding.prefix } : {})
    };
  }
  return credentials;
}

function credentialWithPrefix(
  credential: string,
  binding: OpenApiCredentialBinding | undefined,
  defaultPrefix: string | undefined
): string {
  const prefix = typeof binding === "object" ? binding.prefix : undefined;
  if (prefix === false || prefix === "") {
    return credential;
  }
  const selectedPrefix = prefix ?? defaultPrefix;
  if (selectedPrefix === undefined) {
    return credential;
  }
  if (credential.toLowerCase().startsWith(`${selectedPrefix.toLowerCase()} `)) {
    return credential;
  }
  return `${selectedPrefix} ${credential}`;
}

function parameterInfo(context: OpenApiImportContext, value: JsonValue): ParameterInfo[] {
  const parameter = resolveRef(context, value);
  if (!parameter) {
    return [];
  }

  const location = stringValue(parameter.in);
  const name = stringValue(parameter.name);
  if (!name || !isParameterLocation(location)) {
    return [];
  }

  return [
    {
      name,
      location,
      required: parameter.required === true || location === "path",
      ...(stringValue(parameter.description) ? { description: stringValue(parameter.description)! } : {}),
      ...(stringValue(parameter.style) ? { style: stringValue(parameter.style)! } : {}),
      ...(typeof parameter.explode === "boolean" ? { explode: parameter.explode } : {}),
      schema: normalizeSchema(context, resolveRef(context, parameter.schema) ?? { type: "string" })
    }
  ];
}

function requestBodyInfo(context: OpenApiImportContext, value: JsonValue | undefined): RequestBodyInfo | undefined {
  const requestBody = resolveRef(context, value);
  const content = objectValue(requestBody?.content);
  if (!content) {
    return undefined;
  }

  const contentType = preferredContentType(content);
  if (!contentType) {
    return undefined;
  }

  const mediaType = objectValue(content[contentType]);
  const schema = normalizeSchema(context, resolveRef(context, mediaType?.schema) ?? { type: "object" }, {
    dropReadOnlyProperties: true
  });
  return {
    required: requestBody?.required === true,
    contentType,
    schema
  };
}

function authRequirements(context: OpenApiImportContext, operation: JsonObject): ToolAuthRequirement[] {
  const schemes = objectValue(objectValue(context.document.components)?.securitySchemes) ?? {};
  const requirements: ToolAuthRequirement[] = [];

  for (const securityRequirement of securityRequirements(context, operation)) {
    for (const [schemeName, scopesValue] of Object.entries(securityRequirement)) {
      const scheme = resolveRef(context, schemes[schemeName]);
      if (!scheme) {
        continue;
      }

      const type = stringValue(scheme.type);
      const authRequirement: ToolAuthRequirement = {
        type: authType(type),
        name: schemeName,
        ...(stringValue(scheme.scheme) ? { scheme: stringValue(scheme.scheme)! } : {}),
        ...(stringValue(scheme.in) && isAuthLocation(stringValue(scheme.in))
          ? { location: stringValue(scheme.in) as "header" | "query" | "cookie" }
          : {}),
        scopes: arrayValue(scopesValue).map(String),
        ...(stringValue(scheme.description) ? { description: stringValue(scheme.description)! } : {})
      };
      requirements.push(authRequirement);
    }
  }

  return requirements;
}

function securityRequirements(context: OpenApiImportContext, operation: JsonObject): JsonObject[] {
  const security = Object.prototype.hasOwnProperty.call(operation, "security")
    ? arrayValue(operation.security)
    : arrayValue(context.document.security);
  return security.flatMap((securityRequirementValue) => {
    const securityRequirement = objectValue(securityRequirementValue);
    return securityRequirement ? [securityRequirement] : [];
  });
}

function resolveRef(context: OpenApiImportContext, value: JsonValue | undefined): JsonObject | undefined {
  const object = objectValue(value);
  const ref = stringValue(object?.$ref);
  if (!ref) {
    return object;
  }

  if (!ref.startsWith("#/")) {
    throw new Error(`Only local OpenAPI $ref values are supported: ${ref}`);
  }

  const parts = ref
    .slice(2)
    .split("/")
    .map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
  let current: JsonValue | undefined = context.document;
  for (const part of parts) {
    const currentObject = objectValue(current);
    if (!currentObject) {
      return undefined;
    }
    current = currentObject[part];
  }

  return objectValue(current);
}

interface NormalizeSchemaOptions {
  readonly dropReadOnlyProperties?: boolean;
}

function normalizeSchema(context: OpenApiImportContext, schema: JsonObject, options: NormalizeSchemaOptions = {}): JsonObject {
  return objectValue(normalizeSchemaValue(context, schema, new Set(), options)) ?? {};
}

function normalizeSchemaValue(
  context: OpenApiImportContext,
  value: JsonValue,
  seenRefs: Set<string>,
  options: NormalizeSchemaOptions
): JsonValue {
  if (Array.isArray(value)) {
    return value.map((item) => normalizeSchemaValue(context, item, seenRefs, options));
  }

  const object = objectValue(value);
  if (!object) {
    return value;
  }

  const ref = stringValue(object.$ref);
  if (ref) {
    if (seenRefs.has(ref)) {
      return {};
    }
    const resolved = resolveRef(context, object);
    if (!resolved) {
      return {};
    }
    const nextRefs = new Set(seenRefs);
    nextRefs.add(ref);
    return normalizeSchemaValue(context, resolved, nextRefs, options);
  }

  const copy: JsonObject = {};
  const droppedReadOnlyProperties = new Set<string>();
  if (options.dropReadOnlyProperties) {
    const properties = objectValue(object.properties);
    if (properties) {
      for (const [propertyName, propertySchema] of Object.entries(properties)) {
        if (objectValue(propertySchema)?.readOnly === true) {
          droppedReadOnlyProperties.add(propertyName);
        }
      }
    }
  }

  for (const [key, item] of Object.entries(object)) {
    if (key === "readOnly" || key === "writeOnly") {
      continue;
    }
    if (key === "properties" && droppedReadOnlyProperties.size) {
      const properties = objectValue(item);
      if (properties) {
        copy[key] = Object.fromEntries(
          Object.entries(properties)
            .filter(([propertyName]) => !droppedReadOnlyProperties.has(propertyName))
            .map(([propertyName, propertySchema]) => [
              propertyName,
              normalizeSchemaValue(context, propertySchema, seenRefs, options)
            ])
        );
        continue;
      }
    }
    if (key === "required" && Array.isArray(item) && droppedReadOnlyProperties.size) {
      copy[key] = item.filter((propertyName) => typeof propertyName !== "string" || !droppedReadOnlyProperties.has(propertyName));
      continue;
    }
    copy[key] = normalizeSchemaValue(context, item, seenRefs, options);
  }
  return copy;
}

function mergeParameters(shared: ParameterInfo[], operation: ParameterInfo[]): ParameterInfo[] {
  const merged = new Map<string, ParameterInfo>();
  for (const parameter of shared) {
    merged.set(`${parameter.location}:${parameter.name}`, parameter);
  }
  for (const parameter of operation) {
    merged.set(`${parameter.location}:${parameter.name}`, parameter);
  }
  return Array.from(merged.values());
}

function preferredContentType(content: JsonObject): string | undefined {
  if (objectValue(content["application/json"])) {
    return "application/json";
  }

  return Object.keys(content).find((key) => key.endsWith("+json")) ?? Object.keys(content)[0];
}

async function parseResponseBody(
  response: Response,
  maxTextChars: number,
  maxBinaryBytes: number,
  timeoutMs: number
): Promise<JsonValue> {
  const contentType = response.headers.get("content-type") ?? "";
  if (isBinaryContentType(contentType)) {
    return readBinaryResponse(response, contentType, maxBinaryBytes, timeoutMs);
  }

	const textBody = await readTextResponse(response, maxTextChars, timeoutMs);
	if (contentType.includes("json")) {
		if (textBody.truncated) {
			return truncateTextBody(textBody.text, contentType, maxTextChars, textBody.bytes, true, textBody.omitReason);
		}
		try {
			const parsed = JSON.parse(textBody.text) as unknown;
			return toJsonValue(parsed);
		} catch {
			return truncateTextBody(textBody.text, contentType, maxTextChars, textBody.bytes, textBody.truncated, textBody.omitReason);
		}
	}

	return truncateTextBody(textBody.text, contentType, maxTextChars, textBody.bytes, textBody.truncated, textBody.omitReason);
}

function toJsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => toJsonValue(item));
  }

  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, toJsonValue(item)]));
  }

  return String(value);
}

function appendQuery(url: URL, key: string, value: JsonValue): void {
	if (value === undefined || value === null) {
		return;
	}

  if (Array.isArray(value)) {
    for (const item of value) {
      url.searchParams.append(key, String(item));
    }
    return;
  }

  if (typeof value === "object") {
    url.searchParams.set(key, JSON.stringify(value));
    return;
  }

	url.searchParams.set(key, String(value));
}

function sensitiveQueryParameterNames(url: URL, explicitSensitiveKeys: ReadonlySet<string>): string[] {
	return Array.from(new Set([
		...explicitSensitiveKeys,
		...Array.from(url.searchParams.keys()).filter((key) => isSensitiveName(key))
	]));
}

function sensitiveQueryParameterValues(url: URL, sensitiveKeys: readonly string[]): string[] {
	return sensitiveKeys.flatMap((key) => url.searchParams.getAll(key));
}

function redactedUrlString(url: URL, sensitiveKeys: readonly string[]): string {
	const clone = new URL(url.toString());
	for (const key of sensitiveKeys) {
		if (clone.searchParams.has(key)) {
			clone.searchParams.delete(key);
			clone.searchParams.set(key, "[redacted]");
		}
	}
	return clone.toString();
}

function redactedResponseHeaderValue(key: string, value: string, baseUrl: string): string {
	if (isSensitiveResponseHeader(key)) {
		return "[redacted]";
	}
	if (key.toLowerCase() !== "link") {
		return value;
	}
	return value.replace(/<([^>]+)>/g, (match, urlValue: string) => {
		try {
			const url = new URL(urlValue, baseUrl);
			const sensitiveKeys = sensitiveQueryParameterNames(url, new Set());
			return `<${redactedUrlString(url, sensitiveKeys)}>`;
		} catch {
			return match;
		}
	});
}

function nextPaginationRequest(
	context: OpenApiImportContext,
	page: OpenApiExecutedPage,
	policy: NormalizedOpenApiPaginationPolicy
): OpenApiPreparedRequest | undefined {
	if (policy.linkHeaderRel) {
		const linkUrl = linkHeaderUrl(page.responseHeaders.get("link"), policy.linkHeaderRel);
		if (linkUrl) {
			return paginationRequestFromUrl(context, page.request, linkUrl);
		}
	}
	if (policy.nextUrlJsonPath) {
		const nextUrl = jsonStringAtPath(page.result.body, policy.nextUrlJsonPath);
		if (nextUrl) {
			return paginationRequestFromUrl(context, page.request, nextUrl);
		}
	}
	if (policy.nextCursorJsonPath && policy.cursorQueryParam) {
		const cursor = jsonStringAtPath(page.result.body, policy.nextCursorJsonPath);
		if (cursor) {
			const nextUrl = new URL(page.request.url);
			nextUrl.searchParams.set(policy.cursorQueryParam, cursor);
			return paginationRequestFromUrl(context, page.request, nextUrl.toString());
		}
	}
	return undefined;
}

function paginationRequestFromUrl(
	context: OpenApiImportContext,
	currentRequest: OpenApiPreparedRequest,
	nextUrlValue: string
): OpenApiPreparedRequest {
	const nextUrl = new URL(nextUrlValue, currentRequest.url);
	assertAllowedPaginationUrl(context, nextUrl);
	const sensitiveUrlKeys = sensitiveQueryParameterNames(nextUrl, new Set(currentRequest.sensitiveUrlKeys));
	return {
		url: nextUrl.toString(),
		redactedUrl: redactedUrlString(nextUrl, sensitiveUrlKeys),
		sensitiveUrlKeys, authQueryKeys: currentRequest.authQueryKeys, authQueryValues: [...currentRequest.authQueryValues, ...sensitiveQueryParameterValues(nextUrl, currentRequest.authQueryKeys)],
		sensitiveUrlValues: [
			...currentRequest.sensitiveUrlValues,
			...sensitiveQueryParameterValues(nextUrl, sensitiveUrlKeys)
		],
		init: currentRequest.init
	};
}

function assertAllowedPaginationUrl(context: OpenApiImportContext, nextUrl: URL): void {
	const base = new URL(context.baseUrl);
	const basePath = base.pathname;
	const isSameBasePath = basePath === "/" ||
		nextUrl.pathname === basePath ||
		nextUrl.pathname.startsWith(basePath.endsWith("/") ? basePath : `${basePath}/`);
	if (nextUrl.origin !== base.origin || !isSameBasePath) {
		throw new Error("OpenAPI pagination next URL must stay within the configured API base URL.");
	}
}

function linkHeaderUrl(value: string | null, rel: string): string | undefined {
	if (!value) {
		return undefined;
	}
	for (const part of splitLinkHeader(value)) {
		const match = /^\s*<([^>]+)>/.exec(part);
		if (!match) {
			continue;
		}
		const relValue = /;\s*rel="?([^";]+)"?/i.exec(part)?.[1];
		const normalizedRel = rel.toLowerCase();
		if (relValue?.split(/\s+/).map((item) => item.toLowerCase()).includes(normalizedRel)) {
			return match[1];
		}
	}
	return undefined;
}

function splitLinkHeader(value: string): string[] {
	const parts: string[] = [];
	let current = "";
	let inQuotes = false;
	let inAngle = false;
	for (const char of value) {
		if (char === "\"") {
			inQuotes = !inQuotes;
		}
		if (char === "<" && !inQuotes) {
			inAngle = true;
		}
		if (char === ">" && !inQuotes) {
			inAngle = false;
		}
		if (char === "," && !inQuotes && !inAngle) {
			parts.push(current);
			current = "";
			continue;
		}
		current += char;
	}
	if (current.trim()) {
		parts.push(current);
	}
	return parts;
}

function jsonStringAtPath(value: JsonValue, path: string): string | undefined {
	const found = jsonValueAtPath(value, path);
	if (typeof found === "string" && found.length > 0) {
		return found;
	}
	if (typeof found === "number" && Number.isFinite(found)) {
		return String(found);
	}
	if (typeof found === "boolean") {
		return String(found);
	}
	return undefined;
}

function jsonArrayAtPath(value: JsonValue, path: string): JsonValue[] | undefined {
	const found = jsonValueAtPath(value, path);
	return Array.isArray(found) ? found : undefined;
}

function jsonValueAtPath(value: JsonValue, path: string): JsonValue | undefined {
	if (path.trim() === "") {
		return value;
	}
	let current: JsonValue | undefined = value;
	for (const segment of path.split(".").filter(Boolean)) {
		if (current === undefined) {
			return undefined;
		}
		if (Array.isArray(current)) {
			const index = Number(segment);
			current = Number.isInteger(index) && index >= 0 ? current[index] : undefined;
			continue;
		}
		const object = objectValue(current);
		current = object?.[segment];
	}
	return current;
}

function buildOperationUrl(baseUrl: string, resolvedPath: string): URL {
	if (!isAbsoluteHttpUrl(baseUrl)) {
		throw new Error("OpenAPI tool execution requires an absolute baseUrl when the OpenAPI server URL is relative or missing.");
	}
  const relativePath = resolvedPath.startsWith("/") ? resolvedPath.slice(1) : resolvedPath;
  return new URL(relativePath, normalizeBaseUrl(baseUrl));
}

function serializeRequestBody(body: unknown, contentType: string, headers: Headers): BodyInit {
  const normalized = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (normalized === "application/json" || normalized.endsWith("+json")) {
    if (!headers.has("content-type")) {
      headers.set("content-type", contentType);
    }
    return JSON.stringify(body);
  }

  if (normalized === "application/x-www-form-urlencoded") {
    if (!headers.has("content-type")) {
      headers.set("content-type", contentType);
    }
    return urlSearchParamsFromJson(body);
  }

  if (normalized === "multipart/form-data") {
    headers.delete("content-type");
    return formDataFromJson(body);
  }

  if (!headers.has("content-type") && contentType) {
    headers.set("content-type", contentType);
  }
  if (typeof body === "string") {
    return body;
  }
  if (body === null || typeof body === "number" || typeof body === "boolean") {
    return String(body);
  }
  return JSON.stringify(body);
}

function urlSearchParamsFromJson(body: unknown): URLSearchParams {
  const params = new URLSearchParams();
  const object = objectValue(body);
  if (!object) {
    appendSearchParam(params, "value", body);
    return params;
  }
  for (const [key, value] of Object.entries(object)) {
    appendSearchParam(params, key, value);
  }
  return params;
}

function appendSearchParam(params: URLSearchParams, key: string, value: unknown): void {
  if (value === undefined || value === null) {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      appendSearchParam(params, key, item);
    }
    return;
  }
  if (typeof value === "object") {
    params.append(key, JSON.stringify(value));
    return;
  }
  params.append(key, String(value));
}

function formDataFromJson(body: unknown): FormData {
  const form = new FormData();
  const object = objectValue(body);
  if (!object) {
    appendFormData(form, "value", body);
    return form;
  }
  for (const [key, value] of Object.entries(object)) {
    appendFormData(form, key, value);
  }
  return form;
}

function appendFormData(form: FormData, key: string, value: unknown): void {
  if (value === undefined || value === null) {
    return;
  }
  if (isBlobValue(value)) {
    const maybeNamedBlob = value as Blob & { readonly name?: unknown };
    const filename = typeof maybeNamedBlob.name === "string"
      ? maybeNamedBlob.name
      : undefined;
    if (filename) {
      form.append(key, value, filename);
    } else {
      form.append(key, value);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      appendFormData(form, key, item);
    }
    return;
  }
  if (typeof value === "object") {
    form.append(key, JSON.stringify(value));
    return;
  }
  form.append(key, String(value));
}

async function readBinaryResponse(
	response: Response,
	contentType: string,
	maxBinaryBytes: number,
	timeoutMs: number
): Promise<JsonValue> {
	const timeoutMessage = `OpenAPI response body timed out after ${timeoutMs}ms.`;
	const deadline = timeoutDeadline(timeoutMs);
	const limit = Math.max(0, maxBinaryBytes);
	const contentLength = numberHeader(response.headers.get("content-length"));
	if (contentLength !== undefined && contentLength > limit) {
		await cancelResponseBody(response);
		return {
			kind: "binary",
			contentType,
			bytes: contentLength,
      truncated: true,
      maxBytes: limit
    };
  }

	const body = response.body;
	if (!body) {
		if (contentLength === undefined) {
			return {
				kind: "binary",
				contentType,
				bytes: 0,
				truncated: true,
				maxBytes: limit,
				omitReason: "Response body is not available as a stream and content-length is unavailable."
			};
		}
		const bytes = new Uint8Array(await withTimeout(
			response.arrayBuffer(),
			remainingTimeoutMs(deadline, timeoutMessage),
			timeoutMessage
		));
		return binaryResponseValue(contentType, bytes, false, bytes.byteLength, limit);
	}

	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let observedBytes = 0;
	let truncated = false;
	try {
		while (true) {
			const next = await withTimeout(
				reader.read(),
				remainingTimeoutMs(deadline, timeoutMessage),
				timeoutMessage,
				() => {
					void reader.cancel();
				}
			);
			if (next.done) {
				break;
			}
			const chunk = next.value;
			const remaining = limit - observedBytes;
			if (remaining <= 0) {
				observedBytes += chunk.byteLength;
				truncated = true;
				await reader.cancel();
				break;
			}
			if (chunk.byteLength > remaining) {
				chunks.push(chunk.slice(0, remaining));
				observedBytes += chunk.byteLength;
				truncated = true;
				await reader.cancel();
				break;
			}
			chunks.push(chunk);
			observedBytes += chunk.byteLength;
		}
	} catch (error) {
		try {
			await reader.cancel();
		} catch {
			// Ignore cleanup failures and preserve the original parse error.
		}
		throw error;
	} finally {
		try {
			reader.releaseLock();
		} catch {
			// Some runtimes keep the lock until a timed-out read settles.
		}
	}

	const bytes = concatBytes(chunks);
	return binaryResponseValue(contentType, bytes, truncated, contentLength ?? observedBytes, limit);
}

function binaryResponseValue(
  contentType: string,
  bytes: Uint8Array,
  truncated: boolean,
  observedBytes: number,
  maxBytes: number
): JsonValue {
  if (truncated) {
    return {
      kind: "binary",
      contentType,
      bytes: observedBytes,
      truncated: true,
      maxBytes,
      previewBytes: bytes.byteLength,
      previewEncoding: "base64",
      preview: base64FromBytes(bytes)
    };
  }
  return {
    kind: "binary",
    contentType,
    bytes: bytes.byteLength,
    encoding: "base64",
    data: base64FromBytes(bytes)
  };
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function base64FromBytes(bytes: Uint8Array): string {
  const buffer = (globalThis as {
    readonly Buffer?: { readonly from: (value: Uint8Array) => { readonly toString: (encoding: "base64") => string } };
  }).Buffer;
  if (buffer) {
    return buffer.from(bytes).toString("base64");
  }
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function base64FromString(value: string): string {
  return base64FromBytes(new TextEncoder().encode(value));
}

function numberHeader(value: string | null): number | undefined {
  if (value === null || value.trim() === "") {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

interface TextReadResult {
	readonly text: string;
	readonly bytes: number;
	readonly truncated: boolean;
	readonly omitReason?: string;
}

async function readTextResponse(response: Response, maxTextChars: number, timeoutMs: number): Promise<TextReadResult> {
	const timeoutMessage = `OpenAPI response body timed out after ${timeoutMs}ms.`;
	const deadline = timeoutDeadline(timeoutMs);
	const limit = Math.max(0, maxTextChars);
	const body = response.body;
	const contentLength = numberHeader(response.headers.get("content-length"));
	if (!body) {
		if (contentLength === undefined) {
			return {
				text: "",
				bytes: 0,
				truncated: true,
				omitReason: "Response body is not available as a stream and content-length is unavailable."
			};
		}
		if (contentLength !== undefined && contentLength > limit) {
			return {
				text: "",
        bytes: contentLength,
        truncated: true
      };
		}
		const text = await withTimeout(
			response.text(),
			remainingTimeoutMs(deadline, timeoutMessage),
			timeoutMessage
		);
		return {
			text: text.slice(0, limit),
      bytes: new TextEncoder().encode(text).byteLength,
      truncated: text.length > limit
    };
  }

  const decoder = new TextDecoder();
	const reader = body.getReader();
	let text = "";
	let bytes = 0;
	let truncated = false;
	try {
		while (true) {
			const next = await withTimeout(
				reader.read(),
				remainingTimeoutMs(deadline, timeoutMessage),
				timeoutMessage,
				() => {
					void reader.cancel();
				}
			);
			if (next.done) {
				text += decoder.decode();
				break;
			}
			bytes += next.value.byteLength;
			text += decoder.decode(next.value, { stream: true });
			if (text.length > limit) {
				text = text.slice(0, limit);
				truncated = true;
				await reader.cancel();
				break;
			}
		}
	} catch (error) {
		try {
			await reader.cancel();
		} catch {
			// Ignore cleanup failures and preserve the original parse error.
		}
		throw error;
	} finally {
		try {
			reader.releaseLock();
		} catch {
			// Some runtimes keep the lock until a timed-out read settles.
		}
	}
	return { text, bytes, truncated };
}

function truncateTextBody(
	text: string,
	contentType: string,
	maxTextChars: number,
	bytes: number = new TextEncoder().encode(text).byteLength,
	alreadyTruncated = false,
	omitReason?: string
): JsonValue {
	const limit = Math.max(0, maxTextChars);
	if (!alreadyTruncated && text.length <= limit) {
		return text;
  }
  return {
    kind: "text",
    contentType,
    chars: text.length,
		bytes,
		truncated: true,
		preview: text.slice(0, limit),
		...(omitReason ? { omitReason } : {})
	};
}

function assertKnownLocationKeys(location: string, input: JsonObject, parameters: readonly ParameterInfo[]): void {
  const allowed = new Set(parameters.map((parameter) => parameter.name));
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      throw new Error(`Unexpected OpenAPI ${location} parameter: ${key}`);
    }
  }
}

function assertAllowedModelHeaderName(name: string): void {
  const blocked = new Set([
    "authorization",
    "proxy-authorization",
    "cookie",
    "set-cookie",
    "host",
    "content-length",
    "transfer-encoding",
    "connection",
    "x-api-key",
    "x-auth-token",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-real-ip"
  ]);
  if (blocked.has(name.toLowerCase())) {
    throw new Error(`OpenAPI header parameter is reserved for runtime control: ${name}`);
  }
}

export { SENSITIVE_FIELD_NAMES } from "./sensitive-field-names.js";

function isSensitiveName(key: string): boolean {
	const normalized = key.toLowerCase();
	if (SENSITIVE_FIELD_NAMES.has(normalized)) {
		return true;
	}
	return /(^|[-_])(auth|api[-_]?key|token|secret|credential|session|jwt|csrf|cookie)([-_]|$)/.test(normalized);
}

function isSensitiveResponseHeader(key: string): boolean {
	return isSensitiveName(key);
}

function isBinaryContentType(contentType: string): boolean {
  const normalized = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (normalized === "") {
    return false;
  }
  if (normalized.startsWith("text/") ||
    normalized.includes("json") ||
    normalized.endsWith("+json") ||
    normalized === "application/xml" ||
    normalized === "text/xml" ||
    normalized.endsWith("+xml") ||
    normalized === "application/javascript" ||
    normalized === "application/x-www-form-urlencoded" ||
    normalized === "application/graphql") {
    return false;
  }
  return normalized.startsWith("image/") ||
    normalized.startsWith("audio/") ||
    normalized.startsWith("video/") ||
    normalized.startsWith("font/") ||
    normalized.startsWith("model/") ||
    normalized.startsWith("application/vnd.") ||
    normalized.includes("protobuf") ||
    normalized.includes("msgpack") ||
    normalized === "application/wasm" ||
    normalized === "application/pdf" ||
    normalized === "application/octet-stream" ||
    normalized === "application/zip" ||
    normalized === "application/x-zip-compressed" ||
    normalized === "application/x-7z-compressed" ||
    normalized === "application/vnd.rar" ||
    normalized === "application/gzip" ||
    normalized === "application/x-tar";
}

function isAbsoluteHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

function isBlobValue(value: unknown): value is Blob {
  return typeof Blob !== "undefined" && value instanceof Blob;
}

function firstServerUrl(document: JsonObject, overrides: Readonly<Record<string, string>>): string | undefined {
  const first = objectValue(arrayValue(document.servers)[0]);
  return resolveServerUrl(stringValue(first?.url), objectValue(first?.variables), overrides);
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
}

function resolveServerUrl(
  url: string | undefined,
  serverVariables: JsonObject | undefined,
  overrides: Readonly<Record<string, string>>
): string {
  if (url === undefined) {
    return "";
  }
  return url.replace(/\{([^}]+)\}/g, (_match, key: string) => {
    const override = overrides[key];
    if (override !== undefined) {
      return override;
    }
    const variable = objectValue(serverVariables?.[key]);
    return stringValue(variable?.default) ?? "";
  });
}

function globalEnv(): Readonly<Record<string, string | undefined>> {
  return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
}

function normalizeToolName(value: string): string {
  const normalized = value.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  return normalized || "openapi_operation";
}

function normalizeRetryPolicy(policy: OpenApiRetryPolicy | undefined): NormalizedOpenApiRetryPolicy {
  return {
    attempts: positiveInteger(policy?.attempts) ?? 1,
    retryDelayMs: nonNegativeInteger(policy?.retryDelayMs) ?? 250,
    maxRetryDelayMs: nonNegativeInteger(policy?.maxRetryDelayMs) ?? 5_000,
    retryOnStatuses: new Set(policy?.retryOnStatuses ?? [408, 429, 500, 502, 503, 504]),
    retryOnMethods: new Set((policy?.retryOnMethods ?? ["GET", "HEAD", "OPTIONS", "PUT", "DELETE"]).map((method) => method.toUpperCase())),
    retryOnNetworkError: policy?.retryOnNetworkError ?? true,
    respectRetryAfter: policy?.respectRetryAfter ?? true
  };
}

function paginationPolicyForOperation(
	context: OpenApiImportContext,
	info: OpenApiOperationInfo,
	operation: JsonObject,
	method: HttpMethod
): NormalizedOpenApiPaginationPolicy | undefined {
	if (!["get", "head", "options"].includes(method)) {
		return undefined;
	}
	const configuredPolicy = typeof context.pagination === "function"
		? context.pagination(info)
		: context.pagination;
	const extensionPolicy = openApiPaginationPolicyValue(operation["x-omega-pagination"]);
	return normalizePaginationPolicy(configuredPolicy ?? extensionPolicy);
}

function openApiPaginationPolicyValue(value: JsonValue | undefined): OpenApiPaginationPolicy | undefined {
	const object = objectValue(value);
	if (!object) {
		return undefined;
	}
	return {
		...(typeof object.enabled === "boolean" ? { enabled: object.enabled } : {}),
		...(typeof object.maxPages === "number" ? { maxPages: object.maxPages } : {}),
		...(typeof object.linkHeaderRel === "string" || object.linkHeaderRel === false ? { linkHeaderRel: object.linkHeaderRel } : {}),
		...(typeof object.nextUrlJsonPath === "string" ? { nextUrlJsonPath: object.nextUrlJsonPath } : {}),
		...(typeof object.nextCursorJsonPath === "string" ? { nextCursorJsonPath: object.nextCursorJsonPath } : {}),
		...(typeof object.cursorQueryParam === "string" ? { cursorQueryParam: object.cursorQueryParam } : {}),
		...(typeof object.itemsJsonPath === "string" ? { itemsJsonPath: object.itemsJsonPath } : {})
	};
}

function normalizePaginationPolicy(policy: OpenApiPaginationPolicy | undefined): NormalizedOpenApiPaginationPolicy | undefined {
	if (!policy || policy.enabled === false) {
		return undefined;
	}
	const normalized: NormalizedOpenApiPaginationPolicy = {
		maxPages: Math.min(positiveInteger(policy.maxPages) ?? 10, 100),
		...(policy.linkHeaderRel !== false ? { linkHeaderRel: policy.linkHeaderRel ?? "next" } : {}),
		...(policy.nextUrlJsonPath ? { nextUrlJsonPath: policy.nextUrlJsonPath } : {}),
		...(policy.nextCursorJsonPath ? { nextCursorJsonPath: policy.nextCursorJsonPath } : {}),
		...(policy.cursorQueryParam ? { cursorQueryParam: policy.cursorQueryParam } : {}),
		...(policy.itemsJsonPath !== undefined ? { itemsJsonPath: policy.itemsJsonPath } : {})
	};
	if (!normalized.linkHeaderRel && !normalized.nextUrlJsonPath && !(normalized.nextCursorJsonPath && normalized.cursorQueryParam)) {
		return undefined;
	}
	return normalized;
}

function riskForOperation(operation: JsonObject, method: HttpMethod): ToolRiskLevel {
  return maxRisk(riskForMethod(method), riskValue(operation["x-omega-risk"]) ?? riskValue(operation["x-risk"]));
}

function approvalForRisk(risk: ToolRiskLevel, method: string, apiPath: string): NonNullable<ToolAnnotations["approval"]> {
  const read = method === "GET" || method === "HEAD" || method === "OPTIONS";
  return {
    // A write asks on every call: at the runtime's default threshold (`high`) an `on-risk` policy
    // let POST, PUT and PATCH (`medium`) run unasked.
    mode: !read ? "always" : risk === "low" ? "never" : "on-risk",
    reason: `Imported ${method} ${apiPath} from OpenAPI.`
  };
}

function riskForMethod(method: HttpMethod): ToolRiskLevel {
  if (method === "get" || method === "head" || method === "options") {
    return "low";
  }

  if (method === "delete") {
    return "high";
  }

  return "medium";
}

function authType(value: string | undefined): ToolAuthRequirement["type"] {
  if (value === "apiKey" || value === "http" || value === "oauth2" || value === "openIdConnect") {
    return value;
  }

  return value ? "custom" : "none";
}

function isParameterLocation(value: string | undefined): value is ParameterInfo["location"] {
  return value === "path" || value === "query" || value === "header" || value === "cookie";
}

function isAuthLocation(value: string | undefined): value is "header" | "query" | "cookie" {
  return value === "header" || value === "query" || value === "cookie";
}

function objectValue(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function arrayValue(value: JsonValue | undefined): JsonValue[] {
  return Array.isArray(value) ? value : [];
}

function stringValue(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function riskValue(value: JsonValue | undefined): ToolRiskLevel | undefined {
  return value === "low" || value === "medium" || value === "high" || value === "critical" ? value : undefined;
}

function maxRisk(left: ToolRiskLevel, right: ToolRiskLevel | undefined): ToolRiskLevel {
  if (right === undefined) {
    return left;
  }
  return riskRank(right) > riskRank(left) ? right : left;
}

function riskRank(risk: ToolRiskLevel): number {
  switch (risk) {
    case "low":
      return 1;
    case "medium":
      return 2;
    case "high":
      return 3;
    case "critical":
      return 4;
  }
}

function positiveInteger(value: number | undefined): number | undefined {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : undefined;
}

function nonNegativeInteger(value: number | undefined): number | undefined {
  return value !== undefined && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function retryAfterDelayMs(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined || value.trim() === "") {
    return undefined;
  }
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.floor(seconds * 1000);
  }
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) {
    return undefined;
  }
  return Math.max(0, timestamp - Date.now());
}

async function delay(ms: number): Promise<void> {
	if (ms <= 0) {
		return;
	}
	await new Promise((resolve) => setTimeout(resolve, ms));
}

function timeoutDeadline(timeoutMs: number): number | undefined {
	return timeoutMs > 0 ? Date.now() + timeoutMs : undefined;
}

function remainingTimeoutMs(deadline: number | undefined, message: string): number {
	if (deadline === undefined) {
		return 0;
	}
	const remaining = deadline - Date.now();
	if (remaining <= 0) {
		throw new Error(message);
	}
	return remaining;
}

async function withTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number,
	message: string,
  onTimeout?: () => void
): Promise<T> {
  if (timeoutMs <= 0) {
    return promise;
  }
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
		return await Promise.race([
			promise,
			new Promise<T>((_resolve, reject) => {
				timeout = setTimeout(() => {
					reject(new Error(message));
					onTimeout?.();
				}, timeoutMs);
			})
		]);
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  }
}

/**
 * A path value as one URL segment. A bare "." or ".." (even as %2E) is a dot segment that the URL parser
 * resolves away, climbing out of the operation's path, so it is refused.
 */
function encodePathSegment(value: string): string {
  if (value === "." || value === "..") throw new Error(`Path parameter value ${JSON.stringify(value)} is a dot segment and cannot be sent inside a URL path.`);
  return encodeURIComponent(value);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
import { staysPublic } from "./public-url-guard.js";
