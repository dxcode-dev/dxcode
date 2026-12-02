import {
  ConfirmPhoneNumberEndpoint,
  GetNotificationPreferencesEndpoint,
  GetPhoneStateEndpoint,
  GetPushStateEndpoint,
  ListNotificationChannelsEndpoint,
  type NotificationChannelsData,
  type NotificationPreferencesData,
  type PhoneStateData,
  type PushStateData,
  RegisterPushDeviceEndpoint,
  RemoveAccountLinkEndpoint,
  RemovePhoneNumberEndpoint,
  RemovePushDeviceEndpoint,
  SendTestPushEndpoint,
  SetPhoneNumberEndpoint,
  StartAccountLinkEndpoint,
  TestPhoneCallEndpoint,
  UpdateNotificationPreferenceEndpoint,
  type UpdateNotificationPreferenceRequest,
} from "@dx/api";
import type { UserId } from "@dx/domain";
import {
  mutationOptions,
  type QueryClient,
  queryOptions,
} from "@tanstack/react-query";
import { ApiError, dxClient } from "../../shared/api/client.js";
import { notificationKeys } from "./notifications-queries.js";
import {
  readBrowserPushState,
  subscribeThisBrowser,
  unsubscribeThisBrowser,
} from "./push-subscription.js";

/**
 * Notification settings and push devices, which only Settings reads: kept
 * apart from the inbox so they load with Settings, not on every page.
 */

export { PushPermissionDenied } from "./push-subscription.js";

export const notificationPreferencesQueryOptions = (userId: UserId) =>
  queryOptions({
    queryKey: notificationKeys.preferences(userId),
    queryFn: async ({ signal }) =>
      (await dxClient.call(GetNotificationPreferencesEndpoint, {}, { signal }))
        .data,
    staleTime: 30_000,
    gcTime: 5 * 60_000,
  });

/**
 * Saves one row. Callers show `variables.enabled` while it is pending, so a
 * failed save falls back to the cached choice with nothing to undo.
 */
export const updateNotificationPreferenceMutationOptions = (
  client: QueryClient,
  userId: UserId,
) =>
  mutationOptions({
    mutationKey: [...notificationKeys.preferences(userId), "update"] as const,
    mutationFn: async (input: UpdateNotificationPreferenceRequest) =>
      (
        await dxClient.call(UpdateNotificationPreferenceEndpoint, {
          body: input,
        })
      ).data,
    // A read that started before the save must not land after it.
    onMutate: () =>
      client.cancelQueries({ queryKey: notificationKeys.preferences(userId) }),
    onSuccess: (preferences: NotificationPreferencesData) => {
      client.setQueryData(notificationKeys.preferences(userId), preferences);
    },
    // Reread after every save, so neither a rollback nor a late read can
    // leave the switch showing a choice the server does not hold.
    onSettled: () =>
      client.invalidateQueries({
        queryKey: notificationKeys.preferences(userId),
      }),
  });

/**
 * The deployment's push capability and the person's registered devices.
 * Every push mutation answers with this same state, so the cache settles
 * from the response instead of a second read.
 */
export const pushStateQueryOptions = (userId: UserId) =>
  queryOptions({
    queryKey: notificationKeys.push(userId),
    queryFn: async ({ signal }) =>
      (await dxClient.call(GetPushStateEndpoint, {}, { signal })).data,
    staleTime: 30_000,
    gcTime: 5 * 60_000,
  });

/**
 * What this browser knows: whether it can push at all, its permission, and
 * the subscription it holds. It lives in a query because reading it is
 * asynchronous browser state, never a render-time read.
 */
export const browserPushStateQueryOptions = (userId: UserId) =>
  queryOptions({
    queryKey: notificationKeys.pushBrowser(userId),
    queryFn: () => readBrowserPushState(),
    staleTime: 10_000,
    gcTime: 5 * 60_000,
  });

const settlePushState = (
  client: QueryClient,
  userId: UserId,
  state: PushStateData,
) => {
  client.setQueryData(notificationKeys.push(userId), state);
  return client.invalidateQueries({
    queryKey: notificationKeys.pushBrowser(userId),
  });
};

/**
 * Turns push on for this browser: permission, service worker, subscription,
 * then registration with dx. The settings row shows what the browser and the
 * server agree on afterwards, so a half-finished enable never looks done.
 */
export const enablePushMutationOptions = (
  client: QueryClient,
  userId: UserId,
) =>
  mutationOptions({
    mutationKey: [...notificationKeys.push(userId), "enable"] as const,
    mutationFn: async (publicKey: string) =>
      (
        await dxClient.call(RegisterPushDeviceEndpoint, {
          body: await subscribeThisBrowser(publicKey),
        })
      ).data,
    onSuccess: (state: PushStateData) => settlePushState(client, userId, state),
    onError: () =>
      client.invalidateQueries({
        queryKey: notificationKeys.pushBrowser(userId),
      }),
  });

export const disablePushMutationOptions = (
  client: QueryClient,
  userId: UserId,
) =>
  mutationOptions({
    mutationKey: [...notificationKeys.push(userId), "disable"] as const,
    mutationFn: async () => {
      const subscription = await unsubscribeThisBrowser();
      if (subscription === undefined) return undefined;
      const { data: state } = await dxClient.call(RemovePushDeviceEndpoint, {
        body: { endpoint: subscription.endpoint },
      });
      await subscription.drop();
      return state;
    },
    onSuccess: (state: PushStateData | undefined) =>
      state === undefined
        ? client.invalidateQueries({ queryKey: notificationKeys.push(userId) })
        : settlePushState(client, userId, state),
    onSettled: () =>
      client.invalidateQueries({
        queryKey: notificationKeys.pushBrowser(userId),
      }),
  });

