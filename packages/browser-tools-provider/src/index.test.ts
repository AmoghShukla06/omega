import { describe, expect, it } from "vitest";
import {
  InMemoryPermissionStore,
  LocalSandbox,
  OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN,
  OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY,
  OMEGA_TOOL_EXECUTION_ORDER_SERIAL,
  PermissionController,
  ToolRegistry,
  createToolMediaAdmissionBudget,
  type AgentSpec,
  type JsonObject,
  type LearningItem,
  type LearningSignal,
  type MemoryRecord,
  type ToolExecutionContext
} from "@omega/core";
import {
  OMEGA_BROWSER_TOOLS_PROVIDER_PACKAGE_ID,
  OMEGA_BROWSER_MAX_FIXED_WAIT_MS,
  OMEGA_BROWSER_DOM_QUERY_MAX_FIELDS,
  OMEGA_BROWSER_DOM_QUERY_MAX_ROWS,
  OMEGA_BROWSER_DOM_QUERY_MAX_VALUES_PER_FIELD,
  OMEGA_BROWSER_LINKS_MAX_FILTERS,
  OMEGA_BROWSER_LINKS_MAX_LINKS,
  OMEGA_BROWSER_MAX_ROW_QUERY_ROWS,
  OMEGA_BROWSER_STALE_REF_ERROR_MARKER,
  BrowserOriginPolicyError,
  canonicalBrowserAllowedOrigins,
  createBrowserToolsForProvider,
  createOmegaPlaywrightBrowserToolsProvider,
  isBrowserUrlAllowed,
  registerOmegaBrowserTools,
  resolveChromiumExecutablePath,
} from "./index.js";

