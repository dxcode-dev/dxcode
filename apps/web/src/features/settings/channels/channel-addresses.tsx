import type { DeclaredChannelData, StartAccountLinkData } from "@dx/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { useAuthenticatedIdentity } from "../../../shared/auth/auth-context.js";
import { Badge } from "../../../shared/ui/badge.js";
import { Button } from "../../../shared/ui/button.js";
import { Input } from "../../../shared/ui/input.js";
import {
  confirmPhoneMutationOptions,
  notificationChannelsQueryOptions,
  phoneRefusal,
  phoneStateQueryOptions,
  removeAccountLinkMutationOptions,
  removePhoneMutationOptions,
  setPhoneMutationOptions,
  startAccountLinkMutationOptions,
  testPhoneMutationOptions,
} from "../../notifications/notification-settings-queries.js";
import {
  SettingsBackgroundError,
  SettingsCard,
  SettingsRow,
} from "../settings-primitives.js";

/**
 * A person's own address for each channel kind a plugin declares: the
 * phone number urgent alerts call, and the account they link on an outside
 * service such as Slack. Notifications and a channel plugin's setup draw
 * the same cards.
 */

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
    <SettingsCard>
      <SettingsRow
        title="Who calls"
        description={
          provider === undefined
            ? "No plugin installed for you or your workspace places calls yet."
            : `Urgent alerts can call you through ${provider.name}${provider.workspaceName === undefined ? "" : ` (${provider.workspaceName})`}.`
        }
      />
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
export function AccountChannelCard({
  channel: declared,
  pluginIds,
}: {
  readonly channel: DeclaredChannelData;
  /** Only these installs' rows, such as one workspace install's card. */
  readonly pluginIds?: ReadonlyArray<string>;
}) {
  const kept = pluginIds === undefined ? undefined : new Set(pluginIds);
  const only = <T extends { readonly pluginId: string }>(
    items: ReadonlyArray<T>,
  ) =>
    kept === undefined
      ? items
      : items.filter(({ pluginId }) => kept.has(pluginId));
  const channel = {
    ...declared,
    providers: only(declared.providers),
    accounts: only(declared.accounts ?? []),
  };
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
    <SettingsCard>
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
 * The viewer's address for one channel kind, as a plugin's `address` part
 * draws it: the phone card for `phone`, the account card for a kind on
 * `account`. Nothing while no install declares the kind for them and they
 * keep nothing for it. `pluginIds` keeps one install's rows, as that
 * install's own card shows them.
 */
export function ChannelAddress({
  kind,
  pluginIds,
}: {
  readonly kind: string;
  readonly pluginIds?: ReadonlyArray<string>;
}) {
  const { identity } = useAuthenticatedIdentity();
  const channels = useQuery(notificationChannelsQueryOptions(identity.id));
  const phone = useQuery({
    ...phoneStateQueryOptions(identity.id),
    enabled: kind === "phone",
  });
  const channel = channels.data?.channels.find(
    (declared) => declared.kind === kind,
  );
  if (kind === "phone")
    return channel !== undefined || phone.data?.number !== undefined ? (
      <PhoneCard />
    ) : null;
  return channel?.address === "account" ? (
    <AccountChannelCard
      channel={channel}
      {...(pluginIds === undefined ? {} : { pluginIds })}
    />
  ) : null;
}
