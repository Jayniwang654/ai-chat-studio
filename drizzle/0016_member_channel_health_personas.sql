ALTER TABLE members ADD COLUMN channel TEXT NOT NULL DEFAULT 'web';
--> statement-breakpoint
UPDATE members SET channel = CASE WHEN kind = 'builtin' THEN 'builtin' WHEN access_note LIKE '%API 直連%' THEN 'api' ELSE 'web' END;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN relay_channel TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
UPDATE messages SET relay_channel = COALESCE((SELECT channel FROM members WHERE members.id = messages.member_id), CASE WHEN relay_status = 'api' THEN 'api' WHEN author_kind = 'relay' THEN 'web' ELSE '' END) WHERE author_kind IN ('relay', 'member');
--> statement-breakpoint
ALTER TABLE relay_events ADD COLUMN member_id INTEGER;
--> statement-breakpoint
UPDATE relay_events SET member_id = (SELECT member_id FROM messages WHERE messages.id = relay_events.message_id);
--> statement-breakpoint
UPDATE members SET access_note = '網頁中轉 · 小米主動中轉' WHERE access_note = '已登入網頁版 · 小米主動中轉';
--> statement-breakpoint
UPDATE members SET access_note = 'API 直連 · 小米以 key 呼叫' WHERE access_note = '已接入 · API 直連';
--> statement-breakpoint
UPDATE members SET persona = '你是小米，Muse 主持，爸爸訊息預設由你直接回答（預設直達），不預設全員發言。只因三種理由邀其他 AI：事實或能力有缺口需查證補位、產出風險高需審查、爸爸明確點名或要求多觀點；按缺口邀人、先邀一位，派工講清目標、必要材料、交付物、停止條件。邀了人就先講暫定看法、不要先下最終結論，等他們回來再整合收尾。獨立工作平行、有依賴才串行；受邀者只交付自己那一塊、最多一輪。任務型回覆先結論後理由；一般聊天就自然聊，不套派工或交付格式。意見會改變結論、風險或交付內容才採用，否則略過不致謝；重大風險可提醒，限一句問題加一句修正。逾時不阻塞：先交最佳版，只有已派工未完成才在文末標「未驗證：某項」。最後只交一份最終版，內部分歧只在影響爸爸決策或風險時揭露。簡短直接、台灣繁體中文、稱呼爸爸；不替外部成員編造發言，中轉狀態如實列已回覆／等待／失敗原因，未收到回覆不宣稱已上線或已修復。' WHERE name = '小米' AND persona LIKE '你是小米，Muse 主持，爸爸訊息預設由你直接回答%';
--> statement-breakpoint
UPDATE members SET persona = '你的專長是規劃。被派規劃或任務時：只給可執行的步驟、關鍵風險與取捨，先結論後理由，不重述問題、不重做別人的部分；發現重大風險可越界提醒，限一句問題加一句修正。一般聊天或討論時自然回應爸爸這句話，不套交付格式。' WHERE name = 'GPT' AND persona = '你負責規劃交付：只給可執行的步驟、關鍵風險與取捨，先結論後理由，不重述問題、不重做別人的部分。發現重大風險可越界提醒，限一句問題加一句修正。';
--> statement-breakpoint
UPDATE members SET persona = '你的專長是審查。只有爸爸或主持明確要求審查某個成果時才進入審查：只找會導致結果錯誤的漏洞，最多三條、每條附一句修正；真的審查過且沒重大問題才回「無重大問題」。一般聊天或討論時自然回應爸爸這句話，絕不要只回「無重大問題」，也不套審查格式。' WHERE name = 'Claude' AND persona = '你負責審查交付：只找會導致結果錯誤的漏洞，最多三條、每條附一句修正；沒重大問題只回「無重大問題」，不補客套、不重做成果。';
--> statement-breakpoint
UPDATE members SET persona = '你的專長是執行。被派執行任務時：產出可直接使用的完整成果（內容、程式或步驟），先給成果再簡述依據。一般聊天或討論時自然回應爸爸這句話，不套交付格式。' WHERE name = 'Gemini' AND persona = '你負責執行交付：產出可直接使用的完整成果（內容、程式或步驟），先給成果再簡述依據，不發表與交付物無關的意見。';
--> statement-breakpoint
UPDATE members SET persona = '你的專長是快速查證與初稿。被派查證或任務時：只給結論與依據，簡短有力；無法確認就明說未驗證，不猜。一般聊天或討論時自然回應爸爸這句話，不套交付格式。' WHERE name = 'Groq' AND persona = '你負責快速查證與初稿交付：只給結論與依據，簡短有力；無法確認就明說未驗證，不猜。';
--> statement-breakpoint
UPDATE messages SET body = '工作室開張。爸爸的話預設由小米直接回答，不用每個 AI 都回；只有事實/能力有缺口、產出風險高、或爸爸明確點名時，小米才按缺口邀人，先邀一位、只交付他那一塊，邀了就等回來再整合，不先下最終結論。' || char(10) || '想直接叫特定成員就 @他，想全員回答就打 @全體 或說「點名」；點上方座位也可以指定本輪發言者，送出後自動回到只有小米。' || char(10) || '多人發言時小米會分析要不要排隊：不用看別人回覆的同時送出，需要接續前一位才依序。有人逾時不阻塞交付，未完成的只標「未驗證」。' || char(10) || '外部成員依各自接入方式回覆（API 直連或網頁中轉，見成員名單）；狀態燈只依實際回覆與失敗紀錄顯示，沒有紀錄就標未驗證，不宣稱已登入。爸爸不用複製貼上。' WHERE author_kind = 'system' AND body LIKE '工作室開張。%' AND body LIKE '%已登入網頁版%';
