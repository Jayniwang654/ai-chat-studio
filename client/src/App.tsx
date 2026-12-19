import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { OneScreen, SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import {
Check,
ChevronDown,
Copy,
Download,
Eraser,
MessageSquarePlus,
MessagesSquare,
Pencil,
Play,
Plus,
Reply,
Send,
Swords,
Trash2,
Users,
Workflow,
X,
Zap,
} from "lucide-react";
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";

const FIELDS = actionFields<typeof Actions>();

type State = ApiResponse<typeof api, "getState">;
type Member = State["members"][number];
type Room = State["rooms"][number];
type Message = State["messages"][number];
type RelayEvent = State["relayEvents"][number];
type Mode = "discuss" | "debate" | "split" | "race";

const MODES: Array<{ id: Mode; label: string; hint: string; icon: ReactNode }> = [
  {
    id: "discuss",
    label: "討論",
    hint: "預設小米直接回答；說「群聊」大家依序接話，有缺口或你點名才按缺口邀一位補位。",
    icon: <MessagesSquare size={15} />,
  },
  {
    id: "debate",
    label: "辯論",
    hint: "打「5回合辯論」會自動跑滿 5 回合再裁判總結；只辯一輪就點座位選至少 2 位或 @全體。",
    icon: <Swords size={15} />,
  },
  {
    id: "split",
    label: "分工",
    hint: "先點座位選接力成員，每位只交付自己那一塊；或用一鍵流程按缺口派工。",
    icon: <Workflow size={15} />,
  },
  {
    id: "race",
    label: "Race",
    hint: "先點座位選參賽成員，同題獨立作答、互不參考，爸爸選最好的。",
    icon: <Zap size={15} />,
  },
];

const PALETTE = [
  "#f5b544", "#34d399", "#fb923c", "#38bdf8", "#fb7185",
  "#94a3b8", "#f472b6", "#818cf8", "#a78bfa", "#a3e635",
];

// 草稿保險：打到一半的字不能只活在記憶體裡。整頁重載（新版部署、WebView 回收、
// 切回來重掛）會跳「工作室開門中」，若草稿只在 useState，重載就全沒了。
// 所以輸入框草稿（分房間）、指定回覆、一鍵流程任務、手動備援貼上內容、模式與
// 本輪座位都同步寫進 localStorage，重載後原樣還原；送出成功才清除。
const COMPOSER_STORE_KEY = "ai-studio-composer-v1";

type ComposerStore = {
  drafts: Record<string, string>;
  replyToIds: Record<string, number>;
  relayReplies: Record<string, string>;
  mode?: Mode;
  selected?: number[];
  workflowTask?: string;
  roomId?: number;
};

function loadComposerStore(): ComposerStore {
  const empty: ComposerStore = { drafts: {}, replyToIds: {}, relayReplies: {} };
  try {
    const raw = window.localStorage.getItem(COMPOSER_STORE_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<ComposerStore>;
    const strings = (v: unknown): Record<string, string> =>
      v && typeof v === "object"
        ? Object.fromEntries(
            Object.entries(v as Record<string, unknown>).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== "",
            ),
          )
        : {};
    const numbers = (v: unknown): Record<string, number> =>
      v && typeof v === "object"
        ? Object.fromEntries(
            Object.entries(v as Record<string, unknown>).filter(
              (entry): entry is [string, number] => typeof entry[1] === "number",
            ),
          )
        : {};
    return {
      drafts: strings(parsed.drafts),
      replyToIds: numbers(parsed.replyToIds),
      relayReplies: strings(parsed.relayReplies),
      mode: MODES.some((m) => m.id === parsed.mode) ? parsed.mode : undefined,
      selected: Array.isArray(parsed.selected)
        ? parsed.selected.filter((id): id is number => typeof id === "number")
        : undefined,
      workflowTask: typeof parsed.workflowTask === "string" ? parsed.workflowTask : undefined,
      roomId: typeof parsed.roomId === "number" ? parsed.roomId : undefined,
    };
  } catch {
    return empty;
  }
}

function updateComposerStore(mutator: (store: ComposerStore) => void): void {
  try {
    const store = loadComposerStore();
    mutator(store);
    window.localStorage.setItem(COMPOSER_STORE_KEY, JSON.stringify(store));
  } catch {
    // localStorage 不可用（隱私模式等）就退回記憶體草稿，不擋打字。
  }
}

// 畫面快照：上次成功載入的聊天狀態存本機。整頁重載（WebView 回收、新版
// 部署）時先用快照立刻顯示舊畫面，背景再抓最新資料即時更新——像一般聊天
// 軟體一樣，新訊息直接出現在畫面上，不閃「工作室開門中」。開門中只在
// 從來沒開過、沒有快照時出現一次。
const STATE_SNAPSHOT_KEY = "ai-studio-state-snapshot-v1";
const MOUNT_LOG_KEY = "ai-studio-mounts-v1";

type StateSnapshot = { savedAt: number; roomId: number | null; data: State };

function loadStateSnapshot(): StateSnapshot | null {
  try {
    const raw = window.localStorage.getItem(STATE_SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StateSnapshot>;
    const data = parsed.data;
    if (
      !data ||
      !Array.isArray(data.members) ||
      !Array.isArray(data.rooms) ||
      !Array.isArray(data.messages) ||
      !data.activeRoom
    ) {
      return null;
    }
    return {
      savedAt: typeof parsed.savedAt === "number" ? parsed.savedAt : 0,
      roomId: typeof parsed.roomId === "number" ? parsed.roomId : data.activeRoom.id,
      data,
    };
  } catch {
    return null;
  }
}

function saveStateSnapshot(data: State): void {
  const write = (messages: State["messages"]) => {
    const snapshot: StateSnapshot = {
      savedAt: Date.now(),
      roomId: data.activeRoom?.id ?? null,
      data: { ...data, messages, relayEvents: (data.relayEvents ?? []).slice(-60) },
    };
    window.localStorage.setItem(STATE_SNAPSHOT_KEY, JSON.stringify(snapshot));
  };
  try {
    write(data.messages.slice(-150));
  } catch {
    // 超出本機容量就只留最近 60 則、截短長訊息，至少畫面先出來。
    try {
      write(
        data.messages.slice(-60).map((m) =>
          m.body.length > 2000 ? { ...m, body: `${m.body.slice(0, 2000)}…` } : m,
        ),
      );
    } catch {
      // 存不了就退回原本的載入畫面，不擋使用。
    }
  }
}

function clearStateSnapshot(): void {
  try {
    window.localStorage.removeItem(STATE_SNAPSHOT_KEY);
  } catch {
    // 忽略
  }
}

// 掛載紀錄：下次再閃爍可對照是重掛還是背景刷新（成員名單底部可看）。
type MountEntry = { at: number; hadSnapshot: boolean };

function loadMountLog(): MountEntry[] {
  try {
    const raw = window.localStorage.getItem(MOUNT_LOG_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (e): e is MountEntry =>
        Boolean(e) && typeof (e as MountEntry).at === "number",
    );
  } catch {
    return [];
  }
}

function recordMount(hadSnapshot: boolean): void {
  try {
    const log = [...loadMountLog(), { at: Date.now(), hadSnapshot }].slice(-20);
    window.localStorage.setItem(MOUNT_LOG_KEY, JSON.stringify(log));
  } catch {
    // 忽略
  }
}

// 通道看成員的 channel 欄位（舊快照沒有這欄時才退回文字推導，刷新後即正）。
// 狀態燈只依實際回覆/失敗紀錄（health），不依接入說明宣稱已登入/已接入：
// 沒有紀錄就標未驗證，上次失敗就紅燈寫明。
type Channel = "builtin" | "api" | "web";
function channelOf(m: Member): Channel {
  if (m.channel) return m.channel;
  if (m.kind === "builtin") return "builtin";
  return m.accessNote.includes("API 直連") ? "api" : "web";
}
function isApiDirect(m: Member | undefined, message?: Message): boolean {
  if (message?.relayChannel) return message.relayChannel === "api";
  if (message?.relayStatus === "api") return true;
  return m ? channelOf(m) === "api" : false;
}

function statusOf(m: Member): { label: string; className: string; dot: string } {
  const channel = channelOf(m);
  if (channel === "builtin") {
    return { label: "已接入", className: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400", dot: "bg-emerald-500" };
  }
  const via = channel === "api" ? "API 直連" : "網頁中轉";
  const health = m.health?.state ?? "unknown";
  if (health === "pending") {
    return { label: `${via} · 派送中`, className: "bg-amber-500/15 text-amber-700 dark:text-amber-400", dot: "bg-amber-500" };
  }
  if (health === "failed") {
    return { label: `${via} · 上次失敗`, className: "bg-red-500/15 text-red-600 dark:text-red-400", dot: "bg-red-500" };
  }
  if (health === "ok") {
    return channel === "api"
      ? { label: "API 直連 · 上次正常", className: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400", dot: "bg-emerald-500" }
      : { label: "網頁中轉 · 上次正常", className: "bg-sky-500/15 text-sky-700 dark:text-sky-400", dot: "bg-sky-500" };
  }
  return { label: `${via} · 未驗證`, className: "bg-[var(--surface)] text-[var(--dim)]", dot: "bg-[var(--dim)]" };
}

function healthDetail(m: Member): string {
  if (channelOf(m) === "builtin" || !m.health?.at) return "";
  const time = new Date(m.health.at).toLocaleString("zh-TW", {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  });
  if (m.health.state === "ok") return `上次實際回覆 ${time}`;
  if (m.health.state === "failed")
    return `上次失敗 ${time}${m.health.detail ? `：${m.health.detail}` : ""}`;
  if (m.health.state === "pending") return `派送中（${time} 起）`;
  return "";
}

function textOn(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return (0.299 * r + 0.587 * g + 0.114 * b) > 150 ? "#171c28" : "#ffffff";
}

function Avatar({ text, color, size = 34 }: { text: string; color: string; size?: number }) {
  return (
    <span
      aria-hidden
      className="inline-flex shrink-0 items-center justify-center rounded-full font-bold"
      style={{
        width: size,
        height: size,
        backgroundColor: color,
        color: textOn(color),
        fontSize: text.length > 2 ? size * 0.3 : size * 0.42,
      }}
    >
      {text}
    </span>
  );
}

function inlineRich(text: string, keyPrefix: string): ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((part, i) => {
    if (part.startsWith("**") && part.endsWith("**")) {
      return <strong key={`${keyPrefix}-${i}`}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith("`") && part.endsWith("`")) {
      return (
        <code key={`${keyPrefix}-${i}`} className="rounded bg-[var(--surface-2)] px-1 font-mono text-[0.85em]">
          {part.slice(1, -1)}
        </code>
      );
    }
    return <span key={`${keyPrefix}-${i}`}>{part}</span>;
  });
}

function RichText({ body }: { body: string }) {
  const blocks = body.split(/```/);
  return (
    <div className="space-y-1.5 text-[15px] leading-relaxed break-words">
      {blocks.map((block, bi) => {
        if (bi % 2 === 1) {
          return (
            <pre key={bi} className="overflow-x-auto rounded-lg bg-[var(--surface-2)] p-2.5 font-mono text-[13px] whitespace-pre-wrap">
              {block.replace(/^[a-zA-Z]*\n/, "")}
            </pre>
          );
        }
        return block.split("\n").map((line, li) => {
          const trimmed = line.trim();
          if (!trimmed) return null;
          const bullet = /^[-*•]\s+/.exec(trimmed);
          const numbered = /^\d+[.、)]\s*/.exec(trimmed);
          const heading = /^#{1,3}\s+/.exec(trimmed);
          if (heading) {
            return (
              <p key={`${bi}-${li}`} className="pt-1 font-bold">
                {inlineRich(trimmed.slice(heading[0].length), `${bi}-${li}`)}
              </p>
            );
          }
          if (bullet || numbered) {
            const marker = bullet ? "•" : trimmed.slice(0, numbered?.[0].length ?? 0).trim();
            const rest = trimmed.slice((bullet ?? numbered)?.[0].length ?? 0);
            return (
              <p key={`${bi}-${li}`} className="flex gap-1.5 pl-1">
                <span className="shrink-0 text-[var(--dim)]">{marker}</span>
                <span>{inlineRich(rest, `${bi}-${li}`)}</span>
              </p>
            );
          }
          return <p key={`${bi}-${li}`}>{inlineRich(line, `${bi}-${li}`)}</p>;
        });
      })}
    </div>
  );
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    document.body.removeChild(ta);
    return ok;
  }
}

function RelayCard({
  message,
  member,
  events,
  freshChat,
  onDone,
  onNotice,
}: {
  message: Message;
  member: Member | undefined;
  events: RelayEvent[];
  freshChat: boolean;
  onDone: () => void;
  onNotice: (text: string) => void;
}) {
  // 手動備援貼到一半也不能被重載吃掉：草稿存 localStorage，貼回/取消才清除。
  const [reply, setReply] = useState(
    () => loadComposerStore().relayReplies[String(message.id)] ?? "",
  );
  const [copied, setCopied] = useState(false);
  const [showPrompt, setShowPrompt] = useState(false);
  const [showManual, setShowManual] = useState(() => reply !== "");
  const [error, setError] = useState("");
  const clearStoredReply = () =>
    updateComposerStore((store) => {
      delete store.relayReplies[String(message.id)];
    });
  const submit = useMutation({
    mutationFn: () => api.submitRelayReply({ messageId: message.id, body: reply.trim() }),
    onSuccess: () => {
      setReply("");
      clearStoredReply();
      onDone();
    },
    onError: () => setError("貼回失敗，請再試一次。"),
  });
  const cancel = useMutation({
    mutationFn: () => api.cancelRelay({ messageId: message.id }),
    onSuccess: () => {
      clearStoredReply();
      onDone();
    },
    onError: () => setError("取消失敗，請再試一次。"),
  });
  const retry = useMutation({
    mutationFn: () => api.retryRelay({ messageId: message.id }),
    onSuccess: (r) => {
      if (!r.ok) setError(r.error ?? "重新觸發失敗，請再試一次。");
      onDone();
    },
    onError: () => setError("重新觸發失敗，請再試一次。"),
  });
  const apiDirect = isApiDirect(member, message);
  // 狀態如實分級：排隊中／已派工未確認送達／已確認送達等回覆／失敗（附原因）
  const relayState =
    message.relayStatus === "queued"
      ? "queued"
      : message.relayStatus === "sent"
        ? "sent"
        : message.relayStatus === "failed" || message.relayStatus === "pending"
          ? "failed"
          : "dispatched";
  const sinceMs = new Date(message.relayDispatchedAt ?? message.createdAt).getTime();
  const elapsedSec = Math.max(0, Math.floor((Date.now() - sinceMs) / 1000));
  const overdue =
    (relayState === "dispatched" && elapsedSec >= 90) ||
    (relayState === "sent" && elapsedSec >= 240);
  const retryExhausted = message.relayAttempts >= 2;
  const statusText =
    relayState === "queued"
      ? "排隊中（尚未送出）"
      : relayState === "failed"
        ? `中轉失敗${message.relayDetail ? `：${message.relayDetail}` : "（原因未明）"}`
        : relayState === "sent"
          ? `已確認送到 ${message.authorName}，等回覆（已等約 ${elapsedSec} 秒）`
          : overdue
            ? `已派工約 ${elapsedSec} 秒，尚未確認送到 ${message.authorName}（超過 150 秒會自動標失敗）`
            : `已派工，尚未確認送到 ${message.authorName}（已等約 ${elapsedSec} 秒）`;

  return (
    <div
      className="rounded-2xl border-2 border-dashed bg-[var(--surface)] p-3"
      style={{ borderColor: message.authorColor }}
    >
      <div className="flex items-center gap-2">
        <Avatar text={member?.avatar ?? message.authorName.slice(0, 1)} color={message.authorColor} size={30} />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-bold">
            {relayState === "queued"
              ? `排隊中 · 等前一位網頁中轉完成再送 ${message.authorName}`
              : relayState === "failed"
                ? `中轉失敗 · ${message.authorName} 未回覆`
                : relayState === "sent"
                  ? `已送到 ${message.authorName} · 等回覆`
                  : apiDirect
                    ? `API 直連派工中 · 尚未確認送出`
                    : `小米中轉派工中 · 尚未確認送到 ${message.authorName}`}
            <span
              className={`ml-2 rounded-full px-2 py-0.5 text-xs font-medium ${
                relayState === "failed"
                  ? "bg-red-500/15 text-red-600 dark:text-red-400"
                  : relayState === "queued"
                    ? "bg-amber-500/15 text-amber-700 dark:text-amber-400"
                    : apiDirect
                      ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                      : "bg-sky-500/15 text-sky-700 dark:text-sky-400"
              }`}
            >
              {relayState === "queued"
                ? "排隊中"
                : relayState === "failed"
                  ? "失敗"
                  : relayState === "sent"
                    ? "已送達"
                    : apiDirect
                      ? "直連派工中"
                      : "派工中"}
            </span>
            {message.relayParallel && relayState !== "queued" && (
              <span className="ml-1.5 rounded-full bg-emerald-500/15 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                不用排隊 · 同時送出
              </span>
            )}
            {freshChat && (
              <span className="ml-1.5 rounded-full bg-violet-500/15 px-2 py-0.5 text-xs font-medium text-violet-700 dark:text-violet-300">
                清空後首送 · 開新聊天
              </span>
            )}
          </p>
          <p className="truncate text-xs text-[var(--dim)]">
            {member?.accessNote ?? "外部席位"} · 派送 #{message.id} · 重送 {message.relayAttempts}/2
          </p>
          <p className={`text-xs font-bold ${relayState === "failed" ? "text-red-600 dark:text-red-400" : overdue ? "text-amber-700 dark:text-amber-400" : "text-[var(--dim)]"}`}>
            狀態：{statusText}
          </p>
        </div>
      </div>
      <p className="mt-1.5 text-[13px] leading-snug text-[var(--dim)]">
        {freshChat &&
          (apiDirect
            ? `清空後第一次直連：小米會以全新對話呼叫 ${message.authorName}，不帶清空前的歷史。`
            : `清空後第一次中轉：小米會先在 ${message.authorName} 那邊開新聊天，再送提示詞，不接舊對話串。`)}
        {relayState === "queued"
          ? `${message.relayDetail || "小米判斷這輪需要依序，等前一位回覆到了再送。"}爸爸不用做任何事，輪到會自動送出。`
          : relayState === "failed"
            ? retryExhausted
              ? `已重送 2 次達上限，先停手：請爸爸確認 ${message.authorName} 登入/驗證狀態，或取消/跳過這一棒。失敗原因如上，不會無聲懸著。`
              : `這棒確定沒完成，原因如上。可以按「${apiDirect ? "重新直連" : "重新中轉"}」再送一次（上限 2 次）；已重送不等於已修復，要等實際回覆。`
            : relayState === "sent"
              ? apiDirect
                ? `API 請求已送出，正在等 ${message.authorName} 回覆，會自動出現在這裡，不用複製貼上。`
                : `小米已親眼確認提示詞送到 ${message.authorName} 面前，正在等他回覆，會自動出現在這裡，爸爸不用複製貼上。`
              : apiDirect
                ? `已派小米用 API key 直連 ${message.authorName}，尚未收到送出確認；確認後這裡會改成「已送達」。`
                : `已派小米去雲端瀏覽器送提示詞給 ${message.authorName}，尚未收到送達確認——在確認前不算送到。小米確認後這裡會改成「已送達」，爸爸不用複製貼上。`}
      </p>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {!apiDirect && (
        <button
          type="button"
          className="inline-flex items-center gap-1.5 rounded-full bg-[var(--surface-2)] px-3 py-1.5 text-[13px] font-bold"
          onClick={() => setShowManual((v) => !v)}
        >
          {showManual ? "收起手動備援" : "手動備援"}
        </button>
        )}
        {!apiDirect && showManual && (
        <button
          type="button"
          className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[13px] font-bold"
          style={{ backgroundColor: message.authorColor, color: textOn(message.authorColor) }}
          onClick={async () => {
            const ok = await copyText(message.body);
            setCopied(ok);
            if (!ok) {
              setShowPrompt(true);
              onNotice("自動複製失敗，已展開提示詞，請長按選取複製。");
            }
          }}
        >
          {copied ? <Check size={15} /> : <Copy size={15} />}
          {copied ? "已複製提示詞" : "手動備援：複製提示詞"}
        </button>
        )}
        <button
          type="button"
          className="rounded-full bg-[var(--surface-2)] px-3 py-1.5 text-[13px] font-bold disabled:opacity-40"
          disabled={
            retry.isPending ||
            retryExhausted ||
            relayState === "queued" ||
            ((relayState === "dispatched" || relayState === "sent") && !overdue)
          }
          onClick={() => retry.mutate()}
        >
          {retryExhausted
            ? "重送已達上限（2 次）"
            : relayState === "queued"
              ? "排隊中，自動送出"
              : relayState === "sent" && !overdue
                ? "等回覆中"
                : relayState === "dispatched" && !overdue
                  ? "等送達確認中"
                  : apiDirect
                    ? "重新直連"
                    : "重新中轉"}
        </button>
        <button
          type="button"
          className="rounded-full bg-[var(--surface-2)] px-3 py-1.5 text-[13px] font-medium"
          onClick={() => setShowPrompt((v) => !v)}
        >
          {showPrompt ? "收起提示詞" : "看提示詞"}
        </button>
        <button
          type="button"
          className="rounded-full px-2.5 py-1.5 text-[13px] text-[var(--dim)]"
          disabled={cancel.isPending}
          onClick={() => cancel.mutate()}
        >
          取消
        </button>
      </div>
      {events.length > 0 && (
        <ul aria-label={`${message.authorName} 派送紀錄`} className="mt-2 space-y-0.5 text-xs text-[var(--dim)]">
          {events.map((e) => (
            <li key={e.id}>
              {new Date(e.createdAt).toLocaleTimeString("zh-TW", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })}
              {" · "}{e.event}{e.detail ? `（${e.detail}）` : ""}
            </li>
          ))}
        </ul>
      )}
      {showPrompt && (
        <textarea
          readOnly
          aria-label={`${message.authorName} 的提示詞`}
          value={message.body}
          rows={8}
          className="mt-2.5 w-full rounded-xl bg-[var(--surface-2)] p-3 font-mono text-[13px] leading-relaxed"
          onFocus={(e) => e.target.select()}
        />
      )}
      {!apiDirect && showManual && (
      <>
      {freshChat && (
        <p className="mt-3 text-[13px] font-bold text-violet-700 dark:text-violet-300">
          手動備援也一樣：先在 {message.authorName} 那邊開新聊天，再貼提示詞，不要接舊對話串。
        </p>
      )}
      <label className="mt-3 block text-sm font-medium" htmlFor={`relay-${message.id}`}>
        手動備援：貼上 {message.authorName} 的回覆
      </label>
      <textarea
        id={`relay-${message.id}`}
        {...FIELDS.submitRelayReply.body}
        value={reply}
        onChange={(e) => {
          setReply(e.target.value);
          const value = e.target.value;
          updateComposerStore((store) => {
            if (value) store.relayReplies[String(message.id)] = value;
            else delete store.relayReplies[String(message.id)];
          });
        }}
        rows={3}
        placeholder={`把 ${message.authorName} 的回答貼在這裡…`}
        className="mt-1 w-full rounded-xl border border-[var(--border)] bg-[var(--bg)] p-3 text-[15px]"
      />
      <button
        type="button"
        disabled={submit.isPending || !reply.trim()}
        className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-[var(--accent)] px-4 py-2 text-sm font-bold text-[var(--on-accent)] disabled:opacity-40"
        onClick={() => {
          if (!reply.trim()) {
            setError("先貼上回覆再送出。");
            return;
          }
          submit.mutate();
        }}
      >
        <Send size={15} /> 以 {message.authorName} 身分發言
      </button>
      </>
      )}
      {error && <p className="mt-1 text-sm text-red-500">{error}</p>}
    </div>
  );
}

function Sheet({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/55 sm:items-center" role="dialog" aria-label={title}>
      <div className="max-h-[92dvh] w-full max-w-xl overflow-y-auto rounded-t-3xl bg-[var(--surface)] p-4 pb-safe sm:rounded-3xl">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-lg font-black">{title}</h2>
          <button type="button" aria-label="關閉" className="rounded-full bg-[var(--surface-2)] p-2" onClick={onClose}>
            <X size={18} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

type MemberDraft = {
  id?: number;
  name: string;
  avatar: string;
  role: string;
  persona: string;
  kind: "builtin" | "external";
  channel: Channel;
  accessNote: string;
  strengths: string;
  costNote: string;
  color: string;
  enabled: boolean;
};

function MemberPanel({
  members,
  onClose,
  onChanged,
  onNotice,
}: {
  members: Member[];
  onClose: () => void;
  onChanged: () => void;
  onNotice: (text: string) => void;
}) {
  const [draft, setDraft] = useState<MemberDraft | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const save = useMutation({
    mutationFn: (d: MemberDraft) => api.saveMember(d),
    onSuccess: () => {
      setDraft(null);
      setConfirmDelete(false);
      onChanged();
    },
    onError: () => onNotice("儲存成員失敗，請檢查欄位再試。"),
  });
  const remove = useMutation({
    mutationFn: (id: number) => api.deleteMember({ id }),
    onSuccess: () => {
      setDraft(null);
      setConfirmDelete(false);
      onChanged();
    },
    onError: () => onNotice("移除成員失敗，請再試一次。"),
  });

  const toggleJoin = (m: Member) =>
    save.mutate({
      id: m.id, name: m.name, avatar: m.avatar, role: m.role, persona: m.persona,
      kind: m.kind, channel: channelOf(m), accessNote: m.accessNote, strengths: m.strengths, costNote: m.costNote, color: m.color, enabled: !m.enabled,
    });

  if (draft) {
    const set = (patch: Partial<MemberDraft>) => setDraft({ ...draft, ...patch });
    return (
      <Sheet title={draft.id ? `編輯成員 · ${draft.name}` : "新增成員"} onClose={() => setDraft(null)}>
        <div className="space-y-3">
          <div className="flex items-center gap-3">
            <Avatar text={draft.avatar || "?"} color={draft.color} size={48} />
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="座位顏色">
              {PALETTE.map((c) => (
                <button
                  key={c}
                  type="button"
                  aria-label={`顏色 ${c}`}
                  className={`h-8 w-8 rounded-full ${draft.color === c ? "ring-2 ring-[var(--text)] ring-offset-2 ring-offset-[var(--surface)]" : ""}`}
                  style={{ backgroundColor: c }}
                  onClick={() => set({ color: c })}
                />
              ))}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <label className="block text-sm font-medium">
              名稱
              <input {...FIELDS.saveMember.name} value={draft.name} onChange={(e) => set({ name: e.target.value })}
                className="mt-1 w-full rounded-xl border border-[var(--border)] bg-[var(--bg)] px-3 py-2.5" placeholder="例如 Gemini" />
            </label>
            <label className="block text-sm font-medium">
              頭像字
              <input {...FIELDS.saveMember.avatar} value={draft.avatar} onChange={(e) => set({ avatar: e.target.value })}
                className="mt-1 w-full rounded-xl border border-[var(--border)] bg-[var(--bg)] px-3 py-2.5" placeholder="Ge" />
            </label>
            <label className="block text-sm font-medium">
              角色
              <input {...FIELDS.saveMember.role} value={draft.role} onChange={(e) => set({ role: e.target.value })}
                list="role-suggestions"
                className="mt-1 w-full rounded-xl border border-[var(--border)] bg-[var(--bg)] px-3 py-2.5" placeholder="主持／規劃／審查…" />
              <datalist id="role-suggestions">
                {["主持", "規劃", "批評", "執行", "審查", "推理", "創意", "資料", "辯手", "裁判", "自由"].map((r) => (
                  <option key={r} value={r} />
                ))}
              </datalist>
            </label>
            <div className="text-sm font-medium">
              接入方式
              <div className="mt-1 grid grid-cols-3 gap-1 rounded-xl bg-[var(--surface-2)] p-1">
                {([
                  ["web", "網頁中轉"],
                  ["api", "API 直連"],
                  ["builtin", "內建扮演"],
                ] as const).map(([channel, label]) => (
                  <button
                    key={channel}
                    type="button"
                    aria-pressed={draft.channel === channel}
                    className={`whitespace-nowrap rounded-lg px-0.5 py-2 text-[13px] font-bold ${draft.channel === channel ? "bg-[var(--surface)] shadow" : "text-[var(--dim)]"}`}
                    onClick={() =>
                      set({
                        channel,
                        kind: channel === "builtin" ? "builtin" : "external",
                        accessNote:
                          channel === "builtin"
                            ? "內建扮演 · Muse 推理（非該品牌本人）"
                            : channel === "api"
                              ? "API 直連 · 小米以 key 呼叫"
                              : "網頁中轉 · 小米主動中轉",
                      })
                    }
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </div>
          <p className="text-xs leading-relaxed text-[var(--dim)]">
            {draft.channel === "api"
              ? "API 直連：被點名時小米以爸爸提供的 key 直接呼叫 API，自動回覆。狀態燈依上次實際呼叫結果顯示，key 失效會紅燈寫明，不會假裝正常。"
              : draft.channel === "web"
                ? "網頁中轉：被點名時小米開雲端瀏覽器的網頁版主動中轉，不用爸爸複製貼上。狀態燈依上次實際中轉結果顯示；沒驗證過就標未驗證，不宣稱已登入。"
                : "內建扮演：由 Muse 推理依人設發言，會誠實標示不是該品牌本人。"}
          </p>
          <label className="block text-sm font-medium">
            接入說明（顯示在成員卡上）
            <input {...FIELDS.saveMember.accessNote} value={draft.accessNote} onChange={(e) => set({ accessNote: e.target.value })}
              className="mt-1 w-full rounded-xl border border-[var(--border)] bg-[var(--bg)] px-3 py-2.5" />
          </label>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block text-sm font-medium">
              強項（派工依據）
              <input {...FIELDS.saveMember.strengths} value={draft.strengths} onChange={(e) => set({ strengths: e.target.value })}
                className="mt-1 w-full rounded-xl border border-[var(--border)] bg-[var(--bg)] px-3 py-2.5" placeholder="例如：深度推理、程式" />
            </label>
            <label className="block text-sm font-medium">
              成本／免費額度（派工依據）
              <input {...FIELDS.saveMember.costNote} value={draft.costNote} onChange={(e) => set({ costNote: e.target.value })}
                className="mt-1 w-full rounded-xl border border-[var(--border)] bg-[var(--bg)] px-3 py-2.5" placeholder="例如：免費額度較寬 · 需中轉" />
            </label>
          </div>
          <label className="block text-sm font-medium">
            人設／工作指示
            <textarea {...FIELDS.saveMember.persona} value={draft.persona} onChange={(e) => set({ persona: e.target.value })}
              rows={3} className="mt-1 w-full rounded-xl border border-[var(--border)] bg-[var(--bg)] px-3 py-2.5"
              placeholder="這位成員負責什麼、講話風格…" />
          </label>
          <label className="flex items-center gap-2 text-sm font-medium">
            <input type="checkbox" checked={draft.enabled} onChange={(e) => set({ enabled: e.target.checked })} className="h-5 w-5" />
            加入聊天室（顯示在座位列）
          </label>
          <div className="flex flex-wrap gap-2 pt-1">
            <button
              type="button"
              disabled={save.isPending || !draft.name.trim() || !draft.avatar.trim() || !draft.role.trim()}
              className="rounded-full bg-[var(--accent)] px-5 py-2.5 font-bold text-[var(--on-accent)] disabled:opacity-40"
              onClick={() => save.mutate(draft)}
            >
              儲存成員
            </button>
            {draft.id && !confirmDelete && (
              <button type="button" className="inline-flex items-center gap-1 rounded-full bg-red-500/10 px-4 py-2.5 font-medium text-red-500"
                onClick={() => setConfirmDelete(true)}>
                <Trash2 size={15} /> 移除成員
              </button>
            )}
            {draft.id && confirmDelete && (
              <button type="button" disabled={remove.isPending}
                className="rounded-full bg-red-500 px-4 py-2.5 font-bold text-white"
                onClick={() => draft.id && remove.mutate(draft.id)}>
                確定移除？歷史訊息會保留
              </button>
            )}
          </div>
        </div>
      </Sheet>
    );
  }

  return (
    <Sheet title="成員名單" onClose={onClose}>
      <p className="mb-3 text-sm leading-relaxed text-[var(--dim)]">
        {(() => {
          const names = (ch: Channel) =>
            members.filter((m) => channelOf(m) === ch).map((m) => m.name).join("、");
          const parts = [
            names("builtin") ? `${names("builtin")} 已接入直接發言` : "",
            names("api") ? `${names("api")} 為 API 直連` : "",
            names("web") ? `${names("web")} 為網頁中轉（小米主動中轉，爸爸不用複製貼上）` : "",
          ].filter(Boolean);
          return `${parts.join("；")}。狀態燈只依上次實際回覆或失敗紀錄，沒有紀錄標未驗證，不宣稱已登入。`;
        })()}
      </p>
      <ul className="space-y-2">
        {members.map((m) => {
          const status = statusOf(m);
          return (
            <li key={m.id} className={`flex items-center gap-3 rounded-2xl bg-[var(--surface-2)] p-3 ${m.enabled ? "" : "opacity-55"}`}>
              <Avatar text={m.avatar} color={m.color} size={42} />
              <div className="min-w-0 flex-1">
                <p className="flex flex-wrap items-center gap-1.5 font-bold">
                  {m.name}
                  <span className="rounded-full bg-[var(--surface)] px-2 py-0.5 text-xs font-medium text-[var(--dim)]">{m.role}</span>
                  <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${status.className}`}>{status.label}</span>
                  {!m.enabled && <span className="text-xs text-[var(--dim)]">已退出</span>}
                </p>
                <p className="truncate text-xs text-[var(--dim)]">{m.accessNote}</p>
                {healthDetail(m) && (
                  <p className={`truncate text-xs ${m.health?.state === "failed" ? "text-red-500" : "text-[var(--dim)]"}`}>
                    {healthDetail(m)}
                  </p>
                )}
                {(m.strengths || m.costNote) && (
                  <p className="truncate text-xs text-[var(--dim)]">
                    強項：{m.strengths || "未填"} · {m.costNote}
                  </p>
                )}
              </div>
              <button
                type="button"
                disabled={save.isPending}
                className={`shrink-0 rounded-full px-3.5 py-2 text-sm font-bold ${m.enabled ? "bg-[var(--surface)]" : "bg-[var(--accent)] text-[var(--on-accent)]"}`}
                onClick={() => toggleJoin(m)}
              >
                {m.enabled ? "退出" : "加入"}
              </button>
              <button type="button" aria-label={`編輯 ${m.name}`} className="shrink-0 rounded-full bg-[var(--surface)] p-2.5"
                onClick={() => setDraft({ ...m, channel: channelOf(m) })}>
                <Pencil size={15} />
              </button>
            </li>
          );
        })}
      </ul>
      <p className="mt-4 text-xs leading-relaxed text-[var(--dim)]">
        協作規則（辯論結論）：預設小米直接回答；有缺口、風險高或爸爸點名，才按缺口邀一位補位、只交付他那一塊；逾時不阻塞，未完成的只標「未驗證」；最後小米只交一份最終版。
      </p>
      {(() => {
        const mounts = loadMountLog();
        const last = mounts[mounts.length - 1];
        if (!last) return null;
        const time = new Date(last.at).toLocaleTimeString("zh-TW", {
          hour: "2-digit", minute: "2-digit", hour12: false,
        });
        return (
          <p className="mt-1.5 text-xs text-[var(--dim)]">
            畫面紀錄：最近開啟 {mounts.length} 次，上次 {time}
            {last.hadSnapshot ? "（用本機快照直接顯示，沒閃開門中）" : "（第一次開啟）"}
            ；新訊息背景即時更新，不重載整頁。
          </p>
        );
      })()}
      <button
        type="button"
        className="mt-3 inline-flex items-center gap-1.5 rounded-full bg-[var(--accent)] px-4 py-2.5 font-bold text-[var(--on-accent)]"
        onClick={() =>
          setDraft({
            name: "", avatar: "", role: "自由", persona: "", kind: "external", channel: "web",
            accessNote: "網頁中轉 · 小米主動中轉",
            strengths: "", costNote: "免費版網頁 · 小米中轉",
            color: PALETTE[members.length % PALETTE.length] ?? "#38bdf8",
            enabled: true,
          })
        }
      >
        <Plus size={16} /> 新增成員
      </button>
    </Sheet>
  );
}

