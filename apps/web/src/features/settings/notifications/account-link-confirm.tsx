import type {
  ConfirmAccountLinkData,
  PresentAccountLinkData,
  SignedOutAccountLinkData,
} from "@dx/api";
import {
  accountLinkDone,
  accountLinkGrant,
  accountLinkQuestion,
  accountLinkRefusalMessage,
} from "@dx/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import { useAuthenticatedIdentity } from "../../../shared/auth/auth-context.js";
import { AppFrame } from "../../../shared/layout/app-frame.js";
import { Button } from "../../../shared/ui/button.js";
import {
  accountLinkQueryOptions,
  confirmAccountLinkMutationOptions,
  signedOutAccountLinkQueryOptions,
} from "../../notifications/account-link-queries.js";
import "./account-link-confirm.css";

/**
 * Where a plugin sends the browser after the outside sign-in, such as
 * Sign in with Slack: "Link Slack account @arjun in Acme to dx account
 * cara@acme.com?" dx shows it once, only in the browser that pressed
 * Connect, signed in as the person who did, and links on Confirm, a POST.
 * Anything else is refused and says why (wiki/plugin-api-design.md,
 * "`people` and `accounts`"). The card alone: the page frames it.
 */
export function AccountLinkConfirm({
  screen,
  loadFailed = false,
  result,
  confirming = false,
  confirmFailed = false,
  onConfirm,
  onLeave,
  onSignIn,
}: {
  /**
   * dx's answer to the screen, or to a signed-out browser; undefined while
   * it loads.
   */
  readonly screen:
    | PresentAccountLinkData
    | SignedOutAccountLinkData
    | undefined;
  /** The screen could not be read at all. */
  readonly loadFailed?: boolean;
  /** dx's answer to Confirm, once pressed. */
  readonly result?: ConfirmAccountLinkData | undefined;
  readonly confirming?: boolean;
  /** Confirm could not reach dx. */
  readonly confirmFailed?: boolean;
  readonly onConfirm: () => void;
  /** Cancel, or done: back to the kind's card on Integrations & MCP. */
  readonly onLeave: () => void;
  /** Signed out, in the browser that pressed Connect: sign in, then back. */
  readonly onSignIn?: () => void;
}) {
  const answer = result ?? screen;
  return (
    <div className="auth-gate-card account-link-card">
      {loadFailed ? (
        <>
          <strong>Could not open this link</strong>
          <p className="auth-local-error" role="alert">
            dx did not answer. Nothing was linked. Press Connect in Settings →
            Integrations &amp; MCP to start again.
          </p>
          <Button variant="outline" onClick={onLeave}>
            Open Settings
          </Button>
        </>
      ) : answer === undefined ? (
        <p role="status">Checking this link…</p>
      ) : answer.state === "refused" ? (
        <>
          <strong>Nothing was linked</strong>
          <p role="alert">
            {accountLinkRefusalMessage(
              answer.reason,
              answer.account,
              answer.minutes,
            )}
          </p>
          <Button variant="outline" onClick={onLeave}>
            Open Settings
          </Button>
        </>
      ) : answer.state === "sign_in" ? (
        <>
          <strong>Sign in to confirm</strong>
          <p>
            Sign in to dx as the account that pressed Connect, then confirm
            linking the account.
          </p>
          <Button onClick={onSignIn}>Sign in</Button>
        </>
      ) : answer.state === "linked" ? (
        <>
          <strong>Account linked</strong>
          <p role="status">{accountLinkDone(answer)}</p>
          <Button onClick={onLeave}>Open Settings</Button>
        </>
      ) : (
        <>
          <strong>Link your {answer.service} account?</strong>
          <p>{accountLinkQuestion(answer)}</p>
          <p>{accountLinkGrant(answer)}</p>
          <p className="account-link-detail">
            Through {answer.install}. Only confirm if you just pressed Connect
            in dx and signed in to {answer.service} yourself.
          </p>
          {confirmFailed ? (
            <p className="auth-local-error" role="alert">
              dx did not answer. Nothing was linked.
            </p>
          ) : null}
          <div className="account-link-actions">
            <Button variant="outline" disabled={confirming} onClick={onLeave}>
              Cancel
            </Button>
            <Button disabled={confirming} onClick={onConfirm}>
              {confirming ? "Linking…" : "Confirm"}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

/** The route /link-account/$token, for the signed-in person. */
export function AccountLinkPage() {
  const { token } = useParams({ strict: false }) as { token: string };
  const { identity } = useAuthenticatedIdentity();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const screen = useQuery(accountLinkQueryOptions(identity.id, token));
  const confirm = useMutation(
    confirmAccountLinkMutationOptions(queryClient, identity.id, token),
  );
  return (
    <AppFrame>
      <main className="auth-gate-surface">
        <AccountLinkConfirm
          screen={screen.data}
          loadFailed={screen.isError}
          result={confirm.data}
          confirming={confirm.isPending}
          confirmFailed={confirm.isError}
          onConfirm={() => confirm.mutate()}
          // Back to the kind's card on Integrations & MCP, where the
          // account shows once linked.
          onLeave={() =>
            void navigate({
              to: "/settings/$section",
              params: { section: "integrations" },
              search:
                confirm.data?.state === "linked"
                  ? { linked: confirm.data.kind }
                  : screen.data?.state === "confirm"
                    ? { connect: screen.data.kind }
                    : {},
            })
          }
        />
      </main>
    </AppFrame>
  );
}

/**
 * The route /link-account/$token for a browser signed out of dx: refused
 * without the cookie Connect set, else asked to sign in and come back.
 */
export function AccountLinkSignedOutPage() {
  const { token } = useParams({ strict: false }) as { token: string };
  const navigate = useNavigate();
  const check = useQuery(signedOutAccountLinkQueryOptions(token));
  const signIn = () =>
    void navigate({
      to: "/signin",
      search: { next: `/link-account/${token}` },
    });
  return (
    <AppFrame>
      <main className="auth-gate-surface">
        <AccountLinkConfirm
          screen={check.data}
          loadFailed={check.isError}
          onConfirm={signIn}
          onLeave={signIn}
          onSignIn={signIn}
        />
      </main>
    </AppFrame>
  );
}
