import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** 多批折叠的执行方式 */
export type BatchMode = "serial" | "parallel";

/** 折叠模型引用：指定用哪个模型、用多强的思考 */
export interface FoldModelRef {
  provider: string;
  modelId: string;
  /** 思考等级，取值范围见 REASONING_OPTIONS；模型不支持思考时忽略 */
  reasoning: string;
}

/** 思考等级选项，与 pi 的 ThinkingLevel 一致 */
export const REASONING_OPTIONS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export const ARCHIVE_MODES = { smart: "智能", all: "全部归档", off: "关闭" } as const;
export type ArchiveMode = keyof typeof ARCHIVE_MODES;

function preset(foldAtTokens: number, workRatio: number, historyRatio: number,
  lowWaterRatio: number, archiveMode: ArchiveMode = "smart") {
  return { foldAtTokens, workRatio, historyRatio, lowWaterRatio, archiveMode };
}

/**
 * 预设只给比例，不给绝对 K 数。
 *
 * 工作区和历史摘要按触发阈值的比例派生，阈值改了预算自动跟着走，
 * 菜单会同时显示换算后的 K 值和两区预算合计，使用者不必自己算。
 * 工作区预算同时覆盖工作记忆和任务结束后保留的最近过程原文。
 */
export const PRESETS = {
  精简: preset(200_000, 0, 0.10, 0.5, "all"),
  均衡: preset(200_000, 0.15, 0.10, 0.7),
  深度开发: preset(200_000, 0.20, 0.15, 0.75),
  长任务: preset(200_000, 0.25, 0.20, 0.7),
};

export function presetLabel(config: FoldConfig): string {
  return Object.entries(PRESETS).find(([, values]) =>
    Object.entries(values).every(([key, value]) => config[key as keyof FoldConfig] === value)
  )?.[0] ?? "自定义";
}

export interface FoldConfig {
  /** 是否启用自动折叠 */
  enabled: boolean;
  /** 触发折叠的上下文 token 数（固定值，也是下列比例的基准） */
  foldAtTokens: number;
  /** 工作区（工作记忆与最近保留的执行过程原文）保留比例，按触发阈值换算；0 表示关闭 */
  workRatio: number;
  /** 历史区（完整问答 + 旧问答摘要 + 已归档工作记忆）比例 */
  historyRatio: number;
  lowWaterRatio: number;
  archiveMode: ArchiveMode;
  /** 保底触发比例：占用到这个占比时无条件折叠，0 表示关闭保底 */
  safetyRatio: number;
  /** 运行期增长门槛的上限 */
  minGrowth: number;
  /** 运行期最小折叠量的上限 */
  minFoldTokens: number;
  /** 多批折叠时逐批串行，还是并发 */
  batchMode: BatchMode;
  /** 并发时的同时请求数 */
  batchConcurrency: number;
  /**
   * 折叠用的模型链，按顺序降级。
   *
   * 空数组表示跟随当前会话的模型与思考等级；非空时逐个尝试，
   * 第一个跑不通就换下一个。所以顺序就是优先级。
   */
  foldModels: FoldModelRef[];
}

export const DEFAULT_CONFIG: FoldConfig = {
  enabled: true,
  ...PRESETS.深度开发,
  safetyRatio: 0.9,
  minGrowth: 15_000,
  minFoldTokens: 8_000,
  batchMode: "parallel",
  batchConcurrency: 3,
  foldModels: [],
};

/**
 * 留给模型输出的余量。
 *
 * 阈值是固定 token 数，但小窗口模型的窗口可能比阈值还小；
 * 实际生效值取 min(阈值, 窗口 - 余量)，否则那些模型永远不会触发。
 */
export const OUTPUT_RESERVE_TOKENS = 16_000;

/** 阈值必须低于窗口这么多，否则压了也没意义 */
export const MIN_HEADROOM_TOKENS = 8_000;

