import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, normalize, relative, resolve, sep } from "node:path";
import * as Output from "alchemy/Output";
import {
  pluginObjectsSwitch,
  validateSelfhostConfig,
} from "../deploy/selfhost/config.mjs";
import { portalDomainProblem } from "../deploy/selfhost/portals.mjs";
import { alchemyStage } from "./alchemy-stage.mjs";
import {
  attachmentBucketCors,
  attachmentSigningTokenProps,
  realtimeKitTokenProps,
  workerLogsTokenProps,
} from "./attachment-deployment.mjs";

export const reservedBranches = new Set([
  "dev",
  "main",
  "master",
  "prod",
  "production",
  "staging",
]);

let hostedDeploymentPolicy;

export const configureHostedDeploymentPolicy = (policy) => {
  if (
    policy === null ||
    typeof policy !== "object" ||
    !/^[a-f0-9]{32}$/.test(policy.accountId) ||
    typeof policy.zone !== "string" ||
    !/^[a-z0-9.-]+$/.test(policy.zone) ||
    typeof policy.stagingDomain !== "string" ||
    !/^[a-z0-9.-]+$/.test(policy.stagingDomain) ||
    (policy.stagingDomain !== policy.zone &&
      !policy.stagingDomain.endsWith(`.${policy.zone}`)) ||
    typeof policy.authEmailFrom !== "string" ||
    !policy.authEmailFrom.endsWith(`@${policy.zone}`) ||
    typeof policy.reviewerEmailDomain !== "string" ||
    !/^[a-z0-9.-]+$/.test(policy.reviewerEmailDomain) ||
    policy.bootstrapRepository === null ||
    typeof policy.bootstrapRepository !== "object"
  )
    throw new Error("Hosted deployment policy is invalid.");
  hostedDeploymentPolicy = Object.freeze({
    ...policy,
    bootstrapRepository: Object.freeze({ ...policy.bootstrapRepository }),
  });
  return hostedDeploymentPolicy;
};

const hostedPolicy = () => {
  if (hostedDeploymentPolicy === undefined)
    throw new Error("Hosted deployment policy is not configured.");
  return hostedDeploymentPolicy;
};
const migrationDirectory = JSON.parse(
  readFileSync(
    resolve(import.meta.dirname, "../apps/core/migration-manifest.json"),
    "utf8",
  ),
).d1Directory;
const workerBindingContract = JSON.parse(
  readFileSync(
    resolve(import.meta.dirname, "../apps/core/production-bindings.json"),
    "utf8",
  ),
).bindings;
const workerBindingNames = workerBindingContract.map(({ name }) => name).sort();
const optionalWorkerBindingNames = new Set(
  workerBindingContract
    .filter(({ optional }) => optional)
    .map(({ name }) => name),
);
const interruptedWorkerBindingOmissions = new Set([
  "BETTER_AUTH_SECRET",
  "DB",
  "DX_CONFIG_ENCRYPTION_KEYS",
  "DX_STORAGE",
  "DX_WORKLOAD_IDENTITY_SIGNING_KEYS",
]);
const preWorkloadIdentityBindingOmissions = [
  "DX_WORKLOAD_IDENTITY_AUDIENCE_POLICIES",
  "DX_WORKLOAD_IDENTITY_ISSUER",
  "DX_WORKLOAD_IDENTITY_SIGNING_KEYS",
];
const preDeploymentTargetBindingOmission = "DX_DEPLOYMENT_TARGET";
const preSourceShallowCloneBindingOmission = "DX_SOURCE_SHALLOW_CLONE";
const preRealtimeHubBindingOmission = "REALTIME_HUB";
const preThreadSearchIndexBindingOmission = "THREAD_SEARCH_INDEX";
const preOrbProviderPreparationBindingOmission = "ORB_PROVIDER_PREPARATION";
const preBitbucketTokenCoordinatorBindingOmission =
  "BITBUCKET_TOKEN_COORDINATOR";
const preGitHubTokenCoordinatorBindingOmission = "GITHUB_TOKEN_COORDINATOR";
const preSourceControlTokenCoordinatorBindingOmission =
  "SOURCE_CONTROL_TOKEN_COORDINATOR";
// Plugins' Durable Object host.
const prePluginDurableHostBindingOmission = "PLUGIN_DURABLE_HOST";
// A plugin's own objects' host (#3133): stages deployed before it lack it.
const prePluginObjectHostBindingOmission = "PLUGIN_OBJECT_HOST";
// Stages deployed before runners lack their session object.
const preRunnerSessionBindingOmission = "RUNNER_SESSION";
// Plugin code's Dynamic Worker loader. Stages deployed before it, and the
// props Alchemy records for a worker_loader binding, lack it.
const preWorkerLoaderBindingOmission = "LOADER";
const preAuthenticationEmailBindingOmissions = ["DX_AUTH_EMAIL_FROM", "EMAIL"];
const preTurnstileBindingOmissions = [
  "DX_TURNSTILE_SECRET_KEY",
  "DX_TURNSTILE_SITE_KEY",
];
// THREAD_SWEEP_CRON in apps/core/src/notifications/snooze-cron.ts. Every
// stage sweeps snoozed Threads, schedules, and GitHub subscriptions each
// minute; staging also keeps its daily retention pass.
const workerCrons = (selection) =>
  selection.environment === "staging"
    ? ["17 3 * * *", "* * * * *"]
    : ["* * * * *"];
// Schedules a stage may still carry from before: none before push
// notifications, then the five-minute snooze sweep before schedules.
const priorWorkerCrons = (selection) =>
  selection.environment === "staging"
    ? [["17 3 * * *"], ["17 3 * * *", "*/5 * * * *"]]
    : [[], ["*/5 * * * *"]];
const isPriorWorkerCrons = (crons, selection) =>
  priorWorkerCrons(selection).some(
    (prior) => JSON.stringify(crons) === JSON.stringify(prior),
  );
const destroyWorkerBindingOmissions = new Set([
  "BITBUCKET_TOKEN_COORDINATOR",
  "BYOK_CREDENTIAL_COORDINATOR",
  "DX_AUTH_EMAIL_FROM",
  "DX_DEPLOYMENT_TARGET",
  "DX_GITHUB_COPILOT_CLIENT_ID",
  "DX_MODEL_DEPLOYMENT_PROVIDERS",
  "DX_MODEL_ENDPOINT_ALLOWLIST",
  "DX_MODEL_WORKERS_AI_ENABLED",
  "DX_SIGNUP_ENABLED",
  "DX_TURNSTILE_SECRET_KEY",
  "DX_TURNSTILE_SITE_KEY",
  "DX_WORKSPACE_INACTIVITY_MS",
  "EMAIL",
  "GITHUB_TOKEN_COORDINATOR",
  "ORB_PROVIDER_PREPARATION",
  "PLUGIN_DURABLE_HOST",
  "REALTIME_HUB",
  "RUNNER_SESSION",
  "SOURCE_CONTROL_TOKEN_COORDINATOR",
  "THREAD_SEARCH_INDEX",
]);
const preBranchPreviewIdentityBindingOmissions = [
  "DX_DEPLOYMENT_TARGET",
  "DX_MODEL_DEPLOYMENT_PROVIDERS",
  "DX_MODEL_ENDPOINT_ALLOWLIST",
  "DX_MODEL_WORKERS_AI_ENABLED",
  "DX_SIGNUP_ENABLED",
];
const deploymentBuildEnvironmentNames = new Set([
  "CARGO_HOME",
  "CI",
  "HOME",
  "PATH",
  "RUSTUP_HOME",
  "RUSTUP_TOOLCHAIN",
  "TEMP",
  "TMP",
  "TMPDIR",
  "TZ",
]);
const workerDurableObjectBindings = [
  ["BITBUCKET_TOKEN_COORDINATOR", "BitbucketTokenCoordinatorObject"],
  ["BYOK_CREDENTIAL_COORDINATOR", "ByokCredentialCoordinatorObject"],
  ["FLUE_DX_AGENT_AGENT", "FlueDxAgentAgent"],
  ["GITHUB_TOKEN_COORDINATOR", "GitHubTokenCoordinatorObject"],
  ["ORB_PROVIDER_PREPARATION", "OrbProviderPreparationObject"],
  ["PLUGIN_DURABLE_HOST", "PluginDurableHostObject"],
  ["PLUGIN_OBJECT_HOST", "PluginObjectHost"],
  ["PLUGIN_TRIGGER_DELIVERY", "PluginTriggerDeliveryObject"],
  ["REALTIME_HUB", "RealtimeHub"],
  ["RUNNER_SESSION", "RunnerSessionObject"],
  ["SOURCE_CONTROL_TOKEN_COORDINATOR", "SourceControlTokenCoordinatorObject"],
  [
    "SUBSCRIPTION_CREDENTIAL_COORDINATOR",
    "SubscriptionCredentialCoordinatorObject",
  ],
  ["THREAD_EXECUTION", "ThreadExecutionObject"],
  ["THREAD_SEARCH_INDEX", "ThreadSearchIndexObject"],
];
const commonDeploymentResourceTypes = new Map([
  ["AccessTurnstile", "Cloudflare.Turnstile.Widget"],
  ["BetterAuthSecret", "Alchemy.Random"],
  ["Bootstrap", "Command.Exec"],
  ["ConfigEncryptionKey", "Alchemy.Random"],
  ["Database", "Cloudflare.D1Database"],
  ["PushVapidKey", "Alchemy.Random"],
  ["Storage", "Cloudflare.R2.Bucket"],
  ["Verify", "Command.Exec"],
  ["Worker", "Cloudflare.Worker"],
]);
/**
 * The Cloudflare Containers Orb Worker; see deploy/orb/containers.mjs.
 * Containers refuses an application name with consecutive dashes, which
 * resourceName leaves when its cut ends on a dash, so this name collapses
 * them. A name without `--` stays exactly as it was.
 */
export const orbWorkerName = (stage) =>
  legacyOrbWorkerName(stage).replace(/-{2,}/g, "-");
/**
 * The Orb Worker name a stage recorded before orbWorkerName collapsed
 * dashes. Its create never finished, but its state and its uploaded Worker
 * may hold this name until a deploy or destroy removes them.
 */
export const legacyOrbWorkerName = (stage) => resourceName("orb", stage, 54);
/** Every Orb Worker name this stage's recorded state may hold. */
const recordedOrbWorkerNames = (stage) =>
  new Set([orbWorkerName(stage), legacyOrbWorkerName(stage)]);
const ORB_PROVIDER_IDS = new Set(["e2b", "cloudflare"]);
/**
 * Default Orb size a new deployment's first project uses. Hosted stages run
 * on Cloudflare Containers whenever they install it (E2B stays available for
 * provider testing); a self-host keeps E2B first. With no deployment
 * provider it is an E2B size, which people run on their own E2B team.
 */
const defaultOrbProfileId = (orbProviders = ["e2b"], target = "selfhost") =>
  orbProviders.includes("cloudflare") &&
  !(target === "selfhost" && orbProviders.includes("e2b"))
    ? "cf.standard-2"
    : "a1.medium";
const bootstrapRunnerProfileIds = new Set(["a1.medium", "cf.standard-2"]);

/**
 * The Orb providers a deployment offers on its own account. `none` installs
 * none: people and workspaces connect their own accounts.
 */
export const parseOrbProviders = (value = "e2b") => {
  if (value.trim() === "none") return [];
  const providers = value.split(",").filter(Boolean);
  if (
    providers.length === 0 ||
    providers.some((provider) => !ORB_PROVIDER_IDS.has(provider)) ||
    new Set(providers).size !== providers.length
  )
    throw new Error(
      "Orb providers must name e2b, cloudflare, both, or none, once each.",
    );
  return [...providers].sort();
};

/** The DX_DEPLOYMENT_ORB_PROVIDERS value for parsed providers. */
export const orbProvidersValue = (orbProviders) =>
  orbProviders.length === 0 ? "none" : orbProviders.join(",");

const deploymentResourceTypes = ({
  target,
  integrations = [],
  turnstileTestKeys = false,
  workersDevSubdomain = undefined,
  orbProviders = ["e2b"],
  attachmentSigning = "token",
  portals = undefined,
  mail = undefined,
  huddle = false,
}) =>
  new Map([
    // The dx Mail: Email Routing and its catch-all, Email Sending, and the
    // DMARC record on the mail zone (deploy/selfhost/mail.mjs).
    ...(mail === undefined ? [] : [...mailResourceTypes]),
    // Portals: their own Worker on a zone route plus a proxied wildcard record.
    ...(portals === undefined
      ? []
      : [
          ["PortalWorker", "Cloudflare.Worker"],
          ["PortalDns", "Cloudflare.DNS.Record"],
        ]),
    // The R2 credentials Core signs attachment URLs with: a minted
    // bucket-scoped token, or, for Alchemy OAuth self-hosts, which cannot
    // mint one, the R2 API token the operator created.
    // A deployment that mints the signing token also mints its read-only
    // Worker logs token, which bug reports read the reported Thread's logs
    // with.
    ...(attachmentSigning === "token"
      ? [
          ["AttachmentSigningToken", "Cloudflare.ApiToken.AccountApiToken"],
          ["WorkerLogsToken", "Cloudflare.ApiToken.AccountApiToken"],
        ]
      : [["AttachmentR2Credentials", "Dx.HeldSecret"]]),
    // Huddle's RealtimeKit-only token where Huddle is on: minted, or, on a
    // browser-login self-host, the operator's own, held across deploys.
    ...(huddle
      ? attachmentSigning === "token"
        ? [["HuddleToken", "Cloudflare.ApiToken.AccountApiToken"]]
        : [["HuddleApiToken", "Dx.HeldSecret"]]
      : []),
    ...(orbProviders.includes("cloudflare")
      ? [["OrbContainers", "Dx.OrbContainers"]]
      : []),
    // Every deployment that installs E2B builds its templates at deploy time.
    ...(orbProviders.includes("e2b")
      ? [["E2BProfiles", "Dx.E2BProfiles"]]
      : []),
    // The dxd ingress Worker is served on the account's workers.dev subdomain.
    ...(workersDevSubdomain === undefined
      ? []
      : [["DaemonIngress", "Cloudflare.Worker"]]),
    ...[...commonDeploymentResourceTypes].filter(
      ([id]) =>
        (target !== "selfhost" && !turnstileTestKeys) ||
        id !== "AccessTurnstile",
    ),
    ...(target === "branch" || target === "selfhost"
      ? [["WorkloadIdentitySigningKey", "Dx.WorkloadIdentitySigningKey"]]
      : []),
    ...(target === "selfhost"
      ? [
          ["AdminPassword", "Dx.HeldSecret"],
          ...(orbProviders.includes("e2b")
            ? [["E2BApiKey", "Dx.HeldSecret"]]
            : []),
          ...(integrations.includes("github")
            ? [["GitHubAppSecret", "Dx.HeldSecret"]]
            : []),
          ...(integrations.includes("bitbucket")
            ? [["BitbucketOAuthSecret", "Dx.HeldSecret"]]
            : []),
          ...(integrations.includes("sarvam")
            ? [["SarvamApiKey", "Dx.HeldSecret"]]
            : []),
          ...(integrations.includes("exa")
            ? [["ExaApiKey", "Dx.HeldSecret"]]
            : []),
          ...(integrations.includes("boat")
            ? [["BoatApiKey", "Dx.HeldSecret"]]
            : []),
          ...(integrations.includes("bugReportForwarding")
            ? [["BugReportDestinationKey", "Dx.HeldSecret"]]
            : []),
          ...(integrations.includes("bugReportIntake")
            ? [["BugReportIntakeSecret", "Dx.HeldSecret"]]
            : []),
        ]
      : []),
  ]);
/**
 * What a deploy may delete when the operator removes Orb providers on
 * purpose (`selection.orbRemoval`, DX_DEPLOYMENT_ORB_REMOVAL=1): the
 * resources of each provider this deploy no longer installs. dxcode.dev runs
 * with none (owner, 2026-11-20): its Orbs come from Admin → Orbs.
 */
export const orbRemovalResourceTypes = ({
  target,
  integrations = [],
  orbProviders = ["e2b"],
}) =>
  new Map([
    ...(orbProviders.includes("cloudflare")
      ? []
      : [["OrbContainers", "Dx.OrbContainers"]]),
    ...(orbProviders.includes("e2b")
      ? []
      : [
          ["E2BProfiles", "Dx.E2BProfiles"],
          ...(target === "selfhost" ? [["E2BApiKey", "Dx.HeldSecret"]] : []),
        ]),
    ...(target === "selfhost" && !integrations.includes("boat")
      ? [["BoatApiKey", "Dx.HeldSecret"]]
      : []),
  ]);

