ALTER TABLE messages ADD COLUMN relay_parallel INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN relay_stage_instruction TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
UPDATE members SET persona = persona || '多人同時發言時由你分析是否需要排隊：不需看其他人回覆（如點名、各自回答同一問題）就同時送出不用等；需要回應、審查或接續前一位才依序排隊。' WHERE name = '小米' AND persona NOT LIKE '%是否需要排隊%';
