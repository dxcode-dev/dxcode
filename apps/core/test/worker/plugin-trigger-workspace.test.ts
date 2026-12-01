import { env, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import app from "../../src/app.js";
import type { Bindings } from "../../src/http/types.js";
import { buildZip } from "../../src/settings/plugins/bundles/zip-fixture.js";
import { TEST_CONFIG_ENCRYPTION_KEYS } from "../../src/testing/bindings.js";

/**
 * A workspace's triggers (wiki/plugin-platform-direction.md, "Triggers"),
 * through the HTTP calls the Triggers page and a webhook sender make.
 *
 * Ways it could fail, each covered below:
 * - a workspace install's direct trigger shows only to its installer, or in
 *   the installer's personal list, or not to the workspace's other admins;
 * - a member without `integrations:manage` lists or changes the workspace's
 *   triggers;
 * - an admin cannot make, pause, rotate, or revoke a queued trigger for a
 *   workspace install, or another admin cannot see it;
 * - a workspace trigger signs with a person's secret instead of the
 *   workspace's, or takes an unsigned event;
 * - a person's own triggers change: the workspace's appear among them.
 */

const origin = "http://dx.test";
const bindings: Bindings = {
  DB: env.DB,
  LOADER: (env as unknown as { LOADER: WorkerLoader }).LOADER,
  DX_ENV: "local",
  DX_AUTH_URL: origin,
  DX_AUTH_TRUSTED_ORIGINS: origin,
  DX_CONFIG_ENCRYPTION_KEYS: TEST_CONFIG_ENCRYPTION_KEYS,
  BETTER_AUTH_SECRET: "plugin-trigger-workspace-secret-00000",
  PLUGIN_TRIGGER_DELIVERY: env.PLUGIN_TRIGGER_DELIVERY,
};

let people = 0;
const signUp = async (label: string) => {
  people += 1;
  const email = `trigger-${label}-${crypto.randomUUID()}@example.test`;
  const response = await app.request(
    "/api/auth/sign-up/email",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "cf-connecting-ip": `198.51.100.${people}`,
      },
      body: JSON.stringify({
        name: label,
        email,
        password: "trigger-workspace-password-123",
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
    userId: user?.id ?? "",
  };
};

const call = async (
  cookie: string,
  path: string,
  init: { readonly method?: string; readonly body?: unknown } = {},
) => {
  const response = await app.request(
    path,
    {
      method: init.method ?? "GET",
      headers: { cookie, origin, "content-type": "application/json" },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    },
    bindings,
  );
  return {
    status: response.status,
    body: (await response.json()) as { data: Record<string, unknown> },
  };
};

const zip = (name: string) =>
  buildZip([
    {
      name: "plugin.json",
      content: JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
        name,
        displayName: "Pager",
        version: "1.0.0",
        extensions: {
          "dev.dxcode": {
            apiVersion: 1,
            entry: "dev.dxcode/index.js",
            triggers: [{ name: "calls", delivery: "direct", headers: [] }],
            permissions: { events: ["trigger.received"] },
          },
        },
      }),
    },
    {
      name: "dev.dxcode/index.js",
      content: `export default (dx) => {
  dx.on("trigger.received", () => {});
  dx.on("trigger.request", () => ({ status: 200, body: "ok" }));
};`,
    },
  ]);

const installFor = async (
  cookie: string,
  base: string,
  archive: Uint8Array,
) => {
  const send = (path: string) =>
    app.request(
      path,
      {
        method: "POST",
        headers: { cookie, origin, "content-type": "application/zip" },
        body: archive.slice(),
      },
      bindings,
    );
  const preview = await send(`${base}/preview?name=p.zip`);
  expect(preview.status).toBe(200);
  const { data } = await preview.json<{ data: { integrity: string } }>();
  const installed = await send(
    `${base}?name=p.zip&integrity=${data.integrity}`,
  );
  expect(installed.status).toBe(201);
  return (await installed.json<{ data: { id: string } }>()).data.id;
};

const sign = async (secret: string, message: string) => {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return Array.from(
    new Uint8Array(
      await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)),
    ),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
};