/** The Worker bindings a removed Orb provider leaves, with their types. */
const orbRemovalWorkerBindings = ({
  target,
  integrations = [],
  orbProviders = ["e2b"],
}) =>
  new Map([
    ...(orbProviders.includes("cloudflare")
      ? []
      : ["ORB_CONTAINER", "THREAD_EXECUTOR"].map((name) => [
          name,
          "durable_object_namespace",
        ])),
    ...(orbProviders.includes("e2b")
      ? []
      : [
          ["E2B_API_KEY", "secret_text"],
          ["DX_E2B_TEMPLATE", "plain_text"],
          ["DX_E2B_TEMPLATE_BUILD_ID", "plain_text"],
          ["DX_E2B_TIMEOUT_MS", "plain_text"],
        ]),
    ...(target === "selfhost" && !integrations.includes("boat")
      ? [["BOAT_API_KEY", "secret_text"]]
      : []),
  ]);

const isOrbRemovalWorkerBindingDeletion = (binding, selection) => {
  const expectedType = orbRemovalWorkerBindings(selection).get(binding.sid);
  const bindings = binding.data?.bindings;
  return (
    selection.orbRemoval === true &&
    binding.action === "delete" &&
    expectedType !== undefined &&
    Array.isArray(bindings) &&
    bindings.length === 1 &&
    bindings[0]?.name === binding.sid &&
    bindings[0]?.type === expectedType
  );
};

const retiredRandomResourceIds = new Set([
  "ModelInvocationKey",
  "ModelReplayKey",
]);
const retiredWorkerBindings = new Map([
  // No deploy binds an Agent37 key: Agent37 Orbs run on the accounts an
  // admin adds in Admin → Orbs (owner, 2026-11-20).
  ["AGENT37_API_KEY", "secret_text"],
  ["ACCOUNT_SHELL", "durable_object_namespace"],
  // A branch preview's experimental Claude host, before it became the
  // executor (THREAD_EXECUTOR).
  ["CLAUDE_HOST", "durable_object_namespace"],
  // In-app bug reports are kept in dx and never filed on GitHub.
  ["DX_BUG_REPORT_LABELS", "plain_text"],
  ["DX_BUG_REPORT_REPOSITORY", "plain_text"],
  // Self-hosts that carried attachment bytes through Core; every stage now
  // signs direct R2 URLs.
  ["DX_ATTACHMENT_TRANSFER", "plain_text"],
  ["DX_MODEL_INVOCATION_HMAC_KEYS", "secret_text"],
  ["DX_MODEL_REPLAY_SEAL_KEYS", "secret_text"],
  ["DX_WEB_PROVIDER", "plain_text"],
  // A hosted deployment's own Lizard account; Lizard is BYOK
  // only now, on a person's or workspace's own key (#2218).
  ["LIZARD_API_KEY", "secret_text"],
  ["LIZARD_PROJECT_ID", "plain_text"],
  ["LIZARD_REGION", "plain_text"],
  ["MODEL_EGRESS_COORDINATOR", "durable_object_namespace"],
  // The plugin container host and per-tier plugin limits, removed
  // (tasks/plugins-next.md decision 4).
  ["PLUGIN_CONTAINER", "durable_object_namespace"],
  ["DX_PLUGIN_CONTAINER_DAILY_MS", "plain_text"],
  ["DX_PLUGIN_CONTAINER_WORKSPACE_DAILY_MS", "plain_text"],
  ["DX_PLUGIN_TIER_LIMITS", "plain_text"],
  // Plugin pane streams' relay, whose class Core deletes
  // (v13-remove-plugin-stream-relay).
  ["PLUGIN_STREAM_RELAY", "durable_object_namespace"],
]);
const cloudflareResourceIds = new Set([
  "DaemonIngress",
  "Database",
  "PortalWorker",
  "Storage",
  "Worker",
]);
const portalResourceIds = new Set(["PortalDns", "PortalWorker"]);
/** The dx Mail's resources on its mail zone, by logical ID. */
const mailResourceTypes = new Map([
  ["MailRouting", "Cloudflare.Email.Routing"],
  ["MailCatchAll", "Cloudflare.Email.CatchAll"],
  ["MailSending", "Cloudflare.Email.SendingSubdomain"],
  ["MailDmarc", "Cloudflare.DNS.Record"],
]);
/** The DMARC record the Mail publishes; alchemy.run.ts writes the same. */
export const MAIL_DMARC_RECORD =
  '"v=DMARC1; p=reject; sp=reject; adkim=r; aspf=r"';
const dictationMigrationAlias = Object.freeze({
  legacyName: "0079_dictation_jobs.sql",
  currentName: "0045_dictation_jobs.sql",
  hash: "4aa7b21c33fd4dd79de6c7ea64ab52f0331340a14ae7ad798a54c9b051f85397",
});
const branchAppearanceMigrationAliases = Object.freeze([
  {
    legacyName: "0050_personal_account_appearance.sql",
    currentName: "0053_personal_account_appearance.sql",
    hash: "cf810409d2eda248e2ad0ccfc103d3cc31d640f654b2e51ec2cbaacb79e7a08a",
  },
  {
    legacyName: "0051_terminal_theme_catalog.sql",
    currentName: "0054_terminal_theme_catalog.sql",
    hash: "8ccdb25e7b87fffa3f7c1712034347a9dfec37771c9c2e9801d360f6f753e9a4",
  },
]);

export const assertDeploymentAccount = (accountId) => {
  if (accountId !== hostedPolicy().accountId) {
    throw new Error("Cloudflare account is not approved for dx deployments.");
  }
};

export const resolveCloudflareDatabaseId = (databases, databaseName) => {
  if (!Array.isArray(databases))
    throw new Error("Cloudflare returned an invalid D1 identity response.");
  if (databases.some((database) => !database || typeof database !== "object"))
    throw new Error("Cloudflare returned an invalid D1 identity response.");
  const matches = databases.filter(({ name }) => name === databaseName);
  if (matches.length > 1)
    throw new Error("Cloudflare returned an ambiguous exact D1 identity.");
  if (matches.length === 0) return undefined;
  const databaseId = matches[0].uuid;
  if (!databaseId || typeof databaseId !== "string")
    throw new Error("Cloudflare returned an incomplete exact D1 identity.");
  return databaseId;
};

// R2 refuses to delete a bucket that still holds objects, and the plan guard
// pins the bucket's `forceDestroy: false`. A branch preview's bucket is
// disposable, so its destroy empties it once the exact destroy plan has been
// validated and before apply. Staging and self-host buckets are never emptied.
export const emptyBranchPreviewBucket = async ({
  operation,
  target,
  accountId,
  bucketName,
  request,
}) => {
  if (operation !== "destroy" || target !== "branch") return 0;
  const path = `/accounts/${accountId}/r2/buckets/${encodeURIComponent(bucketName)}/objects`;
  let deleted = 0;
  let previousFirstKey;
  for (;;) {
    const objects = await request("GET", `${path}?per_page=1000`);
    if (objects === undefined) return deleted;
    if (!Array.isArray(objects))
      throw new Error("Cloudflare returned an invalid R2 object listing.");
    const keys = objects.map((object) => object?.key);
    if (keys.some((key) => typeof key !== "string" || key === ""))
      throw new Error("Cloudflare returned an invalid R2 object key.");
    if (keys.length === 0) return deleted;
    if (keys[0] === previousFirstKey)
      throw new Error("R2 objects survived deletion; the bucket is not empty.");
    previousFirstKey = keys[0];
    await request("DELETE", path, keys);
    deleted += keys.length;
  }
};

const xmlText = (xml, tag) =>
  xml
    .match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1]
    ?.replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");

// R2 also refuses to delete a bucket with unfinished multipart uploads, which
// its REST object listing omits; Thread storage leaves them when a Worker
// stops mid-upload. A branch preview's destroy aborts them through R2's S3
// API before emptying the bucket. `s3(method, path)` returns the response.
export const abortBranchPreviewUploads = async ({
  operation,
  target,
  bucketName,
  s3,
}) => {
  if (operation !== "destroy" || target !== "branch") return 0;
  const bucket = `/${encodeURIComponent(bucketName)}`;
  let aborted = 0;
  let previousFirstUpload;
  for (;;) {
    const listing = await s3("GET", `${bucket}?uploads`);
    if (listing.status === 404) return aborted;
    if (!listing.ok)
      throw new Error(
        `R2 multipart upload listing failed (${listing.status}).`,
      );
    const uploads = [
      ...(await listing.text()).matchAll(/<Upload>([\s\S]*?)<\/Upload>/g),
    ].map(([, upload]) => ({
      key: xmlText(upload, "Key"),
      uploadId: xmlText(upload, "UploadId"),
    }));
    if (uploads.some(({ key, uploadId }) => !key || !uploadId))
      throw new Error("R2 returned an invalid multipart upload listing.");
    if (uploads.length === 0) return aborted;
    if (uploads[0].uploadId === previousFirstUpload)
      throw new Error("R2 multipart uploads survived abort.");
    previousFirstUpload = uploads[0].uploadId;
    for (const { key, uploadId } of uploads) {
      const path = key.split("/").map(encodeURIComponent).join("/");
      const response = await s3(
        "DELETE",
        `${bucket}/${path}?uploadId=${encodeURIComponent(uploadId)}`,
      );
      if (!response.ok && response.status !== 404)
        throw new Error(
          `R2 multipart upload abort failed (${response.status}).`,
        );
      aborted += 1;
    }
  }
};

export const reconcileDeploymentMigrationAliases = async ({
  operation,
  query,
  target,
}) => {
  if (operation !== "deploy" || target === "selfhost") return;
  const aliases =
    target === "staging"
      ? [dictationMigrationAlias]
      : branchAppearanceMigrationAliases;
  for (const alias of aliases) {
    const select = `SELECT name, hash FROM __alchemy_migrations WHERE name IN ('${alias.legacyName}', '${alias.currentName}') ORDER BY name`;
    const validateCurrent = (rows) =>
      Array.isArray(rows) &&
      rows.length === 1 &&
      Object.keys(rows[0]).sort().join("|") === "hash|name" &&
      rows[0].name === alias.currentName &&
      rows[0].hash === alias.hash;
    const before = await query(select);
    if (validateCurrent(before)) continue;
    if (target === "branch" && Array.isArray(before) && before.length === 0)
      continue;
    const legacy =
      Array.isArray(before) &&
      before.length === 1 &&
      Object.keys(before[0]).sort().join("|") === "hash|name" &&
      before[0].name === alias.legacyName &&
      before[0].hash === alias.hash;
    if (!legacy)
      throw new Error("Deployment migration alias history is not approved.");
    await query(
      `UPDATE __alchemy_migrations SET name = '${alias.currentName}' WHERE name = '${alias.legacyName}' AND hash = '${alias.hash}'`,
    );
    if (!validateCurrent(await query(select)))
      throw new Error(
        "Deployment migration alias reconciliation did not settle.",
      );
  }
};

const selfhostNamePattern = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])$/;

export const selfhostStage = (name) => {
  if (typeof name !== "string" || !selfhostNamePattern.test(name))
    throw new Error(
      "DX_DEPLOYMENT_NAME must be 2-40 lowercase letters, numbers, or hyphens.",
    );
  return `selfhost-${name}`;
};

export const assertDeploymentTarget = ({ branch, stage, target, selfhost }) => {
  if (target === "staging") {
    if (stage !== "staging")
      throw new Error("Staging deployment requires the exact staging stage.");
    return;
  }
  if (target === "selfhost") {
    if (selfhost === undefined || stage !== selfhostStage(selfhost.name))
      throw new Error(
        "Self-host deployment requires its exact derived stage from DX_DEPLOYMENT_NAME.",
      );
    return;
  }
  if (target !== "branch") throw new Error("Unknown deployment target.");
  if (branch === "" || reservedBranches.has(branch.trim().toLowerCase())) {
    throw new Error("Branch deployment requires a non-reserved named branch.");
  }
  if (stage !== alchemyStage(branch))
    throw new Error("Branch deployment must use its exact derived stage.");
};

/**
 * CI names the stage it means to change (DX_DEPLOYMENT_STAGE). Every resource
 * name and the hostname derive from the stage, and the plan check admits only
 * those exact names, so a mismatch stops before any provider call.
 */
export const assertRequestedStage = ({ requested, stage }) => {
  const value = requested?.trim();
  if (value && value !== stage)
    throw new Error(
      `DX_DEPLOYMENT_STAGE is ${value}, but this checkout deploys ${stage}; nothing was deployed.`,
    );
};

export const resourceName = (kind, stage, maximumLength = 63) => {
  const value = `dx-${kind}-${stage}`;
  if (value.length <= maximumLength) return value;
  const identity = createHash("sha256")
    .update(stage)
    .digest("hex")
    .slice(0, 12);
  return `${value.slice(0, maximumLength - identity.length - 1)}-${identity}`;
};

const assertSelfhostDomain = ({ domain, zone }) => {
  if (typeof domain !== "string" || domain === "" || domain.length > 253)
    throw new Error(
      "Self-host deployment requires DX_DEPLOYMENT_DOMAIN (a custom hostname or the worker's workers.dev hostname).",
    );
  let hostname;
  try {
    hostname = new URL(`https://${domain}`).hostname;
  } catch {
    throw new Error("DX_DEPLOYMENT_DOMAIN is not a valid hostname.");
  }
  if (hostname !== domain)
    throw new Error(
      "DX_DEPLOYMENT_DOMAIN must be a bare hostname without scheme or path.",
    );
  if (zone === undefined) {
    if (!hostname.endsWith(".workers.dev"))
      throw new Error(
        "A self-host deployment without DX_DEPLOYMENT_ZONE must deploy on workers.dev.",
      );
    return;
  }
  if (
    typeof zone !== "string" ||
    !/^[a-z0-9.-]+$/.test(zone) ||
    zone.length > 253
  )
    throw new Error("DX_DEPLOYMENT_ZONE is not a valid zone name.");
  if (hostname !== zone && !hostname.endsWith(`.${zone}`))
    throw new Error("DX_DEPLOYMENT_DOMAIN must belong to DX_DEPLOYMENT_ZONE.");
};

export const deploymentDomain = ({ branch, target, selfhost }) => {
  if (target === "staging") return hostedPolicy().stagingDomain;
  if (target === "selfhost") {
    assertSelfhostDomain(selfhost ?? {});
    return selfhost.domain;
  }
  const readable =
    branch
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "branch";
  const identity = createHash("sha256")
    .update(branch)
    .digest("hex")
    .slice(0, 8);
  return `dx-${readable}-${identity}.${hostedPolicy().zone}`;
};

export const assertDxdChecksum = (checksum) => {
  if (!/^[a-f0-9]{64}$/.test(checksum))
    throw new Error("DX_DXD_RELEASE_SHA256 must be an exact SHA-256 digest.");
};

export const parseDeploymentRevisionArgument = (arguments_) => {
  const values = arguments_[0] === "--" ? arguments_.slice(1) : arguments_;
  if (values.length > 1)
    throw new Error(
      "Usage: pnpm alchemy:staging:deploy -- <selected-revision>",
    );
  return values[0];
};

export const bootstrapIdentity = (stage) => {
  const hash = createHash("sha256").update(stage).digest("hex");
  const variant = ((Number.parseInt(hash[16], 16) & 0x3) | 0x8).toString(16);
  const uuid = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-${variant}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
  return {
    userId: `usr_${hash.slice(0, 32)}`,
    accountId: `acc_${hash.slice(0, 32)}`,
    projectId: `prj_${uuid}`,
  };
};

const branchBootstrapUsername = (stage) =>
  `branch-${createHash("sha256").update(stage).digest("hex").slice(0, 16)}`;

const sharedDeploymentCredentialSource = "project-reviewer-v1";
const sharedDeploymentUsernameFallback = "deployment-reviewer";
const validReviewerEmail = (email) =>
  /^[^\s@]+@[^\s@]+$/.test(email) &&
  email.endsWith(`@${hostedPolicy().reviewerEmailDomain}`);
const sharedDeploymentUsername = (email) => {
  const localPart = email.slice(0, email.indexOf("@"));
  return /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/.test(localPart)
    ? localPart
    : sharedDeploymentUsernameFallback;
};

const assertBootstrapUsername = (
  username,
  label = "Deployment reviewer username",
) => {
  if (!/^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/.test(username))
    throw new Error(
      `${label} must be 3-32 lowercase letters, numbers, or hyphens.`,
    );
};

