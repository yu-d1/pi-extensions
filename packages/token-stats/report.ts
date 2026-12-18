// 网页报表数据生成器（索引 + 按天分片）
// =============================================================================
// 模板 report.html 固定不变，数据旁路加载：
//   索引：report-index.js        字典（模型/会话）+ 日期列表，很小
//   分片：report-day-YYYY-MM-DD.js  单日逐轮记录
//
// 为什么拆成索引 + 分片：
//   旧方案每次生成都要重算全部历史（4.8 万轮 / 1.6 MB / 约 190ms），
// 全量与增量均按本地日筛选原始记录，使用完全相同的逐轮口径。
//
// 为什么数据是 .js 而不是 .json：
//   file:// 下 fetch() 读本地 JSON 会被 CORS 拦死，<script src> 不受此限制。
//
// 为什么模板不内联数据：
//   内联则每查一次就要新生成一个 HTML，收藏的链接会随文件名变化失效。

import { readdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeInputTokens, resolveInputScope } from "./format";
import { atomicWrite, getDateStr, loadRawRecords, recordDate, recordModelKey, withStorageLock, type RawRecord } from "./storage";

/** 本文件所在目录 = 插件安装目录（report.html 与生成的数据文件都放这里） */
export const PACKAGE_DIR = dirname(fileURLToPath(import.meta.url));

export const REPORT_HTML_PATH = join(PACKAGE_DIR, "report.html");
export const REPORT_INDEX_PATH = join(PACKAGE_DIR, "report-index.js");
/** 旧版单文件，仅用于清理遗留文件 */
const LEGACY_DATA_PATH = join(PACKAGE_DIR, "report-data.js");



/**
 * 逐轮记录压缩后的单行形态（数组，靠位置表达含义，比对象字面量省一半体积）。
 * 顺序与 `REPORT_DATA_VERSION` 绑定，改动必须同步升级版本号，否则旧分片会错位。
 */
type PackedTurn = [
  number, // 0  当天秒数 0..86399
  number, // 1  模型索引 → index.models[i]
  number, // 2  新增输入
  number, // 3  输出
  number, // 4  缓存读
  number, // 5  缓存写
  number, // 6  输出速率 × 10（取整，省掉小数点和 0）
  number, // 7  会话索引 → index.sessions[i]
];

/** 索引文件结构 */
interface ReportIndex {
  version: number;
  generatedAt: string;
  /** 模型名字典，分片第 1 列是它的下标 */
  models: string[];
  /** 会话字典，分片第 7 列是它的下标 */
  sessions: string[];
  /** 有数据的日期（升序），页面据此判断哪个分片存在 */
  dates: string[];
  counts: Record<string, number>;
  turns: number;
}

/** 单个日期分片的结构 */
interface ReportDay {
  version: number;
  date: string;
  turns: PackedTurn[];
}

/** v3 按本地日期分片，并持久化每日轮数。 */
export const REPORT_DATA_VERSION = 3;

function secOfDay(iso: string, fallback: number): number {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return fallback;
  const d = new Date(t);
  return d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
}

/** 把可能为 undefined/NaN/负数 的数值收敛成非负整数 */
function int(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}


/** 分片文件名 */
function dayFileName(date: string): string {
  return `report-day-${date}.js`;
}

/** 写一个文件，内容为 `window.__X__ = <json>;` */
async function writeJsFile(path: string, varName: string, value: unknown): Promise<number> {
  const body = `window.${varName}=${JSON.stringify(value)};`;
  await atomicWrite(path, body);
  return Buffer.byteLength(body, "utf-8");
}

/**
 * 字典（模型名 / 会话 ID）。
 *
 * 集中放在索引里，分片只存下标：分片每轮只有 8 个数字，体积最小。
 * 代价是新增模型/会话时要重写索引——但索引本身只有几百字节，可忽略。
 */
class Dictionary {
  readonly models: string[] = [];
  readonly sessions: string[] = [];
  private readonly modelAt = new Map<string, number>();
  private readonly sessionAt = new Map<string, number>();

  constructor(index?: ReportIndex) {
    if (index) {
      for (const key of index.models) {
        this.modelAt.set(key, this.models.push(key) - 1);
      }
      for (const id of index.sessions) {
        this.sessionAt.set(id, this.sessions.push(id) - 1);
      }
    }
  }

  model(key: string): number {
    const hit = this.modelAt.get(key);
    if (hit !== undefined) return hit;
    const index = this.models.push(key) - 1;
    this.modelAt.set(key, index);
    return index;
  }

  session(id: string): number {
    const hit = this.sessionAt.get(id);
    if (hit !== undefined) return hit;
    const index = this.sessions.push(id) - 1;
    this.sessionAt.set(id, index);
    return index;
  }
}

