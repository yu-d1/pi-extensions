// @liziy/token-stats —— pi 的 Token 用量与配额监控扩展
// =============================================================================
// Footer 实时显示：5h/周 套餐剩余 + 滚动 2s 输出速率 + 缓存命中率 + 上下文占用
// 每轮对话自动落 JSONL，/stats 命令按日/小时/周/月查询
//
// 为什么要装：
// - 避免跑到一半被限流中断（5h 剩余 + 倒计时直接挂在 footer）
// - 调 prompt 有依据（缓存命中率量化"是不是省到钱了"）
// - 实时反馈输出速度（rolling window 对比不同模型/service_tier）
//
// 套餐用量内置：MiniMax / GLM / Kimi / DeepSeek
// 配置持久化：~/.pi/agent/extensions/token-stats/
// 日志输出：   ~/.pi/agent/extensions/token-stats-logs/
// 日统计 / 小时统计 / 周统计 / 月统计 / 年度按月统计
//
// 安装：pi install npm:@liziy/token-stats

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { Container, Input, Key, Text, fuzzyFilter, matchesKey, Spacer, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { existsSync } from "node:fs";
import { BUILTIN_PLANS, DEFAULT_QUOTA_CONTENT, DEFAULT_QUOTA_TIMEOUT_MS, formatBalanceValue } from "./plans";
import type { BalanceUnit, PlanFormatContext, QuotaContentKey, QuotaStyle, TokenPlan } from "./plans";
import type { TokenPrecision } from "./format";
import {
  UNKNOWN_MODEL_KEY,
  addUsageToBucket,
  bucketPromptTokens,
  calcCacheHitRate,
  resolveInputScope,
  createEmptyBucket,
  formatAmount,
  formatDuration,
  formatLatency,
  formatPercent,
  formatSpeed,
  formatTokens,
  getModelKey,
  normalizeBucket,
  normalizeInputTokens,
} from "./format";
import type { InputScope, ModelKey, TokenBucket, UsageDelta } from "./format";
import { REPORT_HTML_PATH, rebuildDay, writeReportData } from "./report";
import { formatBytes, isEmpty, listAllDates, planPurge, runPurge } from "./purge";
import { DEFAULT_PORT, StatsServer } from "./server";
import {
  appendRaw, daysAgo, getDateStr, loadRawRecords, recordDate,
  recordModelKey, type RawRecord,
} from "./storage";
export type { QuotaStyle } from "./plans";

// ── 常量 ──────────────────────────────────────────────────

/** Rolling window 时长（毫秒），用于实时速率计算 */
const LIVE_TOKEN_SPEED_ROLLING_WINDOW_MS = 2000;

/** 速率合理范围上限 */
const MAX_REASONABLE_TOKEN_SPEED = 1000;

// ── 类型 ──────────────────────────────────────────────────

type TurnStats = Omit<RawRecord, "ts" | "session" | "provider" | "modelId" | "scopeVersion" | "inputScope">;

/** 按模型归类的累计量（会话、时间窗口、报表都复用它） */
interface ModelUsage {
  modelKey: ModelKey;
  bucket: TokenBucket;
  /** 该区间内输出速率之和，配合 turns 求均值 */
  sumTokensPerSec: number;
}

interface HourlyRecord extends DailyRecord {
  hour: number;
}

interface DailyRecord {
  date: string;
  count: number;
  sumInput: number;
  sumOutput: number;
  sumCacheRead: number;
  sumCacheWrite: number;
  sumTokensPerSec: number;
}
interface TokenConfig {
  providerPlans: Record<string, string | null>;
  providerQueryModes?: Record<string, string>;
  providerBalanceUnits?: Record<string, BalanceUnit>;
  ttl: number;
  /** 套餐配额查询的单次请求超时（毫秒） */
  quotaTimeoutMs: number;
}

// 只在当前会话缓存，防止不同实例、不同供应商交叉复用或覆盖额度。
const quotaCache = new Map<string, { fetchedAt: number; data: any }>();

export type ContextStyle = "pct-window" | "used-window" | "pct" | "used" | "bar";
export type SpeedStyle = "t/s" | "tok/s" | "T/s" | "liveAt";

export type DisplayKey =
  | "output"      // 输出（累计输出数 ↓）
  | "cost"        // 会话花费（$）
  | "input"       // 输入（累计输入数 ↑）
  | "totalTokens" // 总token（累计输入+输出）
  | "cacheHit"    // 缓存命中率
  | "speed"       // 速度（tok/s）
  | "latency"     // 首 token 延迟（TTFT）
  | "context"     // 容量（ctx）
  | "quota"       // 套餐余量（样式由 quotaStyle 决定）
  | "thinking"    // 思考强度（TH）
  | "elapsed";    // 会话时长（T+）

/** 数值精度（各部分独立设置，互不影响） */
export interface PrecisionConfig {
  contextPercent: 0 | 1 | 2;
  cacheHitPercent: 0 | 1 | 2;
  quotaPercent: 0 | 1 | 2;
  token: TokenPrecision;
  speed: 0 | 1 | 2;
  costAmount: 1 | 2;
  balanceAmount: 1 | 2;
}

export type QuotaPosition = "top" | "bottom";

export interface DisplayConfig {
  items: Record<DisplayKey, boolean>;
  contextStyle: ContextStyle;
  speedStyle: SpeedStyle;
  quotaStyle: QuotaStyle;
  quotaPosition: QuotaPosition;
  quotaContent: Record<QuotaContentKey, boolean>;
  precision: PrecisionConfig;
}


// ── 状态 ──────────────────────────────────────────────────

interface LiveTokenSample {
  timestampMs: number;
  tokens: number;
}

/** 单轮快照（用于单轮命中率骤降时提示缓存失效） */
interface TurnSnapshot extends TokenBucket {
  modelKey: ModelKey;
  tokensPerSec: number;
  cacheHitRate: number | null;
  firstTokenLatency?: number;
  at: number;
}

/**
 * 会话统计状态机：按模型分桶（byModel）+ 当前激活模型指针 + 全会话汇总。
 * KV Cache 按 provider+model 隔离，累计量不能混在一个桶里，否则切模型后
 * 旧模型的 cacheRead 会污染新模型的命中率，且不可修复（只能等重启会话）。
 */
const stats = {
  /** 当前激活模型（`provider/model`），footer 的 CH% 以它为准 */
  activeModelKey: null as ModelKey | null,
  /** 按模型归类的累计量 */
  byModel: new Map<ModelKey, TokenBucket>(),
  /** 每个模型最近一轮的快照 */
  lastTurnByModel: new Map<ModelKey, TurnSnapshot>(),
  // 本轮计时
  turnStartTime: 0,
  firstTokenTime: 0,
  streaming: false,
  lastTokensPerSec: 0,           // 平均速率（output / elapsed）
  lastLiveTokenSpeed: null as number | null, // rolling window 速率
  lastFirstTokenLatency: 0,      // 首 token 延迟（毫秒）
  // ── 流式 rolling window 状态 ─────────────────────────
  liveOutputChars: 0,
  liveEstimatedTokens: 0,
  liveUsageOutputTokens: 0,
  liveTokenSamples: [] as LiveTokenSample[],
  // ── 去重（防止 message_end + turn_end 重复累加）───
  accountedUsageKeys: new Set<string>(),
};

/** 取指定模型（缺省为当前激活模型）的累计桶，不自动建桶 */
function getModelBucket(modelKey: ModelKey | null = stats.activeModelKey): TokenBucket | null {
  if (!modelKey) return null;
  return stats.byModel.get(modelKey) ?? null;
}

/** 取指定模型的累计桶，不存在则建空桶 */
function ensureModelBucket(modelKey: ModelKey): TokenBucket {
  let bucket = stats.byModel.get(modelKey);
  if (!bucket) {
    bucket = createEmptyBucket();
    stats.byModel.set(modelKey, bucket);
  }
  return bucket;
}

/** 会话统计重置（session_start / 历史重放前） */
function resetSessionStats() {
  stats.byModel = new Map();
  stats.lastTurnByModel = new Map();
  stats.accountedUsageKeys = new Set();
  stats.lastTokensPerSec = 0;
  resetLiveState();
}

/** 当前模型键：优先用 ctx 里的模型，缺失时回退到已记住的激活模型 */
function resolveActiveModelKey(ctx: ExtensionContext): ModelKey | null {
  const m = ctx.model;
  if (m?.provider || m?.id) return getModelKey(m.provider, m.id);
  return stats.activeModelKey;
}

/** 当前模型是否已存在历史累计（切换后用于区分「新模型冷启动」与「切回旧模型」） */
function hasHistory(modelKey: ModelKey | null): boolean {
  const bucket = getModelBucket(modelKey);
  return !!bucket && bucket.turns > 0;
}
// ── 套餐用量状态 ─────────────────────────────────────────

interface QuotaDisplayState {
  planId: string;
  display: string;
  modelPrefix: string;
  color: "ok" | "warn" | "err" | "muted";
  /** 该 state 对应的 provider；与当前 ctx.model.provider 不一致时视为残留 */
  provider: string;
  /** 数据获取时间戳；用于调试与新陈度判断 */
  fetchedAt: number;
  /** 错误时携带具体原因（key 缺失 / API 错误 / 网络错误 / 无数据） */
  error?: QuotaError;
}

type QuotaError =
  | { kind: "no_plan" }
  | { kind: "key_missing"; envVar: string; provider: string }
  | { kind: "oauth_missing"; provider: string }
  | { kind: "api_error"; message: string }
  | { kind: "network_error"; message: string }
  | { kind: "no_data" };

let quotaState: QuotaDisplayState | null = null;
let quotaTimerId: ReturnType<typeof setInterval> | null = null;
/** 每次会话单独持有生命周期，旧任务即使在新会话启动后仍保持取消。 */
let sessionLifetime: AbortController | null = null;
let restartQuotaTimer: (() => void) | null = null;
let tokenConfig: TokenConfig | null = null;
let lastQuotaProvider: string | null = null;


// ── 工具函数 ──────────────────────────────────────────────

/**
 * Token 格式化（对齐 @firstpick/pi-utils formatTokens）
 */
function isReasonableTokenSpeed(tokensPerSecond: number): boolean {
  return Number.isFinite(tokensPerSecond) && tokensPerSecond > 0 && tokensPerSecond <= MAX_REASONABLE_TOKEN_SPEED;
}

function estimateTokens(textLen: number): number {
  return Math.round(textLen / 4);
}

/**
 * 提取消息中的纯文本（含 thinking）
 */
function extractTextContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const block of content) {
    const b = block as any;
    if (b?.type === "text" && typeof b.text === "string") {
      text += b.text;
    } else if (b?.type === "thinking" && typeof b.thinking === "string") {
      text += b.thinking;
    }
  }
  return text;
}

/**
 * 词数统计（CJK 按字 + 其他按词）
 * 参考 ChatBox 的 countWord 实现
 */
function countWords(text: string): number {
  if (!text) return 0;
  const pattern =
    /[a-zA-Z0-9_\u0392-\u03c9\u00c0-\u00ff\u0600-\u06ff\u0400-\u04ff]+|[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff\u3040-\u309f\uac00-\ud7af]+/g;
  const m = text.match(pattern);
  if (!m) return 0;
  let count = 0;
  for (let i = 0; i < m.length; i++) {
    if (m[i].charCodeAt(0) >= 0x4e00) {
      count += m[i].length;
    } else {
      count += 1;
    }
  }
  return count;
}



function formatUserPath(cwd: string): string {
  const home = homedir();
  return cwd.startsWith(home) ? `~${cwd.slice(home.length)}` : cwd;
}

// ── UI 刷新 ──────────────────────────────────────────────

/** 等宽进度条：██░░░░░░ 25% */
function progressBar(pct: number, width = 8): string {
  const filled = Math.round(Math.min(pct, 100) / 100 * width);
  return `[${"█".repeat(filled)}${"░".repeat(width - filled)}]`;
}

function getRollingLiveTokenSpeed(nowMs: number = Date.now()): number | null {
  const cutoffMs = nowMs - LIVE_TOKEN_SPEED_ROLLING_WINDOW_MS;
  stats.liveTokenSamples = stats.liveTokenSamples.filter(
    (s) => s.timestampMs >= cutoffMs,
  );
  if (stats.liveTokenSamples.length === 0) return null;

  const firstSampleMs = stats.liveTokenSamples[0]!.timestampMs;
  const windowStartMs = Math.max(stats.turnStartTime || firstSampleMs, cutoffMs);
  const elapsedSeconds = (nowMs - windowStartMs) / 1000;
  if (elapsedSeconds <= 0) return null;

  const tokens = stats.liveTokenSamples.reduce((sum, s) => sum + s.tokens, 0);
  const speed = tokens / elapsedSeconds;
  return isReasonableTokenSpeed(speed) ? speed : null;
}

function resetLiveState() {
  stats.liveOutputChars = 0;
  stats.liveEstimatedTokens = 0;
  stats.liveUsageOutputTokens = 0;
  stats.liveTokenSamples = [];
}

/** footer 指标段：rank=0 为核心（窄终端永不裁剪），数值越大越先被裁掉 */
interface MetricSeg {
  text: string;
  rank: number;
}

/** 按宽度预算裁剪：先丢 rank 大的非核心段；仍超宽交给上层 truncateToWidth */
function fitSegments(segs: MetricSeg[], budget: number): string[] {
  const dropped = new Set<number>();
  const totalWidth = () =>
    segs.reduce((sum, seg, idx) => (dropped.has(idx) ? sum : sum + visibleWidth(seg.text) + 3), -3);
  if (totalWidth() > budget) {
    const dropOrder = segs
      .map((seg, idx) => idx)
      .filter((idx) => segs[idx].rank > 0)
      .sort((a, b) => segs[b].rank - segs[a].rank);
    for (const idx of dropOrder) {
      dropped.add(idx);
      if (totalWidth() <= budget) break;
    }
  }
  return segs.filter((_, idx) => !dropped.has(idx)).map((seg) => seg.text);
}

/** 会话开始时间（elapsed 段用） */
let sessionStartedAt = 0;

/** context-fold 折叠后会通过共享注册表提供校正估算；只在宿主退回本地估算时返回 */
function readSharedContextEstimate(ctx: ExtensionContext): { tokens: number; window: number } | undefined {
  const host = globalThis as Record<PropertyKey, unknown>;
  const registry = host[Symbol.for("pi-extensions.context-usage")] as
    { providers?: Set<(c: ExtensionContext) => { tokens: number; window: number } | undefined> } | undefined;
  if (!registry?.providers) return undefined;
  for (const provider of registry.providers) {
    try {
      const value = provider(ctx);
      if (value && value.window > 0 && value.tokens > 0) return value;
    } catch { /* ignore */ }
  }
  return undefined;
}

