import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import {
  assertDockerReady,
  orbDockerEnvironment,
} from "../deploy/orb/containers.mjs";
import {
  adminCredentialPath,
  writeAdminCredentialFile,
} from "../deploy/selfhost/admin-credentials.mjs";
import {
  ALCHEMY_CLI,
  alchemyCloudflareConnected,
  loadAlchemyCloudflareAuth,
  runAlchemyCli,
} from "../deploy/selfhost/cloudflare-auth.mjs";
import { pluginObjectsSwitch } from "../deploy/selfhost/config.mjs";
import {
  downloadDxdRelease,
  downloadRunnerRelease,
  loadDxdRelease,
  verifyDxdBytes,
} from "../deploy/selfhost/dxd-release.mjs";
import {
  mailDomainProblem,
  mailDomainTradeoffs,
  preflightMailZone,
} from "../deploy/selfhost/mail.mjs";
import { preflightPortalZone } from "../deploy/selfhost/portals.mjs";
import { assertToolchain } from "../deploy/selfhost/toolchain.mjs";
import {
  assertCleanRevision,
  assertDeploymentAccount,
  assertDxdChecksum,
  assertPostApplyVerification,
  assertRequestedStage,
  configureHostedDeploymentPolicy,
  daemonIngressWorkerName,
  deploymentBitbucketOAuth,
  deploymentGitHubApp,
  deploymentGitStatusArguments,
  deploymentPortals,
  deploymentSelection,
  e2bApiKeyFromEnvironment,
  isolatedAlchemyEnvironment,
  isolatedDeploymentBuildEnvironment,
  loadSelfhostConfig,
  orbProvidersValue,
  orbWorkerName,
  parseDeploymentRevisionArgument,
  parseOrbProviders,
  portalWorkerName,
  prepareDeploymentCredentials,
  prepareDeploymentPackage,
  reconcileDeploymentMigrationAliases,
  resolveCloudflareDatabaseId,
  resourceName,
  securePrivateDeploymentState,
  selfhostDeploymentShape,
  selfhostStage,
  writeDeploymentAlchemyProfile,
} from "./alchemy-deployment.mjs";
import { alchemyStage } from "./alchemy-stage.mjs";
import { operatorR2Credentials } from "./attachment-deployment.mjs";
import { buildTarget, GUEST_TARGET } from "./build-dxd.mjs";
import { loadMigrationManifest } from "./migration-manifest.mjs";
import {
  fetchPinnedDesktop,
  fetchPinnedMacApp,
  fetchPinnedVoxl,
} from "./runner-voxl.mjs";

const workspaceRoot = resolve(import.meta.dirname, "..");
const operation = process.argv[2];
const target = process.argv[3] ?? "branch";
const hostedPolicy =
  target === "selfhost"
    ? undefined
    : JSON.parse(required("DX_PRIVATE_DEPLOYMENT_POLICY"));
if (hostedPolicy !== undefined) configureHostedDeploymentPolicy(hostedPolicy);
const selectedStagingRevision = parseDeploymentRevisionArgument(
  process.argv.slice(4),
);
if (!new Set(["deploy", "destroy"]).has(operation))
  throw new Error(
    "Usage: run-alchemy-deployment.mjs <deploy|destroy> [branch|staging|selfhost] [revision]",
  );
if (!new Set(["branch", "staging", "selfhost"]).has(target))
  throw new Error("Deployment target must be branch, staging, or selfhost.");
// A self-host deploys with whatever Node.js and pnpm its machine has; name a
// mismatch in one line before anything installs or builds.
if (target === "selfhost") assertToolchain();
if (
  target === "selfhost" &&
  operation === "deploy" &&
  process.env.DX_DEPLOY_APPROVE !== "1"
)
  throw new Error(
    "Self-host apply requires DX_DEPLOY_APPROVE=1 after reviewing the noninteractive inputs.",
  );

const deploymentBuildEnvironment = isolatedDeploymentBuildEnvironment(
  process.env,
);

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}
const git = (...args) =>
  execFileSync("git", args, {
    cwd: workspaceRoot,
    encoding: "utf8",
  }).trim();

const gitStatus = git(
  ...deploymentGitStatusArguments({
    environment: process.env,
    target,
    workspaceRoot,
  }),
);
const branch = git("branch", "--show-current");
const headRevision = git("rev-parse", "HEAD");
let revision = headRevision;
if (target === "staging" && operation === "deploy") {
  if (!selectedStagingRevision) revision = "";
  else revision = git("rev-parse", `${selectedStagingRevision}^{commit}`);
}
assertCleanRevision({
  branch,
  gitStatus,
  headRevision,
  operation,
  selectedRevision: revision,
  target,
});

// An Alchemy OAuth access token lasts an hour; renew an expired one with the
// profile's refresh token before giving up.
const loadSelfhostCloudflareAuth = () => {
  try {
    return loadAlchemyCloudflareAuth();
  } catch (error) {
    if (
      !alchemyCloudflareConnected() ||
      !runAlchemyCli([
        "profile",
        "refresh",
        "--profile",
        "dx-selfhost",
        "--provider",
        "Cloudflare",
      ])
    )
      throw error;
    return loadAlchemyCloudflareAuth();
  }
};
const selfhostCloudflareAuth =
  target === "selfhost" ? loadSelfhostCloudflareAuth() : undefined;
const selfhostConfig =
  target === "selfhost"
    ? loadSelfhostConfig({
        environment: {
          ...process.env,
          CLOUDFLARE_ACCOUNT_ID: selfhostCloudflareAuth.accountId,
        },
        workspaceRoot,
      })
    : undefined;
const operatorEnvironment = selfhostConfig?.environment ?? process.env;

const stage =
  target === "staging"
    ? "staging"
    : target === "selfhost"
      ? selfhostStage(selfhostConfig.name)
      : alchemyStage(branch);
assertRequestedStage({ requested: process.env.DX_DEPLOYMENT_STAGE, stage });
const githubApp =
  target === "selfhost" && !selfhostConfig.integrations.includes("github")
    ? undefined
    : deploymentGitHubApp({
        target,
        operation,
        environment: operatorEnvironment,
      });
