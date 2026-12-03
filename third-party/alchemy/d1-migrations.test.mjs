import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Alchemist from "alchemy/Alchemist";
import { AuthProviders } from "alchemy/Auth/AuthProvider";
import { CloudflareApiLive } from "alchemy/Cloudflare";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import { afterEach, describe, expect, it } from "vitest";

/**
 * Alchemy's D1 provider applies dx's migrations on a deploy. These runs go
 * through the provider's own reconcile and the Cloudflare client under it,
 * against a fake D1 HTTP API backed by a real SQLite database.
 *
 * The v0.2.226 deploy (2026-12-03): a migration's
 * query committed, the client saw a transient error and sent the same SQL
 * again, and the second copy failed with "duplicate column name". Ways the
 * fix could fail:
 * - the client still resends a migration's SQL after a transient error;
 * - a migration that committed (its ledger row is there) still fails the
 *   deploy;
 * - a migration that did not commit (no ledger row) passes the deploy;
 * - the deploy goes on after a failed migration and applies the next one;
 * - a migration's error is lost behind the ledger read.
 */

const accountId = "a".repeat(32);
const databaseId = "00000000-0000-4000-8000-000000000001";
const ledger = "__alchemy_migrations";

// Modules Alchemy does not export; a file URL loads the same instance.
const alchemyLib = (path) =>
  import(
    pathToFileURL(
      resolve(import.meta.dirname, "../../node_modules/alchemy/lib", path),
    ).href
  );
const { ProviderLive } = await alchemyLib("Cloudflare/D1/Database.js");
const { Provider } = await alchemyLib("Provider.js");

const homes = [];
afterEach(() => {
  for (const home of homes.splice(0))
    rmSync(home, { recursive: true, force: true });
});

const migrationsDir = (files) => {
  const dir = mkdtempSync(join(tmpdir(), "dx-d1-migrations-"));
  homes.push(dir);
  for (const [name, sql] of Object.entries(files))
    writeFileSync(join(dir, name), sql);
  return dir;
};

const envelope = (result, status = 200) =>
  Response.json(
    { success: status < 400, errors: [], messages: [], result },
    { status },
  );

const failure = (status, code, message) =>
  Response.json(
    { success: false, errors: [{ code, message }], messages: [] },
    { status },
  );

/**
 * One D1 database over the HTTP API. Each query runs all its statements in
 * one transaction, as D1 does. `answer(sql, committed)` may replace the
 * response after the query ran, to stand in for a reply lost on the way
 * back; it returns undefined to keep the real one.
 */
const d1Api = ({ answer = () => undefined } = {}) => {
  const db = new DatabaseSync(":memory:");
  const sent = [];
  const fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname.replace("/client/v4", "");
    if (path === `/accounts/${accountId}/d1/database/${databaseId}`)
      return envelope({
        uuid: databaseId,
        name: "dx-test",
        read_replication: { mode: "disabled" },
      });
    if (path !== `/accounts/${accountId}/d1/database/${databaseId}/query`)
      return failure(404, 7404, `unexpected ${request.method} ${path}`);
    const { sql } = await request.json();
    sent.push(sql);
    let response;
    try {
      const statements = sql
        .split(/;\s*\n/)
        .map((statement) => statement.trim())
        .filter((statement) => statement.length > 0);
      if (statements.length === 1) {
        response = envelope([
          { results: db.prepare(statements[0]).all(), success: true, meta: {} },
        ]);
      } else {
        db.exec("BEGIN");
        try {
          db.exec(sql);
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
        response = envelope(
          statements.map(() => ({ results: [], success: true, meta: {} })),
        );
      }
    } catch (error) {
      return failure(400, 7500, `${error.message}: SQLITE_ERROR`);
    }
    return answer(sql) ?? response;
  };
  return { db, fetch, sent };
};

