import { createHash } from "node:crypto";
import type { PluginBundleCode, PluginId, PluginScreenEntry } from "@dx/domain";
import { describe, expect, it } from "vitest";
import { screenDocument } from "./document.js";

// The Release gate's check of a screen's document
// (wiki/plugin-screens-design.md, "The document's policy" and the checks
// table). Ways it could fail:
// - the policy leaves out `style-src`, so the inline theme does not apply;
// - `connect-src` names a host the manifest did not declare, or a declared
//   host smuggles a directive (`;`) or a source keyword (`'unsafe-eval'`);
// - an inline script runs that the policy did not hash, or a hashed one is
//   not the one in the page, so the error report never runs;
// - the screen's title or sub-path breaks out of its element and runs;
// - the entry module or the SDK's URLs point outside the install's tree;
// - the document lets another origin frame it;
// - `connect-src` names all of dx's origin, so a screen could fetch any of
//   the person's endpoints, or leaves out a path an SDK call uses;
// - the config's exports are not exactly the manifest's, so `dx.exports`
//   offers a function the plugin does not export, or misses one.

const installId = "plg_7" as PluginId;
const tree = "9f2c".padEnd(64, "0");
const origin = "https://dx.example";
/** The install's own path on dx's origin: every SDK call and file. */
const scope = `${origin}/v1/plugins/plg_7/`;

const screen = (extra: Partial<PluginScreenEntry> = {}): PluginScreenEntry =>
  ({
    id: "oncall",
    title: "On-call schedule",
    show: ["page"],
    module: "web/oncall.js",
    mode: "frame",
    places: ["tab"],
    connect: [],
    allow: [],
    ...extra,
  }) as PluginScreenEntry;

const write = (
  entry: PluginScreenEntry,
  path = "/",
  code = {} as PluginBundleCode,
) =>
  screenDocument({
    installId,
    tree,
    screen: entry,
    code,
    path,
    origin,
  });

const directives = (policy: string) =>
  new Map(
    policy.split(";").map((part) => {
      const [name = "", ...sources] = part.trim().split(/\s+/);
      return [name, sources] as const;
    }),
  );

const inlineScripts = (html: string) =>
  [
    ...html.matchAll(
      /<script(?:\s+type="([^"]*)")?(?:\s+id="[^"]*")?>([\s\S]*?)<\/script>/g,
    ),
  ]
    .filter(([, type]) => type === undefined || type === "importmap")
    .map(([, , body]) => body ?? "");

const hashOf = (text: string) =>
  `'sha256-${createHash("sha256").update(text, "utf8").digest("base64")}'`;