const bitbucketOAuth =
  target === "selfhost" && !selfhostConfig.integrations.includes("bitbucket")
    ? undefined
    : deploymentBitbucketOAuth({
        target,
        operation,
        environment: operatorEnvironment,
      });
const sarvamApiKey =
  target !== "selfhost" || selfhostConfig.integrations.includes("sarvam")
    ? operatorEnvironment.SARVAM_API_KEY?.trim()
    : undefined;
// Search's deployment-scope Exa key. Hosted targets install Search and use
// the operator key when present; self-host only when the installer chose it.
const exaApiKey =
  target !== "selfhost" || selfhostConfig.integrations.includes("exa")
    ? operatorEnvironment.EXA_API_KEY?.trim()
    : undefined;
// Boat on the deployment's own account. Hosted targets use the key when set;
// a self-host opts in with the `boat` integration, which holds the key across
// deploys, so it is needed only the first time or to rotate it.
const boatApiKey =
  target !== "selfhost" || selfhostConfig.integrations.includes("boat")
    ? operatorEnvironment.BOAT_API_KEY?.trim()
    : undefined;
// Bug report forwarding (#1661). Hosted targets read the environment: the
// central deployment and its intake key, and the intake secret that makes
// this one central. A self-host opts in with the `bugReportForwarding` and
// `bugReportIntake` integrations; its destination is in the config, and the
// deployment holds both secrets across deploys, so they are needed only the
// first time or to rotate them.
const bugReportDestination =
  target === "selfhost"
    ? selfhostConfig.bugReportDestination
    : process.env.DX_BUG_REPORT_DESTINATION?.trim();
const bugReportDestinationKey =
  target !== "selfhost" ||
  selfhostConfig.integrations.includes("bugReportForwarding")
    ? operatorEnvironment.DX_BUG_REPORT_DESTINATION_KEY?.trim()
    : undefined;
const bugReportIntakeSecret =
  target !== "selfhost" ||
  selfhostConfig.integrations.includes("bugReportIntake")
    ? operatorEnvironment.DX_BUG_REPORT_INTAKE_SECRET?.trim()
    : undefined;
// Who reads every in-app bug report. Self-host records the list in its
// config (DX_BUG_REPORT_READERS overrides it); hosted targets read the
// environment. None unless set.
const bugReportReaders =
  selfhostConfig !== undefined
    ? (selfhostConfig.bugReportReaders ?? []).join(",")
    : (process.env.DX_BUG_REPORT_READERS ?? "")
        .split(",")
        .map((email) => email.trim())
        .filter(Boolean)
        .join(",");
// Deployment administrators. Self-host records the list in its config;
// hosted targets read the environment. None unless set.
const deploymentAdminEmails =
  selfhostConfig !== undefined
    ? (selfhostConfig.deploymentAdminEmails ?? []).join(",")
    : (process.env.DX_DEPLOYMENT_ADMIN_EMAILS ?? "")
        .split(",")
        .map((email) => email.trim())
        .filter(Boolean)
        .join(",");
// Secret configuration for the modules a deployment registers itself, as
// one JSON object. Public dx registers none; only dx's own deploys set it.
const deploymentPrivateConfig =
  operatorEnvironment.DX_DEPLOYMENT_PRIVATE_CONFIG?.trim() || undefined;