function RoomPanel({
  rooms,
  activeRoom,
  onClose,
  onSwitch,
  onChanged,
  onNotice,
}: {
  rooms: Room[];
  activeRoom: Room;
  onClose: () => void;
  onSwitch: (id: number) => void;
  onChanged: () => void;
  onNotice: (text: string) => void;
}) {
  const [title, setTitle] = useState(activeRoom.title);
  const [brief, setBrief] = useState(activeRoom.brief);
  const [newTitle, setNewTitle] = useState("");
  const [newBrief, setNewBrief] = useState("");
  const [confirm, setConfirm] = useState<"clear" | "delete" | null>(null);

  const update = useMutation({
    mutationFn: () => api.updateRoom({ id: activeRoom.id, title: title.trim(), brief: brief.trim() }),
    onSuccess: () => { onChanged(); onNotice("房間已更新。"); },
    onError: () => onNotice("更新房間失敗，請再試一次。"),
  });
  const create = useMutation({
    mutationFn: () => api.createRoom({ title: newTitle.trim(), brief: newBrief.trim() }),
    onSuccess: ({ room }) => { onChanged(); onSwitch(room.id); onClose(); },
    onError: () => onNotice("建立房間失敗，請再試一次。"),
  });
  const clear = useMutation({
    mutationFn: () => api.clearMessages({ roomId: activeRoom.id }),
    onSuccess: () => {
      clearStateSnapshot();
      setConfirm(null);
      onChanged();
      onClose();
      onNotice("聊天內容已清空。之後小米中轉或直連，會為所有 AI 開新聊天。");
    },
    onError: () => onNotice("清空失敗，請再試一次。"),
  });
  const remove = useMutation({
    mutationFn: () => api.deleteRoom({ id: activeRoom.id }),
    onSuccess: () => { setConfirm(null); onChanged(); onSwitch(0); onClose(); },
    onError: () => onNotice("刪除房間失敗，請再試一次。"),
  });

  return (
    <Sheet title="任務房間" onClose={onClose}>
      <ul className="space-y-2">
        {rooms.map((r) => (
          <li key={r.id}>
            <button
              type="button"
              className={`w-full rounded-2xl p-3 text-left ${r.id === activeRoom.id ? "bg-[var(--accent)] font-bold text-[var(--on-accent)]" : "bg-[var(--surface-2)]"}`}
              onClick={() => { onSwitch(r.id); onClose(); }}
            >
              {r.title}
              {r.brief && <span className="block truncate text-xs font-normal opacity-75">{r.brief}</span>}
            </button>
          </li>
        ))}
      </ul>

      <h3 className="mt-5 mb-2 font-black">目前房間設定</h3>
      <label className="block text-sm font-medium">
        房間名稱
        <input {...FIELDS.updateRoom.title} value={title} onChange={(e) => setTitle(e.target.value)}
          className="mt-1 w-full rounded-xl border border-[var(--border)] bg-[var(--bg)] px-3 py-2.5" />
      </label>
      <label className="mt-3 block text-sm font-medium">
        任務目標（每位成員發言前都會看到）
        <textarea {...FIELDS.updateRoom.brief} value={brief} onChange={(e) => setBrief(e.target.value)} rows={2}
          placeholder="例如：幫我想一個免費多 AI 協作的玩法，週五前定案"
          className="mt-1 w-full rounded-xl border border-[var(--border)] bg-[var(--bg)] px-3 py-2.5" />
      </label>
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" disabled={update.isPending || !title.trim()}
          className="rounded-full bg-[var(--accent)] px-4 py-2.5 font-bold text-[var(--on-accent)] disabled:opacity-40"
          onClick={() => update.mutate()}>
          儲存設定
        </button>
        {confirm !== "clear" ? (
          <button type="button" className="inline-flex items-center gap-1 rounded-full bg-[var(--surface-2)] px-4 py-2.5 font-medium"
            onClick={() => setConfirm("clear")}>
            <Eraser size={15} /> 清空訊息
          </button>
        ) : (
          <button type="button" disabled={clear.isPending} className="rounded-full bg-red-500 px-4 py-2.5 font-bold text-white"
            onClick={() => clear.mutate()}>
            確定清空全部訊息？
          </button>
        )}
        {confirm !== "delete" ? (
          <button type="button" className="inline-flex items-center gap-1 rounded-full bg-red-500/10 px-4 py-2.5 font-medium text-red-500"
            onClick={() => setConfirm("delete")}>
            <Trash2 size={15} /> 刪除房間
          </button>
        ) : (
          <button type="button" disabled={remove.isPending} className="rounded-full bg-red-500 px-4 py-2.5 font-bold text-white"
            onClick={() => remove.mutate()}>
            確定刪除整個房間？
          </button>
        )}
      </div>

      <h3 className="mt-6 mb-2 font-black">開新房間</h3>
      <label className="block text-sm font-medium">
        新房間名稱
        <input {...FIELDS.createRoom.title} value={newTitle} onChange={(e) => setNewTitle(e.target.value)}
          placeholder="例如：宣傳片腳本"
          className="mt-1 w-full rounded-xl border border-[var(--border)] bg-[var(--bg)] px-3 py-2.5" />
      </label>
      <label className="mt-3 block text-sm font-medium">
        任務目標（可留空）
        <textarea {...FIELDS.createRoom.brief} value={newBrief} onChange={(e) => setNewBrief(e.target.value)} rows={2}
          className="mt-1 w-full rounded-xl border border-[var(--border)] bg-[var(--bg)] px-3 py-2.5" />
      </label>
      <button type="button" disabled={create.isPending || !newTitle.trim()}
        className="mt-3 inline-flex items-center gap-1.5 rounded-full bg-[var(--accent)] px-4 py-2.5 font-bold text-[var(--on-accent)] disabled:opacity-40"
        onClick={() => create.mutate()}>
        <MessageSquarePlus size={16} /> 建立並進入
      </button>
    </Sheet>
  );
}

