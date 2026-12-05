import {
  type DockPin,
  GetDockPinsEndpoint,
  UpdateDockPinsEndpoint,
} from "@dx/api";
import type { UserId } from "@dx/domain";
import {
  mutationOptions,
  type QueryClient,
  queryOptions,
} from "@tanstack/react-query";
import { dxClient } from "../../shared/api/client.js";

export const dockPinKeys = {
  pins: (userId: UserId) => ["dock-pins", userId] as const,
};

/**
 * The apps the person pinned to their dock, in order (`dock.pins.get`).
 * They follow the person, so another device's change shows when this one
 * comes back to the window.
 */
export const dockPinsQueryOptions = (userId: UserId) =>
  queryOptions({
    queryKey: dockPinKeys.pins(userId),
    queryFn: async ({ signal }) =>
      (await dxClient.call(GetDockPinsEndpoint, undefined, { signal })).data
        .pins,
    staleTime: 30_000,
    refetchOnWindowFocus: "always",
  });

/**
 * Saves the whole new list (`@dx/client`'s `pinApp`, `unpinApp`, or
 * `moveApp` builds it). The dock shows it at once and goes back to the
 * saved list when the save is refused, such as a thirteenth pin.
 */
export const updateDockPinsMutationOptions = (
  queryClient: QueryClient,
  userId: UserId,
) =>
  mutationOptions({
    mutationKey: [...dockPinKeys.pins(userId), "update"] as const,
    mutationFn: async (pins: ReadonlyArray<DockPin>) =>
      (await dxClient.call(UpdateDockPinsEndpoint, { body: { pins } })).data
        .pins,
    onMutate: async (pins) => {
      const key = dockPinKeys.pins(userId);
      await queryClient.cancelQueries({ queryKey: key });
      const before = queryClient.getQueryData<ReadonlyArray<DockPin>>(key);
      queryClient.setQueryData(key, pins);
      return { before };
    },
    onError: (_error, _pins, context) => {
      if (context?.before !== undefined)
        queryClient.setQueryData(dockPinKeys.pins(userId), context.before);
    },
    onSuccess: (pins) =>
      queryClient.setQueryData(dockPinKeys.pins(userId), pins),
  });
