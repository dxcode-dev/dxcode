import type {
  OrbProviderConnectionData,
  OrbProviderData,
  OrbProviderListData,
} from "@dx/api";
import type { RunnerProfileId } from "@dx/domain";
import * as React from "react";
import { Button } from "../../../shared/ui/button.js";
import { Checkbox } from "../../../shared/ui/checkbox.js";
import { Input } from "../../../shared/ui/input.js";
import {
  type OrbConnectionRun,
  orbConnectionState,
  preparationStep,
  shownConnections,
} from "./orb-providers-status.js";

/**
 * One row per named connection of a provider that takes several: its name,
 * whose account and where it stands, and Manage. The workspace's
 * connections show on a member's page without Manage.
 */
export function OrbConnectionRows({
  data,
  provider,
  onOpen,
}: {
  readonly data: Pick<OrbProviderListData, "scope" | "canUpdate">;
  readonly provider: OrbProviderData;
  readonly onOpen: (connectionId: string, trigger: HTMLButtonElement) => void;
}) {
  const { own, connections } = shownConnections(data, provider);
  return (
    <>
      {connections.map((connection) => (
        <div
          className="orb-provider-row orb-connection-row"
          data-connection={connection.id}
          key={connection.id}
        >
          <div className="orb-provider-copy">
            <strong>{connection.name}</strong>
            <p>
              {orbConnectionState(
                connection,
                own
                  ? data.scope === "personal"
                    ? "Your account"
                    : "Workspace account"
                  : "Workspace account",
                connection.sizes.length,
              )}
            </p>
          </div>
          {own ? (
            <Button
              size="xs"
              variant="outline"
              disabled={!data.canUpdate}
              aria-label={`Manage ${connection.name}`}
              onClick={(event) => onOpen(connection.id, event.currentTarget)}
            >
              Manage
            </Button>
          ) : null}
        </div>
      ))}
    </>
  );
}

const resourcesText = (size: OrbProviderData["sizes"][number]) =>
  `${size.resources.cpuCores} CPU · ${Number(
    (size.resources.memoryMb / 1024).toFixed(1),
  )} GiB`;

/** One sentence, only when the connection needs attention. */
const connectionNote = (
  data: Pick<OrbProviderListData, "localRuntime">,
  provider: OrbProviderData,
  connection: OrbProviderConnectionData | undefined,
): string | undefined => {
  if (data.localRuntime) return "The local runtime ignores Orb connections.";
  if (connection === undefined) return provider.description;
  if (connection.status === "preparing")
    return connection.updating
      ? `Updating: ${preparationStep(connection)} New Threads keep using the current version until it is ready.`
      : `${preparationStep(connection)} This takes a few minutes; you can close this dialog.`;
  if (connection.status === "failed")
    return connection.updating
      ? `The update failed: ${connection.error ?? "unknown error"} New Threads keep using the current version.`
      : (connection.error ?? "Setting up this account failed.");
  const refused = connection.unavailableSizes
    .map(({ id, reason }) => {
      const label = provider.sizes.find((size) => size.id === id)?.label ?? id;
      return `${label} is not available: ${reason}`;
    })
    .join(" ");
  const full = connection.fullSizes.join(", ");
  return (
    [
      refused,
      full === ""
        ? ""
        : `Full for ${full} right now; room frees up as Orbs pause.`,
    ]
      .filter((part) => part !== "")
      .join(" ") || undefined
  );
};

/**
 * Adds or changes one named connection: its name, the provider's fields
 * (a saved secret stays unless replaced), and the sizes it offers.
 */
