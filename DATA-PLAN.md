# Data Plan

## Context provenance
- `要怎麼做出一個可以自由加入AI的聊天工作室，就是讓claude、gpt、gemini...等等，在一個聊天工作室協作任務`（prior user statement；核心需求：多 AI 同室協作）
- `我擁有的AI帳號都是免費版`（prior user statement；免費版無 API/CLI，外部 AI 不能被程式直接呼叫）
- `你想辦法把你們整合到一個聊天室`（prior user statement；要整合進一個聊天室）
- `你主持的話，他們可以群聊嗎` / `那只是你轉傳，這樣的話其他AI也能加入阿`（prior user statements；接受主持＋中轉模式）
- `你設計建立一個空間吧`（verbatim build request；設計權交給 builder）
- Assistant proposal accepted by the request: 群聊/@提及/角色流程（Planner→Critic→Executor→Reviewer）/辯論/⚡Race 競賽/權限與成員增減，來自 parent conversation 的 agent-groupchat 介紹。

## Tested sources
### ctx.inference.complete（內建成員發言引擎）
**Used by**: `runTurn` action（內建成員依角色人設回覆）、辯論/競賽/分工流程的每一棒
**Test command**: `bun /opt/muse/assets/spaces/ts-runtime/dist/probe-ctx.js < /tmp/probe-inference.ts`（system=批評者人設，schema={reply:string}）
**Sample output**: `{"ms":3074,"reply":"免費多 AI 協作最大的洞就是沒人負責收尾，最後只會各講各的還一起耗光額度。"}`
**Processing**: 聊天紀錄組裝為 prompt，成員人設/角色寫入 system；回覆存為該成員訊息。內建成員誠實標示「內建角色」，不冒充外部品牌模型。

### 外部免費 AI（Gemini / ChatGPT / Claude 免費版）
**Used by**: 外部席位成員（中轉模式）
**Test command**: 無法程式呼叫——parent conversation 已確認免費版無 CLI/API；不做假串接。
**Processing**: 席位被點名時產生可複製的完整提示詞（任務＋紀錄＋角色指示），使用者貼到免費版網頁、把回覆貼回，訊息以該成員身分入列並標示「外部回覆」。

## Long-term data behavior
- **Refresh policy**: 無外部資料刷新；所有狀態（房間、成員、訊息）存 artifact DB，action 寫入後 invalidateQueries。
- **Growth**: 房間與訊息持續累積；單房訊息讀取上限 300 則，推理上下文取最近 30 則。
- **Ordering**: 訊息依 id 升冪（時間序）；房間依 updated_at 降冪。
- **Time semantics**: created_at 為建立瞬間，viewer-local 顯示 HH:MM。

## Rejected approaches
- **Tried**: 直接串接 Claude/GPT/Gemini 免費帳號
  **Why rejected**: 免費版無 API/CLI（parent conversation 已查證），且不得索取或保管帳密；改用內建角色＋外部席位中轉。
- **Tried**: 把內建推理成員命名為 GPT/Claude 本人
  **Why rejected**: 誤導；品牌名只用於外部席位，內建成員用角色名並標示來源。

## 成員異動（2026-12-19）
- 使用者指示剃除千問、豆包、DeepSeek；現行成員：小米（主持）、GPT、Claude、Gemini、Groq、Grok。預設名單已移除三者，migration 0004 刪除既有資料列。

## 小米主動中轉（2026-12-19）
- 使用者已提供 Gemini、Groq 免費 API key（主聊天提供，key 不存入 artifact、不寫入本檔），並已在雲端瀏覽器登入 GPT、Claude、Grok 網頁版。
- 使用者澄清：中轉由小米主動進行（開網頁版貼提示詞、取回覆貼回工作室），不是使用者複製貼上。
- 實作：外部成員被點名時 `runTurn` 建立 `relay_status=agent` 中轉卡，`ctx.agent.spawnTask` 派小米 agent 中轉（Gemini/Groq 用 key API 代送；GPT/Claude/Grok 開已登入網頁版），完成後呼叫 `submitRelayReply` 入列；介面標「小米中轉中」，手動貼上僅作備援，另有 `retryRelay` 重新派送。
- 點名修正：預設全員發言；訊息含「點名/報到/全體」等叫全體，提及成員名（含無 @）加入本輪。待中轉時前端每 5 秒刷新，協作流程回覆到齊自動繼續。

