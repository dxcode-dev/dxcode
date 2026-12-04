import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { relative, resolve } from "node:path";
import {
  apiPolicy,
  appPolicy,
  CSP_ENFORCED,
  docsPolicy,
  inlineScriptHashes,
} from "../apps/core/src/security/content-security-policy.mjs";
import { VIEW_FRAME_CONTENT_SECURITY_POLICY } from "../packages/api/src/views/view-frame.mjs";
import {
  loadMigrationManifest,
  sourceControlSchemaVersion,
  wranglerDurableObjectMigration,
} from "./migration-manifest.mjs";
import {
  deriveDurableObjectBindings,
  HOSTED_DOCS_ORIGIN,
  validateProductionPackage,
} from "./production-package.mjs";

const workspaceRoot = resolve(import.meta.dirname, "..");

const availablePort = async () => {
  const server = createServer();
  await new Promise((resolveListening, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListening);
  });
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("Could not allocate a package smoke port.");
  await new Promise((resolveClosed) => server.close(resolveClosed));
  return address.port;
};

const waitForWorker = async (origin, child, timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null)
      throw new Error("Packaged Worker exited before smoke verification.");
    try {
      const response = await fetch(`${origin}/healthz`);
      if (response.ok) return response;
    } catch {}
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error(
    "Packaged Worker did not become ready for smoke verification.",
  );
};

export const stopSmokeChild = (child, timeoutMs = 5_000) =>
  new Promise((resolveStopped) => {
    if (child.exitCode !== null) return resolveStopped();
    let killTimer;
    const cleanup = () => {
      clearTimeout(termTimer);
      clearTimeout(killTimer);
      child.off("exit", cleanup);
      resolveStopped();
    };
    const termTimer = setTimeout(() => {
      child.kill("SIGKILL");
      killTimer = setTimeout(cleanup, timeoutMs);
    }, timeoutMs);
    child.once("exit", cleanup);
    child.kill("SIGTERM");
  });

/** A response's enforced and Report-Only policies, as the browser reads them. */
const policiesOf = (response) => ({
  enforced: response.headers.get("content-security-policy"),
  reportOnly: response.headers.get("content-security-policy-report-only"),
});

/**
 * Every document and asset carries the app policy; the view shell and the
 * docs carry only their own.
 */
const verifyContentSecurityPolicy = async (origin, packageRoot, manifest) => {
  const scriptHashes = inlineScriptHashes(
    readFileSync(resolve(packageRoot, "assets/index.html"), "utf8"),
  );
  if (scriptHashes.length !== 1)
    throw new Error("Packaged index.html should carry one inline script.");
  const { portalDomain, storageOrigin, feedbackWidgetOrigins } =
    manifest.contentSecurityPolicy ?? {};
  const app = appPolicy({
    scriptHashes,
    portalDomain,
    storageOrigin,
    feedbackWidgetOrigins,
  });
  const expected = (policy) =>
    JSON.stringify(
      CSP_ENFORCED
        ? { enforced: policy, reportOnly: null }
        : { enforced: null, reportOnly: policy },
    );
  const script = manifest.files.find(
    ({ path }) => path.startsWith("assets/assets/") && path.endsWith(".js"),
  )?.path;
  const checks = [
    ["/", expected(app), 200],
    ["/threads/thr_00000000-0000-4000-8000-000000000000", expected(app), 200],
    // Core answers a path with no file with the app; it keeps the policy.
    ["/no-such-page-xyz", expected(app), 404],
    [`/${script?.replace(/^assets\//, "")}`, expected(app), 200],
    [
      "/view-frame",
      JSON.stringify({
        enforced: VIEW_FRAME_CONTENT_SECURITY_POLICY,
        reportOnly: null,
      }),
      200,
    ],
    ["/v1/projects", expected(apiPolicy), 401],
  ];
  if (manifest.graph.docs.length > 0) {
    const docsHashes = [
      ...new Set(
        manifest.graph.docs
          .filter((path) => path.endsWith(".html"))
          .flatMap((path) =>
            inlineScriptHashes(
              readFileSync(resolve(packageRoot, "assets/docs", path), "utf8"),
            ),
          ),
      ),
    ].sort();
    const docs = expected(docsPolicy({ scriptHashes: docsHashes }));
    checks.push(["/docs/", docs, 200], ["/docs/no-such-page-xyz/", docs, 404]);
  }
  for (const [path, want, status] of checks) {
    const response = await fetch(`${origin}${path}`, { redirect: "manual" });
    const got = JSON.stringify(policiesOf(response));
    if (response.status !== status)
      throw new Error(
        `Packaged Worker answered ${path} with ${response.status}.`,
      );
    if (got !== want)
      throw new Error(
        `Packaged Worker served ${path} with an unexpected CSP: ${got}`,
      );
  }
};

