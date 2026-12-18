/**
 * 套餐配额查询 —— 公共类型与格式化
 * =============================================================================
 * TokenPlan 契约（各套餐实现的唯一约定）、展示格式化、颜色阈值、静默错误标记。
 * 各套餐实现见 minimax.ts / glm.ts / kimi.ts / deepseek.ts / mimo.ts，
 * 汇总清单见 index.ts。数字格式化统一走 ../format.ts（与状态栏同一套精度）。
 */

import { formatAmount, formatDuration, formatDurationLargest, formatPercent } from "../format";

export type QuotaColor = "ok" | "warn" | "err";

/** 套餐配额查询的默认 HTTP 超时（毫秒），可由用户在配置面板覆盖 */
export const DEFAULT_QUOTA_TIMEOUT_MS = 15_000;

/** 套餐展示内容开关键 */
export type QuotaContentKey =
  | "interval5h"
  | "weekly7d"
  | "balance"
  | "used"
  | "total"
  | "percent";

export const DEFAULT_QUOTA_CONTENT: Record<QuotaContentKey, boolean> = {
  interval5h: true,
  weekly7d: true,
  balance: true,
  used: false,
  total: false,
  percent: false,
};

/** fetchQuota 的可选参数：timeoutMs 为本次查询的超时（毫秒），baseUrl 为当前模型端点，queryMode 为手动指定的查询方式 */
export interface QuotaFetchOptions {
  timeoutMs?: number;
  baseUrl?: string;
  queryMode?: string;
}

/** 取本次查询应使用的超时（毫秒）：非法值回落到默认 */
export function quotaTimeout(opts?: QuotaFetchOptions): number {
  const t = opts?.timeoutMs;
  return typeof t === "number" && Number.isFinite(t) && t > 0 ? t : DEFAULT_QUOTA_TIMEOUT_MS;
}

export type BalanceUnit = "credits" | "cny" | "usd";

export function formatBalanceValue(value: number, digits: number, unit: BalanceUnit = "usd"): string {
  const sym = unit === "credits" ? "◈" : unit === "cny" ? "¥" : "$";
  return formatAmount(value, digits, sym);
}

/** 套餐段格式化上下文：样式、各项精度与展示内容开关由用户当前配置注入 */
export interface PlanFormatContext {
  /** 套餐展示样式（紧凑 / 倒计时） */
  style: QuotaStyle;
  /** 套餐余量百分比小数位 */
  percentDigits: number;
  /** 套餐余额金额小数位 */
  amountDigits: number;
  /** 套餐余额展示单位（积分 / 人民币 / 美刀） */
  balanceUnit?: BalanceUnit;
  /** 套餐展示内容开关 */
  content?: Partial<Record<QuotaContentKey, boolean>>;
}

/** 配额展示样式（对应展示配置里的 quotaStyle） */
export type QuotaStyle =
  | "compact"
  | "with-clock-7d"
  | "nearest-clock-7d"
  | "largest-unit"
  /** 月度余额 + 最近一个倒计时；套餐无余额时自动省略余额，退化为 nearest-clock-7d */
  | "with-balance"
  /** 月度余额 + 倒计时只显示最大单位；无余额时退化为 largest-unit */
  | "with-balance-largest";

export interface TokenPlan {
  id: string;
  name: string;
  matchProviders: string[];
  apiKeyEnv: string;
  /** 仅适用 matchProviders，凭据交给 Pi 的 OAuth 流程读取与续期。 */
  requiresOAuth?: boolean;
  /** 可选查询方式列表（有多种查询路线时提供给用户手动选择或自动探测） */
  queryModes?: readonly { id: string; label: string }[];
  /** 展示形态：window=仅窗口倒计时样式；balance=仅余额单位；both=两者皆支持 */
  styleKind?: "window" | "balance" | "both";
  /** 当前套餐支持配置的展示内容项（默认 ["interval5h", "weekly7d"]） */
  supportedContents?: readonly QuotaContentKey[];
  baseUrl: string;
  quotaPath: string;
  authHeader: (key: string) => Record<string, string>;
  fetchQuota: (plan: TokenPlan, key: string, opts?: QuotaFetchOptions) => Promise<any>;
  /** 样式与精度来自用户当前的展示配置，由调用方（index）注入 */
  format: (data: any, ctx: PlanFormatContext) => { modelPrefix: string; display: string; color: QuotaColor };
}

