import {
  configReferenceFor,
  type McpServerId,
  McpServerNotFound,
  McpServerRepository,
  type McpServerTarget,
  PersistenceUnavailable,
  PLUGIN_SERVICE_HTTP_TOKEN_PREFIX,
  pluginMcpServerPath,
  StoredMcpServer,
  StoredMcpTool,
  Timestamp,
} from "@dx/domain";
import { Effect, Layer, Schema, SchemaTransformation } from "effect";
import { settingsPersistenceLogger } from "../../logging.js";
import { pluginRunsForOwnerSql } from "../plugins/bundles/overlap.js";

const McpServerRow = Schema.Struct({
  id: Schema.String,
  scope: Schema.String,
  target_id: Schema.String,
  name: Schema.String,
  endpoint: Schema.String,
  transport: Schema.String,
  auth_environment_variable_id: Schema.NullOr(Schema.String),
  timeout_ms: Schema.Finite,
  enabled: Schema.Finite,
  project_ids_json: Schema.String,
  roles_json: Schema.String,
  health_status: Schema.String,
  health_checked_at: Schema.NullOr(Schema.String),
  health_error_code: Schema.NullOr(Schema.String),
  created_at: Schema.String,
  updated_at: Schema.String,
  has_stored_credential: Schema.Finite,
  auth_type: Schema.String,
  client_name: Schema.NullOr(Schema.String),
  oauth_client_id: Schema.NullOr(Schema.String),
  has_oauth_client_secret: Schema.Finite,
  headers_json: Schema.String,
  module_id: Schema.NullOr(Schema.String),
  plugin_id: Schema.NullOr(Schema.String),
  plugin_run_json: Schema.NullOr(Schema.String),
});

const McpToolRow = Schema.Struct({
  server_id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  input_schema_json: Schema.String,
  schema_hash: Schema.String,
  approved_schema_hash: Schema.NullOr(Schema.String),
  discovered_at: Schema.String,
  reviewed_at: Schema.NullOr(Schema.String),
});

/**
 * `timeout_ms` keeps its 1 to 30 second CHECK (migration 0011); the full
 * timeout, up to 5 minutes, is `request_timeout_ms` (migration 0247).
 */
const legacyTimeoutMs = (timeoutMs: number) => Math.min(timeoutMs, 30_000);

const columns = `
  id, scope, target_id, name, endpoint, transport,
  auth_environment_variable_id,
  COALESCE(request_timeout_ms, timeout_ms) AS timeout_ms, enabled,
  project_ids_json, roles_json, health_status, health_checked_at,
  health_error_code, created_at, updated_at,
  EXISTS (
    SELECT 1 FROM mcp_server_credential
     WHERE mcp_server_credential.server_id = mcp_server.id
  ) AS has_stored_credential,
  auth_type, client_name, oauth_client_id,
  EXISTS (
    SELECT 1 FROM mcp_server_secret
     WHERE mcp_server_secret.server_id = mcp_server.id
       AND mcp_server_secret.name = 'oauth-client-secret'
  ) AS has_oauth_client_secret,
  headers_json, module_id, plugin_id, plugin_run_json
`;

const JsonString = Schema.String.pipe(
  Schema.decodeTo(Schema.Unknown, SchemaTransformation.fromJsonString()),
);

const decodeJson = Schema.decodeUnknownEffect(JsonString);