const sharedDeploymentCredentials = (environment, target) => {
  if (target === "selfhost") {
    const email = environment.DX_ADMIN_EMAIL?.trim().toLowerCase();
    const password = environment.DX_ADMIN_PASSWORD;
    if (
      !email ||
      email.length < 3 ||
      email.length > 254 ||
      !/^[^\s@]+@[^\s@]+$/.test(email)
    )
      throw new Error("DX_ADMIN_EMAIL is required for a self-host deployment.");
    if (!password || password.trim().length === 0)
      throw new Error(
        "DX_ADMIN_PASSWORD is required for a self-host deployment.",
      );
    if (password.length < 8 || password.length > 128)
      throw new Error("DX_ADMIN_PASSWORD must be 8-128 characters.");
    const username = sharedDeploymentUsername(email);
    assertBootstrapUsername(username, "DX_ADMIN_USERNAME");
    return { email, password, username };
  }
  const configuredEmail = environment.DX_DEPLOYMENT_REVIEWER_EMAIL?.trim();
  const configuredPassword = environment.DX_DEPLOYMENT_REVIEWER_PASSWORD;
  if (configuredEmail !== undefined || configuredPassword !== undefined) {
    if (!configuredEmail)
      throw new Error("DX_DEPLOYMENT_REVIEWER_EMAIL is required.");
    if (!configuredPassword || configuredPassword.trim().length === 0)
      throw new Error("DX_DEPLOYMENT_REVIEWER_PASSWORD is required.");
    const email = configuredEmail.toLowerCase();
    if (email.length < 3 || email.length > 254 || !validReviewerEmail(email))
      throw new Error(
        "DX_DEPLOYMENT_REVIEWER_EMAIL must use the configured reviewer domain.",
      );
    const username = sharedDeploymentUsername(email);
    assertBootstrapUsername(username, "DX_DEPLOYMENT_REVIEWER_USERNAME");
    if (configuredPassword.length < 8 || configuredPassword.length > 128)
      throw new Error(
        "DX_DEPLOYMENT_REVIEWER_PASSWORD must be 8-128 characters.",
      );
    return { email, password: configuredPassword, username };
  }

  if (target === "staging") {
    const username = environment.DX_STAGING_TEST_USERNAME?.trim();
    const password = environment.DX_STAGING_TEST_PASSWORD;
    if (!username) throw new Error("DX_STAGING_TEST_USERNAME is required.");
    if (!password || password.trim().length === 0)
      throw new Error("DX_STAGING_TEST_PASSWORD is required.");
    assertBootstrapUsername(username, "DX_STAGING_TEST_USERNAME");
    if (password.length < 8 || password.length > 128)
      throw new Error("DX_STAGING_TEST_PASSWORD must be 8-128 characters.");
    return {
      email: `${username}@${hostedPolicy().reviewerEmailDomain}`,
      password,
      username,
    };
  }

  throw new Error(
    "DX_DEPLOYMENT_REVIEWER_EMAIL and DX_DEPLOYMENT_REVIEWER_PASSWORD are required for a new branch preview.",
  );
};

const readDeploymentCredentials = ({ credentialsFile, stage, target }) => {
  try {
    const existing = JSON.parse(readFileSync(credentialsFile, "utf8"));
    assertDeploymentCredentials(existing, stage, target);
    chmodSync(credentialsFile, 0o600);
    return existing;
  } catch (cause) {
    if (cause instanceof SyntaxError)
      throw new Error("Deployment credentials are invalid.");
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
      return undefined;
    throw cause;
  }
};

export const prepareDeploymentCredentials = ({
  credentialsFile,
  environment,
  stage,
  target,
  databaseId,
}) => {
  const existing = readDeploymentCredentials({
    credentialsFile,
    stage,
    target,
  });
  if (existing !== undefined) return existing;
  // CI deploys each push from a fresh machine. Branch preview and staging
  // credentials derive entirely from the stage and the reviewer or staging
  // test login secrets, so CI may rebuild them. A self-host must recover its
  // exact private file.
  const rebuildFromEnvironment =
    (target === "branch" || target === "staging") &&
    environment.DX_DEPLOYMENT_CREDENTIALS_SOURCE === "environment";
  if (databaseId !== undefined && !rebuildFromEnvironment)
    throw new Error(
      `The ${target} stage already has a D1 database, but its private credentials file is missing. Recover the exact credentials before deploying.`,
    );

  return writePrivateCredentials(credentialsFile, {
    ...deploymentCredentialsFromEnvironment(environment, stage, target),
    ...(target === "selfhost"
      ? { bootstrapProject: false, displayName: "dx admin" }
      : {}),
  });
};

/**
 * The credentials a new stage's deploy writes, rebuilt from the stage and
 * the reviewer, staging test, or admin login in the environment. Journeys on
 * an Orb that did not deploy the stage sign in with these.
 */
export const deploymentCredentialsFromEnvironment = (
  environment,
  stage,
  target,
) => ({
  version: 2,
  source: sharedDeploymentCredentialSource,
  target,
  stage,
  ...sharedDeploymentCredentials(environment, target),
  ...bootstrapIdentity(stage),
});

/** dx Orbs carry the E2B key as DX_E2B_API_KEY; E2B's own name wins. */
export const e2bApiKeyFromEnvironment = (environment) =>
  environment.E2B_API_KEY?.trim() || environment.DX_E2B_API_KEY?.trim() || "";

const assertStoredCredentials = (value, expected, label) => {
  const selfhost = expected.target === "selfhost";
  const versionValid =
    (!selfhost && value?.version === 1) ||
    (value?.version === 2 && value.source === sharedDeploymentCredentialSource);
  if (
    !versionValid ||
    value.target !== expected.target ||
    value.stage !== expected.stage ||
    typeof value.username !== "string" ||
    !/^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/.test(value.username) ||
    typeof value.email !== "string" ||
    value.email.length < 3 ||
    value.email.length > 254 ||
    (!selfhost && !validReviewerEmail(value.email)) ||
    (selfhost && !/^[^\s@]+@[^\s@]+$/.test(value.email)) ||
    (value.version === 1 &&
      value.email !==
        `${value.username}@${hostedPolicy().reviewerEmailDomain}`) ||
    (value.version === 2 &&
      value.username !== sharedDeploymentUsername(value.email)) ||
    typeof value.password !== "string" ||
    value.password.length < 8 ||
    value.password.length > 128 ||
    (expected.username !== undefined && value.username !== expected.username) ||
    value.userId !== expected.userId ||
    value.accountId !== expected.accountId ||
    value.projectId !== expected.projectId
  )
    throw new Error(`${label} credentials do not match this exact stage.`);
};

export const assertBranchDeploymentCredentials = (value, stage) => {
  assertStoredCredentials(
    value,
    {
      stage,
      target: "branch",
      username:
        value?.version === 1 ? branchBootstrapUsername(stage) : undefined,
      ...bootstrapIdentity(stage),
    },
    "Branch",
  );
  return value;
};

export const assertDeploymentCredentials = (value, stage, target) => {
  if (target === "branch")
    return assertBranchDeploymentCredentials(value, stage);
  if (target === "selfhost") {
    if (!stage.startsWith("selfhost-") || typeof value?.username !== "string")
      throw new Error("Deployment credentials target is invalid.");
    assertStoredCredentials(
      value,
      { stage, target, ...bootstrapIdentity(stage) },
      "Self-host",
    );
    return value;
  }
  if (
    target !== "staging" ||
    stage !== "staging" ||
    typeof value?.username !== "string"
  )
    throw new Error("Deployment credentials target is invalid.");
  assertStoredCredentials(
    value,
    {
      stage,
      target,
      ...bootstrapIdentity(stage),
    },
    "Staging",
  );
  return value;
};

