import type { UserId } from "@dx/domain";
import { useQuery } from "@tanstack/react-query";
import { mailboxQueryOptions } from "../mailbox/mailbox-summary-queries.js";
import type { DX_DOCK_ICONS } from "./dx-sidebar-sections.js";

/**
 * dx's own apps in the new shell's dock, in the dock's chunk: each is the
 * dock link of the same sidebar section (`dx-sidebar-sections.tsx`), shown
 * when that section is, drawn with `DockItem`. Example: Mail shows where
 * today's sidebar shows its Mail link, with the Inbox's unread count.
 */
export interface DockApp {
  /** The sidebar section whose dock link it is. */
  readonly section: string;
  readonly to: "/projects" | "/artifacts" | "/mailbox";
  /** Its icon, as the sidebar's link draws it. */
  readonly icon: keyof typeof DX_DOCK_ICONS;
  /** What the number on its icon counts, such as Mail's unread mail. */
  readonly counts?: "unread mail";
}

/**
 * Its name, from its section: `dx.mail` is Mail. The sidebar link shows the
 * same name.
 */
export const dockAppLabel = (app: DockApp) =>
  `${app.section.charAt(3).toUpperCase()}${app.section.slice(4)}`;

/**
 * The number on an app's icon: for Mail, unread mail in the Inbox, as the
 * sidebar's Mail link counts it; 0 for an app that counts nothing, which
 * asks for nothing. One hook for every app, so the React Compiler keeps it.
 */
export const useDockAppCount = (app: DockApp, userId: UserId) => {
  const mail = app.counts === "unread mail";
  const mailbox = useQuery({ ...mailboxQueryOptions(userId), enabled: mail });
  return mail && mailbox.data?.enabled === true ? mailbox.data.unread.inbox : 0;
};

export const DOCK_APPS: ReadonlyArray<DockApp> = [
  {
    section: "dx.projects",
    to: "/projects",
    icon: "projects",
  },
  {
    section: "dx.artifacts",
    to: "/artifacts",
    icon: "files",
  },
  {
    section: "dx.mail",
    to: "/mailbox",
    icon: "mail",
    counts: "unread mail",
  },
];
