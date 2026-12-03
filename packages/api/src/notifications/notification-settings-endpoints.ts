import { WorkspaceSlug } from "@dx/domain";
import { Schema } from "effect";
import { defineEndpoint } from "../http/endpoint.js";
import {
  AccountLinkTokenParamsSchema,
  ConfirmAccountLinkResponseSchema,
  PresentAccountLinkResponseSchema,
  SignedOutAccountLinkResponseSchema,
} from "./account-links.js";
import {
  AccountLinkParamsSchema,
  NotificationChannelsResponseSchema,
  NotificationErrorResponseSchema,
  NotificationPreferencesResponseSchema,
  PhoneStateResponseSchema,
  PushStateResponseSchema,
  RegisterPushDeviceRequestSchema,
  RemovePushDeviceRequestSchema,
  SendTestPushResponseSchema,
  SetPhoneNumberRequestSchema,
  StartAccountLinkResponseSchema,
  UpdateNotificationPreferenceRequestSchema,
  UpdateWorkspaceNotificationLimitsRequestSchema,
  WorkspaceNotificationLimitsResponseSchema,
} from "./notifications.js";

/**
 * Notification settings and push devices, which only Settings calls: apart from the inbox, so they stay off the first load.
 */

/**
 * Every notification route answers its errors with this one schema: 400
 * for a request it refuses, 503 while persistence or push is unavailable.
 */
const notificationRefusals = [
  { status: 400, schema: NotificationErrorResponseSchema },
  { status: 503, schema: NotificationErrorResponseSchema },
];

/** A phone change also refuses a test call too soon after the last (429). */
const phoneRefusals = [
  ...notificationRefusals,
  { status: 429, schema: NotificationErrorResponseSchema },
];

export const GetNotificationPreferencesEndpoint = defineEndpoint({
  id: "notifications.getPreferences",
  summary: "Read notification preferences",
  method: "GET",
  path: "/v1/settings/personal/notifications",
  success: NotificationPreferencesResponseSchema,
  refusals: notificationRefusals,
});

export const UpdateNotificationPreferenceEndpoint = defineEndpoint({
  id: "notifications.updatePreference",
  summary: "Change a notification preference",
  method: "PUT",
  path: "/v1/settings/personal/notifications",
  body: UpdateNotificationPreferenceRequestSchema,
  success: NotificationPreferencesResponseSchema,
  refusals: notificationRefusals,
});

export const GetPushStateEndpoint = defineEndpoint({
  id: "notifications.getPush",
  summary: "Read push notification settings and devices",
  method: "GET",
  path: "/v1/notifications/push",
  success: PushStateResponseSchema,
  refusals: notificationRefusals,
});

export const RegisterPushDeviceEndpoint = defineEndpoint({
  id: "notifications.registerPushDevice",
  summary: "Register a device for push notifications",
  method: "POST",
  path: "/v1/notifications/push/devices",
  body: RegisterPushDeviceRequestSchema,
  success: PushStateResponseSchema,
  refusals: notificationRefusals,
});

export const RemovePushDeviceEndpoint = defineEndpoint({
  id: "notifications.removePushDevice",
  summary: "Remove a push notification device",
  method: "DELETE",
  path: "/v1/notifications/push/devices",
  body: RemovePushDeviceRequestSchema,
  success: PushStateResponseSchema,
  refusals: notificationRefusals,
});

export const SendTestPushEndpoint = defineEndpoint({
  id: "notifications.sendTestPush",
  summary: "Send a test push notification",
  method: "POST",
  path: "/v1/notifications/push/test",
  success: SendTestPushResponseSchema,
  refusals: notificationRefusals,
});

export const ListNotificationChannelsEndpoint = defineEndpoint({
  id: "notifications.listChannels",
  summary:
    "List the channel kinds plugins declare for the person, with their linked accounts",
  method: "GET",
  path: "/v1/notifications/channels",
  success: NotificationChannelsResponseSchema,
  refusals: notificationRefusals,
});

/**
 * Starts a link through one install that provides the kind for the person.
 * It also refuses past five open links (429).
 */
export const StartAccountLinkEndpoint = defineEndpoint({
  id: "notifications.startAccountLink",
  summary:
    "Start linking the person's account for a channel kind through one install",
  method: "POST",
  path: "/v1/notifications/channels/:kind/links/:pluginId",
  params: AccountLinkParamsSchema,
  success: StartAccountLinkResponseSchema,
  refusals: phoneRefusals,
});

/**
 * The confirm screen a plugin sends the browser to after the outside
 * sign-in. Shown once: it answers only the browser that pressed Connect,
 * signed in as the person who did, before the link expires.
 */