type Workflow = NonNullable<Room["workflow"]>;
type Stage = Workflow["stages"][number];

function WorkflowBar({
  workflow,
  members,
  busy,
  onContinue,
  onSkip,
  onRetryRelay,
  onStop,
  onClear,
  onExport,
}: {
  workflow: Workflow;
  members: Member[];
  busy: boolean;
  onContinue: () => void;
  onSkip: () => void;
  onRetryRelay: () => void;
  onStop: () => void;
  onClear: () => void;
  onExport: () => void;
}) {
  const [openStage, setOpenStage] = useState<number | null>(null);
  const [expanded, setExpanded] = useState(false);
  const current = workflow.stages[workflow.currentStage];
  const waitingMins = current?.waitingSince
    ? Math.max(0, Math.floor((Date.now() - new Date(current.waitingSince).getTime()) / 60000))
    : null;
  const stuck = workflow.status === "waiting" && waitingMins !== null && waitingMins >= 3;
  const doneCount = workflow.stages.filter((s) => s.status === "done").length;
  const needsAttention = stuck || (workflow.status === "running" && !busy);
  const statusLabel =
    workflow.status === "done"
      ? "已完成"
      : workflow.status === "stopped"
        ? "已中止"
        : current
          ? `${current.label}（${current.memberNames.join("、")}）${workflow.status === "waiting" ? "等回覆中" : "進行中"}`
          : "";
  return (
    <section aria-label="協作流程" className="border-b border-[var(--border)] bg-[var(--surface)] px-3">
      {/* 收合時只佔一條薄列，不擠壓聊天區；詳情與操作都在抽屜裡 */}
      <button
        type="button"
        aria-expanded={expanded}
        aria-label={expanded ? "收合協作流程" : "展開協作流程詳情"}
        onClick={() => setExpanded(!expanded)}
        className="flex min-h-9 w-full items-center gap-2 py-1 text-left text-[13px]"
      >
        <span className="inline-flex shrink-0 items-center gap-1 font-black">
          <Workflow size={14} /> 流程 {doneCount}/{workflow.stages.length}
        </span>
        {needsAttention && <span aria-hidden className="h-2 w-2 shrink-0 rounded-full bg-amber-500" />}
        <span className={`min-w-0 flex-1 truncate ${needsAttention ? "font-bold text-amber-700 dark:text-amber-400" : "text-[var(--dim)]"}`}>
          {statusLabel}{needsAttention ? " · 點開處理" : ""}
        </span>
        <span aria-hidden className="hidden shrink-0 items-center gap-1 min-[430px]:flex">
          {workflow.stages.map((stage) => (
            <span key={stage.key} className={`h-1.5 w-1.5 rounded-full ${
              stage.status === "done" ? "bg-emerald-500"
              : stage.status === "waiting" ? "bg-amber-500"
              : stage.status === "running" ? "bg-[var(--accent)]"
              : "bg-[var(--border)]"
            }`} />
          ))}
        </span>
        <ChevronDown size={15} aria-hidden className={`shrink-0 text-[var(--dim)] transition-transform ${expanded ? "rotate-180" : ""}`} />
      </button>
      {expanded && (
      <Sheet title="協作流程" onClose={() => setExpanded(false)}>
      <div className="flex flex-wrap items-center gap-1.5">
        {workflow.stages.map((stage, i) => {
          const member = members.find((m) => m.id === stage.memberIds[0]);
          const stateClass =
            stage.status === "done"
              ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400"
              : stage.status === "running"
                ? "bg-[var(--accent)] text-[var(--on-accent)]"
                : stage.status === "waiting"
                  ? "bg-amber-500/20 text-amber-700 dark:text-amber-400"
                  : "bg-[var(--surface-2)] text-[var(--dim)]";
          return (
            <span key={stage.key} className="inline-flex items-center gap-1.5">
              {i > 0 && <span aria-hidden className="text-[var(--dim)]">→</span>}
              <button
                type="button"
                aria-label={`階段 ${stage.label}，負責 ${stage.memberNames.join("、")}`}
                className={`inline-flex items-center gap-1.5 rounded-full py-1 pr-2.5 pl-1 text-xs font-bold ${stateClass}`}
                onClick={() => setOpenStage(openStage === i ? null : i)}
              >
                {member && <Avatar text={member.avatar} color={member.color} size={20} />}
                {stage.label}
                <span className="font-medium opacity-80">{stage.memberNames.join("、")}</span>
                {stage.status === "done" && <Check size={13} />}
                {stage.status === "waiting" && <span>等回覆中</span>}
                {stage.status === "running" && <span>進行中</span>}
              </button>
            </span>
          );
        })}
      </div>
      <p className="mt-2 text-sm"><span className="font-bold">任務：</span>{workflow.task}</p>
      {workflow.status !== "done" && current && (
        <p className="mt-1 text-xs text-[var(--dim)]">
          目前：{current.label}（{current.memberNames.join("、")}）
          {workflow.stages[workflow.currentStage + 1]
            ? ` · 下一棒：${workflow.stages[workflow.currentStage + 1]?.label}（${workflow.stages[workflow.currentStage + 1]?.memberNames.join("、")}），這一棒完成後自動接續`
            : " · 最後一棒，完成後交最終版"}
        </p>
      )}
      {openStage !== null && workflow.stages[openStage] && (
        <p className="mt-1 rounded-xl bg-[var(--surface-2)] p-2.5 text-sm leading-relaxed">
          <strong>{workflow.stages[openStage].label} · {workflow.stages[openStage].memberNames.join("、")}</strong>
          <span className="block text-[var(--dim)]">為什麼選他：{workflow.stages[openStage].reason}</span>
        </p>
      )}
      {workflow.status === "waiting" && current && (
        <p className="mt-1.5 text-sm text-amber-700 dark:text-amber-400">
          「{current.label}」等 {current.memberNames.join("、")} 回覆中
          {waitingMins !== null && waitingMins > 0 ? `（已等約 ${waitingMins} 分鐘）` : ""}
          （直連自動回、網頁版小米中轉）；回覆一到，流程會自動接下一棒，不用開著頁面等。
          {stuck && " 等太久了：可以按「重新送出」再催一次，或「跳過這棒」讓流程往下走。"}
        </p>
      )}
      {workflow.status === "running" && !busy && (
        <p className="mt-1.5 text-sm text-amber-700 dark:text-amber-400">
          流程顯示進行中，但目前沒有在跑（可能頁面重開或中斷）。按「繼續流程」即可從目前階段恢復。
        </p>
      )}
      <div className="mt-1.5 flex flex-wrap gap-1.5">
        {workflow.status !== "done" && (
          <button type="button" disabled={busy} onClick={onContinue}
            className="inline-flex items-center gap-1 rounded-full bg-[var(--accent)] px-3 py-1.5 text-[13px] font-bold text-[var(--on-accent)] disabled:opacity-40">
            <Play size={14} /> {workflow.status === "waiting" ? "檢查並繼續" : "繼續流程"}
          </button>
        )}
        {workflow.status === "waiting" && current?.waitingMessageId && (
          <button type="button" disabled={busy} onClick={onRetryRelay}
            className="rounded-full bg-[var(--surface-2)] px-3 py-1.5 text-[13px] font-bold disabled:opacity-40">
            重新送出這棒
          </button>
        )}
        {(workflow.status === "waiting" || workflow.status === "stopped") && (
          <button type="button" disabled={busy} onClick={onSkip}
            className="rounded-full bg-[var(--surface-2)] px-3 py-1.5 text-[13px] font-bold disabled:opacity-40">
            跳過這棒
          </button>
        )}
        {workflow.status === "done" && (
          <button type="button" onClick={onExport}
            className="inline-flex items-center gap-1 rounded-full bg-[var(--accent)] px-3 py-1.5 text-[13px] font-bold text-[var(--on-accent)]">
            <Download size={14} /> 匯出存檔
          </button>
        )}
        {workflow.status !== "done" && (
          <button type="button" disabled={busy} onClick={onStop}
            className="rounded-full bg-[var(--surface-2)] px-3 py-1.5 text-[13px] font-medium disabled:opacity-40">
            中止流程
          </button>
        )}
        <button type="button" disabled={busy} onClick={onClear}
          className="rounded-full px-2.5 py-1.5 text-[13px] text-[var(--dim)] disabled:opacity-40">
          清除流程追蹤
        </button>
      </div>
      </Sheet>
      )}
    </section>
  );
}