/** 并发个数选项 */
export const CONCURRENCY_OPTIONS = [2, 5, 10, 20] as const;

/** 并发上限。再高就只是在刷新服务端限流，不会更快。 */
export const MAX_CONCURRENCY = 20;

/**
 * 给 pi 原生压缩留的余量。
 *
 * pi 自己在「窗口 - 16K」时压缩。保底线必须比它更早，否则还没等我们折，
 * 就已经被原生压缩盖掉了。小窗口下 90% 可能已经晚于它（128K 窗口：
 * 原生 87.2%），所以保底线取两者中更早的那个。
 */
export const SAFETY_MARGIN_TOKENS = 24_000;

/** 工作区与历史比例之和的上限 */
export const MAX_BUDGET_RATIO = 0.5;

/** 各比例的取值范围 */
const RATIO_RANGE = { workRatio: [0, 0.4], historyRatio: [0, 0.3] } as const;

function clampRatio(key: "workRatio" | "historyRatio", value: number): number {
  const [min, max] = RATIO_RANGE[key];
  if (value <= 0) return 0;
  return Number(clamp(value, min, max).toFixed(4));
}

/** 保底线对应的 token 数：模型占比与原生压缩阈值中取更早者 */
export function safetyFoldAt(contextWindow: number, config: FoldConfig): number {
  if (contextWindow <= 0 || config.safetyRatio <= 0) return 0;
  const byRatio = contextWindow * config.safetyRatio;
  const byNative = contextWindow - SAFETY_MARGIN_TOKENS;
  const limit = Math.min(byRatio, byNative);
  // 别折得太早：小窗口下按原生命中会只剩 25%，至少留半个窗口给模型干活。
  // 但如果这个下限已经等于或超过原生压缩阈值，就没有保底空间了，交给 canFoldWindow 判定。
  const floor = contextWindow * 0.5;
  return Math.max(0, Math.min(Math.max(floor, limit), byNative));
}

/** 当前占用是否已到保底线 */
export function atSafetyLimit(tokens: number, contextWindow: number, config: FoldConfig): boolean {
  if (contextWindow <= 0 || tokens <= 0) return false;
  if (!canFoldWindow(config, contextWindow)) return false;
  const limit = safetyFoldAt(contextWindow, config);
  if (limit <= 0) return false;
  return tokens >= limit;
}

/** pi 的 agent 目录，支持 PI_CODING_AGENT_DIR 覆盖 */
export function agentDir(): string {
  const override = process.env.PI_CODING_AGENT_DIR?.trim();
  if (override) return override;
  return join(homedir(), ".pi", "agent");
}

