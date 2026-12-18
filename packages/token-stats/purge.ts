import { createHash } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { refreshExistingReportLocked } from "./report";
import { atomicWrite, dayFiles, LOGS_DIR, RAW_DIR, recordDate, withStorageLock } from "./storage";

const HOURLY_DIR = join(LOGS_DIR, "hourly");
const DAILY_FILE = join(LOGS_DIR, "daily", "daily.jsonl");

export interface PurgeScope {
  from: string;
  to: string;
}

type Kind = "raw" | "hourly" | "daily";
interface Change {
  file: string;
  kind: Kind;
  dates: string[];
  bytes: number;
  digest: string;
  drop: boolean;
}

export interface PurgePlan {
  scope: PurgeScope;
  changes: Change[];
  rawFiles: string[];
  hourlyFiles: string[];
  dailyDates: string[];
  dropDailyFile: boolean;
  bytes: number;
  dates: string[];
}

export interface PurgeResult {
  removedFiles: number;
  removedDays: number;
  bytes: number;
  failures: string[];
}

/** 旧版 UTC 明细文件可能包含两个本地日期；逐行判断，保留未命中的原始字节和坏行。 */
function partition(file: string, kind: Kind, body: string, scope: PurgeScope) {
  const dates = new Set<string>();
  const matches = (date: string) => date >= scope.from && date <= scope.to;
  let kept = "";
  if (kind === "hourly") {
    const date = file.slice(-16, -6);
    if (!matches(date)) return null;
    dates.add(date);
  } else {
    for (const line of body.split(/(?<=\n)/)) {
      try {
        const row = JSON.parse(line);
        const date = kind === "raw" ? recordDate(row) : row.date;
        if (typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) && matches(date)) {
          dates.add(date);
          continue;
        }
      } catch { /* 无法确定日期的原文不得删除 */ }
      kept += line;
    }
    if (!dates.size) return null;
    if (!kept.trim()) kept = "";
  }
  const change: Change = {
    file, kind, dates: [...dates], drop: !kept,
    bytes: Buffer.byteLength(body) - Buffer.byteLength(kept),
    digest: createHash("sha256").update(body).digest("hex"),
  };
  return { change, kept };
}

async function inspect(scope: PurgeScope): Promise<PurgePlan> {
  const changes: Change[] = [];
  const add = async (file: string, kind: Kind) => {
    let body: string;
    try {
      body = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const part = partition(file, kind, body, scope);
    if (part) changes.push(part.change);
  };
  for (const name of await dayFiles(RAW_DIR)) await add(join(RAW_DIR, name), "raw");
  for (const name of await dayFiles(HOURLY_DIR)) await add(join(HOURLY_DIR, name), "hourly");
  await add(DAILY_FILE, "daily");
  const daily = changes.find(c => c.kind === "daily");
  return {
    scope, changes,
    rawFiles: changes.filter(c => c.kind === "raw").map(c => c.file),
    hourlyFiles: changes.filter(c => c.kind === "hourly").map(c => c.file),
    dailyDates: daily?.dates ?? [],
    dropDailyFile: daily?.drop ?? false,
    bytes: changes.reduce((sum, c) => sum + c.bytes, 0),
    dates: [...new Set(changes.flatMap(c => c.dates))].sort(),
  };
}

export async function listAllDates(): Promise<string[]> {
  return (await inspect({ from: "0000-01-01", to: "9999-12-31" })).dates;
}

export function planPurge(scope: PurgeScope): Promise<PurgePlan> {
  return inspect(scope);
}

export function runPurge(plan: PurgePlan): Promise<PurgeResult> {
  return withStorageLock(async () => {
    const result: PurgeResult = { removedFiles: 0, removedDays: 0, bytes: 0, failures: [] };
    // 等待用户确认期间不持锁；确认后若其他实例已写入，取消删除，不能扩大范围。
    const current = await inspect(plan.scope);
    if (JSON.stringify(current.changes) !== JSON.stringify(plan.changes)) {
      result.failures.push("确认期间统计数据已变化，未删除任何内容，请重新选择范围。");
      return result;
    }
    const removed = new Set(plan.dates);
    for (const change of current.changes) {
      try {
        if (change.drop) {
          await unlink(change.file);
          result.removedFiles++;
        } else {
          const body = await readFile(change.file, "utf8");
          const part = partition(change.file, change.kind, body, plan.scope);
          if (!part || part.change.digest !== change.digest) throw new Error("日志已变化");
          await atomicWrite(change.file, part.kept);
        }
        result.bytes += change.bytes;
      } catch (error) {
        for (const date of change.dates) removed.delete(date);
        result.failures.push(`${change.file}：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    result.removedDays = removed.size;
    try {
      await refreshExistingReportLocked();
    } catch (error) {
      result.failures.push(`网页数据未完全更新，请重新执行 /stats html：${error instanceof Error ? error.message : String(error)}`);
    }
    return result;
  });
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function isEmpty(plan: PurgePlan): boolean {
  return !plan.changes.length;
}
