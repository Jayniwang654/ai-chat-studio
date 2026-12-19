import { QueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
export const spaceQueryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: Infinity, retry: 1, refetchOnWindowFocus: true } },
});
if (typeof window !== "undefined") {
  const events = new EventSource("/local/events");
  events.onmessage = () => { void spaceQueryClient.invalidateQueries({ queryKey: ["state"] }); };
}
export function createActionClient<T>() {
  return new Proxy({}, { get: (_, action: string) => async (args: unknown = {}) => {
    const response = await fetch("/local/actions", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, args }),
    });
    const payload = await response.json() as { result?: unknown; error?: string };
    if (!response.ok || payload.error) throw new Error(payload.error || "本機服務錯誤");
    return payload.result;
  } }) as any;
}
function Screen({ children, className = "" }: { children?: ReactNode; className?: string; maxWidth?: string }) {
  return <div style={{ height: "100dvh", display: "flex", flexDirection: "column", overflow: "hidden" }}>
    <div style={{ height: 28, flexShrink: 0, display: "grid", placeItems: "center", background: "#29234a", color: "#e4dbff", fontSize: 12, fontWeight: 600 }}>
      本機完整介面預覽 · 所有 AI 回覆與 API 呼叫均為模擬
    </div>
    <div className={className} style={{ display: "flex", flexDirection: "column", flex: "1 1 0%", minHeight: 0, overflow: "hidden" }}>{children}</div>
  </div>;
}
function Fill({ children, className = "" }: { children?: ReactNode; className?: string; scroll?: boolean }) {
  return <div className={className} style={{ flex: "1 1 0%", minHeight: 0, overflowY: "auto", overscrollBehaviorY: "contain" }}>{children}</div>;
}
export const OneScreen = Object.assign(Screen, { Fill });
export function SafeAreaTopScrim() { return null; }

