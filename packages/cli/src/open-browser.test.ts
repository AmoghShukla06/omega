import { afterEach, describe, expect, it, vi } from "vitest";

const { spawnMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(() => ({
    on: vi.fn(),
    unref: vi.fn(),
  })),
}));

vi.mock("node:child_process", () => ({
  spawn: spawnMock,
}));

import { defaultOpenBrowser, isSafeBrowserUrl } from "./open-browser.js";

describe("open-browser scheme validation", () => {
  afterEach(() => {
    spawnMock.mockClear();
  });

  it("allows only http: and https: URLs without control characters", () => {
    expect(isSafeBrowserUrl("https://auth.example.com/oauth/authorize?state=abc")).toBe(true);
    expect(isSafeBrowserUrl("http://127.0.0.1:1455/callback")).toBe(true);
    expect(isSafeBrowserUrl("file:///etc/passwd")).toBe(false);
    expect(isSafeBrowserUrl("smb://attacker.example/share")).toBe(false);
    expect(isSafeBrowserUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeBrowserUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
    expect(isSafeBrowserUrl("https://auth.example.com/a\nb")).toBe(false);
    expect(isSafeBrowserUrl("not-a-url")).toBe(false);
  });

  it("refuses to invoke the OS browser opener for non-http(s) URLs", () => {
    defaultOpenBrowser("file:///etc/passwd");
    defaultOpenBrowser("smb://attacker.example/share");
    defaultOpenBrowser("javascript:alert(1)");
    expect(spawnMock).not.toHaveBeenCalled();

    defaultOpenBrowser("https://auth.example.com/authorize");
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });
});