function buildMetricSegments(theme: ExtensionContext["ui"]["theme"], ctx: ExtensionContext): MetricSeg[] {
  const P = displayConfig.precision;
  const cfg = displayConfig.items;
  const dim = (s: string) => theme.fg("dim", s);
  const warn = (s: string) => theme.fg("warning", s);
  const ok = (s: string) => theme.fg("success", s);
  const muted = (s: string) => theme.fg("muted", s);

  const segs: MetricSeg[] = [];
  const push = (text: string, rank: number) => {
    if (text) segs.push({ text, rank });
  };

  // ── 产出段：↓ $ ↑ Σ CH TTFT T+ ─────────────────────
  {
    // 一律只统计当前模型：不同模型缓存机制与单价不同，混算出来的数没有参考价值
    const modelBucket = getModelBucket();
    // 切到还没用过的模型时桶为空，用量按 0 显示（保持 footer 布局稳定，不闪段）
    const bucket = modelBucket ?? createEmptyBucket();

    const segParts: string[] = [];
    if (cfg.output) segParts.push(`↓${formatTokens(bucket.output, P.token)}`);
    // 没有花费数据（provider 不返回 usage.cost）时不显示 $0.00 误导用户
    if (cfg.cost && bucket.cost > 0) segParts.push(formatAmount(bucket.cost, P.costAmount));
    if (cfg.input) segParts.push(`↑${formatTokens(bucket.input, P.token)}`);
    if (cfg.totalTokens) {
      const total = bucket.input + bucket.output;
      segParts.push(`Σ${formatTokens(total, P.token)}`);
    }
    if (cfg.cacheHit) {
      // CH% 只算当前模型（跨模型算平均命中率没有工程意义）
      const cumCH = calcCacheHitRate(modelBucket);
      const chColor = cumCH === null ? dim : cumCH >= 80 ? ok : cumCH >= 50 ? (s: string) => s : warn;
      const lastTurn = stats.activeModelKey ? stats.lastTurnByModel.get(stats.activeModelKey) : undefined;
      const lastCH = lastTurn?.cacheHitRate ?? null;
      // 累计命中率尚可但最新一轮跌得很惨 → 前缀缓存断了（Prefix Break）
      const brokenPrefix = cumCH !== null && cumCH >= 60 && lastCH !== null && lastCH < 20;
      const label = brokenPrefix ? warn("CH!") : dim("CH");
      segParts.push(`${label} ${chColor(cumCH === null ? "--" : formatPercent(cumCH, P.cacheHitPercent))}`);
      if (brokenPrefix && lastCH !== null) {
        segParts.push(warn(`↓${formatPercent(lastCH, P.cacheHitPercent)}`));
      }
    }
    if (cfg.latency) segParts.push(`${dim("TTFT")} ${formatLatency(stats.lastFirstTokenLatency)}`);
    if (cfg.elapsed && sessionStartedAt > 0) {
      segParts.push(`${dim("T+")} ${formatDuration(Date.now() - sessionStartedAt)}`);
    }
    push(segParts.join(" "), 1);
  }

  // ── 速度（核心）──────────────────────────────────
  if (cfg.speed) {
    const liveSpeed = getRollingLiveTokenSpeed();
    const displaySpeed = liveSpeed !== null ? liveSpeed : stats.lastTokensPerSec;
    // 还没有任何输出时不显示 -- （无数据不是速度为零）
    if (displaySpeed > 0) {
      const speedNum = ok(formatSpeed(displaySpeed, P.speed));
      const speedStyle = displayConfig.speedStyle ?? "t/s";
      switch (speedStyle) {
        case "tok/s":
          push(`${speedNum} tok/s`, 0);
          break;
        case "T/s":
          push(`${speedNum} T/s`, 0);
          break;
        case "liveAt":
          if (stats.streaming && liveSpeed !== null) {
            push(`${formatTokens(stats.liveEstimatedTokens, P.token)}@${speedNum}`, 0);
          } else {
            push(`${speedNum} t/s`, 0);
          }
          break;
        default:
          push(`${speedNum} t/s`, 0);
          break;
      }
    }
  }

  // ── 思考强度 TH ────────────────────────────────────
  if (cfg.thinking && ctx.thinkingLevel) {
    const level = ctx.thinkingLevel;
    push(level === "off" ? dim("TH off") : theme.fg("accent", `TH ${level}`), 2);
  }

  // ── 上下文占用 ctx（核心）───────────────────────────
  if (cfg.context) {
    try {
      const cu = ctx.getContextUsage();
      const shared = readSharedContextEstimate(ctx);
      const ctxWindow = shared?.window ?? cu?.contextWindow ?? ctx.model?.contextWindow ?? 0;
      const ctxPercent = shared && ctxWindow > 0
        ? (shared.tokens * 100) / ctxWindow
        : typeof cu?.percent === "number" ? cu.percent : null;
      const ctxUsed = shared && ctxWindow > 0
        ? shared.tokens
        : ctxPercent !== null && ctxWindow > 0 ? Math.round((ctxWindow * ctxPercent) / 100) : 0;
      const ctxStyle = displayConfig.contextStyle ?? "pct-window";
      let ctxStr: string;
      if (ctxWindow > 0 && ctxPercent !== null) {
        switch (ctxStyle) {
          case "used-window":
            ctxStr = `${formatTokens(ctxUsed, P.token)}/${formatTokens(ctxWindow, P.token)}`;
            break;
          case "pct":
            ctxStr = `${formatPercent(ctxPercent, P.contextPercent)}`;
            break;
          case "used":
            ctxStr = `${formatTokens(ctxUsed, P.token)}`;
            break;
          case "bar":
            ctxStr = `${progressBar(ctxPercent)} ${formatPercent(ctxPercent, P.contextPercent)}`;
            break;
          default:
            ctxStr = `${formatPercent(ctxPercent, P.contextPercent)}/${formatTokens(ctxWindow, P.token)}`;
            break;
        }
      } else {
        ctxStr = ctxWindow > 0 ? `--/${formatTokens(ctxWindow, P.token)}` : "--";
      }
      const ctxColor = ctxPercent !== null && ctxWindow > 0
        ? ctxPercent < 50 ? ok
          : ctxPercent < 65 ? (s: string) => theme.fg("accent", s)
            : ctxPercent < 75 ? muted
              : ctxPercent < 85 ? warn
                : (s: string) => theme.fg("error", s)
        : dim;
      push(`${muted("ctx")} ${ctxColor(ctxStr)}`, 0);
    } catch { /* ignore */ }
  }

  // ── 套餐用量：开启显示且 provider 变化时后台刷新 ──
  if (cfg.quota) {
    if (detectAndHandleProviderChange(ctx)) refreshQuotaInBackground(ctx);
    if (displayConfig.quotaPosition !== "bottom") {
      push(formatQuotaSegment(theme, ctx), 0);
    }
  }

  return segs;
}

function formatQuotaSegment(theme: ExtensionContext["ui"]["theme"], ctx: ExtensionContext): string {
  const curProvider = ctx.model?.provider ?? null;
  if (!displayConfig.items.quota || !quotaState || quotaState.provider !== curProvider || !quotaState.display) {
    return "";
  }
  const qColor = quotaState.color === "ok" ? (s: string) => theme.fg("success", s)
    : quotaState.color === "warn" ? (s: string) => theme.fg("warning", s)
      : quotaState.color === "err" ? (s: string) => theme.fg("error", s)
        : (s: string) => theme.fg("muted", s);
  const prefix = quotaState.modelPrefix ? quotaState.modelPrefix + " " : "";
  return qColor(prefix + quotaState.display);
}

let requestFooterRender: (() => void) | null = null;

// ── 日志汇总 ─────────────────────────────────────────────

function mergePeriodRecord(target: DailyRecord, record: RawRecord): void {
  const usage = recordUsage(record);
  target.count++;
  target.sumInput += usage.input;
  target.sumOutput += usage.output;
  target.sumCacheRead += usage.cacheRead;
  target.sumCacheWrite += usage.cacheWrite;
  target.sumTokensPerSec += Number(record.tokensPerSec) || 0;
}

/** 从同一批明细生成汇总和模型行，不再让多个进程覆盖共享聚合文件。 */
function dailyRecords(raw: RawRecord[]): DailyRecord[] {
  const days = new Map<string, DailyRecord>();
  for (const record of raw) {
    const date = recordDate(record);
    let day = days.get(date);
    if (!day) {
      day = { date, count: 0, sumInput: 0, sumOutput: 0, sumCacheRead: 0, sumCacheWrite: 0, sumTokensPerSec: 0 };
      days.set(date, day);
    }
    mergePeriodRecord(day, record);
  }
  return [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
}

// ── 当天分片自动重建 ────────────────────────────────────
// 对话结束后按本地日更新网页分片。

const SHARD_REBUILD_INTERVAL_MS = 30_000;
let shardRebuildTimer: ReturnType<typeof setTimeout> | null = null;
let shardRebuildAt = 0;
const pendingReportDates = new Set<string>();

/**
 * 自动统计总开关。
 * 关掉后 agent_end 不再重建分片——否则用户点了「停止服务」，
 * 却因为继续对话而看到数据仍在更新，语义矛盾。
 * 手动「立刻统计」不受此开关限制。
 */
let autoStatsEnabled = true;

/** 供服务端调用：跟随自动统计开关启停 agent_end 重建 */
function setAutoStatsEnabled(enabled: boolean): void {
  autoStatsEnabled = enabled;
  if (!enabled && shardRebuildTimer) {
    clearTimeout(shardRebuildTimer);
    shardRebuildTimer = null;
  }
}

function scheduleShardRebuild(): void {
  if (!autoStatsEnabled) return;   // 自动统计已停：不排重建
  const now = Date.now();
  const wait = Math.max(0, shardRebuildAt + SHARD_REBUILD_INTERVAL_MS - now);
  if (shardRebuildTimer) return; // 已排队，等它跑
  shardRebuildTimer = setTimeout(() => {
    shardRebuildTimer = null;
    shardRebuildAt = Date.now();
    // 按实际落盘日刷新，避免跨午夜或节流延迟漏掉前一天的最后几轮。
    const dates = [...pendingReportDates];
    pendingReportDates.clear();
    void (async () => {
      for (const date of dates) {
        if (!autoStatsEnabled) break;
        try { await rebuildDay(date); } catch { pendingReportDates.add(date); }
      }
    })();
  }, wait);
  // 不阻止进程退出
  (shardRebuildTimer as { unref?: () => void }).unref?.();
}

// ── 本地统计服务 ────────────────────────────────────────
// 报表页面是 file:// 静态页，无法创建进程，所以「启动/停止定时统计」
// 必须由 pi 进程内的 HTTP 服务承接。服务随 /stats 统计查询拉起，
// 页面只负责查询状态和下发停止指令。
// 会话结束时关闭服务，包括正在启动的监听。

let statsServer: StatsServer | null = null;
let statsServerStarting: Promise<StatsServer | null> | null = null;
let statsServerUrl = "";

const STATS_INTERVAL_MS = 60_000;   // 默认 1 分钟

async function ensureStatsServer(
  signal: AbortSignal,
  notify?: (text: string) => void,
): Promise<StatsServer | null> {
  if (signal.aborted) return null;
  if (statsServer?.listening) return statsServer;
  if (statsServerStarting) return statsServerStarting;

  statsServerStarting = (async () => {
    const srv = new StatsServer({
      port: DEFAULT_PORT,
      intervalMs: STATS_INTERVAL_MS,
      runOnce: async () => {
        const r = await rebuildDay();
        return r?.turns ?? 0;
      },
      // 停止时同步关掉 agent_end 那条路径，避免「已停止仍在统计」
      onAutoToggle: (enabled) => setAutoStatsEnabled(enabled),
    });
    try {
      await srv.listen();
      if (signal.aborted) {
        await srv.close();
        return null;
      }
      statsServer = srv;
      statsServerUrl = `http://127.0.0.1:${srv.port}/`;
      // 服务不阻止进程退出：pi 关掉后页面自然显示「服务未运行」
      return srv;
    } catch (error) {
      if (signal.aborted) return null;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EADDRINUSE") {
        notify?.(`端口 ${DEFAULT_PORT} 已被其它程序占用，服务未启动`);
      } else {
        notify?.(`本地服务启动失败：${error instanceof Error ? error.message : String(error)}`);
      }
      return null;
    } finally {
      statsServerStarting = null;
    }
  })();
  return statsServerStarting;
}


async function persistTurn(
  record: TurnStats,
  sessionId: string,
  provider: string,
  modelId: string,
  inputScope: InputScope,
) {
  const raw: RawRecord = {
    ...record,
    ts: new Date().toISOString(),
    session: sessionId,
    provider,
    modelId,
    inputScope,
    scopeVersion: 2,
  };
  await appendRaw(raw);
  if (autoStatsEnabled) pendingReportDates.add(recordDate(raw));
}

/** 从原始明细恢复标准增量，所有视图使用同一条记录的口径。 */
function recordUsage(record: RawRecord): Required<UsageDelta> {
  const cacheRead = Number(record.cacheRead) || 0;
  const cacheWrite = Number(record.cacheWrite) || 0;
  const rawInput = Number(record.input) || 0;
  const effective = resolveInputScope(record);
  const input = normalizeInputTokens(rawInput, cacheRead, cacheWrite, effective);
  return {
    input,
    output: Number(record.output) || 0,
    cacheRead,
    cacheWrite,
    turns: 1,
    cost: Number(record.cost) || 0,
  };
}

/** 把逐轮记录聚合成 per-model 明细，按 prompt 用量降序 */
function groupByModel(records: RawRecord[]): ModelUsage[] {
  const map = new Map<ModelKey, ModelUsage>();
  for (const record of records) {
    const modelKey = recordModelKey(record);
    let entry = map.get(modelKey);
    if (!entry) {
      entry = { modelKey, bucket: createEmptyBucket(), sumTokensPerSec: 0 };
      map.set(modelKey, entry);
    }
    addUsageToBucket(entry.bucket, recordUsage(record));
    entry.sumTokensPerSec += Number(record.tokensPerSec) || 0;
  }
  return [...map.values()].sort(
    (a, b) => bucketPromptTokens(b.bucket) - bucketPromptTokens(a.bucket),
  );
}



/** 按日期分组（时间报表的模型明细行用） */
function groupByDate(records: RawRecord[]): Map<string, ModelUsage[]> {
  const byDate = new Map<string, RawRecord[]>();
  for (const record of records) {
    const date = recordDate(record);
    if (!date) continue;
    const list = byDate.get(date);
    if (list) list.push(record);
    else byDate.set(date, [record]);
  }
  const out = new Map<string, ModelUsage[]>();
  for (const [date, list] of byDate) out.set(date, groupByModel(list));
  return out;
}

// ── 会话恢复：从历史消息重建累计统计 ─────────────────────

function normalizeTimestampMs(timestamp: number): number {
  // 处理混合时间戳单位
  if (timestamp < 1e11) return timestamp * 1000;  // seconds → ms
  if (timestamp > 1e14) return Math.floor(timestamp / 1000); // microsec → ms
  return timestamp;
}

function getEntryTimestampMs(entry: {
  type: string;
  timestamp: string;
  message?: { timestamp?: number };
}): number | null {
  if (entry.type === "message" && typeof entry.message?.timestamp === "number") {
    return normalizeTimestampMs(entry.message.timestamp);
  }
  const parsed = Date.parse(entry.timestamp);
  return Number.isFinite(parsed) ? parsed : null;
}

async function rebuildFromHistory(ctx: ExtensionContext) {
  const branch = ctx.sessionManager.getBranch();
  resetSessionStats();

  let latestAssistantSpeed: number | null = null;
  let latestModelKey: ModelKey | null = null;
  for (const entry of branch) {
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    const msg = entry.message as AssistantMessage;
    if (!msg.usage) continue;
    const modelKey = getModelKey(msg.provider, msg.model);
    const { input: rawInput = 0, cacheRead = 0, cacheWrite = 0 } = msg.usage;
    const scope = resolveInputScope({ ...msg.usage, provider: msg.provider, api: msg.api });
    const input = normalizeInputTokens(rawInput, cacheRead, cacheWrite, scope);

    const bucket = ensureModelBucket(modelKey);
    addUsageToBucket(bucket, {
      input,
      output: msg.usage.output ?? 0,
      cacheRead,
      cacheWrite,
      turns: 1,
      cost: msg.usage.cost?.total ?? 0,
    });
    latestModelKey = modelKey;

    // 单轮快照无条件记录（命中率与速率无关，无 timestamp 也能算出 CH）
    const turnBucket = createEmptyBucket();
    addUsageToBucket(turnBucket, {
      input,
      output: msg.usage.output ?? 0,
      cacheRead,
      cacheWrite,
      turns: 1,
    });
    let snapshotSpeed = stats.lastTurnByModel.get(modelKey)?.tokensPerSec ?? 0;

    // 推算历史速率：从上一个 user 消息到本条 assistant 的耗时
    if ((msg.usage.output ?? 0) > 0) {
      const endMs = getEntryTimestampMs(entry);
      if (endMs !== null) {
        for (let j = branch.indexOf(entry) - 1; j >= 0; j--) {
          const prev = branch[j];
          if (prev.type !== "message") continue;
          const prevMsg = (prev as any).message;
          if (prevMsg.role === "assistant") continue; // 跳过 assistant 之间的 delta

          const startMs = getEntryTimestampMs(prev);
          if (startMs === null || endMs <= startMs) continue;

          const elapsedSeconds = (endMs - startMs) / 1000;
          if (elapsedSeconds <= 0) continue;

          const speed = (msg.usage.output ?? 0) / elapsedSeconds;
          if (!isReasonableTokenSpeed(speed)) continue;
          snapshotSpeed = speed;

          if (prevMsg.role === "user") {
            latestAssistantSpeed = speed;
            break;
          }
          // 非 user 消息的 fallback
          if (latestAssistantSpeed === null) latestAssistantSpeed = speed;
        }
      }
    }

    const lastEntryMs = getEntryTimestampMs(entry);
    stats.lastTurnByModel.set(modelKey, {
      ...turnBucket,
      modelKey,
      tokensPerSec: snapshotSpeed,
      cacheHitRate: calcCacheHitRate(turnBucket),
      at: lastEntryMs ?? Date.now(),
    });
  }

  if (latestAssistantSpeed !== null) {
    stats.lastTokensPerSec = latestAssistantSpeed;
  }
  // 恢复后以最后一条 assistant 的模型为激活模型（ctx.model 会在拿完后另做修正）
  stats.activeModelKey = resolveActiveModelKey(ctx) ?? latestModelKey ?? stats.activeModelKey;
}
// ── 套餐用量工具 ─────────────────────────────────────────

