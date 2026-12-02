import type {
  DeclaredChannelData,
  NotificationSubscriptionData,
  StartAccountLinkData,
} from "@dx/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { useAuthenticatedIdentity } from "../../../shared/auth/auth-context.js";
import { DxLoading } from "../../../shared/brand/dx-loading.js";
import { Badge } from "../../../shared/ui/badge.js";
import { Button } from "../../../shared/ui/button.js";
import { Input } from "../../../shared/ui/input.js";
import {
  browserPushStateQueryOptions,
  confirmPhoneMutationOptions,
  disablePushMutationOptions,
  enablePushMutationOptions,
  notificationChannelsQueryOptions,
  notificationPreferencesQueryOptions,
  PushPermissionDenied,
  phoneRefusal,
  phoneStateQueryOptions,
  pushStateQueryOptions,
  removeAccountLinkMutationOptions,
  removePhoneMutationOptions,
  removePushDeviceMutationOptions,
  setPhoneMutationOptions,
  startAccountLinkMutationOptions,
  testPhoneMutationOptions,
  testPushMutationOptions,
  updateNotificationPreferenceMutationOptions,
} from "../../notifications/notification-settings-queries.js";
import {
  SettingsBackgroundError,
  SettingsCard,
  SettingsHeading,
  SettingsRow,
  SettingsToggle,
} from "../settings-primitives.js";

const unavailableHint = (
  subscription: NotificationSubscriptionData,
  channels: ReadonlyArray<DeclaredChannelData>,
) => {
  if (subscription.channel === "email") return "Email not set up";
  if (subscription.channel === "push") return "Push not set up";
  if (subscription.channel === "phone") return "No phone plugin";
  const declared = channels.find(({ kind }) => kind === subscription.channel);
  return declared?.address === "account"
    ? `Connect ${declared.title} first`
    : "Unavailable";
};

const sameRow = (
  a: Pick<NotificationSubscriptionData, "topic" | "channel">,
  b: Pick<NotificationSubscriptionData, "topic" | "channel">,
) => a.topic === b.topic && a.channel === b.channel;

/**
 * Push on this browser: permission, a service worker, and a subscription
 * registered with dx. The per-topic push rows above are the account's
 * choice; this row is the device's, so a person can keep push on their
 * phone and off on a shared desktop.
 */
