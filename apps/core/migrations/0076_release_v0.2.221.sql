-- Merge only after a release that ships 0256 is live in production.
--
-- Between 0256 and the Worker that reads linked_account going live, the
-- Worker before it could still complete a link, which it wrote into
-- person_address as address 'account'. Such a link moves now, unless
-- linked_account already holds that person's link through that install
-- (they connected again on the new Worker) or that install's identity is
-- already another person's: the newer row wins.
-- Example: Arjun links Slack through the old Worker during the deploy; his
-- row moves here and he does not have to link again.
INSERT OR IGNORE INTO linked_account
  (user_id, plugin_id, kind, external_id, label, linked_at)
SELECT user_id, linked_by_plugin_id, kind, value, label,
       COALESCE(confirmed_at, updated_at)
  FROM person_address
 WHERE address = 'account' AND value IS NOT NULL
   AND linked_by_plugin_id IS NOT NULL;

DELETE FROM person_address WHERE address = 'account';

-- No code reads the index any more. The columns address, label, and
-- linked_by_plugin_id stay, unused, so no phone row is rewritten.
DROP INDEX person_address_account_idx;

-- The once-a-minute stale-turn sweep (threads/activity.ts,
-- reconcileStaleThreadActivity) reads only turns still marked working. The
-- table keeps one row per turn and is never pruned, so without this index
-- every sweep read the whole table: about 26,000 rows and 34 ms a minute on
-- the larger production installation in the week to 2026-12-02, for 35
-- working rows.
CREATE INDEX thread_activity_submission_working_idx
  ON thread_activity_submission (observed_at, thread_id)
  WHERE state = 'working';
