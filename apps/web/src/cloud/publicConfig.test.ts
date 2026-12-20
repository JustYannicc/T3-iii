import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  type CloudPublicConfig,
  hasCloudPublicConfig,
  resolveCloudPublicConfig,
} from "./publicConfig.ts";

const config = (clerkPublishableKey: string, relayUrl: string): CloudPublicConfig => ({
  clerkPublishableKey,
  clerkJwtTemplate: "t3-relay",
  relayUrl: relayUrl.startsWith("https:") ? relayUrl : null,
  relayTracing: { tracesUrl: null, tracesDataset: null, tracesToken: null },
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("hasCloudPublicConfig", () => {
  it("never resolves a T3 Connect deployment", () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "pk_test_example");
    vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "t3-relay");
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.example.test");
    vi.stubGlobal("window", {
      desktopBridge: {
        connectConfig: {
          clerkPublishableKey: "pk_test_desktop",
          clerkJwtTemplate: "desktop",
          relayUrl: "https://relay.example.com",
        },
      },
    });

    expect(resolveCloudPublicConfig()).toMatchObject({
      clerkPublishableKey: null,
      clerkJwtTemplate: null,
      relayUrl: null,
    });
    expect(hasCloudPublicConfig()).toBe(false);
  });

  it("rejects an insecure relay URL", () => {
    expect(hasCloudPublicConfig(config("pk_test_example", "http://relay.example.test"))).toBe(
      false,
    );
  });

  describe("browser origins", () => {
    const live = config(`pk_live_${btoa("clerk.example.com$")}`, "https://relay.example.test");

    it.each(["https://example.com", "https://nightly.app.example.com:443"])(
      "enables production auth on the configured root and subdomains: %s",
      (origin) => {
        vi.stubGlobal("window", { location: new URL(origin) });

        expect(hasCloudPublicConfig(live)).toBe(true);
      },
    );

    it.each(["http://localhost:3773", "https://machine.example.ts.net"])(
      "disables production auth on private browser origins: %s",
      (origin) => {
        vi.stubGlobal("window", { location: new URL(origin) });

        expect(hasCloudPublicConfig(live)).toBe(false);
      },
    );

    it("keeps production keys available in the Electron auth shell", () => {
      vi.stubGlobal("window", { location: new URL("file:///app/index.html"), desktopBridge: {} });

      expect(hasCloudPublicConfig(live)).toBe(true);
    });
  });
});
