import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { controlPlaneTokenStore } from "./deploy-control-plane-token.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function root() {
  const value = mkdtempSync(path.join(tmpdir(), "ref2203-c-"));
  roots.push(value);
  return value;
}

describe("control-plane token store: one file per canonical origin, ambiguous origins refused", () => {
  it("C01", () => {
    const project = root();
    const stores = [
      "http://localhost",
      "https://localhost",
      "https://localhost:8443",
      "https://other.example",
    ].map((base) => controlPlaneTokenStore(project, base, "fixture"));
    const values = stores.map(() => randomUUID());
    stores.forEach((store, index) => store.save(values[index]!, "id"));
    expect(
      new Set(stores.map((store) => store.file("id"))).size === stores.length,
      "C01 origins isolated",
    ).toBe(true);
    expect(
      stores.every(
        (store, index) => readFileSync(store.file("id"), "utf8").trim() === values[index],
      ),
      "C01 credentials isolated",
    ).toBe(true);
  });

  it("C02", () => {
    const project = root();
    const a = controlPlaneTokenStore(project, "HTTPS://BÜCHER.EXAMPLE:443/a", "fixture");
    const b = controlPlaneTokenStore(project, "https://xn--bcher-kva.example/b", "fixture");
    expect(a.file("id") === b.file("id"), "C02 canonical origin ignores path").toBe(true);
    const first = randomUUID();
    const second = randomUUID();
    a.save(first, "id");
    const inode = statSync(a.file("id")).ino;
    b.save(second, "id");
    expect(
      readFileSync(a.file("id"), "utf8").trim() === second,
      "C02 authorized replacement works",
    ).toBe(true);
    expect(
      statSync(a.file("id")).ino !== inode && (statSync(a.file("id")).mode & 0o777) === 0o600,
      "C02 fresh private inode",
    ).toBe(true);
  });

  for (const [id, value] of [
    ["C03", "https:example.test"],
    ["C04", "https://example.test\\other"],
    ["C05", "https://example.test\n"],
    ["C06", "https://@example.test"],
    ["C07", "https://example.test?"],
    ["C08", "https://example.test#"],
    ["C09", "https://%65xample.test"],
    ["C10", "https://example.test:"],
    ["C11", "https://user:password@example.test"],
  ] as const) {
    it(id, () => {
      let refused = false;
      try {
        controlPlaneTokenStore(root(), value, "fixture");
      } catch {
        refused = true;
      }
      expect(refused, "C ambiguous origin refused").toBe(true);
    });
  }
});