## 直連與中轉分流（2026-12-19）
- 使用者指出 Gemini、Groq 明明 API 直連，卻與網頁版三位一樣顯示「小米中轉中」。
- 修正：API 直連席位 relay_status=api，卡片顯示「API 直連中／直連」、無手動複製貼上備援、重試為「重新直連」，回覆標「API 直連」；GPT/Claude/Grok 維持 relay_status=agent「小米中轉中」。
- key 仍不存入 artifact（無安全密鑰儲存通道），直連呼叫由小米 agent 以使用者先前提供的 key 單次呼叫 API 完成，不開瀏覽器。
- migration 0006 更新既有成員 access_note 與未回覆/已回覆訊息的 relay_status。

## 小米主要回覆與流程防卡（2026-12-19）
- 使用者指示：爸爸的話由小米主要接收回答，不用每句每個 AI 都回答，除非明確指向；補充：不用一定要 @，訊息提到其他 AI 時由小米判斷是否需要他們回應（需要才叫，不需要小米自己回）。協作流程會卡住不動，要修。
- 實作：預設本輪只有小米；@成員/點名句式/@全體/點座位才直接叫人，座位指定送出後自動重置回小米；單純提到其他 AI 名稱或角色時，`runTurn` 帶 `judgeInviteMemberIds`，小米推理判斷是否邀請（inviteNames），需要才依序叫人、回來後小米整合收尾。
- 流程防卡：推進邏輯移到伺服器 `advanceWorkflowInternal`（防重入鎖、鎖逾 3 分鐘可接手）；`submitRelayReply`/`cancelRelay` 貼回或取消時自動接下一棒，不靠頁面開著；等待卡被取消/刪除也往下走；頁面提供檢查並繼續/重新送出這棒/跳過這棒，running 但沒在跑時顯示恢復提示與下一棒是誰。
- 納入聊天紀錄中 Claude/GPT/Gemini 意見：中轉事件持久化紀錄（`relay_events`：建立派送/已送出待確認/重送/已取回/取消/跳過，含派送編號與耗時）；狀態如實標示（已送出≠已上線、已重送≠已修復、逾時≠原因已知）；統一 90 秒逾時標示與診斷順序（登入過期→驗證/人機→提示詞送出→生成逾時/網路→回覆擷取）；重送上限 2 次（`relay_attempts`）達上限停手；多人輪次結束如實列已回覆/等待回覆（待確認）/失敗。

## 一鍵流程先安排任務（2026-12-19）
- 使用者回報：點「一鍵流程」沒叫他安排任務就直接自己跑。原因：`startWorkflow` 以草稿→上一句話→房間目標自動湊任務。
- 修正：點按只開「安排一鍵流程任務」面板（僅預填輸入框草稿），填好按「開始流程」才啟動；「用我上一句話當任務」為使用者主動選項，不自動採用；已有流程進行中時面板明示新流程會取代。
- 協作流程列改為收合薄列（進度/目前階段/狀態一列），詳情與操作移入抽屜（Sheet overlay），不再擠壓聊天區；卡住/需處理時薄列亮琥珀提示。

## 中轉排隊與送達確認（2026-12-19 修復）
- 使用者查證：Grok 那棒從未真的送進雲端瀏覽器。根源：GPT/Claude/Grok 同時派工共用同一瀏覽器互相搶、派工成功就宣稱「已送出」、agent 失敗無回報通道、無逾時看門狗，卡片無聲懸著。
- 修法：網頁中轉排隊制（一次只送一位，`queued`，前棒結束自動派下一張；API 直連不排隊）；狀態分級 `queued→dispatched（已派工未確認）→sent（agent 親眼確認送達）→回覆/failed（附原因）`；新增 `reportRelayProgress`，agent 結束前必須交回覆或回報失敗原因；`getState` 逾時看門狗（派工 150 秒未確認送達、送達 300 秒未取回 → 標失敗寫明並釋放排隊）；外部提示詞瘦身（最近 12 則、每則上限 1000 字）；流程等的那棒失敗時停下等重新中轉/跳過，不假裝還在等。migration 0010 加 `relay_dispatched_at`、`relay_detail`。

