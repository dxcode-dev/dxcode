import { apiKey } from "@better-auth/api-key";
import type { BetterAuthPlugin } from "@better-auth/core";
import {
  normalizeWorkspaceDisplayName,
  normalizeWorkspaceShortName,
  type Principal,
  personalApiTokenScopes,
  type SignInRejection,
  WorkspaceDisplayName,
  WorkspaceShortName,
} from "@dx/domain";
import { betterAuth, type InferAPI } from "better-auth";
import { APIError, getOAuthState } from "better-auth/api";
import { organization } from "better-auth/plugins";
import { Effect, Option, Schema } from "effect";
import { deletePersonGrants } from "../feedback-widget/store.js";
import type { Bindings } from "../http/types.js";
import { betterAuthLogger } from "../logging.js";
import { clientAddressHeaders } from "../off-cloudflare/settings.js";
import { primaryDatabase } from "../persistence/d1-session.js";
import { isD1Unavailable } from "../persistence/d1-unavailable.js";
import {
  admitNewIdentity,
  sendSignInRefusal,
  signInRejectionMessages,
  userExists,
} from "./admission.js";
import { cloudflareMagicLink } from "./cloudflare-magic-link.js";
import { emailPassword } from "./email-password.js";
import { nativeHandoff } from "./native-handoff.js";
import { fillMissingName } from "./profile-name.js";
import type { AuthenticationRequirements } from "./requirements.js";
import {
  noteSessionEnded,
  sessionCacheVersion,
  sessionCookieCacheMaxAgeSeconds,
} from "./session-revocation.js";
import {
  loadSignInConfiguration,
  type SignInConfiguration,
} from "./sign-in-configuration.js";
import { verifyTurnstile } from "./turnstile.js";
import { workspaceMembershipExists } from "./workspace-membership.js";

const turnstileVerifier =
  (
    configuration: SignInConfiguration,
    requirements: AuthenticationRequirements,
  ) =>
  async (token: string | null) => {
    const error = await Effect.runPromise(
      verifyTurnstile({
        token,
        secret: configuration.turnstile?.secretKey,
        hostname: new URL(requirements.authUrl).hostname,
      }).pipe(
        Effect.match({
          onFailure: (failure) => failure.message,
          onSuccess: () => undefined,
        }),
      ),
    );
    if (error) throw new APIError("FORBIDDEN", { message: error });
  };

const rejectionError = (rejection: SignInRejection) =>
  new APIError("FORBIDDEN", {
    code: rejection,
    message: signInRejectionMessages[rejection],
  });

/** Builds the Better Auth plugins for the configured sign-in providers. */
export const signInPlugins = (
  bindings: Bindings,
  requirements: AuthenticationRequirements,
  configuration: SignInConfiguration,
): readonly BetterAuthPlugin[] => {
  const db = bindings.DB;
  if (db === undefined) throw new Error("D1 database binding is required.");
  const verifyRequest =
    configuration.turnstile === undefined
      ? undefined
      : turnstileVerifier(configuration, requirements);
  const plugins: BetterAuthPlugin[] = [];
  if (configuration.providers.includes("magic-link")) {
    const email = configuration.email;
    if (email === undefined)
      throw new Error("Magic link requires an email sender.");
    plugins.push(
      cloudflareMagicLink({
        email: email.binding,
        from: email.from,
        verifyRequest,
        admitEmail: async (address, callbackURL) => {
          if (await userExists(db, address)) return "send";
          const rejection = await admitNewIdentity(db, configuration, {
            email: address,
            callbackURL,
            notifyJoined: false,
          });
          if (rejection === undefined) return "send";
          // One email either way, so the answer and its timing match.
          await sendSignInRefusal(configuration.email, address, rejection);
          return "withheld";
        },
      }),
    );
  }
  if (configuration.providers.includes("email-password"))
    plugins.push(
      emailPassword({
        ...(configuration.emailVerification && configuration.email
          ? {
              verification: {
                email: configuration.email.binding,
                from: configuration.email.from,
                signInUrl: `${requirements.authUrl}/signin`,
              },
            }
          : {}),
        ...(verifyRequest === undefined ? {} : { verifyRequest }),
        admitSignUp: async (address, callbackURL) => {
          if (await userExists(db, address)) return;
          const rejection = await admitNewIdentity(db, configuration, {
            email: address,
            callbackURL,
            notifyJoined: !configuration.emailVerification,
          });
          if (rejection === undefined) return;
          // With verification on, Better Auth answers an existing address
          // with a generic success, so a refused one must get the same:
          // email it why, and let `validateUserInfo` refuse the create,
          // which Better Auth hides behind that generic response. Without
          // Turnstile (an invite-only self-host may skip it) no refusal is
          // emailed, so sign-up never mails any address a script names.
          if (configuration.emailVerification) {
            if (verifyRequest !== undefined)
              await sendSignInRefusal(configuration.email, address, rejection);
            return;
          }
          throw rejectionError(rejection);
        },
      }),
    );
  return plugins;
};