/**
 * App pages answer 200 on a reload or deep link; any other path with no file
 * answers 404, the docs with their own 404 page, so search engines never
 * index a soft 404.
 */
const verifyPageStatuses = async (origin, packageRoot, manifest) => {
  const file = (path) => readFileSync(resolve(packageRoot, "assets", path));
  const app = file("index.html").toString("utf8");
  const thread = "thr_00000000-0000-4000-8000-000000000000";
  const checks = [
    ["GET", "/", 200, app],
    ["GET", `/threads/${thread}`, 200, app],
    ["GET", `/threads/${thread}/`, 200, app],
    ["GET", "/workspaces/acme/members", 200, app],
    ["GET", "/projects/prj_1/settings/general", 200, app],
    ["GET", "/signin", 200, app],
    ["GET", "/join/token-1", 200, app],
    ["GET", "/no-such-page-xyz", 404, app],
    ["HEAD", "/no-such-page-xyz", 404, ""],
    ["GET", "/threads", 404, app],
    ["GET", `/threads/${thread}/no-such-tab`, 404, app],
    ["GET", "/llms.txt", 200, file("llms.txt").toString("utf8")],
    ["GET", "/sitemap.xml", 200, file("sitemap.xml").toString("utf8")],
  ];
  if (manifest.graph.docs.length > 0) {
    const docsNotFound = file("docs/404.html").toString("utf8");
    checks.push(
      ["GET", "/docs/no-such-page-xyz/", 404, docsNotFound],
      ["GET", "/docs/deployment/no-such-page-xyz/", 404, docsNotFound],
    );
  }
  for (const [method, path, status, body] of checks) {
    const response = await fetch(`${origin}${path}`, {
      method,
      redirect: "manual",
    });
    const text = await response.text();
    if (response.status !== status || text !== body)
      throw new Error(
        `Packaged Worker answered ${method} ${path} with ${response.status} and ${text === body ? "the expected" : "an unexpected"} body; expected ${status}.`,
      );
  }
  // Core's own paths and other methods keep the API's JSON not-found.
  for (const [method, path] of [
    ["GET", "/api/no-such-route"],
    ["POST", "/no-such-page-xyz"],
  ]) {
    const response = await fetch(`${origin}${path}`, { method });
    const code = await response
      .json()
      .then((body) => body?.data?.code)
      .catch(() => undefined);
    if (response.status !== 404 || code !== "NOT_FOUND")
      throw new Error(
        `Packaged Worker answered ${method} ${path} with ${response.status}, not the API's JSON 404.`,
      );
  }
};

/**
 * OpenOrange (wiki/running-dx-off-cloudflare.md) serves the same package with
 * `orange dev`, Node 24 on PATH. It does not apply `_headers` or `_redirects`,
 * so every request goes to Core first, and Core serves the assets with their
 * rules (`run_worker_first: true`).
 */
const orangeCommand = () => {
  const bin = process.env.DX_ORANGE_BIN?.trim();
  return bin
    ? [bin, []]
    : ["npm", ["exec", "--yes", "--package=open-orange@1.0.8", "--", "orange"]];
};