const decodeServers = (input: unknown) =>
  Schema.decodeUnknownEffect(Schema.Array(McpServerRow))(input).pipe(
    Effect.flatMap((rows) =>
      Effect.all(
        rows.map((row) =>
          Effect.gen(function* () {
            const projectIds = yield* decodeJson(row.project_ids_json);
            const roles = yield* decodeJson(row.roles_json);
            const headers = yield* decodeJson(row.headers_json);
            const run =
              row.plugin_run_json === null
                ? undefined
                : yield* decodeJson(row.plugin_run_json);
            return yield* Schema.decodeUnknownEffect(StoredMcpServer)({
              id: row.id,
              target: { scope: row.scope, id: row.target_id },
              name: row.name,
              endpoint: row.endpoint,
              transport: row.transport,
              ...(row.auth_environment_variable_id === null
                ? {}
                : {
                    authReference: configReferenceFor(
                      row.auth_environment_variable_id as never,
                    ),
                  }),
              ...(row.has_stored_credential === 1
                ? { hasStoredCredential: true }
                : {}),
              // A stored token or secret reference always means bearer auth,
              // however the row was written.
              authType:
                row.auth_type === "none" &&
                (row.has_stored_credential === 1 ||
                  row.auth_environment_variable_id !== null)
                  ? "bearer"
                  : row.auth_type,
              ...(row.client_name === null
                ? {}
                : { clientName: row.client_name }),
              ...(row.oauth_client_id === null
                ? {}
                : { oauthClientId: row.oauth_client_id }),
              ...(row.has_oauth_client_secret === 1
                ? { hasOAuthClientSecret: true }
                : {}),
              headers,
              ...(row.module_id === null ? {} : { moduleId: row.module_id }),
              ...(row.plugin_id === null ? {} : { pluginId: row.plugin_id }),
              ...(run === undefined ? {} : { run }),
              timeoutMs: row.timeout_ms,
              enabled: row.enabled === 1,
              projectIds,
              roles,
              healthStatus: row.health_status,
              ...(row.health_checked_at === null
                ? {}
                : { healthCheckedAt: row.health_checked_at }),
              ...(row.health_error_code === null
                ? {}
                : { healthErrorCode: row.health_error_code }),
              createdAt: row.created_at,
              updatedAt: row.updated_at,
            });
          }),
        ),
      ),
    ),
  );

const decodeTools = (input: unknown) =>
  Schema.decodeUnknownEffect(Schema.Array(McpToolRow))(input).pipe(
    Effect.flatMap((rows) =>
      Effect.all(
        rows.map((row) =>
          Effect.gen(function* () {
            yield* decodeJson(row.input_schema_json);
            return yield* Schema.decodeEffect(StoredMcpTool)({
              name: row.name,
              description: row.description,
              inputSchemaJson: row.input_schema_json,
              schemaHash: row.schema_hash,
              ...(row.approved_schema_hash === null
                ? {}
                : { approvedSchemaHash: row.approved_schema_hash }),
              discoveredAt: row.discovered_at,
              ...(row.reviewed_at === null
                ? {}
                : { reviewedAt: row.reviewed_at }),
            });
          }),
        ),
      ),
    ),
  );

/**
 * The servers a user's Thread in a Project may call: enabled, from a trusted
 * plugin if any, granted to the user (a personal server unless the workspace
 * blocks personal servers, a workspace server for the member's role), from
 * the one copy of a plugin that runs for the user (see plugins/bundles/overlap.ts), granted
 * to the Project, and signed in to for OAuth. `owner` and `project` are SQL
 * expressions, such as parameters or a Thread subquery.
 */
const executionFilter = (owner: string, project: string) => `enabled = 1
  AND (
    plugin_id IS NULL OR EXISTS (
      SELECT 1 FROM trusted_plugin
       WHERE trusted_plugin.id = mcp_server.plugin_id
         AND ${pluginRunsForOwnerSql("trusted_plugin", owner)}
    )
  )
  AND (
    (
      scope = 'personal' AND target_id = ${owner}
      AND NOT EXISTS (
        SELECT 1
          FROM member
          JOIN mcp_workspace_policy policy
            ON policy.workspace_id = member.organizationId
         WHERE member.userId = ${owner}
           AND policy.allow_personal_servers = 0
      )
    )
    OR (
      scope = 'workspace'
      AND EXISTS (
        SELECT 1 FROM member
         WHERE member.userId = ${owner}
           AND member.organizationId = mcp_server.target_id
           AND member.role IN (
             SELECT value FROM json_each(mcp_server.roles_json)
           )
      )
    )
  )
  AND (
    json_array_length(project_ids_json) = 0
    OR ${project} IN (SELECT value FROM json_each(project_ids_json))
  )
  AND (
    auth_type != 'oauth'
    OR EXISTS (
      SELECT 1 FROM mcp_oauth_grant grant_row
       WHERE grant_row.server_id = mcp_server.id
         AND grant_row.user_id = ${owner}
         AND grant_row.endpoint = mcp_server.endpoint
    )
  )`;

