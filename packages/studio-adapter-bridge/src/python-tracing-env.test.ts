import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { bridgeEnvironment, bridgeVariableProblem } from "./process.js";

const names = [
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_HEADERS",
  "OTEL_PYTHON_PYDANTIC_AI_INSTRUMENTATION_ENABLED",
];

describe("Pydantic OTLP environment boundary", () => {
  it("forwards endpoint, headers and opt-out only by explicit name", () => {
    const source = Object.fromEntries(names.map((name) => [name, "synthetic-only"]));
    const connection = { port: 12345, token: "synthetic-loopback" };
    const command = { argv: ["python3"], cwd: "/project", env: [] as string[] };
    const hidden = bridgeEnvironment(command, source, connection, "/data");
    for (const name of names) expect(hidden[name]).toBeUndefined();
    const passed = bridgeEnvironment({ ...command, env: names }, source, connection, "/data");
    for (const name of names) {
      expect(bridgeVariableProblem(name)).toBeUndefined();
      expect(passed[name]).toBe("synthetic-only");
    }
    expect(bridgeVariableProblem("FI_API_KEY")).toBeDefined();
    expect(bridgeVariableProblem("OMEGA_SECRET")).toBeDefined();
    expect(hidden.FI_API_KEY).toBeUndefined();
  });

  it("binds the installed helper and explicit runtime instrumentor pin", async () => {
    const source = new URL("../../../sdks/python/omega_bridge/", import.meta.url);
    const dist = new URL("../dist/omega_bridge/", import.meta.url);
    const helper = await readFile(new URL("_tracing.py", source), "utf8").catch(() => "");
    expect(helper, "packaged lazy tracing helper exists").toContain("PydanticAIInstrumentor");
    expect(await readFile(new URL("_tracing.py", dist), "utf8")).toBe(helper);
    const requirements = await readFile(new URL("requirements-tracing.txt", source), "utf8");
    expect(requirements.split("\n")).toContain("traceai-pydantic-ai==0.2.0");
    expect(await readFile(new URL("requirements-tracing.txt", dist), "utf8")).toBe(requirements);
  });
});