// ── 状态栏配置：选项表（中文 label + 效果预览）──────────────────────

const CONTEXT_STYLE_ITEMS: { value: ContextStyle; label: string; preview: string }[] = [
  { value: "pct-window", label: "百分比 / 窗口", preview: "5.3%/1.0M" },
  { value: "used-window", label: "已用 / 窗口", preview: "256k/1.0M" },
  { value: "pct", label: "仅百分比", preview: "5.3%" },
  { value: "used", label: "仅已用", preview: "256k" },
  { value: "bar", label: "进度条 + 百分比", preview: "[██░░░░░░] 25%" },
];
const SPEED_STYLE_ITEMS: { value: SpeedStyle; label: string; preview: string }[] = [
  { value: "t/s", label: "简写 t/s", preview: "77.7 t/s" },
  { value: "tok/s", label: "完整单位", preview: "77.7 tok/s" },
  { value: "T/s", label: "大写单位", preview: "77.7 T/s" },
  { value: "liveAt", label: "流式时带已生成量", preview: "1.2k@77.7" },
];
const QUOTA_STYLE_ITEMS: { value: QuotaStyle; label: string; preview: string }[] = [
  { value: "compact", label: "紧凑（不带倒计时）", preview: "5h: 89% 7d: 72%" },
  { value: "with-clock-7d", label: "各自带倒计时（精确到分）", preview: "5h: 89% ◷ 4h15m 7d: 72% ◷ 2d" },
  { value: "nearest-clock-7d", label: "仅最近一个倒计时", preview: "5h: 89% 7d: 72% ◷ 4h15m" },
  { value: "largest-unit", label: "倒计时只显示最大单位", preview: "5h: 89% ◷ 4h 7d: 72% ◷ 2d" },
  { value: "with-balance", label: "月度余额 + 最近倒计时", preview: "$9.96 5h: 89% 7d: 72% ◷ 4h15m" },
  { value: "with-balance-largest", label: "月度余额 + 倒计时最大单位", preview: "$9.96 5h: 89% ◷ 4h 7d: 72% ◷ 2d" },
];
const QUOTA_POSITION_ITEMS: { value: QuotaPosition; label: string; preview: string }[] = [
  { value: "top", label: "第一行（指标栏）", preview: "... | 5h: 13% ◷ 3h 7d: 86% ◷ 6d" },
  { value: "bottom", label: "第二行（插件前）", preview: "~ │ 5h: 13% ◷ 3h 7d: 86% ◷ 6d │ ..." },
];

/** 显示内容分组（面板按组展示，组内顺序即 footer 中的顺序） */
const DISPLAY_GROUPS: { group: string; keys: DisplayKey[] }[] = [
  { group: "用量", keys: ["output", "cost", "input", "totalTokens", "cacheHit"] },
  { group: "性能", keys: ["speed", "latency", "thinking"] },
  { group: "状态", keys: ["context", "quota"] },
  { group: "元信息", keys: ["elapsed"] },
];
const DISPLAY_ITEM_NAMES: Record<DisplayKey, string> = {
  output: "输出 token",
  cost: "会话花费",
  input: "输入 token",
  totalTokens: "总 token",
  cacheHit: "缓存命中",
  speed: "速度",
  latency: "首 token 延迟",
  context: "上下文占用",
  quota: "套餐余量",
  thinking: "思考强度",
  elapsed: "会话时长",
};

const QUOTA_CONTENT_NAMES: Record<QuotaContentKey, string> = {
  interval5h: "5h 窗口",
  weekly7d: "7d 周窗口",
  balance: "剩余额度 / 余额",
  used: "已用额度",
  total: "总额度",
  percent: "剩余百分比",
};

const BALANCE_UNIT_ITEMS: { value: BalanceUnit; label: string; preview: (digits: number) => string }[] = [
  { value: "credits", label: "积分 (◈)", preview: (d) => formatBalanceValue(100.5, d, "credits") },
  { value: "cny", label: "人民币 (¥)", preview: (d) => formatBalanceValue(100.5, d, "cny") },
  { value: "usd", label: "美刀 ($)", preview: (d) => formatBalanceValue(100.5, d, "usd") },
];

function defaultBalanceUnit(plan: TokenPlan): BalanceUnit {
  if (plan.id === "openai-credits") return "credits";
  if (plan.id === "commandcodego") return "usd";
  return "cny";
}

/** 套餐段格式化上下文：样式 + 各项精度 + 余额单位 + 展示内容开关 */
function planFormatCtx(provider?: string): PlanFormatContext {
  return {
    style: displayConfig.quotaStyle,
    percentDigits: displayConfig.precision.quotaPercent,
    amountDigits: displayConfig.precision.balanceAmount,
    balanceUnit: provider ? tokenConfig?.providerBalanceUnits?.[provider] : undefined,
    content: displayConfig.quotaContent,
  };
}

/** 面板右侧示例值：随当前精度联动，选之前就看到效果 */
function displayItemPreview(key: DisplayKey, cfg: DisplayConfig): string {
  const P = cfg.precision;
  switch (key) {
    case "output": return "↓" + formatTokens(804, P.token);
    case "cost": return formatAmount(0.12, P.costAmount);
    case "input": return "↑" + formatTokens(128400, P.token);
    case "totalTokens": return "Σ" + formatTokens(129204, P.token);
    case "cacheHit": return "CH " + formatPercent(82, P.cacheHitPercent);
    case "speed": return formatSpeed(77.7, P.speed) + " t/s";
    case "latency": return "TTFT " + formatLatency(420);
    case "context": return "ctx " + formatPercent(5.3, P.contextPercent) + "/" + formatTokens(1000000, P.token);
    case "quota": return "5h: " + formatPercent(89, P.quotaPercent) + " ◷ 4h15m";
    case "thinking": return "TH high";
    case "elapsed": return "T+" + formatDuration(72 * 60 * 1000);
  }
}

function groupDigitLabel(values: number[]): string {
  return values.every((v) => v === values[0]) ? `${values[0]}位` : "混合";
}

/** 精度摘要（菜单项右侧显示） */
function precisionSummary(p: PrecisionConfig): string {
  const tokenLabel = p.token === "auto" ? "自适应" : p.token === 0 ? "整数" : "1位";
  const pctLabel = groupDigitLabel([p.contextPercent, p.cacheHitPercent, p.quotaPercent, p.speed]);
  const amtLabel = groupDigitLabel([p.costAmount, p.balanceAmount]);
  return `token ${tokenLabel} · 百分比/速率 ${pctLabel} · 金额 ${amtLabel}`;
}

function styleLabel<T extends string>(items: { value: T; label: string }[], value: T): string {
  return items.find((i) => i.value === value)?.label ?? value;
}

function alignMenuRows(rows: [string, string?][], gap = 4): string[] {
  const maxLeft = Math.max(0, ...rows.filter(([, r]) => r !== undefined).map(([l]) => visibleWidth(l)));
  return rows.map(([left, right]) => {
    if (right === undefined) return left;
    const pad = Math.max(gap, maxLeft - visibleWidth(left) + gap);
    return `${left}${" ".repeat(pad)}${right}`;
  });
}

/** 样式单选：中文 label + 效果预览，选中即保存并刷新 footer */
async function pickStyleOption<T extends string>(
  ctx: ExtensionContext,
  title: string,
  items: { value: T; label: string; preview: string }[],
  current: T,
  onPick: (value: T) => Promise<void>,
): Promise<void> {
  const options = alignMenuRows(
    items.map((i) => [(current === i.value ? "● " : "○ ") + i.label, i.preview]),
  );
  const choice = await ctx.ui.select(title, options);
  const idx = choice ? options.indexOf(choice) : -1;
  const picked = idx >= 0 ? items[idx] : undefined;
  if (picked && picked.value !== current) await onPick(picked.value);
}

async function configureDisplayItems(ctx: ExtensionContext, signal: AbortSignal): Promise<void> {
  const allDisplayKeys = DISPLAY_GROUPS.flatMap((g) => g.keys);
  const saveItems = async (items: Record<DisplayKey, boolean>) => {
    const prevQuota = displayConfig.items.quota;
    displayConfig = { ...displayConfig, items };
    await saveDisplayConfig(displayConfig);
    if (signal.aborted) return;
    if (!prevQuota && displayConfig.items.quota) refreshQuotaInBackground(ctx);
    requestFooterRender?.();
  };

  if (ctx.mode === "tui" && typeof ctx.ui?.custom === "function") {
    const entries: ToggleEntry[] = DISPLAY_GROUPS.flatMap((g) =>
      g.keys.map((k) => ({
        id: k,
        primary: DISPLAY_ITEM_NAMES[k],
        badge: displayItemPreview(k, displayConfig),
        group: g.group,
      })),
    );
    const initialMarked = allDisplayKeys.filter((k) => displayConfig.items[k]);
    await ctx.ui.custom<string[] | null>(
      (tui: any, theme: any, keybindings: any, done: (value: string[] | null) => void) =>
        new ToggleSelectorComponent(
          tui,
          {
            title: "状态栏显示内容",
            subtitle: "勾选 = 在 footer 中显示该项（右侧为当前精度下的效果）",
            countLabel: "显示",
          },
          entries,
          initialMarked,
          keybindings,
          theme,
          done,
          async (ids) => {
            if (signal.aborted) return;
            const marked = new Set(ids);
            await saveItems(
              Object.fromEntries(allDisplayKeys.map((k) => [k, marked.has(k)])) as Record<DisplayKey, boolean>,
            );
          },
        ),
    );
    return;
  }

  while (!signal.aborted) {
    const options = alignMenuRows([
      ...allDisplayKeys.map((k): [string, string] => [
        `${displayConfig.items[k] ? "[✓]" : "[ ]"} ${DISPLAY_ITEM_NAMES[k]}`,
        displayItemPreview(k, displayConfig),
      ]),
      ["完成"],
    ]);
    const choice = await ctx.ui.select("选择要切换显示的项目", options);
    if (!choice || choice === "完成" || signal.aborted) break;
    const idx = options.indexOf(choice);
    if (idx >= 0 && idx < allDisplayKeys.length) {
      const key = allDisplayKeys[idx];
      await saveItems({ ...displayConfig.items, [key]: !displayConfig.items[key] });
    }
  }
}

async function configureDisplayStyles(ctx: ExtensionContext, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    const choice = await ctx.ui.select("展示样式", alignMenuRows([
      ["上下文样式", styleLabel(CONTEXT_STYLE_ITEMS, displayConfig.contextStyle)],
      ["速率样式", styleLabel(SPEED_STYLE_ITEMS, displayConfig.speedStyle)],
      ["套餐样式", styleLabel(QUOTA_STYLE_ITEMS, displayConfig.quotaStyle)],
    ]));
    if (!choice || signal.aborted) return;
    if (choice.startsWith("上下文样式")) {
      await pickStyleOption(ctx, "上下文样式", CONTEXT_STYLE_ITEMS, displayConfig.contextStyle, async (v) => {
        if (signal.aborted) return;
        displayConfig = { ...displayConfig, contextStyle: v };
        await saveDisplayConfig(displayConfig);
        requestFooterRender?.();
      });
    } else if (choice.startsWith("速率样式")) {
      await pickStyleOption(ctx, "速率样式", SPEED_STYLE_ITEMS, displayConfig.speedStyle, async (v) => {
        if (signal.aborted) return;
        displayConfig = { ...displayConfig, speedStyle: v };
        await saveDisplayConfig(displayConfig);
        requestFooterRender?.();
      });
    } else {
      await pickStyleOption(ctx, "套餐样式", QUOTA_STYLE_ITEMS, displayConfig.quotaStyle, async (v) => {
        if (signal.aborted) return;
        displayConfig = { ...displayConfig, quotaStyle: v };
        await saveDisplayConfig(displayConfig);
        if (signal.aborted) return;
        await refreshQuotaOnce(ctx);
        if (!signal.aborted) requestFooterRender?.();
      });
    }
  }
}

async function configurePrecision(ctx: ExtensionContext, signal: AbortSignal): Promise<void> {
  const apply = async (patch: Partial<PrecisionConfig>) => {
    if (signal.aborted) return;
    displayConfig = { ...displayConfig, precision: { ...displayConfig.precision, ...patch } };
    await saveDisplayConfig(displayConfig);
    if (signal.aborted) return;
    await refreshQuotaOnce(ctx);
    if (!signal.aborted) requestFooterRender?.();
  };

  while (!signal.aborted) {
    const P = displayConfig.precision;
    const tokenLabel = P.token === "auto" ? "自适应" : P.token === 0 ? "整数" : "1 位";
    const pctLabel = groupDigitLabel([P.contextPercent, P.cacheHitPercent, P.quotaPercent, P.speed]);
    const amtLabel = groupDigitLabel([P.costAmount, P.balanceAmount]);
    const choice = await ctx.ui.select("数值精度", alignMenuRows([
      ["token 缩写", "当前 " + tokenLabel],
      ["百分比与速率", "当前 " + pctLabel],
      ["金额小数位", "当前 " + amtLabel],
    ]));
    if (!choice || signal.aborted) return;

    if (choice.startsWith("token")) {
      const c = await ctx.ui.select("token 缩写精度", alignMenuRows([
        ["自适应", formatTokens(128400, "auto")],
        ["整数", formatTokens(128400, 0)],
        ["1 位小数", formatTokens(128400, 1)],
      ]));
      const next = c ? (c.startsWith("整数") ? 0 : c.startsWith("1 位") ? 1 : "auto") : null;
      if (next !== null && next !== P.token) await apply({ token: next as TokenPrecision });
    } else if (choice.startsWith("百分比与速率")) {
      const c = await ctx.ui.select(
        "百分比与速率小数位",
        alignMenuRows([0, 1, 2].map((d): [string, string] => [`${d} 位`, `CH ${formatPercent(82.4, d)} · ${formatSpeed(77.7, d)} t/s`])),
      );
      const d = c ? parseInt(c[0], 10) : NaN;
      if (!Number.isNaN(d)) {
        const v = d as 0 | 1 | 2;
        await apply({ contextPercent: v, cacheHitPercent: v, quotaPercent: v, speed: v });
      }
    } else {
      const c = await ctx.ui.select(
        "金额小数位",
        alignMenuRows([1, 2].map((d): [string, string] => [`${d} 位`, formatAmount(12.34, d, "¥")])),
      );
      const d = c ? parseInt(c[0], 10) : NaN;
      if (!Number.isNaN(d)) {
        const v = d as 1 | 2;
        await apply({ costAmount: v, balanceAmount: v });
      }
    }
  }
}

async function configureStatusBar(ctx: ExtensionContext, signal: AbortSignal): Promise<void> {
  const allDisplayKeys = DISPLAY_GROUPS.flatMap((g) => g.keys);
  while (!signal.aborted) {
    const enabledCount = allDisplayKeys.filter((k) => displayConfig.items[k]).length;
    const choice = await ctx.ui.select("状态栏配置", alignMenuRows([
      ["显示内容", "已开 " + enabledCount + "/" + allDisplayKeys.length],
      ["展示样式", "上下文 · 速率 · 套餐"],
      ["数值精度", precisionSummary(displayConfig.precision)],
      ["恢复默认"],
    ]));
    if (!choice || signal.aborted) return;

    if (choice.startsWith("显示内容")) {
      await configureDisplayItems(ctx, signal);
    } else if (choice.startsWith("展示样式")) {
      await configureDisplayStyles(ctx, signal);
    } else if (choice.startsWith("数值精度")) {
      await configurePrecision(ctx, signal);
    } else if (choice === "恢复默认") {
      const ok = await ctx.ui.confirm("恢复默认", "显示项、样式、精度全部恢复默认？");
      if (ok && !signal.aborted) {
        displayConfig = normalizeDisplayConfig({});
        await saveDisplayConfig(displayConfig);
        if (signal.aborted) return;
        if (displayConfig.items.quota) refreshQuotaInBackground(ctx);
        requestFooterRender?.();
        ctx.ui.notify("已恢复默认显示配置", "info");
      }
    }
  }
}

