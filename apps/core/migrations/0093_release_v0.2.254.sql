-- What Bitbucket answered when dx asked whether a person's own connection
-- reads a repository (source-control/bitbucket/reach.ts): dx's own tables
-- cannot tell, since any active connection counts as reaching. A shared
-- Thread's child in another member's Bitbucket-bound Project asks it with
-- the person's own token. A yes is reused for 10 minutes and a no for 1
-- minute; an answer is for one authorization epoch, so a reconnect or a
-- revoke drops it, and it goes with its connection.
CREATE TABLE bitbucket_reach_check (
  connection_id TEXT NOT NULL REFERENCES bitbucket_connection(id) ON DELETE CASCADE,
  repository_id TEXT NOT NULL CHECK (length(repository_id) BETWEEN 1 AND 256),
  authorization_epoch INTEGER NOT NULL,
  reached INTEGER NOT NULL CHECK (reached IN (0, 1)),
  checked_at INTEGER NOT NULL,
  PRIMARY KEY (connection_id, repository_id)
);
