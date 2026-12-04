-- The Mentions inbox and its unread badge (notifications/repository.ts) read
-- a recipient's newest 50 notifications of the inbox's one topic.
-- notification_recipient_idx (recipient_user_id, created_at DESC) has no
-- topic, so each read walked all of the recipient's rows, most of them agent
-- updates the inbox never lists. This index reads the topic's rows in order
-- and stops after 50.
CREATE INDEX notification_recipient_topic_idx
  ON notification (recipient_user_id, topic, created_at DESC);

-- Two indexes for GitHub subscription statements that read whole tables on
-- the larger production installation (wiki/research/d1-query-cost-2026-12.md,
-- L1 and L2). Additive; no rows change.

-- The delivery cap counts the last hour's deliveries of an owner's
-- subscriptions (`recordCappedEvent`). It now starts from the last hour's
-- events instead of walking every subscription the owner has and every
-- event of each: 17,142 rows a run there.
CREATE INDEX github_subscription_event_recent_idx
  ON github_subscription_event (created_at)
  WHERE status != 'failed';

-- The once-a-minute expiry sweep (`expireSubscriptions`) reads only active
-- subscriptions with an expiry, not every subscription: 3,679 rows a run
-- there, 168 of them active.
CREATE INDEX github_subscription_expiry_idx
  ON github_subscription (expires_at)
  WHERE state = 'active' AND expires_at IS NOT NULL;
