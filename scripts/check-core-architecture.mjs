// Ratchet on Core's structure (wiki/code-ownership.md). It measures the
// counts below in apps/core/src production files and compares each with
// scripts/core-architecture-baseline.json:
//
// - route-calls: in-process calls to Core's own HTTP routes.
// - harness-by-model-id: files that pick the agent harness from a model or
//   provider id.
// - provider-names: providers named outside the module that owns them.
// - channel-names: outside services a channel plugin provides (Slack,
//   Telegram, Discord) named anywhere in Core.
// - entry-bypass: imports that reach past a listed module's entry file.
// - import-cycle: top-level folders that import each other in a cycle.
// - table-writes-outside-owner: folders that write a table beyond its first
//   writer.
// - bindings-parameter: functions that take the whole Bindings record as a
//   parameter.
// - folders-without-entry: top-level folders with no entry file.
// - limit-text-literals: limits written as text in plugin-api's operations
//   and hooks.
// - worker-env-imports: files that read env from cloudflare:workers outside
//   the Worker's entry.
// - tool-name-literals: dx agent tool names written as bare strings in Core,
//   the transcript package, and the web app, outside the tool catalog.
// - contract-handles: Bindings, D1 handles, and members named …Sql in a
//   contract a provider or plugin implements.
// - service-built-outside-entry: services built from env (X.fromEnv, or
//   X.layer of such a service, or a function in BUILDER_FUNCTIONS) anywhere
//   but where the Worker or a Durable Object starts.
// - unread-plugin-limits: limits in PLUGIN_LIMITS that no code reads.
// - plugin-limit-literals: numbers compared, or size caps handed to a
//   bounded body reader, where plugin operations are bound, and in
//   @dx/domain's plugin schemas also numbers in Schema bounds.
// - install-secret-reach: reads or writes of the secrets plugin installs
//   hold themselves outside plugins/secrets/ and its two readers.
// - queued-drops-outside-owner: a queued message withdrawn or Stopped
//   anywhere but threads/queue-drop.ts (dropQueued), which gives the chat
//   authors it carried back.
// - agent-newest-requester: names that bypass the response's authors in
//   agents/dx-agent.ts (requesterUserId, deliveryRequester, deliveryAuthors,
//   responseAuthorsOf), where tools get every author the response read, and
//   responseAuthorsOf anywhere in apps/core/src but the hook's module.
// - audit-action-literals: plugin audit actions written as a string instead
//   of read from the operation table or CORE_AUDIT_ACTIONS (holds at zero).
// - plugin-names: plugins named in Core (scripts/plugin-names.mjs), outside
//   dx's own bundled plugins under plugins/code/.
//
// The first six counts read apps/core/src; tool-name-literals also reads
// packages/transcript/src and apps/web/src, which keep their own lists.
//
// A count above its baseline fails, and so does any one file, folder, or
// table above its own baseline entry, even when the total holds. A count
// below its baseline, or the same total spread over other entries, fails
// until the baseline is rewritten with --update, so the baseline only goes
// down. agent-newest-requester, contract-handles, inner-app-services,
// owned-table-writes, and source-control-thread-reads fail above zero
// whatever the baseline, as do
// three rules: a route call from a plugin binding or a Threads function, a
// Flue client (its type or constructor) outside threads/, and a plugin rate
// counted outside plugins/rates/.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "@babel/parser";
import traverse from "@babel/traverse";
import { pluginNamePatterns, pluginNamesIn } from "./plugin-names.mjs";

const repositoryRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const CORE_SOURCE = "apps/core/src";
const BASELINE = "scripts/core-architecture-baseline.json";
const TOOL_CATALOG = "packages/domain/src/agent-tools/catalog.ts";
/** Where tool-name-literals looks besides apps/core/src. */
const TOOL_NAME_ROOTS = [
  CORE_SOURCE,
  "packages/transcript/src",
  "apps/web/src",
];
const EXPORT_CONFIG = "internal/release/public-release/export.json";

/** What each count means, printed with every failure. */
export const COUNTS = {
  "route-calls":
    "In-process calls to Core's own HTTP routes: calls to ownerRequest (imported statically, as a namespace, or with import(), and through any local wrapper) and .request/.fetch on a Hono app that mounts route modules. Call the owning module's function instead.",
  "harness-by-model-id":
    'Files outside claude-code/ that pick the agent harness from a model or provider id: they use isClaudeCodeModel or CLAUDE_CODE_PROVIDER_ID, or compare a value with "claude-code" or "claude-code/…". Ask the owning module instead.',
  "provider-names":
    "Providers named in code (identifiers, strings, import paths; not comments) outside the module that owns them, one per provider per file. Call the owning module's interface instead.",
  "plugin-names":
    "Plugins named in code, one per plugin per file: each hyphenated name under examples/plugins/*/plugin.json in kebab, camel, or Pascal case (log-watch, logWatch, LogWatch) in identifiers, strings, and template text, and the one-word plugins dx is moving out of its own code (huddles, artifacts) by their stem in identifiers and import paths (scripts/plugin-names.mjs). Core names no plugin: a plugin adds or changes a screen with no dx release (wiki/plugin-screens-design.md). Read what you need from the install's manifest instead. dx's own bundled plugins under plugins/code/ are exempt; the built-in Huddles and Artifacts features are the baseline, which falls as each moves out.",
  "channel-names":
    "Outside services a channel plugin provides (Slack, Telegram, Discord) named in code (identifiers, strings, template text; not comments), one per service per file. Core owns no channel: a kind, its title, and its words come from the plugin's declaration, so a second channel needs no Core change (wiki/architecture-direction.md, 12-04). Read the kind and title from the declared channel instead, and name a margin of time something other than slack.",
  "entry-bypass":
    "Imports from outside a module with a listed entry file that target any other file of that module. Import the entry file, and export what you need from it.",
  "import-cycle":
    "Top-level folders of apps/core/src (each root file on its own), and modules with an entry at any depth, that import each other in a cycle, on runtime imports (type-only imports do not count). A nested module and its parent folder are separate. Listed by folder. Break the import that closes the cycle: move the shared code to the module that owns it, or pass what is needed in.",
  "table-writes-outside-owner":
    "Writers of a table beyond its first: one for every top-level folder that writes (INSERT, REPLACE, UPDATE, DELETE) a table another folder also writes. Listed by table, with its writer folders less one. Call the owning module's function instead of writing its table.",
  "bindings-parameter":
    'Functions that take the whole Bindings record as a parameter (typed Bindings, Readonly<Bindings>, Parameters<typeof X.fromEnv>[0], or a union or intersection with them), and locals named bindings or env assigned from a request context\'s env (const bindings = context.env), which hold the same record. Take only what the function reads, such as Pick<Bindings, "DB"> or the one binding.',
  "sql-exports-outside-owner":
    'Imports, from outside the top-level folder that defines it, of an exported member that hands out SQL text: one named …Sql, a function declared to return a Fragment, or a function that returns an object with an sql (or …Sql) member, followed through re-exports. Listed by importing file, one per imported member. Ask the owning module a question (a function that takes values and answers) instead of splicing its SQL into yours (wiki/architecture-direction.md, "An owner function takes values, not SQL text").',
  "contract-handles":
    'References to Bindings, D1Database, or D1PreparedStatement, members whose name ends in Sql or is secret or schemaObjects, typeof env and typeof fetch, and parameters typed as a string-index record (Record<string, …>), in a contract a provider or plugin implements (CONTRACTS in this script, and every type passed to ContractTakesValues<…>, as a registry does) or any type it reaches in its own file or a relative import. A contract takes values: ids and plain data. Let the adapter build what it needs from handles it is given where the service is built, and replace an SQL fragment with a function that answers the question (wiki/architecture-direction.md, "An owner function takes values, not SQL text").',
  "service-built-outside-entry":
    "Calls that build a service outside the entry points. A build is any call of fromEnv (X.fromEnv, X[\"fromEnv\"], a namespace's, import()'s, or one destructured or aliased), a call of a function in BUILDER_FUNCTIONS (registeredOrbBilling, which builds the deployment's Orb billing policy from bindings) by its name or an alias, and X.layer or X.make on a service class (a static fromEnv, or Context.Service, Context.Tag, Effect.Service) outside its own file, or a layer or make imported from one. The entry points: a class cloudflare.ts exports, where only a field's initialiser or ??= builds once; its scheduled and email handlers; ENTRY_BUILDERS in this script; and a service's own static fromEnv, which composes the services it needs (fromEnv itself counts where it is called). A call to a top-level function (exported or local) that builds one counts at each caller. Build the service where the Worker or the Durable Object starts and hand it to the code that needs it (wiki/architecture-direction.md, decided 12-02: a module is handed what it needs through an Effect layer).",
  "unread-plugin-limits":
    "Limits in PLUGIN_LIMITS (packages/plugin-api/src/limits.ts) that no code in Core, packages/*/src, or the web app reads, listed as operation.limit. A limit nothing reads limits nothing, or is enforced by a number written elsewhere. Read it from the table: PLUGIN_OPERATIONS[op].limits.name, PLUGIN_LIMITS[op].name, or limit(op, name) in the runtime source.",
  "plugin-limit-literals":
    "Numbers other than 0 and 1, and `.length` against anything but 0 or 1, compared with <, <=, >, or >=, and size caps written as numbers (or as a const of the file set to one) handed to a bounded body reader (readBoundedText and its kin), in every folder under plugins/ that holds a file reading the operation table or PLUGIN_LIMITS or calling dispatchPluginOperation (where operations are bound), and in each such file elsewhere, such as notifications/plugin-send.ts. A limit is written once, in PLUGIN_LIMITS: add it there and read it from the operation table, or name the constant where its meaning is not a plugin limit. In @dx/domain's plugin schemas (DOMAIN_LIMIT_SOURCES: packages/domain/src/plugins and settings/plugin-bundle.ts), where a stored row's limits are written, numbers other than 0 and 1 in a Schema bound (isMaxLength, isBetween, and the rest of SCHEMA_BOUNDS) count too: a guard's ceiling is PLUGIN_GUARDS[name].ceiling, and a length dx keeps everywhere is a constant in limits.ts.",
  "folders-without-entry":
    "Top-level folders of apps/core/src with no entry file: no X/X.ts and no entry in MODULE_ENTRIES. Listed by folder. A new folder arrives with its entry file, so entry-bypass keeps its inner files private from the start; an existing one gains an entry when its owner gives it one.",
  "limit-text-literals":
    'Numbers (in digits or words, or "a"/"an" before a duration) followed by a unit (characters, seconds, minutes, hours, days) written in a string or template text in packages/plugin-api/src/hooks.ts, operations.ts, or packages/client/src. A limit an operation or hook states is a number in PLUGIN_LIMITS: write the sentence with a template that reads it, such as PLUGIN_LIMITS["threads.post"].textChars before the word characters.',
  "owned-table-writes":
    "Writes (INSERT, REPLACE, UPDATE, DELETE) of a table that one folder below the top level owns, from a file outside that folder. TABLE_OWNERS lists them, such as plugin_event, which only plugins/events/ writes (wiki/plugin-events-design.md). table-writes-outside-owner counts only top-level folders, so it cannot see a second writer inside plugins/. Call the owning folder's function instead of writing its table.",
  "inner-app-services":
    'Files that mount /v1/ routes on a Hono app of their own (`.route("/v1/…", …)`) and give its requests none of the services app.ts gives every request: no call of inheritRequestServices (http/request-services.ts) for an app that runs inside a request, and not both provideThreads and provideLinkedAccounts as middleware for one that is a request of its own. A route there takes a service app.ts provided and finds none (linkedAccountsOf throws). Copy them from the request it runs inside with inheritRequestServices, or provide them as app.ts does.',
  "worker-env-imports":
    "Files outside the Worker's entry (app.ts, cloudflare.ts) that read env from cloudflare:workers: a named env import, or env on a namespace import. A module that reads the platform's env at load is state an installation on another platform cannot hand it. Take what the code needs as a parameter, or a service built where the Worker or a Durable Object starts.",
  "worker-platform-imports":
    "Files outside the Worker's entry (app.ts, cloudflare.ts) that import a platform value from cloudflare:workers other than env (counted by worker-env-imports) and the classes an entry point extends (DurableObject, WorkerEntrypoint, WorkflowEntrypoint): such as waitUntil, RpcTarget, or the module as a namespace. A module that holds the platform's handle cannot run where another platform hands it in. Take it as a parameter from the entry point that starts the work.",
  "audit-action-literals":
    'Plugin audit actions written as a string in Core: a string (or a branch of a conditional) as the action of a row passed to insertPluginAudit or pluginAuditStatement, or passed to a function in the same file that forwards its parameter as that action. Every action a row can carry is an operation\'s, in its audit entry in PLUGIN_OPERATIONS, or one in CORE_AUDIT_ACTIONS (packages/plugin-api/src/audit-actions.ts), so an audit reader finds them all in one place. Read it from there: operationAuditAction("exec") or CORE_AUDIT_ACTIONS.draftLoad.action; a new action goes into CORE_AUDIT_ACTIONS with a line on what it records.',
  "install-secret-reach":
    "Reaches into the secrets plugin installs hold themselves outside plugins/secrets/install-secrets.ts: text naming plugin_install_secret (reads included), or an import or use of readInstallSecret (under any alias) outside the plugin host's secrets.get (plugins/worker-host/host.ts) and a plugin service's environment (plugins/services/secrets.ts). Such a secret never reaches a Thread's commands or any other reader (wiki/hosted-slack-one-click.md, question 3). Call plugins/secrets/install-secrets.ts, and add a reader to INSTALL_SECRET_READERS only with review.",
  "queued-drops-outside-owner":
    "Ways to drop a Thread's queued messages outside threads/queue-drop.ts: stopThreadAgent or withdrawThreadMessage named, a call of agent.stop or agent.withdraw, or a string naming the agent's /abort route (auth/enforce-thread-active.ts only lets Stop through on an archived Thread). A queued message carried the chat authors waiting when it was admitted, and Flue copies that chat only when the agent reads the message, so dropping it any other way loses whose words the next response reads. Call dropQueued (one message, or Stop of all), which gives them back.",
  "agent-newest-requester":
    "Names that bypass the response's authors in agents/dx-agent.ts: the newest message's author alone (requesterUserId, deliveryRequester), one delivery's authors (deliveryAuthors), or a hand-built list (responseAuthorsOf, which nothing in apps/core/src names but spaces/agent/response-requesters.ts and the type's own module). The tool factories take ResponseAuthors, which only useResponseRequesters builds. When several people's messages join one response, the newest author is not who the response acts for: a teammate's request the owner's \"thanks\" joined would run as the owner's. Hand tools the response's authors (useResponseRequesters over deliveryAuthors) and let each ask responseActor (spaces/agent/response-actor.ts).",
  "source-control-thread-reads":
    "Reads of the threads table (FROM or JOIN threads, in a string or template) in source-control/. Source control answers questions about repositories and connections and is handed the Thread's ids and owner; dx picks the Thread (#2947 moved openingThread to automations/). Take the value as a parameter instead of reading threads.",
  "plugin-guard-readers":
    'Reads of DX_PLUGIN_GUARDS (a member named so, or a destructured key), and imports or member reads of PLUGIN_GUARDS or brandGuardOverride, outside plugins/guards.ts. A guard is an operator setting with one reader, guard(bindings, name), so the operator\'s number always applies (wiki/plugin-objects-design.md, "Limits: ceilings and guards"). Call guard() instead of reading the setting or the defaults.',
  "install-timer-deletes":
    "Statements deleting from or dropping install_timer (an install's timers, in its Durable Object), also built from string pieces, anywhere but the cancel, #delivered, and emptyIfNoTimers methods of plugins/timers/object-timers.ts, and storage deleteAll calls in plugins/timers/ and plugins/hosts/durable/ anywhere but emptyIfNoTimers and object.ts's destroy (only for a removed install). Each must be the method's own code, not a closure in it. A timer never vanishes: it fires and is deleted, is cancelled, is destroyed with its removed install, or stays as failed (wiki/plugin-objects-design.md, \"Timers\"). Mark it failed instead of deleting it.",
  "plugin-files-prefix":
    'Strings naming the R2 prefix of plugins\' files ("plugin-files/", also built from string pieces) outside plugins/files/store.ts. One file writes and deletes an install\'s files and their rows, so a row is written before its object and deleted only after it, and the removal purge finds every object (wiki/plugin-files-design.md, "Where the bytes live"). Call the store\'s functions instead of building a key.',
  "object-facets":
    "Uses of Durable Object facets (a `facets` member, as in `ctx.facets`) and of `getDurableObjectClass` (a member or an import) outside plugins/objects/enter.ts. A plugin's class is loaded and mounted in one place, which remounts only forward to a higher activation and answers `busy` to an older one, so a late call never rolls a plugin's code back over its data (wiki/plugin-objects-design.md, \"Loading and versions\"). Call enterFacet, refreshFacet, closeFacet, or deleteFacet instead.",
  "tool-name-literals":
    'Strings equal to a dx agent tool\'s name (one with an underscore, from packages/domain/src/agent-tools/catalog.ts) in Core, the transcript package, or the web app, other than a tool\'s own `name:` and agentTool("…") arguments. Derive the list from the catalog (agentToolsWhere, agentToolEntry) or write the name as agentTool("…").',
};

