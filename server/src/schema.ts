import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const meta = sqliteTable("meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

export const members = sqliteTable("members", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  avatar: text("avatar").notNull(),
  role: text("role").notNull(),
  persona: text("persona").notNull(),
  // builtin = Muse 內建推理扮演角色；external = 外部免費帳號中轉席位
  kind: text("kind", { enum: ["builtin", "external"] }).notNull(),
  // 接入通道是明確欄位，不再從 access_note 文字猜：builtin=內建推理、
  // api=API 直連、web=網頁版小米中轉。access_note 只是顯示說明。
  channel: text("channel", { enum: ["builtin", "api", "web"] }).notNull().default("web"),
  accessNote: text("access_note").notNull(),
  strengths: text("strengths").notNull().default(""),
  costNote: text("cost_note").notNull().default(""),
  color: text("color").notNull(),
  enabled: integer("enabled").notNull().default(1),
  sort: integer("sort").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const rooms = sqliteTable("rooms", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  brief: text("brief").notNull().default(""),
  workflow: text("workflow"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const messages = sqliteTable("messages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  roomId: integer("room_id").notNull(),
  // user = 爸爸；member = AI 成員；system = 系統說明；relay = 待外部回覆的提示詞卡
  authorKind: text("author_kind", {
    enum: ["user", "member", "system", "relay"],
  }).notNull(),
  memberId: integer("member_id"),
  authorName: text("author_name").notNull(),
  authorColor: text("author_color").notNull(),
  body: text("body").notNull(),
  mode: text("mode"),
  relayStatus: text("relay_status"),
  // 重送次數（不含首次派送），上限 2 次，避免無限重試
  relayAttempts: integer("relay_attempts").notNull().default(0),
  // 最近一次派工/確認送達時間：逾時看門狗以此判斷，不用訊息建立時間
  relayDispatchedAt: integer("relay_dispatched_at", { mode: "timestamp_ms" }),
  // 中轉狀態說明：排隊原因、送達確認或失敗原因（據實顯示，不猜）
  relayDetail: text("relay_detail").notNull().default(""),
  // 小米判斷本輪不用排隊（不需看其他人回覆，如點名）：網頁中轉也同時派送
  relayParallel: integer("relay_parallel").notNull().default(0),
  // 本棒指示（辯論正反方/分工棒次/流程階段）：排隊等到送出時重組提示詞用，
  // 確保依序排隊的那位真的看得到前一位剛到的回覆
  relayStageInstruction: text("relay_stage_instruction").notNull().default(""),
  // 派送當下的通道快照（api/web）：成員被移除或改接入方式後，舊卡仍如實顯示
  relayChannel: text("relay_channel").notNull().default(""),
  // 指定回覆單則訊息：引用快照，原訊息被刪也還看得到回的是哪一句
  replyToId: integer("reply_to_id"),
  replyToAuthor: text("reply_to_author").notNull().default(""),
  replyToExcerpt: text("reply_to_excerpt").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  // 實際傳達（回覆到達/失敗定案）時間：聊天排序以此為準，不以派送卡
  // 建立時間。等待中的中轉卡為 null，排在最底部等待區；回覆一到就
  // 寫入到達時間、移到到達順序的位置。null 且非等待中者以 created_at 計。
  deliveredAt: integer("delivered_at", { mode: "timestamp_ms" }),
});

// 中轉事件紀錄：每次派送/重送/取回/逾時判斷都留一行，漏回時可回溯卡在哪一步。
export const relayEvents = sqliteTable("relay_events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  messageId: integer("message_id").notNull(),
  roomId: integer("room_id").notNull(),
  memberName: text("member_name").notNull(),
  memberId: integer("member_id"),
  event: text("event").notNull(),
  detail: text("detail").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