const requestCallbackURL = async (
  method: string,
  context: { readonly body?: unknown; readonly query?: unknown } | undefined,
) => {
  if (method === "oauth") return (await getOAuthState())?.callbackURL;
  const fromRecord = (value: unknown) =>
    typeof value === "object" && value !== null && "callbackURL" in value
      ? value.callbackURL
      : undefined;
  return fromRecord(context?.body) ?? fromRecord(context?.query);
};

const localCookiePrefix = (requirements: AuthenticationRequirements) => {
  if (requirements.environment !== "local") return undefined;
  const authUrl = new URL(requirements.authUrl);
  if (
    (authUrl.hostname !== "localhost" && authUrl.hostname !== "127.0.0.1") ||
    authUrl.port.length === 0
  ) {
    return undefined;
  }
  return `dx-local-${authUrl.port}`;
};

const workspaceOrganization = (bindings: Bindings) => {
  const db = bindings.DB;
  if (db === undefined) throw new Error("D1 database binding is required.");
  const assertNoMembership = async (userId: string) => {
    if (await workspaceMembershipExists(db, userId)) {
      throw new APIError("CONFLICT", {
        message: "This user already belongs to a workspace.",
      });
    }
  };
  const normalizedProfile = (input: {
    readonly name?: string;
    readonly slug?: string;
    readonly [key: string]: unknown;
  }) => {
    const displayName =
      input.name === undefined
        ? undefined
        : Schema.decodeOption(WorkspaceDisplayName)(
            normalizeWorkspaceDisplayName(input.name),
          );
    const shortName =
      input.slug === undefined
        ? undefined
        : Schema.decodeOption(WorkspaceShortName)(
            normalizeWorkspaceShortName(input.slug),
          );
    if (
      (displayName !== undefined && Option.isNone(displayName)) ||
      (shortName !== undefined && Option.isNone(shortName))
    ) {
      throw new APIError("BAD_REQUEST", {
        message: "Workspace profile validation failed.",
      });
    }
    return {
      ...input,
      ...(displayName === undefined || Option.isNone(displayName)
        ? {}
        : { name: displayName.value }),
      ...(shortName === undefined || Option.isNone(shortName)
        ? {}
        : { slug: shortName.value }),
    };
  };

  return organization({
    organizationLimit: 1,
    invitationLimit: 0,
    disableOrganizationDeletion: true,
    allowUserToCreateOrganization: async (user) =>
      !(await workspaceMembershipExists(db, user.id)),
    organizationHooks: {
      beforeCreateOrganization: async ({ organization }) => ({
        data: normalizedProfile(organization),
      }),
      beforeUpdateOrganization: async ({ organization }) => ({
        data: normalizedProfile(organization),
      }),
      beforeAddMember: async ({ member }) => {
        await assertNoMembership(member.userId);
      },
      // Workspaces grow only through dx invite links (settings/members).
      beforeCreateInvitation: async () => {
        throw new APIError("FORBIDDEN", {
          message: "Use a workspace invite link.",
        });
      },
      beforeAcceptInvitation: async () => {
        throw new APIError("FORBIDDEN", {
          message: "Use a workspace invite link.",
        });
      },
    },
  });
};

const dxApiKey = () =>
  apiKey([
    {
      configId: "user-keys",
      defaultPrefix: "dxu_",
      references: "user",
      requireName: true,
      maximumNameLength: 64,
      startingCharactersConfig: {
        shouldStore: true,
        charactersLength: 12,
      },
      permissions: {
        defaultPermissions: { dx: [...personalApiTokenScopes] },
      },
      rateLimit: { enabled: false },
    },
    {
      configId: "org-keys",
      defaultPrefix: "dxo_",
      references: "organization",
      permissions: { defaultPermissions: {} },
      rateLimit: { enabled: false },
    },
    {
      configId: "daemon-keys",
      defaultPrefix: "dxd_",
      references: "user",
      requireName: true,
      maximumNameLength: 64,
      startingCharactersConfig: {
        shouldStore: true,
        charactersLength: 12,
      },
      enableMetadata: true,
      permissions: { defaultPermissions: {} },
      rateLimit: { enabled: false },
    },
  ]);

