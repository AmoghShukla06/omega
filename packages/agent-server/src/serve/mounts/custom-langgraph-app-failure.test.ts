import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ASGI_LAUNCHER_MISSING_MESSAGE } from "@omega/studio-adapter-bridge";
import { langGraphApp, langGraphAppFailure } from "./custom-langgraph-app.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("langgraph.json http.app selector and startup error handling", () => {
  it("resolves nested ./src/webapp.py:app without requiring src/__init__.py", () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-lg-app-select-")));
    dirs.push(root);
    mkdirSync(path.join(root, "src"), { recursive: true });
    writeFileSync(path.join(root, "graph.py"), "graph = None\n");
    writeFileSync(path.join(root, "src", "webapp.py"), "app = None\n");
    writeFileSync(
      path.join(root, "langgraph.json"),
      JSON.stringify({
        graphs: { agent: "./graph.py:graph" },
        http: { app: "./src/webapp.py:app" },
      }),
    );

    const selected = langGraphApp(root, root);
    expect(selected).toBeDefined();
    expect(selected?.asgi).toBe("src.webapp:app");
    expect(selected?.appFile).toBe("./src/webapp.py");
    expect(selected?.selector).toBe("./src/webapp.py:app");
  });

  it("surfaces fixed launcher refusals while keeping arbitrary child errors sanitized", () => {
    const app = {
      asgi: "src.webapp:app",
      prefix: "/" as const,
      authorize: { method: "GET", path: "/studio/v1/info" },
      appFile: "./src/webapp.py",
      selector: "./src/webapp.py:app",
      patterns: [],
      variables: {},
    };

    expect(
      langGraphAppFailure(
        app,
        new Error(ASGI_LAUNCHER_MISSING_MESSAGE),
        ASGI_LAUNCHER_MISSING_MESSAGE,
      ).message,
    ).toBe(
      `langgraph.json http.app ./src/webapp.py:app failed to start: ${ASGI_LAUNCHER_MISSING_MESSAGE}`,
    );
    expect(
      langGraphAppFailure(
        app,
        new Error("ASGI application did not become ready: secret value leaked"),
        "ASGI application failed to start",
      ).message,
    ).toBe(
      "langgraph.json http.app ./src/webapp.py:app failed to start: ASGI application failed to start",
    );
  });
});
