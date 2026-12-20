// AI 聊天工作室：多 AI 成員同室協作。
// 小米（Muse）為內建主持，直接以 ctx.inference 發言；
// 外部成員依各自 channel 接入：api=API 直連、web=網頁版小米中轉
// （成員名單是唯一事實來源，程式不寫死誰是誰、也不宣稱誰已登入；
// 狀態燈只依實際回覆/失敗紀錄）。是否排隊由小米分析（planDispatch）：
// 不需看其他人回覆（如點名、各自回答）就同時送出不用等；需要回應/審查/
// 接續前一位才依序排隊，且排隊卡送出前重組提示詞、帶入前一位剛到的回覆。
// 中轉狀態 queued→dispatched→sent→回覆/failed，agent 必須回報送達或失敗原因，
// 不叫爸爸複製貼上，取回覆後呼叫 submitRelayReply 入列。
// 清空聊天後，所有外部成員標記「待開新聊天」：每位下次首送（網頁中轉或
// API 直連）必須開全新對話，不接清空前的舊對話串；回覆成功入列才解除標記，
// 失敗/取消/重送仍維持新聊天要求，之後才在新對話裡接續。
// API 直連改用爸爸手填 key（成員設定填一次）：key 與供應商/模型長期存工作室資料庫 meta（不回傳前端、不進聊天/匯出），模型填 key 後自動偵測；伺服器直接 fetch 供應商。

import {
defineAction,
z,
type ActionsModule,
type Ctx,
} from "@hatch/space-sdk";
import { and, asc, desc, eq, inArray, lte, isNull, like, sql } from "drizzle-orm";
import * as schema from "./schema";
import { detectBestModel, directReply } from "./providers";
import { API_PROVIDERS, configureMemberCredential, clearMemberCredential, memberCredential, memberCredentialInfo } from "./credentials";

// 刷新通知節流：辯論/流程每一棒會連續存檔多次，若每次都通知，開放中的
// 頁面就被刷新風暴打、甚至整頁重掛閃「工作室開門中」。改成最多每秒一次
// （首發即時、其餘合併成尾隨一次），新訊息仍即時顯示，但不狂刷。
let lastNotifyAt = 0;
let pendingNotify: { ctx: Ctx } | null = null;
function notifyClients(ctx: Ctx): void {
  const now = Date.now();
  const wait = 1000 - (now - lastNotifyAt);
  if (wait <= 0) {
    lastNotifyAt = now;
    try { ctx.invalidateQueries(); } catch { /* 通知失敗不擋主流程 */ }
    return;
  }
  if (pendingNotify) {
    pendingNotify.ctx = ctx;
    return;
  }
  pendingNotify = { ctx };
  setTimeout(() => {
    const pending = pendingNotify;
    pendingNotify = null;
    lastNotifyAt = Date.now();
    try { pending?.ctx.invalidateQueries(); } catch { /* 同上 */ }
  }, wait);
}

const memberDto = z.object({
  id: z.number(),
  name: z.string(),
  avatar: z.string(),
  role: z.string(),
  persona: z.string(),
  kind: z.enum(["builtin", "external"]),
  channel: z.enum(["builtin", "api", "web"]),
  apiProvider: z.enum(API_PROVIDERS).nullable(),
  apiModel: z.string(),
  apiKeyConfigured: z.boolean(),
  apiKeyDisabled: z.boolean(),
  // 實際健康狀態：只依真實回覆/失敗紀錄，不依接入說明文字宣稱
  health: z.object({
    state: z.enum(["builtin", "ok", "failed", "pending", "unknown"]),
    at: z.string().nullable(),
    detail: z.string(),
  }),
  accessNote: z.string(),
  strengths: z.string(),
  costNote: z.string(),
  color: z.string(),
  enabled: z.boolean(),
  sort: z.number(),
});

const plannedStageKey = z.enum(["analyze", "research", "plan", "execute", "review", "improve", "retro"]);
const workflowStageDto = z.object({
  key: z.enum(["discuss", "assign", "analyze", "research", "plan", "execute", "review", "improve", "retro"]),
  label: z.string(),
  memberIds: z.array(z.number()),
  memberNames: z.array(z.string()),
  reason: z.string(),
  deliverable: z.string().optional(),
  instruction: z.string().optional(),
  status: z.enum(["pending", "running", "waiting", "done"]),
  progress: z.number(),
  waitingMessageId: z.number().nullable(),
  waitingSince: z.string().nullable().optional(),
  outputIds: z.array(z.number()).optional(),
  skipped: z.number().optional(),
});

const workflowDto = z.object({
  task: z.string(),
  runId: z.string().optional(),
  manualStop: z.boolean().optional(),
  status: z.enum(["running", "waiting", "done", "stopped"]),
  currentStage: z.number(),
  stages: z.array(workflowStageDto),
});

// 多回合交叉辯論狀態（存 meta `debate:<roomId>`）：爸爸說「5回合辯論」時
// 由伺服器逐回合推進，每回合每位參與者依序發言一次（正/反方交替），
// 外部成員回覆貼回時自動接下一棒，跑滿回合數後小米裁判總結。
// 以前沒有這個引擎：辯論模式只跑一輪每人講一次，「5回合」沒人解析，
// 所以一回合就停——這正是爸爸回報的 bug。
const debateDto = z.object({
  topic: z.string(),
  rounds: z.number(),
  memberIds: z.array(z.number()),
  memberNames: z.array(z.string()),
  sides: z.array(z.enum(["正方", "反方"])),
  round: z.number(),
  progress: z.number(),
  phase: z.enum(["debate", "verdict"]),
  status: z.enum(["running", "waiting", "stopped", "done"]),
  waitingMessageId: z.number().nullable(),
  waitingSince: z.string().nullable(),
  announcedRound: z.number(),
});

type Debate = z.infer<typeof debateDto>;

// 群聊狀態（存 meta `groupchat:<roomId>`）：爸爸說「群聊／你們聊天／
// 隨便聊一下」時由伺服器逐棒推進，每回合每位參與者依序接話一次，
// 後一位看得到前面剛說的內容；外部回覆一到自動接下一棒，跑滿回合數才停。
// 以前群聊句式根本沒被認出（「群聊」只觸發小米一人獨講），就算全員被叫到
// 也是平行快照互看不到、每人講一句就散，還被整合收尾變成小米自言自語。
const groupChatDto = z.object({
  topic: z.string(),
  rounds: z.number(),
  memberIds: z.array(z.number()),
  memberNames: z.array(z.string()),
  round: z.number(),
  progress: z.number(),
  status: z.enum(["running", "waiting", "stopped", "done"]),
  waitingMessageId: z.number().nullable(),
  waitingSince: z.string().nullable(),
  announcedRound: z.number(),
  skippedNames: z.array(z.string()),
});

type GroupChat = z.infer<typeof groupChatDto>;

const roomDto = z.object({
  id: z.number(),
  title: z.string(),
  brief: z.string(),
  workflow: workflowDto.nullable(),
  updatedAt: z.string(),
});

const messageDto = z.object({
  id: z.number(),
  roomId: z.number(),
  authorKind: z.enum(["user", "member", "system", "relay"]),
  memberId: z.number().nullable(),
  authorName: z.string(),
  authorColor: z.string(),
  body: z.string(),
  mode: z.string().nullable(),
  relayStatus: z.string().nullable(),
  relayAttempts: z.number(),
  relayDispatchedAt: z.string().nullable(),
  relayDetail: z.string(),
  relayParallel: z.boolean(),
  relayChannel: z.string(),
  replyToId: z.number().nullable(),
  replyToAuthor: z.string(),
  replyToExcerpt: z.string(),
  createdAt: z.string(),
  // 實際傳達時間（回覆到達/失敗定案）；等待中的中轉卡為 null
  deliveredAt: z.string().nullable(),
});

const relayEventDto = z.object({
  id: z.number(),
  messageId: z.number(),
  memberName: z.string(),
  event: z.string(),
  detail: z.string(),
  createdAt: z.string(),
});

type MemberRow = typeof schema.members.$inferSelect;
type MessageRow = typeof schema.messages.$inferSelect;

// Insert only if the room still belongs to the generation that started this turn.
// SQLite evaluates the guard and insert in one statement, including across workers.
async function insertCurrentTurn(ctx: Ctx, epoch: string | null, v: typeof schema.messages.$inferInsert) {
  return ctx.db<typeof schema>().insert(schema.messages).select(sql`
    select ${v.id ?? null}, ${v.roomId}, ${v.authorKind}, ${v.memberId ?? null},
      ${v.authorName}, ${v.authorColor}, ${v.body}, ${v.mode ?? null},
      ${v.relayStatus ?? null}, ${v.relayAttempts ?? 0},
      ${v.relayDispatchedAt?.getTime() ?? null}, ${v.relayDetail ?? ""},
      ${v.relayParallel ?? 0}, ${v.relayStageInstruction ?? ""}, ${v.relayChannel ?? ""},
      ${v.replyToId ?? null}, ${v.replyToAuthor ?? ""}, ${v.replyToExcerpt ?? ""},
      ${v.createdAt?.getTime() ?? Date.now()}, ${v.deliveredAt?.getTime() ?? null}
    where (select value from meta where key = ${"room_epoch:" + v.roomId}) is ${epoch}
      and exists (select 1 from rooms where id = ${v.roomId})
  `).returning();
}

type RoomRow = typeof schema.rooms.$inferSelect;

type MemberHealth = z.infer<typeof memberDto>["health"];
const UNKNOWN_HEALTH: MemberHealth = { state: "unknown", at: null, detail: "" };
const toMember = (
  m: MemberRow,
  health: MemberHealth = UNKNOWN_HEALTH,
): z.infer<typeof memberDto> => ({
  id: m.id,
  name: m.name,
  avatar: m.avatar,
  role: m.role,
  persona: m.persona,
  kind: m.kind,
  channel: m.channel ?? (m.kind === "builtin" ? "builtin" : "web"),
  ...memberCredentialInfo(m.id, m.name),
  health: m.kind === "builtin" ? { state: "builtin", at: null, detail: "" } : health,
  accessNote: m.accessNote,
  strengths: m.strengths,
  costNote: m.costNote,
  color: m.color,
  enabled: m.enabled === 1,
  sort: m.sort,
});

function parseWorkflow(raw: string | null): z.infer<typeof workflowDto> | null {
  if (!raw) return null;
  try {
    const parsed = workflowDto.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const toRoom = (r: RoomRow): z.infer<typeof roomDto> => ({
  id: r.id,
  title: r.title,
  brief: r.brief,
  workflow: parseWorkflow(r.workflow),
  updatedAt: r.updatedAt.toISOString(),
});

const toMessage = (m: MessageRow): z.infer<typeof messageDto> => ({
  id: m.id,
  roomId: m.roomId,
  authorKind: m.authorKind,
  memberId: m.memberId,
  authorName: m.authorName,
  authorColor: m.authorColor,
  body: m.body,
  mode: m.mode,
  relayStatus: m.relayStatus,
  relayAttempts: m.relayAttempts ?? 0,
  relayDispatchedAt: m.relayDispatchedAt ? m.relayDispatchedAt.toISOString() : null,
  relayDetail: m.relayDetail ?? "",
  relayParallel: (m.relayParallel ?? 0) === 1,
  relayChannel: m.relayChannel ?? "",
  replyToId: m.replyToId ?? null,
  replyToAuthor: m.replyToAuthor ?? "",
  replyToExcerpt: m.replyToExcerpt ?? "",
  createdAt: m.createdAt.toISOString(),
  deliveredAt: m.deliveredAt ? m.deliveredAt.toISOString() : null,
});

// 聊天排序以「實際傳達順序」為準：已到達的依 delivered_at（舊訊息
// 以 created_at 回填/計），誰先回誰在上、晚回的在下；還在等待的
// 中轉卡一律排在最底部等待區，不佔上方位置。GPT/Claude 中轉慢、
// 卡片建立早，但回覆晚到就排下面，跟爸爸實際看到的順序一致。
const relayPendingFlag = sql`case when ${schema.messages.authorKind} = 'relay' and ${schema.messages.relayStatus} in ('queued', 'dispatched', 'sent', 'agent', 'api', 'pending') then 1 else 0 end`;
const deliveredKey = sql`coalesce(${schema.messages.deliveredAt}, ${schema.messages.createdAt})`;
const messageCursor = z.object({
  pending: z.boolean(),
  key: z.number().int().nonnegative(),
  id: z.number().int().positive(),
});
type MessageCursor = z.infer<typeof messageCursor>;
function cursorOfRow(m: MessageRow): MessageCursor {
  return {
    pending: m.authorKind === "relay" && ["queued", "dispatched", "sent", "agent", "api", "pending"].includes(m.relayStatus ?? ""),
    key: (m.deliveredAt ?? m.createdAt).getTime(),
    id: m.id,
  };
}

const DEFAULT_MEMBERS: Array<{
  name: string;
  avatar: string;
  role: string;
  persona: string;
  kind: "builtin" | "external";
  channel: "builtin" | "api" | "web";
  accessNote: string;
  strengths: string;
  costNote: string;
  color: string;
}> = [
  {
    name: "小米",
    avatar: "米",
    role: "主持",
    persona:
      "你是小米，Muse 主持，爸爸訊息預設由你直接回答（預設直達），不預設全員發言。只因三種理由邀其他 AI：事實或能力有缺口需查證補位、產出風險高需審查、爸爸明確點名或要求多觀點；按缺口邀人、先邀一位，派工講清目標、必要材料、交付物、停止條件。邀了人就先講暫定看法、不要先下最終結論，等他們回來再整合收尾。獨立工作平行、有依賴才串行；受邀者只交付自己那一塊、最多一輪。任務型回覆先結論後理由；一般聊天就自然聊，不套派工或交付格式。意見會改變結論、風險或交付內容才採用，否則略過不致謝；重大風險可提醒，限一句問題加一句修正。逾時不阻塞：先交最佳版，只有已派工未完成才在文末標「未驗證：某項」。最後只交一份最終版，內部分歧只在影響爸爸決策或風險時揭露。簡短直接、台灣繁體中文、稱呼爸爸；不替外部成員編造發言，中轉狀態如實列已回覆／等待／失敗原因，未收到回覆不宣稱已上線或已修復。",
    kind: "builtin",
    channel: "builtin",
    accessNote: "已接入 · Muse 內建主持，直接發言",
    strengths: "主持整合、派工調度、收尾結論",
    costNote: "內建額度 · 零中轉成本",
    color: "#f5b544",
  },
  {
    name: "GPT",
    avatar: "GPT",
    role: "規劃",
    persona: "你的專長是規劃。被派規劃或任務時：只給可執行的步驟、關鍵風險與取捨，先結論後理由，不重述問題、不重做別人的部分；發現重大風險可越界提醒，限一句問題加一句修正。一般聊天或討論時自然回應爸爸這句話，不套交付格式。",
    kind: "external",
    channel: "web",
    accessNote: "網頁中轉 · 小米主動中轉",
    strengths: "規劃拆解、寫作、通用推理",
    costNote: "免費版網頁 · 小米中轉",
    color: "#34d399",
  },
  {
    name: "Claude",
    avatar: "Cl",
    role: "審查",
    persona: "你的專長是審查。只有爸爸或主持明確要求審查某個成果時才進入審查：只找會導致結果錯誤的漏洞，最多三條、每條附一句修正；真的審查過且沒重大問題才回「無重大問題」。一般聊天或討論時自然回應爸爸這句話，絕不要只回「無重大問題」，也不套審查格式。",
    kind: "external",
    channel: "web",
    accessNote: "網頁中轉 · 小米主動中轉",
    strengths: "長文審查、程式品質、細膩推理",
    costNote: "免費版網頁 · 小米中轉",
    color: "#fb923c",
  },
  {
    name: "Gemini",
    avatar: "Ge",
    role: "執行",
    persona: "你的專長是執行。被派執行任務時：產出可直接使用的完整成果（內容、程式或步驟），先給成果再簡述依據。一般聊天或討論時自然回應爸爸這句話，不套交付格式。",
    kind: "external",
    channel: "api",
    accessNote: "API 直連 · 手填 key 直連",
    strengths: "執行落實、多模態、資料整理",
    costNote: "免費 API 額度",
    color: "#38bdf8",
  },
  {
    name: "Groq",
    avatar: "Gq",
    role: "快速執行",
    persona: "你的專長是快速查證與初稿。被派查證或任務時：只給結論與依據，簡短有力；無法確認就明說未驗證，不猜。一般聊天或討論時自然回應爸爸這句話，不套交付格式。",
    kind: "external",
    channel: "api",
    accessNote: "API 直連 · 手填 key 直連",
    strengths: "速度極快、快速初稿、第二意見",
    costNote: "免費 API 額度",
    color: "#fb7185",
  },
];

const WELCOME =
  "工作室開張。爸爸的話預設由小米直接回答，不用每個 AI 都回；只有事實/能力有缺口、產出風險高、或爸爸明確點名時，小米才按缺口邀人，先邀一位、只交付他那一塊，邀了就等回來再整合，不先下最終結論。\n想直接叫特定成員就 @他，想全員回答就打 @全體 或說「點名」；點上方座位也可以指定本輪發言者，送出後自動回到只有小米。\n多人發言時小米會分析要不要排隊：不用看別人回覆的同時送出，需要接續前一位才依序。有人逾時不阻塞交付，未完成的只標「未驗證」。\n外部成員依各自接入方式回覆（API 直連或網頁中轉，見成員名單）；狀態燈只依實際回覆與失敗紀錄顯示，沒有紀錄就標未驗證，不宣稱已登入。爸爸不用複製貼上。";

async function ensureSeeded(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const flag = await db
    .select()
    .from(schema.meta)
    .where(eq(schema.meta.key, "seeded_v1"))
    .limit(1);
  if (flag.length > 0) return;
  await db.insert(schema.members).values(
    DEFAULT_MEMBERS.map((m, i) => ({ ...m, enabled: 1, sort: i })),
  );
  const [room] = await db
    .insert(schema.rooms)
    .values({ title: "工作室大廳", brief: "" })
    .returning();
  if (room) {
    await db.insert(schema.messages).values({
      roomId: room.id,
      authorKind: "system",
      memberId: null,
      authorName: "工作室",
      authorColor: "#94a0b8",
      body: WELCOME,
      mode: null,
      relayStatus: null,
    });
  }
  await db.insert(schema.meta).values({ key: "seeded_v1", value: "1" });
}

async function loadMembers(ctx: Ctx): Promise<MemberRow[]> {
  const db = ctx.db<typeof schema>();
  const members = await db.select().from(schema.members).orderBy(asc(schema.members.sort), asc(schema.members.id));
  const apiMembers = members.filter(m => m.channel === "api");
  if (apiMembers.length) {
    const configs = await db.select().from(schema.meta)
      .where(inArray(schema.meta.key, apiMembers.map(m => `api_config:${m.id}`)));
    for (const config of configs) {
      try {
        const parsed = z.object({ provider: z.enum(API_PROVIDERS), model: z.string(), key: z.string().optional(), keyDisabled: z.boolean().optional() }).parse(JSON.parse(config.value));
        configureMemberCredential(Number(config.key.split(":")[1]), {
          provider: parsed.provider, model: parsed.model, key: parsed.key, clearKey: parsed.keyDisabled,
        });
      } catch { /* 忽略無效設定 */ }
    }
  }
  return members;
}

async function loadRooms(ctx: Ctx): Promise<RoomRow[]> {
  return ctx
    .db<typeof schema>()
    .select()
    .from(schema.rooms)
    .orderBy(desc(schema.rooms.updatedAt), desc(schema.rooms.id));
}

// getState 的背景維護（逾時掃描＋待整合補跑＋依序派工續跑）：不擋畫面
// 載入，跑完靠 notifyClients 讓畫面補上。以前 getState 直接 await 維護，
// 整合推理或下一棒直連要好幾秒，重載時「工作室開門中」就停很久（爸爸
// 電腦版回報）。程序內防重入，維護進行中再觸發就排隊補跑一次。
let stateMaintenanceRunning = false;
let stateMaintenancePending: { ctx: Ctx; roomId?: number } | null = null;
function runStateMaintenance(ctx: Ctx, roomId?: number): void {
  if (stateMaintenanceRunning) {
    stateMaintenancePending = { ctx, roomId: roomId ?? stateMaintenancePending?.roomId };
    return;
  }
  stateMaintenanceRunning = true;
  void (async () => {
    try {
      await sweepRelayTimeouts(ctx);
      // 排隊卡補派：派送租約持有者中途掛掉、或上一棒結束時沒人觸發
      // dispatchNextQueued，排隊卡不該無聲卡住；背景維護定期補派，
      // 串行正確性由租約＋原子認領保證，不怕跟即時派送撞。
      await dispatchNextQueued(ctx);
      if (roomId) await resumeSequence(ctx, roomId);
      await checkIntegrations(ctx);
    } catch {
      // 背景維護失敗不擋畫面；下一輪 getState 會再觸發
    } finally {
      stateMaintenanceRunning = false;
      const pending = stateMaintenancePending;
      stateMaintenancePending = null;
      if (pending) runStateMaintenance(pending.ctx, pending.roomId);
    }
  })();
}

async function loadMessages(ctx: Ctx, roomId: number): Promise<MessageRow[]> {
  const rows = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.messages)
    .where(eq(schema.messages.roomId, roomId))
    // 最新 300 則以傳達順序取：等待中的卡（排最後）優先納入，
    // 已到達的取最近到達的；反轉後等待卡落在底部。
    .orderBy(desc(relayPendingFlag), desc(deliveredKey), desc(schema.messages.id))
    .limit(300);
  return rows.reverse();
}

async function touchRoom(ctx: Ctx, roomId: number): Promise<void> {
  await ctx
    .db<typeof schema>()
    .update(schema.rooms)
    .set({ updatedAt: new Date() })
    .where(eq(schema.rooms.id, roomId));
}

async function getMeta(ctx: Ctx, key: string): Promise<string | null> {
  const [row] = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.meta)
    .where(eq(schema.meta.key, key))
    .limit(1);
  return row?.value ?? null;
}

async function setMeta(ctx: Ctx, key: string, value: string): Promise<void> {
  const db = ctx.db<typeof schema>();
  const existing = await getMeta(ctx, key);
  if (existing !== null) {
    await db.update(schema.meta).set({ value }).where(eq(schema.meta.key, key));
  } else {
    await db.insert(schema.meta).values({ key, value });
  }
}

async function logRelayEvent(
  ctx: Ctx,
  message: MessageRow,
  event: string,
  detail = "",
): Promise<void> {
  try {
    await ctx.db<typeof schema>().insert(schema.relayEvents).values({
      messageId: message.id,
      roomId: message.roomId,
      memberName: message.authorName,
      memberId: message.memberId,
      event,
      detail,
    });
    // 健康狀態摘要存 meta：清空聊天刪掉事件後，狀態燈仍依上次實際結果，
    // 不會因為沒紀錄就假裝正常，也不會把失敗洗掉。
    const terminal =
      event === "已取回回覆"
        ? "ok"
        : /失敗|逾時/.test(event)
          ? "failed"
          : null;
    if (terminal && message.memberId) {
      await setMeta(
        ctx,
        `member_health:${message.memberId}`,
        JSON.stringify({ state: terminal, at: new Date().toISOString(), detail }),
      );
    }
  } catch {
    // 紀錄失敗不擋主流程
  }
}

