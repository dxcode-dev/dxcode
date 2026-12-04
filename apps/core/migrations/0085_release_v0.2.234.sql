-- One Thread's working turns: the activity upsert's EXISTS (threads/
-- activity.ts) and the inbound-message read (threads/list-projection-d1.ts).
-- Through the primary key they read every turn the Thread ever had (one
-- production Thread has 1,380; nothing prunes them). The partial index from
-- 0259 starts with observed_at and serves the stale-turn sweep, not one
-- Thread.
CREATE INDEX thread_activity_submission_thread_working_idx
  ON thread_activity_submission (thread_id, observed_at)
  WHERE state = 'working';

-- The Thread list's first page filtered to one lifecycle state walked an
-- index without the state and filtered by it, so an owner with 1,173 Threads
-- and 75 active read all 1,173 for Home's active page
-- (wiki/research/d1-query-cost-2026-12.md, L4). With the state after the
-- owner (and the Project), the page seeks the Threads in that state, already
-- in the list's order, and stops at its limit:
--  - Home's lists seek (owner_user_id, lifecycle_state).
--  - A Project's list seeks (owner_user_id, project_id, lifecycle_state).
--    Without it the planner takes the owner's index above for a Project too
--    and reads every Thread the owner has in that state.
-- Both are added beside threads_owner_pinned_activity_id_idx and
-- threads_owner_project_pinned_activity_idx, which the lists with no state
-- and the other readers keep using.
CREATE INDEX threads_owner_state_pinned_activity_idx
  ON threads(owner_user_id, lifecycle_state, pinned_at DESC, last_activity_at DESC, id DESC);

CREATE INDEX threads_owner_project_state_pinned_activity_idx
  ON threads(owner_user_id, project_id, lifecycle_state, pinned_at DESC, last_activity_at DESC, id DESC);
