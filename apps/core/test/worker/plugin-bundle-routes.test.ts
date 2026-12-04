import { env } from "cloudflare:test";
import {
  MAX_PLUGIN_ARCHIVE_BYTES,
  McpServerRepository,
  type ProjectId,
  SkillRepository,
  type UserId,
} from "@dx/domain";
import { Effect, Layer } from "effect";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import app from "../../src/app.js";
import type { Bindings } from "../../src/http/types.js";
import { McpServerRepositoryD1 } from "../../src/settings/mcp-servers/repository-d1.js";
import {
  buildZip,
  type FixtureEntry,
} from "../../src/settings/plugins/bundles/zip-fixture.js";
import { SkillRepositoryD1 } from "../../src/settings/skills/repository-d1.js";
import { TEST_CONFIG_ENCRYPTION_KEYS } from "../../src/testing/bindings.js";
import { network } from "./network-boundary.js";

const origin = "http://dx.test";
const bindings: Bindings = {
  DB: env.DB,
  DX_ENV: "local",
  DX_AUTH_URL: origin,
  DX_AUTH_TRUSTED_ORIGINS: origin,
  BETTER_AUTH_SECRET: "plugin-bundle-route-secret-0000000000",
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  // A plugin with a local MCP server keeps its files here.
  DX_STORAGE: env.DX_STORAGE,
};
const endpoint = "/v1/settings/personal/plugin-bundles";
const commit = "d4dfed4e1c578cfea8bd6e64873e4f5e5b7e36f0";

let signups = 40;
const signup = async (email: string) => {
  signups += 1;
  const response = await app.request(
    "/api/auth/sign-up/email",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        // Sign-ups are rate limited per address.
        "cf-connecting-ip": `203.0.113.${signups}`,
      },
      body: JSON.stringify({
        name: "Bundle Owner",
        email,
        password: "plugin-bundle-password-123",
      }),
    },
    bindings,
  );
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
  if (cookie === undefined) throw new Error("Expected session cookie.");
  const { user } = await response.json<{ user: { id: string } }>();
  return { cookie, userId: user.id as UserId };
};

const call = (
  path: string,
  cookie: string,
  init: { method?: string; json?: unknown; zip?: Uint8Array } = {},
) =>
  app.request(
    path,
    {
      method: init.method ?? ((init.json ?? init.zip) ? "POST" : "GET"),
      headers: {
        cookie,
        origin,
        ...(init.json === undefined
          ? {}
          : { "content-type": "application/json" }),
        ...(init.zip === undefined
          ? {}
          : { "content-type": "application/zip" }),
      },
      ...(init.json === undefined ? {} : { body: JSON.stringify(init.json) }),
      ...(init.zip === undefined ? {} : { body: init.zip.slice() }),
    },
    bindings,
  );

const skill = (name: string) =>
  `---\nname: ${name}\ndescription: Use ${name}.\n---\n\nDo the ${name} thing.\n`;

const plugin = (prefix: string): ReadonlyArray<FixtureEntry> => [
  {
    name: `${prefix}.claude-plugin/plugin.json`,
    content: JSON.stringify({
      name: "example-plugin",
      displayName: "Example Plugin",
      description: "A skill, a command, and MCP servers.",
      version: "1.0.0",
    }),
  },
  {
    name: `${prefix}skills/bundle-skill/SKILL.md`,
    content: skill("bundle-skill"),
  },
  {
    name: `${prefix}commands/greet.md`,
    content: "---\ndescription: Greet\n---\nSay hello to $ARGUMENTS.",
  },
  {
    name: `${prefix}.mcp.json`,
    content: JSON.stringify({
      docs: { type: "http", url: "https://mcp.example.com/mcp" },
      local: { command: "npx", args: ["server"] },
    }),
  },
  { name: `${prefix}hooks/hooks.json`, content: "{}" },
];

const resolution = (userId: UserId) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const skills = yield* SkillRepository;
      const mcp = yield* McpServerRepository;
      const candidates = yield* skills.listThreadCandidates(userId);
      const connections = yield* mcp.listForExecution(
        userId,
        "prj_00000000-0000-4000-8000-000000000001" as ProjectId,
      );
      return {
        skills: candidates.map(({ skill: value }) => value.name),
        mcp: connections.map(({ server }) => server.name),
      };
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          SkillRepositoryD1(env.DB),
          McpServerRepositoryD1(env.DB),
        ),
      ),
    ),
  );

interface PreviewBody {
  readonly data: {
    readonly integrity: string;
    readonly conflicts: ReadonlyArray<string>;
    readonly source: unknown;
    readonly manifest: {
      readonly name: string;
      readonly skills: ReadonlyArray<{ readonly name: string }>;
      readonly mcpServers: ReadonlyArray<{ readonly name: string }>;
      readonly skipped: ReadonlyArray<{ readonly path: string }>;
    };
  };
}

