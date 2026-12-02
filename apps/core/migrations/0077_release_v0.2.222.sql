-- plugin_rate_admission.plugin_id allows the same length as plugin_audit:
-- PLUGIN_CALL_ID_MAX_CHARS (256, packages/domain/src/settings/plugin-id.ts),
-- the longest id a plugin call runs under. 0257 allowed 128, so a longer id
-- would have failed every counted call. A rebuild that copies every row and
-- column; the indexes come back as they were.
CREATE TABLE plugin_rate_admission_next (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 160),
  plugin_id TEXT NOT NULL CHECK (length(plugin_id) BETWEEN 1 AND 256),
  rate TEXT NOT NULL CHECK (length(rate) BETWEEN 1 AND 64),
  subject TEXT NOT NULL CHECK (length(subject) BETWEEN 0 AND 256),
  admitted_at TEXT NOT NULL CHECK (length(admitted_at) BETWEEN 20 AND 40)
);

INSERT INTO plugin_rate_admission_next (id, plugin_id, rate, subject, admitted_at)
SELECT id, plugin_id, rate, subject, admitted_at FROM plugin_rate_admission;

DROP TABLE plugin_rate_admission;

ALTER TABLE plugin_rate_admission_next RENAME TO plugin_rate_admission;

CREATE INDEX plugin_rate_admission_window_idx
  ON plugin_rate_admission (plugin_id, rate, subject, admitted_at);

CREATE INDEX plugin_rate_admission_age_idx
  ON plugin_rate_admission (admitted_at);
