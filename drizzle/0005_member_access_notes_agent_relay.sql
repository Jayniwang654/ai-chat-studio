UPDATE members SET access_note = '已登入網頁版 · 小米主動中轉', cost_note = '免費版網頁 · 小米中轉' WHERE name IN ('GPT', 'Claude', 'Grok');
--> statement-breakpoint
UPDATE members SET access_note = '已接入 · API 直連（小米代送）', cost_note = '免費 API 額度' WHERE name IN ('Gemini', 'Groq');
--> statement-breakpoint
UPDATE messages SET body = '工作室開張。把任務丟進來，點上方座位選本輪發言成員（預設全員），或在訊息打 @成員名、@全體、直接說「點名」。' || char(10) || '小米主持直接回覆；Gemini、Groq 已用 API key 直連，由小米代送自動回覆；GPT、Claude、Grok 已在雲端瀏覽器登入網頁版，被點名時小米會主動開它們的網頁貼提示詞、把回覆取回來，爸爸不用複製貼上。' WHERE author_kind = 'system' AND body LIKE '工作室開張%';