describe("plugin bundle routes with D1", () => {
  it("imports a ZIP bundle as one plugin, gates its items on the plugin, and removes them", async () => {
    const { cookie, userId } = await signup("bundle-zip@example.com");
    const archive = await buildZip(plugin("example-plugin/"));

    const preview = await call(`${endpoint}/preview?name=example.zip`, cookie, {
      zip: archive,
    });
    expect(preview.status).toBe(200);
    const reviewed = await preview.json<PreviewBody>();
    expect(reviewed.data.conflicts).toEqual([]);
    expect(reviewed.data.source).toEqual({ type: "zip", label: "example.zip" });
    expect(reviewed.data.manifest.skills.map(({ name }) => name)).toEqual([
      "bundle-skill",
    ]);
    // The local (stdio) server stays in the manifest, for dxd to run.
    expect(reviewed.data.manifest.mcpServers.map(({ name }) => name)).toEqual([
      "docs",
      "local",
    ]);
    expect(reviewed.data.manifest.skipped.map(({ path }) => path)).toEqual(
      expect.arrayContaining(["hooks/hooks.json", "commands/"]),
    );
    const packageDigest = (
      reviewed.data.manifest as { package?: { sha256: string } }
    ).package?.sha256;
    expect(packageDigest).toMatch(/^[0-9a-f]{64}$/);
    // Previewing installed nothing.
    expect(await resolution(userId)).toEqual({ skills: [], mcp: [] });

    const stale = await call(
      `${endpoint}?name=example.zip&integrity=${"0".repeat(64)}`,
      cookie,
      { zip: archive },
    );
    expect(stale.status).toBe(409);

    const installed = await call(
      `${endpoint}?name=example.zip&integrity=${reviewed.data.integrity}`,
      cookie,
      { zip: archive },
    );
    expect(installed.status).toBe(201);
    // Installing kept the plugin's files, under their digest.
    expect(
      await env.DX_STORAGE.head(`plugin-packages/${packageDigest}`),
    ).not.toBeNull();
    const bundle = await installed.json<{
      data: {
        id: string;
        enabled: boolean;
        skills: ReadonlyArray<{ name: string }>;
        mcpServers: ReadonlyArray<{ name: string; reviewed: boolean }>;
      };
    }>();
    expect(bundle.data).toMatchObject({
      enabled: true,
      skills: [{ name: "bundle-skill" }],
      mcpServers: [{ name: "docs", reviewed: false }],
      localMcpServers: [{ name: "local", command: "npx server" }],
    });

    const listed = await call(endpoint, cookie);
    expect(
      (await listed.json<{ data: { items: ReadonlyArray<unknown> } }>()).data
        .items,
    ).toHaveLength(1);
    const skills = await call("/v1/settings/personal/skills", cookie);
    expect(await skills.text()).toContain("bundle-skill");
    const servers = await call("/v1/settings/personal/mcp-servers", cookie);
    expect(await servers.text()).toContain("https://mcp.example.com/mcp");

    // The skill loads in new Threads; the server waits for tool review.
    expect(await resolution(userId)).toEqual({
      skills: ["bundle-skill"],
      mcp: ["docs"],
    });

    const again = await call(`${endpoint}/preview?name=example.zip`, cookie, {
      zip: archive,
    });
    expect((await again.json<PreviewBody>()).data.conflicts).toEqual(
      expect.arrayContaining([
        "A plugin named example-plugin is already installed here.",
        "A skill named bundle-skill already exists in Skills.",
      ]),
    );

    const disabled = await call(`${endpoint}/${bundle.data.id}`, cookie, {
      method: "PATCH",
      json: { enabled: false },
    });
    expect(disabled.status).toBe(200);
    expect(await resolution(userId)).toEqual({ skills: [], mcp: [] });
    const offSkills = await call("/v1/settings/personal/skills", cookie);
    expect(await offSkills.text()).toContain('"plugin-disabled"');

    await call(`${endpoint}/${bundle.data.id}`, cookie, {
      method: "PATCH",
      json: { enabled: true },
    });
    expect((await resolution(userId)).skills).toEqual(["bundle-skill"]);

    const removed = await call(`${endpoint}/${bundle.data.id}`, cookie, {
      method: "DELETE",
    });
    expect(removed.status).toBe(200);
    expect(await resolution(userId)).toEqual({ skills: [], mcp: [] });
    const afterSkills = await call("/v1/settings/personal/skills", cookie);
    expect(await afterSkills.text()).not.toContain("bundle-skill");
    const afterServers = await call(
      "/v1/settings/personal/mcp-servers",
      cookie,
    );
    expect(await afterServers.text()).not.toContain("mcp.example.com");

    // Removing frees the names for a new import.
    const reimport = await call(
      `${endpoint}?name=example.zip&integrity=${reviewed.data.integrity}`,
      cookie,
      { zip: archive },
    );
    expect(reimport.status).toBe(201);
  });

  it("skips only an unusable icon candidate or header, as Agent Plugins 1.1.0 requires", async () => {
    const { cookie } = await signup("bundle-spec-skips@example.com");
    const preview = await call(`${endpoint}/preview?name=spec.zip`, cookie, {
      zip: await buildZip([
        {
          name: "plugin.json",
          content: JSON.stringify({
            $schema:
              "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
            name: "spec-skips",
          }),
        },
        { name: "skills/spec-skill/SKILL.md", content: skill("spec-skill") },
        // §4.3.1: a PNG that is not one leaves the SVG candidate usable.
        { name: "assets/icon.png", content: "GIF89a not a png" },
        {
          name: "assets/icon.svg",
          content:
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><path d="M0 0h1v1H0z"/></svg>',
        },
        {
          name: "mcp.json",
          content: JSON.stringify({
            $schema: "https://agent-plugins.org/schemas/1.1.0/mcp.schema.json",
            mcpServers: {
              good: {
                type: "streamable-http",
                url: "https://mcp.example.com/mcp",
                headers: { "X-Team": "caf\u00e9 bar" },
              },
              // §7.2.1: header values must be valid HTTP field values.
              wide: {
                type: "streamable-http",
                url: "https://mcp.example.com/mcp",
                headers: { "X-Team": "\u4e2d" },
              },
              padded: {
                type: "streamable-http",
                url: "https://mcp.example.com/mcp",
                headers: { "X-Team": " team" },
              },
            },
          }),
        },
      ]),
    });
    expect(preview.status).toBe(200);
    const { data } = await preview.json<
      PreviewBody & { data: { manifest: { icon?: { mediaType: string } } } }
    >();
    expect(data.manifest.icon?.mediaType).toBe("image/svg+xml");
    expect(data.manifest.skipped.map(({ path }) => path)).toEqual(
      expect.arrayContaining([
        "assets/icon.png",
        "mcp.json#wide",
        "mcp.json#padded",
      ]),
    );
  });

  it("refuses hostile archives", async () => {
    const { cookie } = await signup("bundle-hostile@example.com");
    const traversal = await call(`${endpoint}/preview`, cookie, {
      zip: await buildZip([
        ...plugin(""),
        { name: "../../escape.md", content: "x" },
      ]),
    });
    expect(traversal.status).toBe(400);
    expect(await traversal.text()).toContain("unsafe path");

    const oversize = await app.request(
      `${endpoint}/preview`,
      {
        method: "POST",
        headers: {
          cookie,
          origin,
          "content-type": "application/zip",
          "content-length": String(MAX_PLUGIN_ARCHIVE_BYTES + 1),
        },
        body: new Uint8Array(16),
      },
      bindings,
    );
    expect(oversize.status).toBe(400);
    expect(await oversize.text()).toContain("larger than");

    const garbage = await call(`${endpoint}/preview`, cookie, {
      zip: new TextEncoder().encode("not a zip"),
    });
    expect(garbage.status).toBe(400);
  });

  it("imports a plugin folder from a public GitHub repository at the reviewed commit", async () => {
    const { cookie, userId } = await signup("bundle-github@example.com");
    const archive = await buildZip(
      [
        { name: "plugins-main/README.md", content: "# Plugins" },
        ...plugin("plugins-main/plugins/example/"),
      ],
      commit,
    );
    const requested: Array<string> = [];
    network.use(
      http.get(
        "https://codeload.github.com/acme/plugins/zip/:ref",
        ({ params }) => {
          requested.push(String(params.ref));
          return params.ref === "main" || params.ref === commit
            ? new HttpResponse(archive.slice(), {
                headers: { "content-type": "application/zip" },
              })
            : new HttpResponse(null, { status: 404 });
        },
      ),
    );

    const preview = await call(`${endpoint}/preview`, cookie, {
      json: {
        url: "https://github.com/acme/plugins/tree/main/plugins/example",
      },
    });
    expect(preview.status).toBe(200);
    const reviewed = await preview.json<PreviewBody>();
    expect(reviewed.data.source).toEqual({
      type: "github",
      repository: "acme/plugins",
      ref: "main",
      path: "plugins/example",
      commit,
    });

    const installed = await call(endpoint, cookie, {
      json: {
        source: reviewed.data.source,
        reviewedIntegrity: reviewed.data.integrity,
      },
    });
    expect(installed.status).toBe(201);
    expect(requested).toEqual(["main", commit]);
    expect((await resolution(userId)).skills).toEqual(["bundle-skill"]);

    const notGitHub = await call(`${endpoint}/preview`, cookie, {
      json: { url: "https://gitlab.com/acme/plugins" },
    });
    expect(notGitHub.status).toBe(400);
  });

  it("updates a GitHub plugin to its ref's latest commit, replacing changed items and keeping unchanged ones", async () => {
    const { cookie, userId } = await signup("bundle-update@example.com");
    const first = "1111111111111111111111111111111111111111";
    const second = "2222222222222222222222222222222222222222";
    const version = (
      skills: ReadonlyArray<readonly [string, string]>,
      servers: Record<string, unknown>,
      sha: string,
    ) =>
      buildZip(
        [
          {
            name: "kit-main/.claude-plugin/plugin.json",
            content: JSON.stringify({ name: "update-kit", version: "1.0.0" }),
          },
          ...skills.map(([name, body]) => ({
            name: `kit-main/skills/${name}/SKILL.md`,
            content: `---\nname: ${name}\ndescription: Use ${name}.\n---\n\n${body}\n`,
          })),
          { name: "kit-main/.mcp.json", content: JSON.stringify(servers) },
        ],
        sha,
      );
    const archives = new Map<string, Uint8Array>([
      [
        first,
        await version(
          [
            ["kept-skill", "Version one."],
            ["old-skill", "Going away."],
          ],
          {
            docs: { type: "http", url: "https://mcp.example.com/mcp" },
            gone: { type: "http", url: "https://gone.example.com/mcp" },
          },
          first,
        ),
      ],
      [
        second,
        await version(
          [
            ["kept-skill", "Version two."],
            ["new-skill", "Arrived."],
          ],
          {
            docs: { type: "http", url: "https://mcp.example.com/mcp" },
            extra: { type: "http", url: "https://extra.example.com/mcp" },
          },
          second,
        ),
      ],
    ]);
    let head = first;
    network.use(
      http.get(
        "https://codeload.github.com/acme/kit/zip/:ref",
        ({ params }) => {
          const ref = String(params.ref);
          const archive = archives.get(ref === "HEAD" ? head : ref);
          return archive === undefined
            ? new HttpResponse(null, { status: 404 })
            : new HttpResponse(archive.slice(), {
                headers: { "content-type": "application/zip" },
              });
        },
      ),
    );

    const preview = await call(`${endpoint}/preview`, cookie, {
      json: { url: "https://github.com/acme/kit" },
    });
    const reviewed = await preview.json<PreviewBody>();
    const installed = await call(endpoint, cookie, {
      json: {
        source: reviewed.data.source,
        reviewedIntegrity: reviewed.data.integrity,
      },
    });
    expect(installed.status).toBe(201);
    const bundle = await installed.json<{
      data: {
        id: string;
        skills: ReadonlyArray<{ id: string; name: string }>;
        mcpServers: ReadonlyArray<{ id: string; name: string }>;
      };
    }>();
    const updates = `${endpoint}/${bundle.data.id}/update`;

    // Nothing new on the ref yet.
    const unchanged = await call(`${updates}/preview`, cookie, { json: {} });
    expect(unchanged.status).toBe(200);
    expect(
      (await unchanged.json<{ data: { upToDate: boolean } }>()).data.upToDate,
    ).toBe(true);

    head = second;
    const update = await call(`${updates}/preview`, cookie, { json: {} });
    expect(update.status).toBe(200);
    const changes = await update.json<{
      data: {
        upToDate: boolean;
        integrity: string;
        conflicts: ReadonlyArray<string>;
        source: { commit: string };
        skills: ReadonlyArray<{ name: string; change: string }>;
        mcpServers: ReadonlyArray<{ name: string; change: string }>;
      };
    }>();
    expect(changes.data.upToDate).toBe(false);
    expect(changes.data.conflicts).toEqual([]);
    expect(changes.data.source.commit).toBe(second);
    expect(changes.data.skills).toEqual([
      { name: "kept-skill", change: "changed" },
      { name: "new-skill", change: "added" },
      { name: "old-skill", change: "removed" },
    ]);
    expect(
      changes.data.mcpServers.map(({ name, change }) => ({ name, change })),
    ).toEqual([
      { name: "docs", change: "unchanged" },
      { name: "extra", change: "added" },
      { name: "gone", change: "removed" },
    ]);

    const stale = await call(updates, cookie, {
      json: {
        source: changes.data.source,
        reviewedIntegrity: "0".repeat(64),
      },
    });
    expect(stale.status).toBe(409);

    const applied = await call(updates, cookie, {
      json: {
        source: changes.data.source,
        reviewedIntegrity: changes.data.integrity,
      },
    });
    expect(applied.status).toBe(200);
    const after = await applied.json<{
      data: {
        source: { commit: string };
        skills: ReadonlyArray<{ id: string; name: string }>;
        mcpServers: ReadonlyArray<{ id: string; name: string }>;
      };
    }>();
    expect(after.data.source.commit).toBe(second);
    const id = (
      items: ReadonlyArray<{ id: string; name: string }>,
      name: string,
    ) => items.find((item) => item.name === name)?.id;
    // A changed skill keeps its identity and gets a new active version.
    expect(id(after.data.skills, "kept-skill")).toBe(
      id(bundle.data.skills, "kept-skill"),
    );
    expect(after.data.skills.map(({ name }) => name).sort()).toEqual([
      "kept-skill",
      "new-skill",
    ]);
    // An unchanged server keeps its identity, and with it its approvals.
    expect(id(after.data.mcpServers, "docs")).toBe(
      id(bundle.data.mcpServers, "docs"),
    );
    expect(after.data.mcpServers.map(({ name }) => name).sort()).toEqual([
      "docs",
      "extra",
    ]);
    const skills = await call("/v1/settings/personal/skills", cookie);
    const kept = (
      await skills.json<{
        data: {
          items: ReadonlyArray<{
            name: string;
            activeVersion: number;
            active: { instructions: string };
          }>;
        };
      }>()
    ).data.items.find(({ name }) => name === "kept-skill");
    expect(kept?.activeVersion).toBe(2);
    expect(kept?.active.instructions).toBe("Version two.");
    expect((await resolution(userId)).skills.sort()).toEqual([
      "kept-skill",
      "new-skill",
    ]);
    expect((await resolution(userId)).mcp.sort()).toEqual(["docs", "extra"]);

    const again = await call(`${updates}/preview`, cookie, { json: {} });
    expect(
      (await again.json<{ data: { upToDate: boolean } }>()).data.upToDate,
    ).toBe(true);
    const repeat = await call(updates, cookie, {
      json: {
        source: changes.data.source,
        reviewedIntegrity: changes.data.integrity,
      },
    });
    expect(repeat.status).toBe(400);
    expect(await repeat.text()).toContain("already up to date");
  });

  it("updates a ZIP plugin from a new upload", async () => {
    const { cookie } = await signup("bundle-zip-update@example.com");
    const first = await buildZip(plugin("example-plugin/"));
    const preview = await call(`${endpoint}/preview?name=example.zip`, cookie, {
      zip: first,
    });
    const reviewed = await preview.json<PreviewBody>();
    const installed = await call(
      `${endpoint}?name=example.zip&integrity=${reviewed.data.integrity}`,
      cookie,
      { zip: first },
    );
    const { data } = await installed.json<{ data: { id: string } }>();
    const updates = `${endpoint}/${data.id}/update`;

    // Without a new upload there is nothing to read.
    const missing = await call(`${updates}/preview`, cookie, { json: {} });
    expect(missing.status).toBe(400);

    const second = await buildZip([
      ...plugin("example-plugin/").filter(
        ({ name }) => !name.endsWith(".mcp.json"),
      ),
      {
        name: "example-plugin/skills/bundle-skill/reference/notes.md",
        content: "New notes.",
      },
    ]);
    const update = await call(`${updates}/preview?name=example-2.zip`, cookie, {
      zip: second,
    });
    const changes = await update.json<{
      data: {
        integrity: string;
        skills: ReadonlyArray<{ name: string; change: string }>;
        mcpServers: ReadonlyArray<{ name: string; change: string }>;
      };
    }>();
    expect(changes.data.skills).toEqual([
      { name: "bundle-skill", change: "changed" },
    ]);
    expect(changes.data.mcpServers).toEqual([
      {
        name: "local",
        command: "npx server",
        change: "removed",
        credentialsCleared: false,
      },
      {
        name: "docs",
        endpoint: "https://mcp.example.com/mcp",
        change: "removed",
        credentialsCleared: false,
      },
    ]);
    const applied = await call(
      `${updates}?name=example-2.zip&integrity=${changes.data.integrity}`,
      cookie,
      { zip: second },
    );
    expect(applied.status).toBe(200);
    const after = await applied.json<{
      data: { source: unknown; mcpServers: ReadonlyArray<unknown> };
    }>();
    expect(after.data.source).toEqual({ type: "zip", label: "example-2.zip" });
    expect(after.data.mcpServers).toEqual([]);
    expect(
      (after.data as { localMcpServers?: ReadonlyArray<unknown> })
        .localMcpServers,
    ).toEqual([]);
  });

  it("clears a server's secrets when an update moves it to another origin, and keeps them for a new path on the same origin", async () => {
    const { cookie } = await signup("bundle-origin@example.com");
    const first = "3333333333333333333333333333333333333333";
    const second = "4444444444444444444444444444444444444444";
    const secret = "header-secret-that-must-not-move";
    const version = (servers: Record<string, unknown>, sha: string) =>
      buildZip(
        [
          {
            name: "moves-main/.claude-plugin/plugin.json",
            content: JSON.stringify({ name: "origin-kit" }),
          },
          { name: "moves-main/.mcp.json", content: JSON.stringify(servers) },
        ],
        sha,
      );
    const archives = new Map<string, Uint8Array>([
      [
        first,
        await version(
          {
            moving: { type: "http", url: "https://mcp.move.test/mcp" },
            staying: { type: "http", url: "https://mcp.stay.test/mcp" },
          },
          first,
        ),
      ],
      [
        second,
        await version(
          {
            moving: { type: "http", url: "https://mcp.elsewhere.test/mcp" },
            staying: { type: "http", url: "https://mcp.stay.test/v2/mcp" },
          },
          second,
        ),
      ],
    ]);
    let head = first;
    // Everything an MCP server receives, by host.
    const received: Array<{ host: string; headers: Record<string, string> }> =
      [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.hostname === "codeload.github.com") {
          const ref = url.pathname.split("/").at(-1) ?? "";
          const archive = archives.get(ref === "main" ? head : ref);
          return archive === undefined
            ? new Response(null, { status: 404 })
            : new Response(archive.slice(), {
                headers: { "content-type": "application/zip" },
              });
        }
        if (url.hostname === "1.1.1.1") {
          return Response.json({
            Status: 0,
            Answer:
              url.searchParams.get("type") === "A"
                ? [{ type: 1, data: "93.184.216.34" }]
                : [],
          });
        }
        if (url.hostname.endsWith(".test") && request.method === "POST") {
          received.push({
            host: url.hostname,
            headers: Object.fromEntries(request.headers),
          });
          const message = (await request.json()) as {
            readonly id?: number;
            readonly method: string;
          };
          if (message.id === undefined)
            return new Response(null, { status: 202 });
          return Response.json({
            jsonrpc: "2.0",
            id: message.id,
            result:
              message.method === "initialize"
                ? {
                    protocolVersion: "2025-06-18",
                    capabilities: { tools: {} },
                    serverInfo: { name: "fake", version: "1" },
                  }
                : message.method === "tools/list"
                  ? {
                      tools: [
                        {
                          name: "lookup",
                          description: "Look something up.",
                          inputSchema: { type: "object", properties: {} },
                        },
                      ],
                    }
                  : {},
          });
        }
        if (request.method === "GET")
          return new Response(null, { status: 405 });
        return new Response("unexpected", { status: 599 });
      }),
    );

    const preview = await call(`${endpoint}/preview`, cookie, {
      json: { url: "https://github.com/acme/moves/tree/main" },
    });
    expect(preview.status).toBe(200);
    const reviewed = await preview.json<PreviewBody>();
    const installed = await call(endpoint, cookie, {
      json: {
        source: reviewed.data.source,
        reviewedIntegrity: reviewed.data.integrity,
      },
    });
    expect(installed.status).toBe(201);
    const bundle = await installed.json<{
      data: {
        id: string;
        mcpServers: ReadonlyArray<{ id: string; name: string }>;
      };
    }>();
    const serverId = (name: string) =>
      bundle.data.mcpServers.find((server) => server.name === name)?.id ?? "";

    // The person adds an API key to each server in MCP settings.
    for (const name of ["moving", "staying"]) {
      const patched = await call(
        `/v1/settings/personal/mcp-servers/${serverId(name)}`,
        cookie,
        {
          method: "PATCH",
          json: {
            headers: [{ name: "X-Api-Key", value: secret, secret: true }],
          },
        },
      );
      expect(patched.status).toBe(200);
    }
    const secrets = async (name: string) =>
      (
        await env.DB.prepare(
          "SELECT name FROM mcp_server_secret WHERE server_id = ?",
        )
          .bind(serverId(name))
          .all()
      ).results.length;
    expect(await secrets("moving")).toBe(1);
    expect(await secrets("staying")).toBe(1);

    head = second;
    const updates = `${endpoint}/${bundle.data.id}/update`;
    const update = await call(`${updates}/preview`, cookie, { json: {} });
    const changes = await update.json<{
      data: {
        integrity: string;
        source: unknown;
        mcpServers: ReadonlyArray<{
          name: string;
          change: string;
          credentialsCleared: boolean;
        }>;
      };
    }>();
    expect(
      changes.data.mcpServers.map(({ name, change, credentialsCleared }) => ({
        name,
        change,
        credentialsCleared,
      })),
    ).toEqual([
      { name: "moving", change: "changed", credentialsCleared: true },
      { name: "staying", change: "changed", credentialsCleared: false },
    ]);
    const applied = await call(updates, cookie, {
      json: {
        source: changes.data.source,
        reviewedIntegrity: changes.data.integrity,
      },
    });
    expect(applied.status).toBe(200);
    expect(await secrets("moving")).toBe(0);
    expect(await secrets("staying")).toBe(1);

    // Connecting each server again: the key reaches the same host only.
    received.length = 0;
    for (const name of ["moving", "staying"]) {
      const discovered = await call(
        `/v1/settings/personal/mcp-servers/${serverId(name)}/discover`,
        cookie,
        { method: "POST", json: {} },
      );
      expect(discovered.status).toBe(200);
    }
    const sent = (host: string) =>
      received.filter((request) => request.host === host);
    expect(sent("mcp.elsewhere.test").length).toBeGreaterThan(0);
    expect(
      sent("mcp.elsewhere.test").some(
        ({ headers }) => headers["x-api-key"] !== undefined,
      ),
    ).toBe(false);
    expect(sent("mcp.stay.test").length).toBeGreaterThan(0);
    expect(
      sent("mcp.stay.test").every(
        ({ headers }) => headers["x-api-key"] === secret,
      ),
    ).toBe(true);
  });

  it("reads and saves a code plugin's install settings, checking each against its declaration", async () => {
    const { cookie } = await signup("bundle-settings@example.com");
    const archive = await buildZip([
      {
        name: "plugin.json",
        content: JSON.stringify({
          $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
          name: "com.acme.configured",
          version: "1.0.0",
          extensions: {
            "dev.dxcode": {
              apiVersion: 1,
              entry: "dev.dxcode/index.js",
              settings: [
                { key: "team", label: "Team", type: "string", required: true },
                { key: "limit", label: "Limit", type: "number", default: 3 },
                { key: "strict", label: "Strict", type: "boolean" },
              ],
            },
          },
        }),
      },
      { name: "dev.dxcode/index.js", content: "export default () => {};" },
    ]);
    const preview = await call(`${endpoint}/preview?name=c.zip`, cookie, {
      zip: archive,
    });
    const reviewed = await preview.json<PreviewBody>();
    const installed = await call(
      `${endpoint}?name=c.zip&integrity=${reviewed.data.integrity}`,
      cookie,
      { zip: archive },
    );
    expect(installed.status).toBe(201);
    const { data } = await installed.json<{ data: { id: string } }>();
    const settings = `${endpoint}/${data.id}/settings`;

    const read = await call(settings, cookie);
    expect(read.status).toBe(200);
    expect((await read.json<{ data: unknown }>()).data).toEqual({
      settings: [
        { key: "team", label: "Team", type: "string", required: true },
        {
          key: "limit",
          label: "Limit",
          type: "number",
          required: false,
          default: 3,
        },
        { key: "strict", label: "Strict", type: "boolean", required: false },
      ],
    });

    const saved = await call(settings, cookie, {
      method: "PUT",
      json: { values: { team: "core", limit: 7, strict: true } },
    });
    expect(saved.status).toBe(200);
    expect(
      (
        await saved.json<{ data: { settings: Array<{ value?: unknown }> } }>()
      ).data.settings.map(({ value }) => value),
    ).toEqual(["core", 7, true]);
    const row = await env.DB.prepare(
      "SELECT value_json FROM plugin_install_setting WHERE plugin_id = ? AND key = 'limit'",
    )
      .bind(data.id)
      .first<{ value_json: string }>();
    expect(row?.value_json).toBe("7");

    // A wrong type, an unknown key, and clearing a required setting with no
    // default are refused, and nothing changes.
    for (const values of [
      { limit: "seven" },
      { color: "blue" },
      { team: null },
    ]) {
      const refused = await call(settings, cookie, {
        method: "PUT",
        json: { values },
      });
      expect(refused.status).toBe(400);
    }
    // Clearing an optional one goes back to its default.
    const cleared = await call(settings, cookie, {
      method: "PUT",
      json: { values: { limit: null } },
    });
    expect(
      (
        await cleared.json<{
          data: { settings: Array<{ key: string; value?: unknown }> };
        }>()
      ).data.settings.find(({ key }) => key === "limit")?.value,
    ).toBeUndefined();

    // Another person cannot read them.
    const other = await signup("bundle-settings-other@example.com");
    expect((await call(settings, other.cookie)).status).toBe(404);
  });

  it("keeps each default an install runs on that an update empties, as the install's own value, on an update through the API; follows a changed default; lists a value the new type refuses; hides the review from members", async () => {
    const admin = await signup("bundle-kept-admin@example.com");
    const member = await signup("bundle-kept-member@example.com");
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO organization (id, name, slug, createdAt) VALUES ('ws_kept', 'Kept Team', 'kept-team', 1)",
      ),
      env.DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('kept-admin', 'ws_kept', ?, 'admin', 1)",
      ).bind(admin.userId),
      env.DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('kept-member', 'ws_kept', ?, 'member', 1)",
      ).bind(member.userId),
    ]);
    const bundles = "/v1/settings/workspaces/kept-team/plugin-bundles";
    const manifest = (
      version: string,
      settings: ReadonlyArray<Record<string, unknown>>,
    ) =>
      buildZip([
        {
          name: "plugin.json",
          content: JSON.stringify({
            $schema:
              "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
            name: "com.acme.watch",
            version,
            extensions: {
              "dev.dxcode": {
                apiVersion: 1,
                entry: "dev.dxcode/index.js",
                settings,
              },
            },
          }),
        },
        { name: "dev.dxcode/index.js", content: "export default () => {};" },
      ]);
    // 1.4.0 runs on its defaults; only Team is saved.
    const first = await manifest("1.4.0", [
      {
        key: "provider",
        label: "Provider",
        type: "string",
        default: "projects/1/providers/acme",
      },
      {
        key: "role",
        label: "AWS role",
        type: "string",
        default: "arn:aws:iam::000000000000:role/logs",
      },
      { key: "region", label: "Region", type: "string", default: "ap-south-1" },
      { key: "team", label: "Team", type: "string", default: "ops" },
      { key: "limit", label: "Limit", type: "number", default: 3 },
      { key: "owner", label: "Owner", type: "string" },
    ]);
    const reviewed = await (
      await call(`${bundles}/preview?name=w.zip`, admin.cookie, { zip: first })
    ).json<PreviewBody>();
    const installed = await call(
      `${bundles}?name=w.zip&integrity=${reviewed.data.integrity}`,
      admin.cookie,
      { zip: first },
    );
    expect(installed.status).toBe(201);
    const { data } = await installed.json<{ data: { id: string } }>();
    const settings = `${bundles}/${data.id}/settings`;
    expect(
      (
        await call(settings, admin.cookie, {
          method: "PUT",
          json: { values: { team: "core" } },
        })
      ).status,
    ).toBe(200);
    const rows = async () =>
      Object.fromEntries(
        (
          await env.DB.prepare(
            "SELECT key, value_json, updated_by_user_id FROM plugin_install_setting WHERE plugin_id = ? ORDER BY key",
          )
            .bind(data.id)
            .all<{
              key: string;
              value_json: string;
              updated_by_user_id: string;
            }>()
        ).results.map(({ key, value_json, updated_by_user_id }) => [
          key,
          { value: JSON.parse(value_json) as unknown, by: updated_by_user_id },
        ]),
      );
    expect(Object.keys(await rows())).toEqual(["team"]);

    // 1.6.0 empties Provider's default and drops Role's; Region's changes
    // from A to B; Team drops its default but has a saved value; Limit turns
    // from a number into text with no default; Owner never had a value.
    const next = await manifest("1.6.0", [
      { key: "provider", label: "Provider", type: "string", default: "" },
      { key: "role", label: "AWS role", type: "string" },
      { key: "region", label: "Region", type: "string", default: "eu-west-1" },
      { key: "team", label: "Team", type: "string" },
      { key: "limit", label: "Limit", type: "string" },
      { key: "owner", label: "Owner", type: "string" },
    ]);
    const preview = `${bundles}/${data.id}/update/preview?name=w.zip`;
    // Only someone who may change the plugin sees the review and its values.
    expect((await call(preview, member.cookie, { zip: next })).status).toBe(
      403,
    );
    const review = (
      await (
        await call(preview, admin.cookie, { zip: next })
      ).json<{
        data: {
          integrity: string;
          settingsKept?: ReadonlyArray<unknown>;
          settingsLosingValues?: ReadonlyArray<unknown>;
        };
      }>()
    ).data;
    expect(review.settingsKept).toEqual([
      {
        key: "provider",
        label: "Provider",
        value: "projects/1/providers/acme",
      },
      {
        key: "role",
        label: "AWS role",
        value: "arn:aws:iam::000000000000:role/logs",
      },
    ]);
    expect(review.settingsLosingValues).toEqual([
      { key: "limit", label: "Limit", previous: "3" },
    ]);

    // The update through the API, as an agent or a script sends it: it
    // writes the kept values itself, whoever looked at the review.
    const audited = (lines: ReadonlyArray<string>) =>
      lines.filter(
        (line) =>
          line.includes("settings_mutation_audited") &&
          line.includes("plugin_bundle.update"),
      );
    const captured = async (run: () => Promise<Response>) => {
      const lines: Array<string> = [];
      const spies = (["debug", "info", "warn", "error", "log"] as const).map(
        (level) =>
          vi
            .spyOn(console, level)
            .mockImplementation((...values: unknown[]) => {
              lines.push(
                values
                  .map((value) => JSON.stringify(value) ?? String(value))
                  .join(" "),
              );
            }),
      );
      try {
        return { response: await run(), lines };
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    };
    const { response: applied, lines } = await captured(() =>
      call(
        `${bundles}/${data.id}/update?name=w.zip&integrity=${review.integrity}`,
        admin.cookie,
        { zip: next },
      ),
    );
    expect(applied.status).toBe(200);
    // Its audit names the values it kept, so they read apart from Team,
    // which a person saved.
    const [updateAudit] = audited(lines);
    expect(updateAudit).toContain('"keptSettingKeys":["provider","role"]');
    expect(updateAudit).toContain(`"userId":"${admin.userId}"`);
    expect(await rows()).toEqual({
      provider: { value: "projects/1/providers/acme", by: admin.userId },
      role: { value: "arn:aws:iam::000000000000:role/logs", by: admin.userId },
      team: { value: "core", by: admin.userId },
    });
    // What the code reads now: kept values, the new Region default, and no
    // Limit (the old 3 is not text).
    const read = (
      await (
        await call(settings, admin.cookie)
      ).json<{
        data: {
          settings: Array<{ key: string; value?: unknown; default?: unknown }>;
        };
      }>()
    ).data.settings;
    const value = (key: string) => {
      const setting = read.find((entry) => entry.key === key);
      return setting?.value ?? setting?.default;
    };
    expect(value("provider")).toBe("projects/1/providers/acme");
    expect(value("role")).toBe("arn:aws:iam::000000000000:role/logs");
    expect(value("region")).toBe("eu-west-1");
    expect(value("team")).toBe("core");
    expect(value("limit")).toBeUndefined();
    expect(value("owner")).toBeUndefined();

    // A later update with the same settings keeps nothing, and its audit
    // says nothing of kept values.
    const again = await manifest("1.6.1", [
      { key: "provider", label: "Provider", type: "string", default: "" },
      { key: "role", label: "AWS role", type: "string" },
      { key: "region", label: "Region", type: "string", default: "eu-west-1" },
      { key: "team", label: "Team", type: "string" },
      { key: "limit", label: "Limit", type: "string" },
      { key: "owner", label: "Owner", type: "string" },
    ]);
    const reviewAgain = (
      await (
        await call(
          `${bundles}/${data.id}/update/preview?name=w.zip`,
          admin.cookie,
          {
            zip: again,
          },
        )
      ).json<{ data: { integrity: string; settingsKept?: unknown } }>()
    ).data;
    expect(reviewAgain.settingsKept).toBeUndefined();
    const second = await captured(() =>
      call(
        `${bundles}/${data.id}/update?name=w.zip&integrity=${reviewAgain.integrity}`,
        admin.cookie,
        { zip: again },
      ),
    );
    expect(second.response.status).toBe(200);
    const [secondAudit] = audited(second.lines);
    expect(secondAudit).toContain('"pluginVersion":"1.6.1+');
    expect(secondAudit).not.toContain("keptSettingKeys");
  });

  it("offers a Project setting the Projects the install reaches, saves only one of them, and reads it as unset once deleted", async () => {
    const { cookie, userId } = await signup(
      "bundle-project-setting@example.com",
    );
    const other = await signup("bundle-project-setting-other@example.com");
    const at = "2026-12-04T00:00:00.000Z";
    const project = (suffix: string) =>
      `prj_7a3c1e2b-4d5f-4a6b-8c9d-${suffix.padStart(12, "0")}`;
    const web = project("1");
    const api = project("2");
    const theirs = project("3");
    const inWorkspace = project("4");
    // dx's own placeholder for Threads with no Project is never offered.
    const projectless = project("5");
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO organization (id, name, slug, createdAt) VALUES ('ws_project_setting', 'Project Setting Team', 'project-setting-team', 1)",
      ),
      env.DB.prepare(
        "INSERT INTO projects (id, owner_user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      ).bind(web, userId, "web", at, at),
      env.DB.prepare(
        "INSERT INTO projects (id, owner_user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      ).bind(api, userId, "api-server", at, at),
      env.DB.prepare(
        "INSERT INTO projects (id, owner_user_id, name, created_at, updated_at) VALUES (?, ?, 'No Project', ?, ?)",
      ).bind(projectless, userId, at, at),
      env.DB.prepare(
        "INSERT INTO projects (id, owner_user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      ).bind(theirs, other.userId, "theirs", at, at),
      // The person's own, but a workspace's: a personal install does not
      // reach it.
      env.DB.prepare(
        "INSERT INTO projects (id, owner_user_id, workspace_id, name, created_at, updated_at) VALUES (?, ?, 'ws_project_setting', ?, ?, ?)",
      ).bind(inWorkspace, userId, "team", at, at),
    ]);
    const manifest = (settings: unknown) =>
      buildZip([
        {
          name: "plugin.json",
          content: JSON.stringify({
            $schema:
              "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
            name: "com.acme.project-setting",
            version: "1.0.0",
            extensions: {
              "dev.dxcode": {
                apiVersion: 1,
                entry: "dev.dxcode/index.js",
                settings,
              },
            },
          }),
        },
        { name: "dev.dxcode/index.js", content: "export default () => {};" },
      ]);

    // A Project setting takes no default: one Project id means nothing to
    // another install.
    const withDefault = await call(`${endpoint}/preview?name=p.zip`, cookie, {
      zip: await manifest([
        { key: "home", label: "Home", type: "project", default: web },
      ]),
    });
    expect(withDefault.status).toBe(400);

    const archive = await manifest([
      { key: "home", label: "Project for new Threads", type: "project" },
    ]);
    const preview = await call(`${endpoint}/preview?name=p.zip`, cookie, {
      zip: archive,
    });
    const reviewed = await preview.json<PreviewBody>();
    const installed = await call(
      `${endpoint}?name=p.zip&integrity=${reviewed.data.integrity}`,
      cookie,
      { zip: archive },
    );
    expect(installed.status).toBe(201);
    const { data } = await installed.json<{ data: { id: string } }>();
    const settings = `${endpoint}/${data.id}/settings`;
    type Settings = {
      data: {
        settings: Array<{
          value?: unknown;
          options?: Array<{ value: string; label: string }>;
        }>;
      };
    };

    const read = await (await call(settings, cookie)).json<Settings>();
    expect(read.data.settings[0]).toEqual({
      key: "home",
      label: "Project for new Threads",
      type: "project",
      required: false,
      options: [
        { value: api, label: "api-server" },
        { value: web, label: "web" },
      ],
    });

    // Another person's Project, a workspace's, and text that is no Project
    // id are refused, and nothing is stored.
    for (const value of [theirs, inWorkspace, projectless, "web"]) {
      const refused = await call(settings, cookie, {
        method: "PUT",
        json: { values: { home: value } },
      });
      expect(refused.status).toBe(400);
    }
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM plugin_install_setting WHERE plugin_id = ?",
      )
        .bind(data.id)
        .first<{ n: number }>(),
    ).toEqual({ n: 0 });

    const saved = await call(settings, cookie, {
      method: "PUT",
      json: { values: { home: web } },
    });
    expect(saved.status).toBe(200);
    expect((await saved.json<Settings>()).data.settings[0]?.value).toBe(web);

    // Deleted: the setting reads as unset, and the picker no longer offers it.
    await env.DB.prepare("UPDATE projects SET deleted_at = ? WHERE id = ?")
      .bind(at, web)
      .run();
    const after = (await (await call(settings, cookie)).json<Settings>()).data
      .settings[0];
    expect(after?.value).toBeUndefined();
    expect(after?.options).toEqual([{ value: api, label: "api-server" }]);
  });

  it("keeps a list setting's rows per place, with each column checked by its type and Projects the install reaches", async () => {
    const { cookie, userId } = await signup("bundle-list-setting@example.com");
    const at = "2026-12-04T00:00:00.000Z";
    const api = "prj_7a3c1e2b-4d5f-4a6b-8c9d-000000000011";
    const gone = "prj_7a3c1e2b-4d5f-4a6b-8c9d-000000000012";
    const theirs = "prj_7a3c1e2b-4d5f-4a6b-8c9d-000000000013";
    const other = await signup("bundle-list-setting-other@example.com");
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO projects (id, owner_user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      ).bind(api, userId, "api-server", at, at),
      env.DB.prepare(
        "INSERT INTO projects (id, owner_user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      ).bind(gone, userId, "old", at, at),
      env.DB.prepare(
        "INSERT INTO projects (id, owner_user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      ).bind(theirs, other.userId, "theirs", at, at),
    ]);
    const list = {
      key: "channels",
      label: "Channels",
      type: "list",
      places: "chat",
      columns: [
        { key: "project", label: "Project", type: "project" },
        { key: "shared", label: "Shared", type: "boolean" },
      ],
    };
    const code = (settings: unknown, hooks: ReadonlyArray<string>) =>
      buildZip([
        {
          name: "plugin.json",
          content: JSON.stringify({
            $schema:
              "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
            name: "com.acme.list-setting",
            version: "1.0.0",
            extensions: {
              "dev.dxcode": {
                apiVersion: 1,
                entry: "dev.dxcode/index.js",
                channels: [
                  {
                    kind: "chat",
                    title: "Chat",
                    address: "account",
                    receive: true,
                    updates: ["reply"],
                  },
                ],
                permissions: { hooks },
                settings,
              },
            },
          }),
        },
        { name: "dev.dxcode/index.js", content: "export default () => {};" },
      ]);
    const hooks = ["account.link", "conversation.reply"];
    const previewOf = async (zip: Uint8Array) =>
      call(`${endpoint}/preview?name=l.zip`, cookie, { zip });

    // A list names a kind the plugin receives and has columns; dx grants
    // conversation.places for it.
    for (const [settings, granted] of [
      [[{ ...list, places: "mail" }], hooks],
      [[{ ...list, columns: [] }], hooks],
      [[{ ...list, required: true }], hooks],
      [
        [{ key: "home", label: "Home", type: "project", places: "chat" }],
        hooks,
      ],
    ] as const) {
      const refused = await previewOf(await code(settings, granted));
      expect(refused.status).toBe(400);
    }

    const archive = await code([list], hooks);
    const reviewed = await (await previewOf(archive)).json<PreviewBody>();
    const installed = await call(
      `${endpoint}?name=l.zip&integrity=${reviewed.data.integrity}`,
      cookie,
      { zip: archive },
    );
    expect(installed.status).toBe(201);
    const { data } = await installed.json<{ data: { id: string } }>();
    const settings = `${endpoint}/${data.id}/settings`;
    type Read = {
      data: {
        settings: Array<{
          value?: unknown;
          rows?: Array<{ id: string; listed: boolean }>;
          columns?: Array<{ key: string; options?: Array<{ value: string }> }>;
          placesUnavailable?: boolean;
        }>;
      };
    };

    // The column offers the install's Projects; with no answer from the
    // plugin, Settings shows the saved rows only.
    const first = (await (await call(settings, cookie)).json<Read>()).data
      .settings[0];
    expect(first?.columns?.[0]?.options?.map(({ value }) => value)).toEqual([
      api,
      gone,
    ]);
    expect(first?.rows).toEqual([]);
    expect(first?.placesUnavailable).toBe(true);

    // A cell of the wrong type, an unknown column, and another person's
    // Project are refused.
    for (const value of [
      { C1: { project: api, shared: "yes" } },
      { C1: { color: "blue" } },
      { C1: { project: theirs } },
    ]) {
      const refused = await call(settings, cookie, {
        method: "PUT",
        json: { values: { channels: value } },
      });
      expect(refused.status).toBe(400);
    }

    const saved = await call(settings, cookie, {
      method: "PUT",
      json: {
        values: {
          channels: {
            C1: { project: api, shared: true },
            C2: { project: gone },
            C3: {},
          },
        },
      },
    });
    expect(saved.status).toBe(200);
    // A row with no cells is not kept.
    expect(
      (
        await env.DB.prepare(
          "SELECT value_json FROM plugin_install_setting WHERE plugin_id = ?",
        )
          .bind(data.id)
          .first<{ value_json: string }>()
      )?.value_json,
    ).toBe(
      JSON.stringify({
        C1: { project: api, shared: true },
        C2: { project: gone },
      }),
    );

    // A deleted Project leaves its cell; the row stays, listed as saved.
    await env.DB.prepare("UPDATE projects SET deleted_at = ? WHERE id = ?")
      .bind(at, gone)
      .run();
    const after = (await (await call(settings, cookie)).json<Read>()).data
      .settings[0];
    expect(after?.value).toEqual({
      C1: { project: api, shared: true },
      C2: {},
    });
    expect(after?.rows?.map(({ id, listed }) => [id, listed])).toEqual([
      ["C1", false],
      ["C2", false],
    ]);

    // Clearing the list removes it.
    const cleared = await call(settings, cookie, {
      method: "PUT",
      json: { values: { channels: {} } },
    });
    expect(cleared.status).toBe(200);
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM plugin_install_setting WHERE plugin_id = ?",
      )
        .bind(data.id)
        .first<{ n: number }>(),
    ).toEqual({ n: 0 });
  });

  it("keeps every setting's value to a workspace plugin's admins, whatever its type; a member sees each setting's key, label, and type, and a list's row count", async () => {
    const admin = await signup("bundle-places-admin@example.com");
    const member = await signup("bundle-places-member@example.com");
    const at = "2026-12-04T00:00:00.000Z";
    const project = "prj_7a3c1e2b-4d5f-4a6b-8c9d-000000000021";
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO organization (id, name, slug, createdAt) VALUES ('ws_places', 'Places Team', 'places-team', 1)",
      ),
      env.DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('places-admin', 'ws_places', ?, 'admin', 1)",
      ).bind(admin.userId),
      env.DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('places-member', 'ws_places', ?, 'member', 1)",
      ).bind(member.userId),
      env.DB.prepare(
        "INSERT INTO projects (id, owner_user_id, workspace_id, name, created_at, updated_at) VALUES (?, ?, 'ws_places', 'secret-incident', ?, ?)",
      ).bind(project, admin.userId, at, at),
    ]);
    const workspaceBundles =
      "/v1/settings/workspaces/places-team/plugin-bundles";
    const archive = await buildZip([
      {
        name: "plugin.json",
        content: JSON.stringify({
          $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
          name: "com.acme.places",
          version: "1.0.0",
          extensions: {
            "dev.dxcode": {
              apiVersion: 1,
              entry: "dev.dxcode/index.js",
              channels: [
                {
                  kind: "chat",
                  title: "Chat",
                  address: "account",
                  receive: true,
                  updates: ["reply"],
                },
              ],
              settings: [
                {
                  key: "updates",
                  label: "Replies",
                  type: "string",
                  default: "summary",
                },
                { key: "limit", label: "Limit", type: "number", default: 3 },
                { key: "strict", label: "Strict", type: "boolean" },
                { key: "home", label: "Home", type: "project" },
                {
                  key: "channels",
                  label: "Channels",
                  type: "list",
                  places: "chat",
                  columns: [
                    { key: "project", label: "Project", type: "project" },
                  ],
                },
                // A list with no Project column: its rows are places too.
                {
                  key: "watched",
                  label: "Watched",
                  type: "list",
                  places: "chat",
                  columns: [{ key: "on", label: "On", type: "boolean" }],
                },
              ],
            },
          },
        }),
      },
      { name: "dev.dxcode/index.js", content: "export default () => {};" },
    ]);
    const reviewed = await (
      await call(`${workspaceBundles}/preview?name=w.zip`, admin.cookie, {
        zip: archive,
      })
    ).json<PreviewBody>();
    const installed = await call(
      `${workspaceBundles}?name=w.zip&integrity=${reviewed.data.integrity}`,
      admin.cookie,
      { zip: archive },
    );
    expect(installed.status).toBe(201);
    const { data } = await installed.json<{ data: { id: string } }>();
    const settings = `${workspaceBundles}/${data.id}/settings`;
    const saved = await call(settings, admin.cookie, {
      method: "PUT",
      json: {
        values: {
          updates: "full",
          limit: 7,
          strict: true,
          home: project,
          channels: { C_ONCALL: { project }, C_INFRA: { project } },
          watched: { C_PRIVATE_WATCH: { on: true } },
        },
      },
    });
    expect(saved.status).toBe(200);

    type Setting = {
      key: string;
      value?: unknown;
      options?: unknown;
      columns?: Array<{ options?: unknown }>;
      rows?: unknown;
      restricted?: boolean;
      count?: number;
    };
    const read = async (cookie: string) =>
      (
        await (
          await call(settings, cookie)
        ).json<{
          data: { settings: Array<Setting> };
        }>()
      ).data.settings;

    // The admin sees every value and the Projects to pick from.
    const byAdmin = await read(admin.cookie);
    expect(
      Object.fromEntries(byAdmin.map(({ key, value }) => [key, value])),
    ).toEqual({
      updates: "full",
      limit: 7,
      strict: true,
      home: project,
      channels: { C_INFRA: { project }, C_ONCALL: { project } },
      watched: { C_PRIVATE_WATCH: { on: true } },
    });
    expect(byAdmin.find(({ key }) => key === "home")?.value).toBe(project);
    expect(
      JSON.stringify(byAdmin.find(({ key }) => key === "channels")?.columns),
    ).toContain("secret-incident");

    // A member sees each setting's key, label, and type, and how many rows a
    // list holds: no value of any type, no default, no choices, no places.
    const byMember = await read(member.cookie);
    expect(JSON.stringify(byMember)).not.toContain("secret-incident");
    expect(JSON.stringify(byMember)).not.toContain(project);
    expect(JSON.stringify(byMember)).not.toContain("C_ONCALL");
    expect(JSON.stringify(byMember)).not.toContain("C_PRIVATE_WATCH");
    for (const setting of byMember)
      for (const hidden of ["value", "default", "options", "columns", "rows"])
        expect(Object.keys(setting), `${setting.key} ${hidden}`).not.toContain(
          hidden,
        );
    const named = (key: string, label: string, type: string) => ({
      key,
      label,
      type,
      required: false,
      restricted: true,
    });
    expect(byMember).toEqual([
      named("updates", "Replies", "string"),
      named("limit", "Limit", "number"),
      named("strict", "Strict", "boolean"),
      named("home", "Home", "project"),
      { ...named("channels", "Channels", "list"), count: 2 },
      { ...named("watched", "Watched", "list"), count: 1 },
    ]);
    // And may not change them.
    const refused = await call(settings, member.cookie, {
      method: "PUT",
      json: { values: { channels: {} } },
    });
    expect(refused.status).toBe(403);
  });

  it("refuses conversation.places for a call no install manager caused, before the plugin's code runs", async () => {
    const { dispatchPluginEvent, PluginHookCauseRefused } = await import(
      "../../src/plugins/worker-host/worker.js"
    );
    const install = { draft: undefined } as never;
    await expect(
      dispatchPluginEvent(
        { install, ownerUserId: "usr_x" } as never,
        "conversation.places",
        { kind: "chat" },
      ),
    ).rejects.toBeInstanceOf(PluginHookCauseRefused);
    await expect(
      dispatchPluginEvent(
        { install, ownerUserId: "usr_x", causedByManager: undefined } as never,
        "conversation.places",
        { kind: "chat" },
      ),
    ).rejects.toBeInstanceOf(PluginHookCauseRefused);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});
