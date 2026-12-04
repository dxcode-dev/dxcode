-- Events between plugins (plugin API step 5, wiki/plugin-events-design.md):
-- an outbox, as channel_inbox is for conversations. Only
-- apps/core/src/plugins/events/ writes these tables.
--
-- One row per emitted event. The key is unique per emitter install and
-- event name, and kept 7 days so the same key repeats; the data is cleared
-- once every delivery has finished. `scope` and `target_id` are the
-- emitter's principal: a workspace, or one person. `chain` lists the
-- plugins whose emits led here, so a plugin cannot emit twice in it.
CREATE TABLE plugin_event (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 64),
  emitter_plugin_id TEXT NOT NULL CHECK (length(emitter_plugin_id) BETWEEN 1 AND 256),
  emitter TEXT NOT NULL CHECK (length(emitter) BETWEEN 1 AND 64),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  key TEXT NOT NULL CHECK (length(key) BETWEEN 1 AND 200),
  scope TEXT NOT NULL CHECK (scope IN ('workspace', 'personal')),
  target_id TEXT NOT NULL CHECK (length(target_id) BETWEEN 1 AND 128),
  -- JSON, until every delivery finished.
  data_json TEXT CHECK (data_json IS NULL OR length(data_json) <= 16384),
  chain_json TEXT NOT NULL CHECK (length(chain_json) <= 1024),
  emitted_at INTEGER NOT NULL,
  UNIQUE (emitter_plugin_id, name, key)
);

CREATE INDEX plugin_event_age_idx ON plugin_event (emitted_at);

-- One row per subscriber of an event. `next_attempt_at` is when a pending
-- delivery is due, and for a running one when its lease ends, so a sweep
-- after a crash claims it again. The partial index holds only those two
-- states, so a sweep with nothing due reads no row.
CREATE TABLE plugin_event_delivery (
  event_id TEXT NOT NULL CHECK (length(event_id) BETWEEN 1 AND 64),
  plugin_id TEXT NOT NULL CHECK (length(plugin_id) BETWEEN 1 AND 256),
  state TEXT NOT NULL CHECK (state IN ('pending', 'running', 'delivered', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  -- When the first try started, to measure the wait after the emit.
  first_attempt_at INTEGER,
  last_error TEXT CHECK (last_error IS NULL OR length(last_error) <= 500),
  finished_at INTEGER,
  PRIMARY KEY (event_id, plugin_id)
) WITHOUT ROWID;

CREATE INDEX plugin_event_delivery_due_idx
  ON plugin_event_delivery (next_attempt_at)
  WHERE state IN ('pending', 'running');

CREATE INDEX plugin_event_delivery_plugin_idx
  ON plugin_event_delivery (plugin_id);
