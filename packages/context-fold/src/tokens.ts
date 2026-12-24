import { estimateTokens } from "@earendil-works/pi-coding-agent";
import type { ProjectedSessionEntry, SessionEntry } from "@earendil-works/pi-coding-agent";

export function estimateTokensFromSummary(summary: string): number {
  return estimateTokens({ role: "user", content: summary, timestamp: 0 } as Parameters<typeof estimateTokens>[0]);
}

const MIN_SCALE = 0.5;
const MAX_SCALE = 4;
const MIN_GRADIENT_ESTIMATE = 2000;

export interface FoldCalibration {
  /** 消息内容估算的校正系数 */
  scale: number;
  /** 系统提示、工具定义等不随消息增长的固定开销（校正后的 token） */
  fixed: number;
}

export function usageOf(message: { role: string; stopReason?: string; usage?: {
  totalTokens?: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number;
} }): number {
  if (message.role !== "assistant" || message.stopReason === "error" || message.stopReason === "aborted") return 0;
  const usage = message.usage;
  if (!usage) return 0;
  return usage.totalTokens || (usage.input || 0) + (usage.output || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0);
}

export function lastContextRewriteIndex(branch: readonly SessionEntry[]): number {
  for (let i = branch.length - 1; i >= 0; i--) {
    if (branch[i].type === "context_edit" || branch[i].type === "compaction") return i;
  }
  return -1;
}

/** 与宿主退化估算口径一致：系统消息只计最新一条，其余全部累计。 */
export function estimateVisibleMessages(messages: readonly { role: string }[]): number {
  const system = messages.filter((m) => m.role === "system").at(-1);
  return messages.reduce((sum, m) => sum + (m.role === "system" && m !== system
    ? 0 : estimateTokens(m as Parameters<typeof estimateTokens>[0])), 0);
}

function visibleEstimate(entries: readonly ProjectedSessionEntry[], pos: number, upto: number): number {
  const { messages } = entries[pos];
  const before = entries[pos].sourceEntry.type === "message" ? messages.slice(0, upto + 1) : [];
  return estimateVisibleMessages(entries.slice(0, pos).flatMap((e) => e.messages).concat(before));
}

/** 仅使用最近一次上下文改写之后的真实用量；单样本时复用已有固定开销避免衰减归零。 */
export function computeCalibration(
  entries: readonly ProjectedSessionEntry[],
  branch: readonly SessionEntry[],
  priorFixed = 0,
): FoldCalibration | undefined {
  const indexById = new Map(branch.map((entry, index) => [entry.id, index]));
  const lastEdit = lastContextRewriteIndex(branch);
  const samples: { estimated: number; real: number }[] = [];
  for (let pos = entries.length - 1; pos >= 0 && samples.length < 2; pos--) {
    const { sourceEntry, messages } = entries[pos];
    const sourceIndex = indexById.get(sourceEntry.id);
    if (sourceIndex === undefined || sourceIndex <= lastEdit) continue;
    for (let i = messages.length - 1; i >= 0 && samples.length < 2; i--) {
      const real = usageOf(messages[i] as Parameters<typeof usageOf>[0]);
      if (real <= 0) continue;
      const estimated = visibleEstimate(entries, pos, i);
      if (estimated <= 0) break;
      samples.push({ estimated, real });
    }
  }
  if (!samples.length) return undefined;
  const latest = samples[0];
  const previous = samples[1];
  if (previous && latest.estimated - previous.estimated >= MIN_GRADIENT_ESTIMATE) {
    const slope = (latest.real - previous.real) / (latest.estimated - previous.estimated);
    // 两次响应之间新增内容的比值更接近真实内容系数，固定开销由差值扣除。
    if (Number.isFinite(slope) && slope > 0) {
      const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, slope));
      const fixed = latest.real - scale * latest.estimated;
      if (fixed >= 0 && fixed <= latest.real * 0.6) return { scale, fixed };
    }
  }
  const reusableFixed = priorFixed > 0 && priorFixed <= latest.real * 0.6 ? priorFixed : 0;
  const ratio = (latest.real - reusableFixed) / latest.estimated;
  if (!Number.isFinite(ratio) || ratio <= 0) return undefined;
  return { scale: Math.min(MAX_SCALE, Math.max(MIN_SCALE, ratio)), fixed: reusableFixed };
}

/** 仅使用最后一次未失效的真实用量；折叠/上下文编辑后必须等待新响应。 */
export function computeTokenScale(
  entries: readonly ProjectedSessionEntry[],
  branch: readonly SessionEntry[],
): number | undefined {
  return computeCalibration(entries, branch)?.scale;
}
