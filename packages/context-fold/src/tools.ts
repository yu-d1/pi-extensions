import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ARCHIVE_MODES, batchModeLabel, canFoldWindow, effectiveBudgets, effectiveFoldAt, foldModelsLabel,
  loadConfig, presetLabel, ratioLabel, safetyFoldAt, tokenLabel } from "./config.js";
import { inspect, measureUsage } from "./archive.js";
import { correctedContextEstimate } from "./estimate.js";
import { renderEntry } from "./prompt.js";
import { computeCalibration } from "./tokens.js";
import { recallRecords, recordLabel, sortedRecords, type FoldModelUsage, type FoldRecord, type FoldState } from "./state.js";

const RECALL_MAX_CHARS = 30_000;

function text(value: string) {
  return { content: [{ type: "text" as const, text: value }], details: undefined };
}

export function registerTools(pi: ExtensionAPI, state: FoldState): void {
  pi.registerTool({
    name: "recall",
    label: "取回折叠内容",
    description: "取回历史摘要、工作记忆或过程归档的原文。可按关键词筛选消息、分段读取或按序号取回图片。",
    promptSnippet: "摘要不足时取回原文。优先用 query 定位，不要为了读完整块而反复翻页。",
    parameters: Type.Object({
      blockId: Type.String({ minLength: 1, description: "块编号，如 b1、b1,b2 或 all。" }),
      query: Type.Optional(Type.String({ description: "空格分隔关键词（同时命中），返回匹配的完整消息，之后再分页。" })),
      image: Type.Optional(Type.Integer({ minimum: 1, description: "单个块内的图片序号，从 1 开始。" })),
      offset: Type.Optional(Type.Integer({ minimum: 0, description: "筛选后从第几个字符开始，默认 0，多块分别生效。" })),
    }),
    async execute(_id, params, _signal, _update, ctx) {
      const requested = resolveBlocks(state, params.blockId);
      if (!requested.length) return text("未找到指定块。可用编号：" + (recallRecords(state).map((r) => r.blockId).join(", ") || "无"));
      const byId = new Map(ctx.sessionManager.getBranch().map((entry) => [entry.id, entry]));
      if (params.image !== undefined) {
        if (requested.length !== 1) return text("按图片序号召回时请指定单个块。");
        let index = 0;
        for (const id of requested[0].entryIds) {
          const entry = byId.get(id);
          if (entry?.type !== "message") continue;
          const content = (entry.message as { content?: unknown }).content;
          if (!Array.isArray(content)) continue;
          for (const part of content) {
            if (part !== null && typeof part === "object" && (part as { type?: string }).type === "image" && ++index === params.image) {
              return { content: [part], details: undefined };
            }
          }
        }
        return text("该块没有指定序号的图片。");
      }
      const keywords = (params.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const budget = Math.floor(RECALL_MAX_CHARS / requested.length) - 2;
      if (budget < 200) {
        // 轻量归档可能产生很多小块。大量块合并为一个按原始顺序分页的检索区间。
        const ids = new Set(requested.flatMap((r) => r.entryIds));
        const entryIds = [...byId.keys()].filter((id) => ids.has(id));
        return text(renderBlock({ ...requested[0], blockId: "合集", topic: undefined, entryIds },
          byId, keywords, params.offset ?? 0, RECALL_MAX_CHARS));
      }
      return text(requested.map((r) => renderBlock(r, byId, keywords, params.offset ?? 0, budget)).join("\n\n"));
    },
  });

  pi.registerTool({
    name: "fold_status",
    label: "折叠状态",
    description: "查看上下文占用、已折叠的块和折叠进度。",
    promptSnippet: "查看上下文折叠状态。",
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _update, ctx) {
      return text(buildStatusText(state, ctx));
    },
  });
}

function resolveBlocks(state: FoldState, raw: string): FoldRecord[] {
  const input = raw.trim().toLowerCase();
  if (input === "all" || input === "*") return recallRecords(state);
  const wanted = new Set(input.split(/[,\s]+/).map((id) => /^\d+$/.test(id) ? "b" + id : id));
  const byId = new Map<string, FoldRecord>();
  for (const r of sortedRecords(state)) byId.set(r.blockId, r);
  for (const r of state.pending ?? []) byId.set(r.blockId, r);
  return [...byId.values()].filter((r) => wanted.has(r.blockId));
}

