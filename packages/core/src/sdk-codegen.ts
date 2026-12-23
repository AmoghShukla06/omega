import { OMEGA_SDK_CONFORMANCE_RESULTS_PROTOCOL } from "./sdk-conformance-results.js";
import { omegaAgentInteractionProtocolSchema, omegaAgentSpecSchema, omegaRuntimeAdapterSchema } from "./schema.js";
import { OMEGA_SCHEMA_VERSION } from "./schema-versioning.js";
import type { JsonObject, JsonValue } from "./types.js";

export type OmegaSdkCodegenLanguage = "typescript" | "python" | "go";

export type OmegaSdkGeneratedCodegenFileKind = "manifest" | "package" | "models" | "client" | "conformance" | "test" | "example";

export interface OmegaSdkEnumDescriptor {
  readonly name: string;
  readonly source: OmegaSdkSchemaSource;
  readonly jsonPointer: string;
  readonly values: readonly string[];
  readonly description?: string;
}

export interface OmegaSdkModelFieldDescriptor {
  readonly name: string;
  readonly pythonName: string;
  readonly goName: string;
  readonly required: boolean;
  readonly pythonType: string;
  readonly typescriptType: string;
  readonly goType: string;
  readonly jsonPointer: string;
  readonly description?: string;
}

export interface OmegaSdkModelDescriptor {
  readonly name: string;
  readonly source: OmegaSdkSchemaSource;
  readonly jsonPointer: string;
  readonly requiredFields: readonly string[];
  readonly fields: readonly OmegaSdkModelFieldDescriptor[];
  readonly description?: string;
}

export interface OmegaSdkRouteParameterDescriptor {
  readonly name: string;
  readonly location: "path" | "query" | "header" | "cookie";
  readonly required: boolean;
  readonly pythonType: string;
  readonly typescriptType: string;
  readonly goType: string;
  readonly enumValues: readonly string[];
  readonly description?: string;
}

export interface OmegaSdkRouteRequestBodyDescriptor {
  readonly required: boolean;
  readonly contentType: string;
  readonly pythonType: string;
  readonly typescriptType: string;
  readonly goType: string;
}

export interface OmegaSdkRouteDescriptor {
  readonly operationId: string;
  readonly method: string;
  readonly path: string;
  readonly summary?: string;
  readonly tags: readonly string[];
  readonly authRequired: boolean;
  readonly parameters: readonly OmegaSdkRouteParameterDescriptor[];
  readonly requestBody?: OmegaSdkRouteRequestBodyDescriptor;
}

export interface OmegaSdkClientConformanceFixtureInput {
  readonly path?: JsonObject;
  readonly query?: JsonObject;
  readonly header?: JsonObject;
  readonly cookie?: JsonObject;
  readonly body?: JsonValue;
}

export interface OmegaSdkClientConformanceFixtureExpectation {
  readonly operationId: string;
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly authRequired: boolean;
  readonly body?: JsonValue;
  readonly contentType?: string;
}

export interface OmegaSdkClientConformanceFixture {
  readonly id: string;
  readonly operationId: string;
  readonly input: OmegaSdkClientConformanceFixtureInput;
  readonly expected: OmegaSdkClientConformanceFixtureExpectation;
}

export interface OmegaSdkCodegenPlan {
  readonly id: string;
  readonly schemaVersion: string;
  readonly generatedAt: string;
  readonly languages: readonly OmegaSdkCodegenLanguage[];
  readonly enums: readonly OmegaSdkEnumDescriptor[];
  readonly models: readonly OmegaSdkModelDescriptor[];
  readonly routes: readonly OmegaSdkRouteDescriptor[];
  readonly clientConformanceFixtures: readonly OmegaSdkClientConformanceFixture[];
  readonly requiredConformanceFixtures: readonly string[];
  readonly releaseEvidence: readonly string[];
}

export interface OmegaSdkCodegenPlanOptions {
  readonly languages?: readonly OmegaSdkCodegenLanguage[];
  readonly schemaVersion?: string;
  readonly generatedAt?: string;
  readonly openApiDocument?: JsonObject;
}

export interface OmegaSdkGeneratedCodegenFile {
  readonly language: OmegaSdkCodegenLanguage | "all";
  readonly kind: OmegaSdkGeneratedCodegenFileKind;
  readonly path: string;
  readonly content: string;
}

export type OmegaSdkConformanceExecutionStatus = "passed" | "failed";
export type OmegaSdkConformanceReportStatus = "passed" | "failed";

/**
 * How an execution record came to exist.
 *
 * `asserted` — a caller SAID it happened (the `--result language:passed:3:ref`
 * string). Recorded, never trusted: it cannot make a report pass.
 * `executed` — parsed from a runner-produced `omega-sdk-conformance-results/v0`
 * document naming the fixture ids it ran.
 *
 * Optional, and ABSENT MEANS `asserted`, so evidence built by older callers
 * fails closed instead of silently inheriting trust.
 */
export type OmegaSdkConformanceEvidenceVerification = "asserted" | "executed";

export interface OmegaSdkConformanceExecutionEvidence {
  readonly language: OmegaSdkCodegenLanguage;
  readonly status: OmegaSdkConformanceExecutionStatus;
  readonly fixtureCount: number;
  readonly evidenceRef: string;
  readonly runnerPath?: string;
  /** Absent means `asserted`. */
  readonly verification?: OmegaSdkConformanceEvidenceVerification;
  /** Fixture ids the runner reported as passed. Present for executed evidence. */
  readonly fixtureIds?: readonly string[];
  /** sha256 of the fixture manifest the runner loaded. */
  readonly fixturesDigest?: string;
  /** Path of the results document this evidence was read from. */
  readonly resultsPath?: string;
}

export interface OmegaSdkQuickstartExecutionEvidence {
  readonly language: OmegaSdkCodegenLanguage;
  readonly status: OmegaSdkConformanceExecutionStatus;
  readonly evidenceRef: string;
  readonly quickstartPath?: string;
  readonly output?: string;
  /** Absent means `asserted`. */
  readonly verification?: OmegaSdkConformanceEvidenceVerification;
  readonly resultsPath?: string;
}

export interface OmegaSdkConformanceReportIssue {
  readonly code:
    | "missing_required_file"
    | "fixture_manifest_mismatch"
    | "missing_execution_evidence"
    | "failed_execution_evidence"
    | "incomplete_execution_evidence"
    | "missing_quickstart_execution_evidence"
    | "failed_quickstart_execution_evidence"
    | "unverified_execution_evidence"
    | "unverified_quickstart_execution_evidence"
    | "fixture_evidence_mismatch"
    | "fixture_manifest_digest_mismatch"
    | "empty_fixture_manifest";
  readonly message: string;
  readonly language?: OmegaSdkCodegenLanguage;
  readonly path?: string;
}

export interface OmegaSdkConformanceLanguageReport {
  readonly language: OmegaSdkCodegenLanguage;
  readonly packagePaths: readonly string[];
  readonly packageFilesPresent: boolean;
  readonly quickstartPaths: readonly string[];
  readonly quickstartFilesPresent: boolean;
  readonly quickstartExecution?: OmegaSdkQuickstartExecutionEvidence;
  readonly modelPath: string;
  readonly modelPresent: boolean;
  readonly clientPath: string;
  readonly clientPresent: boolean;
  readonly runnerPath: string;
  readonly runnerPresent: boolean;
  readonly fixtureCount: number;
  readonly execution?: OmegaSdkConformanceExecutionEvidence;
  readonly passed: boolean;
}

export interface OmegaSdkConformanceReport {
  readonly id: string;
  readonly generatedAt: string;
  readonly sourcePlanId: string;
  readonly schemaVersion: string;
  readonly status: OmegaSdkConformanceReportStatus;
  readonly fixtureCount: number;
  readonly requiredConformanceFixtures: readonly string[];
  readonly releaseEvidence: readonly string[];
  readonly requiredFiles: readonly string[];
  readonly languageReports: readonly OmegaSdkConformanceLanguageReport[];
  readonly issues: readonly OmegaSdkConformanceReportIssue[];
}

export interface OmegaSdkConformanceReportOptions {
  readonly plan: OmegaSdkCodegenPlan;
  readonly availableFilePaths: readonly string[];
  readonly fixtureIds?: readonly string[];
  readonly executions?: readonly OmegaSdkConformanceExecutionEvidence[];
  readonly quickstartExecutions?: readonly OmegaSdkQuickstartExecutionEvidence[];
  /**
   * sha256 of the generated fixture manifest ON DISK. When supplied, executed
   * evidence must have loaded the same bytes, which is how a results document
   * from a different (or stale) generation is caught.
   */
  readonly fixturesDigest?: string;
  readonly generatedAt?: string;
}

type OmegaSdkSchemaSource = "agent_spec" | "agent_interaction_protocol" | "runtime_adapter";

interface SchemaSource {
  readonly source: OmegaSdkSchemaSource;
  readonly schema: JsonObject;
}

interface TypeInfo {
  readonly python: string;
  readonly typescript: string;
  readonly go: string;
  readonly kind: "primitive" | "array" | "map" | "ref" | "json" | "unknown";
  readonly refName?: string;
  readonly arrayItem?: TypeInfo;
}

const httpMethods = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;
const pythonKeywords = new Set([
  "False",
  "None",
  "True",
  "and",
  "as",
  "assert",
  "async",
  "await",
  "break",
  "class",
  "continue",
  "def",
  "del",
  "elif",
  "else",
  "except",
  "finally",
  "for",
  "from",
  "global",
  "if",
  "import",
  "in",
  "is",
  "lambda",
  "nonlocal",
  "not",
  "or",
  "pass",
  "raise",
  "return",
  "try",
  "while",
  "with",
  "yield"
]);
const goKeywords = new Set([
  "break",
  "default",
  "func",
  "interface",
  "select",
  "case",
  "defer",
  "go",
  "map",
  "struct",
  "chan",
  "else",
  "goto",
  "package",
  "switch",
  "const",
  "fallthrough",
  "if",
  "range",
  "type",
  "continue",
  "for",
  "import",
  "return",
  "var"
]);

export function createOmegaSdkCodegenPlan(options: OmegaSdkCodegenPlanOptions = {}): OmegaSdkCodegenPlan {
  const schemaVersion = options.schemaVersion ?? OMEGA_SCHEMA_VERSION;
  const generatedAt = options.generatedAt ?? new Date().toISOString();
  const languages = normalizeCodegenLanguages(options.languages);
  const enums = createOmegaSdkEnumDescriptors();
  const knownTypeNames = new Set(enums.map((item) => item.name));
  const models = createOmegaSdkModelDescriptors(knownTypeNames);
  for (const model of models) {
    knownTypeNames.add(model.name);
  }
  const routes = options.openApiDocument ? withQueryKeys(createOmegaSdkRouteDescriptorsFromOpenApi(options.openApiDocument), options.openApiDocument) : [];
  const clientConformanceFixtures = createOmegaSdkClientConformanceFixtures(routes);

  return {
    id: `omega_sdk_codegen_plan_${schemaVersion.replace(/[^0-9A-Za-z]+/g, "_")}`,
    schemaVersion,
    generatedAt,
    languages,
    enums,
    models,
    routes,
    clientConformanceFixtures,
    requiredConformanceFixtures: [
      "generated-model.schema-roundtrip",
      "generated-model.protocol-document-roundtrip",
      "generated-client.route-surface-sync",
      "generated-client.auth-boundary-sync",
      "generated-client.request-builder-sync",
      "generated-client.transport-execution-sync",
      "generated-client.operation-method-sync",
      "generated-sdk.conformance-runner",
      "generated-sdk.server-serialization"
    ],
    releaseEvidence: [
      "schema_version",
      "generated_model_sources",
      "generated_client_routes",
      "generated_request_builders",
      "generated_transport_executor",
      "generated_typed_client_methods",
      "generated_client_conformance_fixtures",
      "generated_conformance_runners",
      "generated_quickstart_examples",
      "route_surface_manifest",
      "sdk_conformance_results",
      "rollback_reference"
    ]
  };
}

export function createOmegaSdkEnumDescriptors(): readonly OmegaSdkEnumDescriptor[] {
  const descriptors: OmegaSdkEnumDescriptor[] = [];
  const seen = new Set<string>();
  for (const source of schemaSources()) {
    const defs = objectValue(source.schema.$defs);
    if (!defs) {
      continue;
    }
    for (const [name, rawDefinition] of Object.entries(defs)) {
      const definition = objectValue(rawDefinition);
      const values = arrayValue(definition?.enum).filter((value): value is string => typeof value === "string");
      if (!definition || definition.type !== "string" || values.length === 0 || seen.has(name)) {
        continue;
      }
      seen.add(name);
      descriptors.push({
        name,
        source: source.source,
        jsonPointer: `#/$defs/${name}`,
        values,
        ...(stringValue(definition.description) ? { description: stringValue(definition.description)! } : {})
      });
    }
  }
  return descriptors;
}

export function createOmegaSdkModelDescriptors(
  initialKnownTypeNames: ReadonlySet<string> = new Set(createOmegaSdkEnumDescriptors().map((item) => item.name))
): readonly OmegaSdkModelDescriptor[] {
  const modelSchemas: Array<{ readonly name: string; readonly source: SchemaSource; readonly pointer: string; readonly schema: JsonObject }> = [
    { name: "AgentSpec", source: schemaSources()[0]!, pointer: "#", schema: omegaAgentSpecSchema }
  ];

  for (const source of schemaSources()) {
    const defs = objectValue(source.schema.$defs);
    if (!defs) {
      continue;
    }
    for (const [name, rawDefinition] of Object.entries(defs)) {
      const definition = objectValue(rawDefinition);
      if (!definition || definition.type !== "object" || !objectValue(definition.properties)) {
        continue;
      }
      modelSchemas.push({ name, source, pointer: `#/$defs/${name}`, schema: definition });
    }
  }

  const knownTypeNames = new Set(initialKnownTypeNames);
  for (const model of modelSchemas) {
    knownTypeNames.add(model.name);
  }

  const descriptors: OmegaSdkModelDescriptor[] = [];
  const seen = new Set<string>();
  for (const model of modelSchemas) {
    if (seen.has(model.name)) {
      continue;
    }
    seen.add(model.name);
    const requiredFields = stringArrayValue(model.schema.required);
    const properties = objectValue(model.schema.properties) ?? {};
    const fields = Object.entries(properties)
      .map(([fieldName, rawFieldSchema]) => {
        const fieldSchema = objectValue(rawFieldSchema) ?? {};
        const typeInfo = typeInfoFromSchema(fieldSchema, knownTypeNames);
        return {
          name: fieldName,
          pythonName: pythonIdentifier(fieldName),
          goName: goExportedIdentifier(fieldName),
          required: requiredFields.includes(fieldName),
          pythonType: typeInfo.python,
          typescriptType: typeInfo.typescript,
          goType: typeInfo.go,
          jsonPointer: `${model.pointer}/properties/${escapeJsonPointer(fieldName)}`,
          ...(stringValue(fieldSchema.description) ? { description: stringValue(fieldSchema.description)! } : {})
        };
      })
      .sort((left, right) => Number(right.required) - Number(left.required));

    descriptors.push({
      name: model.name,
      source: model.source.source,
      jsonPointer: model.pointer,
      requiredFields,
      fields,
      ...(stringValue(model.schema.description) ? { description: stringValue(model.schema.description)! } : {})
    });
  }
  return descriptors;
}

export function createOmegaSdkRouteDescriptorsFromOpenApi(document: JsonObject): readonly OmegaSdkRouteDescriptor[] {
  const paths = objectValue(document.paths);
  if (!paths) {
    return [];
  }

  const routes: OmegaSdkRouteDescriptor[] = [];
  for (const [apiPath, rawPathItem] of Object.entries(paths).sort(([left], [right]) => left.localeCompare(right))) {
    const pathItem = objectValue(rawPathItem);
    if (!pathItem) {
      continue;
    }
    const sharedParameters = arrayValue(pathItem.parameters).flatMap((parameter) => routeParameterDescriptor(document, parameter));
    for (const method of httpMethods) {
      const operation = objectValue(pathItem[method]);
      if (!operation) {
        continue;
      }
      const operationId = stringValue(operation.operationId) ?? operationIdFromRoute(method, apiPath, stringValue(operation.summary));
      const parameters = mergeRouteParameters([
        ...sharedParameters,
        ...arrayValue(operation.parameters).flatMap((parameter) => routeParameterDescriptor(document, parameter))
      ]);
      const requestBody = routeRequestBodyDescriptor(document, operation.requestBody);
      routes.push({
        operationId,
        method: method.toUpperCase(),
        path: apiPath,
        ...(stringValue(operation.summary) ? { summary: stringValue(operation.summary)! } : {}),
        tags: arrayValue(operation.tags).map(String),
        authRequired: authRequired(document, pathItem, operation),
        parameters,
        ...(requestBody ? { requestBody } : {})
      });
    }
  }
  return routes;
}

export function createOmegaSdkClientConformanceFixtures(
  routes: readonly OmegaSdkRouteDescriptor[]
): readonly OmegaSdkClientConformanceFixture[] {
  return routes.map((route, index) => {
    const input = conformanceInputForRoute(route);
    return {
      id: `sdk_client_request_${String(index + 1).padStart(3, "0")}_${route.operationId.replace(/[^0-9A-Za-z]+/g, "_")}`,
      operationId: route.operationId,
      input,
      expected: expectedPreparedRequestForRoute(route, input)
    };
  });
}