if (deploymentPrivateConfig !== undefined) {
  let parsed;
  try {
    parsed = JSON.parse(deploymentPrivateConfig);
  } catch {
    throw new Error("DX_DEPLOYMENT_PRIVATE_CONFIG must be a JSON object.");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("DX_DEPLOYMENT_PRIVATE_CONFIG must be a JSON object.");
}
// Attachment bytes move straight between browsers, dxd, and R2 when the
// deployment can mint the bucket-scoped token Core signs URLs with. Alchemy
// OAuth cannot create tokens, so those self-hosts carry the bytes through
// Core instead. Decided here, never at runtime.
// What a self-host deployment manages follows its recorded Cloudflare auth
// and sign-in methods (see selfhostDeploymentShape).
const selfhostShape =
  target === "selfhost"
    ? selfhostDeploymentShape({
        signIn: selfhostConfig.signIn,
        credentials:
          selfhostCloudflareAuth.method === "alchemy-oauth"
            ? "alchemy-oauth"
            : "api-token",
        cloudflareAuth: selfhostConfig.cloudflareAuth,
      })
    : undefined;
const attachmentSigning = selfhostShape?.attachmentSigning ?? "token";
// Huddle's RealtimeKit token on a browser-login self-host, which cannot mint
// one: the deployment holds it, so it is needed only the first time.
const realtimeKitApiToken =
  target === "selfhost" &&
  selfhostConfig.integrations.includes("huddle") &&
  attachmentSigning === "operator"
    ? operatorEnvironment.DX_REALTIMEKIT_API_TOKEN?.trim()
    : undefined;
// The operator's R2 API token, for deployments that cannot mint one. The
// deployment holds it, so it is needed only the first time or to rotate it.
const attachmentR2Credentials =
  attachmentSigning === "operator" &&
  (operatorEnvironment.DX_R2_ACCESS_KEY_ID?.trim() ||
    operatorEnvironment.DX_R2_SECRET_ACCESS_KEY?.trim())
    ? operatorR2Credentials({
        accessKeyId: operatorEnvironment.DX_R2_ACCESS_KEY_ID,
        secretAccessKey: operatorEnvironment.DX_R2_SECRET_ACCESS_KEY,
      })
    : undefined;
// Google sign-in's client secret. HeldSecret keeps it across deploys, so it
// is required only the first time google is configured.
const googleClientSecret =
  target === "selfhost" && selfhostConfig.signIn.providers.includes("google")
    ? operatorEnvironment.DX_GOOGLE_CLIENT_SECRET?.trim()
    : undefined;
// Previews and staging keep their derived magic link (plus reviewer
// password); an operator OAuth client adds Google for testing it there.
const hostedGoogleClient =
  target !== "selfhost" &&
  operatorEnvironment.DX_GOOGLE_CLIENT_ID?.trim() &&
  operatorEnvironment.DX_GOOGLE_CLIENT_SECRET?.trim()
    ? {
        clientId: operatorEnvironment.DX_GOOGLE_CLIENT_ID.trim(),
        clientSecret: operatorEnvironment.DX_GOOGLE_CLIENT_SECRET.trim(),
      }
    : undefined;
const deploymentSignIn =
  selfhostConfig !== undefined
    ? selfhostConfig.signIn
    : hostedGoogleClient === undefined
      ? undefined
      : {
          providers: ["magic-link", "email-password", "google"],
          admission: "waitlist",
          allowedEmailDomains: [],
          googleClientId: hostedGoogleClient.clientId,
        };
// Orb providers: self-host records them; previews and staging read
// DX_ORB_PROVIDERS (e2b, cloudflare, both, or none; E2B by default).
const orbProviders =
  target === "selfhost"
    ? parseOrbProviders(orbProvidersValue(selfhostConfig.orbProviders))
    : parseOrbProviders(process.env.DX_ORB_PROVIDERS?.trim() || "e2b");
const e2bInstalled = orbProviders.includes("e2b");
const cloudflareInstalled = orbProviders.includes("cloudflare");
// Check Docker as the Orb image build will see it, before Cloudflare changes.
if (operation === "deploy" && cloudflareInstalled)
  await assertDockerReady(
    orbDockerEnvironment({
      environment: process.env,
      stateDirectory: resolve(workspaceRoot, ".dx/alchemy/docker-preflight"),
    }),
  );
const deploymentLabel =
  target === "staging"
    ? `Staging · ${revision.slice(0, 12)}`
    : target === "selfhost"
      ? `Self-host · ${selfhostConfig.name} · ${revision.slice(0, 12)}`
      : `Branch preview · ${branch} · ${revision.slice(0, 12)}`;
if (
  operation === "destroy" &&
  target === "staging" &&
  process.env.DX_CONFIRM_STAGING_DESTROY !== "staging"
)
  throw new Error(
    "Staging destroy requires DX_CONFIRM_STAGING_DESTROY=staging after exporting D1.",
  );

const credentialsPath = `.dx/alchemy/${stage}/credentials.json`;
const credentialsFile = resolve(workspaceRoot, credentialsPath);

await loadMigrationManifest();
const accountId =
  selfhostCloudflareAuth?.accountId ?? required("CLOUDFLARE_ACCOUNT_ID");
if (target !== "selfhost") assertDeploymentAccount(accountId);
const apiToken =
  target === "selfhost"
    ? selfhostCloudflareAuth.headers.Authorization?.replace(/^Bearer /, "")
    : required("CLOUDFLARE_API_TOKEN");
if (!apiToken)
  throw new Error("Self-host deployment requires OAuth or an API token.");
const cloudflareHeaders =
  target === "selfhost"
    ? selfhostCloudflareAuth.headers
    : { Authorization: `Bearer ${apiToken}` };

const cloudflare = async (path) => {
  const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    headers: cloudflareHeaders,
  });
  const body = await response.json();
  if (!response.ok || body.success !== true)
    throw new Error(`Cloudflare preflight read failed (${response.status}).`);
  return body.result;
};