const writePrivateCredentials = (credentialsFile, value) => {
  mkdirSync(resolve(credentialsFile, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(credentialsFile, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  chmodSync(credentialsFile, 0o600);
  return value;
};

const appId = (value) => {
  try {
    return JSON.parse(value)?.appId;
  } catch {
    return undefined;
  }
};

/**
 * Branch previews get only the preview App, whose URLs name one relay origin
 * (Core accepts that only on previews), or none. A value that is, or points
 * at, the staging App fails the deploy instead.
 */
const previewGitHubApp = (environment) => {
  const value = environment.DX_GITHUB_PREVIEW_APP?.trim();
  if (!value || value === "{}") return "{}";
  let callbackHost;
  try {
    callbackHost = new URL(JSON.parse(value).callbackUrl).hostname;
  } catch {
    throw new Error("DX_GITHUB_PREVIEW_APP is not a GitHub App configuration.");
  }
  const staging = environment.DX_GITHUB_STAGING_APP?.trim();
  if (
    callbackHost === hostedPolicy().stagingDomain ||
    (staging &&
      (value === staging ||
        (appId(staging) !== undefined && appId(value) === appId(staging))))
  )
    throw new Error("DX_GITHUB_PREVIEW_APP must not be the staging App.");
  return value;
};

export const deploymentGitHubApp = ({ target, operation, environment }) => {
  // Self-host deployments may carry their own GitHub App configuration.
  if (target === "selfhost") {
    if (operation !== "deploy") return undefined;
    const value = environment.DX_INTEGRATION_GITHUB_APP?.trim();
    return value || undefined;
  }
  // Never forward the shared staging App to branch previews or destroy plans.
  if (operation !== "deploy") return "{}";
  if (target === "branch") return previewGitHubApp(environment);
  if (target !== "staging") return "{}";
  const value = environment.DX_GITHUB_STAGING_APP;
  if (!value?.trim() || value.trim() === "{}")
    throw new Error(
      "DX_GITHUB_STAGING_APP is required for staging deployment.",
    );
  return value;
};

export const deploymentBitbucketOAuth = ({
  target,
  operation,
  environment,
}) => {
  // A shared OAuth consumer cannot use a branch-varying callback origin.
  if (target === "branch" && operation === "deploy") return "{}";
  if (operation !== "deploy") return undefined;
  const value = environment.DX_INTEGRATION_BITBUCKET_OAUTH;
  return value?.trim() ? value : undefined;
};

export const deploymentSelection = ({ branch, stage, target, selfhost }) => {
  assertDeploymentTarget({ branch, stage, target, selfhost });
  const domain = deploymentDomain({ branch, stage, target, selfhost });
  const selection = {
    accountId:
      target === "selfhost" ? selfhost.accountId : hostedPolicy().accountId,
    branch,
    target,
    stage,
    domain,
    zone: target === "selfhost" ? selfhost.zone : hostedPolicy().zone,
    ...(target === "selfhost" ? { selfhost } : {}),
    workerName:
      target === "staging" ? "dx-staging" : resourceName("app", stage),
    databaseName: resourceName("db", stage),
    bucketName: resourceName("storage", stage),
  };
  assertDeploymentSelection(selection);
  return selection;
};

export const loadSelfhostConfig = ({ environment, workspaceRoot }) => {
  const configPath =
    environment.DX_SELFHOST_CONFIG?.trim() || "deploy.selfhost.json";
  const absolute = resolve(workspaceRoot, configPath);
  let raw = {};
  try {
    raw = JSON.parse(readFileSync(absolute, "utf8"));
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
      if (environment.DX_SELFHOST_CONFIG?.trim())
        throw new Error(`Self-host config not found: ${configPath}`);
    } else if (cause instanceof SyntaxError) {
      throw new Error(`Self-host config ${configPath} is not valid JSON.`);
    } else {
      throw cause;
    }
  }
  const config = validateSelfhostConfig({
    ...raw,
    ...(environment.DX_DEPLOYMENT_NAME?.trim()
      ? { name: environment.DX_DEPLOYMENT_NAME.trim() }
      : {}),
    ...(environment.DX_DEPLOYMENT_DOMAIN?.trim()
      ? { domain: environment.DX_DEPLOYMENT_DOMAIN.trim() }
      : {}),
    ...(environment.DX_DEPLOYMENT_ZONE?.trim()
      ? { zone: environment.DX_DEPLOYMENT_ZONE.trim() }
      : {}),
    ...(environment.DX_DEPLOYMENT_PORTAL_DOMAIN?.trim()
      ? { portalDomain: environment.DX_DEPLOYMENT_PORTAL_DOMAIN.trim() }
      : {}),
    ...(environment.DX_ADMIN_EMAIL?.trim()
      ? { adminEmail: environment.DX_ADMIN_EMAIL.trim() }
      : {}),
    ...(environment.DX_DEPLOYMENT_AUTH_EMAIL_FROM?.trim()
      ? {
          authEmailFrom: environment.DX_DEPLOYMENT_AUTH_EMAIL_FROM.trim(),
        }
      : {}),
    ...(environment.DX_DXD_BINARY?.trim()
      ? { dxdBinary: environment.DX_DXD_BINARY.trim() }
      : {}),
    ...(environment.DX_SIGNUP_ENABLED !== undefined
      ? { allowSignup: environment.DX_SIGNUP_ENABLED === "true" }
      : {}),
    ...(environment.DX_GITHUB_COPILOT_CLIENT_ID?.trim()
      ? {
          githubCopilotClientId: environment.DX_GITHUB_COPILOT_CLIENT_ID.trim(),
        }
      : {}),
    ...(environment.DX_MODEL_DEPLOYMENT_PROVIDERS?.trim()
      ? {
          modelDeploymentProviders:
            environment.DX_MODEL_DEPLOYMENT_PROVIDERS.trim(),
        }
      : {}),
    ...(environment.DX_MODEL_ENDPOINT_ALLOWLIST?.trim()
      ? {
          modelEndpointAllowlist:
            environment.DX_MODEL_ENDPOINT_ALLOWLIST.trim(),
        }
      : {}),
    ...(environment.DX_NOTIFICATION_LIMITS?.trim()
      ? { notificationLimits: environment.DX_NOTIFICATION_LIMITS.trim() }
      : {}),
    ...(environment.DX_PLUGIN_GUARDS?.trim()
      ? { pluginGuards: environment.DX_PLUGIN_GUARDS.trim() }
      : {}),
    // `off` turns plugin objects off over the config's choice; any other
    // set value fails the deploy (pluginObjectsSwitch).
    ...(pluginObjectsSwitch(environment.DX_PLUGIN_OBJECTS) === "off"
      ? { pluginObjects: false }
      : {}),
    ...(environment.DX_MODEL_WORKERS_AI_ENABLED !== undefined
      ? {
          workersAi: environment.DX_MODEL_WORKERS_AI_ENABLED !== "false",
        }
      : {}),
    ...(environment.DX_DEPLOYMENT_SPACES?.trim()
      ? { spaces: environment.DX_DEPLOYMENT_SPACES.trim() !== "false" }
      : {}),
    ...(environment.DX_DEPLOYMENT_INTEGRATIONS?.trim()
      ? {
          integrations: environment.DX_DEPLOYMENT_INTEGRATIONS.split(","),
        }
      : {}),
    ...(environment.DX_DEPLOYMENT_PLUGINS !== undefined
      ? {
          plugins: environment.DX_DEPLOYMENT_PLUGINS.split(",").filter(Boolean),
        }
      : {}),
    ...(environment.DX_BUG_REPORT_READERS?.trim()
      ? {
          bugReportReaders: environment.DX_BUG_REPORT_READERS.split(",")
            .map((email) => email.trim())
            .filter(Boolean),
        }
      : {}),
    ...(environment.DX_DEPLOYMENT_ADMIN_EMAILS?.trim()
      ? {
          deploymentAdminEmails: environment.DX_DEPLOYMENT_ADMIN_EMAILS.split(
            ",",
          )
            .map((email) => email.trim())
            .filter(Boolean),
        }
      : {}),
  });
  const accountId = environment.CLOUDFLARE_ACCOUNT_ID?.trim();
  if (!accountId || !/^[a-f0-9]{32}$/.test(accountId))
    throw new Error("CLOUDFLARE_ACCOUNT_ID is required for self-host deploys.");
  if (
    config.cloudflareAccountId !== undefined &&
    config.cloudflareAccountId !== accountId
  )
    throw new Error(
      "cloudflareAccountId does not match the authenticated Cloudflare account.",
    );
  const environment_ = {
    ...environment,
    DX_ADMIN_EMAIL: config.adminEmail,
  };
  return {
    ...config,
    accountId,
    environment: environment_,
  };
};

export const assertCleanRevision = ({
  branch,
  gitStatus,
  headRevision,
  operation,
  selectedRevision,
  target,
}) => {
  if (gitStatus !== "")
    throw new Error("Alchemy deployment requires a clean Git commit.");
  if (target === "selfhost") return;
  if (target === "branch" && branch === "")
    throw new Error("Branch deployment requires a named Git branch.");
  if (target === "staging" && operation === "deploy") {
    if (!selectedRevision)
      throw new Error(
        "Staging deploy requires an operator-selected revision argument.",
      );
    if (selectedRevision !== headRevision)
      throw new Error(
        "Check out the selected staging revision in a clean worktree before deploying it.",
      );
  }
};

export const deploymentGitStatusArguments = ({
  environment,
  target,
  workspaceRoot,
}) => {
  const args = ["status", "--porcelain"];
  if (
    target !== "selfhost" ||
    environment.DX_SELFHOST_CONFIG_PROVISIONAL !== "1"
  )
    return args;
  const configPath = environment.DX_SELFHOST_CONFIG?.trim();
  if (!configPath) return args;
  const relativePath = relative(
    workspaceRoot,
    resolve(workspaceRoot, configPath),
  );
  if (
    relativePath === "" ||
    relativePath === ".." ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath)
  )
    return args;
  return [
    ...args,
    "--",
    ".",
    `:(top,exclude,literal)${relativePath.split(sep).join("/")}`,
  ];
};

export const assertDeploymentSelection = (selection) => {
  if (selection.target !== "selfhost")
    assertDeploymentAccount(selection.accountId);
  assertDeploymentTarget(selection);
  const expectedDomain = deploymentDomain(selection);
  if (
    !new Set(["branch", "staging", "selfhost"]).has(selection.target) ||
    (selection.target === "staging" && selection.stage !== "staging") ||
    (selection.target === "branch" && !selection.stage.startsWith("branch-")) ||
    (selection.target === "selfhost" &&
      (!selection.stage.startsWith("selfhost-") ||
        typeof selection.accountId !== "string" ||
        !/^[a-f0-9]{32}$/.test(selection.accountId))) ||
    selection.domain !== expectedDomain ||
    (selection.target === "selfhost" &&
      ((selection.domain.endsWith(".workers.dev") &&
        selection.zone !== undefined) ||
        (!selection.domain.endsWith(".workers.dev") &&
          selection.zone === undefined))) ||
    (selection.target !== "selfhost" &&
      selection.zone !== hostedPolicy().zone) ||
    selection.workerName !==
      (selection.target === "staging"
        ? "dx-staging"
        : resourceName("app", selection.stage)) ||
    selection.databaseName !== resourceName("db", selection.stage) ||
    selection.bucketName !== resourceName("storage", selection.stage)
  )
    throw new Error(
      "Deployment target, stage, domain, or resource name is outside the exact allowlist.",
    );
};

const validateWorkerProps = (
  props,
  selection,
  current,
  representation,
  allowedMissingEnvironmentNames = new Set(),
  allowDestroyWorkerBindingOmissions = false,
) => {
  const domain = props.domain;
  const revision = props.version?.tag;
  const currentWorkerKeys = [
    "assets",
    "bundle",
    "compatibility",
    "crons",
    ...(selection.zone === undefined ? [] : ["domain"]),
    "env",
    "isExternal",
    "main",
    "name",
    "version",
    "workersDev",
    // A stage that measured placement (#1386) recorded it; Core sets none.
    ...(!current && props.placement !== undefined ? ["placement"] : []),
  ];
  const currentWorkerFirst = ["/api/*", "/v1", "/v1/*", "/healthz", "/readyz"];
  const legacyWorkerFirst = [
    "/api/*",
    "/v1",
    "/v1/*",
    "/v2/threads",
    "/v2/threads/*",
    "/v2/model-catalog",
    "/v2/settings/personal/model-connections",
    "/v2/settings/personal/model-connections/*",
    "/v2/settings/workspaces/*/model-connections",
    "/v2/settings/workspaces/*/model-connections/*",
    "/v2/settings/personal/routing-configuration",
    "/v2/settings/workspaces/*/routing-configuration",
    "/v2/settings/personal/model-migration",
    "/v2/settings/workspaces/*/model-migration",
    "/healthz",
    "/readyz",
  ];
  const expectedCompatibility = {
    date: "2026-08-20",
    flags: ["nodejs_compat", "global_fetch_strictly_public"],
  };
  const compatibilityCurrent =
    JSON.stringify(props.compatibility) ===
    JSON.stringify(expectedCompatibility);
  const compatibilityPersisted =
    compatibilityCurrent ||
    JSON.stringify(props.compatibility) ===
      JSON.stringify({ date: "2026-08-20", flags: ["nodejs_compat"] });
  // Admit only the complete historical model-router Worker shape. Coupling the
  // removed observability, routes, and schedules prevents partial drift from
  // borrowing individual legacy exceptions.
  const legacyRouterWorker =
    !current &&
    (representation === "persisted" || representation === "prior") &&
    exactKeys(props, [...currentWorkerKeys, "observability"]) &&
    JSON.stringify(props.observability) ===
      JSON.stringify({
        enabled: true,
        logs: { enabled: true, invocationLogs: true },
        traces: { enabled: true, headSamplingRate: 1, persist: true },
      }) &&
    JSON.stringify(props.compatibility) ===
      JSON.stringify({
        date: "2026-08-20",
        flags: ["nodejs_compat", "global_fetch_strictly_public"],
      }) &&
    JSON.stringify(props.assets?.runWorkerFirst) ===
      JSON.stringify(legacyWorkerFirst) &&
    JSON.stringify(props.crons) ===
      JSON.stringify(
        selection.environment === "staging"
          ? ["17 3 * * *", "11 * * * *", "*/5 * * * *", "* * * * *"]
          : ["*/5 * * * *", "* * * * *"],
      );
  const observability = props.observability;
  const observabilityValid =
    exactKeys(observability, ["enabled", "logs", "traces"]) &&
    observability.enabled === true &&
    JSON.stringify(observability.logs) ===
      JSON.stringify({ enabled: true, invocationLogs: true }) &&
    exactKeys(observability.traces, [
      "enabled",
      "headSamplingRate",
      "persist",
    ]) &&
    typeof observability.traces.enabled === "boolean" &&
    observability.traces.headSamplingRate === 1 &&
    observability.traces.persist === true;
  const dxdReleaseUrl = props.env?.DX_DXD_RELEASE_URL;
  const dxdChecksum = props.env?.DX_DXD_RELEASE_SHA256;
  const dxdCurrent =
    dxdReleaseUrl === selection.dxdReleaseUrl &&
    dxdChecksum === selection.dxdChecksum;
  const emailBinding = props.env?.EMAIL;
  const emailSender = emailBinding?.allowedSenderAddresses?.[0];
  const emailBindingKeysValid =
    emailBinding !== null &&
    typeof emailBinding === "object" &&
    Object.keys(emailBinding).every((key) =>
      new Set([
        "allowedDestinationAddresses",
        "allowedSenderAddresses",
        "destinationAddress",
        "devRemote",
        "kind",
        "name",
      ]).has(key),
    ) &&
    emailBinding.allowedDestinationAddresses === undefined &&
    emailBinding.destinationAddress === undefined &&
    emailBinding.devRemote === undefined;
  const emailBindingCurrent =
    emailBindingKeysValid &&
    emailBinding.kind === "Cloudflare.Email.SendEmail" &&
    emailBinding.name === "MagicLinkEmail" &&
    JSON.stringify(emailBinding.allowedSenderAddresses) ===
      JSON.stringify([selection.authEmailFrom]) &&
    props.env?.DX_AUTH_EMAIL_FROM === selection.authEmailFrom;
  const emailBindingPersisted =
    emailBindingKeysValid &&
    emailBinding.kind === "Cloudflare.Email.SendEmail" &&
    emailBinding.name === "MagicLinkEmail" &&
    Array.isArray(emailBinding.allowedSenderAddresses) &&
    emailBinding.allowedSenderAddresses.length === 1 &&
    typeof emailSender === "string" &&
    emailSender.length <= 254 &&
    /^[^\s@]+@[^\s@]+$/.test(emailSender) &&
    props.env?.DX_AUTH_EMAIL_FROM === emailSender;
  const environmentNames =
    props.env !== null && typeof props.env === "object"
      ? Object.keys(props.env)
      : [];
  const missingEnvironmentNames = workerBindingNames.filter(
    (name) => !environmentNames.includes(name),
  );
  const extraEnvironmentNames = environmentNames.filter(
    (name) => !workerBindingNames.includes(name),
  );
  // Workers from before Cloudflare Containers have no ORB_CONTAINER, and
  // Workers without Portals no DX_PORTAL_DOMAIN.
  const missingBeforeContainers = missingEnvironmentNames.filter(
    (name) => name !== "ORB_CONTAINER" && name !== "DX_PORTAL_DOMAIN",
  );
  const destroyWorkerBindingOmissionsMatch =
    allowDestroyWorkerBindingOmissions &&
    !current &&
    (representation === "desired" || representation === "persisted") &&
    missingBeforeContainers.length === destroyWorkerBindingOmissions.size &&
    missingBeforeContainers.every((name) =>
      destroyWorkerBindingOmissions.has(name),
    );
  // Admit the complete pre-workload-identity shape only as historical state.
  // Desired/evaluated props must still contain every current binding.
  const preWorkloadIdentity =
    !current &&
    (representation === "persisted" || representation === "prior") &&
    preWorkloadIdentityBindingOmissions.every((name) =>
      missingEnvironmentNames.includes(name),
    );
  const preAuthenticationEmail =
    !current &&
    (representation === "persisted" || representation === "prior") &&
    preAuthenticationEmailBindingOmissions.every((name) =>
      missingEnvironmentNames.includes(name),
    );
  const preTurnstile =
    !current &&
    (representation === "persisted" || representation === "prior") &&
    preTurnstileBindingOmissions.every((name) =>
      missingEnvironmentNames.includes(name),
    );
  // A stage deployed before push notifications has no sweep schedule, and
  // one deployed before schedules sweeps every five minutes; admit either
  // only as history. A missing VAPID pair is optional anyway. A destroy plan
  // replays the recorded props as desired, so a destroy admits them too.
  const prePushSchedule =
    !current &&
    (representation === "persisted" ||
      representation === "prior" ||
      allowDestroyWorkerBindingOmissions) &&
    isPriorWorkerCrons(props.crons, selection);
  const preBranchPreviewIdentity =
    !current &&
    selection.target === "branch" &&
    (representation === "persisted" || representation === "prior") &&
    preBranchPreviewIdentityBindingOmissions.every((name) =>
      missingEnvironmentNames.includes(name),
    );
  const invalidMissingEnvironmentNames = missingEnvironmentNames.filter(
    (name) =>
      !destroyWorkerBindingOmissionsMatch &&
      !allowedMissingEnvironmentNames.has(name) &&
      !optionalWorkerBindingNames.has(name) &&
      !(
        !current &&
        (representation === "persisted" || representation === "prior") &&
        name === "DX_INTEGRATION_GITHUB_APP"
      ) &&
      !(!current && name === preDeploymentTargetBindingOmission) &&
      !(
        !current &&
        (representation === "persisted" || representation === "prior") &&
        name === preDeploymentTargetBindingOmission
      ) &&
      !(
        !current &&
        (representation === "persisted" || representation === "prior") &&
        name === preSourceShallowCloneBindingOmission
      ) &&
      !(
        !current &&
        (representation === "persisted" || representation === "prior") &&
        name === preRealtimeHubBindingOmission
      ) &&
      !(
        !current &&
        (representation === "persisted" || representation === "prior") &&
        name === preThreadSearchIndexBindingOmission
      ) &&
      !(
        !current &&
        (representation === "persisted" || representation === "prior") &&
        name === preOrbProviderPreparationBindingOmission
      ) &&
      // A destroy plan replays the recorded props as desired, so a stage
      // deployed before the coordinator also lacks it there.
      !(
        !current &&
        (representation === "persisted" ||
          representation === "prior" ||
          allowDestroyWorkerBindingOmissions) &&
        name === preBitbucketTokenCoordinatorBindingOmission
      ) &&
      !(
        !current &&
        (representation === "persisted" ||
          representation === "prior" ||
          allowDestroyWorkerBindingOmissions) &&
        name === preGitHubTokenCoordinatorBindingOmission
      ) &&
      !(
        !current &&
        (representation === "persisted" ||
          representation === "prior" ||
          allowDestroyWorkerBindingOmissions) &&
        name === preSourceControlTokenCoordinatorBindingOmission
      ) &&
      !(
        !current &&
        (representation === "persisted" ||
          representation === "prior" ||
          allowDestroyWorkerBindingOmissions) &&
        name === prePluginDurableHostBindingOmission
      ) &&
      !(
        !current &&
        (representation === "persisted" ||
          representation === "prior" ||
          allowDestroyWorkerBindingOmissions) &&
        name === prePluginObjectHostBindingOmission
      ) &&
      !(
        !current &&
        (representation === "persisted" ||
          representation === "prior" ||
          allowDestroyWorkerBindingOmissions) &&
        name === preRunnerSessionBindingOmission
      ) &&
      !(
        !current &&
        (representation === "persisted" || representation === "prior") &&
        name === preDeploymentTargetBindingOmission
      ) &&
      !(
        !current &&
        (representation === "persisted" ||
          representation === "prior" ||
          allowDestroyWorkerBindingOmissions) &&
        name === preWorkerLoaderBindingOmission
      ) &&
      !(
        preWorkloadIdentity &&
        preWorkloadIdentityBindingOmissions.includes(name)
      ) &&
      !(
        preAuthenticationEmail &&
        preAuthenticationEmailBindingOmissions.includes(name)
      ) &&
      !(preTurnstile && preTurnstileBindingOmissions.includes(name)) &&
      !(
        preBranchPreviewIdentity &&
        preBranchPreviewIdentityBindingOmissions.includes(name)
      ),
  );
  // A destroy plan replays the recorded props as desired, so a retired
  // binding the stage still records is expected there too.
  const invalidExtraEnvironmentNames = extraEnvironmentNames.filter(
    (name) =>
      current ||
      (representation !== "persisted" &&
        representation !== "prior" &&
        !allowDestroyWorkerBindingOmissions) ||
      !retiredWorkerBindings.has(name),
  );
  const environmentIssue = `environment[missing=${missingEnvironmentNames.join("|")};extra=${extraEnvironmentNames.join("|")}]`;
  const dxdPersisted = (() => {
    try {
      const url = new URL(dxdReleaseUrl);
      return (
        url.protocol === "https:" &&
        url.username === "" &&
        url.password === "" &&
        url.hash === "" &&
        /^[a-f0-9]{64}$/.test(dxdChecksum ?? "")
      );
    } catch {
      return false;
    }
  })();
  const issues = [
    [
      "keys",
      !exactKeys(props, [...currentWorkerKeys, "observability"]) &&
        // State written before explicit observability has no such key.
        !(!current && exactKeys(props, currentWorkerKeys)) &&
        !legacyRouterWorker,
    ],
    [
      "observability",
      observability === undefined
        ? current
        : !observabilityValid ||
          // The branch-controlled stack must honor the operator's traces choice.
          (current &&
            observability.traces.enabled !== (selection.workerTraces === true)),
    ],
    [
      "name",
      current && representation === "desired" && selection.target === "selfhost"
        ? !dependsOnlyOn(props.name, "Bootstrap")
        : props.name !== selection.workerName,
    ],
    [
      "placement",
      props.placement !== undefined &&
        (current ||
          !(
            JSON.stringify(props.placement) ===
              JSON.stringify({ mode: "smart" }) ||
            (exactKeys(props.placement, ["region"]) &&
              /^(?:aws|gcp|azure):[a-z0-9-]+$/.test(props.placement.region))
          )),
    ],
    ["external", props.isExternal !== true],
    ["main", props.main !== `${selection.packageDirectory}/worker/index.js`],
    ["bundle", props.bundle !== false],
    [
      "compatibility",
      current
        ? !compatibilityCurrent
        : !compatibilityPersisted && !legacyRouterWorker,
    ],
    ["version-keys", !exactKeys(props.version, ["message", "tag"])],
    [
      "revision",
      typeof revision !== "string" || !/^[a-f0-9]{40}$/.test(revision),
    ],
    [
      "version-message",
      props.version?.message !== `Git ${revision?.slice(0, 12)}`,
    ],
    ["current-revision", current && revision !== selection.revision],
    [
      "asset-keys",
      !exactKeys(props.assets, [
        "directory",
        "notFoundHandling",
        "runWorkerFirst",
      ]),
    ],
    [
      "asset-directory",
      props.assets?.directory !== `${selection.packageDirectory}/assets`,
    ],
    [
      "asset-not-found",
      // Core answers paths with no file; a stage deployed before it did
      // still records the single-page-application fallback.
      props.assets?.notFoundHandling !== "none" &&
        (current ||
          props.assets?.notFoundHandling !== "single-page-application"),
    ],
    [
      "asset-worker-first",
      JSON.stringify(props.assets?.runWorkerFirst) !==
        JSON.stringify(currentWorkerFirst) && !legacyRouterWorker,
    ],
    [
      environmentIssue,
      invalidMissingEnvironmentNames.length > 0 ||
        invalidExtraEnvironmentNames.length > 0,
    ],
    [
      "authentication-email",
      selection.target === "selfhost"
        ? props.env?.DX_AUTH_EMAIL_FROM !== undefined ||
          props.env?.EMAIL !== undefined ||
          props.env?.DX_TURNSTILE_SECRET_KEY !== undefined ||
          props.env?.DX_TURNSTILE_SITE_KEY !== undefined
        : destroyWorkerBindingOmissionsMatch || preAuthenticationEmail
          ? false
          : current
            ? !emailBindingCurrent
            : !emailBindingPersisted,
    ],
    [
      "authentication-turnstile",
      selection.target === "selfhost"
        ? false
        : destroyWorkerBindingOmissionsMatch || preTurnstile
          ? false
          : props.env?.DX_TURNSTILE_SECRET_KEY === undefined ||
            props.env?.DX_TURNSTILE_SITE_KEY === undefined,
    ],
    ["dxd", current ? !dxdCurrent : !dxdPersisted],
    // Core answers Portal hosts only for the domain the Portal Worker serves.
    [
      "portal-domain",
      current && props.env?.DX_PORTAL_DOMAIN !== selection.portals?.domain,
    ],
    [
      "orb-e2b",
      current &&
        representation !== "persisted" &&
        representation !== "prior" &&
        E2B_WORKER_BINDINGS.some(
          (name) =>
            (props.env?.[name] !== undefined) !==
            (selection.orbProviders ?? ["e2b"]).includes("e2b"),
        ),
    ],
    [
      "orb-cloudflare",
      !validOrbContainerBinding(props.env?.ORB_CONTAINER, selection, {
        current,
        representation,
        interrupted: allowedMissingEnvironmentNames.size > 0,
      }),
    ],
    [
      "crons",
      JSON.stringify(props.crons) !== JSON.stringify(workerCrons(selection)) &&
        !prePushSchedule &&
        !legacyRouterWorker,
    ],
    ["workers-dev", props.workersDev !== (selection.zone === undefined)],
    [
      "domain-keys",
      selection.zone !== undefined && !exactKeys(domain, ["name", "zoneName"]),
    ],
    [
      "domain-name",
      selection.zone !== undefined && domain?.name !== selection.domain,
    ],
    [
      "domain-zone",
      selection.zone !== undefined && domain?.zoneName !== selection.zone,
    ],
  ].flatMap(([issue, invalid]) => (invalid ? [issue] : []));
  if (issues.length > 0)
    throw new Error(
      `Worker ${representation} plan identity is outside the exact allowlist (${issues.join(", ")}).${
        // The binding names a class and a script, never a secret; show it so
        // an interrupted apply can be diagnosed from the log.
        issues.includes("orb-cloudflare")
          ? ` ORB_CONTAINER: ${JSON.stringify(props.env?.ORB_CONTAINER ?? null).slice(0, 400)}`
          : ""
      }`,
    );
};

const E2B_WORKER_BINDINGS = [
  "DX_E2B_TEMPLATE",
  "DX_E2B_TEMPLATE_BUILD_ID",
  "DX_E2B_TIMEOUT_MS",
  "E2B_API_KEY",
];

// Core's cross-script binding to the Orb Worker's container object
// namespace: present exactly when Cloudflare Containers is installed.
const validOrbContainerBinding = (
  binding,
  selection,
  { current, representation, interrupted },
) => {
  const installed = (selection.orbProviders ?? ["e2b"]).includes("cloudflare");
  if (binding === undefined) return !current || !installed;
  if (current && !installed) return false;
  const scriptName = binding?.scriptName;
  return (
    binding !== null &&
    typeof binding === "object" &&
    binding.className === "OrbContainerObject" &&
    (scriptName === orbWorkerName(selection.stage) ||
      // Recorded state may still bind the name Containers refused.
      (!current && recordedOrbWorkerNames(selection.stage).has(scriptName)) ||
      (["desired", "evaluated"].includes(representation) &&
        dependsExactlyOn(scriptName, "OrbContainers", "workerName")) ||
      // A create interrupted before the Orb Worker existed persisted the
      // binding without its unresolved script.
      (interrupted &&
        representation === "persisted" &&
        installed &&
        exactKeys(binding, ["className", "kind", "name"]) &&
        binding.kind === "Cloudflare.DurableObject" &&
        binding.name === "ORB_CONTAINER"))
  );
};

// The Orb Worker binds the stage's own D1 (the plugin container object
// writes plugin_host_usage): the Database resource's ID, or one recorded.
const validOrbDatabaseId = (value, context, resolved) =>
  value === undefined ||
  context.databaseIds.has(value) ||
  (!resolved && dependsExactlyOn(value, "Database", "databaseId"));

const assertExactOrbContainersIdentity = (
  node,
  operation,
  selection,
  context,
) => {
  // A deploy names only the current Orb Worker; recorded state, and every
  // representation a destroy reads from it, may hold the legacy name.
  const recorded = recordedOrbWorkerNames(selection.stage);
  const desired = new Set([orbWorkerName(selection.stage)]);
  const representations =
    operation === "deploy"
      ? [
          [node.resource?.Props, desired],
          [node.props, desired],
          [node.state?.props, recorded],
          [node.state?.old?.props, recorded],
        ]
      : [
          [node.resource?.Props, recorded],
          [node.state?.props, recorded],
          [node.state?.old?.props, recorded],
        ];
  // `coreWorkerName` names this stage's Core Worker, read before deleting
  // the retired plugin container class (deploy/orb/containers.mjs); a
  // `pluginContainerDeleted` attribute records the outcome.
  const withoutRetirement = (value, { attr = false } = {}) => {
    if (value === null || typeof value !== "object") return value;
    const { coreWorkerName, pluginContainerDeleted, ...rest } = value;
    if (
      (!attr &&
        coreWorkerName !== undefined &&
        coreWorkerName !== selection.workerName) ||
      (attr && coreWorkerName !== undefined) ||
      (!attr && pluginContainerDeleted !== undefined) ||
      (attr &&
        pluginContainerDeleted !== undefined &&
        typeof pluginContainerDeleted !== "boolean")
    )
      throw new Error("OrbContainers plan is outside the exact allowlist.");
    return rest;
  };
  for (const [raw, names] of representations.filter(
    ([value]) => value !== undefined,
  )) {
    const props = withoutRetirement(raw);
    if (
      !(
        exactKeys(props, ["recipeHash", "workerName"]) ||
        (exactKeys(props, ["databaseId", "recipeHash", "workerName"]) &&
          validOrbDatabaseId(
            props.databaseId,
            context,
            raw === node.state?.props || raw === node.state?.old?.props,
          ))
      ) ||
      !names.has(props.workerName) ||
      !/^[a-f0-9]{64}$/.test(props.recipeHash ?? "")
    )
      throw new Error("OrbContainers plan is outside the exact allowlist.");
  }
  // Only an interrupted create's lookup recovers the Worker's name alone.
  for (const [rawAttr, interrupted] of [
    [node.state?.attr, node.state?.status === "creating"],
    [node.state?.old?.attr, false],
  ].filter(([value]) => value !== undefined)) {
    const attr = withoutRetirement(rawAttr, { attr: true });
    if (
      !(
        (interrupted && exactKeys(attr, ["workerName"])) ||
        ((exactKeys(attr, ["recipeHash", "workerName"]) ||
          (exactKeys(attr, ["databaseId", "recipeHash", "workerName"]) &&
            context.databaseIds.has(attr.databaseId))) &&
          /^[a-f0-9]{64}$/.test(attr.recipeHash ?? ""))
      ) ||
      !recorded.has(attr.workerName)
    )
      throw new Error("OrbContainers plan is outside the exact allowlist.");
  }
};

// workers.dev previews cap script names at 54 characters.
export const daemonIngressWorkerName = (stage) =>
  resourceName("dxd", stage, 54);

// The dxd ingress Worker: dependency-free source, one cross-script binding to
// the Core Worker's Thread execution namespace, served on workers.dev only.
// Nothing else may change.
const validateDaemonIngressProps = (
  props,
  selection,
  representation,
  interrupted = false,
) => {
  const binding = props?.env?.THREAD_EXECUTION;
  const scriptName = binding?.scriptName;
  const issues = [
    exactKeys(props, [
      "compatibility",
      "env",
      "isExternal",
      "main",
      "name",
      "observability",
      "workersDev",
    ]) && props.isExternal === true
      ? undefined
      : `keys[${Object.keys(props ?? {})
          .sort()
          .join("|")}]`,
    props?.name === daemonIngressWorkerName(selection.stage)
      ? undefined
      : "name",
    props?.main === "apps/core/src/threads/daemon-ingress.ts"
      ? undefined
      : "main",
    JSON.stringify(props?.compatibility) ===
    JSON.stringify({ date: "2026-08-20" })
      ? undefined
      : "compatibility",
    props?.workersDev === true ? undefined : "workersDev",
    JSON.stringify(props?.observability) ===
    JSON.stringify({
      enabled: true,
      logs: { enabled: true, invocationLogs: true },
    })
      ? undefined
      : "observability",
    exactKeys(props?.env, ["THREAD_EXECUTION"]) &&
    binding?.className === "ThreadExecutionObject" &&
    (scriptName === selection.workerName ||
      // On a new stage the Worker is created in the same plan, so even the
      // evaluated binding still references it.
      (["desired", "evaluated"].includes(representation) &&
        dependsExactlyOn(scriptName, "Worker", "workerName")) ||
      // A create interrupted before the Worker existed persisted the binding
      // without its unresolved script.
      (interrupted &&
        representation === "persisted" &&
        exactKeys(binding, ["className", "kind", "name"]) &&
        binding.kind === "Cloudflare.DurableObject" &&
        binding.name === "THREAD_EXECUTION"))
      ? undefined
      : `env[${Object.keys(binding ?? {})
          .sort()
          .join("|")}]`,
  ].filter((issue) => issue !== undefined);
  if (issues.length > 0)
    throw new Error(
      `DaemonIngress ${representation} plan identity is outside the exact allowlist (${issues.join(", ")}).`,
    );
};

const assertExactDaemonIngressIdentity = (node, operation, selection) => {
  if (operation === "deploy") {
    validateDaemonIngressProps(node.resource?.Props, selection, "desired");
    if (node.props !== undefined)
      validateDaemonIngressProps(node.props, selection, "evaluated");
  }
  if (node.state?.props !== undefined)
    validateDaemonIngressProps(
      node.state.props,
      selection,
      "persisted",
      node.state.status === "creating",
    );
  if (node.state?.old?.props !== undefined)
    validateDaemonIngressProps(node.state.old.props, selection, "prior");
};

// Cloudflare caps Worker script names at 63 characters; `<app>-portals`
// would exceed it on a long branch stage.
export const portalWorkerName = (stage) => resourceName("portals", stage);

/**
 * Portal settings: a dedicated zone's apex and that zone's ID, set together.
 * Returns undefined when Portals are off. The domain must be a registrable
 * domain separate from the app's (alchemy.run.ts and Core refuse it too). A
 * self-host may omit the zone ID (`zoneIdOptional`); the runner then resolves
 * it in the deployment account.
 */
export const deploymentPortals = ({
  domain,
  zoneId,
  appDomain,
  zoneIdOptional = false,
}) => {
  const portalDomain = domain?.trim().toLowerCase() || undefined;
  const portalZoneId = zoneId?.trim() || undefined;
  if (portalDomain === undefined && portalZoneId === undefined)
    return undefined;
  if (
    portalDomain === undefined ||
    (portalZoneId === undefined && !zoneIdOptional)
  )
    throw new Error(
      "DX_DEPLOYMENT_PORTAL_DOMAIN and DX_DEPLOYMENT_PORTAL_ZONE_ID must be set together.",
    );
  const problem = portalDomainProblem(portalDomain, appDomain.toLowerCase());
  if (problem !== undefined)
    throw new Error(`DX_DEPLOYMENT_PORTAL_DOMAIN ${problem}.`);
  if (portalZoneId !== undefined && !/^[a-f0-9]{32}$/.test(portalZoneId))
    throw new Error(
      "DX_DEPLOYMENT_PORTAL_ZONE_ID must be a Cloudflare zone ID.",
    );
  return { domain: portalDomain, zoneId: portalZoneId };
};

/**
 * The dx Mail's mail zone, or undefined when mail is off: the domain (a
 * zone apex) and its zone ID, set together.
 */
export const deploymentMail = ({ domain, zoneId }) => {
  const mailDomain = domain?.trim().toLowerCase() || undefined;
  const mailZoneId = zoneId?.trim() || undefined;
  if (mailDomain === undefined && mailZoneId === undefined) return undefined;
  if (mailDomain === undefined || mailZoneId === undefined)
    throw new Error(
      "DX_DEPLOYMENT_MAIL_DOMAIN and DX_DEPLOYMENT_MAIL_ZONE_ID must be set together.",
    );
  if (!/^[a-f0-9]{32}$/.test(mailZoneId))
    throw new Error("DX_DEPLOYMENT_MAIL_ZONE_ID must be a Cloudflare zone ID.");
  return { domain: mailDomain, zoneId: mailZoneId };
};

/**
 * A Mail resource's props must name only the configured mail zone and
 * domain. A value still to be resolved (an Output) is checked once evaluated.
 */
const validateMailProps = (id, props, selection, representation) => {
  if (props === undefined) return;
  const { domain, zoneId } = selection.mail;
  const resolved = (value) => typeof value === "string";
  const same = (value, expected) => !resolved(value) || value === expected;
  const ok =
    id === "MailRouting"
      ? same(props.zone, zoneId)
      : id === "MailSending"
        ? same(props.zoneId, zoneId) && same(props.name, domain)
        : id === "MailDmarc"
          ? same(props.zoneId, zoneId) &&
            props.name === `_dmarc.${domain}` &&
            props.type === "TXT" &&
            props.content === MAIL_DMARC_RECORD
          : id === "MailCatchAll"
            ? same(props.zone, zoneId) &&
              (props.actions === undefined ||
                (Array.isArray(props.actions) &&
                  props.actions.length === 1 &&
                  props.actions[0]?.type === "worker"))
            : false;
  if (!ok)
    throw new Error(
      `${id} ${representation} plan identity is outside the mail zone allowlist.`,
    );
};

/**
 * The Worker's Mail bindings: `MAIL_SEND` only as the Mail's own Email
 * Sending binding, and `DX_MAIL_DOMAIN` only as the configured mail domain
 * (a resolving Output is checked evaluated).
 */
const assertWorkerMailBindings = (node, operation, selection) => {
  const check = (props, representation) => {
    const env = props?.env;
    if (env === null || typeof env !== "object") return;
    const send = env.MAIL_SEND;
    const domain = env.DX_MAIL_DOMAIN;
    const current =
      representation === "desired" || representation === "evaluated";
    const sendOk =
      send === undefined ||
      (send !== null &&
        typeof send === "object" &&
        send.kind === "Cloudflare.Email.SendEmail" &&
        send.name === "MailSend" &&
        send.allowedSenderAddresses === undefined &&
        send.allowedDestinationAddresses === undefined &&
        send.destinationAddress === undefined);
    const domainOk =
      domain === undefined ||
      typeof domain !== "string" ||
      !current ||
      domain === selection.mail?.domain;
    if (!sendOk || !domainOk)
      throw new Error(
        `Worker ${representation} mail bindings are outside the mail zone allowlist.`,
      );
  };
  // Without mail the binding contract alone admits them, as before.
  if (operation === "deploy" && selection.mail !== undefined) {
    check(node.resource?.Props, "desired");
    check(node.props, "evaluated");
  }
};

const assertExactMailIdentity = (node, operation, selection, id) => {
  // Removing the Mail deletes what the stage recorded; nothing to match.
  if (selection.mail === undefined) return;
  if (operation === "deploy") {
    validateMailProps(id, node.resource?.Props, selection, "desired");
    validateMailProps(id, node.props, selection, "evaluated");
  }
  validateMailProps(id, node.state?.props, selection, "persisted");
  validateMailProps(id, node.state?.old?.props, selection, "prior");
};

// The Portal Worker: the Portal handler only, bound to the app's D1, auth
// secret, and the Core Worker's Thread execution namespace, reachable only
// through its zone route.
const validatePortalWorkerProps = (props, selection, representation) => {
  const { domain, zoneId } = selection.portals;
  const environment = props?.env;
  const binding = environment?.THREAD_EXECUTION;
  const scriptName = binding?.scriptName;
  const issues = [
    exactKeys(props, [
      "compatibility",
      "env",
      "isExternal",
      "main",
      "name",
      "observability",
      "routes",
      "workersDev",
    ]) && props.isExternal === true
      ? undefined
      : `keys[${Object.keys(props ?? {})
          .sort()
          .join("|")}]`,
    props?.name === portalWorkerName(selection.stage) ? undefined : "name",
    props?.main === "apps/core/src/portals/worker.ts" ? undefined : "main",
    JSON.stringify(props?.compatibility) ===
    JSON.stringify({ date: "2026-08-20", flags: ["nodejs_compat"] })
      ? undefined
      : "compatibility",
    props?.workersDev === false ? undefined : "workersDev",
    JSON.stringify(props?.routes) ===
    JSON.stringify([{ pattern: `*.${domain}/*`, zoneId }])
      ? undefined
      : "routes",
    JSON.stringify(props?.observability) ===
    JSON.stringify({
      enabled: true,
      logs: { enabled: true, invocationLogs: true },
    })
      ? undefined
      : "observability",
    exactKeys(environment, [
      "BETTER_AUTH_SECRET",
      "DB",
      "DX_AUTH_URL",
      "DX_ENV",
      "DX_PORTAL_DOMAIN",
      "THREAD_EXECUTION",
    ]) &&
    environment.DX_ENV === selection.environment &&
    environment.DX_AUTH_URL === selection.origin &&
    environment.DX_PORTAL_DOMAIN === domain
      ? undefined
      : `env[${Object.keys(environment ?? {})
          .sort()
          .join("|")}]`,
    binding?.className === "ThreadExecutionObject" &&
    (scriptName === selection.workerName ||
      // On a new stage the Worker is created in the same plan.
      (["desired", "evaluated"].includes(representation) &&
        dependsExactlyOn(scriptName, "Worker", "workerName")))
      ? undefined
      : "thread-execution",
  ].filter((issue) => issue !== undefined);
  if (issues.length > 0)
    throw new Error(
      `PortalWorker ${representation} plan identity is outside the exact allowlist (${issues.join(", ")}).`,
    );
};

// The wildcard record that sends every Portal host to the Portal Worker's
// route: proxied, pointing at the discard prefix, nothing else.
const validatePortalDnsProps = (props, selection, representation) => {
  const { domain, zoneId } = selection.portals;
  if (
    !exactKeys(props, [
      "comment",
      "content",
      "name",
      "proxied",
      "type",
      "zoneId",
    ]) ||
    props.zoneId !== zoneId ||
    props.name !== `*.${domain}` ||
    props.type !== "AAAA" ||
    props.content !== "100::" ||
    props.proxied !== true ||
    props.comment !== "dx Portals: served by the Portal Worker route"
  )
    throw new Error(
      `PortalDns ${representation} plan identity is outside the exact allowlist.`,
    );
};

const assertExactPortalIdentity = (node, operation, selection, validate) => {
  if (operation === "deploy") {
    validate(node.resource?.Props, selection, "desired");
    if (node.props !== undefined) validate(node.props, selection, "evaluated");
  }
  if (node.state?.props !== undefined)
    validate(node.state.props, selection, "persisted");
  if (node.state?.old?.props !== undefined)
    validate(node.state.old.props, selection, "prior");
};

// The identity every recorded attribute shape of an interrupted Worker create
// must carry: this account, Worker name, and ID, exactly this stage's
// ownership tags, and one namespace per app Durable Object class. A Worker
// read back from Cloudflare also lists the Orb Worker's cross-script class.
const isExactInterruptedWorkerIdentity = (attr, selection, read) => {
  const durableObjectNamespaces = attr?.durableObjectNamespaces;
  const expectedDurableObjectClasses = [
    ...workerDurableObjectBindings.map(([, className]) => className),
    ...(read && selection.orbProviders?.includes("cloudflare")
      ? ["OrbContainerObject"]
      : []),
  ].sort();
  const durableObjectClasses = Object.keys(
    durableObjectNamespaces ?? {},
  ).sort();
  const expectedTags = [
    "alchemy:stack:dx-cloudflare",
    `alchemy:stage:${selection.stage}`,
    "alchemy:id:Worker",
    `alchemy:dos:${workerDurableObjectBindings
      .map(([name, className]) => `${name}=${className}`)
      .join(";")}`,
  ];
  return (
    attr.accountId === selection.accountId &&
    attr.workerName === selection.workerName &&
    /^[a-f0-9]{32}$/.test(attr.workerId ?? "") &&
    JSON.stringify(attr.routes) === "[]" &&
    JSON.stringify(attr.tags) === JSON.stringify(expectedTags) &&
    JSON.stringify(durableObjectClasses) ===
      JSON.stringify(expectedDurableObjectClasses) &&
    durableObjectClasses.every((className) =>
      /^[a-f0-9]{32}$/.test(durableObjectNamespaces[className] ?? ""),
    )
  );
};

// The placeholder Worker a precreate records.
const isPrecreatedWorkerAttr = (attr, selection) =>
  exactKeys(attr, [
    "accountId",
    "crons",
    "durableObjectNamespaces",
    "routes",
    "tags",
    "urls",
    "workerId",
    "workerName",
  ]) &&
  isExactInterruptedWorkerIdentity(attr, selection, false) &&
  JSON.stringify(attr.crons) === "[]" &&
  (JSON.stringify(attr.urls) === "[]" ||
    (selection.target === "selfhost" &&
      JSON.stringify(attr.urls) ===
        JSON.stringify([`https://${selection.domain}`])));

// What Alchemy's Worker read returns for an existing Worker whose tags prove
// it is this stage's. Planning puts it in the interrupted row, and a retried
// create records it. Unset caches stay undefined; the domain and schedule
// may or may not be attached yet.
const isRecoveredWorkerAttr = (attr, selection) => {
  if (attr === null || typeof attr !== "object") return false;
  const recorded = Object.keys(attr).filter((key) => attr[key] !== undefined);
  const url = `https://${selection.domain}`;
  const domain = attr.domain;
  return (
    [
      "accountId",
      "crons",
      "durableObjectNamespaces",
      "routes",
      "tags",
      "urls",
      "workerId",
      "workerName",
    ].every((key) => recorded.includes(key)) &&
    recorded.every((key) =>
      new Set([
        "accountId",
        "crons",
        "domain",
        "durableObjectNamespaces",
        "logpush",
        "routes",
        "tags",
        "tailConsumers",
        "url",
        "urls",
        "workerId",
        "workerName",
      ]).has(key),
    ) &&
    isExactInterruptedWorkerIdentity(attr, selection, true) &&
    (JSON.stringify(attr.crons) === "[]" ||
      JSON.stringify(attr.crons) === JSON.stringify(workerCrons(selection)) ||
      isPriorWorkerCrons(attr.crons, selection)) &&
    (JSON.stringify(attr.urls) === "[]" ||
      JSON.stringify(attr.urls) === JSON.stringify([url])) &&
    (attr.url === undefined || attr.url === url) &&
    (attr.url === undefined) === (attr.urls.length === 0) &&
    (domain === undefined ||
      (selection.zone !== undefined &&
        exactKeys(domain, ["aliases", "name", "redirects"]) &&
        domain.name === selection.domain &&
        JSON.stringify(domain.aliases) === "[]" &&
        JSON.stringify(domain.redirects) === "[]")) &&
    (attr.logpush === undefined || typeof attr.logpush === "boolean") &&
    (attr.tailConsumers === undefined ||
      JSON.stringify(attr.tailConsumers) === "[]")
  );
};

const assertInterruptedWorkerAttr = (attr, selection) => {
  if (
    !isPrecreatedWorkerAttr(attr, selection) &&
    !isRecoveredWorkerAttr(attr, selection)
  )
    throw new Error(
      "Interrupted Worker identity is outside the exact allowlist.",
    );
};

// An interrupted Worker create records the precreate attributes, the owned
// Worker a plan or retry read back, or, when it failed while still waiting on
// an upstream such as the Orb Worker, no attributes at all. Without attributes
// Alchemy finds the Worker by its persisted name and touches it only if its
// tags prove it is this stack's, stage's, and logical ID's. Every shape is
// admitted only with exact persisted props.
const assertExactWorkerIdentity = (node, operation, selection) => {
  const interruptedCreate = node.state?.status === "creating";
  if (
    interruptedCreate &&
    (node.state.old !== undefined ||
      !(
        (operation === "deploy" && node.action === "create") ||
        (operation === "destroy" && node.action === "delete")
      ))
  )
    throw new Error(
      "Interrupted Worker plan identity is outside the exact allowlist.",
    );
  if (operation === "deploy") {
    validateWorkerProps(node.resource?.Props, selection, true, "desired");
    if (node.props !== undefined)
      validateWorkerProps(node.props, selection, true, "evaluated");
  } else {
    const resourceProps = node.resource?.Props;
    // Plan.destroy partially resolves an interrupted Worker create's desired
    // environment even though its persisted state records the bindings that
    // reached Cloudflare. Validate that persisted environment instead, while
    // retaining every desired non-environment identity check.
    const destroyProps =
      interruptedCreate &&
      node.state?.props?.env !== null &&
      typeof node.state?.props?.env === "object"
        ? { ...resourceProps, env: node.state.props.env }
        : resourceProps;
    validateWorkerProps(
      destroyProps,
      selection,
      false,
      interruptedCreate ? "persisted" : "desired",
      interruptedCreate ? interruptedWorkerBindingOmissions : new Set(),
      true,
    );
  }
  if (node.state?.props !== undefined)
    validateWorkerProps(
      node.state.props,
      selection,
      false,
      "persisted",
      interruptedCreate ? interruptedWorkerBindingOmissions : new Set(),
      operation === "destroy",
    );
  if (node.state?.old?.props !== undefined)
    validateWorkerProps(node.state.old.props, selection, false, "prior");
  if (interruptedCreate) {
    if (node.state.attr !== undefined)
      assertInterruptedWorkerAttr(node.state.attr, selection);
    return;
  }
  const attr = node.state?.attr ?? node.state?.old?.attr;
  if (node.state && node.action !== "create" && !attr)
    throw new Error("Persisted Worker identity is incomplete.");
  const persistedDomain = attr?.domain;
  if (
    attr &&
    (attr.accountId !== selection.accountId ||
      attr.workerName !== selection.workerName ||
      attr.url !== `https://${selection.domain}` ||
      attr.namespace !== undefined ||
      attr.versionOf !== undefined ||
      !Array.isArray(attr.routes) ||
      attr.routes.length !== 0 ||
      (attr.affinityZoneIds !== undefined &&
        (!Array.isArray(attr.affinityZoneIds) ||
          attr.affinityZoneIds.length !== 0)) ||
      (selection.zone !== undefined &&
        (typeof persistedDomain !== "object" ||
          persistedDomain?.name !== selection.domain ||
          persistedDomain?.zone !== selection.zone ||
          !Array.isArray(persistedDomain?.aliases) ||
          persistedDomain.aliases.length !== 0 ||
          !Array.isArray(persistedDomain?.redirects) ||
          persistedDomain.redirects.length !== 0)))
  )
    throw new Error(
      "Persisted Worker identity is outside the exact allowlist.",
    );
};

const assertExactRandomIdentity = (node, operation, id) => {
  const props =
    operation === "deploy"
      ? [
          node.resource?.Props,
          node.props,
          node.state?.props,
          node.state?.old?.props,
        ]
      : [node.resource?.Props, node.state?.props, node.state?.old?.props];
  if (
    props
      .filter((value) => value !== undefined)
      .some((value) => !exactKeys(value, []))
  )
    throw new Error(`${id} plan is outside the exact allowlist.`);
};

const assertExactHeldSecretIdentity = (node, operation, id) => {
  const props =
    operation === "deploy"
      ? [
          node.resource?.Props,
          node.props,
          node.state?.props,
          node.state?.old?.props,
        ]
      : [node.resource?.Props, node.state?.props, node.state?.old?.props];
  if (
    props
      .filter((value) => value !== undefined)
      .some(
        (value) =>
          !Object.keys(value).every((key) => key === "value") ||
          (Object.hasOwn(value, "value") && value.value === undefined),
      )
  )
    throw new Error(`${id} held-secret plan is outside the exact allowlist.`);
};

const assertExactE2BProfilesIdentity = (node, operation, selection) => {
  const props =
    operation === "deploy"
      ? [
          node.resource?.Props,
          node.props,
          node.state?.props,
          node.state?.old?.props,
        ]
      : [node.resource?.Props, node.state?.props, node.state?.old?.props];
  for (const value of props.filter((candidate) => candidate !== undefined)) {
    if (
      !exactKeys(value, ["apiKey", "deploymentName", "recipeHash"]) ||
      (value.deploymentName !== undefined &&
        !/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])$/.test(value.deploymentName)) ||
      // Staging and branch previews share staging's E2B templates.
      (selection.target !== "selfhost" &&
        typeof value.deploymentName === "string" &&
        value.deploymentName !== "staging") ||
      (value.recipeHash !== undefined &&
        !/^[a-f0-9]{64}$/.test(value.recipeHash))
    )
      throw new Error("E2B profile plan is outside the exact allowlist.");
  }
};