function PushDeviceCard() {
  const { identity } = useAuthenticatedIdentity();
  const queryClient = useQueryClient();
  const push = useQuery(pushStateQueryOptions(identity.id));
  const browser = useQuery(browserPushStateQueryOptions(identity.id));
  const enable = useMutation(
    enablePushMutationOptions(queryClient, identity.id),
  );
  const disable = useMutation(
    disablePushMutationOptions(queryClient, identity.id),
  );
  const remove = useMutation(
    removePushDeviceMutationOptions(queryClient, identity.id),
  );
  const test = useMutation(testPushMutationOptions(identity.id));
  const publicKey = push.data?.publicKey;
  const thisDeviceHash = browser.data?.endpointHash;
  // On only when this browser holds a subscription dx also knows about:
  // either side alone would promise notifications that never arrive.
  const registered =
    thisDeviceHash !== undefined &&
    (push.data?.devices ?? []).some(
      (device) => device.endpointHash === thisDeviceHash,
    );
  const pending = enable.isPending || disable.isPending;
  const supported = browser.data?.supported !== false;
  const blocked = browser.data?.permission === "denied";
  const deployed = push.data?.available === true;
  const otherDevices = (push.data?.devices ?? []).filter(
    (device) => device.endpointHash !== thisDeviceHash,
  );
  // Why the switch cannot turn on here, and what would let it.
  const hint = !deployed
    ? "This deployment has no push keys."
    : browser.data?.needsHomeScreen === true
      ? "On iPhone and iPad, push works in dx added to your Home Screen: tap Share, then Add to Home Screen, and turn this on there."
      : !supported
        ? "This browser cannot receive push notifications."
        : blocked
          ? "Notifications are blocked for dx in this browser's settings."
          : undefined;
  return (
    <SettingsCard
      title="This device"
      description="Notifications reach a device only after that device accepts them."
    >
      {enable.isError ? (
        <SettingsBackgroundError
          onRetry={() => {
            if (publicKey !== undefined) enable.mutate(publicKey);
          }}
        >
          {enable.error instanceof PushPermissionDenied
            ? "The browser refused notification permission. Allow notifications for dx and try again."
            : "Push could not be turned on for this browser."}
        </SettingsBackgroundError>
      ) : null}
      <SettingsRow
        title="Push notifications on this browser"
        description={
          registered
            ? "This browser receives dx notifications, even with no dx tab open."
            : (hint ?? "Turn on to receive dx notifications on this browser.")
        }
        control={
          <SettingsToggle
            checked={registered}
            pending={pending}
            disabled={
              hint !== undefined || (publicKey === undefined && !registered)
            }
            label="Push notifications on this browser"
            onCheckedChange={(checked) => {
              if (!checked) {
                disable.mutate();
                return;
              }
              if (publicKey !== undefined) enable.mutate(publicKey);
            }}
          />
        }
      />
      {registered ? (
        <SettingsRow
          title="Send a test notification"
          description={
            test.data === undefined
              ? "Sends one push through the same path a mention takes."
              : test.data.delivered > 0
                ? `Sent to ${test.data.delivered} device${test.data.delivered === 1 ? "" : "s"}.`
                : "No device took it; turn push off and on again."
          }
          control={
            <Button
              size="xs"
              variant="outline"
              disabled={test.isPending}
              onClick={() => test.mutate()}
            >
              {test.isPending ? "Sending…" : "Send"}
            </Button>
          }
        />
      ) : null}
      {otherDevices.map((device) => (
        <SettingsRow
          key={device.id}
          title={device.label}
          description={
            device.lastDeliveredAt === undefined
              ? "Registered; nothing delivered yet."
              : `Last notification ${new Date(device.lastDeliveredAt).toLocaleString()}.`
          }
          control={
            <Button
              size="xs"
              variant="outline"
              disabled={remove.isPending}
              onClick={() => remove.mutate(device.id)}
            >
              Remove
            </Button>
          }
        />
      ))}
    </SettingsCard>
  );
}

/**
 * The person's phone number for urgent alerts. A plugin installed for them
 * or their workspace places the calls; dx keeps the number and shows it
 * only to them. Nothing rings it until a test call reached it and they
 * confirmed that here, so a mistyped number never rings a stranger again.
 */
