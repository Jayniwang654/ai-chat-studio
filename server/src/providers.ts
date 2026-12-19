import { z } from "zod";

import { memberCredential } from "./credentials";
const openAiReply = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string().nullable() }) })),
});
const anthropicReply = z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })) });
const geminiReply = z.object({
  candidates: z.array(z.object({ content: z.object({ parts: z.array(z.object({ text: z.string().optional() })) }) })).optional(),
});

// Only fixed provider endpoints receive keys. Models and keys are server settings.
export async function directReply(memberId: number, name: string, prompt: string): Promise<string> {
  const { provider, key, model } = memberCredential(memberId, name);
  if (!provider) throw new Error("此成員尚未設定 API 供應商");
  const prefix = provider.toUpperCase();
  if (!key || !model || !/^[a-zA-Z0-9._-]+$/.test(model)) {
    throw new Error("請在成員設定填入 API 金鑰和模型，或設定 " + prefix + "_API_KEY 和 " + prefix + "_MODEL");
  }
  let url: string;
  let headers: Record<string, string> = { "content-type": "application/json" };
  let body: unknown;
  if (provider === "gemini") {
    url = "https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent";
    headers["x-goog-api-key"] = key;
    body = { contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: 2048 } };
  } else if (provider === "anthropic") {
    url = "https://api.anthropic.com/v1/messages";
    headers["x-api-key"] = key;
    headers["anthropic-version"] = "2023-06-01";
    body = { model, max_tokens: 2048, messages: [{ role: "user", content: prompt }] };
  } else {
    url = provider === "groq" ? "https://api.groq.com/openai/v1/chat/completions" : "https://api.openai.com/v1/chat/completions";
    headers.authorization = "Bearer " + key;
    body = { model, messages: [{ role: "user", content: prompt }], ...(provider === "groq" ? { max_tokens: 2048 } : { max_completion_tokens: 2048 }) };
  }
  let response: Response;
  try {
    response = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(90_000) });
  } catch {
    throw new Error("API 連線失敗或逾時");
  }
  if (!response.ok) throw new Error("API 回傳 HTTP " + response.status);
  let data: unknown;
  try { data = await response.json(); } catch { throw new Error("API 回傳格式錯誤"); }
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
