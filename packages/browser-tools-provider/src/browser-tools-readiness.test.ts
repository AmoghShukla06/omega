import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { browserToolsReadiness, chromiumSandboxArgs } from "./index.js";

const missing = (): never => {
  throw Object.assign(new Error("nope"), { code: "MODULE_NOT_FOUND" });
};

describe("browserToolsReadiness: what omega doctor reports for the browser tools", () => {
  it("disables Chromium's user namespace sandbox only for root launches", () => {
    expect(chromiumSandboxArgs(1000)).toEqual([]);
    expect(chromiumSandboxArgs(undefined)).toEqual([]);
    expect(chromiumSandboxArgs(0)).toEqual(["--no-sandbox", "--disable-setuid-sandbox"]);
  });

  it("loads the real playwright package from this module, at the version the tools are built against", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      dependencies: Record<string, string>;
    };
    expect(browserToolsReadiness().playwrightVersion).toBe(pkg.dependencies["playwright"]);
  });

  it("reports playwright's Chromium only when it is on disk", () => {
    const fake = {
      chromium: { executablePath: () => "/cache/ms-playwright/chromium-1259/chrome" },
    };
    const resolve = (id: string): unknown => {
      if (id === "playwright") return fake;
      if (id === "playwright/package.json") return { version: "1.65.1" };
      throw new Error(`unexpected ${id}`);
    };
    expect(
      browserToolsReadiness({
        resolve,
        exists: (file) => file.startsWith("/cache/"),
        platform: "linux",
      }),
    ).toEqual({
      playwrightVersion: "1.65.1",
      chromiumExecutable: "/cache/ms-playwright/chromium-1259/chrome",
    });
    expect(browserToolsReadiness({ resolve, exists: () => false, platform: "linux" })).toEqual({
      playwrightVersion: "1.65.1",
    });
  });

  it("without the package, still names a system browser the tools accept", () => {
    expect(
      browserToolsReadiness({
        resolve: missing,
        exists: (file) => file === "/usr/bin/chromium",
        platform: "linux",
      }),
    ).toEqual({ systemBrowser: "/usr/bin/chromium" });
    expect(
      browserToolsReadiness({ resolve: missing, exists: () => false, platform: "linux" }),
    ).toEqual({});
  });

  it("finds Edge on Windows under the same roots the tools search", () => {
    const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    expect(
      browserToolsReadiness({
        resolve: missing,
        exists: (file) => file === edge,
        platform: "win32",
        env: { "PROGRAMFILES(X86)": "C:\\Program Files (x86)" },
      }),
    ).toEqual({ systemBrowser: edge });
    expect(
      browserToolsReadiness({ resolve: missing, exists: () => true, platform: "win32", env: {} }),
    ).toEqual({});
  });

  it("never throws when playwright's executablePath does", () => {
    const resolve = (id: string): unknown =>
      id === "playwright"
        ? {
            chromium: {
              executablePath: () => {
                throw new Error("no registry");
              },
            },
          }
        : { version: "1.65.1" };
    expect(browserToolsReadiness({ resolve, exists: () => true, platform: "linux" })).toMatchObject(
      { playwrightVersion: "1.65.1" },
    );
    expect(
      browserToolsReadiness({ resolve, exists: () => true, platform: "linux" }).chromiumExecutable,
    ).toBeUndefined();
  });
});
