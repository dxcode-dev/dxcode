-- conversation.reply (plugin API step 4): how a message from the outside
-- conversation reached the turn a reply answers. 'woke' when the turn's
-- prompt came from the conversation; 'joined' when the turn was woken in dx
-- and a message from the conversation joined it before it ended (decided
-- 2026-12-03: both reply there). Counted to learn how often a joined turn
-- sends work typed in dx to the conversation. NULL for a report of a
-- message dx could not deliver, for a turn still to be read (its resolved
-- reply records it), and for rows written before this.
ALTER TABLE channel_reply ADD COLUMN reach TEXT
  CHECK (reach IS NULL OR reach IN ('woke', 'joined'));
