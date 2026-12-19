import { estimateTokens } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { FoldCalibration } from "./tokens.js";

/** 折叠后宿主退回字符估算时，由 context-fold 提供的校正值。 */
export interface SharedContextEstimate {
  tokens: number;
  window: number;
}

export type ContextEstimateProvider = (ctx: ExtensionContext) => SharedContextEstimate | undefined;

/**
 * 同一 pi 进程内 context-fold 与 token-stats 是两个独立扩展，无法直接引用。
 * 通过 globalThis 上按 Symbol 命名的注册表共享校正估算，不依赖加载顺序。
 */
const REGISTRY_KEY = Symbol.for("pi-extensions.context-usage");

interface Registry {
  providers: Set<ContextEstimateProvider>;
}

function registry(): Registry {
  const host = globalThis as Record<PropertyKey, unknown>;
  let value = host[REGISTRY_KEY] as Registry | undefined;
  if (!value) {
    value = { providers: new Set() };
    host[REGISTRY_KEY] = value;
  }
  return value;
}

export function publishContextEstimate(provider: ContextEstimateProvider): () => void {
  const { providers } = registry();
  providers.add(provider);
  return () => providers.delete(provider);
}

function usageTotal(message: { role: string; stopReason?: string; usage?: {
  totalTokens?: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number;
} }): number {
  if (message.role !== "assistant" || message.stopReason === "error" || message.stopReason === "aborted") return 0;
  const usage = message.usage;
  if (!usage) return 0;
  return usage.totalTokens || (usage.input || 0) + (usage.output || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0);
}

function isUsageSample(message: { role: string; stopReason?: string; usage?: {
  totalTokens?: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number;
} }): boolean {
  return usageTotal(message) > 0;
}

/**
 * 仅在宿主已经失效（最近一次上下文改写晚于最新真实用量）时返回校正估算。
 * 有真实用量时返回 undefined，交给宿主原值。
 */
export function correctedContextEstimate(
  ctx: ExtensionContext,
  calibration: FoldCalibration,
): SharedContextEstimate | undefined {
  const window = ctx.getContextUsage()?.contextWindow ?? ctx.model?.contextWindow ?? 0;
  if (window <= 0) return undefined;
  const branch = ctx.sessionManager.getBranch();
  let lastEdit = -1;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type === "context_edit" || entry.type === "compaction") { lastEdit = i; break; }
  }
  if (lastEdit < 0) return undefined;
  const indexById = new Map(branch.map((entry, index) => [entry.id, index]));
  const projection = ctx.sessionManager.buildSessionProjection().entries;
  let usageAfterEdit = false;
  for (const { sourceEntry, messages } of projection) {
    const index = indexById.get(sourceEntry.id);
    if (index === undefined || index <= lastEdit) continue;
    if (messages.some((m) => isUsageSample(m as Parameters<typeof isUsageSample>[0]))) usageAfterEdit = true;
  }
  if (usageAfterEdit) return undefined;
  // 与宿主 estimateProjectedContextTokens 的退化路径一致：系统消息只计一条，其余全部累计。
  const messages = projection.flatMap((e) => e.messages);
  const system = messages.filter((m) => m.role === "system").at(-1);
  let raw = 0;
  for (const message of messages) {
    if (message.role === "system" && message !== system) continue;
    raw += estimateTokens(message as Parameters<typeof estimateTokens>[0]);
  }
  if (raw <= 0) return undefined;
  const tokens = Math.round(calibration.fixed + calibration.scale * raw);
  return { tokens, window };
}
