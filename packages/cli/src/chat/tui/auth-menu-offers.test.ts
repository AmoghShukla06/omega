import { describe, expect, it } from "vitest";
import {
  OAUTH_PROVIDER_MENU_ENTRIES,
  oauthMethodToVendor,
  providerSignInMethods,
  vendorToOAuthMethod,
} from "./auth-menu-offers.js";

describe("Azure CLI sign-in menu", () => {
  it("offers Azure OpenAI / AI Services through the official Azure CLI path", () => {
    expect(vendorToOAuthMethod("azure")).toBe("oauth-azure");
    expect(oauthMethodToVendor("oauth-azure")).toBe("azure");
    expect(OAUTH_PROVIDER_MENU_ENTRIES).toContainEqual(
      expect.objectContaining({
        vendor: "azure",
        method: "oauth-azure",
        label: "Azure OpenAI / AI Services (Azure CLI)",
      }),
    );
    expect(providerSignInMethods("azure")).toContainEqual(
      expect.objectContaining({
        kind: "oauth",
        command: "omega auth login --azure --reuse",
      }),
    );
  });
});
