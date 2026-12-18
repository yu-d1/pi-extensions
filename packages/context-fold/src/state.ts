import type { ProjectedSessionEntry, SessionEntry } from "@earendil-works/pi-coding-agent";

export interface FoldRecord {
  blockId: string;
  entryIds: string[];
  headEntryId: string;
  summary: string;
  topic?: string;
  tokensBefore: number;
  tokensAfter: number;
  createdAt: number;
  merged?: boolean;
}

export interface FoldState {
  records: Map<string, FoldRecord>;
  nextSeq: number;
  lastFoldTokens: number;
  baselinePending: boolean;
  tokenScale: number;
  /** 控制器同时作为任务身份，旧任务不得修改新任务的状态。 */
  task?: AbortController;
  pending?: FoldRecord[];
  batchTotal: number;
  batchDone: number;
  failures: number;
  lastError?: string;
}

export function createState(): FoldState {
  return {
    records: new Map(),
    nextSeq: 1,
    lastFoldTokens: 0,
    baselinePending: false,
    tokenScale: 0,
    task: undefined,
    pending: undefined,
    batchTotal: 0,
    batchDone: 0,
    failures: 0,
    lastError: undefined,
  };
}

export function cancelWork(state: FoldState): void {
  const task = state.task;
  state.task = undefined;
  state.pending = undefined;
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
  };
}

/** 编号取整条分支的最大值，生效记录只认投影中最后一次编辑后的摘要头。 */
export function rebuildFromBranch(state: FoldState, branch: SessionEntry[], projection: ProjectedSessionEntry[]): void {
  const latest = new Map<string, FoldRecord>();
  const positions = new Map<string, number>();
  for (const [i, entry] of branch.entries()) {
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
    if (!first.startsWith("[历史摘要 " + record.blockId + " ·")) continue;
    if (record.merged) {
      record.entryIds.sort((a, b) => (positions.get(a) ?? Infinity) - (positions.get(b) ?? Infinity));
    }
    active.set(record.blockId, record);
  }
  state.records = active;
}

export function foldedEntryIds(state: FoldState, branch: SessionEntry[]): Set<string> {
  const ids = new Set<string>();
  for (const record of state.records.values()) {
    for (const id of record.entryIds) ids.add(id);
  }
  for (const entry of branch) {
    if (entry.type === "context_edit") ids.add(entry.targetId);
  }
  return ids;
}

/** 投影按历史位置排列，不能用块编号或 merged 推测时间。 */
export function sortedRecords(state: FoldState): FoldRecord[] {
  return [...state.records.values()];
}

/** 请求预览期间新旧编号都可显式召回，all 只返回一份历史。 */
export function recallRecords(state: FoldState): FoldRecord[] {
  const pending = state.pending ?? [];
  return pending.some((r) => r.merged) ? pending : [...sortedRecords(state), ...pending];
}
