import { z } from "@hatch/space-sdk";

import { memberCredential, type ApiProvider } from "./credentials";
const openAiReply = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string().nullable() }) })),
});
const anthropicReply = z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })) });
const geminiReply = z.object({
  candidates: z.array(z.object({ content: z.object({ parts: z.array(z.object({ text: z.string().optional() })) }) })).optional(),
});

// 供應商 HTTP 錯誤帶狀態碼：429（免費模型限流）/404（模型下架）/5xx
// （上游塞車）是「換個模型可能就好」，directReply 據此自動換模型重試；
// 401/403 是 key 的問題，換模型沒用，直接如實報。
class ProviderHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
const FALLBACK_STATUSES = new Set([429, 404, 400, 502, 503]);

function httpErrorMessage(status: number): string {
  if (status === 401 || status === 403) return `API 回傳 HTTP ${status}（key 可能無效或已失效，請到成員設定重新貼上 key）`;
  if (status === 402) return "API 回傳 HTTP 402（額度不足）";
  if (status === 429) return "API 限流中（HTTP 429），稍後再試";
  return "API 回傳 HTTP " + status;
}

// 單次呼叫供應商（固定端點）；key 是爸爸在成員設定填一次、長期保存在
// 工作室資料庫的。端點寫死，不開放自填 base URL：任意 URL 會讓伺服器
// 被拿去打內網（SSRF），要接新供應商就加進這裡的固定清單。
async function callProvider(
  provider: ApiProvider, key: string, model: string, prompt: string,
  maxTokens = 2048, timeoutMs = 90_000,
): Promise<string> {
  let url: string;
  const headers: Record<string, string> = { "content-type": "application/json" };
  let body: unknown;
  if (provider === "gemini") {
    url = "https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent";
    headers["x-goog-api-key"] = key;
    body = { contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: maxTokens } };
  } else if (provider === "anthropic") {
    url = "https://api.anthropic.com/v1/messages";
    headers["x-api-key"] = key;
    headers["anthropic-version"] = "2023-06-01";
    body = { model, max_tokens: maxTokens, messages: [{ role: "user", content: prompt }] };
  } else {
    // OpenAI 相容三家：Groq / OpenAI / OpenRouter（一把 key 用多家模型）。
    url = provider === "groq"
      ? "https://api.groq.com/openai/v1/chat/completions"
      : provider === "openrouter"
        ? "https://openrouter.ai/api/v1/chat/completions"
        : "https://api.openai.com/v1/chat/completions";
    headers.authorization = "Bearer " + key;
    body = { model, messages: [{ role: "user", content: prompt }], ...(provider === "openai" ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }) };
  }
  let response: Response;
  try {
    response = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new Error("API 連線失敗或逾時");
  }
  if (!response.ok) throw new ProviderHttpError(response.status, httpErrorMessage(response.status));
  let data: unknown;
  try { data = await response.json(); } catch { throw new Error("API 回傳格式錯誤"); }
  // OpenRouter 上游失敗有時包在 200 的 error 欄位裡，照狀態碼處理
  const embedded = z.object({ error: z.object({ code: z.number().optional(), message: z.string().optional() }).optional() }).safeParse(data);
  if (embedded.success && embedded.data.error && (embedded.data.error.code || embedded.data.error.message)) {
    const code = embedded.data.error.code ?? 502;
    throw new ProviderHttpError(code, httpErrorMessage(code));
  }
  const stopInfo = z.object({
    choices: z.array(z.object({ finish_reason: z.string().nullable().optional() })).optional(),
    stop_reason: z.string().nullable().optional(),
    candidates: z.array(z.object({ finishReason: z.string().optional() })).optional(),
  }).safeParse(data);
  if (stopInfo.success) {
    const reasons = [stopInfo.data.stop_reason, ...(stopInfo.data.choices ?? []).map(c => c.finish_reason),
      ...(stopInfo.data.candidates ?? []).map(c => c.finishReason)];
    if (reasons.some(r => r && /^(length|max_tokens|max_output_tokens)$/i.test(r)))
      throw new Error("API 回覆達長度上限，請將任務分段後重試");
    if (reasons.some(r => r && /^(content_filter|safety|blocked)$/i.test(r)))
      throw new Error("API 未完成回覆，請檢查供應商回報");
  }
  let text = "";
  if (provider === "gemini") {
    const parsed = geminiReply.safeParse(data);
    if (parsed.success) text = parsed.data.candidates?.[0]?.content.parts.map(p => p.text ?? "").join("") ?? "";
  } else if (provider === "anthropic") {
    const parsed = anthropicReply.safeParse(data);
    if (parsed.success) text = parsed.data.content.filter(p => p.type === "text").map(p => p.text ?? "").join("");
  } else {
    const parsed = openAiReply.safeParse(data);
    if (parsed.success) text = parsed.data.choices[0]?.message.content ?? "";
  }
  if (!text.trim()) throw new Error("API 未提供文字回覆");
  return text.trim();
}

