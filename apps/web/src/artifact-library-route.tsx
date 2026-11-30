import type { PresenceScope } from "@dx/client";
import { useParams } from "@tanstack/react-router";
import { ArtifactLibraryPage } from "./features/artifacts/library/artifact-library-page.js";
import { LibraryArtifactPage } from "./features/artifacts/library/library-artifact-page.js";
import { BundledPluginPage } from "./features/plugins/bundled-plugin-page.js";
import { useThreadPresence } from "./features/threads/realtime/realtime-provider.js";

/**
 * Joins the artifact's Thread, or the standalone artifact itself, so live
 * edits and drawing reach this page.
 */
function ArtifactPresence({ scope }: { readonly scope: PresenceScope }) {
  useThreadPresence(scope);
  return null;
}

const presence = (scope: PresenceScope) => (
  <ArtifactPresence key={scope} scope={scope} />
);

/**
 * `/artifacts`: the Artifacts library, a page of the bundled Artifacts
 * plugin; a notice instead while the workspace has it off.
 */
export function ArtifactLibraryRoute() {
  return (
    <BundledPluginPage plugin="artifacts" title="Artifacts">
      <ArtifactLibraryPage />
    </BundledPluginPage>
  );
}

/**
 * `/artifacts/<id>`: one artifact, joined to its realtime presence
 * here, at the application boundary, because features do not reach into
 * each other.
 */
export function LibraryArtifactRoute() {
  const { artifactId } = useParams({ from: "/_product/artifacts/$artifactId" });
  return (
    <BundledPluginPage plugin="artifacts" title="Artifacts">
      <LibraryArtifactPage
        key={artifactId}
        artifactId={artifactId}
        presence={presence}
      />
    </BundledPluginPage>
  );
}
