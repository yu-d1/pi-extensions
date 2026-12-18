import type { TokenPlan } from "./shared";
import { formatTokenPlanDisplay, quotaColor, quotaTimeout } from "./shared";

const OPENAI_CODEX_PROVIDER = "openai-codex";
const FIVE_HOURS = 5 * 60 * 60;
const SEVEN_DAYS = 7 * 24 * 60 * 60;

interface UsageWindow {
  limit_window_seconds?: number;
  used_percent?: number;
  reset_at?: number;
  reset_after_seconds?: number;
}

interface UsageResponse {
  rate_limit?: {
    primary_window?: UsageWindow | null;
    secondary_window?: UsageWindow | null;
  } | null;
}

function parseWindow(windows: (UsageWindow | null | undefined)[], duration: number, now: number) {
  const window = windows.find((entry) => entry?.limit_window_seconds === duration);
  const used = window?.used_percent;
  if (typeof used !== "number" || !Number.isFinite(used)) return null;
  const resetAt = window?.reset_at;
  const resetAfter = window?.reset_after_seconds;
  const resetMs = typeof resetAt === "number" && Number.isFinite(resetAt) && resetAt > 0
    ? resetAt * 1000
    : typeof resetAfter === "number" && Number.isFinite(resetAfter) && resetAfter > 0
      ? now + resetAfter * 1000
      : null;
  return { remaining: Math.max(0, Math.min(100, 100 - used)), resetMs };
}

function readAccountId(token: string): string {
  try {
    const parts = token.split(".");
    if (parts.length === 3) {
      const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
      const accountId = claims?.["https://api.openai.com/auth"]?.chatgpt_account_id;
      if (typeof accountId === "string" && accountId) return accountId;
    }
  } catch { /* 无法解析登录凭据 */ }
  throw new Error("无法读取 Codex 登录账号，请用 /login 重新登录");
}

export const openAICodexPlan: TokenPlan = {
  id: OPENAI_CODEX_PROVIDER,
  name: "GPT（Codex 订阅）",
  matchProviders: [OPENAI_CODEX_PROVIDER],
  apiKeyEnv: "",
  requiresOAuth: true,
  baseUrl: "https://chatgpt.com/backend-api",
  quotaPath: "/wham/usage",
  authHeader: (key) => ({
    Authorization: "Bearer " + key,
    Accept: "application/json",
    "ChatGPT-Account-Id": readAccountId(key),
  }),
  fetchQuota: async (plan, key, opts) => {
    const response = await fetch(plan.baseUrl + plan.quotaPath, {
      headers: plan.authHeader(key),
      redirect: "error",
      signal: AbortSignal.timeout(quotaTimeout(opts)),
    });
    if (!response.ok) throw new Error("Codex 配额查询 HTTP " + response.status);
    const data: UsageResponse | null = await response.json();
    const limits = data?.rate_limit;
    const windows = [limits?.primary_window, limits?.secondary_window];
    const now = Date.now();
    return {
      fiveHour: parseWindow(windows, FIVE_HOURS, now),
      weekly: parseWindow(windows, SEVEN_DAYS, now),
    };
  },
  format: (data, ctx) => {
    const fiveHour = data?.fiveHour;
    const weekly = data?.weekly;
    if (!fiveHour && !weekly) return { modelPrefix: "", display: "无数据", color: "err" };
    return {
      modelPrefix: "",
      display: formatTokenPlanDisplay(
        fiveHour?.remaining ?? null,
        weekly?.remaining ?? null,
        fiveHour?.resetMs,
        weekly?.resetMs,
        ctx.style,
        ctx.percentDigits,
        null,
        ctx.content,
      ),
      color: quotaColor(fiveHour?.remaining ?? 100, weekly?.remaining ?? 100),
    };
  },
};