## 清空與指定回覆（2026-12-19）
- 使用者要求：要有清空聊天內容按鍵、可以指定回覆單則訊息。
- 實作：標頭新增清空按鈕（確認 Sheet，連協作流程追蹤一起清，保留房間/任務目標）；每則訊息有「回覆」鈕，輸入框上方顯示引用列可取消，送出帶引用快照（migration 0011：reply_to_id/author/excerpt，原訊息刪除仍看得到），引用塊可點跳回原訊息；回覆某成員訊息時預設由該成員回應（明確點名/全體優先），引用內容進 AI 上下文。

## 清空後開新聊天（2026-12-19）
- 使用者指示：清空後若小米再中轉或直連，應該開所有 AI 的新聊天。根源：清空只刪工作室訊息，GPT/Claude/Grok 網頁版舊對話串還在，下次中轉會接舊串、帶著清空前上下文。
- 實作：`clearMessages` 標記所有外部成員 `fresh_chat_pending:<memberId>`（meta 表，無 migration）；每位下次首送時，網頁中轉派工指令強制先點 New chat／新對話並親眼確認空白新對話才送（無法確認就回報 failed，不准在舊串送），API 直連（Gemini/Groq）強制全新對話、不帶歷史/previous response id；提示詞本身也註明「清空後的新聊天、只依以下紀錄」。標記在該位回覆成功入列（`submitRelayReply`）才解除，失敗/取消/重送仍維持新聊天要求；之後在新對話接續。`getState` 回傳 `freshChatPendingMemberIds`，中轉卡顯示「清空後首送 · 開新聊天」徽章與說明（含手動備援提醒），清空確認與完成提示同步寫明。
- 補充：使用者在本次修改前已清空（部署時訊息為空），migration 0012 條件式補標記：僅當 messages 為空時，把所有外部成員標記待開新聊天；有進行中對話則不動，不用使用者再清一次。

## 小米分析是否排隊（2026-12-19）
- 使用者指示：發訊息他們都要排隊，改成小米分析是否需要排隊（需要看其他人回覆才排），只是喊點名不用等其他人。根源：網頁中轉（GPT/Claude/Grok）寫死逐一排隊，前一位沒回完後面不送。
- 實作：新增 `planDispatch`，多人輪次送出前由小米分析——點名/報到、Race、各自回答同一問題等不需看彼此回覆者 `parallel=true` 同時派送（同一份紀錄快照、各自用自己分頁中轉、卡片標「不用排隊 · 同時送出」）；辯論/分工/明說要回應審查接續前一位者依序排隊，其餘討論輪次由小米推理判斷（拿不準偏向不用排隊）。依序排隊卡輪到送出前重組提示詞，帶入前一位剛到的回覆（migration 0013 加 `relay_parallel`、`relay_stage_instruction`）。本輪第一位/單人發言立刻送，不排在其他進行中的中轉後面；協作流程維持依序（每棒要看上一棒）。

## 草稿保留與背景刷新不重載（2026-12-19）
- 使用者回報：打字到一半工作室自動整理、突然跳「工作室開門中」，打的字要重打。根源：「開門中」只在整頁重載/重掛（新版部署、WebView 回收）時出現，而草稿只存在 useState 記憶體；另外背景刷新失敗會整頁換成載入失敗、切房間也會跳開門畫面，輸入框被卸載。
- 修法：輸入框草稿（分房間）、指定回覆、一鍵流程任務、手動備援貼上內容、模式、本輪座位與目前房間即改即存 localStorage（`ai-studio-composer-v1`），含注音組字中與 pagehide/visibilitychange 補存；重載後原樣還原，開門畫面提示草稿已保留，送出成功才清除、送出失敗還原原文。
- 背景刷新不重載：`placeholderData: keepPreviousData`，切房間/刷新保留現有畫面；刷新失敗只在輸入區上方浮出提示（不佔版面、不移位），不整頁換掉。按送出立刻清框（下一句不會被清掉），新訊息到來只在爸爸貼著底部時才自動捲，往上翻看不硬拉。

