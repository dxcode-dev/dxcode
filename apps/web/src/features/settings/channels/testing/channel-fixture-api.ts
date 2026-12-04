import {
  CHANNEL_THREAD_NOTICE,
  type DeclaredChannelData,
  type NotificationSubscriptionData,
  type PhoneStateData,
  type PushStateData,
} from "@dx/api";

/**
 * Settings → Notifications' routes from memory, for its and the channel
 * address cards' Storybook stories:
 * the preference rows, push with no devices, and a phone number in one of
 * its states, and a Slack kind on people's accounts that the workspace's
 * install declares, and in one stage the person's own install too. The
 * phone routes move it on as the server does: a test
 * call marks it tested, Confirm confirms it, a new number starts over.
 * Connect answers a code, and the account linked through that install
 * appears on the next read after it, as if the person sent the code to the
 * bot. Remove deletes the link of that install only.
 */

/** Where the person's number is in its life. */
export type PhoneStage =
  | "no plugin"
  | "no number"
  | "unconfirmed"
  | "tested"
  | "confirmed";

/**
 * Whether a plugin declares Slack for the person, and their accounts. In
 * "two installs", Acme's Slack and their own both run for them and only
 * Acme's is linked.
 */
export type SlackStage =
  | "no plugin"
  | "not linked"
  | "linked"
  | "plugin removed"
  | "two installs";

/** A fake number: +1 555 0100 xx. */
export const NUMBER = "+15550100042";
const at = "2026-11-30T10:00:00.000Z";

const provider = {
  pluginId: "plg_00000000-0000-4000-8000-000000000003",
  name: "Phone Calls",
  scope: "workspace",
  workspaceName: "Acme",
} as const;

const phoneAt = (stage: PhoneStage): PhoneStateData => ({
  available: stage !== "no plugin",
  providers: stage === "no plugin" ? [] : [provider],
  ...(stage === "no plugin" || stage === "no number" ? {} : { number: NUMBER }),
  ...(stage === "tested" || stage === "confirmed" ? { testedAt: at } : {}),
  ...(stage === "confirmed" ? { confirmedAt: at } : {}),
});

const row = (
  topic: NotificationSubscriptionData["topic"],
  channel: NotificationSubscriptionData["channel"],
  title: string,
  enabled: boolean,
  available: boolean,
): NotificationSubscriptionData => ({
  topic,
  channel,
  title,
  description: `Settings row for ${title.toLowerCase()}.`,
  enabled,
  available,
});

/** What Core says, once, for a workspace's Slack that brings messages in. */
export { CHANNEL_THREAD_NOTICE };

const acmeSlack = {
  pluginId: "plg_00000000-0000-4000-8000-000000000004",
  name: "Slack",
  scope: "workspace",
  workspaceName: "Acme",
  conversationNotice: CHANNEL_THREAD_NOTICE,
} as const;

const ownSlack = {
  pluginId: "plg_00000000-0000-4000-8000-000000000005",
  name: "Slack",
  scope: "personal",
} as const;

/** The person's Slack: which installs run for them, and what they linked. */
interface Slack {
  readonly providers: ReadonlyArray<typeof acmeSlack | typeof ownSlack>;
  /** Install id → the label of the account linked through it. */
  readonly links: ReadonlyMap<string, string>;
}

const slackAt = (stage: SlackStage): Slack => ({
  providers:
    stage === "no plugin" || stage === "plugin removed"
      ? []
      : stage === "two installs"
        ? [acmeSlack, ownSlack]
        : [acmeSlack],
  links: new Map(
    stage === "linked" || stage === "plugin removed" || stage === "two installs"
      ? [[acmeSlack.pluginId, "@ada in Acme"]]
      : [],
  ),
});

const labelOf = (pluginId: string) =>
  pluginId === ownSlack.pluginId ? "@ada in Ada's Slack" : "@ada in Acme";

const slackAccounts = (slack: Slack) =>
  [...slack.links].map(([pluginId, label]) => {
    const by = slack.providers.find((p) => p.pluginId === pluginId);
    return {
      pluginId,
      ...(by === undefined ? {} : { name: by.name }),
      label,
      linkedAt: at,
      active: by !== undefined,
    };
  });