// The dxd ingress Worker is served on the account's workers.dev subdomain;
// without one, Core keeps serving daemon ingress itself.
const workersDevSubdomain = await (async () => {
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/subdomain`,
    { headers: cloudflareHeaders },
  );
  if (response.status === 404) return "";
  const body = await response.json();
  if (!response.ok || body.success !== true)
    throw new Error(
      `Cloudflare workers.dev preflight read failed (${response.status}).`,
    );
  const subdomain = body.result?.subdomain ?? "";
  if (subdomain !== "" && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(subdomain))
    throw new Error("Cloudflare workers.dev subdomain is invalid.");
  return subdomain;
})();

// A self-host deployment resolves its origin before selection: either a
// caller-supplied hostname under an active account zone, or the worker's
// workers.dev hostname under the account subdomain.
let selfhostDomain;
let selfhostZone;
if (target === "selfhost") {
  if (selfhostConfig.domain !== undefined) {
    selfhostDomain = selfhostConfig.domain;
    if (selfhostConfig.zone !== undefined) {
      const zones = await cloudflare(
        `/zones?account.id=${accountId}&name=${selfhostConfig.zone}&status=active`,
      );
      if (!Array.isArray(zones) || zones.length !== 1)
        throw new Error(
          `Zone ${selfhostConfig.zone} is not active in this Cloudflare account.`,
        );
      selfhostZone = selfhostConfig.zone;
    } else {
      const zones = await cloudflare(
        `/zones?account.id=${accountId}&status=active&per_page=100`,
      );
      const names = (Array.isArray(zones) ? zones : [])
        .map((zone) => zone?.name)
        .filter(
          (name) =>
            typeof name === "string" &&
            (selfhostDomain === name || selfhostDomain.endsWith(`.${name}`)),
        );
      if (names.length !== 1)
        throw new Error(
          `Could not resolve an active zone for ${selfhostDomain} in this Cloudflare account.`,
        );
      selfhostZone = names[0];
    }
  } else {
    const result = await cloudflare(`/accounts/${accountId}/workers/subdomain`);
    const subdomain =
      typeof result?.subdomain === "string" ? result.subdomain : undefined;
    if (!subdomain)
      throw new Error(
        "This Cloudflare account has no workers.dev subdomain. Set `domain`/`zone` in deploy.selfhost.json or create the subdomain first.",
      );
    selfhostDomain = `${resourceName("app", stage)}.${subdomain}.workers.dev`;
  }
}
const selection = deploymentSelection({
  branch,
  stage,
  target,
  selfhost:
    target === "selfhost"
      ? {
          name: selfhostConfig.name,
          accountId,
          domain: selfhostDomain,
          zone: selfhostZone,
        }
      : undefined,
});

// Portals: hosted targets take the domain and zone ID together; a self-host
// records its domain and resolves the zone in its account. Before planning,
// the zone must be the domain's active apex in this account and the
// credential must hold Zone Read, DNS Edit, and Workers Routes Edit on it.
const portalSettings = deploymentPortals({
  domain:
    target === "selfhost"
      ? selfhostConfig.portalDomain
      : process.env.DX_DEPLOYMENT_PORTAL_DOMAIN,
  zoneId: process.env.DX_DEPLOYMENT_PORTAL_ZONE_ID,
  appDomain: selection.domain,
  zoneIdOptional: target === "selfhost",
});
const portals =
  portalSettings === undefined
    ? undefined
    : await (async () => {
        const preflight = await preflightPortalZone({
          auth: selfhostCloudflareAuth ?? {
            accountId,
            headers: cloudflareHeaders,
            method: "api-token",
          },
          portalDomain: portalSettings.domain,
          zoneId: portalSettings.zoneId,
        });
        if (!preflight.editConfirmed)
          console.log(
            `Portal zone ${portalSettings.domain}: Zone Read, DNS, and Workers Routes are readable; this token cannot read its own policies, so Edit is confirmed at apply.`,
          );
        return { domain: portalSettings.domain, zoneId: preflight.zoneId };
      })();

// The dx Mail: a self-host's saved mail domain (or, for one deployed
// before it was saved, DX_DEPLOYMENT_MAIL_DOMAIN); a hosted target's
// DX_DEPLOYMENT_MAIL_DOMAIN. The zone ID is optional: before planning, the
// domain must be an active zone's own domain in this account and the
// credential must reach its DNS, Email Routing, and Email Sending; the
// preflight finds the zone ID from the domain when none is given.
const mailDomainSetting = (
  (target === "selfhost" ? selfhostConfig.mailDomain : undefined) ??
  process.env.DX_DEPLOYMENT_MAIL_DOMAIN
)
  ?.trim()
  .toLowerCase();
const mail =
  operation !== "deploy" || !mailDomainSetting
    ? undefined
    : await (async () => {
        const problem = mailDomainProblem(mailDomainSetting);
        if (problem !== undefined)
          throw new Error(`The mail domain ${mailDomainSetting} ${problem}.`);
        const { zoneId } = await preflightMailZone({
          auth: selfhostCloudflareAuth ?? {
            accountId,
            headers: cloudflareHeaders,
            method: "api-token",
          },
          mailDomain: mailDomainSetting,
          zoneId: process.env.DX_DEPLOYMENT_MAIL_ZONE_ID?.trim() || undefined,
        });
        return { domain: mailDomainSetting, zoneId };
      })();

/**
 * Builds dxd for the machines a runner can be (macOS on Apple silicon,
 * Linux arm64) and copies the guest's Linux x64 build beside them.
 * A target the toolchain cannot build is left out, and the package then
 * offers no download for it; the deployment goes on.
 */
const buildRunnerBinaries = (guestBinary) => {
  const directory = resolve(workspaceRoot, `.dx/alchemy/${stage}/runner`);
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });
  copyFileSync(guestBinary, resolve(directory, "dxd-linux-x64"));
  const cacheDirectory = process.env.DX_DXD_BUILD_CACHE?.trim();
  for (const [triple, asset] of [
    ["aarch64-apple-darwin", "dxd-darwin-arm64"],
    ["aarch64-unknown-linux-musl", "dxd-linux-arm64"],
  ]) {
    const cached =
      cacheDirectory && resolve(workspaceRoot, cacheDirectory, "runner", asset);
    try {
      if (cached && existsSync(cached)) {
        copyFileSync(cached, resolve(directory, asset));
        continue;
      }
      const targetDirectory = resolve(
        workspaceRoot,
        `.dx/alchemy/${stage}/runner-target`,
      );
      const built = buildTarget(triple, {
        targetDirectory,
        environment: deploymentBuildEnvironment,
      }).binary;
      copyFileSync(built, resolve(directory, asset));
      if (cached) {
        mkdirSync(dirname(cached), { recursive: true });
        copyFileSync(built, cached);
      }
    } catch (cause) {
      console.warn(
        `runner: no ${asset} in this deployment (${cause instanceof Error ? cause.message : cause}).`,
      );
    }
  }
  return directory;
};

let dxdBinary;
/** The runner dxd builds the package serves at /runner (runners, beta). */
let runnerBinaries;
let dxdChecksum = "0".repeat(64);
let dxdReleaseUrl = "https://destroy.invalid/dxd";
if (operation === "deploy") {
  if (
    process.env.DX_DXD_RELEASE_URL?.trim() ||
    process.env.DX_DXD_RELEASE_SHA256?.trim()
  )
    throw new Error(
      "Deployments package dxd from the selected clean revision; external dxd release settings are not accepted.",
    );
  if (selfhostConfig?.dxdBinary !== undefined) {
    dxdBinary = resolve(workspaceRoot, selfhostConfig.dxdBinary);
    if (!existsSync(dxdBinary))
      throw new Error(`dxd binary not found: ${selfhostConfig.dxdBinary}`);
  } else if (target === "selfhost") {
    const release = loadDxdRelease(workspaceRoot);
    const bytes = await downloadDxdRelease(release, {
      githubToken: process.env.DX_DXD_GITHUB_TOKEN,
    });
    verifyDxdBytes(bytes, release);
    const releaseDirectory = resolve(
      workspaceRoot,
      `.dx/alchemy/${stage}/dxd-release`,
    );
    mkdirSync(releaseDirectory, { recursive: true, mode: 0o700 });
    dxdBinary = resolve(releaseDirectory, release.asset);
    writeFileSync(dxdBinary, bytes, { mode: 0o700 });
    // Runners (beta): the release's runner assets, each SHA-256-checked. A
    // release from before them records none and serves no /runner.
    runnerBinaries = await downloadRunnerRelease(release, {
      directory: resolve(workspaceRoot, `.dx/alchemy/${stage}/runner`),
      guestBinary: dxdBinary,
      githubToken: process.env.DX_DXD_GITHUB_TOKEN,
    });
    console.log(
      runnerBinaries === undefined
        ? `runner: ${release.release} publishes no runner assets; this deployment serves no /runner.`
        : `runner: serving ${release.release}'s runner assets at /runner.`,
    );
  } else {
    // DX_DXD_BUILD_CACHE: a directory the workflow restores and saves under
    // a key over every dxd build input (preview.yml, staging.yml). A branch
    // preview or staging reuses the binary built there for the same
    // sources; every deployment that builds one stores it there. Staging
    // reads only main's cache, which a pull request's own runs cannot write.
    const cacheDirectory = process.env.DX_DXD_BUILD_CACHE?.trim();
    const cachedBinary =
      cacheDirectory && resolve(workspaceRoot, cacheDirectory, "dxd");
    if (
      (target === "branch" || target === "staging") &&
      cachedBinary &&
      existsSync(cachedBinary)
    ) {
      dxdBinary = cachedBinary;
      console.log("dxd: reusing the build cached for these sources.");
    } else {
      // The same build path as the published release asset: a static musl
      // binary linked through zig (scripts/build-dxd.mjs), from any host.
      const targetDirectory = resolve(
        workspaceRoot,
        `.dx/alchemy/${stage}/dxd-target`,
      );
      rmSync(targetDirectory, { recursive: true, force: true });
      dxdBinary = buildTarget(GUEST_TARGET, {
        targetDirectory,
        environment: deploymentBuildEnvironment,
      }).binary;
      if (cachedBinary) {
        mkdirSync(dirname(cachedBinary), { recursive: true });
        copyFileSync(dxdBinary, cachedBinary);
      }
    }
  }
  dxdChecksum = createHash("sha256")
    .update(readFileSync(dxdBinary))
    .digest("hex");
  dxdReleaseUrl = `https://${selection.domain}/dxd`;
  if (target === "branch" || target === "staging") {
    runnerBinaries = buildRunnerBinaries(dxdBinary);
    // The Mac Desktop's voxl and its launcher, pinned in deploy/runner
    // (never built here): downloaded with the workflow's token and
    // SHA-256-checked.
    const cacheDirectory = process.env.DX_DXD_BUILD_CACHE?.trim();
    const pinned = {
      directory: runnerBinaries,
      ...(cacheDirectory
        ? { cacheDirectory: resolve(workspaceRoot, cacheDirectory, "runner") }
        : {}),
    };
    for (const { asset, sha256 } of [
      ...(await fetchPinnedVoxl(pinned)),
      ...(await fetchPinnedDesktop(pinned)),
    ])
      console.log(`runner: ${asset} ${sha256}`);
  }
  // The dx Mac app for dxcode.dev/apps (deploy/apps/mac.json at this
  // revision, built by mac-app-build.yml), beside every /runner: a release
  // records only the runner's own assets, so each deploy downloads the
  // pinned DMG and zip from their prerelease and checks each SHA-256.
  // Optional: without the pin, a token, or the prerelease (a self-host's
  // own repository has none), /apps says the download is coming.
  if (runnerBinaries !== undefined)
    for (const { asset, sha256 } of await fetchPinnedMacApp({
      directory: runnerBinaries,
      token:
        process.env.DX_DXD_GITHUB_TOKEN?.trim() ||
        process.env.GH_TOKEN?.trim() ||
        process.env.GITHUB_TOKEN?.trim(),
    }))
      console.log(`runner: ${asset} ${sha256}`);
}

