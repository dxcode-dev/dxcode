import type { PluginBundleSecretData } from "@dx/api";
import type { PluginId } from "@dx/domain";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import { Button } from "../../../shared/ui/button.js";
import { Input } from "../../../shared/ui/input.js";
import { Notice } from "../../../shared/ui/notice.js";
import { PackageBrowserSection } from "../../../shared/ui/package-browser.js";
import { SettingsRow } from "../settings-primitives.js";
import { pluginBundleSecretMutationOptions } from "./plugin-bundle-mutations.js";
import { errorMessage } from "./plugin-bundle-presentation.js";
import { pluginBundleSecretsQueryOptions } from "./plugin-bundle-queries.js";
import type { PluginsTarget } from "./plugins-queries.js";
import "./plugins.css";

/** Where else a name is set, in the warning's words. */
const exposureText = (
  name: string,
  exposures: PluginBundleSecretData["alsoSet"],
) => {
  const places = exposures.map(
    (place) =>
      (place.scope === "workspace"
        ? `a workspace secret${place.name === undefined ? "" : ` in ${place.name}`}`
        : place.scope === "project"
          ? `a secret of the Project ${place.name ?? ""}`.trim()
          : "your personal secret") +
      (place.readBy === undefined || place.readBy.length === 0
        ? ""
        : `, which ${place.readBy.join(" and ")} still ${place.readBy.length === 1 ? "reads" : "read"}`),
  );
  const list =
    places.length <= 2
      ? places.join(" and ")
      : `${places.slice(0, -1).join(", ")}, and ${places.at(-1)}`;
  return `${name} is also ${list}, so Thread commands there receive it. Remove ${places.length === 1 ? "it" : "them"} in Secrets & Env Vars.`;
};

/**
 * The secrets a plugin install holds itself: whether each is set, a
 * write-only field for one an admin enters, and a warning while the same
 * name is still a workspace, Project, or personal secret, which Thread
 * commands receive. Shown only for a plugin whose manifest marks any.
 */
export function PluginSecretsSection({
  target,
  pluginId,
  canMutate,
}: {
  readonly target: PluginsTarget;
  readonly pluginId: PluginId;
  readonly canMutate: boolean;
}) {
  const queryClient = useQueryClient();
  const query = useQuery(pluginBundleSecretsQueryOptions(target, pluginId));
  const change = useMutation(
    pluginBundleSecretMutationOptions(queryClient, target, pluginId),
  );
  if (query.isPending) return null;
  if (query.isError)
    return (
      <PackageBrowserSection title="Secrets">
        <p className="plugin-bundle-error" role="alert">
          {errorMessage(query.error)}
        </p>
      </PackageBrowserSection>
    );
  return (
    <PluginSecretsView
      secrets={query.data}
      canMutate={canMutate}
      busy={change.isPending}
      {...(change.isError ? { error: errorMessage(change.error) } : {})}
      onChange={(name, value, done) =>
        change.mutate({ name, value }, { onSuccess: done })
      }
    />
  );
}

/** The section itself, from data: what Storybook and the page both draw. */
export function PluginSecretsView({
  secrets,
  canMutate,
  busy,
  error,
  onChange,
}: {
  readonly secrets: ReadonlyArray<PluginBundleSecretData>;
  readonly canMutate: boolean;
  readonly busy: boolean;
  readonly error?: string;
  /** Saves `value`, or clears the secret when it is undefined. */
  readonly onChange: (
    name: string,
    value: string | undefined,
    done: () => void,
  ) => void;
}) {
  if (secrets.length === 0) return null;
  return (
    <PackageBrowserSection title="Secrets">
      <p className="plugin-bundle-help">
        The plugin keeps these itself. No Thread&apos;s commands receive them.
      </p>
      {secrets.map((secret) => (
        <PluginSecretRow
          key={secret.name}
          secret={secret}
          canMutate={canMutate}
          busy={busy}
          onChange={onChange}
        />
      ))}
      {error === undefined ? null : (
        <p className="plugin-bundle-error" role="alert">
          {error}
        </p>
      )}
    </PackageBrowserSection>
  );
}

function PluginSecretRow({
  secret,
  canMutate,
  busy,
  onChange,
}: {
  readonly secret: PluginBundleSecretData;
  readonly canMutate: boolean;
  readonly busy: boolean;
  readonly onChange: (
    name: string,
    value: string | undefined,
    done: () => void,
  ) => void;
}) {
  const [value, setValue] = React.useState("");
  const status = secret.unused
    ? "No longer used by this version. Clear it."
    : secret.set
      ? secret.from === "install"
        ? "Set by the plugin"
        : "Set"
      : secret.from === "install"
        ? "The plugin has not set it yet"
        : "Not set";
  return (
    <>
      <SettingsRow
        title={<code>{secret.name}</code>}
        description={
          // The details column is narrow: the field and buttons sit under
          // the status, not beside the name.
          <>
            <p>{status}</p>
            {canMutate ? (
              <form
                className="plugin-secret-controls"
                onSubmit={(event) => {
                  event.preventDefault();
                  onChange(secret.name, value, () => setValue(""));
                }}
              >
                {secret.unused ? null : (
                  <>
                    <Input
                      aria-label={`${secret.name} value`}
                      type="password"
                      autoComplete="off"
                      value={value}
                      placeholder={secret.set ? "Replace" : "Enter"}
                      onChange={(event) => setValue(event.currentTarget.value)}
                    />
                    <Button
                      size="xs"
                      type="submit"
                      disabled={value === "" || busy}
                    >
                      Save
                    </Button>
                  </>
                )}
                {secret.set ? (
                  <Button
                    size="xs"
                    variant="outline"
                    type="button"
                    disabled={busy}
                    onClick={() => onChange(secret.name, undefined, () => {})}
                  >
                    Clear
                  </Button>
                ) : null}
              </form>
            ) : null}
          </>
        }
      />
      {secret.alsoSet.length === 0 ? null : (
        <Notice
          tone="warning"
          title={exposureText(secret.name, secret.alsoSet)}
        />
      )}
    </>
  );
}
