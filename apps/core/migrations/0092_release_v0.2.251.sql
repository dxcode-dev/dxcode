-- Freeing a plugin install's web/ files in R2 (wiki/plugin-screens-design.md,
-- "Freeing storage"): an update deletes the objects only the version it
-- replaced named, and an hourly sweep deletes objects no file row of the
-- active version names.
--
-- The lease: whoever writes or deletes an install's objects (an update, or
-- the sweep) holds it, so neither deletes what the other is about to name.
-- A version switch commits only while its update still holds the lease, and
-- an expired lease (a Worker that died) can be taken.
ALTER TABLE trusted_plugin ADD COLUMN web_lease_token TEXT;
ALTER TABLE trusted_plugin ADD COLUMN web_lease_until TEXT;

-- When the sweep last finished an install, so each run takes the installs
-- it saw longest ago.
ALTER TABLE trusted_plugin ADD COLUMN web_swept_at TEXT;

-- When the sweep first failed to delete an install's objects, cleared when
-- a later run succeeds: the failure is logged once, not every hour.
ALTER TABLE trusted_plugin ADD COLUMN web_sweep_failed_at TEXT;
