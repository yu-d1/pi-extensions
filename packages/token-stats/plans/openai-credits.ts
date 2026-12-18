/**
 * 套餐配额查询 —— OpenAI格式客户端通用（自动探测并记忆有效余额接口）
 * =============================================================================
 * 按顺序探测以下常见接口，命中首个有效响应后记忆该端点，后续直接复用；
 * 也可通过 queryMode 手动固定使用其中某一种方式：
 *   1. GET {{baseUrl}}/credits          （RikkaHub / 通用 /v1/credits）
 *   2. GET {{root}}/api/usage/token/    （new-api 令牌额度面板）
 *   3. GET {{baseUrl}}/usage            （/v1/usage 密钥自查，不受额度/过期/IP 拦截）
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BalanceUnit, QuotaFetchOptions, TokenPlan } from "./shared";
import { formatBalanceValue, quotaColor, quotaTimeout } from "./shared";
import { formatPercent, formatTokens } from "../format";

type ProbeKind = "credits" | "new-api" | "usage";

interface ParsedQuota {
  kind: ProbeKind;
  available: number | null;
  used: number | null;
  total: number | null;
  unit?: "amount" | "tokens";
  currency?: string;
  unlimited?: boolean;
  usedFallback?: number | null;
  inactive?: boolean;
}

const ENDPOINT_CACHE_DIR = join(homedir(), ".pi/agent/extensions/token-stats");
const ENDPOINT_CACHE_FILE = join(ENDPOINT_CACHE_DIR, "credits-endpoints.json");
const PROBE_ORDER: readonly ProbeKind[] = ["credits", "new-api", "usage"];

let rememberedEndpoints: Record<string, ProbeKind> | null = null;

function loadRememberedEndpoints(): Record<string, ProbeKind> {
  if (rememberedEndpoints) return rememberedEndpoints;
  try {
    if (existsSync(ENDPOINT_CACHE_FILE)) {
      const parsed = JSON.parse(readFileSync(ENDPOINT_CACHE_FILE, "utf8"));
      if (parsed && typeof parsed === "object") {
        rememberedEndpoints = parsed as Record<string, ProbeKind>;
        return rememberedEndpoints;
      }
    }
  } catch {}
  rememberedEndpoints = {};
  return rememberedEndpoints;
}

function saveRememberedEndpoint(base: string, kind: ProbeKind): void {
  const map = loadRememberedEndpoints();
  if (map[base] === kind) return;
  map[base] = kind;
  try {
    mkdirSync(ENDPOINT_CACHE_DIR, { recursive: true });
    writeFileSync(ENDPOINT_CACHE_FILE, JSON.stringify(map, null, 2), "utf8");
  } catch {}
}

function clearRememberedEndpoint(base: string): void {
  const map = loadRememberedEndpoints();
  if (!(base in map)) return;
  delete map[base];
  try {
    mkdirSync(ENDPOINT_CACHE_DIR, { recursive: true });
    writeFileSync(ENDPOINT_CACHE_FILE, JSON.stringify(map, null, 2), "utf8");
  } catch {}
}

function toFiniteNumber(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim()) {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function endpointUrl(base: string, kind: ProbeKind): string {
  if (kind === "credits") return `${base}/credits`;
  if (kind === "new-api") return `${base.replace(/\/v1$/i, "")}/api/usage/token/`;
  return `${base}/usage`;
}

function parseLimitBlock(block: any): { available: number; used: number | null; total: number | null } | null {
  if (!block || typeof block !== "object") return null;
  const total = toFiniteNumber(block.limit);
  let used = toFiniteNumber(block.used);
  let available = toFiniteNumber(block.remaining);
  if (available === null && total !== null && used !== null) {
    available = Math.max(0, total - used);
  }
  if (used === null && total !== null && available !== null) {
    used = Math.max(0, total - available);
  }
  return available === null ? null : { available, used, total };
}

function parseCreditsResponse(raw: any): ParsedQuota | null {
  if (!raw || typeof raw !== "object" || raw.code === false || raw.success === false) return null;
  const d = raw.data && typeof raw.data === "object" ? raw.data : raw;
  // 区分 /v1/usage（其 credits 在子字段下）与 /v1/credits（字段直接在 data 下）
  if (d.credits && typeof d.credits === "object" && d.total_available === undefined && d.total_credits === undefined) {
    return null;
  }
  const total = toFiniteNumber(d.total_credits);
  let used = toFiniteNumber(d.total_used);
  let available = toFiniteNumber(d.total_available);
  if (available === null && total !== null && used !== null) {
    available = Math.max(0, total - used);
  }
  if (available === null) {
    available = toFiniteNumber(d.total_usage);
  }
  if (available === null) return null;
  if (used === null && total !== null) {
    used = Math.max(0, total - available);
  }
  return {
    kind: "credits",
    unit: "amount",
    available,
    used,
    total,
    currency: typeof d.currency === "string" ? d.currency : undefined,
  };
}

function parseNewApiResponse(raw: any): ParsedQuota | null {
  if (!raw || typeof raw !== "object" || raw.code === false || raw.success === false) return null;
  const d = raw.data && typeof raw.data === "object" ? raw.data : raw;
  if (
    d.object !== "token_usage" &&
    d.total_granted === undefined &&
    d.unlimited_quota === undefined
  ) {
    return null;
  }
  const total = toFiniteNumber(d.total_granted);
  let used = toFiniteNumber(d.total_used);
  let available = toFiniteNumber(d.total_available);
  if (available === null && total !== null && used !== null) {
    available = Math.max(0, total - used);
  }
  if (used === null && total !== null && available !== null) {
    used = Math.max(0, total - available);
  }
  const unlimited = d.unlimited_quota === true && (available === null || available <= 0) && (total === null || total <= 0);
  if (!unlimited && available === null) return null;
  return {
    kind: "new-api",
    unit: "amount",
    available,
    used,
    total,
    unlimited,
    currency: typeof d.currency === "string" ? d.currency : undefined,
  };
}

function parseUsageResponse(raw: any): ParsedQuota | null {
  if (!raw || typeof raw !== "object" || raw.code === false || raw.success === false) return null;
  const d = raw.data && typeof raw.data === "object" ? raw.data : raw;
  const keyInfo = d.key && typeof d.key === "object" ? d.key : d;
  const inactive = keyInfo.expired === true || keyInfo.enabled === false;
  const currency = typeof d.currency === "string" ? d.currency : undefined;

  const credits = parseLimitBlock(d.credits);
  if (credits) {
    return { kind: "usage", unit: "amount", ...credits, inactive, currency };
  }
  const tokens = parseLimitBlock(d.tokens) ?? parseLimitBlock(d.daily_tokens);
  if (tokens) {
    return { kind: "usage", unit: "tokens", ...tokens, inactive };
  }
  if (d.object === "key.usage" || (d.credits && typeof d.credits === "object")) {
    return {
      kind: "usage",
      unit: "amount",
      available: null,
      used: toFiniteNumber(d.credits?.used),
      total: null,
      unlimited: true,
      usedFallback: toFiniteNumber(d.credits?.used),
      inactive,
      currency,
    };
  }
  return null;
}

function parseByKind(kind: ProbeKind, body: any): ParsedQuota | null {
  if (kind === "credits") return parseCreditsResponse(body);
  if (kind === "new-api") return parseNewApiResponse(body);
  return parseUsageResponse(body);
}

async function probeEndpoint(
  base: string,
  kind: ProbeKind,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<ParsedQuota> {
  const r = await fetch(endpointUrl(base, kind), {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) {
    const errBody = await r.json().catch(() => null);
    const errMsg = errBody?.error?.message || errBody?.message || errBody?.msg;
    throw Object.assign(
      new Error(typeof errMsg === "string" && errMsg ? errMsg : `HTTP ${r.status}`),
      { httpStatus: r.status },
    );
  }
  const body = await r.json();
  const parsed = parseByKind(kind, body);
  if (!parsed) {
    throw new Error(body?.error?.message || body?.message || body?.msg || "接口返回格式不匹配");
  }
  return parsed;
}

export const openAICreditsPlan: TokenPlan = {
  id: "openai-credits",
  name: "OpenAI格式客户端通用 (余额/额度)",
  matchProviders: ["*"],
  apiKeyEnv: "",
  queryModes: [
    { id: "auto", label: "自动依次查询 (/credits → /api/usage/token/ → /usage)" },
    { id: "credits", label: "仅 GET /v1/credits" },
    { id: "new-api", label: "仅 GET /api/usage/token/" },
    { id: "usage", label: "仅 GET /v1/usage" },
  ],
  supportedContents: ["balance", "used", "total", "percent"],
  styleKind: "balance",
  baseUrl: "",
  quotaPath: "/credits",
  authHeader: (key) => ({ Authorization: "Bearer " + key, Accept: "application/json" }),
  fetchQuota: async (plan: TokenPlan, key: string, opts?: QuotaFetchOptions) => {
    const base = (opts?.baseUrl ?? "").trim().replace(/\/+$/, "");
    if (!base) throw new Error("当前模型未配置 baseUrl");

    const headers = plan.authHeader(key);
    const timeoutMs = quotaTimeout(opts);
    const mode = opts?.queryMode;
    if (mode && PROBE_ORDER.includes(mode as ProbeKind)) {
      return await probeEndpoint(base, mode as ProbeKind, headers, timeoutMs);
    }

    const saved = loadRememberedEndpoints()[base];
    const candidates: ProbeKind[] = saved && PROBE_ORDER.includes(saved)
      ? [saved, ...PROBE_ORDER.filter((k) => k !== saved)]
      : [...PROBE_ORDER];

    let authError: Error | null = null;
    let lastError: Error | null = null;

    for (const kind of candidates) {
      try {
        const result = await probeEndpoint(base, kind, headers, timeoutMs);
        saveRememberedEndpoint(base, kind);
        return result;
      } catch (e: any) {
        const status = e?.httpStatus as number | undefined;
        // 网络错误 / 超时：同域下后续端点大概率同样不可达，立刻中止避免连续卡顿
        if (typeof status !== "number" && /timeout|abort|fetch failed|network|econnreset|enotfound/i.test(String(e?.message ?? e))) {
          throw e;
        }
        if (status === 401 || status === 403) {
          authError ??= e instanceof Error ? e : new Error("配额查询 HTTP " + status);
        } else {
          lastError = e instanceof Error ? e : new Error(String(e));
        }
        if (saved === kind) clearRememberedEndpoint(base);
      }
    }

    throw authError ?? lastError ?? new Error("未命中可用的余额查询接口");
  },
  format: (data: ParsedQuota, ctx) => {
    if (!data || typeof data !== "object") return { modelPrefix: "", display: "无数据", color: "err" };
    const inactive = data.inactive === true;
    const defaultUnit: BalanceUnit = data.currency === "CNY" ? "cny" : data.currency === "USD" ? "usd" : "credits";
    const unit: BalanceUnit = ctx.balanceUnit ?? defaultUnit;
    const fmtVal = (v: number) =>
      data.unit === "tokens"
        ? `${formatTokens(v, "auto")} tok`
        : formatBalanceValue(v, ctx.amountDigits, unit);
    const fmtPair = (a: number, t: number) => `${fmtVal(a)}/${fmtVal(t)}`;

    const showBalance = ctx.content?.balance ?? true;
    const showUsed = ctx.content?.used ?? false;
    const showTotal = ctx.content?.total ?? false;
    const showPercent = ctx.content?.percent ?? false;

    if (data.unlimited) {
      const used = toFiniteNumber(data.usedFallback);
      const display = used !== null && (showUsed || !showBalance)
        ? `不限 (已用 ${fmtVal(used)})`
        : "不限量";
      return { modelPrefix: "", display, color: inactive ? "err" : "ok" };
    }

    const available = toFiniteNumber(data.available);
    if (available === null) return { modelPrefix: "", display: "无数据", color: "err" };
    const total = toFiniteNumber(data.total);
    const used = toFiniteNumber(data.used);

    const parts: string[] = [];
    if (showBalance && showTotal && total !== null && total > 0) {
      parts.push(fmtPair(available, total));
    } else if (showBalance) {
      parts.push(fmtVal(available));
    } else if (showTotal && total !== null && total > 0) {
      parts.push(`总额 ${fmtVal(total)}`);
    }
    if (showUsed && used !== null) {
      parts.push(`已用 ${fmtVal(used)}`);
    }
    const hasPct = total !== null && total > 0;
    const pct = hasPct ? Math.max(0, Math.min(100, (available / total!) * 100)) : null;
    if (showPercent && pct !== null) {
      parts.push(parts.length ? `(${formatPercent(pct, ctx.percentDigits)})` : formatPercent(pct, ctx.percentDigits));
    }
    // 防止用户全部取消勾选导致显示空白
    const display = parts.length ? parts.join(" ") : fmtVal(available);
    const color = inactive
      ? "err"
      : pct !== null
        ? quotaColor(pct, 100)
        : data.unit === "amount" && available < 1
          ? "warn"
          : "ok";
    return { modelPrefix: "", display, color };
  },
};
