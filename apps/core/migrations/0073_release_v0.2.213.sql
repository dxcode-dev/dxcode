-- A person's address of kind 'account': their identity on an outside
-- service, such as a Slack user, which they linked in Settings through the
-- plugin that declares the kind. The plugin vouches for the identity; dx
-- vouches that the person asked (account_link_request). A row on a kind of
-- address 'phone' keeps its meaning: a number its owner confirmed with a
-- test call. Every existing row is a phone number.
ALTER TABLE person_address ADD COLUMN address TEXT NOT NULL DEFAULT 'phone'
  CHECK (address IN ('phone', 'account'));
-- What Settings shows for a linked account: "@arjun in Acme".
ALTER TABLE person_address ADD COLUMN label TEXT
  CHECK (label IS NULL OR length(label) BETWEEN 1 AND 128);
-- The install that completed the link, which hears when it is removed.
ALTER TABLE person_address ADD COLUMN linked_by_plugin_id TEXT;

-- One outside identity is one person's per install that vouched for it
-- and per kind: a message that install receives from it is theirs. Another
-- install's word does not take it from them. A removed link (value NULL)
-- frees it.
CREATE UNIQUE INDEX person_address_account_idx
  ON person_address (linked_by_plugin_id, kind, value)
  WHERE address = 'account' AND value IS NOT NULL;

-- A link a person started with Connect in their signed-in session. Its id
-- is the linkId the plugin gets in `account.link` and hands back to
-- `ctx.accounts.complete`; only the install named here may complete it, and
-- only before it expires. A completed request keeps the identity it linked,
-- so completing it again does nothing new.
CREATE TABLE account_link_request (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  user_id TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 32),
  plugin_id TEXT NOT NULL CHECK (length(plugin_id) BETWEEN 1 AND 128),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  completed_at TEXT,
  external_id TEXT
);

-- Starting a link clears the person's old requests and counts their open
-- ones.
CREATE INDEX account_link_request_user_idx
  ON account_link_request (user_id, created_at);