const authEmailFrom =
  target === "selfhost"
    ? selfhostConfig.authEmailFrom
    : operation === "deploy"
      ? hostedPolicy.authEmailFrom
      : "destroy@invalid.example";

// Other dx hosts whose Feedback Widget the app may load (experimental),
// such as the dx where the team's own Project lives.
const feedbackWidgetOrigins = [
  ...new Set(
    (process.env.DX_DEPLOYMENT_FEEDBACK_WIDGET_ORIGINS ?? "")
      .split(",")
      .map((origin) => origin.trim().replace(/\/+$/, "").toLowerCase())
      .filter((origin) => origin !== ""),
  ),
];
for (const origin of feedbackWidgetOrigins)
  if (!/^https:\/\/[a-z0-9.-]+(?::\d{1,5})?$/.test(origin))
    throw new Error(
      `DX_DEPLOYMENT_FEEDBACK_WIDGET_ORIGINS has an invalid origin: ${origin}`,
    );

const packageDirectory = `.dx/alchemy/${stage}/package`;
prepareDeploymentPackage({
  operation,
  buildPackage: () => {
    const result = spawnSync(
      process.execPath,
      [
        "scripts/build-production-package.mjs",
        "--output",
        packageDirectory,
        "--stage",
        stage,
        "--deployment-label",
        deploymentLabel,
        "--revision",
        revision,
        "--target",
        target,
        "--dxd-sha256",
        dxdChecksum,
        "--dxd-binary",
        dxdBinary,
        ...(runnerBinaries === undefined
          ? []
          : ["--runner-binaries", runnerBinaries]),
        // The app's CSP frames this deployment's Portals and reaches its
        // R2 bucket, where attachments and stored files transfer.
        ...(portals === undefined ? [] : ["--portal-domain", portals.domain]),
        "--storage-origin",
        `https://${accountId}.r2.cloudflarestorage.com`,
        ...(feedbackWidgetOrigins.length === 0
          ? []
          : ["--feedback-widget-origins", feedbackWidgetOrigins.join(",")]),
      ],
      {
        cwd: workspaceRoot,
        env: deploymentBuildEnvironment,
        stdio: "inherit",
      },
    );
    if (result.error) throw result.error;
    if (result.status !== 0)
      throw new Error(
        "Hermetic production-package build or smoke failed before planning.",
      );
  },
});
securePrivateDeploymentState(resolve(workspaceRoot, ".dx", "alchemy", stage));

const [account, zones, databases] = await Promise.all([
  cloudflare(`/accounts/${accountId}`),
  target === "selfhost" && authEmailFrom === undefined
    ? Promise.resolve([{ name: selection.zone ?? "workers.dev" }])
    : cloudflare(
        `/zones?account.id=${accountId}&name=${selection.zone}&status=active`,
      ),
  cloudflare(
    `/accounts/${accountId}/d1/database?name=${encodeURIComponent(selection.databaseName)}&per_page=100`,
  ),
]);
if (account.id !== accountId || !Array.isArray(zones) || zones.length !== 1)
  throw new Error(
    target === "selfhost"
      ? "The Cloudflare account was not found."
      : "The exact dx Cloudflare account and zone were not found.",
  );