type ApiKeyApi = InferAPI<ReturnType<typeof dxApiKey>["endpoints"]>;

function assertAuthApiKey<Auth extends { readonly api: object }>(
  auth: Auth,
): asserts auth is Auth & { readonly api: Auth["api"] & ApiKeyApi } {
  const { api } = auth;
  if (
    !("createApiKey" in api) ||
    typeof api.createApiKey !== "function" ||
    !("verifyApiKey" in api) ||
    typeof api.verifyApiKey !== "function" ||
    !("getApiKey" in api) ||
    typeof api.getApiKey !== "function" ||
    !("deleteApiKey" in api) ||
    typeof api.deleteApiKey !== "function" ||
    !("listApiKeys" in api) ||
    typeof api.listApiKeys !== "function"
  ) {
    throw new Error("Better Auth API key endpoints are unavailable.");
  }
}

/**
 * The issuer better-auth 1.7.0 through 1.7.2 recorded for an account: the
 * provider's own issuer when it has one (Cloudflare Access passes its team
 * URL), otherwise a local issuer named after the provider, such as
 * `local:credential`.
 */
const accountIssuer = (account: {
  readonly providerId: string;
  readonly issuer?: unknown;
}) =>
  typeof account.issuer === "string" && account.issuer !== ""
    ? account.issuer
    : `local:${encodeURIComponent(account.providerId)}`;

export const createAuth = (
  requestBindings: Bindings,
  requirements: AuthenticationRequirements,
  authenticationPlugin?: BetterAuthPlugin | readonly BetterAuthPlugin[],
) => {
  // Sessions, their revocations, and API keys are read at the primary, so a
  // revocation stops every client's next request (persistence/d1-session.ts).
  const bindings = {
    ...requestBindings,
    DB: primaryDatabase(requestBindings.DB),
  };
  const configuration = Effect.runSync(
    loadSignInConfiguration(bindings, requirements),
  );
  const db = bindings.DB;
  if (db === undefined) throw new Error("D1 database binding is required.");
  const providerPlugins =
    authenticationPlugin === undefined
      ? signInPlugins(bindings, requirements, configuration)
      : Array.isArray(authenticationPlugin)
        ? authenticationPlugin
        : [authenticationPlugin];
  const failure: { cause?: unknown } = {};
  const auth = betterAuth({
    appName: "dx",
    database: bindings.DB,
    logger: { level: "warn", log: logBetterAuth(failure) },
    secret: requirements.secret,
    baseURL: requirements.authUrl,
    basePath: "/api/auth",
    trustedOrigins: [...requirements.trustedOrigins],
    ...(configuration.google === undefined
      ? {}
      : {
          socialProviders: {
            google: {
              clientId: configuration.google.clientId,
              clientSecret: configuration.google.clientSecret,
              prompt: "select_account",
            },
          },
        }),
    user: {
      // The one admission gate for every provider: magic link, password,
      // Google, and Cloudflare Access all create users through it.
      validateUserInfo: async ({ user, source }, context) => {
        if (
          source.action === "link-account" &&
          source.method === "oauth" &&
          typeof user.id === "string"
        )
          await fillMissingName(db, user.id, user.name);
        if (source.action !== "create-user") return;
        if (typeof user.email !== "string")
          return { error: "email_unverified" };
        if (source.method === "oauth" && user.emailVerified !== true) {
          const rejection: SignInRejection = "email_unverified";
          return {
            error: rejection,
            errorDescription: signInRejectionMessages[rejection],
          };
        }
        const rejection = await admitNewIdentity(db, configuration, {
          email: user.email,
          callbackURL: await requestCallbackURL(source.method, context),
        });
        return rejection === undefined
          ? undefined
          : {
              error: rejection,
              errorDescription: signInRejectionMessages[rejection],
            };
      },
    },
    account: {
      // Migration 0002 created the account table with better-auth 1.7.0's
      // required issuer and its unique (issuer, accountId) index. Since
      // 1.7.3 better-auth keys accounts by (providerId, accountId) and no
      // longer writes issuer, so dx keeps writing it here.
      additionalFields: {
        issuer: { type: "string", required: false, input: false },
      },
    },
    databaseHooks: {
      user: {
        create: {
          // Local and test environments send no email, so a password sign-up
          // there counts as proven, as the deployment bootstrap's operator
          // address does. Otherwise a later magic link would revoke it.
          before: async (user, context) =>
            (requirements.environment === "local" ||
              requirements.environment === "test") &&
            context?.path === "/sign-up/email"
              ? { data: { ...user, emailVerified: true } }
              : undefined,
        },
      },
      account: {
        create: {
          before: async (account) => ({
            data: { ...account, issuer: accountIssuer(account) },
          }),
        },
        update: {
          // Better Auth updates a password account only to change its
          // password (change-password, set-password); other providers'
          // updates refresh OAuth tokens. A new password ends every Feedback
          // Widget grant, as it would on a lost laptop. dx enables none of
          // the paths that change passwords in bulk (reset, admin, OTP).
          after: async (account) => {
            if (account?.providerId === "credential")
              await deletePersonGrants(db, account.userId);
          },
        },
      },
      session: {
        delete: {
          after: async (session) => noteSessionEnded(session.id),
        },
      },
    },
    session: {
      cookieCache: {
        enabled: true,
        maxAge: sessionCookieCacheMaxAgeSeconds,
        strategy: "compact",
        // Asked on every cache hit. An ended session's cache stops matching,
        // so Better Auth reads D1, finds no session, and clears the cookies.
        version: (session) => sessionCacheVersion(db, session.id),
      },
    },
    rateLimit: {
      enabled: true,
      storage: "database",
      window: 60,
      max: 100,
      // Counters live in D1: limiting the session read every page load
      // starts with cost two sequential round trips (#1386). It guards no
      // credential; sign-in and the other auth endpoints stay limited.
      customRules: { "/get-session": false },
    },
    advanced: {
      cookiePrefix: localCookiePrefix(requirements),
      // Better Auth limits per address read from these headers, and with
      // none (an unknown caller off Cloudflare) one shared limit per path.
      ipAddress: { ipAddressHeaders: clientAddressHeaders(bindings) },
      useSecureCookies: new URL(requirements.authUrl).protocol === "https:",
      database: {
        generateId: () => crypto.randomUUID(),
        // Better Auth otherwise introspects every D1 table (sqlite_master,
        // then table_info and index_list batches) once per instance, and dx
        // builds one per request. dx's D1 migrations are the schema; the
        // worker test "matches Better Auth's expected schema" runs the same
        // check against them instead.
        validateSchema: false,
      },
    },
    plugins: [
      ...providerPlugins,
      workspaceOrganization(bindings),
      dxApiKey(),
      nativeHandoff(),
    ],
  });
  assertAuthApiKey(auth);
  internalFailures.set(auth, failure);
  return auth;
};

