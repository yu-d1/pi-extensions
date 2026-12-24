import { estimateTokens } from "@earendil-works/pi-coding-agent";
import type { ProjectedSessionEntry, SessionBoundaryDraft, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { effectiveBudgets, type FoldConfig } from "./config.js";
import { cleanAssistant } from "./context.js";
import { summaryContent } from "./fold.js";
import { reserveBlockIds, sortedRecords, type FoldRecord, type FoldState } from "./state.js";
import { estimateTokensFromSummary } from "./tokens.js";

type Entry = SessionMessageEntry;
export type AssistantContent = Extract<Entry["message"], { role: "assistant" }>["content"];
const MAX_WORK_NOTES_CHARS = 2_400;

interface Group {
  entries: Entry[];
  tokens: number;
  /** 异常消息两侧的工具组不能合成同一块。 */
  segment: number;
}

export interface Turn {
  user: Entry;
  /** 末条助手回复正常 stop 且无工具调用时存在；已覆盖旧轮无 answer 也可整轮折叠。 */
  answer?: Entry;
  /** 后面已有用户消息（包括被历史摘要替换的用户消息），不再是当前执行现场。 */
  superseded: boolean;
  answerTokens: number;
  groups: Group[];
  /** 该轮内归属折叠管理的可见原始条目（不含已丢弃条目与记录头，按投影顺序）。 */
  entries: Entry[];
  /** 用户 !cmd 等非工具调用条目的估算。 */
  extraTokens: number;
  /** 无最终 answer 的已结束旧轮或剥离异常调用后残留回复的估算。 */
  residualTokens: number;
  memory: FoldRecord[];
  protected: boolean;
}

export function isFoldableTurn(turn: Turn): boolean {
  return !turn.protected && (Boolean(turn.answer) || turn.superseded);
}

export function body(entry: Entry): string {
  const m = entry.message;
  if (m.role === "bashExecution") return [m.command, m.output].filter(Boolean).join("\n");
  if (m.role !== "user" && m.role !== "assistant" && m.role !== "toolResult") return "";
  return typeof m.content === "string" ? m.content :
    m.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
}

export function size(entry: Entry): number {
  return estimateTokens(entry.message as Parameters<typeof estimateTokens>[0]);
}

/** 从实际投影读取，不能把其他插件删掉的内容重新交给模型。 */
export function inspect(projection: ProjectedSessionEntry[], state: FoldState) {
  const records = new Map(sortedRecords(state).map((r) => [r.headEntryId, r]));
  const edited = new Set<string>();
  const answers = new Set<string>();
  for (const { sourceEntry: e } of projection) {
    if (e.type === "context_edit") {
      edited.add(e.targetId);
      answers.delete(e.targetId);
    }
    if (e.type === "custom" && e.customType === "fold-answer" && typeof e.data === "string") answers.add(e.data);
  }
  const turns: Turn[] = [];
  const visible: Entry[] = [];
  const discarded = new Set<string>();
  const repaired = new Map<string, AssistantContent>();
  const repairedSizes = new Map<string, number>();
  let turn: Turn | undefined;
  let process: Entry[] = [];
  let turnRaw: Entry[] = [];
  let bashEntries: Entry[] = [];

  function finish(superseded: boolean) {
    if (!turn) return;
    turn.superseded = superseded;
    const last = process[process.length - 1];
    const m = last?.message;
    const answer = m?.role === "assistant" && m.stopReason === "stop" &&
      !m.content.some((p) => p.type === "toolCall") && body(last).trim() ? process.pop() : undefined;

    // 只能清理已有后续用户消息的旧轮；含有效正文的助手消息仅剥离未配对 toolCall。
    const discardGroup = (start: number, end: number) => {
      if (!superseded || turn?.protected) return;
      for (let j = start; j < end; j++) {
        const item = process[j];
        if (j === start && item.message.role === "assistant") {
          const kept = item.message.content.filter((p) => p.type !== "toolCall");
          if (kept.some((p) => p.type === "text" && p.text.trim().length > 0)) {
            repaired.set(item.id, kept);
            repairedSizes.set(item.id, estimateTokens({ ...item.message, content: kept } as Parameters<typeof estimateTokens>[0]));
            continue;
          }
        }
        discarded.add(item.id);
      }
    };
    let segment = 0;
    for (let i = 0; i < process.length;) {
      const start = i;
      const first = process[i++].message;
      if (first.role !== "assistant") {
        discardGroup(start, i);
        segment++;
        continue;
      }
      const calls = first.content.flatMap((p) => p.type === "toolCall" ? [p.id] : []);
      const pending = new Set(calls);
      while (pending.size && i < process.length) {
        const result = process[i].message;
        if (result.role !== "toolResult" || !pending.delete(result.toolCallId)) break;
        i++;
      }
      // 不跨助手消息寻找结果。下一条独立调用仍可作为新段的开始。
      // 同一并发组内编号必须唯一。不同组可能复用编号，不能因此删除配对完整的组。
      const next = process[i]?.message;
      if (pending.size || calls.length !== i - start - 1 ||
          (next?.role === "toolResult" && calls.includes(next.toolCallId))) {
        discardGroup(start, i);
        segment++;
        continue;
      }
      const entries = process.slice(start, i);
      turn.groups.push({ entries, segment, tokens: entries.reduce((sum, e) => sum + size(e), 0) });
    }
    if (segment > 0 && !superseded) {
      // 当前轮仍可能收到结果，受保护不折叠。
      turn.protected = true;
    } else if (answer) {
      turn.answer = answer;
      turn.answerTokens = estimateTokensFromSummary(body(answer));
    }
    turn.entries = [turn.user, ...turnRaw.filter((e) => !discarded.has(e.id))];
    turn.extraTokens = bashEntries.reduce((sum, e) => sum + size(e), 0);
    if (!turn.protected && (Boolean(turn.answer) || turn.superseded)) {
      const groupedIds = new Set(eligibleGroups(turn).flatMap((g) => g.entries.map((e) => e.id)));
      const bashIds = new Set(bashEntries.map((e) => e.id));
      let residual = 0;
      for (const e of turn.entries) {
        if (e.id === turn.user.id || e.id === turn.answer?.id || groupedIds.has(e.id) || bashIds.has(e.id)) continue;
        residual += repairedSizes.get(e.id) ?? size(e);
      }
      turn.residualTokens = residual;
    }
    process = [];
    turnRaw = [];
    bashEntries = [];
  }

  for (const { sourceEntry, messages } of projection) {
    if (sourceEntry.type !== "message") continue;
    const m = messages[0];
    const isBash = m?.role === "bashExecution" && !m.excludeFromContext;
    if (!m || (m.role !== "user" && m.role !== "assistant" && m.role !== "toolResult" && !isBash)) continue;
    const record = records.get(sourceEntry.id);
    // 旧会话的异常回显不要再被 notes 摘录进下一批工作记忆。
    const message = !record && m.role === "assistant" ? cleanAssistant(m) : m;
    const entry: Entry = { ...sourceEntry, message };
    visible.push(entry);
    if (record) {
      if (m.role === "user") {
        finish(true);
        turn = undefined;
      } else if (record.kind) turn?.memory.push(record);
      continue;
    }
    if (m.role === "user") {
      finish(true);
      turn = {
        user: entry, superseded: false, answerTokens: 0, groups: [],
        entries: [], extraTokens: 0, residualTokens: 0, memory: [], protected: false,
      };
      turns.push(turn);
    } else if (turn) {
      turnRaw.push(entry);
      if (isBash) bashEntries.push(entry);
      else process.push(entry);
    }
    if (turn && edited.has(entry.id) && !answers.has(entry.id)) turn.protected = true;
  }
  finish(false);
  return { turns, visible, discarded, repaired, repairedSizes };
}

export type View = ReturnType<typeof inspect>;

export function eligibleGroups(turn: Turn): Group[] {
  if (turn.protected || (!turn.answer && !turn.superseded)) return [];
  return turn.answer ? turn.groups : turn.groups.filter((group) => group.entries.length > 1);
}

/** 统一按当前可见投影计量。返回未校正的估算，比较预算时只乘一次系数。 */
export function measureUsage(
  view: View, state: FoldState, pending: FoldRecord[] = [], stripped = new Set<string>(),
  discarded?: ReadonlySet<string>, repaired?: ReadonlyMap<string, AssistantContent>,
) {
  const replaced = new Set(pending.flatMap((r) => r.targets ?? r.entryIds));
  if (discarded) for (const id of discarded) replaced.add(id);
  const records = [...sortedRecords(state).filter((r) => !replaced.has(r.headEntryId)), ...pending];
  const heads = new Set(records.map((r) => r.headEntryId));
  let memory = 0, summaries = 0, indexes = 0;
  for (const r of records) {
    if (r.kind === "work") memory += r.tokensAfter;
    else if (r.kind === "archive") indexes += r.tokensAfter;
    else summaries += r.tokensAfter;
  }
  let users = 0, answers = 0, process = 0, interrupted = 0, removed = 0;
  for (const turn of view.turns) {
    if (replaced.has(turn.user.id)) continue;
    if (isFoldableTurn(turn)) {
      users += size(turn.user) + turn.extraTokens;
      answers += turn.answerTokens + turn.residualTokens;
      if (turn.answer && stripped.has(turn.answer.id)) {
        removed += Math.max(0, size(turn.answer) - turn.answerTokens);
      }
    }
    for (const group of eligibleGroups(turn)) {
      if (replaced.has(group.entries[0].id)) continue;
      process += group.tokens;
      if (!turn.answer) interrupted += group.tokens;
    }
  }
  if (repaired && repaired.size) {
    for (const entry of view.visible) {
      if (replaced.has(entry.id) || heads.has(entry.id) || !repaired.has(entry.id)) continue;
      const keptSize = view.repairedSizes.get(entry.id);
      if (keptSize !== undefined) removed += Math.max(0, size(entry) - keptSize);
    }
  }
  // 当前轮、受保护轮和未剥离的思考不消耗可折叠历史区的预算。
  const raw = view.visible.reduce((sum, entry) =>
    sum + (replaced.has(entry.id) || heads.has(entry.id) ? 0 : size(entry)), 0);
  const live = Math.max(0, raw - users - answers - process - removed);
  const history = users + answers + summaries + indexes;
  const work = memory + process;
  return { records, replaced, memory, summaries, indexes, users, answers, process, interrupted,
    live, history, work, total: live + history + work };
}

function clip(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? line.slice(0, max) + "…" : line;
}

/** 不凭「已完成」等回复措辞猜测整个开发任务结束。仅信任明确的任务快照。 */
function taskStatus(groups: Group[]) {
  for (let i = groups.length - 1; i >= 0; i--) {
    for (const { message } of [...groups[i].entries].reverse()) {
      if (message.role !== "toolResult" || message.toolName !== "todo" || message.isError) continue;
      const details = message.details as { tasks?: { status: string; subject: string }[]; error?: unknown } | undefined;
      if (details?.error || !Array.isArray(details?.tasks)) continue;
      const tasks = details.tasks.filter((t) => t && typeof t.subject === "string" && t.status !== "deleted");
      if (!tasks.length) continue;
      const open = tasks.filter((t) => t.status !== "completed");
      return open.length ? "待处理：" + clip(open.map((t) => t.subject).join("；"), 600) : "任务清单已完成";
    }
  }
  return "";
}

/** 只摘取可验证的现场信息，不把思考、整段参数、源代码或成功的读取结果抄入记忆。 */
function notes(groups: Group[], chars: number): string {
  const facts = new Set<string>();
  const files = new Set<string>();
  const progress = new Set<string>();
  const evidence = new Set<string>();
  for (const group of groups) {
    const [call, ...results] = group.entries;
    if (call.message.role !== "assistant") continue;
    const detail = clip(body(call), 200);
    if (detail) progress.add(detail);
    for (const part of call.message.content) {
      if (part.type !== "toolCall") continue;
      const result = results.find((e) => e.message.role === "toolResult" && e.message.toolCallId === part.id);
      if (!result || result.message.role !== "toolResult") continue;
      const args = part.arguments;
      const path = args?.path ?? args?.file_path;
      const name = part.name + (typeof path === "string" ? " " + clip(path, 180) : "");
      if (result.message.isError) facts.add(name + " 失败：" + clip(body(result).slice(-400), 400));
      else if (part.name === "ask_user_question") facts.add("用户选择：" + clip(body(result), 600));
      else if (part.name === "todo") continue;
      else if (part.name === "edit" || part.name === "write") facts.add("已修改：" + name);
      else if (typeof path === "string") files.add(name);
      else if (part.name === "bash" || part.name === "powershell") {
        evidence.add(name + " 结果片段：" + clip(body(result).slice(-200), 200));
      } else files.add(name);
    }
  }
  const lines = [...[...facts].reverse(), ...[...progress].reverse(), ...[...files].reverse(), ...[...evidence].reverse()];
  return lines.join("\n").slice(0, chars);
}

/**
 * 本地归档不等待模型。
 *
 * 运行期只压缩早期已配对的工具组，最后一组留给下一次推理；
 * 达到总上下文阈值后，按工作区的回落目标保留最近原文，跳过放不下的组。
 */
export function planArchive(
  projection: ProjectedSessionEntry[], state: FoldState, config: FoldConfig, window: number,
  phase: "running" | "pressure" | "settled" | "manual", pending: FoldRecord[] = [],
  view = inspect(projection, state),
): { answers: SessionBoundaryDraft[]; records: FoldRecord[] } {
  const answers: SessionBoundaryDraft[] = [];
  const records: FoldRecord[] = [];
  if (!config.enabled || (phase === "settled" && config.archiveMode === "off")) return { answers, records };
  const usage = measureUsage(view, state, pending);
  const excluded = new Set(usage.replaced);
  if (state.taskTargets) for (const id of state.taskTargets) excluded.add(id);
  const budgets = effectiveBudgets(config, window);
  const scale = state.tokenScale || 1;
  const settled = phase === "settled";
  const smart = phase !== "manual" && config.archiveMode === "smart" && budgets.work > 0;
  if (settled && (smart ? usage.work : usage.process) * scale <= budgets.work) {
    return { answers, records };
  }
  const planned: { active: boolean; eligible: Group[] }[] = [];
  for (const turn of view.turns) {
    if (turn.protected || excluded.has(turn.user.id)) continue;
    // 用户中途停止或插入新需求时不一定有最终回答。只保护仍有可能继续的末轮，
    // 更早的完整工具组可归档，保留用户指令及失败/中断的末条响应。
    const active = !turn.answer && !turn.superseded;
    if (active && phase !== "running" && phase !== "pressure") continue;
    if (!active && config.archiveMode === "off" && phase === "running") continue;
    const answer = turn.answer?.message;
    if (settled && turn.answer && !excluded.has(turn.answer.id) && answer?.role === "assistant" && answer.content.some((p) => p.type === "thinking")) {
      answers.push({ type: "context_edit", targetId: turn.answer.id,
        replacement: { content: answer.content.filter((p) => p.type === "text") } });
      answers.push({ type: "custom", customType: "fold-answer", data: turn.answer.id });
    }
    const eligible = (active ? turn.groups : eligibleGroups(turn))
      .filter((group) => (!active || group.entries.length > 1) && !group.entries.some((e) => excluded.has(e.id)));
    for (let start = 0; start < eligible.length;) {
      let end = start + 1;
      while (end < eligible.length && eligible[end].segment === eligible[start].segment) end++;
      planned.push({ active, eligible: eligible.slice(start, end) });
      start = end;
    }
  }

  const target = Math.floor(budgets.low(budgets.work) / scale);
  // 先试排原文，再按新记忆的实际长度扣减余量。试排不占用正式块编号。
  const build = (reserve: number) => {
    const result: FoldRecord[] = [];
    let remaining = Math.max(0, target - usage.memory - reserve);
    const archived = new Map<Group[], Group[]>();
    for (let i = planned.length - 1; i >= 0; i--) {
      const { active, eligible } = planned[i];
      if (!smart && !active) {
        archived.set(eligible, eligible);
        continue;
      }
      const remove: Group[] = [];
      for (let j = eligible.length - 1; j >= 0; j--) {
        const group = eligible[j];
        // 运行中最新一组即使超预算也必须保留；结束后大组不阻断较早的小组。
        if (group.tokens <= remaining || (active && j === eligible.length - 1)) {
          remaining = Math.max(0, remaining - group.tokens);
        } else remove.push(group);
      }
      archived.set(eligible, remove.reverse());
    }
    for (const { active, eligible } of planned) {
      const groups = archived.get(eligible)!;
      if (!groups.length) continue;
      const before = groups.reduce((n, g) => n + g.tokens, 0);
      if (active && before * scale < budgets.minFold) continue;
      const ids = groups.flatMap((group) => group.entries.map((e) => e.id));
      const extract = (active || config.archiveMode !== "all") && budgets.work > 0;
      const status = extract ? taskStatus(groups) : "";
      const closed = !active && status === "任务清单已完成";
      const chars = Math.min(Math.max(0, target - 80) * 4, before * 2, closed ? 1_200 : MAX_WORK_NOTES_CHARS);
      const summary = extract ? [status, notes(groups, chars)].filter(Boolean).join("\n").slice(0, chars) : "";
      const record: FoldRecord = {
        blockId: "b" + (state.nextSeq + result.length), kind: summary && !closed ? "work" : "archive",
        headEntryId: ids[0], entryIds: ids, summary, tokensBefore: before, tokensAfter: 0, createdAt: Date.now(),
        reason: phase === "manual" ? "手动归档" : undefined,
      };
      record.tokensAfter = estimateTokensFromSummary(summaryContent(record)[0].text);
      if (record.tokensAfter < before) result.push(record);
    }
    return result;
  };

  let result = build(0);
  if (smart && result.length) {
    const projected = measureUsage(view, state, [...pending, ...result]);
    if (projected.work > target && projected.process > 0) {
      result = build(Math.max(0, projected.memory - usage.memory));
    }
  }
  if (!result.length) return { answers: [], records };
  const limitMemory = smart || phase === "manual";
  if (limitMemory) {
    // 先扣除必须保留的原文，所有新块从近到远共享剩余空间。放不下的只留可召回索引。
    const projected = measureUsage(view, state, [...pending, ...result]);
    let available = Math.max(0, target - projected.process);
    for (let i = result.length - 1; i >= 0; i--) {
      const record = result[i];
      if (record.kind !== "work") continue;
      if (record.tokensAfter <= available) {
        available -= record.tokensAfter;
      } else {
        record.kind = "archive";
        record.summary = "";
        record.tokensAfter = estimateTokensFromSummary(summaryContent(record)[0].text);
      }
    }
  }
  if ((settled || phase === "running") && result.reduce((sum, r) =>
    sum + r.tokensBefore - r.tokensAfter, 0) * scale < budgets.minFold) {
    return { answers: [], records };
  }
  if (limitMemory) {
    // 同一批把挤占回落空间的旧工作记忆原地降级为纯召回索引，原文与块号保持不变。
    let work = measureUsage(view, state, [...pending, ...result]).work;
    for (const record of sortedRecords(state)) {
      if (work <= target) break;
      if (record.kind !== "work" || excluded.has(record.headEntryId)) continue;
      const moved: FoldRecord = {
        ...record, kind: "archive", summary: "", targets: [record.headEntryId], reason: "工作区超出预算",
      };
      moved.tokensAfter = estimateTokensFromSummary(summaryContent(moved)[0].text);
      result.push(moved);
      work -= record.tokensAfter;
    }
  }
  reserveBlockIds(state, result.filter((record) => record.targets === undefined).length);
  return { answers, records: result };
}
