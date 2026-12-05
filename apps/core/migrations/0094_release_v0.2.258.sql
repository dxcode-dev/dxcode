-- The minute sweep's state for a plugin's own objects
-- (wiki/plugin-objects-design.md, "Storage and deletion"), so it never scans
-- every plugin_object row in a minute.
--
-- plugin_object_install: one row per install that has objects, with what
-- the sweep last brought its instances to: the activation they run and
-- whether they are open. The sweep compares it with the install each minute
-- (one row an install, not one an instance), and works through an install's
-- instances only when something changed. `tried_at` orders the work: each
-- minute an install's page goes to the back, so no install starves the rest.
--
-- A pass over one install's instances reads them a page a minute after its
-- cursor (`after_object`, `after_name`), so an instance that keeps failing
-- never holds back the ones after it. `pass_activation` and `pass_running`
-- are what the pass brings them to, `pass_started_at` when it began, and
-- `pass_failed` whether any instance failed in it; only a pass that ends
-- with none records `activation` and `running`, and one with a failure
-- starts again. `parked_at`: when an instance's timers last waited because
-- the install did not run, so the sweep wakes them once it runs again, even
-- when it was turned off and on between two minutes.
CREATE TABLE plugin_object_install (
  plugin_id TEXT NOT NULL PRIMARY KEY
    CHECK (length(plugin_id) BETWEEN 1 AND 256),
  activation INTEGER NOT NULL DEFAULT 0,
  running INTEGER NOT NULL DEFAULT 1 CHECK (running IN (0, 1)),
  tried_at TEXT,
  after_object TEXT NOT NULL DEFAULT '',
  after_name TEXT NOT NULL DEFAULT '',
  pass_activation INTEGER,
  pass_running INTEGER CHECK (pass_running IN (0, 1)),
  pass_started_at TEXT,
  pass_failed INTEGER NOT NULL DEFAULT 0 CHECK (pass_failed IN (0, 1)),
  parked_at TEXT
);

-- Installs with objects from before this table: their instances are looked
-- at once.
INSERT INTO plugin_object_install (plugin_id, activation, running)
SELECT plugin_id, -1, 1 FROM plugin_object GROUP BY plugin_id;

-- plugin_object_sweep: where the walk over every instance stands, a page a
-- minute, for what no install change announces (a deleted Thread).
CREATE TABLE plugin_object_sweep (
  id INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
  after_plugin TEXT NOT NULL DEFAULT '',
  after_object TEXT NOT NULL DEFAULT '',
  after_name TEXT NOT NULL DEFAULT ''
);