/** 剩余百分比 → 颜色阈值（<20 红、<50 黄、其余绿） */
export function quotaColor(intervalRemaining: number, weeklyRemaining: number): QuotaColor {
  return intervalRemaining < 20 || weeklyRemaining < 20
    ? "err"
    : intervalRemaining < 50 || weeklyRemaining < 50
      ? "warn"
      : "ok";
}

export function formatTokenPlanDisplay(
  intervalRemaining: number | null,
  weeklyRemaining: number | null,
  intervalResetMs?: number | null,
  weeklyResetMs?: number | null,
  style: QuotaStyle = "with-clock-7d",
  percentDigits = 0,
  /** 月度余额（with-balance 样式用）；null/undefined 或 0 时该段整段省略 */
  balance?: { amount: number; digits: number; unit?: BalanceUnit } | null,
  content?: Partial<Record<QuotaContentKey, boolean>>,
): string {
  const pct = (value: number | null) => value === null ? "—" : formatPercent(value, percentDigits);
  const show5h = content?.interval5h ?? true;
  const show7d = content?.weekly7d ?? true;
  const showBal = content?.balance ?? true;
  // 防止用户把 5h 与 7d 全取消导致整段消失：全关时保底展示 5h
  const render5h = show5h || !show7d;
  const render7d = show7d;

  /** 余额前缀：仅 with-balance 且允许显示余额且金额为正时显示 */
  const balancePrefix = (): string =>
    showBal && balance && balance.amount > 0
      ? `${formatBalanceValue(balance.amount, balance.digits, balance.unit ?? "usd")} `
      : "";
  const formatClock = (resetMs?: number | null) => {
    if (!resetMs || resetMs <= 0) return "";
    const diff = resetMs - Date.now();
    return diff > 0 && diff < 30 * 24 * 60 * 60 * 1000
      ? ` ◷ ${formatDuration(diff)}`
      : "";
  };
  /** 只显示最大单位（6d / 4h / 50m）——状态栏空间紧张时最清爽 */
  const formatClockLargest = (resetMs?: number | null) => {
    if (!resetMs || resetMs <= 0) return "";
    const diff = resetMs - Date.now();
    return diff > 0 && diff < 30 * 24 * 60 * 60 * 1000
      ? ` ◷ ${formatDurationLargest(diff)}`
      : "";
  };
  const interval = render5h ? `5h: ${pct(intervalRemaining)}` : "";
  const weekly = render7d ? `7d: ${pct(weeklyRemaining)}` : "";
  const joinParts = (a: string, b: string) => [a, b].filter(Boolean).join(" ");

  if (style === "compact") return joinParts(interval, weekly);
  if (style === "with-balance" || style === "with-balance-largest") {
    let body: string;
    if (style === "with-balance-largest") {
      body = joinParts(
        interval ? `${interval}${formatClockLargest(intervalResetMs)}` : "",
        weekly ? `${weekly}${formatClockLargest(weeklyResetMs)}` : "",
      );
    } else {
      const resets = [render5h ? intervalResetMs : null, render7d ? weeklyResetMs : null].filter(
        (value): value is number => typeof value === "number" && value > Date.now(),
      );
      const nearest = resets.length > 0 ? Math.min(...resets) : null;
      body = `${joinParts(interval, weekly)}${formatClock(nearest)}`;
    }
    return `${balancePrefix()}${body}`;
  }
  if (style === "largest-unit") {
    return joinParts(
      interval ? `${interval}${formatClockLargest(intervalResetMs)}` : "",
      weekly ? `${weekly}${formatClockLargest(weeklyResetMs)}` : "",
    );
  }
  if (style === "nearest-clock-7d") {
    const resets = [render5h ? intervalResetMs : null, render7d ? weeklyResetMs : null].filter(
      (value): value is number => typeof value === "number" && value > Date.now(),
    );
    const nearest = resets.length > 0 ? Math.min(...resets) : null;
    const clock = formatClock(nearest);
    return `${joinParts(interval, weekly)}${clock}`;
  }
  return joinParts(
    interval ? `${interval}${formatClock(intervalResetMs)}` : "",
    weekly ? `${weekly}${formatClock(weeklyResetMs)}` : "",
  );
}