/**
 * The storage bucket's props: its name, no forced destroy, and the one
 * attachment CORS rule for this deployment's origin. A stage persisted
 * before attachments has no CORS rule yet; the next deploy adds it.
 */
const isExactStorageProps = (props, selection, persisted) => {
  if (props.forceDestroy !== false) return false;
  if (persisted && exactKeys(props, ["forceDestroy", "name"])) return true;
  return (
    exactKeys(props, ["cors", "forceDestroy", "name"]) &&
    JSON.stringify(props.cors) ===
      JSON.stringify([attachmentBucketCors(selection.origin)])
  );
};

const assertExactStorageIdentity = (node, selection, kind, operation) => {
  const expectedName =
    kind === "Database" ? selection.databaseName : selection.bucketName;
  // A destroy plan replays the props the stage recorded, which may predate
  // the attachment CORS rule; a deploy must still produce the current shape.
  const recorded = operation === "destroy";
  for (const [props, persisted] of [
    [node.resource?.Props, recorded],
    [node.props, recorded],
    [node.state?.props, true],
    [node.state?.old?.props, true],
  ].filter(([props]) => Boolean(props))) {
    if (
      props.name !== expectedName ||
      (kind === "Storage" &&
        !isExactStorageProps(props, selection, persisted)) ||
      (kind === "Database" &&
        (!isExactDatabaseProps(props) ||
          props.migrations !== `apps/core/${migrationDirectory}`))
    )
      throw new Error(`${kind} plan identity is outside the exact allowlist.`);
  }
  const attr = node.state?.attr ?? node.state?.old?.attr;
  if (node.state && node.action !== "create" && !attr)
    throw new Error(`Persisted ${kind} identity is incomplete.`);
  const actualName =
    kind === "Database" ? attr?.databaseName : attr?.bucketName;
  if (
    attr &&
    (actualName !== expectedName ||
      attr.accountId !== selection.accountId ||
      (kind === "Database" &&
        (!selection.databaseId ||
          !attr.databaseId ||
          attr.databaseId !== selection.databaseId)))
  )
    throw new Error(
      `Persisted ${kind} identity is outside the exact allowlist.`,
    );
};

