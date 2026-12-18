/**
 * 套餐配额查询 —— DeepSeek
 * /user/balance：只显余额（CNY 优先）。
 */

import type { BalanceUnit, QuotaFetchOptions, TokenPlan } from "./shared";
import { formatBalanceValue, quotaTimeout } from "./shared";

export const deepseekPlan: TokenPlan = {
  id: "deepseek",
  name: "DeepSeek",
  matchProviders: ["deepseek-cn", "deepseek"],
  styleKind: "balance",
  supportedContents: ["balance"],
  apiKeyEnv: "DEEPSEEK_API_KEY",
  baseUrl: "https://api.deepseek.com",
  quotaPath: "/user/balance",
  authHeader: (key) => ({ Authorization: "Bearer " + key }),
  fetchQuota: async (plan: TokenPlan, key: string, opts?: QuotaFetchOptions) => {
    const r = await fetch(plan.baseUrl + plan.quotaPath, {
      method: "GET",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(quotaTimeout(opts)),
    });
    if (!r.ok) throw new Error("DeepSeek 配额查询 HTTP " + r.status);
    return await r.json();
  },
  format: (data, ctx) => {
    const infos = data?.balance_infos || [];
    const cny = infos.find((x: any) => x.currency === "CNY") || infos[0];
    if (!cny) return { modelPrefix: "", display: "无数据", color: "err" };
    const total = parseFloat(cny.total_balance || "0");
    const unit: BalanceUnit = ctx.balanceUnit ?? (cny.currency === "USD" ? "usd" : "cny");
    return {
      modelPrefix: "",
      display: formatBalanceValue(total, ctx.amountDigits, unit),
      color: total < 1 ? "warn" : "ok",
    };
  },
};
