-- The apps a person pins to their dock (the new shell), in the order they
-- chose. Pins follow the person to every device. The dock shows a pin only
-- while its app is in the person's Apps list, so a removed app's pin needs
-- no cleanup. Only apps/core/src/dock/pins.ts writes this table.
-- `kind` is 'app' for now; pages and documents may follow.
CREATE TABLE dock_pin (
  user_id TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('app')),
  item_id TEXT NOT NULL CHECK (length(item_id) BETWEEN 1 AND 256),
  position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 11),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, kind, item_id)
) WITHOUT ROWID;
