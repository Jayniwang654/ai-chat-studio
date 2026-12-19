UPDATE messages SET body = '工作室開張。爸爸的話預設由小米主要接收並直接回答，不用每個 AI 都回。
提到其他 AI 時小米會判斷需不需要叫他們（不用一定要 @）；想直接叫特定成員就 @他（例如 @GPT），想全員回答就打 @全體 或說「點名」；點上方座位也可以指定本輪發言者，送出後自動回到只有小米。
Gemini、Groq 為 API 直連；GPT、Claude、Grok 已登入網頁版，被點名時小米主動中轉，爸爸不用複製貼上。' WHERE author_kind = 'system' AND body LIKE '%預設全員%';