describe("a workspace's triggers", () => {
  it("are its admins' to see and manage, with the workspace's secret, and stay out of personal lists", async () => {
    const owner = await signUp("owner");
    const admin = await signUp("admin");
    const member = await signUp("member");
    const workspaceId = `org_${crypto.randomUUID()}`;
    const slug = `acme-${crypto.randomUUID().slice(0, 8)}`;
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, 'Acme', ?, 1)",
      ).bind(workspaceId, slug),
      ...[
        [owner.userId, "owner"],
        [admin.userId, "admin"],
        [member.userId, "member"],
      ].map(([userId, role]) =>
        env.DB.prepare(
          "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, 1)",
        ).bind(`mem_${crypto.randomUUID()}`, workspaceId, userId, role),
      ),
      // The workspace allows no personal secrets: its own triggers sign with
      // the workspace's, so they still deliver.
      env.DB.prepare(
        "UPDATE workspace_policy SET allow_personal_secret_overrides = 0 WHERE workspace_id = ?",
      ).bind(workspaceId),
    ]);
    const workspaceTriggers = `/v1/settings/workspaces/${slug}/triggers`;
    const pluginId = await installFor(
      owner.cookie,
      `/v1/settings/workspaces/${slug}/plugin-bundles`,
      await zip(`com.example.pager-${crypto.randomUUID().slice(0, 8)}`),
    );

    // The install's direct trigger is the workspace's, run as the installer.
    const row = await env.DB.prepare(
      "SELECT owner_user_id, scope, workspace_id FROM plugin_trigger WHERE plugin_id = ?",
    )
      .bind(pluginId)
      .first();
    expect(row).toEqual({
      owner_user_id: owner.userId,
      scope: "workspace",
      workspace_id: workspaceId,
    });
    for (const person of [owner, admin]) {
      const listed = await call(person.cookie, workspaceTriggers);
      expect(listed.status).toBe(200);
      expect(
        (listed.body.data.items as Array<{ deliveryMode?: string }>).map(
          ({ deliveryMode }) => deliveryMode,
        ),
      ).toEqual(["direct"]);
    }
    // Not in anyone's personal list, the installer's included.
    expect(
      (await call(owner.cookie, "/v1/settings/personal/triggers")).body.data
        .items,
    ).toEqual([]);
    // A member who may not manage integrations sees nothing.
    expect((await call(member.cookie, workspaceTriggers)).status).toBe(403);

    // An admin makes a queued trigger for the workspace install, signed with
    // a workspace secret.
    const secret = await call(
      admin.cookie,
      `/v1/settings/workspaces/${slug}/environment-variables`,
      {
        method: "POST",
        body: {
          scope: "workspace",
          name: "PAGER_SIGNING",
          kind: "secret",
          value: "workspace-signing-value",
        },
      },
    );
    expect(secret.status).toBe(201);
    const offered = (
      (await call(admin.cookie, workspaceTriggers)).body.data
        .availableCapabilities as Array<{
        pluginId: string;
        version: string;
        capabilityName: string;
        deliveryMode?: string;
      }>
    ).find(
      (capability) =>
        capability.pluginId === pluginId &&
        capability.deliveryMode !== "direct",
    );
    expect(offered?.capabilityName).toBe("webhook");
    const created = await call(admin.cookie, workspaceTriggers, {
      method: "POST",
      body: {
        pluginId,
        pluginVersion: offered?.version,
        capabilityName: "webhook",
        hmacSecretReference: (secret.body.data as { reference: unknown })
          .reference,
      },
    });
    expect(created.status).toBe(201);
    const { trigger, capability } = created.body.data as {
      trigger: { id: string };
      capability: { capabilityUrl: string };
    };
    const webhook = async (signed: boolean) => {
      const timestamp = String(Date.now());
      const eventId = `evt-${crypto.randomUUID()}`;
      const body = JSON.stringify({ event: "trigger.received", data: {} });
      return (
        await app.request(
          new URL(capability.capabilityUrl).pathname,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-dx-timestamp": timestamp,
              "x-dx-event-id": eventId,
              "x-dx-idempotency-key": eventId,
              ...(signed
                ? {
                    "x-dx-signature": `sha256=${await sign(
                      "workspace-signing-value",
                      `${timestamp}.${eventId}.${eventId}.${body}`,
                    )}`,
                  }
                : {}),
            },
            body,
          },
          bindings,
        )
      ).status;
    };
    expect(await webhook(false)).toBe(403);
    expect(await webhook(true)).toBe(202);
    // Accepted is not enough: the delivery reaches the plugin's code.
    const stub = env.PLUGIN_TRIGGER_DELIVERY.get(
      env.PLUGIN_TRIGGER_DELIVERY.idFromName(trigger.id),
    );
    const settled = async () => {
      for (let tries = 0; tries < 50; tries += 1) {
        await runDurableObjectAlarm(stub);
        const { deliveries } = (await (
          await stub.fetch("https://trigger.invalid/status")
        ).json()) as {
          deliveries: Array<{ status: string; failureCode?: string }>;
        };
        if (
          deliveries.every(
            ({ status }) => status !== "pending" && status !== "in-flight",
          )
        )
          return deliveries;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("The delivery never settled.");
    };
    expect(await settled()).toEqual([
      expect.objectContaining({ status: "succeeded" }),
    ]);

    // The other admin sees it and manages it; the member cannot.
    const path = `${workspaceTriggers}/${trigger.id}`;
    expect(
      (
        await call(member.cookie, path, {
          method: "PATCH",
          body: { status: "paused" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(owner.cookie, path, {
          method: "PATCH",
          body: { status: "paused" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call(owner.cookie, path, {
          method: "PATCH",
          body: { status: "active" },
        })
      ).status,
    ).toBe(200);
    const rotated = await call(owner.cookie, `${path}/rotate`, {
      method: "POST",
      body: {},
    });
    expect(rotated.status).toBe(200);
    expect((await call(owner.cookie, path, { method: "DELETE" })).status).toBe(
      200,
    );
    // Still out of the creator's personal list.
    expect(
      (await call(admin.cookie, "/v1/settings/personal/triggers")).body.data
        .items,
    ).toEqual([]);
  });
});
