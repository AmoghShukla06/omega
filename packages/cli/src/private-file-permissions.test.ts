import { afterEach, expect, it } from "vitest";
import { hasPrivateFilePermissions } from "./private-file-permissions.js";

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
afterEach(() => {
  Object.defineProperty(process, "platform", platformDescriptor);
});

it("enforces owner-only mode bits on POSIX hosts", () => {
  expect(hasPrivateFilePermissions(0o600)).toBe(true);
  expect(hasPrivateFilePermissions(0o644)).toBe(false);
  expect(hasPrivateFilePermissions(0o640n)).toBe(false);
});

it("does not interpret Windows file metadata as POSIX permissions", () => {
  Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });
  expect(hasPrivateFilePermissions(0o666)).toBe(true);
  expect(hasPrivateFilePermissions(0o444n)).toBe(true);
});