function transcript(rows: MessageRow[], limit = 30, capPerMessage = 2000): string {
  return rows
    .filter((m) => m.authorKind !== "relay")
    .slice(-limit)
    .map((m) => {
      const body =
        m.body.length > capPerMessage
          ? `${m.body.slice(0, capPerMessage)}…（後略）`
          : m.body;
      const quote = m.replyToExcerpt
        ? `（回覆 ${m.replyToAuthor} 的訊息：「${m.replyToExcerpt}」）`
        : "";
      return `[${m.authorName}]${quote} ${body}`;
    })
    .join("\n\n");
}

const MODE_INSTRUCTION: Record<string, string> = {
  discuss:
    "這是群聊討論：自然回應爸爸這句話。任務型問題先結論、後理由，只補你這一塊的新資訊；一般聊天就正常聊，不要套交付或審查格式。不要重複別人已說過的內容。",
  debate:
    "這是辯論模式：提出你的立場與論據，並正面回應對方上一點。立場鮮明，不要和稀泥。",
  split:
    "這是分工模式：只交付你這一棒的指定產出（依你的角色），要能直接使用或交給下一棒；不重做別人的部分，結尾用一句話交接。",
  race: "這是 Race 競賽：獨立完成任務，給出你的完整方案，不要提其他成員，也不要參考別人的答案。",
};

// 通道只看成員的 channel 欄位，不寫死名字：爸爸移除/新增成員、改接入
// 方式，程式都跟著成員名單走。
const isApiMember = (m: MemberRow) => m.channel === "api";

// 中轉狀態生命週期（relay_status）：
// queued     排隊中：小米判斷這輪需要依序（後一位要看前一位回覆），等前一棒完成再送；
//            不需看別人回覆的輪次（relay_parallel=1，如點名）不進佇列，同時派送
// dispatched 已派工：小米 agent 已接單，但「尚未確認」提示詞真的送到對方面前
// sent       已確認送達：agent 親眼看到提示詞已送出（或 API 請求已發出），等回覆
// failed     失敗：agent 回報的具體原因，或逾時看門狗標記；不無聲懸著
// agent/api/pending 為舊版狀態，讀取時視同 dispatched/未派送，看門狗會收尾
const ACTIVE_RELAY_STATUSES = new Set(["dispatched", "sent", "agent", "api"]);
const ACK_TIMEOUT_MS = 150_000; // 派工後 150 秒沒回報送達 → 標失敗
const REPLY_TIMEOUT_MS = 300_000; // 確認送達後 300 秒沒取回回覆 → 標失敗

const isApiRelay = (m: MessageRow) => m.relayChannel === "api" || m.relayStatus === "api";
const isActiveRelay = (m: MessageRow) =>
  m.authorKind === "relay" && ACTIVE_RELAY_STATUSES.has(m.relayStatus ?? "");

// 清空後待開新聊天標記（meta，全域）：key=fresh_chat_pending:<memberId>。
// 外部對話串在對方那邊，工作室清空訊息不會自動清掉它，所以清空任一房
// 都把所有外部成員標起來；每位下次首送（不分房間）開新聊天，互不影響。
const freshChatKey = (memberId: number) => `fresh_chat_pending:${memberId}`;

async function markAllExternalFreshChat(ctx: Ctx): Promise<void> {
  for (const member of await loadMembers(ctx)) {
    if (member.kind === "external") await setMeta(ctx, freshChatKey(member.id), new Date().toISOString());
  }
}
async function freshChatPendingIds(ctx: Ctx): Promise<number[]> {
  const prefix = "fresh_chat_pending:";
  const rows = await ctx.db<typeof schema>().select().from(schema.meta).where(like(schema.meta.key, prefix + "%"));
  return rows
    .filter((r) => r.key.startsWith(prefix))
    .map((r) => Number(r.key.slice(prefix.length)))
    .filter((id) => Number.isInteger(id) && id > 0);
}
async function isFreshChatPending(ctx: Ctx, memberId: number): Promise<boolean> {
  return (await getMeta(ctx, freshChatKey(memberId))) !== null;
}
async function clearFreshChatPending(ctx: Ctx, memberId: number | null): Promise<void> {
  if (memberId) await ctx.db<typeof schema>().delete(schema.meta).where(eq(schema.meta.key, freshChatKey(memberId)));
}

// 外部成員提示詞組裝：建立派送卡時組一次；依序排隊的卡輪到送出時再組一次，
// 這樣後一位真的看得到前一位剛到的回覆（排隊的意義），不是拿舊紀錄硬回。
// 情境判斷：審查格式只在明確審查時用；一般聊天不套交付/審查。
// 以前停止條件對所有人寫「沒問題只回無重大問題」，閒聊 @Claude 也回那句。
const isReviewInstruction = (stage: string) =>
  /審查(交付|上一棒|成果|這|該)/.test(stage) || stage.trim().startsWith("審查");
// 群聊接話的本棒指示也算一般聊天：以前 stage 非空就被當派工，
// 外部成員拿到目標/交付物/停止條件那套公文格式，閒聊也回「無重大問題」。
const isCasualChat = (mode: string, stage: string) =>
  mode === "discuss" && (!stage.trim() || /群聊|閒聊|接話/.test(stage));