export function renderOmegaSdkCodegenFiles(plan: OmegaSdkCodegenPlan): readonly OmegaSdkGeneratedCodegenFile[] {
  const manifest = `${JSON.stringify(codegenPlanToJson(plan), null, 2)}\n`;
  const files: OmegaSdkGeneratedCodegenFile[] = [
    {
      language: "all",
      kind: "manifest",
      path: "omega-sdk-codegen.json",
      content: manifest
    },
    {
      language: "all",
      kind: "conformance",
      path: "omega-sdk-client-conformance.json",
      content: `${JSON.stringify({
        schemaVersion: plan.schemaVersion,
        generatedAt: plan.generatedAt,
        fixtures: plan.clientConformanceFixtures.map(conformanceFixtureToJson)
      }, null, 2)}\n`
    }
  ];

  for (const language of plan.languages) {
    if (language === "python") {
      files.push({
        language,
        kind: "package",
        path: "python/pyproject.toml",
        content: renderPythonPyproject(plan)
      });
      files.push({
        language,
        kind: "package",
        path: "python/omega_generated_sdk/__init__.py",
        content: renderPythonPackageInit()
      });
      files.push({
        language,
        kind: "models",
        path: "python/omega_generated_sdk/generated_models.py",
        content: renderPythonModels(plan)
      });
      files.push({
        language,
        kind: "client",
        path: "python/omega_generated_sdk/generated_client.py",
        content: renderPythonClientRoutes(plan)
      });
      files.push({
        language,
        kind: "test",
        path: "python/tests/test_generated_client_conformance.py",
        content: renderPythonClientConformanceTest(plan)
      });
      files.push({
        language,
        kind: "example",
        path: "python/examples/quickstart.py",
        content: renderPythonQuickstart(plan)
      });
    } else if (language === "typescript") {
      files.push({
        language,
        kind: "package",
        path: "typescript/package.json",
        content: renderTypescriptPackageJson(plan)
      });
      files.push({
        language,
        kind: "package",
        path: "typescript/tsconfig.json",
        content: renderTypescriptTsconfig()
      });
      files.push({
        language,
        kind: "models",
        path: "typescript/src/omega-sdk-models.ts",
        content: renderTypescriptModels(plan)
      });
      files.push({
        language,
        kind: "client",
        path: "typescript/src/omega-sdk-client-routes.ts",
        content: renderTypescriptClientRoutes(plan)
      });
      files.push({
        language,
        kind: "test",
        path: "typescript/src/omega-sdk-client-conformance.ts",
        content: renderTypescriptClientConformanceRunner(plan)
      });
      files.push({
        language,
        kind: "example",
        path: "typescript/examples/quickstart.mjs",
        content: renderTypescriptQuickstart(plan)
      });
    } else {
      files.push({
        language,
        kind: "package",
        path: "go/go.mod",
        content: renderGoMod(plan)
      });
      files.push({
        language,
        kind: "models",
        path: "go/omega/generated_models.go",
        content: renderGoModels(plan)
      });
      files.push({
        language,
        kind: "client",
        path: "go/omega/generated_client.go",
        content: renderGoClientRoutes(plan)
      });
      files.push({
        language,
        kind: "test",
        path: "go/omega/generated_client_conformance_test.go",
        content: renderGoClientConformanceTest(plan)
      });
      files.push({
        language,
        kind: "example",
        path: "go/examples/quickstart/main.go",
        content: renderGoQuickstart(plan)
      });
    }
  }

  return files;
}

export function expectedOmegaSdkConformanceRunnerPath(language: OmegaSdkCodegenLanguage): string {
  switch (language) {
    case "python":
      return "python/tests/test_generated_client_conformance.py";
    case "typescript":
      return "typescript/src/omega-sdk-client-conformance.ts";
    case "go":
      return "go/omega/generated_client_conformance_test.go";
  }
}

export function expectedOmegaSdkModelPath(language: OmegaSdkCodegenLanguage): string {
  switch (language) {
    case "python":
      return "python/omega_generated_sdk/generated_models.py";
    case "typescript":
      return "typescript/src/omega-sdk-models.ts";
    case "go":
      return "go/omega/generated_models.go";
  }
}

export function expectedOmegaSdkClientPath(language: OmegaSdkCodegenLanguage): string {
  switch (language) {
    case "python":
      return "python/omega_generated_sdk/generated_client.py";
    case "typescript":
      return "typescript/src/omega-sdk-client-routes.ts";
    case "go":
      return "go/omega/generated_client.go";
  }
}

export function expectedOmegaSdkPackagePaths(language: OmegaSdkCodegenLanguage): readonly string[] {
  switch (language) {
    case "python":
      return ["python/pyproject.toml", "python/omega_generated_sdk/__init__.py"];
    case "typescript":
      return ["typescript/package.json", "typescript/tsconfig.json"];
    case "go":
      return ["go/go.mod"];
  }
}

export function expectedOmegaSdkQuickstartPaths(language: OmegaSdkCodegenLanguage): readonly string[] {
  switch (language) {
    case "python":
      return ["python/examples/quickstart.py"];
    case "typescript":
      return ["typescript/examples/quickstart.mjs"];
    case "go":
      return ["go/examples/quickstart/main.go"];
  }
}

export function expectedOmegaSdkLanguageFilePaths(language: OmegaSdkCodegenLanguage): readonly string[] {
  return [
    ...expectedOmegaSdkPackagePaths(language),
    expectedOmegaSdkModelPath(language),
    expectedOmegaSdkClientPath(language),
    expectedOmegaSdkConformanceRunnerPath(language),
    ...expectedOmegaSdkQuickstartPaths(language)
  ];
}

/**
 * How much this record is worth. Absent verification means `asserted`, so a
 * record written before the protocol existed cannot pass a gate by omission.
 */
function executionVerification(
  evidence: { readonly verification?: OmegaSdkConformanceEvidenceVerification }
): OmegaSdkConformanceEvidenceVerification {
  return evidence.verification ?? "asserted";
}

export function createOmegaSdkConformanceReport(options: OmegaSdkConformanceReportOptions): OmegaSdkConformanceReport {
  const generatedAt = options.generatedAt ?? new Date().toISOString();
  const fixtureIds = options.plan.clientConformanceFixtures.map((fixture) => fixture.id);
  const requiredFileEntries: Array<{
    readonly path: string;
    readonly language?: OmegaSdkCodegenLanguage;
  }> = [
    { path: "omega-sdk-codegen.json" },
    { path: "omega-sdk-client-conformance.json" },
    ...options.plan.languages.flatMap((language) =>
      expectedOmegaSdkLanguageFilePaths(language).map((filePath) => ({ path: filePath, language }))
    )
  ];
  const requiredFiles = requiredFileEntries.map((entry) => entry.path);
  const available = new Set(options.availableFilePaths.map(normalizeGeneratedFilePath));
  const issues: OmegaSdkConformanceReportIssue[] = [];

  for (const file of requiredFileEntries) {
    if (!available.has(file.path)) {
      issues.push({
        code: "missing_required_file",
        ...(file.language !== undefined ? { language: file.language } : {}),
        path: file.path,
        message: `Missing generated SDK conformance file: ${file.path}`
      });
    }
  }

  if (options.fixtureIds !== undefined && !sameStringList(options.fixtureIds, fixtureIds)) {
    issues.push({
      code: "fixture_manifest_mismatch",
      path: "omega-sdk-client-conformance.json",
      message: "Generated SDK conformance fixture IDs do not match the codegen manifest."
    });
  }
  // A conformance claim over ZERO fixtures certifies nothing: with an empty
  // manifest every "covered N of 0 fixtures" check passes vacuously, which is how
  // a report with fixtureCount 0 came to read `passed` for three languages.
  if (fixtureIds.length === 0) {
    issues.push({
      code: "empty_fixture_manifest",
      path: "omega-sdk-client-conformance.json",
      message: "SDK codegen plan carries no client conformance fixtures, so conformance cannot be certified."
    });
  }

  const executions = new Map<OmegaSdkCodegenLanguage, OmegaSdkConformanceExecutionEvidence>();
  for (const execution of options.executions ?? []) {
    executions.set(execution.language, execution);
  }
  const quickstartExecutions = new Map<OmegaSdkCodegenLanguage, OmegaSdkQuickstartExecutionEvidence>();
  for (const execution of options.quickstartExecutions ?? []) {
    quickstartExecutions.set(execution.language, execution);
  }

  const languageReports = options.plan.languages.map((language) => {
    const packagePaths = expectedOmegaSdkPackagePaths(language);
    const packageFilesPresent = packagePaths.every((filePath) => available.has(filePath));
    const quickstartPaths = expectedOmegaSdkQuickstartPaths(language);
    const quickstartFilesPresent = quickstartPaths.every((filePath) => available.has(filePath));
    const modelPath = expectedOmegaSdkModelPath(language);
    const clientPath = expectedOmegaSdkClientPath(language);
    const runnerPath = expectedOmegaSdkConformanceRunnerPath(language);
    const modelPresent = available.has(modelPath);
    const clientPresent = available.has(clientPath);
    const runnerPresent = available.has(runnerPath);
    const execution = executions.get(language);
    const quickstartExecution = quickstartExecutions.get(language);
    if (execution === undefined) {
      issues.push({
        code: "missing_execution_evidence",
        language,
        path: runnerPath,
        message: `Missing generated SDK conformance execution evidence for ${language}.`
      });
    } else if (execution.status !== "passed") {
      issues.push({
        code: "failed_execution_evidence",
        language,
        path: runnerPath,
        message: `Generated SDK conformance execution failed for ${language}: ${execution.evidenceRef}`
      });
    } else if (execution.fixtureCount < fixtureIds.length) {
      issues.push({
        code: "incomplete_execution_evidence",
        language,
        path: runnerPath,
        message: `Generated SDK conformance execution for ${language} covered ${execution.fixtureCount} of ${fixtureIds.length} fixtures.`
      });
    }
    if (execution !== undefined && executionVerification(execution) !== "executed") {
      issues.push({
        code: "unverified_execution_evidence",
        language,
        path: runnerPath,
        message: `SDK conformance evidence for ${language} is caller-asserted (${execution.evidenceRef}); supply a runner-produced ${OMEGA_SDK_CONFORMANCE_RESULTS_PROTOCOL} document.`
      });
    }
    if (execution?.fixtureIds !== undefined) {
      const covered = new Set(execution.fixtureIds);
      const missing = fixtureIds.filter((fixtureId) => !covered.has(fixtureId));
      if (missing.length > 0) {
        issues.push({
          code: "fixture_evidence_mismatch",
          language,
          path: runnerPath,
          message: `SDK conformance run for ${language} did not pass ${missing.length} manifest fixture${missing.length === 1 ? "" : "s"}: ${missing.slice(0, 5).join(", ")}.`
        });
      }
    }
    if (options.fixturesDigest !== undefined &&
      execution?.fixturesDigest !== undefined &&
      execution.fixturesDigest !== options.fixturesDigest) {
      issues.push({
        code: "fixture_manifest_digest_mismatch",
        language,
        path: "omega-sdk-client-conformance.json",
        message: `SDK conformance run for ${language} loaded a different fixture manifest than the one being reported on.`
      });
    }
    if (quickstartExecution === undefined) {
      issues.push({
        code: "missing_quickstart_execution_evidence",
        language,
        path: quickstartPaths[0]!,
        message: `Missing generated SDK quickstart execution evidence for ${language}.`
      });
    } else if (quickstartExecution.status !== "passed") {
      issues.push({
        code: "failed_quickstart_execution_evidence",
        language,
        path: quickstartExecution.quickstartPath ?? quickstartPaths[0]!,
        message: `Generated SDK quickstart execution failed for ${language}: ${quickstartExecution.evidenceRef}`
      });
    }
    if (quickstartExecution !== undefined && executionVerification(quickstartExecution) !== "executed") {
      issues.push({
        code: "unverified_quickstart_execution_evidence",
        language,
        path: quickstartExecution.quickstartPath ?? quickstartPaths[0]!,
        message: `SDK quickstart evidence for ${language} is caller-asserted (${quickstartExecution.evidenceRef}); supply a runner-produced ${OMEGA_SDK_CONFORMANCE_RESULTS_PROTOCOL} document.`
      });
    }

    return {
      language,
      packagePaths,
      packageFilesPresent,
      quickstartPaths,
      quickstartFilesPresent,
      ...(quickstartExecution !== undefined ? { quickstartExecution } : {}),
      modelPath,
      modelPresent,
      clientPath,
      clientPresent,
      runnerPath,
      runnerPresent,
      fixtureCount: fixtureIds.length,
      ...(execution !== undefined ? { execution } : {}),
      passed: modelPresent &&
        clientPresent &&
        packageFilesPresent &&
        quickstartFilesPresent &&
        runnerPresent &&
        fixtureIds.length > 0 &&
        quickstartExecution !== undefined &&
        quickstartExecution.status === "passed" &&
        executionVerification(quickstartExecution) === "executed" &&
        execution !== undefined &&
        execution.status === "passed" &&
        executionVerification(execution) === "executed" &&
        execution.fixtureCount >= fixtureIds.length &&
        (execution.fixtureIds === undefined ||
          fixtureIds.every((fixtureId) => execution.fixtureIds!.includes(fixtureId)))
    };
  });

  return {
    id: `omega_sdk_conformance_report_${options.plan.schemaVersion.replace(/[^0-9A-Za-z]+/g, "_")}`,
    generatedAt,
    sourcePlanId: options.plan.id,
    schemaVersion: options.plan.schemaVersion,
    status: issues.length === 0 ? "passed" : "failed",
    fixtureCount: fixtureIds.length,
    requiredConformanceFixtures: [...options.plan.requiredConformanceFixtures],
    releaseEvidence: [...options.plan.releaseEvidence, "sdk_conformance_report"],
    requiredFiles,
    languageReports,
    issues
  };
}

export function formatOmegaSdkCodegenPlan(plan: OmegaSdkCodegenPlan): string {
  return [
    `Omega SDK codegen plan: ${plan.schemaVersion}`,
    `Languages: ${plan.languages.join(", ")}`,
    `Enums: ${plan.enums.length}`,
    `Models: ${plan.models.length}`,
    `Client routes: ${plan.routes.length}`,
    `Client fixtures: ${plan.clientConformanceFixtures.length}`,
    `Conformance: ${plan.requiredConformanceFixtures.join(", ")}`
  ].join("\n");
}

function renderPythonPyproject(plan: OmegaSdkCodegenPlan): string {
  return [
    "[build-system]",
    "requires = [\"setuptools>=68\"]",
    "build-backend = \"setuptools.build_meta\"",
    "",
    "[project]",
    "name = \"omega-generated-sdk\"",
    "version = \"0.0.0\"",
    "description = \"Code generated by Omega's sdk-codegen (not an Omega SDK for Python).\"",
    "requires-python = \">=3.10\"",
    `keywords = [\"omega\", \"generated\", \"sdk\", ${JSON.stringify(plan.schemaVersion)}]`,
    "",
    "[tool.setuptools.packages.find]",
    "where = [\".\"]",
    "include = [\"omega_generated_sdk*\"]",
    ""
  ].join("\n");
}

function renderPythonPackageInit(): string {
  return [
    "\"\"\"Generated Omega SDK package.\"\"\"",
    "from .generated_client import (",
    "    OmegaGeneratedClient,",
    "    OmegaClientPreparedRequest,",
    "    OmegaClientRoute,",
    "    OmegaClientTransportResponse,",
    "    build_omega_client_request,",
    "    execute_omega_client_request,",
    ")",
    "from .generated_models import *",
    "",
    "__all__ = [",
    "    \"OmegaGeneratedClient\",",
    "    \"OmegaClientPreparedRequest\",",
    "    \"OmegaClientRoute\",",
    "    \"OmegaClientTransportResponse\",",
    "    \"build_omega_client_request\",",
    "    \"execute_omega_client_request\",",
    "]",
    ""
  ].join("\n");
}

function renderPythonQuickstart(plan: OmegaSdkCodegenPlan): string {
  const fixture = plan.clientConformanceFixtures[0] ? conformanceFixtureToJson(plan.clientConformanceFixtures[0]) : null;
  return [
    "\"\"\"Generated Omega SDK quickstart.\"\"\"",
    "from __future__ import annotations",
    "",
    "import json",
    "",
    "from omega_generated_sdk.generated_client import build_omega_client_request",
    "",
    `FIXTURE = json.loads(r'''${JSON.stringify(fixture, null, 2)}''')`,
    "",
    "def main() -> None:",
    "    if FIXTURE is None:",
    "        print(\"Omega generated SDK quickstart: no client routes\")",
    "        return",
    "    request = build_omega_client_request(FIXTURE[\"operationId\"], **FIXTURE.get(\"input\", {}))",
    "    expected = FIXTURE[\"expected\"]",
    "    if request.method != expected[\"method\"] or request.path != expected[\"path\"]:",
    "        raise SystemExit(f\"Unexpected generated request: {request.method} {request.path}\")",
    "    print(f\"{request.method} {request.path}\")",
    "",
    "if __name__ == \"__main__\":",
    "    main()",
    ""
  ].join("\n");
}