## 多回合辯論（2026-12-19 修復）
- 使用者回報：請他們辯論 5 回合，只一回合就停。證據（訊息 #51–#58）：「剩下所有人進行5回合的交叉辯論」只觸發小米一人（「所有人進行」未被認作叫全體）；「@全體 參與這5回合辯論」只跑一輪每人講一次就停。根源：根本沒有多回合引擎，辯論模式只跑一輪，「N回合」沒人解析。
- 修法：伺服器多回合辯論引擎（狀態存 meta `debate:<roomId>`，比照協作流程推進）：前端解析「N回合/辯論N輪」（阿拉伯/中文數字，上限 10）與參與者（全體句式擴充「剩下所有人」「大家參與」等；「Grok 先不理了」排除句式剔除該員；主持排第一、正/反交替分邊），呼叫 `startDebate`；每回合每位依序發言一次、回合分隔訊息標示進度，外部回覆貼回（submitRelayReply）/取消/刪除自動接下一棒，跑滿回合數後小米裁判總結。中轉失敗停下明示（重新送出/跳過這棒/停止辯論），不吞剩餘回合。辯論薄列顯示第 X/N 回合與等誰回覆，詳情抽屜操作；清空/刪房間一併清辯論狀態。

## 即時顯示不閃開門中＋辯論結論落地（2026-12-19）
- 使用者指示：改成即時顯示新訊息但不閃爍「工作室開門中」；另外按照辯論結論改善工作室。辯論議題為「AI 工作室要怎樣改進，變得更簡潔高效」，5 回合裁判總結：正方骨架＋反方兩項安全修正，不採固定管線、自動分級、逐項三態、績效儀表板。
- 閃爍修法：上次成功載入的狀態存 localStorage 快照（`ai-studio-state-snapshot-v1`，最近 150 則），重載先顯示舊畫面、背景即時抓最新（initialDataUpdatedAt=0），開門中只在從未開過時出現；伺服器刷新通知節流（最多每秒一次、尾隨合併，`notifyClients`）、前端刷新合併（120ms），備援輪詢等待中 3 秒；掛載紀錄存本機（`ai-studio-mounts-v1`，成員名單底部可看），清空時同步清快照。
- 辯論 9 條落地：預設直達、三種升級理由（缺口/高風險/點名）、派工四項（目標/必要材料/交付物/停止條件，外部提示詞瘦身至最近 8 則、辯論 12 則）、按缺口邀人先邀一位（judgeInvite 上限 2）、平行/串行維持 planDispatch、輸出瘦身（先結論、審查最多三條或「無重大問題」）、逾時不阻塞只標「未驗證」（一鍵流程失敗棒自動跳過並標記，不再停下等決定；辯論仍停下等爸爸，不吞回合）、改變結果才採用＋重大風險一句問題加一句修正、主持只交一份最終版、新規則不建指標系統。
- 一鍵流程瘦身：取消全員討論與固定六棒，改派工→執行一位→風險高才加審查→主持收尾；簡單任務主持自己執行、不加審查與收尾棒。成員人設依交付物重寫（migration 0014 只更新仍為舊預設人設的列，保留使用者自訂）。

## 審視三修（2026-12-19）
- 背景：爸爸剛移除 Grok（成員表剩 5 位），審視時介面仍宣稱 Grok 已登入——時間序判斷錯誤，加上三個真問題一起修。
- 人設情境化：審查格式只在明確審查時用（`isReviewInstruction`），一般聊天走自然回覆提示詞、不組派工四項、絕不只回「無重大問題」；預設人設改為「專長＋情境」寫法，migration 0016 只更新仍為舊預設的列，保留自訂人設。成員編輯器本來就可改人設，現在提示詞不再覆蓋它。
- 整合收尾伺服器化：以前整合在頁面端，外部還在等待就不觸發、頁面關了沒人接。改為 meta `integrate:<roomId>:<batchId>` 追蹤待整合批次（小米邀請、或主持與外部同輪討論時登記；點名/辯論/流程不登記），全部回來/失敗/取消/逾時後伺服器自動由小米整合一次，失敗標未驗證，補送成功再整合更新版。邀人時小米只講暫定看法，不先下最終結論。
- 狀態燈依實際紀錄：新增 `members.channel`（builtin/api/web 明確欄位，不再寫死名字或從接入說明猜）、`messages.relay_channel` 快照、`relay_events.member_id`；健康狀態由實際回覆/失敗事件推導（摘要存 meta `member_health:<id>`，清空聊天不洗掉），沒紀錄標「未驗證」、上次失敗紅燈附原因與時間。接入說明改中性描述，歡迎訊息與成員面板改依實際名單動態產生；預設名單移除 Grok。

