export const API_PROVIDERS = ["openai", "anthropic", "gemini", "groq"] as const;
export type ApiProvider = (typeof API_PROVIDERS)[number];

const byName: Record<string, ApiProvider> = {
  gpt: "openai", chatgpt: "openai", claude: "anthropic", gemini: "gemini", groq: "groq",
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

export function memberCredential(id: number, name: string) {
  const entry = credentials.get(id);
  const provider = entry?.provider ?? providerForName(name);
  const prefix = provider?.toUpperCase();
  const model = entry?.model || (prefix ? process.env[prefix + "_MODEL"] : "") || "";
  const key = entry?.keyDisabled ? "" : entry?.key ?? (prefix ? process.env[prefix + "_API_KEY"] : "") ?? "";
  return { provider, model, key };
}
export function memberCredentialInfo(id: number, name: string) {
  const { provider, model, key } = memberCredential(id, name);
  return { apiProvider: provider, apiModel: model, apiKeyConfigured: Boolean(key), apiKeyDisabled: credentials.get(id)?.keyDisabled === true };
}