export const PresentAccountLinkEndpoint = defineEndpoint({
  id: "notifications.presentAccountLink",
  summary: "Show the person the account link they are asked to confirm",
  method: "GET",
  path: "/v1/notifications/account-links/:token",
  params: AccountLinkTokenParamsSchema,
  success: PresentAccountLinkResponseSchema,
  refusals: notificationRefusals,
});

/**
 * The confirm URL in a browser signed out of dx. Core serves it before
 * sign-in, under the cookie's path.
 */
export const CheckSignedOutAccountLinkEndpoint = defineEndpoint({
  id: "notifications.checkSignedOutAccountLink",
  summary: "Check an account link's confirm URL in a signed-out browser",
  method: "GET",
  path: "/v1/notifications/account-links/:token/signed-out",
  params: AccountLinkTokenParamsSchema,
  success: SignedOutAccountLinkResponseSchema,
  refusals: notificationRefusals,
});

/** Confirm on that screen: dx stores the link only now. */
export const ConfirmAccountLinkEndpoint = defineEndpoint({
  id: "notifications.confirmAccountLink",
  summary: "Confirm the account link the screen showed",
  method: "POST",
  path: "/v1/notifications/account-links/:token/confirm",
  params: AccountLinkTokenParamsSchema,
  success: ConfirmAccountLinkResponseSchema,
  refusals: notificationRefusals,
});

export const RemoveAccountLinkEndpoint = defineEndpoint({
  id: "notifications.removeAccountLink",
  summary:
    "Remove the account the person linked for a channel kind through one install",
  method: "DELETE",
  path: "/v1/notifications/channels/:kind/links/:pluginId",
  params: AccountLinkParamsSchema,
  success: NotificationChannelsResponseSchema,
  refusals: notificationRefusals,
});

export const GetPhoneStateEndpoint = defineEndpoint({
  id: "notifications.getPhone",
  summary: "Read the person's phone number for urgent notifications",
  method: "GET",
  path: "/v1/notifications/phone",
  success: PhoneStateResponseSchema,
  refusals: phoneRefusals,
});

export const SetPhoneNumberEndpoint = defineEndpoint({
  id: "notifications.setPhone",
  summary: "Set the person's phone number; it starts unconfirmed",
  method: "PUT",
  path: "/v1/notifications/phone",
  body: SetPhoneNumberRequestSchema,
  success: PhoneStateResponseSchema,
  refusals: phoneRefusals,
});

export const RemovePhoneNumberEndpoint = defineEndpoint({
  id: "notifications.removePhone",
  summary: "Remove the person's phone number",
  method: "DELETE",
  path: "/v1/notifications/phone",
  success: PhoneStateResponseSchema,
  refusals: phoneRefusals,
});

export const TestPhoneCallEndpoint = defineEndpoint({
  id: "notifications.testPhone",
  summary: "Place a test call to the person's phone number",
  method: "POST",
  path: "/v1/notifications/phone/test",
  success: PhoneStateResponseSchema,
  refusals: phoneRefusals,
});

export const ConfirmPhoneNumberEndpoint = defineEndpoint({
  id: "notifications.confirmPhone",
  summary: "Confirm the test call reached the person",
  method: "POST",
  path: "/v1/notifications/phone/confirm",
  success: PhoneStateResponseSchema,
  refusals: phoneRefusals,
});

// ─── A workspace's notification limits: its admins set them ───

const limitsRefusals = [
  ...notificationRefusals,
  { status: 403, schema: NotificationErrorResponseSchema },
];

export const WorkspaceNotificationLimitsParamsSchema = Schema.Struct({
  workspaceSlug: WorkspaceSlug,
});

export const GetWorkspaceNotificationLimitsEndpoint = defineEndpoint({
  id: "notifications.workspace.getLimits",
  summary: "Read a workspace's notification limits",
  method: "GET",
  path: "/v1/settings/workspaces/:workspaceSlug/notification-limits",
  params: WorkspaceNotificationLimitsParamsSchema,
  success: WorkspaceNotificationLimitsResponseSchema,
  refusals: limitsRefusals,
});

export const UpdateWorkspaceNotificationLimitsEndpoint = defineEndpoint({
  id: "notifications.workspace.updateLimits",
  summary: "Set a workspace's notification limits",
  method: "PUT",
  path: "/v1/settings/workspaces/:workspaceSlug/notification-limits",
  params: WorkspaceNotificationLimitsParamsSchema,
  body: UpdateWorkspaceNotificationLimitsRequestSchema,
  success: WorkspaceNotificationLimitsResponseSchema,
  refusals: limitsRefusals,
});
