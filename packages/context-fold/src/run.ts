import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { atSafetyLimit, canFoldWindow, effectiveFoldAt, MAX_CONCURRENCY, type FoldConfig } from "./config.js";
import { fallbackBatches, normalizeBatches, pickRange, toFoldRange, type BatchPlan } from "./fold.js";
import { foldedEntryIds, reserveBlockIds, sortedRecords, type FoldRecord, type FoldState } from "./state.js";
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
  reasoning?: string,
): boolean {
  if (!config.enabled || state.task || state.pending) return false;
  const branch = ctx.sessionManager.getBranch();
  const context = ctx.sessionManager.buildContextEntries();
  const { candidates } = pickRange(context, {
    config,
    foldAtTokens: effectiveFoldAt(config, ctx.getContextUsage()?.contextWindow ?? 0),
    folded: foldedEntryIds(state, context),
    tokenScale: state.tokenScale,
  });
  if (!candidates) return false;

  const task = new AbortController();
  state.task = task;
  const signal = task.signal;
  const active = () => state.task === task && !signal.aborted;
  const options = { config, signal, reasoning, scale: state.tokenScale > 0 ? state.tokenScale : 1 };
  const old = sortedRecords(state);
  state.batchDone = state.batchTotal = 0;

  void (async () => {
    const errors: string[] = [];
    const fresh: FoldRecord[] = [];
    let merged: FoldRecord | undefined;
    try {
      let plans: BatchPlan[];
      try {
        plans = normalizeBatches(candidates, await splitCandidates(ctx, { ...options, candidates }));
      } catch {
        plans = fallbackBatches(candidates, 3);
      }
      if (!active()) return;
      const batches = fitBatches(ctx, options, branch, candidates, plans);
      const willMerge = old.length > 1;
      state.batchTotal = batches.length + (willMerge ? 1 : 0);
      onChange();

      const jobs = batches.map((batch, i) => async () => {
        const range = toFoldRange(candidates, batch);
        if (!range) throw new Error("切分结果未覆盖有效消息");
        fresh[i] = await summarizeRange(ctx, {
          ...options, blockId: "b999", branch, range, topic: batch.topic,
        });
      });
      if (willMerge) {
        jobs.push(async () => {
          const covered = new Set(old.flatMap((r) => r.entryIds));
          const entryIds = branch.filter((e) => covered.has(e.id)).map((e) => e.id);
          if (entryIds.length !== covered.size) throw new Error("旧块不在当前分支，暂不合并");
          merged = await mergeSummaries(ctx, {
            ...options, records: old, blockId: "b999", entryIds,
          });
        });
      }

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
            errors.push((willMerge && index === batches.length ? "合并" : "第 " + (index + 1) + " 批") + "：" + errorText(error));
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
      // 不为无连续成果的一轮改写旧历史；合并失败时原有块仍然有效。确认提交后再分配连续编号。
      if (records.length) {
        const ids = reserveBlockIds(state, records.length + (merged ? 1 : 0));
        const finalized = records.map((r, i) => assignBlockId(r, ids[i]));
        state.pending = merged
          ? [assignBlockId(merged, ids[records.length]), ...finalized]
          : finalized;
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

export function shouldFold(ctx: ExtensionContext, state: FoldState, config: FoldConfig): boolean {
  if (!config.enabled || state.task || state.pending || state.failures >= MAX_FAILURES) return false;
  const usage = ctx.getContextUsage();
  if (usage?.tokens == null || usage.contextWindow <= 0 || !canFoldWindow(config, usage.contextWindow)) return false;
  if (atSafetyLimit(usage.tokens, usage.contextWindow, config)) return true;
  return usage.tokens >= effectiveFoldAt(config, usage.contextWindow) &&
    usage.tokens - state.lastFoldTokens >= config.minGrowth;
}
