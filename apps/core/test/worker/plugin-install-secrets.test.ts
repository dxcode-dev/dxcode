import { env } from "cloudflare:test";
import {
  type ProjectId,
  ProjectRepository,
  type ThreadId,
  ThreadRepository,
  type UserId,
} from "@dx/domain";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import app from "../../src/app.js";
import type { Bindings } from "../../src/http/types.js";
import { resolveExecutionEnvironment } from "../../src/settings/environment-variables/execution.js";
import { buildZip } from "../../src/settings/plugins/bundles/zip-fixture.js";
import { TEST_CONFIG_ENCRYPTION_KEYS } from "../../src/testing/bindings.js";
import { project, thread } from "./fixtures.js";
import { runRepositories } from "./runtime.js";

/*
 * Secrets a plugin install holds itself, end to end: the plugin's real code
 * on a Dynamic Worker calls ctx.secrets through a direct trigger, a person
 * uses the routes, and Threads resolve their environment from real D1.
 * The unit tests in settings/plugins/bundles/install-secrets.test.ts cover
 * the move, the warning, and removal on SQLite. Ways it could fail here:
 *
 * 1. A marked name falls back to the workspace's secret of the same name,
 *    so a value dx moved (or a copy someone left) still answers.
 * 2. The code writes a name its manifest marks `admin`, or one it does not
 *    mark at all, so it could overwrite what an admin entered or plant a
 *    value Secrets & Env Vars never shows.
 * 3. One workspace's install reads another's value of the same plugin.
 * 4. A member who may not change the plugin enters or deletes a secret, or
 *    a route hands a value back.
 * 5. A Thread's commands receive an install secret.
 * 6. An update to a version that marks a workspace secret leaves it in the
 *    workspace, or loses it, so the plugin breaks.
 * 7. A personal install reads or writes its own secret, in the host or in
 *    its service's environment, though the person's workspace turns
 *    personal secrets off for plugins.
 * 8. A personal access token with settings:write enters or deletes a
 *    plugin's secret, which a workspace variable's write refuses without a
 *    browser session.
 * 9. The same token updates or installs a plugin whose version marks a
 *    name, and the move deletes the person's variable without a session; or
 *    the check refuses a token's update that moves nothing.
 */

const origin = "http://dx.test";
const bindings: Bindings = {
  DB: env.DB,
  LOADER: (env as unknown as { LOADER: WorkerLoader }).LOADER,
  DX_ENV: "local",
  DX_AUTH_URL: origin,
  DX_AUTH_TRUSTED_ORIGINS: origin,
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  BETTER_AUTH_SECRET: "install-secrets-secret-00000000000000",
  PLUGIN_TRIGGER_DELIVERY: env.PLUGIN_TRIGGER_DELIVERY,
};

interface Person {
  readonly cookie: string;
  readonly userId: UserId;
}

const signUp = async (handle: string): Promise<Person> => {
  const email = `${handle}-${crypto.randomUUID()}@example.test`;
  const response = await app.request(
    "/api/auth/sign-up/email",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "cf-connecting-ip": `203.0.113.${Math.floor(Math.random() * 250) + 1}`,
      },
      body: JSON.stringify({
        name: handle,
        email,
        password: "install-secrets-password-1",
      }),
    },
    bindings,
  );
  expect(response.status).toBe(200);
  const user = await env.DB.prepare('SELECT id FROM "user" WHERE email = ?')
    .bind(email)
    .first<{ id: string }>();
  return {
    cookie: response.headers.get("set-cookie")?.split(";", 1)[0] ?? "",
    userId: (user?.id ?? "") as UserId,
  };
};