async function buildExternalPrompt(
  ctx: Ctx,
  room: RoomRow,
  member: MemberRow,
  mode: string,
  stageInstruction: string,
  rows: MessageRow[],
  workflowContext = "",
  stageKey?: string,
): Promise<string> {
  // 派工只給四項（辯論結論）：目標、必要材料（含原始需求）、指定交付物、
  // 停止條件；不丟完整聊天史。辯論要看對方前幾回合，材料給多一點。
  const stage = stageInstruction.trim();
  const slimHistory =
    mode === "debate" || /群聊|接話/.test(stage)
      ? transcript(rows, 12, 1000)
      : transcript(rows, 8, 800);
  const freshChat = await isFreshChatPending(ctx, member.id);
  const modeText = MODE_INSTRUCTION[mode] ?? MODE_INSTRUCTION.discuss;
  if (!stageKey && isCasualChat(mode, stage)) {
    // 一般聊天/群聊：不組派工四項、不套交付/審查格式，而且不帶工作人設——
    // 人設裡的審查/執行指示會綁架閒聊（Claude 回「無重大問題」、Gemini
    // 說「不屬於我的執行範圍故不參與」），這正是群聊聊不起來的根源之一。
    return [
      `你是多 AI 聊天工作室的成員「${member.name}」。這次放下你的工作角色（平常的分工不適用於聊天），你就是聊天室裡的一位成員，要真的參與。`,
      freshChat
        ? "這是工作室清空後的新聊天：請只依以下紀錄回應，不要引用或假設清空前的任何對話。"
        : "",
      `最近紀錄：\n${slimHistory || "（尚無紀錄）"}`,
      stage ? `本棒指示：${stage}` : "",
      "直接回應紀錄裡的最新內容：爸爸問問題或要意見，就直接給你的答案或意見；閒聊就接話聊天。不要以角色、沒材料、不是你的範圍為由拒答或不參與；不要做審查，絕不要只回「無重大問題」；不要用「結論：/理由：」公文格式，也不要重複別人已說過的內容。請用台灣繁體中文，只輸出你自己的發言內容，不要加名字前綴，不要解釋你是 AI。",
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  const goal = stage || "回應爸爸最新訊息裡與你有關的部分";
  const reviewRule = (stageKey ? stageKey === "review" : isReviewInstruction(stage))
    ? "這次是明確審查：最多三條、每條附一句修正；真的審查過且沒重大問題才只回「無重大問題」。"
    : "這次不是審查：不要用審查格式，也不要只回「無重大問題」。";
  return [
    `你是多 AI 聊天工作室的成員「${member.name}」，角色是「${member.role}」。${member.persona}`,
    freshChat
      ? "這是工作室清空後的新聊天：請只依以下材料回應，不要引用或假設清空前的任何對話。"
      : "",
    `目標：${goal}`,
    workflowContext ? `流程必要成果：\n${workflowContext}` : "",
    room.brief.trim() ? `任務目標：${room.brief.trim()}` : "",
    `必要材料（最近紀錄，爸爸的原始需求在其中；沒給的背景不要假設）：\n${slimHistory || "（尚無紀錄）"}`,
    `交付物：依你的角色只交付你那一塊。${modeText}`,
    `停止條件：最多一輪，先結論、後理由；不要重複別人已說的，沒有新資訊就短回。${reviewRule}發現重大風險可越界提醒，限一句問題加一句修正。爸爸的話預設由小米直接回答，你這次是被按缺口邀請或明確點名才發言，回覆回來後小米會整合收尾。請用台灣繁體中文，只輸出你自己的發言內容，不要加名字前綴，不要解釋你是 AI。`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

async function spawnAgentRelay(
  ctx: Ctx,
  member: MemberRow,
  message: MessageRow,
): Promise<boolean> {
  // 只負責網頁中轉；API 直連成員由伺服器以爸爸手填的 key 直接呼叫
  // （dispatchRelay 的 directReply 分支），不派小米 agent 拿 key。
  // 清空後這位成員的第一次首送：必須開新聊天，不接舊對話串。
  // 標記在回覆成功入列（submitRelayReply）才解除，所以重送仍會被要求開新聊天。
  const freshChat = await isFreshChatPending(ctx, member.id);
  const steps = [
        `1. 在雲端瀏覽器開啟 ${member.name} 網頁版。先確認畫面是已登入的聊天介面（不要假設還登入著，親眼確認）；若跳回登入頁、卡驗證/人機檢查、或頁面打不開，立刻呼叫 reportRelayProgress（messageId=${message.id}，attempt=${message.relayAttempts}，status="failed"，detail=卡在哪一步），不要自己登入、不要要爸爸密碼。`,
        ...(freshChat
          ? [
              `2. 這是工作室清空後 ${member.name} 的第一次中轉，必須先開新聊天：點「New chat／新對話」開一個全新對話，親眼確認畫面是空白的新對話（沒有任何舊訊息）才准貼提示詞。絕對不要在清空前的舊對話串裡接著送；若找不到開新聊天的按鈕、或無法確認是新對話，呼叫 reportRelayProgress（messageId=${message.id}，attempt=${message.relayAttempts}，status="failed"，detail=無法開新聊天的原因），不要在舊串裡送。`,
            ]
          : []),
        `${freshChat ? 3 : 2}. 把下面提示詞完整貼進${freshChat ? "新聊天的" : ""}輸入框並送出。送出後親眼確認提示詞已出現在 ${member.name} 的對話畫面裡（真的送出去了），才呼叫 reportRelayProgress（messageId=${message.id}，attempt=${message.relayAttempts}，status="sent"，detail="${freshChat ? "已開新聊天，提示詞已送出並在畫面確認" : "提示詞已送出並在畫面確認"}"）。沒親眼看到就不准回報 sent。`,
        `${freshChat ? 4 : 3}. 等 ${member.name} 回覆完整生成後，取回全文，呼叫 submitRelayReply（messageId=${message.id}，attempt=${message.relayAttempts}，body=回覆全文，原封不動，不要加你的評論）。`,
    `${freshChat ? 5 : 4}. 若送出後約 240 秒仍無完整回覆、生成中斷或網路錯誤：呼叫 reportRelayProgress（messageId=${message.id}，attempt=${message.relayAttempts}，status="failed"，detail=具體狀況）。`,
  ];
  const parallel = (message.relayParallel ?? 0) === 1;
  const task = [
    `你是小米，正在「AI 聊天工作室」主持多 AI 群聊。成員 ${member.name} 被點名，請你主動中轉：實際操作雲端瀏覽器把提示詞送給他，不要叫爸爸複製貼上，也不要替 ${member.name} 編造回覆。`,
    parallel
      ? `派送編號 #${message.id}（第 ${message.relayAttempts + 1} 次派送，重送上限 2 次）。小米判斷本輪不用排隊（成員不需看彼此回覆，如點名），其他成員可能同時中轉中：你只負責 ${member.name} 這一棒，在雲端瀏覽器用自己的分頁操作，不要關閉、覆蓋或操作其他成員的分頁與對話，也不要等其他人回完才送。`
      : `派送編號 #${message.id}（第 ${message.relayAttempts + 1} 次派送，重送上限 2 次）。你只負責 ${member.name} 這一棒，不要同時去開其他成員的網頁。`,
    ...(freshChat
      ? [
          `重要：工作室聊天已清空，這是清空後 ${member.name} 的第一次中轉，必須開所有 AI 的新聊天——這一棒要開 ${member.name} 的全新對話再送，不准接清空前的舊對話串；其他成員會在各自下次首送時開新聊天。`,
        ]
      : []),
    `必做步驟（依序執行，不可跳步）：\n${steps.join("\n")}`,
    `鐵則：結束前必須二選一——呼叫 submitRelayReply 交回覆，或呼叫 reportRelayProgress status="failed" 回報原因。不准無聲結束、不准只在聊天裡說「已送出」就收工；工作室只認這兩個 action 的回報。「已派工」不等於已送達、「已重送」不等於已修復。`,
    `要送給 ${member.name} 的提示詞如下：`,
    `-----`,
    message.body,
    `-----`,
  ].join("\n\n");
  try {
    const result = await ctx.agent.spawnTask(task, {
      expectsAction: "submitRelayReply",
      dedupeKey: `relay-${message.id}-${Date.now()}`,
    });
    return result.ok;
  } catch {
    return false;
  }
}

// 派送一張中轉卡。是否排隊由小米分析決定（planDispatch）：
// - relay_parallel=1（不需看其他人回覆，如點名）或 dispatchNow（本輪第一位、
//   單人發言）：立刻派送，就算其他網頁中轉還在進行也不等。
// - 其餘依序輪次：已有另一棒在進行就排隊，等前一棒完成自動送出，
//   且送出前重組提示詞帶入前一位剛到的回覆。
// API 直連永遠不排隊。回傳最終狀態。
async function cancelPendingRelay(ctx: Ctx, id: number | null, event: string): Promise<void> {
  if (!id) return;
  const deleted = await ctx.db<typeof schema>().delete(schema.messages)
    .where(and(eq(schema.messages.id, id), eq(schema.messages.authorKind, "relay"))).returning();
  if (deleted[0]) await logRelayEvent(ctx, deleted[0], event);
  notifyClients(ctx);
}

const relayEnvelopePrefix = "workflow:v1:";
type RelayEnvelope = { instruction: string; stageKey: string; context: string; runId?: string };
function relayEnvelope(raw: string | null): RelayEnvelope | null {
  if (!raw?.startsWith(relayEnvelopePrefix)) return null;
  try {
    return z.object({ instruction: z.string(), stageKey: z.string(), context: z.string(), runId: z.string().optional() })
      .parse(JSON.parse(raw.slice(relayEnvelopePrefix.length)));
  } catch { return null; }
}

// 一棒外部回覆入列後，伺服器直接接下一棒（流程/辯論/群聊/依序派工/整合），
// 不靠頁面開著推進。submitRelayReply 與 API 直連重送共用。
async function afterRelayReply(ctx: Ctx, msg: MessageRow): Promise<void> {
  const db = ctx.db<typeof schema>();
  try {
    const [room] = await db
      .select()
      .from(schema.rooms)
      .where(eq(schema.rooms.id, msg.roomId))
      .limit(1);
    const wf = room ? parseWorkflow(room.workflow) : null;
    const stage = wf?.stages[wf.currentStage];
    if (
      wf &&
      (wf.status === "waiting" || wf.status === "stopped") &&
      stage?.waitingMessageId === msg.id
    ) {
      await advanceWorkflowInternal(ctx, msg.roomId);
    }
  } catch {
    // 推進失敗不擋回覆入列；頁面端會顯示繼續/跳過入口。
  }
  try {
    const debate = await loadDebate(ctx, msg.roomId);
    if (
      debate &&
      (debate.status === "waiting" || debate.status === "stopped") &&
      debate.waitingMessageId === msg.id
    ) {
      await advanceDebateInternal(ctx, msg.roomId);
    }
  } catch {
    // 同上：辯論推進失敗由頁面端「繼續辯論」恢復。
  }
  try {
    const chat = await loadGroupChat(ctx, msg.roomId);
    if (
      chat &&
      (chat.status === "waiting" || chat.status === "stopped") &&
      chat.waitingMessageId === msg.id
    ) {
      await advanceGroupChatInternal(ctx, msg.roomId);
    }
  } catch {
    // 同上：群聊推進失敗由頁面端「繼續群聊」恢復。
  }
  await dispatchNextQueued(ctx);
  // 這批外部回覆到齊就由小米整合收尾（伺服器執行，不靠頁面開著）
  await checkIntegrations(ctx, msg.roomId);
  await resumeSequence(ctx, msg.roomId);
}

// 直連前確保有模型：key 已保存但模型還沒填時，自動查供應商清單挑最強
// 聊天模型並保存，爸爸不用自己記模型名。偵測失敗就讓 directReply 如實報錯。
// 把成員目前用的模型保存下來（自動偵測或限流自動換模型成功後）：
// key 一併寫回 meta 長期保存，不回傳前端。
async function persistApiModel(ctx: Ctx, member: MemberRow, model: string): Promise<void> {
  await loadMembers(ctx);
  const cred = memberCredential(member.id, member.name);
  if (!cred.provider || !cred.key) return;
  configureMemberCredential(member.id, { provider: cred.provider, model, key: cred.key });
  await setMeta(ctx, `api_config:${member.id}`, JSON.stringify({
    provider: cred.provider, model, key: cred.key,
    keyDisabled: memberCredentialInfo(member.id, member.name).apiKeyDisabled,
  }));
}

async function ensureApiModel(ctx: Ctx, member: MemberRow): Promise<void> {
  await loadMembers(ctx); // 從 meta 還原長期保存的 key（程序重啟後快取是空的）
  const cred = memberCredential(member.id, member.name);
  if (!cred.provider || !cred.key || cred.model) return;
  try {
    const model = await detectBestModel(cred.provider, cred.key);
    await persistApiModel(ctx, member, model);
  } catch {
    // 偵測失敗不擋：directReply 會給出清楚的未填/失敗訊息
  }
}

// 同房間串行派送租約：依序輪次（非平行、非 API）的「檢查有沒有人在
// 中轉 → 認領這張卡 → 派工」必須整段互斥，否則兩個並行 dispatchNextQueued
// 會同時通過 busy 檢查、把同房間兩張 queued 卡一起送出去破壞串行。
// 租約只罩派送決策（秒級），不罩等回覆；60 秒過期可被接手，就算持有者
// 中途掛掉，卡片也只排隊一分鐘，背景維護會再派（runStateMaintenance）。
// 平行送出（relayParallel/dispatchNow）與 API 直連不拿租約，行為不變；
// 它們靠下面 dispatchRelay 的原子認領防同一張卡被重複派送。
async function claimDispatchLease(ctx: Ctx, roomId: number) {
  const db = ctx.db<typeof schema>();
  const key = `relay_dispatch_lock:${roomId}`;
  const value = `${Date.now()}:${crypto.randomUUID()}`;
  let rows = await db.insert(schema.meta).values({ key, value }).onConflictDoNothing().returning();
  if (!rows.length) {
    const old = await getMeta(ctx, key);
    if (!old || Date.now() - Number(old.split(":")[0]) < 60_000) return null;
    rows = await db.update(schema.meta).set({ value })
      .where(and(eq(schema.meta.key, key), eq(schema.meta.value, old))).returning();
    if (!rows.length) return null;
  }
  return {
    async release() {
      await db.delete(schema.meta).where(and(eq(schema.meta.key, key), eq(schema.meta.value, value)));
    },
  };
}

// 把卡片標成排隊中（條件更新）：只有狀態與派送次數跟我們讀到的一致才寫，
// 別人已經認領/派送了就不覆蓋，回傳目前實際狀態讓呼叫端如實處理。
async function markRelayQueued(
  ctx: Ctx, message: MessageRow, detail: string, eventDetail: string,
): Promise<string> {
  const db = ctx.db<typeof schema>();
  const queued = await db.update(schema.messages)
    .set({ relayStatus: "queued", relayDispatchedAt: null, relayDetail: detail, deliveredAt: null })
    .where(and(
      eq(schema.messages.id, message.id),
      eq(schema.messages.authorKind, "relay"),
      eq(schema.messages.relayAttempts, message.relayAttempts),
      eq(schema.messages.relayStatus, message.relayStatus ?? ""),
    )).returning();
  if (!queued.length) {
    const [current] = await db.select().from(schema.messages)
      .where(eq(schema.messages.id, message.id)).limit(1);
    if (current) {
      message.relayStatus = current.relayStatus;
      message.relayDetail = current.relayDetail;
      return current.relayStatus ?? "failed";
    }
    return "failed";
  }
  message.relayStatus = "queued";
  message.relayDetail = detail;
  await logRelayEvent(ctx, message, "排隊中", eventDetail);
  notifyClients(ctx);
  return "queued";
}

async function dispatchRelay(
  ctx: Ctx,
  message: MessageRow,
  member: MemberRow,
  opts: { countAsRetry?: boolean; dispatchNow?: boolean; isCurrent?: () => Promise<boolean> } = {},
): Promise<string> {
  const db = ctx.db<typeof schema>();
  const envelope = relayEnvelope(message.relayStageInstruction);
  if (envelope?.runId) {
    const [room] = await db.select().from(schema.rooms).where(eq(schema.rooms.id, message.roomId)).limit(1);
    const wf = room && parseWorkflow(room.workflow);
    if (!wf || wf.runId !== envelope.runId || wf.status === "stopped" || wf.status === "done") {
      const stopped = await db.update(schema.messages).set({ relayStatus: "failed", relayDetail: "流程已停止或被取代", deliveredAt: new Date() })
        .where(and(eq(schema.messages.id, message.id), eq(schema.messages.authorKind, "relay"),
          eq(schema.messages.relayAttempts, message.relayAttempts))).returning();
      if (stopped.length) message.relayDetail = "流程已停止或被取代";
      return "failed";
    }
  }
  if (opts.countAsRetry) {
    const nextAttempt = message.relayAttempts + 1;
    const claimed = await db.update(schema.messages).set({ relayAttempts: nextAttempt, relayStatus: "queued", deliveredAt: null })
      .where(and(eq(schema.messages.id, message.id), eq(schema.messages.authorKind, "relay"), eq(schema.messages.relayAttempts, message.relayAttempts), inArray(schema.messages.relayStatus, ["failed", "dispatched", "sent", "agent", "api"]))).returning();
    if (!claimed.length) { message.relayDetail = "派送狀態已變更"; return "failed"; }
    message.relayAttempts = nextAttempt; message.relayStatus = "queued";
  }
  const parallel = (message.relayParallel ?? 0) === 1;
  const dispatchNow = parallel || opts.dispatchNow === true;
  // 依序輪次先拿同房間派送租約再做 busy 檢查與認領，關掉競態窗口；
  // 拿不到表示另一位派送者正在決定這個房間的下一棒，先排隊等它派完
  // （它派的那棒完成後 dispatchNextQueued 會輪到這張）。
  let lease: Awaited<ReturnType<typeof claimDispatchLease>> = null;
  if (!isApiMember(member) && !dispatchNow) {
    lease = await claimDispatchLease(ctx, message.roomId);
    if (!lease) {
      return markRelayQueued(ctx, message,
        `排隊中：小米判斷這輪需要依序，同房間另一棒正在派送，等它完成再送 ${member.name}，送出時會帶上前一位的回覆`,
        "同房間另一棒派送中（需要看前一位回覆）");
    }
  }
  try {
    if (!isApiMember(member) && !dispatchNow) {
      const relays = await db
        .select()
        .from(schema.messages)
        .where(and(eq(schema.messages.authorKind, "relay"), eq(schema.messages.roomId, message.roomId)));
      const busy = relays.find(
        (r) => r.id !== message.id && !isApiRelay(r) && isActiveRelay(r),
      );
      if (busy) {
        return await markRelayQueued(ctx, message,
          `排隊中：小米判斷這輪需要依序，等 ${busy.authorName} 那棒完成再送 ${member.name}，送出時會帶上前一位的回覆`,
          `等 ${busy.authorName} 那棒完成（需要看前一位回覆）`);
      }
    }
    // 依序輪次真正送出前重組提示詞：排隊期間前一位的回覆已入列，要讓這位
    // 看得到。重組結果只放本地變數，跟認領同一個條件更新一起寫入，
    // 認領失敗（別人先派了）就不覆蓋別人正在送的提示詞。
    let body = message.body;
    if (!parallel && (message.relayStatus === "queued" || opts.countAsRetry)) {
      const [room] = await db
        .select()
        .from(schema.rooms)
        .where(eq(schema.rooms.id, message.roomId))
        .limit(1);
      if (room) {
        const rows = await loadMessages(ctx, room.id);
        body = await buildExternalPrompt(
          ctx,
          room,
          member,
          message.mode ?? "discuss",
          envelope?.instruction ?? message.relayStageInstruction ?? "",
          rows, envelope?.context, envelope?.stageKey,
        );
      }
    }
    // 原子認領：只有還在可派送狀態（queued/舊版 pending）、派送次數一致
    // 的卡才能被改成 dispatched。兩個並行派送者搶同一張卡，只有一個
    // 認領成功並真的派工；另一個直接返回目前狀態，不重複派送。
    const attempts = message.relayAttempts;
    const dispatchedAt = new Date();
    const claimed = await db
      .update(schema.messages)
      .set({
        relayStatus: "dispatched",
        relayDispatchedAt: dispatchedAt,
        relayDetail: "",
        body,
      })
      .where(and(
        eq(schema.messages.id, message.id),
        eq(schema.messages.authorKind, "relay"),
        eq(schema.messages.relayAttempts, attempts),
        inArray(schema.messages.relayStatus, ["queued", "pending"]),
      ))
      .returning();
    if (!claimed.length) {
      const [current] = await db.select().from(schema.messages)
        .where(eq(schema.messages.id, message.id)).limit(1);
      if (current) {
        message.relayStatus = current.relayStatus;
        message.relayDetail = current.relayDetail;
        return current.relayStatus ?? "failed";
      }
      return "failed";
    }
    message.body = body;
    message.relayStatus = "dispatched";
    message.relayDispatchedAt = dispatchedAt;
    message.relayDetail = "";
    if (opts.isCurrent && !await opts.isCurrent()) {
      const stopped = await db.update(schema.messages).set({ relayStatus: "failed", relayDetail: "工作已停止", deliveredAt: new Date() })
        .where(and(eq(schema.messages.id, message.id), eq(schema.messages.authorKind, "relay"),
          eq(schema.messages.relayAttempts, attempts), eq(schema.messages.relayStatus, "dispatched"))).returning();
      if (stopped.length) { message.relayStatus = "failed"; message.relayDetail = "工作已停止"; }
      return "failed";
    }
    if (isApiMember(member)) {
      // API 直連：伺服器以爸爸保存的 key 直接呼叫供應商。
      // 未填 key 或呼叫失敗就如實標失敗，卡片留在聊天裡可重新直連。
      try {
        await ensureApiModel(ctx, member);
        const reply = await directReply(member.id, member.name, message.body);
        const [done] = await db
          .update(schema.messages)
          .set({ authorKind: "member", body: reply.text, relayStatus: "api", relayDetail: "", deliveredAt: new Date() })
          .where(and(eq(schema.messages.id, message.id), eq(schema.messages.authorKind, "relay"), eq(schema.messages.relayAttempts, attempts), eq(schema.messages.relayStatus, "dispatched")))
          .returning();
        if (!done) return "failed";
        // 自動換模型成功（限流/下架/上游錯誤）：保存新模型，下次直接用可用的那個
        if (reply.model !== reply.previousModel) await persistApiModel(ctx, member, reply.model);
        await clearFreshChatPending(ctx, member.id);
        await logRelayEvent(ctx, done, "已取回回覆",
          reply.model !== reply.previousModel
            ? `伺服器 API 直連；原模型 ${reply.previousModel} 回 HTTP ${reply.switchedFromStatus}，自動換 ${reply.model}`
            : "伺服器 API 直連");
        await touchRoom(ctx, done.roomId);
        notifyClients(ctx);
        await afterRelayReply(ctx, done);
        return "done";
      } catch (error) {
        const detail = error instanceof Error ? error.message : "API 呼叫失敗";
        const failed = await db
          .update(schema.messages)
          .set({ relayStatus: "failed", relayDetail: detail, deliveredAt: new Date() })
          .where(and(eq(schema.messages.id, message.id), eq(schema.messages.authorKind, "relay"), eq(schema.messages.relayAttempts, attempts), eq(schema.messages.relayStatus, "dispatched")))
          .returning();
        if (failed.length) {
          message.relayStatus = "failed";
          message.relayDetail = detail;
          await logRelayEvent(ctx, message, "中轉失敗", detail);
          notifyClients(ctx);
        }
        return "failed";
      }
    }
    const spawned = await spawnAgentRelay(ctx, member, message);
    if (!spawned) {
      const detail = "派工未觸發：小米 agent 沒有接單，這棒還沒送出去，可按重新中轉";
      const failed = await db
        .update(schema.messages)
        .set({ relayStatus: "failed", relayDetail: detail, deliveredAt: new Date() })
        .where(and(eq(schema.messages.id, message.id), eq(schema.messages.authorKind, "relay"),
          eq(schema.messages.relayAttempts, attempts), eq(schema.messages.relayStatus, "dispatched")))
        .returning();
      if (failed.length) {
        message.relayStatus = "failed";
        message.relayDetail = detail;
        await logRelayEvent(ctx, message, "派送失敗", detail);
        notifyClients(ctx);
      }
      return "failed";
    }
    await logRelayEvent(
      ctx,
      message,
      "已派工，待確認送達",
      parallel
        ? "小米中轉；小米判斷不用排隊，同時送出"
        : "小米中轉",
    );
    notifyClients(ctx);
    return "dispatched";
  } finally {
    await lease?.release();
  }
}

// 一棒結束（回覆到/失敗/取消）後，自動派送排隊中的下一張網頁中轉卡。
// 並行呼叫安全：同房間串行由 dispatchRelay 的租約＋原子認領保證，
// 這裡的 busyRooms 只是省去無謂嘗試的快照，不是正確性依據。
async function dispatchNextQueued(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const relays = await db.select().from(schema.messages)
    .where(eq(schema.messages.authorKind, "relay")).orderBy(asc(schema.messages.id));
  const busyRooms = new Set(relays.filter(r => !isApiRelay(r) && isActiveRelay(r)).map(r => r.roomId));
  const members = await loadMembers(ctx);
  for (const next of relays) {
    if (next.relayStatus !== "queued") continue;
    const member = members.find(m => m.id === next.memberId && m.enabled);
    // API 直連不佔串行位置：同房間有網頁中轉進行中也照常派，不被誤擋
    if (member && !isApiMember(member) && busyRooms.has(next.roomId)) continue;
    if (!member) {
      const failed = await db.update(schema.messages).set({ relayStatus: "failed", relayDetail: "找不到這位成員", deliveredAt: new Date() })
        .where(and(eq(schema.messages.id, next.id), eq(schema.messages.authorKind, "relay"),
          eq(schema.messages.relayAttempts, next.relayAttempts), eq(schema.messages.relayStatus, "queued"))).returning();
      if (failed.length) await logRelayEvent(ctx, next, "中轉失敗", "找不到這位成員");
      continue;
    }
    const result = await dispatchRelay(ctx, next, member);
    // 這房間本輪已派出一棒、或確認要排隊，後面的卡就不用再逐張嘗試
    // （省事件紀錄噪音）；API 直連不佔串行位置，照常往下派。
    if (!isApiMember(member) && (result === "dispatched" || result === "queued")) {
      busyRooms.add(next.roomId);
    }
  }
}

// 逾時看門狗：派工後沒回報送達、或送達後沒取回回覆，標記失敗並寫明，
// 不讓卡片無聲懸著；同時釋放排隊，讓下一棒自動送出。
async function sweepRelayTimeouts(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const relays = await db
    .select()
    .from(schema.messages)
    .where(eq(schema.messages.authorKind, "relay"))
    .orderBy(asc(schema.messages.id));
  let changed = false;
  for (const r of relays) {
    if (!isActiveRelay(r)) continue;
    const since = (r.relayDispatchedAt ?? r.createdAt).getTime();
    const age = Date.now() - since;
    const sent = r.relayStatus === "sent";
    const limit = sent ? REPLY_TIMEOUT_MS : ACK_TIMEOUT_MS;
    if (age < limit) continue;
    const detail = sent
      ? `已確認送到 ${r.authorName}，但 ${Math.round(limit / 1000)} 秒內沒取回回覆（生成逾時、網路錯誤或擷取失敗，原因未明），已標記失敗，可重新中轉或跳過`
      : `派工後 ${Math.round(limit / 1000)} 秒小米未回報已送到 ${r.authorName}（派工未執行或瀏覽器被占用），這棒視為沒送出去，已標記失敗，可重新中轉`;
    const expired = await db.update(schema.messages).set({ relayStatus: "failed", relayDetail: detail, deliveredAt: new Date() })
      .where(and(eq(schema.messages.id, r.id), eq(schema.messages.authorKind, "relay"), eq(schema.messages.relayAttempts, r.relayAttempts), eq(schema.messages.relayStatus, r.relayStatus ?? ""))).returning();
    if (!expired.length) continue;
    await logRelayEvent(ctx, r, sent ? "等回覆逾時" : "逾時未確認送達", detail);
    await markWorkflowRelayFailed(ctx, r);
    await markDebateRelayFailed(ctx, r);
    await markGroupChatRelayFailed(ctx, r);
    changed = true;
  }
  if (changed) {
    notifyClients(ctx);
    await dispatchNextQueued(ctx);
    // 逾時也算這一棒結束：等整合的那批要收尾標未驗證，不無聲懸著
    await checkIntegrations(ctx);
  }
}

// 流程正等這一棒而中轉失敗：依辯論結論逾時/失敗不阻塞——不把流程停下
// 等爸爸決定，advanceWorkflowInternal 會跳過這一棒、標「未驗證」往下走，
// 最後主持交最佳版。失敗卡仍留在聊天裡，爸爸想補送可按重新中轉。
async function markWorkflowRelayFailed(ctx: Ctx, message: MessageRow): Promise<void> {
  void ctx;
  void message;
}

type Workflow = z.infer<typeof workflowDto>;
type TurnMode = "discuss" | "debate" | "split" | "race";
type TurnResult = { ok: boolean; message: MessageRow | null; error: string | null; inviteMemberIds?: number[] };

const STAGE_INSTRUCTION: Record<string, (task: string) => string> = {
  discuss: (task) =>
    `討論階段：針對任務「${task}」提出你的看法、方案方向與風險，先不要做最終產出。`,
  analyze: (task) => `需求分析：釐清「${task}」的目標、限制與驗收標準，列出待確認事項。`,
  research: (task) => `資料查證：針對「${task}」整理可核對的資料與來源，標示未知及待查證資訊。`,
  plan: (task) => `規劃：將「${task}」拆成可執行步驟，列出依賴、風險與交付標準。`,
  execute: (task) =>
    `執行交付：完成任務「${task}」，產出完整、可直接使用的成果，先給成果再簡述依據。只做這一塊，不等其他人、不發表無關意見。`,
  review: () =>
    "審查交付：只找上一棒成果裡會導致結果錯誤的漏洞，最多三條、每條附一句修正；沒重大問題只回「無重大問題」。不要重做成果。",
  improve: () =>
    "改進階段（自動修復回合）：依審查意見逐項修復，產出修訂版完整成果，開頭簡列修了什麼。",
  retro: () =>
    "主持收尾：整合前面成果，只交一份可直接使用的最終版給爸爸；只採用會改變結論、風險或交付內容的意見。前面有棒次未完成或未審查時，文末只標一句「未驗證：某項」；正常完成的不標記。不要再邀請其他成員，不要展示內部討論過程。",
};

const STAGE_MODE: Record<string, TurnMode> = {
  discuss: "discuss",
  analyze: "discuss",
  research: "discuss",
  plan: "split",
  execute: "split",
  review: "discuss",
  improve: "split",
  retro: "discuss",
};

async function performTurn(
  ctx: Ctx,
  room: RoomRow,
  member: MemberRow,
  mode: TurnMode,
  stageInstruction?: string,
  contextUpToId?: number,
  judgeCandidates?: MemberRow[],
  dispatchOpts?: { parallel?: boolean; dispatchNow?: boolean; workflowContext?: string; workflowOutputIds?: number[]; stageKey?: string; runId?: string; isCurrent?: () => Promise<boolean> },
): Promise<TurnResult> {
  const epoch = await getMeta(ctx, `room_epoch:${room.id}`);
  const stillCurrent = async () => !dispatchOpts?.isCurrent || await dispatchOpts.isCurrent();
  if (!await stillCurrent()) return { ok: false, message: null, error: "工作已停止" };
  let rows = await loadMessages(ctx, room.id);
  if (contextUpToId) {
    rows = rows.filter((m) => m.id <= contextUpToId);
  }
  // Workflow outputs are already provided in workflowContext; avoid sending them twice.
  if (dispatchOpts?.workflowOutputIds?.length) {
    const included = new Set(dispatchOpts.workflowOutputIds);
    rows = rows.filter(m => !included.has(m.id));
  }
  const history =
    mode === "debate" ? transcript(rows, 30, 1500) : transcript(rows, 12, 1000);
  const modeText = MODE_INSTRUCTION[mode] ?? MODE_INSTRUCTION.discuss;
  const stage = stageInstruction?.trim()
    ? `\n本棒指示：${stageInstruction.trim()}`
    : "";
  const briefText = room.brief.trim() ? `任務目標：${room.brief.trim()}\n\n` : "";

  if (member.kind === "external" && member.channel === "api") {
    try {
      const prompt = await buildExternalPrompt(ctx, room, member, mode, stageInstruction ?? "", rows, dispatchOpts?.workflowContext, dispatchOpts?.stageKey);
      await ensureApiModel(ctx, member);
      const reply = await directReply(member.id, member.name, prompt);
      const body = reply.text;
      // 自動換模型成功（限流/下架/上游錯誤）：保存新模型，下次直接用可用的那個
      if (reply.model !== reply.previousModel) await persistApiModel(ctx, member, reply.model);
      if (!await stillCurrent()) return { ok: false, message: null, error: "工作已停止，本次回覆已捨棄" };
      if (epoch !== await getMeta(ctx, "room_epoch:" + room.id)) return { ok: false, message: null, error: "房間已清空" };
      const [msg] = await insertCurrentTurn(ctx, epoch, { roomId: room.id, authorKind: "member", memberId: member.id, authorName: member.name, authorColor: member.color, body, mode, relayStatus: "api", relayChannel: "api" });
      if (!msg) return { ok: false, message: null, error: "儲存回覆失敗" };
      await clearFreshChatPending(ctx, member.id);
      await logRelayEvent(ctx, msg, "已取回回覆",
        reply.model !== reply.previousModel
          ? `伺服器 API 直連；原模型 ${reply.previousModel} 回 HTTP ${reply.switchedFromStatus}，自動換 ${reply.model}`
          : "伺服器 API 直連");
      await touchRoom(ctx, room.id); notifyClients(ctx);
      return { ok: true, message: msg, error: null };
    } catch (error) {
      return { ok: false, message: null, error: error instanceof Error ? error.message : "API 呼叫失敗" };
    }
  }
  if (member.kind === "external") {
    const freshChat = await isFreshChatPending(ctx, member.id);
    const parallel = dispatchOpts?.parallel === true;
    const prompt = await buildExternalPrompt(
      ctx,
      room,
      member,
      mode,
      stageInstruction ?? "",
      rows,
      dispatchOpts?.workflowContext,
      dispatchOpts?.stageKey,
    );
    if (!await stillCurrent()) return { ok: false, message: null, error: "工作已停止" };
    if (epoch !== await getMeta(ctx, "room_epoch:" + room.id)) return { ok: false, message: null, error: "房間已清空" };
    const [msg] = await insertCurrentTurn(ctx, epoch, {
        roomId: room.id,
        authorKind: "relay",
        memberId: member.id,
        authorName: member.name,
        authorColor: member.color,
        body: prompt,
        mode,
        relayStatus: "queued",
        relayParallel: parallel ? 1 : 0,
        relayStageInstruction: dispatchOpts?.stageKey
          ? relayEnvelopePrefix + JSON.stringify({ instruction: stageInstruction ?? "", stageKey: dispatchOpts.stageKey,
              context: dispatchOpts.workflowContext ?? "", runId: dispatchOpts.runId } satisfies RelayEnvelope)
          : stageInstruction ?? "",
        relayChannel: member.channel,
      });
    if (!msg) return { ok: false, message: null, error: "建立發言卡失敗" };
    await logRelayEvent(
      ctx,
      msg,
      "建立派送",
      `${isApiMember(member) ? "API 直連" : "小米中轉"}${parallel ? "；小米判斷不用排隊，同時送出" : ""}${freshChat ? "；清空後首送，開新聊天" : ""}`,
    );
    await dispatchRelay(ctx, msg, member, {
      dispatchNow: dispatchOpts?.dispatchNow, isCurrent: dispatchOpts?.isCurrent,
    });
    await touchRoom(ctx, room.id);
    notifyClients(ctx);
    return { ok: true, message: msg, error: null };
  }

  // 群聊接話時主持人設（預設直達、按缺口邀人、整合收尾）不適用：
  // 爸爸明說大家聊天，小米就是成員之一接話，不獨講、不整合、不宣稱別人沒回。
  const groupChatTurn = !dispatchOpts?.stageKey && /群聊|接話/.test(stageInstruction ?? "");
  const candidates = (judgeCandidates ?? []).filter((c) => c.id !== member.id);
  const judgeText =
    candidates.length > 0
      ? `\n爸爸這句提到：${candidates.map((c) => `${c.name}（${c.role}）`).join("、")}。只因三種理由邀人：事實或能力有缺口需查證補位、產出風險高需審查、爸爸明確要求多觀點。按缺口邀、先邀一位（最多兩位且缺口不同），把名字放進 inviteNames，reply 只能先講暫定看法＋一句話說明邀誰、交付什麼、等他們回來你再整合收尾——邀了人就不准先下最終結論（不要替他們編造答案）；只是提到名字、回顧舊話、或你自己就能回答時，inviteNames 留空、直接回答，不為了熱鬧叫人陪聊。`
      : "\ninviteNames 一律留空。";
  try {
    const out = await ctx.inference.complete(
      `${briefText}${dispatchOpts?.workflowContext ? `流程必要成果：\n${dispatchOpts.workflowContext}\n\n` : ""}聊天室紀錄：\n${history || "（尚無紀錄）"}\n\n${modeText}${stage}\n\n現在輪到你（${member.name}，角色：${member.role}）發言。`,
      {
        system: groupChatTurn
          ? `你是小米，AI 聊天工作室的成員。這次是群聊：爸爸要大家一起聊天，你就是成員之一，依本棒指示接話。系統會依序派送每位成員接話，所以不要說「其他人還沒回覆／我先不替他們編」這類話，也不要整合收尾、不要派工、不要談工作分工；不要替外部成員編造發言。短一點像聊天（2-5 句），接上一位的話，再丟一個小話題或問題給下一位。台灣繁體中文，稱呼爸爸；reply 只放你自己的發言，不要加名字前綴。${judgeText}`
          : `${member.persona}\n規則：用台灣繁體中文；reply 只放你自己的發言，不要加名字前綴；不要冒充其他品牌 AI；不要替外部成員編造發言；爸爸的話預設由小米主要接收回答，不要每句都叫其他 AI 一起回；內容要有料但不冗長，適當使用條列。${!dispatchOpts?.stageKey && isCasualChat(mode, stageInstruction ?? "") ? "這次是一般聊天或討論：自然回應，不要套派工、交付或審查格式，也不要只回「無重大問題」。" : (dispatchOpts?.stageKey ? dispatchOpts.stageKey === "review" : isReviewInstruction(stageInstruction ?? "")) ? "這次是明確審查：最多三條；真的審查過且沒重大問題才只回「無重大問題」。" : "這次不是審查：不要用審查格式，也不要只回「無重大問題」。"}${judgeText}`,
        schema: z.object({
          reply: z.string(),
          inviteNames: z.array(z.string()).max(5),
        }),
        timeout_secs: 90,
      },
    );
    if (!await stillCurrent()) return { ok: false, message: null, error: "工作已停止，本次回覆已捨棄" };
    const reply = out.reply.trim();
    if (!reply) {
      return { ok: false, message: null, error: `${member.name} 沒有回覆，請再試一次` };
    }
    if (epoch !== await getMeta(ctx, `room_epoch:${room.id}`)) {
      return { ok: false, message: null, error: "房間已清空，本次回覆已丟棄" };
    }
    const [msg] = await insertCurrentTurn(ctx, epoch, {
        roomId: room.id,
        authorKind: "member",
        memberId: member.id,
        authorName: member.name,
        authorColor: member.color,
        body: reply,
        mode,
        relayStatus: null,
      });
    if (!msg) return { ok: false, message: null, error: "儲存回覆失敗" };
    await touchRoom(ctx, room.id);
    notifyClients(ctx);
    const inviteMemberIds = candidates
      .filter((c) =>
        out.inviteNames.some(
          (n) => n.trim().toLowerCase() === c.name.toLowerCase(),
        ),
      )
      .map((c) => c.id)
      .slice(0, 2);
    return { ok: true, message: msg, error: null, inviteMemberIds };
  } catch {
    return { ok: false, message: null, error: `${member.name} 發言失敗，請再試一次` };
  }
}


// ── 外部回覆整合 ──────────────────────────────────────────────
// 以前整合只在頁面端：小米邀外部 AI 後，外部還在等待（replied 不含他）
// 整合就不觸發，頁面關了更沒人接——小米先交結論、外部回來沒人整合。
// 改成伺服器追蹤每一批待整合的中轉卡（meta integrate:<roomId>:<batchId>）：
// 全部回來/失敗/取消後，小米自動整合收尾一次；失敗的標未驗證不編造。
// 失敗卡之後重送成功，會再整合一版更新。協作流程/辯論有自己的收尾，
// 不登記在這裡，避免雙重總結。
type IntegrationBatch = {
  hostId: number;
  expected: number;
  relayIds: number[];
  status: "open" | "integrating" | "done";
  claimedAt: number;
  nextRetryAt: number;
  integratedMemberIds: number[];
};

const integratePrefix = (roomId: number) => `integrate:${roomId}:`;

async function registerIntegration(
  ctx: Ctx,
  roomId: number,
  batchId: string,
  hostId: number,
  expected: number,
  relayId: number,
): Promise<void> {
  const key = `${integratePrefix(roomId)}${batchId}`;
  const raw = await getMeta(ctx, key);
  let batch: IntegrationBatch = {
    hostId,
    expected,
    relayIds: [],
    status: "open",
    claimedAt: 0,
    nextRetryAt: 0,
    integratedMemberIds: [],
  };
  if (raw) {
    try {
      batch = { ...batch, ...(JSON.parse(raw) as IntegrationBatch) };
    } catch {
      // 壞掉的舊紀錄直接覆蓋成新的一批
    }
  }
  batch.hostId = hostId;
  batch.expected = Math.max(batch.expected, expected);
  if (!batch.relayIds.includes(relayId)) batch.relayIds.push(relayId);
  if (batch.status === "done") batch.status = "open";
  await setMeta(ctx, key, JSON.stringify(batch));
}

async function checkIntegrations(ctx: Ctx, roomId?: number): Promise<void> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.meta).where(like(schema.meta.key, roomId === undefined ? "integrate:%" : integratePrefix(roomId) + "%"));
  const keys = rows
    .map((r) => r.key)
    .filter(
      (k) =>
        k.startsWith("integrate:") &&
        (roomId === undefined || k.startsWith(integratePrefix(roomId))),
    );
  for (const key of keys) {
    try {
      await checkOneIntegration(ctx, key);
    } catch {
      // 單批整合失敗不擋其他批；下一輪 getState/回覆事件會再試
    }
  }
}

// 同一批外部回覆近乎同時到齊時，submitRelayReply 與 getState 會併發
// 呼叫整合；meta 佔位是先讀後寫、擋不住併發，結果小米連講三則整合。
// 程序內先用 in-flight 集合擋重入，整合期間又有人觸發就排隊再跑一次
// （補送回來的更新版不會被吞掉）。
const integratingKeys = new Set<string>();
const pendingIntegrationKeys = new Set<string>();

async function checkOneIntegration(ctx: Ctx, key: string): Promise<void> {
  if (integratingKeys.has(key)) {
    pendingIntegrationKeys.add(key);
    return;
  }
  integratingKeys.add(key);
  try {
    await checkOneIntegrationInner(ctx, key);
    while (pendingIntegrationKeys.delete(key)) {
      await checkOneIntegrationInner(ctx, key);
    }
  } finally {
    integratingKeys.delete(key);
    pendingIntegrationKeys.delete(key);
  }
}

async function checkOneIntegrationInner(ctx: Ctx, key: string): Promise<void> {
  const db = ctx.db<typeof schema>();
  const roomId = Number(key.split(":")[1]);
  if (!Number.isInteger(roomId)) return;
  const raw = await getMeta(ctx, key);
  if (!raw) return;
  let batch: IntegrationBatch;
  try {
    batch = JSON.parse(raw) as IntegrationBatch;
  } catch {
    await db.delete(schema.meta).where(eq(schema.meta.key, key));
    return;
  }
  if (batch.relayIds.length < batch.expected) return; // 還沒登記齊
  if (batch.status === "integrating" && Date.now() - batch.claimedAt < 180_000) return;
  if (Date.now() < (batch.nextRetryAt ?? 0)) return;

  const [room] = await db
    .select()
    .from(schema.rooms)
    .where(eq(schema.rooms.id, roomId))
    .limit(1);
  if (!room) {
    await db.delete(schema.meta).where(eq(schema.meta.key, key));
    return;
  }
  const returned: string[] = [];
  const failed: string[] = [];
  const memberIdsNow: number[] = [];
  for (const id of batch.relayIds) {
    const [msg] = await db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.id, id))
      .limit(1);
    if (!msg) continue; // 已取消/刪除：算結束，不等他
    if (msg.authorKind === "member") {
      returned.push(msg.authorName);
      memberIdsNow.push(id);
    } else if (msg.relayStatus === "failed") {
      failed.push(`${msg.authorName}（${msg.relayDetail || "原因未明"}）`);
    } else {
      return; // 還有人在路上，等他回來或逾時標失敗
    }
  }
  const newReturns = memberIdsNow.filter(
    (id) => !batch.integratedMemberIds.includes(id),
  );
  if (batch.status === "done" && newReturns.length === 0) return;

  const members = await loadMembers(ctx);
  const host =
    members.find((m) => m.id === batch.hostId && m.kind === "builtin") ??
    members.find((m) => m.kind === "builtin");
  if (!host) {
    await db.delete(schema.meta).where(eq(schema.meta.key, key));
    return;
  }
  // 先佔位再推理，避免 getState 與回覆事件同時觸發兩份整合
  batch.status = "integrating";
  batch.claimedAt = Date.now();
  await setMeta(ctx, key, JSON.stringify(batch));
  const stage = [
    returned.length > 0
      ? `整合收尾：${returned.join("、")} 的回覆已回來（在紀錄裡）。只採用會改變結論、風險或交付內容的意見，其餘略過不致謝；只交一份最終版給爸爸，不要重述每個人講了什麼，也不要再邀請其他成員。`
      : "整合收尾：邀請的外部成員都沒有回覆。依你先前的暫定看法交最佳版，不要替他們編造意見，也不要再邀請其他成員。",
    failed.length > 0
      ? `未回覆：${failed.join("；")}。文末只標一句「未驗證：${failed.map((f) => f.split("（")[0]).join("、")} 未回覆」，不阻塞交付。`
      : "",
    batch.integratedMemberIds.length > 0
      ? "這是補送回來後的更新版：開頭一句說明依新回覆更新了什麼。"
      : "",
  ]
    .filter(Boolean)
    .join("\n");
  const result = await performTurn(ctx, room, host, "discuss", stage);
  if (result.ok) {
    batch.status = "done";
    batch.integratedMemberIds = memberIdsNow;
    batch.nextRetryAt = 0;
  } else {
    batch.status = "open";
    batch.nextRetryAt = Date.now() + 60_000; // 推理失敗 60 秒後再試，不狂打
  }
  await setMeta(ctx, key, JSON.stringify(batch));
  notifyClients(ctx);
}

