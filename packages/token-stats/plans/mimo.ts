/**
 * 套餐配额查询 —— mimo（小米）
 * =============================================================================
 * 按 API Key 前缀分流官方 OpenAPI（无需浏览器登录）：
 *   - tp- / ttp-（Token Plan）：GET https://token-plan-cn.xiaomimimo.com/v1/platform/token_plan
 *   - 其他（如 sk- 按量账户）：GET https://api.xiaomimimo.com/v1/platform/balance
 */

import type { BalanceUnit, QuotaFetchOptions, QuotaStyle, TokenPlan } from "./shared";
import { formatBalanceValue, quotaColor, quotaTimeout } from "./shared";
import { formatDuration, formatDurationLargest, formatPercent } from "../format";

const MIMO_BALANCE_URL = "https://api.xiaomimimo.com/v1/platform/balance";
const MIMO_TOKEN_PLAN_URL = "https://token-plan-cn.xiaomimimo.com/v1/platform/token_plan";

function isTokenPlanKey(key: string): boolean {
  return key.startsWith("tp-") || key.startsWith("ttp-");
}

function formatResetClock(endAt: unknown, style: QuotaStyle): string {
  if (typeof endAt !== "string") return "";
  const raw = endAt.trim();
  if (!raw || style === "compact") return "";
  const iso = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw) ? raw.replace(" ", "T") : `${raw.replace(" ", "T")}Z`;
  const resetMs = Date.parse(iso);
  if (!Number.isFinite(resetMs)) return "";
  const diff = resetMs - Date.now();
  if (diff <= 0 || diff >= 45 * 24 * 60 * 60 * 1000) return "";
  if (style === "largest-unit" || style === "with-balance-largest") {
    return ` ◷ ${formatDurationLargest(diff)}`;
  }
  return ` ◷ ${formatDuration(diff)}`;
}

export const mimoPlan: TokenPlan = {
  id: "mimo",
  name: "mimo (小米)",
  matchProviders: ["mimo"],
  styleKind: "both",
  supportedContents: ["balance"],
  apiKeyEnv: "MIMO_API_KEY",
  baseUrl: "https://api.xiaomimimo.com",
  quotaPath: "/v1/platform/balance",
  authHeader: (key) => ({ Authorization: "Bearer " + key, Accept: "application/json" }),
  fetchQuota: async (plan: TokenPlan, key: string, opts?: QuotaFetchOptions) => {
    const url = isTokenPlanKey(key) ? MIMO_TOKEN_PLAN_URL : MIMO_BALANCE_URL;
    const r = await fetch(url, {
      method: "GET",
      headers: plan.authHeader(key),
      signal: AbortSignal.timeout(quotaTimeout(opts)),
    });
    if (!r.ok) throw new Error("mimo 配额查询 HTTP " + r.status);
    return await r.json();
  },
  format: (data, ctx) => {
    if (data?.object === "token_plan" || data?.quota) {
      const total = Number(data?.quota?.total_credits ?? 0);
      const remaining = Number(data?.quota?.remaining_credits ?? 0);
      if (!(total > 0)) return { modelPrefix: "", display: "无数据", color: "err" };
      const pct = Math.max(0, Math.min(100, (remaining / total) * 100));
      const clock = formatResetClock(data?.period?.end_at, ctx.style);
      const showBal = ctx.content?.balance ?? true;
      const pctText = showBal || !clock ? formatPercent(pct, ctx.percentDigits) : "";
      return {
        modelPrefix: "",
        display: `${pctText}${clock}`.trim(),
        color: quotaColor(pct, 100),
      };
    }

    const infos = data?.balance_infos || [];
    const info = infos.find((x: any) => x.currency === "CNY") || infos[0];
    if (!info) return { modelPrefix: "", display: "无数据", color: "err" };
    const total = parseFloat(info.total_available ?? "");
    const amount = Number.isFinite(total)
      ? total
      : parseFloat(info.cash_balance || "0") + parseFloat(info.gift_balance || "0");
    if (!Number.isFinite(amount)) return { modelPrefix: "", display: "无数据", color: "err" };
    const unit: BalanceUnit = ctx.balanceUnit ?? (info.currency === "USD" ? "usd" : "cny");
    return {
      modelPrefix: "",
      display: formatBalanceValue(amount, ctx.amountDigits, unit),
      color: amount < 1 ? "warn" : "ok",
    };
  },
};
