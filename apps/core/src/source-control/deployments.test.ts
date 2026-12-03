import { describe, expect, it } from "vitest";
import { createTestBindings } from "../testing/bindings.js";
import {
  providerDeploymentSettings,
  sourceControlDeployments,
} from "./deployments.js";

/**
 * A provider's configuration check is handed its own secret and the
 * non-secret settings it names, never the deployment's other bindings
 * (another provider's secret, the auth secret, an API key).
 */
const bindings = {
  ...createTestBindings({
    DX_AUTH_URL: "https://dx.example.test",
    DX_ENV: "staging",
    DX_DEPLOYMENT_TARGET: "staging",
  }),
  BETTER_AUTH_SECRET: "never-handed-to-a-provider",
  E2B_API_KEY: "never-handed-to-a-provider",
};

describe.each(sourceControlDeployments)(
  "$provider's configuration check",
  ({ deployment }) => {
    const declared = new Set([deployment.secret, ...deployment.settings]);

    it("is handed only its secret and the settings it names", () => {
      const handed = providerDeploymentSettings(bindings, deployment);
      for (const name of Object.keys(handed)) expect(declared).toContain(name);
      expect(Object.values(handed)).not.toContain("never-handed-to-a-provider");
    });

    it("reads no setting it did not name", () => {
      // Every string binding, offered through a record that notes each read.
      const read = new Set<string>();
      const everything = new Proxy(
        Object.fromEntries(
          Object.entries(bindings).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        ),
        {
          get: (target, name) => {
            if (typeof name === "string") read.add(name);
            return Reflect.get(target, name);
          },
        },
      );
      deployment.configurationProblem(everything);
      for (const name of read) expect(declared).toContain(name);
    });
  },
);
