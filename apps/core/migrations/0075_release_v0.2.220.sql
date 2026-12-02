-- Plugin operations' rates, counted by Core's dispatcher (plugin API step 4,
-- wiki/plugin-api-design.md). One row per call a rate admitted: a call is
-- admitted while fewer than the rate's `max` rows for the same install,
-- rate, and subject are newer than its window, in one statement. A refused
-- or unused call deletes its row; the cron deletes rows older than two
-- hours, past every window. Before this, `threads.open` and
-- `threads.append` counted `plugin_audit` rows and `ui.notify` counted
-- `plugin_ui_prompt` rows.
CREATE TABLE plugin_rate_admission (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 160),
  plugin_id TEXT NOT NULL CHECK (length(plugin_id) BETWEEN 1 AND 128),
  -- The budget's name in the operation table, such as `thread-posts`.
  rate TEXT NOT NULL CHECK (length(rate) BETWEEN 1 AND 64),
  -- '' for the install; else a Thread id or another input's value.
  subject TEXT NOT NULL CHECK (length(subject) BETWEEN 0 AND 256),
  admitted_at TEXT NOT NULL CHECK (length(admitted_at) BETWEEN 20 AND 40)
);

CREATE INDEX plugin_rate_admission_window_idx
  ON plugin_rate_admission (plugin_id, rate, subject, admitted_at);

CREATE INDEX plugin_rate_admission_age_idx
  ON plugin_rate_admission (admitted_at);

-- What the old counts held when this deploys, so no window starts empty:
-- Threads plugins created in the last hour, their posts and notes in the
-- last minute, and their notices in the last minute.
INSERT INTO plugin_rate_admission (id, plugin_id, rate, subject, admitted_at)
SELECT 'prl_' || id, plugin_id, 'thread-opens', '', created_at
  FROM plugin_audit
 WHERE action = 'thread.open' AND outcome = 'success'
   AND json_extract(detail_json, '$.created') = 1
   AND created_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 hour');

INSERT INTO plugin_rate_admission (id, plugin_id, rate, subject, admitted_at)
SELECT 'prl_' || id, plugin_id, 'thread-posts', target, created_at
  FROM plugin_audit
 WHERE action IN ('thread.post', 'thread.note') AND outcome = 'success'
   AND target IS NOT NULL
   AND created_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 minute');

INSERT INTO plugin_rate_admission (id, plugin_id, rate, subject, admitted_at)
SELECT 'prl_' || id, plugin_id, 'notices', thread_id, created_at
  FROM plugin_ui_prompt
 WHERE kind = 'notify'
   AND created_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 minute');
