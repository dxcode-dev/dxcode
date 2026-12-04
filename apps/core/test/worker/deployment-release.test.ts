import { describe, expect, it } from "vitest";
import releaseRecord from "../../../../deploy/RELEASE.json" with {
  type: "json",
};
import app from "../../src/app.js";
import { Browser, bindings, signUp } from "./feedback-widget-fixture.js";

/** What this build reports: deployed-release.mjs, as the config defines it. */
declare const __DX_RELEASE__: string;
const release = __DX_RELEASE__;

/**
 * The release a deployment runs, through the real app: a signed-in person
 * reads the release `deploy/RELEASE.json` names, with the built commit when
 * the build is not the release's tag; a signed-out caller gets 401 and never
 * the release; `/healthz` still says only that it is live.
 */
describe("GET /v1/deployment/release", () => {
  it("builds with the release deploy/RELEASE.json names, and its commit between releases", () => {
    expect(release).toMatch(
      new RegExp(
        `^${releaseRecord.release.replaceAll(".", "\\.")}(\\+[0-9a-f]{7,})?$`,
      ),
    );
  });

  it("answers a signed-in person with the release this build runs", async () => {
    const person = await signUp(`release-${crypto.randomUUID()}@example.com`);
    const response = await person.request("/v1/deployment/release");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "success",
      data: { release },
    });
  });

  it("refuses a signed-out caller without naming the release", async () => {
    const response = await new Browser().request("/v1/deployment/release");
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain(releaseRecord.release);
  });

  it("answers a personal API token that may read settings, and no other", async () => {
    const person = await signUp(
      `release-key-${crypto.randomUUID()}@example.com`,
    );
    // Made the way Settings → Security makes one.
    const keyWith = async (scopes: ReadonlyArray<string>) => {
      const created = await person.json(
        "/v1/settings/personal/security/tokens",
        { name: scopes.join(" "), scopes },
      );
      return ((await created.json()) as { data: { plaintext: string } }).data
        .plaintext;
    };
    const read = (key: string) =>
      new Browser().request("/v1/deployment/release", {
        headers: { authorization: `Bearer ${key}` },
      });

    const settingsReader = await read(await keyWith(["settings:read"]));
    expect(settingsReader.status).toBe(200);
    expect(await settingsReader.json()).toEqual({
      status: "success",
      data: { release },
    });
    const projectsOnly = await read(await keyWith(["projects:read"]));
    expect(projectsOnly.status).toBe(403);
    expect(await projectsOnly.text()).not.toContain(releaseRecord.release);
  });

  it("leaves /healthz saying only that the Worker is live", async () => {
    const response = await app.request("/healthz", {}, bindings);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "success",
      data: { state: "live" },
    });
  });
});