function renderPythonModels(plan: OmegaSdkCodegenPlan): string {
  const lines: string[] = [
    "\"\"\"Generated by Omega SDK codegen. Do not edit by hand.\"\"\"",
    "from __future__ import annotations",
    "",
    "from dataclasses import dataclass",
    "from typing import Any, Literal, TypeVar",
    "",
    "JsonValue = None | bool | int | float | str | list[\"JsonValue\"] | dict[str, \"JsonValue\"]",
    "JsonObject = dict[str, JsonValue]",
    "T = TypeVar(\"T\")",
    ""
  ];

  for (const enumDescriptor of plan.enums) {
    lines.push(`${enumDescriptor.name} = Literal[${enumDescriptor.values.map((value) => JSON.stringify(value)).join(", ")}]`);
  }
  if (plan.enums.length > 0) {
    lines.push("");
  }

  for (const model of plan.models) {
    lines.push("@dataclass(frozen=True)");
    lines.push(`class ${model.name}:`);
    if (model.fields.length === 0) {
      lines.push("    pass");
    } else {
      for (const field of model.fields) {
        lines.push(`    ${field.pythonName}: ${field.pythonType}${field.required ? "" : " | None = None"}`);
      }
      lines.push("");
      lines.push("    @classmethod");
      lines.push(`    def from_dict(cls, value: dict[str, Any]) -> "${model.name}":`);
      lines.push("        return cls(");
      for (const field of model.fields) {
        lines.push(`            ${field.pythonName}=${pythonDecodeExpression(field, model)},`);
      }
      lines.push("        )");
      lines.push("");
      lines.push("    def to_dict(self) -> JsonObject:");
      lines.push("        return _clean({");
      for (const field of model.fields) {
        lines.push(`            ${JSON.stringify(field.name)}: _to_json(self.${field.pythonName}),`);
      }
      lines.push("        })");
    }
    lines.push("");
  }

  lines.push(
    "def _required(value: dict[str, Any], key: str) -> Any:",
    "    if key not in value:",
    "        raise KeyError(key)",
    "    return value[key]",
    "",
    "def _maybe_model(value: Any, model_type: type[T]) -> T | Any | None:",
    "    if isinstance(value, dict) and hasattr(model_type, \"from_dict\"):",
    "        return model_type.from_dict(value)",
    "    return value",
    "",
    "def _maybe_model_list(value: Any, model_type: type[T]) -> list[T | Any] | None:",
    "    if not isinstance(value, list):",
    "        return None",
    "    return [_maybe_model(item, model_type) for item in value]",
    "",
    "def _maybe_list(value: Any) -> list[Any] | None:",
    "    return list(value) if isinstance(value, list) else None",
    "",
    "def _maybe_dict(value: Any) -> dict[str, Any] | None:",
    "    return dict(value) if isinstance(value, dict) else None",
    "",
    "def _to_json(value: Any) -> Any:",
    "    if hasattr(value, \"to_dict\"):",
    "        return value.to_dict()",
    "    if isinstance(value, list):",
    "        return [_to_json(item) for item in value]",
    "    if isinstance(value, dict):",
    "        return {key: _to_json(item) for key, item in value.items()}",
    "    return value",
    "",
    "def _clean(value: dict[str, Any]) -> JsonObject:",
    "    return {key: item for key, item in value.items() if item is not None}",
    ""
  );

  return lines.join("\n");
}

function renderTypescriptPackageJson(plan: OmegaSdkCodegenPlan): string {
  return `${JSON.stringify({
    name: "omega-generated-sdk",
    version: "0.0.0",
    private: true,
    type: "module",
    description: "Generated Omega SDK sources.",
    omega: {
      generatedBy: "omega-sdk-codegen",
      schemaVersion: plan.schemaVersion,
      planId: plan.id
    },
    exports: {
      "./models": "./dist/omega-sdk-models.js",
      "./client": "./dist/omega-sdk-client-routes.js",
      "./conformance": "./dist/omega-sdk-client-conformance.js"
    },
    scripts: {
      build: "tsc -p tsconfig.json",
      "test:conformance": "npm run build && node -e \"import('./dist/omega-sdk-client-conformance.js').then(async (mod) => { const emitted = await mod.emitOmegaSdkConformanceResults(); if (emitted.status !== 'passed') process.exit(1); })\""
    },
    // The build is `tsc`, and the conformance runner imports node:fs and node:crypto.
    devDependencies: { "@types/node": "^22.0.0", typescript: "^5.8.3" }
  }, null, 2)}\n`;
}

function renderTypescriptTsconfig(): string {
  return `${JSON.stringify({
    compilerOptions: {
      target: "ES2022",
      module: "NodeNext",
      moduleResolution: "NodeNext",
      lib: ["ES2022", "DOM"],
      types: ["node"],
      strict: true,
      declaration: true,
      rootDir: "src",
      outDir: "dist"
    },
    include: ["src/**/*.ts"]
  }, null, 2)}\n`;
}

function renderTypescriptModels(plan: OmegaSdkCodegenPlan): string {
  const lines: string[] = [
    "/* Generated by Omega SDK codegen. Do not edit by hand. */",
    "export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };",
    "export type JsonObject = { readonly [key: string]: JsonValue };",
    ""
  ];

  for (const enumDescriptor of plan.enums) {
    lines.push(`export type ${enumDescriptor.name} = ${enumDescriptor.values.map((value) => JSON.stringify(value)).join(" | ")};`);
  }
  if (plan.enums.length > 0) {
    lines.push("");
  }

  for (const model of plan.models) {
    lines.push(`export interface ${model.name} {`);
    for (const field of model.fields) {
      lines.push(`  readonly ${JSON.stringify(field.name)}${field.required ? "" : "?"}: ${field.typescriptType};`);
    }
    lines.push("}");
    lines.push("");
  }

  return lines.join("\n");
}

function renderPythonClientRoutes(plan: OmegaSdkCodegenPlan): string {
  const routePayload = JSON.stringify(plan.routes.map(routeToJson), null, 2);
  const lines = [
    "\"\"\"Generated Omega client route descriptors. Do not edit by hand.\"\"\"",
    "from __future__ import annotations",
    "",
    "import json", "import re",
    "from dataclasses import dataclass",
    "from typing import Any",
    "from urllib.error import HTTPError, URLError",
    "from urllib.parse import parse_qsl, quote, unquote, urlencode, urlsplit",
    "from urllib.request import HTTPRedirectHandler, Request, build_opener",
    "",
    "@dataclass(frozen=True)",
    "class OmegaClientRoute:",
    "    operation_id: str",
    "    method: str",
    "    path: str",
    "    auth_required: bool",
    "    summary: str | None = None",
    "    tags: tuple[str, ...] = ()",
    "    parameters: tuple[dict[str, Any], ...] = ()",
    "    request_body: dict[str, Any] | None = None",
    "",
    "@dataclass(frozen=True)",
    "class OmegaClientPreparedRequest:",
    "    operation_id: str",
    "    method: str",
    "    path: str",
    "    headers: dict[str, str]",
    "    auth_required: bool",
    "    body: Any | None = None",
    "    content_type: str | None = None",
    "",
    "@dataclass(frozen=True)",
    "class OmegaClientTransportResponse:",
    "    status: int",
    "    ok: bool",
    "    headers: dict[str, str]",
    "    text: str",
    "    body: Any",
    "",
    `OMEGA_CLIENT_ROUTES_JSON = r'''${routePayload}'''`,
    "OMEGA_CLIENT_ROUTE_DATA = json.loads(OMEGA_CLIENT_ROUTES_JSON)",
    "OMEGA_CLIENT_ROUTES = tuple(",
    "    OmegaClientRoute(",
    "        operation_id=item[\"operationId\"],",
    "        method=item[\"method\"],",
    "        path=item[\"path\"],",
    "        auth_required=bool(item.get(\"authRequired\")),",
    "        summary=item.get(\"summary\"),",
    "        tags=tuple(item.get(\"tags\", [])),",
    "        parameters=tuple(item.get(\"parameters\", [])),",
    "        request_body=item.get(\"requestBody\"),",
    "    )",
    "    for item in OMEGA_CLIENT_ROUTE_DATA",
    ")",
    "OMEGA_CLIENT_ROUTE_BY_ID = {route.operation_id: route for route in OMEGA_CLIENT_ROUTES}",
    "",
    "def resolve_omega_client_route(operation_id: str) -> OmegaClientRoute:",
    "    try:",
    "        return OMEGA_CLIENT_ROUTE_BY_ID[operation_id]",
    "    except KeyError as exc:",
    "        raise KeyError(f\"Unknown Omega client operation: {operation_id}\") from exc",
    "",
    "def build_omega_client_request(",
    "    operation_id: str,",
    "    *,",
    "    path: dict[str, Any] | None = None,",
    "    query: dict[str, Any] | None = None,",
    "    header: dict[str, Any] | None = None,",
    "    cookie: dict[str, Any] | None = None,",
    "    body: Any | None = None,",
    ") -> OmegaClientPreparedRequest:",
    "    route = resolve_omega_client_route(operation_id)",
    "    path_values = path or {}",
    "    resolved_path = route.path",
    "    for parameter in route.parameters:",
    "        if parameter.get(\"location\") != \"path\":",
    "            continue",
    "        name = str(parameter.get(\"name\"))",
    "        if name not in path_values or path_values[name] is None:",
    "            raise KeyError(f\"Missing path parameter: {name}\")",
    "        segment = str(path_values[name])",
    "        if segment in (\"\", \".\", \"..\"):",
    "            raise ValueError(f\"Path parameter {name} must not be empty, '.' or '..'.\")",
    "        resolved_path = resolved_path.replace(\"{\" + name + \"}\", quote(segment, safe=\"\"))",
    "    query_string = _encode_query(query or {})",
    "    if query_string:",
    "        separator = \"&\" if \"?\" in resolved_path else \"?\"",
    "        resolved_path = f\"{resolved_path}{separator}{query_string}\"",
    "    headers = {str(key): str(value) for key, value in (header or {}).items() if value is not None}",
    "    cookie_header = _encode_cookie(cookie or {})",
    "    if cookie_header:",
    "        headers[\"cookie\"] = cookie_header",
    "    content_type = route.request_body.get(\"contentType\") if route.request_body else None",
    "    if body is not None and content_type:",
    "        headers[\"content-type\"] = str(content_type)",
    "    return OmegaClientPreparedRequest(",
    "        operation_id=route.operation_id,",
    "        method=route.method,",
    "        path=resolved_path,",
    "        headers=headers,",
    "        body=body,",
    "        content_type=content_type,",
    "        auth_required=route.auth_required,",
    "    )",
    "",
    `_KEY_PARAMETERS = frozenset(${JSON.stringify(QUERY_KEYS.get(plan.routes) ?? [])})`, ...PYTHON_SAME_HOST_REDIRECT, "def execute_omega_client_request(",
    "    base_url: str,",
    "    request: OmegaClientPreparedRequest,",
    "    *,",
    "    api_key: str | None = None,",
    "    timeout: float | None = None,",
    "    headers: dict[str, str] | None = None,",
    "    transport: Any | None = None,",
    ") -> OmegaClientTransportResponse:",
    "    url = f\"{base_url.rstrip('/')}/{request.path.lstrip('/')}\"",
    "    request_headers = dict(request.headers)",
    "    request_headers.update(headers or {})",
    "    if api_key is not None and request.auth_required and \"authorization\" not in {key.lower() for key in request_headers}:",
    "        request_headers[\"authorization\"] = f\"Bearer {api_key}\"",
    "    data = _encode_body(request.body, request.content_type)",
    "    raw_request = Request(url, data=data, headers=request_headers, method=request.method)",
    "    opener = transport or _OPENER.open",
    "    try:",
    "        response = opener(raw_request, timeout=timeout) if timeout is not None else opener(raw_request)",
    "    except HTTPError as error:",
    "        text = error.read().decode(\"utf-8\")",
    "        return OmegaClientTransportResponse(",
    "            status=error.code,",
    "            ok=False,",
    "            headers=dict(error.headers.items()),",
    "            text=text,",
    "            body=_parse_response_body(text),",
    "        )",
    "    except URLError as error:",
    "        raise RuntimeError(f\"Could not reach Omega server at {url}: {error.reason}\") from error",
    "    try:",
    "        text = response.read().decode(\"utf-8\")",
    "        status = int(getattr(response, \"status\", getattr(response, \"code\", 0)))",
    "        response_headers = dict(getattr(response, \"headers\", {}).items()) if hasattr(getattr(response, \"headers\", {}), \"items\") else {}",
    "        return OmegaClientTransportResponse(",
    "            status=status,",
    "            ok=200 <= status < 300,",
    "            headers=response_headers,",
    "            text=text,",
    "            body=_parse_response_body(text),",
    "        )",
    "    finally:",
    "        close = getattr(response, \"close\", None)",
    "        if callable(close):",
    "            close()",
    "",
    "class OmegaGeneratedClient:",
    "    def __init__(",
    "        self,",
    "        base_url: str,",
    "        *,",
    "        api_key: str | None = None,",
    "        timeout: float | None = None,",
    "        headers: dict[str, str] | None = None,",
    "        transport: Any | None = None,",
    "    ) -> None:",
    "        self.base_url = base_url",
    "        self.api_key = api_key",
    "        self.timeout = timeout",
    "        self.headers = dict(headers or {})",
    "        self.transport = transport",
    "",
    "    def execute(self, request: OmegaClientPreparedRequest) -> OmegaClientTransportResponse:",
    "        return execute_omega_client_request(",
    "            self.base_url,",
    "            request,",
    "            api_key=self.api_key,",
    "            timeout=self.timeout,",
    "            headers=self.headers,",
    "            transport=self.transport,",
    "        )",
    "",
    "    def request(",
    "        self,",
    "        operation_id: str,",
    "        *,",
    "        path: dict[str, Any] | None = None,",
    "        query: dict[str, Any] | None = None,",
    "        header: dict[str, Any] | None = None,",
    "        cookie: dict[str, Any] | None = None,",
    "        body: Any | None = None,",
    "    ) -> OmegaClientTransportResponse:",
    "        return self.execute(build_omega_client_request(",
    "            operation_id,",
    "            path=path,",
    "            query=query,",
    "            header=header,",
    "            cookie=cookie,",
    "            body=body,",
    "        ))",
    "",
    ...plan.routes.flatMap(renderPythonClientOperationMethod),
    "",
    "def _encode_body(body: Any | None, content_type: str | None) -> bytes | None:",
    "    if body is None:",
    "        return None",
    "    if content_type and \"json\" in content_type:",
    "        return json.dumps(body).encode(\"utf-8\")",
    "    if isinstance(body, bytes):",
    "        return body",
    "    return str(body).encode(\"utf-8\")",
    "",
    "def _parse_response_body(text: str) -> Any:",
    "    if not text:",
    "        return None",
    "    try:",
    "        return json.loads(text)",
    "    except json.JSONDecodeError:",
    "        return text",
    "",
    "def _encode_query(values: dict[str, Any]) -> str:",
    "    pairs: list[tuple[str, Any]] = []",
    "    for key, value in values.items():",
    "        if value is None:",
    "            continue",
    "        if isinstance(value, (list, tuple)):",
    "            pairs.extend((str(key), item) for item in value if item is not None)",
    "        else:",
    "            pairs.append((str(key), value))",
    "    return urlencode(pairs, doseq=True)",
    "",
    "def _encode_cookie(values: dict[str, Any]) -> str:",
    "    return \"; \".join(",
    "        f\"{quote(str(key), safe='')}={quote(str(value), safe='')}\"",
    "        for key, value in values.items()",
    "        if value is not None",
    "    )",
    ""
  ];
  for (const route of plan.routes) {
    lines.push(...renderPythonOperationRequestBuilder(route), "");
  }
  return lines.join("\n");
}