const databaseId = resolveCloudflareDatabaseId(
  databases,
  selection.databaseName,
);
if (operation === "deploy" && target !== "selfhost")
  prepareDeploymentCredentials({
    credentialsFile,
    databaseId,
    environment: operatorEnvironment,
    stage,
    target,
  });
if (databaseId !== undefined) {
  await reconcileDeploymentMigrationAliases({
    operation,
    target,
    query: async (sql) => {
      const response = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`,
        {
          method: "POST",
          headers: {
            ...cloudflareHeaders,
            "content-type": "application/json",
          },
          body: JSON.stringify({ sql }),
        },
      );
      const body = await response.json();
      if (!response.ok || body.success !== true)
        throw new Error(
          `Cloudflare D1 migration preflight failed (${response.status}).`,
        );
      return body.result?.[0]?.results ?? [];
    },
  });
}

let e2bApiKey = "destroy-does-not-select-e2b";
let workloadIdentitySigningKeys;
if (target === "staging" && operation === "destroy")
  workloadIdentitySigningKeys = JSON.stringify({
    version: 1,
    activeKid: "destroy01",
    keys: [],
  });
if (operation === "deploy" && !e2bInstalled) {
  e2bApiKey = "";
  if (target === "staging")
    workloadIdentitySigningKeys = required("DX_WORKLOAD_IDENTITY_SIGNING_KEYS");
  assertDxdChecksum(dxdChecksum);
} else if (operation === "deploy") {
  e2bApiKey =
    target === "selfhost"
      ? process.env.E2B_API_KEY?.trim() || ""
      : e2bApiKeyFromEnvironment(process.env);
  if (target !== "selfhost" && !e2bApiKey)
    throw new Error("E2B_API_KEY (or DX_E2B_API_KEY) is required.");
  if (target === "staging")
    workloadIdentitySigningKeys = required("DX_WORKLOAD_IDENTITY_SIGNING_KEYS");
  assertDxdChecksum(dxdChecksum);
  // The E2BProfiles resource builds this deployment's E2B templates from
  // the Orb recipe during the apply, and rebuilds them when it changes.
}

console.log(`Cloudflare account: ${account.name}`);
console.log(`Git revision: ${revision}`);
console.log(`Deployment target: ${target}`);
console.log(`Alchemy stage: ${stage}`);
console.log(`Worker: ${selection.workerName}`);
console.log(`URL: https://${selection.domain}`);
console.log(`Orb providers: ${orbProviders.join(", ")}`);
console.log(
  `Portals: ${portals === undefined ? "off" : `https://t-<thread>-p<port>.${portals.domain} (${portalWorkerName(stage)})`}`,
);
console.log(
  `Attachments: direct to R2 (${attachmentSigning === "token" ? "bucket-scoped signing token" : "operator's R2 API token"})`,
);
// The dx Mail: any zone's own domain works; the operator sees what giving
// dx a domain's mail means instead of being refused (wiki/agent-mail.md).
if (mail !== undefined) {
  for (const line of mailDomainTradeoffs({
    domain: mail.domain,
    appHostname: selection.domain,
  }))
    console.log(line);
  console.log(`  Mail zone: ${mail.domain} (${mail.zoneId})`);
} else
  console.log(
    process.env.DX_DEPLOYMENT_MAIL_OFF === "1"
      ? "dx Mail: turning off (removes Email Routing and Email Sending from its zone, and keeps its DMARC record)"
      : "dx Mail: off",
  );

const authHome =
  target === "selfhost" && selfhostCloudflareAuth.method === "alchemy-oauth"
    ? process.env.HOME
    : resolve(workspaceRoot, `.dx/alchemy/${stage}/auth-home`);
if (target !== "selfhost" || selfhostCloudflareAuth.method !== "alchemy-oauth")
  writeDeploymentAlchemyProfile(authHome);

const applyStartedFile = resolve(
  workspaceRoot,
  `.dx/alchemy/${stage}/apply-started`,
);
rmSync(applyStartedFile, { force: true });
const environment = {
  ...isolatedAlchemyEnvironment(process.env, {
    accountId,
    apiToken,
    authHome,
    profile:
      target === "selfhost" && selfhostCloudflareAuth.method === "alchemy-oauth"
        ? "dx-selfhost"
        : "dx-deployment",
  }),
  // Alchemy reads only environment credentials in CI, so an OAuth profile
  // deploys outside CI mode.
  CI: selfhostCloudflareAuth?.method === "alchemy-oauth" ? "false" : "1",
  ...(e2bApiKey ? { E2B_API_KEY: e2bApiKey } : {}),
  ...(githubApp === undefined ? {} : { DX_INTEGRATION_GITHUB_APP: githubApp }),
  ...(bitbucketOAuth === undefined
    ? {}
    : { DX_INTEGRATION_BITBUCKET_OAUTH: bitbucketOAuth }),
  ...(sarvamApiKey ? { SARVAM_API_KEY: sarvamApiKey } : {}),
  ...(exaApiKey ? { EXA_API_KEY: exaApiKey } : {}),
  ...(boatApiKey ? { BOAT_API_KEY: boatApiKey } : {}),
  ...(realtimeKitApiToken
    ? { DX_REALTIMEKIT_API_TOKEN: realtimeKitApiToken }
    : {}),
  ...(deploymentAdminEmails
    ? { DX_DEPLOYMENT_ADMIN_EMAILS: deploymentAdminEmails }
    : {}),
  ...(deploymentPrivateConfig
    ? { DX_DEPLOYMENT_PRIVATE_CONFIG: deploymentPrivateConfig }
    : {}),
  ...(bugReportReaders ? { DX_BUG_REPORT_READERS: bugReportReaders } : {}),
  ...(bugReportDestination
    ? { DX_BUG_REPORT_DESTINATION: bugReportDestination }
    : {}),
  ...(bugReportDestinationKey
    ? { DX_BUG_REPORT_DESTINATION_KEY: bugReportDestinationKey }
    : {}),
  ...(bugReportIntakeSecret
    ? { DX_BUG_REPORT_INTAKE_SECRET: bugReportIntakeSecret }
    : {}),
  ...(attachmentR2Credentials === undefined
    ? {}
    : { DX_ATTACHMENT_R2_CREDENTIALS: attachmentR2Credentials }),
  ...((googleClientSecret ?? hostedGoogleClient?.clientSecret)
    ? {
        DX_GOOGLE_CLIENT_SECRET:
          googleClientSecret ?? hostedGoogleClient?.clientSecret,
      }
    : {}),
  ...(deploymentSignIn !== undefined
    ? { DX_DEPLOYMENT_SIGN_IN: JSON.stringify(deploymentSignIn) }
    : {}),
  ...(process.env.DX_ADMIN_PASSWORD
    ? { DX_ADMIN_PASSWORD: process.env.DX_ADMIN_PASSWORD }
    : {}),
  ...(workloadIdentitySigningKeys === undefined
    ? {}
    : { DX_WORKLOAD_IDENTITY_SIGNING_KEYS: workloadIdentitySigningKeys }),
  DX_ALCHEMY_APPLY_STARTED_FILE: applyStartedFile,
  DX_ALCHEMY_OPERATION: operation,
  DX_DEPLOYMENT_BRANCH: branch,
  DX_DEPLOYMENT_LABEL: deploymentLabel,
  ...(authEmailFrom === undefined
    ? {}
    : { DX_DEPLOYMENT_AUTH_EMAIL_FROM: authEmailFrom }),
  DX_DEPLOYMENT_ENVIRONMENT:
    target === "selfhost"
      ? "selfhost"
      : target === "staging"
        ? "staging"
        : "preview",
  DX_DEPLOYMENT_DOMAIN: selection.domain,
  DX_DEPLOYMENT_ZONE: selection.zone ?? "",
  DX_DEPLOYMENT_WORKERS_DEV_SUBDOMAIN: workersDevSubdomain,
  ...(portals === undefined
    ? {}
    : {
        DX_DEPLOYMENT_PORTAL_DOMAIN: portals.domain,
        DX_DEPLOYMENT_PORTAL_ZONE_ID: portals.zoneId,
        DX_DEPLOYMENT_PORTAL_WORKER_NAME: portalWorkerName(stage),
      }),
  // The validated mail zone, and an explicit turn-off (see the deploy guard).
  ...(mail === undefined
    ? process.env.DX_DEPLOYMENT_MAIL_OFF === "1"
      ? { DX_DEPLOYMENT_MAIL_OFF: "1" }
      : {}
    : {
        DX_DEPLOYMENT_MAIL_DOMAIN: mail.domain,
        DX_DEPLOYMENT_MAIL_ZONE_ID: mail.zoneId,
      }),
  // Orb providers removed on purpose (see the deploy guard).
  ...(process.env.DX_DEPLOYMENT_ORB_REMOVAL === "1"
    ? { DX_DEPLOYMENT_ORB_REMOVAL: "1" }
    : {}),
  DX_DEPLOYMENT_DAEMON_INGRESS_NAME: daemonIngressWorkerName(stage),
  DX_DEPLOYMENT_NAME: selfhostConfig?.name ?? "",
  ...(selfhostConfig !== undefined
    ? { DX_ADMIN_EMAIL: selfhostConfig.environment.DX_ADMIN_EMAIL }
    : {}),
  ...(selfhostConfig !== undefined
    ? { DX_DEPLOYMENT_INTEGRATIONS: selfhostConfig.integrations.join(",") }
    : {}),
  ...(selfhostConfig !== undefined
    ? { DX_DEPLOYMENT_PLUGINS: (selfhostConfig.plugins ?? []).join(",") }
    : {}),
  ...(process.env.DX_ADMIN_PASSWORD_RESET === "true"
    ? { DX_ADMIN_PASSWORD_RESET: "true" }
    : {}),
  ...(selfhostConfig?.allowSignup ? { DX_SIGNUP_ENABLED: "true" } : {}),
  ...(selfhostConfig?.githubCopilotClientId !== undefined
    ? { DX_GITHUB_COPILOT_CLIENT_ID: selfhostConfig.githubCopilotClientId }
    : {}),
  ...(selfhostConfig?.modelDeploymentProviders !== undefined
    ? {
        DX_MODEL_DEPLOYMENT_PROVIDERS: selfhostConfig.modelDeploymentProviders,
      }
    : {}),
  ...(selfhostConfig?.modelEndpointAllowlist !== undefined
    ? {
        DX_MODEL_ENDPOINT_ALLOWLIST: selfhostConfig.modelEndpointAllowlist,
      }
    : {}),
  // The operator's notification limits, JSON: a self-host's from its
  // config, else the environment's (see wiki, Notifications).
  ...(selfhostConfig?.notificationLimits !== undefined
    ? { DX_NOTIFICATION_LIMITS: selfhostConfig.notificationLimits }
    : process.env.DX_NOTIFICATION_LIMITS?.trim()
      ? { DX_NOTIFICATION_LIMITS: process.env.DX_NOTIFICATION_LIMITS.trim() }
      : {}),
  // The operator's plugin guards, JSON, the same way.
  ...(selfhostConfig?.pluginGuards !== undefined
    ? { DX_PLUGIN_GUARDS: selfhostConfig.pluginGuards }
    : process.env.DX_PLUGIN_GUARDS?.trim()
      ? { DX_PLUGIN_GUARDS: process.env.DX_PLUGIN_GUARDS.trim() }
      : {}),
  // The operator's off switch for plugin objects: a self-host's from its
  // config, else the environment's (staging, production), checked here so
  // a wrong value fails before any provider write; only `off` is bound.
  ...(selfhostConfig?.pluginObjects === false
    ? { DX_PLUGIN_OBJECTS: "off" }
    : pluginObjectsSwitch(process.env.DX_PLUGIN_OBJECTS) === "off"
      ? { DX_PLUGIN_OBJECTS: "off" }
      : {}),
  // Workers AI is billed, so branch previews and staging turn it off and
  // Core's test model stub answers their Threads instead; an operator who
  // needs a real-model run there sets DX_MODEL_WORKERS_AI_ENABLED=true.
  DX_MODEL_WORKERS_AI_ENABLED:
    selfhostConfig !== undefined
      ? selfhostConfig.workersAi
        ? "true"
        : "false"
      : process.env.DX_MODEL_WORKERS_AI_ENABLED?.trim() === "true"
        ? "true"
        : "false",
  // Huddle costs money, so it is a deploy-time choice: the self-host config's
  // `huddle` integration, else the operator's DX_DEPLOYMENT_HUDDLE (staging);
  // unset, previews have it and everything else does not.
  ...(selfhostConfig !== undefined
    ? {
        DX_DEPLOYMENT_HUDDLE: selfhostConfig.integrations.includes("huddle")
          ? "true"
          : "false",
      }
    : process.env.DX_DEPLOYMENT_HUDDLE?.trim()
      ? { DX_DEPLOYMENT_HUDDLE: process.env.DX_DEPLOYMENT_HUDDLE.trim() }
      : {}),
  // Spaces are a deploy-time choice: the self-host config's `spaces`, else
  // the operator's DX_DEPLOYMENT_SPACES (staging, previews); unset, on.
  ...(selfhostConfig !== undefined
    ? {
        DX_DEPLOYMENT_SPACES:
          selfhostConfig.spaces === false ? "false" : "true",
      }
    : process.env.DX_DEPLOYMENT_SPACES?.trim()
      ? { DX_DEPLOYMENT_SPACES: process.env.DX_DEPLOYMENT_SPACES.trim() }
      : {}),
  // Self-host config is authoritative; previews inherit the operator's env.
  ...(selfhostConfig !== undefined
    ? {
        DX_DEPLOYMENT_WORKER_TRACES:
          selfhostConfig.workerTraces === true ? "true" : "false",
      }
    : {}),
  DX_DEPLOYMENT_PACKAGE_DIR: packageDirectory,
  DX_DEPLOYMENT_ORIGIN: `https://${selection.domain}`,
  DX_DEPLOYMENT_REVISION: revision,
  DX_DEPLOYMENT_WORKER_NAME: selection.workerName,
  DX_DEPLOYMENT_DATABASE_NAME: selection.databaseName,
  DX_DEPLOYMENT_DATABASE_ID: databaseId ?? "",
  DX_DEPLOYMENT_BUCKET_NAME: selection.bucketName,
  DX_DEPLOYMENT_CREDENTIALS_FILE: credentialsPath,
  DX_DEPLOYMENT_BOOTSTRAP_REPOSITORY:
    target === "selfhost"
      ? ""
      : JSON.stringify(hostedPolicy.bootstrapRepository),
  DX_DEPLOYMENT_ORB_PROVIDERS: orbProvidersValue(orbProviders),
  DX_DEPLOYMENT_ATTACHMENT_SIGNING: attachmentSigning,
  ...(selfhostShape === undefined
    ? {}
    : { DX_DEPLOYMENT_TURNSTILE: String(selfhostShape.turnstile) }),
  DX_DEPLOYMENT_ORB_WORKER_NAME: orbWorkerName(stage),
  DX_DEPLOYMENT_DXD_CHECKSUM: dxdChecksum,
  DX_DEPLOYMENT_DXD_RELEASE_URL: dxdReleaseUrl,
  DX_DEPLOYMENT_STAGE: stage,
  DX_DEPLOYMENT_TARGET: target,
};
const result =
  target === "selfhost"
    ? spawnSync(
        process.execPath,
        [ALCHEMY_CLI, operation, "alchemy.run.ts", "--stage", stage, "--yes"],
        {
          cwd: workspaceRoot,
          env: environment,
          stdio: "inherit",
        },
      )
    : spawnSync(process.execPath, ["scripts/execute-guarded-alchemy.mjs"], {
        cwd: workspaceRoot,
        env: environment,
        stdio: "inherit",
      });
if (result.error) throw result.error;
if (result.status !== 0) {
  if (target !== "selfhost" && existsSync(applyStartedFile))
    throw new Error(
      "Alchemy stopped after exact-plan validation and apply began; the stage outcome may be uncertain. Inspect the recorded stage before any retry or cleanup.",
    );
  throw new Error(
    target === "selfhost"
      ? "Alchemy self-host deployment failed. Inspect its output and recorded stage before retrying."
      : "Alchemy stopped before provider writes began.",
  );
}
if (operation === "deploy") {
  const verification = spawnSync(
    process.execPath,
    [
      target === "selfhost"
        ? "deploy/selfhost/verify-deployment.mjs"
        : "scripts/verify-alchemy-preview.mjs",
    ],
    {
      cwd: workspaceRoot,
      env: {
        DX_PREVIEW_URL: `https://${selection.domain}`,
        DX_PREVIEW_DEPLOYMENT_LABEL: deploymentLabel,
        DX_PREVIEW_DXD_SHA256: dxdChecksum,
      },
      stdio: "inherit",
      timeout: 180_000,
    },
  );
  assertPostApplyVerification(verification);
  if (target === "selfhost") {
    const credentials = adminCredentialPath(workspaceRoot);
    if (process.env.DX_ADMIN_PASSWORD)
      writeAdminCredentialFile({
        path: credentials,
        url: `https://${selection.domain}`,
        email: selfhostConfig.adminEmail,
        password: process.env.DX_ADMIN_PASSWORD,
      });
    console.log("\nSelf-host administrator");
    console.log(`URL: https://${selection.domain}`);
    console.log(`Login email: ${selfhostConfig.adminEmail}`);
    if (selfhostConfig.signIn.providers.includes("email-password")) {
      console.log(
        `Credential file: ${credentials}${existsSync(credentials) ? "" : " (not present on this machine)"}`,
      );
      console.log("Reset password: pnpm dx:deploy -- --reset-admin");
    }
    console.log(`Sign-in: ${selfhostConfig.signIn.providers.join(", ")}`);
    if (selfhostConfig.signIn.providers.includes("google"))
      console.log(
        `Google redirect URI: https://${selection.domain}/api/auth/callback/google`,
      );
  }
}
rmSync(applyStartedFile, { force: true });
if (operation === "destroy") rmSync(credentialsFile, { force: true });
