/**
 * 套餐配额查询 —— 智谱 GLM
 * /api/monitor/usage/quota/limit：tokens_limit 两档（5h / 周），unit=6 为周。
 */

import type { QuotaFetchOptions, TokenPlan } from "./shared";
import { formatTokenPlanDisplay, quotaColor, quotaTimeout } from "./shared";

export const glmPlan: TokenPlan = {
  id: "glm",
  name: "GLM (智谱)",
  matchProviders: ["zhipu-cn", "zhipu", "glm", "bigmodel"],
  apiKeyEnv: "GLM_API_KEY",
  baseUrl: "https://open.bigmodel.cn",
  quotaPath: "/api/monitor/usage/quota/limit",
  authHeader: (key) => ({ Authorization: key }),
  fetchQuota: async (plan: TokenPlan, key: string, opts?: QuotaFetchOptions) => {
    const r = await fetch(plan.baseUrl + plan.quotaPath, {
      method: "GET",
      headers: { ...plan.authHeader(key), "Content-Type": "application/json" },
      signal: AbortSignal.timeout(quotaTimeout(opts)),
    });
    if (!r.ok) throw new Error("GLM 配额查询 HTTP " + r.status);
    return await r.json();
  },
  format: (data, ctx) => {
    const limits = data?.data?.limits || [];
    const tokenLimits = limits.filter((x: any) => (x.type || "").toLowerCase() === "tokens_limit");
    if (tokenLimits.length === 0) return { modelPrefix: "", display: "无数据", color: "err" };
    const weekly = tokenLimits.find((x: any) => x.unit === 6) ?? (tokenLimits.length > 1 ? tokenLimits[1] : undefined);
    const fiveHour = tokenLimits.find((x: any) => x !== weekly);
    const intervalRemaining = typeof fiveHour?.percentage === "number" ? 100 - fiveHour.percentage : null;
    const weeklyRemaining = typeof weekly?.percentage === "number" ? 100 - weekly.percentage : null;
    if (intervalRemaining === null && weeklyRemaining === null) return { modelPrefix: "", display: "无数据", color: "err" };
    const now = Date.now();
    const intervalReset = typeof fiveHour?.nextResetTime === "number" && fiveHour.nextResetTime > now ? fiveHour.nextResetTime : null;
    const weeklyReset = typeof weekly?.nextResetTime === "number" && weekly.nextResetTime > now ? weekly.nextResetTime : null;
    return {
      modelPrefix: "",
      display: formatTokenPlanDisplay(intervalRemaining, weeklyRemaining, intervalReset, weeklyReset, ctx.style, ctx.percentDigits, null, ctx.content),
      color: quotaColor(intervalRemaining ?? 100, weeklyRemaining ?? 100),
    };
  },
};