// switchedFromStatus：觸發換模型的首呼叫狀態碼（沒換模型為 null），
// actions 寫中轉事件時如實標示，不把 404/503 說成限流。
export type DirectReplyResult = { text: string; model: string; previousModel: string; switchedFromStatus: number | null };

// 伺服器直接 fetch 固定供應商端點。免費模型限流（429）或下架（404）時
// 爸爸不用自己換模型：自動從供應商清單挑下一個模型重試（至少試 3 個
// 備援），成功回傳實際用的模型，actions 會保存成該成員的新模型，下次
// 直接用可用的那個。免費模型只換免費的，絕不默默改用付費模型花錢。
export async function directReply(memberId: number, name: string, prompt: string): Promise<DirectReplyResult> {
  const { provider, key, model } = memberCredential(memberId, name);
  if (!provider) throw new Error("此成員尚未設定 API 供應商");
  if (!key || !model || !/^[a-zA-Z0-9._\/:~-]+$/.test(model)) {
    throw new Error(
      "尚未填 " + name + " 的 API key：請開成員名單、編輯 " + name +
      "，貼上 key 儲存一次就長期保存，模型會自動偵測，不用自己記",
    );
  }
  try {
    const text = await callProvider(provider, key, model, prompt);
    return { text, model, previousModel: model, switchedFromStatus: null };
  } catch (error) {
    if (!(error instanceof ProviderHttpError) || !FALLBACK_STATUSES.has(error.status)) throw error;
    const firstStatus = error.status;
    // 每次嘗試（首呼叫＋每個備援）的狀態碼都記下來：最終訊息如實彙總，
    // 混合 429/404/503 不能誤報成「全部都回 429 限流」。
    const attemptStatuses: number[] = [firstStatus];
    let candidates: string[] = [];
    try {
      const ids = await listModels(provider, key);
      candidates = rankedModels(provider, ids).filter((id) => id !== model);
      // 目前用免費模型就只換免費的，不默默改付費
      if (model.endsWith(":free")) candidates = candidates.filter((id) => id.endsWith(":free"));
    } catch {
      // 清單抓不到（供應商塞車時 models 也可能失敗）：用內建備援清單照樣
      // 試，不要直接放棄。免費模型只試免費的（清單以實際 models 為準，
      // 這裡只是清單失敗時的保底，可能已有下架的，404 會自動跳下一個）。
      candidates = (provider === "openrouter" && model.endsWith(":free")
        ? OPENROUTER_FREE_FALLBACK
        : MODEL_PREFERENCE[provider]
      ).filter((id) => id !== model && (!model.endsWith(":free") || id.endsWith(":free")));
    }
    candidates = candidates.slice(0, 4);
    let tried = 0;
    for (const candidate of candidates) {
      tried += 1;
      try {
        const text = await callProvider(provider, key, candidate, prompt, 2048, 60_000);
        return { text, model: candidate, previousModel: model, switchedFromStatus: firstStatus };
      } catch (fallbackError) {
        if (fallbackError instanceof ProviderHttpError && FALLBACK_STATUSES.has(fallbackError.status)) {
          attemptStatuses.push(fallbackError.status);
          continue;
        }
        // 備援途中遇到換模型救不了的錯誤（401/403 key 問題、402 額度
        // 不足、其他非 FALLBACK 狀態或連線失敗）：立即停止換模型（行為
        // 不變），但訊息要保留完整嘗試紀錄，不能只剩最後一個錯誤、
        // 把先前的 429/404 吞掉。
        const free = model.endsWith(":free") || provider === "openrouter";
        if (fallbackError instanceof ProviderHttpError) {
          attemptStatuses.push(fallbackError.status);
          const reason = fallbackError.status === 401 || fallbackError.status === 403
            ? "key 可能無效或已失效，請到成員設定重新貼上 key"
            : fallbackError.status === 402
              ? "額度不足"
              : "換模型也救不了，稍後再試，或到成員設定換模型";
          throw new Error(
            `已自動換 ${tried} 個${free ? "免費" : ""}模型重試（HTTP ${attemptStatuses.join("、")}），` +
            `遇到 HTTP ${fallbackError.status} 已停止換模型：${reason}`,
          );
        }
        throw new Error(
          `已自動換 ${tried} 個${free ? "免費" : ""}模型重試（先前嘗試 HTTP ${attemptStatuses.join("、")}）後失敗：` +
          (fallbackError instanceof Error ? fallbackError.message : "API 呼叫失敗"),
        );
      }
    }
    const free = model.endsWith(":free") || provider === "openrouter";
    const statusList = attemptStatuses.join("、");
    if (attemptStatuses.every((status) => status === 429)) {
      // 全部嘗試真的都回 429，才可以說「都回 429 限流」
      throw new Error(
        free
          ? tried > 0
            ? `免費模型限流中：已自動換 ${tried} 個免費模型重試都回 429（不是 key 錯，是免費額度/上游塞車），稍後再試，或到成員設定換模型`
            : "免費模型限流中（HTTP 429，不是 key 錯，是免費額度/上游塞車），稍後再試，或到成員設定換模型"
          : tried > 0
            ? `API 限流中（HTTP 429）：已自動換 ${tried} 個模型重試仍被限流，稍後再試`
            : "API 限流中（HTTP 429），稍後再試",
      );
    }
    // 混合錯誤（如 429→404→503）或全非 429：逐一列出實際狀態碼，
    // 不誤報成全部限流；走到這裡的都是 FALLBACK 狀態，不是 key 的問題
    // （401/403/402 在首呼叫或備援途中就已停手並附完整嘗試紀錄拋出）。
    const hasRateLimit = attemptStatuses.includes(429);
    throw new Error(
      tried > 0
        ? `已自動換 ${tried} 個${free ? "免費" : ""}模型重試仍失敗（HTTP ${statusList}）：${hasRateLimit ? "含限流（429）與上游/模型問題" : "上游/模型問題"}，不是 key 錯，稍後再試，或到成員設定換模型`
        : `API 回傳 HTTP ${firstStatus}：上游/模型問題，不是 key 錯，稍後再試，或到成員設定換模型`,
    );
  }
}

