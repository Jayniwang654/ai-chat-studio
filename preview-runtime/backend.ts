import { mockReply } from "./mock-reply";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { Actions } from "../server/src/actions";
import * as schema from "../server/src/schema";
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const sqlite = new DatabaseSync(process.env.STUDIO_PREVIEW_DB || path.join(here, "preview.sqlite"));
sqlite.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS _preview_migrations (name TEXT PRIMARY KEY)");
const applied = sqlite.prepare("SELECT name FROM _preview_migrations WHERE name = ?");
for (const file of readdirSync(path.join(root, "drizzle")).filter(f => /^\d+.*\.sql$/.test(f)).sort()) {
  if (applied.get(file)) continue;
  sqlite.exec("BEGIN");
  try {
    sqlite.exec(readFileSync(path.join(root, "drizzle", file), "utf8"));
    sqlite.prepare("INSERT INTO _preview_migrations(name) VALUES (?)").run(file);
    sqlite.exec("COMMIT");
  } catch (error) { sqlite.exec("ROLLBACK"); throw error; }
}
const database = drizzle(async (sql, params, method) => {
  const statement = sqlite.prepare(sql);
  if (method === "run") {
    statement.run(...params);
    return { rows: [] };
  }
  statement.setReturnArrays(true);
  if (method === "get") return { rows: statement.get(...params) as any };
  return { rows: statement.all(...params) as any };
}, { schema });
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
function notify() { (globalThis as any).__studioPreviewNotify?.(); }
const ctx = {
  db: () => database,
  invalidateQueries: notify,
  inference: {
    async complete(prompt: string, options: any) {
      await delay(350);
      const shape = options.schema.shape;
      if ("parallel" in shape) return options.schema.parse({ parallel: !/依序|反駁|審查|接續/.test(prompt.split("使用者這句")[1]?.split("本輪發言者")[0] || ""), reason: "本機模擬派工判斷" });
      if ("drafts" in shape) {
        const match = prompt.match(/^項目：(.*)$/m);
        const items = match ? JSON.parse(match[1]!) as Array<{ index: number; name: string; key: string }> : [];
        return options.schema.parse({ drafts: items.map(item => ({
          index: item.index, instruction: `依任務要求由${item.name}負責本階段，參考前階段成果，逐項核對限制並交付具體結果與待確認事項。`,
          deliverable: "本階段成果與驗收重點", reason: "依成員角色與強項安排",
        })) });
      }
      if ("instruction" in shape && !("stages" in shape)) {
        const task = prompt.split("\n")[0] || "";
        return options.schema.parse({
          instruction: task + "。依指定成員角色執行本階段工作，參考流程中的前階段交付，列出具體步驟與結果，核對任務限制並標示待確認事項。",
          deliverable: "本階段成果與驗收重點", reason: "本機模擬：依角色與強項擬稿",
        });
      }
      if ("stages" in shape) {
        const task = prompt.split("\n")[0] || "";
        const roster = [...prompt.matchAll(/- id=(\d+) ([^｜\n]+)｜角色：([^｜\n]+)｜強項：([^｜\n]+)/g)]
          .map(m => ({ id: Number(m[1]), role: m[3], strengths: m[4] }));
        const host = roster[0]?.id || 1;
        const pick = (pattern: RegExp, exclude: number[] = []) =>
          roster.find(m => !exclude.includes(m.id) && pattern.test(m.role))?.id ||
          roster.find(m => !exclude.includes(m.id) && pattern.test(m.strengths))?.id || host;
        const stages: Array<{ key: string; memberIds: number[]; reason: string; deliverable: string; instruction: string }> = [];
        const checks: Record<string, string> = {
          analyze: "列出目標、限制與驗收條件，將缺少的資訊列為待確認事項",
          research: "整理可核對的資料與來源，區分已知事實及待查證項目",
          plan: "依需求拆解步驟，標示依賴、優先順序及交付標準",
          execute: "依前階段成果完成任務內容，列出具體做法與可交付成果",
          review: "逐項檢查成果是否符合目標、限制與預算，列出錯誤、風險及修正方式",
          improve: "依審查意見修正各項問題，確認修訂後符合驗收條件",
          retro: "整合前階段成果，確認必要項目完整並標示未驗證事項",
        };
        const add = (key: string, id: number, reason: string, deliverable: string, instruction: string) => {
          const member = roster.find(m => m.id === id)?.role || "主持";
          const previous = stages.map(s => s.key).join("、") || "使用者需求";
          stages.push({ key, memberIds: [id], reason, deliverable: deliverable + "，附驗收重點",
            instruction: `${task}。由${member}負責：${instruction} ${checks[key] || ""}。參考：${previous}。交付：${deliverable}，依任務限制逐項核對。` });
        };
        const complex = /企劃|規劃|設計|計畫|方案|專案|開發|工程|改善/.test(task);
        const research = /查證|研究|來源/.test(task);
        const risk = /預算|風險|審查|查證|程式|數字|工程|改善/.test(task);
        if (research) add("research", pick(/資料|推理|查證/), "依資料整理強項選擇", "資料與來源清單", "整理可核對的資料，標示未知。");
        if (complex) add("plan", pick(/規劃|寫作/), "依規劃強項選擇", "工作步驟與依賴", "釐清目標、限制與驗收標準，拆解工作。");
        add("execute", pick(/執行|落實|寫作/), "依執行強項選擇", "任務成果", "依前面規劃完成成果。");
        if (risk) {
          add("review", pick(/審查|品質|批評/, stages.flatMap(s => s.key === "execute" ? s.memberIds : [])), "安排獨立檢查", "錯誤與風險清單", "檢查成果並提出修正建議。");
          add("improve", pick(/執行|落實/), "依審查修正", "修訂成果", "依審查意見修正成果。");
        }
        if (stages.filter(s => s.key === "execute").length > 1)
          add("retro", host, "由主持整合", "最終版", "整合已完成的成果，交付最終版。");
        return options.schema.parse({ summary: "本機模擬：依任務與成員強項規劃階段", stages });
      }
      if ("execute" in shape) {
        const task = prompt.split("\n")[0] || "";
        const roster = [...prompt.matchAll(/- id=(\d+) ([^｜\n]+)｜角色：([^｜\n]+)｜強項：([^｜\n]+)/g)]
          .map(m => ({ id: Number(m[1]), role: m[3], strengths: m[4] }));
        const host = roster[0]?.id || 1;
        const match = (pattern: RegExp) => roster.find(m => m.id !== host && pattern.test(m.role + " " + m.strengths));
        const planning = /企劃|規劃|計畫|方案|設計|寫作|文章/.test(task);
        const execution = /執行|程式|實作|資料整理|產出/.test(task);
        const risk = /預算|數字|風險|審查|查證|程式|日期/.test(task);
        const picks = [...new Set([
          ...(planning ? [match(/規劃|寫作|通用推理/)?.id] : []),
          ...(execution ? [match(/執行|落實|資料整理/)?.id] : []),
        ].filter((id): id is number => id !== undefined))];
        if (!picks.length) picks.push(host);
        const reviewer = risk ? roster.find(m => !picks.includes(m.id) && /審查|品質|批評/.test(m.role + " " + m.strengths)) : undefined;
        return options.schema.parse({
          summary: "本機模擬：依任務與成員強項安排",
          execute: { memberId: picks[0], memberIds: picks, reason: "依任務需求與角色強項選擇", deliverable: "完成任務要求的成果" },
          review: reviewer ? { memberId: reviewer.id, reason: "獨立檢查風險與錯誤", deliverable: "風險與修改建議" }
            : { memberId: 0, reason: "不需審查" },
        });
      }
      if ("reply" in shape) return options.schema.parse({ reply: mockReply(prompt, options.system), inviteNames: [] });
      throw new Error("未知的模擬推理格式");
    },
  },
  agent: {
    async spawnTask(task: string) {
      const match = task.match(/messageId=(\d+)，attempt=(\d+)/);
      if (!match) return { ok: false };
      const messageId = Number(match[1]), attempt = Number(match[2]);
      setTimeout(() => { void (async () => {
        try {
          await Actions.reportRelayProgress.handler(ctx as any, { messageId, attempt, status: "sent", detail: "本機模擬已送達" });
          await delay(850);
          const [message] = await database.select().from(schema.messages).where((await import("drizzle-orm")).eq(schema.messages.id, messageId)).limit(1);
          await Actions.submitRelayReply.handler(ctx as any, { messageId, attempt, body: "（本機模擬）" + (message?.authorName || "成員") + " 已完成本棒，建議先確認需求，再交給下一位。" });
        } catch { /* 已清空或重試的派送由伺服器拒絕 */ }
      })(); }, 250);
      return { ok: true };
    },
  },
};
export async function execute(action: string, args: unknown) {
  if (!Object.hasOwn(Actions, action)) throw new Error("未知的操作");
  const definition = (Actions as any)[action];
  const input = definition.request.parse(args ?? {});
  const result = await definition.handler(ctx, input);
  return definition.response.parse(result);
}

