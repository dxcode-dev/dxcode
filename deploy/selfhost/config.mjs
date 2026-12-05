export { pluginObjectsSwitch } from "./plugin-objects.mjs";

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { mailDomainProblem } from "./mail.mjs";
import { portalDomainProblem } from "./portals.mjs";

const CONFIG_KEYS = new Set([
  "version",
  "name",
  "cloudflareAccountId",
  "domain",
  "zone",
  "portalDomain",
  "mailDomain",
  "authEmailFrom",
  "adminEmail",
  "allowSignup",
  "workersAi",
  "workerTraces",
  "spaces",
  "pluginObjects",
  "githubCopilotClientId",
  "modelDeploymentProviders",
  "modelEndpointAllowlist",
  "notificationLimits",
  "pluginGuards",
  "bugReportReaders",
  "deploymentAdminEmails",
  "bugReportDestination",
  "dxdBinary",
  "integrations",
  "plugins",
  "offeredPlugins",
  "offeredEmailSending",
  "attachmentR2Credentials",
  "configuredSettings",
  "cloudflareAuth",
  "orbProviders",
  "signIn",
]);

/** Better Auth sign-in providers a deployment may offer; see apps/core/src/auth/sign-in-configuration.ts. */
export const SIGN_IN_PROVIDER_IDS = Object.freeze([
  "magic-link",
  "email-password",
  "google",
]);
/** Who may create an account; invite links admit under every policy. */
export const SIGN_IN_ADMISSIONS = Object.freeze(["open", "waitlist", "invite"]);
const SIGN_IN_KEYS = new Set([
  "providers",
  "admission",
  "allowedEmailDomains",
  "googleClientId",
  "termsUrl",
  "privacyUrl",
]);
const EMAIL_DOMAIN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * Orb (Execution) providers a deployment may install; at least one. E2B needs
 * an API key. Cloudflare Containers needs no key but runs, and is billed, in
 * the deployment's own Cloudflare account (Workers Paid plan), and deploying
 * it builds the Orb image with Docker.
 */
export const ORB_PROVIDER_IDS = Object.freeze(["e2b", "cloudflare"]);

export const DEPLOYMENT_SECRET_NAMES = Object.freeze([
  "DX_ADMIN_PASSWORD",
  "E2B_API_KEY",
  "DX_INTEGRATION_GITHUB_APP",
  "DX_INTEGRATION_BITBUCKET_OAUTH",
  "SARVAM_API_KEY",
  "EXA_API_KEY",
  "BOAT_API_KEY",
  "DX_BUG_REPORT_DESTINATION_KEY",
  "DX_BUG_REPORT_INTAKE_SECRET",
  "DX_GOOGLE_CLIENT_SECRET",
  "DX_R2_ACCESS_KEY_ID",
  "DX_R2_SECRET_ACCESS_KEY",
]);

/**
 * First-party plugins an installer may choose; hosted dx installs all. Code is
 * always installed and is not a choice.
 */
export const FIRST_PARTY_PLUGIN_IDS = Object.freeze(["search", "speech"]);

/** Each optional provider key belongs to one plugin's deployment scope. */
const PLUGIN_INTEGRATIONS = Object.freeze({ exa: "search", sarvam: "speech" });

const pluginList = (value, label) => {
  if (
    !Array.isArray(value) ||
    value.some((id) => !FIRST_PARTY_PLUGIN_IDS.includes(id)) ||
    new Set(value).size !== value.length
  )
    throw new Error(
      `${label} may contain ${FIRST_PARTY_PLUGIN_IDS.join(", ")} once each.`,
    );
  return value;
};

const optionalString = (value, label) => {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "")
    throw new Error(`${label} must be a non-empty string when configured.`);
  return value.trim();
};

/**
 * The deployment's notification limits: a JSON object of whole numbers by
 * limit, checked here so a mistake shows when it is configured, not only as
 * a Worker warning (apps/core/src/notifications/limits.ts holds the ranges).
 */
const NOTIFICATION_LIMIT_KEYS = Object.freeze([
  "urgentPerHour",
  "pluginAlertsPerHour",
  "phoneTestsPerDay",
  "phoneTestIntervalSeconds",
]);
const notificationLimits = (value) => {
  const text = optionalString(value, "notificationLimits");
  if (text === undefined) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    Object.entries(parsed).some(
      ([key, limit]) =>
        !NOTIFICATION_LIMIT_KEYS.includes(key) ||
        !Number.isInteger(limit) ||
        limit < 1,
    )
  )
    throw new Error(
      `notificationLimits must be a JSON object of whole numbers for ${NOTIFICATION_LIMIT_KEYS.join(", ")}.`,
    );
  return text;
};

