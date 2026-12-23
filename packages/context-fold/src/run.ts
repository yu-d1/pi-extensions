import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { measureUsage } from "./archive.js";
import { atSafetyLimit, canFoldWindow, effectiveBudgets, effectiveFoldAt, MAX_CONCURRENCY, type FoldConfig } from "./config.js";
import { correctedContextEstimate } from "./estimate.js";
import { fallbackBatches, normalizeBatches, toFoldRange, type BatchPlan } from "./fold.js";
import { MIN_HISTORY_BLOCK, planFold, type Trigger } from "./plan.js";
import { reserveBlockIds, sortedRecords, type FoldModelUsage, type FoldRecord, type FoldState } from "./state.js";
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
  const { candidates, view, usage, history, consolidate, historyOverflow, reason } = planFold(projection, state, budgets, trigger);
  const { visible } = view;
  if (!candidates.turns.length && !consolidate) return false;
  const scale = state.tokenScale || 1;
  let budgetPlan: string | undefined;
  if (trigger === "budget") {
    const raw = candidates.totalTokens + history.reduce((sum, record) => sum + record.tokensAfter, 0);
    if ((raw - MIN_HISTORY_BLOCK) * scale < budgets.minFold) return false;
  }

  const task = new AbortController();
  state.task = task;
  const signal = task.signal;
  const active = () => state.task === task && !signal.aborted;
  const tally = state.summaryUsage;
  const options = { config, signal, reasoning, scale, onUsage: (usage: FoldModelUsage) => {
    tally.responses++;
    tally.input += usage.input;
    tally.cacheRead += usage.cacheRead;
    tally.cacheWrite += usage.cacheWrite;
    tally.output += usage.output;
  } };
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
        let plans = fallbackBatches(candidates, trigger === "budget" ? 1 : 3);
        if (trigger !== "budget" && candidates.turns.length > 1) {
          try {
            plans = normalizeBatches(candidates, await splitCandidates(ctx, { ...options, candidates }));
          } catch {
            // 切分失败按连续轮次均分。
          }
        }
        if (!active()) return;
        batches = fitBatches(ctx, options, visible, candidates, plans);
      }
      const skipped = candidates.turns.length - batches.reduce((sum, b) => sum + b.to - b.from + 1, 0);
      const skipNotice = skipped ? skipped + " 轮超过全部摘要模型的输入窗口，已保留原文" : undefined;
      if (skipped && !batches.length && !consolidate) {
        state.lastError = skipNotice;
        return;
      }
      if (trigger === "budget") {
        // 窗口改变后可处理的批次也会改变，不能沿用上次跳过某轮时的低收益判定。
        budgetPlan = JSON.stringify([budgets.history, budgets.low(budgets.history), budgets.minFold,
          batches, candidates.turns.map((turn) => turn.entryIds), history.map((record) => record.blockId)]);
        if (budgetPlan === state.lastSmallBudgetPlan) return;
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
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
      if (!active()) return;
      // 各批只替换自己的目标，按原位置保留成功批次，失败批次原文不动。
      const records = fresh.filter(Boolean);
      // 按成功批次重新投影。未成功的问答仍在原处，不能给合并摘要重复分配它们的空间。
      const projected = measureUsage(view, state, records);
      const promoted = history.filter((r) => r.kind === "work");
      const total = projected.history + promoted.reduce((sum, r) => sum + r.tokensAfter, 0);
      const high = Math.floor(budgets.history / options.scale);
      const low = Math.floor(budgets.low(budgets.history) / options.scale);
      // 不能把异常轮次两侧的独立摘要合成一块，避免后面的内容被移到异常轮之前。
      const complete = records.length === batches.length && (!skipped || !batches.length);
      const retained = projected.users + projected.answers;
      const target = low - retained >= MIN_HISTORY_BLOCK ? low : high;
      const overflow = total > high || (historyOverflow && total > target);
      // 普通历史整理已回落时不再额外发合并请求；部分失败也不截短成功批次。
      const merge = !complete ? [] : overflow ? [...history, ...records] :
        consolidate && trigger !== "budget" ? [...history] : promoted;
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
      if (records.length && budgetPlan) {
        const after = measureUsage(view, state, records);
        if ((usage.total - after.total) * scale < budgets.minFold) {
          if (!errors.length) state.lastSmallBudgetPlan = budgetPlan;
          records.length = 0;
        }
      }
      if (records.length) {
        state.lastSmallBudgetPlan = undefined;
        const ids = reserveBlockIds(state, records.length);
        state.pending = records.map((record, i) => assignBlockId({ ...record, reason }, ids[i]));
      }
      state.failures = records.length === 0 && errors.length ? state.failures + 1 : 0;
      state.lastError = errors[0] ?? skipNotice;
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

/** 所有常规自动折叠都由总上下文触发，分区只决定折哪些内容。 */
export function automaticTrigger(ctx: ExtensionContext, state: FoldState, config: FoldConfig): Exclude<Trigger, "manual"> | undefined {
  if (!config.enabled) return;
  const usage = ctx.getContextUsage();
  const window = usage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
  if (window <= 0 || !canFoldWindow(config, window)) return;
  const corrected = correctedContextEstimate(ctx, { scale: state.tokenScale || 1, fixed: state.tokenFixed }, window);
  const tokens = corrected?.tokens ?? usage?.tokens;
  if (tokens == null) return;
  if (atSafetyLimit(tokens, window, config)) return "pressure";
  if (tokens > effectiveFoldAt(config, window)) return "budget";
}
