ALTER TABLE messages ADD COLUMN reply_to_id INTEGER;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN reply_to_author TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN reply_to_excerpt TEXT NOT NULL DEFAULT '';