/**
 * The operator's plugin guards: a JSON object of whole numbers by guard
 * (wiki/plugin-objects-design.md, "Limits: ceilings and guards"). The names
 * are packages/plugin-api/src/limits.ts's PLUGIN_GUARDS, which a test keeps
 * equal; Core checks the setting again and reports it at readiness.
 */
export const PLUGIN_GUARD_KEYS = Object.freeze([
  "timers.perInstall",
  "timers.perObject",
  "timers.failedKept",
  "timers.maxAheadDays",
  "objects.instancesPerInstall",
  "timers.giveUpMinutes",
  "web.totalBytes",
  "web.fileBytes",
  "web.files",
  "web.minWidthMax",
  "web.connectHosts",
  "web.readySeconds",
  "web.draftBytes",
  "web.callsPerMinute",
  "web.watchesPerScreen",
  "files.fileBytes",
  "files.installBytes",
  "files.perInstall",
  "views.perPlugin",
]);
const pluginGuards = (value) => {
  const text = optionalString(value, "pluginGuards");
  if (text === undefined) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    Object.entries(parsed).some(
      ([key, limit]) =>
        !PLUGIN_GUARD_KEYS.includes(key) ||
        !Number.isSafeInteger(limit) ||
        limit < 1,
    )
  )
    throw new Error(
      `pluginGuards must be a JSON object of whole numbers for ${PLUGIN_GUARD_KEYS.join(", ")}.`,
    );
  return text;
};