// 模型自動偵測：用爸爸填的 key 查供應商模型清單，挑最強聊天模型，
// 爸爸不用自己記模型名。偵測失敗丟出原因（HTTP 狀態），介面才讓他手填。
const MODEL_PREFERENCE: Record<ApiProvider, string[]> = {
  groq: ["openai/gpt-oss-120b", "qwen/qwen3.8-27b", "openai/gpt-oss-20b", "llama-3.3-70b-versatile"],
  gemini: ["gemini-2.5-flash", "gemini-2.5-pro"],
  openai: ["gpt-5", "gpt-4.1", "gpt-4o"],
  anthropic: ["claude-sonnet-4-5", "claude-sonnet-4-0", "claude-3-7-sonnet-latest"],
  // OpenRouter 清單變動快，不寫死單一型號：偵測時以 models API 實際
  // 清單評分（見 rankedOpenRouterModels），這裡只是無免費模型時的付費備援順序。
  openrouter: ["deepseek/deepseek-chat", "qwen/qwen3-coder", "meta-llama/llama-3.3-70b-instruct"],
};
const NOT_CHAT = /whisper|tts|guard|embed|orpheus|playai|image|audio|moderation|rerank|toolcall/i;
// models 清單抓不到時的保底免費備援（2026-12-20 實際清單中相對不熱門的強模型）
const OPENROUTER_FREE_FALLBACK = [
  "nvidia/nemotron-3-ultra-550b-a55b:free",
  "google/gemma-4-31b-it:free",
  "z-ai/glm-5.3:free",
  "prime-intellect/intellect-4:free",
];

