-- Conversations (plugin API step 4, wiki/plugin-api-design.md): an outside
-- conversation, such as a Slack thread, mirrors one dx Thread. Only
-- apps/core/src/conversations/ writes these tables. Their names avoid
-- "conversation" and "message": Flue owns a Thread's conversation and
-- messages, and no application table may look like it keeps them (the
-- lifecycle fixture's product-state check).
--
-- One Thread per conversation of an install's kind. The Thread id is
-- derived from (plugin_id, kind, conversation), so two first messages at
-- once bind the same Thread: the insert that loses changes nothing, and its
-- message goes into the winner's Thread as its own sender. The Thread is
-- opened after the binding is written, so the binding keeps who owns it
-- and which message opens it, and a later message waits for that one.
CREATE TABLE channel_thread (
  plugin_id TEXT NOT NULL CHECK (length(plugin_id) BETWEEN 1 AND 128),
  kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 32),
  conversation TEXT NOT NULL CHECK (length(conversation) BETWEEN 1 AND 256),
  thread_id TEXT NOT NULL UNIQUE CHECK (length(thread_id) BETWEEN 1 AND 64),
  place TEXT NOT NULL CHECK (place IN ('direct', 'channel')),
  -- The person whose message opened it, who owns the Thread.
  owner_user_id TEXT NOT NULL CHECK (length(owner_user_id) BETWEEN 1 AND 128),
  -- The key of that message (channel_inbox.key).
  first_key TEXT NOT NULL CHECK (length(first_key) BETWEEN 1 AND 200),
  -- The Project the Thread opens in; NULL for a Thread with no Project.
  project_id TEXT CHECK (project_id IS NULL OR length(project_id) BETWEEN 1 AND 128),
  created_at TEXT NOT NULL,
  PRIMARY KEY (plugin_id, kind, conversation)
) WITHOUT ROWID;

-- Each message dx accepted, by the outside message's key: an outbox. It is
-- written 'accepted' before the plugin hears the answer; the open or post
-- runs after, then the row is 'delivered' and its text cleared. A message
-- dx ignored or declined is never written, so its key stays free. The cron
-- delivers 'accepted' rows when their next attempt is due, marks those it
-- could not deliver within an hour 'failed', and deletes finished rows
-- after 7 days.
CREATE TABLE channel_inbox (
  plugin_id TEXT NOT NULL CHECK (length(plugin_id) BETWEEN 1 AND 128),
  key TEXT NOT NULL CHECK (length(key) BETWEEN 1 AND 200),
  thread_id TEXT NOT NULL CHECK (length(thread_id) BETWEEN 1 AND 64),
  sender_user_id TEXT NOT NULL CHECK (length(sender_user_id) BETWEEN 1 AND 128),
  -- Markdown, until delivered.
  text TEXT CHECK (text IS NULL OR length(text) <= 30000),
  state TEXT NOT NULL CHECK (state IN ('accepted', 'delivered', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  received_at TEXT NOT NULL,
  -- When the cron tries an accepted message next: a minute after it
  -- arrived, then later after each attempt that could not deliver it, so
  -- messages that keep failing never hold back the rest.
  next_attempt_at TEXT NOT NULL,
  PRIMARY KEY (plugin_id, key)
) WITHOUT ROWID;

CREATE INDEX channel_inbox_state_idx
  ON channel_inbox (state, next_attempt_at);

CREATE INDEX channel_inbox_age_idx
  ON channel_inbox (state, received_at);