/** The D1 provider's reconcile for an existing database, as a deploy runs it. */
const deploy = (fetch, dir) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const provider = yield* Provider("Cloudflare.D1Database");
      return yield* provider.reconcile({
        id: "Database",
        news: { name: "dx-test", migrations: dir },
        output: {
          databaseId,
          databaseName: "dx-test",
          jurisdiction: "default",
          accountId,
          migrationsHashes: {},
          importHashes: {},
        },
      });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(ProviderLive(), NodeServices.layer).pipe(
          Layer.provideMerge(
            CloudflareApiLive().pipe(
              Layer.provideMerge(
                Layer.mergeAll(
                  Alchemist.layer(),
                  Layer.succeed(FetchHttpClient.Fetch, fetch),
                  Layer.succeed(AuthProviders, {}),
                  ConfigProvider.layer(
                    ConfigProvider.fromUnknown({
                      CI: "true",
                      CLOUDFLARE_ACCOUNT_ID: accountId,
                      CLOUDFLARE_API_TOKEN: "test-token",
                    }),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
      Effect.scoped,
    ),
  );

const applied = (db) =>
  db
    .prepare(`SELECT name FROM ${ledger} ORDER BY id`)
    .all()
    .map((row) => row.name);

const columns = (db, table) =>
  db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map((row) => row.name);

// The first statement cannot run twice, like the migration that failed there.
const addColumn = {
  "0001_workspace.sql":
    "CREATE TABLE execution_workspace (id TEXT PRIMARY KEY);\n",
  "0002_account_connection.sql":
    "ALTER TABLE execution_workspace ADD COLUMN account_connection_id TEXT;\nCREATE INDEX execution_workspace_account_connection ON execution_workspace (account_connection_id);\n",
  "0003_after.sql": "CREATE TABLE after_connection (id TEXT PRIMARY KEY);\n",
};

describe("D1 migrations on a deploy", () => {
  it("goes on when a migration committed and its reply was a transient error", async () => {
    let lost = false;
    const api = d1Api({
      answer: (sql) => {
        if (lost || !sql.includes("ADD COLUMN account_connection_id"))
          return undefined;
        lost = true;
        return failure(500, 7500, "Internal Server Error");
      },
    });
    await deploy(api.fetch, migrationsDir(addColumn));

    expect(applied(api.db)).toEqual([
      "0001_workspace.sql",
      "0002_account_connection.sql",
      "0003_after.sql",
    ]);
    expect(columns(api.db, "execution_workspace")).toEqual([
      "id",
      "account_connection_id",
    ]);
    expect(
      api.sent.filter((sql) =>
        sql.includes("ADD COLUMN account_connection_id"),
      ),
    ).toHaveLength(1);
  });

  it("fails when a migration failed and has no ledger row", async () => {
    const api = d1Api();
    const dir = migrationsDir({
      ...addColumn,
      "0002_account_connection.sql":
        "ALTER TABLE execution_workspace ADD COLUMN account_connection_id TEXT;\nALTER TABLE execution_workspace ADD COLUMN account_connection_id TEXT;\n",
    });
    await expect(deploy(api.fetch, dir)).rejects.toThrow(
      "duplicate column name: account_connection_id",
    );

    expect(applied(api.db)).toEqual(["0001_workspace.sql"]);
    expect(columns(api.db, "execution_workspace")).toEqual(["id"]);
    expect(api.sent.some((sql) => sql.includes("after_connection"))).toBe(
      false,
    );
  });

  // Today's client retries up to eight times, about 25 seconds.
  it("fails without resending when a migration's reply was a transient error and it did not commit", {
    timeout: 30_000,
  }, async () => {
    const api = d1Api();
    const fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.method === "POST") {
        const { sql } = await request.clone().json();
        if (sql.includes("ADD COLUMN account_connection_id")) {
          api.sent.push(sql);
          return failure(500, 7500, "Internal Server Error");
        }
      }
      return api.fetch(request);
    };
    await expect(deploy(fetch, migrationsDir(addColumn))).rejects.toThrow(
      "Internal Server Error",
    );

    expect(applied(api.db)).toEqual(["0001_workspace.sql"]);
    expect(
      api.sent.filter((sql) =>
        sql.includes("ADD COLUMN account_connection_id"),
      ),
    ).toHaveLength(1);
  });
});