function PhoneCard() {
  const { identity } = useAuthenticatedIdentity();
  const queryClient = useQueryClient();
  const inputId = useId();
  const phone = useQuery(phoneStateQueryOptions(identity.id));
  const save = useMutation(setPhoneMutationOptions(queryClient, identity.id));
  const remove = useMutation(
    removePhoneMutationOptions(queryClient, identity.id),
  );
  const test = useMutation(testPhoneMutationOptions(queryClient, identity.id));
  const confirm = useMutation(
    confirmPhoneMutationOptions(queryClient, identity.id),
  );
  // The number being typed; undefined while not editing.
  const [draft, setDraft] = useState<string | undefined>(undefined);
  const state = phone.data;
  if (state === undefined) return null;
  const provider = state.providers[0];
  const editing = draft !== undefined || state.number === undefined;
  const failed = [save, remove, test, confirm].find(
    (mutation) => mutation.isError,
  );
  const status =
    state.number === undefined
      ? "Urgent alerts can call this number once you confirm it."
      : state.confirmedAt !== undefined
        ? `${state.number} · Confirmed: urgent alerts can call it.`
        : state.testedAt !== undefined
          ? `${state.number} · Confirm below once the test call reached you.`
          : `${state.number} · Not confirmed: place a test call.`;
  return (
    <SettingsCard
      title="Phone calls"
      description={
        provider === undefined
          ? "No plugin installed for you or your workspace places calls yet."
          : `Urgent alerts can call you through ${provider.name}${provider.workspaceName === undefined ? "" : ` (${provider.workspaceName})`}.`
      }
    >
      {failed?.isError ? (
        <SettingsBackgroundError onRetry={() => failed.reset()}>
          {phoneRefusal(failed.error, "That did not work. Try again.")}
        </SettingsBackgroundError>
      ) : null}
      <SettingsRow
        title="Phone number"
        description={status}
        control={
          editing ? (
            <form
              className="notification-settings-phone-form"
              onSubmit={(event) => {
                event.preventDefault();
                const number = (draft ?? "").replace(/[\s().-]/g, "");
                save.mutate(number, {
                  onSuccess: () => setDraft(undefined),
                });
              }}
            >
              <Input
                id={inputId}
                size="sm"
                type="tel"
                autoComplete="tel"
                inputMode="tel"
                placeholder="+15550100"
                aria-label="Phone number, with its country code"
                value={draft ?? ""}
                onChange={(event) => setDraft(event.target.value)}
              />
              <Button
                size="xs"
                type="submit"
                disabled={save.isPending || (draft ?? "").trim() === ""}
              >
                {save.isPending ? "Saving…" : "Save"}
              </Button>
              {state.number === undefined ? null : (
                <Button
                  size="xs"
                  variant="outline"
                  type="button"
                  onClick={() => setDraft(undefined)}
                >
                  Cancel
                </Button>
              )}
            </form>
          ) : (
            <div className="notification-settings-phone-actions">
              <Button
                size="xs"
                variant="outline"
                onClick={() => setDraft(state.number ?? "")}
              >
                Change
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={remove.isPending}
                onClick={() => remove.mutate(undefined)}
              >
                Remove
              </Button>
            </div>
          )
        }
      />
      {state.number === undefined ||
      state.confirmedAt !== undefined ||
      editing ? null : (
        <SettingsRow
          title="Test call"
          description={
            provider === undefined
              ? "A plugin that places calls is needed first."
              : `Calls ${state.number} now. One a minute.`
          }
          control={
            <Button
              size="xs"
              variant="outline"
              disabled={provider === undefined || test.isPending}
              onClick={() => test.mutate(undefined)}
            >
              {test.isPending ? "Calling…" : "Call me"}
            </Button>
          }
        />
      )}
      {state.testedAt === undefined ||
      state.confirmedAt !== undefined ||
      editing ? null : (
        <SettingsRow
          title="Did the test call reach you?"
          description="Confirm only if your phone rang. Until then, nothing calls this number."
          control={
            <Button
              size="xs"
              disabled={confirm.isPending}
              onClick={() => confirm.mutate(undefined)}
            >
              Confirm
            </Button>
          }
        />
      )}
    </SettingsCard>
  );
}

/** When an account was linked, as the person's locale writes a date. */
const linkedDate = (linkedAt: string) =>
  new Date(linkedAt).toLocaleDateString();

/** Where an install comes from: "Acme", or "Personal" for their own. */
const installPlace = (provider: DeclaredChannelData["providers"][number]) =>
  provider.workspaceName ?? (provider.scope === "personal" ? "Personal" : "");

/**
 * A kind a plugin declares on people's accounts, such as Slack: one row
 * per install that provides it for the person, since each links its own
 * account (someone in two workspaces that each run Slack links twice).
 * Connect asks that install how the person signs in. A page to open goes
 * there now and comes back to Settings; a code shows here with what to do
 * with it, and the card rereads until the account appears. A link whose
 * install no longer runs for them stays listed to remove.
 */