function renderPythonClientConformanceTest(plan: OmegaSdkCodegenPlan): string {
  const fixturePayload = JSON.stringify(plan.clientConformanceFixtures.map(conformanceFixtureToJson), null, 2);
  const operationMethodPayload = JSON.stringify(Object.fromEntries(plan.routes.map((route) => [
    route.operationId,
    pythonClientMethodName(route.operationId)
  ])), null, 2);
  return [
    "\"\"\"Generated Omega SDK client conformance tests. Do not edit by hand.\"\"\"",
    "from __future__ import annotations",
    "",
    "import datetime",
    "import hashlib",
    "import json",
    "import os",
    "import unittest",
    "",
    "from omega_generated_sdk.generated_client import OmegaGeneratedClient, build_omega_client_request, execute_omega_client_request",
    "",
    `OMEGA_CLIENT_CONFORMANCE_FIXTURES_JSON = r'''${fixturePayload}'''`,
    "OMEGA_CLIENT_CONFORMANCE_FIXTURES = json.loads(OMEGA_CLIENT_CONFORMANCE_FIXTURES_JSON)",
    `OMEGA_CLIENT_OPERATION_METHODS_JSON = r'''${operationMethodPayload}'''`,
    "OMEGA_CLIENT_OPERATION_METHODS = json.loads(OMEGA_CLIENT_OPERATION_METHODS_JSON)",
    "",
    "class _FakeHeaders(dict):",
    "    def items(self):",
    "        return super().items()",
    "",
    "class _FakeResponse:",
    "    status = 200",
    "    headers = _FakeHeaders({\"content-type\": \"application/json\"})",
    "",
    "    def read(self) -> bytes:",
    "        return b'{\"ok\":true}'",
    "",
    "    def close(self) -> None:",
    "        return None",
    "",
    "class GeneratedClientConformanceTest(unittest.TestCase):",
    "    def test_prepared_request_fixtures(self) -> None:",
    "        for fixture in OMEGA_CLIENT_CONFORMANCE_FIXTURES:",
    "            with self.subTest(fixture=fixture[\"id\"]):",
    "                request = build_omega_client_request(fixture[\"operationId\"], **fixture.get(\"input\", {}))",
    "                expected = fixture[\"expected\"]",
    "                self.assertEqual(request.operation_id, expected[\"operationId\"])",
    "                self.assertEqual(request.method, expected[\"method\"])",
    "                self.assertEqual(request.path, expected[\"path\"])",
    "                self.assertEqual(request.headers, expected.get(\"headers\", {}))",
    "                self.assertEqual(request.auth_required, expected[\"authRequired\"])",
    "                if \"body\" in expected:",
    "                    self.assertEqual(request.body, expected[\"body\"])",
    "                if \"contentType\" in expected:",
    "                    self.assertEqual(request.content_type, expected[\"contentType\"])",
    "",
    "    def test_transport_executor_fixtures(self) -> None:",
    "        for fixture in OMEGA_CLIENT_CONFORMANCE_FIXTURES:",
    "            with self.subTest(fixture=fixture[\"id\"]):",
    "                request = build_omega_client_request(fixture[\"operationId\"], **fixture.get(\"input\", {}))",
    "                expected = fixture[\"expected\"]",
    "                seen: dict[str, object] = {}",
    "",
    "                def transport(raw_request, timeout=None):",
    "                    seen[\"url\"] = raw_request.full_url",
    "                    seen[\"method\"] = raw_request.get_method()",
    "                    seen[\"headers\"] = dict(raw_request.header_items())",
    "                    seen[\"timeout\"] = timeout",
    "                    return _FakeResponse()",
    "",
    "                response = execute_omega_client_request(",
    "                    \"https://omega.test\",",
    "                    request,",
    "                    api_key=\"fixture-key\",",
    "                    timeout=7.0,",
    "                    transport=transport,",
    "                )",
    "                self.assertEqual(seen[\"url\"], f\"https://omega.test{expected['path']}\")",
    "                self.assertEqual(seen[\"method\"], expected[\"method\"])",
    "                self.assertEqual(seen[\"timeout\"], 7.0)",
    "                headers = {str(key).lower(): value for key, value in dict(seen[\"headers\"]).items()}",
    "                if expected[\"authRequired\"]:",
    "                    self.assertIn(\"authorization\", headers)",
    "                self.assertTrue(response.ok)",
    "                self.assertEqual(response.body, {\"ok\": True})",
    "",
    "    def test_generated_client_operation_methods(self) -> None:",
    "        for fixture in OMEGA_CLIENT_CONFORMANCE_FIXTURES:",
    "            with self.subTest(fixture=fixture[\"id\"]):",
    "                expected = fixture[\"expected\"]",
    "                seen: dict[str, object] = {}",
    "",
    "                def transport(raw_request, timeout=None):",
    "                    seen[\"url\"] = raw_request.full_url",
    "                    seen[\"method\"] = raw_request.get_method()",
    "                    seen[\"headers\"] = dict(raw_request.header_items())",
    "                    seen[\"timeout\"] = timeout",
    "                    return _FakeResponse()",
    "",
    "                client = OmegaGeneratedClient(",
    "                    \"https://omega.test\",",
    "                    api_key=\"fixture-key\",",
    "                    timeout=7.0,",
    "                    transport=transport,",
    "                )",
    "                method_name = OMEGA_CLIENT_OPERATION_METHODS[fixture[\"operationId\"]]",
    "                method = getattr(client, method_name)",
    "                response = method(**fixture.get(\"input\", {}))",
    "                self.assertEqual(seen[\"url\"], f\"https://omega.test{expected['path']}\")",
    "                self.assertEqual(seen[\"method\"], expected[\"method\"])",
    "                self.assertEqual(seen[\"timeout\"], 7.0)",
    "                headers = {str(key).lower(): value for key, value in dict(seen[\"headers\"]).items()}",
    "                if expected[\"authRequired\"]:",
    "                    self.assertIn(\"authorization\", headers)",
    "                self.assertTrue(response.ok)",
    "                self.assertEqual(response.body, {\"ok\": True})",
    "",
    // The runner EMITS its own evidence: a caller-typed string can no longer
    // stand in for a conformance run. (OMEGA-QA-049)
    "def _omega_write_conformance_results(result) -> None:",
    "    \"\"\"Write an omega-sdk-conformance-results/v0 document when asked.\"\"\"",
    "    path = os.environ.get(\"OMEGA_SDK_CONFORMANCE_RESULTS\")",
    "    if not path:",
    "        return",
    "    ok = result.wasSuccessful()",
    "    # Fail closed: a failed run reports every fixture failed, so nothing it",
    "    # touched can be counted as covered.",
    "    fixtures = [",
    "        {\"id\": fixture[\"id\"], \"status\": \"passed\" if ok else \"failed\"}",
    "        for fixture in OMEGA_CLIENT_CONFORMANCE_FIXTURES",
    "    ]",
    "    document = {",
    `        \"protocol\": ${JSON.stringify(OMEGA_SDK_CONFORMANCE_RESULTS_PROTOCOL)},`,
    "        \"kind\": \"conformance\",",
    "        \"language\": \"python\",",
    "        \"status\": \"passed\" if ok else \"failed\",",
    "        \"runner\": \"python tests/test_generated_client_conformance.py\",",
    "        \"generatedAt\": datetime.datetime.now(datetime.timezone.utc).isoformat(),",
    "        \"fixtures\": fixtures,",
    "    }",
    "    manifest = os.environ.get(\"OMEGA_SDK_CONFORMANCE_MANIFEST\")",
    "    if manifest:",
    "        with open(manifest, \"rb\") as handle:",
    "            document[\"fixturesDigest\"] = hashlib.sha256(handle.read()).hexdigest()",
    "    with open(path, \"w\", encoding=\"utf-8\") as handle:",
    "        json.dump(document, handle, indent=2)",
    "",
    "if __name__ == \"__main__\":",
    "    _suite = unittest.defaultTestLoader.loadTestsFromTestCase(GeneratedClientConformanceTest)",
    "    _result = unittest.TextTestRunner(verbosity=2).run(_suite)",
    "    _omega_write_conformance_results(_result)",
    "    raise SystemExit(0 if _result.wasSuccessful() else 1)",
    ""
  ].join("\n");
}

function renderTypescriptClientRoutes(plan: OmegaSdkCodegenPlan): string {
  const lines = [
    "/* Generated Omega client route descriptors. Do not edit by hand. */",
    "export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };",
    "export type JsonObject = { readonly [key: string]: JsonValue };",
    "export interface OmegaClientRequestInput {",
    "  readonly path?: { readonly [key: string]: unknown };",
    "  readonly query?: { readonly [key: string]: unknown };",
    "  readonly header?: { readonly [key: string]: unknown };",
    "  readonly cookie?: { readonly [key: string]: unknown };",
    "  readonly body?: JsonValue;",
    "}",
    "export interface OmegaClientPreparedRequest {",
    "  readonly operationId: string;",
    "  readonly method: string;",
    "  readonly path: string;",
    "  readonly headers: { readonly [key: string]: string };",
    "  readonly authRequired: boolean;",
    "  readonly body?: JsonValue;",
    "  readonly contentType?: string;",
    "}",
    "export interface OmegaClientTransportOptions {",
    "  readonly baseUrl: string;",
    "  readonly apiKey?: string;",
    "  readonly headers?: { readonly [key: string]: string };",
    "  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;",
    "}",
    "export interface OmegaClientTransportResponse {",
    "  readonly status: number;",
    "  readonly ok: boolean;",
    "  readonly headers: { readonly [key: string]: string };",
    "  readonly text: string;",
    "  readonly body: JsonValue | string;",
    "}",
    "",
    `export const OMEGA_CLIENT_ROUTES = ${JSON.stringify(plan.routes.map(routeToJson), null, 2)} as const;`,
    "export type OmegaClientRoute = typeof OMEGA_CLIENT_ROUTES[number];",
    "export type OmegaClientOperationId = OmegaClientRoute[\"operationId\"];",
    "",
    "export function resolveOmegaClientRoute(operationId: string): OmegaClientRoute {",
    "  const route = OMEGA_CLIENT_ROUTES.find((item) => item.operationId === operationId);",
    "  if (!route) {",
    "    throw new Error(`Unknown Omega client operation: ${operationId}`);",
    "  }",
    "  return route;",
    "}",
    "",
    "export function buildOmegaClientRequest(operationId: string, input: OmegaClientRequestInput = {}): OmegaClientPreparedRequest {",
    "  const route = resolveOmegaClientRoute(operationId);",
    "  let resolvedPath: string = route.path;",
    "  const pathValues = input.path ?? {};",
    "  for (const parameter of route.parameters) {",
    "    if (parameter.location !== \"path\") {",
    "      continue;",
    "    }",
    "    const value = pathValues[parameter.name];",
    "    if (value === undefined || value === null) {",
    "      throw new Error(`Missing path parameter: ${parameter.name}`);",
    "    }",
    "    const segment = String(value);",
    "    if (segment === \"\" || segment === \".\" || segment === \"..\") {",
    "      throw new Error(`Path parameter ${parameter.name} must not be empty, \\\".\\\" or \\\"..\\\".`);",
    "    }",
    "    resolvedPath = resolvedPath.replace(new RegExp(`\\\\{${escapeRegExp(parameter.name)}\\\\}`, \"g\"), encodeURIComponent(segment));",
    "  }",
    "  const query = encodeQuery(input.query ?? {});",
    "  if (query) {",
    "    resolvedPath = `${resolvedPath}${resolvedPath.includes(\"?\") ? \"&\" : \"?\"}${query}`;",
    "  }",
    "  const headers = stringifyRecord(input.header ?? {});",
    "  const cookie = encodeCookie(input.cookie ?? {});",
    "  if (cookie) {",
    "    headers.cookie = cookie;",
    "  }",
    "  const requestBody = (\"requestBody\" in route ? route.requestBody : undefined) as { readonly contentType?: string } | undefined;",
    "  if (input.body !== undefined && requestBody?.contentType) {",
    "    headers[\"content-type\"] = requestBody.contentType;",
    "  }",
    "  return {",
    "    operationId: route.operationId,",
    "    method: route.method,",
    "    path: resolvedPath,",
    "    headers,",
    "    authRequired: route.authRequired,",
    "    ...(input.body !== undefined ? { body: input.body } : {}),",
    "    ...(requestBody?.contentType ? { contentType: requestBody.contentType } : {})",
    "  };",
    "}",
    "",
    "export async function executeOmegaClientRequest(",
    "  request: OmegaClientPreparedRequest,",
    "  options: OmegaClientTransportOptions",
    "): Promise<OmegaClientTransportResponse> {",
    "  const fetchImpl = options.fetch ?? fetch;",
    "  const url = `${options.baseUrl.replace(/\\/+$/, \"\")}/${request.path.replace(/^\\/+/, \"\")}`;",
    "  const headers = { ...request.headers, ...(options.headers ?? {}) };",
    "  if (request.authRequired && options.apiKey && !hasHeader(headers, \"authorization\") && !hasHeader(headers, \"x-omega-api-key\")) {",
    "    headers.authorization = `Bearer ${options.apiKey}`;",
    "  }",
    "  const init: RequestInit = {",
    "    method: request.method,",
    "    headers,",
    "    ...(request.body !== undefined ? { body: encodeBody(request.body, request.contentType) } : {})",
    "  };",
    "  const response = await fetchImpl(url, init);",
    "  const text = await response.text();",
    "  const responseHeaders: { [key: string]: string } = {};",
    "  response.headers.forEach((value, key) => {",
    "    responseHeaders[key] = value;",
    "  });",
    "  return {",
    "    status: response.status,",
    "    ok: response.ok,",
    "    headers: responseHeaders,",
    "    text,",
    "    body: parseResponseText(text)",
    "  };",
    "}",
    "",
    "export class OmegaGeneratedClient {",
    "  private readonly options: OmegaClientTransportOptions;",
    "",
    "  constructor(options: OmegaClientTransportOptions) {",
    "    this.options = options;",
    "  }",
    "",
    "  async execute(request: OmegaClientPreparedRequest): Promise<OmegaClientTransportResponse> {",
    "    return executeOmegaClientRequest(request, this.options);",
    "  }",
    "",
    "  async request(operationId: string, input: OmegaClientRequestInput = {}): Promise<OmegaClientTransportResponse> {",
    "    return this.execute(buildOmegaClientRequest(operationId, input));",
    "  }",
    "",
    ...plan.routes.flatMap(renderTypescriptClientOperationMethod),
    "}",
    "",
    "function encodeBody(body: JsonValue, contentType: string | undefined): BodyInit {",
    "  return contentType?.includes(\"json\") ? JSON.stringify(body) : String(body);",
    "}",
    "",
    "function parseResponseText(text: string): JsonValue | string {",
    "  if (!text) {",
    "    return null;",
    "  }",
    "  try {",
    "    return JSON.parse(text) as JsonValue;",
    "  } catch {",
    "    return text;",
    "  }",
    "}",
    "",
    "function hasHeader(headers: { readonly [key: string]: string }, name: string): boolean {",
    "  const normalized = name.toLowerCase();",
    "  return Object.keys(headers).some((key) => key.toLowerCase() === normalized);",
    "}",
    "",
    "function encodeQuery(values: { readonly [key: string]: unknown }): string {",
    "  const params = new URLSearchParams();",
    "  for (const [key, value] of Object.entries(values)) {",
    "    appendQueryValue(params, key, value);",
    "  }",
    "  return params.toString();",
    "}",
    "",
    "function appendQueryValue(params: URLSearchParams, key: string, value: unknown): void {",
    "  if (value === undefined || value === null) {",
    "    return;",
    "  }",
    "  if (Array.isArray(value)) {",
    "    for (const item of value) {",
    "      appendQueryValue(params, key, item);",
    "    }",
    "    return;",
    "  }",
    "  params.append(key, typeof value === \"object\" ? JSON.stringify(value) : String(value));",
    "}",
    "",
    "function stringifyRecord(values: { readonly [key: string]: unknown }): { [key: string]: string } {",
    "  const result: { [key: string]: string } = {};",
    "  for (const [key, value] of Object.entries(values)) {",
    "    if (value !== undefined && value !== null) {",
    "      result[key] = String(value);",
    "    }",
    "  }",
    "  return result;",
    "}",
    "",
    "function encodeCookie(values: { readonly [key: string]: unknown }): string {",
    "  return Object.entries(values)",
    "    .filter(([, value]) => value !== undefined && value !== null)",
    "    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)",
    "    .join(\"; \");",
    "}",
    "",
    "function escapeRegExp(value: string): string {",
    "  return value.replace(/[.*+?^${}()|[\\]\\\\]/g, \"\\\\$&\");",
    "}",
    ""
  ];
  for (const route of plan.routes) {
    lines.push(...renderTypescriptOperationRequestBuilder(route), "");
  }
  return lines.join("\n");
}

