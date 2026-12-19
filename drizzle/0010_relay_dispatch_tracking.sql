ALTER TABLE messages ADD COLUMN relay_dispatched_at INTEGER;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN relay_detail TEXT NOT NULL DEFAULT '';
