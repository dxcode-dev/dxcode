import type {
  ThreadContributeDuration,
  ThreadDetailData,
  ThreadSharingData,
  UpdateThreadSharingRequest,
} from "@dx/api";
import {
  THREAD_CONTRIBUTE_DURATION_MS,
  ThreadSharingDataSchema,
} from "@dx/api";
import { type ThreadId, UserId } from "@dx/domain";
import { DateTime, Schema } from "effect";

/** A Thread's sharing for Storybook, and Core's answer to the sharing PUT. */
export const USER = Schema.decodeUnknownSync(UserId)("usr-ada");
export const identity = {
  id: USER,
  email: "ada@example.test",
  name: "Ada Lovelace",
} as never;
export const THREAD = "thr_00000000-0000-4000-8000-00000000c0de" as ThreadId;

/** How the Thread is shared when the story opens. */
export type Shared = "private" | "view" | ThreadContributeDuration;

/** `sharing` as Core reports it: a permanent share has no end. */
export const sharingFor = (shared: Shared): ThreadSharingData | undefined => {
  if (shared === "private") return undefined;
  if (shared === "view") return { workspaceAccess: "view" };
  if (shared === "permanent") return { workspaceAccess: "contribute" };
  return {
    workspaceAccess: "contribute",
    contributeUntil: DateTime.makeUnsafe(
      Date.now() + THREAD_CONTRIBUTE_DURATION_MS[shared] - 60_000,
    ),
  };
};

export const threadFor = (
  shared: Shared,
  access: "owner" | "contribute" | "view" = "owner",
) =>
  ({
    id: THREAD,
    access,
    visibility: shared === "private" ? "private" : "workspace",
    skipMultiplayerConfirmation: true,
    ...(shared === "private" ? {} : { sharing: sharingFor(shared) }),
    participants: [
      { userId: "usr-ada", name: "Ada Lovelace", owner: true },
      { userId: "usr-ben", name: "Ben Okafor" },
      { userId: "usr-cy", name: "Cy Tanaka" },
    ],
  }) as unknown as ThreadDetailData;

/** Every `PUT /v1/threads/:id/sharing` body the story sent. */
export const sent: UpdateThreadSharingRequest[] = [];

/** Answers the sharing PUT as Core does; other requests pass through. */
export const installSharingApi = () => {
  sent.length = 0;
  const original = window.fetch;
  window.fetch = async (input, init) => {
    const url = new URL(String(input), window.location.href);
    if (init?.method === "PUT" && url.pathname.endsWith("/sharing")) {
      const body = JSON.parse(String(init.body)) as UpdateThreadSharingRequest;
      sent.push(body);
      const sharing =
        body.workspaceAccess === "none"
          ? undefined
          : body.workspaceAccess === "view"
            ? sharingFor("view")
            : sharingFor(body.contributeFor ?? "7d");
      return Response.json({
        status: "success",
        data: {
          threadId: THREAD,
          ...(sharing === undefined
            ? {}
            : {
                sharing: Schema.encodeUnknownSync(ThreadSharingDataSchema)(
                  sharing,
                ),
              }),
          skipMultiplayerConfirmation: true,
        },
      });
    }
    return original(input, init);
  };
  return () => {
    window.fetch = original;
  };
};
