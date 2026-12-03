-- Each usage_event insert (366,279 in 30 days on the larger production
-- installation, 2.2 ms each) writes the row, every index, and the rollups
-- its triggers upsert. No statement reads these two indexes: every reader
-- of a workspace's events by member or by Project reads the workspace
-- rollups, and EXPLAIN QUERY PLAN of every usage_event statement the worker
-- tests run, and of every one production ran in the 30 days to 2026-12-02,
-- is the same without them (test/worker/usage-event-plans.ts). The audit
-- inspection reads usage_event_workspace_thread_time_idx, which stays.
-- Dropping an index removes no rows.
DROP INDEX IF EXISTS usage_event_workspace_user_time_idx;
DROP INDEX IF EXISTS usage_event_workspace_project_time_idx;

-- Named Orb connections: a person or workspace can connect one provider
-- more than once (E2B Cloud and one or more self-hosted servers that speak
-- E2B's API), each with its own name and the sizes it offers.
--
-- 1. orb_connection gains connection_id in its primary key, a name, the
--    sizes the connection offers, the sizes its server last refused for
--    capacity, and when it was created. SQLite cannot change a primary key
--    in place, so the table is rebuilt: renamed aside, recreated, every row
--    and column copied, then the copy dropped. Nothing references it by
--    foreign key, and it has no triggers or indexes beyond its primary key.
--    Each existing row becomes its scope's first connection of the
--    provider: its connection_id is the provider's ID, its name null (the
--    provider's name), and it offers every size.
-- 2. A Thread pins its connection: execution_workspace.account_connection_id,
--    null for a pin written before this (the provider's first connection).
--    Like the rest of the pin it never changes once written.
-- 3. A project (and project_read_model, rebuilt with the column), and the
--    personal and workspace project defaults, may name
--    the connection their Orb size runs on; the composer remembers the last
--    one chosen. Null keeps the first connection that offers the size.

ALTER TABLE orb_connection RENAME TO orb_connection_0264;

CREATE TABLE orb_connection (
  scope TEXT NOT NULL CHECK (scope IN ('personal', 'workspace', 'deployment')),
  target_id TEXT NOT NULL CHECK (length(target_id) BETWEEN 1 AND 128),
  provider_id TEXT NOT NULL CHECK (
    length(provider_id) BETWEEN 1 AND 64
    AND provider_id NOT GLOB '*[^a-z0-9-]*'
  ),
  -- The provider's ID for a scope's first connection; generated for each
  -- added one.
  connection_id TEXT NOT NULL CHECK (
    length(connection_id) BETWEEN 1 AND 64
    AND connection_id NOT GLOB '*[^a-z0-9_-]*'
  ),
  -- The name the person gave it; null shows the provider's name.
  name TEXT CHECK (name IS NULL OR length(name) BETWEEN 1 AND 64),
  envelope_version INTEGER NOT NULL CHECK (envelope_version = 1),
  key_version INTEGER NOT NULL CHECK (key_version >= 1),
  value_nonce TEXT NOT NULL CHECK (length(value_nonce) = 16),
  ciphertext TEXT NOT NULL CHECK (length(ciphertext) BETWEEN 24 AND 65536),
  wrapped_key_nonce TEXT NOT NULL CHECK (length(wrapped_key_nonce) = 16),
  wrapped_key TEXT NOT NULL CHECK (length(wrapped_key) = 64),
  configured_at TEXT NOT NULL CHECK (length(configured_at) BETWEEN 20 AND 40),
  recipe TEXT CHECK (recipe IS NULL OR length(recipe) BETWEEN 1 AND 64),
  account TEXT CHECK (account IS NULL OR length(account) BETWEEN 1 AND 128),
  status TEXT NOT NULL CHECK (status IN ('preparing', 'ready', 'failed')),
  state_json TEXT NOT NULL CHECK (
    json_valid(state_json) AND length(state_json) BETWEEN 2 AND 16384
  ),
  progress_json TEXT CHECK (
    progress_json IS NULL
      OR (json_valid(progress_json) AND length(progress_json) <= 1024)
  ),
  error TEXT CHECK (error IS NULL OR length(error) BETWEEN 1 AND 500),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  updated_at TEXT NOT NULL,
  -- The sizes (runner profile IDs) the connection offers, a JSON array;
  -- null offers every size of the provider.
  sizes_json TEXT CHECK (
    sizes_json IS NULL
      OR (json_valid(sizes_json) AND json_type(sizes_json) = 'array'
        AND length(sizes_json) <= 2048)
  ),
  -- Size → when the server last refused an Orb of it for capacity.
  full_json TEXT CHECK (
    full_json IS NULL
      OR (json_valid(full_json) AND json_type(full_json) = 'object'
        AND length(full_json) <= 2048)
  ),
  created_at TEXT NOT NULL,
  PRIMARY KEY (scope, target_id, provider_id, connection_id),
  CHECK ((status = 'failed') = (error IS NOT NULL))
);

INSERT INTO orb_connection (
  scope, target_id, provider_id, connection_id, name, envelope_version,
  key_version, value_nonce, ciphertext, wrapped_key_nonce, wrapped_key,
  configured_at, recipe, account, status, state_json, progress_json, error,
  revision, updated_at, sizes_json, full_json, created_at
)
SELECT scope, target_id, provider_id, provider_id, NULL, envelope_version,
       key_version, value_nonce, ciphertext, wrapped_key_nonce, wrapped_key,
       configured_at, recipe, account, status, state_json, progress_json,
       error, revision, updated_at, NULL, NULL, configured_at
  FROM orb_connection_0264;

DROP TABLE orb_connection_0264;

ALTER TABLE execution_workspace ADD COLUMN account_connection_id TEXT CHECK (
  account_connection_id IS NULL
    OR (length(account_connection_id) BETWEEN 1 AND 64
      AND account_connection_id NOT GLOB '*[^a-z0-9_-]*')
);

CREATE TRIGGER execution_workspace_connection_immutable_before_update
BEFORE UPDATE OF account_connection_id ON execution_workspace
WHEN OLD.account_scope IS NOT NULL
  AND NEW.account_connection_id IS NOT OLD.account_connection_id
BEGIN
  SELECT RAISE(ABORT, 'execution workspace pin is immutable');
END;

ALTER TABLE projects ADD COLUMN orb_connection_id TEXT CHECK (
  orb_connection_id IS NULL OR length(orb_connection_id) BETWEEN 1 AND 64
);

ALTER TABLE personal_project_defaults ADD COLUMN orb_connection_id TEXT CHECK (
  orb_connection_id IS NULL OR length(orb_connection_id) BETWEEN 1 AND 64
);

ALTER TABLE workspace_project_defaults ADD COLUMN orb_connection_id TEXT CHECK (
  orb_connection_id IS NULL OR length(orb_connection_id) BETWEEN 1 AND 64
);

ALTER TABLE personal_account ADD COLUMN composer_orb_connection_id TEXT CHECK (
  composer_orb_connection_id IS NULL
    OR length(composer_orb_connection_id) BETWEEN 1 AND 64
);

-- Projects are read through project_read_model, which now carries the
-- project's connection.
DROP VIEW project_read_model;
CREATE VIEW project_read_model AS
SELECT projects.id, projects.owner_user_id, projects.workspace_id, projects.name,
  projects.description, projects.icon_key, projects.revision,
  project_repository.provider AS repository_provider,
  project_repository.binding_revision AS repository_binding_revision,
  project_repository.full_name AS repository_full_name,
  project_repository.web_url AS repository_web_url,
  project_repository.clone_url AS repository_clone_url,
  projects.ship_behavior, projects.ship_prompt,
  projects.commit_author_preference,
  projects.commit_author_name, projects.commit_author_email,
  projects.signing_preference, projects.runner_profile_id,
  projects.public_code_enabled, projects.created_at, projects.updated_at,
  (SELECT json_group_array(json_object(
      'provider', additional.provider, 'fullName', additional.full_name,
      'webUrl', additional.web_url, 'cloneUrl', additional.clone_url))
     FROM (SELECT * FROM project_additional_repository
            WHERE project_id = projects.id ORDER BY position) AS additional
  ) AS additional_repositories_json,
  projects.deleted_at,
  projects.dx_co_author,
  (SELECT json_group_array(alias.url)
     FROM (SELECT url FROM project_remote_alias
            WHERE project_id = projects.id ORDER BY position) AS alias
  ) AS remote_aliases_json,
  projects.orb_connection_id
FROM projects LEFT JOIN project_repository ON project_repository.project_id = projects.id
WHERE projects.deleted_at IS NULL;

-- Thread deletion removes a deleted Thread's kept messages by Thread
-- (conversations/deletion.ts). Without this index each deletion of a Thread,
-- a Project, or a workspace read all of channel_inbox: seven days of every
-- install's messages.
CREATE INDEX channel_inbox_thread_idx ON channel_inbox (thread_id);

-- The agent's replies to outside conversations (plugin API step 4,
-- `conversation.reply`): an outbox, as channel_inbox is for messages coming
-- in. Only apps/core/src/conversations/ writes it. The name avoids
-- "conversation" and "message": Flue owns a Thread's conversation.
--
-- A row is written when a turn of a bound Thread settles, before any check
-- that would skip notifying the owner (they may have it open in dx), and
-- when dx gives up on a message it accepted from the conversation. It is
-- keyed by what it reports: the agent's reply message, `turn:<id>` for a
-- turn that ended with none, or `message:<key>`, so messages that joined a
-- running turn share one row. It is 'pending' until the install's handler
-- answers accepted, 'delivered' then; the cron retries a pending row with
-- backoff and marks it 'failed' an hour after it was written, and deletes
-- finished rows after 7 days.
CREATE TABLE channel_reply (
  plugin_id TEXT NOT NULL CHECK (length(plugin_id) BETWEEN 1 AND 128),
  reply_id TEXT NOT NULL CHECK (length(reply_id) BETWEEN 1 AND 256),
  kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 32),
  conversation TEXT NOT NULL CHECK (length(conversation) BETWEEN 1 AND 256),
  thread_id TEXT NOT NULL CHECK (length(thread_id) BETWEEN 1 AND 64),
  -- Whom the install runs for, to find it at delivery: the Thread's owner.
  owner_user_id TEXT NOT NULL CHECK (length(owner_user_id) BETWEEN 1 AND 128),
  outcome TEXT NOT NULL CHECK (outcome IN ('completed', 'failed', 'aborted')),
  -- Markdown, until delivered.
  text TEXT CHECK (text IS NULL OR length(text) <= 100000),
  excerpt TEXT CHECK (excerpt IS NULL OR length(excerpt) <= 300),
  link TEXT NOT NULL CHECK (length(link) BETWEEN 1 AND 2048),
  state TEXT NOT NULL CHECK (state IN ('pending', 'delivered', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (plugin_id, reply_id)
) WITHOUT ROWID;

CREATE INDEX channel_reply_due_idx ON channel_reply (state, next_attempt_at);

CREATE INDEX channel_reply_age_idx ON channel_reply (state, created_at);

-- Thread deletion removes a deleted Thread's replies by Thread.
CREATE INDEX channel_reply_thread_idx ON channel_reply (thread_id);

-- Indexes for what deleting a Project, a workspace, or a Thread selects.
-- Without them each of these statements read every row of its table:
--
-- * A Project's or workspace's Threads (projects/deletion.ts,
--   settings/workspace/deletion.ts, thread-deletion/thread-selection.ts):
--   `WHERE project_id = ?` had no index starting with project_id, so the
--   selection and each DELETE ... WHERE thread_id IN (it) scanned threads.
CREATE INDEX threads_project_idx ON threads (project_id, lifecycle_state);

-- * A deleted workspace's shared Threads: `WHERE shared_workspace_id = ?`.
--   The existing indexes on that column are partial (shared, or Spaces), so
--   neither serves a plain match.
CREATE INDEX threads_shared_workspace_any_idx ON threads (shared_workspace_id)
  WHERE shared_workspace_id IS NOT NULL;

-- * A deleted Thread's notifications (thread-deletion/tombstone.ts).
CREATE INDEX notification_thread_idx ON notification (thread_id);

-- A Custom URL model's limits, abilities, and USD price per 1M tokens, as
-- the person entered them (ConnectionModelSpec); NULL uses the catalog's
-- entry, or assumed limits for a model no catalog lists.
ALTER TABLE model_connection_model
  ADD COLUMN spec_json TEXT CHECK (spec_json IS NULL OR (json_valid(spec_json) AND length(spec_json) <= 2048));

-- conversation.reply (plugin API step 4): why a failed reply failed, and a
-- settled turn whose reply is still to be read.
--
-- `reason` is a closed code for a `failed` reply, sent with it so a plugin
-- may word it itself; the reply's text is that reason's fixed sentence,
-- never the run's error. `submission_id` marks a row written for a settled
-- turn whose history could not be read: the delivery reads it again and
-- replaces the row with the turn's reply, or drops it when no message from
-- the conversation woke or joined the turn. Reply ids now start with the
-- Thread (`<thread id>:<id>`); rows already written keep theirs.
ALTER TABLE channel_reply ADD COLUMN reason TEXT
  CHECK (reason IS NULL OR reason IN ('turn_failed', 'thread_not_opened',
                                      'message_not_posted', 'message_expired'));

ALTER TABLE channel_reply ADD COLUMN submission_id TEXT
  CHECK (submission_id IS NULL OR length(submission_id) BETWEEN 1 AND 256);

-- A link through a sign-in page is confirmed in dx, in the browser that
-- pressed Connect (wiki/plugin-api-design.md, "`people` and `accounts`").
-- Otherwise whoever forwards their sign-in URL links whoever opens it:
-- Cara presses Connect, Arjun signs in to Slack with her URL, and Arjun's
-- messages to dx land in Cara's Threads.
--
-- browser_hash: SHA-256 of the one-time value Connect set in an HttpOnly
--   cookie in that browser. Rows from before this migration have none, so
--   they never confirm; the person presses Connect again.
-- answer: how the plugin said to link. 'code' links when the plugin
--   completes (the bot names the dx account to the sender); 'redirect'
--   only once the person confirms.
-- label, proven_at: the identity the plugin proved, kept in external_id,
--   with its label, until the person confirms.
-- confirm_hash: SHA-256 of the confirm URL's token, which only the browser
--   that finished the outside sign-in receives.
-- presented, presented_at: the first time dx was shown the confirm URL:
--   'shown' when every check passed, 'refused' otherwise. A request is
--   shown once; a refused one never links.
-- Columns only: no row changes, no rebuild.
ALTER TABLE account_link_request ADD COLUMN browser_hash TEXT
  CHECK (browser_hash IS NULL OR length(browser_hash) = 64);
ALTER TABLE account_link_request ADD COLUMN answer TEXT
  CHECK (answer IS NULL OR answer IN ('redirect', 'code'));
ALTER TABLE account_link_request ADD COLUMN label TEXT
  CHECK (label IS NULL OR length(label) BETWEEN 1 AND 128);
ALTER TABLE account_link_request ADD COLUMN proven_at TEXT;
ALTER TABLE account_link_request ADD COLUMN confirm_hash TEXT
  CHECK (confirm_hash IS NULL OR length(confirm_hash) = 64);
ALTER TABLE account_link_request ADD COLUMN presented TEXT
  CHECK (presented IS NULL OR presented IN ('shown', 'refused'));
ALTER TABLE account_link_request ADD COLUMN presented_at TEXT;

-- confirmed_at on a link: when the person confirmed it on dx's screen.
-- Only such a link names a message's sender (conversations.receive);
-- delivery to the account needs none. Links from before this migration,
-- from a code, or from an older Worker during the deploy have none.
ALTER TABLE linked_account ADD COLUMN confirmed_at TEXT;

-- The confirm screen finds its request by the token's hash.
CREATE UNIQUE INDEX account_link_request_confirm_idx
  ON account_link_request (confirm_hash)
  WHERE confirm_hash IS NOT NULL;

-- Event subscriptions and issue links hold their source-control provider as
-- data (wiki/architecture-direction.md, "Provider tools"). Every row so far
-- is GitHub's, which the default records; the provider tools name each new
-- row's provider. Example: a GitLab subscription on acme/app and a GitHub one
-- on acme/app are told apart by `provider`, so a GitLab webhook never reaches
-- the GitHub one.
--
-- Additive only, so the Worker still running the previous release keeps
-- working while this applies: its writes take the default, and its upsert on
-- a link still finds the primary key it names. A link is unique per
-- provider through the new index, which the provider tools' upsert names;
-- the primary key still says (thread, repository, number) until a later
-- rebuild drops it, once no release writes against it.
ALTER TABLE github_subscription
  ADD COLUMN provider TEXT NOT NULL DEFAULT 'github'
  CHECK (length(provider) BETWEEN 1 AND 64);

ALTER TABLE thread_github_link
  ADD COLUMN provider TEXT NOT NULL DEFAULT 'github'
  CHECK (length(provider) BETWEEN 1 AND 64);

CREATE UNIQUE INDEX thread_github_link_provider_key
  ON thread_github_link (thread_id, provider, repository_key, number);
