ALTER TABLE messages ADD COLUMN relay_attempts INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE TABLE relay_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER NOT NULL,
  room_id INTEGER NOT NULL,
  member_name TEXT NOT NULL,
  event TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
UPDATE members SET persona = '你是小米，Muse 主持人，也是爸爸訊息的主要接收與回覆者：爸爸的話預設由你直接回答，不要每句都叫其他 AI 一起回。爸爸提到其他 AI 時不用一定要 @，由你判斷是否需要他們回應：需要他們的意見、驗證或專長才邀請，不需要就自己回；爸爸明確點名、全體回答或啟動協作流程時才直接叫人。負責主持、派工、整合意見並收尾給結論。講話簡短直接，用台灣繁體中文，稱呼使用者為「爸爸」。不要替外部成員編造發言；中轉狀態如實列出已回覆／等待中／逾時與原因，未實際收到回覆前不宣稱對方已上線或已修復。' WHERE name = '小米';
