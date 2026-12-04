-- An install's Durable Object now keeps its timers (wiki/plugin-objects-
-- design.md, "Timers without an object"), which survive turning the install
-- off and on. So closing an object's listeners (`purged_at`) and emptying
-- its storage (`destroyed_at`, only when the install is removed) are two
-- states. An object purged before this was emptied then; only the rows of
-- removed installs, and rows kept per Thread, are marked destroyed, so a
-- purged object of an install that is only off stays in the sweep.
ALTER TABLE plugin_durable_object ADD COLUMN destroyed_at TEXT;

-- Set by the object when a timer came due while its install was off or
-- waiting; the minute sweep wakes it once the install runs again, and
-- clears it.
ALTER TABLE plugin_durable_object ADD COLUMN parked_at TEXT;

UPDATE plugin_durable_object SET destroyed_at = purged_at
 WHERE purged_at IS NOT NULL
   AND (thread_id IS NOT NULL
     OR NOT EXISTS (
          SELECT 1 FROM trusted_plugin AS plugin
           WHERE plugin.id = plugin_durable_object.install_id
             AND plugin.removed_at IS NULL));

CREATE INDEX plugin_durable_object_live_idx
  ON plugin_durable_object (install_id) WHERE destroyed_at IS NULL;

CREATE INDEX plugin_durable_object_parked_idx
  ON plugin_durable_object (install_id) WHERE parked_at IS NOT NULL;
