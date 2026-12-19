# AI 聊天工作室：協作改良版

這是從 GitHub main 建立的本機修改副本。原專案的 Hatch TypeScript Space SDK 仍是執行所需的平台依賴。

## 先看互動成果

### 完整介面本機預覽

開啟 http://127.0.0.1:4178/ 。這個預覽使用專案的 React 介面、伺服器操作與本機 SQLite；房間、成員、討論、辯論、分工、Race、一鍵流程與匯出可操作。推理和外部 API／網頁中轉使用本機模擬，不會呼叫真實 AI。

若服務已停止，請在專案目錄執行 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\preview-runtime\start-preview.ps1`。

首次安裝需要 Node.js 26 與 npm。在專案目錄執行：

```powershell
npm install --prefix .\preview-runtime --no-save --no-package-lock --ignore-scripts react@19.2.5 react-dom@19.2.5 @tanstack/react-query@5.100.10 drizzle-orm@0.45.2 zod@4.4.3 lucide-react vite@7 @tailwindcss/vite@4 tailwindcss@4.1.13 tailwindcss-safe-area@1.3.0
```

本機預覽資料存於 `preview-runtime/preview.sqlite`。原本的 `preview.html` 是較早的簡化示意頁。

### 簡化示意

直接用瀏覽器開啟 [preview.html](preview.html)。按「開始範例任務」，可觀察 GPT → Claude → Gemini → 小米依序完成。生成期間可模擬失敗、重試、跳過、清空及遲到回覆，並切換房間。此頁使用本機模擬資料，不連線至 AI，也不代表 Hatch 已完成整合驗收。

## 程式修改

- 一般聊天中需要依序的多人輪次由伺服器保存進度，收到前一棒成果後再開始下一棒。畫面可重試、跳過或停止。
- 中轉回報帶派送次數，伺服器以訊息狀態及次數拒絕過期回報。重試次數沿用既有資料欄位。
- 清空時更新房間世代，推理完成前檢查世代；開新聊天標記改為依房間與成員保存。
- API 席位改由伺服器直接呼叫固定供應商端點。網頁席位仍使用平台代理中轉。

## 設定 API 席位

在「成員 → 編輯／新增 → API 直連」選擇供應商，填入模型名稱與 API 金鑰，再儲存成員。透過表單輸入的金鑰只保存在目前伺服器程序記憶體，不會寫入資料庫；程序重啟或改用其他伺服器程序後可能需要重新輸入。編輯時留空會沿用同一供應商目前可取得的金鑰。若要持續使用，請設定所選供應商對應的伺服器環境變數。此本機預覽使用模擬 API，請填假金鑰。

也可由伺服器環境變數提供金鑰與模型：

請勿把金鑰貼進聊天室或提交至 Git。

| 成員名稱 | 伺服器環境變數 |
| --- | --- |
| GPT 或 ChatGPT | OPENAI_API_KEY、OPENAI_MODEL |
| Claude | ANTHROPIC_API_KEY、ANTHROPIC_MODEL |
| Gemini | GEMINI_API_KEY、GEMINI_MODEL |
| Groq | GROQ_API_KEY、GROQ_MODEL |

在成員面板選擇「API 直連」。模型名稱由你可使用的供應商帳號決定；各服務的 API 額度與網頁帳號分開。未設定時會回報缺少設定。若 Hatch 不支援安全環境變數，需先由平台提供安全的伺服器設定方式，才能使用直連。

## 執行與限制

請依 Hatch 平台的 web-artifact 流程匯入並發布。package.json 內含平台本機套件路徑，無法保證在一般電腦直接安裝。既有中轉卡的舊代理回報格式缺少 attempt，需重新派送。隔離本機預覽已操作驗收主要聊天流程，並通過隔離工作流程查驗、TypeScript 檢查（使用自製 Hatch SDK 型別替身）及差異格式檢查。清空與使用者訊息、內建推理、API 直連回覆寫入之間使用單一條件 INSERT；隔離測試刻意暫停在寫入前清空，確認舊訊息不會復現。尚未在 Hatch 平台部署，也未呼叫真實供應商；正式 SDK 相容性、網頁中轉代理及模型回覆品質仍需平台驗收。