/** A tool runs only with the contract someone allowed. */
const approved = (tool: StoredMcpTool) =>
  tool.approvedSchemaHash !== undefined &&
  tool.approvedSchemaHash === tool.schemaHash;

const threadOwner = "(SELECT owner_user_id FROM threads WHERE id = ?1)";
const threadProject = "(SELECT project_id FROM threads WHERE id = ?1)";

/**
 * Statements for a caller's D1 batch that read one server a Thread may call,
 * as `listForExecution` would list it for the Thread's owner and Project,
 * with its tools. Decode their results with `decodeThreadExecutionServer`.
 */
export const threadExecutionServerStatements = (
  db: D1Database,
  threadId: string,
  serverId: string,
): readonly [D1PreparedStatement, D1PreparedStatement] => {
  const filter = `${executionFilter(threadOwner, threadProject)} AND id = ?2`;
  return [
    db
      .prepare(`SELECT ${columns} FROM mcp_server WHERE ${filter}`)
      .bind(threadId, serverId),
    db
      .prepare(
        `SELECT server_id, name, description, input_schema_json,
                schema_hash, approved_schema_hash, discovered_at, reviewed_at
           FROM mcp_tool
          WHERE server_id IN (SELECT id FROM mcp_server WHERE ${filter})
          ORDER BY name`,
      )
      .bind(threadId, serverId),
  ];
};

/** The server and its allowed tools, or undefined when it may not run. */
export const decodeThreadExecutionServer = (
  servers: D1Result,
  tools: D1Result,
) =>
  Effect.gen(function* () {
    const [server] = yield* decodeServers(servers.results);
    if (server === undefined) return undefined;
    const decoded = yield* decodeTools(tools.results);
    return { server, tools: decoded.filter(approved) };
  });

const encodedTimestamp = (value: Timestamp) =>
  Schema.encodeSync(Timestamp)(value);

/**
 * Statements that make a server's tools the discovered `tools`. Each runs
 * only while `guard` holds, when one is given.
 */
const discoveryStatements = (
  db: D1Database,
  id: McpServerId,
  tools: ReadonlyArray<StoredMcpTool>,
  approveNew: boolean | undefined,
  guard: { readonly sql: string; readonly values: ReadonlyArray<string> } = {
    sql: "1",
    values: [],
  },
): Array<D1PreparedStatement> => [
  // A tool missing from one listing goes, unless a person revoked it: the
  // revocation must still hold if the tool comes back (#2959).
  db
    .prepare(
      `DELETE FROM mcp_tool
        WHERE server_id = ?
          ${tools.length === 0 ? "" : `AND name NOT IN (${tools.map(() => "?").join(", ")})`}
          AND NOT (approved_schema_hash IS NULL AND reviewed_at IS NOT NULL)
          AND ${guard.sql}`,
    )
    .bind(id, ...tools.map(({ name }) => name), ...guard.values),
  ...tools.map((tool) =>
    db
      .prepare(
        `INSERT INTO mcp_tool (
           server_id, name, description, input_schema_json,
           schema_hash, discovered_at, approved_schema_hash
         ) SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${guard.sql}
         ON CONFLICT(server_id, name) DO UPDATE SET
           description = excluded.description,
           input_schema_json = excluded.input_schema_json,
           schema_hash = excluded.schema_hash,
           discovered_at = excluded.discovered_at`,
      )
      .bind(
        id,
        tool.name,
        tool.description,
        tool.inputSchemaJson,
        tool.schemaHash,
        encodedTimestamp(tool.discoveredAt),
        // New tools start allowed when the person connecting asked for it; a
        // changed contract on a known tool never does.
        approveNew === true ? tool.schemaHash : null,
        ...guard.values,
      ),
  ),
];

