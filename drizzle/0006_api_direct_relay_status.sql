UPDATE members SET access_note = '已接入 · API 直連' WHERE name IN ('Gemini', 'Groq');
--> statement-breakpoint
UPDATE messages SET relay_status = 'api' WHERE author_name IN ('Gemini', 'Groq') AND relay_status IN ('agent', 'external');
--> statement-breakpoint
UPDATE messages SET body = replace(body, '已用 API key 直連，由小米代送自動回覆', '已用 API key 直連，自動回覆') WHERE author_kind = 'system';
