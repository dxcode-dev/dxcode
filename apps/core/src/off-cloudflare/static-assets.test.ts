import { describe, expect, it } from "vitest";
import { staticHeaders } from "../security/content-security-policy.mjs";
import {
  headersFor,
  parseHeaderRules,
  parseRedirectRules,
  redirectFor,
} from "./static-assets.js";

// What could go wrong reading the package's own rule files the way Cloudflare
// does: a page outside `/*` getting no policy, the view frame or docs keeping
// the app's policy instead of losing it (`!`), two rules' values not joined,
// a redirect losing the rest of the path, or another host's rule applying.

const indexHtml = "<html><script>boot()</script></html>";
const headers = staticHeaders({
  indexHtml,
  docsHtml: ["<html><script>docs()</script></html>"],
  portalDomain: undefined,
  storageOrigin: undefined,
  feedbackWidgetOrigins: undefined,
});
const rules = { headers: parseHeaderRules(headers), redirects: [] };
const policy = (path: string) => {
  const found = headersFor(rules, path);
  return (
    found.get("content-security-policy") ??
    found.get("content-security-policy-report-only")
  );
};

describe("the package's _headers off Cloudflare", () => {
  it("gives every path the app's policy, and the view frame and docs their own", () => {
    const app = policy("/");
    expect(app).toContain("script-src");
    expect(policy("/threads/thr_1")).toBe(app);
    expect(policy("/assets/index-abc.js")).toBe(app);
    expect(headersFor(rules, "/").get("x-content-type-options")).toBe(
      "nosniff",
    );
    const frame = headersFor(rules, "/view-frame");
    expect(frame.get("content-security-policy")).not.toBe(app);
    expect(frame.has("content-security-policy-report-only")).toBe(false);
    expect(policy("/docs/deployment/fork/")).not.toBe(app);
  });

  it("joins one header two rules set, and skips another host's rule", () => {
    const joined = {
      headers: parseHeaderRules(
        "/*\n  X-Test: a\nhttps://other.example/*\n  X-Other: b\n/x\n  X-Test: c\n",
      ),
      redirects: [],
    };
    expect(headersFor(joined, "/x").get("x-test")).toBe("a, c");
    expect(headersFor(joined, "/x").has("x-other")).toBe(false);
  });
});

describe("the package's _redirects off Cloudflare", () => {
  const redirects = {
    headers: [],
    redirects: parseRedirectRules(
      "/docs https://dxcode.dev/docs 302\n/docs/* https://dxcode.dev/docs/:splat 302\n",
    ),
  };
  it("keeps the rest of the path and the status", () => {
    expect(redirectFor(redirects, new URL("https://dx.test/docs"))).toEqual({
      location: "https://dxcode.dev/docs",
      status: 302,
    });
    expect(
      redirectFor(redirects, new URL("https://dx.test/docs/deployment/fork/")),
    ).toEqual({
      location: "https://dxcode.dev/docs/deployment/fork/",
      status: 302,
    });
    expect(redirectFor(redirects, new URL("https://dx.test/doc"))).toBe(
      undefined,
    );
  });
});
