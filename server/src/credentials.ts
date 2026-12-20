export const API_PROVIDERS = ["openai", "anthropic", "gemini", "groq", "openrouter"] as const;
export type ApiProvider = (typeof API_PROVIDERS)[number];

const byName: Record<string, ApiProvider> = {
  gpt: "openai", chatgpt: "openai", claude: "anthropic", gemini: "gemini", groq: "groq",
  openrouter: "openrouter", "open router": "openrouter",
};
type Credential = { provider: ApiProvider; model?: string; key?: string; keyDisabled?: boolean };
const credentials = new Map<number, Credential>();

export function providerForName(name: string): ApiProvider | null {
  return byName[name.trim().toLowerCase()] ?? null;
}
export function configureMemberCredential(
  id: number, config: { provider: ApiProvider; model?: string; key?: string; clearKey?: boolean },
): void {
  const old = credentials.get(id);
  const sameProvider = old?.provider === config.provider;
  const keyDisabled = config.clearKey ?? (sameProvider ? old?.keyDisabled : false);
  const key = config.clearKey
    ? undefined
    : config.key || (sameProvider && !old?.keyDisabled ? old.key : undefined);
  credentials.set(id, { provider: config.provider, model: config.model || undefined, key, keyDisabled });
}
export function clearMemberCredential(id: number): void { credentials.delete(id); }

// 爸爸填一次就長期保存：key 與供應商/模型存工作室資料庫 meta
// （api_config:<id>，見 actions.ts loadMembers/saveMember），這個 Map 只是
// 程序內快取，啟動後由 loadMembers 從 meta 還原。key 永不回傳前端
// （memberDto 只給 apiKeyConfigured 布林），也不進聊天訊息與匯出檔。
export function memberCredential(id: number, name: string) {
  const entry = credentials.get(id);
  const provider = entry?.provider ?? providerForName(name);
  const model = entry?.model || "";
  const key = entry?.keyDisabled ? "" : entry?.key ?? "";
  return { provider, model, key };
}
export function memberCredentialInfo(id: number, name: string) {
  const { provider, model, key } = memberCredential(id, name);
  return { apiProvider: provider, apiModel: model, apiKeyConfigured: Boolean(key), apiKeyDisabled: credentials.get(id)?.keyDisabled === true };
}

