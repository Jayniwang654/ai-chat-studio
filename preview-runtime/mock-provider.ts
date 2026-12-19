export async function directReply(_memberId: number, name: string, _prompt: string): Promise<string> {
  await new Promise(resolve => setTimeout(resolve, 850));
  return "（本機模擬）" + name + " 已收到任務。建議先確認目標與限制，再交付可執行的方案。";
}

