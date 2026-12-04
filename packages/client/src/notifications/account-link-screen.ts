import type {
  AccountLinkRefusal,
  ConfirmAccountLinkData,
  PresentAccountLinkData,
} from "@dx/api";

/**
 * What every UI's account-link confirm screen says (wiki/plugin-api-design.md,
 * "`people` and `accounts`"): the question naming both accounts, and why a
 * request links nothing. dx shows a request once, so each refusal ends with
 * pressing Connect again.
 */

type Question = Extract<PresentAccountLinkData, { state: "confirm" }>;

/** "Link Slack account @arjun in Acme to dx account cara@acme.com?" */
export const accountLinkQuestion = (screen: Question) =>
  `Link ${screen.service} account ${screen.label} to dx account ${screen.account}?`;

/**
 * What linking grants, the screen's warning: when someone signs in as
 * themselves on another person's sign-in link, this sentence is what tells
 * the person confirming what they hand over.
 */
export const accountLinkGrant = (screen: Question) =>
  screen.receives
    ? `After this, what ${screen.label} writes to dx in ${screen.service} runs as you in dx, and the notifications you turn on for ${screen.service} go to ${screen.label}.`
    : `After this, the notifications you turn on for ${screen.service} go to ${screen.label}.`;

/** "Your Slack account @arjun in Acme is linked." */
export const accountLinkDone = (
  linked: Extract<ConfirmAccountLinkData, { state: "linked" }>,
) => `Your ${linked.service} account ${linked.label} is linked.`;

const AGAIN = "Press Connect in Settings → Integrations & MCP to start again.";

/**
 * Why the request links nothing, and what to do. `account` and `minutes`
 * are what Core sent with a `wrong_account` or `expired` refusal.
 */
export const accountLinkRefusalMessage = (
  reason: AccountLinkRefusal,
  account?: string,
  minutes?: number,
): string => {
  switch (reason) {
    case "not_found":
      return `This link is not valid. ${AGAIN}`;
    case "wrong_browser":
      return `This link was opened in a different browser from the one that pressed Connect, or on another address of this dx, so nothing was linked. If you did not press Connect, someone may have sent you their sign-in link. ${AGAIN}`;
    case "wrong_account":
      return `This link belongs to the dx account ${account ?? "that pressed Connect"}, and you are signed in as someone else. Nothing was linked. Sign in as ${account ?? "that account"}, then press Connect again.`;
    case "expired":
      return `This link expired: a link must be confirmed ${minutes === undefined ? "in time" : `within ${minutes} minutes`} of pressing Connect. ${AGAIN}`;
    case "used":
      return `This link was already opened once, so it no longer works. ${AGAIN}`;
    case "not_presented":
      return `This link was not shown before it was confirmed, so nothing was linked. ${AGAIN}`;
    case "account_taken":
      return `Another person already linked that account. Nothing was linked.`;
    case "unavailable":
      return `The plugin that provides this account no longer runs for you. Nothing was linked.`;
  }
};