export function configFilePath(): string {
  return join(agentDir(), "context-fold-config.json");
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** 非法值一律回退默认，不静默放宽限制 */
export function normalizeConfig(raw: unknown): FoldConfig {
  const base = { ...DEFAULT_CONFIG };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return base;

  const r = raw as Record<string, unknown>;

  if (typeof r.enabled === "boolean") base.enabled = r.enabled;

  if (r.batchMode === "serial" || r.batchMode === "parallel") {
    base.batchMode = r.batchMode;
  }

  if (typeof r.batchConcurrency === "number" && Number.isFinite(r.batchConcurrency)) {
    base.batchConcurrency = clamp(Math.floor(r.batchConcurrency), 1, MAX_CONCURRENCY);
  }

  if (typeof r.foldAtTokens === "number" && Number.isFinite(r.foldAtTokens)) {
    base.foldAtTokens = clamp(Math.floor(r.foldAtTokens), 20_000, 2_000_000);
  }

  // 比例优先；旧配置里的绝对 token 数按阈值反算成比例
  for (const [ratioKey, tokenKey] of [
    ["workRatio", "workTokens"],
    ["historyRatio", "historyTokens"],
  ] as const) {
    const ratio = r[ratioKey];
    if (typeof ratio === "number" && Number.isFinite(ratio)) {
      base[ratioKey] = clampRatio(ratioKey, ratio);
      continue;
    }
    const legacy = r[tokenKey];
    if (typeof legacy === "number" && Number.isFinite(legacy)) {
      const tokens = Math.floor(legacy);
      if (tokenKey === "workTokens" && tokens === 0) base[ratioKey] = 0;
      else base[ratioKey] = clampRatio(ratioKey, tokens / base.foldAtTokens);
    }
  }
  // 合计不超过阈值的一半，否则折完只剩一半空间，很快又会触发
  const sum = base.workRatio + base.historyRatio;
  if (sum > MAX_BUDGET_RATIO) {
    const factor = MAX_BUDGET_RATIO / sum;
    base.workRatio = Number((base.workRatio * factor).toFixed(4));
    base.historyRatio = Number((base.historyRatio * factor).toFixed(4));
  }
  if (typeof r.lowWaterRatio === "number" && Number.isFinite(r.lowWaterRatio)) {
    base.lowWaterRatio = clamp(r.lowWaterRatio, 0.1, 0.95);
  }
  if (r.archiveMode === "smart" || r.archiveMode === "off" || r.archiveMode === "all") {
    base.archiveMode = r.archiveMode;
  }

  if (typeof r.safetyRatio === "number" && Number.isFinite(r.safetyRatio)) {
    // 0 表示关闭保底；其余夹在 50%-98%
    base.safetyRatio = r.safetyRatio <= 0 ? 0 : clamp(r.safetyRatio, 0.5, 0.98);
  }

  // minGrowth / minFoldTokens 允许被高级用户覆盖，但同样夹住范围
  if (typeof r.minGrowth === "number" && Number.isFinite(r.minGrowth)) {
    base.minGrowth = clamp(Math.floor(r.minGrowth), 1_000, 200_000);
  }
  if (typeof r.minFoldTokens === "number" && Number.isFinite(r.minFoldTokens)) {
    base.minFoldTokens = clamp(Math.floor(r.minFoldTokens), 1_000, 100_000);
  }

  if (Array.isArray(r.foldModels)) {
    base.foldModels = r.foldModels.flatMap((item) => {
      if (item === null || typeof item !== "object") return [];
      const o = item as Record<string, unknown>;
      if (typeof o.provider !== "string" || typeof o.modelId !== "string") return [];
      if (o.provider.length === 0 || o.modelId.length === 0) return [];
      const reasoning =
        typeof o.reasoning === "string" && (REASONING_OPTIONS as readonly string[]).includes(o.reasoning)
          ? o.reasoning
          : "off";
      return [{ provider: o.provider, modelId: o.modelId, reasoning }];
    });
  }

  return base;
}

export function loadConfig(): FoldConfig {
  const path = configFilePath();
  if (!existsSync(path)) return { ...DEFAULT_CONFIG };
  try {
    return normalizeConfig(JSON.parse(readFileSync(path, "utf-8")));
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function saveConfig(config: FoldConfig): void {
  const dir = agentDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(configFilePath(), `${JSON.stringify(config, null, 2)}\n`, "utf-8");
}

/** 实际生效的触发阈值：固定值，但不超过窗口能容纳的范围 */
export function effectiveFoldAt(config: FoldConfig, contextWindow: number): number {
  if (contextWindow <= 0) return config.foldAtTokens;
  const ceiling = Math.max(0, contextWindow - OUTPUT_RESERVE_TOKENS);
  return Math.min(config.foldAtTokens, ceiling);
}

/** 给系统、用户原文和活动工具留出空间。缩放只作用于本次请求，不覆盖设置。 */
export function effectiveBudgets(config: FoldConfig, window: number) {
  const threshold = effectiveFoldAt(config, window);
  const safety = safetyFoldAt(window, config);
  const limit = safety > 0 ? Math.min(threshold, safety) : threshold;
  const reserve = Math.min(limit / 2, Math.max(MIN_HEADROOM_TOKENS, Math.ceil(limit * 0.25)));
  const available = Math.max(0, limit - reserve);
  const planned = limit * (config.workRatio + config.historyRatio);
  const factor = planned > 0 ? Math.min(1, available / planned) : 0;
  const work = Math.floor(limit * config.workRatio * factor);
  const history = Math.floor(limit * config.historyRatio * factor);
  const low = (size: number) => Math.floor(size * config.lowWaterRatio);
  return {
    limit, work, history, low,
    minGrowth: Math.min(config.minGrowth, Math.floor(limit * 0.075)),
    minFold: Math.min(config.minFoldTokens, Math.floor(limit * 0.04)),
  };
}

/** 两区分别触发，合计仅用于解释预算，不预测实际上下文占用。 */
export function estimateUsage(config: FoldConfig, window: number) {
  const { limit, work, history, low } = effectiveBudgets(config, window);
  return { limit, work, history, ceiling: work + history, target: low(work) + low(history) };
}

export function budgetLabel(config: FoldConfig, window: number): string {
  const usage = estimateUsage(config, window);
  return "两区合计 " + tokenLabel(usage.ceiling) + " · 回落目标合计 " + tokenLabel(usage.target);
}

export type Budgets = ReturnType<typeof effectiveBudgets>;

/** 这一窗口下还有没有折叠余地（太小就别折腾了） */
export function canFoldWindow(config: FoldConfig, contextWindow: number): boolean {
  if (contextWindow <= 0) return true;
  return effectiveFoldAt(config, contextWindow) > MIN_HEADROOM_TOKENS;
}

/** token 数的简短显示 */
export function tokenLabel(value: number): string {
  if (value < 1_000) return String(value);
  if (value < 1_000_000) return `${(value / 1_000).toFixed(1)}K`;
  return `${(value / 1_000_000).toFixed(2)}M`;
}

/** 执行方式的显示文案，菜单与设置摘要共用 */
export function batchModeLabel(mode: BatchMode): string {
  return mode === "parallel" ? "并发" : "逐步";
}

export function configSummary(config: FoldConfig, window: number): string[] {
  const usage = estimateUsage(config, window);
  const lines = [
    `启用折叠: ${config.enabled ? "是" : "否"}`,
    `运行阈值: ${tokenLabel(config.foldAtTokens)}  有效预算基准: ${tokenLabel(usage.limit)}`,
    `预设模式: ${presetLabel(config)}`,
    `工作区: ${ratioLabel(config.workRatio)} = ${tokenLabel(usage.work)}  历史区: ${ratioLabel(config.historyRatio)} = ${tokenLabel(usage.history)}`,
    budgetLabel(config, window) + "（不含执行现场和系统开销）",
    `折叠回落: ${Math.round(config.lowWaterRatio * 100)}%  执行过程归档: ${ARCHIVE_MODES[config.archiveMode]}`,
    `保底触发: ${config.safetyRatio > 0 ? `${Math.round(config.safetyRatio * 100)}%` : "关闭"}`,
    `执行方式: ${batchModeLabel(config.batchMode)}`,
  ];
  if (config.batchMode === "parallel") {
    lines.push(`并发个数: ${config.batchConcurrency}`);
  }
  lines.push(`折叠模型: ${foldModelsLabel(config.foldModels)}`);
  return lines;
}

/** 比例的显示文案，工作记忆为 0 时显示关闭 */
export function ratioLabel(ratio: number): string {
  if (ratio <= 0) return "关闭";
  return `${(ratio * 100).toFixed(1).replace(/\.0$/, "")}%`;
}

/** 模型链的可读描述 */
export function foldModelsLabel(refs: FoldModelRef[]): string {
  if (refs.length === 0) return "跟随会话";
  return refs.map((r) => `${r.provider}/${r.modelId}(${r.reasoning})`).join(" → ");
}