## 群聊修復（2026-12-19）
- 使用者回報：群聊有障礙。證據（聊天內容）：爸爸說「你們自己隨便聊一下天吧，10分鐘」，外部成員回「無重大問題」/「不屬於我的執行範圍故不參與」，之後小米連講三則自言自語；爸爸打「群聊」，只有小米回、其他人根本沒被派送。
- 根源四個：(1) 群聊句式（群聊/你們聊天/隨便聊）未被認作全員參與；(2) 全員輪次平行快照互看不到本輪回覆，無法接話，且只跑一輪；(3) 閒聊提示詞帶工作人設（審查/執行），外部成員用角色拒聊或回審查句；(4) 整合收尾併發競態（meta 先讀後寫擋不住同時到齊的回覆），小米連講三則整合，且群聊本不該整合獨講。
- 修法：伺服器群聊引擎（meta `groupchat:<roomId>`，比照辯論逐棒推進）：群聊句式觸發全員（扣明說不參加者）、依序接話（後一位提示詞帶前面剛說的）、多回合（「聊N回合」照打、「聊N分鐘」約4分鐘換一回合、預設2回合，上限5）、失敗停下明示可重新送出/跳過/停止、跑滿後系統訊息如實列參與與未參與者；群聊列 UI 與「停止群聊」句式。閒聊/群聊提示詞不帶工作人設、明說放下角色必須參與、禁止無重大問題與結論/理由格式；群聊不登記整合，整合加程序內 in-flight 防重入（整合期間再觸發排隊補跑）。「群聊有障礙」抱怨句不誤觸發。

## 電腦版一直開門中（2026-12-19 修復）
- 使用者回報：用電腦聊天時還是會一直「工作室開門中」。舊快照修法三個洞：(1) 快照房間與記住的房間不同就整份丟棄，整頁空白等載入；(2) 快照只存 localStorage 且存 150 則全文（中轉卡提示詞全文最佔容量），常超出容量無聲存檔失敗，電腦瀏覽器擋第三方 localStorage 時也完全沒快照；(3) `getState` 等逾時掃描與待整合批次（小米推理，好幾秒）跑完才回，重載時開門畫面停很久。
- 修法：快照任何房間都先顯示、背景換正確房間（期間不覆寫記住的房間/草稿）；快照瘦身（80 則、中轉提示詞截 600 字、長訊息截 2500 字）後同時存 localStorage＋sessionStorage，另留模組層記憶體畫面供 React 重掛；`getState` 的掃描與整合改背景跑（防重入＋排隊補跑），跑完 notifyClients 補畫面。掛載紀錄加 source（memory/snapshot/none）供日後對照。

