import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getModelKey, UNKNOWN_MODEL_KEY, type InputScope, type ModelKey } from "./format";

export const LOGS_DIR = join(homedir(), ".pi/agent/extensions/token-stats-logs");
export const RAW_DIR = join(LOGS_DIR, "raw");
export const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

export interface RawRecord {
  ts: string;
  session: string;
  model: string;
  provider?: string;
  modelId?: string;
  inputScope?: InputScope;
  scopeVersion?: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  tokensPerSec: number;
  cacheHitRate: number;
  firstTokenLatency: number;
  wordCount: number;
  cost: number;
  liveTokenSpeed: number | null;
}

export function recordModelKey(record: Partial<RawRecord>): ModelKey {
  if (record.provider || record.modelId) return getModelKey(record.provider, record.modelId);
  const raw = (record.model ?? "").trim();
  return raw.includes("/") ? raw : UNKNOWN_MODEL_KEY;
}

export function getDateStr(ts = Date.now()): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function daysAgo(count: number): string {
  const d = new Date();
  return getDateStr(d.setDate(d.getDate() - count));
}

export function recordDate(record: Pick<RawRecord, "ts">): string {
  const ts = Date.parse(record.ts);
  return Number.isFinite(ts) ? getDateStr(ts) : "";
}

/** 同目录替换，读取方只能看到完整的旧文件或新文件。 */
export async function atomicWrite(path: string, content: string): Promise<void> {
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, content, "utf8");
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}

/**
 * 对追加、清理和报表发布互斥。先建非空目录再原子改名，不能覆盖其他持有者。
 * 异常退出后只回收已消失进程的专属标记，不按耗时强抢仍在使用的锁。
 */
export async function withStorageLock<T>(work: () => Promise<T>): Promise<T> {
  await mkdir(LOGS_DIR, { recursive: true });
  const owner = `${process.pid}-${randomUUID()}`;
  const staging = join(LOGS_DIR, `.pending-${owner}`);
  const lock = join(LOGS_DIR, ".stats-lock");
  await mkdir(staging);
  const deadline = Date.now() + 60_000;
  try {
    await writeFile(join(staging, owner), "");
    for (;;) {
      try {
        await rename(staging, lock);
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (!code || !["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(code)) throw err;
        if (Date.now() >= deadline) throw new Error("等待统计文件锁超时");
        const owners = await readdir(lock).catch(() => [] as string[]);
        for (const name of owners) {
          const pid = /^(\d+)-[0-9a-f-]+$/.exec(name)?.[1];
          if (!pid) continue;
          try { process.kill(Number(pid), 0); } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ESRCH") {
              await unlink(join(lock, name)).catch(() => {});
            }
          }
        }
        // rmdir 只会删除空目录，即使有其他等待者先拿到锁也不会误删。
        await rmdir(lock).catch(() => {});
        await delay(20 + Math.random() * 30);
      }
    }
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  try {
    return await work();
  } finally {
    await unlink(join(lock, owner));
    await rmdir(lock).catch(() => {});
  }
}

export async function appendRaw(record: RawRecord): Promise<void> {
  await withStorageLock(async () => {
    await mkdir(RAW_DIR, { recursive: true });
    await appendFile(join(RAW_DIR, `${recordDate(record)}.jsonl`), JSON.stringify(record) + "\n", "utf8");
  });
}

export async function dayFiles(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter(name => DAY_FILE.test(name)).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/** 新文件按本地日命名，旧文件按 UTC 命名。两侧各多读一天，再以时间戳精确筛选。 */
export async function loadRawRecords(from?: string, to?: string): Promise<RawRecord[]> {
  const names = await dayFiles(RAW_DIR);
  const out: RawRecord[] = [];
  // 这里只比较日历日期的序号，不用本地午夜之间的毫秒差（夏令时会改变日长）。
  const lower = from ? Date.parse(from) - 86400000 : -Infinity;
  const upper = to ? Date.parse(to) + 86400000 : Infinity;
  for (const name of names) {
    const fileDay = Date.parse(name.slice(0, 10));
    if (fileDay < lower || fileDay > upper) continue;
    let body: string;
    try {
      body = await readFile(join(RAW_DIR, name), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    for (const line of body.split("\n")) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line) as RawRecord;
        const date = recordDate(record);
        if (!date || (from && date < from) || (to && date > to)) continue;
        out.push(record);
      } catch { /* 跳过损坏的行，不影响其他记录 */ }
    }
  }
  return out;
}