const request = async (
  person: Person,
  path: string,
  init: {
    readonly method?: string;
    readonly body?: unknown;
    readonly zip?: Uint8Array;
  } = {},
) => {
  const response = await app.request(
    path,
    {
      method: init.method ?? "GET",
      headers: {
        cookie: person.cookie,
        origin,
        "content-type":
          init.zip === undefined ? "application/json" : "application/zip",
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      ...(init.zip === undefined ? {} : { body: init.zip.slice() }),
    },
    bindings,
  );
  return {
    status: response.status,
    text: await response.text(),
  };
};

/** A workspace Ada owns, Ben is a member of, with a Project and a Thread. */
const workspace = async (ada: Person, ben: Person) => {
  const id = `org_${crypto.randomUUID()}`;
  const slug = `team-${crypto.randomUUID().slice(0, 8)}`;
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, 1)",
    ).bind(id, "Team", slug),
    ...(
      [
        [ada, "owner"],
        [ben, "member"],
      ] as const
    ).map(([person, role]) =>
      env.DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, 1)",
      ).bind(`mem_${crypto.randomUUID()}`, id, person.userId, role),
    ),
  ]);
  const projectId = `prj_${crypto.randomUUID()}` as ProjectId;
  const threadId = `thr_${crypto.randomUUID()}` as ThreadId;
  await runRepositories(
    Effect.gen(function* () {
      yield* (yield* ProjectRepository).insert(
        project(projectId, ada.userId, `p-${projectId.slice(4, 12)}`),
      );
      yield* (yield* ThreadRepository).insert(
        thread(threadId, projectId, ada.userId),
      );
    }),
  );
  await env.DB.prepare("UPDATE projects SET workspace_id = ?2 WHERE id = ?1")
    .bind(projectId, id)
    .run();
  return { id, slug, threadId };
};

const secretsOf = (marked: boolean) => [
  marked ? { name: "BOT_TOKEN", from: "install" } : "BOT_TOKEN",
  marked ? { name: "SIGNING_SECRET", from: "admin" } : "SIGNING_SECRET",
  "SHARED_KEY",
];

/** A plugin whose `secrets` trigger runs ctx.secrets as the body says. */
const pluginZip = (
  version: string,
  marked: boolean,
  name = "com.example.keeper",
) =>
  buildZip([
    {
      name: "plugin.json",
      content: JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
        name,
        displayName: "Keeper",
        version,
        extensions: {
          "dev.dxcode": {
            apiVersion: 1,
            entry: "dev.dxcode/index.js",
            triggers: [{ name: "secrets", delivery: "direct", headers: [] }],
            permissions: { secrets: secretsOf(marked) },
          },
        },
      }),
    },
    {
      name: "dev.dxcode/index.js",
      content: `export default (dx) => {
  dx.on("trigger.request", async (event, ctx) => {
    const { op, name, value } = JSON.parse(event.body || "{}");
    try {
      if (op === "get") return { status: 200, body: { value: (await ctx.secrets.get(name)) ?? null } };
      if (op === "set") { await ctx.secrets.set(name, value); return { status: 200, body: { ok: true } }; }
      if (op === "delete") { await ctx.secrets.delete(name); return { status: 200, body: { ok: true } }; }
      return { status: 400, body: { error: "op" } };
    } catch (error) {
      return { status: 200, body: { refused: String(error.message) } };
    }
  });
};`,
    },
  ]);

const install = async (person: Person, base: string, zip: Uint8Array) => {
  const preview = await request(person, `${base}/preview?name=k.zip`, {
    method: "POST",
    zip,
  });
  expect(preview.status).toBe(200);
  const { integrity } = JSON.parse(preview.text).data;
  const installed = await request(
    person,
    `${base}?name=k.zip&integrity=${integrity}`,
    { method: "POST", zip },
  );
  expect(installed.status).toBe(201);
  return JSON.parse(installed.text).data.id as string;
};

/** Runs the plugin's code through its direct trigger. */
const asPlugin = async (pluginId: string, input: unknown) => {
  const { directTriggerUrl } = await import(
    "../../src/settings/triggers/direct.js"
  );
  const url = await directTriggerUrl(bindings, env.DB, pluginId, "secrets");
  if (url === undefined) throw new Error("Expected a trigger URL.");
  const response = await app.request(
    url,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    },
    bindings,
  );
  expect(response.status).toBe(200);
  return (await response.json()) as {
    readonly value?: string | null;
    readonly ok?: true;
    readonly refused?: string;
  };
};

const saveWorkspaceSecret = async (
  person: Person,
  slug: string,
  name: string,
  value: string,
) => {
  const saved = await request(
    person,
    `/v1/settings/workspaces/${slug}/environment-variables`,
    {
      method: "POST",
      body: { scope: "workspace", name, kind: "secret", value },
    },
  );
  expect(saved.status).toBe(201);
};

