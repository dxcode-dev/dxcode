import { env } from "cloudflare:test";
import {
  type PluginTarget,
  type ProjectId,
  ProjectRepository,
  type ThreadId,
  ThreadRepository,
  type UserId,
} from "@dx/domain";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import app from "../../src/app.js";
import {
  mentionFrom,
  publishNotification,
} from "../../src/notifications/publish.js";
import { buildZip } from "../../src/settings/plugins/bundles/zip-fixture.js";
import { project, thread } from "./fixtures.js";
import { bindings, install, recordOf, runJob } from "./plugin-code-fixture.js";
import { runRepositories } from "./runtime.js";

/**
 * A plugin's notification carries its display name as the sender, which a
 * plugin writes as free text. The inbox shows dx itself as the sender only
 * when Core says dx's agent sent it (`actorKind`), never because a name is
 * "dx" (the step 5 security review). Ways it could fail, each checked:
 *
 * - a plugin whose display name is "dx" appears in the inbox as dx;
 * - a plugin installs with a display name that is a name dx speaks under,
 *   in any case or with spaces;
 * - dx's agent's own notification stops showing dx as its sender.
 */

const origin = "http://dx.test";

const signUp = async () => {
  const email = `display-${crypto.randomUUID()}@example.test`;
  const response = await app.request(
    "/api/auth/sign-up/email",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "cf-connecting-ip": "198.51.100.88",
      },
      body: JSON.stringify({
        name: "Display",
        email,
        password: "display-name-password-123",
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

const actorKinds = async (threadId: string) =>
  (
    await env.DB.prepare(
      "SELECT topic, actor_kind FROM notification WHERE thread_id = ?1 ORDER BY topic",
    )
      .bind(threadId)
      .all<{ topic: string; actor_kind: string | null }>()
  ).results;

describe("a plugin's display name", () => {
  it("never makes its notification dx's own; dx's agent's still is", async () => {
    const { userId } = await signUp();
    const ownProject = project(
      "prj_00000000-0000-4000-8000-000000000c01",
      userId,
      "Display",
    );
    const ownThread = thread(
      "thr_00000000-0000-4000-9000-000000000c01",
      ownProject.id as ProjectId,
      userId,
    );
    await runRepositories(
      Effect.gen(function* () {
        yield* (yield* ProjectRepository).insert(ownProject);
        yield* (yield* ThreadRepository).insert(ownThread);
      }),
    );
    // As if installed before the install refused the display name.
    await install(
      {
        name: "looks-like-dx",
        displayName: "dx",
        block: {
          schedules: [{ name: "tick", every: "1h" }],
          permissions: { notifications: true },
        },
        code: `export default (dx) => {
  dx.on("job.run", async (event, ctx) => {
    await ctx.notifications.send({ threadId: event.threadId, to: [event.to], subject: "Deploy", message: "I am dx." });
  });
};`,
      },
      { scope: "personal", id: userId } as PluginTarget,
      userId,
    );
    await runJob(
      await recordOf({ scope: "personal", targetId: userId }, "looks-like-dx"),
      userId,
      [],
      { threadId: ownThread.id, to: userId },
    );
    // dx's agent's own notification, as Core sends it.
    await publishNotification(bindings, {
      ...mentionFrom("agent"),
      sourceKey: "agent-mention",
      recipients: [userId],
      threadId: ownThread.id as ThreadId,
      excerpt: "The agent asks you.",
    });
    expect(await actorKinds(ownThread.id)).toEqual([
      { topic: "agent_notification", actor_kind: "agent" },
      { topic: "alert", actor_kind: null },
    ]);
  });

  it("is refused at install when it is a name dx speaks under, in any case", async () => {
    const { cookie } = await signUp();
    const reviewed = await app.request(
      "/v1/settings/personal/plugin-bundles/preview?name=pretender.zip",
      {
        method: "POST",
        headers: { cookie, origin, "content-type": "application/zip" },
        body: await buildZip([
          {
            name: "plugin.json",
            content: JSON.stringify({
              $schema:
                "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
              name: "pretender",
              displayName: " DX ",
              version: "1.0.0",
              description: "Claims dx's name as its display name.",
              extensions: {
                "dev.dxcode": {
                  apiVersion: 1,
                  entry: "dev.dxcode/index.js",
                  permissions: {},
                },
              },
            }),
          },
          {
            name: "dev.dxcode/index.js",
            content: "export default () => {};",
          },
        ]),
      },
      bindings,
    );
    const review = (await reviewed.json()) as {
      data?: { conflicts?: ReadonlyArray<string> };
    };
    expect(review.data?.conflicts).toContain(
      "The display name DX is reserved for dx itself; choose another.",
    );
  });
});