async function configureQuotaContent(
  ctx: ExtensionContext,
  plan: TokenPlan | null,
  signal: AbortSignal,
): Promise<void> {
  const keys: readonly QuotaContentKey[] = plan?.supportedContents?.length
    ? plan.supportedContents
    : ["interval5h", "weekly7d"];
  const saveContent = async (next: Record<QuotaContentKey, boolean>) => {
    displayConfig = { ...displayConfig, quotaContent: next };
    await saveDisplayConfig(displayConfig);
    if (signal.aborted) return;
    await refreshQuotaOnce(ctx);
    if (!signal.aborted) requestFooterRender?.();
  };

  if (ctx.mode === "tui" && typeof ctx.ui?.custom === "function") {
    const entries: ToggleEntry[] = keys.map((k) => ({ id: k, primary: QUOTA_CONTENT_NAMES[k] }));
    const initialMarked = keys.filter((k) => displayConfig.quotaContent[k]);
    await ctx.ui.custom<string[] | null>(
      (tui: any, theme: any, keybindings: any, done: (value: string[] | null) => void) =>
        new ToggleSelectorComponent(
          tui,
          {
            title: `${plan?.name ?? "套餐"} 展示内容`,
            subtitle: "勾选 = 在状态栏该段中显示",
            countLabel: "显示",
          },
          entries,
          initialMarked,
          keybindings,
          theme,
          done,
          async (ids) => {
            if (signal.aborted) return;
            const marked = new Set(ids);
            const next = { ...displayConfig.quotaContent };
            for (const k of keys) next[k] = marked.has(k);
            await saveContent(next);
          },
        ),
    );
    return;
  }

  while (!signal.aborted) {
    const options = [
      ...keys.map((k) => `${displayConfig.quotaContent[k] ? "[✓]" : "[ ]"} ${QUOTA_CONTENT_NAMES[k]}`),
      "完成",
    ];
    const choice = await ctx.ui.select("选择套餐展示内容", options);
    if (!choice || choice === "完成" || signal.aborted) break;
    const idx = options.indexOf(choice);
    if (idx >= 0 && idx < keys.length) {
      const k = keys[idx];
      await saveContent({ ...displayConfig.quotaContent, [k]: !displayConfig.quotaContent[k] });
    }
  }
}

async function configureQuotaPlan(ctx: ExtensionContext, signal: AbortSignal): Promise<"done" | "back"> {
  while (!signal.aborted) {
    const provider = ctx.model?.provider;
    const activePlan = resolveActivePlan(provider);
    const planLabel = provider ? (activePlan?.name ?? "未启用") : "需先选择模型";
    const ttl = tokenConfig?.ttl || 60;
    const timeoutSec = Math.round((tokenConfig?.quotaTimeoutMs ?? DEFAULT_QUOTA_TIMEOUT_MS) / 1000);

    const rows: [string, string][] = [
      ["选择套餐", "当前：" + planLabel],
    ];
    if (activePlan?.queryModes?.length && provider) {
      const curModeId = tokenConfig?.providerQueryModes?.[provider] ?? activePlan.queryModes[0].id;
      const curModeLabel = activePlan.queryModes.find((m) => m.id === curModeId)?.label ?? curModeId;
      rows.push(["查询方式", curModeLabel]);
    }
    if (activePlan) {
      const styleKind = activePlan.styleKind ?? "window";
      const contentKeys = activePlan.supportedContents ?? ["interval5h", "weekly7d"];
      const openCount = contentKeys.filter((k) => displayConfig.quotaContent[k]).length;
      if (styleKind === "window" || styleKind === "both") {
        rows.push(["展示样式", styleLabel(QUOTA_STYLE_ITEMS, displayConfig.quotaStyle)]);
      }
      if ((styleKind === "balance" || styleKind === "both") && provider) {
        const curUnit = tokenConfig?.providerBalanceUnits?.[provider] ?? defaultBalanceUnit(activePlan);
        const unitLabel = BALANCE_UNIT_ITEMS.find((u) => u.value === curUnit)?.label ?? curUnit;
        rows.push(["余额单位", tokenConfig?.providerBalanceUnits?.[provider] ? unitLabel : `${unitLabel}（默认）`]);
      }
      rows.push(["展示内容", `已开 ${openCount}/${contentKeys.length}`]);
      rows.push(["显示位置", styleLabel(QUOTA_POSITION_ITEMS, displayConfig.quotaPosition)]);
    }
    rows.push(["查询间隔", ttl + "s"], ["查询超时", timeoutSec + "s"]);

    const choice = await ctx.ui.select("套餐配额配置", alignMenuRows(rows));
    if (!choice || signal.aborted) return "back";

    if (choice.startsWith("选择套餐")) {
      if (!provider) {
        ctx.ui.notify("无法获取当前供应商，请先切换对话", "warning");
        continue;
      }
      const picked = await pickQuotaPlan(ctx, provider);
      if (signal.aborted) return "done";
      if (!picked) continue;
      const plan = picked === "关闭" ? null : (BUILTIN_PLANS.find((p) => p.name === picked) ?? null);
      if (picked !== "关闭" && !plan) continue;
      await applyQuotaPlan(ctx, provider, plan, signal);
      if (!plan) return "done";
      continue;
    }

    if (choice.startsWith("查询方式") && activePlan?.queryModes?.length && provider) {
      const modes = activePlan.queryModes;
      const curId = tokenConfig?.providerQueryModes?.[provider] ?? modes[0].id;
      const options = modes.map((m) => `${m.id === curId ? "● " : "○ "}${m.label}`);
      const picked = await ctx.ui.select(`${activePlan.name} 查询方式`, options);
      const idx = picked ? options.indexOf(picked) : -1;
      const nextMode = idx >= 0 ? modes[idx] : undefined;
      if (nextMode && nextMode.id !== curId && !signal.aborted) {
        tokenConfig = {
          ...DEFAULT_TOKEN_CONFIG,
          ...tokenConfig,
          providerQueryModes: { ...tokenConfig?.providerQueryModes, [provider]: nextMode.id },
        };
        await saveTokenConfig(tokenConfig);
        if (signal.aborted) return "done";
        await refreshQuotaOnce(ctx, true);
        if (!signal.aborted) {
          requestFooterRender?.();
          const st = quotaState as { error?: unknown } | null;
          ctx.ui.notify(
            st?.error
              ? `查询方式已设为「${nextMode.label}」，但查询失败：${formatQuotaError(quotaState)}`
              : `查询方式已设为「${nextMode.label}」`,
            "info",
          );
        }
      }
      continue;
    }

    if (choice.startsWith("余额单位") && activePlan && provider) {
      const curUnit = tokenConfig?.providerBalanceUnits?.[provider] ?? defaultBalanceUnit(activePlan);
      const items = BALANCE_UNIT_ITEMS.map((u) => ({
        value: u.value,
        label: u.label,
        preview: u.preview(displayConfig.precision.balanceAmount),
      }));
      await pickStyleOption(ctx, `${activePlan.name} 余额单位`, items, curUnit, async (v) => {
        if (signal.aborted) return;
        tokenConfig = {
          ...DEFAULT_TOKEN_CONFIG,
          ...tokenConfig,
          providerBalanceUnits: { ...tokenConfig?.providerBalanceUnits, [provider]: v },
        };
        await saveTokenConfig(tokenConfig);
        if (signal.aborted) return;
        await refreshQuotaOnce(ctx);
        if (!signal.aborted) requestFooterRender?.();
      });
      continue;
    }

    if (choice.startsWith("展示样式")) {
      await pickStyleOption(ctx, "套餐展示样式", QUOTA_STYLE_ITEMS, displayConfig.quotaStyle, async (v) => {
        if (signal.aborted) return;
        displayConfig = { ...displayConfig, quotaStyle: v };
        await saveDisplayConfig(displayConfig);
        if (signal.aborted) return;
        await refreshQuotaOnce(ctx);
        if (!signal.aborted) requestFooterRender?.();
      });
      continue;
    }

    if (choice.startsWith("展示内容")) {
      await configureQuotaContent(ctx, activePlan, signal);
      continue;
    }

    if (choice.startsWith("显示位置")) {
      await pickStyleOption(ctx, "套餐显示位置", QUOTA_POSITION_ITEMS, displayConfig.quotaPosition, async (v) => {
        if (signal.aborted) return;
        displayConfig = { ...displayConfig, quotaPosition: v };
        await saveDisplayConfig(displayConfig);
        if (!signal.aborted) requestFooterRender?.();
      });
      continue;
    }

    if (choice.startsWith("查询间隔")) {
      const input = await ctx.ui.input("输入刷新间隔（秒）", String(ttl));
      if (signal.aborted || !input) continue;
      const sec = parseInt(input, 10);
      if (Number.isNaN(sec) || sec < 10) {
        ctx.ui.notify("查询间隔必须 >= 10 秒", "warning");
      } else {
        tokenConfig = { ...DEFAULT_TOKEN_CONFIG, ...tokenConfig, ttl: sec };
        await saveTokenConfig(tokenConfig);
        if (signal.aborted) return "done";
        restartQuotaTimer?.();
        ctx.ui.notify("查询间隔已设为 " + sec + " 秒", "info");
      }
      continue;
    }

    if (choice.startsWith("查询超时")) {
      const input = await ctx.ui.input("输入配额查询超时（秒）", String(timeoutSec));
      if (signal.aborted || !input) continue;
      const sec = parseInt(input, 10);
      if (Number.isNaN(sec) || sec < 1 || sec > 120) {
        ctx.ui.notify("查询超时必须在 1-120 秒之间", "warning");
      } else {
        tokenConfig = {
          ...DEFAULT_TOKEN_CONFIG,
          ...tokenConfig,
          quotaTimeoutMs: sec * 1000,
        };
        await saveTokenConfig(tokenConfig);
        if (signal.aborted) return "done";
        ctx.ui.notify("查询超时已设为 " + sec + " 秒", "info");
        await refreshQuotaOnce(ctx, true);
        if (!signal.aborted) requestFooterRender?.();
      }
    }
  }
  return "back";
}
async function pickQuotaPlan(ctx: ExtensionContext, provider: string): Promise<string | null> {
  const options = ["关闭", ...BUILTIN_PLANS.filter((p) => supportsPlanProvider(p, provider)).map((p) => p.name)];
  if (ctx.mode === "tui" && typeof ctx.ui?.custom === "function") {
    const entries: ToggleEntry[] = options.map((name) => ({ id: name, primary: name }));
    const ids = await ctx.ui.custom<string[] | null>(
      (tui: any, theme: any, keybindings: any, done: (value: string[] | null) => void) =>
        new ToggleSelectorComponent(
          tui,
          {
            title: "选择 " + provider + " 的配额套餐",
            subtitle: "enter 选中即生效并关闭弹窗 · 直接输入可搜索过滤",
            countLabel: "套餐",
            mode: "single",
          },
          entries,
          [],
          keybindings,
          theme,
          done,
        ),
    );
    if (!ids || ids.length === 0) return null;
    return ids[0];
  }
  return (await ctx.ui.select("选择 " + provider + " 要显示配额的套餐（选中后关闭）", options)) ?? null;
}

/** 保存套餐选择（plan=null 表示关闭），刷新 footer 并提示结果。 */
async function applyQuotaPlan(ctx: ExtensionContext, provider: string, plan: TokenPlan | null, signal: AbortSignal): Promise<void> {
  const defaults: TokenConfig = { ...DEFAULT_TOKEN_CONFIG };
  const planId = plan ? plan.id : null;
  tokenConfig = tokenConfig
    ? { ...tokenConfig, providerPlans: { ...tokenConfig.providerPlans, [provider]: planId } }
    : { ...defaults, providerPlans: { [provider]: planId } };
  await saveTokenConfig(tokenConfig);
  if (signal.aborted) return;
  lastQuotaProvider = provider;
  quotaState = null;
  if (plan) await refreshQuotaOnce(ctx, true);
  if (signal.aborted) return;
  requestFooterRender?.();
  if (!plan) {
    ctx.ui.notify(provider + " 的套餐用量已关闭", "info");
    return;
  }
  // forceRefreshQuota 在上面同步改写了 quotaState，这里重新读取（TS 看不到跨 await 的副作用）
  const st = quotaState as { error?: unknown; [k: string]: unknown } | null;
  if (st?.error) {
    // 仅当 quotaState 带有 error 字段时（key 缺失 / API 错误 / 网络错误 / 无数据）才提示"查询失败"
    // 不能用 color === "err" 判断，因为 5h 剩余 < 20% 的正常状态也会用 err 颜色（仅用于 footer 高亮）
    ctx.ui.notify(`${plan.name} 配额查询失败：${formatQuotaError(quotaState)}`, "info");
  } else {
    ctx.ui.notify(plan.name + " 配额已启用", "info");
  }
}

const TOKEN_CONFIG_DIR = join(homedir(), ".pi/agent/extensions/token-stats");
const TOKEN_CONFIG_FILE = join(TOKEN_CONFIG_DIR, "config.json");


const DEFAULT_TOKEN_CONFIG: TokenConfig = {
  providerPlans: {},
  providerQueryModes: {},
  providerBalanceUnits: {},
  ttl: 60,
  quotaTimeoutMs: DEFAULT_QUOTA_TIMEOUT_MS,
};

const DISPLAY_CONFIG_FILE = join(TOKEN_CONFIG_DIR, "display-config.json");
// 默认组合：产出（↓↑Σ CH）+ 速度 + 思考强度 + 上下文 + 套餐，一屏看完会话全貌
const DEFAULT_DISPLAY_CONFIG: DisplayConfig = {
  items: {
    output: true,
    cost: false,
    input: true,
    totalTokens: true,
    cacheHit: true,
    speed: true,
    latency: false,
    context: true,
    quota: true,
    thinking: true,
    elapsed: false,
  },
  contextStyle: "used-window",
  speedStyle: "t/s",
  quotaStyle: "largest-unit",
  quotaPosition: "top",
  quotaContent: { ...DEFAULT_QUOTA_CONTENT },
  precision: {
    contextPercent: 1,
    cacheHitPercent: 0,
    quotaPercent: 0,
    token: "auto",
    speed: 1,
    costAmount: 2,
    balanceAmount: 1,
  },
};

let displayConfig: DisplayConfig = {
  ...DEFAULT_DISPLAY_CONFIG,
  items: { ...DEFAULT_DISPLAY_CONFIG.items },
  quotaContent: { ...DEFAULT_QUOTA_CONTENT },
  precision: { ...DEFAULT_DISPLAY_CONFIG.precision },
};
// ── 勾选组件（样式与交互对齐内置 /scoped-models 选择器）─────────────

interface ToggleEntry {
  id: string;
  primary: string;
  badge?: string;
  /** 分组标题（勾选面板按组分隔展示，仅用于显示） */
  group?: string;
  detail?: string;
}

interface ToggleSelectorOptions {
  title: string;
  subtitle: string;
  countLabel: string;
  /** single：enter 选中即返回（单选，如套餐选择）；toggle：勾选 + ctrl+s 保存（默认）。 */
  mode?: "toggle" | "single";
}

/**
 * 勾选组件：↑↓ 选择、enter 切换勾选、ctrl+a 全选、ctrl+x 清空、
 * ctrl+s 保存、esc 取消；支持模糊搜索过滤；条目按注册顺序固定展示（勾选不改变排序），
 * 可选 group 字段渲染分组标题。仅限 TUI 模式通过 ctx.ui.custom() 挂载；
 * done(ids) 保存，done(null) 取消。mode="single" 时为单选：enter 选中即返回。
 */
class ToggleSelectorComponent extends Container {
  private entriesById = new Map<string, ToggleEntry>();
  private allIds: string[] = [];
  private markedIds: string[];
  private filteredItems: { entry: ToggleEntry; marked: boolean }[] = [];
  private selectedIndex = 0;
  private searchInput: Input;
  private listContainer: Container;
  private footerText: Text;
  private readonly maxVisible = 10;
  private isDirty = false;
  private saving = false;
  private saveNote = "";
  private readonly options: ToggleSelectorOptions;
  private readonly tui: any;
  private readonly keybindings: any;
  private readonly theme: any;
  private readonly done: (result: string[] | null) => void;
  private readonly onSave?: (ids: string[]) => void | Promise<void>;

  constructor(
    tui: any,
    options: ToggleSelectorOptions,
    entries: ToggleEntry[],
    initialMarked: string[],
    keybindings: any,
    theme: any,
    done: (result: string[] | null) => void,
    onSave?: (ids: string[]) => void | Promise<void>,
  ) {
    super();
    this.options = options;
    this.tui = tui;
    this.keybindings = keybindings;
    this.theme = theme;
    this.done = done;
    this.onSave = onSave;
    this.markedIds = [...initialMarked];
    for (const entry of entries) {
      this.entriesById.set(entry.id, entry);
      this.allIds.push(entry.id);
    }
    const border = this.theme.fg("border", "─".repeat(56));
    this.addChild(new Text(border, 0, 0));
    this.addChild(new Spacer(1));
    this.addChild(new Text(this.theme.fg("accent", this.theme.bold(options.title)), 0, 0));
    this.addChild(
      new Text(
        this.theme.fg(
          "muted",
          options.mode === "single" ? options.subtitle : `${options.subtitle} · ${this.keyLabel("app.models.save")} 保存`,
        ),
        0, 0,
      ),
    );
    this.addChild(new Spacer(1));
    this.searchInput = new Input();
    this.addChild(this.searchInput);
    this.addChild(new Spacer(1));
    this.listContainer = new Container();
    this.addChild(this.listContainer);
    this.addChild(new Spacer(1));
    this.footerText = new Text("", 0, 0);
    this.addChild(this.footerText);
    this.addChild(new Text(border, 0, 0));
    this.refresh();
  }

