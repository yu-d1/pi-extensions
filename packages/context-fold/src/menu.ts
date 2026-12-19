import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  ARCHIVE_MODES, PRESETS, presetLabel,
  batchModeLabel, budgetLabel,
  DEFAULT_CONFIG,
  configSummary,
  estimateUsage,
  foldModelsLabel,
  loadConfig,
  MAX_BUDGET_RATIO,
  MAX_CONCURRENCY,
  ratioLabel,
  REASONING_OPTIONS,
  saveConfig,
  tokenLabel,
  CONCURRENCY_OPTIONS,
  type FoldConfig,
  type FoldModelRef,
} from "./config.js";
import { cancelWork, type FoldState } from "./state.js";
import { buildStatusText } from "./tools.js";

const MENU_STATUS = "状态";
const MENU_SETTINGS = "设置";
const MENU_DONE = "完成";

const FOLD_AT_CHOICES = ["100K", "200K", "400K", "自定义输入"];
function modelWindow(ctx: ExtensionContext): number {
  return ctx.getContextUsage()?.contextWindow ?? ctx.model?.contextWindow ?? 0;
}

const RATIO_BUDGETS = [
  { key: "workRatio", title: "工作区保留", values: [0, 0.05, 0.1, 0.15, 0.2, 0.25], max: 0.4 },
  { key: "historyRatio", title: "历史区预算", values: [0.02, 0.05, 0.1, 0.15, 0.2], max: 0.3 },
] as const;

function budgetChoices(config: FoldConfig, key: "workRatio" | "historyRatio", values: readonly number[], window: number): string[] {
  return values.map((ratio) => {
    const next = { ...config, [key]: ratio };
    const usage = estimateUsage(next, window);
    const tokens = key === "workRatio" ? usage.work : usage.history;
    const head = ratio <= 0 ? "关闭" : ratioLabel(ratio) + " → " + tokenLabel(tokens);
    return head + " · " + budgetLabel(next, window);
  });
}
const SAFETY_CHOICES = ["关闭", "80%", "90%", "95%", "自定义输入"];
const BATCH_MODE_CHOICES = ["逐步", "并发"];
const CONCURRENCY_CHOICES = [...CONCURRENCY_OPTIONS.map(String), "自定义输入"];

const USAGE = [
  "用法: /fold [子命令]",
  "",
  "  /fold        菜单",
  "  /fold s      查看折叠状态",
  "  /fold f      立即折叠（跳过阈值判断）",
  "  /fold c      查看与修改设置",
  "  /fold reset  恢复默认设置",
].join("\n");

/**
 * 编辑折叠模型链。
 *
 * 返回 undefined 表示用户取消；返回空数组表示清空（跟随会话）。
 * 顺序就是降级顺序，第一个跑不通就换下一个。
 */
