ALTER TABLE messages ADD COLUMN delivered_at integer;
--> statement-breakpoint
UPDATE messages SET delivered_at = (
  SELECT MAX(created_at) FROM relay_events
  WHERE relay_events.message_id = messages.id AND relay_events.event = '已取回回覆'
) WHERE author_kind = 'member' AND relay_status IN ('external', 'api')
  AND EXISTS (
    SELECT 1 FROM relay_events
    WHERE relay_events.message_id = messages.id AND relay_events.event = '已取回回覆'
  );
--> statement-breakpoint
UPDATE messages SET delivered_at = (
  SELECT MAX(created_at) FROM relay_events
  WHERE relay_events.message_id = messages.id
    AND relay_events.event IN ('中轉失敗', '派送失敗', '等回覆逾時', '逾時未確認送達')
) WHERE author_kind = 'relay' AND relay_status = 'failed' AND delivered_at IS NULL
  AND EXISTS (
    SELECT 1 FROM relay_events
    WHERE relay_events.message_id = messages.id
      AND relay_events.event IN ('中轉失敗', '派送失敗', '等回覆逾時', '逾時未確認送達')
  );
--> statement-breakpoint
UPDATE messages SET delivered_at = created_at
WHERE delivered_at IS NULL
  AND NOT (author_kind = 'relay' AND relay_status IN ('queued', 'dispatched', 'sent', 'agent', 'api', 'pending'));
