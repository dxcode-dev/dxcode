-- How a trigger delivers: 'queued' (dx's envelope, a 202, retries; every
-- trigger a person creates) or 'direct' (the request reaches the plugin's
-- code as it arrived and the code's reply answers the caller). dx creates a
-- direct trigger with the install of a plugin that declares one, and derives
-- its capability instead of storing it.
ALTER TABLE plugin_trigger ADD COLUMN delivery TEXT NOT NULL DEFAULT 'queued'
  CHECK (delivery IN ('queued', 'direct'));

-- Who a trigger belongs to: a person ('personal', every trigger until now) or
-- a workspace, whose admins manage it. owner_user_id stays the person the
-- trigger runs as: whoever made it, or for a direct trigger the installer.
ALTER TABLE plugin_trigger ADD COLUMN scope TEXT NOT NULL DEFAULT 'personal'
  CHECK (scope IN ('personal', 'workspace'));
-- The cascade meets plugin_trigger_audit's RESTRICT on trigger_id: a hard
-- delete of an organization that has triggers would fail. dx never hard
-- deletes one; workspace deletion revokes its triggers and keeps the rows.
ALTER TABLE plugin_trigger ADD COLUMN workspace_id TEXT
  REFERENCES organization (id) ON DELETE CASCADE;

-- One live trigger per capability for each person, as before, and for each
-- workspace. A workspace's trigger leaves its runner's personal list.
DROP INDEX plugin_trigger_active_capability_uidx;
CREATE UNIQUE INDEX plugin_trigger_active_capability_uidx
  ON plugin_trigger (
    scope, CASE scope WHEN 'workspace' THEN workspace_id ELSE owner_user_id END ,
    plugin_id, plugin_version, capability_name
  )
  WHERE status != 'revoked';

CREATE INDEX plugin_trigger_workspace_idx
  ON plugin_trigger (workspace_id, created_at DESC, id DESC)
  WHERE workspace_id IS NOT NULL;

-- Where dx reaches a person outside dx, by kind of address: 'phone' first, an
-- E.164 number a phone channel calls. A person sets their own. The number is
-- personal data: dx never logs it and shows it only to its owner.
-- tested_at is when a test call to this number was accepted; confirmed_at is
-- when the person said that call reached them. Only a confirmed address
-- receives notifications, so a mistyped number never rings a stranger past
-- the test calls its owner asked for. Changing the value clears both.
-- A test call costs whoever installed the plugin, so test calls are limited
-- per person, whatever number they name: one a minute (test_requested_at)
-- and five a day (tests_on_day on test_day, a UTC date). Removing the value
-- keeps the row, value NULL, so removing and adding again resets neither.
CREATE TABLE person_address (
  user_id TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 32),
  value TEXT CHECK (value IS NULL OR length(value) BETWEEN 1 AND 256),
  test_requested_at TEXT,
  test_day TEXT,
  tests_on_day INTEGER NOT NULL DEFAULT 0,
  tested_at TEXT,
  confirmed_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, kind)
);

-- A delivery through a plugin's channel: 'sent' means the plugin accepted
-- it. The plugin reports what happened later (a call answered or not), and
-- only the install recorded here may report it.
ALTER TABLE notification_delivery ADD COLUMN outcome TEXT
  CHECK (outcome IS NULL OR outcome IN ('answered', 'not_answered', 'failed'));
ALTER TABLE notification_delivery ADD COLUMN outcome_at TEXT;
ALTER TABLE notification_delivery ADD COLUMN provider_plugin_id TEXT;

-- The hourly cap on a person's urgent deliveries counts their recent rows on
-- one channel.
CREATE INDEX notification_delivery_channel_recent_idx
  ON notification_delivery (channel, attempted_at);

-- A workspace's own notification limits, which its admins set. A plugin a
-- workspace installs calls and alerts on the workspace's provider account,
-- so the workspace decides how much it may spend. NULL means the
-- deployment's default (DX_NOTIFICATION_LIMITS, else dx's own).
CREATE TABLE notification_limits (
  workspace_id TEXT PRIMARY KEY REFERENCES organization (id) ON DELETE CASCADE,
  -- Urgent deliveries on a plugin's channel, per person, per hour.
  urgent_per_hour INTEGER
    CHECK (urgent_per_hour IS NULL OR urgent_per_hour BETWEEN 1 AND 100),
  -- Alerts one plugin sends one person, per hour.
  plugin_alerts_per_hour INTEGER
    CHECK (plugin_alerts_per_hour IS NULL OR plugin_alerts_per_hour BETWEEN 1 AND 1000),
  -- Test calls one person asks for, per UTC day.
  phone_tests_per_day INTEGER
    CHECK (phone_tests_per_day IS NULL OR phone_tests_per_day BETWEEN 1 AND 50),
  -- Seconds between one person's test calls.
  phone_test_interval_seconds INTEGER
    CHECK (phone_test_interval_seconds IS NULL
      OR phone_test_interval_seconds BETWEEN 10 AND 3600),
  updated_at TEXT NOT NULL,
  updated_by_user_id TEXT
);
