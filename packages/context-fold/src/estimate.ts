import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  estimateVisibleMessages, lastContextRewriteIndex, usageOf, type FoldCalibration,
} from "./tokens.js";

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

/**
 * 仅在宿主已经失效（最近一次上下文改写晚于最新真实用量）时返回校正估算。
 * 有真实用量时返回 undefined，交给宿主原值。
 */
export function correctedContextEstimate(
  ctx: ExtensionContext,
  calibration: FoldCalibration,
  window = ctx.getContextUsage()?.contextWindow ?? ctx.model?.contextWindow ?? 0,
): SharedContextEstimate | undefined {
  if (window <= 0) return undefined;
  const branch = ctx.sessionManager.getBranch();
  const lastEdit = lastContextRewriteIndex(branch);
  if (lastEdit < 0) return undefined;
  const indexById = new Map(branch.map((entry, index) => [entry.id, index]));
  const projection = ctx.sessionManager.buildSessionProjection().entries;
  for (const { sourceEntry, messages } of projection) {
    const index = indexById.get(sourceEntry.id);
    if (index === undefined || index <= lastEdit) continue;
    if (messages.some((m) => usageOf(m as Parameters<typeof usageOf>[0]) > 0)) return undefined;
  }
  const raw = estimateVisibleMessages(projection.flatMap((e) => e.messages));
  if (raw <= 0) return undefined;
  const tokens = Math.round(calibration.fixed + calibration.scale * raw);
  return { tokens, window };
}
