import "./orb-providers.css";
import {
  type OrbProviderData,
  type OrbProviderListData,
  RUNNER_PROVIDER_ID,
} from "@dx/api";
import { orbProviderBetaFeature } from "@dx/domain";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import { useAuthenticatedIdentity } from "../../../shared/auth/auth-context.js";
import { DxLoading } from "../../../shared/brand/dx-loading.js";
import { settle } from "../../../shared/settle.js";
import { Button } from "../../../shared/ui/button.js";
import {
  DialogContent,
  DialogRoot,
  DialogTitle,
} from "../../../shared/ui/dialog.js";
import { Input } from "../../../shared/ui/input.js";
import { OrbProviderLogo } from "../../../shared/ui/orb-provider-logo.js";
import { MemberPolicyToggle } from "../member-policy-toggle.js";
import {
  SettingsCard,
  SettingsHeading,
  SettingsRow,
} from "../settings-primitives.js";
import type { SettingsSectionProps } from "../settings-registration.js";
import { OrbConnectionForm, OrbConnectionRows } from "./orb-connections.js";
import {
  type OrbProviderAction,
  orbProvidersMutationOptions,
} from "./orb-providers-mutations.js";
import {
  orbProvidersQueryOptions,
  type PluginsTarget,
} from "./orb-providers-queries.js";
import {
  orbFieldPlaceholder,
  orbProviderSource,
  preparationStep,
  shownConnections,
} from "./orb-providers-status.js";
import { PluginOrbCard } from "./plugin-orb.js";
import { RunnersSettings } from "./runners-settings.js";
import { SpaceCoordinatorOrbCard } from "./space-coordinator-orb.js";

/** Resolves to the error message, or undefined when the action succeeded. */
type Run = (
  action: OrbProviderAction,
  success: string,
) => Promise<string | undefined>;

/**
 * The row's action: Manage an own connection, Connect a provider nothing
 * runs yet, or Use own account where the deployment or workspace already
 * runs it, so the row does not read as not connected.
 */
const rowAction = (provider: OrbProviderData) =>
  provider.connection !== null
    ? "Manage"
    : provider.workspaceConnection !== null || provider.deployment
      ? "Use own account"
      : "Connect";

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : "Request failed.";

/** The row's status: whose account runs the Orbs, and where it stops. */
const rowStatus = (data: OrbProviderListData, provider: OrbProviderData) => {
  const source = orbProviderSource(provider, data.scope);
  return data.scope === "personal" &&
    provider.connection !== null &&
    !data.localRuntime &&
    data.personalKeysOnWorkspaceProjects !== null &&
    !data.personalKeysOnWorkspaceProjects.allowed
    ? `${source} · Personal projects only`
    : source;
};

export function OrbProviderRow({
  data,
  provider,
  onOpen,
}: {
  readonly data: OrbProviderListData;
  readonly provider: OrbProviderData;
  readonly onOpen: (trigger: HTMLButtonElement) => void;
}) {
  // A provider that takes several connections lists them below its row,
  // which then only adds another.
  const named = provider.multipleConnections === true;
  const listed =
    named && shownConnections(data, provider).connections.length > 0;
  const action =
    named && (provider.connections ?? []).length > 0
      ? "Add"
      : rowAction(provider);
  return (
    <div className="orb-provider-row" data-provider={provider.id}>
      <span className="orb-provider-mark">
        <OrbProviderLogo providerId={provider.id} />
      </span>
      <div className="orb-provider-copy">
        <strong>
          {provider.displayName}
          {orbProviderBetaFeature(provider.id) === undefined ? null : (
            <span className="orb-provider-beta">Beta</span>
          )}
        </strong>
        {listed ? null : <p>{rowStatus(data, provider)}</p>}
      </div>
      {provider.fields.length === 0 ? null : (
        <Button
          size="xs"
          variant="outline"
          disabled={!data.canUpdate}
          aria-label={
            action === "Use own account"
              ? `Use own account for ${provider.displayName}`
              : action === "Add"
                ? `Add ${provider.displayName} connection`
                : `${action} ${provider.displayName}`
          }
          onClick={(event) => onOpen(event.currentTarget)}
        >
          {action}
        </Button>
      )}
    </div>
  );
}