describe("a screen's document", () => {
  it("allows inline styles, its install's own path, and only the hosts it declared", () => {
    const { contentSecurityPolicy } = write(
      screen({ connect: ["wss://*.realtime.cloudflare.com", "api.acme.dev"] }),
    );
    const policy = directives(contentSecurityPolicy);
    expect(policy.get("style-src")).toEqual(["'self'", "'unsafe-inline'"]);
    expect(policy.get("connect-src")).toEqual([
      scope,
      "wss://*.realtime.cloudflare.com",
      "api.acme.dev",
    ]);
    expect(policy.get("default-src")).toEqual(["'self'"]);
    expect(policy.get("frame-ancestors")).toEqual(["'self'"]);
    expect(policy.get("object-src")).toEqual(["'none'"]);
    expect(policy.get("media-src")).toEqual([
      "'self'",
      "blob:",
      "mediastream:",
    ]);
  });

  it("connects to its install's own path and nothing else when the screen declares no host", () => {
    const policy = directives(write(screen()).contentSecurityPolicy);
    expect(policy.get("connect-src")).toEqual([scope]);
  });

  it("puts every URL the SDK calls under the path it may connect to", () => {
    const { html } = write(screen());
    const block =
      /<script type="application\/json" id="dx-screen">([\s\S]*?)<\/script>/.exec(
        html,
      );
    const config = JSON.parse(block?.[1] ?? "{}");
    for (const url of [
      `${origin}${config.calls}exports.call`,
      `${origin}${config.calls}views.get`,
      `${origin}${config.files}data/rotations.json`,
    ])
      expect(url.startsWith(scope), url).toBe(true);
  });

  it("hands the SDK exactly the manifest's export names", () => {
    const named = (code: unknown) => {
      const { html } = write(screen(), "/", code as PluginBundleCode);
      const block =
        /<script type="application\/json" id="dx-screen">([\s\S]*?)<\/script>/.exec(
          html,
        );
      return JSON.parse(block?.[1] ?? "{}").exports;
    };
    expect(
      named({
        exports: [{ name: "incident_action" }, { name: "save_oncall" }],
      }),
    ).toEqual(["incident_action", "save_oncall"]);
    expect(named({})).toEqual([]);
  });

  it("keeps a declared host from adding a directive or a keyword", () => {
    const policy = write(
      screen({ connect: ["evil.dev; script-src *", "'unsafe-eval'"] }),
    ).contentSecurityPolicy;
    expect(directives(policy).get("connect-src")).toEqual([scope]);
    expect(directives(policy).get("script-src")).not.toContain("*");
    expect(policy).not.toContain("'unsafe-eval'");
    expect(
      policy.split(";").filter((part) => part.trim().startsWith("script-src")),
    ).toHaveLength(1);
  });

  it("hashes exactly the inline scripts it carries, and nothing else is inline", () => {
    const { html, contentSecurityPolicy } = write(screen());
    const scripts = inlineScripts(html);
    expect(scripts).toHaveLength(2);
    const allowed = directives(contentSecurityPolicy).get("script-src") ?? [];
    for (const script of scripts) expect(allowed).toContain(hashOf(script));
    expect(allowed).not.toContain("'unsafe-inline'");
    expect(allowed).toContain("'wasm-unsafe-eval'");
  });

  it("reports the screen's own scripts and errors to the host, and no script a proxy added from elsewhere", () => {
    // Core's error script, run as the frame runs it: classic, before any
    // plugin code. A branch preview's Cloudflare added its Web Analytics
    // beacon, refused by the policy; counted as a failure, it failed every
    // screen.
    const [errorScript = ""] = inlineScripts(write(screen()).html);
    class FakeElement {}
    class FakeScript extends FakeElement {
      constructor(readonly src: string) {
        super();
      }
    }
    const handlers: Array<(event: unknown) => void> = [];
    const posted: Array<string> = [];
    const origin = "https://dx.example";
    new Function(
      "addEventListener",
      "parent",
      "location",
      "HTMLScriptElement",
      "Element",
      errorScript,
    )(
      (type: string, handler: (event: unknown) => void) => {
        if (type === "error") handlers.push(handler);
      },
      {
        postMessage: (message: { message: string }) =>
          posted.push(message.message),
      },
      {
        origin,
        href: `${origin}/v1/plugins/plg_7/web/${"a".repeat(64)}/oncall`,
      },
      FakeScript,
      FakeElement,
    );
    const fire = (target: unknown, message = "") => {
      for (const handler of handlers) handler({ target, message });
    };
    fire(new FakeScript("https://static.cloudflareinsights.com/beacon.min.js"));
    fire(new FakeElement());
    expect(posted).toEqual([]);
    fire(
      new FakeScript(
        `${origin}/v1/plugins/plg_7/web/${"a".repeat(64)}/oncall.js`,
      ),
    );
    fire({}, "boom");
    expect(posted).toEqual([
      `The screen's code did not load: ${origin}/v1/plugins/plg_7/web/${"a".repeat(64)}/oncall.js`,
      "boom",
    ]);
  });

  it("loads the entry and points the SDK at the install's own tree and calls", () => {
    const { html } = write(
      screen({ module: "web/app/main.js" }),
      "/rooms/thr_42?tab=chat",
    );
    expect(html).toContain(
      `<script type="module" src="/v1/plugins/plg_7/web/${tree}/app/main.js"></script>`,
    );
    const block =
      /<script type="application\/json" id="dx-screen">([\s\S]*?)<\/script>/.exec(
        html,
      );
    const config = JSON.parse(block?.[1] ?? "{}");
    expect(config).toMatchObject({
      installId: "plg_7",
      view: "oncall",
      calls: "/v1/plugins/plg_7/calls/",
      files: `/v1/plugins/plg_7/web/${tree}/`,
      location: { path: "/rooms/thr_42", query: { tab: "chat" } },
      places: ["tab"],
    });
    const map = /<script type="importmap">([\s\S]*?)<\/script>/.exec(html);
    expect(JSON.parse(map?.[1] ?? "{}").imports["dx:plugin-ui"]).toMatch(
      /^\/v1\/plugins\/screen-kit\/[0-9a-f]{16}\/plugin-ui\.js$/,
    );
  });

  it("keeps a title and a sub-path inside their elements", () => {
    const { html } = write(
      screen({ title: "</title><script>alert(1)</script>" }),
      "/</script><script>alert(2)</script>",
    );
    expect(html).not.toContain("<script>alert");
    expect(inlineScripts(html)).toHaveLength(2);
  });

  it("carries dx's theme before any of the screen's code", () => {
    const { html } = write(screen());
    const style = html.indexOf("<style>");
    expect(style).toBeGreaterThan(-1);
    expect(style).toBeLessThan(html.indexOf("<script"));
    expect(html).toContain("--color-background-primary:light-dark(");
  });
});