// OpenRouter 排名：爸爸是免費帳號，優先 :free 模型（不花錢），同為免費
// 再依家族強度評分；清單以 models API 實際回傳為準，不假設某型號還在。
// ~ 開頭是會漂移的別名（如 ~z-ai/glm-latest），扣分避開，免得今天挑的
// 明天默默換成別的模型。
function rankedOpenRouterModels(ids: string[]): string[] {
  const chat = ids.filter((id) => id && !NOT_CHAT.test(id));
  if (!chat.length) return [];
  const score = (id: string): number => {
    const s = id.toLowerCase();
    let v = 0;
    if (/glm/.test(s)) v += 90;
    else if (/deepseek/.test(s)) v += 85;
    else if (/qwen/.test(s) && /(coder|max|235b|72b|32b)/.test(s)) v += 80;
    else if (/nemotron/.test(s) && /ultra/.test(s)) v += 78;
    else if (/llama/.test(s) && /(405b|70b)/.test(s)) v += 75;
    else if (/qwen/.test(s)) v += 65;
    else if (/nemotron/.test(s) && /super/.test(s)) v += 60;
    else if (/gemma/.test(s)) v += 55;
    else if (/intellect/.test(s)) v += 50;
    else if (/nemotron/.test(s)) v += 45;
    else if (/flint/.test(s)) v += 40;
    else v += 30;
    const size = s.match(/(\d+(?:\.\d+)?)b(?![a-z0-9])/);
    if (size) v += Math.min(Number(size[1]) / 10, 12);
    if (/(nano|mini|lite|tiny|1\.7b|3b|7b|8b)/.test(s)) v -= 25;
    if (s.startsWith("~")) v -= 35;
    return v;
  };
  const free = chat.filter((id) => id.endsWith(":free")).sort((a, b) => score(b) - score(a));
  if (free.length) return free;
  const preferred: string[] = [];
  for (const want of MODEL_PREFERENCE.openrouter) {
    const hit = chat.find((id) => id === want || id.startsWith(want + "-") || id.startsWith(want + ":"));
    if (hit && !preferred.includes(hit)) preferred.push(hit);
  }
  const rest = chat.filter((id) => !preferred.includes(id)).sort((a, b) => score(b) - score(a));
  return [...preferred, ...rest];
}

// 依強弱排名的候選清單：自動偵測挑第一個，限流換模型依序往下試。
export function rankedModels(provider: ApiProvider, ids: string[]): string[] {
  if (provider === "openrouter") return rankedOpenRouterModels(ids);
  const chat = ids.filter((id) => id && !NOT_CHAT.test(id));
  const ranked: string[] = [];
  for (const preferred of MODEL_PREFERENCE[provider]) {
    const hit = chat.find((id) => id === preferred || id.startsWith(preferred + "-") || id.startsWith(preferred + ":"));
    if (hit && !ranked.includes(hit)) ranked.push(hit);
  }
  if (provider === "gemini") {
    // 更新的 flash/pro：版本高優先、flash 先於 pro、lite/preview 靠後
    const scored = chat
      .map((id) => {
        const m = id.match(/^gemini-(\d+(?:\.\d+)?)-(flash|pro)/);
        if (!m) return null;
        const score = Number(m[1]) * 10 + (m[2] === "flash" ? 2 : 1)
          - (/lite/.test(id) ? 5 : 0) - (/preview|exp/.test(id) ? 3 : 0);
        return { id, score };
      })
      .filter((x): x is { id: string; score: number } => x !== null)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.id);
    for (const id of scored) if (!ranked.includes(id)) ranked.push(id);
  }
  for (const id of chat) if (!ranked.includes(id)) ranked.push(id);
  return ranked;
}