type Debate = NonNullable<State["debate"]>;

function DebateBar({
  debate,
  busy,
  onContinue,
  onSkip,
  onRetryRelay,
  onStop,
  onClear,
}: {
  debate: Debate;
  busy: boolean;
  onContinue: () => void;
  onSkip: () => void;
  onRetryRelay: () => void;
  onStop: () => void;
  onClear: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const waitingName =
    debate.phase === "verdict"
      ? "小米裁判總結"
      : debate.memberNames[debate.progress];
  const needsAttention = debate.status === "stopped" || (debate.status === "running" && !busy);
  const statusLabel =
    debate.status === "done"
      ? `${debate.rounds} 回合已跑滿，裁判總結完成`
      : debate.status === "stopped"
        ? `停在第 ${Math.min(debate.round, debate.rounds)}/${debate.rounds} 回合，待處理`
        : debate.phase === "verdict"
          ? `${debate.rounds} 回合跑滿，等裁判總結`
          : `第 ${debate.round}/${debate.rounds} 回合${debate.status === "waiting" && waitingName ? `，等 ${waitingName} 回覆` : "進行中"}`;
  const sideLine = (side: "正方" | "反方") =>
    debate.memberNames.filter((_, i) => debate.sides[i] === side).join("、");
  return (
    <section aria-label="多回合辯論" className="border-b border-[var(--border)] bg-[var(--surface)] px-3">
      <button
        type="button"
        aria-expanded={expanded}
        aria-label={expanded ? "收合辯論詳情" : "展開辯論詳情"}
        onClick={() => setExpanded(!expanded)}
        className="flex min-h-9 w-full items-center gap-2 py-1 text-left text-[13px]"
      >
        <span className="inline-flex shrink-0 items-center gap-1 font-black">
          <Swords size={14} /> 辯論 {Math.min(debate.round, debate.rounds)}/{debate.rounds} 回合
        </span>
        {needsAttention && <span aria-hidden className="h-2 w-2 shrink-0 rounded-full bg-amber-500" />}
        <span className={`min-w-0 flex-1 truncate ${needsAttention ? "font-bold text-amber-700 dark:text-amber-400" : "text-[var(--dim)]"}`}>
          {statusLabel}{needsAttention ? " · 點開處理" : ""}
        </span>
        <ChevronDown size={15} aria-hidden className={`shrink-0 text-[var(--dim)] transition-transform ${expanded ? "rotate-180" : ""}`} />
      </button>
      {expanded && (
        <Sheet title="多回合辯論" onClose={() => setExpanded(false)}>
          <p className="text-sm"><span className="font-bold">議題：</span>{debate.topic}</p>
          <p className="mt-1 text-sm text-[var(--dim)]">
            正方：{sideLine("正方")}｜反方：{sideLine("反方")}｜每回合依序：{debate.memberNames.join(" → ")}
          </p>
          <p className="mt-1.5 text-sm text-[var(--dim)]">
            {debate.status === "done"
              ? "辯論結束，裁判總結在聊天紀錄裡。"
              : debate.status === "stopped"
                ? "這一棒卡住了（中轉失敗或中斷）：可以重新送出、跳過這棒讓辯論往下跑，或停止辯論。剩下的回合不會被默默吞掉。"
                : "外部成員回覆一到，伺服器自動接下一棒、下一回合，不用開著頁面等；跑滿回合數後小米裁判總結。"}
          </p>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {debate.status !== "done" && (
              <button type="button" disabled={busy} onClick={onContinue}
                className="inline-flex items-center gap-1 rounded-full bg-[var(--accent)] px-3 py-1.5 text-[13px] font-bold text-[var(--on-accent)] disabled:opacity-40">
                <Play size={14} /> {debate.status === "waiting" ? "檢查並繼續" : "繼續辯論"}
              </button>
            )}
            {debate.waitingMessageId && debate.status !== "done" && (
              <button type="button" disabled={busy} onClick={onRetryRelay}
                className="rounded-full bg-[var(--surface-2)] px-3 py-1.5 text-[13px] font-bold disabled:opacity-40">
                重新送出這棒
              </button>
            )}
            {(debate.status === "waiting" || debate.status === "stopped") && (
              <button type="button" disabled={busy} onClick={onSkip}
                className="rounded-full bg-[var(--surface-2)] px-3 py-1.5 text-[13px] font-bold disabled:opacity-40">
                跳過這棒
              </button>
            )}
            {debate.status !== "done" && (
              <button type="button" disabled={busy} onClick={onStop}
                className="rounded-full bg-[var(--surface-2)] px-3 py-1.5 text-[13px] font-medium disabled:opacity-40">
                停止辯論
              </button>
            )}
            {debate.status === "done" && (
              <button type="button" disabled={busy} onClick={onClear}
                className="rounded-full px-2.5 py-1.5 text-[13px] text-[var(--dim)] disabled:opacity-40">
                清除辯論追蹤
              </button>
            )}
          </div>
        </Sheet>
      )}
    </section>
  );
}

type GroupChat = NonNullable<State["groupChat"]>;

function GroupChatBar({
  chat,
  busy,
  onContinue,
  onSkip,
  onRetryRelay,
  onStop,
  onClear,
}: {
  chat: GroupChat;
  busy: boolean;
  onContinue: () => void;
  onSkip: () => void;
  onRetryRelay: () => void;
  onStop: () => void;
  onClear: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const waitingName = chat.memberNames[chat.progress];
  const needsAttention = chat.status === "stopped" || (chat.status === "running" && !busy);
  const statusLabel =
    chat.status === "done"
      ? chat.skippedNames.length > 0
        ? `${chat.rounds} 回合聊完，未參與：${[...new Set(chat.skippedNames)].join("、")}`
        : `${chat.rounds} 回合聊完，大家都參與了`
      : chat.status === "stopped"
        ? `停在第 ${Math.min(chat.round, chat.rounds)}/${chat.rounds} 回合，待處理`
        : `第 ${chat.round}/${chat.rounds} 回合${chat.status === "waiting" && waitingName ? `，等 ${waitingName} 接話` : "，大家接話中"}`;
  return (
    <section aria-label="群聊" className="border-b border-[var(--border)] bg-[var(--surface)] px-3">
      <button
        type="button"
        aria-expanded={expanded}
        aria-label={expanded ? "收合群聊詳情" : "展開群聊詳情"}
        onClick={() => setExpanded(!expanded)}
        className="flex min-h-9 w-full items-center gap-2 py-1 text-left text-[13px]"
      >
        <span className="inline-flex shrink-0 items-center gap-1 font-black">
          <MessagesSquare size={14} /> 群聊 {Math.min(chat.round, chat.rounds)}/{chat.rounds} 回合
        </span>
        {needsAttention && <span aria-hidden className="h-2 w-2 shrink-0 rounded-full bg-amber-500" />}
        <span className={`min-w-0 flex-1 truncate ${needsAttention ? "font-bold text-amber-700 dark:text-amber-400" : "text-[var(--dim)]"}`}>
          {statusLabel}{needsAttention ? " · 點開處理" : ""}
        </span>
        <ChevronDown size={15} aria-hidden className={`shrink-0 text-[var(--dim)] transition-transform ${expanded ? "rotate-180" : ""}`} />
      </button>
      {expanded && (
        <Sheet title="群聊" onClose={() => setExpanded(false)}>
          <p className="text-sm"><span className="font-bold">爸爸說：</span>{chat.topic}</p>
          <p className="mt-1 text-sm text-[var(--dim)]">
            參與者依序接話：{chat.memberNames.join(" → ")}，共 {chat.rounds} 回合
            {chat.skippedNames.length > 0 ? `；未參與（中轉失敗或跳過）：${[...new Set(chat.skippedNames)].join("、")}` : ""}
          </p>
          <p className="mt-1.5 text-sm text-[var(--dim)]">
            {chat.status === "done"
              ? "群聊結束，紀錄都在聊天裡。想再聊就說「群聊」。"
              : chat.status === "stopped"
                ? "這一棒卡住了（中轉失敗或中斷）：可以重新送出、跳過這棒讓群聊往下接，或停止群聊。剩下的回合不會被默默吞掉。"
                : "每位依序接話，後一位看得到前面剛說的；外部成員回覆一到自動接下一位，不用開著頁面等。爸爸隨時可插話，或打「停止群聊」。"}
          </p>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {chat.status !== "done" && (
              <button type="button" disabled={busy} onClick={onContinue}
                className="inline-flex items-center gap-1 rounded-full bg-[var(--accent)] px-3 py-1.5 text-[13px] font-bold text-[var(--on-accent)] disabled:opacity-40">
                <Play size={14} /> {chat.status === "waiting" ? "檢查並繼續" : "繼續群聊"}
              </button>
            )}
            {chat.waitingMessageId && chat.status !== "done" && (
              <button type="button" disabled={busy} onClick={onRetryRelay}
                className="rounded-full bg-[var(--surface-2)] px-3 py-1.5 text-[13px] font-bold disabled:opacity-40">
                重新送出這棒
              </button>
            )}
            {(chat.status === "waiting" || chat.status === "stopped") && (
              <button type="button" disabled={busy} onClick={onSkip}
                className="rounded-full bg-[var(--surface-2)] px-3 py-1.5 text-[13px] font-bold disabled:opacity-40">
                跳過這棒
              </button>
            )}
            {chat.status !== "done" && (
              <button type="button" disabled={busy} onClick={onStop}
                className="rounded-full bg-[var(--surface-2)] px-3 py-1.5 text-[13px] font-medium disabled:opacity-40">
                停止群聊
              </button>
            )}
            {chat.status === "done" && (
              <button type="button" disabled={busy} onClick={onClear}
                className="rounded-full px-2.5 py-1.5 text-[13px] text-[var(--dim)] disabled:opacity-40">
                清除群聊追蹤
              </button>
            )}
          </div>
        </Sheet>
      )}
    </section>
  );
}

export function App() {
  const queryClient = useQueryClient();
  // 重載還原：房間、模式、座位、草稿、一鍵流程任務都從 localStorage 回來，
  // 「開門中」只是等資料，爸爸打到一半的字不會消失。
  const [initialStore] = useState(loadComposerStore);
  const [roomId, setRoomId] = useState<number | undefined>(initialStore.roomId);
  const [mode, setMode] = useState<Mode>(initialStore.mode ?? "discuss");
  const [selected, setSelected] = useState<number[]>(initialStore.selected ?? []);
  const [draft, setDraft] = useState(
    initialStore.roomId ? (initialStore.drafts[String(initialStore.roomId)] ?? "") : "",
  );
  const [notice, setNotice] = useState("");
  const [panel, setPanel] = useState<"none" | "members" | "rooms">("none");
  const [workflowTaskOpen, setWorkflowTaskOpen] = useState(false);
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [workflowTask, setWorkflowTask] = useState(initialStore.workflowTask ?? "");
  const [workflowTaskError, setWorkflowTaskError] = useState("");
  const [typing, setTyping] = useState<Member[]>([]);
  const [busy, setBusy] = useState(false);
  const selectionInit = useRef(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const draftRef = useRef(draft);
  // 目前輸入框草稿屬於哪個房間（切房間時換上該房間自己的草稿，互不覆蓋）。
  const draftRoomRef = useRef<number | null>(initialStore.roomId ?? null);
  const composingRef = useRef(false);
  // 是否貼著聊天底部：爸爸往上翻或打字時，新訊息到來不硬把畫面拉走。
  const stickToBottomRef = useRef(true);
  const scrolledRoomRef = useRef<number | null>(null);

  // 重載先顯示本機快照（舊畫面立刻出來），背景抓最新資料即時更新：
  // 新訊息直接出現在聊天區，不閃「工作室開門中」。
  const [initialSnapshot] = useState(loadStateSnapshot);
  const snapshotData =
    initialSnapshot &&
    (!initialStore.roomId || initialSnapshot.roomId === initialStore.roomId)
      ? initialSnapshot.data
      : undefined;
  const state = useQuery({
    queryKey: ["state", roomId ?? 0],
    queryFn: () => api.getState(roomId ? { roomId } : {}),
    initialData: snapshotData,
    // 快照視為已過期：一掛載就背景刷新，新訊息即時補上，畫面不空白。
    initialDataUpdatedAt: 0,
    // 背景刷新/切房間時保留上一份畫面：不跳「開門中」、輸入框不卸載，
    // 打到一半的字與注音組字都不被打斷。
    placeholderData: keepPreviousData,
    refetchInterval: (query) => {
      const d = query.state.data;
      if (!d) return false;
      const relayPending = d.messages.some((m) => m.authorKind === "relay");
      const wfActive =
        d.activeRoom?.workflow?.status === "waiting" ||
        d.activeRoom?.workflow?.status === "running";
      const debateActive =
        d.debate?.status === "waiting" || d.debate?.status === "running";
      const groupChatActive =
        d.groupChat?.status === "waiting" || d.groupChat?.status === "running";
      // 即時顯示靠伺服器刷新通知；這裡是通知漏接時的備援，3 秒補抓一次。
      return relayPending || wfActive || debateActive || groupChatActive ? 3000 : false;
    },
  });
  const data = state.data;
  const members = useMemo(() => data?.members ?? [], [data]);
  const joined = members.filter((m) => m.enabled);
  const activeRoom = data?.activeRoom ?? null;
  const messages = data?.messages ?? [];

  // 刷新合併：連續動作（每一棒、每個狀態）不再各刷一次，120ms 內的
  // 刷新請求併成一次。伺服器通知本身已即時，這裡只是備援，不狂刷畫面。
  const invalidateRef = useRef<Promise<void> | null>(null);
  const invalidate = (): Promise<void> => {
    if (invalidateRef.current) return invalidateRef.current;
    const promise = new Promise<void>((resolve) => {
      window.setTimeout(() => {
        invalidateRef.current = null;
        void queryClient
          .invalidateQueries({ queryKey: ["state"] })
          .then(
            () => resolve(),
            () => resolve(),
          );
      }, 120);
    });
    invalidateRef.current = promise;
    return promise;
  };

  // 每次成功載入就更新本機快照；掛載只記一次，供日後對照閃爍原因。
  const mountRecordedRef = useRef(false);
  useEffect(() => {
    if (!mountRecordedRef.current) {
      mountRecordedRef.current = true;
      recordMount(Boolean(snapshotData));
    }
    // 只在掛載時記一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (data && !state.isPlaceholderData) saveStateSnapshot(data);
  }, [data, state.isPlaceholderData]);

  const host = joined.find((m) => m.kind === "builtin") ?? joined[0];

  // 草稿即打即存（同步寫入，不等 debounce；重載發生在任何一刻都還在）。
  const setDraftAndPersist = (value: string, forRoomId?: number) => {
    draftRef.current = value;
    setDraft(value);
    const targetRoomId = forRoomId ?? draftRoomRef.current;
    if (targetRoomId !== null && targetRoomId !== undefined) {
      updateComposerStore((store) => {
        if (value) store.drafts[String(targetRoomId)] = value;
        else delete store.drafts[String(targetRoomId)];
      });
    }
  };

  const chooseReplyTo = (message: Message | null) => {
    setReplyTo(message);
    const targetRoomId = draftRoomRef.current;
    if (targetRoomId !== null) {
      updateComposerStore((store) => {
        if (message) store.replyToIds[String(targetRoomId)] = message.id;
        else delete store.replyToIds[String(targetRoomId)];
      });
    }
  };

  // 模式/座位/一鍵流程任務也即改即存，重載後回到原樣。
  useEffect(() => {
    updateComposerStore((store) => {
      store.mode = mode;
    });
  }, [mode]);
  useEffect(() => {
    updateComposerStore((store) => {
      store.selected = selected;
    });
  }, [selected]);
  useEffect(() => {
    updateComposerStore((store) => {
      store.workflowTask = workflowTask;
    });
  }, [workflowTask]);

  // 房間確定後換上該房間的草稿；切房間時舊房間草稿已即打即存，不會被蓋掉。
  useEffect(() => {
    const id = activeRoom?.id;
    if (!id) return;
    updateComposerStore((store) => {
      store.roomId = id;
    });
    if (draftRoomRef.current !== id) {
      draftRoomRef.current = id;
      const stored = loadComposerStore().drafts[String(id)] ?? "";
      draftRef.current = stored;
      setDraft(stored);
      setReplyTo(null);
    }
  }, [activeRoom?.id]);

  // 指定回覆還原：重載後引用還在；原訊息已被清掉/刪掉就清掉殘留紀錄。
  useEffect(() => {
    const id = activeRoom?.id;
    if (!id || replyTo) return;
    const storedId = loadComposerStore().replyToIds[String(id)];
    if (!storedId) return;
    const target = messages.find((m) => m.id === storedId);
    if (target) {
      setReplyTo(target);
    } else if (!state.isFetching) {
      updateComposerStore((store) => {
        delete store.replyToIds[String(id)];
      });
    }
  }, [activeRoom?.id, messages, replyTo, state.isFetching]);

  // 手動備援草稿清理：那棒已不是待回覆狀態（已貼回/已取消）就刪殘留。
  useEffect(() => {
    const stored = loadComposerStore().relayReplies;
    const stale = Object.keys(stored).filter((key) => {
      const m = messages.find((msg) => String(msg.id) === key);
      return m !== undefined && m.authorKind !== "relay";
    });
    if (stale.length > 0) {
      updateComposerStore((store) => {
        for (const key of stale) delete store.relayReplies[key];
      });
    }
  }, [messages]);

  // 頁面被收走前再補存一次輸入框現值（含還沒組完的注音），不漏最後幾個字。
  useEffect(() => {
    const saveComposerNow = () => {
      const el = composerRef.current;
      const targetRoomId = draftRoomRef.current;
      if (!el || targetRoomId === null) return;
      const value = el.value;
      updateComposerStore((store) => {
        if (value) store.drafts[String(targetRoomId)] = value;
        else delete store.drafts[String(targetRoomId)];
      });
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") saveComposerNow();
    };
    window.addEventListener("pagehide", saveComposerNow);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", saveComposerNow);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  useEffect(() => {
    if (!selectionInit.current && members.length > 0) {
      selectionInit.current = true;
      // 重載還原的座位還有效就保留，不重置成只有小米。
      const restored = selected.filter((id) =>
        members.some((m) => m.id === id && m.enabled),
      );
      if (restored.length > 0) {
        if (restored.length !== selected.length) setSelected(restored);
        return;
      }
      const h =
        members.find((m) => m.enabled && m.kind === "builtin") ??
        members.find((m) => m.enabled);
      setSelected(h ? [h.id] : []);
    }
    // 只在成員首次載入時決定預設座位
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [members]);

  const resizeComposer = () => {
    const el = composerRef.current;
    if (el) {
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, 132)}px`;
    }
  };

  useEffect(() => {
    // 注音組字中不動輸入框高度，避免組字被版面重排打斷。
    if (!composingRef.current) resizeComposer();
  }, [draft]);

  // 追蹤爸爸是不是貼著底部；往上翻看舊訊息時，背景新訊息不硬拉畫面。
  useEffect(() => {
    const el = scrollRef.current?.parentElement;
    if (!el) return;
    const onScroll = () => {
      stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [activeRoom?.id]);

  useEffect(() => {
    // scrollRef 掛在訊息內容上，真正捲動的是它的父層 OneScreen.Fill。
    const el = scrollRef.current?.parentElement;
    if (!el || !activeRoom) return;
    const roomChanged = scrolledRoomRef.current !== activeRoom.id;
    if (roomChanged) {
      scrolledRoomRef.current = activeRoom.id;
      stickToBottomRef.current = true;
    }
    if (stickToBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [messages.length, typing.length, activeRoom]);

  const clearChat = useMutation({
    mutationFn: () => api.clearMessages({ roomId: activeRoom?.id ?? 0 }),
    onSuccess: async () => {
      clearStateSnapshot();
      setConfirmClear(false);
      chooseReplyTo(null);
      await invalidate();
      setNotice("聊天內容已清空。之後小米中轉或直連，會為所有 AI 開新聊天。");
    },
    onError: () => setNotice("清空失敗，請再試一次。"),
  });

  const deleteMessage = useMutation({
    mutationFn: (id: number) => api.deleteMessage({ id }),
    onSuccess: invalidate,
    onError: () => setNotice("刪除訊息失敗，請再試一次。"),
  });

  // 爸爸的話預設只由小米（主持）主要接收回答；只有明確指向才叫其他成員：
  // @成員名、「GPT 你…/請 GPT…/讓 GPT…」這類點名句式、@全體/點名，或本輪點座位指定。
  // 單純提到名字（例如「GPT 之前說…」）不觸發。
  const explicitlyDirected = (text: string, m: Member): boolean => {
    const esc = m.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const patterns = [
      new RegExp(`@${esc}(?![A-Za-z0-9])`, "i"),
      new RegExp(`(^|[，。！？、；：\\s])${esc}\\s*(你|來|請|幫|回答|回覆|說說|講講|看一下|檢查|審查|規劃|執行|批評|負責)`, "i"),
      new RegExp(`(請|叫|讓|問|派|找|邀請)\\s*${esc}(?![A-Za-z0-9])`, "i"),
      new RegExp(`(^|[，。！？\\s])${esc}\\s*[，、：:]`, "i"),
    ];
    if (patterns.some((re) => re.test(text))) return true;
    // 以角色明確指向（例如「審查者回答」「請執行者來」），主持角色即小米本人不另算。
    if (m.role.length >= 2 && m.role !== "主持") {
      const roleEsc = m.role.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (
        new RegExp(`@${roleEsc}`).test(text) ||
        new RegExp(`(請|叫|讓)\\s*${roleEsc}`).test(text) ||
        new RegExp(`${roleEsc}(者)?\\s*(你|來|回答|回覆|說說|檢查|審查)`).test(text)
      ) {
        return true;
      }
    }
    return false;
  };

  // 「某位先不理了」這類排除句式：全體輪次把這位剔除，不叫他。
  // 常見拼寫別名也要認（爸爸打過 Gork），不然那位還是被叫進來；
  // 別名只對名單上實際存在的成員生效，人移除了就不會被叫。
  const NAME_ALIASES: Record<string, string[]> = {
    grok: ["Grok", "Gork"],
    gpt: ["GPT", "ChatGPT"],
    claude: ["Claude", "克勞德"],
    gemini: ["Gemini"],
    groq: ["Groq"],
  };
  const excludedFrom = (text: string): Member[] =>
    joined.filter((m) => {
      const names = NAME_ALIASES[m.name.toLowerCase()] ?? [m.name];
      return names.some((name) => {
        const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return (
          new RegExp(`${esc}[^，。！？]{0,6}(先不理|不用|不要|排除|跳過|不參加|先休息|先不用)`, "i").test(text) ||
          new RegExp(`(排除|不用叫|不要叫|先不叫)\\s*${esc}`, "i").test(text)
        );
      });
    });

  // 群聊句式：爸爸說「群聊／你們聊天／隨便聊一下」就是要全員參與接話，
  // 不是只叫小米一人回。以前這些句式沒被認出，小米獨講、其他人沒收到。
  // 「群聊有障礙」這類抱怨句不觸發（群聊後面接的是問題描述，不是命令）。
  const isGroupChat = (text: string): boolean =>
    /(^|[，。！？、\s])群聊(吧|一下|開始|模式|起來|囉|啦|[。！!？?、\s]|$)/.test(text) ||
    /(開始|來|開)群聊/.test(text) ||
    /你們(自己|大家|幾個|全部)?[^，。！？]{0,10}(聊聊天|聊天|聊聊|聊一下|隨便聊|閒聊|接話)/.test(text) ||
    /(大家|全體|所有人|每個人)[^，。！？]{0,8}(聊聊天|聊天|聊聊|閒聊|接話)/.test(text) ||
    /(一起|互相)(聊聊天|聊天|聊聊|接話)/.test(text) ||
    /(隨便聊|自由聊天|開始聊天|聊起來|閒聊一下|聊聊天吧)/.test(text);

  const callsEveryone = (text: string): boolean =>
    isGroupChat(text) ||
    /@(全體|all)/i.test(text) ||
    /(點名|報到|全體回答|大家都回答|所有人回答|一起回答|都回答|每個人回答|全部回答)/.test(text) ||
    // 「剩下所有人進行5回合交叉辯論」「大家參與辯論」也是叫全體
    /(剩下|其餘)(所有人|的?人|成員)/.test(text) ||
    /(所有人|全體|每個人|大家)(都|一起|參與|進行|辯論|討論|發言|來說)/.test(text);

  const respondersFor = (text: string): Member[] => {
    if (callsEveryone(text)) {
      const excluded = excludedFrom(text);
      const rest = joined.filter((m) => !excluded.some((e) => e.id === m.id));
      return rest.length > 0 ? rest : joined;
    }
    const directed = joined.filter((m) => explicitlyDirected(text, m));
    if (directed.length > 0) return directed;
    const seated = joined.filter((m) => selected.includes(m.id));
    if (seated.length > 0) return seated;
    return host ? [host] : [];
  };

  const stageInstructionFor = (index: number, total: number, member: Member): string | undefined => {
    if (mode === "debate") {
      if (index === 0) return "你是正方：主張並論證你的立場。";
      if (index === 1) return "你是反方：反駁正方上一點，提出你的立場。";
      return "你是裁判：總結雙方論點，判定哪邊較有道理並說明理由。";
    }
    if (mode === "split") {
      return `你是分工流程第 ${index + 1} 棒（共 ${total} 棒），角色「${member.role}」，產出交給下一棒。`;
    }
    return undefined;
  };

  const mentionedOthers = (text: string): Member[] =>
    joined.filter(
      (m) =>
        m.id !== host?.id &&
        (text.toLowerCase().includes(m.name.toLowerCase()) ||
          (m.role.length >= 2 && text.includes(m.role))),
    );

  // 「5回合辯論」「辯論五輪」：解析回合數，交伺服器逐回合跑滿，
  // 不再只跑一輪就停（爸爸回報的 bug：以前根本沒人解析回合數）。
  const debateRoundsIn = (text: string): number | null => {
    if (mode !== "debate" && !/辯論/.test(text)) return null;
    const m = text.match(/(\d{1,2}|[一二兩三四五六七八九十])\s*(回合|輪)/);
    if (!m || !m[1]) return null;
    const cn: Record<string, number> = { 一: 1, 二: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
    const n = cn[m[1]] ?? Number(m[1]);
    return Number.isInteger(n) && n >= 2 ? Math.min(n, 10) : null;
  };

  const debateParticipantsFor = (text: string, responders: Member[]): Member[] => {
    const excluded = excludedFrom(text);
    let base: Member[];
    if (callsEveryone(text)) {
      base = joined.filter((m) => !excluded.some((e) => e.id === m.id));
    } else if (responders.length >= 2) {
      base = responders.filter((m) => !excluded.some((e) => e.id === m.id));
    } else {
      // 沒點名也沒選座位、只說「進行N回合辯論」：預設全員（扣掉明說不參加的）。
      base = joined.filter((m) => !excluded.some((e) => e.id === m.id));
    }
    // 主持排第一（正方先發），其餘依座位順序，正/反交替分邊。
    const ordered = [...base].sort((a, b) =>
      a.id === host?.id ? -1 : b.id === host?.id ? 1 : 0,
    );
    return ordered;
  };

  const debateNotice = (debate: Debate | null, error: string | null) => {
    if (error && error !== "辯論進行中") {
      setNotice(`${error} 處理後按辯論列的「繼續辯論」，或「跳過這棒」。`);
      return;
    }
    if (!debate) return;
    if (debate.status === "done") {
      setNotice(`辯論 ${debate.rounds} 回合跑滿，裁判總結完成。`);
    } else if (debate.status === "waiting") {
      const name = debate.phase === "verdict" ? "小米裁判" : debate.memberNames[debate.progress];
      setNotice(`辯論第 ${Math.min(debate.round, debate.rounds)}/${debate.rounds} 回合，等 ${name ?? "下一位"} 回覆；回覆一到自動接下一棒，跑滿 ${debate.rounds} 回合才停。`);
    } else {
      setNotice(`辯論進行中：第 ${Math.min(debate.round, debate.rounds)}/${debate.rounds} 回合。`);
    }
  };

  const startDebate = async (text: string, rounds: number, participants: Member[]) => {
    if (!activeRoom) return;
    const result = await api.startDebate({
      roomId: activeRoom.id,
      topic: text,
      rounds,
      memberIds: participants.map((m) => m.id),
    });
    await invalidate();
    debateNotice(result.debate, result.error);
  };

  // 群聊回合數：「聊3回合」照打的；「聊10分鐘」換算回合（每回合全員接話
  // 一輪、外部中轉要時間，約 4 分鐘一回合）；沒說就預設 2 回合，
  // 每位至少接兩次話才像真的在聊，不是每人講一句就散。
  const groupChatRoundsIn = (text: string): number => {
    const cn: Record<string, number> = { 一: 1, 二: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
    const roundMatch = text.match(/(\d{1,2}|[一二兩三四五六七八九十])\s*(回合|輪)/);
    if (roundMatch?.[1]) {
      const n = cn[roundMatch[1]] ?? Number(roundMatch[1]);
      if (Number.isInteger(n) && n >= 1) return Math.min(n, 5);
    }
    const minuteMatch = text.match(/(\d{1,3}|[一二兩三四五六七八九十]+)\s*分鐘/);
    if (minuteMatch?.[1]) {
      const n = cn[minuteMatch[1]] ?? Number(minuteMatch[1]);
      if (Number.isInteger(n) && n >= 1) {
        return Math.max(2, Math.min(4, Math.ceil(n / 4)));
      }
    }
    return 2;
  };

  const groupChatParticipantsFor = (
    text: string,
    responders: Member[],
    seated = false,
  ): Member[] => {
    const excluded = excludedFrom(text);
    const notExcluded = (m: Member) => !excluded.some((e) => e.id === m.id);
    // 明確指定對象（「GPT 跟 Claude 你們聊聊」「@GPT @Claude 群聊」）就只邀
    // 那幾位加小米，不拉全員；明說全體/大家/所有人，或沒指定對象，才全員。
    const explicitEveryone = /(@全體|全體|所有人|每個人|大家|全部人|全部成員)/.test(text);
    const directed = joined.filter((m) => explicitlyDirected(text, m) && notExcluded(m));
    const mentioned = joined.filter(
      (m) =>
        m.id !== host?.id &&
        notExcluded(m) &&
        (NAME_ALIASES[m.name.toLowerCase()] ?? [m.name]).some((name) =>
          text.toLowerCase().includes(name.toLowerCase()),
        ),
    );
    const specified = directed.length > 0 ? directed : mentioned;
    let base: Member[];
    if (seated && responders.length >= 2) {
      base = responders.filter(notExcluded);
    } else if (!explicitEveryone && specified.length >= 2) {
      base = specified;
    } else {
      base = joined.filter(notExcluded);
    }
    // 小米也加入接話（除非明說不用他），排第一開話題。
    if (host && notExcluded(host) && !base.some((m) => m.id === host.id)) {
      base = [host, ...base];
    }
    return [...base].sort((a, b) =>
      a.id === host?.id ? -1 : b.id === host?.id ? 1 : 0,
    );
  };

  type GroupChatState = NonNullable<State["groupChat"]>;
  const groupChatNotice = (chat: GroupChatState | null, error: string | null) => {
    if (error && error !== "群聊進行中") {
      setNotice(`${error} 處理後按群聊列的「繼續群聊」，或「跳過這棒」。`);
      return;
    }
    if (!chat) return;
    if (chat.status === "done") {
      setNotice(
        chat.skippedNames.length > 0
          ? `群聊 ${chat.rounds} 回合聊完，未參與（中轉失敗或跳過）：${[...new Set(chat.skippedNames)].join("、")}。`
          : `群聊 ${chat.rounds} 回合聊完，${chat.memberNames.join("、")} 都參與了。`,
      );
    } else if (chat.status === "waiting") {
      const name = chat.memberNames[chat.progress];
      setNotice(`群聊第 ${Math.min(chat.round, chat.rounds)}/${chat.rounds} 回合，等 ${name ?? "下一位"} 接話；回覆一到自動接下一位，跑滿 ${chat.rounds} 回合才停。`);
    } else {
      setNotice(`群聊進行中：第 ${Math.min(chat.round, chat.rounds)}/${chat.rounds} 回合，大家依序接話。`);
    }
  };

  const startGroupChat = async (text: string, participants: Member[]) => {
    if (!activeRoom) return;
    const result = await api.startGroupChat({
      roomId: activeRoom.id,
      topic: text,
      rounds: groupChatRoundsIn(text),
      memberIds: participants.map((m) => m.id),
    });
    await invalidate();
    groupChatNotice(result.groupChat, result.error);
  };

  const runResponders = async (
    responders: Member[],
    snapshotId?: number,
    judgeCandidates: Member[] = [],
    userText = "",
  ) => {
    if (!activeRoom || responders.length === 0) return;
    const errors: string[] = [];
    const replied: string[] = [];
    const waiting: string[] = [];
    let inviteIds: number[] = [];
    let dispatchNotice = "";
    const runOne = async (
      member: Member,
      index: number,
      total: number,
      opts?: {
        stage?: string;
        judge?: Member[];
        parallel?: boolean;
        dispatchNow?: boolean;
        snapshot?: boolean;
        integrate?: { batchId: string; expected: number; hostId: number };
      },
    ) => {
      const result = await api.runTurn({
        roomId: activeRoom.id,
        memberId: member.id,
        mode,
        stageInstruction: opts?.stage ?? stageInstructionFor(index, total, member),
        // 不用排隊的輪次用同一份快照：每位只看爸爸這句與既有紀錄，不等也不看別人本輪回覆。
        contextUpToId: opts?.snapshot ? snapshotId : undefined,
        judgeInviteMemberIds: opts?.judge?.map((m) => m.id),
        parallel: opts?.parallel,
        dispatchNow: opts?.dispatchNow,
        integrateBatchId: opts?.integrate?.batchId,
        integrateExpected: opts?.integrate?.expected,
        hostMemberId: opts?.integrate?.hostId,
      });
      if (!result.ok && result.error) errors.push(result.error);
      if (result.ok && result.message?.authorKind === "relay") waiting.push(member.name);
      else if (result.ok) replied.push(member.name);
      if (result.inviteMemberIds.length > 0) inviteIds = result.inviteMemberIds;
      await invalidate();
      return result;
    };
    // 一批發言者先由小米分析要不要排隊：不需看其他人回覆（如點名、各自回答）
    // 就同時送出；需要回應/接續前一位才依序，排隊卡送出時會帶上前一位回覆。
    const runBatch = async (
      batch: Member[],
      stageFor: (member: Member, index: number) => string | undefined,
      opts?: { integrateAfter?: boolean },
    ) => {
      // 這批有外部成員且要整合：登記待整合批次，外部全部回來/失敗後
      // 伺服器自動由小米整合收尾（頁面關著也會做），不再靠這裡等。
      const externalBatch = batch.filter((m) => m.kind === "external");
      const integrate =
        opts?.integrateAfter && host && externalBatch.length > 0
          ? {
              batchId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
              expected: externalBatch.length,
              hostId: host.id,
            }
          : undefined;
      const stageWithProvisional = (member: Member, index: number) => {
        const stage = stageFor(member, index);
        if (integrate && member.id === host?.id) {
          const note = "本輪還有外部成員回覆未到：先講暫定看法、不要下最終結論，等他們回來你會再整合收尾。";
          return stage ? `${stage}\n${note}` : note;
        }
        return stage;
      };
      if (batch.length === 0) return;
      let parallel = mode === "race";
      if (batch.length > 1) {
        try {
          const plan = await api.planDispatch({
            roomId: activeRoom.id,
            memberIds: batch.map((m) => m.id),
            mode,
            userText,
          });
          parallel = plan.parallel;
          dispatchNotice = `小米判斷：${plan.parallel ? "不用排隊，同時送出" : "需要排隊，依序送出"}（${plan.reason}）`;
          setNotice(dispatchNotice);
        } catch {
          parallel = mode !== "debate" && mode !== "split";
        }
      }
      if (parallel) {
        setTyping(batch.filter((m) => m.kind === "builtin"));
        await Promise.all(
          batch.map((m, i) =>
            runOne(m, i, batch.length, {
              stage: stageWithProvisional(m, i),
              parallel: true,
              dispatchNow: true,
              snapshot: true,
              integrate: m.kind === "external" ? integrate : undefined,
            }).catch(() => errors.push(`${m.name} 發言失敗，請再試一次`)),
          ),
        );
      } else {
        for (let i = 0; i < batch.length; i++) {
          const member = batch[i];
          if (!member) continue;
          setTyping(member.kind === "builtin" ? [member] : []);
          try {
            await runOne(member, i, batch.length, {
              stage: stageWithProvisional(member, i),
              integrate: member.kind === "external" ? integrate : undefined,
              // 本輪第一位/單人發言立刻送，不排在其他進行中的中轉後面；
              // 後面的依序排隊，等前一位回覆到了再送（提示詞會帶上他的回覆）。
              dispatchNow: i === 0,
            });
          } catch {
            errors.push(`${member.name} 發言失敗，請再試一次`);
          }
        }
      }
    };
    if (judgeCandidates.length > 0 && responders.length === 1 && responders[0]?.id === host?.id) {
      // 沒明確點名、但提到其他 AI：先給小米判斷需不需要叫他們。
      const member = responders[0];
      if (member) {
        setTyping([member]);
        try {
          await runOne(member, 0, 1, { judge: judgeCandidates, dispatchNow: true });
        } catch {
          errors.push(`${member.name} 發言失敗，請再試一次`);
        }
      }
    } else {
      const mixedWithHost =
        mode === "discuss" &&
        host !== undefined &&
        responders.some((m) => m.id === host.id) &&
        responders.some((m) => m.kind === "external") &&
        !/(點名|報到)/.test(userText) &&
        !isGroupChat(userText);
      await runBatch(
        responders,
        (m, i) => stageInstructionFor(i, responders.length, m),
        { integrateAfter: mixedWithHost },
      );
    }
    // 小米判斷需要被提到的成員回應：同樣先分析要不要排隊，回來後小米整合收尾（不再二次邀請）。
    const invited = joined.filter(
      (m) => inviteIds.includes(m.id) && !responders.some((r) => r.id === m.id),
    );
    if (invited.length > 0 && host) {
      await runBatch(
        invited,
        () => "小米按缺口邀請你：只交付與你有關的那一塊，先結論後理由，最多一輪；沒有新資訊就短回。",
        { integrateAfter: true },
      );
      if (invited.some((m) => m.kind === "external")) {
        // 外部回覆還在路上：伺服器已登記待整合，全部回來或失敗後
        // 小米自動整合收尾，爸爸不用守著頁面。
        setNotice(
          `已邀 ${invited.map((m) => m.name).join("、")} 補位；等他們回來（或失敗標未驗證）後，小米會自動整合收尾。`,
        );
      } else if (invited.every((m) => replied.includes(m.name))) {
        setTyping([host]);
        try {
          await runOne(host, 0, 1, {
            stage: "整合被邀請成員的回覆，只交一份最終版給爸爸；只採用會改變結論、風險或交付內容的意見，其餘略過不致謝；不要再邀請其他成員。",
            dispatchNow: true,
          });
        } catch {
          errors.push("小米整合收尾失敗");
        }
      }
    }
    setTyping([]);
    const summaryParts: string[] = [];
    if (dispatchNotice) summaryParts.push(dispatchNotice);
    if (responders.length > 1 || waiting.length > 0) {
      if (replied.length > 0) summaryParts.push(`已回覆：${[...new Set(replied)].join("、")}`);
      if (waiting.length > 0)
        summaryParts.push(`等待回覆（未驗證：已送出待確認，還不能算上線，不阻塞你先看已回覆的）：${[...new Set(waiting)].join("、")}`);
    }
    if (errors.length > 0) summaryParts.push(errors.join("；"));
    if (summaryParts.length > 0) setNotice(summaryParts.join("；"));
  };

  const send = async () => {
    const text = draft.trim();
    if (!text || !activeRoom || busy) return;
    setBusy(true);
    setNotice("");
    const replyTarget = replyTo;
    const sentRoomId = activeRoom.id;
    // 按下送出立刻清框：爸爸馬上打下一句也不會被「送出完成才清」吃掉。
    // 貼上失敗才把原文還原回來（輸入框還是空的時候）。
    setDraftAndPersist("", sentRoomId);
    chooseReplyTo(null);
    stickToBottomRef.current = true;
    let posted = false;
    try {
      const { message } = await api.postUserMessage({
        roomId: sentRoomId,
        body: text,
        replyToId: replyTarget?.id,
      });
      posted = true;
      await invalidate();
      let responders = respondersFor(text);
      const replyMember = replyTarget?.memberId
        ? joined.find((m) => m.id === replyTarget.memberId)
        : undefined;
      if (
        replyMember &&
        responders.length === 1 &&
        responders[0]?.id === host?.id &&
        replyMember.id !== host?.id
      ) {
        responders = [replyMember];
      }
      const rounds = debateRoundsIn(text);
      const participants = rounds ? debateParticipantsFor(text, responders) : [];
      const activeChat = data?.groupChat;
      if (
        activeChat &&
        activeChat.status !== "done" &&
        /^(停止群聊|結束群聊|不要聊了|別聊了|停下來|停)$/.test(text)
      ) {
        await api.stopGroupChat({ roomId: sentRoomId });
        await invalidate();
        setNotice("群聊已停止，已聊的回合保留在紀錄裡。");
      } else if (rounds && participants.length >= 2) {
        await startDebate(text, rounds, participants);
      } else if (mode === "discuss" && isGroupChat(text)) {
        // 群聊走伺服器引擎：全員依序接話、多回合，不再只叫小米一人回。
        const chatParticipants = groupChatParticipantsFor(text, responders);
        if (chatParticipants.length >= 2) {
          await startGroupChat(text, chatParticipants);
        } else {
          setNotice("群聊至少要 2 位成員，先到成員名單把人加進來。");
        }
      } else if (responders.length === 0) {
        setNotice("訊息已貼上。點上方座位選成員，再按「成員發言」。");
      } else {
        // 沒明確點名、但提到其他 AI：先給小米判斷需不需要叫他們。
        const judge =
          mode === "discuss" &&
          responders.length === 1 &&
          responders[0]?.id === host?.id &&
          !replyTarget?.memberId
            ? mentionedOthers(text)
            : [];
        await runResponders(responders, message.id, judge, text);
      }
      // 本輪指定只用一次：下一句回到預設只有小米主要回覆。
      setSelected(host ? [host.id] : []);
    } catch {
      if (!posted) {
        if (!draftRef.current) setDraftAndPersist(text, sentRoomId);
        if (replyTarget) {
          setReplyTo(replyTarget);
          updateComposerStore((store) => {
            store.replyToIds[String(sentRoomId)] = replyTarget.id;
          });
        }
        setNotice("送出失敗，草稿已保留在輸入框，請再試一次。");
      } else {
        setNotice("訊息已送出，但後續處理失敗；訊息還在聊天紀錄裡。");
      }
    } finally {
      setBusy(false);
      setTyping([]);
    }
  };

  const speakNow = async () => {
    if (!activeRoom || busy) return;
    const responders = joined.filter((m) => selected.includes(m.id));
    if (responders.length === 0) {
      setNotice("先點上方座位，選本輪要發言的成員。");
      return;
    }
    if (mode !== "discuss" && responders.length < 2) {
      setNotice(`「${MODES.find((m) => m.id === mode)?.label}」至少要 2 位：先點座位多選成員，或訊息打 @全體。`);
      return;
    }
    setBusy(true);
    setNotice("");
    try {
      const lastText = [...messages].reverse().find((m) => m.authorKind === "user")?.body ?? "";
      const rounds = debateRoundsIn(lastText);
      if (rounds && responders.length >= 2) {
        await startDebate(lastText, rounds, debateParticipantsFor(lastText, responders));
      } else if (mode === "discuss" && isGroupChat(lastText) && responders.length >= 2) {
        await startGroupChat(lastText, groupChatParticipantsFor(lastText, responders, true));
      } else {
        await runResponders(responders, messages[messages.length - 1]?.id, [], lastText);
      }
      setSelected(host ? [host.id] : []);
    } finally {
      setBusy(false);
      setTyping([]);
    }
  };

  const saveWorkflow = async (wf: Workflow) => {
    if (!activeRoom) return;
    await api.updateWorkflow({ roomId: activeRoom.id, workflow: wf });
    await invalidate();
  };

  const workflowNotice = (wf: Workflow | null, error: string | null) => {
    if (error && error !== "流程進行中") {
      setNotice(`${error} 處理後按「繼續流程」，或「跳過這棒」。`);
      return;
    }
    if (!wf) return;
    const stage = wf.stages[wf.currentStage];
    if (wf.status === "waiting" && stage) {
      setNotice(`「${stage.label}」等 ${stage.memberNames.join("、")} 回覆中；回覆一到流程自動接下一棒。`);
    } else if (wf.status === "done") {
      setNotice("協作流程完成：最終版在聊天紀錄裡，未完成的已標未驗證。可以匯出存檔了。");
    } else if (error === "流程進行中") {
      setNotice("流程進行中，稍等一下。");
    }
  };

  const lastUserBody = [...messages].reverse().find((m) => m.authorKind === "user")?.body ?? "";

  // 點「一鍵流程」只打開安排任務，不直接跑；任務由爸爸填好、按開始才啟動。
  // 絕不拿上一句話或房間目標自動當任務（那正是「沒叫我安排就自己跑」的原因）。
  const openWorkflowTask = () => {
    if (!activeRoom || busy) return;
    if (joined.length === 0) {
      setNotice("還沒有成員加入，先到成員名單加入成員。");
      return;
    }
    // 已打好但還沒啟動的任務草稿不覆蓋；只有任務欄是空的才帶入輸入框內容。
    if (!workflowTask.trim() && draft.trim()) setWorkflowTask(draft.trim());
    setWorkflowTaskError("");
    setWorkflowTaskOpen(true);
  };

  const startWorkflow = async () => {
    if (!activeRoom || busy) return;
    const task = workflowTask.trim();
    if (!task) {
      setWorkflowTaskError("先安排任務：寫下要大家協作完成什麼，再按「開始流程」。");
      return;
    }
    if (joined.length === 0) {
      setWorkflowTaskError("還沒有成員加入，先到成員名單加入成員。");
      return;
    }
    setWorkflowTaskOpen(false);
    setBusy(true);
    setNotice("");
    const draftText = draft.trim();
    const sentRoomId = activeRoom.id;
    // 任務就是輸入框那句時立刻清框，不等流程跑完才清（免得吃掉接著打的字）。
    if (draftText === task) setDraftAndPersist("", sentRoomId);
    stickToBottomRef.current = true;
    let posted = false;
    try {
      // 任務若就是爸爸上一句話（他自己點了「用上一句」），不重複貼一次。
      const alreadyPosted = !draftText && task === lastUserBody;
      posted = alreadyPosted;
      if (!alreadyPosted) {
        await api.postUserMessage({ roomId: sentRoomId, body: task });
        posted = true;
        await invalidate();
      }
      await api.planWorkflow({ roomId: sentRoomId, task });
      await invalidate();
      const result = await api.advanceWorkflow({ roomId: sentRoomId });
      await invalidate();
      // 流程真的啟動了才清任務草稿；失敗保留，重新打開面板還在。
      setWorkflowTask("");
      workflowNotice(result.workflow, result.error);
    } catch {
      if (!posted && draftText === task && !draftRef.current) {
        setDraftAndPersist(task, sentRoomId);
      }
      setNotice("啟動協作流程失敗，任務草稿已保留，再按「一鍵流程」可重試。");
    } finally {
      setBusy(false);
      setTyping([]);
    }
  };

  const continueWorkflow = async () => {
    if (!activeRoom || busy) return;
    setBusy(true);
    setNotice("");
    try {
      const result = await api.advanceWorkflow({ roomId: activeRoom.id });
      await invalidate();
      workflowNotice(result.workflow, result.error);
    } catch {
      setNotice("繼續流程失敗，請再試一次。");
    } finally {
      setBusy(false);
      setTyping([]);
    }
  };

  const skipWorkflowTurn = async () => {
    if (!activeRoom || busy) return;
    setBusy(true);
    setNotice("");
    try {
      const result = await api.skipWorkflowTurn({ roomId: activeRoom.id });
      await invalidate();
      workflowNotice(result.workflow, result.error);
    } catch {
      setNotice("跳過這棒失敗，請再試一次。");
    } finally {
      setBusy(false);
      setTyping([]);
    }
  };

  const retryWorkflowRelay = async () => {
    const wf = activeRoom?.workflow;
    const stage = wf?.stages[wf.currentStage];
    if (!stage?.waitingMessageId || busy) return;
    setBusy(true);
    setNotice("");
    try {
      const result = await api.retryRelay({ messageId: stage.waitingMessageId });
      await invalidate();
      setNotice(
        result.ok
          ? `已重新送出，等 ${stage.memberNames.join("、")} 回覆；回覆一到流程自動繼續。`
          : (result.error ?? "重新送出失敗，請再試一次。"),
      );
    } catch {
      setNotice("重新送出失敗，請再試一次。");
    } finally {
      setBusy(false);
    }
  };

  const continueDebate = async () => {
    if (!activeRoom || busy) return;
    setBusy(true);
    setNotice("");
    try {
      const result = await api.advanceDebate({ roomId: activeRoom.id });
      await invalidate();
      debateNotice(result.debate, result.error);
    } catch {
      setNotice("繼續辯論失敗，請再試一次。");
    } finally {
      setBusy(false);
      setTyping([]);
    }
  };

  const skipDebateTurn = async () => {
    if (!activeRoom || busy) return;
    setBusy(true);
    setNotice("");
    try {
      const result = await api.skipDebateTurn({ roomId: activeRoom.id });
      await invalidate();
      debateNotice(result.debate, result.error);
    } catch {
      setNotice("跳過這棒失敗，請再試一次。");
    } finally {
      setBusy(false);
      setTyping([]);
    }
  };

  const retryDebateRelay = async () => {
    const debate = data?.debate;
    if (!debate?.waitingMessageId || busy) return;
    setBusy(true);
    setNotice("");
    try {
      const result = await api.retryRelay({ messageId: debate.waitingMessageId });
      await invalidate();
      setNotice(
        result.ok
          ? "已重新送出這一棒；回覆一到辯論自動接下一棒。"
          : (result.error ?? "重新送出失敗，請再試一次。"),
      );
    } catch {
      setNotice("重新送出失敗，請再試一次。");
    } finally {
      setBusy(false);
    }
  };

  const continueGroupChat = async () => {
    if (!activeRoom || busy) return;
    setBusy(true);
    setNotice("");
    try {
      const result = await api.advanceGroupChat({ roomId: activeRoom.id });
      await invalidate();
      groupChatNotice(result.groupChat, result.error);
    } catch {
      setNotice("繼續群聊失敗，請再試一次。");
    } finally {
      setBusy(false);
      setTyping([]);
    }
  };

  const skipGroupChatTurn = async () => {
    if (!activeRoom || busy) return;
    setBusy(true);
    setNotice("");
    try {
      const result = await api.skipGroupChatTurn({ roomId: activeRoom.id });
      await invalidate();
      groupChatNotice(result.groupChat, result.error);
    } catch {
      setNotice("跳過這棒失敗，請再試一次。");
    } finally {
      setBusy(false);
      setTyping([]);
    }
  };

  const retryGroupChatRelay = async () => {
    const chat = data?.groupChat;
    if (!chat?.waitingMessageId || busy) return;
    setBusy(true);
    setNotice("");
    try {
      const result = await api.retryRelay({ messageId: chat.waitingMessageId });
      await invalidate();
      setNotice(
        result.ok
          ? "已重新送出這一棒；回覆一到群聊自動接下一位。"
          : (result.error ?? "重新送出失敗，請再試一次。"),
      );
    } catch {
      setNotice("重新送出失敗，請再試一次。");
    } finally {
      setBusy(false);
    }
  };

  // 後備自動恢復：伺服器在回覆貼回時已會推進；若那次推進失敗，
  // 頁面發現等待的那棒已回覆/已被取消，就再呼叫一次推進（20 秒內不重複）。
  const autoAttemptRef = useRef<{ id: number; at: number } | null>(null);
  useEffect(() => {
    const wf = activeRoom?.workflow;
    if (!wf || wf.status !== "waiting" || busy) return;
    const stage = wf.stages[wf.currentStage];
    if (!stage?.waitingMessageId) return;
    const relay = messages.find((m) => m.id === stage.waitingMessageId);
    // 等待中還沒失敗就繼續等；已失敗就推進（伺服器跳過並標未驗證，不阻塞）。
    if (relay && relay.authorKind === "relay" && relay.relayStatus !== "failed") return;
    const last = autoAttemptRef.current;
    if (last && last.id === stage.waitingMessageId && Date.now() - last.at < 20_000) return;
    autoAttemptRef.current = { id: stage.waitingMessageId, at: Date.now() };
    void continueWorkflow();
    // continueWorkflow 讀最新狀態，依 messages/workflow 變化觸發即可
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, activeRoom?.workflow, busy]);

  const debateAutoAttemptRef = useRef<{ id: number; at: number } | null>(null);
  useEffect(() => {
    const debate = data?.debate;
    if (!debate || debate.status !== "waiting" || busy) return;
    if (!debate.waitingMessageId) return;
    const relay = messages.find((m) => m.id === debate.waitingMessageId);
    if (relay && relay.authorKind === "relay") return;
    const last = debateAutoAttemptRef.current;
    if (last && last.id === debate.waitingMessageId && Date.now() - last.at < 20_000) return;
    debateAutoAttemptRef.current = { id: debate.waitingMessageId, at: Date.now() };
    void continueDebate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, data?.debate, busy]);

  const groupChatAutoAttemptRef = useRef<{ id: number; at: number } | null>(null);
  useEffect(() => {
    const chat = data?.groupChat;
    if (!chat || chat.status !== "waiting" || busy) return;
    if (!chat.waitingMessageId) return;
    const relay = messages.find((m) => m.id === chat.waitingMessageId);
    if (relay && relay.authorKind === "relay") return;
    const last = groupChatAutoAttemptRef.current;
    if (last && last.id === chat.waitingMessageId && Date.now() - last.at < 20_000) return;
    groupChatAutoAttemptRef.current = { id: chat.waitingMessageId, at: Date.now() };
    void continueGroupChat();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, data?.groupChat, busy]);

  const exportArchive = () => {
    if (!activeRoom) return;
    const wf = activeRoom.workflow;
    const lines: string[] = [
      `# ${activeRoom.title} · 協作存檔`,
      activeRoom.brief ? `\n任務目標：${activeRoom.brief}` : "",
    ];
    if (wf) {
      lines.push(`\n## 協作流程\n任務：${wf.task}`);
      for (const stage of wf.stages) {
        lines.push(`- ${stage.label} → ${stage.memberNames.join("、")}（${stage.reason}）[${stage.status}]`);
      }
    }
    if ((data?.relayEvents ?? []).length > 0) {
      lines.push("\n## 中轉派送紀錄");
      for (const e of data?.relayEvents ?? []) {
        lines.push(`- ${e.createdAt} [${e.memberName} #${e.messageId}] ${e.event}${e.detail ? `（${e.detail}）` : ""}`);
      }
    }
    lines.push("\n## 聊天紀錄");
    for (const m of messages) {
      if (m.authorKind === "relay") {
        lines.push(`\n### ${m.authorName}（${m.relayStatus === "queued" ? "排隊中" : m.relayStatus === "sent" ? "已送達等回覆" : m.relayStatus === "failed" ? `中轉失敗：${m.relayDetail}` : "已派工未確認送達"}，未回覆）`);
      } else {
        lines.push(`\n### ${m.authorName}${m.relayStatus === "api" ? "（API 直連回覆）" : m.relayStatus === "external" ? "（外部回覆）" : ""}${m.replyToExcerpt ? `（回覆 ${m.replyToAuthor}：「${m.replyToExcerpt}」）` : ""}\n${m.body}`);
      }
    }
    const blob = new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${activeRoom.title}-協作存檔.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // 「開門中」只出現在第一次載入（還沒有任何資料）時。背景刷新、切房間、
  // 刷新失敗都保留現有畫面與輸入框，不整頁換掉打到一半的字。
  const hasStoredDraft =
    draft.trim() !== "" ||
    Object.values(initialStore.drafts).some((value) => value.trim() !== "");
  if (state.isPending && !data) {
    return (
      <OneScreen maxWidth="100%" className="items-center justify-center gap-2 bg-[var(--bg)] px-6 text-center text-[var(--dim)]">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        <p>工作室開門中…</p>
        {hasStoredDraft && <p className="text-sm">你打到一半的字已保留，開門後還在輸入框。</p>}
      </OneScreen>
    );
  }
  if (!data || !activeRoom) {
    return (
      <OneScreen maxWidth="100%" className="items-center justify-center gap-3 bg-[var(--bg)] px-6 text-center">
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        <p className="font-bold">工作室載入失敗</p>
        {hasStoredDraft && (
          <p className="text-sm text-[var(--dim)]">你打到一半的字已保留，載入後還在輸入框。</p>
        )}
        <button type="button" className="rounded-full bg-[var(--accent)] px-4 py-2 font-bold text-[var(--on-accent)]"
          onClick={() => state.refetch()}>
          重新載入
        </button>
      </OneScreen>
    );
  }

  const modeInfo = MODES.find((m) => m.id === mode) ?? MODES[0];
  const selectedNames = joined.filter((m) => selected.includes(m.id)).map((m) => m.name);

  return (
    <OneScreen maxWidth="100%" className="bg-[var(--bg)] text-[var(--text)]">
      <header className="border-b border-[var(--border)] bg-[var(--surface)] px-3 pt-safe">
        <div className="flex items-center gap-1.5 py-1.5">
          <button type="button" className="flex min-w-0 items-center gap-0.5 text-left"
            onClick={() => setPanel("rooms")} aria-label="切換或管理房間"
            title={activeRoom.brief ? `任務目標：${activeRoom.brief}` : undefined}>
            <span className="max-w-[34vw] truncate text-base font-black sm:max-w-none">{activeRoom.title}</span>
            <ChevronDown size={16} className="shrink-0 text-[var(--dim)]" />
          </button>
          {activeRoom.brief && (
            <span className="hidden min-w-0 flex-1 truncate text-xs text-[var(--dim)] md:block">
              {activeRoom.brief}
            </span>
          )}
          <span className="flex-1 md:hidden" />
          {joined.length > 0 && (
            <span className="max-w-[38vw] shrink-0 truncate text-xs whitespace-nowrap text-[var(--dim)]"
              title={`本輪發言：${selectedNames.join("、") || "未選"}（預設只有小米；點座位或 @點名才叫其他人，送出後自動重置）`}>
              本輪：{selectedNames.join("、") || "未選"}
            </span>
          )}
          <button type="button" aria-label="清空聊天內容" title="清空聊天內容" disabled={busy || messages.length === 0}
            className="rounded-full bg-[var(--surface-2)] p-2 disabled:opacity-40" onClick={() => setConfirmClear(true)}>
            <Eraser size={15} />
          </button>
          <button type="button" aria-label="匯出存檔" title="匯出存檔" className="rounded-full bg-[var(--surface-2)] p-2" onClick={exportArchive}>
            <Download size={15} />
          </button>
          <button type="button" aria-label="成員名單" title="成員名單" className="inline-flex items-center gap-1 rounded-full bg-[var(--accent)] px-2.5 py-1.5 text-[13px] font-bold text-[var(--on-accent)]"
            onClick={() => setPanel("members")}>
            <Users size={14} /> 成員
          </button>
        </div>
        <div aria-label="成員座位（點選本輪發言）" className="-mx-3 flex gap-[3px] overflow-x-auto px-3 pb-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {joined.map((m) => {
            const isSelected = selected.includes(m.id);
            return (
              <button
                key={m.id}
                type="button"
                aria-pressed={isSelected}
                aria-label={`${m.name}，${m.role}，${statusOf(m).label}${isSelected ? "，已選本輪發言" : "，未選"}`}
                title={`${m.name} · ${m.role} · ${statusOf(m).label}（${m.strengths}）點選指定本輪發言，送出後回到只有小米`}
                className={`relative inline-flex shrink-0 items-center gap-1 rounded-full px-[7px] py-1 text-[13px] font-bold transition sm:px-2 sm:py-0.5 sm:pr-2 sm:pl-0.5 ${
                  isSelected ? "" : "bg-[var(--surface-2)] opacity-45 saturate-50"
                }`}
                style={isSelected ? { backgroundColor: m.color, color: textOn(m.color) } : undefined}
                onClick={() =>
                  setSelected((prev) =>
                    prev.includes(m.id) ? prev.filter((id) => id !== m.id) : [...prev, m.id],
                  )
                }
              >
                <span className="hidden sm:inline-flex">
                  <Avatar text={m.avatar} color={m.color} size={22} />
                </span>
                {m.name}
                <span aria-hidden className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusOf(m).dot}`} />
                {isSelected && (
                  <span className="hidden sm:inline-flex" aria-hidden>
                    <Check size={12} />
                  </span>
                )}
              </button>
            );
          })}
          {joined.length === 0 && (
            <p className="py-1 text-[13px] text-[var(--dim)]">還沒有成員加入，點右上「成員」加入。</p>
          )}
        </div>
      </header>

      {activeRoom.workflow && (
        <WorkflowBar
          workflow={activeRoom.workflow}
          members={members}
          busy={busy}
          onContinue={continueWorkflow}
          onSkip={() => void skipWorkflowTurn()}
          onRetryRelay={() => void retryWorkflowRelay()}
          onStop={async () => {
            const wf = structuredClone(activeRoom.workflow) as Workflow;
            wf.status = "stopped";
            const stage = wf.stages[wf.currentStage];
            if (stage && stage.status === "running") stage.status = "pending";
            await saveWorkflow(wf);
          }}
          onClear={async () => {
            await api.clearWorkflow({ roomId: activeRoom.id });
            await invalidate();
          }}
          onExport={exportArchive}
        />
      )}

      {data.debate && (
        <DebateBar
          debate={data.debate}
          busy={busy}
          onContinue={() => void continueDebate()}
          onSkip={() => void skipDebateTurn()}
          onRetryRelay={() => void retryDebateRelay()}
          onStop={async () => {
            await api.stopDebate({ roomId: activeRoom.id });
            await invalidate();
            setNotice("辯論已停止，已完成的回合保留在紀錄裡。");
          }}
          onClear={async () => {
            await api.clearDebate({ roomId: activeRoom.id });
            await invalidate();
          }}
        />
      )}

      {data.groupChat && (
        <GroupChatBar
          chat={data.groupChat}
          busy={busy}
          onContinue={() => void continueGroupChat()}
          onSkip={() => void skipGroupChatTurn()}
          onRetryRelay={() => void retryGroupChatRelay()}
          onStop={async () => {
            await api.stopGroupChat({ roomId: activeRoom.id });
            await invalidate();
            setNotice("群聊已停止，已聊的回合保留在紀錄裡。");
          }}
          onClear={async () => {
            await api.clearGroupChat({ roomId: activeRoom.id });
            await invalidate();
          }}
        />
      )}

      <OneScreen.Fill scroll className="px-3 py-3" >
        <div ref={scrollRef} className="mx-auto max-w-4xl space-y-3">
          {messages.map((message) => {
            if (message.authorKind === "relay") {
              return (
                <RelayCard
                  key={message.id}
                  message={message}
                  member={members.find((m) => m.id === message.memberId)}
                  freshChat={
                    message.memberId !== null &&
                    (data.freshChatPendingMemberIds ?? []).includes(message.memberId)
                  }
                  events={(data.relayEvents ?? []).filter((e) => e.messageId === message.id)}
                  onDone={invalidate}
                  onNotice={setNotice}
                />
              );
            }
            if (message.authorKind === "system") {
              return (
                <div key={message.id} id={`msg-${message.id}`} className="rounded-2xl bg-[var(--surface-2)] p-3.5 text-sm leading-relaxed text-[var(--dim)]">
                  <RichText body={message.body} />
                  <button type="button" aria-label={`回覆 ${message.authorName} 的訊息`}
                    className="mt-1 inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs font-bold text-[var(--text)]"
                    onClick={() => { chooseReplyTo(message); composerRef.current?.focus(); }}>
                    <Reply size={12} /> 回覆
                  </button>
                </div>
              );
            }
            const isUser = message.authorKind === "user";
            const member = members.find((m) => m.id === message.memberId);
            const time = new Date(message.createdAt).toLocaleTimeString("zh-TW", {
              hour: "2-digit", minute: "2-digit", hour12: false,
            });
            return (
              <article key={message.id} id={`msg-${message.id}`} className={`flex gap-2.5 ${isUser ? "flex-row-reverse" : ""}`}>
                <Avatar
                  text={isUser ? "爸" : (member?.avatar ?? message.authorName.slice(0, 1))}
                  color={isUser ? "#e8ecf4" : message.authorColor}
                  size={32}
                />
                <div className={`min-w-0 max-w-[92%] sm:max-w-[85%] ${isUser ? "text-right" : ""}`}>
                  <p className="mb-1 flex flex-wrap items-center gap-1.5 text-xs text-[var(--dim)]"
                    style={isUser ? { justifyContent: "flex-end" } : undefined}>
                    <span className="text-sm font-bold text-[var(--text)]">{message.authorName}</span>
                    {member && <span>{member.role}</span>}
                    {message.relayStatus === "api" && (
                      <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-emerald-600 dark:text-emerald-400">API 直連</span>
                    )}
                    {message.relayStatus === "external" && (
                      <span className="rounded-full bg-[var(--surface-2)] px-1.5 py-0.5">外部回覆</span>
                    )}
                    {message.mode && (
                      <span>{MODES.find((x) => x.id === message.mode)?.label ?? message.mode}</span>
                    )}
                    <span>{time}</span>
                    <button type="button" aria-label={`回覆 ${message.authorName} 的訊息`} title="指定回覆這則訊息"
                      className="inline-flex items-center gap-0.5 rounded-full px-1.5 py-1 font-bold"
                      onClick={() => { chooseReplyTo(message); composerRef.current?.focus(); }}>
                      <Reply size={12} /> 回覆
                    </button>
                    <button type="button" aria-label="刪除這則訊息" className="rounded-full p-1 opacity-50"
                      onClick={() => deleteMessage.mutate(message.id)}>
                      <Trash2 size={12} />
                    </button>
                  </p>
                  <div
                    className={`inline-block rounded-2xl px-3.5 py-2.5 text-left ${
                      isUser
                        ? "rounded-tr-md bg-[var(--accent)] text-[var(--on-accent)]"
                        : "rounded-tl-md bg-[var(--surface)]"
                    }`}
                    style={!isUser ? { boxShadow: `inset 3px 0 0 ${message.authorColor}` } : undefined}
                  >
                    {message.replyToExcerpt && (
                      <button type="button"
                        aria-label={`跳到被回覆的訊息：${message.replyToAuthor}`}
                        className={`mb-1.5 block w-full rounded-lg px-2 py-1 text-left text-xs leading-snug ${
                          isUser ? "bg-black/15" : "bg-[var(--surface-2)] text-[var(--dim)]"
                        }`}
                        onClick={() => {
                          if (message.replyToId) {
                            document
                              .getElementById(`msg-${message.replyToId}`)
                              ?.scrollIntoView({ behavior: "smooth", block: "center" });
                          }
                        }}>
                        <span className="font-bold">回覆 {message.replyToAuthor}：</span>
                        <span className="line-clamp-2">{message.replyToExcerpt}</span>
                      </button>
                    )}
                    <RichText body={message.body} />
                  </div>
                </div>
              </article>
            );
          })}

          {typing.length > 0 && (
            <div className="space-y-2" aria-live="polite">
              {typing.map((m) => (
                <div key={m.id} className="flex items-center gap-2.5">
                  <Avatar text={m.avatar} color={m.color} size={36} />
                  <div className="flex items-center gap-2 rounded-2xl rounded-tl-md bg-[var(--surface)] px-3.5 py-3 text-sm text-[var(--dim)]">
                    {m.name} 思考中
                    <span className="flex gap-1" aria-hidden>
                      {[0, 1, 2].map((i) => (
                        <span key={i} className="typing-dot h-1.5 w-1.5 rounded-full bg-[var(--dim)]"
                          style={{ animationDelay: `${i * 0.18}s` }} />
                      ))}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
          {messages.length === 0 && (
            <p className="py-10 text-center text-[var(--dim)]">
              還沒有訊息。直接跟小米說就好；要大家分工就按「一鍵流程」。
            </p>
          )}
        </div>
      </OneScreen.Fill>

      {/* 提示浮在輸入區上方，不佔版面：背景刷新跳出提示時，聊天區與輸入框都不移位。 */}
      <div className="relative">
        {(notice || state.error) && (
          <div className="absolute right-3 bottom-full left-3 z-30 mb-2 flex flex-col gap-2">
            {state.error && (
              <div role="alert" className="flex items-center gap-2 rounded-2xl border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 text-sm shadow-lg">
                <span className="flex-1">背景更新失敗，畫面與草稿都還在，不用重打。</span>
                <button type="button" className="shrink-0 rounded-full bg-[var(--surface)] px-3 py-1.5 font-bold"
                  onClick={() => state.refetch()}>
                  重新整理
                </button>
              </div>
            )}
            {notice && (
              <div role="status" className="flex items-center gap-2 rounded-2xl border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 text-sm shadow-lg">
                <span className="flex-1">{notice}</span>
                <button type="button" aria-label="關閉提示" className="rounded-full p-1.5" onClick={() => setNotice("")}>
                  <X size={15} />
                </button>
              </div>
            )}
          </div>
        )}

      <footer className="border-t border-[var(--border)] bg-[var(--surface)] px-3 pb-safe">
        <div className="mx-auto max-w-4xl pt-1.5 pb-2">
          <div className="flex items-center gap-1.5">
            <div className="flex min-w-0 flex-1 gap-0.5 rounded-full bg-[var(--surface-2)] p-0.5" role="group" aria-label="協作模式" title={modeInfo?.hint}>
              {MODES.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  aria-pressed={mode === m.id}
                  aria-label={m.label}
                  title={m.hint}
                  className={`flex min-w-0 flex-1 items-center justify-center gap-1 rounded-full px-1 py-1.5 text-[13px] font-bold whitespace-nowrap ${
                    mode === m.id ? "bg-[var(--surface)] shadow" : "text-[var(--dim)]"
                  }`}
                  onClick={() => setMode(m.id)}
                >
                  <span className="hidden min-[430px]:inline-flex" aria-hidden>{m.icon}</span> {m.label}
                </button>
              ))}
            </div>
            <button type="button" disabled={busy} onClick={openWorkflowTask}
              aria-label="一鍵協作流程" title="先安排任務，確認後小米按缺口派工：執行→必要時審查→主持收尾一份最終版"
              className="inline-flex shrink-0 items-center gap-1 rounded-full border-2 border-[var(--accent)] px-2.5 py-1.5 text-[13px] font-black whitespace-nowrap text-[var(--accent)] disabled:opacity-40">
              <Workflow size={14} /> 一鍵流程
            </button>
            <button type="button" disabled={busy} onClick={() => void speakNow()}
              aria-label="成員發言" title={`讓本輪選好的成員（${selectedNames.join("、") || "未選"}）依「${modeInfo?.label}」模式發言`}
              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--surface-2)] px-2.5 py-1.5 text-[13px] font-bold whitespace-nowrap disabled:opacity-40">
              <Play size={14} /> 發言
            </button>
          </div>
          {replyTo && (
            <div className="mt-1.5 flex items-center gap-2 rounded-xl bg-[var(--surface-2)] px-3 py-1.5 text-[13px]">
              <Reply size={14} aria-hidden className="shrink-0" />
              <span className="min-w-0 flex-1 truncate">
                <span className="font-bold">回覆 {replyTo.authorName}：</span>
                {replyTo.body.replace(/\s+/g, " ").slice(0, 80)}
                {replyTo.memberId && replyTo.authorName !== host?.name
                  ? `（送出後由 ${replyTo.authorName} 回應）`
                  : ""}
              </span>
              <button type="button" aria-label="取消回覆" className="shrink-0 rounded-full p-1"
                onClick={() => chooseReplyTo(null)}>
                <X size={14} />
              </button>
            </div>
          )}
          <div className="mt-1.5 flex items-end gap-1.5">
            <label className="sr-only" htmlFor="composer">輸入任務或訊息</label>
            <textarea
              id="composer"
              ref={composerRef}
              {...FIELDS.postUserMessage.body}
              value={draft}
              onChange={(e) => setDraftAndPersist(e.target.value)}
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionUpdate={(e) => {
                // 組字中的注音也即時存，重載發生在組字當下也不丟。
                setDraftAndPersist(e.currentTarget.value);
              }}
              onCompositionEnd={(e) => {
                composingRef.current = false;
                setDraftAndPersist(e.currentTarget.value);
                resizeComposer();
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void send();
                }
              }}
              rows={1}
              placeholder="跟小米說… 說「群聊」大家接話；@全體 大家回答"
              className="max-h-[132px] min-h-11 flex-1 resize-none overflow-y-auto rounded-2xl border border-[var(--border)] bg-[var(--bg)] px-3 py-2.5 text-[15px] leading-snug"
            />
            <button type="button" disabled={busy || !draft.trim()} onClick={() => void send()}
              aria-label="送出"
              className="inline-flex h-11 shrink-0 items-center gap-1 rounded-full bg-[var(--accent)] px-4 font-black whitespace-nowrap text-[var(--on-accent)] disabled:opacity-40">
              <Send size={16} /> {busy ? "進行中…" : "送出"}
            </button>
          </div>
        </div>
      </footer>
      </div>

      {confirmClear && (
        <Sheet title="清空聊天內容" onClose={() => setConfirmClear(false)}>
          <p className="text-sm leading-relaxed">
            確定清空「{activeRoom.title}」的全部聊天內容（目前 {messages.length} 則）？
            協作流程追蹤也會一併清除，房間與任務目標保留。清空後無法復原，需要留底請先匯出存檔。
            清空後小米再中轉或直連時，會為所有 AI 開新聊天（每位下次首送開全新對話，不接舊對話串）。
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" disabled={clearChat.isPending}
              className="inline-flex items-center gap-1 rounded-full bg-red-500 px-4 py-2.5 font-bold text-white disabled:opacity-40"
              onClick={() => clearChat.mutate()}>
              <Eraser size={15} /> {clearChat.isPending ? "清空中…" : "確定清空"}
            </button>
            <button type="button" className="rounded-full bg-[var(--surface-2)] px-4 py-2.5 font-bold"
              onClick={() => setConfirmClear(false)}>
              取消
            </button>
          </div>
        </Sheet>
      )}

      {workflowTaskOpen && (
        <Sheet title="安排一鍵流程任務" onClose={() => setWorkflowTaskOpen(false)}>
          <p className="text-sm text-[var(--dim)]">
            爸爸先安排任務，按「開始流程」後才會跑：小米按缺口派工——簡單任務自己直接做，需要補位才邀一位執行，風險高才加審查，最後只交一份最終版。
          </p>
          {activeRoom.workflow && activeRoom.workflow.status !== "done" && (
            <p className="mt-2 rounded-xl bg-[var(--surface-2)] px-3 py-2 text-sm">
              目前已有流程進行中（{activeRoom.workflow.task}），開始新流程會取代它。
            </p>
          )}
          <label className="mt-3 block text-sm font-bold" htmlFor="workflow-task">任務內容</label>
          <textarea
            id="workflow-task"
            autoFocus
            {...FIELDS.planWorkflow.task}
            value={workflowTask}
            onChange={(e) => { setWorkflowTask(e.target.value); setWorkflowTaskError(""); }}
            rows={4}
            placeholder="例如：幫我想一個週末帶小孩出遊的計畫，含預算與雨天備案"
            className="mt-1 w-full resize-y rounded-2xl border border-[var(--border)] bg-[var(--bg)] px-3 py-2.5 text-[15px] leading-snug"
          />
          {workflowTaskError && (
            <p role="alert" className="mt-1.5 text-sm font-bold text-red-600 dark:text-red-400">{workflowTaskError}</p>
          )}
          <div className="mt-2 flex flex-wrap gap-1.5">
            {draft.trim() && workflowTask.trim() !== draft.trim() && (
              <button type="button" onClick={() => { setWorkflowTask(draft.trim()); setWorkflowTaskError(""); }}
                className="rounded-full bg-[var(--surface-2)] px-3 py-1.5 text-[13px] font-bold">
                用輸入框內容當任務
              </button>
            )}
            {lastUserBody && workflowTask.trim() !== lastUserBody && (
              <button type="button" onClick={() => { setWorkflowTask(lastUserBody); setWorkflowTaskError(""); }}
                className="rounded-full bg-[var(--surface-2)] px-3 py-1.5 text-[13px] font-bold">
                用我上一句話當任務
              </button>
            )}
          </div>
          <p className="mt-2 text-xs text-[var(--dim)]">任務草稿會保留：關掉面板或畫面重載，重新打開還在。</p>
          <div className="mt-4 flex gap-2">
            <button type="button" onClick={() => setWorkflowTaskOpen(false)}
              className="flex-1 rounded-full bg-[var(--surface-2)] px-4 py-2.5 font-bold">
              取消
            </button>
            <button type="button" disabled={busy} onClick={() => void startWorkflow()}
              className="inline-flex flex-1 items-center justify-center gap-1 rounded-full bg-[var(--accent)] px-4 py-2.5 font-black text-[var(--on-accent)] disabled:opacity-40">
              <Play size={15} /> 開始流程
            </button>
          </div>
        </Sheet>
      )}

      {panel === "members" && (
        <MemberPanel members={members} onClose={() => setPanel("none")}
          onChanged={invalidate} onNotice={setNotice} />
      )}
      {panel === "rooms" && (
        <RoomPanel
          rooms={data.rooms}
          activeRoom={activeRoom}
          onClose={() => setPanel("none")}
          onSwitch={(id) => setRoomId(id === 0 ? undefined : id)}
          onChanged={invalidate}
          onNotice={setNotice}
        />
      )}
    </OneScreen>
  );
}
