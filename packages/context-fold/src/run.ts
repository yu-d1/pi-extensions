import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { measureUsage } from "./archive.js";
import { atSafetyLimit, canFoldWindow, effectiveBudgets, effectiveFoldAt, MAX_CONCURRENCY, type FoldConfig } from "./config.js";
import { fallbackBatches, normalizeBatches, toFoldRange, type BatchPlan } from "./fold.js";
import { MIN_HISTORY_BLOCK, planFold, type Trigger } from "./plan.js";
import { reserveBlockIds, sortedRecords, type FoldRecord, type FoldState } from "./state.js";
import { assignBlockId, fitBatches, mergeSummaries, splitCandidates, summarizeRange } from "./summarize.js";

export const MAX_FAILURES = 3;

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 300);
}

/** 自动、手动共用任务和取消信号。每个异步返回点都以当前任务为准。 */
export function startSummarize(
  ctx: ExtensionContext,
  state: FoldState,
  config: FoldConfig,
  onChange: () => void,
  trigger: Trigger,
  reasoning?: string,
): boolean {
  if (!config.enabled || state.task || state.pending) return false;
  const window = ctx.getContextUsage()?.contextWindow ?? ctx.model?.contextWindow ?? 0;
  if (!canFoldWindow(config, window)) return false;
  const budgets = effectiveBudgets(config, window);
  const projection = ctx.sessionManager.buildSessionProjection().entries;
  const { candidates, view, history, consolidate, historyOverflow, reason } = planFold(projection, state, budgets, trigger);
  const { visible } = view;
  state.rebalanceWork = false;
  if (!candidates.turns.length && !consolidate) return false;

  const task = new AbortController();
  state.task = task;
  const signal = task.signal;
  const active = () => state.task === task && !signal.aborted;
  const options = { config, signal, reasoning, scale: state.tokenScale || 1 };
  const branch = ctx.sessionManager.getBranch();
  const positions = new Map(branch.map((entry, i) => [entry.id, i]));
  const old = new Map(sortedRecords(state).map((r) => [r.headEntryId, r]));
  const order = (a: string, b: string) => (positions.get(a) ?? Infinity) - (positions.get(b) ?? Infinity);
  const originals = (ids: string[]) => [...new Set(ids)].sort(order);
  state.batchDone = state.batchTotal = 0;

  void (async () => {
    const errors: string[] = [];
    const fresh: FoldRecord[] = [];
    try {
      let batches: BatchPlan[] = [];
      if (candidates.turns.length) {
        let plans = fallbackBatches(candidates, 3);
        if (candidates.turns.length > 1) {
          try {
            plans = normalizeBatches(candidates, await splitCandidates(ctx, { ...options, candidates }));
          } catch {
            // 切分失败按连续轮次均分。
          }
        }
        if (!active()) return;
        batches = fitBatches(ctx, options, visible, candidates, plans);
      }
      state.batchTotal = batches.length + Number(consolidate);
      onChange();
      const jobs = batches.map((batch, i) => async () => {
        const range = toFoldRange(candidates, batch);
        if (!range) throw new Error("切分结果未覆盖有效消息");
        const record = await summarizeRange(ctx, {
          ...options, blockId: "b999", branch: visible, range, topic: batch.topic,
        });
        // 模型读到的是精简投影，召回链必须穿透每一层工作记忆。
        const targets = range.entryIds;
        const entryIds = originals(targets.flatMap((id) => old.get(id)?.entryIds ?? [id]));
        if (entryIds.some((id) => !positions.has(id))) throw new Error("归档原文不在当前分支，保留当前问答");
        let tokensBefore = record.tokensBefore;
        for (const id of targets) {
          const previous = old.get(id);
          if (previous) tokensBefore += previous.tokensBefore - previous.tokensAfter;
        }
        fresh[i] = assignBlockId({ ...record, targets, entryIds, tokensBefore }, record.blockId);
      });

      let cursor = 0;
      const parallel = config.batchMode === "parallel";
      const concurrency = parallel ? Math.min(MAX_CONCURRENCY, config.batchConcurrency) : 1;
      const worker = async () => {
        while (active() && cursor < jobs.length) {
          const index = cursor++;
          try {
            await jobs[index]();
          } catch (error) {
            if (!active()) return;
            errors.push("第 " + (index + 1) + " 批：" + errorText(error));
          }
          if (!active()) return;
          state.batchDone++;
          onChange();
          if (!parallel && errors.length) break;
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
      if (!active()) return;
      // 仅保留从头开始的连续成功批次，防止某批失败后在历史中间留洞导致后续时间线错乱。
      const records: FoldRecord[] = [];
      for (let i = 0; i < batches.length; i++) {
        if (!fresh[i]) break;
        records.push(fresh[i]);
      }
      // 按成功批次重新投影。未成功的问答仍在原处，不能给合并摘要重复分配它们的空间。
      const projected = measureUsage(view, state, records);
      const promoted = history.reduce((sum, r) => sum + (r.kind === "work" ? r.tokensAfter : 0), 0);
      const total = projected.history + promoted;
      const high = Math.floor(budgets.history / options.scale);
      const low = Math.floor(budgets.low(budgets.history) / options.scale);
      const complete = records.length === batches.length;
      const retained = projected.users + projected.answers;
      const target = low - retained >= MIN_HISTORY_BLOCK ? low : high;
      const overflow = total > high || (historyOverflow && total > target);
      // 部分失败不因未处理的原文过大而截短已成功的摘要。
      const merge = !complete ? [] : overflow ? [...history, ...records] : consolidate ? [...history] : [];
      if (merge.length) {
        state.batchTotal = batches.length + 1;
        onChange();
        merge.sort((a, b) => order(a.headEntryId, b.headEntryId));
        const targets = merge.flatMap((r) => r.targets ?? [r.headEntryId]);
        const entryIds = originals(merge.flatMap((r) => r.entryIds));
        if (entryIds.some((id) => !positions.has(id))) throw new Error("旧块不在当前分支，暂不合并");
        const outside = total - merge.reduce((sum, r) => sum + r.tokensAfter, 0);
        // 最新完整问答可能独自跨过低水位，此时优先保留它，使用上限内的剩余空间。
        const allowance = low - outside;
        const budget = allowance >= MIN_HISTORY_BLOCK ? allowance : Math.max(MIN_HISTORY_BLOCK, high - outside);
        try {
          // 单个短工作摘录转入历史只需换索引，不让模型重写成更长的摘要。
          const single = merge.length === 1 ? merge[0] : undefined;
          if (single?.kind === "work" && single.tokensAfter <= budget) {
            records.unshift({ ...single, kind: "archive", targets, createdAt: Date.now() });
          } else {
            const merged = await mergeSummaries(ctx, {
              ...options, records: merge, blockId: "b999", entryIds, budget,
            });
            if (!active()) return;
            if (overflow) records.length = 0;
            records.unshift({ ...merged, targets });
          }
        } catch (error) {
          if (!active()) return;
          errors.push("合并：" + errorText(error));
          // 合并失败保留原有记忆，已成功的独立批次仍可使用。
        }
        state.batchDone++;
      }
      if (records.length) {
        const ids = reserveBlockIds(state, records.length);
        state.pending = records.map((record, i) => assignBlockId({ ...record, reason }, ids[i]));
      }
      state.failures = records.length === 0 && errors.length ? state.failures + 1 : 0;
      state.lastError = errors[0];
    } catch (error) {
      if (!active()) return;
      state.failures++;
      state.lastError = errorText(error);
    } finally {
      if (active()) {
        state.task = undefined;
        state.batchTotal = state.batchDone = 0;
        onChange();
      }
    }
  })();
  return true;
}

export function underPressure(ctx: ExtensionContext, state: FoldState, config: FoldConfig): boolean {
  const usage = ctx.getContextUsage();
  if (!config.enabled || usage?.tokens == null || usage.contextWindow <= 0 || !canFoldWindow(config, usage.contextWindow)) return false;
  if (atSafetyLimit(usage.tokens, usage.contextWindow, config)) return true;
  const budgets = effectiveBudgets(config, usage.contextWindow);
  return usage.tokens >= effectiveFoldAt(config, usage.contextWindow) &&
    usage.tokens - state.lastFoldTokens >= budgets.minGrowth;
}
