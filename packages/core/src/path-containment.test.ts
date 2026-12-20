import { describe, expect, it } from "vitest";
import {
  isPathInsideRoot,
  isPathStrictlyInsideRoot,
  normalizePathForContainment,
} from "./path-containment.js";

describe("Windows path containment", () => {
  const root = "C:\\Work\\Omega";

  it.each([
    ["drive-letter case", "c:\\work\\omega\\src\\index.ts"],
    ["extended-length drive", "\\\\?\\C:\\Work\\Omega\\src\\index.ts"],
    ["device drive", "\\\\.\\c:\\work\\omega\\src\\index.ts"],
    ["UNC extended-length", "\\\\?\\UNC\\server\\share\\omega\\src\\index.ts"],
    ["UNC case", "\\\\SERVER\\SHARE\\omega\\src\\index.ts"],
  ])("accepts %s", (_name, candidate) => {
    const candidateRoot =
      candidate.includes("server") || candidate.includes("SERVER")
        ? "\\\\server\\share\\omega"
        : root;
    expect(isPathStrictlyInsideRoot(candidateRoot, candidate, "win32")).toBe(true);
  });

  it.each([
    ["drive sibling", "C:\\Work\\Omega-other\\file.ts"],
    ["parent escape", "C:\\Work\\outside\\file.ts"],
    ["different drive", "D:\\Work\\Omega\\file.ts"],
    ["extended-length parent escape", "\\\\?\\C:\\Work\\outside\\file.ts"],
    ["different UNC share", "\\\\server\\other-share\\omega\\file.ts"],
  ])("rejects %s", (_name, candidate) => {
    const candidateRoot =
      candidate.includes("UNC") || candidate.startsWith("\\\\server")
        ? "\\\\server\\share\\omega"
        : root;
    expect(isPathInsideRoot(candidateRoot, candidate, "win32")).toBe(false);
  });

  it("normalizes device and extended-length prefixes before comparison", () => {
    expect(normalizePathForContainment("\\\\?\\C:\\Work\\Omega", "win32")).toBe("c:\\work\\omega");
    expect(normalizePathForContainment("\\\\.\\UNC\\Server\\Share\\Omega", "win32")).toBe(
      "\\\\server\\share\\omega",
    );
  });

  it("does not treat the root itself as a strict descendant", () => {
    expect(isPathInsideRoot(root, "c:\\work\\omega", "win32")).toBe(true);
    expect(isPathStrictlyInsideRoot(root, "c:\\work\\omega", "win32")).toBe(false);
  });
});
