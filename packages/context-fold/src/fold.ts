import type { SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import { buildSummaryHeader } from "./prompt.js";
import { recordLabel, type FoldRecord } from "./state.js";

/** 折叠候选区间 */
export interface FoldRange {
  /** 待折叠的条目 id，按时间顺序 */
  entryIds: string[];
  /** 承载摘要的条目（区间第一条） */
  headEntryId: string;
  /** 区间内原始 token 估算 */
  tokensBefore: number;
}

/** 待切分的候选轮次，交给模型决定切成几批 */
export interface CandidateTurn {
  /** 轮次序号，从 1 开始，给模型看的编号 */
  index: number;
  /** 该轮的条目 id */
  entryIds: string[];
  /** 该轮首条 user 消息的正文，切分时只给模型看这个 */
  userText: string;
  /** 该轮估算 token */
  tokens: number;
  /** 连续可折叠段编号；跨越保留或受保护轮次时递增，不可合入同一批次 */
  segment?: number;
}

export interface Candidates {
  /** 按时间顺序排列的候选轮次 */
  turns: CandidateTurn[];
  /** 候选区间总 token */
  totalTokens: number;
}

export function summaryContent(record: FoldRecord): Array<{ type: "text"; text: string }> {
  const text = record.kind
    ? "[" + recordLabel(record) + " " + record.blockId + " · " + record.entryIds.length + " 条]" +
      (record.summary ? "\n" + record.summary : "")
    : buildSummaryHeader(record.blockId, record.entryIds.length, record.summary, record.topic);
  return [{ type: "text", text }];
}

/** 归档及合并均只编辑投影中的可见头，不反复改写已隐藏的原文。 */
export function buildDrafts(records: FoldRecord[]): SessionBoundaryDraft[] {
  const entries: SessionBoundaryDraft[] = [];
  for (const record of records) {
    const { targets, ...data } = record;
    entries.push({ type: "context_edit", targetId: record.headEntryId, replacement: { content: summaryContent(record) } });
    for (const id of targets ?? record.entryIds) {
      if (id !== record.headEntryId) entries.push({ type: "context_edit", targetId: id, replacement: null });
    }
    entries.push({ type: "custom", customType: "fold-record", data });
  }
  return entries;
}

/** 一批折叠的轮次范围（模型给出的序号区间） */
export interface BatchPlan {
  /** 起始轮次序号（含） */
  from: number;
  /** 结束轮次序号（含） */
  to: number;
  /** 这段的主题，用作摘要侧重点与摘要头 */
  topic: string;
}

/** 把序号区间映射回具体的折叠区间 */
export function toFoldRange(candidates: Candidates, plan: BatchPlan): FoldRange | undefined {
  const entryIds: string[] = [];
  let tokensBefore = 0;

  for (const turn of candidates.turns) {
    if (turn.index < plan.from || turn.index > plan.to) continue;
    entryIds.push(...turn.entryIds);
    tokensBefore += turn.tokens;
  }

  if (entryIds.length === 0) return undefined;
  return { entryIds, headEntryId: entryIds[0], tokensBefore };
}

function splitBySegment(candidates: Candidates, plans: BatchPlan[]): BatchPlan[] {
  const byIndex = new Map(candidates.turns.map((t) => [t.index, t.segment ?? 0]));
  const result: BatchPlan[] = [];
  for (const plan of plans) {
    let from = plan.from;
    for (let i = plan.from + 1; i <= plan.to; i++) {
      if (byIndex.get(i) !== byIndex.get(from)) {
        result.push({ ...plan, from, to: i - 1 });
        from = i;
      }
    }
    result.push({ ...plan, from, to: plan.to });
  }
  return result;
}

/**
 * 兜底切分：模型返回不可用时用这个。
 *
 * 目标是每批差不多大，且都落在轮次边界上，所以平均分即可。
 */
export function fallbackBatches(candidates: Candidates, count: number): BatchPlan[] {
  const turns = candidates.turns;
  if (turns.length === 0) return [];

  const size = Math.max(1, Math.ceil(turns.length / Math.max(1, count)));
  const plans: BatchPlan[] = [];
  for (let i = 0; i < turns.length; i += size) {
    const slice = turns.slice(i, i + size);
    plans.push({
      from: slice[0].index,
      to: slice[slice.length - 1].index,
      topic: "",
    });
  }
  return splitBySegment(candidates, plans);
}

/** 不接受越界、重叠或留空的切分，整份回退，避免把主题套到错误的轮次上。 */
export function normalizeBatches(candidates: Candidates, plans: BatchPlan[]): BatchPlan[] {
  const sorted = [...plans].sort((a, b) => a.from - b.from);
  let cursor = 1;
  for (const plan of sorted) {
    if (plan.from !== cursor || !Number.isInteger(plan.to) || plan.to < plan.from || plan.to > candidates.turns.length) {
      return fallbackBatches(candidates, 3);
    }
    cursor = plan.to + 1;
  }
  return cursor === candidates.turns.length + 1 ? splitBySegment(candidates, sorted) : fallbackBatches(candidates, 3);
}
