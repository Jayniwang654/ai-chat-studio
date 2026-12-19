// Local preview only. Classify the current turn, not keywords in the full prompt.
export function mockReply(prompt: string, system = ""): string {
  const name = prompt.match(/現在輪到你（([^，]+)，/)?.[1] || "小米";
  const user = [...prompt.matchAll(/^\[(?:使用者|爸爸)\](?:（回覆 [^\n]*?）)?[ \t]*(.*)$/gm)].at(-1)?.[1]?.trim() || "";
  const goal = prompt.match(/^目標：([^\n]*)/m)?.[1] || "";
  const stage = prompt.match(/\n本棒指示：([^\n]*)/)?.[1] || "";
  if (system.includes("這次是群聊"))
    return "（本機模擬）我也想聽聽大家的看法：如果只能先做一件事，你們會選哪件？";
  if (system.includes("這次是明確審查"))
    return "（本機模擬）審查示例：請核對交付內容是否符合需求，並補上失敗時的處理方式。";
  if (goal || stage)
    return `（本機模擬）${name} 已收到本棒指示。此回覆僅示範成果如何傳給下一棒。`;
  if (/工作室.*(用途|做什麼)|說明工作室用途/.test(user))
    return "（本機模擬）工作室讓多位 AI 在同一聊天室討論、分工與審查，並由主 AI 整合成果。";
  if (/^(你好|嗨|哈囉|hello)[！!。\s]*$/i.test(user))
    return "（本機模擬）你好！今天想一起處理什麼？";
  return user
    ? `（本機模擬）收到「${user.slice(0, 100)}」。這個預覽會展示訊息與派工流程。`
    : "（本機模擬）已收到訊息。";
}
