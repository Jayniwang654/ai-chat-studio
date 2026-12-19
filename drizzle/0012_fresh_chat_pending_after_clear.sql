INSERT OR IGNORE INTO meta (key, value)
SELECT 'fresh_chat_pending:' || id, datetime('now')
FROM members
WHERE kind = 'external'
  AND NOT EXISTS (SELECT 1 FROM messages);