function AccountChannelCard({
  channel,
}: {
  readonly channel: DeclaredChannelData;
}) {
  const { identity } = useAuthenticatedIdentity();
  const queryClient = useQueryClient();
  const [code, setCode] = useState<
    | (Extract<StartAccountLinkData, { code: string }> & {
        readonly pluginId: string;
      })
    | undefined
  >(undefined);
  const accounts = channel.accounts ?? [];
  const linkOf = (pluginId: string) =>
    accounts.find((account) => account.pluginId === pluginId);
  const waiting = code !== undefined && linkOf(code.pluginId) === undefined;
  // While the person sends the code elsewhere, the link lands on its own.
  useQuery({
    ...notificationChannelsQueryOptions(identity.id),
    refetchInterval: waiting ? 3_000 : false,
  });
  const start = useMutation({
    ...startAccountLinkMutationOptions(identity.id),
    onSuccess: (how, { pluginId }) => {
      if ("redirect" in how) window.location.assign(how.redirect);
      else setCode({ ...how, pluginId });
    },
  });
  const remove = useMutation(
    removeAccountLinkMutationOptions(queryClient, identity.id),
  );
  const failed = [start, remove].find((mutation) => mutation.isError);
  const removeButton = (pluginId: string, label: string) => (
    <Button
      size="xs"
      variant="outline"
      aria-label={`Remove ${label}`}
      disabled={remove.isPending}
      onClick={() => {
        setCode(undefined);
        remove.mutate({ kind: channel.kind, pluginId });
      }}
    >
      Remove
    </Button>
  );
  const stale = accounts.filter(
    (account) =>
      !channel.providers.some(({ pluginId }) => pluginId === account.pluginId),
  );
  return (
    <SettingsCard
      title={channel.title}
      description={
        channel.providers.length === 0
          ? undefined
          : `A notification you turn on above, about a workspace's Thread, reaches the ${channel.title} account you linked through that workspace, else through your own plugin. One about your own Project's Thread reaches the first account listed.`
      }
    >
      {failed?.isError ? (
        <SettingsBackgroundError onRetry={() => failed.reset()}>
          {phoneRefusal(failed.error, "That did not work. Try again.")}
        </SettingsBackgroundError>
      ) : null}
      {channel.providers.map((provider) => {
        const account = linkOf(provider.pluginId);
        const place = installPlace(provider);
        const title = `${provider.name}${place === "" ? "" : ` · ${place}`}`;
        return (
          <SettingsRow
            key={provider.pluginId}
            title={title}
            description={
              account === undefined
                ? // Told once, before linking: what a Thread started from
                  // the service's channels means (Core's words).
                  `Connect your ${channel.title} account through ${title}.${provider.conversationNotice === undefined ? "" : ` ${provider.conversationNotice}`}`
                : `${account.label ?? "Linked"} · Linked ${linkedDate(account.linkedAt)}.`
            }
            control={
              account === undefined ? (
                <Button
                  size="xs"
                  aria-label={`Connect ${title}`}
                  disabled={start.isPending}
                  onClick={() =>
                    start.mutate({
                      kind: channel.kind,
                      pluginId: provider.pluginId,
                    })
                  }
                >
                  {start.isPending &&
                  start.variables.pluginId === provider.pluginId
                    ? "Connecting…"
                    : "Connect"}
                </Button>
              ) : (
                removeButton(provider.pluginId, title)
              )
            }
          />
        );
      })}
      {stale.map((account) => {
        const title = account.label ?? `${channel.title} account`;
        return (
          <SettingsRow
            key={account.pluginId}
            title={title}
            description={`Linked ${linkedDate(account.linkedAt)} through a plugin that no longer runs for you, so nothing reaches it. Remove it${channel.providers.length === 0 ? "" : ", then connect again"}.`}
            control={removeButton(account.pluginId, title)}
          />
        );
      })}
      {waiting ? (
        <SettingsRow
          title="Your code"
          description={`${code.instructions} It works until ${new Date(code.expiresAt).toLocaleTimeString()}.`}
          control={<Badge tone="info">{code.code}</Badge>}
        />
      ) : null}
    </SettingsCard>
  );
}

