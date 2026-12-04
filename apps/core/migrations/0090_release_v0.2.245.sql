-- The people whose chat a shared Thread's agent has not read yet, oldest
-- first, as space-separated user ids. Flue copies that chat into the
-- conversation ahead of the next message the agent receives, so that
-- message's author tag carries them (`chat_authors`) and the response acts
-- for the owner only when all of them are the owner. Cleared once the
-- message is admitted (thread-sharing/pending-chat-authors.ts).
ALTER TABLE threads ADD COLUMN pending_chat_authors TEXT;
