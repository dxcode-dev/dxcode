-- Who wrote an event between plugins (wiki/plugin-events-design.md): `dx`
-- for dx's own events, which only Core writes, and `plugin` for every
-- `events.emit`. Delivery takes the Thread path only for `dx`, never by the
-- emitter's name, which a plugin chooses. Only apps/core/src/plugins/events/
-- writes this table.
ALTER TABLE plugin_event ADD COLUMN origin TEXT NOT NULL DEFAULT 'plugin'
  CHECK (origin IN ('plugin', 'dx'));

-- dx's events written before this column: Core gave them the emitter id
-- `dx`, which no install has (install ids are `plg_<uuid>`).
UPDATE plugin_event SET origin = 'dx' WHERE emitter_plugin_id = 'dx';
