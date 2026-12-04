-- Secrets a plugin install holds itself: written by its code
-- (`ctx.secrets.set`, `from: "install"`) or entered by an admin on its card
-- (`from: "admin"`). Kept apart from environment_variable so they never
-- reach a Thread's commands; only Core's plugin host reads this table.
-- Removing an install marks it removed, so its removal batch deletes these
-- rows itself (plugins/secrets/install-secrets.ts).
CREATE TABLE plugin_install_secret (
  plugin_id TEXT NOT NULL REFERENCES trusted_plugin (id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  source TEXT NOT NULL CHECK (source IN ('install', 'admin')),
  envelope_version INTEGER NOT NULL CHECK (envelope_version = 1),
  key_version INTEGER NOT NULL CHECK (key_version >= 1),
  value_nonce TEXT NOT NULL CHECK (length(value_nonce) = 16),
  ciphertext TEXT NOT NULL CHECK (length(ciphertext) BETWEEN 24 AND 65536),
  wrapped_key_nonce TEXT NOT NULL CHECK (length(wrapped_key_nonce) = 16),
  wrapped_key TEXT NOT NULL CHECK (length(wrapped_key) = 64),
  updated_by_user_id TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (plugin_id, name)
);