/**
 * The attachment signing token: exactly one allow policy, object read and
 * write on this stage's bucket. Nothing broader is ever minted.
 */
const assertExactAttachmentSigningTokenIdentity = (node, selection) => {
  const expected = JSON.stringify(
    attachmentSigningTokenProps(selection.accountId, selection.bucketName),
  );
  for (const props of [
    node.resource?.Props,
    node.props,
    node.state?.props,
    node.state?.old?.props,
  ].filter(Boolean)) {
    if (JSON.stringify(props) !== expected)
      throw new Error(
        "AttachmentSigningToken plan identity is outside the exact allowlist.",
      );
  }
  const attr = node.state?.attr ?? node.state?.old?.attr;
  if (attr && attr.accountId !== selection.accountId)
    throw new Error(
      "Persisted AttachmentSigningToken identity is outside the exact allowlist.",
    );
};

/**
 * The Worker logs token: exactly one allow policy, Workers Observability
 * read on this deployment's account. Nothing broader is ever minted.
 */
const assertExactWorkerLogsTokenIdentity = (node, selection) => {
  const expected = JSON.stringify(
    workerLogsTokenProps(selection.accountId, selection.workerName),
  );
  for (const props of [
    node.resource?.Props,
    node.props,
    node.state?.props,
    node.state?.old?.props,
  ].filter(Boolean)) {
    if (JSON.stringify(props) !== expected)
      throw new Error(
        "WorkerLogsToken plan identity is outside the exact allowlist.",
      );
  }
  const attr = node.state?.attr ?? node.state?.old?.attr;
  if (attr && attr.accountId !== selection.accountId)
    throw new Error(
      "Persisted WorkerLogsToken identity is outside the exact allowlist.",
    );
};

/**
 * Huddle's token: exactly one allow policy, Realtime Admin on this
 * deployment's account. Nothing broader is ever minted.
 */
const assertExactHuddleTokenIdentity = (node, selection) => {
  const expected = JSON.stringify(
    realtimeKitTokenProps(selection.accountId, selection.workerName),
  );
  for (const props of [
    node.resource?.Props,
    node.props,
    node.state?.props,
    node.state?.old?.props,
  ].filter(Boolean)) {
    if (JSON.stringify(props) !== expected)
      throw new Error(
        "HuddleToken plan identity is outside the exact allowlist.",
      );
  }
  const attr = node.state?.attr ?? node.state?.old?.attr;
  if (attr && attr.accountId !== selection.accountId)
    throw new Error(
      "Persisted HuddleToken identity is outside the exact allowlist.",
    );
};