function renderTypescriptClientConformanceRunner(plan: OmegaSdkCodegenPlan): string {
  const fixturePayload = JSON.stringify(plan.clientConformanceFixtures.map(conformanceFixtureToJson), null, 2);
  const operationMethodPayload = JSON.stringify(Object.fromEntries(plan.routes.map((route) => [
    route.operationId,
    typescriptClientMethodName(route.operationId)
  ])), null, 2);
  return [
    "/* Generated Omega SDK client conformance runner. Do not edit by hand. */",
    "import { OmegaGeneratedClient, buildOmegaClientRequest, executeOmegaClientRequest, type JsonValue, type OmegaClientRequestInput, type OmegaClientTransportResponse } from \"./omega-sdk-client-routes.js\";",
    "",
    `export const OMEGA_CLIENT_CONFORMANCE_FIXTURES = ${fixturePayload} as const;`,
    `const OMEGA_CLIENT_OPERATION_METHODS: { readonly [operationId: string]: string } = ${operationMethodPayload} as const;`,
    "",
    "export interface OmegaSdkConformanceResult {",
    "  readonly fixtureId: string;",
    "  readonly operationId: string;",
    "  readonly ok: boolean;",
    "}",
    "",
    "export async function runOmegaSdkClientConformanceTests(): Promise<readonly OmegaSdkConformanceResult[]> {",
    "  const results: OmegaSdkConformanceResult[] = [];",
    "  for (const fixture of OMEGA_CLIENT_CONFORMANCE_FIXTURES) {",
    "    const prepared = buildOmegaClientRequest(fixture.operationId, fixture.input);",
    "    assertEqual(prepared.operationId, fixture.expected.operationId, `${fixture.id}: operationId`);",
    "    assertEqual(prepared.method, fixture.expected.method, `${fixture.id}: method`);",
    "    assertEqual(prepared.path, fixture.expected.path, `${fixture.id}: path`);",
    "    assertDeepEqual(prepared.headers, fixture.expected.headers, `${fixture.id}: headers`);",
    "    assertEqual(prepared.authRequired, fixture.expected.authRequired, `${fixture.id}: authRequired`);",
    "    if (\"body\" in fixture.expected) {",
    "      assertDeepEqual(prepared.body, fixture.expected.body, `${fixture.id}: body`);",
    "    }",
    "    if (\"contentType\" in fixture.expected) {",
    "      assertEqual(prepared.contentType, fixture.expected.contentType, `${fixture.id}: contentType`);",
    "    }",
    "    let capturedUrl = \"\";",
    "    let capturedInit: RequestInit | undefined;",
    "    const response = await executeOmegaClientRequest(prepared, {",
    "      baseUrl: \"https://omega.test\",",
    "      apiKey: \"fixture-key\",",
    "      fetch: async (url, init) => {",
    "        capturedUrl = url;",
    "        capturedInit = init;",
    "        return new Response(JSON.stringify({ ok: true }), {",
    "          status: 200,",
    "          headers: { \"content-type\": \"application/json\" }",
    "        });",
    "      }",
    "    });",
    "    assertEqual(capturedUrl, `https://omega.test${fixture.expected.path}`, `${fixture.id}: transport url`);",
    "    assertEqual(capturedInit?.method, fixture.expected.method, `${fixture.id}: transport method`);",
    "    if (fixture.expected.authRequired) {",
    "      assertHeadersContain(capturedInit?.headers, \"authorization\", `${fixture.id}: transport authorization`);",
    "    }",
    "    assertEqual(response.ok, true, `${fixture.id}: transport ok`);",
    "    assertDeepEqual(response.body, { ok: true }, `${fixture.id}: transport body`);",
    "    capturedUrl = \"\";",
    "    capturedInit = undefined;",
    "    const client = new OmegaGeneratedClient({",
    "      baseUrl: \"https://omega.test\",",
    "      apiKey: \"fixture-key\",",
    "      fetch: async (url, init) => {",
    "        capturedUrl = url;",
    "        capturedInit = init;",
    "        return new Response(JSON.stringify({ ok: true }), {",
    "          status: 200,",
    "          headers: { \"content-type\": \"application/json\" }",
    "        });",
    "      }",
    "    });",
    "    const methodName = OMEGA_CLIENT_OPERATION_METHODS[fixture.operationId];",
    "    if (!methodName) {",
    "      throw new Error(`${fixture.id}: missing generated client method`);",
    "    }",
    "    const method = (client as unknown as Record<string, (input: OmegaClientRequestInput) => Promise<OmegaClientTransportResponse>>)[methodName];",
    "    if (typeof method !== \"function\") {",
    "      throw new Error(`${fixture.id}: generated client method is not callable`);",
    "    }",
    "    const clientResponse = await method.call(client, fixture.input as OmegaClientRequestInput);",
    "    assertEqual(capturedUrl, `https://omega.test${fixture.expected.path}`, `${fixture.id}: client url`);",
    "    const clientCapturedInit = capturedInit as RequestInit | undefined;",
    "    assertEqual(clientCapturedInit?.method, fixture.expected.method, `${fixture.id}: client method`);",
    "    if (fixture.expected.authRequired) {",
    "      assertHeadersContain(clientCapturedInit?.headers, \"authorization\", `${fixture.id}: client authorization`);",
    "    }",
    "    assertEqual(clientResponse.ok, true, `${fixture.id}: client ok`);",
    "    assertDeepEqual(clientResponse.body, { ok: true }, `${fixture.id}: client body`);",
    "    results.push({ fixtureId: fixture.id, operationId: fixture.operationId, ok: true });",
    "  }",
    "  return results;",
    "}",
    "",
    "function assertEqual(actual: unknown, expected: unknown, label: string): void {",
    "  if (actual !== expected) {",
    "    throw new Error(`${label}: expected ${String(expected)}, received ${String(actual)}`);",
    "  }",
    "}",
    "",
    "function assertDeepEqual(actual: unknown, expected: unknown, label: string): void {",
    "  const actualJson = JSON.stringify(stableJson(actual as JsonValue));",
    "  const expectedJson = JSON.stringify(stableJson(expected as JsonValue));",
    "  if (actualJson !== expectedJson) {",
    "    throw new Error(`${label}: expected ${expectedJson}, received ${actualJson}`);",
    "  }",
    "}",
    "",
    "function stableJson(value: unknown): unknown {",
    "  if (Array.isArray(value)) {",
    "    return value.map(stableJson);",
    "  }",
    "  if (value && typeof value === \"object\") {",
    "    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stableJson(item)]));",
    "  }",
    "  return value;",
    "}",
    "",
    "function assertHeadersContain(headers: HeadersInit | undefined, name: string, label: string): void {",
    "  const normalized = name.toLowerCase();",
    "  const entries = headerEntries(headers);",
    "  if (!entries.some(([key]) => key.toLowerCase() === normalized)) {",
    "    throw new Error(`${label}: missing ${name}`);",
    "  }",
    "}",
    "",
    "function headerEntries(headers: HeadersInit | undefined): [string, string][] {",
    "  if (!headers) {",
    "    return [];",
    "  }",
    "  if (headers instanceof Headers) {",
    "    const result: [string, string][] = [];",
    "    headers.forEach((value, key) => {",
    "      result.push([key, value]);",
    "    });",
    "    return result;",
    "  }",
    "  if (Array.isArray(headers)) {",
    "    return headers.map(([key, value]) => [key, value]);",
    "  }",
    "  return Object.entries(headers);",
    "}",
    "",
    // The runner EMITS its own evidence, so the release gate reads what ran
    // rather than what a caller typed. (OMEGA-QA-049)
    "/** Run the fixtures and emit an omega-sdk-conformance-results/v0 document. */",
    "export async function emitOmegaSdkConformanceResults(): Promise<{ readonly status: \"passed\" | \"failed\"; readonly path?: string }> {",
    "  const { writeFile, readFile } = await import(\"node:fs/promises\");",
    "  const { createHash } = await import(\"node:crypto\");",
    "  let ok = true;",
    "  let executed: readonly OmegaSdkConformanceResult[] = [];",
    "  try {",
    "    executed = await runOmegaSdkClientConformanceTests();",
    "  } catch {",
    "    ok = false;",
    "  }",
    "  const executedIds = new Set(executed.filter((item) => item.ok).map((item) => item.fixtureId));",
    "  const fixtures = OMEGA_CLIENT_CONFORMANCE_FIXTURES.map((fixture) => ({",
    "    id: fixture.id,",
    "    status: ok && executedIds.has(fixture.id) ? \"passed\" : \"failed\"",
    "  }));",
    "  const status = ok && fixtures.every((fixture) => fixture.status === \"passed\") ? \"passed\" : \"failed\";",
    "  const manifestPath = process.env.OMEGA_SDK_CONFORMANCE_MANIFEST;",
    "  const document = {",
    `    protocol: ${JSON.stringify(OMEGA_SDK_CONFORMANCE_RESULTS_PROTOCOL)},`,
    "    kind: \"conformance\",",
    "    language: \"typescript\",",
    "    status,",
    "    runner: \"npm run test:conformance\",",
    "    generatedAt: new Date().toISOString(),",
    "    ...(manifestPath ? { fixturesDigest: createHash(\"sha256\").update(await readFile(manifestPath)).digest(\"hex\") } : {}),",
    "    fixtures",
    "  };",
    "  const outputPath = process.env.OMEGA_SDK_CONFORMANCE_RESULTS;",
    "  if (outputPath) {",
    "    await writeFile(outputPath, `${JSON.stringify(document, null, 2)}\\n`, \"utf8\");",
    "  } else {",
    "    console.log(JSON.stringify(document, null, 2));",
    "  }",
    "  return outputPath ? { status, path: outputPath } : { status };",
    "}",
    ""
  ].join("\n");
}

function renderTypescriptQuickstart(plan: OmegaSdkCodegenPlan): string {
  const fixture = plan.clientConformanceFixtures[0] ? conformanceFixtureToJson(plan.clientConformanceFixtures[0]) : null;
  return [
    "/* Generated Omega SDK quickstart. */",
    "import { buildOmegaClientRequest } from \"../dist/omega-sdk-client-routes.js\";",
    "",
    `const fixture = ${JSON.stringify(fixture, null, 2)};`,
    "",
    "if (!fixture) {",
    "  console.log(\"Omega generated SDK quickstart: no client routes\");",
    "} else {",
    "  const request = buildOmegaClientRequest(fixture.operationId, fixture.input);",
    "  if (request.method !== fixture.expected.method || request.path !== fixture.expected.path) {",
    "    throw new Error(`Unexpected generated request: ${request.method} ${request.path}`);",
    "  }",
    "  console.log(`${request.method} ${request.path}`);",
    "}",
    ""
  ].join("\n");
}

function renderGoMod(plan: OmegaSdkCodegenPlan): string {
  return [
    "module omega.generated/sdk",
    "",
    "go 1.22",
    "",
    `// Generated by omega-sdk-codegen for schema ${plan.schemaVersion}.`,
    ""
  ].join("\n");
}

function renderGoQuickstart(plan: OmegaSdkCodegenPlan): string {
  const fixture = plan.clientConformanceFixtures[0] ? conformanceFixtureToJson(plan.clientConformanceFixtures[0]) : null;
  return [
    "// Generated Omega SDK quickstart.",
    "package main",
    "",
    "import (",
    "\t\"encoding/json\"",
    "\t\"fmt\"",
    "\t\"log\"",
    "",
    "\t\"omega.generated/sdk/omega\"",
    ")",
    "",
    "type quickstartFixture struct {",
    "\tOperationID string `json:\"operationId\"`",
    "\tInput omega.OmegaClientRequestInput `json:\"input\"`",
    "\tExpected struct {",
    "\t\tMethod string `json:\"method\"`",
    "\t\tPath string `json:\"path\"`",
    "\t} `json:\"expected\"`",
    "}",
    "",
    `const fixtureJSON = ${JSON.stringify(JSON.stringify(fixture, null, 2))}`,
    "",
    "func main() {",
    "\tvar fixture quickstartFixture",
    "\tif err := json.Unmarshal([]byte(fixtureJSON), &fixture); err != nil {",
    "\t\tlog.Fatal(err)",
    "\t}",
    "\tif fixture.OperationID == \"\" {",
    "\t\tfmt.Println(\"Omega generated SDK quickstart: no client routes\")",
    "\t\treturn",
    "\t}",
    "\trequest, err := omega.BuildOmegaClientRequest(fixture.OperationID, fixture.Input)",
    "\tif err != nil {",
    "\t\tlog.Fatal(err)",
    "\t}",
    "\tif request.Method != fixture.Expected.Method || request.Path != fixture.Expected.Path {",
    "\t\tlog.Fatalf(\"unexpected generated request: %s %s\", request.Method, request.Path)",
    "\t}",
    "\tfmt.Printf(\"%s %s\\n\", request.Method, request.Path)",
    "}",
    ""
  ].join("\n");
}

function renderGoModels(plan: OmegaSdkCodegenPlan): string {
  const lines: string[] = [
    "// Generated by Omega SDK codegen. Do not edit by hand.",
    "package omega",
    "",
    "import \"encoding/json\"",
    "",
    "type JsonValue = any",
    "type JsonObject = map[string]any",
    ""
  ];

  for (const enumDescriptor of plan.enums) {
    lines.push(`type ${enumDescriptor.name} string`);
    lines.push("const (");
    const seen = new Set<string>();
    for (const value of enumDescriptor.values) {
      let constantName = goExportedIdentifier(`${enumDescriptor.name}_${value}`);
      if (seen.has(constantName)) {
        constantName = `${constantName}${seen.size + 1}`;
      }
      seen.add(constantName);
      lines.push(`\t${constantName} ${enumDescriptor.name} = ${JSON.stringify(value)}`);
    }
    lines.push(")");
    lines.push("");
  }

  for (const model of plan.models) {
    lines.push(`type ${model.name} struct {`);
    if (model.fields.length === 0) {
      lines.push("}");
      lines.push("");
      continue;
    }
    for (const field of model.fields) {
      const tag = field.required ? `json:"${field.name}"` : `json:"${field.name},omitempty"`;
      lines.push(`\t${field.goName} ${field.goType} \`${tag}\``);
    }
    lines.push("}");
    lines.push("");
    lines.push(`func ${model.name}FromMap(value map[string]any) (${model.name}, error) {`);
    lines.push(`\tvar out ${model.name}`);
    lines.push("\tdata, err := json.Marshal(value)");
    lines.push("\tif err != nil {");
    lines.push(`\t\treturn ${model.name}{}, err`);
    lines.push("\t}");
    lines.push("\tif err := json.Unmarshal(data, &out); err != nil {");
    lines.push(`\t\treturn ${model.name}{}, err`);
    lines.push("\t}");
    lines.push("\treturn out, nil");
    lines.push("}");
    lines.push("");
    lines.push(`func (value ${model.name}) ToMap() (map[string]any, error) {`);
    lines.push("\tdata, err := json.Marshal(value)");
    lines.push("\tif err != nil {");
    lines.push("\t\treturn nil, err");
    lines.push("\t}");
    lines.push("\tout := map[string]any{}");
    lines.push("\tif err := json.Unmarshal(data, &out); err != nil {");
    lines.push("\t\treturn nil, err");
    lines.push("\t}");
    lines.push("\treturn out, nil");
    lines.push("}");
    lines.push("");
  }

  return lines.join("\n");
}

