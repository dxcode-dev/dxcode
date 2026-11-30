import type { ThreadDetailData } from "@dx/api";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import { AuthContext } from "../../../../shared/auth/auth-context.js";
import { StoryQueryProvider } from "../../../../testing/story-query-provider.js";
import { settingsContextQueryOptions } from "../../../settings/settings-context-queries.js";
import { threadKeys } from "../../thread-queries.js";
import { identity, THREAD, USER } from "./sharing-fixture.js";

/**
 * Holds the Thread in the Query cache, as the Thread route does, so a
 * sharing change shows as soon as Core answers.
 */
export function LiveThread({
  initial,
  children,
}: {
  readonly initial: ThreadDetailData;
  readonly children: (thread: ThreadDetailData) => React.ReactNode;
}) {
  const client = useQueryClient();
  const key = threadKeys.detail(USER, THREAD);
  const [seeded] = React.useState(() => {
    client.setQueryData(key, initial);
    client.setQueryData(settingsContextQueryOptions(USER).queryKey, {
      workspace: { displayName: "Acme" },
    } as never);
    return true;
  });
  const thread = useQuery({
    queryKey: key,
    queryFn: () => client.getQueryData<ThreadDetailData>(key) ?? initial,
    initialData: initial,
    enabled: seeded,
  }).data;
  return <>{children(thread)}</>;
}

export function Providers({
  children,
}: {
  readonly children: React.ReactNode;
}) {
  return (
    <AuthContext.Provider value={{ identity, logout: () => undefined }}>
      <StoryQueryProvider>{children}</StoryQueryProvider>
    </AuthContext.Provider>
  );
}