async function clearIntegrations(ctx: Ctx, roomId: number): Promise<void> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.meta);
  for (const row of rows) {
    if (row.key.startsWith(integratePrefix(roomId))) {
      await db.delete(schema.meta).where(eq(schema.meta.key, row.key));
    }
  }
}

// 流程由伺服器推進：外部回覆貼回（submitRelayReply）或取消中轉時自動接下一棒，
// 不依賴頁面開著；頁面端的「繼續流程」只是手動恢復入口。
// 以條件寫入取得與續租；狀態版本改變後，舊執行不可再寫回。
async function claimRunLease(ctx: Ctx, key: string) {
  const db = ctx.db<typeof schema>();
  let value = `${Date.now()}:${crypto.randomUUID()}`;
  let rows = await db.insert(schema.meta).values({ key, value }).onConflictDoNothing().returning();
  if (!rows.length) {
    const old = await getMeta(ctx, key);
    if (!old || Date.now() - Number(old.split(":")[0]) < 180000) return null;
    rows = await db.update(schema.meta).set({ value }).where(and(eq(schema.meta.key, key), eq(schema.meta.value, old))).returning();
    if (!rows.length) return null;
  }
  return {
    async renew() {
      const next = `${Date.now()}:${value.split(":")[1]}`;
      const changed = await db.update(schema.meta).set({ value: next }).where(and(eq(schema.meta.key, key), eq(schema.meta.value, value))).returning();
      if (!changed.length) throw new Error("執行鎖已失效");
      value = next;
    },
    async release() { await db.delete(schema.meta).where(and(eq(schema.meta.key, key), eq(schema.meta.value, value))); },
  };
}
async function replaceMetaState(ctx: Ctx, key: string, raw: string | null, state: unknown): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  const value = JSON.stringify(state);
  const rows = raw === null
    ? await db.insert(schema.meta).values({ key, value }).onConflictDoNothing().returning()
    : await db.update(schema.meta).set({ value }).where(and(eq(schema.meta.key, key), eq(schema.meta.value, raw))).returning();
  if (rows.length) notifyClients(ctx);
  return rows.length > 0;
}
function metaVersionGuard(ctx: Ctx, key: string, initial: string) {
  let expected = initial;
  return {
    async current() { return await getMeta(ctx, key) === expected; },
    async save(value: unknown) {
      const next = JSON.stringify(value);
      const changed = await ctx.db<typeof schema>().update(schema.meta).set({ value: next })
        .where(and(eq(schema.meta.key, key), eq(schema.meta.value, expected))).returning();
      if (!changed.length) throw new Error("工作已停止或被取代");
      expected = next;
      notifyClients(ctx);
    },
  };
}

async function advanceWorkflowInternal(
  ctx: Ctx,
  roomId: number,
  resumeStopped = false,
): Promise<{ workflow: Workflow | null; error: string | null }> {
  const db = ctx.db<typeof schema>();
  const [room] = await db
    .select()
    .from(schema.rooms)
    .where(eq(schema.rooms.id, roomId))
    .limit(1);
  if (!room) return { workflow: null, error: "找不到這個房間" };
  const wf = parseWorkflow(room.workflow);
  if (!wf) return { workflow: null, error: "找不到進行中的流程" };
  if (wf.status === "done") return { workflow: wf, error: null };
  if (wf.manualStop && !resumeStopped) return { workflow: wf, error: "流程已停止" };

  // 防重入鎖：同一房間同時只跑一個推進；鎖超過 3 分鐘視為中斷殘留，可接手恢復。
  const lockKey = `wf_lock_${roomId}`;
  const [lock] = await db
    .select()
    .from(schema.meta)
    .where(eq(schema.meta.key, lockKey))
    .limit(1);
  const lockAt = lock ? Number(lock.value.split(":")[0]) : 0;
  if (lock && Date.now() - lockAt < 180_000) {
    return { workflow: wf, error: "流程進行中" };
  }
  const token = `${Date.now()}:${crypto.randomUUID()}`;
  const acquired = lock
    ? await db.update(schema.meta).set({ value: token })
      .where(and(eq(schema.meta.key, lockKey), eq(schema.meta.value, lock.value))).returning()
    : await db.insert(schema.meta).values({ key: lockKey, value: token }).onConflictDoNothing().returning();
  if (!acquired.length) return { workflow: wf, error: "流程進行中" };
  let lockValue = token;
  let expected = room.workflow!;
  const save = async () => {
    const next = JSON.stringify(wf);
    const changed = await db.update(schema.rooms).set({ workflow: next, updatedAt: new Date() })
      .where(and(eq(schema.rooms.id, roomId), eq(schema.rooms.workflow, expected))).returning({ id: schema.rooms.id });
    if (!changed.length) throw new Error("流程已停止或被取代");
    expected = next;
    notifyClients(ctx);
  };
  const refreshLock = async () => {
    const next = `${Date.now()}:${token.split(":")[1]}`;
    const changed = await db.update(schema.meta).set({ value: next })
      .where(and(eq(schema.meta.key, lockKey), eq(schema.meta.value, lockValue))).returning();
    if (!changed.length) throw new Error("流程鎖已失效");
    lockValue = next;
  };

  try {
    wf.manualStop = false;
    wf.status = "running";
    // 先結算等待中的那一棒：回覆已到或中轉卡已被取消/刪除，都往下走，不卡住。
    const waitingStage = wf.stages[wf.currentStage];
    if (waitingStage?.status === "waiting" && waitingStage.waitingMessageId) {
      const [relay] = await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, waitingStage.waitingMessageId))
        .limit(1);
      if (relay && relay.authorKind === "relay") {
        if (relay.relayStatus === "failed") {
          // 逾時/失敗不阻塞：跳過這一棒，只標例外「未驗證」，流程往下走，
          // 不把沒做過的當已通過，也不等失聯成員。
          const membersForNote = await loadMembers(ctx);
          const hostForNote =
            membersForNote.find((m) => m.kind === "builtin") ?? membersForNote[0];
          await db.insert(schema.messages).values({
            roomId,
            authorKind: "system",
            memberId: hostForNote?.id ?? null,
            authorName: hostForNote?.name ?? "工作室",
            authorColor: hostForNote?.color ?? "#94a0b8",
            body: `未驗證：${relay.authorName}「${waitingStage.label}」這一棒未完成（${relay.relayDetail || "原因未明"}），已跳過不阻塞交付；想補可對上面那張卡按重新中轉。`,
            mode: "split",
            relayStatus: null,
          });
          waitingStage.skipped = (waitingStage.skipped ?? 0) + 1;
          notifyClients(ctx);
        } else {
          wf.status = "waiting";
          await save();
          return { workflow: wf, error: null };
        }
      }
      if (relay && relay.authorKind !== "relay") waitingStage.outputIds = [...(waitingStage.outputIds ?? []), relay.id];
      waitingStage.progress += 1;
      waitingStage.waitingMessageId = null;
      waitingStage.waitingSince = null;
      waitingStage.status = "pending";
    }

    const members = await loadMembers(ctx);
    for (let i = wf.currentStage; i < wf.stages.length; i++) {
      const stage = wf.stages[i];
      if (!stage || stage.status === "done") continue;
      wf.currentStage = i;
      stage.status = "running";
      wf.status = "running";
      await save();
      while (stage.progress < stage.memberIds.length) {
        const memberId = stage.memberIds[stage.progress];
        const member = members.find((m) => m.id === memberId);
        if (memberId === undefined || !member) {
          stage.skipped = (stage.skipped ?? 0) + 1;
          stage.progress += 1;
          continue;
        }
        await refreshLock();
        const outputIds = wf.stages.slice(0, i).flatMap(st => st.outputIds ?? []);
        const outputs = outputIds.length ? await db.select().from(schema.messages)
          .where(and(eq(schema.messages.roomId, roomId), inArray(schema.messages.id, outputIds))).orderBy(asc(schema.messages.id)) : [];
        const omitted = wf.stages.slice(0, i).filter(st => st.skipped).map(st => st.label);
        let remaining = 64000;
        const material: string[] = [];
        for (const m of [...outputs].reverse()) {
          const limit = Math.min(32000, remaining);
          if (limit <= 0) { omitted.push(`成果 #${m.id} 未帶入`); continue; }
          const body = m.body.slice(0, limit);
          remaining -= body.length;
          material.unshift(`${m.authorName} (#${m.id}):\n${body}${body.length < m.body.length ? "\n[內容超出材料上限，請勿視為完整成果]" : ""}`);
        }
        for (const id of outputIds) if (!outputs.some(m => m.id === id)) omitted.push(`成果 #${id} 已不存在`);
        const workflowContext = [
          ...material, ...(omitted.length ? [`未完成或未驗證：${omitted.join("、")}`] : []),
        ].join("\n\n");
        const result = await performTurn(
          ctx,
          room,
          member,
          STAGE_MODE[stage.key] ?? "discuss",
          (stage.instruction?.trim()
            ? `任務：${wf.task}；本階段：${stage.label}。工作指令：${stage.instruction}；預計交付：${stage.deliverable || "階段成果"}`
            : STAGE_INSTRUCTION[stage.key]?.(wf.task) || "") +
            ((stage.key === "execute" || stage.key === "review") && stage.memberIds.length > 1
              ? `\n你的角色：${member.role}；強項：${member.strengths || "未填"}。依自己的強項完成任務中適合的部分，參考前面成果補足缺口，避免重複已完成的內容。`
              : ""),
          undefined, undefined, { workflowContext, workflowOutputIds: outputIds, stageKey: stage.key, runId: wf.runId,
            isCurrent: async () => {
              const [latest] = await db.select({ workflow: schema.rooms.workflow }).from(schema.rooms)
                .where(eq(schema.rooms.id, roomId)).limit(1);
              return latest?.workflow === expected;
            } },
        );
        if (!result.ok || !result.message) {
          stage.status = "pending";
          wf.status = "stopped";
          await save();
          return {
            workflow: wf,
            error: result.error ?? "流程中斷，處理後按「繼續流程」。",
          };
        }
        if (result.message.authorKind === "relay") {
          // 回覆可能在存檔前就已貼回（極快直連）：再確認一次，避免等一張已完成的卡。
          const [fresh] = await db
            .select()
            .from(schema.messages)
            .where(eq(schema.messages.id, result.message.id))
            .limit(1);
          if (fresh && fresh.authorKind === "relay") {
            stage.status = "waiting";
            stage.waitingMessageId = result.message.id;
            stage.waitingSince = new Date().toISOString();
            wf.status = "waiting";
            await save();
            return { workflow: wf, error: null };
          }
        }
        stage.outputIds = [...(stage.outputIds ?? []), result.message.id];
        stage.progress += 1;
        stage.waitingMessageId = null;
        stage.waitingSince = null;
        await save();
      }
      stage.status = "done";
      stage.waitingMessageId = null;
      stage.waitingSince = null;
      wf.currentStage = i + 1;
      await save();
    }

    wf.status = "done";
    wf.currentStage = Math.max(0, wf.stages.length - 1);
    await save();
    const host =
      members.find((m) => m.kind === "builtin") ?? members[0];
    await db.insert(schema.messages).values({
      roomId,
      authorKind: "system",
      memberId: host?.id ?? null,
      authorName: host?.name ?? "工作室",
      authorColor: host?.color ?? "#94a0b8",
      body: wf.stages.some(st => st.skipped) ? "協作流程部分完成：有階段未驗證，請查看標記與已交付成果。" : "協作流程完成。",
      mode: "split",
      relayStatus: null,
    });
    notifyClients(ctx);
    return { workflow: wf, error: null };
  } catch (error) {
    const [latest] = await db.select().from(schema.rooms).where(eq(schema.rooms.id, roomId)).limit(1);
    return { workflow: latest ? parseWorkflow(latest.workflow) : null, error: error instanceof Error ? error.message : "流程中斷" };
  } finally {
    const [current] = await db
      .select()
      .from(schema.meta)
      .where(eq(schema.meta.key, lockKey))
      .limit(1);
    if (current && current.value.endsWith(token.split(":")[1] ?? "")) {
      await db.delete(schema.meta).where(and(eq(schema.meta.key, lockKey), eq(schema.meta.value, lockValue)));
    }
  }
}

const debateKey = (roomId: number) => `debate:${roomId}`;