function renderGoClientRoutes(plan: OmegaSdkCodegenPlan): string {
  const routePayload = JSON.stringify(plan.routes.map(routeToJson), null, 2);
  const lines: string[] = [
    "// Generated Omega client route descriptors. Do not edit by hand.",
    "package omega",
    "",
    "import (",
    "\t\"bytes\"",
    "\t\"encoding/json\"",
    "\t\"errors\"",
    "\t\"fmt\"",
    "\t\"io\"",
    "\t\"net/http\"",
    "\t\"net/url\"",
    "\t\"strings\"",
    ")",
    "",
    "type OmegaClientRouteParameter struct {",
    "\tName string `json:\"name\"`",
    "\tLocation string `json:\"location\"`",
    "\tRequired bool `json:\"required\"`",
    "\tPythonType string `json:\"pythonType,omitempty\"`",
    "\tTypescriptType string `json:\"typescriptType,omitempty\"`",
    "\tGoType string `json:\"goType,omitempty\"`",
    "\tEnumValues []string `json:\"enumValues,omitempty\"`",
    "}",
    "",
    "type OmegaClientRouteRequestBody struct {",
    "\tRequired bool `json:\"required\"`",
    "\tContentType string `json:\"contentType\"`",
    "\tPythonType string `json:\"pythonType,omitempty\"`",
    "\tTypescriptType string `json:\"typescriptType,omitempty\"`",
    "\tGoType string `json:\"goType,omitempty\"`",
    "}",
    "",
    "type OmegaClientRoute struct {",
    "\tOperationID string `json:\"operationId\"`",
    "\tMethod string `json:\"method\"`",
    "\tPath string `json:\"path\"`",
    "\tSummary string `json:\"summary,omitempty\"`",
    "\tTags []string `json:\"tags,omitempty\"`",
    "\tAuthRequired bool `json:\"authRequired\"`",
    "\tParameters []OmegaClientRouteParameter `json:\"parameters,omitempty\"`",
    "\tRequestBody *OmegaClientRouteRequestBody `json:\"requestBody,omitempty\"`",
    "}",
    "",
    "type OmegaClientRequestInput struct {",
    "\tPath map[string]any `json:\"path,omitempty\"`",
    "\tQuery map[string]any `json:\"query,omitempty\"`",
    "\tHeader map[string]any `json:\"header,omitempty\"`",
    "\tCookie map[string]any `json:\"cookie,omitempty\"`",
    "\tBody any `json:\"body,omitempty\"`",
    "}",
    "",
    "type OmegaClientPreparedRequest struct {",
    "\tOperationID string",
    "\tMethod string",
    "\tPath string",
    "\tHeaders map[string]string",
    "\tAuthRequired bool",
    "\tBody any",
    "\tContentType string",
    "}",
    "",
    "type OmegaClientTransportResponse struct {",
    "\tStatus int",
    "\tOK bool",
    "\tHeaders map[string]string",
    "\tText string",
    "\tBody any",
    "}",
    "",
    "type OmegaHTTPDoer interface {",
    "\tDo(req *http.Request) (*http.Response, error)",
    "}",
    "",
    "type OmegaClientTransportOptions struct {",
    "\tAPIKey string",
    "\tHeaders map[string]string",
    "\tClient OmegaHTTPDoer",
    "}",
    "",
    "type OmegaGeneratedClient struct {",
    "\tBaseURL string",
    "\tOptions OmegaClientTransportOptions",
    "}",
    "",
    `const omegaClientRoutesJSON = ${JSON.stringify(routePayload)}`,
    "",
    "var OmegaClientRoutes []OmegaClientRoute",
    "var omegaClientRouteByID map[string]OmegaClientRoute",
    "",
    "func init() {",
    "\tif err := json.Unmarshal([]byte(omegaClientRoutesJSON), &OmegaClientRoutes); err != nil {",
    "\t\tpanic(err)",
    "\t}",
    "\tomegaClientRouteByID = map[string]OmegaClientRoute{}",
    "\tfor _, route := range OmegaClientRoutes {",
    "\t\tomegaClientRouteByID[route.OperationID] = route",
    "\t}",
    "}",
    "",
    "func ResolveOmegaClientRoute(operationID string) (OmegaClientRoute, error) {",
    "\troute, ok := omegaClientRouteByID[operationID]",
    "\tif !ok {",
    "\t\treturn OmegaClientRoute{}, fmt.Errorf(\"unknown Omega client operation: %s\", operationID)",
    "\t}",
    "\treturn route, nil",
    "}",
    "",
    "func BuildOmegaClientRequest(operationID string, input OmegaClientRequestInput) (OmegaClientPreparedRequest, error) {",
    "\troute, err := ResolveOmegaClientRoute(operationID)",
    "\tif err != nil {",
    "\t\treturn OmegaClientPreparedRequest{}, err",
    "\t}",
    "\tpathValues := input.Path",
    "\tif pathValues == nil {",
    "\t\tpathValues = map[string]any{}",
    "\t}",
    "\tresolvedPath := route.Path",
    "\tfor _, parameter := range route.Parameters {",
    "\t\tif parameter.Location != \"path\" {",
    "\t\t\tcontinue",
    "\t\t}",
    "\t\tvalue, ok := pathValues[parameter.Name]",
    "\t\tif !ok || value == nil {",
    "\t\t\treturn OmegaClientPreparedRequest{}, fmt.Errorf(\"missing path parameter: %s\", parameter.Name)",
    "\t\t}",
    "\t\tsegment := fmt.Sprint(value)",
    "\t\tif segment == \"\" || segment == \".\" || segment == \"..\" {",
    "\t\t\treturn OmegaClientPreparedRequest{}, fmt.Errorf(\"path parameter %s must not be empty, \\\".\\\" or \\\"..\\\"\", parameter.Name)",
    "\t\t}",
    "\t\tresolvedPath = strings.ReplaceAll(resolvedPath, \"{\"+parameter.Name+\"}\", url.PathEscape(segment))",
    "\t}",
    "\tquery := encodeOmegaQuery(input.Query)",
    "\tif query != \"\" {",
    "\t\tseparator := \"?\"",
    "\t\tif strings.Contains(resolvedPath, \"?\") {",
    "\t\t\tseparator = \"&\"",
    "\t\t}",
    "\t\tresolvedPath = resolvedPath + separator + query",
    "\t}",
    "\theaders := stringifyOmegaRecord(input.Header)",
    "\tif cookie := encodeOmegaCookie(input.Cookie); cookie != \"\" {",
    "\t\theaders[\"cookie\"] = cookie",
    "\t}",
    "\tcontentType := \"\"",
    "\tif input.Body != nil && route.RequestBody != nil && route.RequestBody.ContentType != \"\" {",
    "\t\tcontentType = route.RequestBody.ContentType",
    "\t\theaders[\"content-type\"] = contentType",
    "\t}",
    "\treturn OmegaClientPreparedRequest{",
    "\t\tOperationID: route.OperationID,",
    "\t\tMethod: route.Method,",
    "\t\tPath: resolvedPath,",
    "\t\tHeaders: headers,",
    "\t\tAuthRequired: route.AuthRequired,",
    "\t\tBody: input.Body,",
    "\t\tContentType: contentType,",
    "\t}, nil",
    "}",
    "",
    "func ExecuteOmegaClientRequest(baseURL string, request OmegaClientPreparedRequest, options OmegaClientTransportOptions) (OmegaClientTransportResponse, error) {",
    "\treader, err := encodeOmegaBody(request.Body, request.ContentType)",
    "\tif err != nil {",
    "\t\treturn OmegaClientTransportResponse{}, err",
    "\t}",
    "\trawRequest, err := http.NewRequest(request.Method, strings.TrimRight(baseURL, \"/\")+\"/\"+strings.TrimLeft(request.Path, \"/\"), reader)",
    "\tif err != nil {",
    "\t\treturn OmegaClientTransportResponse{}, err",
    "\t}",
    "\tfor key, value := range request.Headers {",
    "\t\trawRequest.Header.Set(key, value)",
    "\t}",
    "\tfor key, value := range options.Headers {",
    "\t\trawRequest.Header.Set(key, value)",
    "\t}",
    "\tif request.AuthRequired && options.APIKey != \"\" && !hasOmegaHeader(rawRequest.Header, \"authorization\") && !hasOmegaHeader(rawRequest.Header, \"x-omega-api-key\") {",
    "\t\trawRequest.Header.Set(\"authorization\", \"Bearer \"+options.APIKey)",
    "\t}",
    "\tclient := options.Client",
    "\tif client == nil {",
    "\t\tclient = http.DefaultClient",
    "\t}",
    "\tresponse, err := client.Do(rawRequest)",
    "\tif err != nil {",
    "\t\treturn OmegaClientTransportResponse{}, err",
    "\t}",
    "\tdefer response.Body.Close()",
    "\tdata, err := io.ReadAll(response.Body)",
    "\tif err != nil {",
    "\t\treturn OmegaClientTransportResponse{}, err",
    "\t}",
    "\ttext := string(data)",
    "\treturn OmegaClientTransportResponse{",
    "\t\tStatus: response.StatusCode,",
    "\t\tOK: response.StatusCode >= 200 && response.StatusCode < 300,",
    "\t\tHeaders: headersToOmegaMap(response.Header),",
    "\t\tText: text,",
    "\t\tBody: parseOmegaResponseText(text),",
    "\t}, nil",
    "}",
    "",
    "func (client OmegaGeneratedClient) Execute(request OmegaClientPreparedRequest) (OmegaClientTransportResponse, error) {",
    "\treturn ExecuteOmegaClientRequest(client.BaseURL, request, client.Options)",
    "}",
    "",
    "func (client OmegaGeneratedClient) Request(operationID string, input OmegaClientRequestInput) (OmegaClientTransportResponse, error) {",
    "\trequest, err := BuildOmegaClientRequest(operationID, input)",
    "\tif err != nil {",
    "\t\treturn OmegaClientTransportResponse{}, err",
    "\t}",
    "\treturn client.Execute(request)",
    "}",
    "",
    ...plan.routes.flatMap(renderGoClientOperationMethod),
    "func encodeOmegaBody(body any, contentType string) (io.Reader, error) {",
    "\tif body == nil {",
    "\t\treturn nil, nil",
    "\t}",
    "\tif strings.Contains(contentType, \"json\") {",
    "\t\tdata, err := json.Marshal(body)",
    "\t\tif err != nil {",
    "\t\t\treturn nil, err",
    "\t\t}",
    "\t\treturn bytes.NewReader(data), nil",
    "\t}",
    "\tswitch value := body.(type) {",
    "\tcase []byte:",
    "\t\treturn bytes.NewReader(value), nil",
    "\tcase string:",
    "\t\treturn strings.NewReader(value), nil",
    "\tdefault:",
    "\t\treturn strings.NewReader(fmt.Sprint(value)), nil",
    "\t}",
    "}",
    "",
    "func parseOmegaResponseText(text string) any {",
    "\tif text == \"\" {",
    "\t\treturn nil",
    "\t}",
    "\tvar value any",
    "\tif err := json.Unmarshal([]byte(text), &value); err != nil {",
    "\t\treturn text",
    "\t}",
    "\treturn value",
    "}",
    "",
    "func encodeOmegaQuery(values map[string]any) string {",
    "\tparams := url.Values{}",
    "\tfor key, value := range values {",
    "\t\tappendOmegaQueryValue(params, key, value)",
    "\t}",
    "\treturn params.Encode()",
    "}",
    "",
    "func appendOmegaQueryValue(params url.Values, key string, value any) {",
    "\tif value == nil {",
    "\t\treturn",
    "\t}",
    "\tswitch items := value.(type) {",
    "\tcase []any:",
    "\t\tfor _, item := range items {",
    "\t\t\tappendOmegaQueryValue(params, key, item)",
    "\t\t}",
    "\tcase []string:",
    "\t\tfor _, item := range items {",
    "\t\t\tappendOmegaQueryValue(params, key, item)",
    "\t\t}",
    "\tdefault:",
    "\t\tparams.Add(key, omegaScalarString(value))",
    "\t}",
    "}",
    "",
    "func stringifyOmegaRecord(values map[string]any) map[string]string {",
    "\tresult := map[string]string{}",
    "\tfor key, value := range values {",
    "\t\tif value != nil {",
    "\t\t\tresult[key] = omegaScalarString(value)",
    "\t\t}",
    "\t}",
    "\treturn result",
    "}",
    "",
    "func encodeOmegaCookie(values map[string]any) string {",
    "\tparts := []string{}",
    "\tfor key, value := range values {",
    "\t\tif value != nil {",
    "\t\t\tparts = append(parts, escapeOmegaComponent(key)+\"=\"+escapeOmegaComponent(omegaScalarString(value)))",
    "\t\t}",
    "\t}",
    "\treturn strings.Join(parts, \"; \")",
    "}",
    "",
    "func omegaScalarString(value any) string {",
    "\tswitch item := value.(type) {",
    "\tcase string:",
    "\t\treturn item",
    "\tcase bool:",
    "\t\tif item {",
    "\t\t\treturn \"true\"",
    "\t\t}",
    "\t\treturn \"false\"",
    "\tdefault:",
    "\t\tif item == nil {",
    "\t\t\treturn \"\"",
    "\t\t}",
    "\t\tif data, err := json.Marshal(item); err == nil && (strings.HasPrefix(string(data), \"{\") || strings.HasPrefix(string(data), \"[\")) {",
    "\t\t\treturn string(data)",
    "\t\t}",
    "\t\treturn fmt.Sprint(item)",
    "\t}",
    "}",
    "",
    "func escapeOmegaComponent(value string) string {",
    "\treturn strings.ReplaceAll(url.QueryEscape(value), \"+\", \"%20\")",
    "}",
    "",
    "func hasOmegaHeader(headers http.Header, name string) bool {",
    "\t_, ok := headers[http.CanonicalHeaderKey(name)]",
    "\tif ok {",
    "\t\treturn true",
    "\t}",
    "\tfor key := range headers {",
    "\t\tif strings.EqualFold(key, name) {",
    "\t\t\treturn true",
    "\t\t}",
    "\t}",
    "\treturn false",
    "}",
    "",
    "func headersToOmegaMap(headers http.Header) map[string]string {",
    "\tresult := map[string]string{}",
    "\tfor key, values := range headers {",
    "\t\tif len(values) > 0 {",
    "\t\t\tresult[strings.ToLower(key)] = values[0]",
    "\t\t}",
    "\t}",
    "\treturn result",
    "}",
    "",
    "var errUnknownGeneratedOperation = errors.New(\"unknown generated operation\")",
    ""
  ];
  for (const route of plan.routes) {
    lines.push(...renderGoOperationRequestBuilder(route), "");
  }
  return lines.join("\n");
}

function renderGoClientConformanceTest(plan: OmegaSdkCodegenPlan): string {
  const fixturePayload = JSON.stringify(plan.clientConformanceFixtures.map(conformanceFixtureToJson), null, 2);
  const operationMethodPayload = JSON.stringify(Object.fromEntries(plan.routes.map((route) => [
    route.operationId,
    goClientMethodName(route.operationId)
  ])), null, 2);
  return [
    "// Generated Omega SDK client conformance tests. Do not edit by hand.",
    "package omega",
    "",
    "import (",
    "\t\"crypto/sha256\"",
    "\t\"encoding/hex\"",
    "\t\"encoding/json\"",
    "\t\"fmt\"",
    "\t\"io\"",
    "\t\"net/http\"",
    "\t\"os\"",
    "\t\"reflect\"",
    "\t\"strings\"",
    "\t\"testing\"",
    "\t\"time\"",
    ")",
    "",
    "type omegaClientConformanceFixture struct {",
    "\tID string `json:\"id\"`",
    "\tOperationID string `json:\"operationId\"`",
    "\tInput OmegaClientRequestInput `json:\"input\"`",
    "\tExpected omegaClientConformanceExpectation `json:\"expected\"`",
    "}",
    "",
    "type omegaClientConformanceExpectation struct {",
    "\tOperationID string `json:\"operationId\"`",
    "\tMethod string `json:\"method\"`",
    "\tPath string `json:\"path\"`",
    "\tHeaders map[string]string `json:\"headers\"`",
    "\tAuthRequired bool `json:\"authRequired\"`",
    "\tBody any `json:\"body,omitempty\"`",
    "\tContentType string `json:\"contentType,omitempty\"`",
    "}",
    "",
    `const omegaClientConformanceFixturesJSON = ${JSON.stringify(fixturePayload)}`,
    `const omegaClientOperationMethodsJSON = ${JSON.stringify(operationMethodPayload)}`,
    "",
    "func TestGeneratedClientPreparedRequests(t *testing.T) {",
    "\tfor _, fixture := range omegaConformanceFixtures(t) {",
    "\t\tt.Run(fixture.ID, func(t *testing.T) {",
    "\t\t\trequest, err := BuildOmegaClientRequest(fixture.OperationID, fixture.Input)",
    "\t\t\tif err != nil {",
    "\t\t\t\tt.Fatal(err)",
    "\t\t\t}",
    "\t\t\tif request.OperationID != fixture.Expected.OperationID || request.Method != fixture.Expected.Method || request.Path != fixture.Expected.Path {",
    "\t\t\t\tt.Fatalf(\"prepared request mismatch: %#v\", request)",
    "\t\t\t}",
    "\t\t\tif !reflect.DeepEqual(request.Headers, fixture.Expected.Headers) {",
    "\t\t\t\tt.Fatalf(\"headers mismatch: %#v != %#v\", request.Headers, fixture.Expected.Headers)",
    "\t\t\t}",
    "\t\t\tif request.AuthRequired != fixture.Expected.AuthRequired {",
    "\t\t\t\tt.Fatalf(\"auth requirement mismatch\")",
    "\t\t\t}",
    "\t\t\tif fixture.Expected.Body != nil && !reflect.DeepEqual(request.Body, fixture.Expected.Body) {",
    "\t\t\t\tt.Fatalf(\"body mismatch: %#v != %#v\", request.Body, fixture.Expected.Body)",
    "\t\t\t}",
    "\t\t\tif fixture.Expected.ContentType != \"\" && request.ContentType != fixture.Expected.ContentType {",
    "\t\t\t\tt.Fatalf(\"content type mismatch: %s != %s\", request.ContentType, fixture.Expected.ContentType)",
    "\t\t\t}",
    "\t\t})",
    "\t}",
    "}",
    "",
    "func TestGeneratedClientTransportExecutor(t *testing.T) {",
    "\tfor _, fixture := range omegaConformanceFixtures(t) {",
    "\t\tt.Run(fixture.ID, func(t *testing.T) {",
    "\t\t\trequest, err := BuildOmegaClientRequest(fixture.OperationID, fixture.Input)",
    "\t\t\tif err != nil {",
    "\t\t\t\tt.Fatal(err)",
    "\t\t\t}",
    "\t\t\ttransport := &omegaFakeHTTPClient{}",
    "\t\t\tresponse, err := ExecuteOmegaClientRequest(\"https://omega.test\", request, OmegaClientTransportOptions{APIKey: \"fixture-key\", Client: transport})",
    "\t\t\tif err != nil {",
    "\t\t\t\tt.Fatal(err)",
    "\t\t\t}",
    "\t\t\tassertOmegaTransport(t, fixture, transport, response)",
    "\t\t})",
    "\t}",
    "}",
    "",
    "func TestGeneratedClientOperationMethods(t *testing.T) {",
    "\tmethods := omegaOperationMethods(t)",
    "\tfor _, fixture := range omegaConformanceFixtures(t) {",
    "\t\tt.Run(fixture.ID, func(t *testing.T) {",
    "\t\t\tif methods[fixture.OperationID] == \"\" {",
    "\t\t\t\tt.Fatalf(\"missing generated operation method for %s\", fixture.OperationID)",
    "\t\t\t}",
    "\t\t\ttransport := &omegaFakeHTTPClient{}",
    "\t\t\tclient := OmegaGeneratedClient{BaseURL: \"https://omega.test\", Options: OmegaClientTransportOptions{APIKey: \"fixture-key\", Client: transport}}",
    "\t\t\tresponse, err := executeOmegaGeneratedOperation(client, fixture)",
    "\t\t\tif err != nil {",
    "\t\t\t\tt.Fatal(err)",
    "\t\t\t}",
    "\t\t\tassertOmegaTransport(t, fixture, transport, response)",
    "\t\t})",
    "\t}",
    "}",
    "",
    "func omegaConformanceFixtures(t *testing.T) []omegaClientConformanceFixture {",
    "\tt.Helper()",
    "\tvar fixtures []omegaClientConformanceFixture",
    "\tif err := json.Unmarshal([]byte(omegaClientConformanceFixturesJSON), &fixtures); err != nil {",
    "\t\tt.Fatal(err)",
    "\t}",
    "\treturn fixtures",
    "}",
    "",
    "func omegaOperationMethods(t *testing.T) map[string]string {",
    "\tt.Helper()",
    "\tmethods := map[string]string{}",
    "\tif err := json.Unmarshal([]byte(omegaClientOperationMethodsJSON), &methods); err != nil {",
    "\t\tt.Fatal(err)",
    "\t}",
    "\treturn methods",
    "}",
    "",
    "type omegaFakeHTTPClient struct {",
    "\tURL string",
    "\tMethod string",
    "\tHeaders http.Header",
    "}",
    "",
    "func (client *omegaFakeHTTPClient) Do(req *http.Request) (*http.Response, error) {",
    "\tclient.URL = req.URL.String()",
    "\tclient.Method = req.Method",
    "\tclient.Headers = req.Header.Clone()",
    "\treturn &http.Response{",
    "\t\tStatusCode: 200,",
    "\t\tHeader: http.Header{\"content-type\": []string{\"application/json\"}},",
    "\t\tBody: io.NopCloser(strings.NewReader(`{\"ok\":true}`)),",
    "\t}, nil",
    "}",
    "",
    "func assertOmegaTransport(t *testing.T, fixture omegaClientConformanceFixture, transport *omegaFakeHTTPClient, response OmegaClientTransportResponse) {",
    "\tt.Helper()",
    "\tif transport.URL != \"https://omega.test\"+fixture.Expected.Path {",
    "\t\tt.Fatalf(\"url mismatch: %s\", transport.URL)",
    "\t}",
    "\tif transport.Method != fixture.Expected.Method {",
    "\t\tt.Fatalf(\"method mismatch: %s\", transport.Method)",
    "\t}",
    "\tif fixture.Expected.AuthRequired && transport.Headers.Get(\"authorization\") == \"\" {",
    "\t\tt.Fatalf(\"missing authorization header\")",
    "\t}",
    "\tif !response.OK {",
    "\t\tt.Fatalf(\"expected ok response\")",
    "\t}",
    "\tif !reflect.DeepEqual(response.Body, map[string]any{\"ok\": true}) {",
    "\t\tt.Fatalf(\"response body mismatch: %#v\", response.Body)",
    "\t}",
    "}",
    "",
    // The runner EMITS its own evidence, so the release gate reads what ran
    // rather than what a caller typed. (OMEGA-QA-049)
    "func TestMain(m *testing.M) {",
    "\tcode := m.Run()",
    "\tif path := os.Getenv(\"OMEGA_SDK_CONFORMANCE_RESULTS\"); path != \"\" {",
    "\t\twriteOmegaConformanceResults(path, code == 0)",
    "\t}",
    "\tos.Exit(code)",
    "}",
    "",
    "// writeOmegaConformanceResults emits an omega-sdk-conformance-results/v0 document.",
    "// A failed suite reports every fixture failed, so nothing it touched counts as covered.",
    "func writeOmegaConformanceResults(path string, ok bool) {",
    "\tvar fixtures []omegaClientConformanceFixture",
    "\tif err := json.Unmarshal([]byte(omegaClientConformanceFixturesJSON), &fixtures); err != nil {",
    "\t\treturn",
    "\t}",
    "\tstatus := \"failed\"",
    "\tif ok {",
    "\t\tstatus = \"passed\"",
    "\t}",
    "\tresults := make([]map[string]string, 0, len(fixtures))",
    "\tfor _, fixture := range fixtures {",
    "\t\tresults = append(results, map[string]string{\"id\": fixture.ID, \"status\": status})",
    "\t}",
    "\tdocument := map[string]any{",
    `\t\t"protocol": ${JSON.stringify(OMEGA_SDK_CONFORMANCE_RESULTS_PROTOCOL)},`,
    "\t\t\"kind\":        \"conformance\",",
    "\t\t\"language\":    \"go\",",
    "\t\t\"status\":      status,",
    "\t\t\"runner\":      \"go test ./...\",",
    "\t\t\"generatedAt\": time.Now().UTC().Format(time.RFC3339),",
    "\t\t\"fixtures\":    results,",
    "\t}",
    "\tif manifest := os.Getenv(\"OMEGA_SDK_CONFORMANCE_MANIFEST\"); manifest != \"\" {",
    "\t\tif content, err := os.ReadFile(manifest); err == nil {",
    "\t\t\tsum := sha256.Sum256(content)",
    "\t\t\tdocument[\"fixturesDigest\"] = hex.EncodeToString(sum[:])",
    "\t\t}",
    "\t}",
    "\tencoded, err := json.MarshalIndent(document, \"\", \"  \")",
    "\tif err != nil {",
    "\t\treturn",
    "\t}",
    "\t_ = os.WriteFile(path, append(encoded, '\\n'), 0o644)",
    "}",
    "",
    "func executeOmegaGeneratedOperation(client OmegaGeneratedClient, fixture omegaClientConformanceFixture) (OmegaClientTransportResponse, error) {",
    "\tswitch fixture.OperationID {",
    ...plan.routes.flatMap((route) => [
      `\tcase ${JSON.stringify(route.operationId)}:`,
      `\t\treturn client.${goClientMethodName(route.operationId)}(fixture.Input)`
    ]),
    "\tdefault:",
    "\t\treturn OmegaClientTransportResponse{}, fmt.Errorf(\"%w: %s\", errUnknownGeneratedOperation, fixture.OperationID)",
    "\t}",
    "}",
    ""
  ].join("\n");
}

