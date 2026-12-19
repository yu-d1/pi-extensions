import type { ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import { body, inspect, measureUsage, size } from "./archive.js";
import type { Budgets } from "./config.js";
import type { Candidates } from "./fold.js";
import type { FoldState } from "./state.js";

/** 给最短摘要、标题和原文入口预留的本地估算量，避免对已达下限的单块反复发请求。 */
export const MIN_HISTORY_BLOCK = 40;

export type Trigger = "budget" | "pressure" | "manual";

/** 历史区只折叠完整问答；正在处理的用户需求及残缺工具链受保护。 */
export function planFold(
  projection: ProjectedSessionEntry[], state: FoldState, budgets: Budgets, trigger: Trigger,
) {
  const view = inspect(projection, state);
  const { turns, visible } = view;
  const usage = measureUsage(view, state);
  const scale = state.tokenScale || 1;
  const complete = turns.filter((t) => t.answer && !t.protected);
  const selected = new Set<string>();
  const candidates: Candidates = { turns: [], totalTokens: 0 };
  const historyOverflow = usage.history * scale > budgets.history;
  let remainingProcess = usage.process;
  if (historyOverflow || trigger !== "budget") {
    // 问答折叠时，它所带的归档索引也会消失，只在保留该问答时计入。
    const attached = complete.map((turn) => turn.memory.reduce(
      (sum, r) => sum + (r.kind === "archive" ? r.tokensAfter : 0), 0));
    const fixed = usage.summaries + usage.indexes - attached.reduce((sum, n) => sum + n, 0);
    const target = Math.max(0, budgets.low(budgets.history) - fixed * scale);
    let cut = complete.length;
    let kept = 0;
    while (cut > 0) {
      const turn = complete[cut - 1];
      const pair = (size(turn.user) + turn.answerTokens) * scale;
      const next = pair + attached[cut - 1] * scale;
      // 给合并摘要留出最小空间。最新完整问答单独超过低水位时，尽量不拆掉它。
      if (kept + next > target && (kept > 0 || pair + MIN_HISTORY_BLOCK * scale > budgets.history)) break;
      const process = turn.groups.reduce((n, g) => n + g.tokens, 0);
      if (trigger === "pressure" && next + process * scale > budgets.work + budgets.history) break;
      kept += next;
      cut--;
    }
    if (trigger === "manual" && !cut && complete.length) cut = 1;
    const positions = new Map(visible.map((e, i) => [e.id, i]));
    for (const turn of complete.slice(0, cut)) {
      remainingProcess -= turn.groups.reduce((sum, g) => sum + g.tokens, 0);
      const ids = [turn.user.id, ...turn.groups.flatMap((g) => g.entries.map((e) => e.id)),
        ...turn.memory.map((r) => r.headEntryId), turn.answer!.id];
      ids.sort((a, b) => positions.get(a)! - positions.get(b)!);
      const tokens = ids.reduce((n, id) => n + size(visible[positions.get(id)!]), 0);
      candidates.turns.push({ index: candidates.turns.length + 1, entryIds: ids, userText: body(turn.user), tokens });
      candidates.totalTokens += tokens;
      for (const id of ids) selected.add(id);
    }
  }

  // 工作记忆独立回落。仍要保留的回答和用户原话不参与工作记忆合并。
  const rest = usage.records.filter((r) => !selected.has(r.headEntryId));
  const work = rest.filter((r) => r.kind === "work");
  let workTotal = (remainingProcess + work.reduce((sum, r) => sum + r.tokensAfter, 0)) * scale;
  const expired = new Set<string>();
  if (workTotal > budgets.work || state.rebalanceWork) {
    for (const record of work) {
      if (workTotal <= budgets.low(budgets.work)) break;
      expired.add(record.headEntryId);
      workTotal -= record.tokensAfter * scale;
    }
  }
  const history = rest.filter((r) => r.kind !== "work" || expired.has(r.headEntryId));
  // 即使旧摘要本身未超限，它与留下的完整问答相加后也可能需要合并。
  const canShrink = history.length > 1 || history.some((r) => r.tokensAfter > MIN_HISTORY_BLOCK);
  const consolidate = expired.size > 0 || (historyOverflow && !candidates.turns.length && canShrink) ||
    (candidates.turns.length > 0 && history.filter((r) => !r.kind).length > 1);
  const reason = trigger === "manual" ? "手动折叠" : trigger === "pressure" ? "运行期保护" :
    historyOverflow ? "历史区超出预算" : "工作区记忆回落";
  return { candidates, view, history, consolidate, historyOverflow, reason };
}