/**
 * Each owner module and the providers only it may name. A provider's
 * pattern matches identifiers, string text, and import paths. Orb providers
 * whose ids are common words (cloudflare, docker, local, runner) are left
 * out: Cloudflare is also the platform Core runs on.
 */
export const PROVIDER_OWNERS = [
  {
    owner: "source-control",
    // The GitHub Copilot model provider signs in with GitHub.
    alsoAllowed: ["settings/model-subscriptions/github-copilot/"],
    providers: {
      // GitHub Copilot is a model provider, not source control.
      github: /github(?![-_ ]?copilot)/i,
      bitbucket: /bitbucket/i,
      gitlab: /gitlab/i,
    },
  },
  {
    // GitHub's own event and action names: a provider's words, so only its
    // adapter reads them. Matched whole, so "status" in prose does not
    // count. "status" and "pull_request" are left out: dx uses both as its
    // own words (a Space's change kind, a SQL alias, every HTTP status).
    owner: "source-control/github",
    providers: {
      githubEvents:
        /^(?:workflow_run|workflow_job|check_run|check_suite|pull_request_review|pull_request_review_comment|pull_request_review_thread|issue_comment|merge_group|synchronize|reopened|ready_for_review)$/,
    },
  },
  {
    owner: "execution",
    providers: {
      e2b: /e2b/i,
      freestyle: /freestyle/i,
      agent37: /agent37/i,
      lizard: /lizard/i,
      // Not "sailboat" in icon names.
      boat: /(?<![a-z])boat|Boat|BOAT/,
    },
  },
];

/**
 * Outside services that only a plugin provides, as a channel kind: no
 * folder of Core owns them, so channel-names counts them everywhere.
 */
export const CHANNEL_NAMES = {
  slack: /slack/i,
  telegram: /telegram/i,
  discord: /discord/i,
};

/**
 * Contracts a provider or plugin implements: each file under apps/core/src
 * and the types in it that make up the contract. The contract and every type
 * it reaches take values, never a platform handle or SQL text
 * (contract-handles). Code in the same file that is not part of the contract,
 * such as the service built over it, is not measured.
 */
export const CONTRACTS = {
  "source-control/provider.ts": ["SourceControlProvider"],
  "source-control/token-renewal.ts": ["ProviderTokenRenewal"],
};
/** Counts at zero that may never rise again: --update cannot record them. */
const ZERO_COUNTS = [
  // 0 since it was added: every drop goes through dropQueued.
  "queued-drops-outside-owner",
  // 0 since it was added: tools get every author (responseActor).
  "agent-newest-requester",
  // 0 since every action is read from the operation table or CORE_AUDIT_ACTIONS.
  "audit-action-literals",
  "contract-handles",
  "inner-app-services",
  "install-secret-reach",
  "owned-table-writes",
  // 0 since #3042: source control is handed a branded SourceThreadRead.
  "source-control-thread-reads",
  // 0 from the start: one reader of the operator's guards, and timers
  // deleted only when handled or cancelled (wiki/plugin-objects-design.md).
  "plugin-guard-readers",
  "install-timer-deletes",
  // 0 from the start: one module loads and mounts a plugin's class.
  "object-facets",
  // 0 from the start: one module names the plugin files' R2 prefix.
  "plugin-files-prefix",
];
/** The agent whose tools act for the response's authors. */
const AGENT_MODULE = "agents/dx-agent.ts";
/** Names of the newest message's author alone, in the agent's module. */
const NEWEST_REQUESTER_NAMES = new Set([
  "requesterUserId",
  "deliveryRequester",
  "deliveryAuthors",
  "responseAuthorsOf",
]);
const newestRequester = (ast) => {
  let count = 0;
  traverse(ast, {
    Identifier(node) {
      if (NEWEST_REQUESTER_NAMES.has(node.node.name)) count += 1;
    },
  });
  return count;
};
/**
 * The modules that may build a response's authors: the hook, and the type's
 * own module.
 */
const RESPONSE_AUTHORS_BUILDERS = [
  "spaces/agent/response-requesters.ts",
  "spaces/agent/response-authors.ts",
];
/** Names of the hand-built author list anywhere else in Core. */
const handBuiltAuthors = (ast) => {
  let count = 0;
  traverse(ast, {
    Identifier(node) {
      if (node.node.name === "responseAuthorsOf") count += 1;
    },
  });
  return count;
};
/** The modules that may drop a Thread's queued messages. */
const QUEUE_DROP_OWNERS = [
  "threads/queue-drop.ts",
  // The Thread's own agent, as dropQueued drives it.
  "threads/queue-drop-agent.ts",
  "threads/agent-routes.ts",
  // Lets a person's Stop through on an archived Thread; drops nothing.
  "auth/enforce-thread-active.ts",
];
const QUEUE_DROP_NAMES = new Set(["stopThreadAgent", "withdrawThreadMessage"]);
/** Withdraws and Stops of queued messages outside dropQueued. */
const queuedDrops = (ast) => {
  let count = 0;
  traverse(ast, {
    Identifier(node) {
      if (QUEUE_DROP_NAMES.has(node.node.name)) count += 1;
    },
    CallExpression(node) {
      const callee = node.node.callee;
      if (
        callee.type === "MemberExpression" &&
        callee.object.type === "Identifier" &&
        callee.object.name === "agent" &&
        callee.property.type === "Identifier" &&
        (callee.property.name === "stop" || callee.property.name === "withdraw")
      )
        count += 1;
    },
    StringLiteral(node) {
      if (/\/abort\b/.test(node.node.value)) count += 1;
    },
    TemplateElement(node) {
      if (/\/abort\b/.test(node.node.value.raw)) count += 1;
    },
  });
  return count;
};
/** dx's own bundled plugins, which plugin-names leaves out. */
const BUNDLED_PLUGINS = "plugins/code/";
/** The one module that holds install secrets. */
const INSTALL_SECRETS_MODULE = "plugins/secrets/install-secrets.ts";
/** The only files that read an install secret's value, besides its module. */
const INSTALL_SECRET_READERS = [
  "plugins/worker-host/host.ts",
  "plugins/services/secrets.ts",
];
/** Counts text naming plugin_install_secret and uses of readInstallSecret. */
const installSecretReach = (ast, sourcePath) => {
  // The module itself, by name: a new file beside it is a new reader.
  if (sourcePath === INSTALL_SECRETS_MODULE) return 0;
  let count = 0;
  const reader = !INSTALL_SECRET_READERS.includes(sourcePath);
  traverse(ast, {
    StringLiteral(node) {
      if (node.node.value.includes("plugin_install_secret")) count += 1;
      // A computed property, such as module["readInstallSecret"].
      else if (reader && node.node.value === "readInstallSecret") count += 1;
    },
    TemplateElement(node) {
      if (node.node.value.raw.includes("plugin_install_secret")) count += 1;
    },
    // An import counts by the name it imports, so an alias counts too.
    ImportSpecifier(node) {
      const imported = node.node.imported;
      if (reader && (imported.name ?? imported.value) === "readInstallSecret")
        count += 1;
    },
    Identifier(node) {
      if (
        reader &&
        node.node.name === "readInstallSecret" &&
        !node.parentPath?.isImportSpecifier()
      )
        count += 1;
    },
  });
  return count;
};
/** Tables one folder below the top level writes, and the folder. */
const TABLE_OWNERS = {
  plugin_event: "plugins/events",
  plugin_event_delivery: "plugins/events",
  // A plugin's own object instances (plugins/objects/client.ts, sweep.ts).
  plugin_object: "plugins/objects",
  // What the minute sweep last brought each install's instances to, and
  // where its walk stopped (plugins/objects/sweep.ts, migration 0288).
  plugin_object_install: "plugins/objects",
  plugin_object_sweep: "plugins/objects",
  // Secrets an install holds itself; every other folder calls its functions.
  plugin_install_secret: "plugins/secrets",
  // An install's web/ file rows, written with its R2 objects; an owner may
  // be one file (#3164).
  trusted_plugin_web_file: "settings/plugins/bundles/web-files.ts",
  // An install's files and its counter (wiki/plugin-files-design.md).
  plugin_file: "plugins/files/store.ts",
  plugin_file_usage: "plugins/files/store.ts",
  // What Bitbucket answered about a person's own reach, kept a few minutes
  // (#3181); it leaves with its connection by ON DELETE CASCADE.
  bitbucket_reach_check: "source-control/bitbucket/reach.ts",
  // The apps a person pins to their dock, in order (migration 0290).
  dock_pin: "dock/pins.ts",
};

/** Whether a source path is inside its table's owner: a folder or a file. */
const ownsTable = (sourcePath, owner) =>
  sourcePath === owner || sourcePath.startsWith(`${owner}/`);
/**
 * Members a contract may not have: a Worker secret's name, and the names of
 * the deployment's D1 objects, are the installation's, not the provider's.
 */
const CONTRACT_MEMBER_NAMES = new Set(["secret", "schemaObjects"]);

/** Whether a type is a string-index record: `{ [k: string]: T }` or `Record<string, T>`. */
const stringIndexRecord = (type) =>
  (type?.type === "TSTypeLiteral" &&
    type.members.some(
      (member) =>
        member.type === "TSIndexSignature" &&
        member.parameters[0]?.typeAnnotation?.typeAnnotation?.type ===
          "TSStringKeyword",
    )) ||
  (type?.type === "TSTypeReference" &&
    type.typeName.type === "Identifier" &&
    ["Record", "Readonly"].includes(type.typeName.name) &&
    ((type.typeName.name === "Record" &&
      (type.typeArguments ?? type.typeParameters)?.params?.[0]?.type ===
        "TSStringKeyword") ||
      (type.typeName.name === "Readonly" &&
        stringIndexRecord(
          (type.typeArguments ?? type.typeParameters)?.params?.[0],
        ))));

const PLATFORM_HANDLES = new Set([
  "Bindings",
  "D1Database",
  "D1DatabaseSession",
  "D1PreparedStatement",
  "R2Bucket",
  "KVNamespace",
  "DurableObjectNamespace",
  "DurableObjectStub",
  "Fetcher",
  "Queue",
  "Ai",
]);

/**
 * Functions that build services from env where a request or an agent enters,
 * outside a class or handler cloudflare.ts exports, by file under
 * apps/core/src. Each is an entry point the Worker cannot export.
 */
export const ENTRY_BUILDERS = {
  // provideThreads' per-request build: Hono middleware where a request
  // enters the Worker (wiki/architecture-direction.md, Progress and drift).
  "threads/threads.ts": ["requestThreads"],
  // provideLinkedAccounts' per-request build, beside provideThreads
  // (notifications/accounts.ts, arriving with PR #2911).
  "notifications/accounts.ts": ["requestLinkedAccounts"],
  // The Thread workspaces service (execution/execution-workspaces.ts), built
  // once for the Worker where it starts: app.ts's middleware for requests,
  // cloudflare.ts for Claude Code mode, and the agent's Durable Object
  // (Flue generates it, so cloudflare.ts cannot export it) for its runs.
  "app.ts": ["provideExecutionWorkspaces"],
  "cloudflare.ts": ["workerExecutionWorkspaces"],
  "runtime/agent-composition.ts": ["agentExecutionWorkspaces"],
  // A request mounted without app.ts's middleware (ownerRequest, which agent
  // tools, automations, and plugins call) builds the service from its own
  // bindings, as requestThreads and requestSourceControl do.
  "execution/execution-workspaces.ts": ["requestExecutionWorkspaces"],
  // Flue generates the agent's Durable Object from agents/dx-agent.ts, so
  // cloudflare.ts cannot export it; these build once where it starts.
  "plugins/agent-context.ts": [
    "agentThreads",
    "agentAccounts",
    "agentSourceControl",
  ],
  // A plugin call is its own entry: withHost builds LinkedAccounts once per
  // call so the host never does (architecture direction, Progress and drift).
  "plugins/worker-host/worker-calls.ts": ["withHost"],
};
/**
 * Functions that build a service from bindings without being a fromEnv: a
 * call of one counts like X.fromEnv(…). registeredOrbBilling builds the
 * deployment's Orb billing policy (execution/orb-billing-registration.ts);
 * ExecutionWorkspaces.fromEnv builds it once and hands it out.
 */
const BUILDER_FUNCTIONS = new Set(["registeredOrbBilling"]);
/** The Worker's entry: what it exports is where a service may be built. */
const WORKER_ENTRY = "cloudflare.ts";
/** Where limit-text-literals looks: the operation table and the hooks. */
/** The web and native clients' shared logic, which states limits to people. */
const LIMIT_TEXT_CLIENT = "packages/client/src";
const LIMIT_TEXT_FILES = [
  "packages/plugin-api/src/hooks.ts",
  "packages/plugin-api/src/operations.ts",
];
const NUMBER_WORDS =
  "one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|ninety|hundred|thousand";
const LIMIT_TEXT = new RegExp(
  // A number in digits or words, then a unit: "280 characters", "five
  // minutes". Or "a"/"an" before a unit: "within a minute", "up to an
  // hour". Not a rate's denominator after a plural ("messages a minute",
  // read from the table), and not "a second", usually the ordinal.
  `\\b(?:\\d[\\d,_]*(?:\\.\\d+)?|(?:${NUMBER_WORDS})(?:[- ](?:${NUMBER_WORDS}))*)\\s*(?:characters?|seconds?|minutes?|hours?|days?)\\b|(?<![A-Za-z]s\\s)\\ban?\\s+(?:character|minute|hour|day)\\b`,
  "gi",
);

/** Numbers with a unit in a file's string and template text. */
const limitTextLiterals = (ast) => {
  let count = 0;
  const check = (text) => {
    count += [...text.matchAll(LIMIT_TEXT)].length;
  };
  traverse(ast, {
    StringLiteral(node) {
      check(node.node.value);
    },
    TemplateElement(node) {
      check(node.node.value.cooked ?? node.node.value.raw);
    },
  });
  return count;
};

/** The one place plugin limits are written, and where its readers live. */
const PLUGIN_LIMITS_FILE = "packages/plugin-api/src/limits.ts";
const PLUGIN_LIMIT_READERS = [CORE_SOURCE, "apps/web/src"];
/**
 * Whether a file reads the operation table or PLUGIN_LIMITS. plugin-limit-
 * literals looks in every folder under plugins/ that holds such a file (an
 * operation's binding lives there), and in each such file elsewhere, such
 * as notifications/plugin-send.ts.
 */
const PLUGIN_MODULE = "plugins/";
const readsOperationTable = (ast) => {
  let reads = false;
  traverse(ast, {
    Identifier(node) {
      // The table, its limits, or the dispatcher that answers from it: a
      // route that hands requests to `dispatchPluginOperation` binds them.
      if (
        [
          "PLUGIN_OPERATIONS",
          "PLUGIN_LIMITS",
          "dispatchPluginOperation",
        ].includes(node.node.name)
      )
        reads = true;
    },
  });
  return reads;
};

/** The harness module, the one place that may read `claude-code` ids. */
const HARNESS_OWNER = "claude-code";
const HARNESS_IDENTIFIERS = new Set([
  "isClaudeCodeModel",
  "CLAUDE_CODE_PROVIDER_ID",
]);
const isHarnessText = (text) =>
  text === "claude-code" || text.startsWith("claude-code/");

/**
 * The files that compose the Worker: they mount each module's routes and
 * export its Durable Objects, so they may import any file of a module.
 */
const COMPOSITION_ROOTS = ["app.ts", "cloudflare.ts"];
/** The baseline's list of modules with an entry, beside the counts. */
const ENTRY_MODULES = "entry-modules";
/** Printed when a module listed in the baseline has lost its entry. */
const LOST_MODULE =
  "A module whose entry file is gone (a folder X/ that held X/X.ts, or one in MODULE_ENTRIES) loses the protection entry-bypass gives it, so it fails like a rise and --update refuses it: restore the entry file, or give the folder its new one in MODULE_ENTRIES.";

/**
 * Files beside a module's entry that callers outside may still import, by
 * module and file name: each is rendered from a release template, so the
 * public export swaps it for its own (decided 12-03: listed by file name,
 * not by pattern).
 */
export const ENTRY_EXCEPTIONS = {
  execution: [
    "credit-expiry-registration.ts",
    "deployment-orbs-registration.ts",
    "orb-billing-registration.ts",
    "orb-retention-registration.ts",
  ],
};

/**
 * Modules with one way in whose entry is not named after the folder: a
 * folder under apps/core/src and its entry file. A folder X that holds X/X.ts
 * has that entry without being listed. A folder is listed here once no file
 * outside it imports past its entry: the check refuses a new entry with any
 * import past it, where it records them for a new X/X.ts.
 * Code outside the folder imports only the entry. Each listed module
 * complied when it was added; a later step that gives a module an entry
 * adds it here.
 */
export const MODULE_ENTRIES = {
  email: "sender.ts",
  health: "handler.ts",
  models: "models.ts",
  onboarding: "routes.ts",
  "orb-metrics": "samples.ts",
  readiness: "handler.ts",
  shell: "routes.ts",
  "sidebar-layout": "routes.ts",
  site: "page-not-found.ts",
  "thread-services": "manifest.ts",
  conversations: "receive.ts",
  transcript: "transcript-routes.ts",
  "workers-ai": "clef.ts",
};

