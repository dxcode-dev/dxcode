import type { AppEntry } from "@dx/api";
import { canPin, isPinned, pinApp, unpinApp } from "@dx/client";
import type { UserId } from "@dx/domain";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuthenticatedIdentity } from "../../shared/auth/auth-context.js";
import { Button } from "../../shared/ui/button.js";
import { appsQueryOptions } from "../plugins/launcher/apps-queries.js";
import { settingsContextQueryOptions } from "../settings/settings-context-queries.js";
import {
  dockPinsQueryOptions,
  updateDockPinsMutationOptions,
} from "./dock-pins-queries.js";

/**
 * Pin to dock, on an app's page while "New shell" is on: the app joins the
 * end of the person's dock on every device. Pinned, it reads Unpin from
 * dock. A full dock (12 pins) says so instead of pinning.
 */
function DockPinButton({
  userId,
  installId,
  title,
}: {
  readonly userId: UserId;
  readonly installId: string;
  readonly title: string;
}) {
  const queryClient = useQueryClient();
  const pins = useQuery(dockPinsQueryOptions(userId));
  const apps = useQuery(appsQueryOptions()).data ?? [];
  const update = useMutation(
    updateDockPinsMutationOptions(queryClient, userId),
  );
  if (pins.data === undefined) return null;
  const pinned = isPinned(pins.data, installId);
  const full = !pinned && !canPin(pins.data, apps);
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={full || update.isPending}
      title={full ? "Your dock holds 12 apps. Unpin one first." : undefined}
      aria-label={
        pinned ? `Unpin ${title} from the dock` : `Pin ${title} to the dock`
      }
      onClick={() =>
        update.mutate(
          pinned
            ? unpinApp(pins.data, installId)
            : pinApp(pins.data, installId, apps),
        )
      }
    >
      <span>
        {pinned ? "Unpin from dock" : full ? "Dock is full" : "Pin to dock"}
      </span>
    </Button>
  );
}

/**
 * An app page's Pin to dock, only while "New shell" is on; today's app
 * page has none.
 */
export function NewShellPinAction({ app }: { readonly app: AppEntry }) {
  const { identity } = useAuthenticatedIdentity();
  const newShell =
    useQuery(settingsContextQueryOptions(identity.id)).data?.newShell === true;
  return newShell ? (
    <DockPinButton
      userId={identity.id}
      installId={app.installId}
      title={app.title}
    />
  ) : null;
}
