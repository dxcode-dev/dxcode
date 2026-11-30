import type { ThreadDetailData } from "@dx/api";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  LockKeyhole,
  UsersRound,
} from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useAuthenticatedIdentity } from "../../../shared/auth/auth-context.js";
import { absoluteThreadUrl } from "../../../shared/thread-url.js";
import { Button } from "../../../shared/ui/button.js";
import { Checkbox } from "../../../shared/ui/checkbox.js";
import { ConfirmDialog } from "../../../shared/ui/confirm-dialog.js";
import {
  DialogContent,
  DialogDescription,
  DialogRoot,
  DialogTitle,
} from "../../../shared/ui/dialog.js";
import { settingsContextQueryOptions } from "../../settings/settings-context-queries.js";
import { formatUntil } from "./sharing-format.js";
import {
  isMailReadsRefusal,
  useUpdateThreadSharing,
} from "./sharing-mutations.js";
import "./thread-sharing.css";
import {
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRoot,
  MenuTrigger,
} from "../../../shared/ui/menu.js";

type Access = "none" | "view" | "contribute";

const accessLabel: Record<Access, string> = {
  none: "No access",
  view: "View",
  contribute: "Contribute",
};

const MULTIPLAYER_CONSENT =
  "Everyone in your workspace will be able to view this thread, ask the agent to run commands and tools as you, and send messages using your credits until multiplayer ends.";

/**
 * "Enable Multiplayer for Thread?" Shown before Contribute unless the owner
 * chose "Don't ask me again".
 */
function MultiplayerConfirmation({
  open,
  pending,
  onCancel,
  onConfirm,
}: {
  readonly open: boolean;
  readonly pending: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: (skipNextTime: boolean) => void;
}) {
  const [skipNextTime, setSkipNextTime] = React.useState(false);
  const skipId = React.useId();
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
      title="Enable Multiplayer for Thread?"
      description={MULTIPLAYER_CONSENT}
      confirmLabel="Enable Multiplayer"
      pending={pending}
      onConfirm={() => onConfirm(skipNextTime)}
    >
      <label htmlFor={skipId} className="thread-share-checkbox">
        <Checkbox
          id={skipId}
          checked={skipNextTime}
          onChange={(event) => setSkipNextTime(event.currentTarget.checked)}
        />
        Don't ask me again
      </label>
    </ConfirmDialog>
  );
}