/** Drops another browser from the person's devices, by its id. */
export const removePushDeviceMutationOptions = (
  client: QueryClient,
  userId: UserId,
) =>
  mutationOptions({
    mutationKey: [...notificationKeys.push(userId), "remove"] as const,
    mutationFn: async (deviceId: string) =>
      (await dxClient.call(RemovePushDeviceEndpoint, { body: { deviceId } }))
        .data,
    onSuccess: (state: PushStateData) => {
      client.setQueryData(notificationKeys.push(userId), state);
    },
  });

/** Sends one push to the person's devices, through the delivery path. */
export const testPushMutationOptions = (userId: UserId) =>
  mutationOptions({
    mutationKey: [...notificationKeys.push(userId), "test"] as const,
    mutationFn: async () => (await dxClient.call(SendTestPushEndpoint)).data,
  });

/**
 * The person's phone number for urgent alerts and the plugins that can call
 * it. Every phone change answers with this state, so the cache settles from
 * the response. The preferences reread too: their call rows are available
 * only once a plugin can place the call.
 */
export const phoneStateQueryOptions = (userId: UserId) =>
  queryOptions({
    queryKey: notificationKeys.phone(userId),
    queryFn: async ({ signal }) =>
      (await dxClient.call(GetPhoneStateEndpoint, {}, { signal })).data,
    staleTime: 30_000,
    gcTime: 5 * 60_000,
  });

const phoneMutation = <Input>(
  client: QueryClient,
  userId: UserId,
  name: string,
  run: (input: Input) => Promise<PhoneStateData>,
) =>
  mutationOptions({
    mutationKey: [...notificationKeys.phone(userId), name] as const,
    mutationFn: run,
    onSuccess: (state: PhoneStateData) => {
      client.setQueryData(notificationKeys.phone(userId), state);
    },
  });

/** Saves a number; a new one starts unconfirmed. */
export const setPhoneMutationOptions = (client: QueryClient, userId: UserId) =>
  phoneMutation(
    client,
    userId,
    "set",
    async (number: string) =>
      (await dxClient.call(SetPhoneNumberEndpoint, { body: { number } })).data,
  );

export const removePhoneMutationOptions = (
  client: QueryClient,
  userId: UserId,
) =>
  phoneMutation(
    client,
    userId,
    "remove",
    async () => (await dxClient.call(RemovePhoneNumberEndpoint)).data,
  );

/** Places a test call to the number, once a minute. */
export const testPhoneMutationOptions = (client: QueryClient, userId: UserId) =>
  phoneMutation(
    client,
    userId,
    "test",
    async () => (await dxClient.call(TestPhoneCallEndpoint)).data,
  );

/** The person says the test call reached them. */
export const confirmPhoneMutationOptions = (
  client: QueryClient,
  userId: UserId,
) =>
  phoneMutation(
    client,
    userId,
    "confirm",
    async () => (await dxClient.call(ConfirmPhoneNumberEndpoint)).data,
  );

/**
 * The channel kinds plugins declare for the person, with the account they
 * linked for each kind on `account`. While a link waits on a code the
 * person sends elsewhere, the page rereads this until the account shows.
 */
export const notificationChannelsQueryOptions = (userId: UserId) =>
  queryOptions({
    queryKey: notificationKeys.channels(userId),
    queryFn: async ({ signal }) =>
      (await dxClient.call(ListNotificationChannelsEndpoint, {}, { signal }))
        .data,
    staleTime: 30_000,
    gcTime: 5 * 60_000,
  });

/** A person's link of a channel kind through one install. */
export interface AccountLinkTarget {
  readonly kind: string;
  readonly pluginId: string;
}

/**
 * Connect: dx asks the install how the person signs in. The answer is a
 * page to open, or a code to send the service's bot.
 */
export const startAccountLinkMutationOptions = (userId: UserId) =>
  mutationOptions({
    mutationKey: [...notificationKeys.channels(userId), "link"] as const,
    mutationFn: async (params: AccountLinkTarget) =>
      (await dxClient.call(StartAccountLinkEndpoint, { params })).data,
  });

/**
 * Removes the account linked through one install; when it was the kind's
 * last, the rows of its kind stop delivering, so the preferences reread.
 */
export const removeAccountLinkMutationOptions = (
  client: QueryClient,
  userId: UserId,
) =>
  mutationOptions({
    mutationKey: [...notificationKeys.channels(userId), "unlink"] as const,
    mutationFn: async (params: AccountLinkTarget) =>
      (await dxClient.call(RemoveAccountLinkEndpoint, { params })).data,
    onSuccess: (state: NotificationChannelsData) => {
      client.setQueryData(notificationKeys.channels(userId), state);
      void client.invalidateQueries({
        queryKey: notificationKeys.preferences(userId),
      });
    },
  });

/**
 * What a refused phone change says ("One test call a minute, and 5 a
 * day…"), else `fallback`.
 */
export const phoneRefusal = (error: unknown, fallback: string) =>
  error instanceof ApiError && error.hasValidatedPayload
    ? error.message
    : fallback;