function renderPythonClientOperationMethod(route: OmegaSdkRouteDescriptor): string[] {
  const methodName = pythonClientMethodName(route.operationId);
  const builderName = `build_${pythonIdentifier(route.operationId)}_request`;
  const needsPath = route.parameters.some((parameter) => parameter.location === "path" && parameter.required);
  const needsBody = route.requestBody?.required === true;
  return [
    `    def ${methodName}(`,
    "        self,",
    "        *,",
    `        path: dict[str, Any]${needsPath ? "" : " | None = None"},`,
    "        query: dict[str, Any] | None = None,",
    "        header: dict[str, Any] | None = None,",
    "        cookie: dict[str, Any] | None = None,",
    `        body: Any${needsBody ? "" : " | None = None"},`,
    "    ) -> OmegaClientTransportResponse:",
    `        return self.execute(${builderName}(`,
    "            path=path,",
    "            query=query,",
    "            header=header,",
    "            cookie=cookie,",
    "            body=body,",
    "        ))"
  ];
}

function renderPythonOperationRequestBuilder(route: OmegaSdkRouteDescriptor): string[] {
  const functionName = `build_${pythonIdentifier(route.operationId)}_request`;
  const needsPath = route.parameters.some((parameter) => parameter.location === "path" && parameter.required);
  const needsBody = route.requestBody?.required === true;
  return [
    `def ${functionName}(`,
    "    *,",
    `    path: dict[str, Any]${needsPath ? "" : " | None = None"},`,
    "    query: dict[str, Any] | None = None,",
    "    header: dict[str, Any] | None = None,",
    "    cookie: dict[str, Any] | None = None,",
    `    body: Any${needsBody ? "" : " | None = None"},`,
    ") -> OmegaClientPreparedRequest:",
    `    return build_omega_client_request(${JSON.stringify(route.operationId)}, path=path, query=query, header=header, cookie=cookie, body=body)`
  ];
}

function renderTypescriptClientOperationMethod(route: OmegaSdkRouteDescriptor): string[] {
  const baseName = typescriptRouteBaseName(route.operationId);
  const requestType = `${baseName}Request`;
  const builderName = `build${baseName}Request`;
  const methodName = typescriptClientMethodName(route.operationId);
  const hasRequiredInput = route.parameters.some((parameter) => parameter.required) || route.requestBody?.required === true;
  return [
    `  async ${methodName}(input${hasRequiredInput ? "" : `: ${requestType} = {}`}${hasRequiredInput ? `: ${requestType}` : ""}): Promise<OmegaClientTransportResponse> {`,
    `    return this.execute(${builderName}(input));`,
    "  }",
    ""
  ];
}

function renderTypescriptOperationRequestBuilder(route: OmegaSdkRouteDescriptor): string[] {
  const baseName = typescriptRouteBaseName(route.operationId);
  const requestType = `${baseName}Request`;
  const functionName = `build${baseName}Request`;
  const hasRequiredInput = route.parameters.some((parameter) => parameter.required) || route.requestBody?.required === true;
  return [
    `export interface ${requestType} {`,
    ...renderTypescriptOperationRequestFields(route),
    "}",
    `export function ${functionName}(input${hasRequiredInput ? "" : `: ${requestType} = {}`}${hasRequiredInput ? `: ${requestType}` : ""}): OmegaClientPreparedRequest {`,
    `  return buildOmegaClientRequest(${JSON.stringify(route.operationId)}, input);`,
    "}"
  ];
}

function renderTypescriptOperationRequestFields(route: OmegaSdkRouteDescriptor): string[] {
  const lines: string[] = [];
  for (const location of ["path", "query", "header", "cookie"] as const) {
    const parameters = route.parameters.filter((parameter) => parameter.location === location);
    if (parameters.length === 0) {
      continue;
    }
    const required = parameters.some((parameter) => parameter.required);
    lines.push(`  readonly ${location}${required ? "" : "?"}: {`);
    for (const parameter of parameters) {
      lines.push(`    readonly ${JSON.stringify(parameter.name)}${parameter.required ? "" : "?"}: ${parameter.typescriptType};`);
    }
    lines.push("  };");
  }
  if (route.requestBody) {
    lines.push(`  readonly body${route.requestBody.required ? "" : "?"}: ${route.requestBody.typescriptType};`);
  }
  return lines;
}

function renderGoClientOperationMethod(route: OmegaSdkRouteDescriptor): string[] {
  const baseName = goOperationBaseName(route.operationId);
  const requestType = `${baseName}Request`;
  const builderName = `Build${baseName}Request`;
  const methodName = goClientMethodName(route.operationId);
  return [
    `func (client OmegaGeneratedClient) ${methodName}(input ${requestType}) (OmegaClientTransportResponse, error) {`,
    `\trequest, err := ${builderName}(input)`,
    "\tif err != nil {",
    "\t\treturn OmegaClientTransportResponse{}, err",
    "\t}",
    "\treturn client.Execute(request)",
    "}",
    ""
  ];
}

function renderGoOperationRequestBuilder(route: OmegaSdkRouteDescriptor): string[] {
  const baseName = goOperationBaseName(route.operationId);
  const requestType = `${baseName}Request`;
  const functionName = `Build${baseName}Request`;
  return [
    `type ${requestType} = OmegaClientRequestInput`,
    "",
    `func ${functionName}(input ${requestType}) (OmegaClientPreparedRequest, error) {`,
    `\treturn BuildOmegaClientRequest(${JSON.stringify(route.operationId)}, OmegaClientRequestInput(input))`,
    "}"
  ];
}

function pythonDecodeExpression(field: OmegaSdkModelFieldDescriptor, model: OmegaSdkModelDescriptor): string {
  const rawSchema = schemaAtPointer(model.source, field.jsonPointer);
  const typeInfo = typeInfoFromSchema(rawSchema, sdkDecodeKnownTypeNames());
  const access = field.required ? `_required(value, ${JSON.stringify(field.name)})` : `value.get(${JSON.stringify(field.name)})`;
  if (typeInfo.kind === "ref" && typeInfo.refName) {
    return `_maybe_model(${access}, ${typeInfo.refName})`;
  }
  if (typeInfo.kind === "array" && typeInfo.arrayItem?.kind === "ref" && typeInfo.arrayItem.refName) {
    return `_maybe_model_list(${access}, ${typeInfo.arrayItem.refName})${field.required ? ` or []` : ""}`;
  }
  if (typeInfo.kind === "array") {
    return `_maybe_list(${access})${field.required ? ` or []` : ""}`;
  }
  if (typeInfo.kind === "map") {
    return `_maybe_dict(${access})${field.required ? ` or {}` : ""}`;
  }
  return access;
}

let decodeKnownTypeNames: ReadonlySet<string> | undefined;

function sdkDecodeKnownTypeNames(): ReadonlySet<string> {
  if (decodeKnownTypeNames === undefined) {
    const names = new Set(createOmegaSdkEnumDescriptors().map((item) => item.name));
    for (const model of createOmegaSdkModelDescriptors(names)) {
      names.add(model.name);
    }
    decodeKnownTypeNames = names;
  }
  return decodeKnownTypeNames;
}

function normalizeCodegenLanguages(languages: readonly OmegaSdkCodegenLanguage[] | undefined): readonly OmegaSdkCodegenLanguage[] {
  const requested: readonly OmegaSdkCodegenLanguage[] = languages === undefined || languages.length === 0
    ? ["typescript", "python"]
    : languages;
  for (const language of requested) {
    if (language !== "typescript" && language !== "python" && language !== "go") {
      throw new Error(`Unsupported SDK codegen language: ${language}`);
    }
  }
  return [...new Set(requested)];
}

function schemaSources(): readonly SchemaSource[] {
  return [
    { source: "agent_spec", schema: omegaAgentSpecSchema },
    { source: "agent_interaction_protocol", schema: omegaAgentInteractionProtocolSchema },
    { source: "runtime_adapter", schema: omegaRuntimeAdapterSchema }
  ];
}

function typeInfoFromSchema(schema: JsonObject, knownTypeNames: ReadonlySet<string>): TypeInfo {
  const ref = refName(schema.$ref);
  if (ref) {
    if (ref === "JsonObject") {
      return { kind: "map", python: "JsonObject", typescript: "JsonObject", go: "JsonObject" };
    }
    if (ref === "JsonValue") {
      return { kind: "json", python: "JsonValue", typescript: "JsonValue", go: "JsonValue" };
    }
    return knownTypeNames.has(ref)
      ? { kind: "ref", refName: ref, python: ref, typescript: ref, go: ref }
      : { kind: "json", python: "JsonValue", typescript: "JsonValue", go: "JsonValue" };
  }

  const enumValues = arrayValue(schema.enum).filter((value): value is string => typeof value === "string");
  if (schema.type === "string" && enumValues.length > 0) {
    const literalValues = enumValues.map((value) => JSON.stringify(value));
    return {
      kind: "primitive",
      python: `Literal[${literalValues.join(", ")}]`,
      typescript: literalValues.join(" | "),
      go: "string"
    };
  }

  if (schema.type === "array") {
    const itemInfo = typeInfoFromSchema(objectValue(schema.items) ?? {}, knownTypeNames);
    return {
      kind: "array",
      arrayItem: itemInfo,
      python: `list[${itemInfo.python}]`,
      typescript: `readonly ${wrapTypescriptArrayItem(itemInfo.typescript)}[]`,
      go: `[]${itemInfo.go}`
    };
  }

  if (schema.type === "object") {
    const additional = objectValue(schema.additionalProperties);
    if (additional) {
      const valueInfo = typeInfoFromSchema(additional, knownTypeNames);
      return {
        kind: "map",
        python: valueInfo.python === "str" ? "dict[str, str]" : "JsonObject",
        typescript: `{ readonly [key: string]: ${valueInfo.typescript === "string" ? "string" : "JsonValue"} }`,
        go: valueInfo.go === "string" ? "map[string]string" : "JsonObject"
      };
    }
    return { kind: "map", python: "JsonObject", typescript: "JsonObject", go: "JsonObject" };
  }

  if (schema.anyOf || schema.oneOf) {
    return { kind: "json", python: "JsonValue", typescript: "JsonValue", go: "JsonValue" };
  }

  switch (schema.type) {
    case "string":
      return { kind: "primitive", python: "str", typescript: "string", go: "string" };
    case "integer":
      return { kind: "primitive", python: "int", typescript: "number", go: "int" };
    case "number":
      return { kind: "primitive", python: "float", typescript: "number", go: "float64" };
    case "boolean":
      return { kind: "primitive", python: "bool", typescript: "boolean", go: "bool" };
    case "null":
      return { kind: "primitive", python: "None", typescript: "null", go: "any" };
    default:
      return { kind: "unknown", python: "JsonValue", typescript: "JsonValue", go: "JsonValue" };
  }
}

function routeParameterDescriptor(document: JsonObject, rawParameter: JsonValue): readonly OmegaSdkRouteParameterDescriptor[] {
  const parameter = resolveLocalRef(document, rawParameter);
  if (!parameter) {
    return [];
  }
  const name = stringValue(parameter.name);
  const location = stringValue(parameter.in);
  if (!name || !isRouteParameterLocation(location)) {
    return [];
  }
  const schema = objectValue(parameter.schema) ?? {};
  const typeInfo = typeInfoFromSchema(schema, new Set());
  return [{
    name,
    location,
    required: parameter.required === true || location === "path",
    pythonType: typeInfo.python,
    typescriptType: typeInfo.typescript,
    goType: typeInfo.go,
    enumValues: arrayValue(schema.enum).filter((value): value is string => typeof value === "string"),
    ...(stringValue(parameter.description) ? { description: stringValue(parameter.description)! } : {})
  }];
}