function packDay(lines: RawRecord[], dict: Dictionary): PackedTurn[] {
  const packed: PackedTurn[] = [];
  for (const record of lines) {
    const ts = record.ts;
    const cacheRead = int(record.cacheRead);
    const cacheWrite = int(record.cacheWrite);
    const modelKey = recordModelKey(record);
    const sessionId = record.session ?? "";
    const input = normalizeInputTokens(int(record.input), cacheRead, cacheWrite, resolveInputScope(record));
    packed.push([
      secOfDay(ts, 0),
      dict.model(modelKey),
      input,
      int(record.output),
      cacheRead,
      cacheWrite,
      Math.round((Number(record.tokensPerSec) || 0) * 10),
      dict.session(sessionId),
    ]);
  }
  return packed;
}


async function readIndex(): Promise<ReportIndex | null> {
  try {
    const raw = await readFile(REPORT_INDEX_PATH, "utf-8");
    // 文件内容是 `window.__REPORT_INDEX__={...};`，取出对象部分
    const json = raw.slice(raw.indexOf("=") + 1).replace(/;\s*$/, "");
    const parsed = JSON.parse(json) as ReportIndex;
    return parsed.version === REPORT_DATA_VERSION ? parsed : null;
  } catch {
    return null;
  }
}

/** 手动生成时与增量更新、清除操作共用一把锁，避免字典与分片互相覆盖。 */
export function writeReportData() {
  return withStorageLock(rebuildReportLocked);
}

/** 调用方必须已持有存储锁。 */
export async function rebuildReportLocked() {
  await rm(LEGACY_DATA_PATH, { force: true });
  const byDate = new Map<string, RawRecord[]>();
  for (const record of await loadRawRecords()) {
    const date = recordDate(record);
    const list = byDate.get(date);
    if (list) list.push(record);
    else byDate.set(date, [record]);
  }
  const dates = [...byDate.keys()].sort();
  const counts: Record<string, number> = {};
  const dict = new Dictionary();
  let turns = 0;
  let bytes = 0;
  for (const date of dates) {
    const packed = packDay(byDate.get(date)!, dict);
    counts[date] = packed.length;
    const day: ReportDay = { version: REPORT_DATA_VERSION, date, turns: packed };
    bytes += await writeJsFile(join(PACKAGE_DIR, dayFileName(date)), "__REPORT_DAY__", day);
    turns += packed.length;
  }

  const index: ReportIndex = {
    version: REPORT_DATA_VERSION,
    generatedAt: new Date().toISOString(),
    models: dict.models,
    sessions: dict.sessions,
    dates,
    counts,
    turns,
  };
  bytes += await writeJsFile(REPORT_INDEX_PATH, "__REPORT_INDEX__", index);

  // 清掉已无数据的历史分片（手动清理 raw 后目录不该留孤儿）
  await removeOrphanShards(dates);

  return {
    path: REPORT_INDEX_PATH,
    files: dates.length,
    turns,
    bytes,
    days: dates.length,
  };
}

/** 清除后仅在已有网页数据时重新发布，连同旧字典和孤立分片一起清理。 */
export async function refreshExistingReportLocked(): Promise<void> {
  const files = await readdir(PACKAGE_DIR);
  if (files.some(name => /^report-(index|data|day-\d{4}-\d{2}-\d{2})\.js$/.test(name))) {
    await rebuildReportLocked();
  }
}

export function rebuildDay(date?: string) {
  return withStorageLock(async () => {
    const index = await readIndex();
    if (!index) return null;
    const target = date ?? getDateStr();
    const dict = new Dictionary(index);
    const packed = packDay(await loadRawRecords(target, target), dict);
    const path = join(PACKAGE_DIR, dayFileName(target));
    const previous = index.counts[target] ?? 0;
    let bytes = 0;
    if (packed.length) {
      const day: ReportDay = { version: REPORT_DATA_VERSION, date: target, turns: packed };
      bytes = await writeJsFile(path, "__REPORT_DAY__", day);
      index.counts[target] = packed.length;
    } else {
      await rm(path, { force: true });
      delete index.counts[target];
    }
    index.models = dict.models;
    index.sessions = dict.sessions;
    index.dates = Object.keys(index.counts).sort();
    index.turns += packed.length - previous;
    index.generatedAt = new Date().toISOString();
    bytes += await writeJsFile(REPORT_INDEX_PATH, "__REPORT_INDEX__", index);
    return { path, turns: packed.length, bytes, created: previous === 0 && packed.length > 0 };
  });
}

async function removeOrphanShards(keep: string[]): Promise<void> {
  const keepSet = new Set(keep);
  for (const name of await readdir(PACKAGE_DIR)) {
    const date = /^report-day-(\d{4}-\d{2}-\d{2})\.js$/.exec(name)?.[1];
    if (date && !keepSet.has(date)) await rm(join(PACKAGE_DIR, name), { force: true });
  }
}
