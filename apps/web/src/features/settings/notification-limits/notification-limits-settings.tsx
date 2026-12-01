import type { WorkspaceNotificationLimitsData } from "@dx/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { DxLoading } from "../../../shared/brand/dx-loading.js";
import { Input } from "../../../shared/ui/input.js";
import {
  SettingsBackgroundError,
  SettingsCard,
  SettingsFormActions,
  SettingsHeading,
  SettingsRow,
} from "../settings-primitives.js";
import type { SettingsSectionProps } from "../settings-registration.js";
import {
  limitsRefusal,
  updateWorkspaceNotificationLimitsMutationOptions,
  workspaceNotificationLimitsQueryOptions,
} from "./notification-limits-queries.js";

type Limits = WorkspaceNotificationLimitsData["deployment"];
type Key = keyof Limits;
type Draft = Readonly<Record<Key, string>>;

/** Each limit, in the order the page lists it, with its copy and range. */
const LIMITS: ReadonlyArray<{
  readonly key: Key;
  readonly title: string;
  readonly description: string;
  readonly min: number;
  readonly max: number;
}> = [
  {
    key: "urgentPerHour",
    title: "Urgent calls per person, per hour",
    description:
      "Calls the workspace's phone plugin places to one member in an hour.",
    min: 1,
    max: 100,
  },
  {
    key: "pluginAlertsPerHour",
    title: "Alerts per plugin, per person, per hour",
    description:
      "Alerts one of the workspace's plugins sends one member in an hour.",
    min: 1,
    max: 1_000,
  },
  {
    key: "phoneTestsPerDay",
    title: "Test calls per person, per day",
    description:
      "Test calls a member places to confirm their number, through the workspace's plugin.",
    min: 1,
    max: 50,
  },
  {
    key: "phoneTestIntervalSeconds",
    title: "Seconds between test calls",
    description: "How long a member waits between two test calls.",
    min: 10,
    max: 3_600,
  },
];

const draftOf = (data: WorkspaceNotificationLimitsData): Draft =>
  Object.fromEntries(
    LIMITS.map(({ key }) => [key, data.overrides[key]?.toString() ?? ""]),
  ) as Draft;

/**
 * Settings → Notifications for a workspace's admins: how much its installs
 * may call and alert. The workspace pays its plugins' provider, so it sets
 * the limits; an empty field keeps the deployment's.
 */
export function WorkspaceNotificationLimitsSettings({
  workspaceSlug,
  onDirtyChange,
}: Partial<SettingsSectionProps>) {
  const queryClient = useQueryClient();
  const formId = useId();
  if (workspaceSlug === undefined)
    throw new Error("Notification limits belong to a workspace.");
  const limits = useQuery(
    workspaceNotificationLimitsQueryOptions(workspaceSlug),
  );
  const save = useMutation(
    updateWorkspaceNotificationLimitsMutationOptions(
      queryClient,
      workspaceSlug,
    ),
  );
  // What the admin typed; undefined while nothing is changed.
  const [draft, setDraft] = useState<Draft | undefined>(undefined);
  const data = limits.data;
  if (limits.isPending)
    return (
      <div className="notification-settings">
        <SettingsHeading title="Notifications" />
        <DxLoading label="Loading notification limits…" />
      </div>
    );
  if (data === undefined)
    return (
      <div className="notification-settings">
        <SettingsHeading title="Notifications" />
        <SettingsBackgroundError onRetry={() => void limits.refetch()}>
          Notification limits could not be loaded.
        </SettingsBackgroundError>
      </div>
    );
  const saved = draftOf(data);
  const values = draft ?? saved;
  const dirty = LIMITS.some(({ key }) => values[key] !== saved[key]);
  // Text that is not a whole number in range is refused here, never saved
  // as empty (which would mean the default).
  const invalid = new Set(
    LIMITS.filter(({ key, min, max }) => {
      const text = values[key].trim();
      if (text === "") return false;
      const value = Number(text);
      return !/^\d+$/.test(text) || value < min || value > max;
    }).map(({ key }) => key),
  );
  const edit = (key: Key, value: string) => {
    const next = { ...values, [key]: value };
    setDraft(next);
    onDirtyChange?.(
      LIMITS.some((limit) => next[limit.key] !== saved[limit.key]),
    );
  };
  const limitOf = (key: Key) =>
    values[key].trim() === "" ? null : Number(values[key]);
  const submit = () => {
    // Save is off while a field is invalid; this keeps it so however the
    // form is sent.
    if (invalid.size > 0) return;
    save.mutate(
      {
        overrides: {
          urgentPerHour: limitOf("urgentPerHour"),
          pluginAlertsPerHour: limitOf("pluginAlertsPerHour"),
          phoneTestsPerDay: limitOf("phoneTestsPerDay"),
          phoneTestIntervalSeconds: limitOf("phoneTestIntervalSeconds"),
        },
      },
      {
        onSuccess: () => {
          setDraft(undefined);
          onDirtyChange?.(false);
        },
      },
    );
  };
  return (
    <div className="notification-settings">
      <SettingsHeading title="Notifications" />
      <form
        id={formId}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <SettingsCard
          title="Limits"
          description="The workspace pays its plugins' provider, so it sets how much they may call and alert. Leave a field empty to keep the deployment's limit."
        >
          {LIMITS.map(({ key, title, description, min, max }) => (
            <SettingsRow
              key={key}
              title={title}
              description={`${description} ${min} to ${max}; default ${data.deployment[key]}.`}
              control={
                <Input
                  size="sm"
                  inputMode="numeric"
                  className="notification-limits-input"
                  aria-label={title}
                  placeholder={String(data.deployment[key])}
                  value={values[key]}
                  aria-invalid={invalid.has(key) || undefined}
                  onChange={(event) => edit(key, event.target.value)}
                />
              }
            />
          ))}
        </SettingsCard>
        <SettingsFormActions
          dirty={dirty}
          invalid={invalid.size > 0}
          saving={save.isPending}
          form={formId}
          {...(invalid.size > 0
            ? {
                error:
                  "Enter a whole number within each limit's range, or leave it empty.",
              }
            : save.isError
              ? {
                  error: limitsRefusal(
                    save.error,
                    "The limits were not saved. Try again.",
                  ),
                }
              : {})}
          onSave={submit}
          onReset={() => {
            setDraft(undefined);
            save.reset();
            onDirtyChange?.(false);
          }}
        />
      </form>
    </div>
  );
}