const normalized = (path) => path.split(sep).join("/");
const walk = (directory) =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
const isProductionSource = (path) =>
  extname(path) === ".ts" &&
  !path.endsWith(".d.ts") &&
  !path.includes(".test.") &&
  !path.includes(".spec.") &&
  !normalized(path).split("/").includes("testing");

/** A glob as the public export reads it: `**` crosses folders, `*` does not. */
const globPattern = (glob) =>
  new RegExp(
    `^${glob
      .split("**")
      .map((part) =>
        part
          .split("*")
          .map((piece) => piece.replace(/[|\\{}()[\]^$+?.]/g, "\\$&"))
          .join("[^/]*"),
      )
      .join(".*")}$`,
  );

/**
 * Whether the public export ships a repository path as it is. Files it
 * leaves out or replaces (export.json's private globs and source excludes)
 * are not measured, so the public tree, which has no export.json, measures
 * the same counts and the baseline names no private file.
 */
const exportedPathFilter = (root, { privateOnly = false } = {}) => {
  const path = join(root, EXPORT_CONFIG);
  if (!existsSync(path)) return () => true;
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  const privatePatterns = (manifest.private ?? []).map(globPattern);
  const excludes = privateOnly
    ? []
    : (manifest.sources ?? []).flatMap(({ from, exclude = [] }) =>
        exclude.map((glob) => globPattern(`${from}/${glob}`)),
      );
  return (repositoryPath) =>
    ![...privatePatterns, ...excludes].some((pattern) =>
      pattern.test(repositoryPath),
    );
};

/**
 * The public files the export renders from a template in place of a private
 * file, by repository path, each with its template's text. In the public tree
 * (no export config) the files already are the templates.
 */
const publicTemplates = (root) => {
  const path = join(root, EXPORT_CONFIG);
  if (!existsSync(path)) return new Map();
  const templates = join(root, dirname(EXPORT_CONFIG), "templates");
  return new Map(
    (JSON.parse(readFileSync(path, "utf8")).generated ?? [])
      .filter((output) => output.startsWith(`${CORE_SOURCE}/`))
      .map((output) => [output, join(templates, output.split("/").at(-1))])
      .filter(([, template]) => existsSync(template))
      .map(([output, template]) => [output, readFileSync(template, "utf8")]),
  );
};

const parsed = (source, path) =>
  parse(source, {
    sourceType: "module",
    sourceFilename: path,
    plugins: path.endsWith(".tsx") ? ["typescript", "jsx"] : ["typescript"],
  });

/** Resolves a relative import to a file under the source root, or undefined. */
const resolveImport = (fromPath, specifier) => {
  if (!specifier.startsWith(".")) return undefined;
  const raw = resolve(dirname(fromPath), specifier);
  const base = raw.replace(/\.js$/, "");
  return [`${base}.ts`, join(base, "index.ts"), raw].find(existsSync);
};

const moduleOf = (sourcePath) => sourcePath.split("/")[0];

/** Whether an import or export-from declaration brings in only types. */
const typeOnly = (node) =>
  node.importKind === "type" ||
  node.exportKind === "type" ||
  (node.specifiers?.length > 0 &&
    node.specifiers.every(
      (specifier) =>
        specifier.importKind === "type" || specifier.exportKind === "type",
    ));

/** Imports that run at runtime: every importSpecifiers one but type-only. */
const runtimeImportSpecifiers = (ast) => {
  const found = [];
  traverse(ast, {
    ImportDeclaration(node) {
      if (!typeOnly(node.node)) found.push(node.node.source.value);
    },
    ExportNamedDeclaration(node) {
      if (node.node.source && !typeOnly(node.node))
        found.push(node.node.source.value);
    },
    ExportAllDeclaration(node) {
      if (node.node.exportKind !== "type") found.push(node.node.source.value);
    },
    CallExpression(node) {
      const [argument] = node.node.arguments;
      if (
        node.node.callee.type === "Import" &&
        argument?.type === "StringLiteral"
      )
        found.push(argument.value);
    },
    ImportExpression(node) {
      if (node.node.source.type === "StringLiteral")
        found.push(node.node.source.value);
    },
  });
  return found;
};

/**
 * Members of every strongly connected component with two or more nodes in a
 * graph of `Map<node, Set<node>>` (Tarjan's algorithm, iterative).
 */
const nodesInCycles = (graph) => {
  const index = new Map();
  const low = new Map();
  const stack = [];
  const onStack = new Set();
  const inCycle = [];
  let next = 0;
  for (const start of graph.keys()) {
    if (index.has(start)) continue;
    const frames = [{ node: start, edges: [...(graph.get(start) ?? [])] }];
    index.set(start, next);
    low.set(start, next);
    next += 1;
    stack.push(start);
    onStack.add(start);
    while (frames.length > 0) {
      const frame = frames.at(-1);
      const edge = frame.edges.pop();
      if (edge !== undefined) {
        if (!index.has(edge)) {
          index.set(edge, next);
          low.set(edge, next);
          next += 1;
          stack.push(edge);
          onStack.add(edge);
          frames.push({ node: edge, edges: [...(graph.get(edge) ?? [])] });
        } else if (onStack.has(edge))
          low.set(frame.node, Math.min(low.get(frame.node), index.get(edge)));
        continue;
      }
      frames.pop();
      const parent = frames.at(-1);
      if (parent !== undefined)
        low.set(
          parent.node,
          Math.min(low.get(parent.node), low.get(frame.node)),
        );
      if (low.get(frame.node) !== index.get(frame.node)) continue;
      const component = [];
      let member;
      do {
        member = stack.pop();
        onStack.delete(member);
        component.push(member);
      } while (member !== frame.node);
      if (component.length > 1) inCycle.push(...component);
    }
  }
  return inCycle;
};

const MIGRATIONS = "apps/core/migrations";

/**
 * Every table the public migrations create or rename to, lower-cased. The
 * export publishes migrations apart from the source tree and leaves out only
 * private ones, so only export.json's private globs apply here.
 */