## 合併 Codex 版＋手填 key 直連（2026-12-20）
- 背景：爸爸請 Codex 改善工作室並上傳 GitHub repo Jayniwang654/ai-chat-studio（commit f61a892「精簡 AI 協作流程並完善本機預覽」），小米審查後爸爸選擇「合併修正後更新，改用 Codex 的手填 key 直連」。
- 收 Codex 改善：伺服器依序派工引擎（advanceSequence/resumeSequence/租約、controlSequence 重試/跳過/停止）、中轉回報 attempt 防過期、清空世代保護（room_epoch）、歷史分頁（loadMessagesBefore）＋匯出分頁（exportRoomPage）、一鍵流程強化（analyze/research/plan 階段、AI 擬稿 draftWorkflowStage(s)、提案編輯、stopWorkflow）、群聊意圖模組（group-chat-intent）、辯論設定面板。排除 preview.html、preview-runtime/、.gitignore 等本機預覽檔案；清掉檔案 BOM。schema 與既有 migration 未動（僅新增 0017 更新 access_note 文字），聊天/成員資料保留。
- 保留本機「工作室開門中」閃爍修復（Codex 舊版底弄丟的）：快照 sessionStorage+localStorage 雙存、快照瘦身（80 則/截短）、模組層記憶體畫面、快照房間不符照樣先顯示（切房間擋板豁免快照期間）、掛載來源紀錄（成員名單底部）、伺服器 getState 背景維護 runStateMaintenance（逾時掃描+整合+派工續跑不擋載入，不 await refreshHousekeeping/resumeSequence）。
- API 直連改 Codex 手填 key（credentials.ts/providers.ts）：成員設定填供應商+模型+key，伺服器直接 fetch 供應商固定端點；key 只存伺服器程序記憶體、不寫資料庫、重啟需重填（介面與未填 key 提示明示，狀態燈顯示「未填 key」），模型名/供應商存 meta api_config。環境變數備援已移除（伺服器驗證不准讀 process）。API 中轉卡重送也走伺服器 directReply，不再派小米 agent 拿 key；spawnAgentRelay 只負責網頁中轉。實測（沙盒）：未填 key 回清楚提示；填假 key+gemini-2.5-flash 後 runTurn/retryRelay 回「API 回傳 HTTP 400」——伺服器對外 fetch 可行、已連到 Google 端點被拒，真 key 需爸爸在成員設定填入。
- 稱謂改回「爸爸」（作者名、人設、提示詞、歡迎訊息）；清空開新聊天標記改回全域 fresh_chat_pending:<memberId>（清任一房、所有外部 AI 下次首送開新聊天），不用 Codex 依房間標記。
- 規則不退步：成員維持小米/GPT/Claude/Gemini/Groq（不加回 Grok/千問/豆包/DeepSeek）、預設只有小米回、提到其他 AI 由小米判斷邀請、點名平行送出、草稿即打即存、一鍵流程先填任務才規劃（移除 Codex 輸入框有字就直接規劃的分支）。

## Key 長期保存＋模型自動偵測（2026-12-20）
- 爸爸回報：key 不要每次編輯重填、模型應由小米偵測填好；截圖 Groq 模型 openai/gpt-oss-120b 已填、key 欄有圓點卻警告未填且存不了。
- 儲存 bug 根源：saveMember 的 apiConfig.model 驗證 regex 不允許斜線，openai/gpt-oss-120b 被擋，錯誤訊息又只顯示在面板後面的通知；警告則是因尚未儲存成功、apiKeyConfigured 仍為 false。修法：模型名允許斜線/冒號（providers 直連檢查同步），儲存成功/失敗訊息顯示在編輯面板內，key 欄已輸入時不再顯示未填警告。
- Key 長期保存（爸爸明確要求，取代只存記憶體）：key 與供應商/模型存工作室資料庫 meta api_config:<id>，loadMembers 還原到程序快取；key 留空＝保留原 key，只有輸入新 key 或勾清除才變更；永不回傳前端明文（只給 apiKeyConfigured）、不進聊天訊息/匯出檔。介面誠實說明保存方式與風險（能存取工作室資料庫者能讀到，建議免費 key）。
- 模型自動偵測：填新 key 或模型空白儲存時，伺服器查供應商 models API（Gemini/Groq/OpenAI/Anthropic 固定端點）挑最強聊天模型（Groq 優先 openai/gpt-oss-120b、Gemini 優先 gemini-2.5-flash 或更新 flash/pro，排除語音/防護/嵌入類）；編輯畫面有「自動偵測」鈕與目前模型顯示，偵測失敗寫明原因（HTTP 狀態）才手填，不擋儲存。直連前模型空白也會自動偵測並保存。

