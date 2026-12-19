export const PLANNED_STAGES = ["analyze", "research", "plan", "execute", "review", "improve", "retro"] as const;
export type PlannedStageKey = typeof PLANNED_STAGES[number];

type ProposalFields = {
  key: string;
  reason: string;
  instruction?: string;
  deliverable?: string;
  draftNeeded?: boolean;
  manualInstruction?: boolean;
  manualReview?: boolean;
  manualDeliverable?: boolean;
  manualReason?: boolean;
};

export function missingProposalFields(stage: ProposalFields): string[] {
  if (!(PLANNED_STAGES as readonly string[]).includes(stage.key)) return [];
  const missing: string[] = [];
  if ((stage.manualReason || !stage.draftNeeded) && !stage.reason.trim()) missing.push("派工理由");
  if ((stage.manualDeliverable || !stage.draftNeeded) && !stage.deliverable?.trim()) missing.push("預計交付");
  if ((stage.manualInstruction || !stage.draftNeeded) && !stage.instruction?.trim()) missing.push("工作指令");
  return missing;
}

export function proposalDraftContext(stages: Array<ProposalFields & { label: string; memberNames: string[] }>, through: number): string {
  const relevant = stages.map((stage, index) => ({ stage, index }))
    .filter(({ stage, index }) => index <= through && (PLANNED_STAGES as readonly string[]).includes(stage.key));
  if (!relevant.length) return "";
  const budget = Math.floor(1900 / relevant.length);
  return relevant.map(({ stage, index }) => {
    const heading = `${index}. ${stage.label}（${stage.memberNames.join("、")}）`;
    const text = `${heading}\n交付：${stage.deliverable || "待擬稿"}\n${stage.draftNeeded ? "待更新指令（僅供參考）" : "現有指令"}：${stage.instruction || "待擬稿"}`;
    return text.length <= budget ? text : text.slice(0, Math.max(0, budget - 1)) + "…";
  }).join("\n");
}

export function markProposalDependencies<T extends ProposalFields>(stages: T[], from: number): T[] {
  return stages.map((stage, index) => index < from || !(PLANNED_STAGES as readonly string[]).includes(stage.key)
    ? stage : stage.manualInstruction ? { ...stage, manualReview: true } : { ...stage, draftNeeded: true });
}

export function applyProposalDraft<T extends ProposalFields>(stage: T, draft: {
  instruction: string; deliverable: string; reason: string;
}): T {
  return { ...stage, instruction: draft.instruction,
    deliverable: stage.manualDeliverable ? stage.deliverable : draft.deliverable,
    reason: stage.manualReason ? stage.reason : draft.reason, draftNeeded: false, manualInstruction: false };
}