/**
 * auth_type, client_name, oauth_client_id, headers_json, module_id,
 * plugin_run_json.
 */
const newColumns = (value: StoredMcpServer) => [
  value.authType,
  value.clientName ?? null,
  value.oauthClientId ?? null,
  JSON.stringify(
    value.headers.map(({ name, secret, value: headerValue }) =>
      secret ? { name, secret } : { name, secret, value: headerValue ?? "" },
    ),
  ),
  value.moduleId ?? null,
  value.run === undefined ? null : JSON.stringify(value.run),
];

/**
 * Deletes the `http-token:` state keys that open server `id`'s path on the
 * program of the plugin that runs it; nothing for any other server.
 */
export const deletePluginMcpTokenStatement = (
  db: D1Database,
  target: McpServerTarget,
  id: McpServerId,
) =>
  db
    .prepare(
      `DELETE FROM plugin_install_storage
        WHERE plugin_id = (
                SELECT plugin_id FROM mcp_server
                 WHERE id = ?1 AND scope = ?2 AND target_id = ?3
                   AND plugin_run_json IS NOT NULL
              )
          AND key LIKE ?4
          AND json_extract(value_json, '$.path') = ?5`,
    )
    .bind(
      id,
      target.scope,
      target.id,
      `${PLUGIN_SERVICE_HTTP_TOKEN_PREFIX}%`,
      pluginMcpServerPath(id),
    );