## 派送原子認領＋OpenRouter＋捲動不硬拉（2026-12-20）
- 背景：爸爸問辯論流暢度、要小米判斷結論是否修繕、新增成員供應商沒有 OpenRouter、滑上去看舊訊息被新訊息強制拉到底。小米判斷只採辯論結論的「派送競爭條件修正」，不拆 actions.ts、不清版控。
- A 原子認領：`dispatchRelay` 認領改條件更新（id＋authorKind=relay＋relayAttempts 一致＋relayStatus in queued/pending）＋returning，認領失敗直接返回目前狀態不派送；依序輪次（非平行網頁中轉）先拿同房間派送租約 `relay_dispatch_lock:<roomId>`（meta 條件寫入、60 秒過期接手）再做 busy 檢查與認領，關掉同房間兩張 queued 卡同時派送的窗口；排隊標記、提示詞重組寫入、失敗標記全改條件更新不覆蓋別人狀態。平行送出與 API 直連不拿租約、行為不變。`runStateMaintenance` 背景補派排隊卡，租約持有者掛掉也不卡死。
- B OpenRouter：供應商清單加 openrouter（https://openrouter.ai/api/v1，OpenAI 相容 chat completions＋models 偵測），key 長期保存同其他供應商；模型偵測以 models API 實際清單評分、優先 :free 免費模型（家族強度＋參數量、~ 別名與小模型扣分），無免費才用付費備援順序。爸爸已新增的 OpenRouter 成員（原被迫選 openai、無 key 無模型）開編輯時自動選好 OpenRouter，填 key 儲存即可。自訂 OpenAI 相容端點（自填 base URL）不加：任意 URL 讓伺服器 fetch 有 SSRF 風險（打內網/雲端 metadata），端點維持固定清單，要接新供應商加進清單。
- C 捲動：貼底門檻 140px 降為 96px；新訊息決策改 layout effect 依尾巴訊息 id 判斷——切房間/初次載入/爸爸自己送的/本來貼底才捲到底，往上翻看時位置不動、累計未讀並顯示「有新訊息 ↓」按鈕（點了平滑捲底、自己捲回底部自動清）；中轉卡變正式回覆也算新內容；思考中指示與狀態刷新不拉畫面。

## OpenRouter 429 自動換模型（2026-12-20）
- 爸爸實測 OpenRouter 成員回「API 回傳 HTTP 429」：自動偵測挑的 z-ai/glm-5.3:free 是熱門免費模型，上游限流，不是 key 錯。
- directReply 改為：429/404/400/502/503 時自動從供應商 models 清單依強弱排名換下一個模型重試（最多 4 個備援，免費模型只換免費、不默默改付費），成功回傳實際模型，actions 保存為成員新模型（meta api_config）並在中轉事件註明原模型限流自動換；全部備援都 429 才失敗，訊息寫明「免費模型限流中…不是 key 錯，稍後再試或換模型」。401/403 訊息註明 key 可能無效。OpenRouter 包在 200 的 error 欄位也照狀態碼處理。
- 自動偵測（OpenRouter）改為實際 ping 前 3 名候選（極小請求），挑第一個真的能用的定案；ping 遇 401/403 如實報 key 問題，全限流則先定案第一名靠直連自動換模型兜底。

## 座位選擇保持（2026-12-20）
- 爸爸回報：每次發言後 AI 成員選項都跳回小米，要保持上次選的。根源：送出完成後寫死 `setSelected([host])`（舊規則「本輪指定只用一次」）。
- 修法：拿掉送出後重置，選誰就連續送誰，直到爸爸自己改選；@點名/全體只影響該則、不改座位選擇。選擇本來就分房間存 localStorage（roomSelections），重載/切房間/背景刷新都記住；只有選的那位被移除/停用才退回小米並跳提示。本輪標籤與輸入框 placeholder 改顯示目前選的對象。

## 訊息依實際傳達順序排序（2026-12-20）
- 爸爸回報：GPT/Claude 中轉最慢，但訊息排在最上面（卡片建立最早、回覆最晚到）。要求以實際傳達給他的順序排序。
- 修法：messages 加 `delivered_at`（migration 0018），回覆到達（submitRelayReply/API 直連填回）與失敗定案時寫入，重送/排隊清回 null；舊訊息以 relay_events「已取回回覆/中轉失敗」事件時間回填，無事件者以 created_at 計。排序鍵（等待旗標, coalesce(delivered_at, created_at), id）：已到達誰先回誰在上，等待中的中轉卡一律排最底部等待區，到達時移到底部到達位置。辯論/群聊依序接棒到達順序=發言順序，不亂；平行點名誰先回誰先排。
- loadMessages（最新 300）、loadMessagesBefore、exportRoomPage 全改傳達順序，分頁游標改（等待旗標, 傳達時間, id）三元組嚴格比較，同毫秒不漏不重。前端合併歷史後用同一 comparator 排序，顯示時間改傳達時間；未讀/捲動判斷改以「新到達 id」為準（慢回覆 id 小但到達晚也算新訊息，載入較早紀錄不誤算）。
