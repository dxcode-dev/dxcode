import { env } from "cloudflare:test";
import { E2B_ORB_PROFILES } from "@dx/domain";
import { beforeEach, describe, expect, it } from "vitest";
import {
  currentOrbTemplateRecipe,
  teamTemplateName,
} from "../../src/execution/e2b/team-templates.js";
import type { Bindings } from "../../src/http/types.js";
import { advanceConnection } from "../../src/plugins/execution/preparation.js";
import { chunkedBody } from "./chunked-body.js";
import {
  apiKeyOf,
  app,
  builds,
  call,
  connect,
  connectors,
  deployed,
  e2bOf,
  member,
  owner,
  personal,
  personalProject,
  pin,
  prepare,
  providerless,
  revoked,
  seedOrbProviderRoutes,
  setRecipeOverride,
  solo,
  target,
  teams,
  thread,
  workspace,
  workspaceId,
  workspaceProject,
} from "./orb-provider-routes-fixture.js";

beforeEach(seedOrbProviderRoutes);

describe("Orb provider connections in workerd with real D1", () => {
  it("runs with no deployment provider: E2B is connectable and nothing can start yet", async () => {
    const listed = await call(solo, personal, "GET", undefined, providerless);
    expect(listed.status).toBe(200);
    expect(listed.body.data).toMatchObject({
      scope: "personal",
      canUpdate: true,
      localRuntime: false,
      resolved: [],
    });
    expect(e2bOf(listed.body.data)).toMatchObject({
      id: "e2b",
      displayName: "E2B",
      fields: [
        { id: "apiKey", label: "E2B API key", secret: true },
        { id: "apiUrl", label: "API URL", secret: false, optional: true },
      ],
      deployment: false,
      connection: null,
      workspaceConnection: null,
    });
    expect(
      e2bOf(listed.body.data).sizes.map(({ id }: { id: string }) => id),
    ).toEqual(E2B_ORB_PROFILES.map(({ id }) => id));
    // Thread creation says why instead of creating a Thread that cannot run.
    await expect(
      pin(
        await thread(
          "thr_00000000-0000-4000-8000-0000000004a0",
          personalProject,
          solo,
        ),
        solo,
        personalProject,
        providerless,
      ),
    ).rejects.toMatchObject({ _tag: "OrbUnavailable", reason: "no-provider" });

    // Connecting their own team is all a person needs.
    await connect(solo, personal, "key-a-1", providerless);
    await prepare(
      { scope: "personal", targetId: solo, providerId: "e2b" },
      providerless,
    );
    const ready = await call(solo, personal, "GET", undefined, providerless);
    expect(ready.body.data.resolved).toEqual([
      {
        providerId: "e2b",
        scope: "personal",
        account: "team-a",
        status: "ready",
        connectionId: "e2b",
        connectionName: "E2B",
        unavailableSizes: [],
      },
    ]);
    const threadId = await thread(
      "thr_00000000-0000-4000-8000-0000000004a1",
      personalProject,
      solo,
    );
    expect(
      await pin(threadId, solo, personalProject, providerless),
    ).toMatchObject({
      credentialScope: "personal",
      credentialAccount: "team-a",
    });
    expect(apiKeyOf((await target(threadId, providerless)).credential)).toBe(
      "key-a-1",
    );
  });

  it("does not offer a deployment's E2B key that has no Orb templates (#1936)", async () => {
    // The key is bound, but the deployment built no E2B sizes: its catalog
    // lists none, so its account has no template to start an Orb from.
    const keyOnly: Bindings = { ...providerless, E2B_API_KEY: "stray-key" };
    const listed = await call(solo, personal, "GET", undefined, keyOnly);
    expect(listed.status).toBe(200);
    expect(listed.body.data.resolved).toEqual([]);
    expect(e2bOf(listed.body.data)).toMatchObject({ deployment: false });
    await expect(
      pin(
        await thread(
          "thr_00000000-0000-4000-8000-0000000004a9",
          personalProject,
          solo,
        ),
        solo,
        personalProject,
        keyOnly,
      ),
    ).rejects.toMatchObject({ _tag: "OrbUnavailable", reason: "no-provider" });

    // A person's own E2B team still runs E2B there.
    await connect(solo, personal, "key-a-1", keyOnly);
    await prepare(
      { scope: "personal", targetId: solo, providerId: "e2b" },
      keyOnly,
    );
    expect(
      await pin(
        await thread(
          "thr_00000000-0000-4000-8000-0000000004aa",
          personalProject,
          solo,
        ),
        solo,
        personalProject,
        keyOnly,
      ),
    ).toMatchObject({
      credentialScope: "personal",
      credentialAccount: "team-a",
    });
  });

  it("stops reading an oversized settings body at the 128 KB cap", async () => {
    const send = (body: BodyInit, headers: Record<string, string> = {}) =>
      app(solo).request(
        `${personal}/e2b/connection`,
        {
          method: "PUT",
          headers: { "content-type": "application/json", ...headers },
          body,
        },
        deployed,
      );

    // Chunked, with no Content-Length: Core stops at the cap instead of
    // holding all 8 MB, and answers with its usual invalid-request error.
    const chunked = chunkedBody({ totalBytes: 8 * 1_024 * 1_024 });
    const streamed = await send(chunked.stream);
    expect(streamed.status).toBe(400);
    expect(await streamed.json()).toMatchObject({
      status: "error",
      data: { code: "INVALID_ORB_PROVIDER_REQUEST" },
    });
    expect(chunked.read.chunks).toBeLessThanOrEqual(10);

    // A declared length over the cap is refused before any of it is read.
    const declared = chunkedBody({ totalBytes: 256 * 1_024 });
    const announced = await send(declared.stream, {
      "content-length": String(256 * 1_024),
    });
    expect(announced.status).toBe(400);
    expect(declared.read.chunks).toBe(0);
  });

  it("prepares a personal connection, pins a Thread to its account, and fails closed when it goes", async () => {
    const rejected = await connect(solo, personal, "rejected");
    expect(rejected.status).toBe(400);
    expect(rejected.body.data).toMatchObject({
      code: "ORB_PROVIDER_CREDENTIALS_REJECTED",
      detail: "E2B rejected this API key.",
    });
    // Only the provider's own fields are accepted.
    expect(
      (
        await call(solo, `${personal}/e2b/connection`, "PUT", {
          credentials: { apiKey: "key-a-1", extra: "x" },
        })
      ).status,
    ).toBe(400);
    const saved = await connect(solo, personal, "key-a-1");
    expect(saved.status).toBe(200);
    expect(e2bOf(saved.body.data).connection).toMatchObject({
      account: "team-a",
      status: "preparing",
      progress: { done: 0, total: E2B_ORB_PROFILES.length + 1 },
      error: null,
    });
    // A Thread cannot start on the connection until it is ready, and never
    // falls back to the deployment's account meanwhile.
    expect(saved.body.data.resolved[0]).toMatchObject({
      scope: "personal",
      status: "preparing",
    });
    await expect(
      pin(
        await thread(
          "thr_00000000-0000-4000-8000-0000000004c0",
          personalProject,
          solo,
        ),
        solo,
        personalProject,
      ),
    ).rejects.toMatchObject({ _tag: "OrbUnavailable", reason: "preparing" });

    await prepare({ scope: "personal", targetId: solo, providerId: "e2b" });
    const ready = await call(solo, personal);
    expect(e2bOf(ready.body.data).connection).toMatchObject({
      status: "ready",
      progress: null,
    });
    const recipe = await currentOrbTemplateRecipe();
    expect(teams.get("a")?.map(({ aliases }) => aliases[0])).toEqual([
      teamTemplateName(recipe),
      ...E2B_ORB_PROFILES.map((profile) => teamTemplateName(recipe, profile)),
    ]);

    const byok = await thread(
      "thr_00000000-0000-4000-8000-0000000004c1",
      personalProject,
      solo,
    );
    expect(await pin(byok, solo, personalProject)).toEqual({
      provider: "e2b",
      runnerProfileId: "a1.medium",
      credentialScope: "personal",
      credentialOwnerId: solo,
      credentialAccount: "team-a",
      providerTemplate: teamTemplateName(recipe, E2B_ORB_PROFILES[2]),
    });
    const resolved = await target(byok);
    expect(resolved.profile).toMatchObject({
      id: "a1.medium",
      template: teamTemplateName(recipe, E2B_ORB_PROFILES[2]),
    });
    expect(resolved.credential).toMatchObject({
      scope: "personal",
      ownerId: solo,
      account: "team-a",
    });
    expect(apiKeyOf(resolved.credential)).toBe("key-a-1");
    // The pin is immutable once written.
    await expect(
      env.DB.prepare(
        "UPDATE execution_workspace SET account_scope = 'deployment', account_owner_id = NULL, provider_account = NULL, provider_template = NULL WHERE thread_id = ?",
      )
        .bind(byok)
        .run(),
    ).rejects.toThrow();

    // A key rotated within team-a is used for the next operation, and the
    // team's templates are reused at once.
    const rotated = await connect(solo, personal, "key-a-2");
    expect(e2bOf(rotated.body.data).connection.status).toBe("ready");
    expect(apiKeyOf((await target(byok)).credential)).toBe("key-a-2");

    // A key for another team does not reach the pinned sandbox.
    await connect(solo, personal, "key-b-1");
    expect((await target(byok)).credential).toEqual({
      scope: "unavailable",
      reason: "account-changed",
    });

    // Removed: fails closed, and releasing knows to skip the provider.
    await call(solo, `${personal}/e2b/connection`, "DELETE");
    expect((await target(byok)).credential).toEqual({
      scope: "unavailable",
      reason: "removed",
    });

    // A Thread pinned to the deployment's account is unaffected throughout.
    const deploymentThread = await thread(
      "thr_00000000-0000-4000-8000-0000000004c2",
      personalProject,
      solo,
    );
    expect(
      (await pin(deploymentThread, solo, personalProject)).credentialScope,
    ).toBe("deployment");
    expect((await target(deploymentThread)).credential).toEqual({
      scope: "deployment",
    });
    // The local runtime never uses a person's connection.
    expect(
      (await target(byok, { ...deployed, DX_RUNTIME_MODE: "local" }))
        .credential,
    ).toEqual({ scope: "unavailable", reason: "local-runtime" });
  });

  it("keeps new Threads on the ready version while a new recipe prepares", async () => {
    await connect(solo, personal, "key-a-1");
    const key = {
      scope: "personal",
      targetId: solo,
      providerId: "e2b",
    } as const;
    await prepare(key);
    const before = await currentOrbTemplateRecipe();
    const oldTemplate = teamTemplateName(before, E2B_ORB_PROFILES[2]);

    // A deploy ships a new Orb recipe: the connection prepares again, and
    // new Threads keep starting on the templates already in the team.
    setRecipeOverride("fedcba9876543210");
    const updating = (await call(solo, personal)).body.data;
    expect(e2bOf(updating).connection).toMatchObject({
      status: "preparing",
      updating: true,
    });
    expect(updating.resolved).toEqual([
      expect.objectContaining({ scope: "personal", status: "ready" }),
    ]);
    const pinNew = async (id: string) =>
      pin(await thread(id, personalProject, solo), solo, personalProject);
    expect(
      (await pinNew("thr_00000000-0000-4000-8000-0000000004f0"))
        .providerTemplate,
    ).toBe(oldTemplate);
    // The first step starts the new build; the old version still serves.
    await advanceConnection(deployed, env.DB, key, connectors);
    expect(
      (await pinNew("thr_00000000-0000-4000-8000-0000000004f1"))
        .providerTemplate,
    ).toBe(oldTemplate);
    expect(
      e2bOf((await call(solo, personal)).body.data).connection,
    ).toMatchObject({
      status: "preparing",
      updating: true,
      progress: { done: 0 },
    });

    // Ready: new Threads move to the new recipe's templates.
    await prepare(key);
    expect(
      e2bOf((await call(solo, personal)).body.data).connection,
    ).toMatchObject({ status: "ready", updating: false });
    expect(
      (await pinNew("thr_00000000-0000-4000-8000-0000000004f2"))
        .providerTemplate,
    ).toBe(teamTemplateName("fedcba9876543210", E2B_ORB_PROFILES[2]));
  });

  it("fails a connection the provider stops accepting, and retries it", async () => {
    await connect(solo, personal, "key-a-1");
    revoked.add("key-a-1");
    const key = {
      scope: "personal",
      targetId: solo,
      providerId: "e2b",
    } as const;
    await prepare(key);
    const failed = await call(solo, personal);
    expect(e2bOf(failed.body.data).connection).toMatchObject({
      status: "failed",
      error: "E2B rejected this API key.",
    });
    expect(failed.body.data.resolved[0]).toMatchObject({ status: "failed" });

    revoked.clear();
    const retried = await call(
      solo,
      `${personal}/e2b/connection/retry`,
      "POST",
    );
    expect(retried.status).toBe(200);
    expect(e2bOf(retried.body.data).connection).toMatchObject({
      status: "preparing",
      error: null,
    });
    await prepare(key);
    expect(
      e2bOf((await call(solo, personal)).body.data).connection.status,
    ).toBe("ready");
  });

  it("ignores a member's personal connection on workspace projects until the admin opts in", async () => {
    await connect(member, personal, "key-a-1");
    await prepare({ scope: "personal", targetId: member, providerId: "e2b" });
    const onWorkspaceProject = async () =>
      (await call(member, `${personal}?projectId=${workspaceProject}`)).body
        .data;
    // Default policy: the general plugin flag is on, the Orb opt-in is off.
    expect(await onWorkspaceProject()).toMatchObject({
      personalKeysOnWorkspaceProjects: {
        allowed: false,
        pluginOverridesAllowed: true,
        executionOverridesAllowed: false,
      },
      resolved: [{ scope: "deployment" }],
    });
    const before = await thread(
      "thr_00000000-0000-4000-8000-0000000004c3",
      workspaceProject,
      member,
    );
    expect((await pin(before, member, workspaceProject)).credentialScope).toBe(
      "deployment",
    );

    // Only an admin opts in.
    expect(
      (
        await call(member, `${workspace}/policy`, "PUT", {
          allowPersonalKeysOnWorkspaceProjects: true,
        })
      ).status,
    ).not.toBe(200);
    const optedIn = await call(owner, `${workspace}/policy`, "PUT", {
      allowPersonalKeysOnWorkspaceProjects: true,
    });
    expect(optedIn.status).toBe(200);
    expect(optedIn.body.data.personalKeysOnWorkspaceProjects.allowed).toBe(
      true,
    );
    expect((await onWorkspaceProject()).resolved).toMatchObject([
      { scope: "personal", account: "team-a" },
    ]);
    const after = await thread(
      "thr_00000000-0000-4000-8000-0000000004c4",
      workspaceProject,
      member,
    );
    expect((await pin(after, member, workspaceProject)).credentialScope).toBe(
      "personal",
    );
    expect((await target(after)).credential).toMatchObject({
      scope: "personal",
    });
    // Withdrawing the opt-in fails the pinned Thread closed.
    await call(owner, `${workspace}/policy`, "PUT", {
      allowPersonalKeysOnWorkspaceProjects: false,
    });
    expect((await target(after)).credential).toEqual({
      scope: "unavailable",
      reason: "policy-denied",
    });
  });

  it("lets only workspace admins connect the workspace's account, which members then use", async () => {
    expect((await connect(member, workspace, "key-a-1")).status).toBe(403);
    expect((await connect(owner, workspace, "key-a-1")).status).toBe(200);
    await prepare({
      scope: "workspace",
      targetId: workspaceId,
      providerId: "e2b",
    });
    const memberView = (await call(member, personal)).body.data;
    expect(e2bOf(memberView)).toMatchObject({
      connection: null,
      workspaceConnection: { account: "team-a", status: "ready" },
    });
    expect(memberView.resolved).toMatchObject([
      { scope: "workspace", account: "team-a" },
    ]);
    const threadId = await thread(
      "thr_00000000-0000-4000-8000-0000000004c5",
      workspaceProject,
      member,
    );
    expect(await pin(threadId, member, workspaceProject)).toMatchObject({
      credentialScope: "workspace",
      credentialOwnerId: workspaceId,
    });
    expect((await target(threadId)).credential).toMatchObject({
      scope: "workspace",
      ownerId: workspaceId,
    });
    // A member who leaves the workspace no longer runs on its account.
    await env.DB.prepare(
      "DELETE FROM member WHERE id = 'orb-member-member'",
    ).run();
    expect((await target(threadId)).credential).toEqual({
      scope: "unavailable",
      reason: "not-a-member",
    });
  });

  it("keeps the connection but never reaches E2B in the local runtime", async () => {
    const local = { ...deployed, DX_RUNTIME_MODE: "local" };
    const saved = await connect(solo, personal, "rejected", local);
    expect(saved.status).toBe(200);
    expect(saved.body.data.localRuntime).toBe(true);
    expect(e2bOf(saved.body.data).connection).toMatchObject({
      account: null,
      status: null,
    });
    expect(builds).toBe(0);
  });
});