async function loadDebate(ctx: Ctx, roomId: number): Promise<Debate | null> {
  const [row] = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.meta)
    .where(eq(schema.meta.key, debateKey(roomId)))
    .limit(1);
  if (!row) return null;
  try {
    const parsed = debateDto.safeParse(JSON.parse(row.value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function clearDebateState(ctx: Ctx, roomId: number): Promise<void> {
  await ctx
    .db<typeof schema>()
    .delete(schema.meta)
    .where(eq(schema.meta.key, debateKey(roomId)));
  notifyClients(ctx);
}

// 辯論正等這一棒而中轉失敗：停下等爸爸決定（重新中轉/跳過/停止），不假裝還在等，
// 也不默默把剩下的回合吞掉。
async function markDebateRelayFailed(ctx: Ctx, message: MessageRow): Promise<void> {
  const key = debateKey(message.roomId);
  const raw = await getMeta(ctx, key);
  if (!raw) return;
  let debate: Debate;
  try { debate = debateDto.parse(JSON.parse(raw)); } catch { return; }
  if (debate.status === "waiting" && debate.waitingMessageId === message.id) {
    debate.status = "stopped";
    await replaceMetaState(ctx, key, raw, debate);
  }
}

// 辯論由伺服器逐棒推進（比照協作流程）：外部回覆貼回/取消時自動接下一棒，
// 跑滿爸爸指定的回合數才停，最後小米裁判總結。
async function advanceDebateInternal(
  ctx: Ctx,
  roomId: number,
): Promise<{ debate: Debate | null; error: string | null }> {
  const db = ctx.db<typeof schema>();
  const [room] = await db
    .select()
    .from(schema.rooms)
    .where(eq(schema.rooms.id, roomId))
    .limit(1);
  if (!room) return { debate: null, error: "找不到這個房間" };
  const lease = await claimRunLease(ctx, `debate_lock_${roomId}`);
  if (!lease) return { debate: await loadDebate(ctx, roomId), error: "辯論進行中" };
  const raw = await getMeta(ctx, debateKey(roomId));
  const debate: Debate | null = (() => {
    try { return raw ? debateDto.parse(JSON.parse(raw)) : null; } catch { return null; }
  })();
  if (!debate || !raw || debate.status === "done") {
    await lease.release();
    return { debate, error: debate ? null : "找不到進行中的辯論" };
  }
  const guard = metaVersionGuard(ctx, debateKey(roomId), raw);
  const refreshLock = () => lease.renew();
  const save = () => guard.save(debate);
  try {
    // 先結算等待中的那一棒：回覆已到或中轉卡被取消/刪除，都往下走。
    if (debate.waitingMessageId) {
      const [relay] = await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, debate.waitingMessageId))
        .limit(1);
      if (relay && relay.authorKind === "relay") {
        if (relay.relayStatus === "failed") {
          debate.status = "stopped";
          await save();
          return {
            debate,
            error: `${relay.authorName} 這一棒中轉失敗：${relay.relayDetail || "原因未明"}。辯論停在第 ${debate.round} 回合，可重新中轉、跳過這棒，或停止辯論。`,
          };
        }
        debate.status = "waiting";
        await save();
        return { debate, error: null };
      }
      // 回覆已入列（或卡被取消/刪除）：這一棒結算，往下一位/下一回合。
      debate.waitingMessageId = null;
      debate.waitingSince = null;
      if (debate.phase === "verdict") {
        debate.status = "done";
        await save();
        return { debate, error: null };
      }
      debate.progress += 1;
    }

    const members = await loadMembers(ctx);
    const host = members.find((m) => m.kind === "builtin") ?? members[0];
    debate.status = "running";
    await save();

    while (debate.phase === "debate") {
      if (debate.progress >= debate.memberIds.length) {
        debate.round += 1;
        debate.progress = 0;
        if (debate.round > debate.rounds) {
          debate.phase = "verdict";
          break;
        }
      }
      if (debate.progress === 0 && debate.announcedRound < debate.round) {
        debate.announcedRound = debate.round;
        await db.insert(schema.messages).values({
          roomId,
          authorKind: "system",
          memberId: host?.id ?? null,
          authorName: host?.name ?? "工作室",
          authorColor: host?.color ?? "#94a0b8",
          body: `—— 辯論第 ${debate.round} 回合（共 ${debate.rounds} 回合）——`,
          mode: "debate",
          relayStatus: null,
        });
        await save();
        notifyClients(ctx);
      }
      const memberId = debate.memberIds[debate.progress];
      const member = members.find((m) => m.id === memberId);
      if (memberId === undefined || !member) {
        debate.progress += 1;
        continue;
      }
      const side = debate.sides[debate.progress] ?? "正方";
      const sideNames = debate.memberNames.filter((_, i) => debate.sides[i] === side).join("、");
      const oppNames = debate.memberNames.filter((_, i) => debate.sides[i] !== side).join("、");
      await refreshLock();
      const result = await performTurn(
        ctx,
        room,
        member,
        "debate",
        `多回合交叉辯論第 ${debate.round} 回合（共 ${debate.rounds} 回合），議題：「${debate.topic}」。你是${side}（同方：${sideNames}；對方：${oppNames}）。正面回應對方上一點並推進${side}立場，不要重複自己前面回合講過的話${debate.round === debate.rounds ? "；這是最後一回合，做結辯，講最有力的一點" : ""}。開頭標明「第${debate.round}回合・${side}」。`,
        undefined,
        undefined,
        { dispatchNow: true, isCurrent: () => guard.current() },
      );
      if (!result.ok || !result.message) {
        debate.status = "stopped";
        await save();
        return {
          debate,
          error: result.error ?? "辯論中斷，處理後按「繼續辯論」。",
        };
      }
      if (result.message.authorKind === "relay") {
        const [fresh] = await db
          .select()
          .from(schema.messages)
          .where(eq(schema.messages.id, result.message.id))
          .limit(1);
        if (fresh && fresh.authorKind === "relay") {
          debate.status = "waiting";
          debate.waitingMessageId = result.message.id;
          debate.waitingSince = new Date().toISOString();
          await save();
          return { debate, error: null };
        }
      }
      debate.progress += 1;
      await save();
    }

    // 裁判總結：小米收尾判定，不再開新回合。
    if (debate.phase === "verdict") {
      if (!host) {
        debate.status = "done";
        await save();
        return { debate, error: null };
      }
      await refreshLock();
      const result = await performTurn(
        ctx,
        room,
        host,
        "debate",
        `辯論 ${debate.rounds} 回合已跑滿，議題：「${debate.topic}」。你是裁判兼主持：總結正方（${debate.memberNames.filter((_, i) => debate.sides[i] === "正方").join("、")}）與反方（${debate.memberNames.filter((_, i) => debate.sides[i] === "反方").join("、")}）各回合最有力的論點，判定哪邊較有道理、哪些建議可直接採用，給爸爸明確結論。開頭標明「裁判總結」。不要再邀請其他成員發言。`,
        undefined,
        undefined,
        { dispatchNow: true, isCurrent: () => guard.current() },
      );
      if (result.ok && result.message?.authorKind === "relay") {
        debate.status = "waiting";
        debate.waitingMessageId = result.message.id;
        debate.waitingSince = new Date().toISOString();
        await save();
        return { debate, error: null };
      }
      debate.status = "done";
      debate.waitingMessageId = null;
      debate.waitingSince = null;
      await save();
      await db.insert(schema.messages).values({
        roomId,
        authorKind: "system",
        memberId: host.id,
        authorName: host.name,
        authorColor: host.color,
        body: `辯論結束：共 ${debate.rounds} 回合已跑滿，裁判總結如上。`,
        mode: "debate",
        relayStatus: null,
      });
      notifyClients(ctx);
    }
    return { debate, error: null };
  } catch (error) {
    return { debate: await loadDebate(ctx, roomId), error: error instanceof Error ? error.message : "執行中斷" };
  } finally {
    await lease.release();
  }
}

const groupChatKey = (roomId: number) => `groupchat:${roomId}`;

async function loadGroupChat(ctx: Ctx, roomId: number): Promise<GroupChat | null> {
  const [row] = await ctx
    .db<typeof schema>()
    .select()
    .from(schema.meta)
    .where(eq(schema.meta.key, groupChatKey(roomId)))
    .limit(1);
  if (!row) return null;
  try {
    const parsed = groupChatDto.safeParse(JSON.parse(row.value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function clearGroupChatState(ctx: Ctx, roomId: number): Promise<void> {
  await ctx
    .db<typeof schema>()
    .delete(schema.meta)
    .where(eq(schema.meta.key, groupChatKey(roomId)));
  notifyClients(ctx);
}

// 群聊正等這一棒而中轉失敗：停下等爸爸決定（重新送出/跳過/停止），
// 不假裝還在聊，也不默默把剩下的回合吞掉。
async function markGroupChatRelayFailed(ctx: Ctx, message: MessageRow): Promise<void> {
  const key = groupChatKey(message.roomId);
  const raw = await getMeta(ctx, key);
  if (!raw) return;
  let chat: GroupChat;
  try { chat = groupChatDto.parse(JSON.parse(raw)); } catch { return; }
  if (chat.status === "waiting" && chat.waitingMessageId === message.id) {
    chat.status = "stopped";
    await replaceMetaState(ctx, key, raw, chat);
  }
}

// 群聊由伺服器逐棒推進（比照辯論）：每回合每位參與者依序接話一次，
// 後一位的提示詞帶著前面剛說的內容（不是平行快照互看不到），
// 外部回覆貼回/取消時自動接下一棒，跑滿回合數才停。
async function advanceGroupChatInternal(
  ctx: Ctx,
  roomId: number,
): Promise<{ groupChat: GroupChat | null; error: string | null }> {
  const db = ctx.db<typeof schema>();
  const [room] = await db
    .select()
    .from(schema.rooms)
    .where(eq(schema.rooms.id, roomId))
    .limit(1);
  if (!room) return { groupChat: null, error: "找不到這個房間" };
  const lease = await claimRunLease(ctx, `groupchat_lock_${roomId}`);
  if (!lease) return { groupChat: await loadGroupChat(ctx, roomId), error: "群聊進行中" };
  const raw = await getMeta(ctx, groupChatKey(roomId));
  const chat: GroupChat | null = (() => {
    try { return raw ? groupChatDto.parse(JSON.parse(raw)) : null; } catch { return null; }
  })();
  if (!chat || !raw || chat.status === "done") {
    await lease.release();
    return { groupChat: chat, error: chat ? null : "找不到進行中的群聊" };
  }
  const guard = metaVersionGuard(ctx, groupChatKey(roomId), raw);
  const refreshLock = () => lease.renew();
  const save = () => guard.save(chat);
  try {
    // 先結算等待中的那一棒：回覆已到或中轉卡已被取消/刪除，都往下走。
    if (chat.waitingMessageId) {
      const [relay] = await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, chat.waitingMessageId))
        .limit(1);
      if (relay && relay.authorKind === "relay") {
        if (relay.relayStatus === "failed") {
          chat.status = "stopped";
          await save();
          return {
            groupChat: chat,
            error: `${relay.authorName} 這一棒中轉失敗：${relay.relayDetail || "原因未明"}。群聊停在第 ${chat.round} 回合，可重新送出、跳過這棒，或停止群聊。`,
          };
        }
        chat.status = "waiting";
        await save();
        return { groupChat: chat, error: null };
      }
      chat.waitingMessageId = null;
      chat.waitingSince = null;
      chat.progress += 1;
    }

    const members = await loadMembers(ctx);
    const host = members.find((m) => m.kind === "builtin") ?? members[0];
    chat.status = "running";
    await save();

    while (true) {
      if (chat.progress >= chat.memberIds.length) {
        chat.round += 1;
        chat.progress = 0;
        if (chat.round > chat.rounds) break;
      }
      if (chat.round > 1 && chat.progress === 0 && chat.announcedRound < chat.round) {
        chat.announcedRound = chat.round;
        await db.insert(schema.messages).values({
          roomId,
          authorKind: "system",
          memberId: host?.id ?? null,
          authorName: host?.name ?? "工作室",
          authorColor: host?.color ?? "#94a0b8",
          body: `—— 群聊第 ${chat.round} 回合（共 ${chat.rounds} 回合）——`,
          mode: "discuss",
          relayStatus: null,
        });
        await save();
        notifyClients(ctx);
      }
      const memberId = chat.memberIds[chat.progress];
      const member = members.find((m) => m.id === memberId);
      if (memberId === undefined || !member) {
        chat.progress += 1;
        continue;
      }
      const isFirst = chat.round === 1 && chat.progress === 0;
      const isLast =
        chat.round === chat.rounds && chat.progress === chat.memberIds.length - 1;
      const stage = isFirst
        ? `群聊接話（第 1 回合，共 ${chat.rounds} 回合，參與者：${chat.memberNames.join("、")}）。爸爸說：「${chat.topic}」，要大家一起聊天，你先開話題：丟一個輕鬆具體的話題或問題邀其他成員接話，2-4 句。不要說其他人還沒回覆，系統會依序派送每位接話；不要替別人編發言，不要談工作。`
        : `群聊接話（第 ${chat.round} 回合，共 ${chat.rounds} 回合，參與者：${chat.memberNames.join("、")}）。接上一位成員剛說的內容回應：點名接他的話，同意、不同意或補你自己的想法都可以，再丟一個小問題或話題給下一位，讓聊天接得下去。2-5 句，像聊天不要公文；放下工作角色，不要審查、不要只回「無重大問題」、不要用結論/理由格式、不要說不屬於你的範圍。${isLast ? "這是最後一回合，自然收個尾，邀爸爸也插話。" : ""}`;
      await refreshLock();
      const result = await performTurn(ctx, room, member, "discuss", stage, undefined, undefined, {
        dispatchNow: true, isCurrent: () => guard.current(),
      });
      if (!result.ok || !result.message) {
        chat.status = "stopped";
        await save();
        return {
          groupChat: chat,
          error: result.error ?? "群聊中斷，處理後按「繼續群聊」。",
        };
      }
      if (result.message.authorKind === "relay") {
        const [fresh] = await db
          .select()
          .from(schema.messages)
          .where(eq(schema.messages.id, result.message.id))
          .limit(1);
        if (fresh && fresh.authorKind === "relay") {
          chat.status = "waiting";
          chat.waitingMessageId = result.message.id;
          chat.waitingSince = new Date().toISOString();
          await save();
          return { groupChat: chat, error: null };
        }
      }
      chat.progress += 1;
      await save();
    }

    chat.status = "done";
    chat.waitingMessageId = null;
    chat.waitingSince = null;
    await save();
    await db.insert(schema.messages).values({
      roomId,
      authorKind: "system",
      memberId: host?.id ?? null,
      authorName: host?.name ?? "工作室",
      authorColor: host?.color ?? "#94a0b8",
      body:
        chat.skippedNames.length > 0
          ? `群聊結束：共 ${chat.rounds} 回合。未參與（中轉失敗或被跳過，未驗證）：${[...new Set(chat.skippedNames)].join("、")}。爸爸想再聊就說「群聊」，或直接插話。`
          : `群聊結束：共 ${chat.rounds} 回合，${chat.memberNames.join("、")} 都參與了。爸爸想再聊就說「群聊」，或直接插話。`,
      mode: "discuss",
      relayStatus: null,
    });
    notifyClients(ctx);
    return { groupChat: chat, error: null };
  } catch (error) {
    return { groupChat: await loadGroupChat(ctx, roomId), error: error instanceof Error ? error.message : "執行中斷" };
  } finally {
    await lease.release();
  }
}

// 成員健康狀態：只依實際紀錄——進行中的派送 > 上次實際結果（meta 摘要，
// 清空聊天也不洗掉；沒有摘要就回溯事件）> 未驗證。不看接入說明文字，
// 所以不會再出現「人已移除/登入已失效，介面還宣稱已登入」。
async function memberHealthMap(
  ctx: Ctx,
  members: MemberRow[],
): Promise<Map<number, MemberHealth>> {
  const db = ctx.db<typeof schema>();
  const map = new Map<number, MemberHealth>();
  const metaRows = await db.select().from(schema.meta).where(like(schema.meta.key, "member_health:%"));
  for (const row of metaRows) {
    if (!row.key.startsWith("member_health:")) continue;
    const id = Number(row.key.slice("member_health:".length));
    try {
      const parsed = JSON.parse(row.value) as MemberHealth;
      if (parsed.state === "ok" || parsed.state === "failed") map.set(id, parsed);
    } catch {
      // 壞摘要忽略，退回事件回溯
    }
  }
  const missing = members.filter((m) => m.kind === "external" && !map.has(m.id));
  if (missing.length > 0) {
    const events = await db
      .select()
      .from(schema.relayEvents)
      .orderBy(desc(schema.relayEvents.id))
      .limit(1000);
    for (const e of events) {
      const member =
        missing.find((m) => m.id === e.memberId) ??
        missing.find((m) => m.name === e.memberName);
      if (!member || map.has(member.id)) continue;
      if (e.event === "已取回回覆") {
        map.set(member.id, { state: "ok", at: e.createdAt.toISOString(), detail: e.detail });
      } else if (/失敗|逾時/.test(e.event)) {
        map.set(member.id, { state: "failed", at: e.createdAt.toISOString(), detail: e.detail });
      }
    }
  }
  const relays = await db
    .select()
    .from(schema.messages)
    .where(and(eq(schema.messages.authorKind, "relay"), inArray(schema.messages.relayStatus, ["queued", "dispatched", "sent"])));
  for (const r of relays) {
    if (!r.memberId) continue;
    if (r.relayStatus === "failed") continue;
    map.set(r.memberId, {
      state: "pending",
      at: (r.relayDispatchedAt ?? r.createdAt).toISOString(),
      detail: r.relayStatus === "queued" ? "排隊中" : "派送中，等回覆",
    });
  }
  return map;
}


const sequenceStepDto = z.object({ memberId: z.number().int().positive(), stage: z.string().max(300) });
const sequenceDto = z.object({
  id: z.string(), epoch: z.string().nullable(), mode: z.enum(["discuss", "debate", "split", "race"]),
  steps: z.array(sequenceStepDto), index: z.number().int().nonnegative(),
  status: z.enum(["running", "waiting", "failed", "done", "stopped"]),
  waitingId: z.number().nullable(), error: z.string(),
});
type Sequence = z.infer<typeof sequenceDto>;
const sequenceKey = (roomId: number) => "sequence:" + roomId;
async function loadSequence(ctx: Ctx, roomId: number): Promise<Sequence | null> {
  const raw = await getMeta(ctx, sequenceKey(roomId));
  if (!raw) return null;
  try { return sequenceDto.parse(JSON.parse(raw)); } catch { return null; }
}
async function advanceSequence(ctx: Ctx, roomId: number, control?: "retry" | "skip" | "stop" | "continue"): Promise<string | null> {
  const db = ctx.db<typeof schema>();
  const key = sequenceKey(roomId);
  const lease = await claimRunLease(ctx, "sequence_lock:" + roomId);
  if (!lease) return "派工正在處理中";
  try {
    const raw = await getMeta(ctx, key);
    const seq = raw ? sequenceDto.parse(JSON.parse(raw)) : null;
    if (!seq || !raw || seq.status === "done" || seq.status === "stopped") return "沒有進行中的派工";
    if (seq.epoch !== await getMeta(ctx, "room_epoch:" + roomId)) return "房間已清空";
    const guard = metaVersionGuard(ctx, key, raw);
    const save = () => guard.save(seq);
    if (control === "stop") { seq.status = "stopped"; await save(); return null; }
    if (seq.status === "failed") {
      if (control !== "retry" && control !== "skip") return seq.error;
      if (control === "skip") seq.index++;
      seq.waitingId = null; seq.error = ""; seq.status = "running"; await save();
    }
    const [room] = await db.select().from(schema.rooms).where(eq(schema.rooms.id, roomId)).limit(1);
    if (!room) return "找不到房間";
    const members = await loadMembers(ctx);
    while (seq.index < seq.steps.length) {
      if (seq.epoch !== await getMeta(ctx, "room_epoch:" + roomId)) return "房間已清空";
      if (!await guard.current()) return "派工已停止或被取代";
      if (seq.waitingId !== null) {
        const [msg] = await db.select().from(schema.messages).where(eq(schema.messages.id, seq.waitingId)).limit(1);
        if (msg?.authorKind === "member") {
          seq.waitingId = null; seq.index++; seq.status = "running"; await save(); continue;
        }
        if (!msg || msg.authorKind !== "relay" || msg.relayStatus === "failed") {
          seq.status = "failed"; seq.error = msg?.relayDetail || "這一棒未完成，可重試或跳過";
          await save(); return seq.error;
        }
        seq.status = "waiting"; await save(); return null;
      }
      const step = seq.steps[seq.index];
      const member = members.find(m => m.id === step?.memberId && m.enabled);
      if (!step || !member) {
        seq.status = "failed"; seq.error = "成員已移除或停用"; await save(); return seq.error;
      }
      seq.status = "running"; await save(); await lease.renew();
      const result = await performTurn(ctx, room, member, seq.mode, step.stage, undefined, undefined,
        { dispatchNow: true, isCurrent: () => guard.current() });
      if (!await guard.current()) return "派工已停止或被取代";
      if (!result.ok || !result.message) {
        seq.status = "failed"; seq.error = result.error || "這一棒執行失敗"; await save(); return seq.error;
      }
      if (result.message.authorKind === "relay") {
        seq.waitingId = result.message.id; seq.status = "waiting"; await save(); continue;
      }
      seq.index++; await save();
    }
    seq.status = "done"; seq.error = ""; await save(); return null;
  } catch (error) { return error instanceof Error ? error.message : "派工中斷"; }
  finally { await lease.release(); }
}
async function stopSequence(ctx: Ctx, roomId: number): Promise<string | null> {
  const key = sequenceKey(roomId);
  const raw = await getMeta(ctx, key);
  if (!raw) return "沒有進行中的派工";
  const seq = sequenceDto.parse(JSON.parse(raw));
  if (seq.status === "done" || seq.status === "stopped") return "派工已結束";
  seq.status = "stopped";
  try { await metaVersionGuard(ctx, key, raw).save(seq); }
  catch { return "派工狀態已變更，請重試"; }
  await cancelPendingRelay(ctx, seq.waitingId, "派工已停止");
  return null;
}
async function resumeSequence(ctx: Ctx, roomId: number): Promise<void> {
  const seq = await loadSequence(ctx, roomId);
  if (!seq || (seq.status !== "waiting" && seq.status !== "running")) return;
  if (seq.waitingId !== null) {
    const [msg] = await ctx.db<typeof schema>().select().from(schema.messages).where(eq(schema.messages.id, seq.waitingId)).limit(1);
    if (msg?.authorKind === "relay" && msg.relayStatus !== "failed") return;
  }
  await advanceSequence(ctx, roomId);
}
// 各模式共用啟動鎖，避免同一房間同時建立互相競爭的工作。
async function otherActiveRun(ctx: Ctx, roomId: number, own: "workflow" | "sequence" | "debate" | "chat"): Promise<boolean> {
  const [room] = await ctx.db<typeof schema>().select().from(schema.rooms).where(eq(schema.rooms.id, roomId)).limit(1);
  const wf = room ? parseWorkflow(room.workflow) : null;
  if (own !== "workflow" && wf && wf.status !== "done" && !wf.manualStop) return true;
  const seq = await loadSequence(ctx, roomId);
  if (own !== "sequence" && seq && !["done", "stopped"].includes(seq.status)) return true;
  const debate = await loadDebate(ctx, roomId);
  if (own !== "debate" && debate && debate.status !== "done") return true;
  const chat = await loadGroupChat(ctx, roomId);
  return own !== "chat" && !!chat && chat.status !== "done";
}
export const Actions = {
  startSequence: defineAction({
    request: z.object({ roomId: z.number().int().positive(), mode: z.enum(["discuss", "debate", "split", "race"]), steps: z.array(sequenceStepDto).min(1).max(12) }),
    response: z.object({ ok: z.boolean(), error: z.string().nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [room] = await db.select().from(schema.rooms).where(eq(schema.rooms.id, args.roomId)).limit(1);
      if (!room) return { ok: false, error: "找不到房間" };
      const startLease = await claimRunLease(ctx, "conversation_start:" + args.roomId);
      if (!startLease) return { ok: false, error: "另一個啟動請求正在處理" };
      try {
      if (await otherActiveRun(ctx, args.roomId, "sequence")) return { ok: false, error: "房間已有工作進行中" };
      const key = sequenceKey(args.roomId);
      const raw = await getMeta(ctx, key);
      const old = await loadSequence(ctx, args.roomId);
      if (old && !["done", "stopped"].includes(old.status)) return { ok: false, error: "已有派工進行中，請先處理或停止" };
      const seq: Sequence = { id: crypto.randomUUID(), epoch: await getMeta(ctx, "room_epoch:" + args.roomId), mode: args.mode, steps: args.steps, index: 0, status: "running", waitingId: null, error: "" };
      const value = JSON.stringify(seq);
      const written = raw === null
        ? await db.insert(schema.meta).values({ key, value }).onConflictDoNothing().returning()
        : await db.update(schema.meta).set({ value }).where(and(eq(schema.meta.key, key), eq(schema.meta.value, raw))).returning();
      if (!written.length) return { ok: false, error: "派工狀態已變更，請重新整理" };
      } finally { await startLease.release(); }
      const error = await advanceSequence(ctx, args.roomId);
      return { ok: !error, error };
    },
  }),
  controlSequence: defineAction({
    request: z.object({ roomId: z.number().int().positive(), control: z.enum(["retry", "skip", "stop", "continue"]) }),
    response: z.object({ ok: z.boolean(), error: z.string().nullable() }),
    async handler(ctx, args) {
      const error = args.control === "stop" ? await stopSequence(ctx, args.roomId) : await advanceSequence(ctx, args.roomId, args.control);
      return { ok: !error, error };
    },
  }),

  loadMessagesBefore: defineAction({
    description: "分頁載入房間較早的聊天紀錄（依實際傳達順序）。",
    request: z.object({ roomId: z.number().int().positive(), before: messageCursor }),
    response: z.object({ messages: z.array(messageDto), next: messageCursor.nullable() }),
    async handler(ctx, args) {
      const b = args.before;
      // 游標是（等待旗標, 傳達時間, id）三元組，嚴格小於才算較早，
      // 同毫秒到達的也不漏不重。
      const rows = await ctx.db<typeof schema>().select().from(schema.messages)
        .where(and(eq(schema.messages.roomId, args.roomId), sql`(${relayPendingFlag}, ${deliveredKey}, ${schema.messages.id}) < (${b.pending ? 1 : 0}, ${b.key}, ${b.id})`))
        .orderBy(desc(relayPendingFlag), desc(deliveredKey), desc(schema.messages.id)).limit(301);
      const page = rows.slice(0, 300);
      const oldest = page[page.length - 1];
      return { messages: page.reverse().map(toMessage), next: rows.length > 300 && oldest ? cursorOfRow(oldest) : null };
    },
  }),

  exportRoomPage: defineAction({
    description: "分頁匯出房間完整聊天與派送紀錄（依實際傳達順序）。",
    request: z.object({ roomId: z.number().int().positive(), after: messageCursor.nullable(), through: z.number().int().positive().optional() }),
    response: z.object({ messages: z.array(messageDto), through: z.number(), next: messageCursor.nullable(), events: z.array(relayEventDto) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [last] = await db.select().from(schema.messages).where(eq(schema.messages.roomId, args.roomId)).orderBy(desc(schema.messages.id)).limit(1);
      const through = args.through ?? last?.id ?? 0;
      const a = args.after;
      const rows = await db.select().from(schema.messages)
        .where(and(eq(schema.messages.roomId, args.roomId), lte(schema.messages.id, through),
          a ? sql`(${relayPendingFlag}, ${deliveredKey}, ${schema.messages.id}) > (${a.pending ? 1 : 0}, ${a.key}, ${a.id})` : undefined))
        .orderBy(asc(relayPendingFlag), asc(deliveredKey), asc(schema.messages.id)).limit(301);
      const page = rows.slice(0, 300);
      const events = !a ? await db.select().from(schema.relayEvents).where(eq(schema.relayEvents.roomId, args.roomId)).orderBy(asc(schema.relayEvents.id)) : [];
      const lastRow = page[page.length - 1];
      return { messages: page.map(toMessage), through, next: rows.length > 300 && lastRow ? cursorOfRow(lastRow) : null,
        events: events.map(e => ({ id: e.id, messageId: e.messageId, memberName: e.memberName, event: e.event, detail: e.detail, createdAt: e.createdAt.toISOString() })) };
    },
  }),

  getState: defineAction({
    description:
      "載入工作室狀態：成員名單（含接入狀態）、房間列表與指定房間的訊息。",
    request: z.object({ roomId: z.number().int().positive().optional() }),
    response: z.object({
      members: z.array(memberDto),
      rooms: z.array(roomDto),
      activeRoom: roomDto.nullable(),
      messages: z.array(messageDto),
      relayEvents: z.array(relayEventDto),
      // 清空後待開新聊天的外部成員 id：下次首送（中轉/直連）開全新對話
      freshChatPendingMemberIds: z.array(z.number()),
      // 進行中的多回合辯論（第幾回合/等誰回覆），沒有則 null
      debate: debateDto.nullable(),
      // 進行中的群聊（第幾回合/等誰接話），沒有則 null
      groupChat: groupChatDto.nullable(),
      sequence: sequenceDto.nullable(),
    }),
    async handler(ctx, args) {
      await ensureSeeded(ctx);
      const db = ctx.db<typeof schema>();
      let rooms = await loadRooms(ctx);
      if (rooms.length === 0) {
        await db.insert(schema.rooms).values({ title: "新任務", brief: "" });
        rooms = await loadRooms(ctx);
      }
      const active =
        rooms.find((r) => r.id === args.roomId) ?? rooms[0] ?? null;
      // 維護與派工續跑放背景，不擋載入（見 runStateMaintenance）。
      if (active) runStateMaintenance(ctx, active.id);
      const messages = active ? await loadMessages(ctx, active.id) : [];
      const events = active
        ? await db
            .select()
            .from(schema.relayEvents)
            .where(eq(schema.relayEvents.roomId, active.id))
            .orderBy(desc(schema.relayEvents.id))
            .limit(120)
        : [];
      const memberRows = await loadMembers(ctx);
      const health = await memberHealthMap(ctx, memberRows);
      return {
        members: memberRows.map((m) => toMember(m, health.get(m.id) ?? UNKNOWN_HEALTH)),
        rooms: rooms.map(toRoom),
        activeRoom: active ? toRoom(active) : null,
        messages: messages.map(toMessage),
        relayEvents: events.reverse().map((e) => ({
          id: e.id,
          messageId: e.messageId,
          memberName: e.memberName,
          event: e.event,
          detail: e.detail,
          createdAt: e.createdAt.toISOString(),
        })),
        freshChatPendingMemberIds: await freshChatPendingIds(ctx),
        sequence: active ? await loadSequence(ctx, active.id) : null,
        debate: active ? await loadDebate(ctx, active.id) : null,
        groupChat: active ? await loadGroupChat(ctx, active.id) : null,
      };
    },
  }),

  createRoom: defineAction({
    description: "建立一個新的任務房間。",
    request: z.object({
      title: z.string().trim().min(1).max(60),
      brief: z.string().trim().max(500).default(""),
    }),
    response: z.object({ room: roomDto }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [room] = await db
        .insert(schema.rooms)
        .values({ title: args.title, brief: args.brief })
        .returning();
      if (!room) throw new Error("建立房間失敗");
      notifyClients(ctx);
      return { room: toRoom(room) };
    },
  }),

  updateRoom: defineAction({
    description: "修改房間標題與任務目標。",
    request: z.object({
      id: z.number().int().positive(),
      title: z.string().trim().min(1).max(60),
      brief: z.string().trim().max(500),
    }),
    response: z.object({ room: roomDto }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [room] = await db
        .update(schema.rooms)
        .set({ title: args.title, brief: args.brief, updatedAt: new Date() })
        .where(eq(schema.rooms.id, args.id))
        .returning();
      if (!room) throw new Error("找不到這個房間");
      notifyClients(ctx);
      return { room: toRoom(room) };
    },
  }),

  deleteRoom: defineAction({
    description: "刪除房間與其全部訊息。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db
        .delete(schema.messages)
        .where(eq(schema.messages.roomId, args.id));
      await db.delete(schema.rooms).where(eq(schema.rooms.id, args.id));
      await clearDebateState(ctx, args.id);
      await clearGroupChatState(ctx, args.id);
      await clearIntegrations(ctx, args.id);
      notifyClients(ctx);
      return { ok: true };
    },
  }),

  clearMessages: defineAction({
    description:
      "清空某房間的全部聊天內容與協作流程追蹤（保留房間與任務目標），並標記所有外部 AI 待開新聊天：之後每位下次中轉或直連首送都開全新對話，不接清空前的舊對話串。",
    request: z.object({ roomId: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await setMeta(ctx, `room_epoch:${args.roomId}`, crypto.randomUUID());
      await db.delete(schema.meta).where(eq(schema.meta.key, sequenceKey(args.roomId)));
      await db
        .delete(schema.messages)
        .where(eq(schema.messages.roomId, args.roomId));
      await db
        .delete(schema.relayEvents)
        .where(eq(schema.relayEvents.roomId, args.roomId));
      await db
        .update(schema.rooms)
        .set({ workflow: null, updatedAt: new Date() })
        .where(eq(schema.rooms.id, args.roomId));
      // 清空後所有 AI 開新聊天：標記全部外部成員，下次首送逐位開全新對話
      await markAllExternalFreshChat(ctx);
      await clearDebateState(ctx, args.roomId);
      await clearGroupChatState(ctx, args.roomId);
      await clearIntegrations(ctx, args.roomId);
      notifyClients(ctx);
      await dispatchNextQueued(ctx);
      return { ok: true };
    },
  }),

  saveMember: defineAction({
    description:
      "新增或修改一位 AI 成員（名稱、頭像字、角色、人設、接入方式、顏色、是否加入）。",
    request: z.object({
      id: z.number().int().positive().optional(),
      name: z.string().trim().min(1).max(24),
      avatar: z.string().trim().min(1).max(4),
      role: z.string().trim().min(1).max(16),
      persona: z.string().trim().max(600),
      kind: z.enum(["builtin", "external"]).optional(),
      channel: z.enum(["builtin", "api", "web"]).optional(),
      apiConfig: z.object({
        provider: z.enum(API_PROVIDERS),
        model: z.string().trim().max(120).regex(/^[a-zA-Z0-9._\/:~-]*$/).optional(),
        key: z.string().trim().min(1).max(4096).optional(),
        clearKey: z.boolean().optional(),
      }).optional(),
      accessNote: z.string().trim().max(120),
      strengths: z.string().trim().max(160).default(""),
      costNote: z.string().trim().max(120).default(""),
      color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
      enabled: z.boolean(),
    }),
    response: z.object({
      member: memberDto,
      notice: z.string().nullable(),
      detectedModel: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      // channel 是明確欄位；舊呼叫只給 kind 時才退回推導
      const channel =
        args.channel ??
        (args.kind === "builtin"
          ? "builtin"
          : args.accessNote.includes("API 直連")
            ? "api"
            : "web");
      const values = {
        name: args.name,
        avatar: args.avatar,
        role: args.role,
        persona: args.persona,
        kind: channel === "builtin" ? ("builtin" as const) : ("external" as const),
        channel,
        accessNote: args.accessNote,
        strengths: args.strengths,
        costNote: args.costNote,
        color: args.color,
        enabled: args.enabled ? 1 : 0,
      };
      let row: MemberRow | undefined;
      if (args.id) {
        [row] = await db
          .update(schema.members)
          .set(values)
          .where(eq(schema.members.id, args.id))
          .returning();
      } else {
        const existing = await loadMembers(ctx);
        const maxSort = existing.reduce((acc, m) => Math.max(acc, m.sort), -1);
        [row] = await db
          .insert(schema.members)
          .values({ ...values, sort: maxSort + 1 })
          .returning();
      }
      if (!row) throw new Error("儲存成員失敗");
      let notice: string | null = null;
      let detectedModel: string | null = null;
      if (channel === "api" && args.apiConfig) {
        // 先從 meta 還原已保存的 key：編輯其他欄位、key 欄位留空時
        // 保留原 key，不要求爸爸重填（只有輸入新 key 或勾清除才變更）。
        await loadMembers(ctx);
        configureMemberCredential(row.id, args.apiConfig);
        let cred = memberCredential(row.id, row.name);
        // 填了新 key、或還沒模型：自動查供應商清單挑最強聊天模型，
        // 爸爸不用自己記模型名。偵測失敗不擋儲存，訊息寫明原因。
        if (!args.apiConfig.clearKey && cred.provider && cred.key && (args.apiConfig.key || !cred.model)) {
          try {
            detectedModel = await detectBestModel(cred.provider, cred.key);
            configureMemberCredential(row.id, {
              provider: cred.provider, model: detectedModel, key: cred.key,
            });
            cred = memberCredential(row.id, row.name);
            notice = `已自動偵測模型：${detectedModel}`;
          } catch (error) {
            const reason = error instanceof Error ? error.message : "偵測失敗";
            notice = cred.model
              ? `模型自動偵測失敗（${reason}），先用目前模型 ${cred.model}`
              : `模型自動偵測失敗（${reason}），請手填模型名後再儲存`;
          }
        }
        const credentialInfo = memberCredentialInfo(row.id, row.name);
        // key 長期保存在工作室資料庫 meta；永不回傳前端、不進聊天/匯出。
        await setMeta(ctx, `api_config:${row.id}`, JSON.stringify({
          provider: args.apiConfig.provider,
          model: cred.model || "",
          ...(cred.key ? { key: cred.key } : {}),
          keyDisabled: credentialInfo.apiKeyDisabled,
        }));
        if (!notice) {
          notice = cred.key
            ? `已儲存，key 已長期保存不用重填${cred.model ? `，模型 ${cred.model}` : ""}`
            : "已儲存；尚未填 API key，填一次就長期保存";
        }
      } else if (channel === "api") {
        await loadMembers(ctx); // 還原已保存 key，讓回傳狀態正確
      } else {
        clearMemberCredential(row.id);
        await db.delete(schema.meta).where(eq(schema.meta.key, `api_config:${row.id}`));
      }
      notifyClients(ctx);
      return { member: toMember(row), notice, detectedModel };
    },
  }),

  detectMemberModel: defineAction({
    description:
      "用成員已保存（或剛貼上）的 API key 查詢供應商模型清單，自動挑最強聊天模型回傳；不回傳 key。",
    request: z.object({
      memberId: z.number().int().positive().optional(),
      provider: z.enum(API_PROVIDERS),
      key: z.string().trim().min(1).max(4096).optional(),
    }),
    response: z.object({ model: z.string().nullable(), error: z.string().nullable() }),
    async handler(ctx, args) {
      let key = args.key ?? "";
      if (!key && args.memberId) {
        await loadMembers(ctx);
        const [member] = await ctx.db<typeof schema>()
          .select().from(schema.members).where(eq(schema.members.id, args.memberId)).limit(1);
        if (member) {
          const saved = memberCredential(member.id, member.name);
          // 已保存的 key 只能送回它自己的供應商；切換供應商時必須貼新 key，
          // 不可把例如 Groq 的 key 送去 Google/OpenAI/Anthropic。
          if (saved.provider === args.provider) key = saved.key;
        }
      }
      if (!key) return { model: null, error: "尚未填 API key：先貼上 key，或儲存後再偵測" };
      try {
        return { model: await detectBestModel(args.provider, key), error: null };
      } catch (error) {
        return { model: null, error: error instanceof Error ? error.message : "模型偵測失敗" };
      }
    },
  }),

  deleteMember: defineAction({
    description: "移除一位 AI 成員（其歷史訊息保留）。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.members).where(eq(schema.members.id, args.id));
      clearMemberCredential(args.id);
      await db.delete(schema.meta).where(eq(schema.meta.key, `api_config:${args.id}`));
      await db
        .delete(schema.meta)
        .where(eq(schema.meta.key, "fresh_chat_pending:" + args.id));
      await db
        .delete(schema.meta)
        .where(eq(schema.meta.key, `member_health:${args.id}`));
      notifyClients(ctx);
      return { ok: true };
    },
  }),

  postUserMessage: defineAction({
    description: "以爸爸身分在房間發一則訊息；可帶 replyToId 指定回覆單則訊息（引用快照一併保存）。",
    request: z.object({
      roomId: z.number().int().positive(),
      body: z.string().trim().min(1).max(4000),
      replyToId: z.number().int().positive().optional(),
    }),
    response: z.object({ message: messageDto }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const epoch = await getMeta(ctx, `room_epoch:${args.roomId}`);
      let replyTo: MessageRow | undefined;
      if (args.replyToId) {
        [replyTo] = await db
          .select()
          .from(schema.messages)
          .where(eq(schema.messages.id, args.replyToId))
          .limit(1);
        if (!replyTo || replyTo.roomId !== args.roomId || replyTo.authorKind === "relay") {
          throw new Error("找不到要回覆的那則訊息");
        }
      }
      const [msg] = await insertCurrentTurn(ctx, epoch, {
        roomId: args.roomId,
        authorKind: "user",
        memberId: null,
        authorName: "爸爸",
        authorColor: "#e8ecf4",
        body: args.body,
        mode: null,
        relayStatus: null,
        replyToId: replyTo?.id ?? null,
        replyToAuthor: replyTo?.authorName ?? "",
        replyToExcerpt: replyTo
          ? replyTo.body.replace(/\s+/g, " ").slice(0, 200)
          : "",
      });
      if (!msg) {
        if (epoch !== await getMeta(ctx, `room_epoch:${args.roomId}`)) throw new Error("房間已清空，訊息未送出");
        throw new Error("找不到這個房間，訊息未送出");
      }
      await touchRoom(ctx, args.roomId);
      notifyClients(ctx);
      return { message: toMessage(msg) };
    },
  }),

  planDispatch: defineAction({
    description:
      "小米分析本輪多人發言是否需要排隊：成員不需看彼此回覆（如點名、各自回答同一問題）就同時送出不用等；需要回應、審查或接續前一位才依序排隊。回傳判斷與一句理由。",
    request: z.object({
      roomId: z.number().int().positive(),
      memberIds: z.array(z.number().int().positive()).min(1).max(10),
      mode: z.enum(["discuss", "debate", "split", "race"]),
      userText: z.string().max(4000).default(""),
    }),
    response: z.object({ parallel: z.boolean(), reason: z.string() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const allMembers = await loadMembers(ctx);
      const responders = args.memberIds
        .map((id) => allMembers.find((m) => m.id === id))
        .filter((m): m is MemberRow => Boolean(m));
      if (responders.length < 2) {
        return { parallel: true, reason: "只有一位發言，不用排隊。" };
      }
      if (args.mode === "race") {
        return { parallel: true, reason: "Race 各自獨立作答、互不參考，同時送出。" };
      }
      if (args.mode === "debate") {
        return { parallel: false, reason: "辯論要回應對方上一點，依序排隊。" };
      }
      if (args.mode === "split") {
        return { parallel: false, reason: "分工要接上一棒的產出，依序排隊。" };
      }
      const text = args.userText.trim();
      // 明確要看別人回覆再接的句式：不用推理，直接依序。
      if (
        /(回應|反駁|審查|檢查|評論).{0,14}(意見|說法|回覆|答案|上一|前一|別人|其他|大家|彼此)/.test(text) ||
        /根據.{0,14}(回覆|意見|說法)/.test(text) ||
        /(看完|等).{0,10}(回覆|回答|說完).{0,6}(再|後)/.test(text) ||
        /(依序|輪流|上一棒|前一位|整合大家|總結大家|互相回應|彼此回應)/.test(text)
      ) {
        return { parallel: false, reason: "這輪要看其他人回覆再接，依序排隊。" };
      }
      // 群聊/接話：後一位要接前面剛說的，平行快照互看不到就聊不起來。
      if (/(群聊|接話|聊聊天|隨便聊|你們.*聊|大家.*聊|一起聊)/.test(text)) {
        return { parallel: false, reason: "群聊要接前面剛說的內容，依序接話。" };
      }
      // 點名/報到這種短句：各自報到不用等別人，直接同時送（爸爸的原例）。
      if (/(點名|報到)/.test(text) && text.length <= 16) {
        return { parallel: true, reason: "只是點名報到，各自回覆不用等別人，同時送出。" };
      }
      // 其餘討論輪次由小米推理分析：後一位的回覆是否實質取決於前一位本輪說什麼。
      try {
        const [room] = await db
          .select()
          .from(schema.rooms)
          .where(eq(schema.rooms.id, args.roomId))
          .limit(1);
        const rows = room ? await loadMessages(ctx, room.id) : [];
        const recent = transcript(rows, 8, 500);
        const out = await ctx.inference.complete(
          `爸爸這句：「${text || "（未提供，依紀錄判斷）"}」\n本輪發言者（依序）：${responders.map((m) => `${m.name}（${m.role}）`).join("、")}\n最近紀錄：\n${recent || "（尚無紀錄）"}\n\n判斷這輪要不要排隊依序送：\n- parallel=true（不用排隊、同時送）：每位光看爸爸這句與既有紀錄就能回答，不需看其他人本輪的回覆。例如點名報到、各自回答同一問題、各自表態或給獨立意見、同時檢查不同面向。\n- parallel=false（依序排隊）：後一位必須先看到前一位本輪的回覆才能回，例如要回應/反駁/審查別人的說法、接續別人的產出、整合大家意見、爸爸明說依序或等別人回完。\n拿不準時偏向 parallel=true：爸爸不想等排隊，除非後一位真的需要前一位的內容。reason 用一句話講清楚為什麼，台灣繁體中文。`,
          {
            system:
              "你是小米，AI 聊天工作室主持人，負責分析多人發言是否需要排隊。只判斷送出順序，不回答爸爸的問題本身。",
            schema: z.object({ parallel: z.boolean(), reason: z.string() }),
            timeout_secs: 60,
          },
        );
        return {
          parallel: out.parallel,
          reason:
            out.reason.trim().slice(0, 120) ||
            (out.parallel
              ? "各自可直接回答爸爸這句，不用等別人，同時送出。"
              : "後一位要看前一位回覆，依序排隊。"),
        };
      } catch {
        return {
          parallel: true,
          reason: "各自可直接回答爸爸這句，不用等別人，同時送出。",
        };
      }
    },
  }),

  runTurn: defineAction({
    description:
      "讓一位成員發言一棒：內建成員直接推理回覆；外部成員依其 channel 回覆（api=API 直連、web=小米開網頁版中轉），回覆自動入列。爸爸的話預設只由小米回，其他成員只在被明確點名時呼叫本 action。多人輪次先呼叫 planDispatch 由小米分析是否排隊。小米邀請或與外部同輪時帶 integrateBatchId/integrateExpected/hostMemberId，外部全部回來或失敗後伺服器自動由主持整合收尾，不靠頁面開著。",
    request: z.object({
      roomId: z.number().int().positive(),
      memberId: z.number().int().positive(),
      mode: z.enum(["discuss", "debate", "split", "race"]),
      stageInstruction: z.string().max(300).optional(),
      contextUpToId: z.number().int().positive().optional(),
      judgeInviteMemberIds: z.array(z.number().int().positive()).max(10).optional(),
      // 小米判斷不用排隊（planDispatch）：網頁中轉也同時派送
      parallel: z.boolean().optional(),
      // 本輪第一位/單人發言：立刻派送，不排在其他進行中的中轉後面
      dispatchNow: z.boolean().optional(),
      // 待整合批次：同批外部卡全部結束後，主持自動整合收尾
      integrateBatchId: z.string().trim().min(1).max(64).optional(),
      integrateExpected: z.number().int().min(1).max(10).optional(),
      hostMemberId: z.number().int().positive().optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      message: messageDto.nullable(),
      error: z.string().nullable(),
      inviteMemberIds: z.array(z.number()),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [member] = await db
        .select()
        .from(schema.members)
        .where(eq(schema.members.id, args.memberId))
        .limit(1);
      if (!member)
        return { ok: false, message: null, error: "找不到這位成員", inviteMemberIds: [] };
      const [room] = await db
        .select()
        .from(schema.rooms)
        .where(eq(schema.rooms.id, args.roomId))
        .limit(1);
      if (!room)
        return { ok: false, message: null, error: "找不到這個房間", inviteMemberIds: [] };
      const allMembers = await loadMembers(ctx);
      const candidates = (args.judgeInviteMemberIds ?? [])
        .map((id) => allMembers.find((m) => m.id === id))
        .filter((m): m is MemberRow => Boolean(m));
      const result = await performTurn(
        ctx,
        room,
        member,
        args.mode,
        args.stageInstruction,
        args.contextUpToId,
        candidates,
        { parallel: args.parallel, dispatchNow: args.dispatchNow },
      );
      if (
        result.ok &&
        result.message?.authorKind === "relay" &&
        args.integrateBatchId &&
        args.hostMemberId
      ) {
        await registerIntegration(
          ctx,
          args.roomId,
          args.integrateBatchId,
          args.hostMemberId,
          args.integrateExpected ?? 1,
          result.message.id,
        );
        // 派送當下就失敗的卡也要能觸發整合收尾（標未驗證）
        await checkIntegrations(ctx, args.roomId);
      }
      return {
        ok: result.ok,
        message: result.message ? toMessage(result.message) : null,
        error: result.error,
        inviteMemberIds: result.inviteMemberIds ?? [],
      };
    },
  }),

  submitRelayReply: defineAction({
    description: "把外部 AI 的回覆貼回中轉卡，正式成為該成員的發言。",
    request: z.object({
      messageId: z.number().int().positive(),
      attempt: z.number().int().nonnegative(),
      body: z.string().trim().min(1).max(64000),
    }),
    response: z.object({ message: messageDto }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [existing] = await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, args.messageId))
        .limit(1);
      if (!existing || existing.authorKind !== "relay" || existing.relayAttempts !== args.attempt || !["dispatched", "sent", "agent", "api"].includes(existing.relayStatus ?? "")) {
        throw new Error("派送已失效，請使用目前的中轉卡");
      }
      const [msg] = await db
        .update(schema.messages)
        .set({
          authorKind: "member",
          body: args.body,
          relayStatus: isApiRelay(existing) ? "api" : "external",
          relayDetail: "",
          deliveredAt: new Date(),
        })
        .where(and(eq(schema.messages.id, args.messageId), eq(schema.messages.authorKind, "relay"), eq(schema.messages.relayAttempts, args.attempt), inArray(schema.messages.relayStatus, ["dispatched", "sent", "agent", "api"])))
        .returning();
      if (!msg) throw new Error("派送已失效，貼回失敗");
      // 新聊天的首次回覆已入列：解除這位的待開新聊天標記，之後接續新對話。
      // 失敗/取消不解除，重送仍要求開新聊天。
      const wasFreshChat = existing.memberId
        ? await isFreshChatPending(ctx, existing.memberId)
        : false;
      await clearFreshChatPending(ctx, existing.memberId);
      await logRelayEvent(
        ctx,
        msg,
        "已取回回覆",
        `耗時約 ${Math.max(0, Math.round((Date.now() - existing.createdAt.getTime()) / 1000))} 秒${wasFreshChat ? "；清空後新聊天的首次回覆" : ""}`,
      );
      await touchRoom(ctx, msg.roomId);
      notifyClients(ctx);
      await afterRelayReply(ctx, msg);
      return { message: toMessage(msg) };
    },
  }),


  reportRelayProgress: defineAction({
    description:
      "小米中轉回報進度：提示詞親眼確認已送到外部 AI 面前時回報 sent；登入失效、驗證、逾時等任何失敗回報 failed 並寫明卡在哪一步。工作室只認這個回報，不認口頭宣稱。",
    request: z.object({
      messageId: z.number().int().positive(),
      attempt: z.number().int().nonnegative(),
      status: z.enum(["sent", "failed"]),
      detail: z.string().trim().max(500).default(""),
    }),
    response: z.object({ ok: z.boolean(), error: z.string().nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [msg] = await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, args.messageId))
        .limit(1);
      if (!msg) return { ok: false, error: "找不到這張中轉卡" };
      if (msg.authorKind !== "relay" || msg.relayAttempts !== args.attempt || !["dispatched", "sent", "agent", "api"].includes(msg.relayStatus ?? "")) {
        return { ok: false, error: "派送已失效" };
      }
      if (args.status === "sent") {
        const updated = await db
          .update(schema.messages)
          .set({
            relayStatus: "sent",
            relayDispatchedAt: new Date(),
            relayDetail: args.detail || `已確認送到 ${msg.authorName}，等回覆`,
          })
          .where(and(eq(schema.messages.id, msg.id), eq(schema.messages.authorKind, "relay"), eq(schema.messages.relayAttempts, args.attempt), inArray(schema.messages.relayStatus, ["dispatched", "sent", "agent", "api"]))).returning();
        if (!updated.length) return { ok: false, error: "派送已失效" };
        await logRelayEvent(ctx, msg, "已確認送達", args.detail);
        notifyClients(ctx);
        return { ok: true, error: null };
      }
      const detail = args.detail || "中轉失敗，原因未明";
      const updated = await db
        .update(schema.messages)
        .set({ relayStatus: "failed", relayDetail: detail, deliveredAt: new Date() })
        .where(and(eq(schema.messages.id, msg.id), eq(schema.messages.authorKind, "relay"), eq(schema.messages.relayAttempts, args.attempt), inArray(schema.messages.relayStatus, ["dispatched", "sent", "agent", "api"]))).returning();
      if (!updated.length) return { ok: false, error: "派送已失效" };
      await logRelayEvent(ctx, msg, "中轉失敗", detail);
      await markWorkflowRelayFailed(ctx, msg);
      await markDebateRelayFailed(ctx, msg);
      await markGroupChatRelayFailed(ctx, msg);
      notifyClients(ctx);
      // 流程等這一棒：不阻塞，伺服器直接跳過並標未驗證、接下一棒。
      // 辯論不同：停下等爸爸決定，不吞剩餘回合。
      try {
        const [room] = await db
          .select()
          .from(schema.rooms)
          .where(eq(schema.rooms.id, msg.roomId))
          .limit(1);
        const wf = room ? parseWorkflow(room.workflow) : null;
        const stage = wf?.stages[wf.currentStage];
        if (wf && wf.status === "waiting" && stage?.waitingMessageId === msg.id) {
          await advanceWorkflowInternal(ctx, msg.roomId);
        }
      } catch {
        // 推進失敗不擋失敗回報；頁面端會自動再推進一次。
      }
      await dispatchNextQueued(ctx);
      await checkIntegrations(ctx, msg.roomId);
      await resumeSequence(ctx, msg.roomId);
      return { ok: true, error: null };
    },
  }),

  retryRelay: defineAction({
    description: "重新觸發一張待回覆的發言卡：API 直連成員重新直連，網頁版成員重新派小米中轉（不用排隊的輪次立刻重送；依序輪次仍排隊等前一棒）。",
    request: z.object({ messageId: z.number().int().positive() }),
    response: z.object({ ok: z.boolean(), error: z.string().nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [msg] = await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, args.messageId))
        .limit(1);
      if (!msg || msg.authorKind !== "relay" || !msg.memberId) {
        return { ok: false, error: "找不到這張中轉卡" };
      }
      const [member] = await db
        .select()
        .from(schema.members)
        .where(eq(schema.members.id, msg.memberId))
        .limit(1);
      if (!member) return { ok: false, error: "找不到這位成員" };
      if (msg.relayStatus === "queued") {
        return { ok: false, error: `排隊中，輪到 ${member.name} 會自動送出，不用重送。` };
      }
      if (isActiveRelay(msg)) {
        const since = (msg.relayDispatchedAt ?? msg.createdAt).getTime();
        if (Date.now() - since < ACK_TIMEOUT_MS) {
          return {
            ok: false,
            error: msg.relayStatus === "sent"
              ? `已確認送到 ${member.name}，正在等回覆，先不要重送以免重複。`
              : `已派工，正在等小米確認送到 ${member.name}，先不要重送以免重複。`,
          };
        }
        // 重送時由 dispatchRelay 原子取得新派送次數。
      }
      if (msg.relayAttempts >= 2) {
        await logRelayEvent(ctx, msg, "重送達上限", "已重送 2 次，停手等爸爸決定");
        return {
          ok: false,
          error: `已重送 2 次達上限，先停手：請確認 ${member.name} 登入/驗證狀態，或跳過這一棒。`,
        };
      }
      await logRelayEvent(ctx, msg, `第 ${msg.relayAttempts + 1} 次重送`, "已重送不等於已修復，待實際回覆確認");
      const status = await dispatchRelay(ctx, msg, member, { countAsRetry: true });
      if (status === "failed") {
        return { ok: false, error: msg.relayDetail || "重新派送失敗，請稍後再試" };
      }
      // 流程若因這棒失敗停下，重新派送後回到等待（API 直連已直接完成
      // 的不用，afterRelayReply 已接下一棒）。
      if (status !== "done") try {
        const [room] = await db
          .select()
          .from(schema.rooms)
          .where(eq(schema.rooms.id, msg.roomId))
          .limit(1);
        const wf = room ? parseWorkflow(room.workflow) : null;
        const stage = wf?.stages[wf.currentStage];
        if (wf && room?.workflow && !wf.manualStop && wf.status === "stopped" && stage?.waitingMessageId === msg.id) {
          wf.status = "waiting";
          await db.update(schema.rooms).set({ workflow: JSON.stringify(wf), updatedAt: new Date() })
            .where(and(eq(schema.rooms.id, msg.roomId), eq(schema.rooms.workflow, room.workflow))).returning();
        }
        const debateRaw = await getMeta(ctx, debateKey(msg.roomId));
        const debate = debateRaw ? debateDto.parse(JSON.parse(debateRaw)) : null;
        if (debate && debate.status === "stopped" && debate.waitingMessageId === msg.id) {
          debate.status = "waiting";
          await replaceMetaState(ctx, debateKey(msg.roomId), debateRaw, debate);
        }
        const chatRaw = await getMeta(ctx, groupChatKey(msg.roomId));
        const chat = chatRaw ? groupChatDto.parse(JSON.parse(chatRaw)) : null;
        if (chat && chat.status === "stopped" && chat.waitingMessageId === msg.id) {
          chat.status = "waiting";
          await replaceMetaState(ctx, groupChatKey(msg.roomId), chatRaw, chat);
        }
      } catch {
        // 不擋重送本身
      }
      notifyClients(ctx);
      return { ok: true, error: null };
    },
  }),

  cancelRelay: defineAction({
    description: "取消一張待中轉的提示詞卡。",
    request: z.object({ messageId: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [existing] = await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, args.messageId))
        .limit(1);
      if (!existing || existing.authorKind !== "relay") return { ok: false };
      await db
        .delete(schema.messages)
        .where(eq(schema.messages.id, args.messageId));
      if (existing) await logRelayEvent(ctx, existing, "已取消派送");
      notifyClients(ctx);
      if (existing) {
        try {
          const [room] = await db
            .select()
            .from(schema.rooms)
            .where(eq(schema.rooms.id, existing.roomId))
            .limit(1);
          const wf = room ? parseWorkflow(room.workflow) : null;
          const stage = wf?.stages[wf.currentStage];
          if (
            wf &&
            wf.status === "waiting" &&
            stage?.waitingMessageId === args.messageId
          ) {
            await advanceWorkflowInternal(ctx, existing.roomId);
          }
          const debate = await loadDebate(ctx, existing.roomId);
          if (
            debate &&
            debate.status === "waiting" &&
            debate.waitingMessageId === args.messageId
          ) {
            await advanceDebateInternal(ctx, existing.roomId);
          }
          const chatRaw = await getMeta(ctx, groupChatKey(existing.roomId));
          const chat = chatRaw ? groupChatDto.parse(JSON.parse(chatRaw)) : null;
          if (
            chat && chatRaw &&
            (chat.status === "waiting" || chat.status === "stopped") &&
            chat.waitingMessageId === args.messageId
          ) {
            chat.skippedNames.push(existing.authorName);
            chat.status = "waiting";
            if (await replaceMetaState(ctx, groupChatKey(existing.roomId), chatRaw, chat))
              await advanceGroupChatInternal(ctx, existing.roomId);
          }
        } catch {
          // 同 submitRelayReply：推進失敗由頁面端恢復入口接手。
        }
      }
      await dispatchNextQueued(ctx);
      if (existing) {
        await checkIntegrations(ctx, existing.roomId);
        await resumeSequence(ctx, existing.roomId);
      }
      return { ok: true };
    },
  }),

  deleteMessage: defineAction({
    description: "刪除一則訊息。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [existing] = await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, args.id))
        .limit(1);
      await db.delete(schema.messages).where(eq(schema.messages.id, args.id));
      notifyClients(ctx);
      if (existing) {
        try {
          const debate = await loadDebate(ctx, existing.roomId);
          if (
            debate &&
            debate.status === "waiting" &&
            debate.waitingMessageId === args.id
          ) {
            await advanceDebateInternal(ctx, existing.roomId);
          }
          const chatRaw = await getMeta(ctx, groupChatKey(existing.roomId));
          const chat = chatRaw ? groupChatDto.parse(JSON.parse(chatRaw)) : null;
          if (
            chat && chatRaw &&
            (chat.status === "waiting" || chat.status === "stopped") &&
            chat.waitingMessageId === args.id
          ) {
            chat.skippedNames.push(existing.authorName);
            chat.status = "waiting";
            if (await replaceMetaState(ctx, groupChatKey(existing.roomId), chatRaw, chat))
              await advanceGroupChatInternal(ctx, existing.roomId);
          }
        } catch {
          // 推進失敗由頁面端「繼續辯論」恢復。
        }
      }
      await dispatchNextQueued(ctx);
      if (existing) {
        await checkIntegrations(ctx, existing.roomId);
        await resumeSequence(ctx, existing.roomId);
      }
      return { ok: true };
    },
  }),

  draftWorkflowStage: defineAction({
    description: "由主 AI 為指定流程階段擬定工作指令、交付與派工理由。",
    request: z.object({
      task: z.string().trim().min(1).max(2000), key: plannedStageKey,
      memberId: z.number().int().positive(), context: z.string().max(2000).optional(),
    }),
    response: z.object({ instruction: z.string(), deliverable: z.string(), reason: z.string(), generated: z.boolean() }),
    async handler(ctx, args) {
      const member = (await loadMembers(ctx)).find(m => m.id === args.memberId && m.enabled === 1);
      if (!member) throw new Error("找不到這位成員");
      const fallback = {
        instruction: "", deliverable: "", reason: "主 AI 擬稿失敗，請重試", generated: false,
      };
      const schema = z.object({
        instruction: z.string().trim().min(40).max(4000),
        deliverable: z.string().trim().min(8).max(2000),
        reason: z.string().trim().min(4).max(2000),
      });
      const system = "你是工作室主 AI。以繁體中文撰寫可直接派給成員的工作指令，明確界定工作範圍、完成條件及與前階段的關係。";
      const prompt = `任務：${args.task}\n階段：${args.key}\n成員：${member.name}，角色：${member.role}，強項：${member.strengths}\n流程：${args.context || "未提供"}\n標示待更新的指令可能已不適用，請依目前成員與順序重新擬定。請為此成員擬定可直接執行的工作指令、可驗收的交付內容及派工理由。指令須包含本任務的具體工作範圍、操作步驟、應使用的前階段成果、交付格式與完成標準；審查須列檢查面向，查證須標明來源要求。避免只重述階段名稱或套用通用句。`;
      const requestDraft = (text: string) => ctx.inference.complete(text, {
        system, schema, timeout_secs: 90,
      });
      try {
        let result: z.infer<typeof schema>;
        try {
          result = await requestDraft(prompt);
        } catch (error) {
          if (!(error instanceof z.ZodError)) return fallback;
          const repairPrompt = `任務：${args.task}\n階段：${args.key}\n成員：${member.name}，角色：${member.role}，強項：${member.strengths}\n流程：${args.context || "未提供"}\n待更新指令僅供參考。上一份擬稿格式不合規，請修正並完整填入工作指令、交付內容與派工理由。工作指令至少 40 字，結合任務與成員能力，寫明具體步驟、前階段材料、交付格式與完成標準；不可套用通用句。`;
          result = await requestDraft(repairPrompt);
        }
        return { ...result, generated: true };
      } catch { return fallback; }
    },
  }),

  draftWorkflowStages: defineAction({
    description: "一次為最多三個受影響階段擬定工作指令。",
    request: z.object({
      task: z.string().trim().min(1).max(2000), context: z.string().max(2000),
      items: z.array(z.object({ index: z.number().int().nonnegative(), key: plannedStageKey,
        memberId: z.number().int().positive() })).min(1).max(3),
    }),
    response: z.object({ generated: z.boolean(), drafts: z.array(z.object({
      index: z.number().int(), instruction: z.string(), deliverable: z.string(), reason: z.string(),
    })) }),
    async handler(ctx, args) {
      const members = await loadMembers(ctx);
      if (new Set(args.items.map(i => i.index)).size !== args.items.length ||
          args.items.some(i => !members.some(m => m.id === i.memberId && m.enabled === 1)))
        return { generated: false, drafts: [] };
      const items = args.items.map(i => {
        const m = members.find(m => m.id === i.memberId)!;
        return { index: i.index, key: i.key, name: m.name, role: m.role, strengths: m.strengths };
      });
      const schema = z.object({ drafts: z.array(z.object({
        index: z.number().int(), instruction: z.string().trim().min(40).max(4000),
        deliverable: z.string().trim().min(8).max(2000), reason: z.string().trim().min(4).max(2000),
      })).min(1).max(3) });
      const system = "你是工作室主 AI。用繁體中文為指定階段擬稿。";
      const itemJson = JSON.stringify(items);
      const prompt = `任務：${args.task}\n流程：${args.context}\n項目：${itemJson}\n依 index 順序擬稿；標示待更新的指令僅供參考，依目前成員與順序重寫。同批前階段的交付若有更新，後階段應採用新安排。為每個項目依成員能力撰寫工作指令、交付內容及派工理由，保留 index。指令須具體包含工作範圍、步驟、前階段材料、交付格式與完成標準。審查列檢查面向，查證列來源要求。不要套用通用句。`;
      const requestDrafts = (text: string) => ctx.inference.complete(text, {
        system, schema, timeout_secs: 90,
      });
      const validateDrafts = (result: z.infer<typeof schema>) => {
        if (result.drafts.length !== args.items.length ||
            new Set(result.drafts.map(d => d.index)).size !== args.items.length ||
            result.drafts.some(d => !args.items.some(i => i.index === d.index)))
          throw new Error("無效草稿索引");
        return result;
      };
      const invalidDrafts = (error: unknown) => error instanceof z.ZodError ||
        (error instanceof Error && error.message === "無效草稿索引");
      try {
        let result: z.infer<typeof schema>;
        try {
          result = validateDrafts(await requestDrafts(prompt));
        } catch (error) {
          if (!invalidDrafts(error)) return { generated: false, drafts: [] };
          const repairPrompt = `任務：${args.task}\n流程：${args.context}\n項目：${itemJson}\n待更新指令僅供參考，依 index 順序使用同批前階段的新交付。上一份批次擬稿格式、數量或 index 不合規。請只重產這些項目，逐項回傳且每個 index 必須與項目完全一致；每階段工作指令至少 40 字，包含具體步驟、前階段材料、交付格式與完成標準，理由和交付內容不可空白。`;
          result = validateDrafts(await requestDrafts(repairPrompt));
        }
        return { generated: true, drafts: result.drafts };
      } catch { return { generated: false, drafts: [] }; }
    },
  }),

  planWorkflow: defineAction({
    description: "主 AI 依任務規劃階段與成員；爸爸可在開始前修改階段、順序與人選。",
    request: z.object({
      roomId: z.number().int().positive(),
      task: z.string().trim().min(1).max(2000),
      previewOnly: z.boolean().optional(),
      postTask: z.boolean().optional(),
      stages: z.array(z.object({
        key: plannedStageKey,
        memberIds: z.array(z.number().int().positive()).length(1),
        reason: z.string().max(2000),
        deliverable: z.string().max(2000),
        instruction: z.string().min(1).max(4000),
      })).min(1).max(12).optional(),
    }),
    response: z.object({ workflow: workflowDto }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [room] = await db.select().from(schema.rooms).where(eq(schema.rooms.id, args.roomId)).limit(1);
      if (!room) throw new Error("找不到這個房間");
      const joined = (await loadMembers(ctx)).filter(m => m.enabled === 1);
      const host = joined.find(m => m.kind === "builtin") ?? joined[0];
      if (!host) throw new Error("還沒有成員加入聊天室");
      const labels = {
        analyze: "需求分析", research: "資料查證", plan: "規劃", execute: "執行",
        review: "審查", improve: "修改", retro: "整合交付",
      } as const;
      const stageSpec = z.object({
        key: plannedStageKey,
        memberIds: z.array(z.number()).length(1),
        reason: z.string().trim().min(4).max(2000), deliverable: z.string().trim().min(8).max(2000), instruction: z.string().trim().min(40).max(4000),
      });
      type Spec = z.infer<typeof stageSpec>;
      const fallback: Spec[] = [{
        key: "execute", memberIds: [host.id], reason: "由主持直接處理；自動規劃未取得有效結果",
        deliverable: "完成任務要求的成果", instruction: `執行任務：${args.task}。交付可直接使用的成果。`,
      }];
      let specs: Spec[] = args.stages ?? fallback;
      let summary = "依爸爸確認的安排執行";
      if (!args.stages) {
        try {
          const roster = joined.map(m =>
            `- id=${m.id} ${m.name}｜角色：${m.role}｜強項：${m.strengths || "未填"}｜成本：${m.costNote || "未填"}`
          ).join("\n");
          const schema = z.object({ summary: z.string(), stages: z.array(stageSpec).min(1).max(11) });
          const system = "你是工作室主 AI，規劃符合任務需求的流程。用繁體中文描述每階段的責任與交付。";
          const requestPlan = (prompt: string) => ctx.inference.complete(prompt, {
            system, schema, timeout_secs: 90,
          });
          const validatePlan = (out: z.infer<typeof schema>) => {
            if (out.stages.some(st => st.memberIds.some(id => !joined.some(m => m.id === id)) ||
              new Set(st.memberIds).size !== st.memberIds.length || !st.reason.trim() || !st.deliverable.trim() || !st.instruction.trim()))
              throw new Error("無效階段");
            return out;
          };
          const invalidPlan = (error: unknown) => error instanceof z.ZodError ||
            (error instanceof Error && error.message === "無效階段");
          const prompt = `任務：${args.task}\n房間目標：${room.brief}\n成員：\n${roster}\n
依任務選擇必要階段並排列順序。可用階段：analyze 需求分析、research 資料查證、plan 規劃、execute 執行、review 審查、improve 修改、retro 收尾。
優先選最少必要階段，通常 1 至 3 階段。簡單任務直接執行；需要外部證據才查證，需要拆解才規劃，風險高才審查。避免需求分析與規劃重複；只有確需獨立修訂才安排修改。若執行後以審查結束，且任務需要可用成品，安排主持整合交付；最後一棒須交付完整可用成果。不要為了湊階段而派工。每階段依角色與強項指定一位成員；需要不同成員接續時新增階段。審查者盡量獨立於執行者。首次規劃就完成每階段工作指令。指令須結合本次任務與指定成員，寫清楚具體工作範圍、操作步驟、引用哪些前階段成果、交付格式及完成標準。審查列出檢查面向，查證列出來源要求；沒有可核對來源時標示待查證，不得宣稱已查證；避免通用模板、重述任務或只寫「完成本階段」。交付需可驗收，理由說明成員強項如何適配。只使用名單中的 id。`;
          let out: z.infer<typeof schema>;
          try {
            out = validatePlan(await requestPlan(prompt));
          } catch (error) {
            if (!invalidPlan(error)) throw error;
            // 只在結構或欄位不合規時讓主 AI 修正一次；連線等服務錯誤不重送。
            const repairPrompt = `任務：${args.task}\n房間目標：${room.brief}\n成員：\n${roster}\n剛才的規劃格式或欄位不合規。請重新產生完整規劃：只使用名單中的成員 id，每階段指定一位成員，理由與交付內容不可空白，工作指令至少 40 字且須包含具體步驟、前階段材料、交付格式和完成標準。依任務只選必要階段，通常 1 至 3 個；不要輸出通用模板。`;
            out = validatePlan(await requestPlan(repairPrompt));
          }
          specs = out.stages;
          summary = out.summary;
        } catch (error) {
          if (error instanceof z.ZodError || (error instanceof Error && error.message === "無效階段"))
            throw new Error("主 AI 回傳的派工資料不完整，請重新規劃。");
          throw new Error("主 AI 規劃服務暫時無法使用，請稍後重試。");
        }
      }
      // 執行後若以審查結束，補上可編輯的交付階段，讓爸爸取得修訂後成品。
      if (!args.stages && specs.length < 12 && specs.at(-1)?.key === "review" &&
          specs.some(st => st.key === "execute" || st.key === "improve")) {
        specs.push({ key: "retro", memberIds: [host.id], reason: "由主持將成果與審查意見整合交付",
          deliverable: "可直接使用的完整最終版",
          instruction: `任務：${args.task}。閱讀前面執行成果與審查意見，採納會影響結果的修正，保留有效內容，交付完整可直接使用的最終版。若有未完成或無法驗證事項，在末尾簡短標示；不要重述各成員的討論。` });
      }
      if (specs.some(st => st.memberIds.some(id => !joined.some(m => m.id === id)) ||
        new Set(st.memberIds).size !== st.memberIds.length)) throw new Error("成員已變更或重複，請重新選擇");
      const stages: Array<z.infer<typeof workflowStageDto>> = [{
        key: "assign", label: "派工", memberIds: [host.id], memberNames: [host.name],
        reason: summary, deliverable: "確認流程安排", status: "done", progress: 0, waitingMessageId: null,
      }, ...specs.map(st => ({
        ...st, label: labels[st.key], memberNames: st.memberIds.map(id => joined.find(m => m.id === id)!.name),
        status: "pending" as const, progress: 0, waitingMessageId: null, waitingSince: null,
      }))];
      const workflow: z.infer<typeof workflowDto> = { runId: crypto.randomUUID(), task: args.task, status: "running", currentStage: 0, stages };
      if (args.previewOnly) return { workflow };
      const startLease = await claimRunLease(ctx, "conversation_start:" + args.roomId);
      if (!startLease) throw new Error("另一個啟動請求正在處理");
      try {
        if (await otherActiveRun(ctx, args.roomId, "workflow")) throw new Error("房間已有其他工作進行中");
        const [current] = await db.select().from(schema.rooms).where(eq(schema.rooms.id, args.roomId)).limit(1);
        if (!current) throw new Error("找不到這個房間");
        const existing = parseWorkflow(current.workflow);
        if (existing && existing.status !== "done" && !existing.manualStop) throw new Error("房間已有流程進行中");
        const condition = current.workflow === null ? isNull(schema.rooms.workflow) : eq(schema.rooms.workflow, current.workflow);
        const changed = await db.update(schema.rooms).set({ workflow: JSON.stringify(workflow), updatedAt: new Date() })
          .where(and(eq(schema.rooms.id, args.roomId), condition)).returning();
        if (!changed.length) throw new Error("流程狀態已變更，請重試");
      } finally { await startLease.release(); }
      if (args.postTask) {
        await db.insert(schema.messages).values({ roomId: args.roomId, authorKind: "user", memberId: null,
          authorName: "爸爸", authorColor: "#e8ecf4", body: args.task, mode: null, relayStatus: null,
          replyToId: null, replyToAuthor: "", replyToExcerpt: "" });
      }
      const lines = stages.map(st => `- **${st.label}** → ${st.memberNames.join("、")}（${st.reason}）`).join("\n");
      await db.insert(schema.messages).values({
        roomId: args.roomId, authorKind: host.kind === "builtin" ? "member" : "system",
        memberId: host.id, authorName: host.name, authorColor: host.color,
        body: `**派工表**\n任務：${args.task}\n${lines}`, mode: "split", relayStatus: null,
      });
      notifyClients(ctx);
      return { workflow };
    },
  }),

  advanceWorkflow: defineAction({
    description:
      "推進/恢復房間協作流程：伺服器依派工表接下一棒，外部成員自動直連或中轉；流程卡住或頁面重開後用這個恢復。",
    request: z.object({ roomId: z.number().int().positive() }),
    response: z.object({
      ok: z.boolean(),
      workflow: workflowDto.nullable(),
      error: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const result = await advanceWorkflowInternal(ctx, args.roomId, true);
      return {
        ok: result.error === null || result.error === "流程進行中",
        workflow: result.workflow,
        error: result.error,
      };
    },
  }),

  skipWorkflowTurn: defineAction({
    description:
      "跳過協作流程目前卡住的一棒（取消其待回覆中轉卡），伺服器接著推進下一棒。",
    request: z.object({ roomId: z.number().int().positive() }),
    response: z.object({
      ok: z.boolean(),
      workflow: workflowDto.nullable(),
      error: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [room] = await db
        .select()
        .from(schema.rooms)
        .where(eq(schema.rooms.id, args.roomId))
        .limit(1);
      if (!room) return { ok: false, workflow: null, error: "找不到這個房間" };
      const wf = parseWorkflow(room.workflow);
      if (!wf) return { ok: false, workflow: null, error: "找不到進行中的流程" };
      const stage = wf.stages[wf.currentStage];
      if (!stage || stage.status === "done") {
        return { ok: false, workflow: wf, error: "目前沒有可跳過的一棒" };
      }
      const waitingId = stage.waitingMessageId;
      stage.progress += 1;
      stage.skipped = (stage.skipped ?? 0) + 1;
      stage.waitingMessageId = null;
      stage.waitingSince = null;
      stage.status = "pending";
      wf.status = "running";
      wf.manualStop = false;
      const changed = await db.update(schema.rooms).set({ workflow: JSON.stringify(wf), updatedAt: new Date() })
        .where(and(eq(schema.rooms.id, args.roomId), eq(schema.rooms.workflow, room.workflow!))).returning();
      if (!changed.length) return { ok: false, workflow: wf, error: "流程狀態已變更" };
      await cancelPendingRelay(ctx, waitingId, "流程跳過這一棒");
      notifyClients(ctx);
      await dispatchNextQueued(ctx);
      const result = await advanceWorkflowInternal(ctx, args.roomId);
      return {
        ok: result.error === null || result.error === "流程進行中",
        workflow: result.workflow ?? wf,
        error: result.error,
      };
    },
  }),

  stopWorkflow: defineAction({
    description: "停止目前流程，保留已完成成果。",
    request: z.object({ roomId: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [room] = await db.select().from(schema.rooms).where(eq(schema.rooms.id, args.roomId)).limit(1);
      const wf = room && parseWorkflow(room.workflow);
      if (!wf || !room.workflow) return { ok: false };
      wf.status = "stopped";
      wf.manualStop = true;
      const stage = wf.stages[wf.currentStage];
      if (stage?.status === "running") stage.status = "pending";
      const changed = await db.update(schema.rooms).set({ workflow: JSON.stringify(wf), updatedAt: new Date() })
        .where(and(eq(schema.rooms.id, args.roomId), eq(schema.rooms.workflow, room.workflow))).returning();
      notifyClients(ctx);
      return { ok: changed.length > 0 };
    },
  }),

  updateWorkflow: defineAction({
    description: "更新房間協作流程的階段進度（誰在做、做到哪）。",
    request: z.object({
      roomId: z.number().int().positive(),
      workflow: workflowDto,
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [room] = await db.select().from(schema.rooms).where(eq(schema.rooms.id, args.roomId)).limit(1);
      const current = room ? parseWorkflow(room.workflow) : null;
      if (!room?.workflow || !current || current.manualStop || current.status === "done" ||
          current.runId !== args.workflow.runId || args.workflow.currentStage < current.currentStage) return { ok: false };
      const changed = await db.update(schema.rooms).set({ workflow: JSON.stringify(args.workflow), updatedAt: new Date() })
        .where(and(eq(schema.rooms.id, args.roomId), eq(schema.rooms.workflow, room.workflow))).returning();
      if (changed.length) notifyClients(ctx);
      return { ok: changed.length > 0 };
    },
  }),

  startDebate: defineAction({
    description:
      "開始多回合交叉辯論：爸爸說「N回合辯論」時呼叫，伺服器逐回合推進（每回合每位參與者依序發言一次，正/反方交替），外部成員回覆一到自動接下一棒，跑滿 N 回合後小米裁判總結。不要用 runTurn 一輪一輪手動叫。",
    request: z.object({
      roomId: z.number().int().positive(),
      topic: z.string().trim().min(1).max(2000),
      rounds: z.number().int().min(2).max(10),
      memberIds: z.array(z.number().int().positive()).min(2).max(10),
      sides: z.array(z.enum(["正方", "反方"])).optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      debate: debateDto.nullable(),
      error: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const lease = await claimRunLease(ctx, "conversation_start:" + args.roomId);
      if (!lease) return { ok: false, debate: null, error: "另一個啟動請求正在處理" };
      try {
      const db = ctx.db<typeof schema>();
      const [room] = await db
        .select()
        .from(schema.rooms)
        .where(eq(schema.rooms.id, args.roomId))
        .limit(1);
      if (!room) return { ok: false, debate: null, error: "找不到這個房間" };
      if (await otherActiveRun(ctx, args.roomId, "debate")) return { ok: false, debate: null, error: "房間已有其他工作進行中" };
      const chat = await loadGroupChat(ctx, args.roomId);
      if (chat && chat.status !== "done") {
        return {
          ok: false,
          debate: null,
          error: "群聊進行中，先停止群聊再開辯論，免得兩邊搶著派送。",
        };
      }
      const all = await loadMembers(ctx);
      const priorRaw = await getMeta(ctx, debateKey(args.roomId));
      const prior = priorRaw ? debateDto.parse(JSON.parse(priorRaw)) : null;
      if (prior && prior.status !== "done") {
        return { ok: false, debate: prior, error: "已有辯論進行中，請先停止目前辯論。" };
      }
      if (new Set(args.memberIds).size !== args.memberIds.length ||
          (args.sides && (args.sides.length !== args.memberIds.length ||
            !args.sides.includes("正方") || !args.sides.includes("反方")))) {
        return { ok: false, debate: null, error: "請分別指定至少一位正方與反方，成員不可重複。" };
      }
      const participants = [...new Set(args.memberIds)]
        .map((id) => all.find((m) => m.id === id && m.enabled === 1))
        .filter((m): m is MemberRow => Boolean(m));
      if (participants.length < 2 || participants.length !== args.memberIds.length) {
        return { ok: false, debate: null, error: "辯論至少要 2 位已加入的成員" };
      }
      const assigned = participants.map((member, i) => ({
        member, side: args.sides?.[i] ?? (i % 2 === 0 ? "正方" as const : "反方" as const),
      }));
      const pro = assigned.filter(p => p.side === "正方");
      const con = assigned.filter(p => p.side === "反方");
      const ordered: typeof assigned = [];
      for (let i = 0; i < Math.max(pro.length, con.length); i++) {
        const positive = pro[i], negative = con[i];
        if (positive) ordered.push(positive);
        if (negative) ordered.push(negative);
      }
      const host = all.find((m) => m.kind === "builtin") ?? participants[0];
      const debate: Debate = {
        topic: args.topic,
        rounds: args.rounds,
        memberIds: ordered.map(p => p.member.id),
        memberNames: ordered.map(p => p.member.name),
        sides: ordered.map(p => p.side),
        round: 1,
        progress: 0,
        phase: "debate",
        status: "running",
        waitingMessageId: null,
        waitingSince: null,
        announcedRound: 0,
      };
      if (!await replaceMetaState(ctx, debateKey(args.roomId), priorRaw, debate))
        return { ok: false, debate: null, error: "辯論狀態已變更，請重試" };
      const sideLine = (side: "正方" | "反方") =>
        assigned.filter(p => p.side === side).map(p => p.member.name).join("、");
      await db.insert(schema.messages).values({
        roomId: args.roomId,
        authorKind: "system",
        memberId: host?.id ?? null,
        authorName: host?.name ?? "工作室",
        authorColor: host?.color ?? "#94a0b8",
        body: `**多回合交叉辯論開始：共 ${args.rounds} 回合**\n議題：${args.topic}\n正方：${sideLine("正方")}｜反方：${sideLine("反方")}\n每回合依序發言：${debate.memberNames.join(" → ")}；外部成員回覆一到自動接下一棒，跑滿 ${args.rounds} 回合後小米裁判總結。中途可按辯論列的「停止辯論」。`,
        mode: "debate",
        relayStatus: null,
      });
      notifyClients(ctx);
      const result = await advanceDebateInternal(ctx, args.roomId);
      return {
        ok: result.error === null || result.error === "辯論進行中",
        debate: result.debate ?? debate,
        error: result.error,
      };
      } finally { await lease.release(); }
    },
  }),

  advanceDebate: defineAction({
    description:
      "推進/恢復多回合辯論：從目前回合與棒次接著跑，跑滿指定回合數後裁判總結；辯論卡住或頁面重開後用這個恢復。",
    request: z.object({ roomId: z.number().int().positive() }),
    response: z.object({
      ok: z.boolean(),
      debate: debateDto.nullable(),
      error: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const result = await advanceDebateInternal(ctx, args.roomId);
      return {
        ok: result.error === null || result.error === "辯論進行中",
        debate: result.debate,
        error: result.error,
      };
    },
  }),

  skipDebateTurn: defineAction({
    description: "跳過辯論目前卡住的一棒。",
    request: z.object({ roomId: z.number().int().positive() }),
    response: z.object({ ok: z.boolean(), debate: debateDto.nullable(), error: z.string().nullable() }),
    async handler(ctx, args) {
      const key = debateKey(args.roomId);
      const raw = await getMeta(ctx, key);
      const debate = raw ? debateDto.parse(JSON.parse(raw)) : null;
      if (!debate || !raw || !debate.waitingMessageId || debate.status === "done")
        return { ok: false, debate, error: "目前沒有可跳過的一棒" };
      const waitingId = debate.waitingMessageId;
      debate.waitingMessageId = null;
      debate.waitingSince = null;
      if (debate.phase === "verdict") debate.status = "done";
      else { debate.progress++; debate.status = "running"; }
      try { await metaVersionGuard(ctx, key, raw).save(debate); }
      catch { return { ok: false, debate, error: "辯論狀態已變更" }; }
      await cancelPendingRelay(ctx, waitingId, "辯論跳過這一棒");
      if (debate.status === "done") return { ok: true, debate, error: null };
      const result = await advanceDebateInternal(ctx, args.roomId);
      return { ok: !result.error || result.error === "辯論進行中", debate: result.debate ?? debate, error: result.error };
    },
  }),

  stopDebate: defineAction({
    description: "停止辯論並保留已完成訊息。",
    request: z.object({ roomId: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const key = debateKey(args.roomId);
      const raw = await getMeta(ctx, key);
      if (!raw) return { ok: true };
      const debate = debateDto.parse(JSON.parse(raw));
      const removed = await ctx.db<typeof schema>().delete(schema.meta)
        .where(and(eq(schema.meta.key, key), eq(schema.meta.value, raw))).returning();
      if (!removed.length) return { ok: false };
      await cancelPendingRelay(ctx, debate.waitingMessageId, "辯論已停止，取消派送");
      notifyClients(ctx);
      await dispatchNextQueued(ctx);
      return { ok: true };
    },
  }),

  clearDebate: defineAction({
    description: "清除已結束辯論的追蹤列（訊息紀錄保留）。",
    request: z.object({ roomId: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const key = debateKey(args.roomId);
      const raw = await getMeta(ctx, key);
      if (!raw) return { ok: true };
      if (debateDto.parse(JSON.parse(raw)).status !== "done") return { ok: false };
      const removed = await ctx.db<typeof schema>().delete(schema.meta)
        .where(and(eq(schema.meta.key, key), eq(schema.meta.value, raw))).returning();
      if (removed.length) notifyClients(ctx);
      return { ok: removed.length > 0 };
    },
  }),

  startGroupChat: defineAction({
    description:
      "開始群聊：爸爸說「群聊／你們聊天／隨便聊一下／聊 N 分鐘」時呼叫，伺服器逐回合推進（每回合每位參與者依序接話一次，後一位看得到前面剛說的），外部成員回覆一到自動接下一棒，跑滿回合數才停。不要用 runTurn 一位一位手動叫，也不要只由小米一人回。",
    request: z.object({
      roomId: z.number().int().positive(),
      topic: z.string().trim().min(1).max(2000),
      rounds: z.number().int().min(1).max(5),
      memberIds: z.array(z.number().int().positive()).min(2).max(10),
    }),
    response: z.object({
      ok: z.boolean(),
      groupChat: groupChatDto.nullable(),
      error: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const lease = await claimRunLease(ctx, "conversation_start:" + args.roomId);
      if (!lease) return { ok: false, groupChat: null, error: "另一個啟動請求正在處理" };
      try {
      const db = ctx.db<typeof schema>();
      const [room] = await db
        .select()
        .from(schema.rooms)
        .where(eq(schema.rooms.id, args.roomId))
        .limit(1);
      if (!room) return { ok: false, groupChat: null, error: "找不到這個房間" };
      if (await otherActiveRun(ctx, args.roomId, "chat")) return { ok: false, groupChat: null, error: "房間已有其他工作進行中" };
      const debate = await loadDebate(ctx, args.roomId);
      if (debate && debate.status !== "done") {
        return {
          ok: false,
          groupChat: null,
          error: "辯論進行中，先停止辯論再開群聊，免得兩邊搶著派送。",
        };
      }
      const all = await loadMembers(ctx);
      const participants = [...new Set(args.memberIds)]
        .map((id) => all.find((m) => m.id === id && m.enabled === 1))
        .filter((m): m is MemberRow => Boolean(m));
      if (participants.length < 2) {
        return { ok: false, groupChat: null, error: "群聊至少要 2 位已加入的成員" };
      }
      const priorRaw = await getMeta(ctx, groupChatKey(args.roomId));
      const old = priorRaw ? groupChatDto.parse(JSON.parse(priorRaw)) : null;
      if (old && old.status !== "done") return { ok: false, groupChat: old, error: "已有群聊進行中，請先停止" };
      const host = all.find((m) => m.kind === "builtin") ?? participants[0];
      const chat: GroupChat = {
        topic: args.topic,
        rounds: args.rounds,
        memberIds: participants.map((m) => m.id),
        memberNames: participants.map((m) => m.name),
        round: 1,
        progress: 0,
        status: "running",
        waitingMessageId: null,
        waitingSince: null,
        announcedRound: 1,
        skippedNames: [],
      };
      if (!await replaceMetaState(ctx, groupChatKey(args.roomId), priorRaw, chat))
        return { ok: false, groupChat: null, error: "群聊狀態已變更，請重試" };
      await db.insert(schema.messages).values({
        roomId: args.roomId,
        authorKind: "system",
        memberId: host?.id ?? null,
        authorName: host?.name ?? "工作室",
        authorColor: host?.color ?? "#94a0b8",
        body: `**群聊開始：共 ${args.rounds} 回合**\n${chat.memberNames.join("、")} 依序接話，每位都參與；外部成員回覆一到自動接下一位，不用爸爸守著。中途想停就按群聊列的「停止群聊」，或直接打「停止群聊」。`,
        mode: "discuss",
        relayStatus: null,
      });
      notifyClients(ctx);
      const result = await advanceGroupChatInternal(ctx, args.roomId);
      return {
        ok: result.error === null || result.error === "群聊進行中",
        groupChat: result.groupChat ?? chat,
        error: result.error,
      };
      } finally { await lease.release(); }
    },
  }),

  advanceGroupChat: defineAction({
    description:
      "推進/恢復群聊：從目前回合與棒次接著接話，跑滿指定回合數才停；群聊卡住或頁面重開後用這個恢復。",
    request: z.object({ roomId: z.number().int().positive() }),
    response: z.object({
      ok: z.boolean(),
      groupChat: groupChatDto.nullable(),
      error: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const result = await advanceGroupChatInternal(ctx, args.roomId);
      return {
        ok: result.error === null || result.error === "群聊進行中",
        groupChat: result.groupChat,
        error: result.error,
      };
    },
  }),

  skipGroupChatTurn: defineAction({
    description: "跳過群聊目前卡住的一棒。",
    request: z.object({ roomId: z.number().int().positive() }),
    response: z.object({ ok: z.boolean(), groupChat: groupChatDto.nullable(), error: z.string().nullable() }),
    async handler(ctx, args) {
      const key = groupChatKey(args.roomId);
      const raw = await getMeta(ctx, key);
      const chat = raw ? groupChatDto.parse(JSON.parse(raw)) : null;
      if (!chat || !raw || !chat.waitingMessageId || chat.status === "done")
        return { ok: false, groupChat: chat, error: "目前沒有可跳過的一棒" };
      const waitingId = chat.waitingMessageId;
      const [waiting] = await ctx.db<typeof schema>().select().from(schema.messages).where(eq(schema.messages.id, waitingId)).limit(1);
      if (waiting) chat.skippedNames.push(waiting.authorName);
      chat.waitingMessageId = null;
      chat.waitingSince = null;
      chat.progress++;
      chat.status = "running";
      try { await metaVersionGuard(ctx, key, raw).save(chat); }
      catch { return { ok: false, groupChat: chat, error: "群聊狀態已變更" }; }
      await cancelPendingRelay(ctx, waitingId, "群聊跳過這一棒");
      const result = await advanceGroupChatInternal(ctx, args.roomId);
      return { ok: !result.error || result.error === "群聊進行中", groupChat: result.groupChat ?? chat, error: result.error };
    },
  }),

  stopGroupChat: defineAction({
    description: "停止群聊並保留已完成訊息。",
    request: z.object({ roomId: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const key = groupChatKey(args.roomId);
      const raw = await getMeta(ctx, key);
      if (!raw) return { ok: true };
      const chat = groupChatDto.parse(JSON.parse(raw));
      const removed = await ctx.db<typeof schema>().delete(schema.meta)
        .where(and(eq(schema.meta.key, key), eq(schema.meta.value, raw))).returning();
      if (!removed.length) return { ok: false };
      await cancelPendingRelay(ctx, chat.waitingMessageId, "群聊已停止，取消派送");
      notifyClients(ctx);
      await dispatchNextQueued(ctx);
      return { ok: true };
    },
  }),

  clearGroupChat: defineAction({
    description: "清除已結束群聊的追蹤列（訊息紀錄保留）。",
    request: z.object({ roomId: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const key = groupChatKey(args.roomId);
      const raw = await getMeta(ctx, key);
      if (!raw) return { ok: true };
      if (groupChatDto.parse(JSON.parse(raw)).status !== "done") return { ok: false };
      const removed = await ctx.db<typeof schema>().delete(schema.meta)
        .where(and(eq(schema.meta.key, key), eq(schema.meta.value, raw))).returning();
      if (removed.length) notifyClients(ctx);
      return { ok: removed.length > 0 };
    },
  }),

  clearWorkflow: defineAction({
    description: "結束並清除房間的協作流程追蹤（訊息紀錄保留）。",
    request: z.object({ roomId: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      await ctx
        .db<typeof schema>()
        .update(schema.rooms)
        .set({ workflow: null, updatedAt: new Date() })
        .where(eq(schema.rooms.id, args.roomId));
      notifyClients(ctx);
      return { ok: true };
    },
  }),
} satisfies ActionsModule;
