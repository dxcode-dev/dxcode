import { describe, expect, it } from "vitest";
import {
  detectPlatform,
  loadOffCloudflareSettings,
} from "../../src/off-cloudflare/settings.js";

// Runs in workerd, as Core does on Cloudflare. If a workerd release starts
// reporting Node version strings, this fails before a deploy would treat
// Cloudflare as OpenOrange (wiki/running-dx-off-cloudflare.md).
describe("platform detection in workerd", () => {
  it("detects Cloudflare and turns on nothing off-Cloudflare", () => {
    expect(detectPlatform()).toBe("cloudflare");
    expect(loadOffCloudflareSettings({})).toMatchObject({
      valid: true,
      platform: "cloudflare",
      clientAddressHeader: "cf-connecting-ip",
      protections: [],
    });
  });
});