export const smokeProductionPackage = async (
  packageRoot,
  { runtime = "workerd" } = {},
) => {
  if (runtime !== "workerd" && runtime !== "openorange")
    throw new Error(`Unknown package smoke runtime: ${runtime}`);
  const openOrange = runtime === "openorange";
  const manifest = await validateProductionPackage(packageRoot);
  const migrations = await loadMigrationManifest();
  const smokeRoot = resolve(
    workspaceRoot,
    ".dx/package-smoke",
    manifest.artifact.sha256,
  );
  rmSync(smokeRoot, { recursive: true, force: true });
  mkdirSync(smokeRoot, { recursive: true });
  const smokeHome = resolve(smokeRoot, "home");
  mkdirSync(smokeHome);
  const workerMain = relative(
    smokeRoot,
    resolve(packageRoot, "worker/index.js"),
  );
  const assets = relative(smokeRoot, resolve(packageRoot, "assets"));
  const workloadIdentityKeyPair = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const workloadIdentityKid = "smoke-key-0001";
  const scalarValues = {
    BETTER_AUTH_SECRET: "package-smoke-not-a-secret-package-smoke",
    DX_ATTACHMENT_R2_CREDENTIALS: "",
    DX_ATTACHMENT_R2_ENDPOINT: "",
    DX_AUTH_EMAIL_FROM: "sign-in@package-smoke.invalid",
    DX_AUTH_TRUSTED_ORIGINS: "http://127.0.0.1",
    DX_AUTH_URL: "http://127.0.0.1",
    DX_CONFIG_ENCRYPTION_KEYS: JSON.stringify({
      activeVersion: 1,
      keys: { 1: Buffer.alloc(32).toString("base64") },
    }),
    DX_BUG_REPORT_READERS: "",
    DX_BUG_REPORT_DESTINATION: "",
    DX_BUG_REPORT_DESTINATION_KEY: "",
    DX_BUG_REPORT_INTAKE_SECRET: "",
    DX_DEPLOYMENT_REVISION: manifest.identity.revision,
    DX_DEPLOYMENT_TARGET: "package-smoke",
    DX_DXD_PUBLIC_URL: "http://127.0.0.1/",
    DX_DXD_RELEASE_SHA256: manifest.dxd.sha256,
    DX_DXD_RELEASE_URL: "https://releases.test/dxd",
    DX_E2B_TEMPLATE: "package-smoke",
    DX_E2B_TEMPLATE_BUILD_ID: "package-smoke-build",
    DX_E2B_TIMEOUT_MS: "1000",
    DX_ENV: "package-smoke",
    DX_INTEGRATION_BITBUCKET_OAUTH: "",
    DX_INTEGRATION_GITHUB_APP: "{}",
    DX_MANAGED_SSH_SIGNING_ENABLED: "true",
    DX_GITHUB_COPILOT_CLIENT_ID: "",
    DX_INSTALLED_PLUGINS: "",
    DX_MODEL_DEPLOYMENT_PROVIDERS: "",
    DX_MODEL_ENDPOINT_ALLOWLIST: "",
    DX_MODEL_WORKERS_AI_ENABLED: "",
    DX_NOTIFICATION_LIMITS: "",
    DX_MIGRATION_MANIFEST_VERSION: String(manifest.migrations.manifestVersion),
    DX_RUNNER_PROFILE_CATALOG: JSON.stringify({
      version: 1,
      defaultProfileId: "e2b-default",
      profiles: [],
    }),
    DX_RUNTIME_MODE: "deployed",
    DX_SIGNUP_ENABLED: "",
    DX_SPACES_ENABLED: "",
    DX_SIGN_IN_ADMISSION: "",
    DX_SIGN_IN_ALLOWED_EMAIL_DOMAINS: "",
    DX_DEPLOYMENT_ADMIN_EMAILS: "",
    DX_SIGN_IN_PROVIDERS: "",
    DX_GOOGLE_CLIENT_ID: "",
    DX_GOOGLE_CLIENT_SECRET: "",
    DX_TERMS_URL: "",
    DX_PRIVACY_URL: "",
    DX_PORTAL_DOMAIN: "",
    DX_MAIL_DOMAIN: "",
    DX_PREVIEW_ORB_IMAGE: "",
    DX_PLUGIN_OBJECTS: "",
    DX_PUSH_VAPID_PUBLIC_KEY: "",
    DX_PUSH_VAPID_PRIVATE_KEY: "",
    DX_SOURCE_CONTROL_SCHEMA_VERSION: sourceControlSchemaVersion(migrations),
    DX_SOURCE_SHALLOW_CLONE: "false",
    DX_WORKLOAD_IDENTITY_AUDIENCE_POLICIES: JSON.stringify({
      version: 1,
      policies: [],
    }),
    DX_WORKLOAD_IDENTITY_ISSUER:
      "https://package-smoke.invalid/api/workload-identity",
    DX_WORKLOAD_IDENTITY_SIGNING_KEYS: JSON.stringify({
      version: 1,
      activeKid: workloadIdentityKid,
      keys: [
        {
          kid: workloadIdentityKid,
          privateKeyPkcs8: workloadIdentityKeyPair.privateKey.export({
            type: "pkcs8",
            format: "pem",
          }),
          publicJwk: {
            ...workloadIdentityKeyPair.publicKey.export({ format: "jwk" }),
            use: "sig",
            alg: "RS256",
            kid: workloadIdentityKid,
          },
        },
      ],
    }),
    DX_WORKSPACE_INACTIVITY_MS: "300000",
    DX_WORKER_LOGS: "",
    DX_REALTIMEKIT: "",
    E2B_API_KEY: "package-smoke-not-a-provider-key",
    SARVAM_API_KEY: "",
    EXA_API_KEY: "",
    BOAT_API_KEY: "",
    DX_DEPLOYMENT_PRIVATE_CONFIG: "",
    DX_TURNSTILE_SITE_KEY: "package-smoke-not-a-site-key",
    DX_TURNSTILE_SECRET_KEY: "package-smoke-not-a-secret",
  };
  const scalarBindings = manifest.bindings.filter(({ type }) =>
    ["text", "secret"].includes(type),
  );
  if (
    JSON.stringify(Object.keys(scalarValues).sort()) !==
    JSON.stringify(scalarBindings.map(({ name }) => name).sort())
  )
    throw new Error(
      "Package smoke scalar bindings drifted from the manifest contract.",
    );
  const exactlyOne = (type) => {
    const matches = manifest.bindings.filter(
      (binding) => binding.type === type,
    );
    if (matches.length !== 1)
      throw new Error(`Package smoke requires exactly one ${type} binding.`);
    return matches[0];
  };
  const d1 = exactlyOne("d1");
  const r2 = exactlyOne("r2");
  const ai = exactlyOne("workers-ai");
  // The sign-in sender (EMAIL), and the Mail's sender (MAIL_SEND), which
  // the smoke binds unused: it runs without a mail domain.
  const emails = manifest.bindings.filter(
    (binding) => binding.type === "send-email",
  );
  const email = emails.find(({ name }) => name === "EMAIL");
  if (email === undefined)
    throw new Error("Package smoke requires the EMAIL send-email binding.");
  const loader = exactlyOne("worker-loader");
  const durableObjects = deriveDurableObjectBindings({
    authoredConfig: JSON.parse(
      readFileSync(resolve(workspaceRoot, "apps/core/wrangler.jsonc"), "utf8"),
    ),
    bindingContract: { bindings: manifest.bindings },
    migrationManifest: migrations,
  });
  const accountedBindings = new Set([
    ...Object.keys(scalarValues),
    d1.name,
    r2.name,
    ai.name,
    ...emails.map(({ name }) => name),
    loader.name,
    ...durableObjects.map(({ name }) => name),
    // Another Worker's namespace (the Orb Worker's), bound only when that
    // provider is installed; the smoke runs without it.
    ...manifest.bindings
      .filter(({ crossScript }) => crossScript === true)
      .map(({ name }) => name),
  ]);
  if (
    accountedBindings.size !== manifest.bindings.length ||
    manifest.bindings.some(({ name }) => !accountedBindings.has(name))
  )
    throw new Error(
      "Package smoke cannot account for every production binding.",
    );
  const config = {
    name: "dx-production-package-smoke",
    main: workerMain,
    compatibility_date: "2026-08-20",
    compatibility_flags: ["nodejs_compat"],
    rules: [{ type: "ESModule", globs: ["**/*.js"] }],
    assets: {
      directory: assets,
      // Alchemy binds every deployed Worker's assets as ASSETS.
      binding: "ASSETS",
      not_found_handling: "none",
      run_worker_first: openOrange
        ? true
        : ["/api/*", "/v1", "/v1/*", "/healthz", "/readyz"],
    },
    vars: {
      ...scalarValues,
      [ai.name]: { kind: "synthetic-workers-ai", remote: false },
    },
    d1_databases: [
      {
        binding: d1.name,
        database_name: "dx-package-smoke",
        database_id: "00000000-0000-0000-0000-000000000000",
      },
    ],
    r2_buckets: [{ binding: r2.name, bucket_name: "dx-package-smoke" }],
    worker_loaders: [{ binding: loader.name }],
    send_email: emails.map(({ name }) =>
      name === email.name
        ? {
            name,
            allowed_sender_addresses: [scalarValues.DX_AUTH_EMAIL_FROM],
          }
        : { name },
    ),
    durable_objects: {
      bindings: durableObjects.map(({ name, className }) => ({
        name,
        class_name: className,
      })),
    },
    migrations: migrations.durableObjects.map(wranglerDurableObjectMigration),
  };
  writeFileSync(resolve(smokeRoot, "wrangler.json"), JSON.stringify(config));

  const port = await availablePort();
  const [orange, orangeArgs] = orangeCommand();
  const child = openOrange
    ? // Its own process group: `orange` runs the Worker in a child process.
      spawn(
        orange,
        [
          ...orangeArgs,
          "dev",
          "-c",
          resolve(smokeRoot, "wrangler.json"),
          "--port",
          String(port),
          "--test-scheduled",
        ],
        {
          cwd: smokeRoot,
          detached: true,
          env: {
            CI: "1",
            HOME: process.env.HOME ?? smokeHome,
            PATH: process.env.PATH ?? "",
          },
          stdio: ["ignore", "ignore", "pipe"],
        },
      )
    : spawn(
        resolve(workspaceRoot, "apps/core/node_modules/.bin/wrangler"),
        [
          "dev",
          "--config",
          resolve(smokeRoot, "wrangler.json"),
          "--local",
          "--no-bundle",
          "--port",
          String(port),
          "--show-interactive-dev-session=false",
          "--test-scheduled",
        ],
        {
          cwd: smokeRoot,
          env: {
            CI: "1",
            HOME: smokeHome,
            PATH: process.env.PATH ?? "",
          },
          stdio: ["ignore", "ignore", "pipe"],
        },
      );
  let errors = "";
  child.stderr.on("data", (chunk) => {
    errors = `${errors}${chunk}`.slice(-4000);
  });
  const origin = `http://127.0.0.1:${port}`;
  try {
    const health = await waitForWorker(
      origin,
      child,
      openOrange ? 120_000 : 20_000,
    );
    if (
      JSON.stringify(await health.json()) !==
      JSON.stringify({ status: "success", data: { state: "live" } })
    )
      throw new Error("Packaged Worker health response was not exact.");
    const application = await fetch(`${origin}/`);
    if (
      application.status !== 200 ||
      !(await application.text()).includes("<html")
    )
      throw new Error(
        "Packaged Worker did not serve the packaged application.",
      );
    await verifyContentSecurityPolicy(origin, packageRoot, manifest);
    await verifyPageStatuses(origin, packageRoot, manifest);
    if (manifest.graph.docs.length === 0) {
      // A package without the docs site sends every docs path to the hosted
      // docs, keeping the rest of the path.
      for (const [path, location] of [
        ["/docs", `${HOSTED_DOCS_ORIGIN}/docs`],
        ["/docs/", `${HOSTED_DOCS_ORIGIN}/docs/`],
        [
          "/docs/deployment/fork/",
          `${HOSTED_DOCS_ORIGIN}/docs/deployment/fork/`,
        ],
      ]) {
        const response = await fetch(`${origin}${path}`, {
          redirect: "manual",
        });
        if (
          response.status !== 302 ||
          response.headers.get("location") !== location
        )
          throw new Error(
            `Packaged Worker did not redirect ${path} to ${location}.`,
          );
      }
    } else {
      const docsRedirect = await fetch(`${origin}/docs`, {
        redirect: "manual",
      });
      if (
        ![301, 302, 307, 308].includes(docsRedirect.status) ||
        new URL(docsRedirect.headers.get("location") ?? "", origin).pathname !==
          "/docs/"
      )
        throw new Error(
          "Packaged Worker did not canonicalize /docs to /docs/.",
        );
      const docs = await fetch(`${origin}/docs/`);
      const providerPages = await Promise.all(
        ["github-source", "bitbucket-source", "github-copilot"].map((page) =>
          fetch(`${origin}/docs/deployment/${page}/`),
        ),
      );
      const docsCssPath = manifest.files.find(
        ({ path }) =>
          path.startsWith("assets/docs/_astro/") && path.endsWith(".css"),
      )?.path;
      const docsJsPath = manifest.files.find(
        ({ path }) =>
          path.startsWith("assets/docs/_astro/") && path.endsWith(".js"),
      )?.path;
      const searchAssetPath = manifest.files.find(
        ({ path }) =>
          path.startsWith("assets/docs/pagefind/") && path.endsWith(".js"),
      )?.path;
      if (
        docs.status !== 200 ||
        !(await docs.text()).includes("<html") ||
        providerPages.some((response) => response.status !== 200) ||
        !(
          await Promise.all(providerPages.map((response) => response.text()))
        ).every((html) => html.includes("<html")) ||
        docsCssPath === undefined ||
        (await fetch(`${origin}/${docsCssPath.replace(/^assets\//, "")}`))
          .status !== 200 ||
        docsJsPath === undefined ||
        (await fetch(`${origin}/${docsJsPath.replace(/^assets\//, "")}`))
          .status !== 200 ||
        searchAssetPath === undefined ||
        (await fetch(`${origin}/${searchAssetPath.replace(/^assets\//, "")}`))
          .status !== 200
      )
        throw new Error(
          "Packaged Worker did not serve docs, provider deep links, and docs assets.",
        );
    }
    const protectedRoute = await fetch(`${origin}/v1/projects`);
    if (protectedRoute.status !== 401)
      throw new Error("Packaged Worker did not route the protected API.");
    const discovery = await fetch(
      `${origin}/api/workload-identity/.well-known/openid-configuration`,
    );
    const jwks = await fetch(`${origin}/api/workload-identity/jwks.json`);
    if (
      discovery.status !== 200 ||
      (await discovery.json()).issuer !==
        scalarValues.DX_WORKLOAD_IDENTITY_ISSUER ||
      jwks.status !== 200 ||
      (await jwks.json()).keys?.[0]?.kid !== workloadIdentityKid
    )
      throw new Error(
        "Packaged Worker workload identity metadata was unavailable.",
      );
    // A cron trigger reaches only the handlers the generated entry exports.
    const sweep = await fetch(
      `${origin}${openOrange ? "/__scheduled" : "/cdn-cgi/handler/scheduled"}?cron=${encodeURIComponent("* * * * *")}`,
    );
    if (sweep.status !== 200)
      throw new Error(
        `Packaged Worker did not run its cron handler (${sweep.status}: ${(await sweep.text()).slice(0, 200)}).`,
      );
  } catch (error) {
    if (errors) console.error(errors);
    throw error;
  } finally {
    if (openOrange && child.pid !== undefined && child.exitCode === null) {
      // The whole group: orange and the Worker process it started.
      process.kill(-child.pid, "SIGTERM");
      await new Promise((resolveWait) => setTimeout(resolveWait, 2_000));
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {}
    } else await stopSmokeChild(child);
    rmSync(smokeRoot, { recursive: true, force: true });
  }
  console.log(
    `Package evidence passed: exact packaged Worker loaded and routed health, static application, protected API, and cron handler under ${openOrange ? "OpenOrange" : "workerd"} with synthetic bindings. This does not prove Cloudflare, E2B, resident dxd, or a model provider.`,
  );
};

if (process.argv[1] === import.meta.filename) {
  const packageRoot = process.argv[2];
  if (packageRoot === undefined)
    throw new Error(
      "Usage: smoke-production-package.mjs <package-directory> [--openorange]",
    );
  await smokeProductionPackage(resolve(packageRoot), {
    runtime: process.argv.includes("--openorange") ? "openorange" : "workerd",
  });
}