function routeRequestBodyDescriptor(document: JsonObject, rawRequestBody: JsonValue | undefined): OmegaSdkRouteRequestBodyDescriptor | undefined {
  const requestBody = resolveLocalRef(document, rawRequestBody);
  const content = objectValue(requestBody?.content);
  if (!requestBody || !content) {
    return undefined;
  }
  const contentType = content["application/json"] !== undefined ? "application/json" : Object.keys(content)[0];
  if (!contentType) {
    return undefined;
  }
  const mediaType = objectValue(content[contentType]);
  const typeInfo = typeInfoFromSchema(objectValue(mediaType?.schema) ?? {}, new Set());
  return {
    required: requestBody.required === true,
    contentType,
    pythonType: typeInfo.python,
    typescriptType: typeInfo.typescript,
    goType: typeInfo.go
  };
}

function mergeRouteParameters(parameters: readonly OmegaSdkRouteParameterDescriptor[]): readonly OmegaSdkRouteParameterDescriptor[] {
  const merged = new Map<string, OmegaSdkRouteParameterDescriptor>();
  for (const parameter of parameters) {
    merged.set(`${parameter.location}:${parameter.name}`, parameter);
  }
  return [...merged.values()];
}

function authRequired(document: JsonObject, pathItem: JsonObject, operation: JsonObject): boolean {
  const operationSecurity = operation.security;
  if (Array.isArray(operationSecurity)) {
    return operationSecurity.length > 0;
  }
  const pathSecurity = pathItem.security;
  if (Array.isArray(pathSecurity)) {
    return pathSecurity.length > 0;
  }
  const documentSecurity = document.security;
  return Array.isArray(documentSecurity) && documentSecurity.length > 0;
}

function conformanceInputForRoute(route: OmegaSdkRouteDescriptor): OmegaSdkClientConformanceFixtureInput {
  const path: JsonObject = {};
  const query: JsonObject = {};
  const header: JsonObject = {};
  const cookie: JsonObject = {};

  for (const parameter of route.parameters) {
    const value = sampleParameterValue(parameter);
    switch (parameter.location) {
      case "path":
        path[parameter.name] = value;
        break;
      case "query":
        query[parameter.name] = value;
        break;
      case "header":
        header[parameter.name] = value;
        break;
      case "cookie":
        cookie[parameter.name] = value;
        break;
    }
  }

  return {
    ...(!isEmptyJsonObject(path) ? { path } : {}),
    ...(!isEmptyJsonObject(query) ? { query } : {}),
    ...(!isEmptyJsonObject(header) ? { header } : {}),
    ...(!isEmptyJsonObject(cookie) ? { cookie } : {}),
    ...(route.requestBody ? { body: sampleRequestBody(route) } : {})
  };
}

function expectedPreparedRequestForRoute(
  route: OmegaSdkRouteDescriptor,
  input: OmegaSdkClientConformanceFixtureInput
): OmegaSdkClientConformanceFixtureExpectation {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.header ?? {})) {
    if (value !== null) {
      headers[key] = String(value);
    }
  }
  const cookie = encodeCookieHeader(input.cookie ?? {});
  if (cookie) {
    headers.cookie = cookie;
  }
  if (route.requestBody && input.body !== undefined) {
    headers["content-type"] = route.requestBody.contentType;
  }

  return {
    operationId: route.operationId,
    method: route.method,
    path: expectedPreparedPath(route, input.path ?? {}, input.query ?? {}),
    headers,
    authRequired: route.authRequired,
    ...(input.body !== undefined ? { body: input.body } : {}),
    ...(route.requestBody ? { contentType: route.requestBody.contentType } : {})
  };
}

function expectedPreparedPath(route: OmegaSdkRouteDescriptor, pathInput: JsonObject, queryInput: JsonObject): string {
  let resolvedPath = route.path;
  for (const parameter of route.parameters.filter((item) => item.location === "path")) {
    const value = pathInput[parameter.name];
    if (value === undefined || value === null) {
      continue;
    }
    resolvedPath = resolvedPath.replace(new RegExp(`\\{${escapeRegExp(parameter.name)}\\}`, "g"), encodeURIComponent(String(value)));
  }
  const query = encodeFixtureQuery(queryInput);
  return query ? `${resolvedPath}${resolvedPath.includes("?") ? "&" : "?"}${query}` : resolvedPath;
}

function encodeFixtureQuery(values: JsonObject): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    appendFixtureQueryValue(params, key, value);
  }
  return params.toString();
}

function appendFixtureQueryValue(params: URLSearchParams, key: string, value: JsonValue): void {
  if (value === null) {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      appendFixtureQueryValue(params, key, item);
    }
    return;
  }
  params.append(key, typeof value === "object" ? JSON.stringify(value) : String(value));
}

function encodeCookieHeader(values: JsonObject): string {
  return Object.entries(values)
    .filter(([, value]) => value !== null)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
    .join("; ");
}

function sampleParameterValue(parameter: OmegaSdkRouteParameterDescriptor): JsonValue {
  if (parameter.enumValues.length > 0) {
    return parameter.enumValues[0]!;
  }
  if (parameter.typescriptType === "number") {
    return parameter.pythonType === "int" ? 7 : 3.5;
  }
  if (parameter.typescriptType === "boolean") {
    return true;
  }
  if (parameter.typescriptType.startsWith("readonly ")) {
    return [`${parameter.name}_fixture`];
  }
  return parameter.location === "path" ? `${parameter.name} fixture` : `${parameter.name}_fixture`;
}

function sampleRequestBody(route: OmegaSdkRouteDescriptor): JsonObject {
  return {
    fixture: route.operationId,
    generatedBy: "omega-sdk-codegen"
  };
}

function isEmptyJsonObject(value: JsonObject): boolean {
  return Object.keys(value).length === 0;
}

function normalizeGeneratedFilePath(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/^\.\//, "");
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  return left.every((item, index) => item === right[index]);
}

function codegenPlanToJson(plan: OmegaSdkCodegenPlan): JsonObject {
  return {
    id: plan.id,
    schemaVersion: plan.schemaVersion,
    generatedAt: plan.generatedAt,
    languages: [...plan.languages],
    enums: plan.enums.map(enumToJson),
    models: plan.models.map(modelToJson),
    routes: plan.routes.map(routeToJson),
    clientConformanceFixtures: plan.clientConformanceFixtures.map(conformanceFixtureToJson),
    requiredConformanceFixtures: [...plan.requiredConformanceFixtures],
    releaseEvidence: [...plan.releaseEvidence]
  };
}

function enumToJson(descriptor: OmegaSdkEnumDescriptor): JsonObject {
  return {
    name: descriptor.name,
    source: descriptor.source,
    jsonPointer: descriptor.jsonPointer,
    values: [...descriptor.values],
    ...(descriptor.description ? { description: descriptor.description } : {})
  };
}

function modelToJson(model: OmegaSdkModelDescriptor): JsonObject {
  return {
    name: model.name,
    source: model.source,
    jsonPointer: model.jsonPointer,
    requiredFields: [...model.requiredFields],
    fields: model.fields.map((field) => ({
      name: field.name,
      pythonName: field.pythonName,
      goName: field.goName,
      required: field.required,
      pythonType: field.pythonType,
      typescriptType: field.typescriptType,
      goType: field.goType,
      jsonPointer: field.jsonPointer,
      ...(field.description ? { description: field.description } : {})
    })),
    ...(model.description ? { description: model.description } : {})
  };
}

function routeToJson(route: OmegaSdkRouteDescriptor): JsonObject {
  return {
    operationId: route.operationId,
    method: route.method,
    path: route.path,
    ...(route.summary ? { summary: route.summary } : {}),
    tags: [...route.tags],
    authRequired: route.authRequired,
    parameters: route.parameters.map((parameter) => ({
      name: parameter.name,
      location: parameter.location,
      required: parameter.required,
      pythonType: parameter.pythonType,
      typescriptType: parameter.typescriptType,
      goType: parameter.goType,
      enumValues: [...parameter.enumValues],
      ...(parameter.description ? { description: parameter.description } : {})
    })),
    ...(route.requestBody
      ? {
          requestBody: {
            required: route.requestBody.required,
            contentType: route.requestBody.contentType,
            pythonType: route.requestBody.pythonType,
            typescriptType: route.requestBody.typescriptType,
            goType: route.requestBody.goType
          }
        }
      : {})
  };
}

function conformanceFixtureToJson(fixture: OmegaSdkClientConformanceFixture): JsonObject {
  return {
    id: fixture.id,
    operationId: fixture.operationId,
    input: conformanceFixtureInputToJson(fixture.input),
    expected: conformanceFixtureExpectationToJson(fixture.expected)
  };
}

function conformanceFixtureInputToJson(input: OmegaSdkClientConformanceFixtureInput): JsonObject {
  return {
    ...(input.path ? { path: input.path } : {}),
    ...(input.query ? { query: input.query } : {}),
    ...(input.header ? { header: input.header } : {}),
    ...(input.cookie ? { cookie: input.cookie } : {}),
    ...(input.body !== undefined ? { body: input.body } : {})
  };
}

function conformanceFixtureExpectationToJson(expectation: OmegaSdkClientConformanceFixtureExpectation): JsonObject {
  return {
    operationId: expectation.operationId,
    method: expectation.method,
    path: expectation.path,
    headers: { ...expectation.headers },
    authRequired: expectation.authRequired,
    ...(expectation.body !== undefined ? { body: expectation.body } : {}),
    ...(expectation.contentType !== undefined ? { contentType: expectation.contentType } : {})
  };
}

function schemaAtPointer(source: OmegaSdkModelDescriptor["source"], pointer: string): JsonObject {
  const root =
    source === "agent_spec" ? omegaAgentSpecSchema :
    source === "agent_interaction_protocol" ? omegaAgentInteractionProtocolSchema :
    omegaRuntimeAdapterSchema;
  const parts = pointer.replace(/^#\/?/, "").split("/").filter(Boolean).map(unescapeJsonPointer);
  let current: JsonValue = root;
  for (const part of parts) {
    const currentObject = objectValue(current);
    if (!currentObject) {
      return {};
    }
    current = currentObject[part] ?? {};
  }
  return objectValue(current) ?? {};
}

function resolveLocalRef(document: JsonObject, rawValue: JsonValue | undefined): JsonObject | undefined {
  const value = objectValue(rawValue);
  const ref = stringValue(value?.$ref);
  if (!value || !ref) {
    return value;
  }
  if (!ref.startsWith("#/")) {
    return undefined;
  }
  const parts = ref.slice(2).split("/").map(unescapeJsonPointer);
  let current: JsonValue = document;
  for (const part of parts) {
    const currentObject = objectValue(current);
    if (!currentObject) {
      return undefined;
    }
    current = currentObject[part] ?? null;
  }
  return objectValue(current);
}

function refName(value: JsonValue | undefined): string | undefined {
  const ref = stringValue(value);
  if (!ref?.startsWith("#/$defs/")) {
    return undefined;
  }
  return unescapeJsonPointer(ref.slice("#/$defs/".length));
}

function operationIdFromRoute(method: string, apiPath: string, summary: string | undefined): string {
  const source = summary && /^[A-Za-z]/.test(summary) ? summary : `${method} ${apiPath}`;
  const words = source
    .replace(/\{([^}]+)\}/g, " by $1 ")
    .replace(/[^0-9A-Za-z]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const [first = method, ...rest] = words;
  return [
    first.toLowerCase(),
    ...rest.map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
  ].join("");
}

function pythonIdentifier(value: string): string {
  const snake = value
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^0-9A-Za-z_]+/g, "_")
    .replace(/^([0-9])/, "_$1")
    .toLowerCase();
  return pythonKeywords.has(snake) ? `${snake}_` : snake;
}

function pythonClientMethodName(operationId: string): string {
  const methodName = pythonIdentifier(operationId);
  return ["execute", "request"].includes(methodName) ? `${methodName}_operation` : methodName;
}

function goExportedIdentifier(value: string): string {
  const words = value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[^0-9A-Za-z]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const identifier = words.length === 0
    ? "Value"
    : words.map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`).join("");
  const normalized = /^[0-9]/.test(identifier) ? `Value${identifier}` : identifier;
  return goKeywords.has(normalized.toLowerCase()) ? `${normalized}Value` : normalized;
}

function goOperationBaseName(operationId: string): string {
  return goExportedIdentifier(operationId);
}

function goClientMethodName(operationId: string): string {
  const methodName = goExportedIdentifier(operationId);
  return ["Execute", "Request"].includes(methodName) ? `${methodName}Operation` : methodName;
}

function typescriptRouteBaseName(value: string): string {
  const words = value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[^0-9A-Za-z]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const baseName = words.length === 0
    ? "Operation"
    : words.map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`).join("");
  return /^[0-9]/.test(baseName) ? `Operation${baseName}` : baseName;
}

function typescriptClientMethodName(operationId: string): string {
  const baseName = typescriptRouteBaseName(operationId);
  const methodName = `${baseName.charAt(0).toLowerCase()}${baseName.slice(1)}`;
  return ["constructor", "execute", "request"].includes(methodName) ? `${methodName}Operation` : methodName;
}

function wrapTypescriptArrayItem(value: string): string {
  return value.includes(" | ") ? `(${value})` : value;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isRouteParameterLocation(value: string | undefined): value is OmegaSdkRouteParameterDescriptor["location"] {
  return value === "path" || value === "query" || value === "header" || value === "cookie";
}

function objectValue(value: JsonValue | undefined): JsonObject | undefined {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function arrayValue(value: JsonValue | undefined): readonly JsonValue[] {
  return Array.isArray(value) ? value : [];
}

function stringArrayValue(value: JsonValue | undefined): readonly string[] {
  return arrayValue(value).filter((item): item is string => typeof item === "string");
}

function stringValue(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function escapeJsonPointer(value: string): string {
  return value.replace(/~/g, "~0").replace(/\//g, "~1");
}

function unescapeJsonPointer(value: string): string {
  return value.replace(/~1/g, "/").replace(/~0/g, "~");
}

/** The redirect rule of the generated Python client. */
const PYTHON_SAME_HOST_REDIRECT = String.raw`
_NEUTRAL_HEADERS = ("accept", "accept-language", "range", "user-agent")

_KEY_NAME = re.compile(r"(?i)(?:key|token|secret|sig|signature|auth|authorization|credentials?|password)(?![a-z])")

def _names_key(name: str) -> bool:
    return _KEY_NAME.search(re.sub(r"([a-z])([A-Z])", r"\1 \2", name)) is not None

def _repeats_key(first: str, target: str) -> bool:
    asked = parse_qsl(urlsplit(first).query, keep_blank_values=True)
    parts = [value or name for name, value in asked if _names_key(name) and (value or name)]
    there = [text for pair in parse_qsl(urlsplit(target).query, keep_blank_values=True) for text in pair]
    once = unquote(target)
    text = " ".join((target, once, unquote(once)))
    keys = [value for name, value in asked if name in _KEY_PARAMETERS and value]
    return any(key in there or key in text for key in keys) or any(
        part in there or (len(part) >= 8 and part in text) for part in parts
    )

class _SameHostRedirect(HTTPRedirectHandler):
    """Follows a redirect on the same address, or from http to https on the same host name, with the key.

    To another host only a GET or HEAD goes on, for a file kept elsewhere: without its headers, and not when the
    address repeats a key from the query (a parameter that the API description or its own name marks as one).
    """

    max_redirections = 20
    max_repeats = 20

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        ports = {"http": 80, "https": 443}
        first = getattr(req, "_omega_first", req.full_url)
        start, target = urlsplit(req.full_url), urlsplit(newurl)
        same = (start.scheme, start.hostname, start.port or ports.get(start.scheme)) == (target.scheme, target.hostname, target.port or ports.get(target.scheme))
        upgraded = start.scheme == "http" and target.scheme == "https" and start.hostname == target.hostname
        leaves = not (same or upgraded)
        reads = req.get_method() in ("GET", "HEAD") and req.data is None
        if target.username or target.password or (
            leaves and (not reads or target.scheme not in ports or _repeats_key(first, newurl))
        ):
            fp.close()
            raise RuntimeError(
                f"{start.scheme}://{start.netloc.rpartition('@')[2]} redirected the request to {target.scheme}://{target.netloc.rpartition('@')[2]}, "
                "so it was not followed: a key or a body is only sent to the host it was set for. If the server has moved there, set that base_url."
            )
        following = super().redirect_request(req, fp, code, msg, headers, newurl)
        if following is not None:
            following._omega_first = first
            if leaves:
                following.headers = {name: value for name, value in following.headers.items() if name.lower() in _NEUTRAL_HEADERS}
        return following

_OPENER = build_opener(_SameHostRedirect())
`.slice(1).split("\n");

/** The query parameters that carry a key, as the API description of these routes names them. */
const QUERY_KEYS = new WeakMap<readonly OmegaSdkRouteDescriptor[], readonly string[]>();
function withQueryKeys(routes: readonly OmegaSdkRouteDescriptor[], document: JsonObject): readonly OmegaSdkRouteDescriptor[] {
  const schemes = Object.values(objectValue(objectValue(document.components)?.securitySchemes) ?? {}).map(objectValue);
  const names = schemes.flatMap((scheme) => scheme?.type === "apiKey" && scheme.in === "query" && typeof scheme.name === "string" ? [scheme.name] : []);
  QUERY_KEYS.set(routes, names);
  return routes;
}