/** One sentence, only when the connection needs attention or stops short. */
const connectionNote = (
  data: OrbProviderListData,
  provider: OrbProviderData,
): string | undefined => {
  if (data.localRuntime) return "The local runtime ignores Orb connections.";
  const connection = provider.connection;
  const keepsServing = connection?.updating === true;
  if (connection?.status === "preparing") {
    const step = preparationStep(connection);
    return keepsServing
      ? `Updating: ${step} New Threads keep using the current version until it is ready.`
      : `${step} This takes a few minutes; you can close this dialog.`;
  }
  if (connection?.status === "failed")
    return keepsServing
      ? `The update failed: ${connection.error ?? "unknown error"} New Threads keep using the current version.`
      : (connection.error ?? "Setting up your account failed.");
  if (
    data.scope === "personal" &&
    data.personalKeysOnWorkspaceProjects !== null &&
    !data.personalKeysOnWorkspaceProjects.allowed
  )
    return "Your workspace keeps members' own accounts off its projects, so this runs your personal projects only.";
  if (connection !== null && connection.unavailableSizes.length > 0)
    return `${refusedSizes(provider, connection)} dx checks again daily, so new sizes appear after a plan upgrade.`;
  return connection === null ? provider.description : undefined;
};

/** The sizes the account cannot run, each with the provider's reason. */
const refusedSizes = (
  provider: OrbProviderData,
  connection: NonNullable<OrbProviderData["connection"]>,
) =>
  connection.unavailableSizes
    .map(({ id, reason }) => {
      const label = provider.sizes.find((size) => size.id === id)?.label ?? id;
      return `${label} is not available: ${reason}`;
    })
    .join(" ");

function OrbProviderForm({
  data,
  provider,
  busy,
  run,
  onDirtyChange,
  onDone,
}: {
  readonly data: OrbProviderListData;
  readonly provider: OrbProviderData;
  readonly busy: boolean;
  readonly run: Run;
  readonly onDirtyChange: (dirty: boolean) => void;
  readonly onDone: () => void;
}) {
  const [values, setValues] = React.useState<Record<string, string>>({});
  // A rejected credential is the likely failure here; say so beside it.
  const [failure, setFailure] = React.useState<string>();
  const disabled = !data.canUpdate || busy;
  const formId = React.useId();
  const note = connectionNote(data, provider);
  const failed = provider.connection?.status === "failed";
  // A plan upgrade may have opened sizes the account could not run.
  const lacksSizes =
    provider.connection?.status === "ready" &&
    provider.connection.unavailableSizes.length > 0;
  const complete = provider.fields.every(
    ({ id, optional }) =>
      optional === true || (values[id] ?? "").trim().length > 0,
  );
  const edit = (id: string, value: string) => {
    const next = { ...values, [id]: value };
    setValues(next);
    onDirtyChange(Object.values(next).some((entry) => entry.length > 0));
  };
  return (
    <form
      className="orb-key-form"
      onSubmit={async (event) => {
        event.preventDefault();
        const error = await run(
          {
            type: "connect",
            providerId: provider.id,
            // An optional field left empty is not submitted.
            credentials: Object.fromEntries(
              provider.fields.flatMap(({ id }) => {
                const value = (values[id] ?? "").trim();
                return value.length > 0 ? [[id, value] as const] : [];
              }),
            ),
          },
          `${provider.displayName} connected.`,
        );
        setFailure(error);
        if (error === undefined) {
          setValues({});
          onDirtyChange(false);
          onDone();
        }
      }}
    >
      {note === undefined ? null : (
        <p {...(failed ? { role: "alert" } : {})}>{note}</p>
      )}
      {failure === undefined ? null : <p role="alert">{failure}</p>}
      {provider.fields.map((field) => (
        <div className="orb-key-field" key={field.id}>
          <label htmlFor={`${formId}-${field.id}`}>{field.label}</label>
          <Input
            id={`${formId}-${field.id}`}
            type={field.secret ? "password" : "text"}
            autoComplete="off"
            spellCheck={false}
            placeholder={orbFieldPlaceholder(provider, field)}
            value={values[field.id] ?? ""}
            disabled={disabled}
            onChange={(event) => edit(field.id, event.target.value)}
          />
          {field.help === undefined ? null : <small>{field.help}</small>}
        </div>
      ))}
      <footer>
        {provider.connection === null ? null : (
          <Button
            size="xs"
            variant="ghost"
            type="button"
            disabled={disabled}
            onClick={async () => {
              const error = await run(
                { type: "disconnect", providerId: provider.id },
                `${provider.displayName} disconnected.`,
              );
              setFailure(error);
              if (error === undefined) onDone();
            }}
          >
            Disconnect
          </Button>
        )}
        {failed || lacksSizes ? (
          <Button
            size="xs"
            variant="outline"
            type="button"
            disabled={disabled}
            onClick={async () => {
              setFailure(
                await run(
                  { type: "retry", providerId: provider.id },
                  failed
                    ? `Preparing ${provider.displayName} again.`
                    : `Checking ${provider.displayName} for more sizes.`,
                ),
              );
            }}
          >
            {failed ? "Retry" : "Check again"}
          </Button>
        ) : null}
        <Button size="xs" type="submit" disabled={disabled || !complete}>
          {provider.connection === null ? "Connect" : "Save"}
        </Button>
      </footer>
    </form>
  );
}