function PermissionMenu({
  value,
  disabled,
  onChange,
}: {
  readonly value: Access;
  readonly disabled: boolean;
  readonly onChange: (access: Access) => void;
}) {
  return (
    <MenuRoot>
      <MenuTrigger
        disabled={disabled}
        render={
          <Button
            size="xs"
            variant="ghost"
            className="thread-share-permission"
            aria-label={`Workspace access: ${accessLabel[value]}`}
          />
        }
      >
        {accessLabel[value]}
        <ChevronDown />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuRadioGroup
          value={value}
          onValueChange={(next) => onChange(next as Access)}
        >
          {(["none", "view", "contribute"] as const).map((access) => (
            <MenuRadioItem key={access} value={access} closeOnClick>
              <span>{accessLabel[access]}</span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </MenuRoot>
  );
}

/** Where the Thread stands now: Private, shared for viewing, or multiplayer. */
export function SharingStatus({
  thread,
  ownerName,
}: {
  readonly thread: Pick<ThreadDetailData, "sharing" | "access">;
  readonly ownerName?: string;
}) {
  const sharing = thread.sharing;
  const own = thread.access === undefined || thread.access === "owner";
  if (sharing === undefined)
    return (
      <div className="thread-share-status">
        <LockKeyhole aria-hidden="true" />
        <div>
          <strong>Private</strong>
          <span>Only you can see this thread.</span>
        </div>
      </div>
    );
  if (sharing.workspaceAccess === "view")
    return (
      <div className="thread-share-status">
        <UsersRound aria-hidden="true" />
        <div>
          <strong>Shared with workspace</strong>
          <span>
            Workspace members can view this thread
            {own
              ? ""
              : `. Ask ${ownerName ?? "the owner"} for Contribute access`}
            .
          </span>
        </div>
      </div>
    );
  return (
    <div className="thread-share-status" data-multiplayer="">
      <UsersRound aria-hidden="true" />
      <div>
        <strong>Multiplayer</strong>
        <span>
          {sharing.contributeUntil === undefined
            ? "On permanently, until it is turned off. "
            : `On until ${formatUntil(sharing.contributeUntil)}. `}
          Contributors can ask the agent to run commands and tools as{" "}
          {own ? "you" : (ownerName ?? "the owner")}, and send messages using{" "}
          {own ? "your" : "their"} credits.
        </span>
      </div>
    </div>
  );
}

export function ShareDialog({
  thread,
  ownerName,
  open,
  onOpenChange,
}: {
  readonly thread: ThreadDetailData;
  readonly ownerName?: string;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const { identity } = useAuthenticatedIdentity();
  const own = thread.access === undefined || thread.access === "owner";
  const settings = useQuery({
    ...settingsContextQueryOptions(identity.id),
    enabled: open && own,
  });
  const workspace = settings.data?.workspace;
  const mutation = useUpdateThreadSharing(identity.id, thread.id);
  const [confirming, setConfirming] = React.useState(false);
  // A share the server held back because the agent read Mail mail that
  // viewers would see (THREAD_SHARING_MAIL_READS): what to send once the
  // owner agrees, and the server's count of what they'd see.
  const [mailReads, setMailReads] = React.useState<{
    readonly access: Access;
    readonly skipMultiplayerConfirmation?: boolean;
    readonly message: string;
  }>();
  const [copied, setCopied] = React.useState(false);
  const url = absoluteThreadUrl(thread.id, window.location.href);
  const current: Access = thread.sharing?.workspaceAccess ?? "none";

  const apply = (
    workspaceAccess: Access,
    skipMultiplayerConfirmation?: boolean,
    acknowledgeMailReads?: boolean,
  ) =>
    mutation.mutate(
      {
        workspaceAccess,
        ...(skipMultiplayerConfirmation === undefined
          ? {}
          : { skipMultiplayerConfirmation }),
        ...(acknowledgeMailReads === true ? { acknowledgeMailReads } : {}),
      },
      {
        onSuccess: () => {
          setConfirming(false);
          setMailReads(undefined);
          toast.success("Sharing updated", {
            id: "thread-sharing",
            duration: 2_500,
          });
        },
        onError: (error) => {
          if (isMailReadsRefusal(error)) {
            setConfirming(false);
            mutation.reset();
            setMailReads({
              access: workspaceAccess,
              ...(skipMultiplayerConfirmation === undefined
                ? {}
                : { skipMultiplayerConfirmation }),
              message: error.message,
            });
          }
        },
      },
    );
  const choose = (next: Access) => {
    if (next === current && next !== "contribute") return;
    if (next === "contribute" && thread.skipMultiplayerConfirmation !== true) {
      setConfirming(true);
      return;
    }
    apply(next);
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_500);
    } catch {
      setCopied(false);
    }
  };

  return (
    <>
      <DialogRoot
        open={open && !confirming && mailReads === undefined}
        onOpenChange={onOpenChange}
      >
        <DialogContent className="thread-share-dialog">
          <DialogTitle>Share</DialogTitle>
          <DialogDescription className="sr-only">
            Choose who in your workspace can see or use this thread, its parent,
            and their child threads.
          </DialogDescription>
          <section className="thread-share-section">
            <h3>URL</h3>
            <div className="thread-share-url">
              <span className="thread-share-url-text" title={url}>
                {url.replace(/^https?:\/\//, "")}
              </span>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={copied ? "Copied" : "Copy thread URL"}
                title={copied ? "Copied" : "Copy thread URL"}
                onClick={() => void copy()}
              >
                {copied ? <Check /> : <Copy />}
              </Button>
              <a
                className="thread-share-open"
                href={url}
                target="_blank"
                rel="noreferrer"
                aria-label="Open thread in new tab"
                title="Open thread in new tab"
              >
                <ExternalLink />
              </a>
            </div>
          </section>
          <section className="thread-share-section">
            <h3>Permissions</h3>
            {own ? (
              workspace === undefined ? (
                settings.isPending ? (
                  <div className="thread-share-row" aria-busy="true">
                    <span className="thread-share-workspace-mark">…</span>
                    <div>
                      <strong>Workspace</strong>
                      <span>Loading…</span>
                    </div>
                  </div>
                ) : (
                  <div className="thread-share-row">
                    <span className="thread-share-workspace-mark">
                      <UsersRound />
                    </span>
                    <div>
                      <strong>No workspace</strong>
                      <span>
                        <Link
                          to="/settings"
                          onClick={() => onOpenChange(false)}
                        >
                          Create or join a workspace
                        </Link>{" "}
                        to share threads.
                      </span>
                    </div>
                  </div>
                )
              ) : (
                <div className="thread-share-row">
                  <span
                    className="thread-share-workspace-mark"
                    aria-hidden="true"
                  >
                    {workspace.displayName.slice(0, 1).toUpperCase()}
                  </span>
                  <div>
                    <strong>{workspace.displayName}</strong>
                    <span>
                      {thread.parentThreadId === undefined
                        ? "Includes its child threads"
                        : "Includes the parent and its child threads"}
                    </span>
                  </div>
                  <PermissionMenu
                    value={current}
                    disabled={mutation.isPending}
                    onChange={choose}
                  />
                </div>
              )
            ) : (
              <div className="thread-share-row">
                <span className="thread-share-workspace-mark">
                  <UsersRound />
                </span>
                <div>
                  <strong>Your workspace</strong>
                  <span>Shared by {ownerName ?? "the owner"}</span>
                </div>
                <span className="thread-share-permission-static">
                  {accessLabel[current]}
                </span>
              </div>
            )}
            {own && workspace !== undefined ? (
              <p className="thread-share-note">
                Contributors can also read this thread's Orb, including its
                files and secrets.
              </p>
            ) : null}
            {mutation.error === null ? null : (
              <p className="thread-share-error" role="alert">
                {mutation.error instanceof Error
                  ? mutation.error.message
                  : "Sharing could not be updated."}
              </p>
            )}
          </section>
          <SharingStatus thread={thread} ownerName={ownerName} />
        </DialogContent>
      </DialogRoot>
      <MultiplayerConfirmation
        key={confirming ? "open" : "closed"}
        open={open && confirming}
        pending={mutation.isPending}
        onCancel={() => setConfirming(false)}
        onConfirm={(skip) => apply("contribute", skip ? true : undefined)}
      />
      <ConfirmDialog
        open={open && mailReads !== undefined}
        onOpenChange={(next) => {
          if (!next) setMailReads(undefined);
        }}
        title="Share mail the agent read?"
        description={`${mailReads?.message ?? ""} Mail it reads after you share is limited to this Project's address and mail it waits for.`}
        confirmLabel="Share anyway"
        pending={mutation.isPending}
        {...(mailReads !== undefined && mutation.error instanceof Error
          ? { error: mutation.error.message }
          : {})}
        onConfirm={() => {
          if (mailReads !== undefined)
            apply(
              mailReads.access,
              mailReads.skipMultiplayerConfirmation,
              true,
            );
        }}
      />
    </>
  );
}
