-- A person's identity on an outside service, such as a Slack user, linked
-- in Settings through the install that vouched for it. One link per person,
-- install, and kind: someone in two workspaces that each run Slack holds
-- two links, one through each install, and each install delivers only to
-- its own. dx vouches that the person asked (account_link_request); the
-- install vouches for the identity. plugin_id is trusted_plugin.id, whose
-- rows are never deleted: an uninstalled install's link stays, inactive,
-- until its person removes it.
CREATE TABLE linked_account (
  user_id TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  plugin_id TEXT NOT NULL CHECK (length(plugin_id) BETWEEN 1 AND 128),
  kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 32),
  external_id TEXT NOT NULL CHECK (length(external_id) BETWEEN 1 AND 256),
  -- What Settings shows: "@arjun in Acme".
  label TEXT CHECK (label IS NULL OR length(label) BETWEEN 1 AND 128),
  linked_at TEXT NOT NULL,
  PRIMARY KEY (user_id, plugin_id, kind)
);

-- One outside identity is one person's within the install that vouched for
-- it: a message that install receives from it is theirs, and another
-- install's word does not take it from them.
CREATE UNIQUE INDEX linked_account_identity_idx
  ON linked_account (plugin_id, kind, external_id);

-- The links 0255 kept as a person's address of kind 'account' move here.
-- The old key (user_id, kind) and the old unique index over exactly these
-- rows imply both new ones, so the copy cannot conflict.
INSERT INTO linked_account
  (user_id, plugin_id, kind, external_id, label, linked_at)
SELECT user_id, linked_by_plugin_id, kind, value, label,
       COALESCE(confirmed_at, updated_at)
  FROM person_address
 WHERE address = 'account' AND value IS NOT NULL
   AND linked_by_plugin_id IS NOT NULL;

-- person_address holds phone numbers again. The rows removed are the links
-- just copied and removed links (value NULL), which hold no identity. The
-- columns address, label, and linked_by_plugin_id and the index
-- person_address_account_idx stay until a later migration, so a Worker
-- still running the code before this one keeps working on this schema.
DELETE FROM person_address WHERE address = 'account';
