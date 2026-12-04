-- Events between plugins (wiki/plugin-events-design.md): the claim's count
-- of what one subscriber runs, and runningChainOf, read one subscriber's
-- waiting and running deliveries. The index on plugin_id alone made them
-- read every row the subscriber had in the last 7 days; this one holds only
-- pending and running rows, by subscriber and time.
CREATE INDEX plugin_event_delivery_subscriber_due_idx
  ON plugin_event_delivery (plugin_id, next_attempt_at)
  WHERE state IN ('pending', 'running');

-- A program's emit just after it answered an event joins that event's
-- chain (runningChainOf): its deliveries finished in the last minutes, by
-- subscriber and time.
CREATE INDEX plugin_event_delivery_subscriber_done_idx
  ON plugin_event_delivery (plugin_id, finished_at)
  WHERE state = 'delivered';