const slackActive = (slack: Slack) =>
  slackAccounts(slack).some(({ active }) => active);

const channelsAt = (
  phone: PhoneStage,
  slack: Slack,
): ReadonlyArray<DeclaredChannelData> => [
  ...(phone === "no plugin"
    ? []
    : [
        {
          kind: "phone",
          title: "Phone",
          address: "phone",
          providers: [provider],
        } as const,
      ]),
  // A kind no install declares any more: listed while a link is left.
  ...(slack.providers.length === 0 && slack.links.size > 0
    ? [
        {
          kind: "slack",
          title: "slack",
          address: "account",
          providers: [],
          accounts: slackAccounts(slack),
        } as const,
      ]
    : []),
  ...(slack.providers.length === 0
    ? []
    : [
        {
          kind: "slack",
          title: "Slack",
          address: "account",
          providers: slack.providers,
          accounts: slackAccounts(slack),
        } as const,
      ]),
];

const preferences = (phone: PhoneStage, slack: Slack) => ({
  subscriptions: [
    row("mention", "email", "Mention emails", true, true),
    row("mention", "push", "Mention push", true, true),
    ...(slack.providers.length === 0
      ? []
      : [
          row(
            "mention",
            "slack",
            "Mentions on Slack",
            false,
            slackActive(slack),
          ),
        ]),
    row("alert", "push", "Alert push", true, true),
    ...(phone === "no plugin"
      ? []
      : [row("alert", "phone", "Urgent alert calls", true, true)]),
  ],
});

const push: PushStateData = { available: false, devices: [] };

const ok = (data: unknown) =>
  Response.json({ status: "success", data }, { status: 200 });

/** Answers the page's own calls; everything else goes out as usual. */
export const installNotificationsApi = (
  start: PhoneStage,
  slackStart: SlackStage = "no plugin",
) => {
  let phone = phoneAt(start);
  let slack = slackAt(slackStart);
  const withLinks = (links: ReadonlyMap<string, string>) => {
    slack = { ...slack, links };
  };
  // A code was handed out for this install: the next read finds its
  // account linked.
  let codeSentFor: string | undefined;
  const original = window.fetch;
  window.fetch = async (input, init) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
      window.location.origin,
    );
    const method = (init?.method ?? "GET").toUpperCase();
    const link = /^\/v1\/notifications\/channels\/slack\/links\/([^/]+)$/.exec(
      url.pathname,
    );
    if (link !== null) {
      const pluginId = decodeURIComponent(link[1] ?? "");
      if (method === "DELETE") {
        withLinks(new Map([...slack.links].filter(([id]) => id !== pluginId)));
        return ok({ channels: channelsAt(start, slack) });
      }
      codeSentFor = pluginId;
      return ok({
        code: "4821",
        instructions: "Send 4821 to @dx in Slack.",
        expiresAt: "2026-11-30T10:15:00.000Z",
      });
    }
    switch (url.pathname) {
      case "/v1/settings/personal/notifications":
        return ok(preferences(start, slack));
      case "/v1/notifications/channels":
        if (codeSentFor !== undefined) {
          withLinks(
            new Map([...slack.links, [codeSentFor, labelOf(codeSentFor)]]),
          );
          codeSentFor = undefined;
        }
        return ok({ channels: channelsAt(start, slack) });
      case "/v1/notifications/push":
        return ok(push);
      case "/v1/notifications/phone":
        if (method === "PUT") {
          const { number } = JSON.parse(String(init?.body)) as {
            number: string;
          };
          phone = {
            available: phone.available,
            providers: phone.providers,
            number,
          };
        }
        if (method === "DELETE")
          phone = { available: phone.available, providers: phone.providers };
        return ok(phone);
      case "/v1/notifications/phone/test":
        phone = { ...phone, testedAt: at };
        return ok(phone);
      case "/v1/notifications/phone/confirm":
        phone = { ...phone, confirmedAt: at };
        return ok(phone);
      default:
        return original(input, init);
    }
  };
  return () => {
    window.fetch = original;
  };
};
