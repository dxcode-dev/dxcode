-- Plugin files (wiki/plugin-files-design.md): each install's own folder of
-- files in R2, at plugin-files/<installId>/install/<fileId>. A row is
-- written before its object and deleted only after it, so the rows find
-- every object; only apps/core/src/plugins/files/store.ts writes these
-- tables.
CREATE TABLE plugin_file (
  id TEXT NOT NULL PRIMARY KEY CHECK (id GLOB 'pf_[0-9a-f]*' AND length(id) = 35),
  plugin_id TEXT NOT NULL CHECK (length(plugin_id) BETWEEN 1 AND 256),
  -- '' for a file of the install; a person's id for a person's area, which
  -- the second pull request adds without a migration.
  person_id TEXT NOT NULL DEFAULT '' CHECK (length(person_id) <= 128),
  key TEXT NOT NULL COLLATE BINARY CHECK (length(key) BETWEEN 1 AND 200),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 255),
  media_type TEXT NOT NULL CHECK (length(media_type) BETWEEN 3 AND 127),
  bytes INTEGER NOT NULL CHECK (bytes >= 0),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  -- 'writing' from the reservation until the object is in R2.
  state TEXT NOT NULL CHECK (state IN ('writing', 'ready')),
  created_at TEXT NOT NULL,
  -- The person whose upload it was, for the audit; it grants nothing.
  uploaded_by TEXT,
  UNIQUE (plugin_id, person_id, key)
);

-- files.list's pages, a prefix's range, and a key's lookup read the index
-- UNIQUE (plugin_id, person_id, key) creates.
-- The hourly pass's stale writes.
CREATE INDEX plugin_file_writing_idx ON plugin_file (state, created_at)
  WHERE state = 'writing';

-- One counter row per install, so a put never sums every row.
CREATE TABLE plugin_file_usage (
  plugin_id TEXT NOT NULL PRIMARY KEY CHECK (length(plugin_id) BETWEEN 1 AND 256),
  bytes INTEGER NOT NULL DEFAULT 0 CHECK (bytes >= 0),
  files INTEGER NOT NULL DEFAULT 0 CHECK (files >= 0)
);
