-- A plugin's web/ files (wiki/plugin-screens-design.md, "How the code
-- reaches the browser"): each file's bytes are in R2 at
-- plugin-web/<installId>/<sha256>, and this table lists them per version,
-- since manifest_json is capped at 32 KiB. Immutable like the version it
-- belongs to: removing an install deletes its R2 objects, never these rows.
CREATE TABLE trusted_plugin_web_file (
  plugin_id TEXT NOT NULL,
  version TEXT NOT NULL,
  path TEXT NOT NULL
    CHECK (length(path) BETWEEN 5 AND 512)
    CHECK (substr(path, 1, 4) = 'web/'),
  integrity TEXT NOT NULL
    CHECK (length(integrity) = 64)
    CHECK (integrity NOT GLOB '*[^a-f0-9]*'),
  bytes INTEGER NOT NULL CHECK (bytes >= 0),
  media_type TEXT NOT NULL CHECK (length(media_type) BETWEEN 1 AND 128),
  PRIMARY KEY (plugin_id, version, path),
  FOREIGN KEY (plugin_id, version)
    REFERENCES trusted_plugin_version(plugin_id, version) ON DELETE CASCADE
);

CREATE TRIGGER trusted_plugin_web_file_no_update
BEFORE UPDATE ON trusted_plugin_web_file
BEGIN
  SELECT RAISE(ABORT, 'trusted plugin web files are immutable');
END;

CREATE TRIGGER trusted_plugin_web_file_no_delete
BEFORE DELETE ON trusted_plugin_web_file
BEGIN
  SELECT RAISE(ABORT, 'trusted plugin web files are immutable');
END;

-- When the install's person accepted running its screens as them ("Run
-- its screens as me"); only a personal install reads it. Set by later work.
ALTER TABLE trusted_plugin ADD COLUMN screens_accepted_at TEXT;

-- When the R2 objects of a removed install were deleted. A removal, or a
-- workspace deletion, deletes them at once; the minute sweep retries what
-- did not finish.
ALTER TABLE trusted_plugin ADD COLUMN web_purged_at TEXT;

-- Installs removed before this migration never had web/ files.
UPDATE trusted_plugin SET web_purged_at = removed_at
 WHERE removed_at IS NOT NULL;

CREATE INDEX trusted_plugin_web_purge_idx
  ON trusted_plugin (removed_at)
  WHERE removed_at IS NOT NULL AND web_purged_at IS NULL;

-- A plugin's own objects (wiki/plugin-objects-design.md, step 6 PR 2): one
-- row per install, object, and instance, written once when its first call
-- creates it, so the sweeps that update, close, and destroy instances can
-- find them (Durable Objects cannot be listed). `activation` on the install
-- goes up with every version change, rollbacks included, so a host remounts
-- only forward and a late call never rolls code back.
ALTER TABLE trusted_plugin ADD COLUMN activation INTEGER NOT NULL DEFAULT 0;

CREATE TABLE plugin_object (
  plugin_id TEXT NOT NULL CHECK (length(plugin_id) BETWEEN 1 AND 256),
  object TEXT NOT NULL CHECK (length(object) BETWEEN 1 AND 64),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 128),
  -- Set for a `thread` object: the Thread its name is, so the Thread's
  -- deletion destroys it.
  thread_id TEXT CHECK (thread_id IS NULL OR length(thread_id) BETWEEN 1 AND 128),
  created_at TEXT NOT NULL,
  -- The install's activation the host last moved to.
  activation INTEGER NOT NULL DEFAULT 0,
  -- Set when the install was turned off and the facet stopped; cleared when
  -- it runs again.
  closed_at TEXT,
  PRIMARY KEY (plugin_id, object, name)
);

CREATE INDEX plugin_object_thread_idx
  ON plugin_object (thread_id) WHERE thread_id IS NOT NULL;
