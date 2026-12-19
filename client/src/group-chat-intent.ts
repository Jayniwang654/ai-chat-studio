// Recognize explicit group-chat commands without treating complaints about group chat as requests.
export const isGroupChatIntent = (text: string): boolean =>
  /(^|[，。！？、：:\s]|請)群聊(吧|一下|開始|模式|起來|囉|啦|[。！!？?、，,：:\s]|$)/.test(text) ||
  /(開始|來|開)群聊/.test(text) ||
  /你們(自己|大家|幾個|全部)?[^，。！？]{0,10}(聊聊天|聊天|聊聊|聊一下|隨便聊|閒聊|接話)/.test(text) ||
  /(大家|全體|所有人|每個人)[^，。！？]{0,8}(聊聊天|聊天|聊聊|閒聊|接話)/.test(text) ||
  /(一起|互相)(聊聊天|聊天|聊聊|接話)/.test(text) ||
  /(隨便聊|自由聊天|開始聊天|聊起來|閒聊一下|聊聊天吧)/.test(text);

type HasMemberId = { id: number };

export function selectGroupChatParticipants<T extends HasMemberId>(input: {
  joined: T[];
  hostId: number | null;
  directed: T[];
  mentioned: T[];
  responders: T[];
  excludedIds: number[];
  explicitEveryone: boolean;
  seated?: boolean;
}): T[] {
  const excluded = new Set(input.excludedIds);
  const allowed = (member: T) => !excluded.has(member.id);
  const specified = [...new Map<number, T>([...input.directed, ...input.mentioned]
    .filter(allowed).map(member => [member.id, member] as const)).values()];
  const base = input.explicitEveryone
    ? input.joined.filter(allowed)
    : input.seated && input.responders.length >= 2
      ? input.responders.filter(allowed)
      : specified.length > 0
        ? specified
        : input.joined.filter(allowed);
  const unique = new Map<number, T>(base.map(member => [member.id, member] as const));
  const host = input.hostId === null ? undefined : input.joined.find(member => member.id === input.hostId);
  if (host && allowed(host)) unique.set(host.id, host);
  const result = [...unique.values()];
  if (host && unique.has(host.id)) {
    const index = result.findIndex(member => member.id === host.id);
    if (index > 0) {
      const hostMember = result[index]!;
      result.splice(index, 1);
      result.unshift(hostMember);
    }
  }
  return result;
}
