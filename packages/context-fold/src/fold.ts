import { estimateTokens } from "@earendil-works/pi-coding-agent";
import type { SessionBoundaryDraft, SessionEntry } from "@earendil-works/pi-coding-agent";
import { MIN_HEADROOM_TOKENS, type FoldConfig } from "./config.js";
import { buildSummaryHeader } from "./prompt.js";
import type { FoldRecord } from "./state.js";

/** 保留量下限：再少也不该把这些内容折掉 */
const MIN_KEEP_TOKENS = 2_000;

/** 一轮对话：从一条 user 消息开始，到下一条 user 之前 */
export interface Turn {
  /** 该 turn 在 entries 里的起始下标 */
  start: number;
  /** 结束下标（不含） */
  end: number;
  /** 本轮所有消息的估算 token 数 */
  tokens: number;
  /** 本轮的条目 id */
  entryIds: string[];
}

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
}

export interface Candidates {
  /** 按时间顺序排列的候选轮次 */
  turns: CandidateTurn[];
  /** 候选区间总 token */
  totalTokens: number;
}

export type SkipReason =
  | "no-turns"
  | "no-completed-turns"
  | "nothing-beyond-protection"
  | "range-too-small";

export interface PickResult {
  candidates?: Candidates;
  reason?: SkipReason;
}

/** 只处理 pi 允许编辑的对话消息。 */
function isFoldable(entry: SessionEntry): boolean {
  if (entry.type !== "message") return false;
  const role = entry.message.role;
  return role === "user" || role === "assistant" || role === "toolResult";
}

function entryTokens(entry: SessionEntry): number {
  if (!isFoldable(entry) || entry.type !== "message") return 0;
  return estimateTokens(entry.message as Parameters<typeof estimateTokens>[0]);
}

/**
 * 按 user 消息切分 turn。
 *
 * 折叠边界只能落在 user 条目之前，这样 assistant(toolCall) 和 toolResult
 * 天然成组，不会出现孤儿结果导致协议报错。
 */
export function splitTurns(branch: SessionEntry[]): Turn[] {
  // 调用方传入 buildContextEntries()，包含原生压缩保留的消息。
  const turns: Turn[] = [];
  let current: Turn | undefined;

  for (let i = 0; i < branch.length; i++) {
    const entry = branch[i];
    if (!isFoldable(entry) || entry.type !== "message") continue;

    const role = entry.message.role;
    if (role !== "user") {
      if (current === undefined) continue; // 会话以 assistant 开头，忽略
      current.end = i + 1;
      current.tokens += entryTokens(entry);
      current.entryIds.push(entry.id);
      continue;
    }

    if (current !== undefined) turns.push(current);
    current = {
      start: i,
      end: i + 1,
      tokens: entryTokens(entry),
      entryIds: [entry.id],
    };
  }

  if (current !== undefined) turns.push(current);

  return turns;
}

export interface PickOptions {
  config: FoldConfig;
  /** 本次实际生效的触发阈值（可能被窗口限制过） */
  foldAtTokens: number;
  /** 已被折叠过的条目 id */
  folded: Set<string>;
  /** 真实 token / 本地估算的比值，用于把保留量换算成真实口径 */
  tokenScale?: number;
}

/**
 * 选出待折叠的候选轮次。
 *
 * 只负责划出「哪一段可以折」，具体切成几批交给模型决定。
 * 从尾部往前扣掉保留量，剩下的全部作为候选，顺序保持时间先后。
 */