describe("@omega/browser-tools-provider", () => {
  it("prefers bundled Chromium and otherwise resolves a supported system browser", () => {
    const bundled = "/playwright/chromium";
    const system = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

    expect(resolveChromiumExecutablePath({
      bundledPath: bundled,
      platform: "darwin",
      exists: (candidate) => candidate === bundled || candidate === system,
    })).toBe(bundled);
    expect(resolveChromiumExecutablePath({
      bundledPath: bundled,
      platform: "darwin",
      exists: (candidate) => candidate === system,
    })).toBe(system);
    expect(resolveChromiumExecutablePath({
      bundledPath: bundled,
      platform: "darwin",
      exists: () => false,
    })).toBeUndefined();
  });

  it("resolves standard Windows browser roots without inventing an executable", () => {
    const edge = "C:\\Apps\\Microsoft\\Edge\\Application\\msedge.exe";
    expect(resolveChromiumExecutablePath({
      bundledPath: "C:\\missing\\playwright.exe",
      platform: "win32",
      env: { PROGRAMFILES: "C:\\Apps" },
      exists: (candidate) => candidate === edge,
    })).toBe(edge);
  });

  it("canonicalizes exact origin policies without retaining credential-bearing input", () => {
    const origins = canonicalBrowserAllowedOrigins([
      "https://Example.TEST:443/",
      "http://example.test:80/",
      "https://example.test/"
    ]);

    expect(origins).toEqual(["http://example.test", "https://example.test"]);
    expect(Object.isFrozen(origins)).toBe(true);
    expect(isBrowserUrlAllowed("https://example.test/path", origins)).toBe(true);
    expect(isBrowserUrlAllowed("https://other.example.test/path", origins)).toBe(false);

    expect(() => canonicalBrowserAllowedOrigins(["https://example.test/."])).toThrow(/exact credential-free/i);
    expect(() => canonicalBrowserAllowedOrigins(["http:example://example.test"])).toThrow(/exact credential-free/i);
    expect(() => canonicalBrowserAllowedOrigins(["https://example.test/?"])).toThrow(/exact credential-free/i);
    expect(() => canonicalBrowserAllowedOrigins(["https://example.test/#"])).toThrow(/exact credential-free/i);

    try {
      canonicalBrowserAllowedOrigins(["https://user:super-secret@example.test/"]);
      throw new Error("expected credential-bearing origin to be rejected");
    } catch (error) {
      expect(String(error)).not.toContain("super-secret");
    }
  });

  it("registers browser tools with built-in permission and evidence annotations", () => {
    const registry = registerOmegaBrowserTools(new ToolRegistry(), {
      screenshot: false
    });
    const schema = registry.schemas(["browser_click"])[0]!;

    expect(schema.metadata?.annotations).toMatchObject({
      risk: "high",
      openWorld: true,
      permissions: [expect.objectContaining({ id: "browser.control" })],
      evidence: expect.objectContaining({ required: true }),
      provenance: {
        kind: "local",
        source: OMEGA_BROWSER_TOOLS_PROVIDER_PACKAGE_ID
      },
      metadata: expect.objectContaining({
        builtInToolId: "personal.browser",
        connectorId: "tool.browser",
        adapter: "browser-adapter"
      })
    });
  });

  it("publishes selector, label, and role/name targeting for browser_type", () => {
    const registry = registerOmegaBrowserTools(new ToolRegistry(), { screenshot: false });
    const schema = registry.schemas(["browser_type"])[0]!.inputSchema;

    expect(schema.required).toEqual(["text"]);
    expect(schema.properties).toMatchObject({
      ref: { type: "string", minLength: 1 },
      selector: { type: "string", minLength: 1 },
      label: { type: "string", minLength: 1 },
      role: { type: "string", minLength: 1 },
      name: { type: "string", minLength: 1 },
      text: { type: "string" }
    });
  });

  it("publishes the general rowQuery filter and projection schema", () => {
    const registry = registerOmegaBrowserTools(new ToolRegistry(), { screenshot: false });
    const aggregate = registry.schemas(["browser_table_aggregate"])[0]!;

    expect(aggregate.description).toContain("filter before aggregation");
    expect(aggregate.inputSchema.properties?.rowQuery).toMatchObject({
      type: "object",
      required: ["where", "select"],
      additionalProperties: false,
      properties: {
        where: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["column", "equalsAny"],
            additionalProperties: false,
            properties: {
              column: {
                oneOf: [
                  { type: "string", minLength: 1 },
                  { type: "integer", minimum: 0 },
                ],
              },
              equalsAny: { type: "array", minItems: 1, items: { type: "string" } },
              caseSensitive: { type: "boolean" },
            },
          },
        },
        select: {
          type: "array",
          minItems: 1,
          items: {
            oneOf: [
              { type: "string", minLength: 1 },
              { type: "integer", minimum: 0 },
            ],
          },
        },
        maxRows: { type: "integer", minimum: 1, maximum: OMEGA_BROWSER_MAX_ROW_QUERY_ROWS },
      },
    });
  });

  it("publishes a bounded declarative DOM query without an arbitrary evaluation channel", () => {
    const registry = registerOmegaBrowserTools(new ToolRegistry(), { screenshot: false });
    const query = registry.schemas(["browser_dom_query"])[0]!;

    expect(query.description).toContain("without arbitrary JavaScript");
    expect(query.inputSchema).toMatchObject({
      required: ["selector", "fields"],
      additionalProperties: false,
      properties: {
        selector: { type: "string", minLength: 1, maxLength: 1_000 },
        fields: {
          type: "array",
          minItems: 1,
          maxItems: OMEGA_BROWSER_DOM_QUERY_MAX_FIELDS,
          items: {
            required: ["name", "source"],
            additionalProperties: false,
            properties: {
              source: {
                enum: ["text", "href", "id", "role", "aria-label", "title", "name", "type"],
              },
            },
          },
        },
        where: {
          items: {
            properties: {
              equalsAny: {
                type: "array",
                maxItems: OMEGA_BROWSER_DOM_QUERY_MAX_VALUES_PER_FIELD,
              },
              containsAny: {
                type: "array",
                maxItems: OMEGA_BROWSER_DOM_QUERY_MAX_VALUES_PER_FIELD,
              },
            },
          },
        },
        maxRows: { type: "integer", minimum: 1, maximum: OMEGA_BROWSER_DOM_QUERY_MAX_ROWS },
      },
    });
    const predicateProperties = (query.inputSchema.properties?.where as {
      items?: { properties?: Record<string, unknown> };
    }).items?.properties;
    expect(predicateProperties?.["equalsAny"]).not.toHaveProperty("minItems");
    expect(predicateProperties?.["containsAny"]).not.toHaveProperty("minItems");
    expect(query.inputSchema.properties).not.toHaveProperty("expression");
    expect(query.inputSchema.properties).not.toHaveProperty("attribute");
  });

  it("publishes the hidden-link discovery contract for browser_links", () => {
    const registry = registerOmegaBrowserTools(new ToolRegistry(), { screenshot: false });
    const links = registry.schemas(["browser_links"])[0]!;

    expect(links.description).toContain(
      "lists ALL navigation links on the page including ones hidden inside flyout/collapsed menus — use it when menu clicks do not navigate",
    );
    expect(links.inputSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
      properties: {
        containsAny: {
          type: "array",
          minItems: 1,
          maxItems: OMEGA_BROWSER_LINKS_MAX_FILTERS,
          items: { type: "string", minLength: 1 },
        },
        includeHidden: { type: "boolean" },
        maxLinks: { type: "integer", minimum: 1, maximum: OMEGA_BROWSER_LINKS_MAX_LINKS },
      },
    });
    expect(links.inputSchema.required).toBeUndefined();
  });

  it("executes browser actions and deterministic table aggregation through an injected provider", async () => {
    const calls: string[] = [];
    const provider = {
      async open(input: JsonObject) {
        calls.push(`open:${String(input.url)}`);
        return result("open", "Opened");
      },
      async click(input: JsonObject) {
        calls.push(`click:${String(input.selector ?? input.text ?? input.role ?? "coords")}`);
        return result("click", "Clicked");
      },
      async type(input: JsonObject) {
        calls.push(`type:${String(input.selector)}=${String(input.text)}`);
        return result("type", "Typed");
      },
      async snapshot(input: JsonObject) {
        calls.push(`snapshot:${String(input.includeHtml ?? false)}:${String(input.maxVisibleTableRows ?? "default")}`);
        return {
          ...result("snapshot", "Typed Clicked"),
          visibleTables: {
            items: [{
              kind: "table",
              headers: [["Customer", "Orders"]],
              rows: [["Alice", "1"], ["Alice", "1"], ["Bob", "3"]],
              totalHeaderRows: 1,
              totalRows: 3,
              totalColumns: 2,
              headersTruncated: false,
              rowsTruncated: false,
              columnsTruncated: false,
              cellTextTruncated: false
            }],
            total: 1,
            truncated: false
          }
        };
      }
    };
    const registry = createBrowserToolsForProvider(provider).reduce((current, tool) => current.register(tool), new ToolRegistry());
    const context = toolContext();

    await expect(registry.execute("browser_open", { url: "http://fixture.test" }, context)).resolves.toMatchObject({
      ok: true,
      content: { action: "open", textPreview: "Opened" }
    });
    await expect(registry.execute("browser_type", { selector: "#q", text: "omega" }, context)).resolves.toMatchObject({
      ok: true,
      content: { action: "type" }
    });
    await expect(registry.execute("browser_click", { selector: "#go" }, context)).resolves.toMatchObject({
      ok: true,
      content: { action: "click" }
    });
    await expect(registry.execute("browser_snapshot", { includeHtml: true }, context)).resolves.toMatchObject({
      ok: true,
      content: {
        action: "snapshot",
        textPreview: "Typed Clicked",
        visibleTables: {
          total: 1,
          truncated: false,
          items: [{ headers: [["Customer", "Orders"]], rows: [["Alice", "1"], ["Alice", "1"], ["Bob", "3"]] }]
        }
      }
    });
    await expect(registry.execute("browser_table_aggregate", {
      groupByColumn: "Customer",
      valueColumn: "Orders",
      operation: "sum",
    }, context)).resolves.toMatchObject({
      ok: true,
      content: {
        complete: true,
        rowsScanned: 3,
        groups: [
          { key: "Bob", value: 3, rowCount: 1 },
          { key: "Alice", value: 2, rowCount: 2 },
        ],
      },
    });
    expect(calls).toEqual([
      "open:http://fixture.test",
      "type:#q=omega",
      "click:#go",
      "snapshot:true:default",
      "snapshot:false:1000"
    ]);
  });

  it("attaches adapter timing with a useful slowest phase", async () => {
    const provider = {
      async open() {
        return result("open", "Opened");
      },
      async click() {
        return result("click", "Clicked");
      },
      async type() {
        return result("type", "Typed");
      },
      async snapshot() {
        return result("snapshot", "Visible");
      },
    };
    const registry = createBrowserToolsForProvider(provider).reduce((current, tool) => current.register(tool), new ToolRegistry());

    const opened = await registry.execute("browser_open", { url: "http://fixture.test" }, toolContext());
    const snapshot = await registry.execute("browser_snapshot", {}, toolContext());

    expect(opened.content).toMatchObject({
      timing: {
        durationMs: expect.any(Number),
        slowestPhase: "navigation",
        slowestPhaseMs: expect.any(Number),
        phases: { navigation: expect.any(Number) },
      },
    });
    expect(snapshot.content).toMatchObject({
      timing: {
        durationMs: expect.any(Number),
        slowestPhase: "snapshot",
        phases: { snapshot: expect.any(Number) },
      },
    });
  });

  it("delivers browser screenshots as model media without duplicating base64 in text content", async () => {
    const provider = {
      async open() { return result("open", "Opened"); },
      async click() { return result("click", "Clicked"); },
      async type() { return result("type", "Typed"); },
      async snapshot() {
        return {
          ...result("snapshot", "Visible page"),
          screenshot: "UE5HREFUQQ==",
          screenshotMimeType: "image/png" as const,
          screenshotBytes: 7,
        };
      },
    };
    const registry = createBrowserToolsForProvider(provider).reduce(
      (current, tool) => current.register(tool),
      new ToolRegistry(),
    );

    const execution = await registry.execute(
      "browser_snapshot",
      { includeScreenshot: true, screenshotDetail: "original" },
      toolContext(),
    );

    expect(execution).toMatchObject({
      ok: true,
      content: {
        action: "snapshot",
        screenshotBytes: 7,
        screenshotMimeType: "image/png",
        screenshotRequestedDetail: "original",
        screenshotDeliveredAsMedia: true,
      },
      media: [{
        type: "text",
        text: "Screenshot 1: viewport, x/y refer to this image (after snapshot, call 1)",
        metadata: { imageLabel: true },
      }, {
        type: "image",
        mimeType: "image/png",
        data: "UE5HREFUQQ==",
        imageDetail: "original",
      }],
    });
    expect(execution.content).not.toHaveProperty("screenshot");
  });

  it("never turns an oversized PNG into corrupt image media", async () => {
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    );
    const provider = createOmegaPlaywrightBrowserToolsProvider({ maxScreenshotBytes: 32 });
    const privateScreenshot = provider as unknown as {
      screenshot(page: { screenshot(): Promise<Buffer> }): Promise<{
        readonly base64?: string;
        readonly bytes: number;
        readonly truncated: boolean;
      }>;
    };

    const captured = await privateScreenshot.screenshot({ screenshot: async () => png });

    expect(captured).toEqual({ bytes: png.byteLength, truncated: true });
    expect(captured.base64).toBeUndefined();
  });

  it("keeps public browser_snapshot text when an oversized capture is omitted", async () => {
    const provider = {
      async open() { return result("open", "Opened"); },
      async click() { return result("click", "Clicked"); },
      async type() { return result("type", "Typed"); },
      async snapshot() {
        return {
          ...result("snapshot", "Dense page text remains readable"),
          screenshotBytes: 2_500_000,
          screenshotDeliveredAsMedia: false,
          screenshotMediaOmitted: true,
          screenshotMediaOmissionReason: "capture_too_large" as const,
        };
      },
    };
    const registry = createBrowserToolsForProvider(provider).reduce(
      (current, tool) => current.register(tool),
      new ToolRegistry(),
    );

    const execution = await registry.execute(
      "browser_snapshot",
      { includeScreenshot: true, screenshotDetail: "original" },
      toolContext(),
    );

    expect(execution).toMatchObject({
      ok: true,
      content: {
        textPreview: "Dense page text remains readable",
        screenshotBytes: 2_500_000,
        screenshotDeliveredAsMedia: false,
        screenshotMediaOmitted: true,
        screenshotMediaOmissionReason: "capture_too_large",
      },
    });
    expect(execution.media).toBeUndefined();
  });

  it("keeps browser text results useful after a run media budget without eviction is full", async () => {
    let snapshots = 0;
    const provider = {
      async open() { return result("open", "Opened"); },
      async click() { return result("click", "Clicked"); },
      async type() { return result("type", "Typed"); },
      async snapshot() {
        snapshots += 1;
        return {
          ...result("snapshot", `Visible page ${snapshots}`),
          screenshot: `UE5HREFUQQ==${snapshots}`,
          screenshotMimeType: "image/png" as const,
          screenshotBytes: 7,
        };
      },
    };
    const registry = createBrowserToolsForProvider(provider).reduce(
      (current, tool) => current.register(tool),
      new ToolRegistry(),
    );
    const mediaAdmission = createToolMediaAdmissionBudget();
    const executions = [];

    // A screenshot result is two parts (its label and the image), so a budget that cannot evict holds half as many.
    const held = OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN / 2;
    for (let index = 0; index < held + 2; index += 1) {
      executions.push(await registry.execute(
        "browser_snapshot",
        { callId: `snapshot-${index}`, includeScreenshot: true },
        toolContext(),
        { mediaAdmission },
      ));
    }

    expect(executions.every((execution) => execution.ok)).toBe(true);
    expect(executions.filter((execution) => execution.media !== undefined))
      .toHaveLength(held);
    const omitted = executions.slice(held);
    expect(omitted).toHaveLength(2);
    for (const execution of omitted) {
      expect(execution.media).toBeUndefined();
      expect(execution.content).toMatchObject({
        textPreview: expect.stringContaining("Visible page"),
        screenshotDeliveredAsMedia: false,
        screenshotMediaOmitted: true,
        screenshotMediaOmissionReason: "budget_exceeded",
      });
      expect(execution.content).not.toHaveProperty("screenshot");
      expect(execution.metadata).toMatchObject({
        mediaAdmissionOmitted: true,
        omittedMediaParts: 2,
      });
    }
  });

  it("reports optional screenshots as omitted when the active provider cannot receive tool media", async () => {
    const provider = {
      async open() { return result("open", "Opened"); },
      async click() { return result("click", "Clicked"); },
      async type() { return result("type", "Typed"); },
      async snapshot() {
        return {
          ...result("snapshot", "Visible text remains useful"),
          screenshot: "VEVYVC1PTkxZLVNIT1QtU0VDUkVU",
          screenshotMimeType: "image/png" as const,
          screenshotBytes: 21,
        };
      },
    };
    const registry = createBrowserToolsForProvider(provider).reduce(
      (current, tool) => current.register(tool),
      new ToolRegistry(),
    );
    const mediaAdmission = createToolMediaAdmissionBudget();

    const execution = await registry.execute(
      "browser_snapshot",
      { callId: "text-only-snapshot", includeScreenshot: true },
      toolContext(),
      {
        mediaAdmission,
        supportsResultMedia: () => false,
      },
    );

    expect(execution).toMatchObject({
      ok: true,
      content: {
        textPreview: "Visible text remains useful",
        screenshotDeliveredAsMedia: false,
        screenshotMediaOmitted: true,
        screenshotMediaOmissionReason: "provider_unsupported",
      },
      metadata: {
        mediaAdmissionOmitted: true,
        mediaAdmissionOmissionReason: "provider_unsupported",
        omittedMediaParts: 2,
      },
    });
    expect(execution.media).toBeUndefined();
    expect(mediaAdmission.snapshot()).toMatchObject({ admittedParts: 0, admittedEncodedBytes: 0 });
  });

  it("drops screenshot bytes from untyped providers with missing or malformed MIME metadata", async () => {
    const screenshots = [
      { screenshot: "MISSING_MIME_SCREENSHOT_SECRET" },
      {
        screenshot: "MALFORMED_MIME_SCREENSHOT_SECRET",
        screenshotMimeType: "image/png;data:image/png;base64,MALFORMED_MIME_SECRET"
      }
    ];
    let index = 0;
    const provider = {
      async open() { return result("open", "Opened"); },
      async click() { return result("click", "Clicked"); },
      async type() { return result("type", "Typed"); },
      async snapshot() {
        const screenshot = screenshots[index++]!;
        return {
          ...result("snapshot", "Text survives invalid screenshot metadata"),
          ...screenshot,
          screenshotBytes: screenshot.screenshot.length,
        } as never;
      },
    };
    const registry = createBrowserToolsForProvider(provider).reduce(
      (current, tool) => current.register(tool),
      new ToolRegistry(),
    );

    for (let attempt = 0; attempt < screenshots.length; attempt += 1) {
      const execution = await registry.execute(
        "browser_snapshot",
        { callId: `invalid-mime-${attempt}`, includeScreenshot: true },
        toolContext(),
      );
      expect(execution).toMatchObject({
        ok: true,
        content: {
          textPreview: "Text survives invalid screenshot metadata",
          screenshotDeliveredAsMedia: false,
          screenshotMediaOmitted: true,
          screenshotMediaOmissionReason: "invalid_media_type",
        },
      });
      expect(execution.content).not.toHaveProperty("screenshot");
      expect(execution.content).not.toHaveProperty("screenshotMimeType");
      expect(execution.media).toBeUndefined();
      expect(JSON.stringify(execution)).not.toContain("MISSING_MIME_SCREENSHOT_SECRET");
      expect(JSON.stringify(execution)).not.toContain("MALFORMED_MIME_SCREENSHOT_SECRET");
      expect(JSON.stringify(execution)).not.toContain("MALFORMED_MIME_SECRET");
    }
  });

  it("routes scroll/press_key/hover/select/wait/navigate to the injected provider", async () => {
    const calls: string[] = [];
    const provider = {
      async open() { return result("open", "Opened"); },
      async click() { return result("click", "Clicked"); },
      async type() { return result("type", "Typed"); },
      async snapshot(input: JsonObject) {
        calls.push(`snapshot:${String((input as JsonObject).action ?? "snapshot")}`);
        return result("snapshot", "Snapped");
      },
      async scroll(input: JsonObject) {
        calls.push(`scroll:${String(input.direction ?? "down")}`);
        return result("snapshot", "Scrolled");
      },
      async pressKey(input: JsonObject) {
        calls.push(`press:${String(input.key)}`);
        return result("snapshot", "Pressed");
      },
      async hover(input: JsonObject) {
        calls.push(`hover:${String(input.selector ?? input.text)}`);
        return result("snapshot", "Hovered");
      },
      async selectOption(input: JsonObject) {
        calls.push(`select:${String(input.selector)}=${String(input.value ?? input.label)}`);
        return result("snapshot", "Selected");
      },
      async waitFor(input: JsonObject) {
        calls.push(`wait:${String(input.selector ?? input.ms)}`);
        return result("snapshot", "Waited");
      },
      async navigate(input: JsonObject) {
        calls.push(`navigate:${String(input.direction)}`);
        return result("snapshot", "Navigated");
      }
    };
    const registry = createBrowserToolsForProvider(provider).reduce((current, tool) => current.register(tool), new ToolRegistry());
    const context = toolContext();

    await expect(registry.execute("browser_scroll", { direction: "bottom" }, context)).resolves.toMatchObject({ ok: true });
    await expect(registry.execute("browser_press_key", { key: "Enter" }, context)).resolves.toMatchObject({ ok: true });
    await expect(registry.execute("browser_hover", { selector: "#menu" }, context)).resolves.toMatchObject({ ok: true });
    await expect(registry.execute("browser_select", { selector: "#country", value: "IN" }, context)).resolves.toMatchObject({ ok: true });
    await expect(registry.execute("browser_wait", { selector: "#ready" }, context)).resolves.toMatchObject({ ok: true });
    await expect(registry.execute("browser_navigate", { direction: "back" }, context)).resolves.toMatchObject({ ok: true });

    expect(calls).toEqual([
      "scroll:bottom",
      "press:Enter",
      "hover:#menu",
      "select:#country=IN",
      "wait:#ready",
      "navigate:back"
    ]);
  });

  it("bounds fixed waits while leaving selector waits available", async () => {
    const registry = registerOmegaBrowserTools(new ToolRegistry(), { screenshot: false });
    const schema = registry.schemas(["browser_wait"])[0]!.inputSchema;
    expect(schema.properties?.ms).toMatchObject({
      minimum: 0,
      maximum: OMEGA_BROWSER_MAX_FIXED_WAIT_MS,
    });

    const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
    await expect(provider.waitFor({ ms: OMEGA_BROWSER_MAX_FIXED_WAIT_MS + 1 })).rejects.toThrow(
      /fixed delays must be between 0 and 10000ms/u,
    );
    await provider.close();
  });

  it("keeps browser read-only semantics distinct from shared-page execution ordering", () => {
    const registry = registerOmegaBrowserTools(new ToolRegistry(), { screenshot: false });
    const readOnly = ["browser_open", "browser_snapshot", "browser_dom_query", "browser_table_aggregate", "browser_links", "browser_scroll", "browser_hover", "browser_wait"];
    const acting = ["browser_click", "browser_type", "browser_fill_form", "browser_press_key", "browser_select", "browser_navigate", "browser_read_record"];
    for (const name of readOnly) {
      expect(registry.schemas([name])[0]!.metadata?.annotations).toMatchObject({ readOnly: true });
    }
    for (const name of acting) {
      expect(registry.schemas([name])[0]!.metadata?.annotations).toMatchObject({ readOnly: false, destructive: true });
    }
  });

  it("marks every shared-page browser tool as a serial execution-order barrier", () => {
    const registry = registerOmegaBrowserTools(new ToolRegistry(), { screenshot: false });

    for (const schema of registry.schemas()) {
      expect(schema.name).toMatch(/^browser_/);
      expect(schema.metadata?.annotations).toMatchObject({
        metadata: {
          [OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY]: OMEGA_TOOL_EXECUTION_ORDER_SERIAL
        }
      });
    }
  });

  it("fails closed under permission enforcement before browser execution", async () => {
    let executed = 0;
    const store = new InMemoryPermissionStore();
    const controller = new PermissionController(store);
    const provider = {
      async open() {
        executed += 1;
        return result("open", "Opened");
      },
      async click() {
        executed += 1;
        return result("click", "Clicked");
      },
      async type() {
        executed += 1;
        return result("type", "Typed");
      },
      async snapshot() {
        executed += 1;
        return result("snapshot", "Snapshot");
      }
    };
    const tool = createBrowserToolsForProvider(provider, {
      permissionController: controller,
      permissionEnforcement: { mode: "all-permissions" }
    }).find((item) => item.name === "browser_open")!;

    await expect(tool.execute({ url: "https://example.test" }, toolContext())).rejects.toMatchObject({
      name: "ToolPermissionRequiredError"
    });
    expect(executed).toBe(0);
    const queued = await store.listRequests({ status: "pending", toolName: "browser_open" });
    expect(queued[0]).toMatchObject({
      toolName: "browser_open",
      permissions: [expect.objectContaining({ id: "browser.control" })]
    });
  });

  it.runIf(process.env.OMEGA_BROWSER_TOOLS_REAL === "1")("navigates, types, clicks, and snapshots a real headless fixture", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({
      screenshot: false
    });
    try {
      const open = await provider.open({
        url: "data:text/html,<title>Omega Browser Fixture</title><label for=q>Query</label><input id=q><label for=secret>Password</label><input id=secret type=password value=HIDDEN_ARIA_SECRET><button id=go onclick=\"document.body.dataset.clicked=document.getElementById('q').value;document.getElementById('out').textContent='done '+document.body.dataset.clicked\">Go</button><div id=out></div>"
      });
      expect(open).toMatchObject({
        action: "open",
        title: "Omega Browser Fixture"
      });
      expect(open.accessibilitySnapshot).toContain('textbox "Query"');
      expect(open.accessibilitySnapshot).not.toContain("HIDDEN_ARIA_SECRET");
      const queryRef = /textbox "Query"[^\n]*\[ref=([^\]]+)\]/u.exec(open.accessibilitySnapshot ?? "")?.[1];
      const goRef = /button "Go"[^\n]*\[ref=([^\]]+)\]/u.exec(open.accessibilitySnapshot ?? "")?.[1];
      expect(queryRef).toBeTruthy();
      expect(goRef).toBeTruthy();

      const queried = await provider.domQuery({
        selector: "button",
        fields: [
          { name: "label", source: "text" },
          { name: "id", source: "id" },
        ],
      });
      expect(queried).toMatchObject({
        protocol: "omega-browser-dom-query/v0",
        complete: true,
        matchedRows: 1,
        returnedRows: 1,
        rows: [{ label: ["Go"], id: ["go"] }],
      });

      const typed = await provider.type({ ref: queryRef!, text: "omega" });
      const currentGoRef = /button "Go"[^\n]*\[ref=([^\]]+)\]/u.exec(typed.accessibilitySnapshot ?? "")?.[1];
      expect(currentGoRef).toBeTruthy();
      await expect(provider.click({ ref: goRef! })).rejects.toThrow(/stale or was not exposed by the latest accessibility snapshot/u);
      await provider.click({ ref: currentGoRef! });
      const snapshot = await provider.snapshot({ action: "snapshot" });

      expect(snapshot.textPreview).toContain("done omega");
    } finally {
      await provider.close();
    }
  });

  it.runIf(process.env.OMEGA_BROWSER_TOOLS_REAL === "1")("lets an explicit screenshot request override a disabled provider default", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({
      headless: true,
      screenshot: false,
      screenshotFullPage: false,
    });
    try {
      const defaultSnapshot = await provider.open({
        url: "data:text/html,<title>Screenshot override</title><main>Visible text</main>",
      });
      expect(defaultSnapshot).not.toHaveProperty("screenshot");
      expect(defaultSnapshot).not.toHaveProperty("screenshotMimeType");
      expect(defaultSnapshot).not.toHaveProperty("screenshotBytes");

      const explicitlyDisabled = await provider.snapshot({
        action: "snapshot",
        includeScreenshot: false,
      });
      expect(explicitlyDisabled).not.toHaveProperty("screenshot");
      expect(explicitlyDisabled).not.toHaveProperty("screenshotMimeType");
      expect(explicitlyDisabled).not.toHaveProperty("screenshotBytes");

      const explicitlyEnabled = await provider.snapshot({
        action: "snapshot",
        includeScreenshot: true,
      });
      expect(explicitlyEnabled).toMatchObject({
        screenshotMimeType: "image/png",
        screenshotBytes: expect.any(Number),
      });
      expect(explicitlyEnabled.screenshot).toMatch(/^iVBORw0KGgo/u);
      expect(explicitlyEnabled.screenshotBytes).toBeGreaterThan(8);
    } finally {
      await provider.close();
    }
  });

  it.runIf(process.env.OMEGA_BROWSER_TOOLS_REAL === "1")("blocks same-URL reopen loops only after semantic repetition", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
    const url = "data:text/html,<title>Loop guard</title><button onclick=\"document.body.append(' changed')\">Change</button>";
    try {
      await provider.open({ url });
      await provider.snapshot({ action: "snapshot" });
      const repeated = await provider.snapshot({ action: "snapshot" });
      expect(repeated.progressGuard).toMatchObject({ status: "repeated-semantic-state" });

      await expect(provider.open({ url })).rejects.toThrow(/blocked reopening the current URL/u);

      await provider.click({ role: "button", name: "Change" });
      await expect(provider.open({ url })).resolves.toMatchObject({ action: "open", title: "Loop guard" });
    } finally {
      await provider.close();
    }
  });

  it.runIf(process.env.OMEGA_BROWSER_TOOLS_REAL === "1")("does not reuse a cold fallback page across A to B to A session rebinds", async () => {
    const resolved: string[] = [];
    const provider = createOmegaPlaywrightBrowserToolsProvider({
      screenshot: false,
      containerResolver: {
        async resolve(sessionId) {
          resolved.push(sessionId);
          return undefined;
        },
        peek() {
          return undefined;
        },
      },
    });
    try {
      provider.bindSession("session-a");
      await provider.open({ url: "data:text/html,<title>Session A</title><main>A_ONLY</main>" });

      provider.bindSession("session-b");
      const freshB = await provider.snapshot({ action: "snapshot" });
      expect(freshB.url).toBe("about:blank");
      expect(freshB.textPreview).not.toContain("A_ONLY");
      await provider.open({ url: "data:text/html,<title>Session B</title><main>B_ONLY</main>" });

      provider.bindSession("session-a");
      const freshA = await provider.snapshot({ action: "snapshot" });
      expect(freshA.url).toBe("about:blank");
      expect(freshA.textPreview).not.toContain("B_ONLY");
      expect(resolved.filter((sessionId, index) => index === 0 || sessionId !== resolved[index - 1])).toEqual([
        "session-a",
        "session-b",
        "session-a",
      ]);
    } finally {
      await provider.close();
    }
  });

  // ── Regression: browser_wait must match text the way every other browser tool does ────────────────────
  // MEASURED DEFECT (10k campaign): `exact` defaulted to TRUE, which in Playwright means the target must be
  // the element's ENTIRE text. Real pages put the phrase you are waiting for INSIDE a longer block, so
  // `browser_wait {text}` timed out on text that was visibly on the page and the agent concluded the site had
  // not loaded — five of the nine surfaced webvoyager failures were a timed-out `browser_wait`.
  it.runIf(process.env.OMEGA_BROWSER_TOOLS_REAL === "1")("waits for visible text that is part of a longer block, as Playwright and @playwright/mcp do", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
    try {
      await provider.open({
        url: "data:text/html,<title>Longer block</title>" +
          "<p id=block>example.test<br>Loading the requested report<br>Please stand by.</p>",
      });

      // The phrase is on the page but is NOT the whole element's text. This timed out before the fix.
      const waited = await provider.waitFor({ text: "Loading the requested report", timeoutMs: 2_000 });
      expect(waited.action).toBe("wait");
      // Case-insensitive, like Playwright's own default.
      await provider.waitFor({ text: "loading the requested REPORT", timeoutMs: 2_000 });
      // `exact` remains available as an explicit opt-in for whole-text equality.
      await expect(provider.waitFor({ text: "Loading the requested report", exact: true, timeoutMs: 750 }))
        .rejects.toThrow(/Timeout/i);
    } finally {
      await provider.close();
    }
  });

  // ── Regression: an anti-bot interstitial is reported as such, not as the site's content ────────────────
  // MEASURED DEFECT: the agent read a challenge page's copy as the answer ("blocked by its Cloudflare
  // security verification page") and reported a live site as unavailable. The notice is machine-readable so
  // the distinction survives into the model's context instead of living only in prose.
  it.runIf(process.env.OMEGA_BROWSER_TOOLS_REAL === "1")("flags a rendered anti-bot interstitial on the snapshot", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
    try {
      const blocked = await provider.open({
        url: "data:text/html,<title>Just a moment...</title>" +
          "<h1>example.test</h1><p>Performing security verification</p>" +
          "<p>This website is using a security service to protect itself.</p>",
      });
      expect(blocked.challengeNotice).toMatchObject({ status: "anti-bot-challenge", vendor: "cloudflare", selfClearing: true });
      expect(blocked.evidence).toMatchObject({ antiBotChallenge: "cloudflare" });

      const ordinary = await provider.open({
        url: "data:text/html,<title>Report</title><p>Quarterly revenue was 12.4 million.</p>",
      });
      expect(ordinary.challengeNotice).toBeUndefined();
    } finally {
      await provider.close();
    }
  });

  it.runIf(process.env.OMEGA_BROWSER_TOOLS_REAL === "1")("rejects a common cookie wall only when dismissConsent is opted in", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
    try {
      const result = await provider.open({
        url: "data:text/html,<title>Consent</title><div role=dialog>Cookie settings<button id=reject onclick=\"this.parentElement.remove()\">Reject non-essential</button></div><main>Article body</main>",
        dismissConsent: true,
      });
      expect(result.textPreview).toContain("Article body");
      expect(result.textPreview).not.toContain("Cookie settings");
    } finally {
      await provider.close();
    }
  });

  it.runIf(process.env.OMEGA_BROWSER_TOOLS_REAL === "1")("really executes scroll/press_key/hover/select/wait/navigate against a live page", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
    try {
      await provider.open({
        url:
          "data:text/html,<title>Acts</title>" +
          "<select id=sel><option value=a>A</option><option value=b>B</option></select>" +
          "<input class=input-copy hidden><input id=inp class=input-copy>" +
          "<table class=grid hidden><tr><td>template</td></tr></table><table class=grid><tr><td>live</td></tr></table>" +
          "<div id=async></div><div id=tall style='height:3000px'></div><div id=bottom>BOTTOM</div>" +
          "<script>document.getElementById('inp').addEventListener('keydown',e=>{if(e.key==='Enter')document.title='pressed'});" +
          "document.getElementById('sel').addEventListener('change',e=>document.title='sel:'+e.target.value);setTimeout(()=>document.getElementById('async').textContent='Ready',100)</script>"
      });

      // Each real Playwright call below throws if its signature/args are wrong (e.g. an invalid waitFor
      // `state`, a bad selectOption target). Reaching the assertions is itself the real-path proof.
      await provider.waitFor({ selector: "table.grid", state: "visible", timeoutMs: 500 });
      await provider.waitFor({ text: "Ready", timeoutMs: 500 });
      await provider.waitFor({ selector: "table.grid", text: "Ready", timeoutMs: 500 });
      await provider.waitFor({ selector: "#sel", state: "visible" }); // valid Playwright state
      await provider.selectOption({ selector: "#sel", value: "b" });  // change handler set title to "sel:b"
      await provider.hover({ selector: ".input-copy" });
      await provider.click({ selector: ".input-copy" });
      await provider.pressKey({ key: "Enter" });                      // keydown handler set title to "pressed"
      await provider.scroll({ direction: "bottom" });
      await provider.scroll({ selector: "#bottom" });

      // Before reload, both handlers fired (select → "sel:b", then Enter → "pressed"); snapshot the live title.
      const before = await provider.snapshot({ action: "snapshot", includeHtml: false });
      expect(before.title).toBe("pressed");

      const navigated = await provider.navigate({ direction: "reload" });
      expect(navigated.action).toBe("navigate");
      expect(provider.currentUrl()).toContain("data:text/html");
    } finally {
      await provider.close();
    }
  });

  it.runIf(process.env.OMEGA_BROWSER_TOOLS_REAL === "1")("rewinds from page 2 and aggregates all 308 rows of a live semantic data grid", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
    const fixture = [
      "<title>Paginated orders</title>",
      '<div id=pageStatus></div>',
      "<table id=grid style=display:none><thead><tr><th>Period</th><th>Customer</th><th>Orders</th></tr></thead><tbody id=rows></tbody></table>",
      '<button id=previous aria-label="Previous Page">Previous</button>',
      '<button id=next aria-label="Next Page">Next</button>',
      "<script>",
      "const allRows=Array.from({length:308},(_,index)=>['period-'+String(index+1).padStart(3,'0'),index%2===0?'Alice':'Bob','1']);",
      "const pages=[allRows.slice(0,200),allRows.slice(200)];let page=1;",
      "function render(){const start=page===0?0:200;rows.innerHTML=pages[page].map(row=>'<tr>'+row.map(cell=>'<td>'+cell+'</td>').join('')+'</tr>').join('');pageStatus.textContent=(start+1)+'-'+(start+pages[page].length)+' of 308 Page '+(page+1)+' of 2 308 records found';previous.disabled=page===0;next.disabled=page===pages.length-1;}",
      "previous.onclick=()=>{page-=1;render()};next.onclick=()=>{page+=1;render()};render();setTimeout(()=>grid.style.display='table',100);",
      "</script>",
    ].join("");
    try {
      await provider.open({ url: `data:text/html,${encodeURIComponent(fixture)}` });

      const result = await provider.aggregateTable({
        groupByColumn: "Customer",
        valueColumn: "Orders",
      });

      expect(result).toMatchObject({
        complete: true,
        tableComplete: true,
        pagesScanned: 2,
        rowsScanned: 308,
        pageScope: { complete: true, startedAtBeginning: true, datasetRowsReported: 308 },
        groups: [
          { key: "Alice", value: 154, rowCount: 154 },
          { key: "Bob", value: 154, rowCount: 154 },
        ],
      });
    } finally {
      await provider.close();
    }
  });

  it.runIf(process.env.OMEGA_BROWSER_TOOLS_REAL === "1")("fills, verifies, and submits a multi-field live form", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
    const fixture = [
      "<title>Report form</title>",
      '<label for=from>From</label><input id=from value="">',
      '<label for=group>Group by</label><select id=group><option>Day</option><option>Year</option></select>',
      '<label for=archived>Include archived</label><input id=archived type=checkbox>',
      '<button id=refresh type=button>Refresh</button><div id=out></div>',
      "<script>group.onchange=()=>{from.value=''};refresh.onclick=()=>{out.textContent='submitted:'+group.selectedOptions[0].label+':'+archived.checked}</script>",
    ].join("");
    try {
      await provider.open({ url: `data:text/html,${encodeURIComponent(fixture)}` });

      await expect(provider.fillForm({
        fields: [
          { label: "From", type: "text", value: "01/01/1970" },
          { label: "Group by", type: "select", value: "Year" },
        ],
      })).rejects.toThrow(/changed before submission/u);

      const result = await provider.fillForm({
        fields: [
          { label: "Group by", type: "select", value: "Year" },
          { label: "From", type: "text", value: "01/01/1970" },
          { label: "Include archived", type: "checkbox", value: true },
        ],
        submit: { role: "button", name: "Refresh" },
      });

      expect(result).toMatchObject({ action: "fill_form" });
      expect(result.textPreview).toContain("submitted:Year:true");
      expect(result.accessibilitySnapshot).not.toContain("01/01/1970");
    } finally {
      await provider.close();
    }
  });

  describe.runIf(process.env.OMEGA_BROWSER_TOOLS_REAL === "1")("a3-agent-browser-05 contenteditable form verification", () => {
    it.each(["Hello from Omega", "First line\nSecond line", ""])("fills and submits native controls and a rich-text message %j", async (message) => {
      const provider = createOmegaPlaywrightBrowserToolsProvider({ confirmConsequential: async () => true, screenshot: false });
      const fixture = [
        "<title>Compose message</title>",
        '<label for=subject>Subject</label><input id=subject>',
        '<label for=note>Note</label><textarea id=note></textarea>',
        '<div id=message contenteditable="true" role="textbox" aria-label="Message" style="white-space:pre-wrap;min-height:1em">Draft</div>',
        '<button id=send type=button>Send</button><div id=out>Not submitted</div>',
        // Read the editor's logical empty value, not Chromium's caret-placeholder line break.
        "<script>send.onclick=()=>{const text=message.innerText;const value=text==='\\n'&&message.textContent===''?'':text;out.textContent='sent:'+JSON.stringify(value)+'|'+subject.value+'|'+note.value}</script>",
      ].join("");
      try {
        const opened = await provider.open({ url: `data:text/html,${encodeURIComponent(fixture)}` });
        expect(opened.accessibilitySnapshot).toContain('textbox "Message"');
        const fill = createBrowserToolsForProvider(provider).find((tool) => tool.name === "browser_fill_form")!;

        const result = await fill.execute({
          fields: [
            { label: "Subject", type: "text", value: "Test subject" },
            { label: "Note", type: "text", value: "Test note" },
            { role: "textbox", name: "Message", type: "text", value: message },
          ],
          submit: { role: "button", name: "Send" },
        }, toolContext());

        expect(result).toMatchObject({
          action: "fill_form",
          textPreview: expect.stringContaining(`sent:${JSON.stringify(message)}|Test subject|Test note`),
        });
      } finally {
        await provider.close();
      }
    });

    it("does not treat whitespace inserted by the application as an empty editor", async () => {
      const provider = createOmegaPlaywrightBrowserToolsProvider({ confirmConsequential: async () => true, screenshot: false });
      const fixture = [
        "<title>Rewritten empty editor</title>",
        '<div id=message contenteditable="true" role="textbox" aria-label="Message" style="white-space:pre-wrap;min-height:1em">Draft</div>',
        '<button id=send type=button>Send</button><div id=out>Not submitted</div>',
        "<script>message.oninput=()=>{message.textContent=' '};send.onclick=()=>{out.textContent='Submitted'}</script>",
      ].join("");
      try {
        await provider.open({ url: `data:text/html,${encodeURIComponent(fixture)}` });
        await expect(provider.fillForm({
          fields: [{ role: "textbox", name: "Message", type: "text", value: "" }],
          submit: { role: "button", name: "Send" },
        })).rejects.toThrow(/could not verify field 1 .*after applying it/u);
        expect((await provider.snapshot()).textPreview).toContain("Not submitted");
      } finally {
        await provider.close();
      }
    });

    it("rechecks rich-text contents after dependent controls change them and does not submit", async () => {
      const provider = createOmegaPlaywrightBrowserToolsProvider({ confirmConsequential: async () => true, screenshot: false });
      const fixture = [
        "<title>Dependent editor</title>",
        '<div id=message contenteditable="true" role="textbox" aria-label="Message">Draft</div>',
        '<label for=template>Template</label><select id=template><option>Original</option><option>Replacement</option></select>',
        '<button id=send type=button>Send</button><div id=out>Not submitted</div>',
        "<script>template.onchange=()=>{message.innerText='Template changed'};send.onclick=()=>{out.textContent='Submitted'}</script>",
      ].join("");
      try {
        await provider.open({ url: `data:text/html,${encodeURIComponent(fixture)}` });
        await expect(provider.fillForm({
          fields: [
            { role: "textbox", name: "Message", type: "text", value: "Requested message" },
            { label: "Template", type: "select", value: "Replacement" },
          ],
          submit: { role: "button", name: "Send" },
        })).rejects.toThrow(/field 1 .*changed before submission/u);
        const snapshot = await provider.snapshot({ action: "snapshot" });
        expect(snapshot.textPreview).toContain("Not submitted");
        expect(snapshot.textPreview).toContain("Template changed");
      } finally {
        await provider.close();
      }
    });

    it("distinguishes a post-mutation verification failure from a failed fill", async () => {
      const provider = createOmegaPlaywrightBrowserToolsProvider({ confirmConsequential: async () => true, screenshot: false });
      const fixture = [
        "<title>Rewritten field</title>",
        '<label for=message>Message</label><input id=message>',
        '<button id=send type=button>Send</button><div id=out>Not submitted</div><output id=observed></output>',
        "<script>message.oninput=()=>{message.value=message.value.toUpperCase();observed.textContent=message.value};send.onclick=()=>{out.textContent='Submitted'}</script>",
      ].join("");
      try {
        await provider.open({ url: `data:text/html,${encodeURIComponent(fixture)}` });
        await expect(provider.fillForm({
          fields: [{ label: "Message", type: "text", value: "requested message" }],
          submit: { role: "button", name: "Send" },
        })).rejects.toThrow(/could not verify field 1 .*after applying it/u);
        const snapshot = await provider.snapshot({ action: "snapshot" });
        expect(snapshot.textPreview).toContain("REQUESTED MESSAGE");
        expect(snapshot.textPreview).toContain("Not submitted");
      } finally {
        await provider.close();
      }
    });
  });

  // MEASURED across the 51 browser-enabled captures of the corpus-10k campaign: `browser_wait` failed
  // on 11 of 21 distinct calls (52%), `browser_hover` on 5 of 16, `browser_type` on 5 of 34. Every
  // one reached the model as "Tool browser_wait couldn't complete. [TUI-TOOL-001] Check the
  // connection and configuration, then retry." — advice that was not just unhelpful but wrong, since
  // the connection was fine and one selector simply had not matched. `wait · body`, `wait · h1` and
  // `wait · main` all died with nothing the model could act on.
  it("tells the model where the browser is and what to target when an interaction fails", async () => {
    const provider = {
      open: async () => ({ action: "open" }) as never,
      click: async () => ({ action: "click" }) as never,
      type: async () => ({ action: "type" }) as never,
      snapshot: async () => ({ action: "snapshot" }) as never,
      scroll: async () => ({ action: "scroll" }) as never,
      pressKey: async () => ({ action: "press" }) as never,
      hover: async () => ({ action: "hover" }) as never,
      selectOption: async () => ({ action: "select" }) as never,
      navigate: async () => ({ action: "navigate" }) as never,
      waitFor: async () => { throw new Error("locator.waitFor: Timeout 10000ms exceeded."); },
      interactionRecoveryContext: async () =>
        "The browser is on https://shop.test/admin — Dashboard. Visible, enabled controls you can target instead: "
        + "#search (Search); button.apply (Apply Filters). Re-target using one of these, or take a fresh browser_snapshot if none of them is the right one.",
    };
    const registry = createBrowserToolsForProvider(provider).reduce((current, tool) => current.register(tool), new ToolRegistry());

    const result = await registry.execute("browser_wait", { selector: "body" }, toolContext());

    expect(result.ok).toBe(false);
    const message = String(result.error ?? result.content ?? "");
    // The original cause is preserved verbatim — the enrichment is additive, never a replacement.
    expect(message).toContain("Timeout 10000ms exceeded");
    // ...and the model now has the two facts it needs to choose differently.
    expect(message).toContain("https://shop.test/admin");
    expect(message).toContain("#search (Search)");
  });

  it("leaves a typed provider error alone, since it already states its own remedy", async () => {
    const provider = {
      open: async () => ({ action: "open" }) as never,
      click: async () => { throw new Error(`${OMEGA_BROWSER_STALE_REF_ERROR_MARKER} browser_click ref s1_e2 is stale. Take a fresh accessibility snapshot.`); },
      type: async () => ({ action: "type" }) as never,
      snapshot: async () => ({ action: "snapshot" }) as never,
      scroll: async () => ({ action: "scroll" }) as never,
      pressKey: async () => ({ action: "press" }) as never,
      hover: async () => ({ action: "hover" }) as never,
      selectOption: async () => ({ action: "select" }) as never,
      waitFor: async () => ({ action: "wait" }) as never,
      navigate: async () => ({ action: "navigate" }) as never,
      interactionRecoveryContext: async () => "The browser is on https://shop.test/admin.",
    };
    const registry = createBrowserToolsForProvider(provider).reduce((current, tool) => current.register(tool), new ToolRegistry());

    const result = await registry.execute("browser_click", { ref: "s1_e2" }, toolContext());

    const message = String(result.error ?? result.content ?? "");
    expect(message).toContain("is stale");
    // Appending page context here would bury the precise instruction the typed error already carries.
    expect(message).not.toContain("The browser is on");
  });

  it.each(["browser_open", "browser_click", "browser_fill_form"])("a3-agent-browser-06 preserves the structured origin denial from %s", async (toolName) => {
    const error = new BrowserOriginPolicyError({
      protocol: "omega-browser-origin-policy-denial/v1",
      code: "browser_origin_not_allowed",
      phase: toolName === "browser_open" ? "preflight" : "route",
      allowedOrigins: ["https://allowed.test"],
      targetOrigin: "https://denied.test",
      resourceType: "document",
      sessionId: "session_browser_tools",
    });
    let recoveryCalls = 0;
    const provider = {
      open: async () => { throw error; },
      click: async () => { throw error; },
      fillForm: async () => { throw error; },
      type: async () => ({ action: "type" }) as never,
      snapshot: async () => ({ action: "snapshot" }) as never,
      scroll: async () => ({ action: "scroll" }) as never,
      pressKey: async () => ({ action: "press" }) as never,
      hover: async () => ({ action: "hover" }) as never,
      selectOption: async () => ({ action: "select" }) as never,
      waitFor: async () => ({ action: "wait" }) as never,
      navigate: async () => ({ action: "navigate" }) as never,
      interactionRecoveryContext: async () => {
        recoveryCalls += 1;
        return "Re-target using another control, or take a fresh browser_snapshot.";
      },
    };
    const tool = createBrowserToolsForProvider(provider).find((candidate) => candidate.name === toolName)!;
    const input: JsonObject = toolName === "browser_open" ? { url: "https://denied.test" }
      : toolName === "browser_click" ? { role: "link", name: "External site" }
      : { fields: [{ label: "Message", type: "text", value: "Hello" }], submit: { role: "button", name: "Send" } };

    // Call the actual tool adapter, where the managed wrapper receives the rejected error.
    const pending = tool.execute(input, toolContext());
    await expect(pending).rejects.toMatchObject({
      name: "BrowserOriginPolicyError",
      code: "browser_origin_not_allowed",
      denial: {
        protocol: "omega-browser-origin-policy-denial/v1",
        allowedOrigins: ["https://allowed.test"],
        targetOrigin: "https://denied.test",
        sessionId: "session_browser_tools",
      },
    });
    await expect(pending).rejects.toBe(error);
    expect(recoveryCalls).toBe(0);
  });

  it("never lets the diagnostic replace or swallow the failure it describes", async () => {
    const provider = {
      open: async () => ({ action: "open" }) as never,
      click: async () => ({ action: "click" }) as never,
      type: async () => ({ action: "type" }) as never,
      snapshot: async () => ({ action: "snapshot" }) as never,
      scroll: async () => ({ action: "scroll" }) as never,
      pressKey: async () => ({ action: "press" }) as never,
      hover: async () => { throw new Error("locator.hover: Element is not visible"); },
      selectOption: async () => ({ action: "select" }) as never,
      waitFor: async () => ({ action: "wait" }) as never,
      navigate: async () => ({ action: "navigate" }) as never,
      // A provider whose page is already gone cannot describe it. The original error must survive.
      interactionRecoveryContext: async () => undefined,
    };
    const registry = createBrowserToolsForProvider(provider).reduce((current, tool) => current.register(tool), new ToolRegistry());

    const result = await registry.execute("browser_hover", { selector: ".menu" }, toolContext());

    expect(result.ok).toBe(false);
    expect(String(result.error ?? result.content ?? "")).toContain("Element is not visible");
  });

});

function result(action: "open" | "click" | "type" | "snapshot", textPreview: string): JsonObject {
  return {
    protocol: "omega-browser-tool-result/v0",
    providerId: "fixture",
    action,
    url: "http://fixture.test",
    title: "Fixture",
    textPreview,
    evidence: {
      provider: OMEGA_BROWSER_TOOLS_PROVIDER_PACKAGE_ID
    }
  };
}

function toolContext(): ToolExecutionContext {
  return {
    runId: "run_browser_tools",
    traceId: "trace_browser_tools",
    agent,
    sessionId: "session_browser_tools",
    sandbox: new LocalSandbox("."),
    remember: async (record) =>
      ({
        id: "memory_browser_tools",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        ...record
      }) as MemoryRecord,
    learn: async (_signal: LearningSignal): Promise<LearningItem | undefined> => undefined
  };
}

const agent: AgentSpec = {
  id: "agent_browser_tools",
  name: "Browser Tools Test",
  instructions: "Use the browser safely.",
  model: "test",
  sandbox: { mode: "local" }
};