const httpsUrl = (value, label) => {
  const url = optionalString(value, label);
  if (url === undefined) return undefined;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${label} must be an https URL.`);
  }
  if (parsed.protocol !== "https:")
    throw new Error(`${label} must be an https URL.`);
  return parsed.toString();
};

/**
 * Configs written before `signIn` existed chose one mode: a sender meant
 * magic link behind a waitlist; otherwise email/password, open only with
 * `allowSignup`.
 */
const legacySignIn = (authEmailFrom, allowSignup) =>
  authEmailFrom === undefined
    ? {
        providers: ["email-password"],
        admission: allowSignup ? "open" : "invite",
      }
    : { providers: ["magic-link"], admission: "waitlist" };

export const validateSignIn = (input, { authEmailFrom, allowSignup }) => {
  if (input === undefined) {
    // A sender always meant the waitlist; allowSignup only opened password sign-up.
    if (allowSignup && authEmailFrom === undefined)
      throw new Error(
        "allowSignup now verifies each new email, so it needs authEmailFrom. Configure authEmailFrom, or remove allowSignup to keep sign-up invite-only.",
      );
    const legacy = legacySignIn(authEmailFrom, allowSignup);
    return { ...legacy, allowedEmailDomains: [] };
  }
  if (input === null || typeof input !== "object" || Array.isArray(input))
    throw new Error("signIn must be an object.");
  const unknown = Object.keys(input).filter((key) => !SIGN_IN_KEYS.has(key));
  if (unknown.length > 0)
    throw new Error(`signIn contains unsupported keys: ${unknown.join(", ")}.`);
  const providers = input.providers;
  if (
    !Array.isArray(providers) ||
    providers.length === 0 ||
    providers.some((id) => !SIGN_IN_PROVIDER_IDS.includes(id)) ||
    new Set(providers).size !== providers.length
  )
    throw new Error(
      `signIn.providers must list ${SIGN_IN_PROVIDER_IDS.join(", ")} (at least one, once each).`,
    );
  const admission = input.admission ?? "invite";
  if (!SIGN_IN_ADMISSIONS.includes(admission))
    throw new Error(
      `signIn.admission must be ${SIGN_IN_ADMISSIONS.join(", ")}.`,
    );
  const domains = input.allowedEmailDomains ?? [];
  if (
    !Array.isArray(domains) ||
    domains.some(
      (domain) => typeof domain !== "string" || !EMAIL_DOMAIN.test(domain),
    ) ||
    new Set(domains).size !== domains.length
  )
    throw new Error(
      "signIn.allowedEmailDomains must list lowercase domains such as example.com, once each.",
    );
  if (providers.includes("magic-link") && authEmailFrom === undefined)
    throw new Error("Magic-link sign-in needs authEmailFrom to send links.");
  if (
    providers.includes("email-password") &&
    admission !== "invite" &&
    authEmailFrom === undefined
  )
    throw new Error(
      "Public password sign-up verifies each email, so it needs authEmailFrom. Set authEmailFrom or use admission invite.",
    );
  const googleClientId = optionalString(
    input.googleClientId,
    "signIn.googleClientId",
  );
  if (providers.includes("google") !== (googleClientId !== undefined))
    throw new Error(
      "signIn.googleClientId is required with, and only with, the google provider.",
    );
  const termsUrl = httpsUrl(input.termsUrl, "signIn.termsUrl");
  const privacyUrl = httpsUrl(input.privacyUrl, "signIn.privacyUrl");
  return {
    providers: [...providers],
    admission,
    allowedEmailDomains: [...domains],
    ...(googleClientId === undefined ? {} : { googleClientId }),
    ...(termsUrl === undefined ? {} : { termsUrl }),
    ...(privacyUrl === undefined ? {} : { privacyUrl }),
  };
};

export const validateSelfhostConfig = (input) => {
  if (input === null || typeof input !== "object" || Array.isArray(input))
    throw new Error("deploy.selfhost.json must contain one JSON object.");
  const unknown = Object.keys(input).filter((key) => !CONFIG_KEYS.has(key));
  if (unknown.length > 0)
    throw new Error(
      `deploy.selfhost.json contains unsupported or secret keys: ${unknown.join(", ")}.`,
    );
  if (input.version !== undefined && input.version !== 1)
    throw new Error("deploy.selfhost.json version must be 1.");
  const name = optionalString(input.name, "name");
  if (!name || !/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])$/.test(name))
    throw new Error(
      "name must be 2-40 lowercase letters, numbers, or hyphens.",
    );
  const adminEmail = optionalString(input.adminEmail, "adminEmail");
  if (!adminEmail || !/^[^\s@]+@[^\s@]+$/.test(adminEmail))
    throw new Error("adminEmail must be a valid email address.");
  const cloudflareAccountId = optionalString(
    input.cloudflareAccountId,
    "cloudflareAccountId",
  );
  if (
    cloudflareAccountId !== undefined &&
    !/^[a-f0-9]{32}$/.test(cloudflareAccountId)
  )
    throw new Error("cloudflareAccountId must be a 32-character account ID.");
  const domain = optionalString(input.domain, "domain");
  const zone = optionalString(input.zone, "zone");
  if ((domain === undefined) !== (zone === undefined))
    throw new Error("domain and zone must be configured together.");
  if (domain !== undefined) {
    let hostname;
    try {
      hostname = new URL(`https://${domain}`).hostname;
    } catch {
      throw new Error("domain must be a bare hostname.");
    }
    if (
      hostname !== domain ||
      (domain !== zone && !domain.endsWith(`.${zone}`))
    )
      throw new Error("domain must be a bare hostname inside zone.");
  }
  // Portals: the apex of an active zone of its own in the same account, on a
  // registrable domain separate from the app's (deploy/selfhost/portals.mjs).
  const portalDomain = optionalString(
    input.portalDomain,
    "portalDomain",
  )?.toLowerCase();
  const portalProblem =
    portalDomain === undefined
      ? undefined
      : portalDomainProblem(portalDomain, domain?.toLowerCase());
  if (portalProblem !== undefined)
    throw new Error(`portalDomain ${portalProblem}.`);
  // The dx Mail: a zone's own domain in the same account, whose mail dx
  // takes over (deploy/selfhost/mail.mjs lists the trade-offs).
  const mailDomain = optionalString(
    input.mailDomain,
    "mailDomain",
  )?.toLowerCase();
  const mailProblem =
    mailDomain === undefined ? undefined : mailDomainProblem(mailDomain);
  if (mailProblem !== undefined) throw new Error(`mailDomain ${mailProblem}.`);
  const authEmailFrom = optionalString(input.authEmailFrom, "authEmailFrom");
  const authEmailDomain = authEmailFrom?.split("@")[1]?.toLowerCase();
  if (
    authEmailFrom !== undefined &&
    (!/^[^\s@]+@[^\s@]+$/.test(authEmailFrom) ||
      zone === undefined ||
      (authEmailDomain !== zone.toLowerCase() &&
        !authEmailDomain?.endsWith(`.${zone.toLowerCase()}`)))
  )
    throw new Error(
      "authEmailFrom must be an email address inside the deployment zone.",
    );
  for (const key of [
    "allowSignup",
    "workersAi",
    "workerTraces",
    "spaces",
    "pluginObjects",
    "offeredEmailSending",
    "attachmentR2Credentials",
  ])
    if (input[key] !== undefined && typeof input[key] !== "boolean")
      throw new Error(`${key} must be true or false.`);
  // `boat`: Boat Orbs on the deployment's own Boat account (BOAT_API_KEY).
  // `huddle`: Huddle's RealtimeKit token (billed per participant minute).
  // `bugReportForwarding`: share each bug report with `bugReportDestination`
  // (DX_BUG_REPORT_DESTINATION_KEY). `bugReportIntake`: take reports other
  // deployments forward (DX_BUG_REPORT_INTAKE_SECRET).
  const integrations = input.integrations ?? [];
  if (
    !Array.isArray(integrations) ||
    integrations.some(
      (value) =>
        !new Set([
          "github",
          "bitbucket",
          "sarvam",
          "exa",
          "boat",
          "huddle",
          "bugReportForwarding",
          "bugReportIntake",
        ]).has(value),
    ) ||
    new Set(integrations).size !== integrations.length
  )
    throw new Error(
      "integrations may contain github, bitbucket, sarvam, exa, boat, huddle, bugReportForwarding, and bugReportIntake once each.",
    );
  // The central dx deployment this one shares bug reports with: an `https`
  // origin, required while `bugReportForwarding` is on and dropped when off.
  const bugReportDestination = input.bugReportDestination;
  const forwarding = integrations.includes("bugReportForwarding");
  if (
    forwarding &&
    (typeof bugReportDestination !== "string" ||
      !URL.canParse(bugReportDestination) ||
      new URL(bugReportDestination).protocol !== "https:" ||
      new URL(bugReportDestination).origin !== bugReportDestination)
  )
    throw new Error(
      "With bugReportForwarding, bugReportDestination must be an https origin, such as https://dx.example.com.",
    );
  // Settings `pnpm dx:configure` has asked this deployment about
  // (deploy/selfhost/settings.mjs); absent before it existed.
  const configuredSettings = input.configuredSettings;
  if (
    configuredSettings !== undefined &&
    (!Array.isArray(configuredSettings) ||
      configuredSettings.some(
        (value) => typeof value !== "string" || !/^[a-zA-Z0-9]+$/.test(value),
      ))
  )
    throw new Error("configuredSettings must be a list of setting IDs.");
  // Who reads every in-app bug report: verified emails, none by default.
  const bugReportReaders = input.bugReportReaders ?? [];
  if (
    !Array.isArray(bugReportReaders) ||
    bugReportReaders.some(
      (value) =>
        typeof value !== "string" || !/^[^\s@,]+@[^\s@,]+$/.test(value),
    )
  )
    throw new Error("bugReportReaders must be a list of email addresses.");
  // Deployment administrators: verified emails, none by default.
  const deploymentAdminEmails = input.deploymentAdminEmails ?? [];
  if (
    !Array.isArray(deploymentAdminEmails) ||
    deploymentAdminEmails.some(
      (value) =>
        typeof value !== "string" || !/^[^\s@,]+@[^\s@,]+$/.test(value),
    )
  )
    throw new Error("deploymentAdminEmails must be a list of email addresses.");
  // Configs written before Containers existed installed E2B. An empty list
  // offers no provider on the deployment's account: people and workspaces
  // connect their own.
  const orbProviders = input.orbProviders ?? ["e2b"];
  if (
    !Array.isArray(orbProviders) ||
    orbProviders.some((value) => !ORB_PROVIDER_IDS.includes(value)) ||
    new Set(orbProviders).size !== orbProviders.length
  )
    throw new Error("orbProviders may contain e2b and cloudflare, once each.");
  let plugins = [...pluginList(input.plugins ?? [], "plugins")];
  // Plugins the installer has asked about; an installed plugin was asked
  // about. Configs written before this key existed were asked about Search
  // only, and only if they record `plugins`.
  let offered = [
    ...new Set([
      ...pluginList(
        input.offeredPlugins ?? (input.plugins === undefined ? [] : ["search"]),
        "offeredPlugins",
      ),
      ...plugins,
    ]),
  ];
  // Before Speech was a plugin, the `sarvam` integration alone turned on
  // dictation. Such deployments keep it: Speech is installed and counts as
  // asked, so the installer does not ask again.
  if (!offered.includes("speech") && integrations.includes("sarvam")) {
    if (!plugins.includes("speech")) plugins = [...plugins, "speech"];
    offered = [...offered, "speech"];
  }
  // Each provider key is its plugin's deployment-scope configuration.
  for (const [integration, plugin] of Object.entries(PLUGIN_INTEGRATIONS))
    if (integrations.includes(integration) && !plugins.includes(plugin))
      throw new Error(
        `The ${integration} integration requires the ${plugin} plugin.`,
      );
  const signIn = validateSignIn(input.signIn, {
    authEmailFrom,
    allowSignup: input.allowSignup === true,
  });
  // How deploys sign in to Cloudflare: Alchemy's browser login, or an API
  // token. Configs written before 0.2.19 record nothing.
  const cloudflareAuth = input.cloudflareAuth;
  if (
    cloudflareAuth !== undefined &&
    cloudflareAuth !== "alchemy-oauth" &&
    cloudflareAuth !== "api-token"
  )
    throw new Error("cloudflareAuth must be alchemy-oauth or api-token.");
  if (
    cloudflareAuth === "alchemy-oauth" &&
    signIn.providers.includes("magic-link")
  )
    throw new Error(
      "Magic-link sign-in needs a Cloudflare API token: its Turnstile widget cannot be managed with Alchemy's browser login.",
    );
  return Object.freeze({
    version: 1,
    name,
    ...(cloudflareAccountId === undefined ? {} : { cloudflareAccountId }),
    adminEmail: adminEmail.toLowerCase(),
    ...(domain === undefined ? {} : { domain, zone }),
    ...(portalDomain === undefined ? {} : { portalDomain }),
    ...(mailDomain === undefined ? {} : { mailDomain }),
    ...(authEmailFrom === undefined
      ? {}
      : { authEmailFrom: authEmailFrom.toLowerCase() }),
    // The installer offered a sender to this deployment; it asks once.
    ...(input.offeredEmailSending === true
      ? { offeredEmailSending: true }
      : {}),
    // The deployment holds the operator's R2 API token (Alchemy OAuth, which
    // cannot mint the attachment signing token); the installer asks once.
    ...(input.attachmentR2Credentials === true
      ? { attachmentR2Credentials: true }
      : {}),
    ...(cloudflareAuth === undefined ? {} : { cloudflareAuth }),
    // Kept for deployments that read it; signIn.admission decides.
    allowSignup:
      input.signIn === undefined
        ? input.allowSignup === true
        : signIn.admission === "open",
    signIn,
    // Workers AI is billed, so it is off unless the operator turns it on.
    workersAi: input.workersAi === true,
    // Absent means the operator was never asked; the installer asks once.
    ...(input.workerTraces === undefined
      ? {}
      : { workerTraces: input.workerTraces }),
    // Spaces are on unless the operator turned them off; off keeps every
    // Space's data, so turning them on again restores each one.
    ...(input.spaces === false ? { spaces: false } : {}),
    // Plugin objects are on unless the operator turned them off; off keeps
    // every instance's data (DX_PLUGIN_OBJECTS=off on the Worker).
    ...(input.pluginObjects === false ? { pluginObjects: false } : {}),
    integrations: [...integrations].sort(),
    ...(bugReportReaders.length === 0
      ? {}
      : {
          bugReportReaders: [
            ...new Set(bugReportReaders.map((email) => email.toLowerCase())),
          ].sort(),
        }),
    ...(deploymentAdminEmails.length === 0
      ? {}
      : {
          deploymentAdminEmails: [
            ...new Set(
              deploymentAdminEmails.map((email) => email.toLowerCase()),
            ),
          ].sort(),
        }),
    ...(forwarding ? { bugReportDestination } : {}),
    orbProviders: [...orbProviders].sort(),
    ...(configuredSettings === undefined
      ? {}
      : { configuredSettings: [...new Set(configuredSettings)].sort() }),
    // Absent means the operator was never asked; the installer asks once
    // about each plugin not yet offered.
    ...(offered.length === 0
      ? {}
      : {
          plugins: [...plugins].sort(),
          offeredPlugins: [...offered].sort(),
        }),
    ...Object.fromEntries(
      [
        "githubCopilotClientId",
        "modelDeploymentProviders",
        "modelEndpointAllowlist",
        "notificationLimits",
        "pluginGuards",
        "dxdBinary",
      ].flatMap((key) => {
        const value =
          key === "notificationLimits"
            ? notificationLimits(input[key])
            : key === "pluginGuards"
              ? pluginGuards(input[key])
              : optionalString(input[key], key);
        return value === undefined ? [] : [[key, value]];
      }),
    ),
  });
};

export const loadSelfhostDeploymentConfig = (
  path = "deploy.selfhost.json",
  root = process.cwd(),
) => {
  let input;
  try {
    input = JSON.parse(readFileSync(resolve(root, path), "utf8"));
  } catch (cause) {
    if (cause instanceof SyntaxError)
      throw new Error(`${path} is not valid JSON.`);
    throw cause;
  }
  return validateSelfhostConfig(input);
};

export const secretEnvironment = (environment) =>
  Object.fromEntries(
    DEPLOYMENT_SECRET_NAMES.flatMap((name) => {
      const value = environment[name];
      return typeof value === "string" && value.length > 0
        ? [[name, value]]
        : [];
    }),
  );
