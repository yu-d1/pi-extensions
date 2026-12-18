import { estimateTokens } from "@earendil-works/pi-coding-agent";
import type { ProjectedSessionEntry, SessionEntry } from "@earendil-works/pi-coding-agent";

export function estimateTokensFromSummary(summary: string): number {
  return estimateTokens({ role: "user", content: summary, timestamp: 0 } as Parameters<typeof estimateTokens>[0]);
}

const MIN_SCALE = 0.5;
const MAX_SCALE = 4;

/** 仅使用最后一次未失效的真实用量；折叠/上下文编辑后必须等待新响应。 */
export function computeTokenScale(
  entries: readonly ProjectedSessionEntry[],
  branch: readonly SessionEntry[],
): number | undefined {
  const indexById = new Map(branch.map((entry, index) => [entry.id, index]));
  for (let pos = entries.length - 1; pos >= 0; pos--) {
    const { sourceEntry, messages } = entries[pos];
    const sourceIndex = indexById.get(sourceEntry.id);
    if (sourceIndex === undefined) continue;
    // 该响应之后任何上下文改写都会改变投影，旧 usage 不再与当前估算对应。
    if (branch.slice(sourceIndex + 1).some((e) => e.type === "context_edit" || e.type === "compaction")) {
      return undefined;
    }
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message.role !== "assistant" || message.stopReason === "error" || message.stopReason === "aborted") continue;
      const usage = message.usage;
      if (!usage) continue;
      const real = usage.totalTokens || (usage.input || 0) + (usage.output || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0);
      if (real <= 0) continue;
      const before = sourceEntry.type === "message" ? messages.slice(0, i + 1) : [];
      const visible = entries.slice(0, pos).flatMap((e) => e.messages).concat(before);
      const estimated = visible.reduce((sum, m) => sum + (m.role === "system" ? 0 : estimateTokens(m as Parameters<typeof estimateTokens>[0])), 0);
      if (estimated <= 0) return undefined;
      const ratio = real / estimated;
      // 单次响应可能因系统提示、工具定义产生固定偏差，限制校正幅度。
      return Number.isFinite(ratio) ? Math.min(MAX_SCALE, Math.max(MIN_SCALE, ratio)) : undefined;
    }
  }
  return undefined;
}