  private keyLabel(id: string): string {
    try {
      const keys = this.keybindings?.getKeys?.(id);
      return Array.isArray(keys) && keys.length > 0 ? keys.join("/") : "";
    } catch {
      return "";
    }
  }

  private buildItems() {
    // 固定按注册顺序展示：勾选不改变排序，操作时条目不跳动、分组不重复割裂
    const markedSet = new Set(this.markedIds);
    return this.allIds
      .filter((id) => this.entriesById.has(id))
      .map((id) => ({ entry: this.entriesById.get(id) as ToggleEntry, marked: markedSet.has(id) }));
  }

  /** ctrl+s：触发保存但不关闭组件，留在当前界面继续调整；esc 才退出。 */
  private triggerSave(): void {
    if (this.saving) return;
    if (!this.onSave) {
      this.done([...this.markedIds]);
      return;
    }
    this.saving = true;
    this.saveNote = "";
    this.footerText.setText(this.theme.fg("dim", "  保存中..."));
    const ids = [...this.markedIds];
    Promise.resolve()
      .then(() => this.onSave!(ids))
      .then(() => {
        this.saving = false;
        this.isDirty = false;
        this.saveNote = "已保存";
        this.refresh();
        this.tui?.requestRender?.();
      })
      .catch((e) => {
        this.saving = false;
        this.saveNote = `保存失败：${e instanceof Error ? e.message : String(e)}`;
        this.refresh();
        this.tui?.requestRender?.();
      });
  }

  private getFooterText(): string {
    const single = this.options.mode === "single";
    const parts = single
      ? [
          `${this.keyLabel("tui.select.confirm")} 选中并关闭`,
          "直接输入可搜索过滤",
          "esc 取消",
          `共 ${this.filteredItems.length} 项`,
        ]
      : [
          `${this.keyLabel("tui.select.confirm")} 切换`,
          `${this.keyLabel("app.models.enableAll")} 全选`,
          `${this.keyLabel("app.models.clearAll")} 清空`,
          `${this.keyLabel("app.models.save")} 保存`,
          "esc 取消",
          `${this.options.countLabel} ${this.markedIds.length}/${this.allIds.length}`,
        ];
    const text = `  ${parts.join(" · ")}${this.saveNote ? ` · ${this.saveNote}` : ""}`;
    return this.isDirty ? this.theme.fg("dim", text) + this.theme.fg("warning", " （未保存）") : this.theme.fg("dim", text);
  }

  private refresh(): void {
    const query = this.searchInput.getValue();
    const items = this.buildItems();
    this.filteredItems = query ? fuzzyFilter(items, query, (item) => item.entry.primary) : items;
    if (this.selectedIndex >= this.filteredItems.length) {
      this.selectedIndex = Math.max(0, this.filteredItems.length - 1);
    }
    this.updateList();
    this.footerText.setText(this.getFooterText());
  }

  private updateList(): void {
    this.listContainer.clear();
    if (this.filteredItems.length === 0) {
      this.listContainer.addChild(new Text(this.theme.fg("muted", "  没有匹配的条目"), 0, 0));
      return;
    }
    const startIndex = Math.max(
      0,
      Math.min(this.selectedIndex - Math.floor(this.maxVisible / 2), this.filteredItems.length - this.maxVisible),
    );
    const endIndex = Math.min(startIndex + this.maxVisible, this.filteredItems.length);
    // 分组标题：醒目分隔（色块 + 标题 + 横线），组间留白；分页时先补上当前页首项所属分组
    let lastGroup: string | undefined;
    if (startIndex > 0) {
      const g = this.filteredItems[startIndex]?.entry.group;
      if (g) {
        lastGroup = g;
        this.addGroupHeader(g, true);
      }
    }
    const hasBadge = this.filteredItems.some((i) => !!i.entry.badge);
    const maxPrimary = hasBadge
      ? Math.max(0, ...this.allIds.map((id) => visibleWidth(this.entriesById.get(id)?.primary ?? "")))
      : 0;
    for (let i = startIndex; i < endIndex; i++) {
      const item = this.filteredItems[i];
      if (item.entry.group && item.entry.group !== lastGroup) {
        if (lastGroup !== undefined) this.listContainer.addChild(new Spacer(1));
        lastGroup = item.entry.group;
        this.addGroupHeader(item.entry.group, false);
      }
      const isSelected = i === this.selectedIndex;
      const prefix = isSelected ? this.theme.fg("accent", "→ ") : "  ";
      // 层次：光标行 accent > 已勾选正常色 > 未勾选 dim
      const base = this.options.mode === "single" || item.marked
        ? item.entry.primary
        : this.theme.fg("dim", item.entry.primary);
      const primary = isSelected ? this.theme.fg("accent", item.entry.primary) : base;
      const pad = hasBadge ? " ".repeat(Math.max(2, maxPrimary - visibleWidth(item.entry.primary) + 2)) : "";
      const badge = item.entry.badge ? this.theme.fg("muted", `${pad}${item.entry.badge}`) : "";
      const status = this.options.mode === "single" ? "" : item.marked ? this.theme.fg("success", " ✓") : this.theme.fg("dim", " ✗");
      this.listContainer.addChild(new Text(`${prefix}${primary}${badge}${status}`, 0, 0));
    }
    if (startIndex > 0 || endIndex < this.filteredItems.length) {
      this.listContainer.addChild(
        new Text(this.theme.fg("muted", `  (${this.selectedIndex + 1}/${this.filteredItems.length})`), 0, 0),
      );
    }
    const selected = this.filteredItems[this.selectedIndex];
    if (selected?.entry.detail) {
      this.listContainer.addChild(new Spacer(1));
      this.listContainer.addChild(new Text(this.theme.fg("muted", `  ${selected.entry.detail}`), 0, 0));
    }
  }

  /** 分组标题行：accent 色块 + 粗体标题 + 淡色横线，与条目形成清晰层次 */
  private addGroupHeader(group: string, continued: boolean): void {
    const title = (continued ? "  … " : "▌ ") + group;
    const line = this.theme.fg("border", " " + "─".repeat(Math.max(4, 44 - visibleWidth(title))));
    this.listContainer.addChild(new Text(this.theme.fg("accent", this.theme.bold(title)) + line, 0, 0));
  }

  handleInput(data: string): void {
    const kb = this.keybindings;
    if (kb.matches(data, "tui.select.up")) {
      if (this.filteredItems.length === 0) return;
      this.selectedIndex = this.selectedIndex === 0 ? this.filteredItems.length - 1 : this.selectedIndex - 1;
      this.updateList();
      return;
    }
    if (kb.matches(data, "tui.select.down")) {
      if (this.filteredItems.length === 0) return;
      this.selectedIndex = this.selectedIndex === this.filteredItems.length - 1 ? 0 : this.selectedIndex + 1;
      this.updateList();
      return;
    }
    if (kb.matches(data, "tui.select.confirm")) {
      const item = this.filteredItems[this.selectedIndex];
      if (this.options.mode === "single") {
        if (item) this.done([item.entry.id]);
        return;
      }
      if (item) {
        const index = this.markedIds.indexOf(item.entry.id);
        if (index >= 0) this.markedIds.splice(index, 1);
        else this.markedIds.push(item.entry.id);
        this.isDirty = true;
        this.refresh();
      }
      return;
    }
    if (kb.matches(data, "app.models.enableAll")) {
      if (this.options.mode === "single") return;
      const targets = this.searchInput.getValue() ? this.filteredItems.map((i) => i.entry.id) : this.allIds;
      for (const id of targets) {
        if (!this.markedIds.includes(id)) this.markedIds.push(id);
      }
      this.isDirty = true;
      this.refresh();
      return;
    }
    if (kb.matches(data, "app.models.clearAll")) {
      if (this.options.mode === "single") return;
      if (this.searchInput.getValue()) {
        const targets = new Set(this.filteredItems.map((i) => i.entry.id));
        this.markedIds = this.markedIds.filter((id) => !targets.has(id));
      } else {
        this.markedIds = [];
      }
      this.isDirty = true;
      this.refresh();
      return;
    }
    if (kb.matches(data, "app.models.save")) {
      if (this.options.mode === "single") return;
      this.triggerSave();
      return;
    }
    if (matchesKey(data, Key.ctrl("c"))) {
      if (this.searchInput.getValue()) {
        this.searchInput.setValue("");
        this.refresh();
      } else {
        this.done(null);
      }
      return;
    }
    if (matchesKey(data, Key.escape)) {
      this.done(null);
      return;
    }
    this.searchInput.handleInput(data);
    this.refresh();
  }
}

// ── 内置套餐定义 ─────────────────────────────────────────

// ── 配置文件操作 ─────────────────────────────────────────

async function loadTokenConfig(): Promise<TokenConfig> {
  try {
    if (existsSync(TOKEN_CONFIG_FILE)) {
      const raw = await readFile(TOKEN_CONFIG_FILE, "utf-8");
      const parsed = JSON.parse(raw) as Partial<TokenConfig>;
      const merged: TokenConfig = { ...DEFAULT_TOKEN_CONFIG, ...parsed };
      // 超时容错：老配置没有该字段时合并已补上默认值；写成非法值则回落默认
      if (!Number.isFinite(merged.quotaTimeoutMs) || merged.quotaTimeoutMs <= 0) {
        merged.quotaTimeoutMs = DEFAULT_TOKEN_CONFIG.quotaTimeoutMs;
      }
      return merged;
    }
  } catch {}
  return { ...DEFAULT_TOKEN_CONFIG };
}

async function saveTokenConfig(cfg: TokenConfig) {
  await mkdir(TOKEN_CONFIG_DIR, { recursive: true });
  await writeFile(TOKEN_CONFIG_FILE, JSON.stringify(cfg, null, 2), "utf-8");
}

/** 迁移并归一化旧配置：新增字段取默认、quota5h/quotaWeek 双开关合并为 quota、精度容错 */
function normalizeDisplayConfig(saved: any): DisplayConfig {
  const items = { ...DEFAULT_DISPLAY_CONFIG.items };
  const savedItems = (saved && typeof saved === "object" && saved.items) || {};
  for (const key of Object.keys(items) as DisplayKey[]) {
    if (typeof savedItems[key] === "boolean") items[key] = savedItems[key];
  }
  // 旧配置用两个独立开关控制额度段（5h / 周），任一开启即视为额度段可见
  if (typeof savedItems.quota5h === "boolean" || typeof savedItems.quotaWeek === "boolean") {
    items.quota = !!(savedItems.quota5h || savedItems.quotaWeek);
  }
  const p = (saved && typeof saved === "object" && saved.precision) || {};
  const digits = <T extends number>(v: unknown, allowed: readonly T[], dflt: T): T =>
    typeof v === "number" && allowed.includes(v as T) ? (v as T) : dflt;
  // 旧配置的 percent 只作用于上下文（套餐当时还是写死取整），amount 对应会话花费
  const oldPercent = digits(p.percent, [0, 1, 2] as const, 1);
  const oldAmount = digits(p.amount, [1, 2] as const, 2);
  const quotaContent = { ...DEFAULT_QUOTA_CONTENT };
  const savedQC = (saved && typeof saved === "object" && saved.quotaContent) || {};
  for (const key of Object.keys(quotaContent) as QuotaContentKey[]) {
    if (typeof savedQC[key] === "boolean") quotaContent[key] = savedQC[key];
  }
  // 迁移临时试验过的 bottom-clock* 样式回标准样式（默认第一排）
  const rawQuotaStyle = saved?.quotaStyle;
  let quotaStyle: QuotaStyle = isQuotaStyle(rawQuotaStyle) ? rawQuotaStyle : DEFAULT_DISPLAY_CONFIG.quotaStyle;
  const quotaPosition: QuotaPosition = saved?.quotaPosition === "bottom" ? "bottom" : "top";
  if (rawQuotaStyle === "bottom-clock") {
    quotaStyle = "with-clock-7d";
  } else if (rawQuotaStyle === "bottom-clock-largest") {
    quotaStyle = "largest-unit";
  }
  return {
    items,
    contextStyle: isContextStyle(saved?.contextStyle) ? saved.contextStyle : DEFAULT_DISPLAY_CONFIG.contextStyle,
    speedStyle: isSpeedStyle(saved?.speedStyle) ? saved.speedStyle : DEFAULT_DISPLAY_CONFIG.speedStyle,
    quotaStyle,
    quotaPosition,
    quotaContent,
    precision: {
      contextPercent: digits(p.contextPercent, [0, 1, 2] as const, oldPercent),
      cacheHitPercent: digits(p.cacheHitPercent, [0, 1, 2] as const, 0),
      quotaPercent: digits(p.quotaPercent, [0, 1, 2] as const, 0),
      token: p.token === 0 || p.token === 1 ? p.token : "auto",
      speed: digits(p.speed, [0, 1, 2] as const, 1),
      costAmount: digits(p.costAmount, [1, 2] as const, oldAmount),
      balanceAmount: digits(p.balanceAmount, [1, 2] as const, 1),
    },
  };
}

async function loadDisplayConfig(): Promise<DisplayConfig> {
  try {
    if (existsSync(DISPLAY_CONFIG_FILE)) {
      const raw = await readFile(DISPLAY_CONFIG_FILE, "utf-8");
      return normalizeDisplayConfig(JSON.parse(raw));
    }
  } catch {}
  return {
    ...DEFAULT_DISPLAY_CONFIG,
    items: { ...DEFAULT_DISPLAY_CONFIG.items },
    quotaContent: { ...DEFAULT_QUOTA_CONTENT },
    precision: { ...DEFAULT_DISPLAY_CONFIG.precision },
  };
}

function isContextStyle(v: unknown): v is ContextStyle {
  return typeof v === "string" && ["pct-window", "used-window", "pct", "used", "bar"].includes(v);
}
function isSpeedStyle(v: unknown): v is SpeedStyle {
  return typeof v === "string" && ["t/s", "tok/s", "T/s", "liveAt"].includes(v);
}
function isQuotaStyle(v: unknown): v is QuotaStyle {
  return typeof v === "string" && ["compact", "with-clock-7d", "nearest-clock-7d", "largest-unit", "with-balance", "with-balance-largest"].includes(v);
}

async function saveDisplayConfig(cfg: DisplayConfig) {
  await mkdir(TOKEN_CONFIG_DIR, { recursive: true });
  await writeFile(DISPLAY_CONFIG_FILE, JSON.stringify(cfg, null, 2), "utf-8");
}


// ── 匹配逻辑 ───────────────────────────────────────────

function supportsPlanProvider(plan: TokenPlan, provider: string): boolean {
  return plan.matchProviders.includes("*") || plan.matchProviders.includes(provider);
}

function resolveActivePlan(provider?: string): TokenPlan | null {
  if (!tokenConfig || !provider) return null;
  // 套餐必须按当前 provider 显式选择，不按 provider 名称自动推断。
  const planId = tokenConfig.providerPlans[provider];
  if (!planId) return null;
  return BUILTIN_PLANS.find((p) => p.id === planId && supportsPlanProvider(p, provider)) ?? null;
}

/** 凭据只来自已匹配的服务商，OAuth 读取和续期交给 Pi，不直接改写 auth.json。 */
async function resolveApiKey(plan: TokenPlan, provider: string, ctx: ExtensionContext): Promise<string | null> {
  if (!supportsPlanProvider(plan, provider)) return null;
  if (plan.requiresOAuth) {
    const model = ctx.model;
    if (!model || model.provider !== provider || !ctx.modelRegistry.isUsingOAuth(model)) return null;
  } else if (plan.apiKeyEnv && process.env[plan.apiKeyEnv]) {
    return process.env[plan.apiKeyEnv]!;
  }
  return (await ctx.modelRegistry.getApiKeyForProvider(provider)) ?? null;
}

/**
 * 检测并处理 provider 变化。
 * 返回 true 表示发生了切换（供调用者决定是否要 force refresh）。
 */
function detectAndHandleProviderChange(ctx: ExtensionContext): boolean {
  const curProvider = ctx.model?.provider ?? null;
  if (!curProvider) {
    // provider 缺失（P11）：清空 quotaState，不刷新
    if (quotaState) quotaState = null;
    lastQuotaProvider = null;
    return false;
  }
  if (curProvider === lastQuotaProvider) return false;
  // 切换发生：先记录新 provider，再清旧 state
  lastQuotaProvider = curProvider;
  quotaState = null;
  return true;
}