const assertExactTurnstileIdentity = (node, selection) => {
  const expectedProps = {
    domains: [selection.domain],
    mode: "managed",
    name: `dx access · ${selection.domain}`,
  };
  for (const props of [
    node.resource?.Props,
    node.props,
    node.state?.props,
    node.state?.old?.props,
  ].filter(Boolean)) {
    if (
      !exactKeys(props, ["domains", "mode", "name"]) ||
      JSON.stringify(props.domains) !== JSON.stringify(expectedProps.domains) ||
      props.mode !== expectedProps.mode ||
      props.name !== expectedProps.name
    )
      throw new Error(
        "AccessTurnstile plan identity is outside the exact allowlist.",
      );
  }
  const attr = node.state?.attr ?? node.state?.old?.attr;
  // A failed create (for example at the account widget cap) leaves state
  // without attributes; destroying that never-created widget is safe.
  if (
    node.state &&
    node.action !== "create" &&
    node.action !== "delete" &&
    !attr
  )
    throw new Error("Persisted AccessTurnstile identity is incomplete.");
  if (
    attr &&
    (!exactKeys(attr, [
      "accountId",
      "botFightMode",
      "clearanceLevel",
      "createdOn",
      "domains",
      "ephemeralId",
      "mode",
      "modifiedOn",
      "name",
      "offlabel",
      "region",
      "secret",
      "sitekey",
    ]) ||
      attr.accountId !== selection.accountId ||
      attr.name !== expectedProps.name ||
      JSON.stringify(attr.domains) !== JSON.stringify(expectedProps.domains) ||
      attr.mode !== expectedProps.mode ||
      attr.region !== "world" ||
      typeof attr.sitekey !== "string" ||
      attr.sitekey.length === 0 ||
      attr.secret === undefined)
  )
    throw new Error(
      "Persisted AccessTurnstile identity is outside the exact allowlist.",
    );
};

// Read replication (#1386) is an in-place setting; state from before has none.
const isExactDatabaseProps = (props) =>
  exactKeys(props, ["migrations", "name"]) ||
  (exactKeys(props, ["migrations", "name", "readReplication"]) &&
    exactKeys(props.readReplication, ["mode"]) &&
    ["auto", "disabled"].includes(props.readReplication.mode));

const exactKeys = (value, keys) =>
  value !== null &&
  typeof value === "object" &&
  JSON.stringify(Object.keys(value).sort()) ===
    JSON.stringify([...keys].sort());

const assertCompletePropRepresentations = (node, operation, id) => {
  const requiresEvaluated =
    operation === "deploy" &&
    (node.action === "create" ||
      node.action === "update" ||
      node.action === "adopted");
  if (
    node.resource?.Props === undefined ||
    (requiresEvaluated && node.props === undefined) ||
    (!requiresEvaluated && node.props !== undefined) ||
    (node.state !== undefined && node.state.props === undefined) ||
    (node.state?.old !== undefined && node.state.old?.props === undefined)
  )
    throw new Error(`${id} Plan prop representations are incomplete.`);
};

const dependsExactlyOn = (value, id, property) =>
  Output.isPropExpr(value) &&
  value.identifier === property &&
  JSON.stringify(Object.keys(Output.upstreamAny(value)).sort()) ===
    JSON.stringify([id]);

// The map must hand Verify the Worker's ID itself, not a constant or the hash.
const yieldsWorkerId = (map) => {
  const workerId = Symbol("workerId");
  try {
    return map([workerId, Symbol("hash")]) === workerId;
  } catch {
    return false;
  }
};

// Verify's Worker ID, carried with the Worker's hash: Alchemy resolves the ID
// before an update deploys the Worker, and only the hash waits for it.
const dependsOnDeployedWorkerId = (value) =>
  Output.isApplyExpr(value) &&
  Output.isAllExpr(value.expr) &&
  value.expr.outs.length === 2 &&
  dependsExactlyOn(value.expr.outs[0], "Worker", "workerId") &&
  dependsExactlyOn(value.expr.outs[1], "Worker", "hash") &&
  yieldsWorkerId(value.f);

const deploymentLabel = (selection, revision) =>
  selection.target === "staging"
    ? `Staging · ${revision.slice(0, 12)}`
    : selection.target === "selfhost"
      ? `Self-host · ${selection.stage.slice("selfhost-".length)} · ${revision.slice(0, 12)}`
      : `Branch preview · ${selection.branch} · ${revision.slice(0, 12)}`;

const dependsOnlyOn = (value, id) =>
  Output.isExpr(value) &&
  JSON.stringify(Object.keys(Output.upstreamAny(value)).sort()) ===
    JSON.stringify([id]);

const assertCommandEnvelope = (props, id) => {
  if (
    !exactKeys(props, ["command", "cwd", "env", "memo", "timeout"]) ||
    props.cwd !== "." ||
    props.memo !== false ||
    props.timeout !== "3 minutes"
  )
    throw new Error(`${id} command plan is outside the exact allowlist.`);
};

const assertBootstrapCommand = (props, role, selection, context) => {
  assertCommandEnvelope(props, "Bootstrap");
  const databaseId = props.env?.DX_BOOTSTRAP_DATABASE_ID;
  const credentialsFile = props.env?.DX_BOOTSTRAP_CREDENTIALS_FILE;
  const repository = props.env?.DX_BOOTSTRAP_REPOSITORY;
  const runnerProfileId = props.env?.DX_BOOTSTRAP_RUNNER_PROFILE_ID;
  const expectedCredentialsFile = `.dx/alchemy/${selection.stage}/credentials.json`;
  const creating = role === "creating";
  if (selection.target === "selfhost") {
    const password = props.env?.DX_BOOTSTRAP_ADMIN_PASSWORD;
    if (
      props.command !== "node scripts/bootstrap-deployment.mjs" ||
      !exactKeys(props.env, [
        "DX_BOOTSTRAP_ADMIN_EMAIL",
        "DX_BOOTSTRAP_ADMIN_PASSWORD",
        "DX_BOOTSTRAP_ADMIN_PASSWORD_RESET",
        ...(creating ? [] : ["DX_BOOTSTRAP_DATABASE_ID"]),
        "DX_BOOTSTRAP_RUNNER_PROFILE_ID",
        "DX_BOOTSTRAP_STAGE",
      ]) ||
      props.env.DX_BOOTSTRAP_ADMIN_EMAIL !== selection.adminEmail ||
      (props.env.DX_BOOTSTRAP_ADMIN_PASSWORD_RESET !== "false" &&
        props.env.DX_BOOTSTRAP_ADMIN_PASSWORD_RESET !== "true") ||
      props.env.DX_BOOTSTRAP_RUNNER_PROFILE_ID !==
        defaultOrbProfileId(selection.orbProviders) ||
      props.env.DX_BOOTSTRAP_STAGE !== selection.stage ||
      (role === "desired" && !dependsOnlyOn(password, "AdminPassword")) ||
      (!creating &&
        (role === "desired"
          ? !dependsExactlyOn(databaseId, "Database", "databaseId")
          : role === "evaluated"
            ? !(
                context.databaseIds.has(databaseId) ||
                dependsExactlyOn(databaseId, "Database", "databaseId")
              )
            : !context.databaseIds.has(databaseId)))
    )
      throw new Error("Bootstrap command plan is outside the exact allowlist.");
    return;
  }
  const bootstrapEnvKeys = creating
    ? ["DX_BOOTSTRAP_CREDENTIALS_FILE", "DX_BOOTSTRAP_REPOSITORY"]
    : [
        "DX_BOOTSTRAP_CREDENTIALS_FILE",
        "DX_BOOTSTRAP_DATABASE_ID",
        "DX_BOOTSTRAP_REPOSITORY",
      ];
  const hasAcceptedBootstrapEnvironment =
    exactKeys(props.env, bootstrapEnvKeys) ||
    (bootstrapRunnerProfileIds.has(runnerProfileId) &&
      (role === "persisted" ||
        role === "prior" ||
        runnerProfileId ===
          defaultOrbProfileId(selection.orbProviders, selection.target)) &&
      exactKeys(props.env, [
        ...bootstrapEnvKeys,
        "DX_BOOTSTRAP_RUNNER_PROFILE_ID",
      ]));
  if (
    props.command !== "node scripts/bootstrap-deployment.mjs" ||
    !hasAcceptedBootstrapEnvironment ||
    repository !== JSON.stringify(hostedPolicy().bootstrapRepository) ||
    !(
      credentialsFile === expectedCredentialsFile ||
      (role === "persisted" &&
        typeof credentialsFile === "string" &&
        isAbsolute(credentialsFile) &&
        normalize(credentialsFile) === credentialsFile &&
        credentialsFile.endsWith(`/${expectedCredentialsFile}`))
    ) ||
    (!creating &&
      (role === "desired"
        ? !dependsExactlyOn(databaseId, "Database", "databaseId")
        : role === "evaluated"
          ? !(
              context.databaseIds.has(databaseId) ||
              dependsExactlyOn(databaseId, "Database", "databaseId")
            )
          : !context.databaseIds.has(databaseId)))
  )
    throw new Error("Bootstrap command plan is outside the exact allowlist.");
};

const validPersistedVerifyIdentity = (props, selection) => {
  const revision = props.env?.DX_PREVIEW_REVISION;
  return (
    typeof revision === "string" &&
    /^[a-f0-9]{40}$/.test(revision) &&
    props.env.DX_PREVIEW_DEPLOYMENT_LABEL ===
      deploymentLabel(selection, revision) &&
    props.env.DX_PREVIEW_STAGE === selection.stage &&
    props.env.DX_PREVIEW_PROOF_FILE ===
      `.dx/alchemy/${selection.stage}/proof.json` &&
    typeof props.env.DX_PREVIEW_E2B_TEMPLATE_BUILD_ID === "string" &&
    props.env.DX_PREVIEW_E2B_TEMPLATE_BUILD_ID.length > 0 &&
    props.env.DX_PREVIEW_E2B_TEMPLATE_BUILD_ID.length <= 256 &&
    /^[a-f0-9]{64}$/.test(props.env.DX_PREVIEW_DXD_CHECKSUM ?? "")
  );
};

const validPersistedVerifyLabel = (label, selection) => {
  if (typeof label !== "string") return false;
  if (selection.target === "staging")
    return /^Staging · [a-f0-9]{12}$/.test(label);
  if (selection.target === "selfhost")
    return /^Self-host · [a-z0-9-]+ · [a-f0-9]{12}$/.test(label);
  const prefix = `Branch preview · ${selection.branch} · `;
  return (
    label.length === prefix.length + 12 &&
    label.startsWith(prefix) &&
    /^[a-f0-9]{12}$/.test(label.slice(-12))
  );
};

const assertVerifyCommand = (props, role, selection, context) => {
  assertCommandEnvelope(props, "Verify");
  const workerId = props.env?.DX_PREVIEW_WORKER_ID;
  const bootstrapReady = props.env?.DX_PREVIEW_BOOTSTRAP;
  const creating = role === "creating";
  const legacy = props.env?.DX_PREVIEW_PROOF_FILE !== undefined;
  const packagedDxd = props.env?.DX_PREVIEW_DXD_SHA256;
  const expectsCurrentPackagedDxd =
    selection.target !== "staging" &&
    (role === "desired" || role === "evaluated");
  const invalidPackagedDxd = expectsCurrentPackagedDxd
    ? packagedDxd !== selection.dxdChecksum
    : selection.target !== "staging" && role === "creating"
      ? !/^[a-f0-9]{64}$/.test(packagedDxd ?? "")
      : packagedDxd !== undefined && !/^[a-f0-9]{64}$/.test(packagedDxd);
  if (
    props.command !== "node scripts/verify-alchemy-preview.mjs" ||
    !exactKeys(props.env, [
      ...(creating ? [] : ["DX_PREVIEW_BOOTSTRAP"]),
      "DX_PREVIEW_DEPLOYMENT_LABEL",
      ...(packagedDxd === undefined ? [] : ["DX_PREVIEW_DXD_SHA256"]),
      ...(legacy
        ? [
            "DX_PREVIEW_DXD_CHECKSUM",
            "DX_PREVIEW_E2B_TEMPLATE_BUILD_ID",
            "DX_PREVIEW_PROOF_FILE",
            "DX_PREVIEW_REVISION",
            "DX_PREVIEW_STAGE",
          ]
        : []),
      "DX_PREVIEW_URL",
      ...(creating ? [] : ["DX_PREVIEW_WORKER_ID"]),
    ]) ||
    props.env.DX_PREVIEW_URL !== selection.origin ||
    invalidPackagedDxd ||
    (role === "desired" &&
      (!dependsOnDeployedWorkerId(workerId) ||
        !dependsOnlyOn(bootstrapReady, "Bootstrap"))) ||
    (role === "evaluated" &&
      (!(
        context.workerIds.has(workerId) || dependsOnDeployedWorkerId(workerId)
      ) ||
        !(
          (bootstrapReady === "ready" && context.commandIds.has("Bootstrap")) ||
          dependsOnlyOn(bootstrapReady, "Bootstrap")
        ))) ||
    (role === "persisted" &&
      (!context.workerIds.has(workerId) ||
        bootstrapReady !== "ready" ||
        !context.commandIds.has("Bootstrap"))) ||
    (role === "persisted" || creating
      ? legacy
        ? !validPersistedVerifyIdentity(props, selection)
        : !validPersistedVerifyLabel(
            props.env.DX_PREVIEW_DEPLOYMENT_LABEL,
            selection,
          )
      : props.env.DX_PREVIEW_DEPLOYMENT_LABEL !== selection.deploymentLabel)
  )
    throw new Error("Verify command plan is outside the exact allowlist.");
};

const assertExactCommandIdentity = (
  node,
  operation,
  selection,
  id,
  context,
) => {
  const validate =
    id === "Bootstrap" ? assertBootstrapCommand : assertVerifyCommand;
  const desired = node.resource?.Props;
  const evaluated = node.props;
  const interruptedCreate = node.state?.status === "creating";
  if (
    interruptedCreate &&
    (node.state.old !== undefined ||
      node.state.attr !== undefined ||
      !(
        (operation === "deploy" && node.action === "create") ||
        (operation === "destroy" && node.action === "delete")
      ))
  )
    throw new Error(`${id} command plan is outside the exact allowlist.`);
  if (desired === undefined)
    throw new Error(`${id} command plan is outside the exact allowlist.`);
  if (operation === "deploy") {
    validate(desired, "desired", selection, context);
    if (node.action === "noop") {
      if (evaluated !== undefined)
        throw new Error(`${id} command plan is outside the exact allowlist.`);
    } else {
      if (evaluated === undefined)
        throw new Error(`${id} command plan is outside the exact allowlist.`);
      validate(evaluated, "evaluated", selection, context);
    }
  } else {
    if (evaluated !== undefined)
      throw new Error(`${id} command plan is outside the exact allowlist.`);
    validate(
      desired,
      interruptedCreate ? "creating" : "persisted",
      selection,
      context,
    );
  }
  if (node.state?.props !== undefined)
    validate(
      node.state.props,
      interruptedCreate ? "creating" : "persisted",
      selection,
      context,
    );
  if (node.state?.old?.props !== undefined)
    validate(node.state.old.props, "persisted", selection, context);
};

const assertRetiredRandomDeletion = (fqn, node) => {
  const id = node.resource?.LogicalId ?? node.state?.logicalId;
  const state = node.state;
  if (
    !retiredRandomResourceIds.has(fqn) ||
    id !== fqn ||
    node.resource?.FQN !== fqn ||
    node.resource?.Type !== "Alchemy.Random" ||
    node.action !== "delete" ||
    node.mode !== undefined ||
    node.bindings.length !== 0 ||
    !exactKeys(node.resource.Props, []) ||
    node.props !== undefined ||
    state?.fqn !== fqn ||
    state.logicalId !== fqn ||
    state.resourceType !== "Alchemy.Random" ||
    state.status !== "created" ||
    state.old !== undefined ||
    !exactKeys(state.props, []) ||
    !exactKeys(state.attr, ["text"]) ||
    state.attr.text === undefined
  )
    throw new Error("Alchemy plan selected an unapproved retired resource.");
};

const isRetiredWorkerBindingDeletion = (binding) => {
  const expectedType = retiredWorkerBindings.get(binding.sid);
  const bindings = binding.data?.bindings;
  return (
    binding.action === "delete" &&
    expectedType !== undefined &&
    Array.isArray(bindings) &&
    bindings.length === 1 &&
    bindings[0]?.name === binding.sid &&
    bindings[0]?.type === expectedType
  );
};

const droppedBranchBindingTypes = new Set(["plain_text", "secret_text"]);

/**
 * A branch preview is deployed from the PR workflow and from Orbs, whose
 * environments set different optional variables and secrets; a deploy may
 * remove a text or secret binding that its own configuration no longer sets.
 * Staging drops one only when the operator names it for that run in
 * DX_DEPLOYMENT_DROP_BINDINGS; self-hosted deploys never drop one.
 */
