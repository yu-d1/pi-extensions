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

const SPLIT_MIN_TURNS = 3;
const SPLIT_MIN_TOKENS = 24_000;

/** 自动、手动共用任务和取消信号。每个异步返回点都以当前任务为准。 */
export function startSummarize(
  ctx: ExtensionContext,
  state: FoldState,
  config: FoldConfig,
  onChange: () => void,
  trigger: Trigger,
  reasoning?: string,
): boolean {
  const hasPendingSummary = state.pending?.some((r) => !r.kind);
  if (!config.enabled || state.task || hasPendingSummary) return false;
  const window = ctx.getContextUsage()?.contextWindow ?? ctx.model?.contextWindow ?? 0;
  if (!canFoldWindow(config, window)) return false;
  const budgets = effectiveBudgets(config, window);
  const projection = ctx.sessionManager.buildSessionProjection().entries;
  const {
    candidates, view, usage, history, demoted, barrierPos, consolidate, historyOverflow, reason,
  } = planFold(projection, state, budgets, trigger, state.pending);
  const { visible } = view;
  if (!candidates.turns.length && !consolidate && !demoted.length) return false;
  const scale = state.tokenScale || 1;
  let budgetPlan: string | undefined;
  if (trigger === "budget" && !demoted.length) {
    const raw = candidates.totalTokens + history.reduce((sum, record) => sum + record.tokensAfter, 0);
    if ((raw - MIN_HISTORY_BLOCK) * scale < budgets.minFold) return false;
  }
  if (!candidates.turns.length && !consolidate && demoted.length) {
    const replacedHeads = new Set(demoted.map((r) => r.headEntryId));
    state.pending = [...(state.pending ?? []).filter((r) => !replacedHeads.has(r.headEntryId)), ...demoted];
    onChange();
    return true;
  }

  const task = new AbortController();
  state.task = task;
  state.taskTargets = new Set([
    ...candidates.turns.flatMap((t) => t.entryIds),
    ...history.map((r) => r.headEntryId),
    ...demoted.map((r) => r.headEntryId),
  ]);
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
  const visiblePos = new Map(visible.map((entry, i) => [entry.id, i]));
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
        const shouldSplit = candidates.turns.length > 1 &&
          (trigger !== "budget" || (candidates.turns.length >= SPLIT_MIN_TURNS && candidates.totalTokens * scale >= SPLIT_MIN_TOKENS));
        let plans = fallbackBatches(candidates, shouldSplit ? Math.min(3, candidates.turns.length) : 1);
        if (shouldSplit) {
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
      if (skipped && !batches.length && !consolidate && !demoted.length) {
        state.lastError = skipNotice;
        return;
      }
      if (trigger === "budget" && !demoted.length) {
        // 窗口改变后可处理的批次也会改变，不能沿用上次跳过某轮时的低收益判定。
        budgetPlan = JSON.stringify([budgets.history, budgets.low(budgets.history), budgets.minFold,
          batches, candidates.turns.map((turn) => turn.entryIds), history.map((record) => record.blockId)]);
        if (budgetPlan === state.lastSmallBudgetPlan) return;
      }
      state.batchTotal = 0;
      const firstCandidatePos = candidates.turns.length
        ? Math.min(...candidates.turns.map((t) => visiblePos.get(t.entryIds[0]) ?? Infinity))
        : Infinity;
      const earlyBarrierPos = Math.min(barrierPos, firstCandidatePos);
      const sortedHistory = [...history].sort((a, b) => order(a.headEntryId, b.headEntryId));
      const leadingHistory = sortedHistory.filter((r) => (visiblePos.get(r.headEntryId) ?? Infinity) < earlyBarrierPos);
      const trailingHistory = sortedHistory.filter((r) => (visiblePos.get(r.headEntryId) ?? Infinity) >= earlyBarrierPos);

      const leadingExpired = leadingHistory.some((r) => r.kind === "work");
      const leadingCanShrink = leadingHistory.length > 1 || leadingHistory.some((r) => r.tokensAfter > MIN_HISTORY_BLOCK);
      const shouldEarlyMerge = leadingHistory.length > 0 && (
        leadingExpired ||
        (batches.length > 0 && leadingHistory.length > 1) ||
        (!batches.length && (historyOverflow || trigger !== "budget") && leadingCanShrink)
      );
      const earlyMerge = shouldEarlyMerge ? leadingHistory : [];

      const high = Math.floor(budgets.history / options.scale);
      const low = Math.floor(budgets.low(budgets.history) / options.scale);
      const batchEntryIds = [...new Set(batches.flatMap((b) => toFoldRange(candidates, b)?.entryIds ?? []))];
      const baseline = measureUsage(view, state, [
        ...(state.pending ?? []),
        ...demoted,
        ...(batchEntryIds.length ? [{
          blockId: "b0", headEntryId: batchEntryIds[0], entryIds: batchEntryIds,
          targets: batchEntryIds, summary: "", tokensBefore: 0, tokensAfter: 0, createdAt: 0,
        }] : []),
      ]);
      const fixedHistory = Math.max(0, baseline.history - earlyMerge.reduce((sum, r) => sum + r.tokensAfter, 0));
      const slots = batches.length + (earlyMerge.length ? 1 : 0);
      const lowPool = low - fixedHistory;
      const pool = lowPool >= MIN_HISTORY_BLOCK * Math.max(1, slots)
        ? lowPool
        : Math.max(MIN_HISTORY_BLOCK * Math.max(1, slots), high - fixedHistory);
      const earlyBudget = Math.max(MIN_HISTORY_BLOCK, batches.length ? Math.floor(pool / Math.max(1, slots)) : pool);
      const perBatchMaxTokens = batches.length
        ? Math.max(400, Math.floor((pool * options.scale) / Math.max(1, slots)))
        : undefined;

      let earlyMerged: FoldRecord | undefined;
      const jobs: Array<{ label: string; isMerge?: boolean; run: () => Promise<void> }> = [];

      // 位于首条候选轮次之前的旧历史块无越界风险，与新批次摘要放入同一并发池同时请求。
      if (earlyMerge.length) {
        const targets = earlyMerge.flatMap((r) => r.targets ?? [r.headEntryId]);
        const entryIds = originals(earlyMerge.flatMap((r) => r.entryIds));
        if (entryIds.some((id) => !positions.has(id))) throw new Error("旧块不在当前分支，暂不合并");
        const single = earlyMerge.length === 1 ? earlyMerge[0] : undefined;
        const hasMaterial = earlyMerge.some((r) => Boolean(r.summary));
        if (single?.kind === "work" && single.tokensAfter <= earlyBudget && single.summary.length >= 30) {
          earlyMerged = { ...single, kind: undefined, targets, createdAt: Date.now() };
        } else if (single?.kind === "work" && single.tokensAfter <= MIN_HISTORY_BLOCK) {
          earlyMerged = { ...single, kind: "archive", summary: "", targets, reason: "工作区超出预算", createdAt: Date.now() };
        } else if (!hasMaterial && earlyMerge.length > 1) {
          const merged = await mergeSummaries(ctx, {
            ...options, records: earlyMerge, blockId: "b999", entryIds, budget: earlyBudget,
          });
          earlyMerged = assignBlockId({ ...merged, targets }, merged.blockId);
        } else if (earlyMerge.length > 1 || (single && single.tokensAfter > MIN_HISTORY_BLOCK)) {
          jobs.push({
            label: "合并",
            isMerge: true,
            run: async () => {
              const merged = await mergeSummaries(ctx, {
                ...options, records: earlyMerge, blockId: "b999", entryIds, budget: earlyBudget,
              });
              earlyMerged = assignBlockId({ ...merged, targets }, merged.blockId);
            },
          });
        }
      }

      batches.forEach((batch, i) => {
        jobs.push({
          label: "第 " + (i + 1) + " 批",
          run: async () => {
            const range = toFoldRange(candidates, batch);
            if (!range) throw new Error("切分结果未覆盖有效消息");
            const record = await summarizeRange(ctx, {
              ...options, blockId: "b999", branch: visible, range, topic: batch.topic, maxTokens: perBatchMaxTokens,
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
          },
        });
      });

      state.batchTotal = jobs.length;
      onChange();

      let cursor = 0;
      const parallel = config.batchMode === "parallel";
      const concurrency = parallel ? Math.min(MAX_CONCURRENCY, config.batchConcurrency) : 1;
      const worker = async () => {
        while (active() && cursor < jobs.length) {
          const job = jobs[cursor++];
          try {
            await job.run();
          } catch (error) {
            if (!active()) return;
            const msg = errorText(error);
            if (!job.isMerge || !msg.includes("摘要未节省空间")) errors.push(job.label + "：" + msg);
          }
          if (!active()) return;
          state.batchDone++;
          onChange();
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
      if (!active()) return;

      // 各批只替换自己的目标，按原位置保留成功批次，失败批次原文不动。
      const batchRecords = fresh.filter(Boolean);
      const records: FoldRecord[] = [...(earlyMerged ? [earlyMerged] : []), ...batchRecords];
      const isPrefixRecord = (r: FoldRecord) => (visiblePos.get(r.headEntryId) ?? Infinity) < barrierPos;
      const prefixBatchCount = batches.filter((b) => {
        const range = toFoldRange(candidates, b);
        return range ? (visiblePos.get(range.headEntryId) ?? Infinity) < barrierPos : false;
      }).length;
      const prefixTurnsCount = candidates.turns.filter((t) => (visiblePos.get(t.entryIds[0]) ?? Infinity) < barrierPos).length;
      const prefixCoveredTurns = batches.reduce((sum, b) => {
        const range = toFoldRange(candidates, b);
        return range && (visiblePos.get(range.headEntryId) ?? Infinity) < barrierPos ? sum + b.to - b.from + 1 : sum;
      }, 0);
      const prefixRecords = batchRecords.filter(isPrefixRecord);
      const suffixRecords = batchRecords.filter((r) => !isPrefixRecord(r));
      const prefixComplete = prefixRecords.length === prefixBatchCount &&
        (prefixCoveredTurns === prefixTurnsCount || !prefixBatchCount);

      // 仅当并发完成后仍超出历史区上限，或存在夹在候选轮次之后的未合并旧块时，才执行兜底合并。
      const activeHistory = [...(earlyMerged ? [earlyMerged] : leadingHistory), ...trailingHistory];
      const unmergedPromoted = activeHistory.filter((r) => r.kind === "work");
      const projected = measureUsage(view, state, [...(state.pending ?? []), ...records, ...demoted]);
      const total = projected.history + unmergedPromoted.reduce((sum, r) => sum + r.tokensAfter, 0);
      const retained = projected.users + projected.answers;
      const target = low - retained >= MIN_HISTORY_BLOCK ? low : high;
      const overflow = total > high || (historyOverflow && total > target);
      const canFallbackOverflow = overflow && (prefixRecords.length > 0 || trailingHistory.length > 0 || !earlyMerged);
      const lateMerge = !prefixComplete ? [] : canFallbackOverflow ? [...activeHistory, ...prefixRecords] :
        consolidate && trigger !== "budget" && trailingHistory.length > 0 ? [...activeHistory] : unmergedPromoted;

      if (lateMerge.length) {
        state.batchTotal = jobs.length + 1;
        onChange();
        lateMerge.sort((a, b) => order(a.headEntryId, b.headEntryId));
        const targets = lateMerge.flatMap((r) => r.targets ?? [r.headEntryId]);
        const entryIds = originals(lateMerge.flatMap((r) => r.entryIds));
        if (entryIds.some((id) => !positions.has(id))) throw new Error("旧块不在当前分支，暂不合并");
        const outside = total - lateMerge.reduce((sum, r) => sum + r.tokensAfter, 0);
        const allowance = low - outside;
        const budget = allowance >= MIN_HISTORY_BLOCK ? allowance : Math.max(MIN_HISTORY_BLOCK, high - outside);
        try {
          const single = lateMerge.length === 1 ? lateMerge[0] : undefined;
          const mergedSet = new Set(lateMerge);
          const replaceMerged = (nextRecord: FoldRecord) => {
            const kept = canFallbackOverflow ? suffixRecords : records.filter((r) => !mergedSet.has(r));
            records.length = 0;
            records.push(nextRecord, ...kept);
            records.sort((a, b) => order(a.headEntryId, b.headEntryId));
          };
          if (single?.kind === "work" && single.tokensAfter <= budget && single.summary.length >= 30) {
            replaceMerged({ ...single, kind: undefined, targets, createdAt: Date.now() });
          } else if (single?.kind === "work" && single.tokensAfter <= MIN_HISTORY_BLOCK) {
            replaceMerged({ ...single, kind: "archive", summary: "", targets, reason: "工作区超出预算", createdAt: Date.now() });
          } else if (lateMerge.length > 1 || (single && single.tokensAfter > MIN_HISTORY_BLOCK)) {
            const merged = await mergeSummaries(ctx, {
              ...options, records: lateMerge, blockId: "b999", entryIds, budget,
            });
            if (!active()) return;
            replaceMerged(assignBlockId({ ...merged, targets }, merged.blockId));
          }
        } catch (error) {
          if (!active()) return;
          const msg = errorText(error);
          if (!msg.includes("摘要未节省空间")) errors.push("合并：" + msg);
        }
        state.batchDone++;
      }
      const combined = [...records, ...demoted];
      if (combined.length && budgetPlan) {
        const after = measureUsage(view, state, [...(state.pending ?? []), ...combined]);
        if ((usage.total - after.total) * scale < budgets.minFold) {
          if (!errors.length) state.lastSmallBudgetPlan = budgetPlan;
          combined.length = 0;
        }
      }
      if (combined.length) {
        const nowVisible = new Set(
          ctx.sessionManager.buildSessionProjection().entries.filter((e) => e.messages.length).map((e) => e.sourceEntry.id),
        );
        const valid = combined.filter((r) => (r.targets ?? r.entryIds).every((id) => nowVisible.has(id)));
        if (valid.length) {
          state.lastSmallBudgetPlan = undefined;
          const freshCount = valid.filter((r) => r.blockId === "b999").length;
          const ids = reserveBlockIds(state, freshCount);
          let seqIdx = 0;
          const finalized = valid.map((record) => record.blockId === "b999"
            ? assignBlockId({ ...record, reason: record.reason ?? reason }, ids[seqIdx++])
            : assignBlockId({ ...record, reason: record.reason ?? reason }, record.blockId));
          const covered = new Set(finalized.flatMap((r) => [...r.entryIds, ...(r.targets ?? [])]));
          const keptPending = (state.pending ?? []).filter((r) =>
            !r.entryIds.some((id) => covered.has(id)) && !(r.targets ?? []).some((id) => covered.has(id)));
          state.pending = [...keptPending, ...finalized];
        }
      }
      state.failures = records.length === 0 && !demoted.length && errors.length ? state.failures + 1 : 0;
      state.lastError = errors[0] ?? skipNotice;
    } catch (error) {
      if (!active()) return;
      state.failures++;
      state.lastError = errorText(error);
    } finally {
      if (active()) {
        state.task = undefined;
        state.taskTargets = undefined;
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
