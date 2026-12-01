-- Asks (wiki/notifications.md, "Asks"): something dx waits on a person to
-- answer about a Thread, such as acknowledging an alert. A sender opens one
-- under its own key (a plugin install today; a Thread's agent or dx itself
-- later), the people in ask_person answer it from any channel, and the
-- first answer wins: one conditional update moves state from 'open'.
-- choices_json is an ordered array of { id, label }: channel-neutral, so a
-- phone call says "press 1" and push shows a button for the same choice.
-- deadline is the sender's own: when it passes unanswered dx tells the
-- sender once (deadline_fired_at), and the sender decides what follows.
-- expires_at is the hard end, 24 hours after opening: past it the ask is
-- 'expired' and every answer link for it stops working.
CREATE TABLE ask (
  id TEXT PRIMARY KEY CHECK (id GLOB 'ask_*' AND length(id) = 36),
  sender_type TEXT NOT NULL CHECK (sender_type IN ('plugin', 'thread', 'dx')),
  sender_id TEXT NOT NULL CHECK (length(sender_id) BETWEEN 1 AND 128),
  sender_key TEXT NOT NULL CHECK (length(sender_key) BETWEEN 1 AND 128),
  sender_name TEXT NOT NULL CHECK (length(sender_name) BETWEEN 1 AND 128),
  -- The headline of the latest notification that carried it.
  subject TEXT CHECK (subject IS NULL OR length(subject) <= 256),
  thread_id TEXT NOT NULL CHECK (length(thread_id) BETWEEN 1 AND 128),
  choices_json TEXT NOT NULL
    CHECK (json_valid(choices_json) AND json_type(choices_json) = 'array'),
  state TEXT NOT NULL
    CHECK (state IN ('open', 'answered', 'closed', 'expired')),
  deadline TEXT,
  deadline_fired_at TEXT,
  expires_at TEXT NOT NULL,
  answer_user_id TEXT,
  answer_choice TEXT
    CHECK (answer_choice IS NULL OR length(answer_choice) BETWEEN 1 AND 32),
  answer_channel TEXT CHECK (
    answer_channel IS NULL
      OR answer_channel IN ('phone', 'push', 'email', 'web', 'sender')
  ),
  answered_at TEXT,
  closed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (sender_type, sender_id, sender_key)
);

-- The every-minute sweep reads only open asks that are due.
CREATE INDEX ask_deadline_due_idx ON ask (deadline)
  WHERE state = 'open' AND deadline IS NOT NULL AND deadline_fired_at IS NULL;
CREATE INDEX ask_open_expiry_idx ON ask (expires_at) WHERE state = 'open';
CREATE INDEX ask_thread_idx ON ask (thread_id, created_at);

-- Who may answer an ask. The publisher adds every recipient of a
-- notification that carries it; a later sender may name people directly.
CREATE TABLE ask_person (
  ask_id TEXT NOT NULL REFERENCES ask (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  added_at TEXT NOT NULL,
  PRIMARY KEY (ask_id, user_id)
) WITHOUT ROWID;

CREATE INDEX ask_person_user_idx ON ask_person (user_id, ask_id);

-- The ask a notification carries, so a delivery's outcome and a channel's
-- answer find the ask and its sender.
ALTER TABLE notification ADD COLUMN ask_id TEXT
  REFERENCES ask (id) ON DELETE SET NULL;

CREATE INDEX notification_ask_idx ON notification (ask_id)
  WHERE ask_id IS NOT NULL;

-- A delivery's outcome gets one vocabulary for every channel. "Answer" now
-- means only an ask's answer, so a pickup is 'picked_up' (it was
-- 'answered'), and a machine picking up is 'voicemail', which used to count
-- as answered. SQLite cannot change a CHECK in place, so the table is
-- rebuilt: copied with every row and column, the old outcome renamed in
-- the copy, dropped, renamed, and its index recreated. Nothing references
-- notification_delivery.
PRAGMA defer_foreign_keys = on;

CREATE TABLE notification_delivery_0254 (
  notification_id TEXT NOT NULL REFERENCES notification (id) ON DELETE CASCADE,
  channel TEXT NOT NULL CHECK (length(channel) BETWEEN 1 AND 64),
  status TEXT NOT NULL CHECK (status IN ('sent', 'failed')),
  error TEXT CHECK (error IS NULL OR length(error) <= 64),
  attempted_at TEXT NOT NULL,
  outcome TEXT CHECK (
    outcome IS NULL
      OR outcome IN ('picked_up', 'voicemail', 'not_answered', 'failed')
  ),
  outcome_at TEXT,
  provider_plugin_id TEXT,
  PRIMARY KEY (notification_id, channel)
);

INSERT INTO notification_delivery_0254
  (notification_id, channel, status, error, attempted_at, outcome,
   outcome_at, provider_plugin_id)
SELECT notification_id, channel, status, error, attempted_at,
       CASE outcome WHEN 'answered' THEN 'picked_up' ELSE outcome END ,
       outcome_at, provider_plugin_id
  FROM notification_delivery;

DROP TABLE notification_delivery;

ALTER TABLE notification_delivery_0254 RENAME TO notification_delivery;

CREATE INDEX notification_delivery_channel_recent_idx
  ON notification_delivery (channel, attempted_at);