function buildErrorState(
  provider: string,
  planId: string,
  error: QuotaError,
): QuotaDisplayState {
  let display = "无数据";
  if (error.kind === "key_missing") {
    display = `× ${error.envVar} 未设置`;
  } else if (error.kind === "oauth_missing") {
    display = "× 请用 /login 登录";
  } else if (error.kind === "api_error") {
    display = `× ${truncateText(error.message, 24)}`;
  } else if (error.kind === "network_error") {
    display = planId === "openai-codex" ? "× 网络/超时，请配置 Pi 代理" : "× 网络/超时";
  } else if (error.kind === "no_data") {
    display = "无数据";
  } else if (error.kind === "no_plan") {
    display = "未启用";
  }
  return {
    planId,
    provider,
    display,
    modelPrefix: "",
    color: "err",
    error,
    fetchedAt: Date.now(),
  };
}

function truncateText(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max - 1) + "…";
}

/**
 * 把 quotaState.error 格式化为人类可读提示。
 */
function formatQuotaError(state: QuotaDisplayState | null | undefined): string {
  if (!state || !state.error) return "未知错误";
  const e = state.error;
  switch (e.kind) {
    case "no_plan":
      return "该 provider 未配置套餐";
    case "key_missing":
      return `未设置环境变量 ${e.envVar} 或 ~/.pi/agent/auth.json 中 ${e.provider} 的 key 字段`;
    case "oauth_missing":
      return `无法获取 ${e.provider} 的 OAuth 凭据，请用 /login 登录`;
    case "api_error":
      return `API 返回错误: ${e.message}`;
    case "network_error":
      return state.planId === "openai-codex"
        ? `网络/超时：${e.message}。请在 ~/.pi/agent/settings.json 中配置或检查 httpProxy，然后重启 Pi。`
        : `网络/超时: ${e.message}`;
    case "no_data":
      return "接口返回无数据";
  }
}

/**
 * 刷新套餐用量。
 * force=true 时绕过缓存（用于 provider 切换 / 手动刷新 / session_start）。
 */
async function refreshQuota(ctx: ExtensionContext, force: boolean, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  // 1. 先检测 provider 变化（可能清空 quotaState）
  detectAndHandleProviderChange(ctx);

  const model = ctx.model;
  const curProvider = model?.provider;
  if (!curProvider) return; // provider 缺失：不显示

  // 2. 解析 plan
  const plan = resolveActivePlan(curProvider);
  if (!plan) {
    // 用户没启用套餐：静默隐藏该段（恢复 1.1.0 行为，避免"❌ 未启用"打扰）
    // 其它错误（key 缺失 / API 错误 / 网络错误 / 无数据）仍会显示具体原因
    quotaState = null;
    return;
  }

  const key = await resolveApiKey(plan, curProvider, ctx).catch(() => null);
  const outdated = () => signal.aborted || ctx.model?.provider !== curProvider
    || resolveActivePlan(curProvider)?.id !== plan.id;
  if (outdated()) return;
  if (!key) {
    quotaState = buildErrorState(curProvider, plan.id, plan.requiresOAuth
      ? { kind: "oauth_missing", provider: curProvider }
      : { kind: "key_missing", envVar: plan.apiKeyEnv || "API_KEY", provider: curProvider });
    return;
  }

  const makeQuotaState = (
    fmt: { modelPrefix: string; display: string; color: "ok" | "warn" | "err" | "muted" },
    fetchedAt: number,
  ): QuotaDisplayState => ({
    planId: plan.id,
    provider: curProvider,
    display: fmt.display,
    modelPrefix: fmt.modelPrefix,
    color: fmt.color,
    fetchedAt,
  });

  const queryMode = tokenConfig?.providerQueryModes?.[curProvider];
  const cacheKey = JSON.stringify([curProvider, plan.id, model.baseUrl ?? "", queryMode ?? ""]);
  const cached = quotaCache.get(cacheKey);
  const ttlMs = (tokenConfig?.ttl || 60) * 1000;
  if (!force && cached && Date.now() - cached.fetchedAt < ttlMs) {
    quotaState = makeQuotaState(plan.format(cached.data, planFormatCtx(curProvider)), cached.fetchedAt);
    return;
  }

  // 5. 调接口
  try {
    const data = await plan.fetchQuota(plan, key ?? "", {
      timeoutMs: tokenConfig?.quotaTimeoutMs,
      baseUrl: model.baseUrl,
      queryMode,
    });
    if (outdated()) return;
    const fmt = plan.format(data, planFormatCtx(curProvider));
    quotaCache.set(cacheKey, { fetchedAt: Date.now(), data });
    // format 可能返回 "无数据" 颜色为 err
    if (fmt.color === "err" && fmt.display === "无数据") {
      quotaState = buildErrorState(curProvider, plan.id, { kind: "no_data" });
      quotaState.display = fmt.display;
      quotaState.modelPrefix = fmt.modelPrefix;
      return;
    }
    quotaState = makeQuotaState(fmt, Date.now());
  } catch (e: any) {
    if (outdated()) return;
    // 区分网络错误与 API 业务错误
    const msg = e?.message || String(e);
    const isNetwork = /timeout|abort|fetch failed|network|econnreset|enotfound/i.test(msg);
    quotaState = buildErrorState(curProvider, plan.id, isNetwork
      ? { kind: "network_error", message: msg }
      : { kind: "api_error", message: msg },
    );
  }
}

function refreshQuotaInBackground(ctx: ExtensionContext, force = false): void {
  const signal = sessionLifetime?.signal;
  if (!signal || signal.aborted) return;
  void refreshQuotaOnce(ctx, force)
    .then(() => { if (!signal.aborted) requestFooterRender?.(); })
    .catch(() => { /* 后台刷新失败不阻塞启动和对话 */ });
}

/**
 * 按 provider 单飞：防止同一供应商并发刷新，
 * 同时避免慢请求阻塞切换到其他供应商的配额刷新。
 */
const quotaRefreshInFlight = new Map<string, Promise<void>>();
/** 在途刷新期间收到的 force 请求：结束后补跑一次 */
const quotaRefreshPendingForce = new Set<string>();
function refreshQuotaOnce(ctx: ExtensionContext, force = false): Promise<void> {
  const signal = sessionLifetime?.signal;
  if (!signal || signal.aborted) return Promise.resolve();
  const provider = ctx.model?.provider ?? "";
  const existing = quotaRefreshInFlight.get(provider);
  if (existing) {
    if (force) quotaRefreshPendingForce.add(provider);
    return existing;
  }
  const p = (async () => {
    let nextForce = force;
    while (!signal.aborted) {
      quotaRefreshPendingForce.delete(provider);
      await refreshQuota(ctx, nextForce, signal);
      if (signal.aborted || !quotaRefreshPendingForce.has(provider) || (ctx.model?.provider ?? "") !== provider) break;
      nextForce = true;
    }
  })().finally(() => {
    if (quotaRefreshInFlight.get(provider) === p) quotaRefreshInFlight.delete(provider);
  });
  quotaRefreshInFlight.set(provider, p);
  return p;
}



// ── /stats 命令 ──────────────────────────────────────────

function withStatsSession(run: (args: string, ctx: ExtensionContext, signal: AbortSignal) => Promise<void>) {
  return async (args: string, ctx: ExtensionContext): Promise<void> => {
    const signal = sessionLifetime?.signal;
    if (!signal || signal.aborted) return;
    try {
      await run(args, ctx, signal);
    } catch (error) {
      // 只忽略会话已结束后的旧上下文错误，其它异常继续交给 Pi 报告。
      if (!signal.aborted || !(error instanceof Error)
        || !error.message.startsWith("This extension ctx is stale")) throw error;
    }
  };
}

/** 时间窗口聚合记录 → TokenBucket（hourly / daily 共用） */
function periodBucket(d: {
  sumInput: number;
  sumOutput: number;
  sumCacheRead: number;
  sumCacheWrite: number;
  count: number;
  cost?: number;
}): TokenBucket {
  return normalizeBucket({
    input: d.sumInput,
    output: d.sumOutput,
    cacheRead: d.sumCacheRead,
    cacheWrite: d.sumCacheWrite,
    turns: d.count,
    cost: d.cost ?? 0,
  });
}

function fmtRate(hit: number | null, digits = 1): string {
  // 无数据时用同宽占位，保证表格列不错位
  return hit === null ? "     --" : `${hit.toFixed(digits).padStart(5)}%`.padStart(7);
}

/** 时间窗口表格的行前缀（日期或时次）；hideHit=true 时命中率列显示 -- */
function periodRow(
  label: string,
  bucket: TokenBucket,
  sumTokensPerSec: number,
  hideHit = false,
): string {
  const prompt = bucketPromptTokens(bucket);
  const rate = bucket.turns > 0 ? sumTokensPerSec / bucket.turns : 0;
  return (
    `${label}  ` +
    `${String(bucket.turns).padStart(3)}  ` +
    `${formatTokens(bucket.input).padStart(7)}  ` +
    `${formatTokens(bucket.cacheRead).padStart(7)}  ` +
    `${formatTokens(bucket.output).padStart(7)}  ` +
    `${formatTokens(prompt).padStart(7)}  ` +
    `${hideHit ? fmtRate(null) : fmtRate(calcCacheHitRate(bucket))}  ` +
    `${rate.toFixed(1).padStart(5)}`
  );
}

/**
 * 模型名截断：保留末尾而不是开头。
 * 同一家的模型差异常在尾段（MiniMax-M3.1-Flash vs MiniMax-M3.1-Flash-Preview），
 * 截开头会让两个不同模型看起来一模一样。
 */
function truncateModelName(name: string, width: number): string {
  if (name.length <= width) return name;
  return "…" + name.slice(name.length - width + 1);
}

/** 时间窗口下的模型明细行（缩进表示归属关系） */
function modelRow(
  modelKey: ModelKey,
  bucket: TokenBucket,
  sumTokensPerSec: number,
): string {
  const rate = bucket.turns > 0 ? sumTokensPerSec / bucket.turns : 0;
  return (
    `  ↳ ${truncateModelName(modelKey, 34).padEnd(34)}` +
    `${String(bucket.turns).padStart(3)}  ` +
    `${formatTokens(bucket.input).padStart(7)}  ` +
    `${formatTokens(bucket.cacheRead).padStart(7)}  ` +
    `${formatTokens(bucket.output).padStart(7)}  ` +
    `${fmtRate(calcCacheHitRate(bucket))}  ` +
    `${rate.toFixed(1).padStart(5)}`
  );
}

const PERIOD_HEADER = "日期        次数  新增输入  缓存输入  输出      总token   命中率  速率";
const PERIOD_RULE = "─".repeat(70);

/**
 * 把一份时间窗口列表展平为「汇总行 + 模型明细行」。
 * 模型明细来自逐轮记录（modelsByDate），不再依赖聚合文件里的累积字段。
 */
function renderPeriodRows(
  items: { label: string; record: DailyRecord; models?: ModelUsage[] }[],
  withModelBreakdown: boolean,
): string[] {
  const out: string[] = [];
  for (const item of items) {
    const total = periodBucket(item.record);
    const models = item.models ?? [];
    const multiModel = models.length > 1;
    // 多模型时汇总行的命中率是混算值，会误导分析（不同缓存机制不可比），直接隐去
    out.push(periodRow(item.label, total, item.record.sumTokensPerSec, multiModel));
    if (!withModelBreakdown) continue;
    // 只一个模型时不必拆解，避免重复两行
    if (models.length <= 1) continue;
    for (const m of models) out.push(modelRow(m.modelKey, m.bucket, m.sumTokensPerSec));
  }
  return out;
}

/** 汇总多份时间窗口为单个 bucket（合计行用） */
function sumPeriods(records: DailyRecord[]): TokenBucket {
  const total = createEmptyBucket();
  for (const record of records) addUsageToBucket(total, periodBucket(record));
  return total;
}

function renderDaySummary(daily: DailyRecord, models: ModelUsage[]): string {
  const d = daily;
  const total = periodBucket(d);
  const avgInput = total.turns > 0 ? total.input / total.turns : 0;
  const avgOutput = total.turns > 0 ? total.output / total.turns : 0;
  const prompt = bucketPromptTokens(total);
  const hit = calcCacheHitRate(total);
  const rate = total.turns > 0 ? d.sumTokensPerSec / total.turns : 0;

  const lines = [
    `对话次数:  ${total.turns}`,
    `新增输入:  ${formatTokens(total.input)}  (平均 ${formatTokens(avgInput)}/次，未命中缓存)`,
    `缓存输入:  ${formatTokens(total.cacheRead)}`,
    `总输出:    ${formatTokens(total.output)}  (平均 ${formatTokens(avgOutput)}/次)`,
    `总token:   ${formatTokens(prompt)}  (新增 + 缓存)`,
    `缓存命中率: ${hit === null ? "--" : hit.toFixed(1) + "%"}`,
    `平均速率:  ${rate.toFixed(1)} t/s`,
  ];
  // 多模型时按模型拆开：跨模型混算的命中率没有工程意义
  if (models.length > 1) {
    // 上方那个总命中率是混算值，标注清楚避免被当成真实水平
    lines[5] = `缓存命中率: 跨模型混算值 ${hit === null ? "--" : hit.toFixed(1) + "%"}（请以下面明细为准）`;
    lines.push("", "按模型拆分：");
    for (const m of models) lines.push("", ...modelDetailBlock(m));
  }
  return lines.join("\n");
}

/**
 * 单个模型的纵向明细块（每项一行）。
 * 用汉字标签而不是 ↑↓ 符号：符号在中文报表里既不好读也不好对齐。
 */
function modelDetailBlock(m: ModelUsage): string[] {
  const hit = calcCacheHitRate(m.bucket);
  const avgInput = m.bucket.turns > 0 ? m.bucket.input / m.bucket.turns : 0;
  const avgOutput = m.bucket.turns > 0 ? m.bucket.output / m.bucket.turns : 0;
  const rate = m.bucket.turns > 0 ? m.sumTokensPerSec / m.bucket.turns : 0;
  return [
    `模型:      ${m.modelKey}`,
    `对话次数:  ${m.bucket.turns}`,
    `新增输入:  ${formatTokens(m.bucket.input)}  (平均 ${formatTokens(avgInput)}/次)`,
    `缓存输入:  ${formatTokens(m.bucket.cacheRead)}`,
    `总输出:    ${formatTokens(m.bucket.output)}  (平均 ${formatTokens(avgOutput)}/次)`,
    `总token:   ${formatTokens(bucketPromptTokens(m.bucket))}  (新增 + 缓存)`,
    `缓存命中率: ${hit === null ? "--" : hit.toFixed(1) + "%"}`,
    `平均速率:  ${rate.toFixed(1)} t/s`,
  ];
}

async function showStats(
  lines: string[],
  title: string,
  ctx: ExtensionContext,
  pi: ExtensionAPI,
) {
  const theme = ctx.ui.theme;
  const text = `${theme.fg("accent", theme.bold(title))}\n${theme.fg("dim", "─".repeat(42))}\n` +
    lines.map((l) => theme.fg("dim", l)).join("\n");
  pi.sendMessage({
    customType: "token-stats",
    content: text,
    display: true,
    details: {},
  });
}

/**
 * 用系统默认浏览器打开一个本地路径。
 * 各平台都有现成的“打开”命令，不必像配额登录那样去探测 Chrome 路径。
 * 失败不抛错（例如无头环境），由调用方决定怎么提示。
 */