export const McpServerRepositoryD1 = (db: D1Database) =>
  Layer.effect(
    McpServerRepository,
    Effect.gen(function* () {
      const unavailable = (operation: string) => (cause: unknown) =>
        PersistenceUnavailable.new({ operation }, cause);

      const queryServers = Effect.fn("McpServerRepository.queryServers")(
        function* (
          suffix: string,
          bindings: ReadonlyArray<unknown>,
          operation: string,
        ) {
          const result = yield* Effect.tryPromise({
            try: () =>
              db
                .prepare(`SELECT ${columns} FROM mcp_server ${suffix}`)
                .bind(...bindings)
                .all(),
            catch: unavailable(operation),
          });
          return yield* decodeServers(result.results);
        },
      );

      const toolsWhere = Effect.fn("McpServerRepository.toolsWhere")(function* (
        where: string,
        bindings: ReadonlyArray<unknown>,
      ) {
        const result = yield* Effect.tryPromise({
          try: () =>
            db
              .prepare(
                `SELECT server_id, name, description, input_schema_json,
                          schema_hash, approved_schema_hash, discovered_at,
                          reviewed_at
                     FROM mcp_tool
                    WHERE ${where}
                    ORDER BY server_id, name`,
              )
              .bind(...bindings)
              .all(),
          catch: unavailable("settings.mcpServers.listTools"),
        });
        const rows = yield* Schema.decodeUnknownEffect(
          Schema.Array(McpToolRow),
        )(result.results);
        const decoded = yield* decodeTools(rows);
        return rows.map((row, index) => ({
          serverId: row.server_id as McpServerId,
          tool: decoded[index] as StoredMcpTool,
        }));
      });

      const toolsFor = (serverIds: ReadonlyArray<McpServerId>) =>
        serverIds.length === 0
          ? Effect.succeed([])
          : toolsWhere(
              `server_id IN (${serverIds.map(() => "?").join(", ")})`,
              serverIds,
            );

      const hydrate = Effect.fn("McpServerRepository.hydrate")(function* (
        servers: ReadonlyArray<StoredMcpServer>,
      ) {
        const tools = yield* toolsFor(servers.map(({ id }) => id));
        return servers.map((server) => ({
          server,
          tools: tools
            .filter(({ serverId }) => serverId === server.id)
            .map(({ tool }) => tool),
        }));
      });

      const list = Effect.fn("McpServerRepository.list")(function* (
        target: McpServerTarget,
      ) {
        // Servers and their tools are read together, not one after the
        // other: the tools query selects the target's servers itself.
        const [servers, tools] = yield* Effect.all(
          [
            queryServers(
              "WHERE scope = ? AND target_id = ? ORDER BY name, id",
              [target.scope, target.id],
              "settings.mcpServers.list",
            ),
            toolsWhere(
              `server_id IN (SELECT id FROM mcp_server
                              WHERE scope = ? AND target_id = ?)`,
              [target.scope, target.id],
            ),
          ],
          { concurrency: "unbounded" },
        );
        return servers.map((server) => ({
          server,
          tools: tools
            .filter(({ serverId }) => serverId === server.id)
            .map(({ tool }) => tool),
        }));
      });

      const find = Effect.fn("McpServerRepository.find")(function* (
        target: McpServerTarget,
        id: McpServerId,
      ) {
        const servers = yield* queryServers(
          "WHERE scope = ? AND target_id = ? AND id = ? LIMIT 1",
          [target.scope, target.id, id],
          "settings.mcpServers.find",
        );
        const server = servers[0];
        if (server === undefined) return yield* new McpServerNotFound();
        return (yield* hydrate([server]))[0] as {
          readonly server: StoredMcpServer;
          readonly tools: ReadonlyArray<StoredMcpTool>;
        };
      });

      return McpServerRepository.of({
        list,
        find,
        insert: Effect.fn("McpServerRepository.insert")(function* (value) {
          yield* Effect.tryPromise({
            try: () =>
              db
                .prepare(
                  `INSERT INTO mcp_server (
                     id, scope, target_id, name, endpoint, transport,
                     auth_environment_variable_id, timeout_ms, enabled,
                     project_ids_json, roles_json, health_status,
                     health_checked_at, health_error_code, created_at, updated_at,
                     auth_type, client_name, oauth_client_id, headers_json,
                     module_id, plugin_run_json, plugin_id, request_timeout_ms
                   ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                )
                .bind(
                  value.id,
                  value.target.scope,
                  value.target.id,
                  value.name,
                  value.endpoint,
                  value.transport,
                  value.authReference?.id ?? null,
                  legacyTimeoutMs(value.timeoutMs),
                  value.enabled ? 1 : 0,
                  JSON.stringify(value.projectIds),
                  JSON.stringify(value.roles),
                  value.healthStatus,
                  value.healthCheckedAt === undefined
                    ? null
                    : encodedTimestamp(value.healthCheckedAt),
                  value.healthErrorCode ?? null,
                  encodedTimestamp(value.createdAt),
                  encodedTimestamp(value.updatedAt),
                  ...newColumns(value),
                  value.pluginId ?? null,
                  value.timeoutMs,
                )
                .run(),
            catch: unavailable("settings.mcpServers.insert"),
          });
          settingsPersistenceLogger.info("MCP server persistence succeeded.", {
            event: "mcp_server_persistence_created",
            mcpServerId: value.id,
            scope: value.target.scope,
          });
        }),
        replace: Effect.fn("McpServerRepository.replace")(function* (value) {
          const result = yield* Effect.tryPromise({
            try: () =>
              db
                .prepare(
                  `UPDATE mcp_server
                      SET name = ?, endpoint = ?, auth_environment_variable_id = ?,
                          timeout_ms = ?, enabled = ?, project_ids_json = ?,
                          roles_json = ?, health_status = ?, health_checked_at = ?,
                          health_error_code = ?, updated_at = ?, auth_type = ?,
                          client_name = ?, oauth_client_id = ?, headers_json = ?,
                          module_id = ?, plugin_run_json = ?,
                          request_timeout_ms = ?
                    WHERE scope = ? AND target_id = ? AND id = ?`,
                )
                .bind(
                  value.name,
                  value.endpoint,
                  value.authReference?.id ?? null,
                  legacyTimeoutMs(value.timeoutMs),
                  value.enabled ? 1 : 0,
                  JSON.stringify(value.projectIds),
                  JSON.stringify(value.roles),
                  value.healthStatus,
                  value.healthCheckedAt === undefined
                    ? null
                    : encodedTimestamp(value.healthCheckedAt),
                  value.healthErrorCode ?? null,
                  encodedTimestamp(value.updatedAt),
                  ...newColumns(value),
                  value.timeoutMs,
                  value.target.scope,
                  value.target.id,
                  value.id,
                )
                .run(),
            catch: unavailable("settings.mcpServers.replace"),
          });
          if (result.meta.changes !== 1) return yield* new McpServerNotFound();
        }),
        remove: Effect.fn("McpServerRepository.remove")(function* (target, id) {
          // Delete tokens, secrets, and sign-ins explicitly too, independent
          // of foreign-key cascade. A server a plugin's program runs also
          // loses the token key dx wrote into the plugin's state, so its
          // address stops answering at the next request.
          const results = yield* Effect.tryPromise({
            try: () =>
              db.batch([
                deletePluginMcpTokenStatement(db, target, id),
                db
                  .prepare(
                    "DELETE FROM mcp_server_credential WHERE server_id = ? AND scope = ? AND target_id = ?",
                  )
                  .bind(id, target.scope, target.id),
                db
                  .prepare(
                    "DELETE FROM mcp_server_secret WHERE server_id = ? AND scope = ? AND target_id = ?",
                  )
                  .bind(id, target.scope, target.id),
                db
                  .prepare(
                    `DELETE FROM mcp_oauth_grant WHERE server_id = ? AND EXISTS (
                       SELECT 1 FROM mcp_server
                        WHERE id = ? AND scope = ? AND target_id = ?
                     )`,
                  )
                  .bind(id, id, target.scope, target.id),
                db
                  .prepare(
                    "DELETE FROM mcp_server WHERE scope = ? AND target_id = ? AND id = ?",
                  )
                  .bind(target.scope, target.id, id),
              ]),
            catch: unavailable("settings.mcpServers.remove"),
          });
          const result = results.at(-1);
          if ((result?.meta.changes ?? 0) === 0)
            return yield* new McpServerNotFound();
        }),
        clearCredentials: Effect.fn("McpServerRepository.clearCredentials")(
          function* (target, id) {
            yield* Effect.tryPromise({
              try: () =>
                db.batch([
                  db
                    .prepare(
                      "DELETE FROM mcp_server_credential WHERE server_id = ? AND scope = ? AND target_id = ?",
                    )
                    .bind(id, target.scope, target.id),
                  db
                    .prepare(
                      "DELETE FROM mcp_server_secret WHERE server_id = ? AND scope = ? AND target_id = ?",
                    )
                    .bind(id, target.scope, target.id),
                  db
                    .prepare(
                      `DELETE FROM mcp_oauth_grant WHERE server_id = ? AND EXISTS (
                         SELECT 1 FROM mcp_server
                          WHERE id = ? AND scope = ? AND target_id = ?
                       )`,
                    )
                    .bind(id, id, target.scope, target.id),
                ]),
              catch: unavailable("settings.mcpServers.clearCredentials"),
            });
          },
        ),
        replaceDiscovery: Effect.fn("McpServerRepository.replaceDiscovery")(
          function* (id, tools, options = {}) {
            yield* Effect.tryPromise({
              try: () =>
                db.batch(
                  discoveryStatements(db, id, tools, options.approveNew),
                ),
              catch: unavailable("settings.mcpServers.replaceDiscovery"),
            });
          },
        ),
        recordDiscovery: Effect.fn("McpServerRepository.recordDiscovery")(
          function* (snapshot, outcome) {
            // Discovery can take minutes. Its writes land only while the row
            // is as discovery read it, so a decision made meanwhile, such as
            // disabling the server, is never written back over (#2959).
            const unchanged =
              "id = ? AND scope = ? AND target_id = ? AND updated_at = ?";
            const guard = {
              sql: `EXISTS (SELECT 1 FROM mcp_server WHERE ${unchanged})`,
              values: [
                snapshot.id,
                snapshot.target.scope,
                snapshot.target.id,
                encodedTimestamp(snapshot.updatedAt),
              ],
            };
            const results = yield* Effect.tryPromise({
              try: () =>
                db.batch([
                  ...(outcome.tools === undefined
                    ? []
                    : discoveryStatements(
                        db,
                        snapshot.id,
                        outcome.tools,
                        outcome.approveNew,
                        guard,
                      )),
                  db
                    .prepare(
                      `UPDATE mcp_server
                          SET health_status = ?, health_checked_at = ?,
                              health_error_code = ?, updated_at = ?
                        WHERE ${unchanged}`,
                    )
                    .bind(
                      outcome.healthStatus,
                      encodedTimestamp(outcome.checkedAt),
                      outcome.healthErrorCode ?? null,
                      encodedTimestamp(outcome.checkedAt),
                      ...guard.values,
                    ),
                ]),
              catch: unavailable("settings.mcpServers.recordDiscovery"),
            });
            return (results.at(-1)?.meta.changes ?? 0) === 1;
          },
        ),
        reviewTool: Effect.fn("McpServerRepository.reviewTool")(
          function* (
            target,
            id,
            name,
            schemaHash,
            approved,
            reviewedAt,
            reviewedBy,
          ) {
            const result = yield* Effect.tryPromise({
              try: () =>
                db
                  .prepare(
                    `UPDATE mcp_tool
                        SET approved_schema_hash = ?, reviewed_at = ?, reviewed_by = ?
                      WHERE server_id = ? AND name = ? AND schema_hash = ?
                        AND EXISTS (
                          SELECT 1 FROM mcp_server
                           WHERE id = ? AND scope = ? AND target_id = ?
                        )`,
                  )
                  .bind(
                    approved ? schemaHash : null,
                    encodedTimestamp(reviewedAt),
                    reviewedBy,
                    id,
                    name,
                    schemaHash,
                    id,
                    target.scope,
                    target.id,
                  )
                  .run(),
              catch: unavailable("settings.mcpServers.reviewTool"),
            });
            if (result.meta.changes !== 1)
              return yield* new McpServerNotFound();
          },
        ),
        getWorkspacePolicy: Effect.fn("McpServerRepository.getWorkspacePolicy")(
          function* (workspaceId) {
            const row = yield* Effect.tryPromise({
              try: () =>
                db
                  .prepare(
                    "SELECT allow_personal_servers FROM mcp_workspace_policy WHERE workspace_id = ?",
                  )
                  .bind(workspaceId)
                  .first<{ allow_personal_servers: number }>(),
              catch: unavailable("settings.mcpServers.getWorkspacePolicy"),
            });
            return row?.allow_personal_servers !== 0;
          },
        ),
        setWorkspacePolicy: Effect.fn("McpServerRepository.setWorkspacePolicy")(
          function* (workspaceId, allowPersonal) {
            yield* Effect.tryPromise({
              try: () =>
                db
                  .prepare(
                    `INSERT INTO mcp_workspace_policy (
                       workspace_id, allow_personal_servers
                     ) VALUES (?, ?)
                     ON CONFLICT(workspace_id) DO UPDATE SET
                       allow_personal_servers = excluded.allow_personal_servers`,
                  )
                  .bind(workspaceId, allowPersonal ? 1 : 0)
                  .run(),
              catch: unavailable("settings.mcpServers.setWorkspacePolicy"),
            });
          },
        ),
        listForExecution: Effect.fn("McpServerRepository.listForExecution")(
          function* (ownerUserId, projectId) {
            const servers = yield* queryServers(
              `WHERE ${executionFilter("?1", "?2")} ORDER BY scope, name, id`,
              [ownerUserId, projectId],
              "settings.mcpServers.listForExecution",
            );
            const hydrated = yield* hydrate(servers);
            return hydrated.map(({ server, tools }) => ({
              server,
              tools: tools.filter(approved),
            }));
          },
        ),
      });
    }),
  );