export function pickRange(branch: SessionEntry[], options: PickOptions): PickResult {
  const turns = splitTurns(branch);
  if (turns.length === 0) return { reason: "no-turns" };

  // 最后一个 turn 是当前任务。它通常已经跑完（agent_before_settle 阶段），
  // 可以一起参与折叠；但末尾还悬着 toolCall 时说明结果没回来，
  // 折掉会让 toolResult 变成孤儿，pi 直接报错，这种轮次必须整轮保留。
  const current = turns[turns.length - 1];
  const complete = isTurnComplete(branch, current) ? turns : turns.slice(0, -1);
  // 不拆散工具调用和结果，也不将其他扩展已替换的原始内容重新发给摘要模型。
  const candidates = complete.filter((turn) => !turn.entryIds.some((id) => options.folded.has(id)));
  if (candidates.length === 0) return { reason: "no-completed-turns" };

  // 保留量不能占满整个阈值，否则折完也省不下空间
  const keepBudget = Math.max(
    MIN_KEEP_TOKENS,
    Math.min(options.config.keepRecentTokens, Math.max(MIN_KEEP_TOKENS, options.foldAtTokens - MIN_HEADROOM_TOKENS)),
  );
  // 保留量按真实 token 理解，而 turn.tokens 是 chars/4 估算，
  // 中文多的会话里两者差 30% 以上，不换算会实际多留一大截
  const scale = options.tokenScale !== undefined && options.tokenScale > 0 ? options.tokenScale : 1;

  let kept = 0;
  let cut = candidates.length;
  while (cut > 0) {
    const tokens = candidates[cut - 1].tokens;
    if (kept > 0 && (kept + tokens) * scale > keepBudget) break;
    kept += tokens;
    cut--;
  }
  if (!cut) return { reason: "nothing-beyond-protection" };

  const picked = candidates.slice(0, cut).map((turn, i) => ({
    index: i + 1,
    entryIds: turn.entryIds,
    userText: firstUserText(branch, turn),
    tokens: turn.tokens,
  }));
  const totalTokens = picked.reduce((sum, turn) => sum + turn.tokens, 0);
  if (totalTokens * scale < options.config.minFoldTokens) return { reason: "range-too-small" };
  // 即使一次不能降到阈值以下，也允许释放可用空间。实际收益在生成摘要后检查。
  return { candidates: { turns: picked, totalTokens } };
}

/**
 * 一轮是否已经收尾。
 *
 * 收尾 = 没有悬着的 toolCall。末尾是 toolResult 或 user 则安全；
 * 若最后一个条目是 assistant 且带 toolCall，说明结果还没回来，
 * 折掉会让 toolResult 变成孤儿（pi 会直接报错）。
 */
function isTurnComplete(branch: SessionEntry[], turn: Turn): boolean {
  for (let i = turn.end - 1; i >= turn.start; i--) {
    const entry = branch[i];
    if (entry?.type !== "message") continue;
    const role = entry.message.role;
    if (role === "toolResult" || role === "user") return true;
    if (entry.message.role !== "assistant") continue;
    return !entry.message.content.some((block) => block.type === "toolCall");
  }
  return false;
}

/** 取一轮里的 user 原话，切分时给模型看的就是这段 */
function firstUserText(branch: SessionEntry[], turn: Turn): string {
  for (let i = turn.start; i < turn.end; i++) {
    const entry = branch[i];
    if (entry?.type !== "message" || entry.message.role !== "user") continue;
    return messageText(entry.message).trim();
  }
  return "";
}

/** 消息正文的纯文本，忽略思考块与图片 */
function messageText(message: unknown): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block === null || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
  }
  return parts.join("\n");
}

export function summaryContent(record: FoldRecord): Array<{ type: "text"; text: string }> {
  const text = buildSummaryHeader(record.blockId, record.entryIds.length, record.summary, record.topic);
  return [{ type: "text", text }];
}

/** 保留完整元数据。合并时直接覆盖原头，只清除其他仍可见的旧头。 */
export function buildDrafts(records: FoldRecord[], old: FoldRecord[]): SessionBoundaryDraft[] {
  const entries: SessionBoundaryDraft[] = [];
  for (const record of records) {
    const targetId = record.headEntryId;
    entries.push({ type: "context_edit", targetId, replacement: { content: summaryContent(record) } });
    const removed = record.merged ? old.map((r) => r.headEntryId) : record.entryIds;
    for (const id of removed) {
      if (id !== targetId) entries.push({ type: "context_edit", targetId: id, replacement: null });
    }
    entries.push({ type: "custom", customType: "fold-record", data: record });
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
  return plans;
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
  return cursor === candidates.turns.length + 1 ? sorted : fallbackBatches(candidates, 3);
}
