import {
  defineTool,
  type JsonValue,
  type ModelProvider,
  type ToolDefinition,
  vizGenerator,
} from "@omega/core";

const VIZ_TOOL_NAME = "create_visualization" as const;
const DEFAULT_OUTPUT_DIRECTORY = "visualizations";
const MAX_PROMPT_LENGTH = 12_000;
const MAX_FILENAME_LENGTH = 120;

type VizFormat = "html" | "svg" | "json";

/** Create the chat tool that turns a brief into a workspace-local, self-contained chart dashboard. */
export function createChatVisualizationTool(provider: ModelProvider): ToolDefinition {
  return defineTool({
    name: VIZ_TOOL_NAME,
    description:
      "Generate a chart or diagram from a natural-language brief using Omega's structured viz generator, " +
      "then save a self-contained HTML dashboard (or SVG/JSON export) inside the active workspace. " +
      "Use this instead of hand-writing plotting scripts. The returned path can be opened from the terminal.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description:
            "What the chart or diagram should show, including data, labels, and desired comparisons.",
          minLength: 1,
          maxLength: MAX_PROMPT_LENGTH,
        },
        format: {
          type: "string",
          enum: ["html", "svg", "json"],
          description: "Export format. Defaults to html, the easiest format to open and inspect.",
        },
        mode: {
          type: "string",
          enum: ["light", "dark"],
          description: "Starting theme for an HTML export.",
        },
        style: {
          type: "string",
          description:
            "Optional visual style hint, such as minimal, presentation-ready, or high contrast.",
          maxLength: 500,
        },
        filename: {
          type: "string",
          description:
            "Optional output filename, without a directory. Defaults to a title-derived filename.",
          maxLength: MAX_FILENAME_LENGTH,
        },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    annotations: {
      title: "Create visualization",
      readOnly: false,
      destructive: false,
      idempotent: false,
      openWorld: false,
      risk: "medium",
      approval: {
        mode: "always",
        reason: "The generated visualization is written into the active workspace.",
      },
      provenance: { kind: "local", source: "@omega/cli/chat/viz-tool" },
    },
    mutating: true,
    async execute(input, context): Promise<JsonValue> {
      const prompt = readString(input.prompt, "prompt", MAX_PROMPT_LENGTH);
      const format = readFormat(input.format);
      const mode = input.mode === "dark" || input.mode === "light" ? input.mode : undefined;
      const style = readOptionalString(input.style, "style", 500);
      const requestedFilename = readFilename(input.filename);
      context.signal?.throwIfAborted();

      const generationInput = {
        prompt,
        ...(mode !== undefined ? { mode } : {}),
        ...(style !== undefined ? { style } : {}),
      };
      const generated = await vizGenerator.generate(generationInput, { gemini: provider });
      context.signal?.throwIfAborted();
      if (format !== "html" && vizGenerator.export === undefined) {
        throw new Error(`The viz generator cannot export ${format}.`);
      }
      const content =
        format === "html"
          ? vizGenerator.render(generated.spec, mode === undefined ? {} : { theme: mode })
          : await vizGenerator.export!(generated.spec, format);
      const bytes =
        typeof content === "string" ? Buffer.byteLength(content, "utf8") : content.bytes.byteLength;
      const extension = format;
      const filename =
        requestedFilename === undefined
          ? `${slug(generated.title)}.${extension}`
          : withExtension(requestedFilename, extension);
      const outputPath = `${DEFAULT_OUTPUT_DIRECTORY}/${filename}`;
      const text = typeof content === "string" ? content : new TextDecoder().decode(content.bytes);
      await context.sandbox.writeFile(outputPath, text);
      return {
        ok: true,
        kind: "viz",
        title: generated.title,
        format,
        path: outputPath,
        open: outputPath,
        bytes,
        message: `Visualization saved to ${outputPath}. Open that file to inspect the generated ${format}.`,
      };
    },
  });
}

function readString(value: JsonValue | undefined, field: string, maxLength: number): string {
  if (typeof value !== "string" || value.trim().length === 0)
    throw new Error(`${field} must be a non-empty string.`);
  if (value.length > maxLength)
    throw new Error(`${field} exceeds the ${maxLength}-character limit.`);
  return value.trim();
}

function readOptionalString(
  value: JsonValue | undefined,
  field: string,
  maxLength: number,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0)
    throw new Error(`${field} must be a non-empty string when provided.`);
  if (value.length > maxLength)
    throw new Error(`${field} exceeds the ${maxLength}-character limit.`);
  return value.trim();
}

function readFilename(value: JsonValue | undefined): string | undefined {
  const filename = readOptionalString(value, "filename", MAX_FILENAME_LENGTH);
  if (filename === undefined) return undefined;
  if (
    filename.includes("/") ||
    filename.includes("\\") ||
    filename.includes("\0") ||
    filename === "." ||
    filename === ".."
  ) {
    throw new Error("filename must be a filename, not a path.");
  }
  return filename;
}

function readFormat(value: JsonValue | undefined): VizFormat {
  return value === undefined
    ? "html"
    : value === "html" || value === "svg" || value === "json"
      ? value
      : (() => {
          throw new Error("format must be one of html, svg, or json.");
        })();
}

function withExtension(filename: string, extension: VizFormat): string {
  const base = filename.replace(/\.(?:html?|svg|json)$/iu, "");
  return `${base || "visualization"}.${extension}`;
}

function slug(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/^-+|-+$/gu, "")
      .slice(0, 80) || "visualization"
  );
}