function renderBlock(
  record: FoldRecord,
  byId: Map<string, SessionEntry>,
  keywords: string[],
  start: number,
  budget: number,
): string {
  start = Number.isSafeInteger(start) && start >= 0 ? start : 0;
  const parts: string[] = [];
  const recall = { images: 0 };
  let missing = 0;
  for (const entryId of record.entryIds) {
    const entry = byId.get(entryId);
    if (!entry) {
      missing++;
      continue;
    }
    const value = renderEntry(entry, recall);
    if (!value) continue;
    if (keywords.length) {
      const lower = value.toLowerCase();
      if (!keywords.every((word) => lower.includes(word))) continue;
    }
    parts.push(value);
  }
  const full = parts.join("\n\n");
  const topicText = record.topic ? (record.topic.length > 60 ? record.topic.slice(0, 60) + "…" : record.topic) : "";
  const title = "折叠块 " + record.blockId + (topicText ? " · " + topicText : "") + (missing ? "（缺少 " + missing + " 条）" : "");
  if (!full) return title + (keywords.length ? "：未匹配到消息。" : "：当前分支没有可召回的文本。");
  if (start >= full.length) return title + "：超出范围，共 " + full.length + " 字符。";
  const header = title + "（起点 " + start + "，共 " + full.length + " 字符）\n";
  // 为提示预留空间并保证每次分页严格前进，不在代理对中间分页。
  const step = Math.max(64, budget - header.length - 60);
  let end = Math.min(full.length, start + step);
  if (end > start + 1 && end < full.length && /[\uD800-\uDBFF]/.test(full[end - 1])) end--;
  const footer = end < full.length ? "\n…保留原筛选条件，继续读取 offset=" + end : "";
  return header + full.slice(start, end) + footer;
}

