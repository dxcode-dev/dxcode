import type {
  NotificationSubscriptionData,
  PhoneStateData,
  PushStateData,
} from "@dx/api";

/**
 * Settings → Notifications' routes from memory, for its Storybook stories:
 * the preference rows, push with no devices, and a phone number in one of
 * its states. The phone routes move it on as the server does: a test call
 * marks it tested, Confirm confirms it, a new number starts over.
 */

/** Where the person's number is in its life. */
export type PhoneStage =
  | "no plugin"
  | "no number"
  | "unconfirmed"
  | "tested"
  | "confirmed";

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

const preferences = (phone: boolean) => ({
  subscriptions: [
    row("mention", "email", "Mention emails", true, true),
    row("mention", "push", "Mention push", true, true),
    row("alert", "push", "Alert push", true, true),
    row("alert", "phone", "Urgent alert calls", true, phone),
  ],
});

const push: PushStateData = { available: false, devices: [] };

const ok = (data: unknown) =>
  Response.json({ status: "success", data }, { status: 200 });

/** Answers the page's own calls; everything else goes out as usual. */
export const installNotificationsApi = (start: PhoneStage) => {
  let phone = phoneAt(start);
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
    switch (url.pathname) {
      case "/v1/settings/personal/notifications":
        return ok(preferences(phone.available));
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