export type DxAuth = ReturnType<typeof createAuth>;

/**
 * What Better Auth caught last, per instance. Its endpoints log a store
 * failure and throw a generic `APIError` ("Failed to get session") without
 * the cause; the log is the only place the cause survives.
 */
const internalFailures = new WeakMap<object, { cause?: unknown }>();

const logBetterAuth =
  (failure: { cause?: unknown }) =>
  (
    level: "debug" | "info" | "warn" | "error",
    message: string,
    ...args: unknown[]
  ) => {
    const cause = args.find((arg) => arg instanceof Error) ?? args[0];
    if (level === "error") failure.cause = cause;
    // An outage is expected to pass; the request answers 503 and logs it.
    const logged = level === "error" && isD1Unavailable(cause) ? "warn" : level;
    betterAuthLogger[logged](`Better Auth: ${message}`, {
      event: "better_auth_log",
      ...(cause instanceof Error
        ? {
            errorName: cause.name,
            errorMessage: cause.message.slice(0, 300),
            errorStack: cause.stack?.split("\n").slice(1, 6).join("\n"),
          }
        : {}),
    });
  };

/**
 * The cause Better Auth caught and dropped when `error` is its generic
 * internal error ("Failed to get session"), else undefined.
 */
export const betterAuthFailure = (
  auth: DxAuth | undefined,
  error: unknown,
): unknown =>
  auth !== undefined &&
  error instanceof Error &&
  error.name === "APIError" &&
  (error as { status?: unknown }).status === "INTERNAL_SERVER_ERROR"
    ? internalFailures.get(auth)?.cause
    : undefined;

export const sessionPrincipal = (session: {
  readonly session: { readonly id: string };
  readonly user: { readonly id: string };
}): Principal => ({
  userId: session.user.id as Principal["userId"],
  credentialScopes: ["personal", "workspace"],
});