export function buildStatusText(state: FoldState, ctx: ExtensionContext): string {
  const config = loadConfig();
  const usage = ctx.getContextUsage();
  const window = usage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
  const budgets = effectiveBudgets(config, window);
  const projection = ctx.sessionManager.buildSessionProjection().entries;
  const view = inspect(projection, state);
  const current = computeCalibration(projection, ctx.sessionManager.getBranch(), state.tokenFixed);
  const corrected = correctedContextEstimate(ctx, { scale: state.tokenScale || 1, fixed: state.tokenFixed }, window);
  const tokens = corrected?.tokens ?? usage?.tokens;
  const source = corrected ? "折叠后校正估算" : current ? "模型用量及后续消息估算" : "本地估算，等待模型回报";
  const parts = measureUsage(view, state, state.pending);
  const { records, answers, users, process, memory, summaries, indexes, interrupted } = parts;
  const scale = state.tokenScale || current?.scale || 1;
  const label = (value: number) => tokenLabel(Math.round(value * scale));
  const limit = (value: number, ratio: number) => tokenLabel(value) + "（" +
    (ratio > 0 ? ratioLabel(ratio) + "，回落目标 " + tokenLabel(budgets.low(value)) : "关闭") + "）";
  const lines: string[] = [
    tokens != null && window > 0
      ? "当前上下文（" + source + (state.pending ? "，不含待写入编辑" : "") + "）: " + tokenLabel(tokens) + " / " + tokenLabel(window) + " (" + (tokens * 100 / window).toFixed(1) + "%)"
      : "上下文: 未知（等待下一次模型响应）",
    "启用折叠: " + (config.enabled ? "是" : "否") + "  预设: " + presetLabel(config),
    "总上下文折叠阈值: " + tokenLabel(effectiveFoldAt(config, window)) + "  过程归档: " + ARCHIVE_MODES[config.archiveMode],
    "常规自动折叠最小净节省: " + tokenLabel(budgets.minFold),
    (state.pending ? "待生效分项估算" : "投影分项估算") + "（不含系统和工具定义，回落 " + Math.round(config.lowWaterRatio * 100) + "%）",
    "历史区: " + label(parts.history) + " / " + limit(budgets.history, config.historyRatio),
    "  用户原话 " + label(users) + " · 最终回答 " + label(answers) + " · 摘要 " + label(summaries) + " · 归档索引 " + label(indexes),
    "工作区: " + label(parts.work) + " / " + limit(budgets.work, config.workRatio),
    "  工作记忆 " + label(memory) + " · 执行过程原文 " + label(process),
    ...(interrupted > 0 ? ["  其中旧轮未收尾过程: " + label(interrupted)] : []),
    "执行现场及受保护内容: " + label(parts.live),
    "系统提示与工具定义: 宿主未单独计量",
    ...(state.lastChange ? ["最近折叠: " + state.lastChange.reason + " · 消息估算 " +
      tokenLabel(state.lastChange.before) + " → " + tokenLabel(state.lastChange.after)] : []),
    ...(state.pending ? ["待写入后消息估算: " + label(measureUsage(view, state).total) + " → " + label(parts.total)] : []),
    "保底触发: " + (config.safetyRatio ? Math.round(config.safetyRatio * 100) + "%（实际 " +
      tokenLabel(safetyFoldAt(window, config)) + "）" : "关闭"),
    "执行方式: " + batchModeLabel(config.batchMode) + (config.batchMode === "parallel" ? "（" + config.batchConcurrency + "）" : ""),
    "折叠模型: " + foldModelsLabel(config.foldModels),
  ];
  const reported = ({ input, cacheRead, cacheWrite, output }: FoldModelUsage) =>
    "输入 " + tokenLabel(input) + " · 缓存读取 " + tokenLabel(cacheRead) + " · 缓存写入 " + tokenLabel(cacheWrite) +
    " · 输出 " + tokenLabel(output);
  if (state.summaryUsage.responses > 0) lines.push("本次加载以来摘要用量（" + state.summaryUsage.responses + " 次响应）: " + reported(state.summaryUsage));
  if (state.awaitingUsageAfterFold) lines.push("折叠后首个模型请求: 等待用量回报");
  else if (state.usageAfterFold) lines.push("折叠后首个模型请求: " + reported(state.usageAfterFold));
  if (state.tokenScale > 0) lines.push("估算校正系数: " + state.tokenScale.toFixed(2));
  if (state.tokenFixed > 0) lines.push("系统及工具固定开销（校正后）: " + tokenLabel(Math.round(state.tokenFixed)));
  if (window > 0 && !canFoldWindow(config, window)) lines.push("注意：当前窗口过小，自动折叠已跳过。");
  if (!records.length) lines.push("尚未折叠任何内容。");
  else {
    const before = records.reduce((s, r) => s + r.tokensBefore, 0);
    const after = records.reduce((s, r) => s + r.tokensAfter, 0);
    lines.push((state.pending ? "含待写入 " : "已折叠 ") + records.length + " 块，原始估算节省 " + tokenLabel(before - after));
    for (const r of records) {
      const preview = r.summary.replace(/\s+/g, " ").slice(0, 40);
      const pendingTag = state.pending?.includes(r) ? " [待写入]" : "";
      lines.push(r.blockId + pendingTag + " " + recordLabel(r) + "  覆盖 " + r.entryIds.length + " 条  " + tokenLabel(r.tokensBefore) + " → " + tokenLabel(r.tokensAfter) + "  " + preview);
    }
  }
  if (!state.task && !state.pending) lines.push("后台状态：空闲");
  if (state.task) lines.push("正在生成摘要…" + (state.batchTotal ? state.batchDone + "/" + state.batchTotal : ""));
  if (state.pending) lines.push("待写入：" + state.pending.map((r) => r.blockId).join("、"));
  if (state.lastError) lines.push("最近一次异常：" + state.lastError);
  if (state.failures) lines.push("连续失败 " + state.failures + " 次" + (state.failures >= 3 ? "，已暂停后台摘要，用 /fold f 重试" : ""));
  return lines.join("\n");
}
