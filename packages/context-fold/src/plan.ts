import type { ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import { body, eligibleGroups, inspect, isFoldableTurn, measureUsage, size } from "./archive.js";
import type { Budgets } from "./config.js";
import { summaryContent, type Candidates } from "./fold.js";
import { sortedRecords, type FoldRecord, type FoldState } from "./state.js";
import { estimateTokensFromSummary } from "./tokens.js";

/** 给最短摘要、标题和原文入口预留的本地估算量，避免对已达下限的单块反复发请求。 */
export const MIN_HISTORY_BLOCK = 40;

export type Trigger = "budget" | "pressure" | "manual";

/** 历史区折叠已完成或已被覆盖的旧轮；正在处理的末轮及受保护轮不折叠。 */
export function planFold(
  projection: ProjectedSessionEntry[], state: FoldState, budgets: Budgets, trigger: Trigger,
  pending: FoldRecord[] = [],
) {
  const view = inspect(projection, state);
  const { turns, visible } = view;
  const usage = measureUsage(view, state, pending);
  const scale = state.tokenScale || 1;
  const foldable = turns.filter(isFoldableTurn);
  const selected = new Set<string>();
  const candidates: Candidates = { turns: [], totalTokens: 0 };
  const historyOverflow = usage.history * scale > budgets.history;
  let remainingProcess = usage.process;
  const positions = new Map(visible.map((e, i) => [e.id, i]));

  if (historyOverflow || trigger !== "budget") {
    // 轮次折叠时，它所带的归档索引也会消失，只在保留该轮次时计入。
    const attached = foldable.map((turn) => turn.memory.reduce(
      (sum, r) => sum + (r.kind === "archive" && !usage.replaced.has(r.headEntryId) ? r.tokensAfter : 0), 0));
    const fixed = usage.summaries + usage.indexes - attached.reduce((sum, n) => sum + n, 0);
    const target = Math.max(0, budgets.low(budgets.history) - fixed * scale);
    let cut = foldable.length;
    let kept = 0;
    while (cut > 0) {
      const turn = foldable[cut - 1];
      const pair = (size(turn.user) + turn.extraTokens + turn.answerTokens + turn.residualTokens) * scale;
      const next = pair + attached[cut - 1] * scale;
      // 给合并摘要留出最小空间。最新可保留轮单独超过低水位时，尽量不拆掉它。
      if (kept + next > target && (kept > 0 || pair + MIN_HISTORY_BLOCK * scale > budgets.history)) break;
      const process = eligibleGroups(turn).reduce((n, g) => n + (usage.replaced.has(g.entries[0].id) ? 0 : g.tokens), 0);
      if (trigger === "pressure" && next + process * scale > budgets.work + budgets.history) break;
      kept += next;
      cut--;
    }
    if (trigger === "manual" && !cut && foldable.length) cut = 1;
    const chosen = new Set(foldable.slice(0, cut));
    let segment = 0;
    for (const turn of turns) {
      if (!chosen.has(turn)) {
        segment++;
        continue;
      }
      remainingProcess -= eligibleGroups(turn).reduce((sum, g) =>
        sum + (usage.replaced.has(g.entries[0].id) ? 0 : g.tokens), 0);
      const rawIds = new Set([...turn.entries.map((e) => e.id), ...turn.memory.map((r) => r.headEntryId)]);
      const ids = [...rawIds].filter((id) => positions.has(id)).sort((a, b) => positions.get(a)! - positions.get(b)!);
      if (!ids.length) continue;
      const tokens = ids.reduce((n, id) => n + size(visible[positions.get(id)!]), 0);
      candidates.turns.push({
        index: candidates.turns.length + 1, entryIds: ids, userText: body(turn.user), tokens, segment,
      });
      candidates.totalTokens += tokens;
      for (const id of ids) selected.add(id);
    }
  }

  // 第一条未折叠且非记录头的可见消息构成屏障；其后的折叠块禁止被跨轮合并吸到会话开头。
  const recordHeads = new Set(sortedRecords(state).map((r) => r.headEntryId));
  let barrierPos = Infinity;
  for (let i = 0; i < visible.length; i++) {
    const id = visible[i].id;
    if (!selected.has(id) && !recordHeads.has(id)) {
      barrierPos = i;
      break;
    }
  }

  // 工作记忆独立回落；保留轮次内部的超限工作记忆只原地降级为纯索引，不跨越屏障搬移。
  const committed = sortedRecords(state).filter((r) => !selected.has(r.headEntryId) && !usage.replaced.has(r.headEntryId));
  const work = committed.filter((r) => r.kind === "work");
  let workTotal = (Math.max(0, remainingProcess) + work.reduce((sum, r) => sum + r.tokensAfter, 0) +
    pending.reduce((sum, r) => sum + (r.kind === "work" && !selected.has(r.headEntryId) ? r.tokensAfter : 0), 0)) * scale;
  const expired = new Set<string>();
  if (workTotal > budgets.work) {
    for (const record of work) {
      if (workTotal <= budgets.low(budgets.work)) break;
      expired.add(record.headEntryId);
      workTotal -= record.tokensAfter * scale;
    }
  }
  const isPrefix = (r: FoldRecord) => (positions.get(r.headEntryId) ?? Infinity) < barrierPos;
  const history = committed.filter((r) => isPrefix(r) && (r.kind !== "work" || expired.has(r.headEntryId)));
  const demoted: FoldRecord[] = [];
  for (const r of committed) {
    if (!isPrefix(r) && r.kind === "work" && expired.has(r.headEntryId)) {
      const moved: FoldRecord = {
        ...r, kind: "archive", summary: "", targets: [r.headEntryId], reason: "工作区超出预算",
      };
      moved.tokensAfter = estimateTokensFromSummary(summaryContent(moved)[0].text);
      demoted.push(moved);
    }
  }
  const prefixExpired = history.some((r) => r.kind === "work");
  const canShrink = history.length > 1 || history.some((r) => r.tokensAfter > MIN_HISTORY_BLOCK);
  const consolidate = prefixExpired || (historyOverflow && !candidates.turns.length && canShrink) ||
    (candidates.turns.length > 0 && history.length > 1);
  const reason = trigger === "manual" ? "手动折叠" : trigger === "pressure" ? "窗口保底保护" : "总上下文超出阈值";
  return { candidates, view, usage, history, demoted, barrierPos, consolidate, historyOverflow, reason };
}