const threadEnvironment = async (threadId: ThreadId) =>
  (await Effect.runPromise(resolveExecutionEnvironment(bindings, threadId)))
    .values;

describe("secrets a plugin install holds itself", () => {
  it("serves only the install's own values, written only as the manifest marks", async () => {
    const [ada, ben, cat, dan] = await Promise.all([
      signUp("ada"),
      signUp("ben"),
      signUp("cat"),
      signUp("dan"),
    ]);
    const acme = await workspace(ada, ben);
    // A person belongs to one workspace, so Globex has people of its own.
    const globex = await workspace(cat, dan);
    const base = (slug: string) =>
      `/v1/settings/workspaces/${slug}/plugin-bundles`;
    // A copy someone left in the workspace before the plugin marked it.
    await saveWorkspaceSecret(ada, acme.slug, "SHARED_KEY", "shared-acme");
    await saveWorkspaceSecret(ada, acme.slug, "BOT_TOKEN", "left-behind");
    const acmeId = await install(
      ada,
      base(acme.slug),
      await pluginZip("1.0.0", true),
    );
    // Installing a version that marks BOT_TOKEN moved it into the install.
    expect(await asPlugin(acmeId, { op: "get", name: "BOT_TOKEN" })).toEqual({
      value: "left-behind",
    });
    await saveWorkspaceSecret(ada, acme.slug, "BOT_TOKEN", "new-copy");

    // 1. A marked name reads the install's value, never the workspace copy;
    //    an unmarked one keeps today's lookup.
    expect(
      await asPlugin(acmeId, { op: "set", name: "BOT_TOKEN", value: "xoxb-1" }),
    ).toEqual({ ok: true });
    expect(await asPlugin(acmeId, { op: "get", name: "BOT_TOKEN" })).toEqual({
      value: "xoxb-1",
    });
    expect(
      await asPlugin(acmeId, { op: "get", name: "SIGNING_SECRET" }),
    ).toEqual({ value: null });
    expect(await asPlugin(acmeId, { op: "get", name: "SHARED_KEY" })).toEqual({
      value: "shared-acme",
    });
    await asPlugin(acmeId, { op: "delete", name: "BOT_TOKEN" });
    expect(await asPlugin(acmeId, { op: "get", name: "BOT_TOKEN" })).toEqual({
      value: null,
    });

    // 2. The code writes only names marked `install`.
    for (const name of ["SIGNING_SECRET", "SHARED_KEY"])
      expect(
        (await asPlugin(acmeId, { op: "set", name, value: "x" })).refused,
      ).toMatch(/may write only secrets its manifest marks/);

    // 4. Ben, a member, cannot enter one; Ada enters the admin one and no
    //    answer carries its value. The code cannot enter it either.
    const secrets = `${base(acme.slug)}/${acmeId}/secrets`;
    expect(
      (
        await request(ben, `${secrets}/SIGNING_SECRET`, {
          method: "PUT",
          body: { value: "sign-ben" },
        })
      ).status,
    ).toBe(403);
    const entered = await request(ada, `${secrets}/SIGNING_SECRET`, {
      method: "PUT",
      body: { value: "sign-acme" },
    });
    expect(entered.status).toBe(200);
    expect(entered.text).not.toContain("sign-acme");
    // Ada may paste an `install` name too, as a self-hosted Slack app's
    // admin pastes its bot token; a name the manifest does not mark is not
    // the install's to hold.
    expect(
      (
        await request(ada, `${secrets}/SHARED_KEY`, {
          method: "PUT",
          body: { value: "typed" },
        })
      ).status,
    ).toBe(400);
    expect(
      await asPlugin(acmeId, { op: "get", name: "SIGNING_SECRET" }),
    ).toEqual({ value: "sign-acme" });
    // The card warns about the copy left in the workspace's secrets.
    const listed = JSON.parse((await request(ben, secrets)).text).data
      .secrets as ReadonlyArray<{
      name: string;
      set: boolean;
      alsoSet: ReadonlyArray<{ scope: string }>;
    }>;
    expect(listed.find(({ name }) => name === "BOT_TOKEN")?.alsoSet).toEqual([
      { scope: "workspace", name: "Team" },
    ]);
    expect(listed.find(({ name }) => name === "SIGNING_SECRET")?.set).toBe(
      true,
    );

    // 3. The same plugin in Globex reads none of Acme's.
    const globexId = await install(
      cat,
      base(globex.slug),
      await pluginZip("1.0.0", true),
    );
    expect(
      await asPlugin(globexId, { op: "get", name: "SIGNING_SECRET" }),
    ).toEqual({ value: null });

    // 5. Acme's Thread gets the workspace copies, never the install's own.
    await asPlugin(acmeId, { op: "set", name: "BOT_TOKEN", value: "xoxb-2" });
    const values = (await threadEnvironment(acme.threadId)).map(
      ({ name, value }) => [name, String(value)],
    );
    expect(values.map(([, value]) => value)).not.toContain("xoxb-2");
    expect(values.map(([, value]) => value)).not.toContain("sign-acme");
  });

  it("moves a workspace secret into the install when an update marks it, and the Thread stops receiving it (6)", async () => {
    const [ada, ben] = await Promise.all([signUp("ada"), signUp("ben")]);
    const acme = await workspace(ada, ben);
    const base = `/v1/settings/workspaces/${acme.slug}/plugin-bundles`;
    await saveWorkspaceSecret(ada, acme.slug, "BOT_TOKEN", "xoxb-old");
    await saveWorkspaceSecret(ada, acme.slug, "SIGNING_SECRET", "sign-old");
    const id = await install(ada, base, await pluginZip("1.0.0", false));
    expect(await asPlugin(id, { op: "get", name: "BOT_TOKEN" })).toEqual({
      value: "xoxb-old",
    });
    const names = async () =>
      (await threadEnvironment(acme.threadId)).map(({ name }) => name);
    expect(await names()).toEqual(
      expect.arrayContaining(["BOT_TOKEN", "SIGNING_SECRET"]),
    );

    const zip = await pluginZip("2.0.0", true);
    const preview = await request(ada, `${base}/${id}/update/preview`, {
      method: "POST",
      zip,
    });
    expect(preview.status).toBe(200);
    const previewed = JSON.parse(preview.text).data;
    expect(previewed.movingSecrets).toEqual(["BOT_TOKEN", "SIGNING_SECRET"]);
    const updated = await request(
      ada,
      `${base}/${id}/update?name=k.zip&integrity=${previewed.integrity}&acceptPermissions=1`,
      { method: "POST", zip },
    );
    expect(updated.status).toBe(200);

    expect(await asPlugin(id, { op: "get", name: "BOT_TOKEN" })).toEqual({
      value: "xoxb-old",
    });
    expect(await asPlugin(id, { op: "get", name: "SIGNING_SECRET" })).toEqual({
      value: "sign-old",
    });
    const after = await names();
    expect(after).not.toContain("BOT_TOKEN");
    expect(after).not.toContain("SIGNING_SECRET");
  });

  it("refuses a personal install's own secrets in the host and its service when the workspace turns personal secrets off (7)", async () => {
    const [ada, ben] = await Promise.all([signUp("ada"), signUp("ben")]);
    const acme = await workspace(ada, ben);
    const id = await install(
      ada,
      "/v1/settings/personal/plugin-bundles",
      await pluginZip("1.0.0", true),
    );
    const code = {
      permissions: {
        hooks: [],
        network: [],
        secrets: ["BOT_TOKEN", "SIGNING_SECRET", "SHARED_KEY"],
        secretSources: { BOT_TOKEN: "install", SIGNING_SECRET: "admin" },
        tools: [],
        ai: false,
      },
      settings: [],
    } as never;
    const { PluginHost } = await import(
      "../../src/plugins/worker-host/host.js"
    );
    const { serviceSecrets } = await import(
      "../../src/plugins/services/secrets.js"
    );
    const record = {
      pluginId: id,
      name: "com.example.keeper",
      displayName: "Keeper",
      scope: "personal" as const,
      targetId: ada.userId,
      version: "1.0.0",
      integrity: "sha256-keeper",
      code,
    };
    const host = () =>
      new PluginHost({
        db: env.DB,
        bindings,
        install: record,
        ownerUserId: ada.userId,
        tier: "personal-dev",
        shellGate: {} as never,
      } as never);
    await host().setSecret("BOT_TOKEN", "xoxb-ada");
    const service = () =>
      serviceSecrets(bindings, env.DB, {
        ...record,
        installedByUserId: ada.userId,
        package: undefined,
      } as never);
    expect(await host().secret("BOT_TOKEN")).toBe("xoxb-ada");
    expect(await service()).toEqual({ BOT_TOKEN: "xoxb-ada" });

    await env.DB.prepare(
      "UPDATE workspace_policy SET allow_personal_secret_overrides = 0 WHERE workspace_id = ?",
    )
      .bind(acme.id)
      .run();
    await expect(host().secret("BOT_TOKEN")).rejects.toThrow(
      /does not allow personal secrets/,
    );
    expect(await service()).toEqual({});
    // What it may not read, it may not write or delete either.
    await expect(host().setSecret("BOT_TOKEN", "xoxb-new")).rejects.toThrow(
      /does not allow personal secrets/,
    );
    await expect(host().deleteSecret("BOT_TOKEN")).rejects.toThrow(
      /does not allow personal secrets/,
    );
  });

  it("takes a browser session to enter or delete a secret, not a personal access token (8)", async () => {
    const [ada, ben] = await Promise.all([signUp("ada"), signUp("ben")]);
    await workspace(ada, ben);
    const base = "/v1/settings/personal/plugin-bundles";
    const id = await install(ada, base, await pluginZip("1.0.0", true));
    const minted = await request(ada, "/v1/settings/personal/security/tokens", {
      method: "POST",
      body: { name: "Settings writer", scopes: ["settings:write"] },
    });
    expect(minted.status).toBe(201);
    const token = JSON.parse(minted.text).data.plaintext as string;
    const withToken = (method: "PUT" | "DELETE") =>
      app.request(
        `${base}/${id}/secrets/SIGNING_SECRET`,
        {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          ...(method === "PUT"
            ? { body: JSON.stringify({ value: "from-a-token" }) }
            : {}),
        },
        bindings,
      );
    for (const method of ["PUT", "DELETE"] as const) {
      const refused = await withToken(method);
      expect(refused.status).toBe(403);
      expect(await refused.text()).toContain("BROWSER_SESSION_REQUIRED");
    }
    const stored = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM plugin_install_secret WHERE plugin_id = ?",
    )
      .bind(id)
      .first<{ n: number }>();
    expect(stored?.n).toBe(0);
    // The same person in a browser may.
    expect(
      (
        await request(ada, `${base}/${id}/secrets/SIGNING_SECRET`, {
          method: "PUT",
          body: { value: "from-a-browser" },
        })
      ).status,
    ).toBe(200);
  });

  it("takes a browser session to update a plugin when the move would delete a variable (9)", async () => {
    const [ada, ben] = await Promise.all([signUp("ada"), signUp("ben")]);
    await workspace(ada, ben);
    const base = "/v1/settings/personal/plugin-bundles";
    const saved = await request(
      ada,
      "/v1/settings/personal/environment-variables",
      {
        method: "POST",
        body: {
          scope: "personal",
          name: "BOT_TOKEN",
          kind: "secret",
          value: "xoxb-ada",
        },
      },
    );
    expect(saved.status).toBe(201);
    const id = await install(ada, base, await pluginZip("1.0.0", false));
    const minted = await request(ada, "/v1/settings/personal/security/tokens", {
      method: "POST",
      body: {
        name: "Settings writer",
        scopes: ["settings:write", "settings:read"],
      },
    });
    const token = JSON.parse(minted.text).data.plaintext as string;
    const zip = await pluginZip("2.0.0", true);
    const asToken = (path: string, body: Uint8Array = zip) =>
      app.request(
        path,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/zip",
          },
          body: body.slice(),
        },
        bindings,
      );
    /** Previews with the token, then sends what the preview reviewed. */
    const tokenChange = async (
      previewPath: string,
      applyPath: (integrity: string) => string,
      body: Uint8Array,
    ) => {
      const reviewed = await asToken(previewPath, body);
      expect(reviewed.status).toBe(200);
      const { integrity } = (
        (await reviewed.json()) as { data: { integrity: string } }
      ).data;
      return asToken(applyPath(integrity), body);
    };
    const preview = await asToken(`${base}/${id}/update/preview?name=k.zip`);
    expect(preview.status).toBe(200);
    const { integrity, movingSecrets } = (
      (await preview.json()) as {
        data: { integrity: string; movingSecrets: ReadonlyArray<string> };
      }
    ).data;
    expect(movingSecrets).toEqual(["BOT_TOKEN"]);
    const refused = await asToken(
      `${base}/${id}/update?name=k.zip&integrity=${integrity}&acceptPermissions=1`,
    );
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("BROWSER_SESSION_REQUIRED");
    const names = async () =>
      (
        await env.DB.prepare(
          "SELECT name FROM environment_variable WHERE scope = 'personal' AND target_id = ?",
        )
          .bind(ada.userId)
          .all<{ name: string }>()
      ).results.map(({ name }) => name);
    expect(await names()).toEqual(["BOT_TOKEN"]);
    // An update that moves nothing still goes through with the token.
    const unmoved = await tokenChange(
      `${base}/${id}/update/preview?name=k.zip`,
      (integrity) =>
        `${base}/${id}/update?name=k.zip&integrity=${integrity}&acceptPermissions=1`,
      await pluginZip("1.0.1", false),
    );
    expect(unmoved.status).toBe(200);
    expect(await names()).toEqual(["BOT_TOKEN"]);
    // Installing a plugin whose move would delete a variable no other
    // plugin reads is refused too: Cat's BOT_TOKEN, with nothing installed.
    const [cat, dan] = await Promise.all([signUp("cat"), signUp("dan")]);
    await workspace(cat, dan);
    expect(
      (
        await request(cat, "/v1/settings/personal/environment-variables", {
          method: "POST",
          body: {
            scope: "personal",
            name: "BOT_TOKEN",
            kind: "secret",
            value: "xoxb-cat",
          },
        })
      ).status,
    ).toBe(201);
    const catToken = JSON.parse(
      (
        await request(cat, "/v1/settings/personal/security/tokens", {
          method: "POST",
          body: {
            name: "Settings writer",
            scopes: ["settings:write", "settings:read"],
          },
        })
      ).text,
    ).data.plaintext as string;
    const asCat = (path: string, body: Uint8Array) =>
      app.request(
        path,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${catToken}`,
            "content-type": "application/zip",
          },
          body: body.slice(),
        },
        bindings,
      );
    const catZip = await pluginZip("1.0.0", true);
    const catPreview = await asCat(`${base}/preview?name=k.zip`, catZip);
    expect(catPreview.status).toBe(200);
    const catReview = (
      (await catPreview.json()) as {
        data: { integrity: string; movingSecrets: ReadonlyArray<string> };
      }
    ).data;
    expect(catReview.movingSecrets).toEqual(["BOT_TOKEN"]);
    const installRefused = await asCat(
      `${base}?name=k.zip&integrity=${catReview.integrity}`,
      catZip,
    );
    expect(installRefused.status).toBe(403);
    expect(await installRefused.text()).toContain("BROWSER_SESSION_REQUIRED");
    const catNames = (
      await env.DB.prepare(
        "SELECT name FROM environment_variable WHERE scope = 'personal' AND target_id = ?",
      )
        .bind(cat.userId)
        .all<{ name: string }>()
    ).results.map(({ name }) => name);
    expect(catNames).toEqual(["BOT_TOKEN"]);
    // The same update from a browser session moves it.
    const sessionPreview = await request(
      ada,
      `${base}/${id}/update/preview?name=k.zip`,
      { method: "POST", zip },
    );
    const reviewedIntegrity = JSON.parse(sessionPreview.text).data
      .integrity as string;
    const updated = await request(
      ada,
      `${base}/${id}/update?name=k.zip&integrity=${reviewedIntegrity}&acceptPermissions=1`,
      { method: "POST", zip },
    );
    expect(updated.status).toBe(200);
    expect(await names()).toEqual([]);
  });
});