export function OrbProvidersSettings({
  workspaceSlug,
  onDirtyChange,
}: SettingsSectionProps) {
  const { identity } = useAuthenticatedIdentity();
  const queryClient = useQueryClient();
  const target: PluginsTarget =
    workspaceSlug === undefined
      ? { scope: "personal" }
      : { scope: "workspace", workspaceSlug };
  const resource = useQuery(orbProvidersQueryOptions(identity.id, target));
  const mutation = useMutation(
    orbProvidersMutationOptions(queryClient, identity.id, target),
  );
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState<string>();
  // A provider's own connection form, or one named connection's (`new`
  // adds one).
  const [editing, setEditing] = React.useState<{
    readonly provider: string;
    readonly connection?: string;
  }>();
  const finalFocus = React.useRef<HTMLElement | null>(null);
  const run: Run = async (action, success) => {
    setBusy(true);
    setMessage(undefined);
    const outcome = await settle(async () => {
      await mutation.mutateAsync(action);
      setMessage(success);
    });
    if (!outcome.ok) setMessage(errorMessage(outcome.error));
    setBusy(false);
    mutation.reset();
    return outcome.ok ? undefined : errorMessage(outcome.error);
  };
  const close = () => {
    setEditing(undefined);
    onDirtyChange(false);
  };
  const data = resource.data;
  const editingProvider = data?.providers.find(
    ({ id }) => id === editing?.provider,
  );
  const editingConnection =
    editing?.connection === undefined || editing.connection === "new"
      ? undefined
      : editingProvider?.connections?.find(
          ({ id }) => id === editing.connection,
        );
  const policy = data?.personalKeysOnWorkspaceProjects;
  // The policy on members' own accounts matters only where one can connect.
  const connectable =
    data?.providers.some(({ fields }) => fields.length > 0) ?? false;
  return (
    <div className="orb-providers-settings">
      <SettingsHeading
        title={
          target.scope === "workspace"
            ? "Workspace Orb Providers"
            : "Orb Providers"
        }
        description={
          data === undefined
            ? undefined
            : target.scope === "workspace"
              ? "Orbs run the dx Threads of everyone in this workspace. Connect the workspace's own provider accounts to run them there."
              : "Orbs run your dx Threads. Connect your own provider account to run them there, ahead of your workspace's. On workspace projects it applies only when the workspace allows members' own accounts."
        }
        actions={
          resource.isPending ? null : (
            <span aria-live="polite">
              {resource.error !== null ? errorMessage(resource.error) : message}
            </span>
          )
        }
      />
      {resource.isPending ? <DxLoading label="Loading Orb providers…" /> : null}
      {data === undefined ? null : (
        <SettingsCard>
          {data.providers.map((provider) => (
            <React.Fragment key={provider.id}>
              <OrbProviderRow
                data={data}
                provider={provider}
                onOpen={(trigger) => {
                  finalFocus.current = trigger;
                  setEditing({
                    provider: provider.id,
                    ...(provider.multipleConnections === true
                      ? { connection: "new" }
                      : {}),
                  });
                }}
              />
              {provider.multipleConnections === true ? (
                <OrbConnectionRows
                  data={data}
                  provider={provider}
                  onOpen={(connection, trigger) => {
                    finalFocus.current = trigger;
                    setEditing({ provider: provider.id, connection });
                  }}
                />
              ) : null}
            </React.Fragment>
          ))}
        </SettingsCard>
      )}
      {data === undefined ? null : (
        <SpaceCoordinatorOrbCard target={target} providers={data} />
      )}
      {data === undefined ? null : (
        <PluginOrbCard target={target} providers={data} />
      )}
      {data !== undefined &&
      target.scope === "personal" &&
      (data.providers.some(({ id }) => id === RUNNER_PROVIDER_ID) ||
        data.resolved.some(
          ({ providerId }) => providerId === RUNNER_PROVIDER_ID,
        )) ? (
        <RunnersSettings userId={identity.id} />
      ) : null}
      {data === undefined ||
      !connectable ||
      target.scope !== "workspace" ||
      policy === null ||
      policy === undefined ? null : (
        <SettingsCard>
          <SettingsRow
            title="Members' Own Accounts"
            description={
              policy.pluginOverridesAllowed
                ? "Members' own provider accounts run their Orbs on this workspace's projects, ahead of the workspace's."
                : "Off while the workspace policy turns off members' own plugin settings."
            }
            control={
              <MemberPolicyToggle
                checked={policy.allowed}
                disabled={
                  !data.canUpdate || busy || !policy.pluginOverridesAllowed
                }
                label="Members' own accounts on workspace projects"
                subject="members' own accounts"
                description="Members' next Orbs on workspace projects follow the new policy."
                onConfirm={async (value) =>
                  (await run(
                    {
                      type: "policy",
                      allowPersonalKeysOnWorkspaceProjects: value,
                    },
                    value
                      ? "Members' own accounts allowed."
                      : "Members' own accounts turned off.",
                  )) === undefined
                }
              />
            }
          />
        </SettingsCard>
      )}
      <DialogRoot
        open={editingProvider !== undefined}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        {editingProvider === undefined || data === undefined ? null : (
          <DialogContent finalFocus={finalFocus} className="orb-key-dialog">
            <DialogTitle>
              {editing?.connection === undefined
                ? editingProvider.displayName
                : (editingConnection?.name ??
                  `Add ${editingProvider.displayName} connection`)}
            </DialogTitle>
            {editing?.connection === undefined ? (
              <OrbProviderForm
                key={editingProvider.id}
                data={data}
                provider={editingProvider}
                busy={busy}
                run={run}
                onDirtyChange={onDirtyChange}
                onDone={close}
              />
            ) : (
              <OrbConnectionForm
                key={`${editingProvider.id}:${editing.connection}`}
                data={data}
                provider={editingProvider}
                connection={editingConnection}
                busy={busy}
                run={run}
                onDirtyChange={onDirtyChange}
                onDone={close}
              />
            )}
          </DialogContent>
        )}
      </DialogRoot>
    </div>
  );
}
