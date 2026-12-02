-- Channel Threads are shared with the install's workspace (plugin API step
-- 4, PR 3; wiki/plugin-api-design.md). A binding records that workspace when
-- a message from a channel (`place = 'channel'`) of a workspace install
-- opened it: its Thread opens shared with that workspace, for Contribute
-- without end. NULL for a direct message's Thread and for a personal
-- install's, which stay their owner's alone. Bindings made before this keep
-- NULL, so their Threads keep the sharing they have.
ALTER TABLE channel_thread ADD COLUMN shared_workspace_id TEXT
  CHECK (shared_workspace_id IS NULL OR length(shared_workspace_id) BETWEEN 1 AND 128);