export function OrbConnectionForm({
  data,
  provider,
  connection,
  busy,
  run,
  onDirtyChange,
  onDone,
}: {
  readonly data: Pick<OrbProviderListData, "canUpdate" | "localRuntime">;
  readonly provider: OrbProviderData;
  /** Undefined adds a new connection. */
  readonly connection: OrbProviderConnectionData | undefined;
  readonly busy: boolean;
  readonly run: OrbConnectionRun;
  readonly onDirtyChange: (dirty: boolean) => void;
  readonly onDone: () => void;
}) {
  const allSizes = provider.sizes.map(({ id }) => id);
  const [name, setName] = React.useState(connection?.name ?? "");
  const [values, setValues] = React.useState<Record<string, string>>(
    connection?.values ?? {},
  );
  const [sizes, setSizes] = React.useState<ReadonlyArray<RunnerProfileId>>(
    connection?.sizes ?? allSizes,
  );
  const offered = new Set(sizes);
  const [failure, setFailure] = React.useState<string>();
  const formId = React.useId();
  const disabled = !data.canUpdate || busy;
  const failed = connection?.status === "failed";
  const lacksSizes =
    connection?.status === "ready" && connection.unavailableSizes.length > 0;
  const note = connectionNote(data, provider, connection);
  const credentialsChanged = provider.fields.some(
    ({ id }) => (values[id] ?? "") !== (connection?.values[id] ?? ""),
  );
  const sizesChanged =
    connection === undefined
      ? sizes.length !== allSizes.length
      : sizes.join() !== connection.sizes.join();
  const trimmedName = name.trim();
  const nameChanged =
    trimmedName.length > 0 && trimmedName !== (connection?.name ?? "");
  const nameTaken = [
    ...(provider.connections ?? []).filter(({ id }) => id !== connection?.id),
  ].some((other) => other.name.toLowerCase() === trimmedName.toLowerCase());
  // A saved key is never sent to another server: changing a non-secret
  // field (the API URL) asks for the key again.
  const serverChanged =
    connection !== undefined &&
    provider.fields.some(
      ({ id, secret }) =>
        !secret && (values[id] ?? "").trim() !== (connection.values[id] ?? ""),
    );
  const complete =
    (connection !== undefined && !serverChanged) ||
    provider.fields.every(
      ({ id, optional }) =>
        optional === true || (values[id] ?? "").trim().length > 0,
    );
  const changed =
    connection === undefined ||
    credentialsChanged ||
    sizesChanged ||
    nameChanged;
  const touch = () => onDirtyChange(true);
  const label = connection?.name ?? provider.displayName;
  return (
    <form
      className="orb-key-form"
      onSubmit={async (event) => {
        event.preventDefault();
        // An optional field left empty is not submitted.
        const credentials = Object.fromEntries(
          provider.fields.flatMap(({ id }) => {
            const value = (values[id] ?? "").trim();
            return value.length > 0 ? [[id, value] as const] : [];
          }),
        );
        const offered = sizesChanged ? { sizes: [...sizes] } : {};
        const error = await run(
          connection === undefined
            ? {
                type: "add-connection",
                providerId: provider.id,
                body: {
                  ...(trimmedName === "" ? {} : { name: trimmedName }),
                  credentials,
                  ...(sizes.length === allSizes.length
                    ? {}
                    : { sizes: [...sizes] }),
                },
              }
            : {
                type: "update-connection",
                providerId: provider.id,
                connectionId: connection.id,
                body: {
                  ...(nameChanged ? { name: trimmedName } : {}),
                  ...(credentialsChanged ? { credentials } : {}),
                  ...offered,
                },
              },
          connection === undefined
            ? `${trimmedName === "" ? provider.displayName : trimmedName} connected.`
            : `${trimmedName === "" ? label : trimmedName} saved.`,
        );
        setFailure(error);
        if (error === undefined) {
          onDirtyChange(false);
          onDone();
        }
      }}
    >
      {note === undefined ? null : (
        <p {...(failed ? { role: "alert" } : {})}>{note}</p>
      )}
      {failure === undefined ? null : <p role="alert">{failure}</p>}
      <div className="orb-key-field">
        <label htmlFor={`${formId}-name`}>Name</label>
        <Input
          id={`${formId}-name`}
          autoComplete="off"
          maxLength={64}
          placeholder={`${provider.displayName} Cloud`}
          value={name}
          disabled={disabled}
          onChange={(event) => {
            setName(event.target.value);
            touch();
          }}
        />
        {nameTaken ? (
          <small role="alert">Another connection has this name.</small>
        ) : null}
      </div>
      {provider.fields.map((field) => (
        <div className="orb-key-field" key={field.id}>
          <label htmlFor={`${formId}-${field.id}`}>{field.label}</label>
          <Input
            id={`${formId}-${field.id}`}
            type={field.secret ? "password" : "text"}
            autoComplete="off"
            spellCheck={false}
            placeholder={
              connection !== undefined && field.secret
                ? serverChanged
                  ? "Enter it again for the new API URL."
                  : "Saved. Enter a new value to replace it."
                : (field.placeholder ?? "")
            }
            value={values[field.id] ?? ""}
            disabled={disabled}
            onChange={(event) => {
              setValues({ ...values, [field.id]: event.target.value });
              touch();
            }}
          />
          {field.help === undefined ? null : <small>{field.help}</small>}
        </div>
      ))}
      {provider.sizes.length > 1 ? (
        <fieldset className="orb-connection-sizes" disabled={disabled}>
          <legend>Sizes</legend>
          {provider.sizes.map((size) => (
            <label key={size.id}>
              <Checkbox
                checked={offered.has(size.id)}
                // The last size stays: a connection offers at least one.
                disabled={sizes.length === 1 && offered.has(size.id)}
                onChange={(event) => {
                  setSizes(
                    allSizes.filter((id) =>
                      id === size.id ? event.target.checked : offered.has(id),
                    ),
                  );
                  touch();
                }}
              />
              <span>{size.label}</span>
              <small>{resourcesText(size)}</small>
            </label>
          ))}
        </fieldset>
      ) : null}
      <footer>
        {connection === undefined ? null : (
          <Button
            size="xs"
            variant="ghost"
            type="button"
            disabled={disabled}
            onClick={async () => {
              const error = await run(
                {
                  type: "remove-connection",
                  providerId: provider.id,
                  connectionId: connection.id,
                },
                `${label} removed.`,
              );
              setFailure(error);
              if (error === undefined) {
                onDirtyChange(false);
                onDone();
              }
            }}
          >
            Remove
          </Button>
        )}
        {connection !== undefined && (failed || lacksSizes) ? (
          <Button
            size="xs"
            variant="outline"
            type="button"
            disabled={disabled}
            onClick={async () => {
              setFailure(
                await run(
                  {
                    type: "retry-connection",
                    providerId: provider.id,
                    connectionId: connection.id,
                  },
                  failed
                    ? `Preparing ${label} again.`
                    : `Checking ${label} for more sizes.`,
                ),
              );
            }}
          >
            {failed ? "Retry" : "Check again"}
          </Button>
        ) : null}
        <Button
          size="xs"
          type="submit"
          disabled={disabled || !complete || !changed || nameTaken}
        >
          {connection === undefined ? "Connect" : "Save"}
        </Button>
      </footer>
    </form>
  );
}