async function editFoldModels(ctx: ExtensionContext, current: FoldModelRef[]): Promise<FoldModelRef[] | undefined> {
  const next: FoldModelRef[] = [...current];

  while (true) {
    const options: string[] = [];
    for (let i = 0; i < next.length; i++) {
      const ref = next[i];
      options.push(`${i + 1}. ${ref.provider}/${ref.modelId}  思考: ${ref.reasoning}`);
    }
    options.push("添加模型");
    if (next.length > 0) {
      options.push("移除模型", "调整思考等级", "清空（恢复跟随会话）");
    }
    options.push(MENU_DONE);

    const title =
      next.length === 0 ? "添加模型后优先使用它，未添加则跟随当前会话" : `折叠模型（共 ${next.length} 个，按顺序降级）`;
    const choice = await ctx.ui.select(title, options);
    if (!choice || choice === MENU_DONE) return next;

    if (choice === "添加模型") {
      const added = await pickModel(ctx, next);
      if (added === undefined) continue;
      next.push(added);
      continue;
    }

    if (choice === "移除模型") {
      if (next.length === 0) continue;
      const pick = await ctx.ui.select(
        "移除哪个模型",
        next.map((r, i) => `${i + 1}. ${r.provider}/${r.modelId}`),
      );
      if (pick === undefined) continue;
      const index = Number(pick.split(".")[0]) - 1;
      if (Number.isInteger(index) && index >= 0 && index < next.length) next.splice(index, 1);
      continue;
    }

    if (choice === "调整思考等级") {
      if (next.length === 0) continue;
      const pick = await ctx.ui.select(
        "调整哪个模型的思考等级",
        next.map((r, i) => `${i + 1}. ${r.provider}/${r.modelId}  思考: ${r.reasoning}`),
      );
      if (pick === undefined) continue;
      const index = Number(pick.split(".")[0]) - 1;
      if (!Number.isInteger(index) || index < 0 || index >= next.length) continue;

      const target = next[index];
      const registry = ctx.modelRegistry as unknown as {
        find?: (provider: string, modelId: string) => unknown;
      };
      const levels = supportedLevels(registry.find?.(target.provider, target.modelId));
      if (levels.length <= 1) {
        ctx.ui.notify(`${target.modelId} 不支持思考等级`, "info");
        continue;
      }

      const level = await ctx.ui.select(`思考等级（${target.modelId}）`, levels);
      if (level === undefined) continue;
      next[index] = { ...target, reasoning: level };
      continue;
    }

    if (choice === "清空（恢复跟随会话）") {
      next.length = 0;
    }
  }
}

/**
 * 模型实际支持的思考等级。
 *
 * 与 pi 的 getSupportedThinkingLevels 保持一致：不支持思考的模型只有 off；
 * 其余默认支持到 high，xhigh 和 max 需要模型在 thinkingLevelMap 里显式声明，
 * 声明为 null 的等级视为不支持。
 */
