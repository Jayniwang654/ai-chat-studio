// directReply 重試流程模擬測試：mock fetch，不打真供應商。
// 跑法：bun test server/src/providers.test.ts
import { describe, expect, test } from "bun:test";

import { configureMemberCredential } from "./credentials";
import { directReply } from "./providers";

let chatQueue: number[] = [];
let modelIds: string[] = [];
let chatModels: string[] = [];
let modelsCalls = 0;

globalThis.fetch = (async (url: string, init?: { body?: string }) => {
  if (String(url).endsWith("/models")) {
    modelsCalls += 1;
    return new Response(JSON.stringify({ data: modelIds.map((id) => ({ id })) }), { status: 200 });
  }
  const body = JSON.parse(init?.body ?? "{}") as { model: string };
  chatModels.push(body.model);
  const status = chatQueue.shift() ?? 500;
  if (status === 200) {
    return new Response(JSON.stringify({ choices: [{ message: { content: "OK 回覆" } }] }), { status: 200 });
  }
  return new Response(JSON.stringify({ error: { message: "mock" } }), { status });
}) as typeof fetch;

const MEMBER = 99;
const THREE_FREE = ["z-ai/glm-5.3:free", "google/gemma-4-31b-it:free", "nvidia/nemotron-3-ultra-550b-a55b:free"];

function setup(queue: number[], ids: string[], model = "z-ai/glm-5.3:free") {
  chatQueue = [...queue];
  modelIds = ids;
  chatModels = [];
  modelsCalls = 0;
  configureMemberCredential(MEMBER, { provider: "openrouter", model, key: "sk-test" });
}

async function errorMessage(): Promise<string> {
  try {
    await directReply(MEMBER, "OpenRouter", "hi");
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("預期 directReply 拋錯，但它成功了");
}

describe("directReply 換模型重試彙總", () => {
  test("混合錯誤 429→404→503：列出全部狀態碼，不誤報都回 429", async () => {
    setup([429, 404, 503], THREE_FREE);
    const msg = await errorMessage();
    expect(msg).toContain("HTTP 429、404、503");
    expect(msg).not.toContain("都回 429");
    expect(msg).toContain("含限流");
    expect(msg).toContain("不是 key 錯");
    expect(msg).toContain("換 2 個免費模型");
  });

  test("全部 429：才寫都回 429 限流", async () => {
    setup([429, 429, 429], THREE_FREE);
    const msg = await errorMessage();
    expect(msg).toContain("免費模型限流中");
    expect(msg).toContain("都回 429");
  });

  test("429 後換模型成功：回傳新模型與觸發狀態碼", async () => {
    setup([429, 200], THREE_FREE);
    const ok = await directReply(MEMBER, "OpenRouter", "hi");
    expect(ok.text).toBe("OK 回覆");
    expect(ok.model).not.toBe(ok.previousModel);
    expect(ok.model.endsWith(":free")).toBe(true);
    expect(ok.switchedFromStatus).toBe(429);
  });

  test("429→404→401 中途停手：訊息含完整嘗試清單與 key 提示", async () => {
    setup([429, 404, 401], THREE_FREE);
    const msg = await errorMessage();
    expect(msg).toContain("HTTP 429、404、401");
    expect(msg).toContain("已停止換模型");
    expect(msg).toContain("key 可能無效");
    expect(chatModels.length).toBe(3);
  });

  test("429→402 中途停手：訊息含完整嘗試清單與額度不足", async () => {
    setup([429, 402], THREE_FREE);
    const msg = await errorMessage();
    expect(msg).toContain("HTTP 429、402");
    expect(msg).toContain("已停止換模型");
    expect(msg).toContain("額度不足");
    expect(chatModels.length).toBe(2);
  });

  test("429→403 中途停手：訊息含完整嘗試清單", async () => {
    setup([429, 403], THREE_FREE);
    const msg = await errorMessage();
    expect(msg).toContain("HTTP 429、403");
    expect(msg).toContain("key 可能無效");
    expect(chatModels.length).toBe(2);
  });

  test("首呼叫 401/403/402：不換模型、不查清單", async () => {
    for (const status of [401, 403, 402]) {
      setup([status], THREE_FREE);
      const msg = await errorMessage();
      expect(msg).toContain(String(status));
      expect(chatModels.length).toBe(1);
      expect(modelsCalls).toBe(0);
    }
  });

  test("免費模型只換免費，不試付費模型", async () => {
    setup([429, 429, 429, 429, 429, 429], [...THREE_FREE, "deepseek/deepseek-chat", "openai/gpt-5"]);
    await errorMessage();
    expect(chatModels.every((m) => m.endsWith(":free"))).toBe(true);
  });

  test("備援上限 4 個；全 503 不提限流", async () => {
    setup(Array(10).fill(503), ["z-ai/glm-5.3:free", "a/m1:free", "b/m2:free", "c/m3:free", "d/m4:free", "e/m5:free", "f/m6:free"]);
    const msg = await errorMessage();
    expect(chatModels.length).toBe(5);
    expect(msg).toContain("換 4 個免費模型");
    expect(msg).toContain("HTTP 503、503、503、503、503");
    expect(msg).not.toContain("限流");
  });

  test("無備援可換：不寫換 0 個", async () => {
    setup([404], ["z-ai/glm-5.3:free"]);
    const msg = await errorMessage();
    expect(msg).toContain("HTTP 404");
    expect(msg).not.toContain("換 0 個");
  });

  test("首呼叫成功：不換模型", async () => {
    setup([200], THREE_FREE);
    const ok = await directReply(MEMBER, "OpenRouter", "hi");
    expect(ok.model).toBe(ok.previousModel);
    expect(ok.switchedFromStatus).toBeNull();
  });
});
