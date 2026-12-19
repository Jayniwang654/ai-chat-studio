import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { eq } from "drizzle-orm";
import * as schema from "../server/src/schema";
import { Actions } from "../server/src/actions";
import { clearMemberCredential, configureMemberCredential, memberCredential } from "../server/src/credentials";
import { directReply } from "../server/src/providers";
import { isGroupChatIntent, selectGroupChatParticipants } from "../client/src/group-chat-intent";
import { applyProposalDraft, markProposalDependencies, missingProposalFields, proposalDraftContext } from "../client/src/workflow-proposal";
import { mockReply } from "./mock-reply";

const sqlite = new DatabaseSync(":memory:");
let messageInsertGate: { entered: () => void; wait: Promise<void> } | null = null;
for (const f of readdirSync("drizzle").filter(f => /^\d+.*\.sql$/.test(f)).sort())
  sqlite.exec(readFileSync(join("drizzle", f), "utf8"));
const db = drizzle(async (sql, params, method) => {
  if (messageInsertGate && /^insert into "messages"/i.test(sql)) {
    const pending = messageInsertGate;
    messageInsertGate = null;
    pending.entered();
    await pending.wait;
  }
  const stmt = sqlite.prepare(sql);
  if (method === "run") { stmt.run(...params); return { rows: [] }; }
  stmt.setReturnArrays(true);
  return { rows: method === "get" ? stmt.get(...params) as any : stmt.all(...params) as any };
}, { schema });
let gate: { entered: () => void; wait: Promise<void> } | null = null;
const tasks: string[] = [];
const replyPrompts: string[] = [];
const plannerBehaviors: string[] = [];
const plannerPrompts: string[] = [];
const singleDraftBehaviors: string[] = [];
const singleDraftPrompts: string[] = [];
const batchDraftBehaviors: string[] = [];
const batchDraftPrompts: string[] = [];
const ctx = {
  db: () => db, invalidateQueries() {},
  agent: { async spawnTask(task: string) { tasks.push(task); return { ok: true }; } },
  inference: { async complete(_prompt: string, options: any) {
    const current = gate;
    if (current) { gate = null; current.entered(); await current.wait; }
    if ("stages" in options.schema.shape) {
      plannerPrompts.push(_prompt);
      const behavior = plannerBehaviors.shift();
      if (behavior === "schema-invalid") return options.schema.parse({ summary: "", stages: [] });
      if (behavior === "service-error") throw new Error("network unavailable");
      const id = Number(_prompt.match(/id=(\d+)/)![1]);
      const details = { memberIds: [id], reason: "符合成員強項", deliverable: "可驗收的完整任務成果",
        instruction: "依任務內容執行具體工作，參考前階段材料，逐項核對限制並交付完整可用成果與待確認事項。" };
      if (behavior === "invalid-member") return options.schema.parse({ summary: "規劃交付", stages: [
        { ...details, memberIds: [999999], key: "execute" }] });
      return options.schema.parse({ summary: "規劃交付", stages: [
        { ...details, key: "execute" }, { ...details, key: "review" }] });
    }
    if ("drafts" in options.schema.shape) {
      batchDraftPrompts.push(_prompt);
      const behavior = batchDraftBehaviors.shift();
      if (behavior === "schema-invalid") return options.schema.parse({ drafts: [] });
      if (behavior === "service-error") throw new Error("network unavailable");
      const items = JSON.parse(_prompt.match(/^項目：(.*)$/m)![1]!);
      const drafts = items.map((i: any) => ({
        index: behavior === "wrong-index" && i.index === items[0].index ? i.index + 100 : i.index,
        instruction: "依本次任務範圍執行具體步驟，參考前階段成果，逐項核對限制並交付可驗收的結果與待確認事項。",
        deliverable: "可驗收的階段成果", reason: "符合成員強項",
      }));
      if (behavior === "wrong-count") drafts.pop();
      return options.schema.parse({ drafts });
    }
    if ("instruction" in options.schema.shape) {
      singleDraftPrompts.push(_prompt);
      const behavior = singleDraftBehaviors.shift();
      if (behavior === "schema-invalid") return options.schema.parse({ instruction: "", deliverable: "", reason: "" });
      if (behavior === "service-error") throw new Error("network unavailable");
      return options.schema.parse({
        instruction: "依本次工作範圍完成具體步驟，參考前階段成果，逐項核對限制，交付完整可用內容並列出待確認事項。",
        deliverable: "可驗收的階段成果", reason: "符合成員強項",
      });
    }
    replyPrompts.push(_prompt);
    return options.schema.parse({ reply: "HOST_RESULT", inviteNames: [] });
  } },
};
async function call(name: keyof typeof Actions, input: unknown): Promise<any> {
  const action = Actions[name] as any;
  const result = await action.handler(ctx, action.request.parse(input));
  return action.response.parse(result);
}
function pauseInference() {
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(r => entered = r);
  const wait = new Promise<void>(r => release = r);
  gate = { entered, wait };
  return { started, release };
}
function pauseMessageInsert() {
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(r => entered = r);
  const wait = new Promise<void>(r => release = r);
  messageInsertGate = { entered, wait };
  return { started, release };
}
async function main() {
  const contextStages = [
    { key: "assign", label: "派工", memberNames: ["主持"], reason: "安排" },
    { key: "execute", label: "執行", memberNames: ["甲"], reason: "執行", instruction: "手動核對預算", deliverable: "預算表" },
    { key: "review", label: "審查", memberNames: ["乙"], reason: "審查", instruction: "檢查預算" },
    { key: "retro", label: "交付", memberNames: ["丙"], reason: "交付", instruction: "未來指令" },
  ];
  const draftContext = proposalDraftContext(contextStages, 2);
  assert.match(draftContext, /手動核對預算/);
  assert.match(draftContext, /預算表/);
  assert.doesNotMatch(draftContext, /未來指令|主持/);
  assert.match(proposalDraftContext([{ ...contextStages[1]!, draftNeeded: true }], 0), /待更新指令（僅供參考）/);
  const longContext = proposalDraftContext(Array.from({ length: 12 }, () => ({ ...contextStages[1]!, instruction: "長".repeat(4000) })), 11);
  assert.ok(longContext.length <= 2000);
  assert.deepEqual(missingProposalFields({ key: "execute", reason: "", draftNeeded: true }), []);
  assert.deepEqual(missingProposalFields({ key: "execute", reason: " ", deliverable: "", instruction: "" }),
    ["派工理由", "預計交付", "工作指令"]);
  assert.deepEqual(missingProposalFields({ key: "review", reason: "理由", draftNeeded: true,
    manualDeliverable: true, deliverable: " " }), ["預計交付"]);
  const editableProposal: Array<{ key: string; reason: string; instruction?: string; deliverable?: string;
    manualReason?: boolean; manualDeliverable?: boolean; manualInstruction?: boolean;
    draftNeeded?: boolean; manualReview?: boolean }> = [
    { key: "assign", reason: "主持" },
    { key: "execute", reason: "手動理由", deliverable: "手動交付", instruction: "舊指令", manualReason: true, manualDeliverable: true },
    { key: "review", reason: "審查", instruction: "手動指令", manualInstruction: true },
  ];
  const marked = markProposalDependencies(editableProposal, 1);
  assert.equal(marked[0], editableProposal[0]);
  assert.equal(marked[1]?.draftNeeded, true);
  assert.equal(marked[2]?.manualReview, true);
  const merged = applyProposalDraft(marked[1]!, { instruction: "新指令", deliverable: "AI 交付", reason: "AI 理由" });
  assert.equal(merged.instruction, "新指令");
  assert.equal(merged.deliverable, "手動交付");
  assert.equal(merged.reason, "手動理由");
  assert.equal(merged.draftNeeded, false);
  assert.equal(isGroupChatIntent("群聊：遠端工作的優缺點"), true);
  assert.equal(isGroupChatIntent("請群聊：遠端工作的優缺點"), true);
  assert.equal(isGroupChatIntent("群聊:遠端工作的優缺點"), true);
  assert.equal(isGroupChatIntent("群聊有障礙，現在無法使用"), false);
  const chatMembers = [
    { id: 1, name: "小米" }, { id: 2, name: "GPT" }, { id: 3, name: "Claude" },
    { id: 4, name: "Gemini" }, { id: 5, name: "Groq" },
  ];
  const specified = selectGroupChatParticipants({
    joined: chatMembers, hostId: 1, directed: [chatMembers[1]!],
    mentioned: [chatMembers[1]!, chatMembers[3]!], responders: [chatMembers[0]!],
    excludedIds: [], explicitEveryone: false,
  });
  assert.deepEqual(specified.map(member => member.id), [1, 2, 4]);
  const oneSpecified = selectGroupChatParticipants({
    joined: chatMembers, hostId: 1, directed: [chatMembers[1]!], mentioned: [],
    responders: [chatMembers[0]!], excludedIds: [], explicitEveryone: false,
  });
  assert.deepEqual(oneSpecified.map(member => member.id), [1, 2]);
  const everyone = selectGroupChatParticipants({
    joined: chatMembers, hostId: 1, directed: [chatMembers[1]!],
    mentioned: [chatMembers[3]!], responders: [chatMembers[0]!],
    excludedIds: [], explicitEveryone: true,
  });
  assert.deepEqual(everyone.map(member => member.id), [1, 2, 3, 4, 5]);

  const chatPrompt = "最近紀錄：\n[使用者] 請用一句話說明工作室用途\n不要套審查格式";
  const chat = mockReply(chatPrompt, "這次是一般聊天或討論：不要做審查");
  assert.match(chat, /多位 AI/);
  assert.doesNotMatch(chat, /審查示例/);
  assert.match(mockReply(chatPrompt, "這次是明確審查"), /審查示例/);
  assert.match(mockReply("目標：執行任務", ""), /本棒指示/);

  const state = await call("getState", {});
  const host = state.members.find((m: any) => m.kind === "builtin");
  const web = state.members.find((m: any) => m.kind === "external");
  assert.ok(host && web);
  await db.update(schema.members).set({ channel: "web" }).where(eq(schema.members.id, web.id));
  const room = (await call("createRoom", { title: "隔離查驗" })).room.id;
  singleDraftBehaviors.push("schema-invalid", "valid");
  const singleRetryStart = singleDraftPrompts.length;
  const singleRetried = await call("draftWorkflowStage", { task: "單階段重試", key: "execute", memberId: host.id });
  assert.equal(singleRetried.generated, true);
  assert.equal(singleDraftPrompts.length - singleRetryStart, 2);
  assert.match(singleDraftPrompts.at(-1)!, /格式不合規/);
  singleDraftBehaviors.push("service-error");
  const singleServiceStart = singleDraftPrompts.length;
  assert.equal((await call("draftWorkflowStage", { task: "單階段服務錯誤", key: "execute", memberId: host.id })).generated, false);
  assert.equal(singleDraftPrompts.length - singleServiceStart, 1);
  singleDraftBehaviors.push("schema-invalid", "schema-invalid");
  const singleInvalidStart = singleDraftPrompts.length;
  assert.equal((await call("draftWorkflowStage", { task: "單階段重試仍無效", key: "execute", memberId: host.id })).generated, false);
  assert.equal(singleDraftPrompts.length - singleInvalidStart, 2);
  const singleMemberCheck = singleDraftPrompts.length;
  await assert.rejects(() => call("draftWorkflowStage", { task: "成員輸入檢查", key: "execute", memberId: 999999 }), /找不到這位成員/);
  assert.equal(singleDraftPrompts.length, singleMemberCheck);

  const batchPromptCount = batchDraftPrompts.length;
  const batch = await call("draftWorkflowStages", { task: "測試批次擬稿", context: "執行後審查",
    items: [{ index: 1, key: "execute", memberId: host.id }, { index: 2, key: "review", memberId: web.id }] });
  assert.equal(batch.generated, true);
  assert.match(batchDraftPrompts.at(-1)!, /依 index 順序擬稿/);
  assert.deepEqual(batch.drafts.map((d: any) => d.index), [1, 2]);
  batchDraftBehaviors.push("schema-invalid", "valid");
  const batchRetryStart = batchDraftPrompts.length;
  const batchRetried = await call("draftWorkflowStages", { task: "批次格式重試", context: "執行後審查",
    items: [{ index: 3, key: "execute", memberId: host.id }, { index: 4, key: "review", memberId: web.id }] });
  assert.equal(batchRetried.generated, true);
  assert.equal(batchDraftPrompts.length - batchRetryStart, 2);
  assert.match(batchDraftPrompts.at(-1)!, /格式、數量或 index 不合規/);
  batchDraftBehaviors.push("wrong-index", "valid");
  const batchIndexRetryStart = batchDraftPrompts.length;
  const batchIndexRetried = await call("draftWorkflowStages", { task: "批次索引重試", context: "執行後審查",
    items: [{ index: 5, key: "execute", memberId: host.id }, { index: 6, key: "review", memberId: web.id }] });
  assert.equal(batchIndexRetried.generated, true);
  assert.equal(batchDraftPrompts.length - batchIndexRetryStart, 2);
  batchDraftBehaviors.push("service-error");
  const batchServiceStart = batchDraftPrompts.length;
  assert.equal((await call("draftWorkflowStages", { task: "批次服務錯誤", context: "",
    items: [{ index: 7, key: "execute", memberId: host.id }] })).generated, false);
  assert.equal(batchDraftPrompts.length - batchServiceStart, 1);
  batchDraftBehaviors.push("wrong-count", "schema-invalid");
  const batchInvalidStart = batchDraftPrompts.length;
  assert.equal((await call("draftWorkflowStages", { task: "批次重試仍無效", context: "",
    items: [{ index: 8, key: "execute", memberId: host.id }, { index: 9, key: "review", memberId: web.id }] })).generated, false);
  assert.equal(batchDraftPrompts.length - batchInvalidStart, 2);
  const invalid = await call("draftWorkflowStages", { task: "測試", context: "", items: [
    { index: 1, key: "execute", memberId: 999999 }] });
  assert.equal(invalid.generated, false);
  assert.equal(batchDraftPrompts.length, batchPromptCount + 1 + 2 + 2 + 1 + 2);
  const proposal = await call("planWorkflow", { roomId: room, task: "產出與審查", previewOnly: true });
  assert.equal(proposal.workflow.stages.at(-1).key, "retro");
  plannerBehaviors.push("schema-invalid", "valid");
  const retryCallCount = plannerPrompts.length;
  const retriedProposal = await call("planWorkflow", { roomId: room, task: "格式錯誤後重試", previewOnly: true });
  assert.equal(plannerPrompts.length - retryCallCount, 2);
  assert.match(plannerPrompts.at(-1)!, /格式或欄位不合規/);
  assert.equal(retriedProposal.workflow.stages[1].key, "execute");
  plannerBehaviors.push("service-error");
  const serviceCallCount = plannerPrompts.length;
  await assert.rejects(() => call("planWorkflow", { roomId: room, task: "服務錯誤不重試", previewOnly: true }), /主 AI 規劃服務暫時無法使用/);
  assert.equal(plannerPrompts.length - serviceCallCount, 1);
  plannerBehaviors.push("invalid-member", "schema-invalid");
  const invalidRetryCount = plannerPrompts.length;
  await assert.rejects(() => call("planWorkflow", { roomId: room, task: "重試仍無效", previewOnly: true }), /主 AI 回傳的派工資料不完整/);
  assert.equal(plannerPrompts.length - invalidRetryCount, 2);
  const stages = [
    { key: "execute", memberIds: [host.id], reason: "執行", deliverable: "成果", instruction: "完成任務並交付內容" },
    { key: "review", memberIds: [web.id], reason: "審查", deliverable: "問題", instruction: "檢查執行成果" },
  ];
  await call("planWorkflow", { roomId: room, task: "隔離測試", stages, postTask: true });
  const posted = await db.select().from(schema.messages).where(eq(schema.messages.roomId, room));
  assert.equal(posted.filter(m => m.authorKind === "user" && m.body === "隔離測試").length, 1);
  const waiting = await call("advanceWorkflow", { roomId: room });
  assert.equal(waiting.workflow.status, "waiting");
  assert.match(tasks.at(-1)!, /HOST_RESULT/);
  assert.match(tasks.at(-1)!, /明確審查/);
  const id = waiting.workflow.stages[2].waitingMessageId;
  await db.update(schema.messages).set({ authorKind: "member", body: "REVIEW_RESULT" }).where(eq(schema.messages.id, id));
  await call("skipWorkflowTurn", { roomId: room });
  assert.equal((await db.select().from(schema.messages).where(eq(schema.messages.id, id)))[0]?.body, "REVIEW_RESULT");

  await call("planWorkflow", { roomId: room, task: "停止測試", stages: [stages[0]] });
  const pause = pauseInference();
  const running = call("advanceWorkflow", { roomId: room });
  await pause.started;
  const blocked = await call("startSequence", { roomId: room, mode: "split", steps: [{ memberId: host.id, stage: "執行" }] });
  assert.equal(blocked.ok, false);
  const blockedChat = await call("startGroupChat", { roomId: room, topic: "競態", rounds: 1, memberIds: [host.id, web.id] });
  assert.equal(blockedChat.ok, false);
  await call("stopWorkflow", { roomId: room });
  pause.release();
  await running;
  const stopped = await call("getState", { roomId: room });
  assert.equal(stopped.activeRoom.workflow.status, "stopped");
  assert.equal((await call("updateWorkflow", { roomId: room, workflow: stopped.activeRoom.workflow })).ok, false);
  assert.equal(stopped.messages.filter((m: any) => m.body === "HOST_RESULT").length, 1);

  const pauseSeq = pauseInference();
  const sequence = call("startSequence", { roomId: room, mode: "split", steps: [{ memberId: host.id, stage: "執行" }] });
  await pauseSeq.started;
  assert.equal((await call("controlSequence", { roomId: room, control: "stop" })).ok, true);
  pauseSeq.release(); await sequence;
  assert.equal((await call("getState", { roomId: room })).sequence.status, "stopped");

  for (const mode of ["debate", "group"] as const) {
    const pauseMode = pauseInference();
    const start = mode === "debate"
      ? call("startDebate", { roomId: room, topic: "測試", rounds: 2, memberIds: [host.id, web.id], sides: ["正方", "反方"] })
      : call("startGroupChat", { roomId: room, topic: "測試", rounds: 2, memberIds: [host.id, web.id] });
    await pauseMode.started;
    const clear = await call(mode === "debate" ? "clearDebate" : "clearGroupChat", { roomId: room });
    assert.equal(clear.ok, false);
    await call(mode === "debate" ? "stopDebate" : "stopGroupChat", { roomId: room });
    pauseMode.release(); await start;
    const now = await call("getState", { roomId: room });
    assert.equal(mode === "debate" ? now.debate : now.groupChat, null);
  }
  for (let i = 0; i < 305; i++) await db.insert(schema.messages).values({
    roomId: room, authorKind: "user", authorName: "測試", authorColor: "#000000", body: "記錄 " + i,
  });
  const page = await call("exportRoomPage", { roomId: room, after: 0 });
  assert.equal(page.messages.length, 300);
  const tail = await call("exportRoomPage", { roomId: room, after: page.next, through: page.through });
  const newest = await call("getState", { roomId: room });
  const older = await call("loadMessagesBefore", { roomId: room, before: newest.messages[0].id });
  assert.ok(older.messages.length > 0);
  assert.ok(older.messages.every((m: any) => m.id < newest.messages[0].id));
  assert.equal(new Set([...older.messages, ...newest.messages].map((m: any) => m.id)).size, older.messages.length + newest.messages.length);
  assert.equal(tail.next, null);
  assert.ok(tail.messages.some((m: any) => m.body === "記錄 304"));

  const fixture = (await call("createRoom", { title: "測試房間", brief: "初始目標" })).room;
  const clearRace = (await call("createRoom", { title: "清空競態" })).room;
  const clearGate = pauseInference();
  const pendingTurn = call("runTurn", { roomId: clearRace.id, memberId: host.id, mode: "discuss" });
  await clearGate.started;
  await call("clearMessages", { roomId: clearRace.id });
  clearGate.release();
  const discardedTurn = await pendingTurn;
  assert.equal(discardedTurn.ok, false);
  const afterClear = await call("getState", { roomId: clearRace.id });
  assert.equal(afterClear.messages.length, 0);
  assert.equal(afterClear.activeRoom.workflow, null);
  // Pause precisely after the epoch read and just before the guarded INSERT.
  const insertBarrier = pauseMessageInsert();
  const racingTurn = call("runTurn", { roomId: clearRace.id, memberId: host.id, mode: "discuss" });
  await insertBarrier.started;
  await call("clearMessages", { roomId: clearRace.id });
  insertBarrier.release();
  assert.equal((await racingTurn).ok, false);
  assert.equal((await call("getState", { roomId: clearRace.id })).messages.length, 0);

  const apiRace = (await call("createRoom", { title: "直連清空競態" })).room;
  const apiMember = (await call("saveMember", {
    name: "競態直連", avatar: "競", role: "執行", persona: "", channel: "api",
    apiConfig: { provider: "openai", model: "example", key: "local-placeholder" },
    accessNote: "API 直連", color: "#654321", enabled: true,
  })).member;
  const apiFetchOriginal = globalThis.fetch;
  let networkEntered!: () => void, releaseNetwork!: () => void;
  const networkStarted = new Promise<void>(r => networkEntered = r);
  const networkWait = new Promise<void>(r => releaseNetwork = r);
  try {
    globalThis.fetch = async () => {
      networkEntered();
      await networkWait;
      return new Response(JSON.stringify({ choices: [{ message: { content: "STALE_API_RESULT" } }] }));
    };
    const pendingApi = call("runTurn", { roomId: apiRace.id, memberId: apiMember.id, mode: "discuss" });
    await networkStarted;
    const apiInsertBarrier = pauseMessageInsert();
    releaseNetwork();
    await apiInsertBarrier.started;
    await call("clearMessages", { roomId: apiRace.id });
    apiInsertBarrier.release();
    assert.equal((await pendingApi).ok, false);
    assert.equal((await call("getState", { roomId: apiRace.id })).messages.length, 0);
  } finally { globalThis.fetch = apiFetchOriginal; }
  const userRace = (await call("createRoom", { title: "使用者送出清空競態" })).room;
  const userInsertBarrier = pauseMessageInsert();
  const pendingPost = call("postUserMessage", { roomId: userRace.id, body: "清空前送出的訊息" });
  await userInsertBarrier.started;
  await call("clearMessages", { roomId: userRace.id });
  userInsertBarrier.release();
  let postError = "";
  try { await pendingPost; } catch (error) { postError = error instanceof Error ? error.message : ""; }
  assert.equal(postError, "房間已清空，訊息未送出");
  assert.equal((await call("getState", { roomId: userRace.id })).messages.length, 0);
  await call("deleteRoom", { id: userRace.id });
  await call("deleteMember", { id: apiMember.id });
  await call("deleteRoom", { id: apiRace.id });
  await call("deleteRoom", { id: clearRace.id });
  const renamed = await call("updateRoom", { id: fixture.id, title: "測試改名", brief: "更新目標" });
  assert.equal(renamed.room.title, "測試改名");
  await call("planWorkflow", { roomId: fixture.id, task: "保留需求", postTask: true, stages: [
    { key: "execute", memberIds: [host.id], reason: "執行", deliverable: "成果", instruction: "執行任務" },
    { key: "review", memberIds: [host.id], reason: "審查", deliverable: "問題", instruction: "檢查成果" },
  ] });
  const finished = await call("advanceWorkflow", { roomId: fixture.id });
  assert.equal(finished.workflow.status, "done");
  const reviewPrompt = replyPrompts.at(-1)!;
  assert.equal(reviewPrompt.split("HOST_RESULT").length - 1, 1);
  assert.match(reviewPrompt, /保留需求/);
  const member = (await call("saveMember", {
    name: "測試直連", avatar: "測", role: "執行", persona: "", channel: "api",
    apiConfig: { provider: "gemini", model: "test-model", key: "local-placeholder" },
    accessNote: "API 直連", color: "#123456", enabled: true,
  })).member;
  assert.equal(member.apiKeyConfigured, true);
  const priorGeminiKey = process.env.GEMINI_API_KEY;
  const envKeyFixture = "workflow-check-only-sentinel";
  process.env.GEMINI_API_KEY = envKeyFixture;
  try {
    const envMember = (await call("saveMember", {
      name: "環境金鑰測試", avatar: "環", role: "執行", persona: "", channel: "api",
      apiConfig: { provider: "gemini", model: "test-model" },
      accessNote: "API 直連", color: "#234567", enabled: true,
    })).member;
    const disabled = (await call("saveMember", {
      id: envMember.id, name: "環境金鑰測試", avatar: "環", role: "執行", persona: "", channel: "api",
      apiConfig: { provider: "gemini", model: "test-model", clearKey: true },
      accessNote: "API 直連", color: "#234567", enabled: true,
    })).member;
    assert.equal(disabled.apiKeyConfigured, false);
    assert.equal(disabled.apiKeyDisabled, true);
    const metaRow = sqlite.prepare("SELECT value FROM meta WHERE key = ?").get(`api_config:${envMember.id}`) as { value: string };
    assert.equal(JSON.parse(metaRow.value).keyDisabled, true);
    assert.equal(metaRow.value.includes(envKeyFixture), false);

    clearMemberCredential(envMember.id);
    const afterRestart = (await call("getState", {})).members.find((m: any) => m.id === envMember.id);
    assert.equal(afterRestart.apiKeyDisabled, true);
    assert.equal(afterRestart.apiKeyConfigured, false);
    assert.equal(memberCredential(envMember.id, envMember.name).key, "");

    const reenabled = (await call("saveMember", {
      id: envMember.id, name: "環境金鑰測試", avatar: "環", role: "執行", persona: "", channel: "api",
      apiConfig: { provider: "gemini", model: "test-model", clearKey: false },
      accessNote: "API 直連", color: "#234567", enabled: true,
    })).member;
    assert.equal(reenabled.apiKeyDisabled, false);
    assert.equal(reenabled.apiKeyConfigured, true);
    clearMemberCredential(envMember.id);
    await call("getState", {});
    assert.equal(memberCredential(envMember.id, envMember.name).key, envKeyFixture);
    await call("deleteMember", { id: envMember.id });
  } finally {
    if (priorGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = priorGeminiKey;
  }
  const changed = (await call("saveMember", {
    id: member.id, name: "測試直連", avatar: "測", role: "執行", persona: "", channel: "api",
    apiConfig: { provider: "gemini", model: "test-model", clearKey: true },
    accessNote: "API 直連", color: "#123456", enabled: true,
  })).member;
  assert.equal(changed.apiKeyConfigured, false);
  await call("deleteMember", { id: member.id });
  await call("postUserMessage", { roomId: fixture.id, body: "清空測試" });
  await call("clearMessages", { roomId: fixture.id });
  const cleared = await call("getState", { roomId: fixture.id });
  assert.equal(cleared.activeRoom.id, fixture.id);
  assert.equal(cleared.messages.length, 0);
  await call("deleteRoom", { id: fixture.id });
  assert.ok(!(await call("getState", {})).rooms.some((r: any) => r.id === fixture.id));
  configureMemberCredential(999, { provider: "openai", model: "example", key: "local-placeholder" });
  const fetchOriginal = globalThis.fetch;
  try {
    const providers = [
      ["openai", "https://api.openai.com/v1/chat/completions", "authorization", { choices: [{ message: { content: "OK" } }] }],
      ["groq", "https://api.groq.com/openai/v1/chat/completions", "authorization", { choices: [{ message: { content: "OK" } }] }],
      ["anthropic", "https://api.anthropic.com/v1/messages", "x-api-key", { content: [{ type: "text", text: "OK" }] }],
      ["gemini", "https://generativelanguage.googleapis.com/v1beta/models/example:generateContent", "x-goog-api-key", { candidates: [{ content: { parts: [{ text: "OK" }] } }] }],
    ] as const;
    for (const [provider, endpoint, header, reply] of providers) {
      configureMemberCredential(999, { provider, model: "example", key: "local-placeholder" });
      globalThis.fetch = async (input, init) => {
        assert.equal(String(input), endpoint);
        assert.equal(init?.method, "POST");
        const headers = init?.headers as Record<string, string>;
        assert.equal(headers[header], header === "authorization" ? "Bearer local-placeholder" : "local-placeholder");
        return new Response(JSON.stringify(reply));
      };
      assert.equal(await directReply(999, "測試", "測試"), "OK");
    }
    configureMemberCredential(999, { provider: "openai", model: "example", key: "local-placeholder" });
    globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ finish_reason: "length", message: { content: "partial" } }] }));
    await assert.rejects(() => directReply(999, "測試", "測試"), /長度上限/);
    globalThis.fetch = async () => new Response("", { status: 429 });
    await assert.rejects(() => directReply(999, "測試", "測試"), /HTTP 429/);
    globalThis.fetch = async () => { throw new Error("offline"); };
    await assert.rejects(() => directReply(999, "測試", "測試"), /連線失敗或逾時/);
  } finally { globalThis.fetch = fetchOriginal; }
  console.log("流程隔離查驗通過：一鍵流程規劃與單／批次擬稿格式修正重試、服務錯誤不重試、失敗提示和成員／索引驗證；中轉、停止、跳過、辯論、群聊、序列、清空競態、匯出、截斷");
}
main().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => sqlite.close());