/**
 * Which notifications reach the person outside the app; every mention also
 * lands in the in-app Mentions inbox. A toggle saves at once: the switch
 * shows the pending choice and falls back to the saved one if the save fails.
 */
export function NotificationSettings() {
  const { identity } = useAuthenticatedIdentity();
  const hintIdPrefix = useId();
  const queryClient = useQueryClient();
  const preferences = useQuery(
    notificationPreferencesQueryOptions(identity.id),
  );
  // The device card reads these too. Wait for all three so the cards appear
  // together: the device card alone first, then pushed down by the
  // preferences card, makes the screen jump.
  const push = useQuery(pushStateQueryOptions(identity.id));
  const browser = useQuery(browserPushStateQueryOptions(identity.id));
  const phone = useQuery(phoneStateQueryOptions(identity.id));
  const channels = useQuery(notificationChannelsQueryOptions(identity.id));
  const loading =
    preferences.isPending ||
    push.isPending ||
    browser.isPending ||
    phone.isPending ||
    channels.isPending;
  const declared = channels.data?.channels ?? [];
  // The phone card shows when a plugin places calls for them, or while they
  // still keep a number to remove.
  const showPhone =
    declared.some(({ address }) => address === "phone") ||
    phone.data?.number !== undefined;
  const update = useMutation(
    updateNotificationPreferenceMutationOptions(queryClient, identity.id),
  );
  const failed =
    update.isError && preferences.data !== undefined
      ? preferences.data.subscriptions.find((subscription) =>
          sameRow(subscription, update.variables),
        )
      : undefined;
  if (loading) {
    return (
      <div className="notification-settings">
        <SettingsHeading title="Notifications" />
        <DxLoading label="Loading notification settings…" />
      </div>
    );
  }
  return (
    <div className="notification-settings">
      <SettingsHeading title="Notifications" />
      {preferences.isError ? (
        <SettingsBackgroundError onRetry={() => void preferences.refetch()}>
          Notification settings could not be loaded.
        </SettingsBackgroundError>
      ) : null}
      {update.isError ? (
        <SettingsBackgroundError
          onRetry={() => update.mutate(update.variables)}
        >
          {failed === undefined
            ? "The change was not saved."
            : `${failed.title} were not turned ${update.variables.enabled ? "on" : "off"}.`}
        </SettingsBackgroundError>
      ) : null}
      {preferences.data === undefined ? null : (
        <SettingsCard>
          {preferences.data.subscriptions.map((subscription) => {
            const pending =
              update.isPending && sameRow(subscription, update.variables);
            const enabled = pending
              ? update.variables.enabled
              : subscription.enabled;
            const hintId = subscription.available
              ? undefined
              : `${hintIdPrefix}-${subscription.topic}-${subscription.channel}`;
            return (
              <SettingsRow
                key={`${subscription.topic}:${subscription.channel}`}
                title={subscription.title}
                badge={
                  hintId === undefined ? undefined : (
                    <span id={hintId}>
                      {unavailableHint(subscription, declared)}
                    </span>
                  )
                }
                description={subscription.description}
                control={
                  <SettingsToggle
                    checked={subscription.available && enabled}
                    pending={pending}
                    // One save at a time: the saving row ignores presses but
                    // keeps focus; the others wait, disabled.
                    disabled={
                      !subscription.available || (update.isPending && !pending)
                    }
                    describedBy={hintId}
                    label={subscription.title}
                    onCheckedChange={(checked) =>
                      update.mutate({
                        topic: subscription.topic,
                        channel: subscription.channel,
                        enabled: checked,
                      })
                    }
                  />
                }
              />
            );
          })}
        </SettingsCard>
      )}
      <PushDeviceCard />
      {showPhone ? <PhoneCard /> : null}
      {declared.flatMap((channel) =>
        channel.address === "account"
          ? [<AccountChannelCard key={channel.kind} channel={channel} />]
          : [],
      )}
    </div>
  );
}
