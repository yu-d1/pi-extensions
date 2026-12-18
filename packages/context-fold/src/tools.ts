import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { batchModeLabel, canFoldWindow, effectiveFoldAt, foldModelsLabel, loadConfig, safetyFoldAt, tokenLabel } from "./config.js";
import { renderEntry } from "./prompt.js";
import { recallRecords, sortedRecords, type FoldRecord, type FoldState } from "./state.js";

const RECALL_MAX_CHARS = 30_000;

function text(value: string) {
  return { content: [{ type: "text" as const, text: value }], details: undefined };
}

export function registerTools(pi: ExtensionAPI, state: FoldState): void {
  pi.registerTool({
    name: "recall",
    label: "取回折叠内容",
    description: "取回折叠块原文。可按关键词筛选消息、分段读取或按图片序号取回单张图片。",
    promptSnippet: "摘要不足时取回原文。优先用 query 定位，不要为了读完整块而反复翻页。",
    parameters: Type.Object({
      blockId: Type.String({ minLength: 1, description: "块编号，如 b1、b1,b2 或 all。" }),
      query: Type.Optional(Type.String({ description: "空格分隔关键词，返回任意命中的完整消息，之后再分页。" })),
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
      if (budget < 200) return text("块数过多，请分批指定编号。");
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
  return [...sortedRecords(state), ...(state.pending ?? [])].filter((r) => wanted.has(r.blockId));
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
      if (!keywords.some((word) => lower.includes(word))) continue;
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
  const window = usage?.contextWindow ?? 0;
  const lines = [
    usage?.tokens != null && window > 0
      ? "上下文: " + tokenLabel(usage.tokens) + " / " + tokenLabel(window) + " (" + (usage.tokens * 100 / window).toFixed(1) + "%)"
      : "上下文: 未知（等待下一次模型响应）",
    "启用折叠: " + (config.enabled ? "是" : "否"),
    "触发阈值: " + tokenLabel(effectiveFoldAt(config, window)) + "  保留最近: " + tokenLabel(config.keepRecentTokens),
    "保底触发: " + (config.safetyRatio ? Math.round(config.safetyRatio * 100) + "%（实际 " +
      tokenLabel(safetyFoldAt(window, config)) + "）" : "关闭"),
    "执行方式: " + batchModeLabel(config.batchMode) + (config.batchMode === "parallel" ? "（" + config.batchConcurrency + "）" : ""),
    "折叠模型: " + foldModelsLabel(config.foldModels),
  ];
  if (state.tokenScale > 0) lines.push("估算校正系数: " + state.tokenScale.toFixed(2));
  if (window > 0 && !canFoldWindow(config, window)) lines.push("注意：当前窗口过小，自动折叠已跳过。");
  const records = state.pending ? recallRecords(state) : sortedRecords(state);
  if (!records.length) lines.push("尚未折叠任何内容。");
  else {
    const before = records.reduce((s, r) => s + r.tokensBefore, 0);
    const after = records.reduce((s, r) => s + r.tokensAfter, 0);
    lines.push((state.pending ? "当前可见 " : "已折叠 ") + records.length + " 块，估算节省 " + tokenLabel(before - after));
    for (const r of records) {
      const preview = r.summary.replace(/\s+/g, " ").slice(0, 40);
      const pendingTag = state.pending?.includes(r) ? " [待写入]" : "";
      lines.push(r.blockId + pendingTag + "  覆盖 " + r.entryIds.length + " 条  " + tokenLabel(r.tokensBefore) + " → " + tokenLabel(r.tokensAfter) + "  " + preview);
    }
  }
  if (state.task) lines.push("正在生成摘要…" + (state.batchTotal ? state.batchDone + "/" + state.batchTotal : ""));
  if (state.pending) lines.push("待写入：" + state.pending.map((r) => r.blockId).join("、"));
  if (state.lastError) lines.push("最近一次异常：" + state.lastError);
  if (state.failures) lines.push("连续失败 " + state.failures + " 次" + (state.failures >= 3 ? "，已暂停自动折叠，用 /fold f 重试" : ""));
  return lines.join("\n");
}