function openInBrowser(targetPath: string): boolean {
  const opts = { stdio: "ignore" as const, detached: true };
  // 用 file:// URL 而不是裸路径：Windows 路径常带空格，
  // URL 形式已被编码，不需再处理引号，也不会被重新拼成命令行。
  const url = pathToFileURL(targetPath).href;
  try {
    let child: ReturnType<typeof spawn>;
    if (process.platform === "win32") {
      // rundll32 比 cmd /c start 少一层 shell 解析，也没有 explorer 那种“成功也返回 1”的歧义
      child = spawn("rundll32", ["url.dll,FileProtocolHandler", url], {
        ...opts,
        windowsHide: true,
      });
    } else if (process.platform === "darwin") {
      child = spawn("open", [targetPath], opts);
    } else {
      child = spawn("xdg-open", [targetPath], opts);
    }
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * 清除历史统计数据。
 *
 * 为什么不做成网页里的按钮：报表是 file:// 本地页面，浏览器受同源策略限制
 * 无法删除磁盘文件；要让「点一下就删」生效必须额外起一个本地服务，
 * 为一个低频操作多养一个端口不划算，因此入口放在 pi 的菜单里。
 */
async function purgeData(ctx: ExtensionContext, pi: ExtensionAPI, signal: AbortSignal) {
  const theme = ctx.ui.theme;

  const dates = await listAllDates();
  if (signal.aborted) return;
  if (!dates.length) {
    ctx.ui.notify("没有可清除的统计数据", "info");
    return;
  }
  const today = getDateStr();
  const earliest = dates[0]!;

  // 1. 选择范围
  const mode = await ctx.ui.select("清除历史统计", [
    `最近 7 天（${daysAgo(6)} ~ ${today}）`,
    `最近 30 天（${daysAgo(29)} ~ ${today}）`,
    `最近 90 天（${daysAgo(89)} ~ ${today}）`,
    `指定日期区间`,
    `全部历史数据（${earliest} ~ ${today}，共 ${dates.length} 天）`,
  ]);
  if (!mode || signal.aborted) return;

  let from = earliest;
  let to = today;
  if (mode.startsWith("最近 7 天")) from = daysAgo(6);
  else if (mode.startsWith("最近 30 天")) from = daysAgo(29);
  else if (mode.startsWith("最近 90 天")) from = daysAgo(89);
  else if (mode.startsWith("指定")) {
    const picked = await pickDateRange(ctx, earliest, today, signal);
    if (!picked || signal.aborted) return;
    from = picked.from;
    to = picked.to;
  }

  // 2. 先算清楚要删什么，再让用户确认
  const plan = await planPurge({ from, to });
  if (signal.aborted) return;
  if (isEmpty(plan)) {
    ctx.ui.notify(`${from} ~ ${to} 之间没有统计数据`, "info");
    return;
  }

  const summary = [
    theme.fg("accent", theme.bold("即将删除")),
    "",
    `  区间      ${from} ~ ${to}`,
    `  涉及天数  ${plan.dates.length} 天（${plan.dates[0]} ~ ${plan.dates[plan.dates.length - 1]}）`,
    `  逐轮明细  ${plan.rawFiles.length} 个文件`,
    `  小时聚合  ${plan.hourlyFiles.length} 个文件`,
    `  日聚合    ${plan.dailyDates.length} 条${plan.dropDailyFile ? "（整个文件删除）" : ""}`,
    `  合计体积  ${formatBytes(plan.bytes)}`,
    "",
    theme.fg("warning", "  删除后无法恢复。"),
  ].join("\n");

  const ok = await ctx.ui.confirm("确认清除统计数据", summary);
  if (!ok || signal.aborted) return;

  // 3. 执行
  const result = await runPurge(plan);
  if (signal.aborted) return;

  const lines = [
    theme.fg(result.failures.length ? "warning" : "accent", theme.bold(result.failures.length ? "清除未全部完成" : "清除完成")),
    "",
    `  删除文件  ${result.removedFiles} 个`,
    `  删除天数  ${result.removedDays} 天`,
    `  日志减少  ${formatBytes(result.bytes)}`,
  ];
  if (result.failures.length) {
    lines.push("", theme.fg("error", `  ${result.failures.length} 项失败：`));
    for (const f of result.failures.slice(0, 5)) lines.push(theme.fg("dim", `    ${f}`));
    if (result.failures.length > 5) {
      lines.push(theme.fg("dim", `    …另有 ${result.failures.length - 5} 项`));
    }
  }
  lines.push("", theme.fg("dim", "  已打开的网页请刷新后查看"));

  pi.sendMessage({ customType: "token-stats", content: lines.join("\n"), display: true });
}

/** 手输日期区间，任一端为空或格式不对就返回 null */
async function pickDateRange(
  ctx: ExtensionContext,
  earliest: string,
  today: string,
  signal: AbortSignal,
): Promise<{ from: string; to: string } | null> {
  const from = (await ctx.ui.input(`起始日期（YYYY-MM-DD，不早于 ${earliest}）`, earliest))?.trim();
  if (signal.aborted || !from || !/^\d{4}-\d{2}-\d{2}$/.test(from)) return null;
  const to = (await ctx.ui.input(`结束日期（YYYY-MM-DD，不晚于 ${today}）`, today))?.trim();
  if (!to || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return null;
  return from <= to ? { from, to } : { from: to, to: from };
}

/**
 * 网页视图：重新生成数据文件，然后用系统浏览器打开固定模板。
 *
 * 不再依赖终端超链接：实测 Tabby 等终端不支持 OSC 8，ctrl+click 无反应。
 * 改为直接开浏览器；即使打开失败也会把路径打出来，可手动复制。
 */
async function showHtmlReport(ctx: ExtensionContext, pi: ExtensionAPI, signal: AbortSignal) {
  const theme = ctx.ui.theme;
  let result: Awaited<ReturnType<typeof writeReportData>>;
  try {
    result = await writeReportData();
  } catch (error) {
    if (!signal.aborted) {
      ctx.ui.notify(
        `生成网页数据失败：${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
    }
    return;
  }
  if (signal.aborted) return;

  // 先拉起本地服务，页面打开后即可读取服务状态。
  const srv = await ensureStatsServer(signal, (msg) => ctx.ui.notify(msg, "warning"));
  if (signal.aborted) return;
  if (srv) srv.start();

  const url = pathToFileURL(REPORT_HTML_PATH).href;
  const opened = openInBrowser(REPORT_HTML_PATH);
  const sizeKb = Math.round(result.bytes / 1024);

  const serviceLine = srv
    ? theme.fg("dim", `  服务：${statsServerUrl}（每 1 分钟自动统计，页面可停）`)
    : theme.fg("warning", "  服务未启动，页面只能看历史数据");

  const text = [
    theme.fg("accent", theme.bold("Token 统计  |  网页视图")),
    theme.fg("dim", "─".repeat(42)),
    "",
    opened ? `  已在浏览器中打开` : theme.fg("warning", "  打开浏览器失败，请手动复制下面的路径"),
    "",
    theme.fg("dim", `  ${url}`),
    serviceLine,
    theme.fg("dim", `  数据：${result.days} 天 / ${result.turns} 轮 / ${result.files} 个日志 / ${sizeKb} KB`),
    theme.fg("dim", "  之后每轮对话结束会自动重建「当天」分片，页面点刷新即可看到新数据"),
  ].join("\n");

  pi.sendMessage({
    customType: "token-stats",
    content: text,
    display: true,
    details: {},
  });
}

async function showDay(date: string, ctx: ExtensionContext, pi: ExtensionAPI) {
  const raw = await loadRawRecords(date, date);
  const daily = dailyRecords(raw)[0];

  if (!daily) {
    ctx.ui.notify(`${date} 暂无统计数据`, "info");
    return;
  }

  const models = groupByModel(raw);

  await showStats(
    renderDaySummary(daily, models).split("\n"),
    `Token 统计  |  ${date}`,
    ctx,
    pi,
  );
}

async function showHourly(date: string, ctx: ExtensionContext, pi: ExtensionAPI) {
  const rawByHour = new Map<number, RawRecord[]>();
  for (const record of await loadRawRecords(date, date)) {
    const hour = new Date(record.ts).getHours();
    const list = rawByHour.get(hour);
    if (list) list.push(record);
    else rawByHour.set(hour, [record]);
  }
  const records: HourlyRecord[] = [];
  for (const [hour, list] of rawByHour) {
    const record = dailyRecords(list)[0];
    if (record) records.push({ ...record, hour });
  }
  if (!records.length) {
    ctx.ui.notify(`${date} 暂无按小时统计`, "info");
    return;
  }
  records.sort((a, b) => a.hour - b.hour);

  const lines = [
    PERIOD_HEADER,
    PERIOD_RULE,
    ...renderPeriodRows(
      records.map((r) => ({
        label: String(r.hour).padStart(2, "0"),
        record: r,
        models: groupByModel(rawByHour.get(r.hour) ?? []),
      })),
      true,
    ),
  ];

  await showStats(lines, `按小时分布  |  ${date}`, ctx, pi);
}

async function showWeek(ctx: ExtensionContext, pi: ExtensionAPI) {
  const today = getDateStr();
  const raw = await loadRawRecords(daysAgo(6), today);
  const weekRecords = dailyRecords(raw);

  if (weekRecords.length === 0) {
    ctx.ui.notify("本周暂无统计数据", "info");
    return;
  }

  const modelsByDate = groupByDate(raw);

  const lines = [
    PERIOD_HEADER,
    PERIOD_RULE,
    ...renderPeriodRows(
      weekRecords.map((r) => ({ label: r.date, record: r, models: modelsByDate.get(r.date) })),
      true,
    ),
  ];

  await showStats(lines, "本周每天汇总", ctx, pi);
}

function getMonthStr(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

async function showYear(year: string, ctx: ExtensionContext, pi: ExtensionAPI) {
  const raw = await loadRawRecords(`${year}-01-01`, `${year}-12-31`);
  const records = dailyRecords(raw);

  const monthlyMap = new Map<string, DailyRecord>();
  for (const record of records) {
    if (!record.date.startsWith(`${year}-`)) continue;
    const month = record.date.slice(0, 7);
    const current = monthlyMap.get(month);
    if (current) {
      current.count += record.count;
      current.sumInput += record.sumInput;
      current.sumCacheRead += record.sumCacheRead;
      current.sumCacheWrite += record.sumCacheWrite;
      current.sumOutput += record.sumOutput;
      current.sumTokensPerSec += record.sumTokensPerSec;
    } else {
      monthlyMap.set(month, { ...record, date: month });
    }
  }

  const monthlyRecords = [...monthlyMap.values()].sort((a, b) => a.date.localeCompare(b.date));
  if (monthlyRecords.length === 0) {
    ctx.ui.notify(`${year} 年暂无统计数据`, "info");
    return;
  }

  const total = sumPeriods(monthlyRecords);
  const totalPerSec = monthlyRecords.reduce((sum, r) => sum + r.sumTokensPerSec, 0);
  // 全年模型明细与汇总使用相同的明细快照
  const rawByMonth = new Map<string, RawRecord[]>();
  for (const record of raw) {
    const month = recordDate(record).slice(0, 7);
    if (!month) continue;
    const list = rawByMonth.get(month);
    if (list) list.push(record);
    else rawByMonth.set(month, [record]);
  }
  const allModels = groupByModel(raw);
  // 合计行跨月聚合，模型往往不止一个 → 命中率不混算

  const lines = [
    PERIOD_HEADER,
    PERIOD_RULE,
    ...renderPeriodRows(
      monthlyRecords.map((r) => ({
        label: r.date.padEnd(9),
        record: r,
        models: groupByModel(rawByMonth.get(r.date) ?? []),
      })),
      true,
    ),
    "",
    periodRow("合计     ", total, totalPerSec, allModels.length > 1),
  ];

  await showStats(lines, `${year} 年度汇总（按月）`, ctx, pi);
}

async function showMonth(month: string, ctx: ExtensionContext, pi: ExtensionAPI) {
  const raw = await loadRawRecords(`${month}-01`, `${month}-31`);
  const monthRecords = dailyRecords(raw);

  if (monthRecords.length === 0) {
    ctx.ui.notify(`${month} 暂无统计数据`, "info");
    return;
  }

  // 累计
  const total = sumPeriods(monthRecords);
  const totalPerSec = monthRecords.reduce((sum, r) => sum + r.sumTokensPerSec, 0);
  // 按日期归类模型明细
  const modelsByDate = groupByDate(raw);
  const allModels = groupByModel(raw);

  const lines = [
    PERIOD_HEADER,
    PERIOD_RULE,
    ...renderPeriodRows(
      monthRecords.map((r) => ({ label: r.date, record: r, models: modelsByDate.get(r.date) })),
      true,
    ),
    "",
    // 合计行跨天聚合，模型往往不止一个 → 命中率不混算
    periodRow("合计     ", total, totalPerSec, allModels.length > 1),
  ];

  await showStats(lines, `${month} 月度汇总`, ctx, pi);
}

/**
 * 按模型归类汇总：区间内各模型的轮数 / 输入 / 缓存 / 输出 / 真实命中率 / token 占比。
 * 数据源是逐轮明细（raw），所以任何时候查都不用等聚合累积。
 * 跨模型汇总行不显示命中率（不同缓存机制混算没有意义）。
 */
async function showByModel(
  from: string,
  to: string,
  ctx: ExtensionContext,
  pi: ExtensionAPI,
) {
  const records = await loadRawRecords(from, to);
  if (records.length === 0) {
    ctx.ui.notify(`${from} ~ ${to} 暂无逐轮明细（该区间没有新日志）`, "info");
    return;
  }

  const rows = groupByModel(records);
  // 逐轮明细里没有可用模型信息时，单独提示，避免被当成统计坏掉
  const onlyLegacy = rows.length === 1 && rows[0].modelKey === UNKNOWN_MODEL_KEY;

  const grand = createEmptyBucket();
  for (const row of rows) addUsageToBucket(grand, row.bucket);
  const grandPrompt = bucketPromptTokens(grand);

  const pad = (s: string, w: number) => s.length >= w ? s.slice(0, w) : s + " ".repeat(w - s.length);
  const lines = [
    "模型                          次数  新增输入  缓存输入  输出      占比    命中率",
    "─".repeat(78),
    ...rows.map((row) => {
      const prompt = bucketPromptTokens(row.bucket);
      const share = grandPrompt > 0 ? (prompt / grandPrompt) * 100 : 0;
      return (
        truncateModelName(row.modelKey, 28).padEnd(28) + "  " +
        `${String(row.bucket.turns).padStart(3)}  ` +
        `${formatTokens(row.bucket.input).padStart(7)}  ` +
        `${formatTokens(row.bucket.cacheRead).padStart(7)}  ` +
        `${formatTokens(row.bucket.output).padStart(7)}  ` +
        `${share.toFixed(1).padStart(5)}%  ` +
        `${fmtRate(calcCacheHitRate(row.bucket))}`
      );
    }),
    "─".repeat(78),
    pad("合计（命中率不跨模型统计）", 28) + "  " +
    `${String(grand.turns).padStart(3)}  ` +
    `${formatTokens(grand.input).padStart(7)}  ` +
    `${formatTokens(grand.cacheRead).padStart(7)}  ` +
    `${formatTokens(grand.output).padStart(7)}  ` +
    `${(grandPrompt > 0 ? 100 : 0).toFixed(1).padStart(5)}%  ${fmtRate(null)}`,
  ];

  await showStats(
    onlyLegacy
      ? [...lines, "", `注：该区间 ${records.length} 条记录未带模型信息，无法按模型归类`]
      : lines,
    `按模型归类  |  ${from} ~ ${to}`,
    ctx,
    pi,
  );
}

// ── 扩展入口 ─────────────────────────────────────────────

export default function tokenStatsExtension(pi: ExtensionAPI) {
  // ── message renderer: 渲染 /stats 发出的消息 ─────────
  pi.registerMessageRenderer("token-stats", (message, _options, _theme) => {
    // content 可能是字符串，也可能是内容块数组（如 pi.sendMessage 传入的 TextContent[]）
    const content: any = message.content;
    const text = typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.filter((b: any) => b?.type === "text").map((b: any) => b.text).join("\n")
        : "";
    return new Text(text, 0, 0);
  });

  // ── turn_start: 记录时间 + 检测供应商切换 ──────────

  // 思考强度切换时立即刷新 footer
  pi.on("thinking_level_select", async () => {
    requestFooterRender?.();
  });

  // ── model_select: 切换模型后立即切到目标模型的统计 ──
  // KV Cache 按 provider+model 隔离：不切换口径的话，新模型首轮会沿用旧模型的
  // cacheRead 算出「虚假高命中率」。切回用过的模型则自动恢复它自己的历史值。
  pi.on("model_select", async (event, ctx) => {
    const m = event?.model;
    const nextKey = m ? getModelKey(m.provider, m.id) : stats.activeModelKey;
    if (!nextKey || nextKey === stats.activeModelKey) {
      if (displayConfig.items.quota && detectAndHandleProviderChange(ctx)) refreshQuotaInBackground(ctx);
      requestFooterRender?.();
      return;
    }
    stats.activeModelKey = nextKey;
    // 新模型先建空桶：CH% 显示为无数据（--）而不是 0%
    if (!hasHistory(nextKey)) ensureModelBucket(nextKey);
    // 速率/延迟按模型各自恢复，避免残留上一个模型的观测值
    const snap = stats.lastTurnByModel.get(nextKey);
    stats.lastTokensPerSec = snap?.tokensPerSec ?? 0;
    stats.lastFirstTokenLatency = snap?.firstTokenLatency ?? 0;
    stats.lastLiveTokenSpeed = null;
    resetLiveState();
    if (displayConfig.items.quota && detectAndHandleProviderChange(ctx)) refreshQuotaInBackground(ctx);
    requestFooterRender?.();
  });

  pi.on("turn_start", async (_event, ctx) => {
    stats.turnStartTime = Date.now();
    stats.firstTokenTime = 0;
    stats.streaming = false;

    // 兜底同步激活模型（model_select 可能因恢复历史/子会话而未触发）
    if (ctx.model?.provider || ctx.model?.id) {
      stats.activeModelKey = getModelKey(ctx.model.provider, ctx.model.id);
    }

    if (displayConfig.items.quota && detectAndHandleProviderChange(ctx)) refreshQuotaInBackground(ctx);

    requestFooterRender?.();
  });

  // ── message_update: 流式实时估算 + rolling window ────

  pi.on("message_update", async (event, ctx) => {
    if (event.message.role !== "assistant") return;
    const content = event.message.content;
    if (!Array.isArray(content)) return;

    const streamEvent = (event as any).assistantMessageEvent;
    if (
      streamEvent?.type !== "text_delta" &&
      streamEvent?.type !== "thinking_delta" &&
      streamEvent?.type !== "toolcall_delta"
    ) return;
    if (typeof streamEvent.delta !== "string" || !streamEvent.delta.length) return;

    // 记录首个 token 到达时间
    if (stats.firstTokenTime === 0) stats.firstTokenTime = Date.now();
    stats.streaming = true;

    const nowMs = Date.now();
    stats.liveOutputChars += streamEvent.delta.length;

    // 优先使用 pi 框架返回的 partial usage
    const usageOutputTokens = streamEvent.partial?.usage?.output;
    let newTokens = 0;
    if (
      typeof usageOutputTokens === "number" &&
      usageOutputTokens > stats.liveUsageOutputTokens
    ) {
      newTokens = usageOutputTokens - stats.liveUsageOutputTokens;
      stats.liveUsageOutputTokens = usageOutputTokens;
      stats.liveEstimatedTokens = usageOutputTokens;
    } else if (stats.liveUsageOutputTokens <= 0) {
      // 回退到字符估算
      const estimated = estimateTokens(stats.liveOutputChars);
      newTokens = Math.max(0, estimated - stats.liveEstimatedTokens);
      stats.liveEstimatedTokens = estimated;
    }

    if (newTokens > 0) {
      stats.liveTokenSamples.push({ timestampMs: nowMs, tokens: newTokens });
    }

    requestFooterRender?.();
  });

  // ── message_end: 精确统计 + 持久化 ──────────────────

  pi.on("message_end", async (event, ctx) => {
    if (event.message.role !== "assistant") return;
    const assistantMsg = event.message as AssistantMessage;
    const usage = assistantMsg.usage;
    if (!usage) return;

    // 去重：使用 responseId 防止 message_end + turn_end 重复累加
    const usageKey = assistantMsg.responseId ||
      `${assistantMsg.timestamp}:${assistantMsg.provider}:${assistantMsg.model}:${usage.input}:${usage.output}`;
    if (stats.accountedUsageKeys.has(usageKey)) return;
    stats.accountedUsageKeys.add(usageKey);

    // 流总耗时（秒）
    const totalElapsed =
      stats.turnStartTime > 0
        ? (Date.now() - stats.turnStartTime) / 1000
        : 0;
    // 过滤异常：< 50ms 视为不可信
    const tokensPerSec =
      totalElapsed >= 0.05 ? usage.output / totalElapsed : 0;
    // rolling window 速率（优先于平均速率）
    const liveSpeed = getRollingLiveTokenSpeed();
    // 首 token 延迟（毫秒）
    const firstTokenLatency =
      stats.firstTokenTime > 0 && stats.turnStartTime > 0
        ? stats.firstTokenTime - stats.turnStartTime
        : 0;
    // 词数
    const wordCount = countWords(
      extractTextContent(event.message.content),
    );
    // 模型归属：以响应消息自身的 provider/model 为准（异步任务/子会话可能用别的模型），
    // 兜底才用当前激活模型，避免串账
    const provider = assistantMsg.provider || ctx.model?.provider || "unknown";
    const modelId = assistantMsg.model || ctx.model?.id || "unknown";
    const modelKey = getModelKey(provider, modelId);
    const sessionId = ctx.sessionManager.getSessionId?.() ?? "unknown";

    const scope = resolveInputScope({ ...usage, provider, api: assistantMsg.api });
    const input = normalizeInputTokens(
      usage.input ?? 0,
      usage.cacheRead ?? 0,
      usage.cacheWrite ?? 0,
      scope,
    );

    // 单轮增量先落成一个桶，命中率统一走 calcCacheHitRate（分母为 0 时为 null）
    const turnBucket = createEmptyBucket();
    addUsageToBucket(turnBucket, {
      input,
      output: usage.output,
      cacheRead: usage.cacheRead,
      cacheWrite: usage.cacheWrite,
      turns: 1,
      cost: usage.cost?.total ?? 0,
    });
    const cacheHitRate = calcCacheHitRate(turnBucket);
    // 花费
    const cost = usage.cost?.total ?? 0;

    // 单轮消耗归入它自己的模型桶（异步任务/队列可能用别的模型，不能串账）；
    // footer 的激活模型以 ctx.model 为准，仅当响应属于当前激活模型时更新即时速率/延迟。
    const activeKey = resolveActiveModelKey(ctx) ?? modelKey;
    stats.activeModelKey = activeKey;
    stats.streaming = false;
    if (modelKey === activeKey) {
      stats.lastTokensPerSec = tokensPerSec;
      stats.lastLiveTokenSpeed = liveSpeed;
      stats.lastFirstTokenLatency = firstTokenLatency;
    }

    // 按模型入账 + 全会话汇总
    const bucket = ensureModelBucket(modelKey);
    addUsageToBucket(bucket, turnBucket);
    stats.lastTurnByModel.set(modelKey, {
      ...turnBucket,
      modelKey,
      tokensPerSec,
      cacheHitRate,
      firstTokenLatency,
      at: Date.now(),
    });

    requestFooterRender?.();

    // 持久化（raw 保留 provider 原始口径 + inputScope，由读取阶段负责归一）
    await persistTurn({
      input: usage.input,
      output: usage.output,
      cacheRead: usage.cacheRead,
      cacheWrite: usage.cacheWrite,
      tokensPerSec,
      cacheHitRate: cacheHitRate ?? 0,
      model: `${provider}/${modelId}`,
      firstTokenLatency,
      wordCount,
      cost,
      liveTokenSpeed: liveSpeed,
    }, sessionId, provider, modelId, scope);

    // 重置 live 状态
    resetLiveState();
  });

  // ── agent_end: 整个对话结束，确保最终状态刷新 ────────

  pi.on("agent_end", async (_event, ctx) => {
    stats.streaming = false;
    resetLiveState();
    requestFooterRender?.();
    scheduleShardRebuild();
  });

  // ── session_shutdown: 清理跨 session 资源（定时器 / footer 引用）───────

  pi.on("session_shutdown", async (_event, _ctx) => {
    // 先取消旧命令和回调，再释放本会话持有的资源。
    sessionLifetime?.abort();
    setAutoStatsEnabled(false);
    pendingReportDates.clear();
    quotaCache.clear();
    sessionLifetime = null;
    restartQuotaTimer = null;
    quotaRefreshInFlight.clear();
    quotaRefreshPendingForce.clear();
    resetSessionStats();
    // 不保留上一个会话的模型指针：新 session 由重放/ctx 重新确定
    stats.activeModelKey = null;
    sessionStartedAt = 0;
    if (quotaTimerId) {
      clearInterval(quotaTimerId);
      quotaTimerId = null;
    }
    const server = statsServer;
    statsServer = null;
    statsServerUrl = "";
    requestFooterRender = null;
    lastQuotaProvider = null;
    quotaState = null;
    // 等待已启动或正在启动的监听退出，避免重载后端口仍被旧实例占用。
    await Promise.allSettled([statsServerStarting, server?.close()]);
  });

  // ── session_start: 恢复累计状态 + 注册 footer ───────

  pi.on("session_start", async (_event, ctx) => {
    sessionLifetime = new AbortController();
    setAutoStatsEnabled(true);
    const { signal } = sessionLifetime;
    sessionStartedAt = Date.now();
    await rebuildFromHistory(ctx);
    if (signal.aborted) return;

    // 套餐用量：加载配置 + 定时刷新
    const loadedTokenConfig = await loadTokenConfig();
    const loadedDisplayConfig = await loadDisplayConfig();
    if (signal.aborted) return;
    tokenConfig = loadedTokenConfig;
    displayConfig = loadedDisplayConfig;
    lastQuotaProvider = null; // 强制让 refreshQuota 检测一次
    quotaState = null;
    // 首次查询绕过缓存，不能让网络请求阻塞会话和状态栏初始化。
    if (displayConfig.items.quota) refreshQuotaInBackground(ctx, true);

    // 定时器始终使用 session_start 的上下文，不保留 /stats 命令的上下文。
    restartQuotaTimer = () => {
      if (signal.aborted) return;
      if (quotaTimerId) clearInterval(quotaTimerId);
      quotaTimerId = setInterval(async () => {
        if (signal.aborted || !displayConfig.items.quota) return;
        try {
          const changed = (ctx.model?.provider ?? null) !== lastQuotaProvider;
          await refreshQuotaOnce(ctx, changed);
        } catch { /* 后台刷新失败不影响会话 */ }
        if (!signal.aborted) requestFooterRender?.();
      }, (tokenConfig?.ttl || 60) * 1000);
    };
    restartQuotaTimer();


    ctx.ui.setFooter((tui, theme, footerData) => {
      const render = () => tui.requestRender();
      requestFooterRender = render;
      const unsub = footerData.onBranchChange(render);

      return {
        dispose() {
          unsub();
          if (requestFooterRender === render) requestFooterRender = null;
        },
        invalidate() {},
        render(width: number): string[] {
          // session 替换后旧 footer 可能仍被 TUI 渲染，此时 ctx 已失效，直接返回空
          if (signal.aborted) return [];
          // ── 上行：指标左对齐，模型名右对齐 ──────────
          const metrics = buildMetricSegments(theme, ctx);

          const modelName = ctx.model?.id || "";
          const provider = ctx.model?.provider || "";
          const rightSide = provider ? `(${provider}) ${modelName}` : modelName;
          const rightWidth = visibleWidth(rightSide);
          // 宽度预算：右侧模型名固定，左侧按优先级裁剪（核心段永不丢）
          const left = fitSegments(metrics, width - rightWidth - 1).join(" | ");
          const leftWidth = visibleWidth(left);
          const topLine = leftWidth + rightWidth <= width
            ? left + " ".repeat(width - leftWidth - rightWidth) + rightSide
            : leftWidth <= width
              ? left + " ".repeat(width - leftWidth) + truncateToWidth(rightSide, Math.max(0, width - leftWidth), "")
              : truncateToWidth(left, width);

          // ── 下行：cwd + git 分支 + 其他扩展状态 ────
          const cwd = formatUserPath(ctx.cwd || "");
          const branch = footerData.getGitBranch();
          const cwdPart = branch ? `${cwd} (${branch})` : cwd;

          const statuses = footerData.getExtensionStatuses();
          const otherStatuses = Array.from(statuses.entries())
            .filter(([k]) => k !== "token-stats-webui")
            .map(([, v]) => v as string);

          const bottomParts: string[] = [theme.fg("dim", cwdPart)];
          if (displayConfig.quotaPosition === "bottom") {
            const quotaSeg = formatQuotaSegment(theme, ctx);
            if (quotaSeg) {
              bottomParts.push(theme.fg("dim", "│"));
              bottomParts.push(quotaSeg);
            }
          }
          if (otherStatuses.length > 0) {
            bottomParts.push(theme.fg("dim", "│"));
            bottomParts.push(...otherStatuses);
          }

          return [
            truncateToWidth(topLine, width),
            truncateToWidth(bottomParts.join(" "), width),
          ];
        },
      };
    });
  });

  // ── /stats 命令 ─────────────────────────────────────

  pi.registerCommand("stats", {
    description: "token统计及状态栏配置",
    handler: withStatsSession(async (args, ctx, signal) => {
      let arg = args.trim();
      const fromMainMenu = !arg;

      mainMenu: while (!signal.aborted) {
        // 无参 → 主菜单：按「常用查询 → 业务配置 → 清理」排序并附实时摘要
        if (!arg) {
          const allDisplayKeys = DISPLAY_GROUPS.flatMap((g) => g.keys);
          const enabledCount = allDisplayKeys.filter((k) => displayConfig.items[k]).length;
          const curProvider = ctx.model?.provider;
          const planHint = curProvider
            ? "当前：" + (resolveActivePlan(curProvider)?.name ?? "未启用")
            : "需先选择模型";
          const main = await ctx.ui.select("Token 统计与配置", alignMenuRows([
            ["用量报表", "打开网页统计视图"],
            ["套餐配额", planHint],
            ["状态栏配置", `已开 ${enabledCount}/${allDisplayKeys.length}`],
            ["清除数据", "删除历史统计日志"],
          ]));
          if (!main || signal.aborted) return;
          if (main.startsWith("清除数据")) {
            await purgeData(ctx, pi, signal);
            return;
          }
          if (main.startsWith("用量报表")) {
            // 直接出网页报表并开浏览器，选中即结束，不回主菜单
            await showHtmlReport(ctx, pi, signal);
            return;
          }
          if (main.startsWith("套餐配额")) arg = "plan";
          else if (main.startsWith("状态栏配置")) arg = "config";
          else return;
        }

        // 套餐配额配置
        if (arg === "plan") {
          const outcome = await configureQuotaPlan(ctx, signal);
          if (signal.aborted || outcome === "done") return;
          if (fromMainMenu) {
            ctx.ui.notify("已返回主菜单", "info");
            arg = "";
            continue mainMenu;
          }
          return;
        }
        if (arg === "config") {
          await configureStatusBar(ctx, signal);
          if (signal.aborted) return;
          if (fromMainMenu) {
            ctx.ui.notify("已返回主菜单", "info");
            arg = "";
            continue mainMenu;
          }
          return;
        }

      if (arg === "today" || arg === "day") {
        await showDay(getDateStr(), ctx, pi);
      } else if (arg.startsWith("day ")) {
        const date = arg.slice(4).trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
          await showDay(date, ctx, pi);
        } else {
          ctx.ui.notify("用法: /stats day YYYY-MM-DD", "warning");
        }
      } else if (arg === "hour") {
        await showHourly(getDateStr(), ctx, pi);
      } else if (arg.startsWith("hour ")) {
        const date = arg.slice(5).trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
          await showHourly(date, ctx, pi);
        } else {
          ctx.ui.notify("用法: /stats hour YYYY-MM-DD", "warning");
        }
      } else if (arg === "week") {
        await showWeek(ctx, pi);
      } else if (arg === "models" || arg === "model") {
        // 按模型归类：默认最近 7 天
        await showByModel(
          daysAgo(6),
          getDateStr(),
          ctx,
          pi,
        );
      } else if (arg.startsWith("models ")) {
        const range = arg.slice(7).trim().split(/\s+/);
        const from = range[0] ?? getDateStr();
        const to = range[1] ?? getDateStr();
        if (/^\d{4}-\d{2}-\d{2}$/.test(from) && /^\d{4}-\d{2}-\d{2}$/.test(to)) {
          await showByModel(from, to, ctx, pi);
        } else {
          ctx.ui.notify("用法: /stats models [from] [to]（YYYY-MM-DD）", "warning");
        }
      } else if (arg === "html" || arg === "web" || arg === "report") {
        await showHtmlReport(ctx, pi, signal);
      } else if (arg === "clear" || arg === "purge") {
        await purgeData(ctx, pi, signal);
        return;
      } else if (arg === "month") {
        await showMonth(getMonthStr(), ctx, pi);
      } else if (arg.startsWith("month ")) {
        const ms = arg.slice(6).trim();
        if (/^\d{4}-\d{2}$/.test(ms)) {
          await showMonth(ms, ctx, pi);
        } else {
          ctx.ui.notify("用法: /stats month YYYY-MM", "warning");
        }
      } else if (arg === "year") {
        await showYear(String(new Date().getFullYear()), ctx, pi);
      } else if (arg.startsWith("year ")) {
        const year = arg.slice(5).trim();
        if (/^\d{4}$/.test(year)) {
          await showYear(year, ctx, pi);
        } else {
          ctx.ui.notify("用法: /stats year YYYY", "warning");
        }
      } else {
        ctx.ui.notify(
          "用法: /stats [day [date] | hour [date] | week | month [YYYY-MM] | year [YYYY] | models [from] [to] | html | config]",
          "warning",
        );
      }
      if (fromMainMenu) {
        arg = "";
        continue mainMenu;
      }
      return;
      }
    }),
  });
}
