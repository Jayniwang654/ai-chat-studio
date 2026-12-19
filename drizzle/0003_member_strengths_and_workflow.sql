ALTER TABLE members ADD COLUMN strengths TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE members ADD COLUMN cost_note TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE rooms ADD COLUMN workflow TEXT;
