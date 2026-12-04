import { useQuery } from "@tanstack/react-query";
import { SettingsCard, SettingsRow } from "../settings-primitives.js";
import { deploymentReleaseQueryOptions } from "./deployment-release-queries.js";

/**
 * One row: the dx release this deployment runs, such as `v0.2.229`.
 * `release` undefined is loading, unless `failed`.
 */
export function DeploymentReleaseCardView({
  release,
  failed,
}: {
  readonly release: string | undefined;
  readonly failed: boolean;
}) {
  return (
    <SettingsCard title="Deployment">
      <SettingsRow
        title="Release"
        description={
          release ?? (failed ? "The release could not be loaded." : "Loading…")
        }
      />
    </SettingsCard>
  );
}

export function DeploymentReleaseCard() {
  const release = useQuery(deploymentReleaseQueryOptions());
  return (
    <DeploymentReleaseCardView
      release={release.data}
      failed={release.isError}
    />
  );
}