export function pickBestModel(provider: ApiProvider, ids: string[]): string | null {
  return rankedModels(provider, ids)[0] ?? null;
}

async function listModels(provider: ApiProvider, key: string): Promise<string[]> {
  let url: string;
  const headers: Record<string, string> = {};
  if (provider === "gemini") {
    url = "https://generativelanguage.googleapis.com/v1beta/models?pageSize=200";
    headers["x-goog-api-key"] = key;
  } else if (provider === "anthropic") {
    url = "https://api.anthropic.com/v1/models?limit=100";
    headers["x-api-key"] = key;
    headers["anthropic-version"] = "2023-06-01";
  } else {
    url = provider === "groq"
      ? "https://api.groq.com/openai/v1/models"
      : provider === "openrouter"
        ? "https://openrouter.ai/api/v1/models"
        : "https://api.openai.com/v1/models";
    headers.authorization = "Bearer " + key;
  }
  let response: Response;
  try {
    response = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(30_000) });
  } catch {
    throw new Error("連不到供應商模型清單（網路失敗或逾時）");
  }
  if (!response.ok) throw new Error("供應商模型清單回傳 HTTP " + response.status + "（key 可能無效）");
  let data: unknown;
  try { data = await response.json(); } catch { throw new Error("供應商模型清單格式錯誤"); }
  if (provider === "gemini") {
    const parsed = z.object({
      models: z.array(z.object({
        name: z.string(),
        supportedGenerationMethods: z.array(z.string()).optional(),
      })).optional(),
    }).safeParse(data);
    if (parsed.success) {
      return (parsed.data.models ?? [])
        .filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes("generateContent"))
        .map((m) => m.name.replace(/^models\//, ""));
    }
    return [];
  }
  const parsed = z.object({ data: z.array(z.object({ id: z.string() })).optional() }).safeParse(data);
  return parsed.success ? (parsed.data.data ?? []).map((m) => m.id) : [];
}

export async function detectBestModel(provider: ApiProvider, key: string): Promise<string> {
  const ids = await listModels(provider, key);
  const candidates = rankedModels(provider, ids);
  const best = candidates[0];
  if (!best) throw new Error("供應商清單裡找不到可用聊天模型");
  if (provider !== "openrouter") return best;
  // OpenRouter 最強的免費模型通常也最熱門、最容易 429：偵測時實際 ping
  // 前幾名（極小請求），挑第一個真的能用的再定案，不要挑了才發現限流。
  // ping 收到 401/403 是 key 問題，如實報錯；網路失敗無法驗證就用第一名，
  // 之後直連限流還有自動換模型兜底。
  for (const candidate of candidates.slice(0, 3)) {
    try {
      await callProvider(provider, key, candidate, "只回覆 OK", 16, 30_000);
      return candidate;
    } catch (error) {
      if (error instanceof ProviderHttpError) {
        if (error.status === 401 || error.status === 403) throw error;
        if (FALLBACK_STATUSES.has(error.status)) continue;
        return candidate;
      }
      // 回覆達長度上限/無文字等非 HTTP 錯誤表示模型有回應、可用
      if (error instanceof Error && /長度上限|未提供文字/.test(error.message)) return candidate;
      return best;
    }
  }
  // 前幾名都在限流：先定案第一名，直連時自動換模型會再往下試
  return best;
}
