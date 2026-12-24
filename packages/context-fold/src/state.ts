import type { ProjectedSessionEntry, SessionEntry } from "@earendil-works/pi-coding-agent";

export interface FoldRecord {
  blockId: string;
  entryIds: string[];
  headEntryId: string;
  summary: string;
  topic?: string;
  reason?: string;
  tokensBefore: number;
  tokensAfter: number;
  createdAt: number;
  merged?: boolean;
  /** 旧版本记录未标记类型，均为历史摘要。 */
  kind?: "work" | "archive";
  /** 待写入时只编辑这些可见条目，entryIds 则始终指向所有原文。 */
  targets?: string[];
}

export interface FoldChange {
  reason: string;
  before: number;
  after: number;
}

export interface FoldModelUsage {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

export interface FoldState {
  records: Map<string, FoldRecord>;
  nextSeq: number;
  lastChange?: FoldChange;
  /** 净节省未达门槛的历史计划，材料不变时不重复调用摘要模型。 */
  lastSmallBudgetPlan?: string;
  tokenScale: number;
  /** 系统提示与工具定义的固定开销（校正后的 token），由两次真实用量拟合 */
  tokenFixed: number;
  /** 控制器同时作为任务身份，旧任务不得修改新任务的状态。 */
  task?: AbortController;
  /** 当前后台摘要锁定的可见条目集合，近期无交集的本地归档不中断后台任务。 */
  taskTargets?: Set<string>;
  /** 本地归档落盘后仍需紧接着启动后台历史摘要的触发原因。 */
  deferredTrigger?: "budget" | "pressure";
  pending?: FoldRecord[];
  summaryUsage: FoldModelUsage & { responses: number };
  awaitingUsageAfterFold: boolean;
  usageAfterFold?: FoldModelUsage;
  batchTotal: number;
  batchDone: number;
  failures: number;
  lastError?: string;
}

export function createState(): FoldState {
  return {
    records: new Map(),
    nextSeq: 1,
    lastChange: undefined,
    lastSmallBudgetPlan: undefined,
    tokenScale: 0,
    tokenFixed: 0,
    task: undefined,
    taskTargets: undefined,
    deferredTrigger: undefined,
    pending: undefined,
    summaryUsage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, responses: 0 },
    awaitingUsageAfterFold: false,
    usageAfterFold: undefined,
    batchTotal: 0,
    batchDone: 0,
    failures: 0,
    lastError: undefined,
  };
}

export function cancelWork(state: FoldState, keepPending = false): void {
  const task = state.task;
  state.task = undefined;
  state.taskTargets = undefined;
  if (!keepPending) state.pending = undefined;
  state.batchTotal = state.batchDone = 0;
  task?.abort();
}

export function resetState(state: FoldState): void {
  cancelWork(state);
  Object.assign(state, createState());
}

export function reserveBlockIds(state: FoldState, count: number): string[] {
  return Array.from({ length: count }, () => "b" + state.nextSeq++);
}

function readRecord(data: unknown): FoldRecord | undefined {
  if (!data || typeof data !== "object") return;
  const d = data as Partial<FoldRecord>;
  if (typeof d.blockId !== "string" || !/^b\d+$/.test(d.blockId) || !Array.isArray(d.entryIds)) return;
  const ids = d.entryIds.filter((id) => typeof id === "string");
  if (!ids.length || typeof d.summary !== "string") return;
  return {
    blockId: d.blockId,
    entryIds: ids,
    headEntryId: typeof d.headEntryId === "string" ? d.headEntryId : ids[0],
    summary: d.summary,
    topic: typeof d.topic === "string" ? d.topic : undefined,
    tokensBefore: typeof d.tokensBefore === "number" ? d.tokensBefore : 0,
    tokensAfter: typeof d.tokensAfter === "number" ? d.tokensAfter : 0,
    createdAt: typeof d.createdAt === "number" ? d.createdAt : 0,
    merged: d.merged === true,
    kind: d.kind === "work" || d.kind === "archive" ? d.kind : undefined,
  };
}

/** 编号取整条分支的最大值，生效记录只认投影中最后一次编辑后的摘要头。 */
export function rebuildFromBranch(state: FoldState, branch: SessionEntry[], projection: ProjectedSessionEntry[]): void {
  const latest = new Map<string, FoldRecord>();
  const positions = new Map<string, number>();
  state.lastChange = undefined;
  for (const [i, entry] of branch.entries()) {
    if (entry.type === "custom" && entry.customType === "fold-stats") {
      const change = entry.data as Partial<FoldChange> | undefined;
      if (typeof change?.reason === "string" && typeof change.before === "number" && typeof change.after === "number") {
        state.lastChange = { reason: change.reason, before: change.before, after: change.after };
      }
    }
    positions.set(entry.id, i);
    if (entry.type !== "custom" || entry.customType !== "fold-record") continue;
    const record = readRecord(entry.data);
    if (!record) continue;
    const seq = Number(record.blockId.slice(1));
    if (Number.isSafeInteger(seq)) state.nextSeq = Math.max(state.nextSeq, seq + 1);
    // 兼容未保存 merged 标记、复用旧头条目的会话。
    if (latest.has(record.headEntryId)) record.merged = true;
    latest.set(record.headEntryId, record);
  }
  const active = new Map<string, FoldRecord>();
  for (const { sourceEntry, messages } of projection) {
    const record = latest.get(sourceEntry.id);
    if (!record || !messages.length) continue;
    const head = messages[0];
    if (head.role !== "user" && head.role !== "assistant" && head.role !== "toolResult") continue;
    const content = head.content;
    const first = typeof content === "string" ? content : content[0]?.type === "text" ? content[0].text : "";
    if (!isFoldHeader(first, record.blockId)) continue;
    if (record.merged) {
      record.entryIds.sort((a, b) => (positions.get(a) ?? Infinity) - (positions.get(b) ?? Infinity));
    }
    active.set(record.blockId, record);
  }
  state.records = active;
}

export function isFoldHeader(text: string, blockId: string): boolean {
  return new RegExp("^\\[(?:历史摘要|工作记忆|过程归档|context-fold)\\s+" + blockId + "\\b").test(text);
}

export function recordLabel(record: FoldRecord): string {
  return record.kind === "work" ? "工作记忆" : record.kind === "archive" ? "过程归档" : "历史摘要";
}

/** 投影按历史位置排列，不能用块编号或 merged 推测时间。 */
export function sortedRecords(state: FoldState): FoldRecord[] {
  return [...state.records.values()];
}

/** 请求预览期间新旧编号都可显式召回，all 只返回一份历史。 */
export function recallRecords(state: FoldState): FoldRecord[] {
  const pending = state.pending ?? [];
  const replaced = new Set(pending.flatMap((r) => r.targets ?? r.entryIds));
  return [...sortedRecords(state).filter((r) => !replaced.has(r.headEntryId)), ...pending];
}