const isDroppedBranchBinding = (binding, node, selection) => {
  const bindings = binding.data?.bindings;
  return (
    (selection.target === "branch" ||
      (selection.target === "staging" &&
        (selection.droppedBindings ?? []).includes(binding.sid))) &&
    binding.action === "delete" &&
    typeof binding.sid === "string" &&
    !Object.hasOwn(node.resource?.Props?.env ?? {}, binding.sid) &&
    Array.isArray(bindings) &&
    bindings.length === 1 &&
    bindings[0]?.name === binding.sid &&
    droppedBranchBindingTypes.has(bindings[0]?.type)
  );
};

const assertRetiredWorkerBindingCoverage = (node) => {
  const historicalNames = new Set(
    [node.state?.props, node.state?.old?.props]
      .flatMap((props) => Object.keys(props?.env ?? {}))
      .filter((name) => retiredWorkerBindings.has(name)),
  );
  const deletedNames = node.bindings
    .filter(
      (binding) =>
        binding.action === "delete" && retiredWorkerBindings.has(binding.sid),
    )
    .map(({ sid }) => sid);
  if (
    new Set(deletedNames).size !== deletedNames.length ||
    JSON.stringify([...historicalNames].sort()) !==
      JSON.stringify([...deletedNames].sort())
  )
    throw new Error(
      "Retired Worker binding deletions do not match historical state.",
    );
};

const validateResourceNode = (fqn, node, operation, selection, context) => {
  if (retiredRandomResourceIds.has(fqn)) {
    assertRetiredRandomDeletion(fqn, node);
    return;
  }
  const id = node.resource?.LogicalId ?? node.state?.logicalId;
  const type = node.resource?.Type ?? node.state?.resourceType;
  const nodeFqn = node.resource?.FQN ?? node.state?.fqn;
  // Alchemy keeps the DMARC record on the zone when the stage drops it
  // (alchemy.run.ts retains it): it forgets the record, deleting nothing.
  const dmarcOrphaned = id === "MailDmarc" && node.action === "orphaned";
  // Turning the Mail off deletes its resources, on a deploy or a destroy.
  const mailRemoval =
    selection.mail === undefined &&
    mailResourceTypes.has(id) &&
    (node.action === "delete" || dmarcOrphaned);
  // Removing an Orb provider on purpose deletes its resources on a deploy.
  const orbRemoval =
    operation === "deploy" &&
    selection.orbRemoval === true &&
    orbRemovalResourceTypes(selection).has(id) &&
    node.action === "delete";
  if (
    !id ||
    fqn !== id ||
    nodeFqn !== id ||
    (mailRemoval
      ? mailResourceTypes.get(id)
      : orbRemoval
        ? orbRemovalResourceTypes(selection).get(id)
        : deploymentResourceTypes(selection).get(id)) !== type
  )
    throw new Error(`Alchemy plan selected an unapproved resource: ${id}.`);
  if (cloudflareResourceIds.has(id) && node.mode !== "live")
    throw new Error(`Alchemy plan selected a non-live provider for ${id}.`);
  if (
    (id === "AccessTurnstile" ||
      id === "AttachmentSigningToken" ||
      id === "WorkerLogsToken" ||
      id === "HuddleToken" ||
      id === "PortalDns") &&
    node.mode !== undefined
  )
    throw new Error(
      `Alchemy plan selected an unexpected provider mode for ${id}.`,
    );

  // alchemy.run.ts adopts a DMARC record already on the mail zone: Alchemy
  // takes it over, then writes the Mail's record (checked below).
  const allowedActions =
    operation === "deploy" && !mailRemoval && !orbRemoval
      ? new Set(
          id === "MailDmarc" && selection.mail !== undefined
            ? ["create", "update", "noop", "adopted"]
            : ["create", "update", "noop"],
        )
      : new Set(
          id === "MailDmarc"
            ? ["delete", "noop", "orphaned"]
            : ["delete", "noop"],
        );
  // A removed provider's resource is checked as a destroy checks it.
  const identityOperation = orbRemoval ? "destroy" : operation;
  if (!allowedActions.has(node.action))
    throw new Error(`${operation} rejects ${node.action} for ${id}.`);
  if (
    node.bindings.some(
      (binding) =>
        !allowedActions.has(binding.action) &&
        !(
          operation === "deploy" &&
          id === "Worker" &&
          (isRetiredWorkerBindingDeletion(binding) ||
            isOrbRemovalWorkerBindingDeletion(binding, selection) ||
            isDroppedBranchBinding(binding, node, selection))
        ),
    )
  )
    throw new Error(`${operation} rejects a binding action for ${id}.`);
  assertCompletePropRepresentations(node, operation, id);

  if (mailResourceTypes.has(id))
    assertExactMailIdentity(node, operation, selection, id);
  // The zone keeps its DMARC record when a stage is destroyed or turns mail
  // off: branch previews share one mail zone, and `p=reject` stays right for
  // a zone nobody else sends from.
  if (
    id === "MailDmarc" &&
    operation === "deploy" &&
    !mailRemoval &&
    node.resource?.RemovalPolicy !== "retain"
  )
    throw new Error("MailDmarc must keep its record when the stage drops it.");
  if (id === "Worker") {
    assertExactWorkerIdentity(node, operation, selection);
    assertWorkerMailBindings(node, operation, selection);
  }
  if (id === "DaemonIngress")
    assertExactDaemonIngressIdentity(node, operation, selection);
  if (id === "PortalWorker")
    assertExactPortalIdentity(
      node,
      operation,
      selection,
      validatePortalWorkerProps,
    );
  if (id === "PortalDns")
    assertExactPortalIdentity(
      node,
      operation,
      selection,
      validatePortalDnsProps,
    );
  if (
    id === "BetterAuthSecret" ||
    id === "ConfigEncryptionKey" ||
    id === "PushVapidKey" ||
    id === "WorkloadIdentitySigningKey"
  )
    assertExactRandomIdentity(node, operation, id);
  if (
    id === "AdminPassword" ||
    id === "BitbucketOAuthSecret" ||
    id === "E2BApiKey" ||
    id === "GitHubAppSecret" ||
    id === "SarvamApiKey" ||
    id === "BoatApiKey" ||
    id === "HuddleApiToken" ||
    id === "BugReportDestinationKey" ||
    id === "BugReportIntakeSecret"
  )
    assertExactHeldSecretIdentity(node, identityOperation, id);
  if (id === "E2BProfiles")
    assertExactE2BProfilesIdentity(node, identityOperation, selection);
  if (id === "OrbContainers")
    assertExactOrbContainersIdentity(
      node,
      identityOperation,
      selection,
      context,
    );
  if (id === "Database" || id === "Storage")
    assertExactStorageIdentity(node, selection, id, operation);
  if (id === "AccessTurnstile") assertExactTurnstileIdentity(node, selection);
  if (id === "AttachmentSigningToken")
    assertExactAttachmentSigningTokenIdentity(node, selection);
  if (id === "WorkerLogsToken")
    assertExactWorkerLogsTokenIdentity(node, selection);
  if (id === "HuddleToken") assertExactHuddleTokenIdentity(node, selection);
  if (id === "Bootstrap" || id === "Verify")
    assertExactCommandIdentity(node, operation, selection, id, context);
};

export const validateAlchemyPlan = (plan, operation, selection) => {
  if (!new Set(["deploy", "destroy"]).has(operation))
    throw new Error("Unknown Alchemy operation; no write is safe.");
  const deployResourceIds = Object.keys(plan.resources).sort();
  const expectedDeployResourceIds = [
    ...deploymentResourceTypes(selection).keys(),
  ].sort();
  const deletionIds = Object.keys(plan.deletions);
  if (
    selection.portals === undefined &&
    deletionIds.some((id) => portalResourceIds.has(id))
  )
    throw new Error(
      operation === "deploy"
        ? "This stage serves Portals; deploy it with the DX_DEPLOYMENT_PORTAL_DOMAIN and DX_DEPLOYMENT_PORTAL_ZONE_ID it was deployed with (turning Portals off needs a destroy)."
        : "This stage serves Portals; destroy it with the DX_DEPLOYMENT_PORTAL_DOMAIN and DX_DEPLOYMENT_PORTAL_ZONE_ID it was deployed with.",
    );
  // A deploy without a mail domain would delete a stage's Mail setup:
  // only when the operator turned mail off on purpose.
  if (
    operation === "deploy" &&
    selection.mail === undefined &&
    selection.mailRemoval !== true &&
    deletionIds.some((id) => mailResourceTypes.has(id))
  )
    throw new Error(
      "This stage runs the dx Mail; deploy it with its mail domain, or turn mail off on purpose: pnpm dx:deploy -- --mail for a self-host, or DX_DEPLOYMENT_MAIL_OFF=1.",
    );
  // Removing an Orb provider deletes its resources: only on purpose.
  if (
    operation === "deploy" &&
    selection.orbRemoval !== true &&
    deletionIds.some((id) => orbRemovalResourceTypes(selection).has(id))
  )
    throw new Error(
      `This deploy would remove Orb provider resources (${deletionIds
        .filter((id) => orbRemovalResourceTypes(selection).has(id))
        .join(
          ", ",
        )}), and with them every Orb on that provider: remove them on purpose with DX_DEPLOYMENT_ORB_REMOVAL=1, or deploy with the Orb providers the stage has.`,
    );
  const onlyRetiredRandomDeletions = deletionIds.every(
    (id) =>
      retiredRandomResourceIds.has(id) ||
      (selection.mail === undefined && mailResourceTypes.has(id)) ||
      (selection.orbRemoval === true &&
        orbRemovalResourceTypes(selection).has(id)),
  );
  if (
    plan.defaultMode !== "live" ||
    Boolean(plan.destroy) !== (operation === "destroy") ||
    Object.keys(plan.actions).length !== 0 ||
    Object.keys(plan.actionDeletions).length !== 0 ||
    (operation === "deploy" && !onlyRetiredRandomDeletions) ||
    (operation === "deploy" &&
      JSON.stringify(deployResourceIds) !==
        JSON.stringify(expectedDeployResourceIds)) ||
    (operation === "destroy" && Object.keys(plan.resources).length !== 0)
  )
    throw new Error("Alchemy plan shape or provider mode is not approved.");

  const nodes = [
    ...Object.entries(plan.resources),
    ...Object.entries(plan.deletions),
  ];
  const databaseNode =
    operation === "deploy" ? plan.resources.Database : plan.deletions.Database;
  const workerNode =
    operation === "deploy" ? plan.resources.Worker : plan.deletions.Worker;
  if (operation === "deploy") assertRetiredWorkerBindingCoverage(workerNode);
  const context = {
    databaseIds: new Set(
      [
        ...(operation === "deploy" ? [selection.databaseId] : []),
        databaseNode?.state?.attr?.databaseId,
        databaseNode?.state?.old?.attr?.databaseId,
      ].filter(Boolean),
    ),
    workerIds: new Set(
      [
        workerNode?.state?.attr?.workerId,
        workerNode?.state?.old?.attr?.workerId,
      ].filter(Boolean),
    ),
    commandIds: new Set(
      Object.keys(
        operation === "deploy" ? plan.resources : plan.deletions,
      ).filter((id) => id === "Bootstrap" || id === "Verify"),
    ),
  };
  for (const [fqn, node] of nodes)
    validateResourceNode(fqn, node, operation, selection, context);
  return plan;
};

export const applyValidatedAlchemyPlan = ({
  apply,
  operation,
  plan,
  selection,
}) => {
  validateAlchemyPlan(plan, operation, selection);
  return apply(plan);
};

export const prepareDeploymentPackage = ({ buildPackage, operation }) => {
  if (operation === "deploy") buildPackage();
};

export const securePrivateDeploymentState = (privateRoot) => {
  const directory = resolve(privateRoot);
  const parent = resolve(directory, "..");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(parent, 0o700);
  chmodSync(directory, 0o700);
};

export const isolatedDeploymentBuildEnvironment = (inherited) =>
  Object.fromEntries(
    Object.entries(inherited).filter(([name]) => {
      return deploymentBuildEnvironmentNames.has(name);
    }),
  );

export const assertPostApplyVerification = ({ error, status }) => {
  if (error || status !== 0)
    throw new Error(
      "Deployment verification failed after provider writes; the stage outcome may be uncertain. Inspect the recorded stage before any retry or cleanup.",
      error ? { cause: error } : undefined,
    );
};

/**
 * What a self-host deployment manages besides its fixed resources. Turnstile
 * protects magic-link requests, so only magic link creates it; notification
 * email needs only the sender. Attachments are signed directly to R2 with a
 * bucket-scoped token that only an API token can mint, so a deployment that
 * records Alchemy's browser login signs with the R2 API token its operator
 * supplies instead, even on the one deploy that switches with a token and
 * removes what browser login cannot manage.
 */
export const selfhostDeploymentShape = ({
  signIn,
  credentials,
  cloudflareAuth,
}) => ({
  attachmentSigning:
    credentials === "api-token" && cloudflareAuth !== "alchemy-oauth"
      ? "token"
      : "operator",
  turnstile: signIn.providers.includes("magic-link"),
});

export const isolatedAlchemyEnvironment = (inherited, deployment) => ({
  ...Object.fromEntries(
    Object.entries(inherited).filter(
      ([name]) =>
        !name.startsWith("ALCHEMY_") &&
        !name.startsWith("DX_GITHUB_STAGING_") &&
        !new Set([
          "CLOUDFLARE_ACCOUNT_ID",
          "CLOUDFLARE_API_KEY",
          "CLOUDFLARE_API_TOKEN",
          "CLOUDFLARE_EMAIL",
          "DX_ADMIN_PASSWORD",
          "DX_ADMIN_PASSWORD_RESET",
          "DX_ATTACHMENT_R2_CREDENTIALS",
          "DX_INTEGRATION_GITHUB_APP",
          "DX_INTEGRATION_BITBUCKET_OAUTH",
          // The runner forwards validated Portal and mail settings itself.
          "DX_DEPLOYMENT_MAIL_DOMAIN",
          "DX_DEPLOYMENT_MAIL_OFF",
          "DX_DEPLOYMENT_ORB_REMOVAL",
          "DX_DEPLOYMENT_MAIL_ZONE_ID",
          "DX_DEPLOYMENT_PORTAL_DOMAIN",
          "DX_DEPLOYMENT_PORTAL_WORKER_NAME",
          "DX_DEPLOYMENT_PORTAL_ZONE_ID",
          "DX_DEPLOYMENT_REVIEWER_EMAIL",
          "DX_DEPLOYMENT_REVIEWER_PASSWORD",
          "DX_STAGING_TEST_PASSWORD",
          "DX_STAGING_TEST_USERNAME",
          "DX_E2B_API_KEY",
          "E2B_API_KEY",
          "HOME",
          "SARVAM_API_KEY",
          "EXA_API_KEY",
          "BOAT_API_KEY",
          "AGENT37_API_KEY",
          "DX_DEPLOYMENT_ADMIN_EMAILS",
          "DX_DEPLOYMENT_PRIVATE_CONFIG",
          // The runner forwards the validated reader list itself.
          "DX_BUG_REPORT_READERS",
          // And bug report forwarding's settings, for the target.
          "DX_BUG_REPORT_DESTINATION",
          "DX_BUG_REPORT_DESTINATION_KEY",
          "DX_BUG_REPORT_INTAKE_SECRET",
          "USERPROFILE",
          "XDG_CONFIG_HOME",
        ]).has(name),
    ),
  ),
  ALCHEMY_PROFILE: deployment.profile ?? "dx-deployment",
  ALCHEMY_TELEMETRY_DISABLED: "1",
  CLOUDFLARE_ACCOUNT_ID: deployment.accountId,
  ...(deployment.apiToken === undefined
    ? {}
    : { CLOUDFLARE_API_TOKEN: deployment.apiToken }),
  // Docker still needs the operator's own setup (deploy/orb/containers.mjs).
  ...(inherited.HOME === undefined ? {} : { DX_OPERATOR_HOME: inherited.HOME }),
  HOME: deployment.authHome,
  USERPROFILE: deployment.authHome,
  XDG_CONFIG_HOME: `${deployment.authHome}/.config`,
});

/**
 * Gives Alchemy an empty `dx-deployment` profile in the isolated home.
 * Alchemy 2.0.0-beta.83 reads environment credentials ahead of any profile,
 * so the profile holds no provider; it only has to exist.
 */
export const writeDeploymentAlchemyProfile = (authHome) => {
  const alchemyDirectory = resolve(authHome, ".alchemy");
  const profileDirectory = resolve(alchemyDirectory, "profiles/dx-deployment");
  mkdirSync(profileDirectory, { recursive: true, mode: 0o700 });
  for (const directory of [
    authHome,
    alchemyDirectory,
    resolve(alchemyDirectory, "profiles"),
    profileDirectory,
  ])
    chmodSync(directory, 0o700);
};