function supportedLevels(model: unknown): string[] {
  const m = model as { reasoning?: boolean; thinkingLevelMap?: Record<string, unknown> } | undefined;
  if (m?.reasoning !== true) return ["off"];

  const map = m.thinkingLevelMap;
  return REASONING_OPTIONS.filter((level) => {
    const mapped = map?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

/** 从 pi 的可用模型里选一个，并设置其思考等级 */
async function pickModel(ctx: ExtensionContext, chosen: FoldModelRef[]): Promise<FoldModelRef | undefined> {
  const registry = ctx.modelRegistry as unknown as {
    getAvailable?: () => Array<{ provider?: string; id?: string; modelId?: string; name?: string }>;
    find?: (provider: string, modelId: string) => unknown;
  };
  const all = registry.getAvailable?.() ?? [];
  if (all.length === 0) {
    ctx.ui.notify("当前没有可用模型", "error");
    return undefined;
  }

  const taken = new Set(chosen.map((r) => `${r.provider}/${r.modelId}`));
  const usable = all
    .map((m) => ({ provider: String(m.provider ?? ""), modelId: String(m.modelId ?? m.id ?? "") }))
    .filter((m) => m.provider.length > 0 && m.modelId.length > 0)
    .filter((m) => !taken.has(`${m.provider}/${m.modelId}`));

  if (usable.length === 0) {
    ctx.ui.notify("所有可用模型都已加入", "info");
    return undefined;
  }

  const labels = usable.map((m) => `${m.provider}/${m.modelId}`);
  const pick = await ctx.ui.select("选择折叠模型", labels);
  if (pick === undefined) return undefined;

  const selected = usable[labels.indexOf(pick)];
  if (selected === undefined) return undefined;

  const full = registry.find?.(selected.provider, selected.modelId) ?? selected;
  const levels = supportedLevels(full);

  // 只能 off 的模型不必再问一遍
  if (levels.length <= 1) {
    return { provider: selected.provider, modelId: selected.modelId, reasoning: "off" };
  }

  const level = await ctx.ui.select(`思考等级（${selected.modelId}）`, levels);
  if (level === undefined) return undefined;
  return { provider: selected.provider, modelId: selected.modelId, reasoning: level };
}

async function editSettings(ctx: ExtensionContext): Promise<void> {
  const next: FoldConfig = { ...loadConfig() };
  const window = modelWindow(ctx);

  while (true) {
    const options = [
      `启用折叠（当前: ${next.enabled ? "是" : "否"}）`,
      `预设模式（当前: ${presetLabel(next)}）`,
      `运行阈值（当前: ${tokenLabel(next.foldAtTokens)}）`,
      ...RATIO_BUDGETS.map(({ key, title }) =>
        title + "（当前: " + ratioLabel(next[key]) + " = " + tokenLabel(estimateUsage(next, window)[key === "workRatio" ? "work" : "history"]) + "）"),
      `折叠回落比例（当前: ${Math.round(next.lowWaterRatio * 100)}%）`,
      `执行过程归档（当前: ${ARCHIVE_MODES[next.archiveMode]}）`,
      `保底触发（当前: ${next.safetyRatio > 0 ? `${Math.round(next.safetyRatio * 100)}%` : "关闭"}）`,
      `执行方式（当前: ${batchModeLabel(next.batchMode)}）`,
    ];
    // 并发个数只在并发时出现
    if (next.batchMode === "parallel") {
      options.push(`并发个数（当前: ${next.batchConcurrency}）`);
    }
    options.push(`折叠模型（当前: ${foldModelsLabel(next.foldModels)}）`);
    options.push(MENU_DONE);

    const choice = await ctx.ui.select("设置", options);
    if (!choice || choice === MENU_DONE) break;

    if (choice.startsWith("启用折叠")) {
      const pick = await ctx.ui.select("启用折叠", ["是", "否"]);
      if (pick === undefined) continue;
      next.enabled = pick === "是";
    } else if (choice.startsWith("执行方式")) {
      const pick = await ctx.ui.select("多批摘要怎么执行", BATCH_MODE_CHOICES);
      if (pick === undefined) continue;
      next.batchMode = pick === "并发" ? "parallel" : "serial";
    } else if (choice.startsWith("并发个数")) {
      const pick = await ctx.ui.select("同时发起几个摘要请求", CONCURRENCY_CHOICES);
      if (pick === undefined) continue;
      if (pick === "自定义输入") {
        const input = await ctx.ui.input(`并发个数（1-${MAX_CONCURRENCY}）`, String(next.batchConcurrency));
        if (input === undefined) continue;
        const num = Number(input.trim());
        if (!Number.isFinite(num) || num < 1 || num > MAX_CONCURRENCY) {
          ctx.ui.notify(`请输入 1 到 ${MAX_CONCURRENCY} 之间的数字`, "error");
          continue;
        }
        next.batchConcurrency = Math.round(num);
      } else {
        next.batchConcurrency = Number(pick);
      }
    } else if (choice.startsWith("折叠模型")) {
      const edited = await editFoldModels(ctx, next.foldModels);
      if (edited !== undefined) next.foldModels = edited;
    } else if (choice.startsWith("运行阈值")) {
      const pick = await ctx.ui.select("运行期间整体上下文达到多少 token 时触发保护", FOLD_AT_CHOICES);
      if (pick === undefined) continue;
      if (pick === "自定义输入") {
        const input = await ctx.ui.input("token 数（20000-2000000）", String(next.foldAtTokens));
        if (input === undefined) continue;
        const num = Number(input.trim());
        if (!Number.isFinite(num) || num < 20_000 || num > 2_000_000) {
          ctx.ui.notify("请输入 20000 到 2000000 之间的数字", "error");
          continue;
        }
        next.foldAtTokens = Math.round(num);
      } else {
        next.foldAtTokens = Number(pick.replace("K", "")) * 1_000;
      }
    } else if (choice.startsWith("保底触发")) {
      const pick = await ctx.ui.select("上下文到多少时无条件折叠", SAFETY_CHOICES);
      if (pick === undefined) continue;
      if (pick === "关闭") {
        next.safetyRatio = 0;
      } else if (pick === "自定义输入") {
        const input = await ctx.ui.input("百分比（50-98，输入 0 关闭）", String(Math.round(next.safetyRatio * 100)));
        if (input === undefined) continue;
        const num = Number(input.replace("%", "").trim());
        if (!Number.isFinite(num) || num < 0 || (num > 0 && num < 50) || num > 98) {
          ctx.ui.notify("请输入 0（关闭）或 50 到 98 之间的数字", "error");
          continue;
        }
        next.safetyRatio = num === 0 ? 0 : num / 100;
      } else {
        next.safetyRatio = Number(pick.replace("%", "")) / 100;
      }
    } else if (choice.startsWith("预设模式")) {
      const names = Object.keys(PRESETS) as (keyof typeof PRESETS)[];
      const labels = names.map((name) => {
        const p = PRESETS[name];
        const config = { ...next, ...p };
        return name + "  " + [tokenLabel(p.foldAtTokens), ratioLabel(p.workRatio), ratioLabel(p.historyRatio)].join(" / ")
          + "  " + Math.round(p.lowWaterRatio * 100) + "%  " + ARCHIVE_MODES[p.archiveMode]
          + "  " + budgetLabel(config, window);
      });
      const pick = await ctx.ui.select("阈值 / 工作区 / 历史区 · 回落 · 归档 · 当前窗口预算", labels);
      if (pick) Object.assign(next, PRESETS[names[labels.indexOf(pick)]]);
    } else if (choice.startsWith("执行过程归档")) {
      const pick = await ctx.ui.select("任务结束时如何处理执行过程", Object.values(ARCHIVE_MODES));
      const mode = (Object.keys(ARCHIVE_MODES) as (keyof typeof ARCHIVE_MODES)[]).find((k) => ARCHIVE_MODES[k] === pick);
      if (mode) next.archiveMode = mode;
    } else if (choice.startsWith("折叠回落比例")) {
      const pick = await ctx.ui.select("超出预算后保留的比例", ["50%", "60%", "70%", "75%", "80%", "自定义输入"]);
      if (!pick) continue;
      const input = pick === "自定义输入" ? await ctx.ui.input("百分比（10-95）", String(Math.round(next.lowWaterRatio * 100))) : pick;
      if (input === undefined) continue;
      const percent = Number(input.replace("%", "").trim());
      if (Number.isFinite(percent) && percent >= 10 && percent <= 95) next.lowWaterRatio = percent / 100;
      else ctx.ui.notify("请输入 10 到 95 之间的数字", "error");
    } else {
      const budget = RATIO_BUDGETS.find(({ title }) => choice.startsWith(title));
      if (!budget) continue;
      const labels = [...budgetChoices(next, budget.key, budget.values, window), "自定义输入"];
      const pick = await ctx.ui.select(budget.title + "（有效基准 " + tokenLabel(estimateUsage(next, window).limit) + "）", labels);
      if (!pick) continue;
      let ratio: number;
      if (pick === "自定义输入") {
        const input = await ctx.ui.input(
          "保留比例（0-" + Math.round(budget.max * 100) + "，占触发阈值的百分比）",
          String(Math.round(next[budget.key] * 100)),
        );
        if (input === undefined) continue;
        const percent = Number(input.replace("%", "").trim());
        if (!Number.isFinite(percent) || percent < 0 || percent > budget.max * 100) {
          ctx.ui.notify("请输入 0 到 " + Math.round(budget.max * 100) + " 之间的数字", "error");
          continue;
        }
        ratio = Number((percent / 100).toFixed(4));
      } else {
        const index = labels.indexOf(pick);
        if (index < 0) continue;
        ratio = budget.values[index];
      }
      // 两项合计不能超过阈值的一半，否则折完只剩一半空间
      const other = budget.key === "workRatio" ? next.historyRatio : next.workRatio;
      if (ratio + other > MAX_BUDGET_RATIO) {
        ctx.ui.notify(
          "两项比例合计不能超过 " + Math.round(MAX_BUDGET_RATIO * 100) + "%（当前另一半为 " + ratioLabel(other) + "）",
          "error",
        );
        continue;
      }
      next[budget.key] = ratio;
      ctx.ui.notify(
        budget.title + " 已设为 " + ratioLabel(next[budget.key]) +
        "\n" + budgetLabel(next, window),
        "info",
      );
    }
  }

  saveConfig(next);
  ctx.ui.notify("设置已保存\n" + configSummary(next, window).join("\n"), "info");
}

/** 手动触发一次折叠，绕过阈值判断 */
export async function foldNow(
  ctx: ExtensionContext, state: FoldState, fold: (ctx: ExtensionContext) => boolean,
): Promise<void> {
  if (state.task) {
    ctx.ui.notify("摘要正在生成中，请稍候", "warning");
    return;
  }
  if (state.pending) {
    ctx.ui.notify("摘要已生成，将在下次请求使用并在可写边界生效", "info");
    return;
  }
  if (!fold(ctx)) {
    ctx.ui.notify("当前不可折叠：检查是否已启用、已暂停或没有足够的已完成轮次", "warning");
    return;
  }
  ctx.ui.notify(state.pending
    ? "已准备归档执行过程，下次请求优先使用，原文可召回。问答和记忆预算将在归档写入后检查。"
    : "已开始生成摘要，将优先用于下一次请求，并在可写边界写入会话", "info");
}

export async function showMenu(ctx: ExtensionContext, state: FoldState): Promise<void> {
  const choice = await ctx.ui.select("上下文折叠", [MENU_STATUS, MENU_SETTINGS]);
  if (choice === undefined) return;

  if (choice === MENU_STATUS) {
    ctx.ui.notify(buildStatusText(state, ctx), "info");
  } else if (choice === MENU_SETTINGS) {
    await editSettings(ctx);
    cancelWork(state);
    ctx.ui.setStatus("context-fold", undefined);
  }
}

export function registerMenu(
  pi: ExtensionAPI, state: FoldState, fold: (ctx: ExtensionContext) => boolean,
): void {
  pi.registerCommand("fold", {
    description: "上下文折叠：查看状态、立即折叠、修改设置",
    handler: async (args, ctx) => {
      const raw = (args ?? "").trim();
      const sub = raw.split(/\s+/)[0]?.toLowerCase() ?? "";

      if (sub === "") {
        await showMenu(ctx, state);
        return;
      }

      switch (sub) {
        case "status":
        case "s":
          ctx.ui.notify(buildStatusText(state, ctx), "info");
          return;
        case "now":
        case "run":
        case "f":
          await foldNow(ctx, state, fold);
          return;
        case "config":
        case "settings":
        case "c": {
          ctx.ui.notify(configSummary(loadConfig(), modelWindow(ctx)).join("\n"), "info");
          await editSettings(ctx);
          cancelWork(state);
          ctx.ui.setStatus("context-fold", undefined);
          return;
        }
        case "reset": {
          const ok = await ctx.ui.confirm("恢复默认", "确定把折叠设置恢复为默认值？");
          if (!ok) return;
          cancelWork(state);
          ctx.ui.setStatus("context-fold", undefined);
          saveConfig({ ...DEFAULT_CONFIG });
          ctx.ui.notify("已恢复默认设置\n" + configSummary(DEFAULT_CONFIG, modelWindow(ctx)).join("\n"), "info");
          return;
        }
        default:
          ctx.ui.notify(USAGE, "info");
      }
    },
  });
}