const migrationTables = (root) => {
  const directory = join(root, MIGRATIONS);
  if (!existsSync(directory)) return new Set();
  const exported = exportedPathFilter(root, { privateOnly: true });
  const tables = new Set();
  const created =
    /\bcreate\s+(?:virtual\s+)?table\s+(?:if\s+not\s+exists\s+)?["`[]?(\w+)|\brename\s+to\s+["`[]?(\w+)/gi;
  for (const name of readdirSync(directory).sort()) {
    if (extname(name) !== ".sql" || !exported(`${MIGRATIONS}/${name}`))
      continue;
    for (const match of readFileSync(join(directory, name), "utf8").matchAll(
      created,
    ))
      tables.add((match[1] ?? match[2]).toLowerCase());
  }
  return tables;
};

const TABLE_WRITE =
  /\b(?:insert\s+(?:or\s+\w+\s+)?into|replace\s+into|delete\s+from)\s+["`[]?(\w+)|\bupdate\s+(?:or\s+\w+\s+)?["`[]?(\w+)["`\]]?\s+set\b/gi;

/** Tables a file writes in SQL string or template literal text. */
const writtenTables = (ast, tables) => {
  const written = new Set();
  const check = (text) => {
    for (const match of text.matchAll(TABLE_WRITE)) {
      const table = (match[1] ?? match[2]).toLowerCase();
      if (tables.has(table)) written.add(table);
    }
  };
  traverse(ast, {
    StringLiteral(node) {
      check(node.node.value);
    },
    TemplateLiteral(node) {
      check(node.node.quasis.map((quasi) => quasi.value.raw).join(" ? "));
    },
  });
  return written;
};

/** Every import, export-from, and literal dynamic import: `{ specifier }`. */
const importSpecifiers = (ast) => {
  const found = [];
  traverse(ast, {
    ImportDeclaration(node) {
      found.push(node.node.source.value);
    },
    ExportNamedDeclaration(node) {
      if (node.node.source) found.push(node.node.source.value);
    },
    ExportAllDeclaration(node) {
      found.push(node.node.source.value);
    },
    CallExpression(node) {
      const [argument] = node.node.arguments;
      if (
        node.node.callee.type === "Import" &&
        argument?.type === "StringLiteral"
      )
        found.push(argument.value);
    },
    ImportExpression(node) {
      if (node.node.source.type === "StringLiteral")
        found.push(node.node.source.value);
    },
  });
  return found;
};

/**
 * The name of a function that only forwards to this call: an arrow whose
 * body is the call, or a function whose one statement returns it.
 */
const forwardingWrapper = (call) => {
  const fn = call.getFunctionParent();
  if (fn === null) return undefined;
  const body = fn.node.body;
  const awaited = (node) =>
    node?.type === "AwaitExpression" ? node.argument : node;
  const forwards =
    awaited(body) === call.node ||
    (body.type === "BlockStatement" &&
      body.body.length === 1 &&
      body.body[0].type === "ReturnStatement" &&
      awaited(body.body[0].argument) === call.node);
  if (!forwards) return undefined;
  if (fn.isFunctionDeclaration() && fn.node.id) return fn.node.id.name;
  const parent = fn.parentPath;
  if (parent?.isVariableDeclarator() && parent.node.id.type === "Identifier")
    return parent.node.id.name;
  return undefined;
};

const isOwnerRequestModule = (absolutePath, specifier) =>
  normalized(resolveImport(absolutePath, specifier) ?? "").endsWith(
    "/threads/owner-request.ts",
  );

/** Whether an expression is `import()` or `await import()` of owner-request. */
const importsOwnerRequest = (absolutePath, expression) => {
  const node =
    expression?.type === "AwaitExpression" ? expression.argument : expression;
  const source =
    node?.type === "ImportExpression"
      ? node.source
      : node?.type === "CallExpression" && node.callee.type === "Import"
        ? node.arguments[0]
        : undefined;
  return (
    source?.type === "StringLiteral" &&
    isOwnerRequestModule(absolutePath, source.value)
  );
};

const propertyName = (node) =>
  node.type === "Identifier" ? node.name : node.value;

const routeCalls = (ast, absolutePath) => {
  // Local names that call ownerRequest, and names of its module namespace.
  const ownerRequest = new Set();
  const namespaces = new Set();
  const honoApps = new Set();
  const mounted = new Set();
  traverse(ast, {
    ImportDeclaration(node) {
      if (!isOwnerRequestModule(absolutePath, node.node.source.value)) return;
      for (const specifier of node.node.specifiers) {
        if (
          specifier.type === "ImportSpecifier" &&
          propertyName(specifier.imported) === "ownerRequest"
        )
          ownerRequest.add(specifier.local.name);
        if (specifier.type === "ImportNamespaceSpecifier")
          namespaces.add(specifier.local.name);
      }
    },
    VariableDeclarator(node) {
      const { id, init } = node.node;
      // const { ownerRequest } = await import("…/owner-request.js"), or
      // const routes = await import("…/owner-request.js").
      if (importsOwnerRequest(absolutePath, init)) {
        if (id.type === "Identifier") namespaces.add(id.name);
        if (id.type === "ObjectPattern")
          for (const property of id.properties)
            if (
              property.type === "ObjectProperty" &&
              propertyName(property.key) === "ownerRequest"
            )
              ownerRequest.add(
                property.value.type === "AssignmentPattern"
                  ? property.value.left.name
                  : property.value.name,
              );
      }
      if (
        node.node.id.type === "Identifier" &&
        init?.type === "NewExpression" &&
        init.callee.type === "Identifier" &&
        init.callee.name === "Hono"
      )
        honoApps.add(node.node.id.name);
    },
  });
  const calls = [];
  traverse(ast, {
    CallExpression(node) {
      const callee = node.node.callee;
      if (callee.type === "Identifier") calls.push({ node, name: callee.name });
      // routes.ownerRequest(…) or (await import("…")).ownerRequest(…).
      if (
        callee.type === "MemberExpression" &&
        !callee.computed &&
        callee.property.type === "Identifier" &&
        callee.property.name === "ownerRequest"
      ) {
        if (
          callee.object.type === "Identifier" &&
          namespaces.has(callee.object.name)
        ) {
          const name = `${callee.object.name}.ownerRequest`;
          ownerRequest.add(name);
          calls.push({ node, name });
        } else if (importsOwnerRequest(absolutePath, callee.object)) {
          ownerRequest.add("import().ownerRequest");
          calls.push({ node, name: "import().ownerRequest" });
        }
      }
      if (
        callee.type === "MemberExpression" &&
        callee.object.type === "Identifier" &&
        callee.property.type === "Identifier"
      ) {
        if (callee.property.name === "route") mounted.add(callee.object.name);
        if (["request", "fetch"].includes(callee.property.name))
          calls.push({
            node,
            name: `${callee.object.name}.${callee.property.name}`,
            app: callee.object.name,
          });
      }
    },
  });
  // A function that only forwards to ownerRequest and is called in this
  // file is a wrapper: each of its callers makes a route call, and its own
  // forwarding call does not count.
  const called = new Set(calls.map((call) => call.name));
  let wrappers = new Set(ownerRequest);
  for (;;) {
    const next = new Set(wrappers);
    for (const call of calls) {
      const wrapper = wrappers.has(call.name)
        ? forwardingWrapper(call.node)
        : undefined;
      if (wrapper !== undefined && called.has(wrapper)) next.add(wrapper);
    }
    if (next.size === wrappers.size) break;
    wrappers = next;
  }
  return calls.filter((call) => {
    if (call.app !== undefined)
      return honoApps.has(call.app) && mounted.has(call.app);
    return (
      wrappers.has(call.name) && !wrappers.has(forwardingWrapper(call.node))
    );
  }).length;
};

/** Whether a type annotation is the whole Bindings record. */
const wholeBindings = (type, names) => {
  if (type == null) return false;
  // Parameters<typeof X.fromEnv>[0]: the Bindings a service is built from,
  // by another name.
  if (type.type === "TSIndexedAccessType") {
    const object = type.objectType;
    const [argument] =
      (object?.typeArguments ?? object?.typeParameters)?.params ?? [];
    return (
      object?.type === "TSTypeReference" &&
      object.typeName.type === "Identifier" &&
      object.typeName.name === "Parameters" &&
      argument?.type === "TSTypeQuery" &&
      argument.exprName.type === "TSQualifiedName" &&
      argument.exprName.right.name === "fromEnv"
    );
  }
  if (type.type === "TSTypeAnnotation")
    return wholeBindings(type.typeAnnotation, names);
  if (type.type === "TSParenthesizedType")
    return wholeBindings(type.typeAnnotation, names);
  if (type.type === "TSUnionType" || type.type === "TSIntersectionType")
    return type.types.some((member) => wholeBindings(member, names));
  if (type.type !== "TSTypeReference" || type.typeName.type !== "Identifier")
    return false;
  if (names.has(type.typeName.name)) return true;
  return (
    type.typeName.name === "Readonly" &&
    wholeBindings(
      (type.typeArguments ?? type.typeParameters)?.params?.[0],
      names,
    )
  );
};

/** Functions in a file with a parameter typed as the whole Bindings record. */
const bindingsParameters = (ast) => {
  const names = new Set(["Bindings"]);
  traverse(ast, {
    ImportSpecifier(node) {
      if (propertyName(node.node.imported) === "Bindings")
        names.add(node.node.local.name);
    },
  });
  const parameterType = (parameter) => {
    if (parameter.type === "TSParameterProperty")
      return parameterType(parameter.parameter);
    if (parameter.type === "AssignmentPattern")
      return parameter.left.typeAnnotation;
    return parameter.typeAnnotation;
  };
  let count = 0;
  traverse(ast, {
    Function(node) {
      if (
        node.node.params.some((parameter) =>
          wholeBindings(parameterType(parameter), names),
        )
      )
        count += 1;
    },
    // `const bindings = context.env` holds the whole record as a parameter
    // typed Bindings would (notifications/routes.ts, 12-03).
    VariableDeclarator(node) {
      const { id } = node.node;
      // context.env as Bindings, context.env!, context.env ?? {}.
      let init = node.node.init;
      while (
        init?.type === "TSAsExpression" ||
        init?.type === "TSNonNullExpression" ||
        init?.type === "TSSatisfiesExpression" ||
        (init?.type === "LogicalExpression" && init.operator === "??")
      )
        init = init.type === "LogicalExpression" ? init.left : init.expression;
      if (
        id.type === "Identifier" &&
        BINDINGS_ALIASES.has(id.name) &&
        init?.type === "MemberExpression" &&
        init.object.type === "Identifier" &&
        REQUEST_CONTEXTS.has(init.object.name) &&
        propertyName(init.property) === "env"
      )
        count += 1;
    },
  });
  return count;
};

/** Local names that hold the whole Bindings record when read from context.env. */
const BINDINGS_ALIASES = new Set(["bindings", "env"]);
/** Names a Hono request context goes by in Core. */
const REQUEST_CONTEXTS = new Set(["context", "c"]);

/** Whether a type annotation names the type `name` anywhere in it. */
const namesType = (node, name) => {
  if (node === null || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some((each) => namesType(each, name));
  if (node.type === "Identifier" && node.name === name) return true;
  return Object.entries(node).some(
    ([key, value]) =>
      !["loc", "start", "end", "leadingComments", "trailingComments"].includes(
        key,
      ) && namesType(value, name),
  );
};
/** Whether a type annotation names Fragment anywhere in it. */
const namesFragment = (node) => namesType(node, "Fragment");

/**
 * Branded types only their owner may put on a value: the brand exists only
 * in types, so a cast anywhere else would forge one. Each says why only its
 * owner builds it.
 */
const BRAND_OWNERS = [
  {
    type: "WriteGuard",
    owner: "source-control/",
    why: "a grant check only source-control/ builds (#2967)",
  },
  {
    type: "SourceThreadRead",
    owner: "threads/",
    why: "a Thread read only threads/source-thread.ts builds, so a source-control provider cannot write { thread, active: true } itself (#3042)",
  },
  {
    type: "InstallManager",
    owner: "settings/plugins/bundles/access.ts",
    why: "proof the caller may change a plugin install, which only the plugin settings authorization (settings/plugins/bundles/access.ts) builds as it decides canMutate, so no route, not even one beside it, can turn a flag into one to run a manager-only hook such as conversation.places (#3063)",
  },
  {
    type: "CallerAdmission",
    owner: "plugins/objects/admission.ts",
    why: "proof a person passed a plugin object's declared access, which only admitCaller builds, so neither the socket route nor a screen's call reaches an instance by a check of its own (wiki/plugin-objects-design.md, \"Who may enter an instance\")",
  },
  {
    type: "AdmittedCaller",
    owner: "plugins/objects/admission.ts",
    why: "the viewer handed to a plugin object's class, which only callerFor builds from a CallerAdmission, so the host meets a person only once admitCaller let them in",
  },
];

/**
 * Casts that forge a brand outside its owner: `x as WriteGuard` (also
 * through `unknown`), `<WriteGuard>x`, `x satisfies WriteGuard`, and a value
 * typed WriteGuard straight from `as never`, `as any`, `as unknown`, or
 * `JSON.parse(…)`; the same for every type in BRAND_OWNERS. Listed as
 * `file:line: type`.
 */
const brandForgeries = (ast, sourcePath, path) => {
  const brands = BRAND_OWNERS.filter(
    ({ owner }) => !sourcePath.startsWith(owner),
  );
  if (brands.length === 0) return [];
  const found = [];
  const note = (node, type) =>
    found.push(`${path}:${node.loc?.start.line ?? 0}: ${type}`);
  const fromEscapeHatch = (node) => {
    let value = node;
    while (value?.type === "TSNonNullExpression") value = value.expression;
    if (
      (value?.type === "TSAsExpression" || value?.type === "TSTypeAssertion") &&
      ["TSNeverKeyword", "TSAnyKeyword", "TSUnknownKeyword"].includes(
        value.typeAnnotation.type,
      )
    )
      return true;
    return (
      value?.type === "CallExpression" &&
      value.callee.type === "MemberExpression" &&
      value.callee.object.type === "Identifier" &&
      value.callee.object.name === "JSON" &&
      propertyName(value.callee.property) === "parse"
    );
  };
  traverse(ast, {
    "TSAsExpression|TSTypeAssertion|TSSatisfiesExpression"(node) {
      for (const { type } of brands)
        if (namesType(node.node.typeAnnotation, type)) note(node.node, type);
    },
    VariableDeclarator(node) {
      const annotation = node.node.id.typeAnnotation;
      for (const { type } of brands)
        if (namesType(annotation, type) && fromEscapeHatch(node.node.init))
          note(node.node, type);
    },
  });
  return found;
};

/** A key that holds SQL text: sql, or a name ending in Sql. */
const SQL_KEY = /^sql$|Sql$/;

/**
 * Whether a function hands out SQL: declared to return a Fragment, or
 * returning an object literal with an sql (or …Sql) member.
 */
const returnsSql = (path) => {
  if (namesFragment(path.node.returnType)) return true;
  const sqlObject = (node) =>
    node?.type === "ObjectExpression" &&
    node.properties.some(
      (property) =>
        property.type === "ObjectProperty" &&
        SQL_KEY.test(propertyName(property.key) ?? ""),
    );
  if (sqlObject(path.node.body)) return true;
  let found = false;
  path.traverse({
    Function(inner) {
      inner.skip();
    },
    ReturnStatement(statement) {
      if (sqlObject(statement.node.argument)) found = true;
    },
  });
  return found;
};

/**
 * A file's exports that hand out SQL text, and what it re-exports:
 * `{ names, reExports: Map<name, { specifier, imported }>, stars }`.
 */
const sqlExports = (ast) => {
  const names = new Set();
  // Exported functions declared to return a WriteGuard: grant checks
  // source-control/ hands out on purpose. Listed, never counted.
  const guards = new Set();
  const reExports = new Map();
  const stars = [];
  const local = new Map();
  // Imported bindings: `import { x } from "./y.js"; export { x }` re-exports
  // x as `export { x } from "./y.js"` does, so it is followed to y.
  const imported = new Map();
  const guardLocals = new Set();
  traverse(ast, {
    Program(program) {
      for (const statement of program.get("body")) {
        if (
          statement.isImportDeclaration() &&
          statement.node.importKind !== "type"
        )
          for (const specifier of statement.node.specifiers)
            if (
              specifier.type === "ImportSpecifier" &&
              specifier.importKind !== "type"
            )
              imported.set(specifier.local.name, {
                specifier: statement.node.source.value,
                imported: propertyName(specifier.imported),
              });
        const declaration = statement.isExportNamedDeclaration()
          ? statement.get("declaration")
          : statement;
        if (declaration.isFunctionDeclaration() && declaration.node.id) {
          local.set(declaration.node.id.name, returnsSql(declaration));
          if (returnsGuard(declaration))
            guardLocals.add(declaration.node.id.name);
        }
        if (declaration.isVariableDeclaration())
          for (const declarator of declaration.get("declarations")) {
            const init = declarator.get("init");
            if (declarator.node.id.type !== "Identifier") continue;
            local.set(
              declarator.node.id.name,
              init.isFunction() ? returnsSql(init) : false,
            );
            if (init.isFunction() && returnsGuard(init))
              guardLocals.add(declarator.node.id.name);
          }
      }
      program.stop();
    },
  });
  traverse(ast, {
    ExportNamedDeclaration(node) {
      const { declaration, source, specifiers } = node.node;
      if (declaration?.type === "FunctionDeclaration" && declaration.id)
        if (SQL_KEY.test(declaration.id.name) || local.get(declaration.id.name))
          names.add(declaration.id.name);
      if (declaration?.type === "VariableDeclaration")
        for (const { id } of declaration.declarations)
          if (
            id.type === "Identifier" &&
            (SQL_KEY.test(id.name) || local.get(id.name))
          )
            names.add(id.name);
      if (declaration?.type === "FunctionDeclaration" && declaration.id)
        if (guardLocals.has(declaration.id.name))
          guards.add(declaration.id.name);
      if (declaration?.type === "VariableDeclaration")
        for (const { id } of declaration.declarations)
          if (id.type === "Identifier" && guardLocals.has(id.name))
            guards.add(id.name);
      for (const specifier of specifiers ?? []) {
        if (
          specifier.type !== "ExportSpecifier" ||
          specifier.exportKind === "type" ||
          node.node.exportKind === "type"
        )
          continue;
        const exported = propertyName(specifier.exported);
        const inner = propertyName(specifier.local);
        if (source)
          reExports.set(exported, { specifier: source.value, imported: inner });
        else if (imported.has(inner))
          reExports.set(exported, imported.get(inner));
        else if (SQL_KEY.test(exported) || local.get(inner))
          names.add(exported);
        else if (guardLocals.has(inner)) guards.add(exported);
      }
    },
    ExportAllDeclaration(node) {
      stars.push(node.node.source.value);
    },
  });
  return { names, guards, reExports, stars };
};

/** Whether a function is declared to return a WriteGuard. */
const returnsGuard = (path) => namesType(path.node.returnType, "WriteGuard");

/**
 * A Flue client, by its type, its constructor, or threadFlueClient, is the
 * Threads module's, app.ts included: a
 * module handed one can read history around Threads.read (#2801's
 * transcript read). The agent route helpers themselves live in
 * threads/agent-routes.ts, which entry-bypass keeps inside threads/. The
 * reference lifecycle is a development driver that talks to a deployed
 * agent from outside, as any HTTP client does.
 */
const THREAD_AGENT_HELPERS = [
  {
    names: new Set(["FlueClient", "createFlueClient", "threadFlueClient"]),
    allowed: ["threads/", "dev/"],
  },
];

const usesThreadAgentHelpers = (ast, sourcePath) => {
  const forbidden = THREAD_AGENT_HELPERS.filter(
    ({ allowed }) => !allowed.some((prefix) => sourcePath.startsWith(prefix)),
  );
  if (forbidden.length === 0) return false;
  const named = (name) => forbidden.some(({ names }) => names.has(name));
  let uses = false;
  traverse(ast, {
    Identifier(node) {
      if (named(node.node.name)) uses = true;
    },
    StringLiteral(node) {
      if (named(node.node.value)) uses = true;
    },
  });
  return uses;
};

/**
 * Plugin operations' rates are counted only by Core's dispatcher, through
 * plugins/rates/ (wiki/plugin-api-design.md, step 4): no other file counts a
 * plugin table's rows over a window of time to admit a call, or reads or
 * writes the rate table.
 */
const RATE_OWNER = "plugins/rates/";
const WINDOW_COUNT =
  /count\((?:\*|\w+)\)(?:\s+as\s+\w+)?\s+from\s+plugin_\w+[\s\S]*?\b(?:created|updated|admitted|sent|seen)_at\s*>|plugin_rate_admission/i;

const countsPluginRates = (ast, sourcePath) => {
  if (sourcePath.startsWith(RATE_OWNER)) return false;
  let counts = false;
  const check = (text) => {
    if (WINDOW_COUNT.test(text)) counts = true;
  };
  traverse(ast, {
    StringLiteral(node) {
      check(node.node.value);
    },
    TemplateLiteral(node) {
      check(node.node.quasis.map((quasi) => quasi.value.raw).join(" "));
    },
  });
  return counts;
};

/**
 * Files that mount `/v1/` paths on an app of their own and run no dx route
 * there, by file under apps/core/src, with why (inner-app-services).
 */
export const INNER_APPS_WITHOUT_ROUTES = {
  "threads/agent-routes.ts":
    "maps Flue's own handler to the path a browser reads; no dx route runs in it",
};

/**
 * inner-app-services: 1 when the file mounts `/v1/` routes on an app of its
 * own and gives its requests none of app.ts's request services.
 */
/** Functions that write a plugin audit row from the row they are handed. */
const AUDIT_ROW_WRITERS = new Set([
  "insertPluginAudit",
  "pluginAuditStatement",
]);

/**
 * audit-action-literals in one file: strings written as a plugin audit
 * row's action, directly in the row an audit writer is handed, or as the
 * argument of a function in the file that forwards that parameter as the
 * row's action (`#audit("agent.run", …)`, `auditSecret(…, "secrets.set")`).
 */
const auditActionLiterals = (ast) => {
  const calleeName = (callee) =>
    callee.type === "Identifier"
      ? callee.name
      : callee.type === "MemberExpression"
        ? callee.property.type === "PrivateName"
          ? `#${callee.property.id.name}`
          : propertyName(callee.property)
        : undefined;
  // Strings the value can be: a literal, or a branch of ?:, ||, ??.
  const strings = (node) => {
    if (node?.type === "StringLiteral") return 1;
    if (node?.type === "TemplateLiteral" && node.expressions.length === 0)
      return 1;
    if (node?.type === "ConditionalExpression")
      return strings(node.consequent) + strings(node.alternate);
    if (node?.type === "LogicalExpression")
      return strings(node.left) + strings(node.right);
    if (
      node?.type === "TSAsExpression" ||
      node?.type === "TSSatisfiesExpression" ||
      node?.type === "TSNonNullExpression"
    )
      return strings(node.expression);
    return 0;
  };
  const functionName = (path) => {
    const { node, parentPath } = path;
    if (node.key)
      return node.key.type === "PrivateName"
        ? `#${node.key.id.name}`
        : propertyName(node.key);
    if (node.id?.name) return node.id.name;
    if (
      parentPath?.isVariableDeclarator() &&
      parentPath.node.id.type === "Identifier"
    )
      return parentPath.node.id.name;
    return undefined;
  };
  let count = 0;
  // Wrappers, by name: the parameter index they forward as the action.
  const forwarders = new Map();
  traverse(ast, {
    CallExpression(path) {
      if (!AUDIT_ROW_WRITERS.has(calleeName(path.node.callee))) return;
      for (const argument of path.node.arguments) {
        if (argument.type !== "ObjectExpression") continue;
        for (const property of argument.properties) {
          if (
            property.type !== "ObjectProperty" ||
            propertyName(property.key) !== "action"
          )
            continue;
          count += strings(property.value);
          if (property.value.type !== "Identifier") continue;
          const name = property.value.name;
          const owner = path.findParent(
            (up) =>
              up.isFunction() &&
              up.node.params.some(
                (param) => (param.left ?? param).name === name,
              ),
          );
          const wrapper = owner && functionName(owner);
          if (wrapper !== undefined)
            forwarders.set(
              wrapper,
              owner.node.params.findIndex(
                (param) => (param.left ?? param).name === name,
              ),
            );
        }
      }
    },
  });
  if (forwarders.size > 0)
    traverse(ast, {
      CallExpression(path) {
        const index = forwarders.get(calleeName(path.node.callee));
        if (index !== undefined) count += strings(path.node.arguments[index]);
      },
    });
  return count;
};

const innerAppWithoutServices = (ast) => {
  let mounts = false;
  let inherits = false;
  const provided = new Set();
  const isV1 = (node) =>
    (node?.type === "StringLiteral" && node.value.startsWith("/v1/")) ||
    (node?.type === "TemplateLiteral" &&
      (node.quasis[0]?.value.cooked ?? "").startsWith("/v1/"));
  traverse(ast, {
    CallExpression(node) {
      const { callee, arguments: args } = node.node;
      if (
        callee.type === "Identifier" &&
        callee.name === "inheritRequestServices"
      )
        inherits = true;
      if (callee.type !== "MemberExpression") return;
      const name = propertyName(callee.property);
      if (name === "route" && isV1(args[0])) mounts = true;
      if (name === "use")
        for (const arg of args)
          if (arg.type === "Identifier") provided.add(arg.name);
    },
  });
  const provides =
    provided.has("provideThreads") && provided.has("provideLinkedAccounts");
  return mounts && !inherits && !provides ? 1 : 0;
};

const readsHarness = (ast) => {
  let reads = false;
  const harnessConstants = new Set();
  traverse(ast, {
    VariableDeclarator(node) {
      const init = node.node.init;
      if (
        node.node.id.type === "Identifier" &&
        init?.type === "StringLiteral" &&
        isHarnessText(init.value)
      )
        harnessConstants.add(node.node.id.name);
    },
  });
  const harnessValue = (expression) => {
    if (expression == null) return false;
    if (expression.type === "StringLiteral")
      return isHarnessText(expression.value);
    if (expression.type === "Identifier")
      return harnessConstants.has(expression.name);
    if (expression.type === "TemplateLiteral") {
      const [first, second] = expression.quasis;
      return (
        isHarnessText(first.value.cooked ?? "") ||
        (first.value.cooked === "" &&
          harnessValue(expression.expressions[0]) &&
          (second?.value.cooked ?? "").startsWith("/"))
      );
    }
    return false;
  };
  traverse(ast, {
    Identifier(node) {
      if (HARNESS_IDENTIFIERS.has(node.node.name)) reads = true;
    },
    BinaryExpression(node) {
      if (
        ["===", "!==", "==", "!="].includes(node.node.operator) &&
        (harnessValue(node.node.left) || harnessValue(node.node.right))
      )
        reads = true;
    },
    SwitchCase(node) {
      if (harnessValue(node.node.test)) reads = true;
    },
    CallExpression(node) {
      const callee = node.node.callee;
      if (
        callee.type === "MemberExpression" &&
        callee.property.type === "Identifier" &&
        callee.property.name === "startsWith" &&
        harnessValue(node.node.arguments[0])
      )
        reads = true;
    },
  });
  return reads ? 1 : 0;
};

const namedProviders = (ast, providers) => {
  const named = new Set();
  const check = (text) => {
    for (const [name, pattern] of Object.entries(providers))
      if (pattern.test(text)) named.add(name);
  };
  traverse(ast, {
    Identifier(node) {
      check(node.node.name);
    },
    StringLiteral(node) {
      check(node.node.value);
    },
    TemplateElement(node) {
      check(node.node.value.raw);
    },
  });
  return named.size;
};

/**
 * Every module with one way in, `Map<folder, entry>` relative to the source
 * root: each folder in MODULE_ENTRIES, and each folder X, at any depth,
 * that holds X/X.ts.
 */
const moduleEntries = (sourceRoot, listed) => {
  const modules = new Map(
    Object.entries(listed).map(([folder, entry]) => [
      folder,
      `${folder}/${entry}`,
    ]),
  );
  for (const absolutePath of walk(sourceRoot)) {
    const parts = normalized(relative(sourceRoot, absolutePath)).split("/");
    if (parts.length < 2 || parts.at(-1) !== `${parts.at(-2)}.ts`) continue;
    const folder = parts.slice(0, -1).join("/");
    if (!modules.has(folder)) modules.set(folder, parts.join("/"));
  }
  return modules;
};

/**
 * Imports past a module's entry, `{ module: count }`: an import from outside
 * a module's folder of any file in it but its entry. The composition roots
 * import what they mount and export.
 */
const entryBypasses = (specifiers, absolutePath, sourceRoot, modules) => {
  const from = normalized(relative(sourceRoot, absolutePath));
  if (COMPOSITION_ROOTS.includes(from)) return {};
  const bypassed = {};
  for (const specifier of specifiers) {
    const target = resolveImport(absolutePath, specifier);
    if (target === undefined) continue;
    const targetPath = normalized(relative(sourceRoot, target));
    for (const [folder, entry] of modules)
      if (
        targetPath.startsWith(`${folder}/`) &&
        !from.startsWith(`${folder}/`) &&
        targetPath !== entry &&
        // A nested module's entry is a way in too: execution/dxd/dxd.ts.
        ![...modules].some(
          ([nested, nestedEntry]) =>
            nested.startsWith(`${folder}/`) && targetPath === nestedEntry,
        ) &&
        !(ENTRY_EXCEPTIONS[folder] ?? []).some(
          (file) => targetPath === `${folder}/${file}`,
        )
      )
        bypassed[folder] = (bypassed[folder] ?? 0) + 1;
  }
  return bypassed;
};

/**
 * The dx agent tool names in the catalog that hold an underscore: the keys
 * of its `AGENT_TOOLS` object. Names without one ("post", "artifact") are
 * ordinary words a string may hold for other reasons, so they are not
 * counted. A tree with no catalog counts nothing.
 */
const catalogToolNames = (root) => {
  const path = join(root, TOOL_CATALOG);
  if (!existsSync(path)) return new Set();
  const names = new Set();
  traverse(parsed(readFileSync(path, "utf8"), path), {
    VariableDeclarator(node) {
      if (node.node.id.type !== "Identifier") return;
      if (node.node.id.name !== "AGENT_TOOLS") return;
      let init = node.node.init;
      while (
        init?.type === "TSSatisfiesExpression" ||
        init?.type === "TSAsExpression"
      )
        init = init.expression;
      for (const property of init?.properties ?? []) {
        const key =
          property.key?.type === "Identifier"
            ? property.key.name
            : property.key?.value;
        if (typeof key === "string" && key.includes("_")) names.add(key);
      }
    },
  });
  return names;
};

/**
 * Strings equal to a catalog tool name, except a tool's own `name:` and the
 * argument of agentTool(), which the compiler checks against the catalog.
 */
const toolNameLiterals = (ast, names) => {
  let count = 0;
  traverse(ast, {
    StringLiteral(node) {
      if (!names.has(node.node.value)) return;
      const parent = node.parent;
      if (
        parent.type === "ObjectProperty" &&
        parent.value === node.node &&
        ((parent.key.type === "Identifier" && parent.key.name === "name") ||
          parent.key.value === "name")
      )
        return;
      if (
        parent.type === "CallExpression" &&
        parent.callee.type === "Identifier" &&
        parent.callee.name === "agentTool"
      )
        return;
      count += 1;
    },
  });
  return count;
};

/** The AST nodes directly under a node. */
const childNodes = (node) =>
  Object.entries(node).flatMap(([key, value]) => {
    if (key.endsWith("Comments")) return [];
    const values = Array.isArray(value) ? value : [value];
    return values.filter((child) => typeof child?.type === "string");
  });

/**
 * The interfaces and type aliases a file declares, its named imports, the
 * names it re-exports from another file, and its `export *` sources.
 */
const typeScope = (ast) => {
  const declared = new Map();
  const imported = new Map();
  const reexported = new Map();
  const starred = [];
  for (const statement of ast.program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration"
        ? statement.declaration
        : statement;
    if (
      declaration?.type === "TSInterfaceDeclaration" ||
      declaration?.type === "TSTypeAliasDeclaration"
    )
      declared.set(declaration.id.name, declaration);
    if (statement.type === "ImportDeclaration")
      for (const specifier of statement.specifiers)
        if (specifier.type === "ImportSpecifier")
          imported.set(specifier.local.name, {
            specifier: statement.source.value,
            name: propertyName(specifier.imported),
          });
        else if (specifier.type === "ImportDefaultSpecifier")
          imported.set(specifier.local.name, {
            specifier: statement.source.value,
            name: "default",
          });
    if (statement.type === "ExportNamedDeclaration" && statement.source)
      for (const specifier of statement.specifiers)
        reexported.set(propertyName(specifier.exported), {
          specifier: statement.source.value,
          name: propertyName(specifier.local ?? specifier.exported),
        });
    if (statement.type === "ExportAllDeclaration")
      starred.push(statement.source.value);
  }
  return { declared, imported, reexported, starred };
};

/**
 * Every type a file passes to ContractTakesValues<…>: what a registry
 * registers is a contract, and the compiler checks it there too
 * (source-control/contract-takes-values.ts).
 */
const registeredContracts = (ast) => {
  const names = [];
  traverse(ast, {
    TSTypeReference(node) {
      const { typeName } = node.node;
      if (typeName.type !== "Identifier") return;
      if (typeName.name !== "ContractTakesValues") return;
      const [first] =
        (node.node.typeArguments ?? node.node.typeParameters)?.params ?? [];
      if (
        first?.type === "TSTypeReference" &&
        first.typeName.type === "Identifier"
      )
        names.push(first.typeName.name);
    },
  });
  return names;
};

/**
 * Workspace packages by name: `{ dir, exports }`, from packages/* and apps/*.
 * A contract that reaches a type through `@dx/domain` is followed into it.
 */
const workspacePackages = (root) => {
  const packages = new Map();
  for (const group of ["packages", "apps"]) {
    const directory = join(root, group);
    if (!existsSync(directory)) continue;
    for (const name of readdirSync(directory)) {
      const manifest = join(directory, name, "package.json");
      if (!existsSync(manifest)) continue;
      const json = JSON.parse(readFileSync(manifest, "utf8"));
      if (json.name)
        packages.set(json.name, {
          dir: join(directory, name),
          exports: json.exports,
        });
    }
  }
  return packages;
};

/** A workspace package specifier's source file, or undefined. */
const resolvePackage = (packages, specifier) => {
  const [scope, name, ...rest] = specifier.split("/");
  const pkg = specifier.startsWith("@")
    ? packages.get(`${scope}/${name}`)
    : packages.get(scope);
  if (pkg === undefined) return undefined;
  const sub = specifier.startsWith("@") ? rest : [name, ...rest];
  const key = sub.length === 0 ? "." : `./${sub.join("/")}`;
  let target =
    typeof pkg.exports === "string"
      ? key === "."
        ? pkg.exports
        : undefined
      : pkg.exports?.[key];
  while (target && typeof target === "object")
    target = target.types ?? target.import ?? target.default;
  if (typeof target !== "string") return undefined;
  const path = join(pkg.dir, target);
  return existsSync(path) ? path : undefined;
};

/**
 * contract-handles, by file: every contract (each type in CONTRACTS, and
 * every type a Core production file passes to ContractTakesValues<…>) and each
 * type it reaches, in its own file, through a relative import, or into a
 * workspace package, read once. A reference to a PLATFORM_HANDLES type
 * (under any local name), a qualified Cloudflare.Env, `typeof env`, and a
 * member whose name ends in Sql each count one, in the file that holds it.
 * A type CONTRACTS lists that is not found counts too, as
 * `file#Type (not found)`, so renaming a contract cannot empty the rule.
 */
const contractHandles = (root, exported, sources, contracts = CONTRACTS) => {
  const sourceRoot = join(root, CORE_SOURCE);
  const packages = workspacePackages(root);
  const scopes = new Map();
  const scopeOf = (absolutePath) => {
    if (!scopes.has(absolutePath))
      scopes.set(
        absolutePath,
        typeScope(parsed(readFileSync(absolutePath, "utf8"), absolutePath)),
      );
    return scopes.get(absolutePath);
  };
  const resolveAny = (from, specifier) =>
    specifier.startsWith(".")
      ? resolveImport(from, specifier)
      : resolvePackage(packages, specifier);
  const found = {};
  const count = (path, by = 1) => {
    found[path] = (found[path] ?? 0) + by;
  };
  // Where a name a file can see is declared: here, imported, re-exported,
  // or behind an `export *`, depth-first.
  const locate = (absolutePath, name, seen = new Set()) => {
    const key = `${absolutePath}#${name}`;
    if (seen.has(key) || !existsSync(absolutePath)) return undefined;
    seen.add(key);
    const scope = scopeOf(absolutePath);
    if (scope.declared.has(name)) return [absolutePath, name];
    const from = scope.imported.get(name) ?? scope.reexported.get(name);
    if (from) {
      const target = resolveAny(absolutePath, from.specifier);
      return target && locate(target, from.name, seen);
    }
    for (const specifier of scope.starred) {
      const target = resolveAny(absolutePath, specifier);
      const hit = target && locate(target, name, seen);
      if (hit) return hit;
    }
    return undefined;
  };
  const queue = [];
  for (const [file, names] of Object.entries(contracts))
    for (const name of names) {
      const absolutePath = join(sourceRoot, file);
      if (existsSync(absolutePath) && scopeOf(absolutePath).declared.has(name))
        queue.push([absolutePath, name]);
      else count(`${CORE_SOURCE}/${file}#${name} (not found)`);
    }
  for (const { absolutePath, ast } of sources)
    for (const name of registeredContracts(ast))
      queue.push([absolutePath, name]);
  const visited = new Set();
  while (queue.length > 0) {
    const located = locate(...queue.pop());
    if (located === undefined) continue;
    const [absolutePath, name] = located;
    const key = `${absolutePath}#${name}`;
    if (visited.has(key)) continue;
    visited.add(key);
    const path = normalized(relative(root, absolutePath));
    if (!exported(path)) continue;
    const { declared, imported } = scopeOf(absolutePath);
    const isHandle = (typeName) =>
      PLATFORM_HANDLES.has(typeName) ||
      PLATFORM_HANDLES.has(imported.get(typeName)?.name);
    // `typeof env`: the Worker's env from cloudflare:workers, or one so named.
    const isEnv = (identifier) =>
      identifier === "env" ||
      imported.get(identifier)?.specifier === "cloudflare:workers";
    const visit = (node) => {
      // interface A extends B: B is part of A.
      if (
        (node.type === "TSExpressionWithTypeArguments" ||
          node.type === "TSInterfaceHeritage") &&
        node.expression.type === "Identifier"
      ) {
        if (isHandle(node.expression.name)) count(path);
        else queue.push([absolutePath, node.expression.name]);
      }
      if (node.type === "TSTypeReference") {
        const typeName = node.typeName;
        if (typeName.type === "Identifier") {
          if (isHandle(typeName.name)) count(path);
          else queue.push([absolutePath, typeName.name]);
        } else if (
          isHandle(typeName.right?.name) ||
          (typeName.left?.name === "Cloudflare" &&
            typeName.right?.name === "Env")
        )
          count(path);
      }
      // `typeof env`, and `typeof fetch`: the Worker's network door, which
      // the installation hands a service where it is built, not a contract.
      if (
        node.type === "TSTypeQuery" &&
        node.exprName.type === "Identifier" &&
        (isEnv(node.exprName.name) || node.exprName.name === "fetch")
      )
        count(path);
      if (
        (node.type === "TSPropertySignature" ||
          node.type === "TSMethodSignature") &&
        !node.computed &&
        (String(propertyName(node.key)).endsWith("Sql") ||
          CONTRACT_MEMBER_NAMES.has(propertyName(node.key)))
      )
        count(path);
      // A member function's parameter typed as a string-index record (inline,
      // Record<string, …>, or an interface or alias in this file that is one)
      // hands the provider the deployment's bindings or settings by another
      // name. Parameters of callbacks the provider calls are not its input.
      const memberFunction =
        node.type === "TSMethodSignature"
          ? node
          : node.type === "TSPropertySignature" &&
              node.typeAnnotation?.typeAnnotation?.type === "TSFunctionType"
            ? node.typeAnnotation.typeAnnotation
            : undefined;
      for (const parameter of memberFunction?.parameters ??
        memberFunction?.params ??
        []) {
        const type = (
          parameter.typeAnnotation ?? parameter.left?.typeAnnotation
        )?.typeAnnotation;
        const named =
          type?.type === "TSTypeReference" &&
          type.typeName.type === "Identifier"
            ? declared.get(type.typeName.name)
            : undefined;
        if (
          stringIndexRecord(type) ||
          (named?.type === "TSInterfaceDeclaration" &&
            stringIndexRecord({
              type: "TSTypeLiteral",
              members: named.body.body,
            })) ||
          (named?.type === "TSTypeAliasDeclaration" &&
            stringIndexRecord(named.typeAnnotation))
        )
          count(path);
      }
      for (const child of childNodes(node)) visit(child);
    };
    if (declared.has(name)) visit(declared.get(name));
  }
  return found;
};

/**
 * The entry points cloudflare.ts names: classes it re-exports (Durable
 * Objects and entrypoints) and the handlers in its default export, each as
 * `Map<absolute file, Set<name>>`.
 */
const workerEntries = (sourceRoot) => {
  const entries = new Map();
  const add = (path, name) => {
    if (path === undefined) return;
    const names = entries.get(path) ?? new Set();
    names.add(name);
    entries.set(path, names);
  };
  const entry = join(sourceRoot, WORKER_ENTRY);
  if (!existsSync(entry)) return entries;
  const ast = parsed(readFileSync(entry, "utf8"), entry);
  const imported = new Map();
  for (const statement of ast.program.body) {
    if (statement.type === "ImportDeclaration")
      for (const specifier of statement.specifiers)
        if (specifier.type === "ImportSpecifier")
          imported.set(specifier.local.name, [
            resolveImport(entry, statement.source.value),
            propertyName(specifier.imported),
          ]);
    if (statement.type === "ExportNamedDeclaration" && statement.source)
      for (const specifier of statement.specifiers)
        add(
          resolveImport(entry, statement.source.value),
          propertyName(specifier.local),
        );
    if (statement.type !== "ExportDefaultDeclaration") continue;
    let handlers = statement.declaration;
    while (handlers?.type === "TSSatisfiesExpression")
      handlers = handlers.expression;
    for (const property of handlers?.properties ?? [])
      if (property.value?.type === "Identifier") {
        const [path, name] = imported.get(property.value.name) ?? [];
        add(path, name);
      }
  }
  return entries;
};

/** The name a function or class is declared under, if any. */
const declaredName = (path) => {
  if (path.node.id?.type === "Identifier") return path.node.id.name;
  if (path.isClassMethod() || path.isClassProperty())
    return propertyName(path.node.key);
  const parent = path.parentPath;
  if (parent?.isVariableDeclarator() && parent.node.id.type === "Identifier")
    return parent.node.id.name;
  return undefined;
};

/**
 * service-built-outside-entry, by file. `files` is every production source:
 * `{ path, absolutePath, sourcePath, ast }`.
 */
const servicesBuiltOutsideEntries = (files, sourceRoot) => {
  // Service classes, by name, with the file each is defined in: a class with
  // a static fromEnv, or one that extends an Effect service
  // (Context.Service, Context.Tag, Effect.Service).
  const effectService = (superClass) => {
    let node = superClass;
    while (node?.type === "CallExpression") node = node.callee;
    return (
      node?.type === "MemberExpression" &&
      node.object.type === "Identifier" &&
      ["Context", "Effect"].includes(node.object.name) &&
      ["Service", "Tag"].includes(propertyName(node.property))
    );
  };
  const services = new Map();
  for (const { absolutePath, ast } of files)
    traverse(ast, {
      Class(node) {
        const name = node.node.id?.name;
        if (
          name &&
          (node.node.body.body.some(
            (member) => member.static && propertyName(member.key) === "fromEnv",
          ) ||
            effectService(node.node.superClass))
        )
          services.set(name, absolutePath);
      },
    });
  const serviceFiles = new Set(services.values());
  const entries = workerEntries(sourceRoot);
  // A member call's property name, dotted or bracketed with a string.
  const memberName = (callee) =>
    callee.type !== "MemberExpression" &&
    callee.type !== "OptionalMemberExpression"
      ? undefined
      : !callee.computed
        ? propertyName(callee.property)
        : callee.property.type === "StringLiteral"
          ? callee.property.value
          : undefined;
  // The service class a member call's object names: X, ns.X, or
  // (await import(…)).X.
  const serviceOf = (object) => {
    if (object.type === "Identifier") return object.name;
    if (object.type === "MemberExpression") return memberName(object);
    return undefined;
  };
  // Each file's build calls and calls to imported or local functions, with
  // whether an entry point holds them and the top-level function they sit in.
  const sites = files.map(({ path, absolutePath, sourcePath, ast }) => {
    const entryNames = entries.get(absolutePath) ?? new Set();
    const builders = new Set(ENTRY_BUILDERS[sourcePath] ?? []);
    const imported = new Map();
    // Local names bound to a builder: `const { fromEnv } = Threads`,
    // `const build = Threads.fromEnv`, or `import { layer } from` a service
    // file.
    const builderNames = new Set();
    traverse(ast, {
      ImportDeclaration(node) {
        const target = resolveImport(absolutePath, node.node.source.value);
        if (target === undefined) return;
        for (const specifier of node.node.specifiers)
          if (specifier.type === "ImportSpecifier") {
            const name = propertyName(specifier.imported);
            imported.set(specifier.local.name, `${target}#${name}`);
            if (
              name === "fromEnv" ||
              BUILDER_FUNCTIONS.has(name) ||
              (["layer", "make"].includes(name) && serviceFiles.has(target))
            )
              builderNames.add(specifier.local.name);
          }
      },
      VariableDeclarator(node) {
        const { id, init } = node.node;
        if (id.type === "ObjectPattern")
          for (const property of id.properties)
            if (
              property.type === "ObjectProperty" &&
              propertyName(property.key) === "fromEnv" &&
              property.value.type === "Identifier"
            )
              builderNames.add(property.value.name);
        if (id.type === "Identifier" && init && memberName(init) === "fromEnv")
          builderNames.add(id.name);
      },
    });
    const isBuild = (callee) => {
      if (callee.type === "Identifier")
        return (
          builderNames.has(callee.name) || BUILDER_FUNCTIONS.has(callee.name)
        );
      const name = memberName(callee);
      if (name === "fromEnv" || BUILDER_FUNCTIONS.has(name)) return true;
      if (name !== "layer" && name !== "make") return false;
      const service = serviceOf(callee.object);
      return (
        service !== undefined &&
        services.has(service) &&
        services.get(service) !== absolutePath
      );
    };
    const builds = [];
    const calls = [];
    traverse(ast, {
      CallExpression(node) {
        const callee = node.node.callee;
        const build = isBuild(callee);
        const target =
          !build && callee.type === "Identifier"
            ? (imported.get(callee.name) ?? `${absolutePath}#${callee.name}`)
            : undefined;
        if (!build && target === undefined) return;
        // An entry class builds once: in a field's initialiser or with ??=.
        // A build in any other method body runs on every call.
        const once =
          node.parentPath.isClassProperty() ||
          node.parentPath.isClassPrivateProperty() ||
          (node.parentPath.isAssignmentExpression() &&
            node.parentPath.node.operator === "??=");
        let entry = false;
        for (let scope = node.parentPath; scope; scope = scope.parentPath) {
          if (!scope.isFunction() && !scope.isClass()) continue;
          const name = declaredName(scope);
          if (
            (scope.isClass() && entryNames.has(name) && (once || !build)) ||
            (scope.isFunction() && (entryNames.has(name) || builders.has(name)))
          )
            entry = true;
          // A service's own static fromEnv building a service it needs is
          // part of the entry's build: fromEnv itself runs only at an entry,
          // or counts where it is called.
          const member = scope.isClassMethod()
            ? scope
            : scope.isFunction() && scope.parentPath?.isClassProperty()
              ? scope.parentPath
              : undefined;
          if (
            member?.node.static &&
            propertyName(member.node.key) === "fromEnv"
          )
            entry = true;
        }
        // A wrapper builds in its own body: an exported function the call
        // sits in directly. A factory whose returned closure builds (a route
        // or tool set) builds nothing when it is called.
        const own = node.getFunctionParent();
        const ownName = own && declaredName(own);
        // Built once and kept (`x ??= build(…)`): the function around it
        // hands out the kept service, so its callers build nothing.
        let memoized = false;
        for (
          let up = node.parentPath;
          up && !up.isFunction();
          up = up.parentPath
        )
          if (up.isAssignmentExpression() && up.node.operator === "??=")
            memoized = true;
        const site = {
          entry,
          within:
            !memoized &&
            own &&
            ownName !== undefined &&
            own.findParent((up) => up.isFunction() || up.isClass()) === null
              ? `${absolutePath}#${ownName}`
              : undefined,
        };
        if (build) builds.push(site);
        else calls.push({ ...site, target });
      },
    });
    return { path, builds, calls };
  });
  // Exported functions that build a service outside an entry point, directly
  // or through another such function, until no more are found.
  const wrappers = new Set();
  for (let grew = true; grew; ) {
    grew = false;
    for (const { builds, calls } of sites)
      for (const site of [
        ...builds,
        ...calls.filter(({ target }) => wrappers.has(target)),
      ])
        if (!site.entry && site.within && !wrappers.has(site.within)) {
          wrappers.add(site.within);
          grew = true;
        }
  }
  const counted = {};
  for (const { path, builds, calls } of sites) {
    const count =
      builds.filter(({ entry }) => !entry).length +
      calls.filter(
        ({ entry, target, within }) =>
          !entry && wrappers.has(target) && target !== within,
      ).length;
    if (count > 0) counted[path] = count;
  }
  return counted;
};

/** `operation.limit` for every limit in PLUGIN_LIMITS. */
const pluginLimits = (root) => {
  const path = join(root, PLUGIN_LIMITS_FILE);
  if (!existsSync(path)) return [];
  const limits = [];
  traverse(parsed(readFileSync(path, "utf8"), path), {
    VariableDeclarator(node) {
      if (node.node.id.name !== "PLUGIN_LIMITS") return;
      let init = node.node.init;
      while (
        init?.type === "TSAsExpression" ||
        init?.type === "TSSatisfiesExpression"
      )
        init = init.expression;
      for (const operation of init?.properties ?? [])
        for (const limit of operation.value?.properties ?? [])
          limits.push(
            `${propertyName(operation.key)}.${propertyName(limit.key)}`,
          );
    },
  });
  return limits;
};

/** Production sources that may read a plugin limit. */
const pluginLimitReaders = (root) => {
  const packages = join(root, "packages");
  const roots = [
    ...PLUGIN_LIMIT_READERS.map((source) => join(root, source)),
    ...(existsSync(packages)
      ? readdirSync(packages).map((name) => join(packages, name, "src"))
      : []),
  ];
  return roots
    .filter(existsSync)
    .flatMap(walk)
    .filter(
      (path) =>
        [".ts", ".tsx"].includes(extname(path)) &&
        !path.endsWith(".d.ts") &&
        !path.includes(".generated.") &&
        !path.includes(".test.") &&
        !path.includes(".spec.") &&
        !path.includes(".stories.") &&
        !normalized(path).split("/").includes("testing") &&
        normalized(relative(root, path)) !== PLUGIN_LIMITS_FILE,
    )
    .sort();
};

/**
 * The limits a file reads, as `operation.limit`: PLUGIN_LIMITS[op].name,
 * PLUGIN_OPERATIONS[op].limits.name, either through a local alias or an
 * object of aliases, a destructuring of one, and limit("op", "name").
 */
const pluginLimitReads = (ast) => {
  const reads = new Set();
  const aliases = new Map();
  const groups = new Map();
  const key = (node) =>
    !node.computed
      ? node.property.name
      : node.property.type === "StringLiteral"
        ? node.property.value
        : undefined;
  const unwrapped = (node) =>
    node?.type === "TSAsExpression" || node?.type === "TSSatisfiesExpression"
      ? unwrapped(node.expression)
      : node;
  const operationOf = (expression) => {
    const node = unwrapped(expression);
    if (node?.type === "Identifier") return aliases.get(node.name);
    if (node?.type !== "MemberExpression") return undefined;
    const name = key(node);
    const object = node.object;
    if (object.type === "Identifier") {
      if (object.name === "PLUGIN_LIMITS") return name;
      return groups.get(object.name)?.get(name);
    }
    if (
      name === "limits" &&
      object.type === "MemberExpression" &&
      object.object.type === "Identifier" &&
      object.object.name === "PLUGIN_OPERATIONS"
    )
      return key(object);
    return undefined;
  };
  // Twice, so an alias of an alias resolves.
  for (let pass = 0; pass < 2; pass += 1)
    traverse(ast, {
      VariableDeclarator(node) {
        const { id } = node.node;
        const init = unwrapped(node.node.init);
        const operation = operationOf(init);
        if (operation !== undefined && id.type === "Identifier")
          aliases.set(id.name, operation);
        if (operation !== undefined && id.type === "ObjectPattern")
          for (const property of id.properties)
            if (property.type === "ObjectProperty")
              reads.add(`${operation}.${propertyName(property.key)}`);
        if (init?.type === "ObjectExpression" && id.type === "Identifier") {
          const group = new Map();
          for (const property of init.properties) {
            if (property.type !== "ObjectProperty") continue;
            const member = operationOf(property.value);
            if (member !== undefined)
              group.set(propertyName(property.key), member);
          }
          if (group.size > 0) groups.set(id.name, group);
        }
      },
    });
  traverse(ast, {
    MemberExpression(node) {
      const operation = operationOf(node.node.object);
      const name = key(node.node);
      if (operation !== undefined && name !== undefined)
        reads.add(`${operation}.${name}`);
    },
    CallExpression(node) {
      const [operation, name] = node.node.arguments;
      if (
        node.node.callee.type === "Identifier" &&
        node.node.callee.name === "limit" &&
        operation?.type === "StringLiteral" &&
        name?.type === "StringLiteral"
      )
        reads.add(`${operation.value}.${name.value}`);
    },
  });
  return reads;
};

/** Limits in PLUGIN_LIMITS that nothing reads: `{ "op.name": 1 }`. */
const unreadPluginLimits = (root, exported) => {
  const limits = pluginLimits(root);
  if (limits.length === 0) return {};
  const read = new Set();
  for (const absolutePath of pluginLimitReaders(root)) {
    if (!exported(normalized(relative(root, absolutePath)))) continue;
    const source = readFileSync(absolutePath, "utf8");
    if (!/PLUGIN_LIMITS|PLUGIN_OPERATIONS|limit\(/.test(source)) continue;
    for (const limit of pluginLimitReads(parsed(source, absolutePath)))
      read.add(limit);
  }
  return Object.fromEntries(
    limits.filter((limit) => !read.has(limit)).map((limit) => [limit, 1]),
  );
};

/** Readers of a request body with a size cap (`http/bounded-body.ts`). */
const BOUNDED_READERS = new Set([
  "readBoundedBody",
  "readBoundedText",
  "readBoundedJson",
  "readBoundedFormData",
]);

/**
 * Size caps written as numbers and handed to a bounded body reader: the
 * number itself (`64 * 1_024`), or a const of this file set to one
 * (`MAX_CALL_BODY_BYTES`). A limit set by hand, which no comparison shows.
 */
const boundedReadLiterals = (ast) => {
  const numeric = (node) =>
    node?.type === "NumericLiteral" ||
    (node?.type === "BinaryExpression" &&
      numeric(node.left) &&
      numeric(node.right));
  const numericConsts = new Set();
  traverse(ast, {
    VariableDeclarator(node) {
      if (node.node.id.type === "Identifier" && numeric(node.node.init))
        numericConsts.add(node.node.id.name);
    },
  });
  let count = 0;
  traverse(ast, {
    CallExpression(node) {
      const { callee } = node.node;
      if (callee.type !== "Identifier" || !BOUNDED_READERS.has(callee.name))
        return;
      const size = node.node.arguments[1];
      if (
        numeric(size) ||
        (size?.type === "Identifier" && numericConsts.has(size.name))
      )
        count += 1;
    },
  });
  return count;
};

/**
 * Comparisons with <, <=, >, or >= of a number other than 0 and 1, or of a
 * `.length` with anything but 0 or 1: a limit checked by hand. Size caps
 * written as numbers and handed to a bounded body reader count too
 * (`boundedReadLiterals`).
 */
const comparedNumbers = (ast) => {
  const small = (side) =>
    side.type === "NumericLiteral" && (side.value === 0 || side.value === 1);
  const length = (side) =>
    side.type === "MemberExpression" &&
    !side.computed &&
    propertyName(side.property) === "length";
  let count = 0;
  traverse(ast, {
    BinaryExpression(node) {
      if (!["<", "<=", ">", ">="].includes(node.node.operator)) return;
      const { left, right } = node.node;
      // A number other than 0 and 1, or a length checked against anything
      // but 0 or 1: each comparison counts once.
      if (
        [left, right].some(
          (side) => side.type === "NumericLiteral" && !small(side),
        ) ||
        (length(left) && !small(right)) ||
        (length(right) && !small(left))
      )
        count += 1;
    },
  });
  return count + boundedReadLiterals(ast);
};

/**
 * @dx/domain's plugin schemas, where a stored row's limits are written:
 * plugin-limit-literals counts compared numbers and Schema bounds here.
 */
const DOMAIN_LIMIT_SOURCES = [
  "packages/domain/src/plugins",
  "packages/domain/src/settings/plugin-bundle.ts",
];
const SCHEMA_BOUNDS = new Set([
  "isMaxLength",
  "isMinLength",
  "isLengthBetween",
  "isBetween",
  "isLessThan",
  "isLessThanOrEqualTo",
  "isGreaterThan",
  "isGreaterThanOrEqualTo",
  "isMaxSize",
  "isMinSize",
  "isMaxEntries",
  "isMinEntries",
]);

/** Numbers other than 0 and 1 in a Schema bound's arguments, each once. */
const schemaBoundNumbers = (ast) => {
  let count = 0;
  traverse(ast, {
    CallExpression(node) {
      const { callee } = node.node;
      const name =
        callee.type === "MemberExpression" && !callee.computed
          ? propertyName(callee.property)
          : callee.type === "Identifier"
            ? callee.name
            : undefined;
      if (!SCHEMA_BOUNDS.has(name)) return;
      node.traverse({
        NumericLiteral(literal) {
          if (literal.node.value !== 0 && literal.node.value !== 1) count += 1;
        },
      });
    },
  });
  return count;
};

/** Every production file of DOMAIN_LIMIT_SOURCES, from the repository root. */
const domainLimitSources = (root) =>
  DOMAIN_LIMIT_SOURCES.flatMap((entry) => {
    const absolutePath = join(root, entry);
    if (!existsSync(absolutePath)) return [];
    return (
      entry.endsWith(".ts")
        ? [absolutePath]
        : walk(absolutePath).filter(isProductionSource)
    ).map((path) => normalized(relative(root, path)));
  }).sort();

/** Whether a file reads `env` from cloudflare:workers. */
/** Classes an entry point extends: a Durable Object or a Worker entrypoint. */
const ENTRY_CLASSES = new Set([
  "DurableObject",
  "WorkerEntrypoint",
  "WorkflowEntrypoint",
]);

/**
 * Whether a file imports a platform value from cloudflare:workers other
 * than env and the classes an entry point extends; type-only imports do not
 * count.
 */
const importsWorkerPlatform = (ast) => {
  const namespaces = new Set();
  for (const statement of ast.program.body) {
    if (
      statement.type !== "ImportDeclaration" ||
      statement.source.value !== "cloudflare:workers" ||
      statement.importKind === "type"
    )
      continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type === "ImportNamespaceSpecifier")
        namespaces.add(specifier.local.name);
      if (
        specifier.type === "ImportSpecifier" &&
        specifier.importKind !== "type" &&
        propertyName(specifier.imported) !== "env" &&
        !ENTRY_CLASSES.has(propertyName(specifier.imported))
      )
        return true;
    }
  }
  if (namespaces.size === 0) return false;
  // On a namespace, any member but env and the entry classes counts.
  let found = false;
  traverse(ast, {
    MemberExpression(node) {
      const { object, property } = node.node;
      if (
        object.type === "Identifier" &&
        namespaces.has(object.name) &&
        propertyName(property) !== "env" &&
        !ENTRY_CLASSES.has(propertyName(property))
      )
        found = true;
    },
  });
  return found;
};

const readsWorkerEnv = (ast) => {
  const namespaces = new Set();
  let reads = false;
  for (const statement of ast.program.body) {
    if (
      statement.type !== "ImportDeclaration" ||
      statement.source.value !== "cloudflare:workers"
    )
      continue;
    for (const specifier of statement.specifiers) {
      if (
        specifier.type === "ImportSpecifier" &&
        propertyName(specifier.imported) === "env"
      )
        reads = true;
      if (specifier.type === "ImportNamespaceSpecifier")
        namespaces.add(specifier.local.name);
    }
  }
  if (reads || namespaces.size === 0) return reads;
  traverse(ast, {
    MemberExpression(node) {
      const { object, property } = node.node;
      if (
        object.type === "Identifier" &&
        namespaces.has(object.name) &&
        propertyName(property) === "env"
      )
        reads = true;
    },
  });
  return reads;
};

/** Production sources of every tool-name root, .ts and .tsx. */
const toolNameSources = (root) =>
  TOOL_NAME_ROOTS.map((source) => join(root, source))
    .filter(existsSync)
    .flatMap(walk)
    .filter(
      (path) =>
        [".ts", ".tsx"].includes(extname(path)) &&
        !path.endsWith(".d.ts") &&
        !path.includes(".test.") &&
        !path.includes(".spec.") &&
        !path.includes(".stories.") &&
        !normalized(path).split("/").includes("testing"),
    )
    .sort();

/**
 * Measures a repository root: every count, `{ count: { path: n } }` with
 * paths relative to the root and files with zero left out, and the files
 * that use the Threads module's agent route helpers from outside it.
 */
const measure = ({ root = repositoryRoot, entries = MODULE_ENTRIES } = {}) => {
  const sourceRoot = join(root, CORE_SOURCE);
  // Measured as the release exports it: a file the export renders from a
  // template counts as that template. A public registration imports its own
  // folder, and that import closed a folder cycle the release's gate found
  // and main's did not (#2738).
  const templates = publicTemplates(root);
  const excluded = exportedPathFilter(root);
  const exported = (path) => templates.has(path) || excluded(path);
  const counts = Object.fromEntries(
    Object.keys(COUNTS).map((key) => [key, {}]),
  );
  // Unmeasured (null) where the tree has no examples/plugins, as the public
  // export has none: the comparison then leaves the count as it is.
  const pluginNames = pluginNamePatterns(root);
  if (pluginNames === undefined) counts["plugin-names"] = null;
  const tables = migrationTables(root);
  const modules = moduleEntries(sourceRoot, entries);
  // A node of the import-cycle graph: the deepest module with an entry that
  // holds the file, at any depth, else its top-level folder (each root file
  // on its own). A nested module and its parent folder are two nodes, so a
  // cycle between them counts.
  const unitOf = (sourcePath) => {
    let deepest;
    for (const folder of modules.keys())
      if (
        sourcePath.startsWith(`${folder}/`) &&
        (deepest === undefined || folder.length > deepest.length)
      )
        deepest = folder;
    return deepest ?? moduleOf(sourcePath);
  };
  const threadAgentUses = [];
  const forbiddenImportUses = [];
  const forbiddenNameUses = [];
  const brandForgeryUses = [];
  const rateCounts = [];
  // Folder import graph and the folders that write each table.
  const imports = new Map();
  const writers = new Map();
  const sources = [];
  // plugin-limit-literals: the folders under plugins/ that bind operations,
  // and the files that may compare a copied limit.
  const bindingFolders = new Set();
  const literalCandidates = [];
  for (const absolutePath of walk(sourceRoot)
    .filter(isProductionSource)
    .sort()) {
    const path = normalized(relative(root, absolutePath));
    if (!exported(path)) continue;
    const sourcePath = normalized(relative(sourceRoot, absolutePath));
    const ast = parsed(
      templates.get(path) ?? readFileSync(absolutePath, "utf8"),
      absolutePath,
    );
    const module = moduleOf(sourcePath);
    sources.push({ path, absolutePath, sourcePath, ast });
    const record = (key, value) => {
      if (value > 0) counts[key][path] = value;
    };
    record("route-calls", routeCalls(ast, absolutePath));
    record("install-secret-reach", installSecretReach(ast, sourcePath));
    record("audit-action-literals", auditActionLiterals(ast));
    if (INNER_APPS_WITHOUT_ROUTES[sourcePath] === undefined)
      record("inner-app-services", innerAppWithoutServices(ast));
    record(
      "owned-table-writes",
      [...writtenTables(ast, tables)].filter(
        (table) =>
          Object.hasOwn(TABLE_OWNERS, table) &&
          !ownsTable(sourcePath, TABLE_OWNERS[table]),
      ).length,
    );
    if (module !== HARNESS_OWNER)
      record("harness-by-model-id", readsHarness(ast));
    record(
      "provider-names",
      PROVIDER_OWNERS.filter(
        ({ owner, alsoAllowed = [] }) =>
          owner !== module &&
          !sourcePath.startsWith(`${owner}/`) &&
          !alsoAllowed.some((prefix) => sourcePath.startsWith(prefix)),
      ).reduce((sum, { providers }) => sum + namedProviders(ast, providers), 0),
    );
    record("channel-names", namedProviders(ast, CHANNEL_NAMES));
    if (pluginNames !== undefined && !sourcePath.startsWith(BUNDLED_PLUGINS))
      record("plugin-names", pluginNamesIn(ast, pluginNames).size);
    for (const [folder, count] of Object.entries(
      entryBypasses(importSpecifiers(ast), absolutePath, sourceRoot, modules),
    ))
      counts["entry-bypass"][`${path} > ${CORE_SOURCE}/${folder}`] = count;
    record("bindings-parameter", bindingsParameters(ast));
    forbiddenImportUses.push(
      ...forbiddenImports(importSpecifiers(ast), absolutePath, sourceRoot),
    );
    if (sourcePath.startsWith("source-control/"))
      record("source-control-thread-reads", threadsReads(ast));
    if (!QUEUE_DROP_OWNERS.includes(sourcePath))
      record("queued-drops-outside-owner", queuedDrops(ast));
    if (sourcePath === AGENT_MODULE)
      record("agent-newest-requester", newestRequester(ast));
    else if (!RESPONSE_AUTHORS_BUILDERS.includes(sourcePath))
      record("agent-newest-requester", handBuiltAuthors(ast));
    if (sourcePath !== GUARD_READER)
      record("plugin-guard-readers", guardReads(ast));
    record("install-timer-deletes", timerDeletes(ast, sourcePath));
    if (sourcePath !== FILES_OWNER)
      record("plugin-files-prefix", filesPrefixUses(ast));
    if (sourcePath !== FACET_MOUNTER) record("object-facets", facetUses(ast));
    brandForgeryUses.push(...brandForgeries(ast, sourcePath, path));
    for (const name of forbiddenNames(ast))
      forbiddenNameUses.push(
        `${path} names ${name}: ${FORBIDDEN_NAMES.get(name)}`,
      );
    if (!COMPOSITION_ROOTS.includes(sourcePath) && readsWorkerEnv(ast))
      record("worker-env-imports", 1);
    if (!COMPOSITION_ROOTS.includes(sourcePath) && importsWorkerPlatform(ast))
      record("worker-platform-imports", 1);
    const tableReader = readsOperationTable(ast);
    if (tableReader && sourcePath.startsWith(PLUGIN_MODULE))
      bindingFolders.add(dirname(sourcePath));
    if (tableReader || sourcePath.startsWith(PLUGIN_MODULE))
      literalCandidates.push({
        path,
        sourcePath,
        tableReader,
        count: comparedNumbers(ast),
      });
    if (usesThreadAgentHelpers(ast, sourcePath)) threadAgentUses.push(path);
    if (countsPluginRates(ast, sourcePath)) rateCounts.push(path);
    const unit = unitOf(sourcePath);
    const targets = imports.get(unit) ?? new Set();
    imports.set(unit, targets);
    for (const specifier of runtimeImportSpecifiers(ast)) {
      const target = resolveImport(absolutePath, specifier);
      if (target === undefined) continue;
      const targetPath = normalized(relative(sourceRoot, target));
      if (targetPath.startsWith("../")) continue;
      if (!exported(normalized(relative(root, target)))) continue;
      const targetUnit = unitOf(targetPath);
      if (targetUnit !== unit) targets.add(targetUnit);
    }
    for (const table of writtenTables(ast, tables)) {
      const folders = writers.get(table) ?? new Set();
      folders.add(module);
      writers.set(table, folders);
    }
  }
  const toolNames = catalogToolNames(root);
  if (toolNames.size > 0)
    for (const absolutePath of toolNameSources(root)) {
      const path = normalized(relative(root, absolutePath));
      if (!exported(path)) continue;
      const literals = toolNameLiterals(
        parsed(
          templates.get(path) ?? readFileSync(absolutePath, "utf8"),
          absolutePath,
        ),
        toolNames,
      );
      if (literals > 0) counts["tool-name-literals"][path] = literals;
    }
  counts["contract-handles"] = contractHandles(root, exported, sources);
  const clientSource = join(root, LIMIT_TEXT_CLIENT);
  const limitTextFiles = [
    ...LIMIT_TEXT_FILES,
    ...(existsSync(clientSource)
      ? walk(clientSource)
          .filter(
            (path) =>
              /\.tsx?$/.test(path) &&
              !path.endsWith(".d.ts") &&
              !/\.(test|spec|stories)\./.test(path),
          )
          .map((path) => normalized(relative(root, path)))
          .sort()
      : []),
  ];
  for (const file of limitTextFiles) {
    const absolutePath = join(root, file);
    if (!existsSync(absolutePath) || !exported(file)) continue;
    const literals = limitTextLiterals(
      parsed(readFileSync(absolutePath, "utf8"), absolutePath),
    );
    if (literals > 0) counts["limit-text-literals"][file] = literals;
  }
  // Top-level folders with no entry, measured over every folder that holds
  // a production file the export ships.
  const shipped = new Set(
    sources.map(({ sourcePath }) => moduleOf(sourcePath)),
  );
  for (const entry of readdirSync(sourceRoot, { withFileTypes: true }))
    if (
      entry.isDirectory() &&
      shipped.has(entry.name) &&
      !modules.has(entry.name)
    )
      counts["folders-without-entry"][`${CORE_SOURCE}/${entry.name}`] = 1;
  for (const { path, sourcePath, tableReader, count } of literalCandidates)
    if (count > 0 && (tableReader || bindingFolders.has(dirname(sourcePath))))
      counts["plugin-limit-literals"][path] = count;
  for (const path of domainLimitSources(root)) {
    if (!exported(path)) continue;
    const absolutePath = join(root, path);
    const ast = parsed(
      templates.get(path) ?? readFileSync(absolutePath, "utf8"),
      absolutePath,
    );
    const count = comparedNumbers(ast) + schemaBoundNumbers(ast);
    if (count > 0) counts["plugin-limit-literals"][path] = count;
  }
  counts["service-built-outside-entry"] = servicesBuiltOutsideEntries(
    sources,
    sourceRoot,
  );
  counts["unread-plugin-limits"] = unreadPluginLimits(root, excluded);
  for (const module of nodesInCycles(imports).sort())
    counts["import-cycle"][`${CORE_SOURCE}/${module}`] = 1;
  for (const [table, folders] of [...writers].sort(([a], [b]) =>
    a.localeCompare(b),
  ))
    if (folders.size > 1)
      counts["table-writes-outside-owner"][table] = folders.size - 1;
  // sql-exports-outside-owner: imports of another folder's exports that hand
  // out SQL text, followed through re-exports to the file that defines them.
  const writeGuardImports = [];
  const exportsByFile = new Map(
    sources.map(({ absolutePath, ast }) => [absolutePath, sqlExports(ast)]),
  );
  const definingFile = (file, name, seen = new Set()) => {
    const key = `${file}#${name}`;
    const shape = exportsByFile.get(file);
    if (shape === undefined || seen.has(key)) return undefined;
    seen.add(key);
    if (shape.names.has(name)) return file;
    if (shape.guards.has(name)) return { guard: file };
    const reExport = shape.reExports.get(name);
    if (reExport !== undefined) {
      const target = resolveImport(file, reExport.specifier);
      return target && definingFile(target, reExport.imported, seen);
    }
    for (const star of shape.stars) {
      const target = resolveImport(file, star);
      const found = target && definingFile(target, name, seen);
      if (found) return found;
    }
    return undefined;
  };
  for (const { path, absolutePath, sourcePath, ast } of sources) {
    let count = 0;
    traverse(ast, {
      ImportDeclaration(node) {
        if (node.node.importKind === "type") return;
        const target = resolveImport(absolutePath, node.node.source.value);
        if (target === undefined) return;
        for (const specifier of node.node.specifiers) {
          if (
            specifier.type !== "ImportSpecifier" ||
            specifier.importKind === "type"
          )
            continue;
          const name = propertyName(specifier.imported);
          const found = definingFile(target, name);
          if (typeof found === "object") {
            if (
              moduleOf(normalized(relative(sourceRoot, found.guard))) !==
              moduleOf(sourcePath)
            )
              writeGuardImports.push(`${path} ← ${name}`);
            continue;
          }
          const owner = found;
          if (
            owner !== undefined &&
            moduleOf(normalized(relative(sourceRoot, owner))) !==
              moduleOf(sourcePath)
          )
            count += 1;
        }
      },
    });
    if (count > 0) counts["sql-exports-outside-owner"][path] = count;
  }
  return {
    counts,
    threadAgentUses,
    forbiddenImportUses,
    forbiddenNameUses,
    brandForgeryUses,
    writeGuardImports,
    rateCounts,
    modules: [...modules.keys()].map((folder) => `${CORE_SOURCE}/${folder}`),
  };
};

/**
 * Measures every count for a repository root: `{ count: { path: n } }`,
 * paths relative to the root, files with zero left out.
 */
export const measureCoreArchitecture = (options) => measure(options).counts;

/** Files outside threads/ that hold a Flue client. */
export const forbiddenThreadAgentUses = (options) =>
  measure(options).threadAgentUses;

const total = (entries) =>
  Object.values(entries ?? {}).reduce((sum, value) => sum + value, 0);

/**
 * Compares measured counts with a baseline. `risen` lists counts above their
 * baseline, or with any entry above its own, with the entries that rose; `stale` lists counts whose baseline no longer
 * matches but did not rise, which --update rewrites.
 */
export const compareWithBaseline = (counts, baseline, modules = []) => {
  const risen = [];
  const stale = [];
  // A module the baseline has not seen is new: imports past its entry that
  // were there before it had one are recorded by --update, not refused. A
  // folder added to MODULE_ENTRIES is not: it is listed once it complies,
  // so any import past its entry is a rise.
  const known = new Set(baseline[ENTRY_MODULES] ?? []);
  const listed = new Set(
    Object.keys(MODULE_ENTRIES).map((folder) => `${CORE_SOURCE}/${folder}`),
  );
  const isNew = (key, path) => {
    if (key !== "entry-bypass") return false;
    const module = path.split(" > ")[1];
    return !known.has(module) && !listed.has(module);
  };
  for (const key of Object.keys(COUNTS)) {
    // A count this tree cannot measure (plugin-names without examples/).
    if (counts[key] === null) continue;
    const all = counts[key] ?? {};
    const now = Object.fromEntries(
      Object.entries(all).filter(([path]) => !isNew(key, path)),
    );
    const allowed = baseline[key] ?? {};
    const files = [...new Set([...Object.keys(now), ...Object.keys(allowed)])]
      .sort()
      .filter((path) => (now[path] ?? 0) !== (allowed[path] ?? 0))
      .map((path) => ({
        path,
        count: now[path] ?? 0,
        allowed: allowed[path] ?? 0,
      }));
    const entry = { key, count: total(now), allowed: total(allowed), files };
    const rose = files.filter(({ count, allowed }) => count > allowed);
    // Any one entry rising fails, even when another fell and the total
    // holds: a route call moved to a new file, or a folder joining the cycle
    // as another leaves it.
    const recorded = Object.entries(all)
      .filter(([path]) => isNew(key, path))
      .map(([path, count]) => ({ path, count, allowed: 0 }));
    if (entry.count > entry.allowed || rose.length > 0)
      risen.push({ ...entry, files: rose });
    else if (files.length > 0 || recorded.length > 0)
      stale.push({
        ...entry,
        count: total(all),
        files: [...files, ...recorded],
      });
  }
  // A module that loses its entry (renamed, moved, deleted) loses its
  // protection: that is a rise, which --update refuses. A new module is
  // recorded.
  const measured = new Set(modules);
  const lost = [...known].filter((module) => !measured.has(module)).sort();
  if (lost.length > 0)
    risen.push({
      key: ENTRY_MODULES,
      count: measured.size,
      allowed: known.size,
      files: lost.map((path) => ({ path, count: 0, allowed: 1 })),
    });
  else if ([...measured].some((module) => !known.has(module)))
    stale.push({
      key: ENTRY_MODULES,
      count: measured.size,
      allowed: known.size,
      files: [],
    });
  return { risen, stale };
};

/**
 * Files that must never call a route, whatever the baseline: each plugin
 * operation's binding (everything under plugins/), and the Threads functions
 * they call (wiki/plugin-api-design.md: "A check fails when ... its binding
 * calls an HTTP route").
 */
const ROUTE_FREE = [
  `${CORE_SOURCE}/plugins/`,
  `${CORE_SOURCE}/threads/threads.ts`,
  `${CORE_SOURCE}/threads/post.ts`,
  `${CORE_SOURCE}/threads/start.ts`,
];

/** SQL text that reads the threads table. */
const THREADS_READ = /\b(?:FROM|JOIN)\s+threads\b/gi;

/** Reads of the threads table in a file's string and template text. */
const threadsReads = (ast) => {
  let count = 0;
  const scan = (text) => {
    count += [...text.matchAll(THREADS_READ)].length;
  };
  traverse(ast, {
    StringLiteral(node) {
      scan(node.node.value);
    },
    TemplateElement(node) {
      scan(node.node.value.raw);
    },
  });
  return count;
};

/** The one reader of the operator's plugin guards. */
const GUARD_READER = "plugins/guards.ts";
const GUARD_NAMES = new Set(["PLUGIN_GUARDS", "brandGuardOverride"]);

/**
 * Reads of DX_PLUGIN_GUARDS (a member, or a destructured key), and imports
 * or namespace reads of the guard table or its brand.
 */
const guardReads = (ast) => {
  let count = 0;
  const member = (node) => {
    const property = node.node.property;
    const name = node.node.computed
      ? property.type === "StringLiteral"
        ? property.value
        : undefined
      : property.name;
    if (name === "DX_PLUGIN_GUARDS" || GUARD_NAMES.has(name)) count += 1;
  };
  traverse(ast, {
    MemberExpression: member,
    OptionalMemberExpression: member,
    ObjectPattern(node) {
      for (const property of node.node.properties)
        if (
          property.type === "ObjectProperty" &&
          (property.key.name ?? property.key.value) === "DX_PLUGIN_GUARDS"
        )
          count += 1;
    },
    ImportSpecifier(node) {
      const imported = node.node.imported;
      if (GUARD_NAMES.has(imported.name ?? imported.value)) count += 1;
    },
  });
  return count;
};

/** The one module that loads a plugin's class and mounts it as a facet. */
const FACET_MOUNTER = "plugins/objects/enter.ts";
const FACET_NAMES = new Set(["facets", "getDurableObjectClass"]);

/** Members named facets or getDurableObjectClass, and imports of the latter. */
const facetUses = (ast) => {
  let count = 0;
  const member = (node) => {
    const property = node.node.property;
    const name = node.node.computed
      ? property.type === "StringLiteral"
        ? property.value
        : undefined
      : property.name;
    if (FACET_NAMES.has(name)) count += 1;
  };
  traverse(ast, {
    MemberExpression: member,
    OptionalMemberExpression: member,
    ObjectPattern(node) {
      for (const property of node.node.properties)
        if (
          property.type === "ObjectProperty" &&
          FACET_NAMES.has(property.key.name ?? property.key.value)
        )
          count += 1;
    },
    ImportSpecifier(node) {
      const imported = node.node.imported;
      if (FACET_NAMES.has(imported.name ?? imported.value)) count += 1;
    },
  });
  return count;
};

/**
 * Where an install's timers may be deleted: each file and the methods
 * allowed there, a whole-storage deleteAll included.
 */
/** The one module that names the R2 prefix of plugins' files. */
const FILES_OWNER = "plugins/files/store.ts";
/** Strings, built from literals or not, that name that prefix. */
const filesPrefixUses = (ast) => {
  let count = 0;
  const scan = (path) => {
    if (path.parentPath?.isBinaryExpression({ operator: "+" })) return;
    if (literalText(path.node).includes("plugin-files/")) count += 1;
  };
  traverse(ast, {
    StringLiteral: scan,
    TemplateLiteral: scan,
    BinaryExpression(path) {
      if (path.node.operator === "+") scan(path);
    },
  });
  return count;
};

const TIMER_OWNER = "plugins/timers/object-timers.ts";
const TIMER_DELETERS = new Map([
  [TIMER_OWNER, new Set(["cancel", "delivered", "emptyIfNoTimers"])],
  ["plugins/hosts/durable/object.ts", new Set(["destroy"])],
]);
const TIMER_DELETE =
  /\b(?:delete\s+from|drop\s+table(?:\s+if\s+exists)?)\s+install_timer\b/i;

/** A string the code builds from literals: "a" + `b` + "c". */
const literalText = (node) => {
  if (node.type === "StringLiteral") return node.value;
  if (node.type === "TemplateLiteral")
    return node.quasis.map((quasi) => quasi.value.raw).join(" ");
  if (node.type === "BinaryExpression" && node.operator === "+")
    return `${literalText(node.left)}${literalText(node.right)}`;
  return "";
};

/**
 * Statements deleting from or dropping install_timer, and storage deleteAll
 * calls in the folders that hold timers, outside the methods allowed to:
 * each must be the method's own code, not a closure in it.
 */
const timerDeletes = (ast, sourcePath) => {
  let count = 0;
  const allowed = (path) => {
    const methods = TIMER_DELETERS.get(sourcePath);
    if (methods === undefined) return false;
    const fn = path.getFunctionParent();
    if (fn === null || !(fn.isClassMethod() || fn.isClassPrivateMethod()))
      return false;
    const key = fn.node.key;
    return methods.has(key?.name ?? key?.id?.name);
  };
  const scan = (path) => {
    if (path.parentPath?.isBinaryExpression({ operator: "+" })) return;
    if (TIMER_DELETE.test(literalText(path.node)) && !allowed(path)) count += 1;
  };
  traverse(ast, {
    StringLiteral: scan,
    TemplateLiteral: scan,
    BinaryExpression(path) {
      if (path.node.operator === "+") scan(path);
    },
    CallExpression(path) {
      const callee = path.node.callee;
      if (
        (sourcePath.startsWith("plugins/timers/") ||
          sourcePath.startsWith("plugins/hosts/durable/")) &&
        (callee.type === "MemberExpression" ||
          callee.type === "OptionalMemberExpression") &&
        !callee.computed &&
        callee.property.name === "deleteAll" &&
        !allowed(path)
      )
        count += 1;
    },
  });
  return count;
};

/**
 * Names that may never appear in Core, whatever the baseline: each was
 * removed on purpose, and its return means the shape it named is back.
 */
const FORBIDDEN_NAMES = new Map([
  [
    "threadsSourceControl",
    "agent tools take source control from their context; Threads does not hand it out (#2947)",
  ],
]);

/** Identifiers in a file that FORBIDDEN_NAMES refuses. */
const forbiddenNames = (ast) => {
  const found = new Set();
  traverse(ast, {
    Identifier(node) {
      if (FORBIDDEN_NAMES.has(node.node.name)) found.add(node.node.name);
    },
  });
  return [...found];
};

/**
 * Imports that may never be: a folder and the modules it may not import,
 * whatever the baseline. Source control hands its events to the features
 * that follow them (automations/) and never calls them, and it does not
 * reach the Threads module (wiki/architecture-direction.md, "Provider
 * tools"; #2905's review). Type-only and lazy imports count.
 */
const FORBIDDEN_IMPORTS = [
  {
    from: "source-control/",
    to: ["automations/", "threads/"],
    why: "source control hands its events to the features that follow them and never calls them or the Threads module",
  },
  {
    // Activation and the providers are handed waitUntil by the entry that
    // builds the Thread workspaces service (ExecutionWorkspaces.fromEnv).
    from: "execution/",
    to: ["runtime/wait-until.ts"],
    why: "execution/ is handed waitUntil where its service is built and imports nothing from cloudflare:workers",
  },
];

/** Imports a file makes that FORBIDDEN_IMPORTS refuses, as `from → to`. */
const forbiddenImports = (specifiers, absolutePath, sourceRoot) => {
  const from = normalized(relative(sourceRoot, absolutePath));
  const rules = FORBIDDEN_IMPORTS.filter(({ from: prefix }) =>
    from.startsWith(prefix),
  );
  if (rules.length === 0) return [];
  return specifiers.flatMap((specifier) => {
    const target = resolveImport(absolutePath, specifier);
    if (target === undefined) return [];
    const targetPath = normalized(relative(sourceRoot, target));
    const rule = rules.find(({ to }) =>
      to.some((prefix) => targetPath.startsWith(prefix)),
    );
    return rule === undefined
      ? []
      : [
          `${CORE_SOURCE}/${from} imports ${CORE_SOURCE}/${targetPath}: ${rule.why}`,
        ];
  });
};

/** Route calls in files that may make none. */
export const forbiddenRouteCalls = (counts) =>
  Object.keys(counts["route-calls"] ?? {})
    .filter((path) => ROUTE_FREE.some((prefix) => path.startsWith(prefix)))
    .sort();

/**
 * The baseline as it is at the merge base with origin/main, or undefined
 * where git or origin/main is missing (a fixture tree, the public export).
 */
const mainBaseline = (root, baselinePath) => {
  const git = (...args) =>
    execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  // A baseline outside the repository (a copy the caller wrote elsewhere)
  // has no history to compare with.
  if (relative(root, baselinePath).startsWith("..")) return undefined;
  let base;
  try {
    const top = git("rev-parse", "--show-toplevel").trim();
    if (resolve(top) !== resolve(root)) return undefined;
    base = git("merge-base", "HEAD", "origin/main").trim();
  } catch {
    return undefined;
  }
  // From here a failure is the check's own, not a tree without main: it
  // fails rather than skip the guard (a partial clone without credentials
  // cannot read the blobs, and skipped it silently).
  const path = normalized(relative(root, baselinePath));
  // A change to this script changes what is measured, so a count may rise
  // with it: the guard then reports instead of failing, and the change is
  // reviewed as a change to the rules.
  const script = normalized(relative(root, fileURLToPath(import.meta.url)));
  let scriptChanged = false;
  if (!script.startsWith("../"))
    try {
      git("diff", "--quiet", base, "--", script);
    } catch (error) {
      if (error.status !== 1) throw error;
      scriptChanged = true;
    }
  return {
    base: base.slice(0, 9),
    counts: JSON.parse(git("show", `${base}:${path}`)),
    scriptChanged,
  };
};

/**
 * Counts whose baseline total is above main's: raised by hand, or by a merge
 * that kept the higher number. Each lists its entries above main's. Entries
 * may move between files at the same total (a file renamed); the ratchet
 * itself refuses a violation moved to another file. A count main's baseline
 * does not have yet is new and not compared, and so is a module main's
 * baseline does not list.
 */
export const raisedBaselineCounts = (baseline, main) => {
  // Imports past the entry of a module main has not seen were there before
  // the module had one: --update records them, so they are not compared.
  const known = new Set(main[ENTRY_MODULES] ?? []);
  const compared = (key) =>
    Object.fromEntries(
      Object.entries(baseline[key] ?? {}).filter(
        ([entry]) => key !== "entry-bypass" || known.has(entry.split(" > ")[1]),
      ),
    );
  return Object.keys(COUNTS)
    .filter((key) => main[key] !== undefined)
    .map((key) => ({
      key,
      total: total(compared(key)),
      main: total(main[key]),
      entries: Object.entries(compared(key))
        .filter(([entry, value]) => value > (main[key][entry] ?? 0))
        .map(([entry, value]) => ({
          entry,
          value,
          main: main[key][entry] ?? 0,
        })),
    }))
    .filter(({ total: now, main: before }) => now > before);
};

const option = (name) => {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
};

const main = () => {
  // --root and --baseline let the test run the check on a fixture tree.
  const root = resolve(option("--root") ?? repositoryRoot);
  const baselinePath = resolve(root, option("--baseline") ?? BASELINE);
  const {
    counts,
    threadAgentUses,
    rateCounts,
    modules,
    forbiddenImportUses,
    forbiddenNameUses,
    brandForgeryUses,
    writeGuardImports,
  } = measure({ root });
  const baseline = existsSync(baselinePath)
    ? JSON.parse(readFileSync(baselinePath, "utf8"))
    : {};
  const { risen, stale } = compareWithBaseline(counts, baseline, modules);
  const command = "node scripts/check-core-architecture.mjs --update";
  const onMain = mainBaseline(root, baselinePath);
  const raised = onMain ? raisedBaselineCounts(baseline, onMain.counts) : [];
  if (raised.length > 0) {
    const report = onMain.scriptChanged ? console.warn : console.error;
    report(
      onMain.scriptChanged
        ? `This change edits the check, and these counts rise above main's (merge base ${onMain.base}) with it. Say why in the pull request:`
        : `The baseline only goes down, but it is above main's (merge base ${onMain.base}). Take main's numbers, fix the code, and rerun ${command} (wiki/code-ownership.md):`,
    );
    for (const { key, total: now, main: before, entries } of raised) {
      report(`- ${key}: ${now} (main ${before})`);
      for (const { entry, value, main: was } of entries)
        report(`    ${entry}: ${value} (main ${was})`);
    }
    if (!onMain.scriptChanged) process.exit(1);
  }
  const forbidden = forbiddenRouteCalls(counts);
  if (forbidden.length > 0) {
    console.error(
      "A plugin binding or a Threads function calls a route; call the module's function instead (wiki/plugin-api-design.md):",
    );
    for (const path of forbidden) console.error(`- ${path} calls a route.`);
    process.exit(1);
  }
  const nonzero = ZERO_COUNTS.filter(
    (key) => Object.keys(counts[key] ?? {}).length > 0,
  );
  if (nonzero.length > 0) {
    console.error(
      "These rules hold at zero, whatever the baseline (wiki/code-ownership.md):",
    );
    for (const key of nonzero) {
      console.error(`- ${key}: ${COUNTS[key] ?? LOST_MODULE}`);
      for (const [path, count] of Object.entries(counts[key]))
        console.error(`    ${path}: ${count}`);
    }
    process.exit(1);
  }
  if (forbiddenImportUses.length > 0) {
    console.error(
      "These imports may never be, whatever the baseline (FORBIDDEN_IMPORTS, wiki/code-ownership.md):",
    );
    for (const line of forbiddenImportUses) console.error(`- ${line}`);
    process.exit(1);
  }
  if (brandForgeryUses.length > 0) {
    console.error(
      "These casts forge a brand only its owner may put on a value, whatever the baseline. Call the owner's function that returns one (BRAND_OWNERS, wiki/code-ownership.md):",
    );
    for (const line of brandForgeryUses) console.error(`- ${line}`);
    for (const { type, owner, why } of BRAND_OWNERS)
      if (brandForgeryUses.some((line) => line.endsWith(`: ${type}`)))
        console.error(`A ${type} is ${why}; only ${owner} builds one.`);
    process.exit(1);
  }
  if (forbiddenNameUses.length > 0) {
    console.error(
      "These names were removed on purpose and may not come back, whatever the baseline (FORBIDDEN_NAMES, wiki/code-ownership.md):",
    );
    for (const line of forbiddenNameUses) console.error(`- ${line}`);
    process.exit(1);
  }
  if (threadAgentUses.length > 0) {
    console.error(
      "A Flue client (FlueClient, createFlueClient, or threadFlueClient) belongs to the Threads module, app.ts included; call Threads.post or Threads.read, or take the one function you need, such as an observe function, as a dependency (wiki/code-ownership.md):",
    );
    for (const path of threadAgentUses)
      console.error(`- ${path} holds a Flue client.`);
    process.exit(1);
  }
  if (rateCounts.length > 0) {
    console.error(
      "Plugin operations' rates are counted by Core's dispatcher: declare the rate in the operation table's `rates` instead of counting rows (plugins/rates/admission.ts, wiki/plugin-api-design.md):",
    );
    for (const path of rateCounts)
      console.error(`- ${path} counts a plugin rate.`);
    process.exit(1);
  }
  const printRisen = () => {
    for (const { key, count, allowed, files } of risen) {
      console.error(
        count > allowed
          ? `- ${key}: ${count}, baseline allows ${allowed}. ${COUNTS[key] ?? LOST_MODULE}`
          : `- ${key}: ${count} (baseline ${allowed}), but an entry rose above its own baseline. ${COUNTS[key] ?? LOST_MODULE}`,
      );
      for (const file of files)
        console.error(
          `    ${file.path}: ${file.count} (baseline ${file.allowed})`,
        );
    }
  };
  if (process.argv.includes("--update")) {
    // The first --update, with no baseline yet, records today's counts.
    if (risen.length > 0 && existsSync(baselinePath)) {
      console.error(
        "The baseline only goes down. Fix these first (wiki/code-ownership.md):",
      );
      printRisen();
      process.exit(1);
    }
    writeFileSync(
      baselinePath,
      `${JSON.stringify(
        {
          ...counts,
          // A count this tree cannot measure keeps what the baseline holds.
          ...Object.fromEntries(
            Object.keys(counts)
              .filter((key) => counts[key] === null)
              .map((key) => [key, baseline[key] ?? {}]),
          ),
          [ENTRY_MODULES]: modules.sort(),
        },
        undefined,
        2,
      )}\n`,
    );
    console.log(`Wrote ${normalized(relative(root, baselinePath))}.`);
    return;
  }
  if (risen.length > 0) {
    console.error("Core architecture check failed (wiki/code-ownership.md):");
    printRisen();
    process.exitCode = 1;
  }
  // --rises-only: the pull-request workflow runs main's copy of this script
  // against the pull request's tree with main's baseline. There only a rise
  // fails; a count that fell or a new module is the pull request's to record.
  if (process.argv.includes("--rises-only")) {
    if (process.exitCode !== 1)
      console.log("No count rises above the given baseline.");
    return;
  }
  if (stale.length > 0) {
    console.error(
      `Core architecture baseline is out of date. Run ${command} and commit scripts/core-architecture-baseline.json:`,
    );
    for (const { key, count, allowed, files } of stale) {
      console.error(
        `- ${key}: ${count}, baseline ${allowed}${count < allowed ? ". Lower the baseline" : ""}.`,
      );
      for (const file of files)
        console.error(
          `    ${file.path}: ${file.count} (baseline ${file.allowed})`,
        );
    }
    process.exitCode = 1;
  }
  if (process.exitCode === 1) return;
  console.log(
    `Core architecture counts hold: ${Object.keys(COUNTS)
      .map((key) => `${key} ${total(counts[key])}`)
      .join(", ")}.`,
  );
  // The named exception: a WriteGuard is a grant check source-control/
  // hands out on purpose, so importing one is listed and never counted.
  if (writeGuardImports.length > 0)
    console.log(
      `sql-exports-outside-owner leaves out these WriteGuard imports (a grant check only source-control/ builds): ${writeGuardImports.join(", ")}.`,
    );
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
